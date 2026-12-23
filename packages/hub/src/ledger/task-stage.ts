import {
  type EvidenceStatus,
  hasActivePrSubscription,
  isTerminalStatus,
  type LedgerEvent,
  type TaskView,
  taskStage,
} from '@raindown/core'
import type { LedgerStore } from './store.ts'

/** 从当前账本事实派生阶段；只供读取与渲染使用，不写投影。 */
export type TaskStageReader = Pick<LedgerStore, 'getTask' | 'taskEvents' | 'taskObservation'>

/**
 * 终态任务没有阶段，直接返回 null，不读任何事件；未结束的任务只读一次该任务的事件，
 * 在同一份事件上计算阶段。任务列表、收件箱列表与 Telegram `/inbox` 共用。
 */
export function readTaskStage(
  ledger: Pick<LedgerStore, 'taskEvents' | 'taskObservation'>,
  task: TaskView,
) {
  if (isTerminalStatus(task.status)) return null
  return stageFromEvents(task, ledger.taskEvents(task.id), stageEvidence(ledger, task))
}

/** 已完成的交付任务是不是自动完成的（没有经过使用者确认）；只在是时带上这一项。 */
export function autoAcceptedMark(
  ledger: Pick<LedgerStore, 'taskSubmissions'>,
  task: TaskView,
): { auto_accepted?: true } {
  return task.contract.kind === 'delivery' &&
    task.status === 'done' &&
    ledger.taskSubmissions(task.id).at(-1)?.state === 'auto_accepted'
    ? { auto_accepted: true }
    : {}
}

/** 阶段要看的取证状态：只有等验收的交付任务用得上（add-auto-accept D1），其余不查。 */
export function stageEvidence(
  ledger: Pick<LedgerStore, 'taskObservation'>,
  task: TaskView,
): Pick<EvidenceStatus, 'outcome'> | null {
  if (task.contract.kind !== 'delivery' || task.status !== 'verifying') return null
  return ledger.taskObservation(task.id)?.evidence ?? null
}

/**
 * 已持有该任务全部事件（按 seq 升序）时直接派生，不再读账本。
 * "有活跃订阅"由同一份事件中的 pr.subscribed / pr.unsubscribed 折叠得到（harness-neutral 8.1）。
 */
export function stageFromEvents(
  task: TaskView,
  events: readonly LedgerEvent[],
  evidence: Pick<EvidenceStatus, 'outcome'> | null,
) {
  return taskStage(task, {
    events,
    hasActiveSubscription: hasActivePrSubscription(events),
    evidence,
  })
}
