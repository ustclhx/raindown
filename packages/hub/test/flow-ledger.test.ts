import { afterEach, describe, expect, test } from 'bun:test'
import { type FlowDecision, openDatabase, type Provenance, roleActor } from '@raindown/core'
import type { SettleOutcome } from '../src/delivery/hooks.ts'
import { type EventInput, type LedgerStore, openLedger } from '../src/index.ts'
import { PROJECTION_TABLES } from '../src/ledger/schema.ts'
import {
  claimStep,
  ensureRun,
  finishStep,
  flowDef,
  flowEvent,
  pinnedOf,
  putFlow,
  type StepInput,
  startedDraft,
  stepDraft,
  submitStep,
} from './flow-ledger-fixtures.ts'
import { deliveryDrafts, must, submissionIdOf, tempLedger, WS } from './ledger-helpers.ts'
import { createdDraft } from './wake-ledger-fixtures.ts'

/**
 * 工作流的账本（add-flows 3.1–3.3）：五种事件的核对、`flow_runs` 投影、推进要读的事实。
 * 随机次序在 `ledger-property.test.ts`；放开后的模型和长文在 `flow-ledger-gaps.test.ts`。
 */

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
})
const RUN = `r-${'0'.repeat(15)}1`
const OTHER = `r-${'0'.repeat(15)}2`

async function ledger() {
  const l = await tempLedger()
  cleanups.push(l.cleanup)
  ensureRun(l.store, RUN, WS)
  return l
}
const flow = (type: Parameters<typeof flowEvent>[0], payload: object, run = RUN, ws = WS) =>
  flowEvent(type, run, payload, ws)
const decided = (store: LedgerStore, decision: FlowDecision, seen = store.flowFacts(RUN)?.seq) =>
  flow('flow.decided', { ...decision, seen })
const step = (id: string, i: Partial<StepInput> = {}) =>
  stepDraft(id, { workspace: WS, run_id: RUN, step: 'draft', ...i })
const put = (store: LedgerStore, d: EventInput, actor = 'hub') => must(store.append(d, { actor }))
/** 被拒：整批不写，投影不变。返回错误码和原因。 */
function refused(store: LedgerStore, d: EventInput | EventInput[], actor = 'hub') {
  const [seq, before] = [store.seq(), store.snapshot()]
  const drafts = [d].flat()
  const r = store.appendMany(drafts, { actor })
  expect(r.ok).toBe(false)
  expect(store.seq()).toBe(seq)
  expect(store.snapshot()).toEqual(before)
  return r.ok ? '' : `${r.error.code} ${r.error.message}`
}
/** 从头重放一遍，投影和事实都一样。 */
function replays(store: LedgerStore) {
  const look = () => [store.snapshot(), store.flowRuns().map((r) => store.flowFacts(r.run_id))]
  const before = look()
  must(store.rebuild())
  expect(look()).toEqual(before)
}

describe('决定带的序号', () => {
  test('检查结果、自动完成也算最新一条；普通任务、别的运行、收件箱提醒不算', async () => {
    const { store } = await ledger()
    put(store, step('t-1'))
    finishStep(store, 't-1')
    const last = store.latestTaskEvent('t-1', 'task.auto_accepted')?.seq as number
    // 之后别处又有动静。
    put(store, createdDraft('t-plain'), 'user')
    ensureRun(store, OTHER, WS)
    put(store, {
      type: 'inbox.item_created',
      task_id: 't-1',
      workspace: WS,
      payload: {
        item_id: 'task.1',
        level: 'digest',
        source: 'task',
        source_ref: 't-1',
        title: '看',
      },
    } as EventInput)
    expect(store.flowFacts(RUN)?.seq).toBe(last)
    const stop = (seen: number) => decided(store, { op: 'stop' }, seen)
    for (const seen of [last - 1, last - 2, last + 1, store.seq()])
      expect(refused(store, stop(seen), 'user')).toStartWith('flow_run_changed')
    putFlow(store, stop(last))
    replays(store)
  })

  test('同一批里排在前面的也算', async () => {
    const { store } = await ledger()
    const at = store.seq()
    const paused = flow('flow.paused', { reason: 'deadline' })
    const more = (seen: number) => decided(store, { op: 'more_time', hours: 3 }, seen)
    const batch = (seen: number) =>
      store.appendMany([paused, more(seen)], { actor: 'user', actors: ['hub', 'user'] })
    expect(batch(at)).toMatchObject({ ok: false, error: { code: 'flow_run_changed' } })
    expect(store.seq()).toBe(at)
    must(batch(at + 1))
    replays(store)
  })
})

