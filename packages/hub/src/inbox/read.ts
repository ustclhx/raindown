import type { InboxItemData, InboxItemView } from '@raindown/core'
import { readTaskStage, type TaskStageReader } from '../ledger/task-stage.ts'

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
