import { afterEach, describe, expect, test } from 'bun:test'
import { openDatabase, UNAVAILABLE_KNOWLEDGE } from '@raindown/core'
import type { EventInput, LedgerStore } from '../src/index.ts'
import { SecretRedactor } from '../src/secrets/redactor.ts'
import {
  claimIdOf,
  contract,
  createDelivery,
  deliveryDrafts,
  drafts,
  generalChecks,
  must,
  pinnedGeneral,
  startTask,
  submissionIdOf,
  sys,
  tempLedger,
  WS,
} from './ledger-helpers.ts'

/**
 * 交付任务的账本（add-delivery-tasks 第 2 节，design D4、D9、D10）：投影、先核种类再判状态、
 * 身份与关联的校验、整批回滚、重放与脱敏。交付建任务入口在第 4 节，这里直接写合法事件。
 */

let cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups) c()
  cleanups = []
})

async function ledger(opts: Parameters<typeof tempLedger>[0] = {}) {
  const t = await tempLedger(opts)
  cleanups.push(t.cleanup)
  return t
}

const user = { actor: 'user' }
const hub = { actor: 'hub' }

/** 写入失败时返回错误码；成功返回 null。 */
const codeOf = (r: { ok: boolean; error?: { code: string } }) =>
  r.ok ? null : (r.error?.code ?? 'unknown')

/** 断言这次写入被拒绝，且账本序号与任务状态都没变。 */
function expectRejected(
  store: LedgerStore,
  id: string,
  write: () => { ok: boolean; error?: { code: string } },
  code?: string,
) {
  const seq = store.seq()
  const status = store.getTask(id)?.status
  const r = write()
  expect(r.ok).toBe(false)
  if (code !== undefined) expect(codeOf(r)).toBe(code)
  expect(store.seq()).toBe(seq)
  expect(store.getTask(id)?.status).toBe(status)
}

/** 建一个交付任务并让本人领取；同一账本里多个任务用不同的 n 区分领取与提交编号。 */
function claimed(store: LedgerStore, id = 't_d', n = 1) {
  createDelivery(store, id)
  const d = deliveryDrafts(id, { claim: claimIdOf(n), submission: submissionIdOf(n) })
  must(store.append(d['task.claimed'], user))
  return d
}

/** 领取并交一份结果单（submitted + checked 同批）。 */
function verifying(store: LedgerStore, id = 't_d', n = 1) {
  const d = claimed(store, id, n)
  must(
    store.appendMany([d['task.submitted'], d['task.checked']], {
      actor: 'user',
      actors: ['user', 'hub'],
    }),
  )
  return d
}

describe('建任务：固定的约定副本与负责人', () => {
  test('投影保存固定副本，任务视图原样还原；重建后相同', async () => {
    const { store } = await ledger()
    createDelivery(store, 't_d')
    expect(store.getTask('t_d')).toMatchObject({
      status: 'queued',
      contract: { kind: 'delivery', owner: 'user', deliverable: 'general' },
      deliverable: pinnedGeneral,
      claim: null,
      attempt: 0,
    })
    must(store.rebuild())
    expect(store.getTask('t_d')?.deliverable).toEqual(pinnedGeneral)
  })

  test('交付任务不带副本、副本版本不符、名字不符、负责人不是本人，都被拒绝；托管任务不能带副本', async () => {
    const { store } = await ledger()
    const created = deliveryDrafts('t_d')['task.created']
    const write = (payload: Record<string, unknown>) =>
      store.append({ ...created, payload: { ...created.payload, ...payload } } as EventInput, user)
    expect(codeOf(write({ deliverable: undefined }))).toBe('invalid_event')
    expect(codeOf(write({ deliverable: { ...pinnedGeneral, version: '0123456789abcdef' } }))).toBe(
      'invalid_event',
    )
    expect(
      codeOf(
        write({
          deliverable: {
            ...pinnedGeneral,
            spec: { ...pinnedGeneral.spec, title: '改过的标题' },
          },
        }),
      ),
    ).toBe('invalid_event')
    expect(codeOf(write({ deliverable: { ...pinnedGeneral, name: 'other' } }))).toBe(
      'invalid_event',
    )
    expect(
      codeOf(write({ contract: { ...created.payload.contract, owner: 'agent:claude' } })),
    ).toBe('owner_not_allowed')
    const managed = store.append(
      {
        ...drafts('t_m')['task.created'],
        payload: {
          contract: contract(),
          deliverable: pinnedGeneral,
          knowledge: UNAVAILABLE_KNOWLEDGE,
        },
      } as EventInput,
      user,
    )
    expect(codeOf(managed)).toBe('invalid_event')
    expect(store.seq()).toBe(0)
  })
})