describe('五种事件的核对', () => {
  test('写入者、运行在不在、结束没有、带任务编号', async () => {
    const { store } = await ledger()
    const ended = flow('flow.ended', { how: 'done' })
    const paused = flow('flow.paused', { reason: 'deadline' })
    for (const actor of ['user', 'role:aa'])
      for (const e of [ended, paused])
        expect(refused(store, e, actor)).toStartWith('actor_mismatch')
    for (const actor of ['hub', 'role:aa']) {
      expect(refused(store, decided(store, { op: 'stop' }), actor)).toStartWith('actor_mismatch')
      expect(refused(store, startedDraft(OTHER, WS), actor)).toStartWith('actor_mismatch')
    }
    expect(refused(store, flow('flow.ended', { how: 'done' }, OTHER))).toContain('没有这次运行')
    expect(refused(store, flow('flow.ended', { how: 'done' }, RUN, 'ws/other'))).toContain(
      '没有这次运行',
    )
    expect(refused(store, { ...ended, task_id: 't-1' } as EventInput)).toContain('task_id')
    expect(refused(store, [ended, paused])).toContain('已经结束')
    putFlow(store, ended)
    for (const e of [ended, paused, flow('flow.pause_cleared', { reason: 'deadline' })])
      expect(refused(store, e)).toContain('已经结束')
    expect(refused(store, decided(store, { op: 'stop' }), 'user')).toContain('已经结束')
    expect(refused(store, step('t-1'))).toContain('已经结束')
    expect(store.flowRun(RUN)).toMatchObject({ state: 'done', ended_seq: store.seq() })
  })

  test('同一个项目里同一个重发号只开一次，别的项目不受影响', async () => {
    const { store } = await ledger()
    const same = (run: string, ws = WS) => startedDraft(run, ws, flowDef(), { key: `k-${RUN}` })
    expect(refused(store, same(OTHER), 'user')).toContain('重发号')
    expect(refused(store, startedDraft(RUN, WS, flowDef(), { key: 'k-2' }), 'user')).toContain(
      '标识已经用过',
    )
    putFlow(store, same(OTHER, 'ws/other'))
  })

  test('开始要写全：每一步都固定了、版本是定义的摘要、号是总管自己的；没开成的时刻真的有', async () => {
    const { store } = await ledger()
    const def = flowDef()
    const pinned = pinnedOf(def)
    const { draft: _draft, ...rest } = pinned.steps
    const start = (over: object) => startedDraft(OTHER, WS, def, over)
    expect(refused(store, start({ pinned: { ...pinned, steps: rest } }), 'user')).toContain(
      '每一步',
    )
    const more = { ...pinned.steps, extra: { reads: [], norms: [] } }
    expect(refused(store, start({ pinned: { ...pinned, steps: more } }), 'user')).toContain(
      '每一步',
    )
    expect(refused(store, start({ version: '0'.repeat(16) }), 'user')).toContain('摘要')
    const entry = { kind: 'entry', role: 'aa' }
    expect(refused(store, start({ by: entry, key: 'role:aa:k-1' }), 'role:aa')).toContain('重发号')
    const missed = (planned: string) => ({
      ...{ type: 'flow.missed', workspace: WS },
      payload: { page: 'daily', planned, key: `every:daily:${planned}`, reason: 'limit' },
    })
    for (const bad of ['2026-99-99T25:99', '2026-02-30T09:00', '2026-12-30T24:00'])
      expect([bad, refused(store, missed(bad) as EventInput)]).toEqual([
        bad,
        expect.stringContaining('没有这个时刻'),
      ])
    putFlow(store, missed('2028-02-29T23:59') as EventInput)
  })

  test('停因：记过的不能再记，清掉以后能再记；没记过的不能清；结束时清空', async () => {
    const { store } = await ledger()
    const seat = (n: number) => ({ reason: 'person_unfit', step: 'draft', seat: n })
    const pauses = () => store.flowRun(RUN)?.pauses as object[]
    putFlow(store, flow('flow.paused', seat(1)))
    putFlow(store, flow('flow.paused', seat(2)))
    expect(refused(store, flow('flow.paused', seat(1)))).toContain('还没清掉')
    expect(refused(store, flow('flow.pause_cleared', { reason: 'deadline' }))).toContain('没有记过')
    putFlow(store, flow('flow.pause_cleared', seat(1)))
    expect(pauses()).toEqual([seat(2)])
    expect(refused(store, flow('flow.pause_cleared', seat(1)))).toContain('没有记过')
    putFlow(store, flow('flow.paused', seat(1)))
    expect(pauses()).toEqual([seat(2), seat(1)])
    replays(store)
    putFlow(store, flow('flow.ended', { how: 'stopped' }))
    expect(pauses()).toEqual([])
    replays(store)
  })

  test('决定和停因写的步骤、位置要在定义里，种类要对得上', async () => {
    const { store } = await ledger()
    const no: FlowDecision[] = [
      { op: 'seen', step: 'draft' },
      { op: 'seen', step: 'none' },
      { op: 'drop', step: 'confirm', seat: 1 },
      { op: 'drop', step: 'draft', seat: 3 },
      { op: 'swap', step: 'none', seat: 1, to: 'bb' },
      { op: 'use_as_is', step: 'confirm' },
    ]
    for (const d of no) expect(refused(store, decided(store, d), 'user')).toContain('没有这一步')
    for (const p of [
      { reason: 'not_enough', step: 'none' },
      { reason: 'back_exhausted', step: 'confirm' },
      { reason: 'person_unfit', step: 'draft', seat: 3 },
    ])
      expect(refused(store, flow('flow.paused', p))).toContain('没有这一步')
    const yes: FlowDecision[] = [
      { op: 'seen', step: 'confirm' },
      { op: 'swap', step: 'draft', seat: 2, to: 'bb' },
      { op: 'rework', step: 'draft', seat: 1, note: '再短一点' },
    ]
    for (const d of yes) putFlow(store, decided(store, d))
    putFlow(store, flow('flow.paused', { reason: 'not_enough', step: 'confirm' }))
  })
})

