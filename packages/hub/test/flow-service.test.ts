import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import {
  type Database,
  FLOW_DOC_PAGE_MAX_BYTES,
  FLOW_NOTE_MAX,
  type FlowDecision,
  type FlowDocPage,
  type FlowPauseReason,
  flowDocPage,
  openDatabase,
  type Result,
  raindownPaths,
  SUBMISSION_IDEMPOTENCY_KEY_MAX,
} from '@raindown/core'
import type { RoleCaller } from '../src/delivery/hooks.ts'
import type { LegacyRunView, RunOffer, RunStart, RunView } from '../src/flows/types.ts'
import { type FlowHub, threeDrafts } from './flow-hub-fixtures.ts'
import {
  APP,
  dropStates,
  EMPTY,
  type FlowStates,
  FULL,
  flowStates,
  homeOf,
  ONE_DRAFT,
  openStates,
  RUN_STATES,
  type RunState,
  UNSTAFFED,
} from './flow-states.ts'

/**
 * `FlowService` 说好的（add-playbook-flows"接口"）：每种样子的运行由角色带凭据一步步走出来，只走一遍；
 * 之后每条用例各拿一份复制的数据目录。
 */

let ready: FlowStates
beforeAll(async () => {
  ready = await flowStates()
}, 60_000)
/** 有一条用例同时用两份，所以留着最近的两份，更早的关掉。 */
const alive: { h: FlowHub; side: Database }[] = []
const keep = async (n: number) => {
  for (const { h, side } of alive.splice(0, Math.max(0, alive.length - n))) {
    side.close()
    await h.drop()
  }
}
afterAll(async () => {
  await keep(0)
  dropStates(ready)
})

async function make() {
  const { runs } = ready
  await keep(1)
  const h = await openStates(ready)
  const callers = new Map<string, RoleCaller>(
    await Promise.all(Object.keys(h.people).map(async (id) => [id, await h.callerOf(id)] as const)),
  )
  const side = await openDatabase(raindownPaths(h.home).ledgerDb)
  alive.push({ h, side })
  return {
    h,
    service: h.service,
    runs,
    /** 用角色凭据读长文的那个人。 */
    caller: (role: string) => callers.get(role) as RoleCaller,
    /** `running` 里正在做、还没交的一格提问，带来外部内容；返回是哪一格。项目里没有能读外部内容的人。 */
    askExternal: () => {
      const { question, options, recommended } = h.question
      must(
        h.store.append(
          {
            type: 'task.blocked',
            task_id: h.taskOf(runs.running, 'draft', 2),
            workspace: homeOf('running'),
            payload: {
              reason: 'question',
              message: '网上查到两种说法',
              question: { text: question, options, recommended },
              basis: 'reported',
              provenance: { external: true, via: ['role:bb'] },
            },
          } as never,
          { actor: 'role:bb' },
        ),
      )
      return { step: 'draft', seat: 2 }
    },
    /** 多记一条不改状态的事件：完成了的任务账本不会再收，直接往表里补一条检查结果。 */
    touch: (run: RunState) => {
      side
        .prepare(
          `INSERT INTO events (ts, type, workspace, task_id, actor, payload_json)
           SELECT ts, type, workspace, task_id, actor, payload_json FROM events
            WHERE type = 'task.checked' AND task_id = ? LIMIT 1`,
        )
        .run(h.taskOf(runs[run], 'review'))
    },
    rename: (role: string, name: string) => h.edit(role, { name }),
    /** `round2` 里提意见的那份结果单的编号：它的说明里有，页面上看不到。 */
    opinion: () => h.sheetsOf(runs.round2, 'review').at(-1) ?? '',
    /** `round2`、`missing` 里第二步此刻的领取编号。 */
    claimOf: (run: RunState) => h.claimOf(h.taskOf(runs[run], 'merge')),
  }
}
type World = Awaited<ReturnType<typeof make>>

const code = (r: Result<unknown>) => (r.ok ? 'ok' : r.error.code)
/** 成功的数据；运行都是升级后开始的。 */
const must = <T>(r: Result<T>): Exclude<T, LegacyRunView> => {
  if (!r.ok) throw new Error(`${r.error.code}：${r.error.message}`)
  return r.data as Exclude<T, LegacyRunView>
}
type Placed = RunOffer & { step?: string; seat?: number }

