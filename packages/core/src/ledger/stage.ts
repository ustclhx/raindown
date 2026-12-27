import { z } from 'zod'
import { signOffReason } from './auto-accept.ts'
import type { LedgerEvent } from './events.ts'
import type { EvidenceStatus } from './observation-events.ts'
import { isTerminalStatus, type TaskView } from './task.ts'

export const taskStageSchema = z.enum([
  // 等使用者换手或取消：角色的领取到期（add-role-claims D10），或通知后没人来领（add-bot-access D13）。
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

/**
 * 待领的交付任务这一轮是否已记下没人来领（add-bot-access D13）：最近一次入队之后有 `task.pickup_overdue`。
 * 与投影 `tasks.pickup_overdue_seq` 一致：那一列在离开待领或再次入队时清空，而待领的任务回到待领只能经过入队。
 * `events` 是这张任务的事件，按序号升序。
 */
export function pickupOverdueInRound(task: TaskView, events: readonly LedgerEvent[]): boolean {
  if (task.status !== 'queued') return false
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i] as LedgerEvent
    if (event.task_id !== task.id) continue
    if (event.type === 'task.pickup_overdue') return true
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

/**
 * 阶段的补充说明：目前只有待领且没人来领时有（"等你安排"之外的阶段、领取到期都没有），其余为 null。
 * 待领的任务处于"等你安排"只可能是没人来领，所以按状态和阶段即可判断，不需要事件。
 */
export function taskStageNote(
  task: Pick<TaskView, 'status'>,
  stage: TaskStage | null | undefined,
): string | null {
  return stage === 'waiting-human-reassign' && task.status === 'queued'
    ? PICKUP_OVERDUE_STAGE_NOTE
    : null
}

/**
 * 交付任务的阶段（D11；add-role-claims D10；add-bot-access D17）：
 * 1. 领取到期（`blocked(claim_expired)`）是"等你安排"，放在第一条：到期前有没回答的提问也是它；
 * 2. 提问与其他卡住都由使用者解开，一律算等人回答；
 * 3. 待领且这一轮记下了没人来领，也是"等你安排"（说明写"通知后没人来领"）；其余待领是"待领"；
 * 4. 等验收一律等使用者，除非这张任务没要求亲自看、只在等中枢查完（`evidence` 是当前取证状态）。
 */
function deliveryStage(
  task: TaskView,
  events: readonly LedgerEvent[],
  evidence: Pick<EvidenceStatus, 'outcome'> | null,
): TaskStage {
  if (task.status === 'blocked' && task.blocked?.reason === 'claim_expired') {
    return 'waiting-human-reassign'
  }
  if (task.status === 'blocked') return 'waiting-human-answer'
  if (task.status === 'queued') {
    return pickupOverdueInRound(task, events) ? 'waiting-human-reassign' : 'unclaimed'
  }
  if (task.status === 'verifying') {
    // 等验收的结果单已过当场检查；没要求亲自看、只差中枢查完的不找使用者（add-auto-accept D1）。
    const onlyEvidence =
      signOffReason(task.contract, task.deliverable) === null && evidence?.outcome === 'pending'
    return onlyEvidence ? 'working' : 'waiting-human-review'
  }
  return 'working'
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
  } = {},
): TaskStage | null {
  if (isTerminalStatus(task.status)) return null
  const events = (options.events ?? [])
    .filter((event) => event.task_id === task.id)
    .sort((a, b) => a.seq - b.seq)
  return deliveryStage(task, events, options.evidence ?? null)
}
