import {
  isTerminalStatus,
  type LedgerEvent,
  type SubmissionOutcome,
  type TaskView,
  taskStage,
} from '@raindown/core'
import type { LedgerStore } from './store.ts'

/** 从当前账本事实派生阶段；只供读取与渲染使用，不写投影。 */
export type TaskStageReader = Pick<
  LedgerStore,
  'getTask' | 'taskEvents' | 'pendingSubmission' | 'submissionSettlement'
>

/**
 * 终态任务没有阶段，直接返回 null，不读任何事件；未结束的任务只读一次算阶段要看的事件，不带交稿的正文。
 * 任务列表、收件箱列表与 Telegram `/inbox` 共用。
 */
export function readTaskStage(
  ledger: Pick<LedgerStore, 'taskEvents' | 'pendingSubmission' | 'submissionSettlement'>,
  task: TaskView,
) {
  if (isTerminalStatus(task.status)) return null
  return stageFromEvents(task, ledger.taskEvents(task.id, 'stage'), stageEvidence(ledger, task))
}

/** 已完成的任务是不是自动完成的（没有经过使用者确认）；只在是时带上这一项。 */
export function autoAcceptedMark(
  ledger: Pick<LedgerStore, 'latestDecision'>,
  task: TaskView,
): { auto_accepted?: true } {
  return task.status === 'done' && ledger.latestDecision(task.id)?.state === 'auto_accepted'
    ? { auto_accepted: true }
    : {}
}

/** 等验收的这一份此刻该怎么走，和账本、交付服务用同一个判断；不在等验收的不查，为 null。 */
export function stageEvidence(
  ledger: Pick<LedgerStore, 'pendingSubmission' | 'submissionSettlement'>,
  task: TaskView,
): SubmissionOutcome | null {
  const sub = task.status === 'verifying' ? ledger.pendingSubmission(task.id) : null
  return sub && (ledger.submissionSettlement(task.id, sub.submission_id)?.outcome ?? null)
}

/** 已持有该任务全部事件（按 seq 升序）时直接派生，不再读账本。 */
export const stageFromEvents = (
  task: TaskView,
  events: readonly LedgerEvent[],
  outcome: SubmissionOutcome | null,
) => taskStage(task, { events, settling: outcome === 'review' || outcome === 'evidence' })

/** 还没核完规范的角色；没有在等复核的不写这一项。 */
export function reviewersMark(
  ledger: Pick<LedgerStore, 'taskObservation'>,
  task: TaskView,
): { reviewers?: string[] } {
  if (task.status !== 'verifying') return {}
  const reviewers = ledger.taskObservation(task.id)?.reviewers ?? []
  return reviewers.length > 0 ? { reviewers } : {}
}
