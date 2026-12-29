import { USER_ACTOR } from '../write/policy.ts'
import type { CheckResult } from './delivery.ts'
import type { EventOf } from './events.ts'
import { type EvidenceStatus, HUB_PROBE_CHECKER } from './observation-events.ts'
import type { TaskStage } from './stage.ts'
import { isTerminalStatus, type TaskView } from './task.ts'

/**
 * 普通的活查过就完成（add-auto-accept D1、D2、D5）：要不要使用者亲自看、能不能自动完成、怎么说，
 * 都只在这里定一次。中枢的交付服务、账本核验、阶段与看板、日报、命令行和网页共用。
 */

/** 约定里人工确认的登记名（检查器表在 deliverables/checkers.ts，这里只用名字，避免循环引用）。 */
const HUMAN_CONFIRM_CHECKER = 'human_confirm'

/** 要使用者亲自看的原因。 */
export type SignOffReason = 'owner_sign_off' | 'human_confirm' | 'legacy' | 'acts'

/**
 * 交结果时写的重要的事对下来怎样（add-conversation D12，中枢的 `actsVerdict` 算）：`clear` 全是点过头、还算数的；
 * `owner` 有要使用者看着原因点的。没有这回事的不写。
 */
export type SubmissionActs = 'clear' | 'owner'

/** 每种原因给使用者看的说法（建任务页、任务页、`task show` 同一句）。 */
export const SIGN_OFF_REASON_TEXT: Readonly<Record<SignOffReason, string>> = {
  owner_sign_off: '建任务时要求你亲自看',
  human_confirm: '交付约定里有人工确认',
  legacy: '旧版建的任务，不会自动完成',
  acts: '它写的重要的事要你看过',
}

/** 不用亲自看时的说法。 */
export const NO_SIGN_OFF_TEXT = '检查都通过就自动完成，有问题再找你'

/** "交了之后"那一行：要你看（写原因），或不用你看。 */
export const signOffText = (reason: SignOffReason | null): string =>
  reason === null ? NO_SIGN_OFF_TEXT : `要你签收（${SIGN_OFF_REASON_TEXT[reason]}）`

/** 自动完成在"谁签收"一行的说法：不写签收人，也不写本人确认。 */
export const AUTO_ACCEPTED_TEXT = '自动完成，没有经过你确认'

/** 不用你看、只在等中枢查完时的状态说法：不写"等验收"。 */
export const AWAITING_EVIDENCE_TEXT = '自动检查中'
/** 在等指定的角色核规范；等的是谁由阶段说明写。 */
export const AWAITING_REVIEW_TEXT = '在核规范'

/**
 * 任务与结果单都可能要换的几种说法：自动完成的、在等规范复核的、只在等中枢查完的；其余返回 null，照各自的状态写。
 * 命令行与网页的任务状态、结果单状态都从这里判断，不各写一遍。
 */
export function autoProgressText(task: {
  status: TaskView['status']
  stage?: TaskStage | null | undefined
  auto_accepted?: boolean | undefined
  reviewers?: readonly string[] | undefined
}): string | null {
  if (task.status === 'done' && task.auto_accepted === true) return AUTO_ACCEPTED_TEXT
  if (task.status !== 'verifying' || task.stage !== 'working') return null
  return task.reviewers?.length ? AWAITING_REVIEW_TEXT : AWAITING_EVIDENCE_TEXT
}

/** 试单、自动化开的审查、规范复核交了就由中枢结束：交前交后都这样写，不出现要人确认的提示。 */
export const SELF_CLOSING_TEXT = '交了就自动结束，无需签收'

/**
 * 是不是交了就自动结束的任务。只认建单时的标记（试单标记、审查任务的 `review_of`、规范复核的来源），不看约定名字：
 * 手动用同一份约定建的普通任务照样要使用者看。
 */
export function isSelfClosing(
  task: Pick<TaskView, 'contract'>,
  events: readonly { type: string; payload: unknown }[],
): boolean {
  if (task.contract.trial !== undefined) return true
  const created = events.find((e) => e.type === 'task.created')
  const p = created?.payload as Partial<EventOf<'task.created'>['payload']> | undefined
  return p?.review_of !== undefined || p?.basis?.kind === 'norm_review'
}

/**
 * 这张交付任务交了之后要不要使用者亲自看：要看时返回原因，不用看返回 null。
 * 合同里没有 `owner_sign_off` 的是旧任务，一律要看（D3）；缺约定副本的按要看处理。
 * `acts` 是手上这一份结果的：都点过头的当作亲自看过，约定里另有人工确认的仍要确认。
 */
export function signOffReason(
  contract: { owner_sign_off?: boolean | undefined },
  deliverable: { spec: { checks: readonly { checker: string }[] } } | null | undefined,
  acts?: SubmissionActs | undefined,
): SignOffReason | null {
  if (deliverable == null) return 'legacy'
  if (contract.owner_sign_off === undefined) return 'legacy'
  if (acts === 'owner') return 'acts'
  if (contract.owner_sign_off && acts !== 'clear') return 'owner_sign_off'
  return deliverable.spec.checks.some((c) => c.checker === HUMAN_CONFIRM_CHECKER)
    ? 'human_confirm'
    : null
}

/** 由角色核的一条规范，此刻核得怎样；`unknown` 是核不了，或者没核成。 */
export type NormVerdict = 'pending' | 'met' | 'unmet' | 'unknown'
/** 中枢最多因为规范没做到退回几次；再不过就交给使用者（add-playbook-pages P7）。 */
export const NORM_RETURNS_MAX = 2
/** 这份结果单的规范核得怎样。 */
export interface NormsState {
  verdicts: readonly NormVerdict[]
  /** 开单时有规范说不清、没带上。 */
  unclear: boolean
  /** 中枢已经退回过这张任务几次。 */
  returns: number
}

