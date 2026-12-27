import {
  docWords,
  FLOW_DOC_PAGE_MAX_BYTES,
  FLOW_EVENT_PAYLOADS,
  FLOW_RUNS_PER_WORKSPACE,
  type FlowDecision,
  type FlowDefinition,
  type FlowPause,
  type FlowPlace,
  type FlowProblem,
  type FlowSeatState,
  type FlowStep,
  type FlowTemplate,
  type FlowWorkStep,
  fail,
  flowDecision,
  flowPersonName,
  flowSeats,
  giveName,
  giveOptional,
  isOwnerStep,
  type NormalizedField,
  ok,
  type ProtocolErrorCode,
  parseFlow,
  placeOfStep,
  type Result,
  type SubmissionModel,
  sameModel,
  samePause,
} from '@raindown/core'
import { z } from 'zod'
import type {
  FlowService,
  FlowView,
  RunDocView,
  RunOffer,
  RunPauseView,
  RunPerson,
  RunSeatView,
  RunStepView,
  RunView,
} from '../src/flows/types.ts'

/**
 * `FlowService` 的假实现（add-flows 1.5）：全在内存、有状态，页面不等推进那一块就能做完 D12 的全部状态。
 * `FLOW_FAKE` 里每种状态各有一份现成数据，字段和真服务一样；八种决定都会真的改状态，按钮给不给点照
 * design D3 的表。它不推进：没有 bot 来交，退回、换人之后就停在"待领"。真服务也要过 `flow-contract.ts` 里的同一组测试。
 */

const HOUR = 3_600_000
const START = Date.parse('2026-12-28T01:00:00.000Z')
const iso = (ms: number) => new Date(ms).toISOString()
const hex = (n: number) => n.toString(16).padStart(16, '0')

export const FLOW_FAKE = {
  /** 一个工作流也没有的项目。 */
  empty: 'ws/demo-empty',
  /** 有两个能开跑的工作流、一个写坏的、一个人变了的；没有在跑的，有一次跑完的。 */
  workspace: 'ws/demo-app',
  /** 已经有三次在跑，再开就到上限。 */
  full: 'ws/demo-full',
  flows: {
    /** 选好人、能开跑。 */
    ready: 'three-drafts',
    ready_small: 'make-and-check',
    /** 存过之后一个 bot 没了模型。 */
    stale: 'stale-people',
    broken: 'broken-file',
  },
  people: {
    /** 没填模型的。 */
    no_model: 'dd',
    /** 能派活、不能接只读的。 */
    dispatches: 'entry-bot',
  },
  /** 每种状态各一次运行。 */
  runs: {
    running: `r-${hex(1)}`,
    round2: `r-${hex(2)}`,
    swapped: `r-${hex(3)}`,
    missing: `r-${hex(4)}`,
    not_enough: `r-${hex(5)}`,
    back_exhausted: `r-${hex(6)}`,
    deadline: `r-${hex(7)}`,
    person_unfit: `r-${hex(8)}`,
    two_pauses: `r-${hex(9)}`,
    your_turn: `r-${hex(10)}`,
    done: `r-${hex(11)}`,
    stopped: `r-${hex(12)}`,
  },
} as const
export type FakeRun = keyof typeof FLOW_FAKE.runs

// ---------- 人和定义 ----------

interface Role {
  id: string
  name: string
  model: string | null
  dispatches?: boolean
  reads_external?: boolean
}
const ROLES: Role[] = [
  { id: 'aa', name: '示例甲', model: 'model-a' },
  { id: 'bb', name: '示例乙', model: 'model-b' },
  { id: 'cc', name: '示例丙', model: 'model-c' },
  { id: 'dd', name: '示例丁', model: null },
  { id: 'demo-bot', name: '示例合稿', model: 'model-d' },
  { id: 'entry-bot', name: '示例总入口', model: 'model-a', dispatches: true },
]

const NOTE =
  'Raindown 管不到同一台电脑上的文件、平台自己的共享记忆，也管不到同一个会话里前面做过的事。独立的几份最好各开一个新会话。'

const threeDrafts = (
  who: { writer: string[]; lead: string[]; reviewer: string[] },
  over: Partial<FlowDefinition> = {},
): FlowDefinition => ({
  id: 'three-drafts',
  name: '多方独立出方案',
  use_when: '大方案，要比较几种思路',
  places: {
    writer: { who: who.writer, different_models: true },
    lead: { who: who.lead },
    reviewer: { who: who.reviewer },
  },
  limits: { hours: 24, parallel: 4 },
  steps: [
    {
      id: 'draft',
      by: 'writer',
      goal: '独立写一份方案',
      separate: true,
      gives: { plan: 'doc', unsure: 'line' },
    },
    {
      id: 'merge',
      by: 'lead',
      after: ['draft'],
      at_least: 2,
      goal: '合成一稿，写明取舍',
      gives: { plan: 'doc', choices: 'list' },
    },
    {
      id: 'review',
      by: 'reviewer',
      after: ['merge'],
      goal: '逐条写必须改和可以不改的',
      not_by: ['merge'],
      other_model: ['merge'],
      gives: { verdict: ['ok', 'fix'], 'must?': 'list' },
      back: { when: { verdict: 'fix' }, max: 2 },
    },
    { id: 'read', by: 'owner', after: ['review'], shows: 'merge.plan' },
  ],
  ...over,
})

const makeAndCheck = (maker: string[], checker: string[]): FlowDefinition => ({
  id: 'make-and-check',
  name: '一人做一人核',
  use_when: '一件事要有人把关',
  places: { maker: { who: maker }, checker: { who: checker } },
  limits: { hours: 24, parallel: 4 },
  steps: [
    { id: 'make', by: 'maker', goal: '把这件事做出来', gives: { result: 'doc' } },
    {
      id: 'check',
      by: 'checker',
      after: ['make'],
      goal: '核一遍，写明要改什么',
      not_by: ['make'],
      other_model: ['make'],
      gives: { verdict: ['ok', 'fix'], 'must?': 'list' },
      back: { when: { verdict: 'fix' }, max: 2 },
    },
    { id: 'read', by: 'owner', after: ['check'], shows: 'make.result' },
  ],
})