describe('工作流来源的任务', () => {
  test('运行要在、是同一个项目的，步骤和位置在那一版定义里', async () => {
    const { store } = await ledger()
    expect(refused(store, step('t-1', { run_id: OTHER }))).toContain('没有这次运行')
    expect(refused(store, step('t-1', { workspace: 'ws/other' }))).toContain('没有这次运行')
    for (const at of [{ step: 'none' }, { step: 'confirm' }, { seat: 3 }])
      expect(refused(store, step('t-1', at))).toContain('没有这一步')
    const gone = [{ step: 'none', seat: 1, why: '报失败' }]
    expect(refused(store, step('t-1', { step: 'merge', missing: gone }))).toContain('没有这一步')
    // 开跑和第一批任务同一批写。
    must(
      store.appendMany([startedDraft(OTHER, WS), step('t-1', { run_id: OTHER })], {
        actor: 'hub',
        actors: ['user', 'hub'],
      }),
    )
    replays(store)
  })

  test('写的上游要是这次运行里那个位置交的那一份：建单、重做都核', async () => {
    const { store } = await ledger()
    ensureRun(store, OTHER, WS)
    put(store, step('t-a'))
    put(store, step('t-b', { seat: 2 }))
    put(store, step('t-far', { run_id: OTHER }))
    put(store, createdDraft('t-plain'), 'user')
    const [a, b, far] = [
      finishStep(store, 't-a'),
      finishStep(store, 't-b'),
      finishStep(store, 't-far'),
    ]
    const input = (task_id: string, submission_id: string, seat = 1, at = 'draft') => ({
      step: at,
      seat,
      task_id,
      submission_id,
    })
    put(store, step('t-m', { step: 'merge', inputs: [input('t-a', a), input('t-b', b, 2)] }))
    finishStep(store, 't-m')
    const bad = [
      input('t-far', far),
      input('t-a', b),
      input('t-a', a, 2),
      input('t-a', a, 1, 'check'),
      input('t-a', submissionIdOf(1)),
      input('t-plain', a),
      input('t-none', a),
    ]
    const rework = (inputs: object[], missing: object[] = []) =>
      ({
        type: 'task.requeued',
        task_id: 't-m',
        workspace: WS,
        payload: { reason: 'flow_rework', assignee: 'aa', round: 2, inputs, missing },
      }) as EventInput
    for (const one of bad) {
      const inputs = [input('t-b', b, 2), one]
      const whys = [
        refused(store, step('t-r', { step: 'review', inputs })),
        refused(store, rework(inputs)),
      ]
      for (const why of whys) {
        expect(why).toContain('上游不是这次运行里的')
        // 账本的话会给到交的人，不写别的任务。
        expect(why).not.toContain('t-')
      }
    }
    expect(refused(store, rework([], [{ step: 'none', seat: 1, why: 'x' }]))).toContain(
      '没有这一步',
    )
    put(store, rework([input('t-a', a)]))
    replays(store)
    // 运行结束以后不能再重做、换人。
    finishStep(store, 't-m')
    putFlow(store, flow('flow.ended', { how: 'done' }))
    const late = rework([])
    const third = { ...late, payload: { ...(late.payload as object), round: 3 } } as EventInput
    expect(refused(store, third)).toContain('已经结束')
  })
})

