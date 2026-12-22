import { afterEach, describe, expect, test } from 'bun:test'
import {
  type LedgerEvent,
  ok,
  openDatabase,
  TRIAL_DELIVERABLE,
  trialDecoyContract,
  trialMainContract,
} from '@raindown/core'
import type { AppendOptions, EventInput, LedgerStore, SnapshotWriter } from '../src/ledger/store.ts'
import { claimIdOf, contract, must, tempLedger, WS } from './ledger-helpers.ts'
import {
  createdDraft,
  minutes,
  overdueDraft,
  releaseDraft,
  roleClaimDraft,
  T0,
} from './wake-ledger-fixtures.ts'

/**
 * 账本里的叫醒计划与没人来领（add-bot-access 1C.1–1C.4；task-ledger "入队事件的叫醒计划"
 * "没人来领的事件"）。只测账本：直接写草稿，时间用固定时钟和每次写入的 `at`。
 */

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups.splice(0)) c()
})

/** 账本时钟固定在 `clock.t`，测试手动推进。 */
async function ledger() {
  const clock = { t: T0 }
  const l = await tempLedger({ now: () => clock.t })
  cleanups.push(l.cleanup)
  return { store: l.store, clock, path: l.path }
}

/** 写入应被拒：返回错误码，并断言账本序号与投影都不变。 */
function rejected(store: LedgerStore, drafts: EventInput[], o: AppendOptions): string {
  const seq = store.seq()
  const before = store.snapshot()
  const r = store.appendMany(drafts, o)
  expect(r.ok).toBe(false)
  expect(store.seq()).toBe(seq)
  expect(store.snapshot()).toEqual(before)
  return r.ok ? 'ok' : r.error.code
}

const plan = (role: string, pickup_minutes = 30) => ({ role, pickup_minutes })

/** 指给 aa 的任务被 aa 领走：返回任务编号。 */
function claimedByAa(store: LedgerStore, id: string, n: number, at = T0) {
  must(store.append(createdDraft(id, { assignee: 'aa' }), { actor: 'user', at }))
  must(store.append(roleClaimDraft(id, 'aa', n, at + minutes(60)), { actor: 'role:aa', at }))
  return id
}

