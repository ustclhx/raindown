import { fitGraphemes, jsonBytes } from '../kb/text.ts'
import type { FlowInput, FlowMissing } from '../ledger/basis.ts'
import type { SubmissionModel } from '../ledger/delivery.ts'
import { hasActCapability, sameModel } from '../principals/types.ts'
import { givesTo, oneOf, reach, stepField } from './check.ts'
import { type FlowPause, samePause } from './decision.ts'
import { flowPersonName } from './person-name.ts'
import {
  type FlowDefinition,
  type FlowPlace,
  type FlowStep,
  type FlowWorkStep,
  isOwnerStep,
  placeOfStep,
} from './schema.ts'
import type {
  DecisionProblem,
  FlowFact,
  FlowRole,
  FlowSeatState,
  FlowStepState,
  Moves,
  NextMoves,
  ReadRun,
  RunFacts,
  SeatState,
  SeatUnfit,
} from './types.ts'

/**
 * 推进（add-flows D3–D5、D11）：全是纯函数。分两步，对外的函数都从这两步得出，不各算一套：
 *
 * 1. `replay` 按序号把事实走一遍，得到每个位置此刻的样子。出现界线时当场把它后面的都作废，等于"界线之前的
 *    一律不算"，不用另比先后。
 * 2. `survey` 从那个样子推出此刻成立的：哪些跳过、哪些轮到、停在哪、谁来顶替。不存，每次现算。
 *
 * 要退回一份时（复核说要改、使用者点了退回、再改一次），从那条事实起它后面的就不算了，不等重做真的写下：
 * 那位不合适、或者正停着，重做要等，等的时候后面的不能照旧稿往下走。
 */

const HOUR = 3_600_000

/** 缺席原因写进下一步时最多多少字节（JSON 编码后，不含引号）：八份都缺也不会把说明挤满。 */
export const FLOW_MISSING_WHY_BYTES = 200
/** 缩短缺席原因：先按编码后的字节数缩，不切断一个字；缩过的末尾写"…"。 */
export function shortWhy(why: string): string {
  const line = why.replace(/\s+/g, ' ').trim()
  const fits = (s: string) => jsonBytes(s) - 2 <= FLOW_MISSING_WHY_BYTES
  if (fits(line)) return line
  return `${fitGraphemes(line, (s) => fits(`${s}…`)).text}…`
}

const DROPPED = '使用者不要这一份了'

// ---------- 走一遍 ----------

interface Submission {
  input: FlowInput
  choices: Record<string, string>
  model: SubmissionModel | null
  external: boolean
  /** 有规范没核过：步骤之间不能复核，由使用者决定用不用（add-playbook-pages P8）。 */
  unchecked: boolean
}

interface Seat {
  seat: number
  /** 没成而接它的已经开始，仍写 `failed`；缺席只在读的时候算。 */
  state: FlowSeatState
  who: string
  handled: string[]
  /** 指给过谁，没领过的也算：自动换候补不再换回他们。 */
  tried: string[]
  instead_of: string | null
  /** 最新一张任务；`done` 是它交过，要重做时重开它，否则新建。 */
  task: string | null
  done: boolean
  round: number
  claim_id: string | null
  submission: Submission | null
  why: string | null
  /** 没成以后使用者选了谁来换。 */
  chosen: string | null
  /** 等着重做：提意见的那一份。 */
  back: FlowInput | null
}

interface Step {
  id: string
  /** 使用者来看的一步是 null。 */
  work: FlowWorkStep | null
  def: FlowStep
  place: FlowPlace | undefined
  seats: Seat[]
  ups: Step[]
  downs: Step[]
  /** 它后面的全部步骤。 */
  below: Step[]
  /** 这一轮的任务建过；它的上游重做就作废。 */
  begun: boolean
  seen: boolean
  /** 退回用完，或者有规范没核过，使用者说就用这一版。 */
  accepted: boolean
  backs: number
}

interface Walk {
  run: RunFacts
  /** 上游在前。 */
  steps: Step[]
  byId: Map<string, Step>
  tasks: Map<string, { step: Step; seat: Seat; live: boolean }>
  external: ReadonlySet<string>
  /** 记过、还没清掉的停因。 */
  noted: FlowPause[]
  deadline: number
  stop: boolean
  ended: 'done' | 'stopped' | null
}

const HELD: ReadonlySet<FlowSeatState> = new Set([
  'open',
  'working',
  'asking',
  'answered',
  'expired',
])