describe('先核种类、再判状态', () => {
  test('交付任务不能被派工：queued 时写 task.started、lease.granted 都得 wrong_task_kind', async () => {
    const { store } = await ledger()
    createDelivery(store, 't_d')
    const d = drafts('t_d')
    expectRejected(store, 't_d', () => store.append(d['task.started'], sys), 'wrong_task_kind')
    expectRejected(store, 't_d', () => store.append(d['lease.granted'], sys), 'wrong_task_kind')
    // 节点派工的组合写法（started + lease.granted 同批）整批回滚。
    expectRejected(
      store,
      't_d',
      () => store.appendMany([d['task.started'], d['lease.granted']], sys),
      'wrong_task_kind',
    )
    expect(store.activeLease('t_d')).toBeNull()
    expect(store.taskEvents('t_d').map((e) => e.type)).toEqual(['task.created'])
  })

  test('交付任务不接受托管专用的其他事件（验收中、完成、策略变化、PR 订阅）', async () => {
    const { store } = await ledger()
    claimed(store)
    const d = drafts('t_d')
    for (const draft of [d['task.verifying'], d['task.done'], d['task.cancel_requested']]) {
      expectRejected(store, 't_d', () => store.append(draft, sys), 'wrong_task_kind')
    }
    expectRejected(
      store,
      't_d',
      () =>
        store.append(
          {
            type: 'pr.subscribed',
            task_id: 't_d',
            workspace: WS,
            payload: { pr: 'https://github.com/o/r/pull/1', role: 'author' },
          } as EventInput,
          hub,
        ),
      'wrong_task_kind',
    )
  })

  test('托管任务不接受交付专用事件：不能被领取、不能被退回', async () => {
    const { store } = await ledger()
    must(store.append(drafts('t_m')['task.created'], user))
    const dd = deliveryDrafts('t_m')
    expectRejected(store, 't_m', () => store.append(dd['task.claimed'], user), 'wrong_task_kind')
    startTask(store, 't_m')
    must(store.append(drafts('t_m')['task.verifying'], { actor: 'node:n1' }))
    expectRejected(store, 't_m', () => store.append(dd['task.returned'], user), 'wrong_task_kind')
    expectRejected(store, 't_m', () => store.append(dd['task.accepted'], user), 'wrong_task_kind')
  })

  test('交付任务被领取：只有 task.claimed，没有 task.started；写开始时间、不增 attempt', async () => {
    const { store } = await ledger()
    claimed(store)
    const task = store.getTask('t_d')
    expect(task).toMatchObject({
      status: 'running',
      attempt: 0,
      claim: {
        claim_id: claimIdOf(1),
        claimant: 'user',
        credential: { kind: 'user' },
        due_at: null,
        state: 'active',
        end_reason: null,
      },
    })
    expect(task?.started_at).not.toBeNull()
    expect(store.taskEvents('t_d').map((e) => e.type)).toEqual(['task.created', 'task.claimed'])
  })

  test('等验收时报失败：交付任务被拒，托管任务照常成功', async () => {
    const { store } = await ledger()
    verifying(store)
    expectRejected(
      store,
      't_d',
      () => store.append(deliveryDrafts('t_d')['task.failed'], user),
      'invalid_transition',
    )
    must(store.append(drafts('t_m')['task.created'], user))
    startTask(store, 't_m')
    must(store.append(drafts('t_m')['task.verifying'], { actor: 'node:n1' }))
    must(store.append(drafts('t_m')['task.failed'], user))
    expect(store.getTask('t_m')?.status).toBe('failed')
  })

  test('交付任务的收件箱条目照常开关：带任务编号的 created / closed 写入成功，重建成功', async () => {
    const { store } = await ledger()
    claimed(store)
    must(
      store.append(
        {
          type: 'inbox.item_created',
          task_id: 't_d',
          workspace: WS,
          payload: {
            item_id: 'blk.1',
            level: 'interrupt',
            source: 'task',
            source_ref: 't_d',
            reason: 'question',
            title: '要对比哪几家',
            body: '',
            actions: ['reply'],
          },
        },
        hub,
      ),
    )
    must(
      store.append(
        {
          type: 'inbox.item_closed',
          task_id: 't_d',
          workspace: WS,
          payload: { item_id: 'blk.1', reason: 'task_running' },
        },
        hub,
      ),
    )
    expect(store.getInboxItem('blk.1')?.state).toBe('closed')
    const before = store.snapshot({ includeSoft: false })
    must(store.rebuild())
    expect(store.snapshot({ includeSoft: false })).toEqual(before)
  })
})