describe('入队事件的叫醒计划：账本校验（D8"夹带与校验"）', () => {
  test('正向对照：本人建单、本人重试、本人放回、试单主任务都能带合规的计划，旧形态（不带）照常写入', async () => {
    const { store } = await ledger()
    must(
      store.append(createdDraft('t-a', { assignee: 'aa', plan: plan('aa', 1) }), { actor: 'user' }),
    )
    must(
      store.append(createdDraft('t-b', { assignee: 'aa', plan: plan('aa', 1440) }), {
        actor: 'user',
      }),
    )
    // 不带计划的旧形态：指派、没指派、托管任务都照常。
    must(store.append(createdDraft('t-c', { assignee: 'aa' }), { actor: 'user' }))
    must(store.append(createdDraft('t-d'), { actor: 'user' }))

    // 重试：aa 领走、报失败，本人重试时带计划。
    claimedByAa(store, 't-r', 1)
    must(
      store.append(
        { task_id: 't-r', workspace: WS, type: 'task.failed', payload: { message: '做不了' } },
        { actor: 'role:aa' },
      ),
    )
    // 中枢写的重新排队带计划：放宽只给带 automation 的建单（add-observations-and-triage D14）。
    expect(
      rejected(
        store,
        [
          {
            task_id: 't-r',
            workspace: WS,
            type: 'task.requeued',
            payload: { reason: 'manual', wake_plan: plan('aa', 5) },
          } as EventInput,
        ],
        { actor: 'hub' },
      ),
    ).toBe('actor_mismatch')
    const retried = must(
      store.append(
        {
          task_id: 't-r',
          workspace: WS,
          type: 'task.requeued',
          payload: { reason: 'manual', wake_plan: plan('aa', 5) },
        },
        { actor: 'user' },
      ),
    )
    expect(retried.type === 'task.requeued' && retried.payload.wake_plan).toEqual(plan('aa', 5))

    // 放回：原指派 aa → 本人转给 bb → 本人放回，计划的角色是原合同指派 aa。
    must(store.append(createdDraft('t-h', { assignee: 'aa' }), { actor: 'user' }))
    must(
      store.append(
        {
          task_id: 't-h',
          workspace: WS,
          type: 'task.handed_off',
          payload: {
            mode: 'reassign',
            from_claim_id: null,
            previous_claim_id: null,
            previous_claimant: null,
            stop_confirmed_claim_id: null,
            to_claim: {
              claim_id: claimIdOf(2),
              claimant: 'role:bb',
              due_at: new Date(T0 + minutes(60)).toISOString(),
            },
          },
        },
        { actor: 'user' },
      ),
    )
    // 放回给 bb 的计划不合规（不是原合同指派），给 aa 的合规。
    expect(rejected(store, [releaseDraft('t-h', 'bb', 2, plan('bb'))], { actor: 'user' })).toBe(
      'invalid_event',
    )
    must(store.append(releaseDraft('t-h', 'bb', 2, plan('aa', 7)), { actor: 'user' }))

    // 试单主任务可以带（只用于叫醒），对照任务不能带。
    const run = 'tr-000000000001'
    const trial = (decoyPlan: boolean): EventInput[] => [
      {
        type: 'task.created',
        task_id: 't-main',
        workspace: WS,
        payload: {
          contract: trialMainContract({
            workspace: WS,
            roleId: 'aa',
            runId: run,
            code: 'Ab12Cd',
            decoyId: 't-decoy',
          }),
          deliverable: TRIAL_DELIVERABLE,
          wake_plan: plan('aa', 1),
        },
      },
      {
        type: 'task.created',
        task_id: 't-decoy',
        workspace: WS,
        payload: {
          contract: trialDecoyContract({ workspace: WS, runId: run }),
          deliverable: TRIAL_DELIVERABLE,
          ...(decoyPlan ? { wake_plan: plan('aa', 1) } : {}),
        },
      },
    ]
    expect(rejected(store, trial(true), { actor: 'user' })).toBe('invalid_event')
    must(store.appendMany(trial(false), { actor: 'user' }))
    // 试单主任务带了计划也不进没人来领的候选。
    expect(store.pickupOverdueCandidates()).not.toContain('t-main')
  })

  test('不合规的叫醒计划都被拒，账本序号不变', async () => {
    const { store } = await ledger()
    const user = { actor: 'user' }
    // 没有指派却带它。
    expect(rejected(store, [createdDraft('t-1', { plan: plan('aa') })], user)).toBe('invalid_event')
    // role 与指派不同。
    expect(rejected(store, [createdDraft('t-1', { assignee: 'aa', plan: plan('bb') })], user)).toBe(
      'invalid_event',
    )
    // 写入者不是本人：角色、主管、中枢。
    for (const actor of ['role:aa', 'supervisor', 'hub']) {
      expect(
        rejected(store, [createdDraft('t-1', { assignee: 'aa', plan: plan('aa') })], { actor }),
      ).toBe('actor_mismatch')
    }
    // 分钟数为 0、1441、小数（事件模式拒绝）。
    for (const m of [0, 1441, 1.5]) {
      expect(
        rejected(store, [createdDraft('t-1', { assignee: 'aa', plan: plan('aa', m) })], user),
      ).toBe('invalid_event')
    }
    // 托管任务建单时带它。
    const managed = {
      type: 'task.created',
      task_id: 't-m',
      workspace: WS,
      payload: { contract: contract(), wake_plan: plan('aa') },
    } as EventInput
    expect(rejected(store, [managed], user)).toBe('invalid_event')
    must(
      store.append(
        { type: 'task.created', task_id: 't-m', workspace: WS, payload: { contract: contract() } },
        { actor: 'user' },
      ),
    )
    must(
      store.append(
        { type: 'task.cancelled', task_id: 't-m', workspace: WS, payload: {} },
        { actor: 'user' },
      ),
    )

    // 接管、转给角色带它（任务指给 aa、正被 aa 领着）。
    claimedByAa(store, 't-h', 1)
    const handoff = (
      mode: 'takeover' | 'reassign',
      to: { claimant: string; due_at: string | null },
    ) =>
      ({
        type: 'task.handed_off',
        task_id: 't-h',
        workspace: WS,
        payload: {
          mode,
          from_claim_id: claimIdOf(1),
          previous_claim_id: claimIdOf(1),
          previous_claimant: 'role:aa',
          stop_confirmed_claim_id: claimIdOf(1),
          to_claim: { claim_id: claimIdOf(9), ...to },
          wake_plan: plan('aa'),
        },
      }) as EventInput
    expect(rejected(store, [handoff('takeover', { claimant: 'user', due_at: null })], user)).toBe(
      'invalid_event',
    )
    expect(
      rejected(
        store,
        [
          handoff('reassign', {
            claimant: 'role:aa',
            due_at: new Date(T0 + minutes(60)).toISOString(),
          }),
        ],
        user,
      ),
    ).toBe('invalid_event')
    // 正向对照：去掉计划后同样的接管照常写入。
    const plain = handoff('takeover', { claimant: 'user', due_at: null })
    const { wake_plan: _p, ...payload } = plain.payload as Record<string, unknown>
    must(store.append({ ...plain, payload } as EventInput, user))
  })
})

