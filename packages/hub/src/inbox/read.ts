import type { InboxItemData, InboxItemView } from '@raindown/core'
import type { LedgerStore } from '../ledger/store.ts'
import { readTaskStage, type TaskStageReader } from '../ledger/task-stage.ts'
import { hiddenFromUnbound, mentionsHidden } from '../ledger/unbound.ts'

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

type UnboundLedger = Pick<LedgerStore, 'roleTaskLookup' | 'listInboxItems'>

/**
 * 没有绑定角色的会话看到的条目（add-task-sharing-rules D4）：说的是它看不到的任务，为 null。
 * 日报条目汇总很多任务，只去掉提到这种任务的那几行：编号对得上的，或列的是这种任务提醒的标题的。
 */
export function unboundInboxItem<T extends InboxItemView>(
  ledger: UnboundLedger,
  item: T,
): T | null {
  if (item.source === 'flow') return null
  if (item.task_id !== null && hiddenFromUnbound(ledger, item.task_id)) return null
  if (item.source !== 'digest') {
    return mentionsHidden(ledger, [item.title, item.body, item.source_ref]) ? null : item
  }
  const titles = ledger.listInboxItems({ limit: -1 }).flatMap((i) =>
    // 工作流的条目不带任务编号，整种都不给它看。
    i.source === 'flow' || (i.task_id !== null && hiddenFromUnbound(ledger, i.task_id))
      ? [i.title]
      : [],
  )
  const hidden = (line: string) => {
    if (mentionsHidden(ledger, line)) return true
    if (!line.startsWith('- ')) return false
    const row = line.slice(2)
    // 正文太长时标题会截短，截短的按开头比。
    return titles.some((t) => t === row || (row.endsWith('…') && t.startsWith(row.slice(0, -1))))
  }
  const lines = item.body.split('\n')
  const kept = lines.filter((line) => !hidden(line))
  return kept.length === lines.length ? item : { ...item, body: kept.join('\n') }
}
