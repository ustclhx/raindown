import { afterEach, describe, expect, test } from 'bun:test'
import { openDatabase, roleActor, triageGroup, trialMainContract } from '@raindown/core'
import { type EventInput, type LedgerStore, openLedger } from '../src/index.ts'
import { ensureRunsOf } from './flow-ledger-fixtures.ts'
import {
  claimIdOf,
  deliveryContractOf,
  deliveryDrafts,
  must,
  pinnedPlain,
  submissionIdOf,
  tempLedger,
  WS,
} from './ledger-helpers.ts'
import { createdDraft, minutes, roleClaimDraft, roleCred, T0 } from './wake-ledger-fixtures.ts'

/**
 * 任务来源、工作流重做与换人的账本核对（add-task-sharing-rules 2.1–2.3；task-basis、task-ledger）。
 * 直接写草稿。每条被拒的都核对账本序号和投影不变；和历史有关的，重建后再试一次。
 */

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups.splice(0)) c()
})
async function ledger() {
  const l = await tempLedger({ now: () => T0 })
  cleanups.push(l.cleanup)
  return l.store
}

const plan = (role: string) => ({ role, pickup_minutes: 30 })
const RUN = `r-${'0'.repeat(15)}1`
const chat = (via: 'self' | 'entry' | 'owner') => ({
  kind: 'chat',
  chat_id: `h-${'0'.repeat(15)}1`,
  msgs: [1],
  via,
})
const relayed = { kind: 'relayed', entry: 'demo-bot' }
const flow = (round = 1, over: object = {}) => ({
  kind: 'flow',
  run_id: RUN,
  step: 'draft',
  seat: 1,
  round,
  inputs: [],
  missing: [],
  ...over,
})
/** 指给 `assignee`、交齐就自动完成的任务，带来源。 */
const made = (id: string, basis: object | undefined, o: object = {}, assignee = 'aa') =>
  ({
    type: 'task.created',
    task_id: id,
    workspace: WS,
    payload: {
      ...(createdDraft(id).payload as object),
      contract: deliveryContractOf({ assignee, owner_sign_off: false }),
      deliverable: pinnedPlain,
      ...(basis === undefined ? {} : { basis }),
      // 工作流的任务都是只读的。
      ...((basis as { kind?: string } | undefined)?.kind === 'flow' ? { readonly: true } : {}),
      ...o,
    },
  }) as EventInput
const requeued = (id: string, payload: object) =>
  ({ type: 'task.requeued', task_id: id, workspace: WS, payload }) as EventInput
const rework = (id: string, round: number, o: object = {}) =>
  requeued(id, { reason: 'flow_rework', assignee: 'aa', round, inputs: [], missing: [], ...o })
const backup = (id: string, assignee: string, o: object = {}) =>
  requeued(id, { reason: 'flow_backup', assignee, ...o })
const cancelled = (id: string) =>
  ({ type: 'task.cancelled', task_id: id, workspace: WS, payload: {} }) as EventInput