function layout(def: FlowDefinition): Step[] {
  const all = def.steps.map((s): Step => {
    const work = isOwnerStep(s) ? null : s
    const place = work ? placeOfStep(def, work) : undefined
    return {
      id: s.id,
      work,
      def: s,
      place,
      seats: (place?.who ?? []).map((who, i) => ({
        seat: i + 1,
        state: 'waiting',
        who,
        handled: [],
        tried: [who],
        instead_of: null,
        task: null,
        done: false,
        round: 0,
        claim_id: null,
        submission: null,
        why: null,
        chosen: null,
        back: null,
      })),
      ups: [],
      downs: [],
      below: [],
      begun: false,
      seen: false,
      accepted: false,
      backs: 0,
    }
  })
  const byId = new Map(all.map((s) => [s.id, s]))
  for (const s of all) {
    s.ups = (s.def.after ?? []).flatMap((id) => byId.get(id) ?? [])
    for (const up of s.ups) up.downs.push(s)
  }
  for (const s of all) {
    const ids = reach(s.id, (id) => byId.get(id)?.downs.map((d) => d.id) ?? [])
    s.below = all.filter((x) => ids.has(x.id))
  }
  // 后面的步骤越多越靠前，正好是上游在前。
  return all.sort((a, b) => b.below.length - a.below.length)
}

/** 说要改：按 `back.when` 看这一份的结论。 */
const wantsFix = (s: Step): boolean => {
  const submission = s.seats[0]?.submission
  if (!s.work?.back || !submission) return false
  const [field, value] = oneOf(s.work.back.when)
  return Object.hasOwn(submission.choices, field) && submission.choices[field] === value
}
/** 说要改，次数却用完了，使用者也还没说怎么办。 */
const exhausted = (s: Step): boolean => wantsFix(s) && !s.accepted
/** 有交了的一份规范没核过，使用者还没说怎么办。 */
const unchecked = (s: Step): boolean =>
  !s.accepted && s.seats.some((x) => x.submission?.unchecked === true)

/** 一条界线：它后面的全部步骤，之前的都不算了。 */
function voidBelow(step: Step): void {
  for (const s of step.below) {
    s.begun = false
    s.seen = false
    s.accepted = false
    for (const seat of s.seats) {
      if (seat.chosen !== null) assign(seat, seat.chosen)
      seat.state = 'waiting'
      seat.claim_id = null
      seat.submission = null
      seat.why = null
      seat.back = null
    }
  }
}

function assign(seat: Seat, to: string): void {
  seat.chosen = null
  if (!seat.tried.includes(to)) seat.tried.push(to)
  if (seat.who === to) return
  seat.instead_of = seat.who
  seat.who = to
}

/** 这一份要重做：等着轮到它，它后面的都不算了。 */
function redo(step: Step, seat: Seat, back: FlowInput | null): void {
  voidBelow(step)
  seat.state = 'waiting'
  seat.submission = null
  seat.back = back
  step.accepted = false
}

function sendBack(step: Step): void {
  const target = step.ups[0]
  const seat = target?.seats[0]
  const opinion = step.seats[0]?.submission
  if (target && seat && opinion) redo(target, seat, opinion.input)
}

function decide(w: Walk, d: Extract<FlowFact, { kind: 'decided' }>): void {
  const { decision } = d
  if (decision.op === 'stop') w.stop = true
  if (decision.op === 'more_time') w.deadline = d.at + decision.hours * HOUR
  if (!('step' in decision)) return
  const step = w.byId.get(decision.step)
  if (step === undefined) return
  if (decision.op === 'seen') step.seen = true
  if (decision.op === 'use_as_is') step.accepted = true
  if (decision.op === 'once_more' && exhausted(step)) sendBack(step)
  if (!('seat' in decision)) return
  const seat = step.seats[decision.seat - 1]
  if (seat === undefined) return
  if (decision.op === 'rework' && seat.state === 'submitted') redo(step, seat, null)
  if (decision.op === 'drop' && HELD.has(seat.state)) {
    seat.state = 'absent'
    seat.why = DROPPED
    seat.claim_id = null
  }
  // 在手的换人另有换手那一条；没成的等 `flow_backup`；还没轮到的只记下选了谁。
  if (decision.op === 'swap' && seat.state === 'failed') seat.chosen = decision.to
  if (decision.op === 'swap' && seat.state === 'waiting') assign(seat, decision.to)
}

/** 位置上新开了一轮或者换了人，等着人来领。 */
function open(step: Step, seat: Seat, to: string): void {
  assign(seat, to)
  seat.state = 'open'
  seat.done = false
  seat.claim_id = null
  seat.submission = null
  seat.why = null
  seat.back = null
  step.begun = true
}

