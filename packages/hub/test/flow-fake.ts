import {
  checkFlow,
  decisionProblem,
  docWords,
  FLOW_EVENT_PAYLOADS,
  FLOW_RUNS_PER_WORKSPACE,
  type FlowDecision,
  type FlowDefinition,
  type FlowFact,
  type FlowInput,
  type FlowPause,
  type FlowRole,
  type FlowStep,
  type FlowWorkStep,
  fail,
  flowDecision,
  flowDocPart,
  flowDocText,
  flowPersonName,
  flowSeats,
  flowTemplates,
  giveName,
  giveOptional,
  isOwnerStep,
  type NormalizedField,
  nextMoves,
  ok,
  type ProtocolErrorCode,
  parseFlow,
  type Result,
  type RunFacts,
  type RunState,
  readRun,
  type SeatState,
  type StepState,
  type SubmissionModel,
  seatUnfit,
} from '@raindown/core'
import { z } from 'zod'
import { lastStep } from '../src/flows/order.ts'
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
 * `FlowService` 的假实现（add-flows 1.5、2.6）：全在内存、有状态，页面不等账本那一块就能做完 D12 的全部状态。
 * `FLOW_FAKE` 里每种状态各有一份现成数据，字段和真服务一样。一次运行只存发生过的事，走到哪了、停没停、能不能点
 * 都由真的算法从这些事推出来；使用者点了以后也照真的往下走，只是没有 bot 来交，走到"待领"就停在那里。
 * 真服务也要过 `flow-contract.ts` 里的同一组测试。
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
  /** 约定测试不用、页面要看样子的。 */
  states: {
    /** 退回用完，使用者说就用这一版。 */
    as_is: `r-${hex(13)}`,
    /** 一份答了等它接着做，一份到时间没交。 */
    overdue: `r-${hex(14)}`,
    /** 轮到使用者看的时候过了时限。 */
    turn_late: `r-${hex(15)}`,
    /** 同时有两稿等使用者看。 */
    two_turns: `r-${hex(16)}`,
    /** 有一步用不着做。 */
    not_needed: `r-${hex(17)}`,
  },
} as const
const RUN_IDS = { ...FLOW_FAKE.runs, ...FLOW_FAKE.states }
export type FakeRun = keyof typeof RUN_IDS

// ---------- 人和定义 ----------

type Role = FlowRole & { workspaces: string[] }
const WORKSPACES: string[] = [
  FLOW_FAKE.empty,
  FLOW_FAKE.workspace,
  FLOW_FAKE.full,
  ...Object.keys(RUN_IDS).map((name) => homeOf(name as FakeRun)),
]
/** 每种状态的运行各在自己的项目里，免得一个项目同时跑太多。 */
function homeOf(name: FakeRun): string {
  return name === 'done' ? FLOW_FAKE.workspace : `ws/demo-${name.replaceAll('_', '-')}`
}
const person = (id: string, name: string, over: Partial<Role> = {}): Role => ({
  id,
  name,
  workspaces: WORKSPACES,
  can: [],
  reads_external: false,
  ...over,
})
const ROLES: Role[] = [
  person('aa', '示例甲', { model: 'model-a' }),
  person('bb', '示例乙', { model: 'model-b' }),
  person('cc', '示例丙', { model: 'model-c' }),
  person('dd', '示例丁'),
  person('demo-bot', '示例合稿', { model: 'model-d' }),
  person('entry-bot', '示例总入口', { model: 'model-a', can: ['task_create'] }),
]

/** 模板填好人。 */
function filledIn(
  template: 'three-drafts' | 'make-and-check',
  who: Record<string, string[]>,
  over: Partial<FlowDefinition> = {},
): FlowDefinition {
  const found = flowTemplates().find((t) => t.id === template)
  if (found === undefined) throw new Error(`没有模板 ${template}`)
  const def = found.definition
  const places = Object.entries(def.places).map(([key, p]) => [key, { ...p, who: who[key] ?? [] }])
  return { ...def, places: Object.fromEntries(places), ...over }
}
const FULL = { writer: ['aa', 'bb', 'cc'], lead: ['demo-bot'], reviewer: ['bb'] }
const threeDrafts = () => filledIn('three-drafts', FULL)