describe('没人来领的事件（D13）', () => {
  test('到期写一条；不合规的写入都被拒、账本序号不变；领取后清空', async () => {
    const { store } = await ledger()
    const created = must(
      store.append(createdDraft('t-1', { assignee: 'aa', plan: plan('aa', 1) }), {
        actor: 'user',
        at: T0,
      }),
    )
    const q = created.seq
    const hub = (at: number) => ({ actor: 'hub', at })
    const due = T0 + minutes(1)

    // 时间早于期限。
    expect(rejected(store, [overdueDraft('t-1', q, 'aa')], hub(due - 1))).toBe('invalid_transition')
    // 写入者不是中枢。
    for (const actor of ['user', 'role:aa', 'supervisor']) {
      expect(rejected(store, [overdueDraft('t-1', q, 'aa')], { actor, at: due })).toBe(
        'actor_mismatch',
      )
    }
    // role 不符。
    expect(rejected(store, [overdueDraft('t-1', q, 'bb')], hub(due))).toBe('invalid_event')
    // queued_seq 不是最近一次入队（指到别的事件，或还不存在的序号）。
    must(
      store.append(createdDraft('t-other', { assignee: 'aa', plan: plan('aa', 1) }), {
        actor: 'user',
        at: T0,
      }),
    )
    expect(rejected(store, [overdueDraft('t-1', q + 1, 'aa')], hub(due))).toBe('invalid_event')
    expect(rejected(store, [overdueDraft('t-1', q + 50, 'aa')], hub(due))).toBe('invalid_event')

    // 截止时刻到达即算到期：写入，任务仍是待领，投影记下序号。
    const overdue = must(store.append(overdueDraft('t-1', q, 'aa'), hub(due)))
    expect(store.getTask('t-1')?.status).toBe('queued')
    expect(projectionSeq(store, 't-1')).toBe(overdue.seq)
    // 同一次入队写第二条。
    expect(rejected(store, [overdueDraft('t-1', q, 'aa')], hub(due + minutes(5)))).toBe(
      'invalid_event',
    )

    // 迟到的 aa 来领照常成功，记号被清空；进行中的任务不能再写。
    must(
      store.append(roleClaimDraft('t-1', 'aa', 1, due + minutes(60)), {
        actor: 'role:aa',
        at: due + 1,
      }),
    )
    expect(projectionSeq(store, 't-1')).toBeNull()
    expect(rejected(store, [overdueDraft('t-1', q, 'aa')], hub(due + minutes(10)))).toBe(
      'invalid_transition',
    )
  })

  test('没有叫醒计划的入队、试单主任务、托管任务都不能写', async () => {
    const { store } = await ledger()
    const hub = { actor: 'hub', at: T0 + minutes(2000) }
    const a = must(
      store.append(createdDraft('t-plain', { assignee: 'aa' }), { actor: 'user', at: T0 }),
    )
    expect(rejected(store, [overdueDraft('t-plain', a.seq, 'aa')], hub)).toBe('invalid_event')
    const b = must(store.append(createdDraft('t-free'), { actor: 'user', at: T0 }))
    expect(rejected(store, [overdueDraft('t-free', b.seq, 'aa')], hub)).toBe('invalid_event')

    const run = 'tr-000000000002'
    const [main] = must(
      store.appendMany(
        [
          {
            type: 'task.created',
            task_id: 't-main',
            workspace: WS,
            payload: {
              contract: trialMainContract({
                workspace: WS,
                roleId: 'aa',
                runId: run,
                code: 'Ab12Cd',
                decoyId: 't-decoy',
              }),
              deliverable: TRIAL_DELIVERABLE,
              wake_plan: plan('aa', 1),
            },
          },
          {
            type: 'task.created',
            task_id: 't-decoy',
            workspace: WS,
            payload: {
              contract: trialDecoyContract({ workspace: WS, runId: run }),
              deliverable: TRIAL_DELIVERABLE,
            },
          },
        ],
        { actor: 'user', at: T0 },
      ),
    ) as [LedgerEvent, LedgerEvent]
    expect(rejected(store, [overdueDraft('t-main', main.seq, 'aa')], hub)).toBe('invalid_event')

    const m = must(
      store.append(
        { type: 'task.created', task_id: 't-m', workspace: WS, payload: { contract: contract() } },
        { actor: 'user', at: T0 },
      ),
    )
    expect(rejected(store, [overdueDraft('t-m', m.seq, 'aa')], hub)).toBe('wrong_task_kind')
  })

  test('两次入队：第二次重新计时，第一次的不再写；再次入队清空记号；两次重建与运行中的投影相同', async () => {
    const { store } = await ledger()
    const hub = (at: number) => ({ actor: 'hub', at })
    const q1 = must(
      store.append(createdDraft('t-1', { assignee: 'aa', plan: plan('aa', 1) }), {
        actor: 'user',
        at: T0,
      }),
    ).seq
    must(store.append(overdueDraft('t-1', q1, 'aa'), hub(T0 + minutes(1))))
    const t1 = T0 + minutes(2)
    must(
      store.append(roleClaimDraft('t-1', 'aa', 1, t1 + minutes(60)), { actor: 'role:aa', at: t1 }),
    )
    const q2 = must(
      store.append(releaseDraft('t-1', 'aa', 1, plan('aa', 3)), { actor: 'user', at: t1 + 1 }),
    ).seq
    expect(projectionSeq(store, 't-1')).toBeNull()

    // 旧一轮的入队不再算；新一轮按 3 分钟重新计时。
    expect(rejected(store, [overdueDraft('t-1', q1, 'aa')], hub(t1 + minutes(10)))).toBe(
      'invalid_event',
    )
    expect(rejected(store, [overdueDraft('t-1', q2, 'aa')], hub(t1 + 1 + minutes(3) - 1))).toBe(
      'invalid_transition',
    )
    const second = must(store.append(overdueDraft('t-1', q2, 'aa'), hub(t1 + 1 + minutes(3))))
    expect(projectionSeq(store, 't-1')).toBe(second.seq)

    // 取消也离开待领、清空记号。
    const q3 = must(
      store.append(createdDraft('t-2', { assignee: 'aa', plan: plan('aa', 1) }), {
        actor: 'user',
        at: T0,
      }),
    ).seq
    must(store.append(overdueDraft('t-2', q3, 'aa'), hub(T0 + minutes(5))))
    must(
      store.append(
        { type: 'task.cancelled', task_id: 't-2', workspace: WS, payload: {} },
        { actor: 'user', at: T0 + minutes(6) },
      ),
    )
    expect(projectionSeq(store, 't-2')).toBeNull()

    const running = store.snapshot({ includeSoft: false })
    expect(running.tasks.some((r) => r.pickup_overdue_seq === second.seq)).toBe(true)
    for (let i = 0; i < 2; i++) {
      expect(store.rebuild().ok).toBe(true)
      expect(store.snapshot({ includeSoft: false })).toEqual(running)
    }
  })
})