/** 页面上全部能点和不能点的，连同点在哪一步哪一格。 */
const offersOf = (v: RunView): Placed[] => [
  ...v.offers,
  ...v.pauses.flatMap((p) => p.offers),
  ...v.turns.flatMap((t) =>
    t.offers.map((o) =>
      o.op === 'seen' ? { ...o, step: t.step } : { ...o, step: t.doc.step, seat: t.doc.seat },
    ),
  ),
  ...v.rows
    .flat()
    .flatMap((s) =>
      s.seats.flatMap((x) => x.offers.map((o) => ({ ...o, step: s.id, seat: x.seat }))),
    ),
]

/** 运行页上写给使用者看的句子：为什么停、为什么不能点、为什么不能换成他。 */
const sentencesOf = (v: RunView): string[] =>
  [
    ...v.pauses.map((p) => p.message),
    ...offersOf(v).flatMap((o) => [o.blocked, ...(o.people ?? []).map((p) => p.blocked)]),
  ].filter((s) => s !== null)

/** 照页面给的把表单填好。 */
function decisionOf(o: Placed): FlowDecision {
  const at = { step: o.step as string, seat: o.seat as number }
  switch (o.op) {
    case 'rework':
      return { op: 'rework', ...at, note: '第二节再写细一点' }
    case 'drop':
      return { op: 'drop', ...at }
    case 'swap': {
      const to = o.people?.find((p) => p.blocked === null)?.id as string
      const stopped = o.confirm_stopped?.claim_id
      return { op: 'swap', ...at, to, ...(stopped ? { stopped_claim: stopped } : {}) }
    }
    case 'more_time':
      return { op: 'more_time', hours: 12 }
    case 'stop':
      return { op: 'stop' }
    default:
      return { op: o.op, step: at.step }
  }
}

describe('开始', () => {
  const input = (over: object = {}) =>
    ({
      ...{ workspace: APP, page: threeDrafts().id, by: { kind: 'user' } },
      ...{ ask: '写一份', key: 'k-1', ...over },
    }) as Extract<RunStart, { by: { kind: 'user' } }>
  const start = (w: World, over: object = {}) => w.h.runtime.startRun(input(over))

  test('第一批同时放行；同一个重发号只开一次', async () => {
    const w = await make()
    const { run_id, created } = must(await start(w))
    expect(created).toBe(true)
    expect(must(await start(w))).toEqual({ run_id, created: false })
    expect(must(await start(w, { ask: ' 写一份\n' }))).toEqual({ run_id, created: false })
    const v = must(w.service.run(run_id))
    expect(v).toMatchObject({ status: 'running', ask: '写一份', pauses: [], turns: [] })
    expect(v).toMatchObject({ by: { kind: 'user' }, legacy: false, verdict: null })
    expect(v.rows[0]?.flatMap((s) => s.seats).map((s) => [s.state, s.round])).toEqual([
      ['open', 1],
      ['open', 1],
      ['open', 1],
    ])
    for (const s of v.rows.slice(1).flat()) expect(s.state).toBe('waiting')
    expect(w.service.runs(APP, 1)[0]?.run_id).toBe(run_id)
    expect(w.service.runs(APP, 50).filter((r) => r.run_id === run_id)).toHaveLength(1)
  })

  test('重发号一样、内容变了：不开，说出原来是哪一次；换个号就能开', async () => {
    const w = await make()
    const { run_id } = must(await start(w, { ask: '第一条' }))
    for (const over of [{ ask: '第二条' }, { page: ONE_DRAFT.id }, { page: 'nowhere' }]) {
      const r = await start(w, { ask: '第一条', ...over })
      expect(r.ok ? r.data : [r.error.code, r.error.details]).toEqual([
        'idempotency_conflict',
        { run_id },
      ])
    }
    // 做法后来改过的，原样重发还是原来那次。
    await w.h.prepare(APP, threeDrafts({ description: '改了名字' }))
    expect(must(await start(w, { ask: '第一条' }))).toEqual({ run_id, created: false })
    expect(w.service.runs(APP, 50).filter((r) => r.ask === '第二条')).toHaveLength(0)
    must(await start(w, { ask: '第二条', key: 'k-2' }))
  })

  test('看过以后变了的、岗位没填人的、没有的页、话不对的、到了上限的都不开', async () => {
    const w = await make()
    const before = w.service.runs(APP, 50).length
    const { seen } = must(await w.service.preview(APP, threeDrafts().id))
    const cases: [object, string][] = [
      [{ seen: 'f'.repeat(16) }, 'flow_changed'],
      [{ page: 'nowhere' }, 'invalid_arguments'],
      [{ page: UNSTAFFED.id }, 'invalid_flow'],
      [{ workspace: 'ws/nowhere' }, 'unknown_workspace'],
      [{ workspace: FULL }, 'flow_limit'],
      ...['', ' \n', '字'.repeat(1001)].map((ask): [object, string] => [
        { ask },
        'invalid_arguments',
      ]),
      ...['', 'k'.repeat(SUBMISSION_IDEMPOTENCY_KEY_MAX + 1)].map((key): [object, string] => [
        { key },
        'invalid_arguments',
      ]),
    ]
    for (const [over, says] of cases)
      expect([over, code(await start(w, { key: 'k-no', ...over }))]).toEqual([over, says])
    expect(w.service.runs(APP, 50)).toHaveLength(before)
    must(await start(w, { seen }))
  })

  test('途中改了做法、岗位，正在跑的照原来的走；看过的那一版也跟着变', async () => {
    const w = await make()
    const { seen } = must(await w.service.preview(APP, threeDrafts().id))
    const { run_id } = must(await start(w))
    const before = must(w.service.run(run_id))
    const page = threeDrafts()
    for (const changed of [
      { ...page, posts: { ...page.posts, writer: ['cc', 'bb', 'aa'] } },
      { ...page, steps: page.steps.slice(0, 2), top: { result: 'merge' } },
    ]) {
      await w.h.prepare(APP, changed)
      expect(must(w.service.run(run_id))).toEqual(before)
      expect(must(await w.service.preview(APP, page.id)).seen).not.toBe(seen)
    }
    expect(before.rows.flat().map((s) => s.id)).toEqual(['draft', 'merge', 'review', 'confirm'])
  })
})