function applyTask(w: Walk, f: Extract<FlowFact, { task_id: string }>): void {
  if (f.kind === 'created') {
    const step = w.byId.get(f.step)
    const seat = step?.seats[f.seat - 1]
    if (step === undefined || seat === undefined) return
    if (f.round > 1) voidBelow(step)
    open(step, seat, f.to)
    seat.task = f.task_id
    seat.round = f.round
    w.tasks.set(f.task_id, { step, seat, live: true })
    return
  }
  const task = w.tasks.get(f.task_id)
  if (task === undefined) return
  const { step, seat } = task
  if (f.kind === 'submitted' || f.kind === 'failed' || f.kind === 'cancelled') task.live = false
  // 已经不是这个位置最新的一张。
  if (seat.task !== f.task_id) return
  if (f.kind === 'reworked') {
    voidBelow(step)
    open(step, seat, f.to)
    seat.round = f.round
    task.live = true
    for (const { step: id } of f.inputs) {
      const by = w.byId.get(id)
      if (by?.work?.back && by.ups[0] === step) by.backs += 1
    }
    return
  }
  if (f.kind === 'backup') {
    voidBelow(step)
    open(step, seat, f.to)
    task.live = true
    return
  }
  // 其余的只对还在手的有意义。
  if (!HELD.has(seat.state)) return
  switch (f.kind) {
    case 'claimed':
      if (seat.state !== 'asking') seat.state = 'working'
      seat.claim_id = f.claim_id
      assign(seat, f.role)
      if (!seat.handled.includes(f.role)) seat.handled.push(f.role)
      return
    case 'asked':
      seat.state = 'asking'
      return
    case 'answered':
      seat.state = 'answered'
      return
    case 'resumed':
      seat.state = 'working'
      return
    case 'expired':
      seat.state = 'expired'
      return
    case 'handed_off':
      voidBelow(step)
      open(step, seat, f.to)
      return
    case 'cancelled':
      seat.state = 'waiting'
      seat.claim_id = null
      return
    case 'failed':
      seat.state = 'failed'
      seat.why = `报失败：${f.reason}`
      seat.claim_id = null
      return
    case 'submitted': {
      const { submission_id, choices, model, external } = f
      const input = { step: step.id, seat: seat.seat, task_id: f.task_id, submission_id }
      seat.state = 'submitted'
      seat.done = true
      seat.claim_id = null
      seat.submission = { input, choices, model, external, unchecked: f.unchecked !== undefined }
      step.accepted = false
      if (wantsFix(step) && step.backs < (step.work?.back?.max ?? 0)) sendBack(step)
    }
  }
}

function replay(run: RunFacts): Walk {
  const steps = layout(run.definition)
  const w: Walk = {
    run,
    steps,
    byId: new Map(steps.map((s) => [s.id, s])),
    tasks: new Map(),
    external: new Set(run.external),
    noted: [],
    deadline: run.started_at + run.definition.limits.hours * HOUR,
    stop: false,
    ended: null,
  }
  for (const f of run.facts) {
    if ('task_id' in f) applyTask(w, f)
    else if (f.kind === 'decided') decide(w, f)
    else if (f.kind === 'paused') w.noted.push(f.pause)
    else if (f.kind === 'pause_cleared') w.noted = w.noted.filter((p) => !samePause(p, f.pause))
    else w.ended = f.how
  }
  return w
}

// ---------- 此刻成立的 ----------

interface Survey {
  walk: Walk
  now: number
  /** 已经确定不会跑的：只看事实，选人之前就算好。核人只看它，所以页面核对和真正选人看到的一样。 */
  out: ReadonlySet<Step>
  /** `out` 里轮到了、判为跳过的：它的上游都有了结论。 */
  skipped: ReadonlySet<Step>
  /** 轮到了：上游都有结论、够数、不跳过。 */
  turn: ReadonlySet<Step>
  /** 没成的位置由谁顶上；还没写下。 */
  backup: ReadonlyMap<Seat, string>
  pauses: FlowPause[]
  /** 最后一步有结论了。 */
  done: boolean
}

/** 接它的那一步开始了，没成的就按缺席算。 */
const absent = (step: Step, seat: Seat): boolean =>
  seat.state === 'absent' || (seat.state === 'failed' && step.downs.some((d) => d.begun))
const missed = (seat: Seat): boolean => seat.state === 'failed' || seat.state === 'absent'

/** 前面要几份：没写最少几份就是没跳过的全部。 */
const needed = (step: Step, ups: readonly Step[]): number =>
  ups.length === 0 ? 0 : (step.work?.at_least ?? ups.reduce((n, up) => n + up.seats.length, 0))

/**
 * 已经确定不会跑的步骤：条件看的那一份已经交了别的值，或者上游全都不会跑。不等它别的上游做完，也不看谁来顶替，
 * 所以选人的时候它不会变。
 */