/** 两个方向各写一份，各自给使用者看，看完再合。 */
const twoIdeas: FlowDefinition = {
  id: 'two-ideas',
  name: '两个方向各写一份',
  use_when: '拿不准往哪个方向走',
  places: { first: { who: ['aa'] }, second: { who: ['bb'] }, lead: { who: ['demo-bot'] } },
  limits: { hours: 24, parallel: 4 },
  steps: [
    { id: 'merge', by: 'first', goal: '写第一个方向', gives: { plan: 'doc' } },
    { id: 'merge-2', by: 'second', goal: '写第二个方向', gives: { plan: 'doc' } },
    { id: 'read', by: 'owner', after: ['merge'], shows: 'merge.plan' },
    { id: 'read-2', by: 'owner', after: ['merge-2'], shows: 'merge-2.plan' },
    {
      id: 'sum',
      by: 'lead',
      after: ['merge', 'merge-2', 'read', 'read-2'],
      goal: '合成一稿',
      gives: { result: 'doc' },
    },
  ],
}
/** 核出问题才补一遍。 */
const fixIfNeeded: FlowDefinition = {
  id: 'fix-if-needed',
  name: '有问题才补',
  use_when: '多半一次就好的小事',
  places: { maker: { who: ['aa'] }, checker: { who: ['bb'] }, lead: { who: ['demo-bot'] } },
  limits: { hours: 24, parallel: 4 },
  steps: [
    { id: 'make', by: 'maker', goal: '写一稿', gives: { result: 'doc' } },
    {
      id: 'check',
      by: 'checker',
      after: ['make'],
      goal: '核一遍',
      gives: { verdict: ['ok', 'fix'] },
    },
    {
      id: 'patch',
      by: 'maker',
      after: ['check'],
      when: { 'check.verdict': 'fix' },
      goal: '把核出来的补上',
      gives: { result: 'doc' },
    },
    {
      id: 'sum',
      by: 'lead',
      after: ['make', 'check', 'patch'],
      goal: '整理成最后一稿',
      gives: { result: 'doc' },
    },
  ],
}

// ---------- 一次运行 ----------

