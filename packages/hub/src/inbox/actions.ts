import {
  fail,
  type InboxActRequest,
  type InboxItemData,
  inboxItemRef,
  ok,
  type Result,
  SUPERVISOR_ACTOR,
} from '@raindown/core'
import type { LedgerStore } from '../ledger/store.ts'
import type { TaskService } from '../ledger/tasks.ts'
import { ownerOnlyInboxItem } from './reactor.ts'
import { readInboxItem } from './read.ts'

export interface InboxActionDeps {
  ledger: LedgerStore
  tasks: TaskService
  home: string
}

/** 统一的条目操作入口，HTTP 与中枢内渠道共用；身份由调用方的认证边界提供。 */
export async function actOnInbox(
  deps: InboxActionDeps,
  id: string,
  input: InboxActRequest,
  actor: string,
  /** 唤醒绑定 token 认定的调用方（D6）：只能作用于绑定的 workspace。 */
  binding?: { workspace: string },
): Promise<Result<{ item: InboxItemData }>> {
  const { ledger, tasks } = deps
  if (actor !== 'user' && input.action !== 'dismiss') {
    return fail('failure', 'user_only', '只有用户本人可以处理收件箱条目')
  }
  if (!inboxItemRef.safeParse(id).success) {
    return fail('usage', 'invalid_arguments', '条目 id 不合法')
  }
  const item = ledger.getInboxItem(id)
  // 成效条目只给本人（add-decision-outcomes D8）：别的身份按不存在处理。
  const owner = actor === 'user' && binding === undefined
  if (!item || (!owner && ownerOnlyInboxItem(item))) {
    return fail('failure', 'not_found', '收件箱条目不存在')
  }
  if (binding && item.workspace !== binding.workspace) {
    return fail('failure', 'workspace_mismatch', '本次唤醒不能处理其他 workspace 的条目')
  }
  if (actor !== 'user' && item.created_by !== actor) {
    return fail('failure', 'user_only', '只能忽略自己发起的条目')
  }
  if (item.state === 'closed') return fail('failure', 'item_closed', '收件箱条目已关闭')
  const { action, text } = input
  const via = input.via ?? 'cli'
  if (action === 'dismiss') {
    // supervisor 的回复已写入、正在送达（D15）：此时忽略条目会让用户以为卡住被丢下了，拒绝并说明。
    const pending =
      item.source === 'task' && item.task_id !== null ? ledger.pendingReply(item.task_id) : null
    if (pending && pending.by === SUPERVISOR_ACTOR) {
      return fail(
        'failure',
        'reply_pending',
        'supervisor 的回复正在送达，任务恢复后条目会自动关闭；如需改变决定，请等送达后再处理',
        { reply_id: pending.id },
      )
    }
    // D15：用户忽略仍委托给 supervisor 的卡住条目即结束委托（同一次追加写 user_dismissed，之后不再推送）。
    const delegation =
      actor === 'user' && item.source === 'task' && item.task_id !== null
        ? ledger.activeDelegation(item.task_id)
        : null
    const result = ledger.appendMany(
      [
        ...(delegation &&
        item.task_id &&
        item.workspace &&
        item.id === `blk.${delegation.block_seq}`
          ? [
              {
                type: 'task.reply_escalated' as const,
                task_id: item.task_id,
                workspace: item.workspace,
                payload: { reason: 'user_dismissed' as const, block_seq: delegation.block_seq },
              },
            ]
          : []),
        {
          type: 'inbox.item_closed',
          ...(item.task_id ? { task_id: item.task_id } : {}),
          ...(item.workspace ? { workspace: item.workspace } : {}),
          payload: { item_id: item.id, reason: 'dismissed', cause_actor: actor, via },
        },
      ],
      { actor },
    )
    if (!result.ok) return result
  } else {
    if (!item.actions.includes(action)) {
      return fail('failure', 'action_not_available', '条目不支持该操作', { action })
    }
    switch (item.source) {
      case 'task': {
        if (
          item.task_id === null ||
          (action !== 'approve' && action !== 'deny' && action !== 'reply')
        ) {
          return fail('failure', 'action_not_available', '条目未关联可回复的任务')
        }
        const result = tasks.replyTask(
          item.task_id,
          { kind: action === 'reply' ? 'text' : action, ...(text ? { text } : {}) },
          { actor, via },
        )
        if (!result.ok) return result
        break
      }
      default:
        return fail('failure', 'action_not_available', '条目不支持该操作', { action })
    }
  }
  return ok({ item: readInboxItem(ledger, ledger.getInboxItem(item.id) ?? item) })
}