function surelyOut(w: Walk): ReadonlySet<Step> {
  const out = new Set<Step>()
  const missedWhen = (step: Step): boolean => {
    const on = step.def.when && w.byId.get(stepField(oneOf(step.def.when)[0])[0])
    if (!on) return false
    return out.has(on) || (on.seats[0]?.submission != null && !exhausted(on) && !holds(w, step))
  }
  for (const step of w.steps)
    if (step.ups.length > 0 && (step.ups.every((up) => out.has(up)) || missedWhen(step)))
      out.add(step)
  return out
}

/**
 * 没成的由谁顶上。一个一个选，选过的算进后面的判断：同一个人不会顶两份。后选上的可能让前面选不上的又选得上，
 * 所以一轮一轮看到没有新选上的为止，写下以后再算才没有剩的。使用者选好的先算，别的候补让着他。
 */
function fillIn(s: Survey, backup: Map<Seat, string>): void {
  const lost = s.walk.steps
    .flatMap((step) => step.seats.map((seat) => ({ step, seat })))
    .filter(({ step, seat }) => seat.state === 'failed' && !absent(step, seat))
  const inOrder = [
    ...lost.filter(({ seat }) => seat.chosen !== null),
    ...lost.filter(({ seat }) => seat.chosen === null),
  ]
  for (let size = -1; size !== backup.size; ) {
    size = backup.size
    for (const { step, seat } of inOrder) {
      if (backup.has(seat)) continue
      const next = seat.chosen
        ? [seat.chosen]
        : (step.place?.backup ?? []).filter((id) => !seat.tried.includes(id))
      const to = next.find((id) => canTake(s, step, seat, id))
      if (to !== undefined) backup.set(seat, to)
    }
  }
}

function survey(walk: Walk, now: number): Survey {
  const out = surelyOut(walk)
  const skipped = new Set<Step>()
  const turn = new Set<Step>()
  const backup = new Map<Seat, string>()
  const s: Survey = { walk, now, out, skipped, turn, backup, pauses: [], done: false }
  const unsure = walk.run.unreadable !== undefined
  if (walk.ended === null && !unsure) fillIn(s, backup)
  /** 还说不准有没有人顶上的，不算没成。 */
  const undecided = (step: Step, seat: Seat) =>
    unsure &&
    !absent(step, seat) &&
    (seat.chosen !== null || (step.place?.backup ?? []).some((id) => !seat.tried.includes(id)))
  const lostAt = (step: Step) => (seat: Seat) =>
    missed(seat) && !backup.has(seat) && !undecided(step, seat)
  const settled = (step: Step) =>
    skipped.has(step) ||
    ((step.work === null
      ? step.seen
      : !exhausted(step) && step.seats.every((x) => x.state === 'submitted' || lostAt(step)(x))) &&
      !unchecked(step))
  const pauses: FlowPause[] = []
  for (const step of walk.steps) {
    const ups = step.ups.filter((up) => !skipped.has(up))
    const reachable = ups.flatMap((up) => up.seats.filter((x) => !lostAt(up)(x))).length
    // 够不够先于跳过：不然看它结论的下一步会被当成条件不满足跳过去，没成的那一份就没人能救了。
    if (!step.begun && !step.seen && reachable < needed(step, ups))
      pauses.push({ reason: 'not_enough', step: step.id })
    else if (step.ups.every(settled)) {
      if (out.has(step)) skipped.add(step)
      else turn.add(step)
    }
    // 同时做的几份都有了结论才停：`use_as_is` 是对整步说的。
    if (
      exhausted(step) ||
      (unchecked(step) && step.seats.every((x) => x.state === 'submitted' || lostAt(step)(x)))
    )
      pauses.push({ reason: 'back_exhausted', step: step.id })
    // 最后一步没有谁接着，自己查一次到齐。
    if (step.downs.length === 0 && step.seats.some(lostAt(step)))
      pauses.push({ reason: 'not_enough', step: step.id })
  }
  if (walk.ended !== null) {
    // 结束以后只剩哪些跳过了还要给人看。
    turn.clear()
    return s
  }
  s.done = walk.steps.every(
    (step) =>
      step.downs.length > 0 ||
      skipped.has(step) ||
      (settled(step) && step.seats.every((x) => x.state === 'submitted')),
  )
  if (s.done) return s
  const late: FlowPause[] = now >= walk.deadline ? [{ reason: 'deadline' }] : []
  if (unsure) {
    // 到没到时限不靠读人；别的停因照记着的，读得出了再算。
    s.pauses = [...late, ...walk.noted.filter((p) => p.reason !== 'deadline')]
    return s
  }
  pauses.unshift(...late)
  for (const step of walk.steps)
    for (const seat of step.seats)
      if ((seat.state !== 'waiting' || turn.has(step)) && !canCome(s, step, seat))
        pauses.push({ reason: 'person_unfit', step: step.id, seat: seat.seat })
  s.pauses = pauses
  return s
}