const put = (store: LedgerStore, d: EventInput | EventInput[], actor = 'hub') => {
  ensureRunsOf(store, d)
  return must(store.appendMany(Array.isArray(d) ? d : [d], { actor }))
}
/** 被拒：整批不写，投影不变。返回错误码。 */
function refused(store: LedgerStore, d: EventInput | EventInput[], actor = 'hub') {
  ensureRunsOf(store, d)
  const [seq, before] = [store.seq(), store.snapshot()]
  const r = store.appendMany(Array.isArray(d) ? d : [d], { actor })
  expect(r.ok).toBe(false)
  expect(store.seq()).toBe(seq)
  expect(store.snapshot()).toEqual(before)
  return r.ok ? '' : `${r.error.code} ${r.error.message}`
}
let n = 0
const claim = (store: LedgerStore, id: string, role = 'aa') => {
  const no = ++n
  put(store, roleClaimDraft(id, role, no, T0 + minutes(60)), roleActor(role))
  return no
}
/** 领走并交齐：没有来源的、对话的、工作流的都自动完成。 */
function finish(store: LedgerStore, id: string, role = 'aa') {
  const no = claim(store, id, role)
  const d = deliveryDrafts(id, { claim: claimIdOf(no), submission: submissionIdOf(no) })
  const submission_id = submissionIdOf(no)
  must(
    store.appendMany(
      [
        {
          ...d['task.submitted'],
          payload: {
            ...d['task.submitted'].payload,
            credential: roleCred(role, no),
            deliverable_version: pinnedPlain.version,
          },
        },
        {
          ...d['task.checked'],
          payload: {
            submission_id,
            results: [{ index: 0, checker: 'required_fields', phase: 'intake', outcome: 'pass' }],
          },
        },
        { type: 'task.auto_accepted', task_id: id, workspace: WS, payload: { submission_id } },
      ] as EventInput[],
      { actor: 'hub', actors: [roleActor(role), 'hub', 'hub'] },
    ),
  )
}
const failTask = (store: LedgerStore, id: string, role = 'aa') => {
  claim(store, id, role)
  put(store, deliveryDrafts(id)['task.failed'], roleActor(role))
}
const statusOf = (store: LedgerStore, id: string) => store.getTask(id)?.status

describe('来源：由头只有一个、写入者对得上', () => {
  test('和自动化、审查、试单标记同时出现都被拒', async () => {
    const store = await ledger()
    const cond = '0123456789abcdef'
    const automation = {
      role: 'aa',
      rule: 'site-down',
      open: 'triage',
      group: triageGroup('aa', 'site-down', cond),
      cond,
    }
    const trial = trialMainContract({
      workspace: WS,
      roleId: 'aa',
      runId: 'tr-000000000001',
      code: 'Ab12Cd',
      decoyId: 't-decoy',
    })
    const review_of = { task: 't-0', submission_id: submissionIdOf(1) }
    for (const [i, basis] of [flow(), relayed, chat('owner')].entries()) {
      const actor = ['hub', 'role:demo-bot', 'user'][i]
      expect(refused(store, made('t-1', basis, { automation, readonly: true }), actor)).toContain(
        '一个由头',
      )
      expect(refused(store, made('t-1', basis, { review_of }), actor)).toContain('一个由头')
      expect(refused(store, made('t-1', basis, { contract: trial }), actor)).toContain('一个由头')
    }
  })

  // 每种来源：谁写能收；别人写都不收。叫醒计划的写入者是同一张表（D7）。
  const WRITERS = ['user', 'hub', 'role:aa', 'role:bb', 'role:demo-bot', 'codex']
  const TABLE: [string, object, string[]][] = [
    ['对话，本人转成', chat('owner'), ['user']],
    ['对话，总入口派', chat('entry'), ['role:aa', 'role:bb', 'role:demo-bot']],
    ['对话，自己起', chat('self'), ['role:aa']],
    ['别处交代', relayed, ['role:demo-bot']],
    ['工作流', flow(), ['hub']],
  ]
  test.each(TABLE)(
    '%s：带不带叫醒计划都只收对得上的写入者，重建后计划还在',
    async (_n, basis, ok) => {
      for (const actor of WRITERS)
        for (const wake of [{}, { wake_plan: plan('aa') }]) {
          const store = await ledger()
          const draft = made('t-1', basis, wake)
          if (!ok.includes(actor)) {
            expect(refused(store, draft, actor)).toStartWith('actor_mismatch')
            continue
          }
          put(store, draft, actor)
          const before = store.snapshot()
          must(store.rebuild())
          expect(store.snapshot()).toEqual(before)
          expect(store.taskEvents('t-1')[0]?.payload).toMatchObject(wake)
        }
    },
  )

  test('只读和外部标记：对话来源的谁写都收，别的来源照旧只收原来那些写入者', async () => {
    const store = await ledger()
    const provenance = { external: true, via: ['role:aa'] }
    const extra = { readonly: true }
    put(store, made('t-1', chat('self'), extra), 'role:aa')
    put(store, made('t-2', chat('owner'), extra), 'user')
    expect(refused(store, made('t-3', relayed, extra), 'role:demo-bot')).toContain('只读任务')
    expect(refused(store, made('t-3', undefined, extra), 'role:aa')).toContain('只读任务')
    // 带外部标记的必须只读：没写、写成 false 都不收。
    const marked: [object, string][] = [
      [chat('entry'), 'role:bb'],
      [chat('self'), 'role:aa'],
      [chat('owner'), 'user'],
      [flow(), 'hub'],
    ]
    for (const [basis, actor] of marked) {
      const unset = made('t-4', basis, { provenance, readonly: undefined })
      expect(refused(store, unset, actor)).toContain('必须是只读的')
      const loose = store.append(
        made('t-4', basis, { provenance, readonly: false }) as EventInput,
        { actor },
      )
      expect(loose.ok).toBe(false)
    }
    put(store, made('t-6', flow(), { ...extra, provenance }), 'hub')
    expect(store.taskObservation('t-6')).toMatchObject({ readonly: true, external: provenance })
    // 没有来源的旧任务不受这条管。
    put(store, made('t-7', undefined, { provenance }), 'hub')
    put(store, made('t-4', chat('entry'), { ...extra, provenance }), 'role:bb')
    expect(store.taskObservation('t-4')?.external).toMatchObject(provenance)
    expect(refused(store, made('t-5', undefined, { provenance }), 'user')).toContain('provenance')
    expect(refused(store, made('t-5', relayed, { provenance }), 'role:demo-bot')).toContain(
      'provenance',
    )
  })
})

