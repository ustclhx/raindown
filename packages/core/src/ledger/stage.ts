import { z } from 'zod'
import { type SubmissionActs, signOffReason } from './auto-accept.ts'
import type { EventPayload, LedgerEvent } from './events.ts'
import { type EvidenceStatus, HUB_PROBE_CHECKER } from './observation-events.ts'
import { isTerminalStatus, type TaskView } from './task.ts'

export const taskStageSchema = z.enum([
  // 等使用者换手或取消：角色的领取到期（add-role-claims D10），或通知后没人来领（add-bot-access D13）、
  // 回答、退回、转给之后没来取（add-bot-connect D16）。
  'waiting-human-reassign',
  'waiting-human-answer',
  'waiting-human-review',
  'unclaimed',
  'working',
])
export type TaskStage = z.infer<typeof taskStageSchema>
/** 列表的阶段筛选：任一阶段，或 `waiting-human`（"等你"一列的全部阶段）。 */
export const taskStageFilter = z.enum([...taskStageSchema.options, 'waiting-human'])

export const TASK_STAGE_LABELS: Readonly<Record<TaskStage, string>> = {
  'waiting-human-reassign': '等你安排',
  'waiting-human-answer': '等人回答',
  'waiting-human-review': '等人审阅',
  unclaimed: '待领',
  working: '工作中',
}

/**
 * 看板的四列（add-delivery-tasks D11；add-role-claims D10）：等你（等人回答、审阅，等你安排）、待领、
 * 进行中、完成（done、failed、cancelled）。由阶段与状态派生，不另存。
 */
export const BOARD_COLUMNS = ['waiting_you', 'todo', 'doing', 'done'] as const
export type BoardColumn = (typeof BOARD_COLUMNS)[number]
export const boardColumnSchema = z.enum(BOARD_COLUMNS)

export const BOARD_COLUMN_LABELS: Readonly<Record<BoardColumn, string>> = {
  waiting_you: '等你',
  todo: '待领',
  doing: '进行中',
  done: '完成',
}

/** 等使用者处理的阶段（看板"等你"一列，列表的 `waiting-human` 筛选与置顶）。 */
export function isWaitingHumanStage(stage: TaskStage | null): boolean {
  return (
    stage === 'waiting-human-reassign' ||
    stage === 'waiting-human-answer' ||
    stage === 'waiting-human-review'
  )
}

/**
 * 看板分列（D11）：等人的阶段进「等你」，待领进「待领」，终态进「完成」，其余未结束的进「进行中」。
 */
export function boardColumn(task: TaskView, stage: TaskStage | null): BoardColumn {
  if (isTerminalStatus(task.status)) return 'done'
  if (isWaitingHumanStage(stage)) return 'waiting_you'
  if (stage === 'unclaimed') return 'todo'
  return 'doing'
}

/** 正在等持有的角色来取（add-bot-connect D12）：进行中而计时暂停着，只有这一种情形。 */
const awaitingPickup = (task: Pick<TaskView, 'status' | 'claim'>): boolean =>
  task.status === 'running' && task.claim != null && task.claim.paused_at !== null

/** 只看得到事件的类型和载荷（接口返回的事件也能传）。 */
type StageEvent = { type: string; payload: unknown }
const awaitsPickup = (event: StageEvent): boolean =>
  (event.payload as { await_pickup?: unknown }).await_pickup !== undefined

/**
 * 待领的交付任务这一轮是否已记下没人来领（add-bot-access D13）：最近一次入队之后有 `task.pickup_overdue`。
 * 与投影 `tasks.pickup_overdue_seq` 一致：那一列在离开待领或再次入队时清空，而待领的任务回到待领只能经过入队。
 * 等它来取的同样看这一轮：最近一次带 `await_pickup` 的事件之后有没有（add-bot-connect D16）。
 * `events` 是这张任务的事件，按序号升序。
 */
export function pickupOverdueInRound(task: TaskView, events: readonly LedgerEvent[]): boolean {
  const awaiting = awaitingPickup(task)
  if (task.status !== 'queued' && !awaiting) return false
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i] as LedgerEvent
    if (event.task_id !== task.id) continue
    if (event.type === 'task.pickup_overdue') return true
    if (awaiting) {
      if (awaitsPickup(event)) return false
      continue
    }
    // 入队事件（与 events.ts 的 isQueueEvent 相同；这里只引类型，避免 events → inbox → stage 的循环引用）。
    if (
      event.type === 'task.created' ||
      event.type === 'task.requeued' ||
      (event.type === 'task.handed_off' && event.payload.mode === 'release')
    ) {
      return false
    }
  }
  return false
}

/** 没人来领时"等你安排"的说明（add-bot-access D13）：与领取到期同一阶段，说明不同。 */
export const PICKUP_OVERDUE_STAGE_NOTE = '通知后没人来领'

/** 等它来取、还没提醒使用者时"工作中"的说明（add-bot-connect D16）。 */
export const AWAITING_PICKUP_STAGE_NOTE = '等它来取'

/** 建单时固定的规范由哪几个角色核；约定里有中枢取证的不算。 */
function reviewersIn(events: readonly StageEvent[]): string[] {
  const created = events.find((e) => e.type === 'task.created')?.payload as
    | Partial<EventPayload<'task.created'>>
    | undefined
  if (created?.deliverable?.spec.checks.some((c) => c.checker === HUB_PROBE_CHECKER)) return []
  const roles = (created?.knowledge?.norms ?? []).flatMap((n) =>
    n.check.kind === 'reviewer' ? [n.check.role] : [],
  )
  return [...new Set(roles)]
}