/**
 * 条件看的那一步交了那个值；它跳过了就不成立。使用者说了就用这一版的，那份结论按通过算：要退回的那个值不成立，
 * 另一个值成立（保存时核过，有人看的结论只有两个可选值）。
 */
function holds(w: Walk, step: Step): boolean {
  if (!step.def.when) return true
  const [ref, value] = oneOf(step.def.when)
  const [id, field] = stepField(ref)
  const on = w.byId.get(id)
  if (on?.work?.back && on.accepted && wantsFix(on)) {
    const [key, fix] = oneOf(on.work.back.when)
    if (key === field) return value !== fix
  }
  const choices = on?.seats[0]?.submission?.choices ?? {}
  return Object.hasOwn(choices, field) && choices[field] === value
}

/** 这一步此刻看的是哪几份、缺哪几份。 */
function upstream(step: Step): { inputs: FlowInput[]; missing: FlowMissing[] } {
  const inputs: FlowInput[] = []
  const missing: FlowMissing[] = []
  for (const up of step.ups)
    for (const seat of up.seats) {
      if (seat.submission !== null) inputs.push(seat.submission.input)
      else if (missed(seat))
        missing.push({ step: up.id, seat: seat.seat, why: shortWhy(seat.why ?? '') })
    }
  return { inputs, missing }
}

// ---------- 谁能做 ----------

/** 这张任务带不带外部内容：它自己带的；还没建的看上游，重做的两样都算。 */
function hasExternal(w: Walk, step: Step, seat: Seat): boolean {
  const waiting = seat.state === 'waiting'
  if (seat.task !== null && (!waiting || seat.done) && w.external.has(seat.task)) return true
  if (!waiting) return false
  const from = step.ups.flatMap((up) => up.seats).filter((x) => x.submission || missed(x))
  return (
    from.some((x) => x.submission?.external || (x.task !== null && w.external.has(x.task))) ||
    (seat.back !== null && w.external.has(seat.back.task_id))
  )
}

type Act = Parameters<SeatUnfit>[2]['act']
interface Unfit {
  /** 给使用者看的详细原因，不带主语，由调用的地方在前面写是谁。 */
  why: string
  /** 只关他自己的，才能对 bot 说；和别的步骤、别的稿子有关的没有这一项。 */
  own?: string
  /** 只缺登记模型，补填就行。 */
  register?: true
}
const own = (why: string): Unfit => ({ why, own: why })

/**
 * 做不了的原因；能做是 null。`act` 是 `take` 时是给这个位置选一个新的人：多核一遍和别的位置上现在的人合不合得来，
 * 免得换上以后后面的人又不合适。已经确定不会跑的步骤没有人做、也没有稿，都不看。
 */