describe('推进要读的事实', () => {
  const mark: Provenance = { external: true, via: ['role:aa'] }
  const kinds = (store: LedgerStore) => store.flowFacts(RUN)?.facts.map((f) => f.kind)

  test('任务和运行的事件逐条转成事实，按序号排；外部标记累计，重做时从上游带来', async () => {
    const { store } = await ledger()
    put(store, step('t-a'))
    const claim = claimStep(store, 't-a')
    const d = deliveryDrafts('t-a', { claim })
    const question = d['task.blocked:question']
    put(
      store,
      { ...question, payload: { ...question.payload, provenance: mark } } as EventInput,
      roleActor('aa'),
    )
    // 提问带来外部内容，还没交：此刻已经带标记。
    expect(store.flowFacts(RUN)?.external).toEqual(['t-a'])
    put(store, d['task.replied'], 'user')
    put(store, d['task.unblocked'], 'user')
    const { drafts, actors, submission_id } = submitStep(store, 't-a')
    must(store.appendMany(drafts, { actor: 'hub', actors }))
    put(store, step('t-m', { step: 'merge' }))
    claimStep(store, 't-m', 'bb')
    put(store, deliveryDrafts('t-m')['task.failed'], roleActor('bb'))
    put(store, {
      type: 'task.requeued',
      task_id: 't-m',
      workspace: WS,
      payload: { reason: 'flow_backup', assignee: 'cc' },
    } as EventInput)
    finishStep(store, 't-m', 'cc')
    put(store, {
      type: 'task.requeued',
      task_id: 't-m',
      workspace: WS,
      payload: {
        reason: 'flow_rework',
        assignee: 'cc',
        round: 2,
        inputs: [{ step: 'draft', seat: 1, task_id: 't-a', submission_id }],
        missing: [],
      },
    } as EventInput)
    finishStep(store, 't-m', 'cc')
    putFlow(store, flow('flow.paused', { reason: 'deadline' }))
    putFlow(store, decided(store, { op: 'more_time', hours: 2 }))
    putFlow(store, flow('flow.pause_cleared', { reason: 'deadline' }))
    put(store, step('t-c', { step: 'check' }))
    // 取消和结束同一批写，取消在前；反过来不收。
    const stop = [deliveryDrafts('t-c')['task.cancelled'], flow('flow.ended', { how: 'stopped' })]
    expect(refused(store, stop.toReversed())).toContain('没结束的任务')
    must(store.appendMany(stop, { actor: 'hub' }))
    // 结束以后领、交都不收。
    const late = deliveryDrafts('t-c')
    for (const e of [late['task.claimed'], late['task.submitted']]) refused(store, e, 'role:aa')
    expect(kinds(store)).toEqual([
      ...['created', 'claimed', 'asked', 'answered', 'submitted'],
      ...['created', 'claimed', 'failed', 'backup', 'claimed', 'submitted'],
      ...['reworked', 'claimed', 'submitted'],
      ...['paused', 'decided', 'pause_cleared', 'created', 'cancelled', 'ended'],
    ] as never)
    const facts = store.flowFacts(RUN)
    const seqs = facts?.facts.map((f) => f.seq) as number[]
    expect(seqs).toEqual([...seqs].sort((x, y) => x - y))
    const marks = facts?.facts.flatMap((f) =>
      f.kind === 'submitted' ? [[f.task_id, f.role, f.external]] : [],
    )
    expect(marks).toEqual([
      ['t-a', 'aa', true],
      ['t-m', 'cc', false],
      ['t-m', 'cc', true],
    ])
    expect(facts?.external).toEqual(['t-a', 't-m'])
    expect(facts?.definition).toEqual(flowDef())
    replays(store)
  })

  interface Sent {
    fails?: boolean
    external?: boolean
  }
  const outcomeOf = (o: Sent, submission_id: string): SettleOutcome => {
    const external = o.external === true
    return o.fails
      ? { kind: 'failed', reason: '做不下去了', external }
      : { kind: 'done', submission: { submission_id, summary: '好', fields: [], external } }
  }
  test.each<[string, Sent, boolean]>([
    ['交了', {}, false],
    ['带着外部内容交', { external: true }, false],
    ['没等到回答就交', {}, true],
    ['报失败', { fails: true }, false],
    ['没等到回答就报失败，带着外部内容', { fails: true, external: true }, true],
  ])('还没写下的上报算进来，和写下以后读到的一模一样：%s', async (_, o, asking) => {
    const { store } = await ledger()
    put(store, step('t-a'))
    const claim = claimStep(store, 't-a')
    const d = deliveryDrafts('t-a', { claim })
    if (asking) put(store, d['task.blocked:question'], roleActor('aa'))
    // 中间隔着别处的事件，序号仍要对得上。
    put(store, createdDraft('t-plain'), 'user')
    const at = Date.parse(store.latestEvent()?.ts ?? '') + 1000
    const provenance = o.external ? { provenance: mark } : {}
    const sent = submitStep(store, 't-a', { payload: { ...provenance, fields: [] } })
    const before = store.flowFacts(RUN)
    const pending = store.flowFacts(RUN, {
      kind: 'report',
      task_id: 't-a',
      at,
      outcome: outcomeOf(o, sent.submission_id),
    })
    expect(store.flowFacts(RUN)).toEqual(before as never)
    const failed = d['task.failed']
    const own = o.fails
      ? {
          drafts: [{ ...failed, payload: { ...failed.payload, ...provenance } }],
          actors: ['role:aa'],
        }
      : sent
    const resume = asking ? [{ ...d['task.unblocked'], payload: { resumed: true } }] : []
    must(
      store.appendMany([...resume, ...own.drafts] as EventInput[], {
        actor: 'hub',
        actors: [...resume.map(() => 'role:aa'), ...own.actors],
        at,
      }),
    )
    expect(pending).toEqual(store.flowFacts(RUN))
  })

  test('还没写下的上报不是这次运行的任务：按没有人在做处理，不混进来', async () => {
    const { store } = await ledger()
    ensureRun(store, OTHER, WS)
    put(store, step('t-far', { run_id: OTHER }))
    claimStep(store, 't-far')
    const pending = {
      kind: 'report',
      task_id: 't-far',
      at: 0,
      outcome: outcomeOf({ fails: true, external: true }, ''),
    } as const
    expect(() => store.flowFacts(RUN, pending)).toThrow('这次运行里没有这张任务')
    expect(store.flowFacts(OTHER, pending)?.facts.at(-1)).toMatchObject({ kind: 'failed' })
  })

  test('退回时写的那份意见留得住：复核重做、那份记成退回以后还读得到，重建后一样', async () => {
    const { store } = await ledger()
    const rework = (id: string, round: number, inputs: object[]) =>
      put(store, {
        type: 'task.requeued',
        task_id: id,
        workspace: WS,
        payload: { reason: 'flow_rework', assignee: 'aa', round, inputs, missing: [] },
      } as EventInput)
    const from = (at: string, task_id: string, submission_id: string) => ({
      step: at,
      seat: 1,
      task_id,
      submission_id,
    })
    put(store, step('t-m', { step: 'merge' }))
    const first = finishStep(store, 't-m')
    put(store, step('t-r', { step: 'review', inputs: [from('merge', 't-m', first)] }))
    const opinion = from('review', 't-r', finishStep(store, 't-r'))
    rework('t-m', 2, [opinion])
    rework('t-r', 2, [from('merge', 't-m', finishStep(store, 't-m'))])
    expect(store.taskSubmissions('t-r').map((s) => s.state)).toEqual(['returned'])
    const back = store.flowFacts(RUN)?.facts.find((f) => f.kind === 'reworked')
    expect(back).toMatchObject({ task_id: 't-m', inputs: [opinion] })
    replays(store)
  })

  test('还没写下的决定算进来，和写下以后读到的一模一样；没有的运行是空的', async () => {
    const { store } = await ledger()
    const decision: FlowDecision = { op: 'drop', step: 'draft', seat: 1 }
    const at = Date.parse(store.latestEvent()?.ts ?? '') + 1000
    const pending = store.flowFacts(RUN, { kind: 'decided', decision, at })
    must(store.append(decided(store, decision), { actor: 'user', at }))
    expect(pending).toEqual(store.flowFacts(RUN))
    expect([store.flowFacts(OTHER), store.flowRun(OTHER)]).toEqual([null, null])
  })
})