/** 没来取的说法，按这一轮是怎么来的（add-bot-connect D16）：阶段说明、任务页和收件箱标题共用。 */
export function awaitOverdueText(roundType: string | undefined): string {
  switch (roundType) {
    case 'task.unblocked':
      return '回答后没见它来取'
    case 'task.returned':
      return '退回后没见它来取'
    case 'task.handed_off':
      return '转给它后没见它来取'
    default:
      return '没见它来取'
  }
}

/** 等规范复核时"工作中"的说明（add-playbook-pages P7）：写在等哪几个角色。 */
export const reviewingStageNote = (reviewers: readonly string[]): string =>
  `在等 ${reviewers.join('、')} 核规范`

/**
 * 阶段的补充说明，没有为 null（领取到期、其余阶段都没有）：
 * - 等规范复核：在等哪几个角色。`reviewers` 是还没核完的；手上没有的（命令行）从 `events` 里建单时固定的规范取，
 *   这时另有取证在查的分不清是在等哪个，不写；
 * - 待领且"等你安排"只可能是没人来领，按状态和阶段即可判断；
 * - 等它来取（进行中而计时暂停着）：还没提醒时是"等它来取"，提醒之后按这一轮是回答、退回还是转给它来写。
 *   这一项要 `events`（这张任务的事件，按序号升序）；列表里没有事件，写"没见它来取"。
 */
export function taskStageNote(
  task: Pick<TaskView, 'status' | 'claim'>,
  stage: TaskStage | null | undefined,
  events: readonly StageEvent[] = [],
  reviewers: readonly string[] = reviewersIn(events),
): string | null {
  if (task.status === 'verifying')
    return stage === 'working' && reviewers.length > 0 ? reviewingStageNote(reviewers) : null
  if (awaitingPickup(task)) {
    if (stage === 'working') return AWAITING_PICKUP_STAGE_NOTE
    return stage === 'waiting-human-reassign'
      ? awaitOverdueText(events.findLast(awaitsPickup)?.type)
      : null
  }
  return stage === 'waiting-human-reassign' && task.status === 'queued'
    ? PICKUP_OVERDUE_STAGE_NOTE
    : null
}

/**
 * 交付任务的阶段（D11；add-role-claims D10；add-bot-access D17）：
 * 1. 领取到期（`blocked(claim_expired)`）是"等你安排"，放在第一条：到期前有没回答的提问也是它；
 * 2. 提问与其他卡住都由使用者解开，一律算等人回答；
 * 3. 待领且这一轮记下了没人来领，也是"等你安排"（说明写"通知后没人来领"）；其余待领是"待领"；
 * 4. 等它来取、已经提醒过使用者的，也是"等你安排"（说明按这一轮怎么来的写）；还没提醒的是"工作中"；
 * 5. 等验收一律等使用者，除非还有角色在核规范（`reviewing`），或这张任务没要求亲自看、只在等中枢查完
 *    （`evidence` 是当前取证状态）：这两种是"工作中"。
 */
function deliveryStage(
  task: TaskView,
  events: readonly LedgerEvent[],
  evidence: Pick<EvidenceStatus, 'outcome'> | null,
  acts: SubmissionActs | undefined,
  reviewing: boolean,
): TaskStage {
  if (task.status === 'blocked' && task.blocked?.reason === 'claim_expired') {
    return 'waiting-human-reassign'
  }
  if (task.status === 'blocked') return 'waiting-human-answer'
  if (task.status === 'queued') {
    return pickupOverdueInRound(task, events) ? 'waiting-human-reassign' : 'unclaimed'
  }
  if (task.status === 'verifying') {
    if (reviewing) return 'working'
    // 等验收的结果单已过当场检查；没要求亲自看、只差中枢查完的不找使用者（add-auto-accept D1）。
    const onlyEvidence =
      signOffReason(task.contract, task.deliverable, acts) === null &&
      evidence?.outcome === 'pending'
    return onlyEvidence ? 'working' : 'waiting-human-review'
  }
  return pickupOverdueInRound(task, events) ? 'waiting-human-reassign' : 'working'
}

/**
 * 由任务视图与完整账本派生阶段，不存储状态，也不读取时钟。
 */
export function taskStage(
  task: TaskView,
  options: {
    events?: readonly LedgerEvent[]
    /** 任务当前的取证状态（投影里的那一份）；没有中枢取证为 null。 */
    evidence?: Pick<EvidenceStatus, 'outcome'> | null
    /** 等验收的那一份里写的重要的事对下来怎样；没有不写。 */
    acts?: SubmissionActs | undefined
    /** 等验收的那一份还有没有角色在核规范。 */
    reviewing?: boolean
  } = {},
): TaskStage | null {
  if (isTerminalStatus(task.status)) return null
  const events = (options.events ?? [])
    .filter((event) => event.task_id === task.id)
    .sort((a, b) => a.seq - b.seq)
  return deliveryStage(
    task,
    events,
    options.evidence ?? null,
    options.acts,
    options.reviewing === true,
  )
}