function unfit(s: Survey, step: Step, seat: Seat, role: FlowRole, act: 'take' | Act): Unfit | null {
  const { walk: w } = s
  const { definition, workspace, roles } = w.run
  const work = step.work
  if (work === null) return own('不用做，这一步是使用者自己来看的')
  const id = role.id
  const fresh = act === 'take'
  if (!role.workspaces.includes(workspace)) return own('不能进这个项目')
  if (hasActCapability(role.can)) return own('能派活，不能接只读的活')
  const external = hasExternal(w, step, seat)
  if (!role.reads_external && external) return own('不能读外部内容，这一份里有')

  /** 这个位置上是谁，含这一次刚选上的候补。 */
  const whoOf = (x: Seat) => s.backup.get(x) ?? x.who
  const gone = (x: Seat) => missed(x) && !s.backup.has(x)
  const on = (x: Seat) => whoOf(x) === id || x.chosen === id
  const roleOf = (x: Seat) => roles.find((r) => r.id === whoOf(x))
  const live = w.steps.filter((x) => x !== step && x.work !== null && !s.out.has(x))
  if (fresh && !external) {
    // 已经带了外部内容的只要能读；后面的人读不了，轮到时再停下选人。
    const gives = (from: string, to: string) => reach(from, (x) => givesTo(definition, x)).has(to)
    const before = live.some(
      (x) => gives(x.id, step.id) && x.seats.some((y) => roleOf(y)?.reads_external),
    )
    const after = live.some(
      (x) => gives(step.id, x.id) && x.seats.some((y) => roleOf(y)?.reads_external === false),
    )
    // 两头都有的，换谁都对不上，不怪这一位：真带来外部内容时再停下选人。
    if (before && !after && !role.reads_external)
      return { why: '不能读外部内容，前面有能读的，接不了那边交的' }
    if (after && !before && role.reads_external)
      return { why: '能读外部内容，后面的人不能读，接不了它交的' }
  }
  const others = step.seats.filter((x) => x !== seat)
  if (work.separate && others.some((x) => x.handled.includes(id) || (fresh && on(x))))
    return { why: '已经经手过另一份，独立的几份不能是同一个 bot' }

  const stepsOf = (ids: readonly string[] | undefined) =>
    live.filter((x) => ids?.includes(x.id) === true)
  const goal = (x: Step) => `「${x.work?.goal ?? x.id}」`
  const laterWith = (key: 'not_by' | 'other_model') =>
    live.filter((x) => x.work?.[key]?.includes(step.id))
  for (const x of stepsOf(work.not_by))
    if (x.seats.some((y) => y.handled.includes(id) || (fresh && on(y))))
      return { why: `做过前面的${goal(x)}，不能自己核自己` }
  if (fresh)
    for (const x of laterWith('not_by'))
      if (x.seats.some(on)) return { why: `后面要做${goal(x)}，不能自己核自己` }

  const apart = step.place?.different_models === true
  if (!apart && !work.other_model && laterWith('other_model').length === 0) return null
  // 提问和报失败不核：要靠提问请使用者补填。
  if (!role.model) return act === 'ask' ? null : { ...own('还没填用的是什么模型'), register: true }
  // 交了的按当时登记的比，还没交的按现在登记的比。
  const modelOf = (x: Seat) => (x.submission ? x.submission.model?.registered : roleOf(x)?.model)
  const same = (x: Seat) => {
    const used = modelOf(x)
    return used !== undefined && sameModel(used, role.model as string)
  }
  if (apart) {
    // 交的时候只和已经交了的比：两份都在做，先交的算数。
    const pending = act === 'take' || act === 'assign' || act === 'start'
    const rivals = others.filter((x) => x.submission || (pending && !gone(x)))
    if (rivals.some(same)) return { why: '和同时做的另一份用的是同一个模型' }
  }
  for (const x of stepsOf(work.other_model))
    for (const y of x.seats.filter((z) => !gone(z))) {
      const used = modelOf(y)
      if (used === undefined) return { why: `没法和${goal(x)}核对：那一份没有登记用的是什么模型` }
      if (same(y))
        return {
          why: y.submission
            ? `和前面的${goal(x)}用的是同一个模型：那一份是用 ${used} 登记时交的`
            : `和前面的${goal(x)}用的是同一个模型`,
        }
    }
  if (fresh)
    for (const x of laterWith('other_model'))
      if (x.seats.some((y) => same({ ...y, submission: null })))
        return { why: `和后面的${goal(x)}用的是同一个模型` }
  return null
}

function canTake(s: Survey, step: Step, seat: Seat, id: string): boolean {
  const role = s.walk.run.roles.find((r) => r.id === id)
  const act = seat.state === 'waiting' && id === seat.who ? 'assign' : 'take'
  return role !== undefined && unfit(s, step, seat, role, act) === null
}

/** 下一步要他来领、来取的，他来了按哪一种核；别的状态不等人来。 */
const COMING: Partial<Record<FlowSeatState, Act>> = {
  waiting: 'assign',
  open: 'start',
  expired: 'start',
  answered: 'continue',
}
/**
 * 在等的人此刻来了做不做得了。任务建好以后登记也会变：名额满、停下会自己解除，人不合适不会，不停下请使用者
 * 换人就没有谁能动。手上正在做的不看：交的时候再核，由他提问。
 */
function canCome(s: Survey, step: Step, seat: Seat): boolean {
  const act = COMING[seat.state]
  if (act === undefined) return true
  const role = s.walk.run.roles.find((r) => r.id === seat.who)
  return role !== undefined && unfit(s, step, seat, role, act) === null
}

/**
 * 使用者想把这一份换给他，不行的原因。没成的那一份点了以后不是直接换，要等推进时选上：所以照点了以后的样子
 * 真的选一遍，选得上才算能点。`s.walk` 是这次调用自己走出来的，改了不影响别处。
 */
function swapUnfit(s: Survey, step: Step, seat: Seat, role: FlowRole): Unfit | null {
  if (seat.state !== 'failed') return unfit(s, step, seat, role, 'take')
  seat.chosen = role.id
  const then = survey(s.walk, s.now)
  return then.backup.get(seat) === role.id ? null : unfit(then, step, seat, role, 'take')
}

/** 有的人的设置此刻读不出来时，要选人的地方都这样写。 */
export const FLOW_UNREADABLE = '设置暂时读不出来'

// ---------- 对外的五个 ----------

const look = (run: RunFacts, now: number): Survey => survey(replay(run), now)

const workingOf = (w: Walk): number =>
  w.steps.flatMap((s) => s.seats).filter((x) => x.state === 'working').length

