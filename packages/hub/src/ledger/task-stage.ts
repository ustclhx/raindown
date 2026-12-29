import {
  type EvidenceStatus,
  isTerminalStatus,
  type LedgerEvent,
  type TaskView,
  taskStage,
} from '@raindown/core'
import { actsOf, submittedVerdict } from '../delivery/approval.ts'
import type { LedgerStore } from './store.ts'

/** 从当前账本事实派生阶段；只供读取与渲染使用，不写投影。 */
export type TaskStageReader = Pick<LedgerStore, 'getTask' | 'taskEvents' | 'taskObservation'>

/**
 * 终态任务没有阶段，直接返回 null，不读任何事件；未结束的任务只读一次算阶段要看的事件，不带交稿的正文。
 *任务列表、收件箱列表与 Telegram `/inbox` 共用。
 */
export function readTaskStage(
  ledger: Pick<LedgerStore, 'taskEvents' | 'taskObservation'>,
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

/** 等验收的这一份还在等什么：中枢取证的状态，和还没核完规范的角色。 */
export interface StageEvidence {
  evidence: Pick<EvidenceStatus, 'outcome'> | null
  reviewers: string[]
}
/** 只有等验收的任务用得上（add-auto-accept D1），其余不查。 */
export function stageEvidence(
  ledger: Pick<LedgerStore, 'taskObservation'>,
  task: TaskView,
): StageEvidence | null {
  if (task.status !== 'verifying') return null
  return ledger.taskObservation(task.id)
}

/** 已持有该任务全部事件（按 seq 升序）时直接派生，不再读账本。 */
export function stageFromEvents(
  task: TaskView,
  events: readonly LedgerEvent[],
  waiting: StageEvidence | null,
) {
  // 交的时候写的重要的事对下来怎样：都点过头的不再等使用者看，有对不上的要看。
  const acts = task.status === 'verifying' ? actsOf(submittedVerdict(events)) : undefined
  return taskStage(task, {
    events,
    evidence: waiting?.evidence ?? null,
    acts,
    reviewing: (waiting?.reviewers.length ?? 0) > 0,
  })
}