/** 交过的一份：事实里只有编号和选了什么，内容另放。 */
interface Sheet {
  submission_id: string
  step: string
  seat: number
  round: number
  who: string
  summary: string
  fields: NormalizedField[]
  model: SubmissionModel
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
  ended_at: number | null
  seq: number
  facts: FlowFact[]
  /** 带外部标记的任务；换了人也还在。 */
  external: string[]
  sheets: Sheet[]
  /** 每张任务最近问的是什么。 */
  questions: Map<string, string>
}
/** 让一份重做的意见；复核提的另带它那份的编号。 */
interface Opinion {
  by: string
  text: string
  submission_id?: string
}
type NewFact = FlowFact extends infer F
  ? F extends unknown
    ? Omit<F, 'seq' | 'at'>
    : never
  : never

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
const filled = (step: FlowWorkStep, doc: string, verdict: string) =>
  Object.entries(step.gives).flatMap(([key, give]): NormalizedField[] => {
    const name = giveName(key)
    if (Array.isArray(give)) return [{ name, type: 'choice', choice: verdict }]
    if (give === 'doc') return [{ name, type: 'doc', doc }]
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
  const person = (id: string): RunPerson => ({ id, name: called(id) })
  /** `models` 是假定还没填的人填了什么，已经登记的不看。 */
  const check = (
    workspace: string,
    def: FlowDefinition,
    models: Readonly<Record<string, string>> = {},
  ) =>
    checkFlow(def, {
      workspace,
      roles: roles.map((r) => ({ ...r, model: r.model ?? models[r.id] })),
    })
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
  put(FLOW_FAKE.workspace, FLOW_FAKE.flows.ready, threeDrafts())
  put(
    FLOW_FAKE.workspace,
    FLOW_FAKE.flows.ready_small,
    filledIn('make-and-check', { maker: ['aa'], checker: ['bb'] }),
  )
  put(
    FLOW_FAKE.workspace,
    FLOW_FAKE.flows.stale,
    filledIn(
      'three-drafts',
      { ...FULL, writer: ['aa', 'bb', 'dd'] },
      { id: 'stale-people', name: '人变了的' },
    ),
  )
  put(FLOW_FAKE.workspace, FLOW_FAKE.flows.broken, null)
  put(FLOW_FAKE.full, FLOW_FAKE.flows.ready, threeDrafts())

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
          problems: check(workspace, def),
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

  // ---------- 发生过的事 ----------

  const runs = new Map<string, Run>()
  const factsOf = (run: Run): RunFacts => ({
    run_id: run.run_id,
    workspace: run.workspace,
    definition: run.def,
    seq: run.seq,
    started_at: run.started,
    facts: run.facts,
    external: run.external,
    roles,
  })
  const stateOf = (run: Run): RunState => readRun(factsOf(run), fake.now)
  const problemOf = (run: Run, d: FlowDecision) => decisionProblem(factsOf(run), fake.now, d)
  const write = (run: Run, fact: NewFact) => {
    run.seq += 1
    run.facts.push({ ...fact, seq: run.seq, at: fake.now } as FlowFact)
  }

  const latestTask = (run: Run, step: string, seat: number): string | undefined =>
    run.facts
      .flatMap((f) => (f.kind === 'created' && f.step === step && f.seat === seat ? f.task_id : []))
      .at(-1)

  /** 写下算法说的后续，次序和真服务一样：先取消、清停因、记停因，再重做、换候补、新建、结束。 */
  function settle(run: Run) {
    const moves = nextMoves(factsOf(run), fake.now)
    for (const task_id of moves.cancel) write(run, { kind: 'cancelled', task_id })
    for (const pause of moves.clear) write(run, { kind: 'pause_cleared', pause })
    for (const pause of moves.pause) write(run, { kind: 'paused', pause })
    for (const m of moves.rework) {
      write(run, { kind: 'reworked', ...m })
      const absent = m.missing.map((x) => latestTask(run, x.step, x.seat))
      const from = [...m.inputs.map((i) => i.task_id), ...absent]
      if (from.some((id) => id !== undefined && run.external.includes(id)))
        run.external.push(m.task_id)
    }
    for (const m of moves.backup) write(run, { kind: 'backup', ...m })
    for (const { external, ...m } of moves.create) {
      const task_id = taskId()
      write(run, { kind: 'created', task_id, ...m })
      if (external) run.external.push(task_id)
    }
    if (moves.finish !== null) {
      write(run, { kind: 'ended', how: moves.finish })
      run.ended_at = fake.now
    }
  }
  function newRun(
    run_id: string,
    workspace: string,
    def: FlowDefinition,
    ask: string,
    started: number,
  ): Run {
    const run: Run = {
      run_id,
      workspace,
      key: run_id,
      version: '',
      def: structuredClone(def),
      ask,
      started,
      ended_at: null,
      seq: ++ids,
      facts: [],
      external: [],
      sheets: [],
      questions: new Map(),
    }
    runs.set(run_id, run)
    settle(run)
    return run
  }
  function decide(run: Run, d: FlowDecision) {
    const seat = d.op === 'swap' ? seatOf(stateOf(run), d.step, d.seat) : undefined
    write(run, { kind: 'decided', decision: d })
    // 还在他手上的，换手由服务自己写；报过失败的由算法给。
    if (d.op === 'swap' && seat?.task_id != null && seat.state !== 'failed')
      write(run, { kind: 'handed_off', task_id: seat.task_id, to: d.to })
    settle(run)
  }

  // ---------- 给页面的样子 ----------

  const stepOf = (run: Run, id: string) => run.def.steps.find((s) => s.id === id) as FlowStep
  const workOf = (run: Run, id: string) => stepOf(run, id) as FlowWorkStep
  const goalOf = (step: FlowStep) => (isOwnerStep(step) ? '你来看' : step.goal)
  const stateAt = (state: RunState, id: string) => state.steps.find((s) => s.id === id) as StepState
  const seatOf = (state: RunState, id: string, n: number): SeatState | undefined =>
    state.steps.find((s) => s.id === id)?.seats[n - 1]
  const sheetOf = (run: Run, submission_id: string | null) =>
    run.sheets.find((x) => x.submission_id === submission_id)

  const plain = (f: NormalizedField): string =>
    f.type === 'doc'
      ? docWords(f.doc)
      : f.type === 'choice'
        ? f.choice
        : f.type === 'text'
          ? f.text
          : ''
  /** 复核写的要改什么。 */
  const wordsOf = (sheet: Sheet | undefined): string =>
    sheet?.fields.flatMap((f) => (f.type === 'text' ? [f.text] : [])).join('\n') ||
    (sheet?.summary ?? '')

  /** 这一张这一轮看的是哪几份，含提意见的那一份。 */
  const inputsOf = (run: Run, task_id: string): FlowInput[] =>
    run.facts
      .flatMap((f) =>
        (f.kind === 'created' || f.kind === 'reworked') && f.task_id === task_id ? [f.inputs] : [],
      )
      .at(-1) ?? []
  /** 上次让这一格重做的意见：使用者写的一句，或者复核交的那一份。 */
  function opinionOf(run: Run, step: string, seat: SeatState): Opinion | null {
    let last: Opinion | null = null
    const after = stepOf(run, step).after ?? []
    for (const f of run.facts) {
      if (f.kind === 'decided' && f.decision.op === 'rework') {
        const { step: id, seat: n, note } = f.decision
        if (id === step && n === seat.seat) last = { by: 'user', text: note }
      }
      if (f.kind !== 'reworked' || f.task_id !== seat.task_id) continue
      const sheet = sheetOf(
        run,
        f.inputs.find((i) => !after.includes(i.step))?.submission_id ?? null,
      )
      if (sheet !== undefined)
        last = { by: sheet.who, text: wordsOf(sheet), submission_id: sheet.submission_id }
    }
    return last
  }

  function swapOffer(run: Run, step: string, seat: SeatState): RunOffer {
    const people = roles.map(({ id }) => ({
      ...person(id),
      blocked: problemOf(run, { op: 'swap', step, seat: seat.seat, to: id }),
    }))
    return {
      op: 'swap',
      people,
      ...(seat.claim_id === null
        ? {}
        : { confirm_stopped: { claim_id: seat.claim_id, who: person(seat.who) } }),
      blocked: people.some((p) => p.blocked === null)
        ? null
        : '这个项目里没有别的 bot 能接，先去接一个',
    }
  }
  function seatOffers(run: Run, state: RunState, step: string, seat: SeatState): RunOffer[] {
    const at = { step, seat: seat.seat }
    const swap = () => swapOffer(run, step, seat)
    switch (state.ended === null ? seat.state : null) {
      case 'open':
      case 'working':
      case 'asking':
      case 'answered':
      case 'expired':
        return [swap(), { op: 'drop', blocked: problemOf(run, { op: 'drop', ...at }) }]
      case 'failed':
        return [swap()]
      case 'submitted':
        return [{ op: 'rework', blocked: problemOf(run, { op: 'rework', ...at, note: '改' }) }]
      case 'waiting': {
        const stuck = state.pauses.some(
          (p) => p.reason === 'person_unfit' && p.step === step && p.seat === seat.seat,
        )
        return stuck ? [swap()] : []
      }
      default:
        return []
    }
  }

  function seatView(run: Run, state: RunState, step: string, seat: SeatState): RunSeatView {
    const sheet = sheetOf(run, seat.submission_id)
    const back = opinionOf(run, step, seat)
    return {
      seat: seat.seat,
      state: seat.state,
      who: person(seat.who),
      instead_of: seat.instead_of === null ? null : person(seat.instead_of),
      round: seat.round,
      task_id: seat.task_id,
      model: sheet?.model ?? null,
      result:
        sheet === undefined
          ? null
          : {
              submission_id: sheet.submission_id,
              summary: sheet.summary,
              fields: sheet.fields.map((f) => ({ name: f.name, text: plain(f) })),
            },
      back:
        back === null
          ? null
          : { by: back.by === 'user' ? 'user' : person(back.by), text: back.text },
      why: seat.why,
      question: seat.state === 'asking' ? (run.questions.get(seat.task_id ?? '') ?? null) : null,
      offers: seatOffers(run, state, step, seat),
    }
  }

  function stepView(run: Run, state: RunState, step: FlowStep): RunStepView {
    const at = stateAt(state, step.id)
    return {
      id: step.id,
      goal: goalOf(step),
      owner: isOwnerStep(step),
      state: at.state,
      skipped: at.state === 'skipped' ? '按前面的结果，这次用不着做这一步' : null,
      as_is: at.as_is,
      missing: at.missing.map((m) => ({
        who: person(seatOf(state, m.step, m.seat)?.who ?? ''),
        why: m.why,
      })),
      seats: at.seats.map((s) => seatView(run, state, step.id, s)),
    }
  }

  function docView(run: Run, state: RunState, shows: string): RunDocView | null {
    const [step = '', field = ''] = shows.split('.')
    const sheet = sheetOf(run, seatOf(state, step, 1)?.submission_id ?? null)
    if (sheet === undefined) return null
    const f = sheet.fields.find((x) => x.name === field)
    return {
      step,
      seat: sheet.seat,
      who: person(sheet.who),
      round: sheet.round,
      submission_id: sheet.submission_id,
      field,
      text: f === undefined ? '' : f.type === 'doc' ? f.doc : plain(f),
    }
  }

  function pauseView(run: Run, state: RunState, pause: FlowPause): RunPauseView {
    const swap = (step: string, seat: SeatState) => ({
      ...swapOffer(run, step, seat),
      step,
      seat: seat.seat,
    })
    switch (pause.reason) {
      case 'not_enough': {
        const step = stepOf(run, pause.step)
        const lostIn = (id: string) =>
          stateAt(state, id)
            .seats.filter((s) => s.state === 'failed')
            .map((seat) => ({ step: id, seat }))
        const ups = (step.after ?? []).filter((id) => stateAt(state, id).state !== 'skipped')
        const before = ups.flatMap(lostIn)
        // 少的是前面的，还是最后一步自己的。
        const of = before.length > 0 ? ups : [step.id]
        const lost = before.length > 0 ? before : lostIn(step.id)
        const seats = of.flatMap((id) => stateAt(state, id).seats)
        const most = seats.filter((s) => s.state !== 'failed' && s.state !== 'absent').length
        const least = before.length > 0 && !isOwnerStep(step) ? step.at_least : undefined
        return {
          pause,
          message: `「${goalOf(step)}」要 ${least ?? seats.length} 份，现在最多只能到 ${most} 份。${lost.map(({ seat }) => `${called(seat.who)} ${seat.why}`).join('；')}`,
          offers: lost.map((l) => swap(l.step, l.seat)),
        }
      }
      case 'back_exhausted': {
        const { step } = pause
        const { backs, seats } = stateAt(state, step)
        const sheet = sheetOf(run, seats[0]?.submission_id ?? null)
        return {
          pause,
          message: `已经退回改过 ${backs} 次，${called(sheet?.who ?? '')} 还是说要改：${wordsOf(sheet)}`,
          offers: (['once_more', 'use_as_is'] as const).map((op) => ({
            op,
            step,
            blocked: problemOf(run, { op, step }),
          })),
        }
      }
      case 'deadline': {
        const left = state.steps
          .flatMap((s) => s.seats)
          .filter((s) => ['open', 'working', 'asking', 'answered', 'expired'].includes(s.state))
        return {
          pause,
          // 都交了、只等使用者看的时候也会到时限。
          message: `到了 ${run.def.limits.hours} 小时的时限，${left.length > 0 ? `还有 ${left.length} 份没做完；在做的交了照收` : '后面的先不开始'}`,
          offers: [{ op: 'more_time', blocked: problemOf(run, { op: 'more_time', hours: 1 }) }],
        }
      }
      case 'person_unfit': {
        const { step, seat: n } = pause
        const seat = seatOf(state, step, n) as SeatState
        const now = role(seat.who)
        const why =
          now === undefined
            ? `${called(seat.who)} 不在了`
            : seatUnfit(factsOf(run), fake.now, { step, seat: n, role: now, act: 'assign' })
                ?.message
        return {
          pause,
          message: `「${goalOf(stepOf(run, step))}」没有合适的人：${why}`,
          offers: [swap(step, seat)],
        }
      }
    }
  }

  const depthOf = (run: Run, step: FlowStep): number =>
    1 + Math.max(-1, ...(step.after ?? []).map((id) => depthOf(run, stepOf(run, id))))

  function runView(run: Run): RunView {
    const state = stateOf(run)
    const rows: RunStepView[][] = []
    for (const step of run.def.steps) {
      const depth = depthOf(run, step)
      rows[depth] = [...(rows[depth] ?? []), stepView(run, state, step)]
    }
    const turns = run.def.steps.flatMap((step) => {
      if (!isOwnerStep(step) || stateAt(state, step.id).state !== 'owner_turn') return []
      const doc = docView(run, state, step.shows)
      if (doc === null) return []
      const rework = { op: 'rework', step: doc.step, seat: doc.seat, note: '改' } as const
      const offers: RunOffer[] = [
        { op: 'seen', blocked: problemOf(run, { op: 'seen', step: step.id }) },
        { op: 'rework', blocked: problemOf(run, rework) },
      ]
      return [{ step: step.id, doc, offers }]
    })
    const last = lastStep(run.def.steps)
    const shown = isOwnerStep(last)
      ? last.shows
      : `${last.id}.${giveName(Object.keys(last.gives).find((k) => last.gives[k] === 'doc') ?? '')}`
    const current = rows.flat().find((s) => s.state !== 'done' && s.state !== 'skipped')
    const { ended, pauses } = state
    return {
      run_id: run.run_id,
      workspace: run.workspace,
      flow_id: run.def.id,
      name: run.def.name,
      ask: run.ask,
      status: ended ?? (pauses.length > 0 ? 'paused' : turns.length > 0 ? 'your_turn' : 'running'),
      at: ended === null ? (current?.goal ?? null) : null,
      started_at: iso(run.started),
      ended_at: run.ended_at === null ? null : iso(run.ended_at),
      seq: state.seq,
      deadline_at: iso(state.deadline),
      pauses: pauses.map((p) => pauseView(run, state, p)),
      turns,
      rows,
      final: ended === 'done' ? docView(run, state, shown) : null,
      offers: ended === null ? [{ op: 'stop', blocked: problemOf(run, { op: 'stop' }) }] : [],
    }
  }

  // ---------- bot 做的事，只用来备数据 ----------

  const held = (run: Run, step: string, n: number) => {
    const seat = seatOf(stateOf(run), step, n)
    if (seat?.task_id == null) throw new Error(`${step}.${n} 还没有任务`)
    return { ...seat, task_id: seat.task_id }
  }
  function claim(run: Run, step: string, n: number) {
    const { task_id, who } = held(run, step, n)
    write(run, { kind: 'claimed', task_id, role: who, claim_id: nextId('c') })
    return { task_id, role: who }
  }
  function submit(run: Run, id: string, n: number, verdict = 'ok', doc?: string) {
    const by = claim(run, id, n)
    const { round, who } = held(run, id, n)
    const step = workOf(run, id)
    const registered = role(who)?.model
    const sheet: Sheet = {
      submission_id: nextId('s'),
      step: id,
      seat: n,
      round,
      who,
      model: registered ? { registered, reported: registered } : { reported: 'model-x' },
      summary: !step.back
        ? `写好了，${who} 的这一份主张先做最小的一版`
        : verdict === 'ok'
          ? '可以用，没有必须改的'
          : '有两处必须改',
      fields: filled(step, doc ?? PLAN(who, round), verdict),
    }
    run.sheets.push(sheet)
    const { submission_id, model, fields } = sheet
    const choices = Object.fromEntries(
      fields.flatMap((f) => (f.type === 'choice' ? [[f.name, f.choice]] : [])),
    )
    const external = run.external.includes(by.task_id)
    write(run, { kind: 'submitted', ...by, submission_id, choices, model, external })
    settle(run)
  }
  function lose(run: Run, step: string, n: number, reason: string) {
    write(run, { kind: 'failed', ...claim(run, step, n), reason })
    settle(run)
  }
  function askOwner(run: Run, step: string, n: number, question: string) {
    const { task_id } = held(run, step, n)
    write(run, { kind: 'asked', task_id })
    run.questions.set(task_id, question)
    return task_id
  }

  // ---------- 现成的运行 ----------

  const ASK = '给新功能写一份方案，预算不超过两周'
  const seed = (name: FakeRun, started = START, def = threeDrafts()) => {
    // 存不了的定义真的开不了跑，不拿来备数据。
    const problems = check(homeOf(name), def)
    if (problems.length > 0)
      throw new Error(`${name}：${problems.map((p) => p.message).join('；')}`)
    return newRun(RUN_IDS[name], homeOf(name), def, ASK, started)
  }
  const drafts = (run: Run, seats: number[] = [1, 2, 3]) => {
    for (const n of seats) submit(run, 'draft', n)
    return run
  }
  /** 三份、合稿都交了，轮到复核。 */
  const toReview = (name: FakeRun, started = START) => {
    const run = drafts(seed(name, started))
    submit(run, 'merge', 1)
    return run
  }
  /** 退回用完，复核还是说要改。 */
  const toExhausted = (name: FakeRun) => {
    const run = toReview(name)
    for (let i = 0; i < 2; i++) {
      submit(run, 'review', 1, 'fix')
      submit(run, 'merge', 1)
    }
    submit(run, 'review', 1, 'fix')
    return run
  }

  const fake: FlowFake = {
    now: START,
    setModel(id, model) {
      const r = role(id)
      if (r !== undefined) r.model = model ?? undefined
    },
    setName(id, name) {
      const at = roles.findIndex((r) => r.id === id)
      if (name === null) roles.splice(at, 1)
      else (roles[at] as Role).name = name
    },
    claimOf: (id, step, seat) => seatOf(stateOf(runs.get(id) as Run), step, seat)?.claim_id ?? '',
    opinionOf: (id, step, n) => {
      const run = runs.get(id) as Run
      const seat = seatOf(stateOf(run), step, n)
      return (seat && opinionOf(run, step, seat)?.submission_id) ?? ''
    },
    askExternal: (id, step, seat) => {
      const run = runs.get(id) as Run
      run.external.push(askOwner(run, step, seat, '网上查到两种说法，用哪一种？'))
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
          problems: check(workspace, parsed.definition, models),
          seats: flowSeats(parsed.definition),
        })
      },
      save: async (workspace, def, seen_version) => {
        const of = known(workspace)
        if (isFail(of)) return of
        const parsed = parseFlow(def)
        const problems = parsed.ok ? check(workspace, parsed.definition) : parsed.problems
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
      templates: flowTemplates,
      people: async (workspace) => {
        const of = known(workspace)
        if (isFail(of)) return of
        const said = {
          person_workspace: '不能进这个项目',
          person_dispatches: '能派活，不能接只读的活',
        }
        // 只有他一个人的定义拿去核：和他自己有关的只会是这两条。
        const blocked = (r: Role) => {
          const alone = filledIn('make-and-check', { maker: [r.id], checker: [r.id] })
          for (const { code } of check(workspace, alone))
            if (code === 'person_workspace' || code === 'person_dispatches')
              return `${called(r.id)} ${said[code]}`
          return null
        }
        return ok({
          people: roles.map((r) => ({
            id: r.id,
            name: r.name,
            model: r.model ?? null,
            blocked: blocked(r),
          })),
          models: [...new Set(roles.flatMap((r) => r.model ?? []))].sort(),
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
        const busy = [...runs.values()].filter(
          (r) => r.workspace === workspace && r.ended_at === null,
        )
        if (busy.length >= FLOW_RUNS_PER_WORKSPACE)
          return refuse(
            'flow_limit',
            `这个项目已经有 ${FLOW_RUNS_PER_WORKSPACE} 次在跑，等一次结束再开`,
          )
        const run = newRun(nextId('r'), workspace, stored.def, ask, fake.now)
        run.key = key
        run.version = version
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
      stepOf: (id, step) => {
        const run = runs.get(id)
        const at = run && runView(run)
        const goal = at?.rows.flat().find((x) => x.id === step)?.goal
        return at === undefined || goal === undefined ? null : { name: at.name, goal }
      },
      waitingRuns: (workspace) =>
        fake.service
          .waitingForYou(workspace)
          .map(({ run_id, workspace, tasks }) => ({ run_id, workspace, tasks })),
      waitingForYou: (workspace) =>
        [...runs.values()]
          .filter((r) => r.ended_at === null && (workspace === null || r.workspace === workspace))
          .reverse()
          .flatMap((r) => {
            const view = runView(r)
            const { run_id, flow_id, name, ask, status, at, started_at, ended_at } = view
            const tasks = view.rows
              .flat()
              .flatMap((s) =>
                s.seats.flatMap((x) =>
                  x.task_id !== null && (x.state === 'asking' || x.state === 'expired')
                    ? [x.task_id]
                    : [],
                ),
              )
            const matters = [
              ...view.pauses.map((p) => ({ kind: 'paused' as const, message: p.message })),
              ...view.turns.map(() => ({ kind: 'your_turn' as const })),
            ]
            if (matters.length + tasks.length === 0) return []
            const summary = { run_id, flow_id, name, ask, status, at, started_at, ended_at }
            const external = r.external.length > 0
            return [
              { ...summary, workspace: r.workspace, matters, tasks, since: started_at, external },
            ]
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
        const problem = problemOf(run, d)
        if (problem !== null) return refuse('flow_not_allowed', problem)
        // 停没停手算法不管：确认的要是他现在的那条领取，没人领着的不用确认。
        if (d.op === 'swap') {
          const claim_id = seatOf(stateOf(run), d.step, d.seat)?.claim_id ?? undefined
          if (claim_id !== d.stopped_claim)
            return refuse('stop_unconfirmed', '请先确认原来那位已经停手')
        }
        decide(run, d)
        return ok(runView(run))
      },
      readDoc: (caller, task_id, claim_id, submission_id, part) => {
        const none = refuse('not_found', `任务 ${task_id} 不存在`)
        const me = caller.principal.id
        for (const run of runs.values())
          for (const step of stateOf(run).steps)
            for (const s of step.seats) {
              if (s.task_id !== task_id) continue
              if (s.who !== me || s.claim_id !== claim_id) return none
              const mine = run.sheets.findLast(
                (x) => x.step === step.id && x.seat === s.seat && x.who === me,
              )
              const given = [
                ...inputsOf(run, task_id).map((i) => i.submission_id),
                mine?.submission_id,
              ]
              const found = sheetOf(run, submission_id)
              if (found === undefined || !given.includes(submission_id)) return none
              const page = flowDocPart(flowDocText(found.fields), part)
              return page === null ? none : ok({ doc: submission_id, part, ...page })
            }
        return none
      },
    },
  }

  const running = seed('running')
  submit(running, 'draft', 1)
  claim(running, 'draft', 2)
  claim(running, 'draft', 3)
  askOwner(running, 'draft', 3, '预算包不包括买数据？')

  const round2 = toReview('round2')
  submit(round2, 'review', 1, 'fix')
  claim(round2, 'merge', 1)

  const swapped = toReview('swapped')
  lose(swapped, 'review', 1, '打不开稿子')
  decide(swapped, { op: 'swap', step: 'review', seat: 1, to: 'cc' })
  claim(swapped, 'review', 1)

  const missing = drafts(seed('missing'), [1, 2])
  lose(missing, 'draft', 3, '额度用完')
  claim(missing, 'merge', 1)

  const lost = (run: Run) => {
    lose(run, 'draft', 2, '额度用完')
    lose(run, 'draft', 3, '连不上')
  }
  lost(drafts(seed('not_enough'), [1]))

  toExhausted('back_exhausted')

  // 这两次开得早，下面把钟拨到现在就过了时限。
  const late = drafts(seed('deadline', START - 20 * HOUR), [1, 2])
  claim(late, 'draft', 3)
  // 三份交了以后，复核的那位被移出了项目。
  const unfit = drafts(seed('person_unfit'))
  const bb = role('bb') as Role
  bb.workspaces = bb.workspaces.filter((ws) => ws !== unfit.workspace)
  submit(unfit, 'merge', 1)
  const both = seed('two_pauses', START - 20 * HOUR)
  claim(both, 'draft', 1)
  lost(both)

  submit(toReview('your_turn'), 'review', 1)
  const done = toReview('done')
  submit(done, 'review', 1)
  const stopped = drafts(seed('stopped'), [1])
  claim(stopped, 'draft', 2)
  for (let i = 0; i < FLOW_RUNS_PER_WORKSPACE; i++)
    newRun(nextId('r'), FLOW_FAKE.full, threeDrafts(), ASK, START)

  decide(toExhausted('as_is'), { op: 'use_as_is', step: 'review' })
  const overdue = seed('overdue')
  claim(overdue, 'draft', 1)
  write(overdue, { kind: 'answered', task_id: askOwner(overdue, 'draft', 1, '写给谁看？') })
  write(overdue, { kind: 'expired', task_id: claim(overdue, 'draft', 2).task_id })
  submit(toReview('turn_late', START - 20 * HOUR), 'review', 1)
  const two = seed('two_turns', START, twoIdeas)
  submit(two, 'merge', 1)
  submit(two, 'merge-2', 1, 'ok', '# 第二份稿子\n\n换一条思路：先问清楚再动手。')
  const notNeeded = seed('not_needed', START, fixIfNeeded)
  submit(notNeeded, 'make', 1)
  submit(notNeeded, 'check', 1)

  fake.now = START + 5 * HOUR
  decide(done, { op: 'seen', step: 'read' })
  decide(stopped, { op: 'stop' })
  for (const run of runs.values()) settle(run)
  return fake
}
