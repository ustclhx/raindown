import type { EventOf } from '@raindown/core'

/**
 * 交付卡住说明里"缺什么""试过什么"各自的上限，按 UTF-16 长度计（与渠道截断同一种计量），省略提示含在内。
 * 来源行、两个标签、两项上限与换行的总长不大于：收件箱条目正文上限、Telegram 单条正文上限，以及
 * 默认提前发送条数（5 条）的合并推送里每条分到的长度（2400 / 5 = 480），由 `test/delivery-decide.test.ts`
 * 的守卫测试核对。所以收件箱条目、单条推送和不超过 5 条的合并推送里三项都完整可见；
 * 更大的合并推送每条只显示开头，完整内容看收件箱条目或任务详情。
 */
export const BLOCKED_ITEM_MAX = 180

const OMITTED = '…（已省略，完整内容见任务详情）'

/** 按 UTF-16 长度截短到 `max`（含省略提示），截断落在完整字符上，不切开代理对。 */
export function clipChars(text: string, max: number): string {
  if (text.length <= max) return text
  const budget = max - OMITTED.length
  let out = ''
  for (const ch of text) {
    if (out.length + ch.length > budget) break
    out += ch
  }
  return `${out}${OMITTED}`
}

type BlockedPayload = EventOf<'task.blocked'>['payload']

/**
 * 各展示渠道共用的卡住说明：提问写问题与选项，其余列出缺什么、试过什么。
 */
export function blockedText(payload: BlockedPayload): string {
  const question = payload.reason === 'question' ? payload.question : undefined
  if (question) {
    return [
      question.text,
      ...question.options.map(
        (option) =>
          `${option.label}${option.label === question.recommended ? '（推荐）' : ''}：${option.description}`,
      ),
    ].join('\n')
  }
  // 顺序是缺什么、试过什么、概述：前两项各有上限，概述排最后，被截也不影响前两项。
  return [
    ...(payload.missing ? [`缺什么：${clipChars(payload.missing, BLOCKED_ITEM_MAX)}`] : []),
    ...(payload.tried ? [`试过什么：${clipChars(payload.tried, BLOCKED_ITEM_MAX)}`] : []),
    payload.message,
  ].join('\n')
}