function stepState(s: Survey, step: Step): FlowStepState {
  if (s.skipped.has(step)) return 'skipped'
  if (step.work === null) return step.seen ? 'done' : s.turn.has(step) ? 'owner_turn' : 'waiting'
  if (step.seats.every((x) => x.state === 'waiting')) return 'waiting'
  const over = step.seats.every((x) => x.state === 'submitted' || absent(step, x))
  return over && !exhausted(step) && !unchecked(step) ? 'done' : 'running'
}

/**
 * 接下来还用得到谁：没做完的位置上现在的人，和没成时还能换上的（使用者选了谁就是谁，不然是没试过的候补）。换走的、
 * 交了的、不会跑的步骤里的都不算；退回重做时那一份又没做完，那位就又算了。
 */
export function peopleNeeded(run: Omit<RunFacts, 'roles' | 'unreadable'>): string[] {
  const w = replay({ ...run, roles: [] })
  if (w.ended !== null) return []
  const out = surelyOut(w)
  const next = (step: Step, seat: Seat) =>
    seat.chosen !== null
      ? [seat.chosen]
      : (step.place?.backup ?? []).filter((id) => !seat.tried.includes(id))
  const ids = w.steps
    .filter((step) => !out.has(step))
    .flatMap((step) =>
      step.seats
        .filter((seat) => seat.state !== 'submitted' && !absent(step, seat))
        .flatMap((seat) => [...(seat.state === 'failed' ? [] : [seat.who]), ...next(step, seat)]),
    )
  return [...new Set(ids)]
}

export const readRun: ReadRun = (run, now) => {
  const s = look(run, now)
  const { walk: w } = s
  const seatOf = (step: Step, x: Seat): SeatState => ({
    seat: x.seat,
    state: absent(step, x) ? 'absent' : x.state,
    who: x.who,
    handled: x.handled,
    instead_of: x.instead_of,
    task_id: x.state === 'waiting' ? null : x.task,
    round: x.round,
    claim_id: x.claim_id,
    submission_id: x.submission?.input.submission_id ?? null,
    why: x.why,
  })
  return {
    seq: run.seq,
    ended: w.ended,
    steps: run.definition.steps.map((d) => {
      const step = w.byId.get(d.id) as Step
      const state = stepState(s, step)
      const reading = step.begun || (step.work === null && (step.seen || state === 'owner_turn'))
      return {
        id: d.id,
        state,
        ...(reading ? upstream(step) : { inputs: [], missing: [] }),
        seats: step.seats.map((x) => seatOf(step, x)),
        backs: step.backs,
        as_is: step.accepted,
      }
    }),
    pauses: s.pauses,
    deadline: w.deadline,
    working: workingOf(w),
  }
}

export const nextMoves: NextMoves = (run, now) => {
  const s = look(run, now)
  const { walk: w } = s
  const moves: Moves = {
    create: [],
    rework: [],
    backup: [],
    cancel: [],
    clear: [],
    pause: [],
    finish: null,
  }
  if (w.ended !== null) return moves
  moves.finish = w.stop ? 'stopped' : s.done ? 'done' : null
  for (const [id, { seat, live }] of w.tasks) {
    const current = seat.task === id && HELD.has(seat.state)
    if (live && (moves.finish !== null || !current)) moves.cancel.push(id)
  }
  if (moves.finish !== null) return moves
  for (const [seat, to] of s.backup) moves.backup.push({ task_id: seat.task as string, to })
  moves.clear = w.noted.filter((p) => !s.pauses.some((x) => samePause(p, x)))
  moves.pause = s.pauses.filter((p) => !w.noted.some((x) => samePause(p, x)))
  if (s.pauses.length > 0 || run.unreadable !== undefined) return moves
  for (const step of s.turn) {
    const { inputs, missing } = upstream(step)
    for (const seat of step.seats) {
      if (seat.state !== 'waiting') continue
      const round = seat.round + 1
      const back = seat.back === null ? [] : [seat.back]
      if (seat.done && seat.task !== null)
        moves.rework.push({
          task_id: seat.task,
          to: seat.who,
          round,
          inputs: [...inputs, ...back],
          missing,
        })
      else
        moves.create.push({
          step: step.id,
          seat: seat.seat,
          round,
          to: seat.who,
          inputs,
          missing,
          external: hasExternal(w, step, seat),
        })
    }
  }
  return moves
}

/** 对 bot 说的：别的步骤、别的稿子、别人的模型、同时在做的另一份，一样也不提。 */
function botWords(why: Unfit, role: FlowRole, act: Act): string {
  if (why.own === undefined) return `${role.id} 现在不符合这一份对人选的要求，做不了。请使用者处理`
  if (act === 'continue' && why.register)
    return `${role.id} 还没有登记用的是什么模型，登记了才能收。请用 question 请使用者补填，填好以后原样再交一次`
  return `${role.id} ${why.own}。请使用者处理`
}