describe('运行页的每种状态', () => {
  const PAUSED: Partial<Record<RunState, FlowPauseReason[]>> = {
    not_enough: ['not_enough'],
    back_exhausted: ['back_exhausted'],
    deadline: ['deadline'],
    person_unfit: ['person_unfit'],
    two_pauses: ['deadline', 'not_enough'],
    turn_late: ['deadline'],
  }
  for (const run of RUN_STATES)
    test(`${run}：状态对得上，总有一样能做的`, async () => {
      const w = await make()
      const v = must(w.service.run(w.runs[run]))
      const reasons = PAUSED[run] ?? []
      expect(v.pauses.map((p) => p.pause.reason).sort()).toEqual(reasons)
      const status =
        run === 'done' || run === 'stopped' || run === 'your_turn'
          ? run
          : run === 'as_is'
            ? 'your_turn'
            : reasons.length > 0
              ? 'paused'
              : 'running'
      expect(v.status).toBe(status)
      // 每个停因都有"停"以外、此刻真能点的动作。
      for (const p of v.pauses) {
        expect(p.message).toMatch(/[一-鿿]/)
        expect(p.offers.map((o) => o.op)).not.toContain('stop')
        expect(p.offers.some((o) => o.blocked === null)).toBe(true)
      }
      const ended = status === 'done' || status === 'stopped'
      expect(v.ended_at !== null).toBe(ended)
      expect(v.at === null).toBe(ended)
      expect(v.offers.map((o) => o.op)).toEqual(ended ? [] : ['stop'])
      if (ended) expect(offersOf(v)).toEqual([])
      else {
        const seats = v.rows.flat().flatMap((s) => s.seats)
        const busy = seats.some((s) =>
          ['open', 'working', 'asking', 'answered', 'expired'].includes(s.state),
        )
        expect(busy || v.turns.length > 0 || v.pauses.length > 0).toBe(true)
      }
      for (const s of v.rows.flat().flatMap((x) => x.seats)) {
        expect(s.result !== null).toBe(s.state === 'submitted')
        expect(s.why !== null).toBe(s.state === 'failed' || s.state === 'absent')
        // 长文不进这一页的格子，只写多少字。
        for (const f of s.result?.fields ?? []) expect([...f.text].length).toBeLessThan(2001)
      }
      const summary = w.service.runs(v.workspace, 50).find((r) => r.run_id === v.run_id)
      const { run_id, flow_id, name: title, ask, at, started_at, ended_at } = v
      expect(summary).toEqual({
        run_id,
        flow_id,
        name: title,
        ask,
        status: v.status,
        at,
        started_at,
        ended_at,
        ...{ by: v.by, verdict: v.verdict, legacy: false },
      })
    })

  test('在等使用者的几次：停下的、轮到他看的、有 bot 在问他的，一次一条，别的都不在', async () => {
    const w = await make()
    const sorted = (list: readonly object[]) => list.map((x) => JSON.stringify(x)).sort()
    for (const id of RUN_STATES) {
      const v = must(w.service.run(w.runs[id]))
      const mine = w.service.waitingForYou(null).filter((r) => r.run_id === v.run_id)
      const held = v.rows.flat().flatMap((s) => s.seats)
      const tasks = held.flatMap((s) =>
        ['asking', 'expired'].includes(s.state) && s.task_id !== null ? [s.task_id] : [],
      )
      const matters = [
        ...v.pauses.map((p) => ({ kind: 'paused' as const, message: p.message })),
        ...v.turns.map(() => ({ kind: 'your_turn' as const })),
      ]
      const waits = matters.length + tasks.length > 0
      expect([id, mine.map((r) => [r.workspace, sorted(r.matters), r.tasks])]).toEqual([
        id,
        waits ? [[v.workspace, sorted(matters), tasks]] : [],
      ])
    }
    expect(w.service.waitingForYou(EMPTY)).toEqual([])
    // 只数数的那一份，和要写话的是同样几次。
    const brief = w.service
      .waitingForYou(null)
      .map(({ run_id, workspace, tasks }) => ({ run_id, workspace, tasks }))
    expect(sorted(w.service.waitingRuns(null))).toEqual(sorted(brief))
    const [any] = must(w.service.run(w.runs[RUN_STATES[0]])).rows.flat()
    const run = must(w.service.run(w.runs[RUN_STATES[0]]))
    expect(w.service.stepOf(run.run_id, any?.id ?? '')).toEqual({
      name: run.name,
      goal: any?.goal ?? '',
    })
    expect(w.service.stepOf(run.run_id, 'no-such')).toBeNull()
    expect(w.service.stepOf('r-none', any?.id ?? '')).toBeNull()
  })

  test('给使用者看的句子写显示名，不写标识', async () => {
    const w = await make()
    const people = Object.entries(w.h.people).map(([id, { name }]) => ({ id, name }))
    // 每个岗位都填上全部的人，模型不同、没登记的都会被说到。
    const page = threeDrafts()
    const everyone = people.map((p) => p.id)
    await w.h.prepare(EMPTY, {
      ...page,
      posts: Object.fromEntries(Object.keys(page.posts).map((post) => [post, everyone])),
    })
    const { problems, notes } = must(await w.service.preview(EMPTY, page.id))
    const said = [
      ...[...problems, ...notes].map((p) => p.message),
      ...RUN_STATES.flatMap((run) => sentencesOf(must(w.service.run(w.runs[run])))),
    ]
    expect(said.filter((s) => people.some((p) => s.includes(p.name))).length).toBeGreaterThan(10)
    for (const s of said)
      for (const p of people)
        if (p.name !== p.id) expect(s).not.toMatch(new RegExp(`(?<![\\w-])${p.id}(?![\\w-])`))
  })

  test('两个 bot 重名：格子里、谁接替谁、能换成谁都带上标识，分得清', async () => {
    const w = await make()
    const get = () => must(w.service.run(w.runs.swapped))
    const seatIn = (v: RunView) =>
      v.rows.flat().flatMap((s) => s.seats.filter((x) => x.instead_of !== null))[0]
    const before = seatIn(get())
    const [now, old] = [before?.who, before?.instead_of]
    if (!now || !old) throw new Error('这次运行该换过人')
    expect(now.name).not.toContain(now.id)
    w.rename(old.id, now.name)
    const v = get()
    expect(seatIn(v)).toMatchObject({
      who: { id: now.id, name: `${now.name}（${now.id}）` },
      instead_of: { id: old.id, name: `${now.name}（${old.id}）` },
    })
    for (const { people, confirm_stopped } of offersOf(v)) {
      const names = (people ?? []).map((p) => p.name)
      expect(new Set(names).size).toBe(names.length)
      if (confirm_stopped?.who.id === now.id)
        expect(confirm_stopped.who.name).toBe(`${now.name}（${now.id}）`)
    }
  })

  test('页面要写出来的几样各在自己那一格', async () => {
    const w = await make()
    const v = (run: RunState) => must(w.service.run(w.runs[run]))
    const seat = (run: RunState, step: number, n = 0) =>
      v(run).rows[step]?.flatMap((s) => s.seats)[n]
    expect(seat('round2', 1)?.round).toBe(2)
    expect(seat('round2', 1)?.back?.text).toMatch(/\S/)
    expect(seat('round2', 1)?.back?.by).not.toBe('user')
    expect(seat('swapped', 2)?.instead_of?.id).not.toBe(seat('swapped', 2)?.who.id)
    const missing = v('missing').rows[1]?.[0]?.missing ?? []
    expect(missing).toHaveLength(1)
    expect(missing[0]?.why).toMatch(/\S/)
    expect(seat('running', 0)?.model?.reported).toMatch(/\S/)
    const turn = v('your_turn').turns[0]
    expect(turn?.offers.map((o) => o.op)).toEqual(['seen', 'rework'])
    expect(turn?.doc.text.length).toBeGreaterThan(100)
    expect(v('done').final?.doc?.text.length).toBeGreaterThan(100)
    expect(v('stopped').final).toBeNull()
    expect(v('back_exhausted').pauses[0]?.offers.map((o) => o.op)).toEqual([
      'once_more',
      'use_as_is',
    ])
  })
})

