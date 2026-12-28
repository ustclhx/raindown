import { describe, expect, test } from 'bun:test'
import {
  FLOW_DOC_PAGE_MAX_BYTES,
  FLOW_NOTE_MAX,
  type FlowDecision,
  type FlowDefinition,
  type FlowDocPage,
  type FlowPauseReason,
  type FlowPlace,
  type FlowProblemCode,
  type FlowWorkStep,
  flowDocPage,
  flowSeats,
  isOwnerStep,
  type Result,
  SUBMISSION_IDEMPOTENCY_KEY_MAX,
} from '@raindown/core'
import type { RoleCaller } from '../src/delivery/hooks.ts'
import type { FlowService, RunOffer, RunView } from '../src/flows/types.ts'

/**
 * `FlowService` 的约定测试（add-flows 1.5）：假实现和真服务都要过同一组。只看接口上看得到的，
 * 不看谁怎么存；要的情形由调用方备好，真服务用真的账本走出来。
 */

export const CONTRACT_RUNS = [
  'running',
  'round2',
  'swapped',
  'missing',
  'not_enough',
  'back_exhausted',
  'deadline',
  'person_unfit',
  'two_pauses',
  'your_turn',
  'done',
  'stopped',
] as const
export type ContractRun = (typeof CONTRACT_RUNS)[number]

export interface FlowWorld {
  service: FlowService
  /** 一个工作流也没有的项目。 */
  empty: string
  /** 有能开跑的 `flow`、写坏的 `broken`、存过之后人变了的 `stale`，还能再开一次的项目。 */
  workspace: string
  flow: string
  broken: string
  stale: string
  /** 已经到同时跑的上限的项目，里面也有 `flow`。 */
  full: string
  /** 停在每种状态的运行，见 design D12 的表。`missing` 里第二步已经被人领走。 */
  runs: Record<ContractRun, string>
  /** 用角色凭据读长文的那个人。 */
  caller(role: string): RoleCaller
  /** `running` 里正在做、还没交的一格提问，带来外部内容；返回是哪一格。项目里没有能读外部内容的人。 */
  askExternal(): { step: string; seat: number }
  /** 给这次运行多记一条不改状态的事件，例如检查结果。 */
  touch(run: ContractRun): void
  /** 改一个角色的显示名。 */
  rename(role: string, name: string): void
  /** `round2` 里提意见的那份结果单的编号：它的说明里有，页面上看不到。 */
  opinion(): string
  /** `round2`、`missing` 里第二步此刻的领取编号。 */
  claimOf(run: ContractRun): string
}

const code = (r: Result<unknown>) => (r.ok ? 'ok' : r.error.code)
const must = <T>(r: Result<T>): T => {
  if (!r.ok) throw new Error(`${r.error.code}：${r.error.message}`)
  return r.data
}
type Placed = RunOffer & { step?: string; seat?: number }