describe('提问、回复与解除卡住', () => {
  test('不带租约字段的提问与卡住被接受（解析后 lease_held: false）', async () => {
    const { store } = await ledger()
    const d = claimed(store)
    must(store.append(d['task.blocked:question'], user))
    expect(store.getTask('t_d')?.blocked).toMatchObject({
      reason: 'question',
      basis: 'reported',
      lease_held: false,
      question: { recommended: '三家' },
    })
    must(store.appendMany([d['task.replied'], d['task.unblocked']], user))
    must(store.append(d['task.blocked:other'], user))
    expect(store.getTask('t_d')?.blocked).toMatchObject({
      reason: 'other',
      missing: '去年的销量表',
      lease_held: false,
    })
  })

  test('带 lease_held: true、prior_reason 或其他节点字段的卡住被拒', async () => {
    const { store } = await ledger()
    const d = claimed(store)
    const q = d['task.blocked:question']
    for (const extra of [
      { lease_held: true },
      { prior_reason: 'awaiting_approval' },
      { node_id: 'n1' },
      { session: 'sess-1' },
      { tail: ['x'] },
      { request_id: 'req-1' },
      { diff_stat: '1 file' },
    ]) {
      expectRejected(store, 't_d', () =>
        store.append({ ...q, payload: { ...q.payload, ...extra } } as EventInput, user),
      )
    }
    // 只有进行中能提问；非提问、非其他的原因不接受。
    expectRejected(store, 't_d', () =>
      store.append({ ...q, payload: { ...q.payload, reason: 'crashed' } } as EventInput, user),
    )
  })

  test('没有领取的交付任务不能解除卡住（故障夹具让领取失效）', async () => {
    const { store, path } = await ledger()
    const d = claimed(store)
    must(store.append(d['task.blocked:question'], user))
    must(store.append(d['task.replied'], user))
    // 故障夹具：绕过事件直接让领取失效（正常路径下领取只在终态结束）。
    const db = await openDatabase(path)
    db.prepare("UPDATE task_claims SET state = 'ended', end_reason = 'cancelled'").run()
    db.close()
    expectRejected(
      store,
      't_d',
      () => store.append(d['task.unblocked'], user),
      'invalid_transition',
    )
    expect(store.getTask('t_d')?.status).toBe('blocked')
  })

  test('合法的回复：replied 与 unblocked 同批原子写入，回复随即送达', async () => {
    const { store } = await ledger()
    const d = claimed(store)
    must(store.append(d['task.blocked:question'], user))
    const events = must(store.appendMany([d['task.replied'], d['task.unblocked']], user))
    expect(events.map((e) => e.seq)).toEqual([events[0]?.seq ?? 0, (events[0]?.seq ?? 0) + 1])
    expect(store.getTask('t_d')).toMatchObject({ status: 'running', blocked: null })
    expect(store.taskReplies('t_d')).toMatchObject([{ state: 'delivered', text: '三家就行' }])
    // 同批里第二条不合法（回复编号对不上）时，第一条也不留下。
    must(store.append(d['task.blocked:question'], user))
    const r2 = deliveryDrafts('t_d', { reply: 'r-t_d-2' })
    expectRejected(store, 't_d', () =>
      store.appendMany(
        [r2['task.replied'], { ...r2['task.unblocked'], payload: { reply_id: 'r-other' } }],
        user,
      ),
    )
    expect(store.taskReplies('t_d')).toHaveLength(1)
  })
})

