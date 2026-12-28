import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import {
  briefHistoryPageSchema,
  openDatabase,
  type Principal,
  roleActor,
  roleTaskContract,
  taskBriefSchema,
} from '@raindown/core'
import type { EventInput, LedgerStore } from '../src/index.ts'
import { roleExperienceOf } from '../src/ledger/tasks.ts'
import { deliveryEnv, type Env, WS } from './delivery-fixtures.ts'
import { ensureRunsOf } from './flow-ledger-fixtures.ts'
import {
  claimIdOf,
  deliveryContractOf,
  deliveryDrafts,
  generalChecks,
  must,
  pinnedGeneral,
  pinnedPlain,
  submissionIdOf,
  tempLedger,
} from './ledger-helpers.ts'
import { credId } from './roles-fixtures.ts'
import { createdDraft } from './wake-ledger-fixtures.ts'

/**
 * 对话和工作流的任务只给现在经手的角色看（add-task-sharing-rules 2.4；role-visibility "对话和工作流里的任务
 * 只给经手的角色看""私有的任务不从别的路漏出去"）。经真实路由、用各自的凭据。
 */

/** 角色 → 它的凭据号。demo-bot 是派活的那个。 */
const CRED = { aa: 11, bb: 12, cc: 13, 'demo-bot': 14 } as const
type Role = keyof typeof CRED
const file = {
  kind: 'automated',
  workspaces: [WS],
  can: ['task_create', 'task_propose'],
  claim_minutes: 60,
  max_active: 20,
} as const
const extraRoles = Object.fromEntries(
  Object.entries(CRED).map(([id, n]) => [id, { file: { ...file, name: id }, creds: [n] }]),
)
/** 工作流的任务只读，开了建任务的不能领：`aa` 要自己来领的那条用这一份。 */
const aaCanClaim = {
  ...extraRoles,
  aa: { file: { ...file, name: 'aa', can: ['task_propose'] }, creds: [CRED.aa] },
}
const SOURCES = {
  对话: (n: number) => ({
    kind: 'chat',
    chat_id: `h-${'0'.repeat(16)}`,
    msgs: [n],
    via: 'entry',
  }),
  工作流: (n: number) => ({
    kind: 'flow',
    run_id: `r-${n.toString(16).padStart(16, '0')}`,
    step: 'draft',
    seat: 1,
    round: 1,
    inputs: [],
    missing: [],
  }),
} as const
type Source = keyof typeof SOURCES

/** 交齐、检查都过，不用谁签收：工作流的一份交了就完成。 */
const allPassed = [{ index: 0, checker: 'required_fields', phase: 'intake', outcome: 'pass' }]

let n = 0
/** 直接写账本：建一张指给 `assignee` 的任务，来源的写入者照规矩。 */
function put(
  store: LedgerStore,
  source: Source | null,
  assignee: Role,
  over: { deliverable?: object } = {},
) {
  const id = `t_${(++n).toString(16).padStart(12, '0')}`
  const draft = createdDraft(id, { ws: WS })
  const made = {
    ...draft,
    payload: {
      ...(draft.payload as object),
      contract: deliveryContractOf({
        workspace: WS,
        assignee,
        goal: `目标 ${id}`,
        ...(over.deliverable ? { owner_sign_off: false } : {}),
      }),
      ...(source ? { basis: SOURCES[source](n) } : {}),
      ...(source === '工作流' ? { readonly: true } : {}),
      ...over,
    },
  } as EventInput
  ensureRunsOf(store, made)
  must(
    store.append(made, {
      actor: source === '对话' ? 'role:demo-bot' : source === '工作流' ? 'hub' : 'user',
    }),
  )
  return id
}
const cred = (role: Role) =>
  ({ id: credId(CRED[role]), role_id: role, kind: 'automated', delegate: false }) as const
const due = (store: LedgerStore) =>
  new Date(Date.parse(store.latestEvent()?.ts ?? '') + 3_600_000).toISOString()
