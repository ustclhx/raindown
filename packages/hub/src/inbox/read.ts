import type { InboxItemData, InboxItemView } from '@raindown/core'
import { readTaskStage, type TaskStageReader } from '../ledger/task-stage.ts'
import { itemHidden } from '../ledger/unbound.ts'

/** 旧知识提案只供查阅与忽略，账本仍保留当年的操作。 */
export function availableInboxActions(item: InboxItemView): InboxItemView {
  return item.source === 'proposal' && item.state === 'open' ? { ...item, actions: [] } : item
}

/** 条目持有任务引用，阶段在读取时取当前任务，避免保存创建时的旧阶段。 */
export function readInboxItem(ledger: TaskStageReader, stored: InboxItemView): InboxItemData {
  const item = availableInboxActions(stored)
  if (!item.task_id) return item
  const task = ledger.getTask(item.task_id)
  return { ...item, task_stage: task ? readTaskStage(ledger, task) : null }
}

/**
 * 没有绑定角色的会话看到的条目（add-task-sharing-rules D4）：说的是它看不到的任务，为 null。日报条目汇总很多任务，
 * 里面有一处是它看不到的，整份都不给（add-flows D11）。
 */
export const unboundInboxItem = <T extends InboxItemView>(
  ledger: Parameters<typeof itemHidden>[0],
  item: T,
): T | null => (itemHidden(ledger, item) ? null : item)