describe('冒名与不合法的写入整批回滚', () => {
  /** 一批里先放一条合法事件，再放不合法的那条：整批都不写。 */
  function rejectBatch(
    store: LedgerStore,
    good: EventInput,
    goodActor: string,
    bad: EventInput,
    badActor: string,
    code: string,
  ) {
    expectRejected(
      store,
      't_d',
      () => store.appendMany([good, bad], { actor: goodActor, actors: [goodActor, badActor] }),
      code,
    )
  }
  const noteInbox = (n: number): EventInput => ({
    type: 'inbox.item_created',
    task_id: 't_d',
    workspace: WS,
    payload: {
      item_id: `blk.x${n}`,
      level: 'digest',
      source: 'task',
      source_ref: 't_d',
      title: '记一笔',
      body: '',
      actions: [],
    },
  })

  test('领取：领取人与自报 claimant 都伪造为 claude、截止时间非空、重复领取', async () => {
    const { store } = await ledger()
    createDelivery(store, 't_d')
    const c = deliveryDrafts('t_d')['task.claimed']
    rejectBatch(
      store,
      noteInbox(1),
      'hub',
      { ...c, payload: { ...c.payload, claimant: 'agent:claude' } } as EventInput,
      'agent:claude',
      'actor_mismatch',
    )
    rejectBatch(store, noteInbox(2), 'hub', c, 'agent:claude', 'actor_mismatch')
    rejectBatch(
      store,
      noteInbox(3),
      'hub',
      { ...c, payload: { ...c.payload, due_at: '2026-12-31T00:00:00.000Z' } } as EventInput,
      'user',
      'invalid_event',
    )
    expect(store.taskClaims('t_d')).toEqual([])
  })

  test('同一任务连续两次 task.claimed：第二次被拒，只有一条有效领取', async () => {
    const { store } = await ledger()
    claimed(store)
    const again = deliveryDrafts('t_d', { claim: claimIdOf(2) })['task.claimed']
    expectRejected(store, 't_d', () => store.append(again, user), 'invalid_transition')
    expect(store.taskClaims('t_d').map((c) => c.claim_id)).toEqual([claimIdOf(1)])
    expect(store.activeClaim('t_d')?.claim_id).toBe(claimIdOf(1))
  })

  test('交结果：非领取人提交、领取编号不对、约定版本不符、字段不在约定里', async () => {
    const { store } = await ledger()
    const d = claimed(store)
    const s = d['task.submitted']
    const checked = d['task.checked']
    // 非领取人（自报字段无从伪造领取人）。
    rejectBatch(store, s, 'agent:claude', checked, 'hub', 'actor_mismatch')
    expectRejected(store, 't_d', () => store.append(s, { actor: 'agent:claude' }), 'actor_mismatch')
    for (const payload of [
      { claim_id: claimIdOf(9) },
      { deliverable_version: '0123456789abcdef' },
      { fields: [{ name: 'nope', type: 'text', text: 'x' }] },
      { fields: [{ name: 'output', type: 'number', number: 1 }] },
      {
        fields: [
          { name: 'evidence', type: 'evidence', refs: [] },
          { name: 'output', type: 'text', text: 'x' },
        ],
      },
    ]) {
      expectRejected(
        store,
        't_d',
        () =>
          store.appendMany(
            [{ ...s, payload: { ...s.payload, ...payload } } as EventInput, checked],
            { actor: 'user', actors: ['user', 'hub'] },
          ),
        'invalid_event',
      )
    }
    expect(store.taskSubmissions('t_d')).toEqual([])
  })

  test('检查结果：空结果、与约定不对应、非 hub 写入、intake 未通过、人工确认提示语不符', async () => {
    const { store } = await ledger()
    const d = claimed(store)
    const s = d['task.submitted']
    const checked = d['task.checked']
    const withResults = (results: unknown) =>
      ({ ...checked, payload: { ...checked.payload, results } }) as EventInput
    const [intake, review] = generalChecks
    for (const bad of [
      withResults([]),
      withResults([intake]),
      withResults([review, intake]),
      withResults([{ ...intake, checker: 'human_confirm' }, review]),
      withResults([{ ...intake, phase: 'review' }, review]),
      withResults([
        {
          ...intake,
          outcome: 'fail',
          problems: [
            {
              target: 'field',
              field: 'output',
              label: '产出在哪',
              code: 'missing',
              message: '没填',
            },
          ],
        },
        review,
      ]),
      withResults([intake, { ...review, prompt: '随便看看' }]),
      withResults([
        intake,
        { index: 1, checker: 'human_confirm', phase: 'review', outcome: 'pass' },
      ]),
    ]) {
      rejectBatch(store, s, 'user', bad, 'hub', 'invalid_event')
    }
    rejectBatch(store, s, 'user', checked, 'user', 'actor_mismatch')
    expect(store.taskSubmissions('t_d')).toEqual([])
    must(store.appendMany([s, checked], { actor: 'user', actors: ['user', 'hub'] }))
    // 同一份结果单不能检查两次。
    expectRejected(store, 't_d', () => store.append(checked, hub), 'invalid_event')
  })

  test('签收：无检查记录就签收、self_confirmed 与身份不符、非负责人签收、提交编号不对', async () => {
    const { store } = await ledger()
    const d = claimed(store)
    const s = d['task.submitted']
    const accepted = d['task.accepted']
    rejectBatch(store, s, 'user', accepted, 'user', 'invalid_event')
    must(store.appendMany([s, d['task.checked']], { actor: 'user', actors: ['user', 'hub'] }))
    for (const [payload, actor, code] of [
      [{ self_confirmed: false }, 'user', 'invalid_event'],
      [{}, 'agent:claude', 'actor_mismatch'],
      [{ submission_id: submissionIdOf(9) }, 'user', 'invalid_event'],
    ] as const) {
      expectRejected(
        store,
        't_d',
        () =>
          store.append(
            { ...accepted, payload: { ...accepted.payload, ...payload } } as EventInput,
            {
              actor,
            },
          ),
        code,
      )
    }
    expectRejected(
      store,
      't_d',
      () => store.append(d['task.returned'], { actor: 'agent:claude' }),
      'actor_mismatch',
    )
  })

  test('卡住缺上报依据、解除卡住缺 reply_id、非失败时重试、非领取人报失败', async () => {
    const { store } = await ledger()
    const d = claimed(store)
    const q = d['task.blocked:question']
    const { basis: _basis, ...noBasis } = q.payload
    const inbox = (n: number) => noteInbox(n)
    rejectBatch(
      store,
      inbox(1),
      'hub',
      { ...q, payload: noBasis } as EventInput,
      'user',
      'invalid_event',
    )
    rejectBatch(
      store,
      inbox(2),
      'hub',
      { ...q, payload: { ...q.payload, basis: 'inferred' } } as EventInput,
      'user',
      'invalid_event',
    )
    rejectBatch(store, inbox(3), 'hub', q, 'agent:claude', 'actor_mismatch')
    rejectBatch(store, inbox(4), 'hub', d['task.requeued'], 'user', 'invalid_transition')
    rejectBatch(store, inbox(5), 'hub', d['task.failed'], 'agent:claude', 'actor_mismatch')
    rejectBatch(
      store,
      inbox(6),
      'hub',
      {
        ...d['task.failed'],
        payload: { message: 'x', result: { summary: 'x', executor: 'fake', node_id: 'n1' } },
      } as EventInput,
      'user',
      'invalid_event',
    )
    must(store.append(q, user))
    must(store.append(d['task.replied'], user))
    rejectBatch(
      store,
      inbox(7),
      'hub',
      { ...d['task.unblocked'], payload: {} },
      'user',
      'invalid_event',
    )
    expect(store.getTask('t_d')?.status).toBe('blocked')
    // 验收中也不能手动重试（只能从失败重试）。
    must(store.appendMany([d['task.unblocked']], user))
    must(
      store.appendMany([d['task.submitted'], d['task.checked']], {
        actor: 'user',
        actors: ['user', 'hub'],
      }),
    )
    rejectBatch(store, inbox(8), 'hub', d['task.requeued'], 'user', 'invalid_transition')
    expect(store.getTask('t_d')?.status).toBe('verifying')
  })

  test('回复、取消、重试只能由本人作出；取消不带结果与节点', async () => {
    const { store } = await ledger()
    const d = claimed(store)
    must(store.append(d['task.blocked:question'], user))
    expectRejected(store, 't_d', () => store.append(d['task.replied'], { actor: 'codex' }))
    expectRejected(store, 't_d', () =>
      store.append({ ...d['task.replied'], payload: { reply_id: 'r-x', kind: 'approve' } }, user),
    )
    expectRejected(store, 't_d', () => store.append(d['task.cancelled'], hub))
    expectRejected(store, 't_d', () =>
      store.append({ ...d['task.cancelled'], payload: { node_id: 'n1' } }, user),
    )
    must(store.append(d['task.cancelled'], user))
    expect(store.getTask('t_d')?.status).toBe('cancelled')
  })
})