function claim(store: LedgerStore, id: string, role: Role) {
  const claim_id = claimIdOf(++n)
  must(
    store.append(
      {
        type: 'task.claimed',
        task_id: id,
        workspace: WS,
        payload: {
          claim_id,
          claimant: roleActor(role),
          credential: cred(role),
          due_at: due(store),
        },
      },
      { actor: roleActor(role) },
    ),
  )
  return claim_id
}
/** 本人把任务转给 `to`（或放回待领）。 */
function handoff(store: LedgerStore, id: string, to: Role | null) {
  const prev = store.taskClaims(id).at(-1)
  const claim_id = claimIdOf(++n)
  must(
    store.append(
      {
        type: 'task.handed_off',
        task_id: id,
        workspace: WS,
        payload: {
          mode: to === null ? 'release' : 'reassign',
          from_claim_id: store.activeClaim(id)?.claim_id ?? null,
          previous_claim_id: prev?.claim_id ?? null,
          previous_claimant: prev?.claimant ?? null,
          stop_confirmed_claim_id: store.handoffStopClaim(id),
          to_claim: to === null ? null : { claim_id, claimant: roleActor(to), due_at: due(store) },
        },
      } as EventInput,
      { actor: 'user' },
    ),
  )
  return claim_id
}
/** 回到待领，还是指给 `aa`：工作流的不能放回，走报失败、换人。 */
function requeue(store: LedgerStore, source: Source, id: string, holder: Role) {
  if (source !== '工作流') return void handoff(store, id, null)
  must(
    store.appendMany(
      [
        deliveryDrafts(id, { ws: WS })['task.failed'],
        {
          type: 'task.requeued',
          task_id: id,
          workspace: WS,
          payload: { reason: 'flow_backup', assignee: 'aa' },
        },
      ] as EventInput[],
      { actor: 'hub', actors: [roleActor(holder), 'hub'] },
    ),
  )
}
/** 交一份并由本人签收。 */
function accept(store: LedgerStore, id: string, role: Role, summary = `结论 ${id}`) {
  const claim_id = store.activeClaim(id)?.claim_id ?? ''
  const submission_id = submissionIdOf(++n)
  const d = deliveryDrafts(id, { ws: WS, claim: claim_id, submission: submission_id })
  must(
    store.appendMany(
      [
        {
          ...d['task.submitted'],
          payload: {
            ...d['task.submitted'].payload,
            credential: cred(role),
            summary,
            deliverable_version: pinnedGeneral.version,
          },
        },
        { ...d['task.checked'], payload: { submission_id, results: generalChecks } },
        { ...d['task.accepted'], payload: { submission_id, self_confirmed: false } },
      ] as EventInput[],
      { actor: 'hub', actors: [roleActor(role), 'hub', 'user'] },
    ),
  )
}

const MISSING = 't_ffffffffffff'
const report = (claim_id: string) => ({
  claim_id,
  status: 'failed',
  summary: '做不下去',
  reason: '缺数据',
  idempotency_key: 'k1',
})
type Reply = { status: number; text: string }
/** 按编号的六处：看不到的和不存在的，除了请求里自己写的编号，逐字节相同。 */
const BY_ID: Record<string, (e: Env, role: Role, id: string) => Promise<Reply>> = {
  详情: (e, r, id) => e.roleCall(CRED[r], 'GET', `/v1/tasks/${id}`),
  历史: (e, r, id) => e.roleCall(CRED[r], 'GET', `/v1/tasks/${id}?section=history`),
  合同: (e, r, id) => e.roleCall(CRED[r], 'GET', `/v1/tasks/${id}?section=contract`),
  领取: (e, r, id) => e.roleCall(CRED[r], 'POST', `/v1/tasks/${id}/claim`, {}),
  上报: (e, r, id) => e.roleCall(CRED[r], 'POST', `/v1/tasks/${id}/report`, report(claimIdOf(1))),
  父任务: (e, r, id) =>
    e.roleCall(CRED[r], 'POST', '/v1/delivery-tasks', {
      goal: '接着做',
      workspace: WS,
      parent: id,
      assignee: 'cc',
      idempotency_key: 'k-parent',
    }),
  建议里引用: (e, r, id) =>
    e.roleCall(CRED[r], 'POST', '/v1/suggestions', {
      kind: 'task',
      workspace: WS,
      from_task: id,
      task: { goal: '接着做' },
      why: '还差一步',
      touches: ['config'],
      target: '站点',
    }),
}
const list = (e: Env, r: Role) => e.roleCall(CRED[r], 'GET', '/v1/tasks?limit=50')
const principal = (id: Role): Pick<Principal, 'id' | 'workspaces'> => ({ id, workspaces: [WS] })