describe('叫醒计划', () => {
  test('bot 给自己起、同一批就领走的不能带；没领走的能带，之后照常领', async () => {
    const store = await ledger()
    const take = (id: string) => roleClaimDraft(id, 'aa', ++n, T0 + minutes(60))
    const wake = { wake_plan: plan('aa') }
    expect(refused(store, [made('t-1', chat('self'), wake), take('t-1')], 'role:aa')).toContain(
      '同一批就领走',
    )
    put(store, [made('t-1', chat('self')), take('t-1')], 'role:aa')
    // 总入口派给自己的也一样。
    expect(refused(store, [made('t-1b', chat('entry'), wake), take('t-1b')], 'role:aa')).toContain(
      '同一批就领走',
    )
    put(store, [made('t-1b', chat('entry')), take('t-1b')], 'role:aa')
    // 只管给自己接的：本人转成的、别处交代的，同批领走也能带。
    const mine = {
      type: 'task.claimed',
      task_id: 't-3',
      workspace: WS,
      payload: {
        claim_id: claimIdOf(++n),
        claimant: 'user',
        credential: { kind: 'user' },
        due_at: null,
      },
    }
    put(store, [made('t-3', chat('owner'), wake), mine as EventInput], 'user')
    const toEntry = {
      contract: deliveryContractOf({ workspace: WS, assignee: 'demo-bot' }),
      wake_plan: plan('demo-bot'),
    }
    const entryTakes = roleClaimDraft('t-4', 'demo-bot', ++n, T0 + minutes(60))
    put(store, [made('t-4', relayed, toEntry), entryTakes], 'role:demo-bot')
    put(store, made('t-2', chat('self'), wake), 'role:aa')
    put(store, take('t-2'), 'role:aa')
    must(store.rebuild())
    expect([statusOf(store, 't-1'), statusOf(store, 't-2')]).toEqual(['running', 'running'])
  })

  test('重做和换人都能带，角色要是这次新指的；计划写给别人的被拒', async () => {
    const store = await ledger()
    put(store, made('t-1', flow()))
    finish(store, 't-1')
    const wake = (role: string) => ({ assignee: 'bb', wake_plan: plan(role) })
    expect(refused(store, rework('t-1', 2, wake('aa')))).toContain('任务指给的角色')
    put(store, rework('t-1', 2, wake('bb')))
    failTask(store, 't-1', 'bb')
    expect(refused(store, backup('t-1', 'aa', { wake_plan: plan('bb') }))).toContain('指给的角色')
    put(store, backup('t-1', 'aa', { wake_plan: plan('aa') }))
    must(store.rebuild())
    expect(store.getTask('t-1')).toMatchObject({ status: 'queued', assignee: 'aa' })
  })
})