describe('完整流程的投影', () => {
  test('交、退回、再交、签收：结果单状态、决定、领取结束原因与完成时间', async () => {
    const { store } = await ledger()
    const d = verifying(store)
    expect(store.pendingSubmission('t_d')).toMatchObject({
      submission_id: submissionIdOf(1),
      state: 'pending',
      checks: generalChecks,
      decision: null,
    })
    must(store.append(d['task.returned'], user))
    expect(store.getTask('t_d')).toMatchObject({
      status: 'running',
      claim: { claim_id: claimIdOf(1) },
    })
    expect(store.pendingSubmission('t_d')).toBeNull()

    const d2 = deliveryDrafts('t_d', { submission: submissionIdOf(2), key: 'ef' })
    must(
      store.appendMany([d2['task.submitted'], d2['task.checked']], {
        actor: 'user',
        actors: ['user', 'hub'],
      }),
    )
    must(
      store.append(
        { ...d2['task.accepted'], payload: { ...d2['task.accepted'].payload, note: '可以' } },
        user,
      ),
    )
    const task = store.getTask('t_d')
    expect(task).toMatchObject({ status: 'done', claim: null })
    expect(task?.finished_at).not.toBeNull()
    expect(store.taskSubmissions('t_d')).toMatchObject([
      {
        submission_id: submissionIdOf(1),
        state: 'returned',
        decision: { by: 'user', text: '少了对比结论' },
      },
      {
        submission_id: submissionIdOf(2),
        state: 'accepted',
        decision: { by: 'user', self_confirmed: true, text: '可以' },
      },
    ])
    // 对外视图不带提交键与摘要；查重读取带。
    expect(Object.keys(store.taskSubmissions('t_d')[0] ?? {})).not.toContain('submit_key')
    expect(
      store.submissionByKey('t_d', claimIdOf(1), d['task.submitted'].payload.submit_key),
    ).toMatchObject({ submission_id: submissionIdOf(1), digest: 'cd'.repeat(32) })
    expect(
      store.submissionByKey('t_d', claimIdOf(2), d['task.submitted'].payload.submit_key),
    ).toBeNull()
    expect(store.taskClaims('t_d')).toMatchObject([{ state: 'ended', end_reason: 'done' }])
    // 同一领取里同一个提交键不能再用。
    expect(store.activeClaim('t_d')).toBeNull()
  })

  test('同一领取里提交键重复被拒（即使退回后）', async () => {
    const { store } = await ledger()
    const d = verifying(store)
    must(store.append(d['task.returned'], user))
    const again = deliveryDrafts('t_d', { submission: submissionIdOf(2) })
    expectRejected(store, 't_d', () =>
      store.appendMany([again['task.submitted'], again['task.checked']], {
        actor: 'user',
        actors: ['user', 'hub'],
      }),
    )
  })

  test('验收中取消：待定结果单作废，领取以 cancelled 结束', async () => {
    const { store } = await ledger()
    const d = verifying(store)
    must(store.append(d['task.cancelled'], user))
    expect(store.taskSubmissions('t_d')).toMatchObject([{ state: 'void' }])
    expect(store.taskClaims('t_d')).toMatchObject([{ state: 'ended', end_reason: 'cancelled' }])
    expect(store.getTask('t_d')).toMatchObject({ status: 'cancelled', claim: null })
  })

  test('失败后手动重试：领取以 failed 结束，回到排队，重新领取是新编号', async () => {
    const { store } = await ledger()
    const d = claimed(store)
    must(store.append(d['task.failed'], user))
    expect(store.taskClaims('t_d')).toMatchObject([{ state: 'ended', end_reason: 'failed' }])
    expectRejected(store, 't_d', () =>
      store.append({ ...d['task.requeued'], payload: { reason: 'lease_expired' } }, user),
    )
    expectRejected(store, 't_d', () => store.append(d['task.requeued'], { actor: 'codex' }))
    must(store.append(d['task.requeued'], user))
    expect(store.getTask('t_d')).toMatchObject({ status: 'queued', finished_at: null, claim: null })
    // 旧编号不能再领，新编号可以。
    expectRejected(store, 't_d', () => store.append(d['task.claimed'], user))
    must(store.append(deliveryDrafts('t_d', { claim: claimIdOf(2) })['task.claimed'], user))
    expect(store.taskClaims('t_d').map((c) => [c.claim_id, c.state])).toEqual([
      [claimIdOf(1), 'ended'],
      [claimIdOf(2), 'active'],
    ])
    expect(store.getTask('t_d')?.attempt).toBe(0)
  })

  test('重建：完整流程的增量投影与重放结果一致', async () => {
    const { store } = await ledger()
    const d = verifying(store)
    must(store.append(d['task.returned'], user))
    must(store.append(d['task.blocked:question'], user))
    must(store.appendMany([d['task.replied'], d['task.unblocked']], user))
    const d2 = deliveryDrafts('t_d', { submission: submissionIdOf(2), key: 'ef' })
    must(
      store.appendMany([d2['task.submitted'], d2['task.checked']], {
        actor: 'user',
        actors: ['user', 'hub'],
      }),
    )
    must(store.append(d2['task.accepted'], user))
    const before = store.snapshot({ includeSoft: false })
    must(store.rebuild())
    expect(store.snapshot({ includeSoft: false })).toEqual(before)
    expect(before.task_claims).toHaveLength(1)
    expect(before.task_submissions).toHaveLength(2)
  })
})