/** 页面上全部能点和不能点的，连同点在哪一步哪一格。 */
export const offersOf = (v: RunView): Placed[] => [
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
export const sentencesOf = (v: RunView): string[] =>
  [
    ...v.pauses.map((p) => p.message),
    ...offersOf(v).flatMap((o) => [o.blocked, ...(o.people ?? []).map((p) => p.blocked)]),
  ].filter((s) => s !== null)

/** 照页面给的把表单填好。 */
export function decisionOf(o: Placed): FlowDecision {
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

export function flowServiceContract(name: string, make: () => Promise<FlowWorld>): void {
  describe(`${name}：定义`, () => {
    test('没有工作流的项目是空的，没有的项目报错', async () => {
      const { service, empty } = await make()
      expect(must(await service.list(empty))).toEqual([])
      expect(service.runs(empty, 10)).toEqual([])
      expect(code(await service.list('ws/nowhere'))).toBe('unknown_workspace')
      expect(code(await service.get(empty, 'nowhere'))).toBe('flow_not_found')
    })

    test('列表和详情说的一样；写坏的也列出来，能删', async () => {
      const w = await make()
      const list = must(await w.service.list(w.workspace))
      expect(list.length).toBeGreaterThanOrEqual(3)
      for (const item of list) {
        const view = must(await w.service.get(w.workspace, item.id))
        expect(view).toMatchObject({
          name: item.name,
          use_when: item.use_when,
          version: item.version,
          seats: item.seats,
          broken: item.broken,
        })
        expect(view.problems).toHaveLength(item.problems)
        expect(view.definition === null).toBe(item.broken)
        if (view.definition) expect(view.seats).toBe(flowSeats(view.definition))
        expect(view.file).toBe(`config/flows/${w.workspace.slice(3)}/${item.id}.yaml`)
      }
      const at = (id: string) => list.find((x) => x.id === id)
      expect(at(w.flow)).toMatchObject({ broken: false, problems: 0 })
      const broken = at(w.broken)
      expect(broken).toMatchObject({ broken: true, name: w.broken })
      expect(broken?.problems).toBeGreaterThan(0)
      must(await w.service.remove(w.workspace, w.broken, broken?.version as string))
      expect(code(await w.service.get(w.workspace, w.broken))).toBe('flow_not_found')
    })

    test('存和删都带看到的那一版：旧的、少带的都不收，什么都没变', async () => {
      const w = await make()
      const get = async () => must(await w.service.get(w.workspace, w.flow))
      const old = await get()
      const def = old.definition as FlowDefinition
      const saved = must(
        await w.service.save(w.workspace, { ...def, name: '改过的名字' }, old.version),
      )
      expect(saved).toMatchObject({ name: '改过的名字', problems: [] })
      expect(saved.version).not.toBe(old.version)
      expect(code(await w.service.save(w.workspace, def, old.version))).toBe('flow_changed')
      expect(code(await w.service.save(w.workspace, def, null))).toBe('flow_changed')
      expect(code(await w.service.remove(w.workspace, w.flow, old.version))).toBe('flow_changed')
      expect(await get()).toEqual(saved)
      // 新建给 null；没有这个名字却带了版本的不收。
      const fresh = { ...def, id: 'another-one' }
      expect(code(await w.service.remove(w.workspace, 'another-one', old.version))).toBe(
        'flow_changed',
      )
      expect(code(await w.service.save(w.workspace, fresh, old.version))).toBe('flow_changed')
      must(await w.service.save(w.workspace, fresh, null))
      must(await w.service.remove(w.workspace, w.flow, saved.version))
      expect(code(await w.service.get(w.workspace, w.flow))).toBe('flow_not_found')
      // 看过之后删了的：再存、再删、开跑都是"变了"。
      const { version } = saved
      expect(code(await w.service.save(w.workspace, def, version))).toBe('flow_changed')
      expect(code(await w.service.remove(w.workspace, w.flow, version))).toBe('flow_changed')
      const start = { workspace: w.workspace, flow: w.flow, version, ask: '写一份', key: 'k-gone' }
      expect(code(await w.service.start(start))).toBe('flow_changed')
    })

    test('互相等着、引用不到、候补不合适、同一个人、凑不够份数：都报在那一处，存不进', async () => {
      const w = await make()
      const { definition, version } = must(await w.service.get(w.workspace, w.flow))
      const people = must(await w.service.people(w.workspace)).people
      const dispatches = people.find((p) => p.blocked !== null)?.id as string
      const edit = (change: (d: FlowDefinition, work: FlowWorkStep[]) => void) => {
        const d = structuredClone(definition) as FlowDefinition
        change(
          d,
          d.steps.filter((s): s is FlowWorkStep => !isOwnerStep(s)),
        )
        return d
      }
      // 这三步依次是：几个人各写一份、一个人合、另一个人核（不能同人、不能同模型）。
      const [draft, merge, review] = edit(() => {}).steps as [
        FlowWorkStep,
        FlowWorkStep,
        FlowWorkStep,
      ]
      const place = (d: FlowDefinition, s: FlowWorkStep) => d.places[s.by] as FlowPlace
      const cases: [FlowDefinition, string, FlowProblemCode][] = [
        [
          edit((_, [a]) => {
            if (a) a.after = [merge.id]
          }),
          `steps.${draft.id}.after`,
          'cycle',
        ],
        [
          edit((_, [, b]) => {
            if (b) b.after = ['nowhere']
          }),
          `steps.${merge.id}.after`,
          'missing_ref',
        ],
        [
          edit((_, [a]) => {
            if (a) a.by = 'constructor'
          }),
          `steps.${draft.id}.by`,
          'missing_ref',
        ],
        [
          edit((d) => {
            place(d, merge).backup = [dispatches]
          }),
          `places.${merge.by}.backup`,
          'person_dispatches',
        ],
        [
          edit((d) => {
            place(d, merge).backup = [...place(d, review).who]
          }),
          `steps.${review.id}.not_by`,
          'same_person',
        ],
        [
          edit((d) => {
            place(d, draft).who.length = 1
          }),
          `steps.${draft.id}.separate`,
          'separate',
        ],
        [
          edit((_, [, b]) => {
            if (b)
              b.at_least =
                place(
                  edit(() => {}),
                  draft,
                ).who.length + 1
          }),
          `steps.${merge.id}.at_least`,
          'at_least',
        ],
      ]
      for (const [d, at, code] of cases) {
        const { problems } = must(await w.service.check(w.workspace, d))
        expect(problems.map((p) => [p.at, p.code])).toContainEqual([at, code])
        expect(await w.service.save(w.workspace, d, version)).toMatchObject({
          ok: false,
          error: { code: 'invalid_flow', details: { problems } },
        })
      }
      expect(must(await w.service.get(w.workspace, w.flow)).version).toBe(version)
    })

    test('有问题就不存：一次列出全部，和先核一遍说的一样', async () => {
      const w = await make()
      const view = must(await w.service.get(w.workspace, w.flow))
      const def = view.definition as FlowDefinition
      const people = must(await w.service.people(w.workspace)).people
      const dispatches = people.find((p) => p.blocked !== null)?.id as string
      const [place, first] = Object.entries(def.places)[0] as [string, { who: string[] }]
      const bad = {
        ...def,
        places: { ...def.places, [place]: { ...first, who: [dispatches, 'nobody'] } },
      }
      const { problems } = must(await w.service.check(w.workspace, bad))
      expect(problems.map((p) => p.code)).toEqual(
        expect.arrayContaining(['person_dispatches', 'person_missing']),
      )
      for (const p of problems) expect(p.message).toMatch(/[一-鿿]/)
      expect(problems.find((p) => p.code === 'person_missing')).toMatchObject({
        at: `places.${place}.who`,
        who: ['nobody'],
      })
      const r = await w.service.save(w.workspace, bad, view.version)
      expect(r).toMatchObject({ ok: false, error: { code: 'invalid_flow', details: { problems } } })
      expect(must(await w.service.get(w.workspace, w.flow))).toEqual(view)
      // 第 3 期的键单独说"还不支持"，和写错字的分开。
      const later = { ...def, every: '1d', evry: 1 }
      const said = must(await w.service.check(w.workspace, later)).problems
      expect(said.map((p) => [p.at, p.code]).sort()).toEqual([
        ['every', 'not_yet'],
        ['evry', 'unknown_key'],
      ])
      expect(said.find((p) => p.at === 'every')?.message).toContain('还不支持')
    })

    test('先核一遍时可以假定没填模型的填了什么；已经登记的不看它，什么都不写', async () => {
      const w = await make()
      const { people } = must(await w.service.people(w.workspace))
      const ready = people.filter((p) => p.blocked === null)
      const bare = ready.find((p) => p.model === null)?.id as string
      const known = ready.find((p) => p.model !== null)
      const other = known?.id as string
      const t = w.service.templates().find((x) => x.id === 'make-and-check')
      const def = {
        ...t?.definition,
        places: { maker: { who: [other] }, checker: { who: [bare] } },
      }
      const codes = async (models?: Record<string, string>) =>
        must(await w.service.check(w.workspace, def, models)).problems.map((p) => p.code)
      expect(await codes()).toEqual(['model_missing'])
      expect(await codes({ [bare]: 'model-new' })).toEqual([])
      expect(await codes({ [bare]: known?.model as string })).toEqual(['model_same'])
      expect(await codes({ [bare]: 'model-new', [other]: 'model-new' })).toEqual([])
      expect(must(await w.service.people(w.workspace)).people).toEqual(people)
    })

    test('两个模板：没填人时存不了，填好就能存', async () => {
      const w = await make()
      const templates = w.service.templates()
      expect(templates.map((t) => t.id).sort()).toEqual(['make-and-check', 'three-drafts'])
      const ready = must(await w.service.get(w.workspace, w.flow)).definition as FlowDefinition
      for (const t of templates) {
        expect(Object.keys(t.places).sort()).toEqual(Object.keys(t.definition.places).sort())
        for (const need of ['同一台电脑', '共享记忆', '同一个会话']) expect(t.note).toContain(need)
        const empty = must(await w.service.check(w.empty, t.definition))
        for (const key of Object.keys(t.places))
          expect(empty.problems.map((p) => p.at)).toContain(`places.${key}.who`)
        // 改返回的那一份，不影响下一次给的。
        t.definition.name = '改掉'
      }
      expect(w.service.templates().map((t) => t.definition.name)).not.toContain('改掉')
      must(await w.service.save(w.empty, ready, null))
      expect(must(await w.service.list(w.empty))).toHaveLength(1)
    })
  })

  describe(`${name}：开跑`, () => {
    test('第一批同时放行；同一个重发号只开一次', async () => {
      const w = await make()
      const { version } = must(await w.service.get(w.workspace, w.flow))
      const input = { workspace: w.workspace, flow: w.flow, version, ask: '写一份', key: 'k-1' }
      const { run_id } = must(await w.service.start(input))
      expect(must(await w.service.start(input))).toEqual({ run_id })
      expect(must(await w.service.start({ ...input, ask: ' 写一份\n' }))).toEqual({ run_id })
      const v = must(w.service.run(run_id))
      expect(v).toMatchObject({ status: 'running', ask: '写一份', pauses: [], turns: [] })
      expect(v.rows[0]?.flatMap((s) => s.seats).map((s) => [s.state, s.round])).toEqual(
        (v.rows[0]?.flatMap((s) => s.seats) ?? []).map(() => ['open', 1]),
      )
      for (const s of v.rows.slice(1).flat()) expect(s.state).toBe('waiting')
      expect(w.service.runs(w.workspace, 1)[0]?.run_id).toBe(run_id)
      expect(w.service.runs(w.workspace, 50).filter((r) => r.run_id === run_id)).toHaveLength(1)
    })

    test('重发号一样、内容变了：不开，说出原来是哪一次；换个号就能开', async () => {
      const w = await make()
      const { version, definition } = must(await w.service.get(w.workspace, w.flow))
      const input = { workspace: w.workspace, flow: w.flow, version, ask: '第一条', key: 'k-3' }
      const { run_id } = must(await w.service.start(input))
      const changed = must(
        await w.service.save(w.workspace, { ...definition, name: '改了名字' }, version),
      )
      for (const over of [
        { ask: '第二条' },
        { version: changed.version },
        { flow: w.stale },
        { ask: '第二条', flow: 'nowhere' },
      ]) {
        const r = await w.service.start({ ...input, ...over })
        expect(r.ok ? r.data : [r.error.code, r.error.details]).toEqual([
          'idempotency_conflict',
          { run_id },
        ])
      }
      // 后来改过工作流的，原样重发还是原来那次。
      expect(must(await w.service.start(input))).toEqual({ run_id })
      expect(w.service.runs(w.workspace, 50).filter((r) => r.ask === '第二条')).toHaveLength(0)
      must(await w.service.start({ ...input, version: changed.version, ask: '第二条', key: 'k-4' }))
    })

    test('旧版本、有问题的、写坏的、话不对的、到了上限的都不开', async () => {
      const w = await make()
      const start = async (workspace: string, flow: string, over: object = {}) => {
        const { version } = must(await w.service.get(workspace, flow))
        const base = { workspace, flow, version, ask: '写一份', key: `k-${flow}` }
        return code(await w.service.start({ ...base, ...over }))
      }
      const before = w.service.runs(w.workspace, 50).length
      expect(await start(w.workspace, w.flow, { version: 'f'.repeat(16) })).toBe('flow_changed')
      expect(await start(w.workspace, w.flow, { flow: 'nowhere' })).toBe('flow_changed')
      expect(await start(w.workspace, w.stale)).toBe('invalid_flow')
      expect(await start(w.workspace, w.broken)).toBe('invalid_flow')
      for (const ask of ['', ' \n', '字'.repeat(1001)])
        expect(await start(w.workspace, w.flow, { ask })).toBe('invalid_arguments')
      for (const key of ['', 'k'.repeat(SUBMISSION_IDEMPOTENCY_KEY_MAX + 1)])
        expect(await start(w.workspace, w.flow, { key })).toBe('invalid_arguments')
      expect(w.service.runs(w.workspace, 50)).toHaveLength(before)
      expect(await start(w.full, w.flow)).toBe('flow_limit')
    })

    test('改了、删了定义，正在跑的照原来的走', async () => {
      const w = await make()
      const { version, definition } = must(await w.service.get(w.workspace, w.flow))
      const { run_id } = must(
        await w.service.start({
          workspace: w.workspace,
          flow: w.flow,
          version,
          ask: '写一份',
          key: 'k-2',
        }),
      )
      const before = must(w.service.run(run_id))
      must(await w.service.remove(w.workspace, w.flow, version))
      expect(must(w.service.run(run_id))).toEqual(before)
      expect(before.rows.flat().map((s) => s.id)).toEqual(
        (definition as FlowDefinition).steps.map((s) => s.id),
      )
    })
  })

  describe(`${name}：运行页的每种状态`, () => {
    const PAUSED: Partial<Record<ContractRun, FlowPauseReason[]>> = {
      not_enough: ['not_enough'],
      back_exhausted: ['back_exhausted'],
      deadline: ['deadline'],
      person_unfit: ['person_unfit'],
      two_pauses: ['deadline', 'not_enough'],
    }
    for (const run of CONTRACT_RUNS)
      test(`${run}：状态对得上，总有一样能做的`, async () => {
        const w = await make()
        const v = must(w.service.run(w.runs[run]))
        const reasons = PAUSED[run] ?? []
        expect(v.pauses.map((p) => p.pause.reason).sort()).toEqual(reasons)
        const status =
          run === 'done' || run === 'stopped' || run === 'your_turn'
            ? run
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
        })
      })

    test('在等使用者的几次：停下的、轮到他看的、有 bot 在问他的，一次一条，别的都不在', async () => {
      const w = await make()
      const sorted = (list: readonly object[]) => list.map((x) => JSON.stringify(x)).sort()
      for (const id of CONTRACT_RUNS) {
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
      expect(w.service.waitingForYou(w.empty)).toEqual([])
      // 只数数的那一份，和要写话的是同样几次。
      const brief = w.service
        .waitingForYou(null)
        .map(({ run_id, workspace, tasks }) => ({ run_id, workspace, tasks }))
      expect(sorted(w.service.waitingRuns(null))).toEqual(sorted(brief))
      const [any] = must(w.service.run(w.runs[CONTRACT_RUNS[0]])).rows.flat()
      const run = must(w.service.run(w.runs[CONTRACT_RUNS[0]]))
      expect(w.service.stepOf(run.run_id, any?.id ?? '')).toEqual({
        name: run.name,
        goal: any?.goal ?? '',
      })
      expect(w.service.stepOf(run.run_id, 'no-such')).toBeNull()
      expect(w.service.stepOf('r-none', any?.id ?? '')).toBeNull()
    })

    test('给使用者看的句子写显示名，不写标识', async () => {
      const w = await make()
      const { people } = must(await w.service.people(w.workspace))
      expect(new Set(people.map((p) => p.name)).size).toBe(people.length)
      const def = must(await w.service.get(w.workspace, w.flow)).definition as FlowDefinition
      const everyone = people.slice(0, 8).map((p) => p.id)
      const places = Object.fromEntries(
        Object.entries(def.places).map(([k, p]) => [k, { ...p, who: everyone }]),
      )
      const { problems } = must(await w.service.check(w.workspace, { ...def, places }))
      const said = [
        ...problems.map((p) => p.message),
        ...people.flatMap((p) => p.blocked ?? []),
        ...CONTRACT_RUNS.flatMap((run) => sentencesOf(must(w.service.run(w.runs[run])))),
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
      const v = (run: ContractRun) => must(w.service.run(w.runs[run]))
      const seat = (run: ContractRun, step: number, n = 0) =>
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
      expect(v('done').final?.text.length).toBeGreaterThan(100)
      expect(v('stopped').final).toBeNull()
      expect(v('back_exhausted').pauses[0]?.offers.map((o) => o.op)).toEqual([
        'once_more',
        'use_as_is',
      ])
    })
  })

  describe(`${name}：使用者的决定`, () => {
    test('没有的运行、旧页面上点的、结束了的都不收，什么都没变', async () => {
      const w = await make()
      const get = (run: ContractRun) => must(w.service.run(w.runs[run]))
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

    for (const run of CONTRACT_RUNS)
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
            for (const s of states)
              expect(['waiting', 'submitted', 'failed', 'absent']).toContain(s)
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
      expect(next.final?.text).toBe(v.turns[0]?.doc.text as string)
    })
  })

  describe(`${name}：按页读长文`, () => {
    /** 第二步正在做的那位，和它看的几份。 */
    const reading = (w: FlowWorld, run: ContractRun) => {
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
}