/**
 * 一份交上来的结果单接下来怎么走：
 * - `review`：规范还有角色没核完，先不找使用者；
 * - `return`：规范没做到，由中枢退回给做的人；
 * - `auto`：可以自动完成；
 * - `evidence`：只差中枢查完，先不找使用者；
 * - `owner`：等使用者签收或退回。
 * `checks` 是入账时的检查结果，`evidence` 是**这份结果单**当前的取证状态（没有中枢取证为 null），
 * `norms` 是规范核得怎样。试单、自动化开的审查和规范复核有自己的结束方式，由调用方先排除。
 */
export type SubmissionOutcome = 'auto' | 'evidence' | 'owner' | 'review' | 'return'
export function submissionOutcome(input: {
  sign_off: SignOffReason | null
  checks: readonly Pick<CheckResult, 'checker' | 'outcome'>[] | null
  evidence: Pick<EvidenceStatus, 'outcome'> | null
  norms: NormsState
}): SubmissionOutcome {
  const { sign_off, checks, evidence, norms } = input
  const has = (v: NormVerdict) => norms.verdicts.includes(v)
  if (has('pending')) return 'review'
  if (has('unknown')) return 'owner'
  if (has('unmet')) return norms.returns < NORM_RETURNS_MAX ? 'return' : 'owner'
  if (norms.unclear || sign_off !== null || checks === null || checks.length === 0) return 'owner'
  let waiting = false
  for (const c of checks) {
    // 中枢取证入账时永远是"待查"，结果以这份结果单最新一次取证为准。
    const outcome = c.checker === HUB_PROBE_CHECKER ? (evidence?.outcome ?? 'unknown') : c.outcome
    if (outcome === 'pending') waiting = true
    else if (outcome !== 'pass') return 'owner'
  }
  return waiting ? 'evidence' : 'auto'
}

/**
 * "谁签收"一行还没有签收人时，是不是在等（或以后要等）使用者：要求亲自看的一直是；
 * 没要求的，只有检查没全过、停在等你签收时才是。已经交了的只看此刻等不等你。结束了的照旧写没有签收。
 */
export function expectsOwner(
  task: Pick<TaskView, 'contract' | 'deliverable' | 'status'> & {
    reviewers?: readonly string[] | undefined
  },
  stage: TaskStage | null | undefined,
): boolean {
  // 都点过头的那一份，要求亲自看也不再等你（add-conversation D12）；还在核规范的，核完照样要看。
  if (task.status === 'verifying' && stage === 'working' && !task.reviewers?.length) return false
  return (
    isTerminalStatus(task.status) ||
    stage === 'waiting-human-review' ||
    signOffReason(task.contract, task.deliverable) !== null
  )
}

/**
 * 任务现在由谁经手（以投影为准）：建任务时的指派，或退回自动完成时重新指给的角色。
 * 合同本身不变，读"指给谁"一律用它，不读 `contract.assignee`。
 */
export function taskAssignee(task: Pick<TaskView, 'contract' | 'assignee'>): string | null {
  return task.assignee === undefined ? (task.contract.assignee ?? null) : task.assignee
}

/** 退回自动完成的任务时没有指给任何人的原因。 */
export const RETURN_UNASSIGNED_REASONS = ['self', 'role_gone', 'role_unfit'] as const
export type ReturnUnassignedReason = (typeof RETURN_UNASSIGNED_REASONS)[number]
export const RETURN_UNASSIGNED_TEXT: Readonly<Record<ReturnUnassignedReason, string>> = {
  self: '上一版是你自己交的，没有指给任何角色：你可以自己接着做，也可以转给某个角色',
  role_gone: '上次交的角色已经不在，或者进不了这个项目，没有指给任何角色：请转给别的角色或自己接手',
  role_unfit: '上次交的角色现在不能做这张任务，没有指给任何角色：请转给别的角色或自己接手',
}

type StoredEvent = { seq: number; type: string; payload: unknown }

/**
 * 持有人没等到使用者回答就接着做的那几次提问、卡住（`task.unblocked` 带 `resumed`），从旧到新。
 * 只算使用者最近一次插手（退回、换手、重新排队）之后的，到 `end` 这条事件为止（不含）。
 */
export function blocksWithoutAnswer(
  events: readonly StoredEvent[],
  end = Number.POSITIVE_INFINITY,
): EventOf<'task.blocked'>[] {
  let out: EventOf<'task.blocked'>[] = []
  let last: EventOf<'task.blocked'> | null = null
  for (const e of events) {
    if (e.seq >= end) break
    if (e.type === 'task.blocked') last = e as EventOf<'task.blocked'>
    else if (
      e.type === 'task.returned' ||
      e.type === 'task.requeued' ||
      e.type === 'task.handed_off'
    ) {
      out = []
    } else if (
      e.type === 'task.unblocked' &&
      (e.payload as { resumed?: boolean }).resumed === true &&
      last !== null
    ) {
      out.push(last)
    }
  }
  return out
}

/** 其中 bot（角色）提的问：报卡住的、使用者自己领了自己问的不算。日报用。 */
export const questionsWithoutAnswer = (
  events: readonly StoredEvent[],
  end?: number,
): EventOf<'task.blocked'>[] =>
  blocksWithoutAnswer(events, end).filter(
    (e) => e.payload.reason === 'question' && e.actor !== USER_ACTOR,
  )

/** 没等到回答就接着做了的说法；命令行与网页的任务详情同一句。 */
export const resumedText = (actor: string): string =>
  actor === USER_ACTOR ? '你没有回答，自己接着做了' : '没等到你在 Raindown 回答就接着做了'