describe('工作流的重做与换人', () => {
  test('重做：旧结果单记为退回，指派、轮次和上游换成新的，版本加一；换人只换指派', async () => {
    const store = await ledger()
    put(store, made('t-1', flow()))
    finish(store, 't-1')
    put(store, made('t-9', flow(1, { step: 'check' })))
    finish(store, 't-9')
    const submission_id = store.taskSubmissions('t-9')[0]?.submission_id
    const inputs = [{ step: 'check', seat: 1, task_id: 't-9', submission_id }]
    const missing = [{ step: 'other', seat: 2, why: '报失败' }]
    put(store, rework('t-1', 2, { assignee: 'bb', inputs, missing }))
    const look = () => [
      store.getTask('t-1'),
      store.taskSubmissions('t-1').map((s) => s.state),
      store.taskRev('t-1'),
      store.roleTaskLookup('t-1')?.task,
    ]
    expect(store.getTask('t-1')).toMatchObject({
      status: 'queued',
      assignee: 'bb',
      finished_at: null,
      claim: null,
      last_claimant: 'role:aa',
      basis: { ...flow(2), inputs, missing },
    })
    expect(look().slice(1, 3)).toEqual([['returned'], 2])
    failTask(store, 't-1', 'bb')
    put(store, backup('t-1', 'cc'))
    expect(store.getTask('t-1')).toMatchObject({ assignee: 'cc', basis: { round: 2, inputs } })
    expect(store.taskRev('t-1')).toBe(2)
    const before = look()
    must(store.rebuild())
    expect(look()).toEqual(before)
  })

  test('不合规的重做和换人都被拒', async () => {
    const store = await ledger()
    put(store, made('t-done', flow()))
    finish(store, 't-done')
    put(store, made('t-failed', flow(1, { seat: 2 })))
    failTask(store, 't-failed')
    put(store, made('t-plain', undefined), 'user')
    finish(store, 't-plain')
    put(store, made('t-plain2', undefined), 'user')
    failTask(store, 't-plain2')
    put(store, made('t-chat', chat('owner')), 'user')
    finish(store, 't-chat')
    // 写入者。
    for (const actor of ['user', 'role:aa', 'role:bb']) {
      expect(refused(store, rework('t-done', 2), actor)).toStartWith('actor_mismatch')
      expect(refused(store, backup('t-failed', 'bb'), actor)).toStartWith('actor_mismatch')
    }
    // 没有工作流来源。
    expect(refused(store, rework('t-plain', 2))).toContain('工作流的任务')
    expect(refused(store, rework('t-chat', 2))).toContain('工作流的任务')
    expect(refused(store, backup('t-plain2', 'bb'))).toContain('工作流的任务')
    // 轮次跳了、没变。
    for (const round of [1, 3]) expect(refused(store, rework('t-done', round))).toContain('轮次')
    // 出发状态不对。
    expect(refused(store, rework('t-failed', 2))).toStartWith('invalid_transition')
    expect(refused(store, backup('t-done', 'bb'))).toStartWith('invalid_transition')
    // 换成原来的；没写指给谁。
    expect(refused(store, backup('t-failed', 'aa'))).toContain('另一个角色')
    expect(refused(store, requeued('t-failed', { reason: 'flow_backup' }))).toContain('指给谁')
    expect(refused(store, rework('t-done', 2, { assignee: null }))).toContain('指给谁')
    // 重做少带一样；换人和本人用的两种多带一样。
    for (const drop of ['round', 'inputs', 'missing'])
      expect(refused(store, rework('t-done', 2, { [drop]: undefined }))).toContain('必须带轮次')
    for (const extra of [{ round: 1 }, { inputs: [] }, { missing: [] }]) {
      expect(refused(store, backup('t-failed', 'bb', extra))).toContain('只有工作流的重做')
      const manual = requeued('t-plain2', { reason: 'manual', ...extra })
      expect(refused(store, manual, 'user')).toContain('只有工作流的重做')
    }
    // 本人重试的原因、退回的原因不能混进来。
    expect(refused(store, rework('t-done', 2, { return_reason: 'x' }))).toContain('不带')
  })

  test('换手后报失败：不能再换给刚失败的那个，换回最初指派的可以', async () => {
    const store = await ledger()
    put(store, made('t-1', flow()))
    const no = ++n
    put(
      store,
      {
        type: 'task.handed_off',
        task_id: 't-1',
        workspace: WS,
        payload: {
          mode: 'reassign',
          from_claim_id: null,
          previous_claim_id: null,
          previous_claimant: null,
          stop_confirmed_claim_id: null,
          to_claim: {
            claim_id: claimIdOf(no),
            claimant: 'role:bb',
            due_at: new Date(T0 + minutes(60)).toISOString(),
          },
        },
      } as EventInput,
      'user',
    )
    put(store, deliveryDrafts('t-1')['task.failed'], 'role:bb')
    expect(refused(store, backup('t-1', 'bb'))).toContain('另一个角色')
    put(store, backup('t-1', 'aa'))
  })

  test('用过的轮次不能再用：重做到第 2 轮后，取消第 1 轮后；重建后再试相同', async () => {
    const store = await ledger()
    put(store, made('t-1', flow()))
    finish(store, 't-1')
    put(store, rework('t-1', 2))
    put(store, cancelled('t-1'))
    put(store, made('t-b1', flow(1, { seat: 2 })))
    put(store, cancelled('t-b1'))
    for (let i = 0; i < 2; i++) {
      // 第一组用到了 2，第二组用到了 1；别的位置、别的运行不受影响。
      for (const round of [1, 2, 4])
        expect(refused(store, made('t-x', flow(round)))).toContain('轮次')
      expect(refused(store, made('t-x', flow(1, { seat: 2 })))).toContain('轮次')
      must(store.rebuild())
    }
    put(store, made('t-2', flow(3)))
    put(store, made('t-b2', flow(2, { seat: 2 })))
    put(store, made('t-c', flow(1, { step: 'other' })))
    put(store, made('t-d', flow(1, { run_id: `r-${'0'.repeat(15)}2` })))
    expect(refused(store, made('t-e', flow(2, { step: 'third' })))).toContain('必须是 1')
  })

  test('只能接在最新一张后面：上一张没结束不能新建，旧的一张不能换人、重试；同一批里也算，重建后相同', async () => {
    const store = await ledger()
    put(store, made('t-1', flow()))
    claim(store, 't-1')
    const second = made('t-2', flow(2))
    // 同一批里先建第 1 轮、紧接着第 2 轮。
    const at = { step: 'batch' }
    const pair = [made('t-p1', flow(1, at)), made('t-p2', flow(2, at))]
    for (let i = 0; i < 2; i++) {
      expect(refused(store, second)).toContain('还没取消或失败')
      expect(refused(store, pair)).toContain('还没取消或失败')
      must(store.rebuild())
    }
    put(store, deliveryDrafts('t-1')['task.failed'], 'role:aa')
    // 同一批里先建了第 2 轮，再对第 1 轮换人。
    expect(refused(store, [second, backup('t-1', 'bb')])).toContain('最新的一张')
    put(store, second)
    for (let i = 0; i < 2; i++) {
      expect(refused(store, backup('t-1', 'bb'))).toContain('最新的一张')
      expect(refused(store, requeued('t-1', { reason: 'manual' }), 'user')).toContain('最新的一张')
      must(store.rebuild())
    }
    // 做完了的也不能另建，只能重做。
    finish(store, 't-2')
    expect(refused(store, made('t-3', flow(3)))).toContain('还没取消或失败')
    put(store, rework('t-2', 3))
  })

  test('中枢只能取消工作流的任务；领取作废', async () => {
    const store = await ledger()
    put(store, made('t-f', flow()))
    claim(store, 't-f')
    put(store, made('t-p', undefined), 'user')
    claim(store, 't-p')
    put(store, made('t-c', chat('owner')), 'user')
    put(store, cancelled('t-f'))
    expect(store.taskClaims('t-f')[0]).toMatchObject({ end_reason: 'cancelled' })
    expect(statusOf(store, 't-f')).toBe('cancelled')
    for (const id of ['t-p', 't-c'])
      expect(refused(store, cancelled(id))).toStartWith('actor_mismatch')
    expect(refused(store, cancelled('t-c'), 'role:aa')).toStartWith('actor_mismatch')
    expect(statusOf(store, 't-p')).toBe('running')
  })

  test('工作流的任务只能由角色领：本人直接领、接管都被拒；对话的照旧可以', async () => {
    const store = await ledger()
    put(store, made('t-f', flow()))
    put(store, made('t-c', chat('owner')), 'user')
    const own = (id: string) => deliveryDrafts(id, { claim: claimIdOf(++n) })['task.claimed']
    expect(refused(store, own('t-f'), 'user')).toContain('只能由角色领取')
    const no = claim(store, 't-f')
    const takeover = {
      type: 'task.handed_off',
      task_id: 't-f',
      workspace: WS,
      payload: {
        mode: 'takeover',
        from_claim_id: claimIdOf(no),
        previous_claim_id: claimIdOf(no),
        previous_claimant: 'role:aa',
        stop_confirmed_claim_id: claimIdOf(no),
        to_claim: { claim_id: claimIdOf(++n), claimant: 'user', due_at: null },
      },
    } as EventInput
    expect(refused(store, takeover, 'user')).toContain('只能由角色领取')
    put(store, own('t-c'), 'user')
  })
})