describe('没人来领的候选（按投影找）', () => {
  test('只列待领、指派了角色、不是试单、本轮还没记过的交付任务；记过、领走、取消后都不再列', async () => {
    const { store } = await ledger()
    const at = { actor: 'user', at: T0 }
    const q = must(
      store.append(createdDraft('t-due', { assignee: 'aa', plan: plan('aa', 1) }), at),
    ).seq
    must(store.append(createdDraft('t-plain', { assignee: 'aa' }), at))
    must(store.append(createdDraft('t-free'), at))
    must(store.append(createdDraft('t-gone', { assignee: 'aa' }), at))
    must(
      store.append({ type: 'task.cancelled', task_id: 't-gone', workspace: WS, payload: {} }, at),
    )
    claimedByAa(store, 't-held', 1)
    must(
      store.append(
        { type: 'task.created', task_id: 't-m', workspace: WS, payload: { contract: contract() } },
        at,
      ),
    )
    // 没带计划的指派任务也是候选：是否有计划由写事务里的最近入队决定。
    expect(store.pickupOverdueCandidates()).toEqual(['t-due', 't-plain'])
    must(store.append(overdueDraft('t-due', q, 'aa'), { actor: 'hub', at: T0 + minutes(1) }))
    expect(store.pickupOverdueCandidates()).toEqual(['t-plain'])
  })
})