const TEMPLATES: FlowTemplate[] = [
  {
    id: 'three-drafts',
    name: '多方独立出方案',
    use_when: '大方案，要比较几种思路',
    note: NOTE,
    places: {
      writer: { label: '各写一份', need: 3 },
      lead: { label: '合成一稿', need: 1 },
      reviewer: { label: '复核', need: 1 },
    },
    definition: threeDrafts({ writer: [], lead: [], reviewer: [] }),
  },
  {
    id: 'make-and-check',
    name: '一人做一人核',
    use_when: '一件事要有人把关',
    note: NOTE,
    places: { maker: { label: '来做', need: 1 }, checker: { label: '来核', need: 1 } },
    definition: makeAndCheck([], []),
  },
]
const FULL = { writer: ['aa', 'bb', 'cc'], lead: ['demo-bot'], reviewer: ['bb'] }

// ---------- 一次运行 ----------

interface Seat {
  seat: number
  who: string
  state: FlowSeatState
  round: number
  task_id: string | null
  claim_id: string | null
  instead_of: string | null
  handled: string[]
  result: { submission_id: string; summary: string; fields: NormalizedField[] } | null
  model: SubmissionModel | null
  back: { by: string; text: string; submission_id?: string } | null
  /** 本人自己的上一版。 */
  mine: { submission_id: string; fields: NormalizedField[] } | null
  why: string | null
  question: string | null
  /** 这张任务带外部标记；换了人也还在。 */
  external: boolean
}
interface Run {
  run_id: string
  workspace: string
  key: string
  /** 开跑时带的那一版。 */
  version: string
  def: FlowDefinition
  ask: string
  started: number
  deadline: number
  ended: { at: number; how: 'done' | 'stopped' } | null
  seq: number
  pauses: FlowPause[]
  seats: Record<string, Seat[]>
  seen: Set<string>
}

const HELD: ReadonlySet<FlowSeatState> = new Set([
  'open',
  'working',
  'asking',
  'answered',
  'expired',
])
const SETTLED: ReadonlySet<FlowSeatState> = new Set(['submitted', 'absent'])
const refuse = (code: ProtocolErrorCode, message: string, details?: unknown): Result<never> =>
  fail('failure', code, message, details)

const PLAN = (who: string, round: number) =>
  [
    `# 方案（${who}，第 ${round} 稿）`,
    '先做最小的一版：三个人各写一份，合成一稿，再请另一个人核。',
    ...Array.from(
      { length: 12 },
      (_, i) => `${i + 1}. 这一段写清楚要做什么、为什么这样做、做完怎么看出来是好的。`,
    ),
  ].join('\n\n')

/** 按 `gives` 填一份像样的结果。 */
const filled = (step: FlowWorkStep, who: string, round: number, verdict: string) =>
  Object.entries(step.gives).flatMap(([key, give]): NormalizedField[] => {
    const name = giveName(key)
    if (Array.isArray(give)) return [{ name, type: 'choice', choice: verdict }]
    if (give === 'doc') return [{ name, type: 'doc', doc: PLAN(who, round) }]
    if (giveOptional(key) && verdict === 'ok') return []
    return [
      {
        name,
        type: 'text',
        text: give === 'line' ? '费用还没有核实' : '第二节的数字没有出处\n第四节和第一节说法不一致',
      },
    ]
  })

/** 和 `flow.started` 核的一样。 */
const { ask, key } = FLOW_EVENT_PAYLOADS['flow.started'].shape
const startWords = z.object({ ask, key })
const badInput = (error: z.ZodError): Result<never> =>
  fail('usage', 'invalid_arguments', error.issues[0]?.message ?? '')

export interface FlowFake {
  service: FlowService
  /** 页面"当场填模型"走改角色的入口；假实现里用它代替，返回之后 `people`、`check` 都按新的算。 */
  setModel(role: string, model: string | null): void
  /** 改显示名；给 null 就是把这个角色删掉。 */
  setName(role: string, name: string | null): void
  /** 这一格此刻的领取编号；没人领着是空文字。 */
  claimOf(run_id: string, step: string, seat: number): string
  /** 上次退回这一格的那份结果单；没有是空文字。 */
  opinionOf(run_id: string, step: string, seat: number): string
  /** 这一格提问，并带来外部内容。 */
  askExternal(run_id: string, step: string, seat: number): void
  /** 多一条不改状态的事件，例如检查结果；只有序号往后走。 */
  touch(run_id: string): void
  /** 现在的时刻（毫秒），延长时限从它算。 */
  now: number
}