describe('使用者的决定', () => {
  test('没有的运行、旧页面上点的、结束了的都不收，什么都没变', async () => {
    const w = await make()
    const get = (run: RunState) => must(w.service.run(w.runs[run]))
    const v = get('your_turn')
    const seen = { op: 'seen', step: v.turns[0]?.step as string } as const
    const gone = `r-${'f'.repeat(16)}`
    expect(code(w.service.run(gone))).toBe('flow_run_not_found')
    expect(code(await w.service.decide(gone, { op: 'stop' }, 1))).toBe('flow_run_not_found')
    for (const seq of [v.seq - 1, v.seq + 1])
      expect(code(await w.service.decide(v.run_id, seen, seq))).toBe('flow_run_changed')
    expect(get('your_turn')).toEqual(v)
    for (const run of ['done', 'stopped'] as const) {
      const { run_id, seq } = get(run)
      expect(code(await w.service.decide(run_id, { op: 'stop' }, seq))).toBe('flow_not_allowed')
      expect(get(run).seq).toBe(seq)
    }
  })

  test('多了一条不改状态的事件，旧页面也不收；重新看过就收', async () => {
    const w = await make()
    const v = must(w.service.run(w.runs.your_turn))
    w.touch('your_turn')
    const now = must(w.service.run(v.run_id))
    expect(now).toEqual({ ...v, seq: now.seq })
    expect(now.seq).toBeGreaterThan(v.seq)
    expect(code(await w.service.decide(v.run_id, { op: 'stop' }, v.seq))).toBe('flow_run_changed')
    must(await w.service.decide(v.run_id, { op: 'stop' }, now.seq))
  })

  test('写法不对的决定不收，什么都没变', async () => {
    const w = await make()
    const v = must(w.service.run(w.runs.your_turn))
    const doc = v.turns[0]?.doc
    if (!doc) throw new Error('该轮到使用者看')
    const { step, seat } = doc
    for (const d of [
      { op: 'rework', step, seat, note: '' },
      { op: 'rework', step, seat, note: ' \n' },
      { op: 'rework', step, seat, note: '字'.repeat(FLOW_NOTE_MAX + 1) },
      { op: 'rework', step, seat },
      { op: 'more_time', hours: 0 },
      { op: 'stop', step },
      { op: 'nothing' },
    ])
      expect(code(await w.service.decide(v.run_id, d as FlowDecision, v.seq))).toBe(
        'invalid_arguments',
      )
    expect(must(w.service.run(v.run_id))).toEqual(v)
  })

  test('还停着就不开始新的一步：前面够了也等着，停因没了才开始', async () => {
    const w = await make()
    const v = must(w.service.run(w.runs.deadline))
    const held = offersOf(v).find((o) => o.op === 'drop' && o.blocked === null) as Placed
    const at = v.rows.flat().findIndex((s) => s.id === held.step)
    const after = (x: RunView) => x.rows.flat()[at + 1]?.state
    const dropped = must(await w.service.decide(v.run_id, decisionOf(held), v.seq))
    expect(dropped.rows.flat()[at]?.state).toBe('done')
    expect(dropped.pauses.map((p) => p.pause.reason)).toEqual(['deadline'])
    expect(after(dropped)).toBe('waiting')
    const more = { op: 'more_time', hours: 3 } as const
    const next = must(await w.service.decide(v.run_id, more, dropped.seq))
    expect(next).toMatchObject({ status: 'running', pauses: [] })
    expect(after(next)).toBe('running')
  })

  for (const run of RUN_STATES)
    test(`${run}：给点的都点得成，不给点的都不收`, async () => {
      const count = offersOf(await make().then((w) => must(w.service.run(w.runs[run])))).length
      for (let i = 0; i < count; i++) {
        const w = await make()
        const v = must(w.service.run(w.runs[run]))
        const offer = offersOf(v)[i] as Placed
        if (offer.op === 'swap' && !offer.people?.some((p) => p.blocked === null)) {
          expect(offer.blocked).not.toBeNull()
          continue
        }
        const r = await w.service.decide(v.run_id, decisionOf(offer), v.seq)
        if (offer.blocked !== null) {
          expect(r).toMatchObject({
            ok: false,
            error: { code: 'flow_not_allowed', message: offer.blocked },
          })
          expect(must(w.service.run(v.run_id))).toEqual(v)
          continue
        }
        const next = must(r)
        expect(next.seq).toBeGreaterThan(v.seq)
        expect(must(w.service.run(v.run_id))).toEqual(next)
        // 同一张旧页面再点一次。
        const again = await w.service.decide(v.run_id, decisionOf(offer), v.seq)
        expect(code(again)).toBe('flow_run_changed')
        if (offer.op === 'stop') {
          expect(next.status).toBe('stopped')
          const states = next.rows.flat().flatMap((s) => s.seats.map((x) => x.state))
          for (const s of states) expect(['waiting', 'submitted', 'failed', 'absent']).toContain(s)
        }
      }
    })

  test('退回：轮次加一，写的话留着，它后面的全都重来', async () => {
    const w = await make()
    const v = must(w.service.run(w.runs.your_turn))
    const [turn] = v.turns
    if (!turn) throw new Error('该轮到使用者看')
    const { step, seat, round } = turn.doc
    const note = '第二节的数字要有出处'
    const next = must(await w.service.decide(v.run_id, { op: 'rework', step, seat, note }, v.seq))
    expect(next.turns).toEqual([])
    const rows = next.rows.flat()
    const at = rows.findIndex((s) => s.id === step)
    expect(rows[at]?.seats[seat - 1]).toMatchObject({
      state: 'open',
      round: round + 1,
      back: { by: 'user', text: note },
      result: null,
    })
    for (const s of rows.slice(at + 1)) expect(s.state).toBe('waiting')
  })

  test('换人：没确认停手的、确认错的、不合适的都不收；报过失败的不用确认', async () => {
    const w = await make()
    const v = must(w.service.run(w.runs.running))
    const held = offersOf(v).find((o) => o.op === 'swap' && o.confirm_stopped) as Placed
    const good = decisionOf(held) as Extract<FlowDecision, { op: 'swap' }>
    const { stopped_claim: _claim, ...unconfirmed } = good
    const wrong = { ...good, stopped_claim: `c-${'f'.repeat(16)}` }
    const decide = (d: FlowDecision) => w.service.decide(v.run_id, d, v.seq)
    expect(code(await decide(unconfirmed))).toBe('stop_unconfirmed')
    expect(code(await decide(wrong))).toBe('stop_unconfirmed')
    for (const p of held.people ?? [])
      if (p.blocked !== null)
        expect(await decide({ ...good, to: p.id })).toMatchObject({
          ok: false,
          error: { code: 'flow_not_allowed', message: p.blocked },
        })
    expect(must(w.service.run(v.run_id))).toEqual(v)
    const next = must(await decide(good))
    const seat = next.rows.flat().find((s) => s.id === good.step)?.seats[good.seat - 1]
    expect(seat).toMatchObject({ who: { id: good.to }, state: 'open', round: 1 })
    const failed = must(w.service.run(w.runs.not_enough))
    const offer = failed.pauses[0]?.offers.find((o) => o.op === 'swap')
    expect(offer).not.toHaveProperty('confirm_stopped')
  })

  test('换人：提问时带来了外部内容、还没交，不能换给读不了的人', async () => {
    const w = await make()
    const get = () => must(w.service.run(w.runs.running))
    const { step, seat } = w.askExternal()
    const offer = (v: RunView) =>
      offersOf(v).find((o) => o.op === 'swap' && o.step === step && o.seat === seat) as Placed
    const v = get()
    // 换成同一次运行里别的格子也能选的人：不带外部内容时他是能接的。
    const clean = must((await make()).service.run(w.runs.running))
    const good = decisionOf(offer(clean)) as Extract<FlowDecision, { op: 'swap' }>
    const why = offer(v).people?.find((p) => p.id === good.to)?.blocked
    expect(why).toContain('外部内容')
    const claim = offer(v).confirm_stopped?.claim_id
    const d = { ...good, ...(claim ? { stopped_claim: claim } : {}) }
    expect(code(await w.service.decide(v.run_id, d, v.seq))).toBe('flow_not_allowed')
    expect(get()).toEqual(v)
  })

  test('就用这一版：往下走，复核的结论照实写，另注明是使用者决定的；再退回就作废', async () => {
    const w = await make()
    const v = must(w.service.run(w.runs.back_exhausted))
    const pause = v.pauses[0]?.pause
    if (pause?.reason !== 'back_exhausted') throw new Error('该停在退回用完')
    const { step } = pause
    const at = (x: RunView) => x.rows.flat().find((s) => s.id === step)
    expect(at(v)?.as_is).toBe(false)
    const next = must(await w.service.decide(v.run_id, { op: 'use_as_is', step }, v.seq))
    expect(next).toMatchObject({ status: 'your_turn', pauses: [] })
    expect(at(next)?.as_is).toBe(true)
    expect(at(next)?.seats[0]?.result).toEqual(at(v)?.seats[0]?.result as never)
    const doc = next.turns[0]?.doc
    if (!doc) throw new Error('该轮到使用者看')
    const back = { op: 'rework', step: doc.step, seat: doc.seat, note: '还是改一下' } as const
    expect(at(must(await w.service.decide(v.run_id, back, next.seq)))?.as_is).toBe(false)
  })

  test('停因各解各的：延长只消掉时限，全消掉才接着跑', async () => {
    const w = await make()
    const v = must(w.service.run(w.runs.two_pauses))
    const next = must(await w.service.decide(v.run_id, { op: 'more_time', hours: 3 }, v.seq))
    expect(next.pauses.map((p) => p.pause.reason)).toEqual(['not_enough'])
    expect(next.status).toBe('paused')
    expect(next.deadline_at > v.deadline_at).toBe(true)
    const swap = next.pauses[0]?.offers.find((o) => o.op === 'swap' && !o.blocked) as Placed
    const last = must(await w.service.decide(v.run_id, decisionOf(swap), next.seq))
    expect(last).toMatchObject({ status: 'running', pauses: [] })
  })

  test('还没轮到的那一格选好人：停因没了就由选好的那位开始', async () => {
    const w = await make()
    const v = must(w.service.run(w.runs.person_unfit))
    const offer = v.pauses[0]?.offers.find((o) => o.op === 'swap' && !o.blocked) as Placed
    const d = decisionOf(offer) as Extract<FlowDecision, { op: 'swap' }>
    const next = must(await w.service.decide(v.run_id, d, v.seq))
    expect(next).toMatchObject({ status: 'running', pauses: [] })
    const seat = next.rows.flat().find((s) => s.id === d.step)?.seats[d.seat - 1]
    expect(seat).toMatchObject({ who: { id: d.to }, state: 'open' })
  })

  test('看过了就结束', async () => {
    const w = await make()
    const v = must(w.service.run(w.runs.your_turn))
    const step = v.turns[0]?.step as string
    const next = must(await w.service.decide(v.run_id, { op: 'seen', step }, v.seq))
    expect(next).toMatchObject({ status: 'done', at: null, offers: [], turns: [] })
    expect(next.final?.doc?.text).toBe(v.turns[0]?.doc.text as string)
  })
})