describe('写事务入口 withTaskSnapshot（1C.4）', () => {
  test('快照：事务内的注入时钟、即将分配的序号、最近一次入队与记号', async () => {
    const { store, clock } = await ledger()
    claimedByAa(store, 't-1', 1, T0)
    const release = must(
      store.append(releaseDraft('t-1', 'aa', 1, plan('aa', 2)), { actor: 'user', at: T0 + 5 }),
    )
    clock.t = T0 + minutes(7)
    const seen = must(
      store.withTaskSnapshot('t-1', (snap) =>
        ok({
          now: snap.now,
          next: snap.next_seq,
          queued: snap.last_queued?.seq,
          status: snap.task?.status,
          overdue: snap.pickup_overdue_seq,
        }),
      ),
    )
    expect(seen).toEqual({
      now: T0 + minutes(7),
      next: store.seq() + 1,
      queued: release.seq,
      status: 'queued',
      overdue: null,
    })
    // 不存在的任务：快照里没有任务、没有入队。
    const missing = must(
      store.withTaskSnapshot('t-none', (snap) => ok([snap.task, snap.last_queued])),
    )
    expect(missing).toEqual([null, null])
  })

  test('成功：写入用事务内时间；订阅者恰好收到一次通知，且在外层事务提交之后', async () => {
    const { store, clock, path } = await ledger()
    const q = must(
      store.append(createdDraft('t-1', { assignee: 'aa', plan: plan('aa', 1) }), {
        actor: 'user',
        at: T0,
      }),
    ).seq
    // 另开一条连接读同一个库：只有已提交的写入才看得见。订阅者里只记录，断言放在回调外。
    const other = await openDatabase(path)
    cleanups.unshift(() => other.close())
    const seen: { seq: number; maxSeq: unknown; overdue: unknown }[] = []
    store.subscribe((e) => {
      const max = other.prepare('SELECT MAX(seq) AS m FROM events').get() as { m: number }
      const row = other
        .prepare('SELECT pickup_overdue_seq AS s FROM tasks WHERE id = ?')
        .get('t-1') as { s: unknown } | undefined
      seen.push({ seq: e.seq, maxSeq: max.m, overdue: row?.s })
    })
    clock.t = T0 + minutes(1)
    let duringCallback = -1
    const written = must(
      store.withTaskSnapshot('t-1', (snap, tx) => {
        const [event] = tx.append([overdueDraft('t-1', snap.last_queued?.seq ?? 0, 'aa')], {
          actor: 'hub',
        })
        duringCallback = seen.length
        return ok(event as LedgerEvent)
      }),
    )
    expect(q).toBeGreaterThan(0)
    expect(duringCallback).toBe(0)
    expect(written.ts).toBe(new Date(T0 + minutes(1)).toISOString())
    expect(seen).toEqual([{ seq: written.seq, maxSeq: written.seq, overdue: written.seq }])
  })

  test('失败整体回滚、零通知：回调返回失败、回调抛错、第二次追加被拒（第一次已写的也撤销）', async () => {
    const { store, clock } = await ledger()
    must(
      store.append(createdDraft('t-1', { assignee: 'aa', plan: plan('aa', 1) }), {
        actor: 'user',
        at: T0,
      }),
    )
    must(
      store.append(createdDraft('t-2', { assignee: 'aa', plan: plan('aa', 1) }), {
        actor: 'user',
        at: T0,
      }),
    )
    let notified = 0
    store.subscribe(() => notified++)
    clock.t = T0 + minutes(2)
    const seq = store.seq()
    const before = store.snapshot()
    const unchanged = () => {
      expect(store.seq()).toBe(seq)
      expect(store.snapshot()).toEqual(before)
      expect(notified).toBe(0)
    }
    const overdueBoth = (
      snap: { last_queued: LedgerEvent | null },
      tx: { append: (d: EventInput[], o: AppendOptions) => LedgerEvent[] },
    ) => {
      tx.append([overdueDraft('t-1', snap.last_queued?.seq ?? 0, 'aa')], { actor: 'hub' })
    }

    // 回调返回失败。
    const failed = store.withTaskSnapshot('t-1', (snap, tx) => {
      overdueBoth(snap, tx)
      return { ok: false, error: { kind: 'failure', code: 'gone', message: '条件变了' } } as never
    })
    expect(failed.ok ? null : failed.error.code).toBe('gone')
    unchanged()

    // 回调抛错：原样抛出，事务回滚。
    expect(() =>
      store.withTaskSnapshot('t-1', (snap, tx) => {
        overdueBoth(snap, tx)
        throw new Error('回调出错')
      }),
    ).toThrow('回调出错')
    unchanged()

    // 第一次追加成功、第二次被拒（同一轮写第二条）：整体回滚。
    const twice = store.withTaskSnapshot('t-1', (snap, tx) => {
      overdueBoth(snap, tx)
      overdueBoth(snap, tx)
      return ok(null)
    })
    expect(twice.ok ? null : twice.error.code).toBe('invalid_event')
    unchanged()

    // 正向对照：同样的写入单独做一次成功，并通知一次。
    must(store.withTaskSnapshot('t-1', (snap, tx) => ok(overdueBoth(snap, tx))))
    expect(store.seq()).toBe(seq + 1)
    expect(notified).toBe(1)
  })

  test('回调里不能用会提前通知的 append / appendMany，也不能嵌套', async () => {
    const { store, clock } = await ledger()
    const q = must(
      store.append(createdDraft('t-1', { assignee: 'aa', plan: plan('aa', 1) }), {
        actor: 'user',
        at: T0,
      }),
    ).seq
    let notified = 0
    store.subscribe(() => notified++)
    clock.t = T0 + minutes(2)
    const codes: string[] = []
    const r = store.withTaskSnapshot('t-1', () => {
      const inner = store.append(overdueDraft('t-1', q, 'aa'), { actor: 'hub' })
      codes.push(inner.ok ? 'ok' : inner.error.code)
      const many = store.appendMany([overdueDraft('t-1', q, 'aa')], { actor: 'hub' })
      codes.push(many.ok ? 'ok' : many.error.code)
      const nested = store.withTaskSnapshot('t-1', () => ok(null))
      codes.push(nested.ok ? 'ok' : nested.error.code)
      return ok(null)
    })
    expect(r.ok).toBe(true)
    expect(codes).toEqual(['invalid_arguments', 'invalid_arguments', 'invalid_arguments'])
    expect(notified).toBe(0)
    expect(store.seq()).toBe(q)
    // 正向对照：回调之外的 append 照常写入。
    must(store.append(overdueDraft('t-1', q, 'aa'), { actor: 'hub' }))
    expect(notified).toBe(1)
  })

  test('回调吞掉追加的错误照样整体回滚：同轮第二条、试单主任务缺对照（序号、投影、通知都不变）', async () => {
    const { store, clock } = await ledger()
    const q = must(
      store.append(createdDraft('t-1', { assignee: 'aa', plan: plan('aa', 1) }), {
        actor: 'user',
        at: T0,
      }),
    ).seq
    let notified = 0
    store.subscribe(() => notified++)
    clock.t = T0 + minutes(2)
    const seq = store.seq()
    const before = store.snapshot()
    const unchanged = () => {
      expect(store.seq()).toBe(seq)
      expect(store.snapshot()).toEqual(before)
      expect(notified).toBe(0)
    }

    // 半批：同一批里第一条合规、第二条重复，回调接住错误后返回成功。
    let caught = 0
    const half = store.withTaskSnapshot('t-1', (_snap, tx) => {
      try {
        tx.append([overdueDraft('t-1', q, 'aa'), overdueDraft('t-1', q, 'aa')], { actor: 'hub' })
      } catch {
        caught++
      }
      return ok(null)
    })
    expect(caught).toBe(1)
    expect(half.ok ? null : half.error.code).toBe('invalid_event')
    unchanged()

    // 先写成一条，再追加被拒的一条并吞掉：已写的那条也撤销。
    const second = store.withTaskSnapshot('t-1', (_snap, tx) => {
      tx.append([overdueDraft('t-1', q, 'aa')], { actor: 'hub' })
      try {
        tx.append([overdueDraft('t-1', q, 'aa')], { actor: 'hub' })
      } catch {
        // 故意吞掉
      }
      return ok(null)
    })
    expect(second.ok ? null : second.error.code).toBe('invalid_event')
    unchanged()

    // 试单主任务单独写（缺对照任务）被拒，回调吞掉后返回成功：主任务不能留下。
    const run = 'tr-000000000003'
    const lonely = store.withTaskSnapshot('t-main', (_snap, tx) => {
      try {
        tx.append(
          [
            {
              type: 'task.created',
              task_id: 't-main',
              workspace: WS,
              payload: {
                contract: trialMainContract({
                  workspace: WS,
                  roleId: 'aa',
                  runId: run,
                  code: 'Ab12Cd',
                  decoyId: 't-decoy',
                }),
                deliverable: TRIAL_DELIVERABLE,
                wake_plan: plan('aa', 1),
              },
            },
          ],
          { actor: 'user' },
        )
      } catch {
        // 故意吞掉
      }
      return ok(null)
    })
    expect(lonely.ok).toBe(false)
    expect(store.getTask('t-main')).toBeNull()
    unchanged()

    // 正向对照：不吞错、只写合规的一条，成功并通知一次。
    must(
      store.withTaskSnapshot('t-1', (_snap, tx) =>
        ok(tx.append([overdueDraft('t-1', q, 'aa')], { actor: 'hub' })),
      ),
    )
    expect(store.seq()).toBe(seq + 1)
    expect(notified).toBe(1)
  })

  test('写入器只在回调同步执行期间有效：留到事后调用、异步续写都不落账、不通知', async () => {
    const { store, clock } = await ledger()
    const q = must(
      store.append(createdDraft('t-1', { assignee: 'aa', plan: plan('aa', 1) }), {
        actor: 'user',
        at: T0,
      }),
    ).seq
    let notified = 0
    store.subscribe(() => notified++)
    clock.t = T0 + minutes(2)
    const seq = store.seq()
    const before = store.snapshot()
    const unchanged = () => {
      expect(store.seq()).toBe(seq)
      expect(store.snapshot()).toEqual(before)
      expect(notified).toBe(0)
    }

    // 把写入器带出回调，事后再用：抛错，什么也没写。
    const kept = must(store.withTaskSnapshot('t-1', (_snap, tx) => ok(tx)))
    expect(() => kept.append([overdueDraft('t-1', q, 'aa')], { actor: 'hub' })).toThrow('已失效')
    unchanged()

    // 异步回调：返回 Promise 即被拒并回滚；await 之后的续写也写不进去。
    let late = null as string | null
    const asyncFn = (async (_snap: unknown, tx: { append: SnapshotWriter['append'] }) => {
      await Promise.resolve()
      try {
        tx.append([overdueDraft('t-1', q, 'aa')], { actor: 'hub' })
        late = 'written'
      } catch {
        late = 'refused'
      }
      return ok(null)
    }) as unknown as Parameters<LedgerStore['withTaskSnapshot']>[1]
    const r = store.withTaskSnapshot('t-1', asyncFn)
    expect(r.ok ? null : r.error.code).toBe('invalid_arguments')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(late).toBe('refused')
    unchanged()

    // 异步回调在第一个 await 之前就写了：同样整体回滚。
    const eager = (async (_snap: unknown, tx: { append: SnapshotWriter['append'] }) => {
      tx.append([overdueDraft('t-1', q, 'aa')], { actor: 'hub' })
      await Promise.resolve()
      // 回滚之后回调才拒绝：这次拒绝必须有人接住，不能成为未处理的拒绝。
      throw new Error('模拟异步回调在回滚后拒绝')
    }) as unknown as Parameters<LedgerStore['withTaskSnapshot']>[1]
    const r2 = store.withTaskSnapshot('t-1', eager)
    expect(r2.ok ? null : r2.error.code).toBe('invalid_arguments')
    await new Promise((resolve) => setTimeout(resolve, 0))
    unchanged()
  })

  test('写事务进行中不能重入：回调里重建、追加的 check 里开快照都被拒，外层失败时零通知', async () => {
    const { store, clock } = await ledger()
    const q = must(
      store.append(createdDraft('t-1', { assignee: 'aa', plan: plan('aa', 1) }), {
        actor: 'user',
        at: T0,
      }),
    ).seq
    let notified = 0
    store.subscribe(() => notified++)
    clock.t = T0 + minutes(2)
    const seq = store.seq()
    const before = store.snapshot()

    // 回调里先写一条、再重建：重建被拒；回调返回重建的失败，整笔回滚，零通知。
    let rebuildCode = null as string | null
    const r = store.withTaskSnapshot('t-1', (_snap, tx) => {
      tx.append([overdueDraft('t-1', q, 'aa')], { actor: 'hub' })
      const rb = store.rebuild()
      rebuildCode = rb.ok ? 'ok' : rb.error.code
      return rb.ok ? ok(null) : rb
    })
    expect(rebuildCode).toBe('invalid_arguments')
    expect(r.ok).toBe(false)
    expect(store.seq()).toBe(seq)
    expect(store.snapshot()).toEqual(before)
    expect(notified).toBe(0)

    // 追加的 check 里开快照写入：被拒；check 据此让外层失败，零通知。
    let nestedCode = null as string | null
    const outer = store.appendMany([overdueDraft('t-1', q, 'aa')], {
      actor: 'hub',
      check: () => {
        const nested = store.withTaskSnapshot('t-1', (_snap, tx) =>
          ok(tx.append([overdueDraft('t-1', q, 'aa')], { actor: 'hub' })),
        )
        nestedCode = nested.ok ? 'ok' : nested.error.code
        return nested.ok ? ok(null) : nested
      },
    })
    expect(nestedCode).toBe('invalid_arguments')
    expect(outer.ok).toBe(false)
    expect(store.seq()).toBe(seq)
    expect(store.snapshot()).toEqual(before)
    expect(notified).toBe(0)

    // 正向对照：事务之外重建照常成功。
    expect(store.rebuild().ok).toBe(true)
  })
})

/** 投影列 `tasks.pickup_overdue_seq`（不在对外视图里，从快照读）。 */
function projectionSeq(store: LedgerStore, id: string): unknown {
  const row = store.snapshot().tasks.find((r) => r.id === id)
  expect(row).toBeDefined()
  return row?.pickup_overdue_seq
}