export function createFlowFake(): FlowFake {
  const roles = structuredClone(ROLES)
  const role = (id: string) => roles.find((r) => r.id === id)
  const called = (id: string) => flowPersonName(roles, id)
  const person = (id: string): RunPerson => ({ id, name: role(id)?.name ?? id })
  let ids = 100
  const nextId = (prefix: string) => `${prefix}-${hex(ids++)}`
  const taskId = () => `t-20261228-${String(ids++).padStart(4, '0')}`

  // ---------- 定义 ----------

  interface Stored {
    version: string
    def: FlowDefinition | null
  }
  const files = new Map<string, Map<string, Stored>>()
  const put = (workspace: string, id: string, def: FlowDefinition | null): Stored => {
    const of = files.get(workspace) ?? new Map<string, Stored>()
    files.set(workspace, of)
    const stored = { version: hex(ids++), def: def === null ? null : structuredClone(def) }
    of.set(id, stored)
    return stored
  }
  files.set(FLOW_FAKE.empty, new Map())
  put(FLOW_FAKE.workspace, FLOW_FAKE.flows.ready, threeDrafts(FULL))
  put(FLOW_FAKE.workspace, FLOW_FAKE.flows.ready_small, makeAndCheck(['aa'], ['bb']))
  put(
    FLOW_FAKE.workspace,
    FLOW_FAKE.flows.stale,
    threeDrafts({ ...FULL, writer: ['aa', 'bb', 'dd'] }, { id: 'stale-people', name: '人变了的' }),
  )
  put(FLOW_FAKE.workspace, FLOW_FAKE.flows.broken, null)
  put(FLOW_FAKE.full, FLOW_FAKE.flows.ready, threeDrafts(FULL))

  /**
   * 只核页面要写出来的几种：引用不到、互相等、缺人、没填模型、模型相同、能派活、自己核自己、凑不够份数。候补一起核。
   * 不是全部规则：第 2 块合入后换成真的 `checkFlow`。
   */
  function problemsOf(
    def: FlowDefinition,
    models: Readonly<Record<string, string>> = {},
  ): FlowProblem[] {
    const modelAt = (id: string) => role(id)?.model ?? models[id] ?? null
    const out: FlowProblem[] = []
    const all = (p: FlowPlace | undefined) => [...(p?.who ?? []), ...(p?.backup ?? [])]
    const noModel = (at: string, ids: string[]) => {
      for (const id of ids)
        if (role(id) && modelAt(id) === null)
          out.push({
            at,
            code: 'model_missing',
            message: `${called(id)} 用的是什么模型？`,
            who: [id],
          })
    }
    const sameModels = (at: string, pairs: [string, string][]) => {
      for (const [a, b] of pairs) {
        const [x, y] = [modelAt(a), modelAt(b)]
        if (a !== b && x && y && sameModel(x, y))
          out.push({
            at,
            code: 'model_same',
            message: `${called(a)} 和 ${called(b)} 用的是同一个模型，换一个`,
            who: [a, b],
          })
      }
    }
    for (const [name, place] of Object.entries(def.places)) {
      for (const key of ['who', 'backup'] as const) {
        const at = `places.${name}.${key}`
        for (const id of place[key] ?? []) {
          const r = role(id)
          if (r === undefined)
            out.push({
              at,
              code: 'person_missing',
              message: `${called(id)} 不在了，换一个`,
              who: [id],
            })
          else if (r.dispatches)
            out.push({
              at,
              code: 'person_dispatches',
              message: `${called(id)} 能派活，不能接只读的活，换一个`,
              who: [id],
            })
        }
      }
      if (!place.different_models) continue
      const ids = all(place)
      noModel(`places.${name}.who`, ids)
      sameModels(
        `places.${name}.who`,
        ids.flatMap((a, i) => ids.slice(i + 1).map((b): [string, string] => [a, b])),
      )
    }
    const stepAt = (id: string) => def.steps.find((x) => x.id === id)
    for (const s of def.steps) {
      const missing = (key: string, what: string) =>
        out.push({
          at: `steps.${s.id}.${key}`,
          code: 'missing_ref',
          message: `没有 ${what}，改成有的那一个`,
        })
      for (const id of s.after ?? []) if (!stepAt(id)) missing('after', `${id} 这一步`)
      if (isOwnerStep(s)) continue
      if (!placeOfStep(def, s)) missing('by', `${s.by} 这个位置`)
      if (s.separate && (placeOfStep(def, s)?.who.length ?? 2) < 2)
        out.push({
          at: `steps.${s.id}.separate`,
          code: 'separate',
          message: '互相看不到的一步至少要两个人，再加一个',
        })
      const ups = (s.after ?? []).map((id) => {
        const up = stepAt(id)
        return up && !isOwnerStep(up) ? placeOfStep(def, up)?.who.length : undefined
      })
      const most = ups.every((n) => n !== undefined) ? ups.reduce((a, n) => a + n, 0) : null
      if (s.at_least !== undefined && most !== null && s.at_least > most)
        out.push({
          at: `steps.${s.id}.at_least`,
          code: 'at_least',
          message: `前面一共只有 ${most} 份，最少份数不能写 ${s.at_least}`,
        })
      const mine = all(placeOfStep(def, s))
      for (const key of ['not_by', 'other_model'] as const)
        for (const other of s[key] ?? []) {
          const at = `steps.${s.id}.${key}`
          const before = stepAt(other)
          if (!before || isOwnerStep(before)) {
            missing(key, `${other} 这一步`)
            continue
          }
          const theirs = all(placeOfStep(def, before))
          if (key === 'other_model') {
            noModel(at, [...new Set([...mine, ...theirs])])
            sameModels(
              at,
              mine.flatMap((a) => theirs.map((b): [string, string] => [a, b])),
            )
            continue
          }
          const same = mine.filter((id) => theirs.includes(id))
          if (same.length > 0)
            out.push({
              at,
              code: 'same_person',
              message: `${same.map(called).join('、')} 做过前面那一步，不能自己核自己，换一个`,
              who: same,
            })
        }
    }
    // 从没有上游的往后放，放不进去的就是互相等着的。
    const placed = new Set<string>()
    for (let more = true; more; ) {
      const next = def.steps.filter(
        (s) => !placed.has(s.id) && (s.after ?? []).every((id) => placed.has(id) || !stepAt(id)),
      )
      for (const s of next) placed.add(s.id)
      more = next.length > 0
    }
    for (const s of def.steps)
      if (!placed.has(s.id))
        out.push({
          at: `steps.${s.id}.after`,
          code: 'cycle',
          message: '这几步互相等着，谁也开始不了，改掉其中一步的先后',
        })
    return out
  }

  const fileOf = (workspace: string, id: string) =>
    `config/flows/${workspace.slice('ws/'.length)}/${id}.yaml`
  function viewOf(workspace: string, id: string, stored: Stored): FlowView {
    const { def, version } = stored
    const base = { id, workspace, version, file: fileOf(workspace, id) }
    return def === null
      ? {
          ...base,
          name: id,
          use_when: '',
          seats: 0,
          broken: true,
          definition: null,
          problems: [{ at: '', code: 'format', message: '这个文件的格式不对，读不出来' }],
        }
      : {
          ...base,
          name: def.name,
          use_when: def.use_when,
          seats: flowSeats(def),
          broken: false,
          definition: structuredClone(def),
          problems: problemsOf(def),
        }
  }
  const known = (workspace: string) =>
    files.get(workspace) ?? refuse('unknown_workspace', `没有项目 ${workspace}`)
  const isFail = <T extends object>(v: T | Result<never>): v is Result<never> => 'ok' in v
  function find(workspace: string, id: string): Stored | Result<never> {
    const of = known(workspace)
    if (isFail(of)) return of
    return of.get(id) ?? refuse('flow_not_found', '没有这个工作流，可能已经删了')
  }
  const CHANGED = '这个工作流已经在别处改过，请看过现在的样子再点'
  /** 带着看过的版本来的：文件不在，就是看过之后删了。 */
  function seenFile(workspace: string, id: string): Stored | Result<never> {
    const of = known(workspace)
    if (isFail(of)) return of
    return of.get(id) ?? refuse('flow_changed', '这个工作流已经删了')
  }

  // ---------- 运行的内部规矩 ----------

  const runs = new Map<string, Run>()
  const stepOf = (run: Run, id: string) => run.def.steps.find((s) => s.id === id) as FlowStep
  const afters = (step: FlowStep) => step.after ?? []
  const nextOf = (run: Run, id: string) => run.def.steps.filter((s) => afters(s).includes(id))
  const seatsOf = (run: Run, id: string) => run.seats[id] ?? []
  const seatOf = (run: Run, id: string, n: number) => seatsOf(run, id).find((s) => s.seat === n)
  const goalOf = (step: FlowStep) => (isOwnerStep(step) ? '你来看' : step.goal)
  const begun = (run: Run, id: string) => seatsOf(run, id).some((s) => s.state !== 'waiting')
  /** 这一步要几份；没写最少几份就是全部。 */
  const needed = (run: Run, step: FlowStep) =>
    (isOwnerStep(step) ? undefined : step.at_least) ??
    afters(step).reduce((n, id) => n + seatsOf(run, id).length, 0)
  const reachable = (run: Run, step: FlowStep) =>
    afters(step)
      .flatMap((id) => seatsOf(run, id))
      .filter((s) => s.state !== 'failed' && s.state !== 'absent').length

  function stepState(run: Run, step: FlowStep): RunStepView['state'] {
    if (isOwnerStep(step)) {
      if (run.seen.has(step.id)) return 'done'
      const ready = afters(step).every((id) => stepState(run, stepOf(run, id)) === 'done')
      return ready && run.ended === null ? 'owner_turn' : 'waiting'
    }
    if (run.pauses.some((p) => p.reason === 'back_exhausted' && p.step === step.id))
      return 'running'
    const seats = seatsOf(run, step.id)
    if (seats.every((s) => SETTLED.has(s.state))) return 'done'
    return seats.some((s) => s.state !== 'waiting') ? 'running' : 'waiting'
  }

  /** 这个人能不能换到这个位置上。 */
  function swapBlock(run: Run, step: FlowWorkStep, seat: Seat, id: string): string | null {
    const r = role(id)
    if (r === undefined) return `${called(id)} 不在了`
    if (id === seat.who) return '现在就是它'
    if (r.dispatches) return `${called(id)} 能派活，不能接只读的活`
    if (seat.external && !r.reads_external) return `${called(id)} 不能读外部内容，这一份里有`
    const others = seatsOf(run, step.id).filter((s) => s.seat !== seat.seat)
    if (others.some((s) => s.who === id || s.handled.includes(id)))
      return `${called(id)} 已经经手过另一份`
    if (run.def.places[step.by]?.different_models) {
      if (!r.model) return `${called(id)} 还没填用的是什么模型`
      for (const s of others) {
        const used = s.model?.registered ?? role(s.who)?.model
        if (used && sameModel(r.model, used))
          return `${called(id)} 和 ${called(s.who)} 用的是同一个模型`
      }
    }
    for (const before of step.not_by ?? [])
      if (seatsOf(run, before).some((s) => s.who === id || s.handled.includes(id)))
        return `${called(id)} 做过「${goalOf(stepOf(run, before))}」，不能自己核自己`
    for (const before of step.other_model ?? [])
      for (const s of seatsOf(run, before)) {
        const used = s.model?.registered ?? role(s.who)?.model
        if (!r.model || !used) return `${called(id)} 还没填用的是什么模型`
        if (sameModel(r.model, used))
          return `${called(id)} 和「${goalOf(stepOf(run, before))}」用的是同一个模型`
      }
    return null
  }

  function swapOffer(run: Run, step: FlowWorkStep, seat: Seat): RunOffer {
    const people = roles.map((r) => ({
      id: r.id,
      name: r.name,
      blocked: swapBlock(run, step, seat, r.id),
    }))
    return {
      op: 'swap',
      people,
      ...(seat.claim_id !== null && seat.state !== 'failed'
        ? { confirm_stopped: { claim_id: seat.claim_id, who: person(seat.who) } }
        : {}),
      blocked: people.some((p) => p.blocked === null)
        ? null
        : '这个项目里没有别的 bot 能接，先去接一个',
    }
  }

  function dropBlock(run: Run, step: FlowWorkStep): string | null {
    for (const next of nextOf(run, step.id)) {
      if (isOwnerStep(next) || next.at_least === undefined) return '后面要用这一份，可以换人'
      if (reachable(run, next) - 1 < next.at_least)
        return `少了这一份就不够 ${next.at_least} 份了，可以换人`
    }
    return nextOf(run, step.id).length === 0 ? '这是最后一步，可以换人' : null
  }

  const unfitAt = (run: Run, step: string, seat: number) =>
    run.pauses.some((p) => p.reason === 'person_unfit' && p.step === step && p.seat === seat)

  function seatOffers(run: Run, step: FlowWorkStep, seat: Seat): RunOffer[] {
    if (run.ended !== null) return []
    if (HELD.has(seat.state))
      return [swapOffer(run, step, seat), { op: 'drop', blocked: dropBlock(run, step) }]
    if (seat.state === 'failed') return [swapOffer(run, step, seat)]
    if (seat.state === 'submitted') return [{ op: 'rework', blocked: null }]
    return unfitAt(run, step.id, seat.seat) ? [swapOffer(run, step, seat)] : []
  }

  // ---------- 给页面的样子 ----------

  function seatView(run: Run, step: FlowWorkStep, seat: Seat): RunSeatView {
    return {
      seat: seat.seat,
      state: seat.state,
      who: person(seat.who),
      instead_of: seat.instead_of === null ? null : person(seat.instead_of),
      round: seat.round,
      task_id: seat.state === 'waiting' ? null : seat.task_id,
      model: seat.state === 'submitted' ? seat.model : null,
      result:
        seat.state === 'submitted' && seat.result !== null
          ? {
              submission_id: seat.result.submission_id,
              summary: seat.result.summary,
              fields: seat.result.fields.map((f) => ({
                name: f.name,
                text:
                  f.type === 'doc'
                    ? docWords(f.doc)
                    : f.type === 'choice'
                      ? f.choice
                      : f.type === 'text'
                        ? f.text
                        : '',
              })),
            }
          : null,
      back:
        seat.back === null
          ? null
          : {
              by: seat.back.by === 'user' ? 'user' : person(seat.back.by),
              text: seat.back.text,
            },
      why: seat.state === 'failed' || seat.state === 'absent' ? seat.why : null,
      question: seat.state === 'asking' ? seat.question : null,
      offers: seatOffers(run, step, seat),
    }
  }

  function stepView(run: Run, step: FlowStep): RunStepView {
    const work = isOwnerStep(step) ? null : step
    return {
      id: step.id,
      goal: goalOf(step),
      owner: work === null,
      state: stepState(run, step),
      skipped: null,
      missing:
        work !== null && begun(run, step.id)
          ? afters(step)
              .flatMap((id) => seatsOf(run, id))
              .filter((s) => s.state === 'absent')
              .map((s) => ({ who: person(s.who), why: s.why ?? '' }))
          : [],
      seats: work === null ? [] : seatsOf(run, step.id).map((s) => seatView(run, work, s)),
    }
  }

  function docView(run: Run, shows: string): RunDocView | null {
    const [stepId = '', field = ''] = shows.split('.')
    const seat = seatsOf(run, stepId)[0]
    if (seat?.result == null || seat.state !== 'submitted') return null
    const f = seat.result.fields.find((x) => x.name === field)
    return {
      step: stepId,
      seat: seat.seat,
      who: person(seat.who),
      round: seat.round,
      submission_id: seat.result.submission_id,
      field,
      text: f?.type === 'doc' ? f.doc : f?.type === 'text' ? f.text : '',
    }
  }

  function pauseView(run: Run, pause: FlowPause): RunPauseView {
    const swap = (step: FlowWorkStep, seat: Seat) => ({
      ...swapOffer(run, step, seat),
      step: step.id,
      seat: seat.seat,
    })
    switch (pause.reason) {
      case 'not_enough': {
        const step = stepOf(run, pause.step)
        const lost = afters(step).flatMap((id) =>
          seatsOf(run, id)
            .filter((s) => s.state === 'failed')
            .map((s) => ({ step: stepOf(run, id) as FlowWorkStep, seat: s })),
        )
        return {
          pause,
          message: `「${goalOf(step)}」要 ${needed(run, step)} 份，现在最多只能到 ${reachable(run, step)} 份。${lost.map(({ seat }) => `${called(seat.who)} ${seat.why}`).join('；')}`,
          offers: lost.map((l) => swap(l.step, l.seat)),
        }
      }
      case 'back_exhausted': {
        const step = stepOf(run, pause.step) as FlowWorkStep
        const max = step.back?.max ?? 0
        return {
          pause,
          message: `已经退回改过 ${max} 次，${called(seatsOf(run, step.id)[0]?.who ?? '')} 还是说要改：${opinionOf(run, step.id)}`,
          offers: [
            { op: 'once_more', step: step.id, blocked: null },
            { op: 'use_as_is', step: step.id, blocked: null },
          ],
        }
      }
      case 'deadline': {
        const left = Object.values(run.seats)
          .flat()
          .filter((s) => HELD.has(s.state)).length
        return {
          pause,
          message: `到了 ${run.def.limits.hours} 小时的时限，还有 ${left} 份在做；在做的交了照收`,
          offers: [{ op: 'more_time', blocked: null }],
        }
      }
      case 'person_unfit': {
        const step = stepOf(run, pause.step) as FlowWorkStep
        const seat = seatOf(run, pause.step, pause.seat) as Seat
        return {
          pause,
          message: `「${goalOf(step)}」没有合适的人：${called(seat.who)} 已经不在这个项目里了`,
          offers: [swap(step, seat)],
        }
      }
    }
  }

  /** 复核写的要改什么。 */
  const opinionOf = (run: Run, stepId: string): string => {
    const result = seatsOf(run, stepId)[0]?.result
    const list = result?.fields.flatMap((f) => (f.type === 'text' ? [f.text] : [])).join('\n')
    return list || (result?.summary ?? '')
  }

  const depthOf = (run: Run, step: FlowStep): number =>
    1 + Math.max(-1, ...afters(step).map((id) => depthOf(run, stepOf(run, id))))

  function runView(run: Run): RunView {
    const rows: RunStepView[][] = []
    for (const step of run.def.steps) {
      const depth = depthOf(run, step)
      rows[depth] = [...(rows[depth] ?? []), stepView(run, step)]
    }
    const flat = rows.flat()
    const turns = run.def.steps.flatMap((step) => {
      if (!isOwnerStep(step) || stepState(run, step) !== 'owner_turn') return []
      const doc = docView(run, step.shows)
      const offers: RunOffer[] = [
        { op: 'seen', blocked: null },
        { op: 'rework', blocked: null },
      ]
      return doc === null ? [] : [{ step: step.id, doc, offers }]
    })
    const last = run.def.steps.at(-1) as FlowStep
    const shown = isOwnerStep(last)
      ? last.shows
      : `${last.id}.${giveName(Object.keys(last.gives).find((k) => last.gives[k] === 'doc') ?? '')}`
    const current = flat.find((s) => s.state !== 'done' && s.state !== 'skipped')
    return {
      run_id: run.run_id,
      workspace: run.workspace,
      flow_id: run.def.id,
      name: run.def.name,
      ask: run.ask,
      status:
        run.ended?.how ??
        (run.pauses.length > 0 ? 'paused' : turns.length > 0 ? 'your_turn' : 'running'),
      at: run.ended === null ? (current?.goal ?? null) : null,
      started_at: iso(run.started),
      ended_at: run.ended === null ? null : iso(run.ended.at),
      seq: run.seq,
      deadline_at: iso(run.deadline),
      pauses: run.ended === null ? run.pauses.map((p) => pauseView(run, p)) : [],
      turns,
      rows,
      final: run.ended?.how === 'done' ? docView(run, shown) : null,
      offers: run.ended === null ? [{ op: 'stop', blocked: null }] : [],
    }
  }

  // ---------- 改状态 ----------

  const blank = (seat: number, who: string): Seat => ({
    seat,
    who,
    state: 'waiting',
    round: 0,
    task_id: null,
    claim_id: null,
    instead_of: null,
    handled: [],
    result: null,
    model: null,
    back: null,
    mine: null,
    why: null,
    question: null,
    external: false,
  })
  function newRun(run_id: string, workspace: string, def: FlowDefinition, ask: string): Run {
    const seats = Object.fromEntries(
      def.steps.map((s) => [
        s.id,
        isOwnerStep(s) ? [] : (def.places[s.by]?.who ?? []).map((who, i) => blank(i + 1, who)),
      ]),
    )
    const run: Run = {
      run_id,
      workspace,
      key: run_id,
      version: '',
      def: structuredClone(def),
      ask,
      started: START,
      deadline: START + def.limits.hours * HOUR,
      ended: null,
      seq: ++ids,
      pauses: [],
      seats,
      seen: new Set(),
    }
    runs.set(run_id, run)
    for (const s of def.steps) if (afters(s).length === 0) open(run, s.id)
    return run
  }
  /** 轮到这一步：没建过的建一张，建过的重做，轮次加一。 */
  function open(run: Run, stepId: string) {
    for (const s of seatsOf(run, stepId)) {
      s.state = 'open'
      s.round += 1
      s.task_id ??= taskId()
      s.claim_id = null
      run.seq += 1
    }
  }
  /** 没有停因时，够条件的步骤一起开始；停着的不放行新的。 */
  function advance(run: Run) {
    if (run.ended !== null || run.pauses.length > 0) return
    for (const step of run.def.steps) {
      if (isOwnerStep(step) || begun(run, step.id)) continue
      const ready = afters(step).every((id) => stepState(run, stepOf(run, id)) === 'done')
      if (ready && reachable(run, step) >= needed(run, step)) open(run, step.id)
    }
  }
  function claim(run: Run, stepId: string, n: number) {
    const s = seatOf(run, stepId, n) as Seat
    s.state = 'working'
    s.claim_id = nextId('c')
    if (!s.handled.includes(s.who)) s.handled.push(s.who)
    run.seq += 1
    return s
  }
  function submit(run: Run, stepId: string, n: number, verdict = 'ok') {
    const s = claim(run, stepId, n)
    const step = stepOf(run, stepId) as FlowWorkStep
    const registered = role(s.who)?.model
    s.state = 'submitted'
    s.model = { ...(registered ? { registered, reported: registered } : { reported: 'model-x' }) }
    s.result = {
      submission_id: nextId('s'),
      summary:
        stepId === 'review' || stepId === 'check'
          ? verdict === 'ok'
            ? '可以用，没有必须改的'
            : '有两处必须改'
          : `写好了，${s.who} 的这一份主张先做最小的一版`,
      fields: filled(step, s.who, s.round, verdict),
    }
    run.seq += 1
  }
  function lose(run: Run, stepId: string, n: number, why: string, state: 'failed' | 'absent') {
    const s = claim(run, stepId, n)
    s.state = state
    s.why = why
    run.seq += 1
  }
  /** 出现一条界线：它后面的全部步骤都不算了。 */
  function voidAfter(run: Run, stepId: string) {
    for (const next of nextOf(run, stepId)) {
      run.seen.delete(next.id)
      run.pauses = run.pauses.filter((p) => !('step' in p) || p.step !== next.id)
      for (const s of seatsOf(run, next.id)) {
        if (s.state === 'submitted' && s.result !== null) s.mine = s.result
        s.state = 'waiting'
        s.claim_id = null
        s.result = null
      }
      voidAfter(run, next.id)
    }
  }
  function rework(run: Run, stepId: string, n: number, back: NonNullable<Seat['back']>) {
    const s = seatOf(run, stepId, n) as Seat
    voidAfter(run, stepId)
    s.mine = s.result
    s.result = null
    s.state = 'open'
    s.claim_id = null
    s.round += 1
    s.back = back
    run.seq += 1
  }
  function swap(run: Run, stepId: string, n: number, to: string) {
    const s = seatOf(run, stepId, n) as Seat
    s.instead_of = s.who
    s.who = to
    s.claim_id = null
    s.why = null
    s.mine = null
    // 还没轮到的只是选好了人，停因都没了再由 `advance` 开始。
    if (s.state !== 'waiting') s.state = 'open'
    run.seq += 1
    run.pauses = run.pauses.filter((p) => {
      if (p.reason === 'person_unfit') return !(p.step === stepId && p.seat === n)
      if (p.reason !== 'not_enough') return true
      const step = stepOf(run, p.step)
      return reachable(run, step) < needed(run, step)
    })
  }
  /** 复核说要改：退给它前面那一步。 */
  function sendBack(run: Run, stepId: string) {
    const by = seatsOf(run, stepId)[0] as Seat
    const back = {
      by: by.who,
      text: opinionOf(run, stepId),
      submission_id: by.result?.submission_id as string,
    }
    rework(run, afters(stepOf(run, stepId))[0] as string, 1, back)
  }
  const finish = (run: Run, how: 'done' | 'stopped') => {
    run.ended = { at: fake.now, how }
    run.pauses = []
    run.seq += 1
    if (how === 'stopped')
      for (const s of Object.values(run.seats).flat())
        if (HELD.has(s.state)) {
          s.state = 'waiting'
          s.claim_id = null
        }
  }

  function apply(run: Run, d: FlowDecision) {
    run.seq += 1
    switch (d.op) {
      case 'seen':
        run.seen.add(d.step)
        if (run.def.steps.every((s) => stepState(run, s) === 'done')) finish(run, 'done')
        return
      case 'rework':
        return rework(run, d.step, d.seat, { by: 'user', text: d.note })
      case 'swap':
        return swap(run, d.step, d.seat, d.to)
      case 'drop': {
        const s = seatOf(run, d.step, d.seat) as Seat
        s.state = 'absent'
        s.why = '使用者不要这一份了'
        s.claim_id = null
        return
      }
      case 'once_more':
        return sendBack(run, d.step)
      case 'use_as_is':
        run.pauses = run.pauses.filter(
          (p) => !samePause(p, { reason: 'back_exhausted', step: d.step }),
        )
        return
      case 'more_time':
        run.deadline = fake.now + d.hours * HOUR
        run.pauses = run.pauses.filter((p) => p.reason !== 'deadline')
        return
      case 'stop':
        return finish(run, 'stopped')
    }
  }

  /** 页面上给不给点、收不收，问的是同一处。 */
  function decisionProblem(run: Run, d: FlowDecision): Result<never> | null {
    const no = (message: string) => refuse('flow_not_allowed', message)
    if (run.ended !== null) return no('这次运行已经结束了，要再做一次请另开一次')
    const view = runView(run)
    const offers: (RunOffer & { step?: string; seat?: number })[] = [
      ...view.offers,
      ...view.pauses.flatMap((p) => p.offers),
      ...view.turns.flatMap((t) =>
        t.offers.map((o) =>
          o.op === 'seen' ? { ...o, step: t.step } : { ...o, step: t.doc.step, seat: t.doc.seat },
        ),
      ),
      ...view.rows
        .flat()
        .flatMap((s) =>
          s.seats.flatMap((x) => x.offers.map((o) => ({ ...o, step: s.id, seat: x.seat }))),
        ),
    ]
    const offer = offers.find(
      (o) =>
        o.op === d.op &&
        (!('step' in d) || o.step === d.step) &&
        (!('seat' in d) || o.seat === d.seat),
    )
    if (offer === undefined) return no('现在不能这样做')
    if (offer.blocked !== null) return no(offer.blocked)
    if (d.op !== 'swap') return null
    const to = offer.people?.find((p) => p.id === d.to)
    if (to === undefined) return no(`没有 ${d.to} 这个角色`)
    if (to.blocked !== null) return no(to.blocked)
    if (offer.confirm_stopped?.claim_id !== d.stopped_claim)
      return refuse('stop_unconfirmed', '请先确认原来那位已经停手')
    return null
  }

  // ---------- 现成的运行 ----------

  const ASK = '给新功能写一份方案，预算不超过两周'
  const seed = (name: FakeRun, def = threeDrafts(FULL), workspace = `ws/demo-${name}`) =>
    newRun(FLOW_FAKE.runs[name], workspace.replaceAll('_', '-'), def, ASK)
  const drafts = (run: Run, seats: number[] = [1, 2, 3]) => {
    for (const n of seats) submit(run, 'draft', n)
  }
  /** 三份、合稿都交了，停在复核。 */
  const toReview = (name: FakeRun, def?: FlowDefinition, workspace?: string) => {
    const run = seed(name, def, workspace)
    drafts(run)
    open(run, 'merge')
    submit(run, 'merge', 1)
    open(run, 'review')
    return run
  }
  const checked = (run: Run, verdict: 'ok' | 'fix') => submit(run, 'review', 1, verdict)
  const redo = (run: Run) => {
    sendBack(run, 'review')
    submit(run, 'merge', 1)
    open(run, 'review')
  }

  const fake: FlowFake = {
    now: START + 5 * HOUR,
    setModel(id, model) {
      const r = role(id)
      if (r !== undefined) r.model = model
    },
    setName(id, name) {
      const at = roles.findIndex((r) => r.id === id)
      if (name === null) roles.splice(at, 1)
      else (roles[at] as Role).name = name
    },
    claimOf: (id, step, seat) => runs.get(id)?.seats[step]?.[seat - 1]?.claim_id ?? '',
    opinionOf: (id, step, seat) => runs.get(id)?.seats[step]?.[seat - 1]?.back?.submission_id ?? '',
    askExternal: (id, step, seat) => {
      const run = runs.get(id) as Run
      const s = seatOf(run, step, seat) as Seat
      s.state = 'asking'
      s.question = '网上查到两种说法，用哪一种？'
      s.external = true
      run.seq += 1
    },
    touch: (id) => {
      const run = runs.get(id)
      if (run !== undefined) run.seq += 1
    },
    service: {
      list: async (workspace) => {
        const of = known(workspace)
        if (isFail(of)) return of
        const all = [...of].map(([id, stored]) => {
          const { definition: _d, file: _f, workspace: _w, ...view } = viewOf(workspace, id, stored)
          return { ...view, problems: view.problems.length }
        })
        return ok(all.sort((a, b) => a.name.localeCompare(b.name, 'zh')))
      },
      get: async (workspace, id) => {
        const stored = find(workspace, id)
        return isFail(stored) ? stored : ok(viewOf(workspace, id, stored))
      },
      check: async (workspace, def, models) => {
        const of = known(workspace)
        if (isFail(of)) return of
        const parsed = parseFlow(def)
        if (!parsed.ok) return ok({ problems: parsed.problems, seats: 0 })
        return ok({
          problems: problemsOf(parsed.definition, models),
          seats: flowSeats(parsed.definition),
        })
      },
      save: async (workspace, def, seen_version) => {
        const of = known(workspace)
        if (isFail(of)) return of
        const parsed = parseFlow(def)
        const problems = parsed.ok ? problemsOf(parsed.definition) : parsed.problems
        if (!parsed.ok || problems.length > 0)
          return refuse('invalid_flow', '这个工作流还有要改的地方，没有保存', { problems })
        const { id } = parsed.definition
        if ((of.get(id)?.version ?? null) !== seen_version) return refuse('flow_changed', CHANGED)
        return ok(viewOf(workspace, id, put(workspace, id, parsed.definition)))
      },
      remove: async (workspace, id, seen_version) => {
        const stored = seenFile(workspace, id)
        if (isFail(stored)) return stored
        if (stored.version !== seen_version) return refuse('flow_changed', CHANGED)
        files.get(workspace)?.delete(id)
        return ok(null)
      },
      templates: () => structuredClone(TEMPLATES),
      people: async (workspace) => {
        const of = known(workspace)
        if (isFail(of)) return of
        return ok({
          people: roles.map((r) => ({
            id: r.id,
            name: r.name,
            model: r.model,
            blocked: r.dispatches ? `${called(r.id)} 能派活，不能接只读的活` : null,
          })),
          models: [...new Set(roles.flatMap((r) => (r.model === null ? [] : [r.model])))].sort(),
        })
      },
      start: async ({ workspace, flow, version, ask, key }) => {
        const words = startWords.safeParse({ ask, key })
        if (!words.success) return badInput(words.error)
        const again = [...runs.values()].find((r) => r.workspace === workspace && r.key === key)
        if (again !== undefined)
          return again.def.id === flow &&
            again.version === version &&
            again.ask.trim() === ask.trim()
            ? ok({ run_id: again.run_id })
            : refuse('idempotency_conflict', '这个重发号已经开过一次了，这次的内容不一样，没有开', {
                run_id: again.run_id,
              })
        const stored = seenFile(workspace, flow)
        if (isFail(stored)) return stored
        if (stored.version !== version) return refuse('flow_changed', CHANGED)
        const { problems } = viewOf(workspace, flow, stored)
        if (stored.def === null || problems.length > 0)
          return refuse('invalid_flow', '这个工作流有要先处理的地方，没有开跑', { problems })
        const busy = [...runs.values()].filter((r) => r.workspace === workspace && !r.ended)
        if (busy.length >= FLOW_RUNS_PER_WORKSPACE)
          return refuse(
            'flow_limit',
            `这个项目已经有 ${FLOW_RUNS_PER_WORKSPACE} 次在跑，等一次结束再开`,
          )
        const run = newRun(nextId('r'), workspace, stored.def, ask)
        run.key = key
        run.version = version
        run.started = fake.now
        run.deadline = fake.now + stored.def.limits.hours * HOUR
        return ok({ run_id: run.run_id })
      },
      runs: (workspace, limit) =>
        [...runs.values()]
          .filter((r) => r.workspace === workspace)
          .reverse()
          .slice(0, limit)
          .map((r) => {
            const { run_id, flow_id, name, ask, status, at, started_at, ended_at } = runView(r)
            return { run_id, flow_id, name, ask, status, at, started_at, ended_at }
          }),
      run: (id) => {
        const run = runs.get(id)
        return run ? ok(runView(run)) : refuse('flow_run_not_found', '没有这次运行')
      },
      decide: async (id, raw, seen) => {
        const run = runs.get(id)
        if (run === undefined) return refuse('flow_run_not_found', '没有这次运行')
        const parsed = flowDecision.safeParse(raw)
        if (!parsed.success) return badInput(parsed.error)
        const d = parsed.data
        if (seen !== run.seq)
          return refuse('flow_run_changed', '刚刚又有了新的进展，请看过现在的样子再点')
        const problem = decisionProblem(run, d)
        if (problem !== null) return problem
        apply(run, d)
        advance(run)
        return ok(runView(run))
      },
      readDoc: (caller, task_id, claim_id, submission_id, part) => {
        const none = refuse('not_found', `任务 ${task_id} 不存在`)
        for (const run of runs.values())
          for (const step of run.def.steps)
            for (const s of seatsOf(run, step.id)) {
              if (s.task_id !== task_id) continue
              if (s.who !== caller.principal.id || s.claim_id !== claim_id) return none
              const given = [
                ...afters(step).flatMap((up) => seatsOf(run, up).map((x) => x.result)),
                s.mine,
                ...Object.values(run.seats)
                  .flat()
                  .map((x) => x.mine)
                  .filter((m) => m !== null && m.submission_id === s.back?.submission_id),
              ]
              const found = given.find((g) => g?.submission_id === submission_id)
              if (found == null) return none
              const page = pageOf(textOf(found.fields), part)
              return page === null ? none : ok({ doc: submission_id, part, ...page })
            }
        return none
      },
    },
  }

  const running = seed('running')
  submit(running, 'draft', 1)
  claim(running, 'draft', 2)
  const asking = claim(running, 'draft', 3)
  asking.state = 'asking'
  asking.question = '预算包不包括买数据？'

  const round2 = toReview('round2')
  checked(round2, 'fix')
  sendBack(round2, 'review')
  claim(round2, 'merge', 1)

  const swapped = toReview('swapped')
  lose(swapped, 'review', 1, '报失败：打不开稿子', 'failed')
  swap(swapped, 'review', 1, 'cc')
  claim(swapped, 'review', 1)

  const missing = seed('missing')
  drafts(missing, [1, 2])
  lose(missing, 'draft', 3, '报失败：额度用完', 'absent')
  open(missing, 'merge')
  claim(missing, 'merge', 1)

  const lost = (name: 'not_enough' | 'two_pauses') => {
    const run = seed(name)
    if (name === 'not_enough') submit(run, 'draft', 1)
    else claim(run, 'draft', 1)
    lose(run, 'draft', 2, '报失败：额度用完', 'failed')
    lose(run, 'draft', 3, '报失败：连不上', 'failed')
    run.pauses = [{ reason: 'not_enough', step: 'merge' }]
    if (name === 'two_pauses') {
      run.deadline = START
      run.pauses.push({ reason: 'deadline' })
    }
    run.seq += run.pauses.length
  }
  lost('not_enough')

  const exhausted = toReview('back_exhausted')
  for (let i = 0; i < 2; i++) {
    checked(exhausted, 'fix')
    redo(exhausted)
  }
  checked(exhausted, 'fix')
  exhausted.pauses = [{ reason: 'back_exhausted', step: 'review' }]
  exhausted.seq += 1

  const late = seed('deadline')
  drafts(late, [1, 2])
  claim(late, 'draft', 3)
  late.started = START - 24 * HOUR
  late.deadline = START
  late.pauses = [{ reason: 'deadline' }]
  late.seq += 1

  const unfit = seed('person_unfit')
  drafts(unfit)
  open(unfit, 'merge')
  submit(unfit, 'merge', 1)
  unfit.pauses = [{ reason: 'person_unfit', step: 'review', seat: 1 }]
  unfit.seq += 1

  lost('two_pauses')
  checked(toReview('your_turn'), 'ok')

  const done = toReview('done', undefined, FLOW_FAKE.workspace)
  checked(done, 'ok')
  done.seen.add('read')
  finish(done, 'done')
  const stopped = seed('stopped')
  submit(stopped, 'draft', 1)
  claim(stopped, 'draft', 2)
  finish(stopped, 'stopped')
  for (let i = 0; i < FLOW_RUNS_PER_WORKSPACE; i++)
    newRun(nextId('r'), FLOW_FAKE.full, threeDrafts(FULL), ASK)
  return fake
}

/** 全部字段，长文在前，其余按定义里的次序，都以字段名开头。 */
const textOf = (fields: readonly NormalizedField[]): string =>
  [...fields.filter((f) => f.type === 'doc'), ...fields.filter((f) => f.type !== 'doc')]
    .map((f) => {
      const text =
        f.type === 'doc' ? f.doc : f.type === 'choice' ? f.choice : f.type === 'text' ? f.text : ''
      return `${f.name}\n${text}`
    })
    .join('\n\n')

function pageOf(text: string, part: number): { text: string; next: number | null } | null {
  const pages: string[] = ['']
  let used = 0
  for (const ch of text) {
    const size = Buffer.byteLength(ch, 'utf8')
    if (used + size > FLOW_DOC_PAGE_MAX_BYTES) {
      pages.push('')
      used = 0
    }
    pages[pages.length - 1] += ch
    used += size
  }
  const page = pages[part - 1]
  return page === undefined ? null : { text: page, next: part < pages.length ? part + 1 : null }
}