describe('按页读长文', () => {
  /** 第二步正在做的那位，和它看的几份。 */
  const reading = (w: World, run: RunState) => {
    const v = must(w.service.run(w.runs[run]))
    const [first, second] = [v.rows[0], v.rows[1]]
    const seat = second?.[0]?.seats[0]
    const up = (first ?? []).flatMap((s) => s.seats).flatMap((s) => s.result?.submission_id ?? [])
    const who = seat?.who.id as string
    const id = seat?.task_id as string
    const read = (sub: string, over: { who?: string; claim?: string; part?: number } = {}) =>
      w.service.readDoc(
        w.caller(over.who ?? who),
        id,
        over.claim ?? w.claimOf(run),
        sub,
        over.part ?? 1,
      )
    return { up, read, v }
  }

  test('上游每一份都读得到，逐页接起来不缺字；每页不超过上限', async () => {
    const w = await make()
    const { up, read, v } = reading(w, 'missing')
    expect(up).toHaveLength(2)
    for (const sub of up) {
      let all = ''
      for (let part: number | null = 1; part !== null; ) {
        const page: FlowDocPage = must(read(sub, { part }))
        expect(page).toMatchObject({ doc: sub, part })
        expect(Buffer.byteLength(page.text)).toBeLessThanOrEqual(FLOW_DOC_PAGE_MAX_BYTES)
        expect(page.text).not.toContain('�')
        expect(flowDocPage.parse(page)).toEqual(page)
        all += page.text
        part = page.next
      }
      expect(all.length).toBeGreaterThan(100)
      // 全部字段都在，短的也在；长文在最前。
      const fields = v.rows
        .flat()
        .flatMap((s) => s.seats)
        .find((s) => s.result?.submission_id === sub)?.result?.fields
      expect(fields?.length).toBeGreaterThan(1)
      const at = fields?.map((f) => all.indexOf(`${f.name}\n`)) ?? []
      expect(at).not.toContain(-1)
      expect(at[fields?.findIndex((f) => f.text.startsWith('长文 ')) ?? -1]).toBe(0)
      for (const f of fields ?? []) if (!f.text.startsWith('长文 ')) expect(all).toContain(f.text)
      expect(code(read(sub, { part: 99 }))).toBe('not_found')
    }
  })

  test('没给它的、别人的领取、旧的领取、没有的任务，都是一样的 not_found', async () => {
    const w = await make()
    const { up, read } = reading(w, 'missing')
    const other = reading(w, 'round2')
    const sub = up[0] as string
    const none = read(sub, { claim: `c-${'f'.repeat(16)}` })
    expect(code(none)).toBe('not_found')
    expect(read(sub, { who: 'aa' })).toEqual(none)
    expect(read(`s-${'f'.repeat(16)}`)).toEqual(none)
    expect(read(other.up[0] as string)).toEqual(none)
  })

  test('重做时读得到提意见的那一份', async () => {
    const w = await make()
    const { up, read } = reading(w, 'round2')
    for (const sub of up) expect(code(read(sub))).toBe('ok')
    // 选的是哪一个也读得到，不管说明里有没有给全。
    expect(must(read(w.opinion())).text).toContain('verdict\nfix')
  })
})