describe('读取', () => {
  test('列表混合两种任务：按种类筛选在分页之前', async () => {
    const { store } = await ledger()
    must(store.append(drafts('t_m1')['task.created'], user))
    createDelivery(store, 't_d1')
    must(store.append(drafts('t_m2')['task.created'], user))
    createDelivery(store, 't_d2')
    expect(store.listTasks().map((t) => t.id)).toEqual(['t_d2', 't_m2', 't_d1', 't_m1'])
    expect(store.listTasks({ kind: 'delivery' }).map((t) => t.id)).toEqual(['t_d2', 't_d1'])
    expect(store.listTasks({ kind: 'managed', limit: 1 }).map((t) => t.id)).toEqual(['t_m2'])
    expect(store.listTasks({ kind: 'delivery', limit: 1, offset: 1 }).map((t) => t.id)).toEqual([
      't_d1',
    ])
  })

  test('完成列：按结束时间倒序，先按项目过滤再取 50 张', async () => {
    const { store } = await ledger()
    // ws/b 的 3 张先结束，ws/demo 的 55 张后结束：全局最近 50 张里没有 ws/b。
    for (let i = 0; i < 3; i++) {
      const d = deliveryDrafts(`b${i}`, { ws: 'ws/b' })
      must(store.append(d['task.created'], user))
      must(store.append(d['task.cancelled'], user))
    }
    for (let i = 0; i < 55; i++) {
      const id = `a${i}`
      must(store.append(drafts(id)['task.created'], user))
      if (i % 2 === 0) must(store.append(drafts(id)['task.cancelled'], user))
      else {
        startTask(store, id)
        must(store.append(drafts(id)['task.done'], { actor: 'node:n1' }))
      }
    }
    createDelivery(store, 'open1')
    const all = store.recentFinishedTasks()
    expect(all).toHaveLength(50)
    expect(all[0]?.id).toBe('a54')
    expect(all.some((t) => t.workspace === 'ws/b')).toBe(false)
    expect(store.recentFinishedTasks({ workspace: 'ws/b' }).map((t) => t.id)).toEqual([
      'b2',
      'b1',
      'b0',
    ])
    expect(store.recentFinishedTasks({ workspace: WS, limit: 2 }).map((t) => t.id)).toEqual([
      'a54',
      'a53',
    ])
  })
})

describe('脱敏', () => {
  const SECRET = 'plainvalue-zq81x'

  test('结论、文本字段、退回原因与签收备注里的已登记值在原始事件与投影里都被遮蔽，摘要不变', async () => {
    const names = new SecretRedactor()
    names.add('secrets.demo', SECRET)
    const { store } = await ledger({ redact: names.redact })
    expect(store.containsKnownSecret(`前缀 ${SECRET}`)).toBe(true)
    expect(store.containsKnownSecret('没有密钥')).toBe(false)
    const d = claimed(store)
    const s = d['task.submitted']
    must(
      store.appendMany(
        [
          {
            ...s,
            payload: {
              ...s.payload,
              summary: `结论里带 ${SECRET}`,
              fields: [
                { name: 'output', type: 'text', text: `文本里带 ${SECRET}` },
                ...s.payload.fields.slice(1),
              ],
            },
          },
          d['task.checked'],
        ],
        { actor: 'user', actors: ['user', 'hub'] },
      ),
    )
    must(
      store.append(
        {
          ...d['task.returned'],
          payload: { ...d['task.returned'].payload, reason: `原因 ${SECRET}` },
        },
        user,
      ),
    )
    const d2 = deliveryDrafts('t_d', { submission: submissionIdOf(2), key: 'ef' })
    must(
      store.appendMany([d2['task.submitted'], d2['task.checked']], {
        actor: 'user',
        actors: ['user', 'hub'],
      }),
    )
    must(
      store.append(
        {
          ...d2['task.accepted'],
          payload: { ...d2['task.accepted'].payload, note: `备注 ${SECRET}` },
        },
        user,
      ),
    )
    const raw = JSON.stringify(store.taskEvents('t_d'))
    expect(raw).not.toContain(SECRET)
    expect(raw).toContain('[secret:secrets.demo]')
    const projected = JSON.stringify(store.taskSubmissions('t_d'))
    expect(projected).not.toContain(SECRET)
    expect(store.taskSubmissions('t_d')[0]).toMatchObject({
      summary: '结论里带 [secret:secrets.demo]',
      fields: [{ name: 'output', text: '文本里带 [secret:secrets.demo]' }, { name: 'evidence' }],
      decision: { text: '原因 [secret:secrets.demo]' },
    })
    expect(store.taskSubmissions('t_d')[1]?.decision?.text).toBe('备注 [secret:secrets.demo]')
    // 摘要在脱敏前计算，不被改动。
    const submitted = store.taskEvents('t_d').find((e) => e.type === 'task.submitted')
    expect(submitted?.type === 'task.submitted' && submitted.payload.digest).toBe('cd'.repeat(32))
    expect(store.submissionByKey('t_d', claimIdOf(1), s.payload.submit_key)?.digest).toBe(
      'cd'.repeat(32),
    )
    // 重放后同样遮蔽。
    must(store.rebuild())
    expect(JSON.stringify(store.taskSubmissions('t_d'))).not.toContain(SECRET)
  })

  test('合法、无密钥的长文本原样入账：按码点限长，4000 个表情的文本字段与 2000 个表情的结论不被截短', async () => {
    const { store } = await ledger()
    const d = claimed(store)
    const s = d['task.submitted']
    const text = '😀'.repeat(4000)
    const summary = '𠀀'.repeat(2000)
    must(
      store.appendMany(
        [
          {
            ...s,
            payload: {
              ...s.payload,
              summary,
              fields: [{ name: 'output', type: 'text', text }, ...s.payload.fields.slice(1)],
            },
          },
          d['task.checked'],
        ],
        { actor: 'user', actors: ['user', 'hub'] },
      ),
    )
    const reason = '😀'.repeat(2000)
    must(
      store.append(
        { ...d['task.returned'], payload: { ...d['task.returned'].payload, reason } },
        user,
      ),
    )
    const [sub] = store.taskSubmissions('t_d')
    expect(sub?.summary).toBe(summary)
    expect(sub?.fields[0]).toEqual({ name: 'output', type: 'text', text })
    expect(sub?.decision?.text).toBe(reason)
    const submitted = store.taskEvents('t_d').find((e) => e.type === 'task.submitted')
    expect(submitted?.type === 'task.submitted' && submitted.payload.summary).toBe(summary)
  })

  test('约定副本里出现已登记值时，名单替换改动了副本，版本对不上而被拒', async () => {
    const names = new SecretRedactor()
    names.add('secrets.demo', SECRET)
    const { store } = await ledger({ redact: names.redact })
    const spec = { ...pinnedGeneral.spec, description: `说明 ${SECRET}` }
    const { deliverableVersion } = await import('@raindown/core')
    const created = deliveryDrafts('t_d')['task.created']
    const r = store.append(
      {
        ...created,
        payload: {
          ...created.payload,
          deliverable: { name: 'general', version: deliverableVersion(spec), spec },
        },
      } as EventInput,
      user,
    )
    expect(codeOf(r)).toBe('invalid_event')
    expect(store.seq()).toBe(0)
  })
})