test('重放照样核：事件表里被塞进不合规的重做，重建被拒，投影不变', async () => {
  const { store, path, cleanup } = await tempLedger({ now: () => T0 })
  cleanups.push(cleanup)
  put(store, made('t-1', flow()))
  finish(store, 't-1')
  const before = store.snapshot()
  const db = await openDatabase(path)
  const bad = rework('t-1', 5)
  db.prepare(
    'INSERT INTO events (ts, type, workspace, task_id, actor, payload_json) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(new Date(T0).toISOString(), bad.type, WS, 't-1', 'hub', JSON.stringify(bad.payload))
  db.close()
  const r = store.rebuild()
  expect(r).toMatchObject({ ok: false, error: { code: 'ledger_inconsistent' } })
  expect(store.snapshot()).toEqual(before)
})

test('上一版的库：只补两列、不重放，结果和从头重建相同，表和索引与新建的库一致', async () => {
  const { store, path, cleanup } = await tempLedger({ now: () => T0 })
  cleanups.push(cleanup)
  put(store, made('t-1', undefined), 'user')
  finish(store, 't-1')
  put(store, made('t-2', undefined), 'user')
  failTask(store, 't-2')
  const fresh = store.snapshot()
  store.close()
  const names = async (p: string) => {
    const db = await openDatabase(p)
    const rows = db.prepare('SELECT type, name FROM sqlite_master ORDER BY type, name').all()
    const cols = db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]
    db.close()
    return [rows, cols.map((c) => c.name)]
  }
  const want = await names(path)
  // 退回上一版的样子：没有这两列，也没有按运行找任务的索引。
  const db = await openDatabase(path)
  db.exec('DROP INDEX tasks_flow_run')
  for (const c of ['basis_kind', 'flow_run']) db.exec(`ALTER TABLE tasks DROP COLUMN ${c}`)
  db.close()
  const upgraded = await openLedger(path, { now: () => T0 })
  cleanups.unshift(() => upgraded.close())
  expect(upgraded.snapshot()).toEqual(fresh)
  expect(await names(path)).toEqual(want)
  must(upgraded.rebuild())
  expect(upgraded.snapshot()).toEqual(fresh)
})