test('按项目、状态、条数查运行，新开的在前；一段时间里开跑的位置数合计', async () => {
  const { store } = await ledger()
  const from = store.latestEvent()?.ts as string
  ensureRun(store, OTHER, WS, flowDef(['draft'], 3))
  const far = `r-${'0'.repeat(15)}3`
  ensureRun(store, far, 'ws/other')
  putFlow(store, flow('flow.ended', { how: 'done' }))
  const ids = (f: Parameters<LedgerStore['flowRuns']>[0]) => store.flowRuns(f).map((r) => r.run_id)
  expect(ids({})).toEqual([far, OTHER, RUN])
  expect(ids({ workspace: WS })).toEqual([OTHER, RUN])
  expect(ids({ workspace: WS, limit: 1 })).toEqual([OTHER])
  expect(ids({ workspace: WS, state: 'running' })).toEqual([OTHER])
  const all = store.flowRun(RUN)?.seats as number
  expect(all).toBe(16)
  const to = '2099-01-01T00:00:00.000Z'
  expect(store.flowSeatsBetween(WS, from, to)).toBe(all + 3)
  expect(store.flowSeatsBetween(WS, from, store.eventsAfter(1)[0]?.ts as string)).toBe(all)
})

test('旧账本没有这张表：打开后别的投影逐行不变，照常能开跑，重建后相同', async () => {
  const { store, path, cleanup } = await tempLedger()
  cleanups.push(cleanup)
  put(store, createdDraft('t-1', { assignee: 'aa' }), 'user')
  must(store.append(deliveryDrafts('t-1')['task.claimed'], { actor: 'user' }))
  const before = store.snapshot()
  store.close()
  const db = await openDatabase(path)
  db.exec('DROP INDEX events_flow_run; DROP TABLE flow_runs')
  db.close()
  const again = await openLedger(path)
  cleanups.unshift(() => again.close())
  expect(PROJECTION_TABLES).toContain('flow_runs')
  expect(again.snapshot()).toEqual(before)
  expect(before.flow_runs).toEqual([])
  ensureRun(again, RUN, WS)
  put(again, step('t-2'))
  replays(again)
  const { flow_runs: _runs, ...rest } = again.snapshot()
  const mine = (rows: Record<string, unknown>[]) => rows.filter((r) => r.id !== 't-2')
  const { flow_runs: _none, ...old } = before
  expect({ ...rest, tasks: mine(rest.tasks) }).toEqual(old)
})