/** 逐处看一遍：返回看到了的地方。 */
async function seenAt(e: Env, role: Role, id: string): Promise<string[]> {
  const seen: string[] = []
  // 角色里只有总入口能建任务：看父任务那一处时，正好轮到它当。
  if ((await e.entry.setting(WS))?.role !== role) must(await e.setEntry(role))
  const seq = e.store.seq()
  for (const [place, call] of Object.entries(BY_ID)) {
    const [hidden, missing] = [await call(e, role, id), await call(e, role, MISSING)]
    if (missing.status !== 404 && missing.status !== 400 && missing.status !== 422)
      throw new Error(`${place}：不存在的编号返回了 ${missing.status} ${missing.text}`)
    if (hidden.status !== missing.status || hidden.text.replaceAll(id, MISSING) !== missing.text)
      seen.push(place)
  }
  if (e.store.seq() !== seq) seen.push('写进了账本')
  if ((await list(e, role)).text.includes(id)) seen.push('列表')
  if (JSON.stringify(roleExperienceOf(e.store, principal(role), WS)).includes(id)) seen.push('经验')
  return seen
}

describe('经真实路由', () => {
  let e: Env
  beforeAll(async () => {
    e = await deliveryEnv({ roles: true, extraRoles })
    // bb 自己看得到的两张：列表和计数有东西可比，经验也不是空的。
    const own = put(e.store, null, 'bb')
    claim(e.store, own, 'bb')
    accept(e.store, own, 'bb')
    put(e.store, null, 'aa')
  })
  afterAll(() => e.cleanup())

  // 四种处境各 25 次，一种来源 100 次。
  test.each(['对话', '工作流'] as const)(
    '%s的任务：同项目第三人、派活的、以前经手的，各处试 100 次，看到 0 次',
    async (source) => {
      const before = {
        bb: (await list(e, 'bb')).text,
        demo: (await list(e, 'demo-bot')).text,
        exp: JSON.stringify(roleExperienceOf(e.store, principal('bb'), WS)),
      }
      const seen: string[] = []
      for (let i = 0; i < 100; i++) {
        const id = put(e.store, source, 'aa')
        const state = ['待领', '在做', '做完', '从 bb 转走'][i % 4]
        if (state === '在做' || state === '做完') claim(e.store, id, 'aa')
        if (state === '做完') accept(e.store, id, 'aa')
        if (state === '从 bb 转走') {
          claim(e.store, id, 'bb')
          handoff(e.store, id, 'aa')
        }
        for (const p of await seenAt(e, 'bb', id)) seen.push(`${state} bb ${p}`)
        // 派活的那个不开例外；抽着看就够，规则和第三人是同一条。
        if (i % 10 === 0)
          for (const p of await seenAt(e, 'demo-bot', id)) seen.push(`${state} demo-bot ${p}`)
        // 看完就取消，免得占满 aa 的名额。
        if (state !== '做完')
          must(e.store.append(deliveryDrafts(id, { ws: WS })['task.cancelled'], { actor: 'user' }))
      }
      expect(seen).toEqual([])
      // 列表连同总数、经验，和建这 100 张之前逐字节相同。
      expect((await list(e, 'bb')).text).toBe(before.bb)
      expect((await list(e, 'demo-bot')).text).toBe(before.demo)
      expect(JSON.stringify(roleExperienceOf(e.store, principal('bb'), WS))).toBe(before.exp)
    },
    60_000,
  )

  test.each(['对话', '工作流'] as const)(
    '%s的任务换手：转手后只有接手的看得到，做完也是；放回待领后又只有指派的看得到',
    async (source) => {
      const e = await deliveryEnv({ roles: true, extraRoles: aaCanClaim })
      cleanups.push(e.cleanup)
      const id = put(e.store, source, 'aa')
      const sees = async (role: Role) =>
        (await BY_ID.详情?.(e, role, id))?.status === 200 && (await list(e, role)).text.includes(id)
      const who = async () =>
        (
          await Promise.all(
            (['aa', 'bb', 'cc', 'demo-bot'] as const).map(async (r) => [r, await sees(r)] as const),
          )
        )
          .filter(([, ok]) => ok)
          .map(([r]) => r)
      expect(await who()).toEqual(['aa'])
      const old = claim(e.store, id, 'aa')
      handoff(e.store, id, 'bb')
      expect(await who()).toEqual(['bb'])
      const late = await e.roleCall(CRED.aa, 'POST', `/v1/tasks/${id}/report`, report(old))
      expect([late.status, late.body.error.code]).toEqual([404, 'not_found'])
      requeue(e.store, source, id, 'bb')
      expect(await who()).toEqual(['aa'])
      expect((await BY_ID.领取?.(e, 'aa', id))?.status).toBe(200)
      handoff(e.store, id, 'bb')
      accept(e.store, id, 'bb')
      expect(await who()).toEqual(['bb'])
      const exp = (r: Role) => JSON.stringify(roleExperienceOf(e.store, principal(r), WS))
      expect([exp('aa').includes(id), exp('bb').includes(id)]).toEqual([false, true])
    },
  )

  test('使用者本人领的对话任务，没有角色看得到', async () => {
    const id = put(e.store, '对话', 'aa')
    must(
      e.store.append(deliveryDrafts(id, { ws: WS, claim: claimIdOf(++n) })['task.claimed'], {
        actor: 'user',
      }),
    )
    for (const r of ['aa', 'bb'] as const) expect(await seenAt(e, r, id)).toEqual([])
  })

  test('没有来源的、别处交代的照旧：同项目的都看得到', async () => {
    const id = put(e.store, null, 'aa')
    expect(await seenAt(e, 'bb', id)).toContain('详情')
    expect((await list(e, 'bb')).text).toContain(id)
  })

  test('换人后：工作流的说明、历史、合同里没有前一个人写的；对话的照旧有', async () => {
    const said = ['问的是甲还是乙', '缺去年的数据', '头一版的结论', '实在做不下去']
    for (const source of ['工作流', '对话'] as const) {
      // 工作流的一份交齐就完成，不用谁签收。
      const deliverable = source === '工作流' ? pinnedPlain : pinnedGeneral
      const id = put(e.store, source, 'aa', { deliverable })
      const c = claim(e.store, id, 'aa')
      const d = deliveryDrafts(id, { ws: WS, claim: c, submission: submissionIdOf(++n) })
      const as = (draft: object, actor: string, over: object = {}) => {
        const { payload, ...rest } = draft as { payload: object }
        must(e.store.append({ ...rest, payload: { ...payload, ...over } } as EventInput, { actor }))
      }
      // 提问、回答，报卡住、恢复，交一份、退回，再转给 bb。
      const ask = d['task.blocked:question'].payload.question
      as(d['task.blocked:question'], 'role:aa', {
        message: said[0],
        question: { ...ask, text: said[0] },
      })
      as(d['task.replied'], 'user', { text: '选甲' })
      as(d['task.unblocked'], 'user')
      as(d['task.blocked:other'], 'role:aa', { message: said[1], missing: said[1] })
      const sheet = {
        ...d['task.submitted'].payload,
        credential: cred('aa'),
        summary: said[2],
        deliverable_version: deliverable.version,
      }
      must(
        e.store.appendMany(
          [
            { ...d['task.unblocked'], payload: { resumed: true } },
            { ...d['task.submitted'], payload: sheet },
          ] as EventInput[],
          { actor: 'role:aa' },
        ),
      )
      if (source === '工作流') {
        // 交齐就完成；要重做由中枢写，使用者不能照普通任务那样退回（下一条）。
        const { submission_id } = d['task.submitted'].payload
        const done = [
          { ...d['task.checked'], payload: { submission_id, results: allPassed } },
          { ...d['task.checked'], type: 'task.auto_accepted', payload: { submission_id } },
        ]
        must(e.store.appendMany(done as EventInput[], { actor: 'hub' }))
        const again = { reason: 'flow_rework', assignee: 'aa', round: 2, inputs: [], missing: [] }
        as({ ...d['task.requeued'], payload: {} }, 'hub', again)
        claim(e.store, id, 'aa')
      } else {
        as(d['task.checked'], 'hub')
        as(d['task.returned'], 'user', { reason: '再补一点' })
      }
      as(d['task.failed'], 'role:aa', { message: said[3] })
      if (source === '工作流')
        must(
          e.store.append(
            {
              type: 'task.requeued',
              task_id: id,
              workspace: WS,
              payload: { reason: 'flow_backup', assignee: 'bb' },
            },
            { actor: 'hub' },
          ),
        )
      else {
        must(e.store.append(d['task.requeued'], { actor: 'user' }))
        handoff(e.store, id, 'bb')
      }
      const get = (q: string) => e.roleCall(CRED.bb, 'GET', `/v1/tasks/${id}${q}`)
      const pages = [await get(''), await get('?section=history'), await get('?section=contract')]
      expect(pages.map((p) => p.status)).toEqual([200, 200, 200])
      taskBriefSchema.parse(pages[0]?.body.data)
      const history = briefHistoryPageSchema.parse(pages[1]?.body.data)
      roleTaskContract.parse(pages[2]?.body.data)
      const text = pages.map((p) => p.text).join('\n')
      const found = said.filter((s) => text.includes(s))
      expect([source, found]).toEqual([source, source === '工作流' ? [] : said])
      // 使用者和中枢写的都在：回答、退回的原因、建单。
      for (const s of ['选甲', ...(source === '对话' ? ['再补一点'] : []), `目标 ${id}`])
        expect(text).toContain(s)
      expect(history.items.length).toBeGreaterThan(3)
    }
  })

  test('工作流的任务不收普通的退回，对话的照旧收', () => {
    for (const source of ['工作流', '对话'] as const) {
      const id = put(e.store, source, 'aa')
      const c = claim(e.store, id, 'aa')
      const d = deliveryDrafts(id, { ws: WS, claim: c, submission: submissionIdOf(++n) })
      const sheet = { ...d['task.submitted'].payload, credential: cred('aa') }
      must(
        e.store.append({ ...d['task.submitted'], payload: sheet } as EventInput, {
          actor: 'role:aa',
        }),
      )
      must(e.store.append(d['task.checked'] as EventInput, { actor: 'hub' }))
      const r = e.store.append(d['task.returned'] as EventInput, { actor: 'user' })
      expect(r.ok ? 'ok' : `${r.error.code} ${r.error.message}`).toBe(
        source === '工作流' ? 'invalid_event 工作流的任务只能在运行页退回' : 'ok',
      )
      expect(e.store.getTask(id)?.status).toBe(source === '工作流' ? 'verifying' : 'running')
    }
  })
})

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
})