describe('验收修正', () => {
  /** 用另一个连接直接改账本文件（故障夹具）。 */
  async function tamper(path: string, sql: string, ...params: (string | number)[]) {
    const db = await openDatabase(path)
    db.prepare(sql).run(...params)
    db.close()
  }
  const endClaims = (path: string) =>
    tamper(path, "UPDATE task_claims SET state = 'ended', end_reason = 'cancelled'")

  /** 写入被拒，且序号与全部投影都不变。 */
  function expectUntouched(
    store: LedgerStore,
    write: () => { ok: boolean; error?: { code: string } },
    code: string,
  ) {
    const seq = store.seq()
    const before = store.snapshot()
    const r = write()
    expect(codeOf(r)).toBe(code)
    expect(store.seq()).toBe(seq)
    expect(store.snapshot()).toEqual(before)
  }

  test('本人经 cli、web、telegram 回复：同批送达、渠道保留、重建一致；渠道不认识、作者不是本人都整批回滚', async () => {
    const { store } = await ledger()
    for (const [i, via] of (['cli', 'web', 'telegram'] as const).entries()) {
      const id = `t_${via}`
      const d = claimed(store, id, i + 1)
      must(store.append(d['task.blocked:question'], user))
      must(
        store.appendMany(
          [
            { ...d['task.replied'], payload: { ...d['task.replied'].payload, via } },
            d['task.unblocked'],
          ],
          user,
        ),
      )
      expect(store.getTask(id)?.status).toBe('running')
      expect(store.taskReplies(id)).toMatchObject([{ state: 'delivered' }])
      const replied = store.taskEvents(id).find((e) => e.type === 'task.replied')
      expect(replied?.type === 'task.replied' && replied.payload.via).toBe(via)
    }
    const before = store.snapshot({ includeSoft: false })
    must(store.rebuild())
    expect(store.snapshot({ includeSoft: false })).toEqual(before)

    const d = claimed(store, 't_forged', 9)
    must(store.append(d['task.blocked:question'], user))
    const forged = {
      ...d['task.replied'],
      payload: { ...d['task.replied'].payload, via: 'mcp' },
    }
    expectUntouched(
      store,
      () => store.appendMany([forged as EventInput, d['task.unblocked']], { actor: 'user' }),
      'invalid_event',
    )
    expectUntouched(
      store,
      () => store.appendMany([d['task.replied'], d['task.unblocked']], { actor: 'codex' }),
      'actor_mismatch',
    )
    expect(store.getTask('t_forged')?.status).toBe('blocked')
  })

  test('领取失效后不能退回、检查、回复（不能留下无人持有的进行中、验收中、卡住），正常取消仍可用', async () => {
    // 已交且已检查：退回被拒。
    const a = await ledger()
    const da = verifying(a.store, 't_a')
    await endClaims(a.path)
    expectUntouched(a.store, () => a.store.append(da['task.returned'], user), 'invalid_transition')
    must(a.store.append(da['task.cancelled'], user))
    expect(a.store.getTask('t_a')?.status).toBe('cancelled')

    // 已交未检查：检查被拒。
    const b = await ledger()
    const db = claimed(b.store, 't_b')
    must(b.store.append(db['task.submitted'], user))
    await endClaims(b.path)
    expectUntouched(b.store, () => b.store.append(db['task.checked'], hub), 'invalid_transition')
    must(b.store.append(db['task.cancelled'], user))

    // 提问后：回复被拒。
    const c = await ledger()
    const dc = claimed(c.store, 't_c')
    must(c.store.append(dc['task.blocked:question'], user))
    await endClaims(c.path)
    expectUntouched(c.store, () => c.store.append(dc['task.replied'], user), 'invalid_transition')
    must(c.store.append(dc['task.cancelled'], user))
    expect(c.store.getTask('t_c')?.status).toBe('cancelled')
  })

  test('从排队同批先合法领取再冒名提交：actor_mismatch，序号与全部投影不变', async () => {
    const { store } = await ledger()
    createDelivery(store, 't_d')
    const d = deliveryDrafts('t_d')
    expectUntouched(
      store,
      () =>
        store.appendMany([d['task.claimed'], d['task.submitted']], {
          actor: 'user',
          actors: ['user', 'agent:claude'],
        }),
      'actor_mismatch',
    )
    expect(store.getTask('t_d')).toMatchObject({ status: 'queued', claim: null })
  })

  describe('重建拒绝正常写入会拒绝的交付历史', () => {
    /** 在合法历史后直接插入一条事件（绕过写入校验），重建必须失败并保留原投影与序号。 */
    async function injectAndRebuild(
      prepare: (store: LedgerStore) => void,
      row: { type: string; task_id: string; actor: string; payload: unknown },
    ) {
      const { store, path } = await ledger()
      prepare(store)
      const before = store.snapshot()
      await tamper(
        path,
        'INSERT INTO events (ts, type, workspace, task_id, actor, payload_json) VALUES (?, ?, ?, ?, ?, ?)',
        '2026-10-24T09:00:00.000Z',
        row.type,
        WS,
        row.task_id,
        row.actor,
        JSON.stringify(row.payload),
      )
      const seq = store.seq()
      const r = store.rebuild()
      expect(codeOf(r)).toBe('ledger_inconsistent')
      expect(!r.ok && (r.error.details as { seq?: number }).seq).toBe(seq)
      expect(store.seq()).toBe(seq)
      expect(store.snapshot()).toEqual(before)
    }
    const d = deliveryDrafts('t_d')

    test('结构不合法：凭据带多余字段的领取', async () => {
      await injectAndRebuild((s) => createDelivery(s, 't_d'), {
        type: 'task.claimed',
        task_id: 't_d',
        actor: 'user',
        payload: { ...d['task.claimed'].payload, credential: { kind: 'user', role: 'x' } },
      })
    })

    test('结构不合法：摘要格式不对的提交', async () => {
      await injectAndRebuild((s) => claimed(s), {
        type: 'task.submitted',
        task_id: 't_d',
        actor: 'user',
        payload: { ...d['task.submitted'].payload, digest: 'bad' },
      })
    })

    test('结构不合法：交付建任务的副本带多余字段', async () => {
      await injectAndRebuild(() => {}, {
        type: 'task.created',
        task_id: 't_d',
        actor: 'user',
        payload: { ...d['task.created'].payload, deliverable: { ...pinnedGeneral, extra: 1 } },
      })
    })

    test('错种类：交付任务上的派工', async () => {
      await injectAndRebuild((s) => createDelivery(s, 't_d'), {
        type: 'task.started',
        task_id: 't_d',
        actor: 'hub',
        payload: drafts('t_d')['task.started'].payload,
      })
    })

    test('冒名：非领取人的提交', async () => {
      await injectAndRebuild((s) => claimed(s), {
        type: 'task.submitted',
        task_id: 't_d',
        actor: 'agent:claude',
        payload: d['task.submitted'].payload,
      })
    })
  })

  test('终态的交付任务收到 task.input_added：单写与批写都得 wrong_task_kind', async () => {
    const { store } = await ledger()
    const failed = claimed(store, 't_f')
    must(store.append(failed['task.failed'], user))
    const done = verifying(store, 't_ok', 2)
    must(store.append(done['task.accepted'], user))
    for (const id of ['t_f', 't_ok']) {
      const input = {
        type: 'task.input_added',
        task_id: id,
        workspace: WS,
        payload: { source: 'pr', pr_event_seq: 1 },
      } as const
      expectUntouched(store, () => store.append(input, hub), 'wrong_task_kind')
      const note = {
        type: 'inbox.item_created',
        task_id: id,
        workspace: WS,
        payload: {
          item_id: `blk.${id}`,
          level: 'digest',
          source: 'task',
          source_ref: id,
          title: '记一笔',
          body: '',
          actions: [],
        },
      } as EventInput
      expectUntouched(store, () => store.appendMany([note, input], hub), 'wrong_task_kind')
    }
  })

  test('约定副本的人工确认参数类型不对：invalid_event，不抛异常、不回显值', async () => {
    const { store } = await ledger()
    const created = deliveryDrafts('t_d')['task.created']
    const spec = {
      ...pinnedGeneral.spec,
      checks: [
        pinnedGeneral.spec.checks[0],
        { checker: 'human_confirm', params: { prompt: 98765 } },
      ],
    }
    const r = store.append(
      {
        ...created,
        payload: { ...created.payload, deliverable: { ...pinnedGeneral, spec } },
      } as EventInput,
      user,
    )
    expect(codeOf(r)).toBe('invalid_event')
    expect(r.ok ? '' : r.error.message).not.toContain('98765')
    expect(store.seq()).toBe(0)
  })

  test('约定副本检查参数里的 __proto__ 自有键经过 store 也被拒绝', async () => {
    const { store } = await ledger()
    const text = JSON.stringify(deliveryDrafts('t_d')['task.created']).replace(
      '"params":{"fields":["output"]}',
      '"params":{"__proto__":{"x":1},"fields":["output"]}',
    )
    expect(text).toContain('"__proto__"')
    const r = store.append(JSON.parse(text) as EventInput, user)
    expect(codeOf(r)).toBe('invalid_event')
    expect(store.seq()).toBe(0)
  })
})