export const seatUnfit: SeatUnfit = (run, now, { step: id, seat: n, role, act, reported }) => {
  const s = look(run, now)
  const { walk: w } = s
  const step = w.byId.get(id)
  const seat = step?.seats[n - 1]
  if (step === undefined || seat === undefined)
    return { code: 'flow_person_unfit', message: '这次运行里没有这一份' }
  const fresh = act === 'assign' && (role.id !== seat.who || seat.state === 'failed')
  const why = fresh ? swapUnfit(s, step, seat, role) : unfit(s, step, seat, role, act)
  // 有的人读不出来，说不行的不算数：过一会儿再看。
  if (why !== null && run.unreadable !== undefined)
    return { code: 'flow_paused', message: `${FLOW_UNREADABLE}，过一会儿再试` }
  if (why !== null)
    return {
      code: 'flow_person_unfit',
      // 指派是使用者在选，写显示名和详细原因；领取和上报是给 bot 看的，只说他自己的。
      message:
        act === 'assign'
          ? `${flowPersonName(run.roles, role.id)} ${why.why}`
          : botWords(why, role, act),
    }
  if (reported !== undefined && role.model && !sameModel(reported, role.model))
    return {
      code: 'model_mismatch',
      message: `登记的模型是 ${role.model}，你报的是 ${reported}，对不上就不能收。请用 question 问使用者：改登记，还是换人`,
    }
  if (act !== 'start') return null
  if (w.ended !== null || w.stop || s.pauses.length > 0)
    return { code: 'flow_paused', message: '这次运行停下了，恢复以后会再通知你' }
  const { parallel } = run.definition.limits
  return workingOf(w) < parallel
    ? null
    : { code: 'flow_full', message: '这次运行同时在做的名额满了，空出来以后会再通知你' }
}

export const decisionProblem: DecisionProblem = (run, now, d) => {
  const s = look(run, now)
  const { walk: w } = s
  if (w.ended !== null || w.stop) return '这次运行已经结束了，要再做一次请另开一次'
  if (d.op === 'stop') return null
  if (d.op === 'more_time')
    return s.pauses.some((p) => p.reason === 'deadline') ? null : '还没到时限，不用延长'
  const step = w.byId.get(d.step)
  if (step === undefined) return '这次运行里没有这一步'
  if (d.op === 'seen') return stepState(s, step) === 'owner_turn' ? null : '现在还没轮到你看这一步'
  if (d.op === 'once_more' || d.op === 'use_as_is') {
    if (!s.pauses.some((p) => p.reason === 'back_exhausted' && p.step === step.id))
      return '这一步没有停在退回用完的地方'
    return d.op === 'use_as_is' || exhausted(step) ? null : '这一步没有说要改，要重做请退回这一份'
  }
  const seat = step.seats[d.seat - 1]
  if (seat === undefined) return '这次运行里没有这一份'
  if (d.op === 'rework')
    return seat.state === 'submitted' ? null : '这一份现在没有交好的稿子，不能退回'
  if (seat.state === 'absent') return '这一份已经不要了，不能再动它'
  if (absent(step, seat)) return '后面已经按缺了这一份开始做了，不能再动它'
  if (seat.state === 'submitted') return '这一份已经交了，要改用退回'
  if (d.op === 'drop') return dropProblem(s, step, seat)
  const stuck = s.pauses.some(
    (p) => p.reason === 'person_unfit' && p.step === step.id && p.seat === seat.seat,
  )
  if (seat.state === 'waiting' && !stuck) return '还没轮到这一份，轮到时没有合适的人才要你选'
  if (run.unreadable !== undefined) return `${FLOW_UNREADABLE}，过一会儿再点`
  const name = flowPersonName(run.roles, d.to)
  const role = run.roles.find((r) => r.id === d.to)
  if (role === undefined) return `${name} 不在了，换一个`
  if (role.id === seat.who) return `现在就是 ${name}，换一个别的`
  const why = swapUnfit(s, step, seat, role)
  return why === null ? null : `${name} ${why.why}`
}

/** 只有写了最少几份、少了这一份还够的，才能不要。 */
function dropProblem(s: Survey, step: Step, seat: Seat): string | null {
  if (seat.state === 'failed') return '这一份已经没成，可以换人'
  if (seat.state === 'waiting') return '还没轮到这一份'
  if (step.downs.length === 0) return '这是最后一步，不能少，可以换人'
  for (const next of step.downs) {
    const least = next.work?.at_least
    if (least === undefined) return '后面每一份都要用，不能少，可以换人'
    const left = step.seats.filter((x) => x !== seat && !(missed(x) && !s.backup.has(x))).length
    if (left < least) return `少了这一份就不够 ${least} 份了，可以换人`
  }
  return null
}