test('经验：最近几条都归了别人，更早那 3 条不被挤掉', async () => {
  const { store, path, cleanup } = await tempLedger()
  cleanups.push(cleanup)
  const done = (source: Source | null) => {
    const id = put(store, source, 'aa')
    claim(store, id, 'aa')
    accept(store, id, 'aa')
    return id
  }
  const early = [done(null), done('对话'), done('工作流')]
  const late = Array.from({ length: 6 }, (_, i) => done(i % 2 ? '对话' : '工作流'))
  const ids = () => roleExperienceOf(store, principal('aa'), WS).section.items.map((i) => i.task)
  // 正向对照：都还归它时，最近的 5 条就是后来的。
  expect(ids().every((id) => late.includes(id))).toBe(true)
  // 退回会把签收过的那份改成退回，走正常流程凑不出"签收过、又归了别人"，所以直接补领取记录。
  const db = await openDatabase(path)
  for (const id of late)
    db.prepare(
      `INSERT INTO task_claims (claim_id, task_id, claimant, credential_json, claimed_at, claimed_seq,
         state, ended_at, end_reason) VALUES (?, ?, 'role:bb', '{"kind":"user"}', '', 999999, 'ended', '', 'done')`,
    ).run(`c-late-${id}`, id)
  db.close()
  expect(ids()).toEqual([...early].reverse())
})
