import { clipText, type EventOf, INBOX_BODY_MAX, INBOX_TITLE_MAX } from '@raindown/core'
import { inboxItemCreated } from '../inbox/item.ts'
import type { EventInput, LedgerStore } from '../ledger/store.ts'

/**
 * 没有任务接手的合并请求评论（来源 `pr_comment`）写成给本人的收件箱条目。只用于名单内人类的评论，
 * 由调用方核对。条目编号由评论事件与任务确定，同一条评论对同一任务只有一条，按编号去重。
 */
export type PrCommentCause =
  /** 没有任务接收这条评论。 */
  | { kind: 'no_subscriber' }
  /** 任务已结束，没有因为这条评论恢复。 */
  | { kind: 'resume_rejected'; task_id: string; why: string }
  /** worker 认为不归它做，交了回来。 */
  | { kind: 'handback'; task_id: string; reason: string }

/** 任务说明的上限。 */
const REASON_MAX = 1000

const NEW_TASK =
  '想让 AI 处理，请在电脑的看板上点“新建任务”，写清要做的事。不用处理就点“收起提醒”。'

export const prCommentItemId = (prEventSeq: number, taskId?: string) =>
  `prc.${prEventSeq}${taskId ? `.${taskId}` : ''}`

function wording(cause: PrCommentCause, number: string) {
  switch (cause.kind) {
    case 'no_subscriber':
      return {
        title: `合并请求 #${number} 有新评论，没有任务接手`,
        why: '现在没有任务在跟进这个合并请求，所以交给你决定。',
      }
    case 'resume_rejected':
      return {
        title: `合并请求 #${number} 有新评论，原来的任务没有重新开始`,
        why: `任务 ${cause.task_id} 已经结束。${cause.why}`,
      }
    case 'handback':
      return {
        title: `合并请求 #${number} 的评论，任务认为不归它做`,
        why: `任务 ${cause.task_id} 看过这条评论，认为超出了它要做的事，没有照做。`,
      }
  }
}

export function prCommentItem(
  ledger: LedgerStore,
  event: EventOf<'pr.event'>,
  workspace: string,
  cause: PrCommentCause,
): EventInput {
  const p = event.payload
  const taskId = cause.kind === 'no_subscriber' ? undefined : cause.task_id
  const { title, why } = wording(cause, p.pr.split('/').at(-1) ?? '')
  const facts = [
    `${p.actor} 在 ${p.pr} 发了评论。`,
    `复制到浏览器查看和回复：${p.url}`,
    `为什么交给你：${why}`,
    `可以怎么做：${NEW_TASK}`,
    // 第一个空行后都是引用的文字，网页和 Telegram 分开显示。
    '',
    ...(cause.kind === 'handback'
      ? [`任务的说明：${clipText(cause.reason.replace(/\s+/g, ' ').trim(), REASON_MAX)}`]
      : []),
    '',
  ].join('\n')
  // 渠道从正文末尾截断：评论原文放最后，只占剩下的长度，前面的话不会被挤掉。
  const label = '评论内容：\n'
  const clippedLabel = '评论内容（太长，只放了开头，可用上面的地址查看全文）：\n'
  const room = INBOX_BODY_MAX - facts.length - clippedLabel.length
  const clipped = p.text.length > room || (p.chars ?? 0) > p.text.length
  return inboxItemCreated(ledger, {
    workspace,
    ...(taskId ? { task_id: taskId } : {}),
    payload: {
      item_id: prCommentItemId(event.seq, taskId),
      source: 'pr_comment',
      source_ref: taskId ?? String(event.seq),
      reason: 'pr_comment',
      title: clipText(`[${workspace}] ${title}`, INBOX_TITLE_MAX),
      body: `${facts}${clipped ? clippedLabel : label}${clipText(p.text, room)}`,
      actions: [],
      source_seq: event.seq,
    },
  })
}
