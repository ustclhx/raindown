import type { EventOf, TaskKind } from '@raindown/core'

/**
 * 交付卡住说明里"缺什么""试过什么"各自的上限（码点）。两项加上来源行与标签的总长要小于最短的渠道上限：
 * 收件箱条目正文 `INBOX_BODY_MAX`（4000）、Telegram 单条正文（1500）、合并推送（2400），
 * 由 `test/delivery-decide.test.ts` 的守卫测试核对。超出时截短并标明已省略，完整内容在任务详情。
 */
export const BLOCKED_ITEM_MAX = 400

const OMITTED = '…（已省略，完整内容见任务详情）'

/** 按码点截短到 `max`（含省略标记）。 */
export function clipChars(text: string, max: number): string {
  const chars = [...text]
  if (chars.length <= max) return text
  return `${chars.slice(0, max - [...OMITTED].length).join('')}${OMITTED}`
}

/**
 * 各展示渠道共用上报字段，避免再从终端片段提取问题或选项。
 * 交付任务（D7）的来源写"领取人上报"，卡住时列出缺什么、试过什么；不引用角色、执行器或节点。
 */
export function blockedText(
  payload: EventOf<'task.blocked'>['payload'],
  kind: TaskKind = 'managed',
): string {
  const basis =
    kind === 'delivery' ? '领取人上报' : payload.basis === 'reported' ? 'worker 上报' : '从终端推断'
  const question = payload.reason === 'question' ? payload.question : undefined
  if (!question && kind === 'delivery') {
    // 顺序是来源、缺什么、试过什么、概述：前三项各有上限，概述排最后，被截也不影响前三项。
    return [
      `来源：${basis}`,
      ...(payload.missing ? [`缺什么：${clipChars(payload.missing, BLOCKED_ITEM_MAX)}`] : []),
      ...(payload.tried ? [`试过什么：${clipChars(payload.tried, BLOCKED_ITEM_MAX)}`] : []),
      payload.message,
    ].join('\n')
  }
  if (!question) return [`来源：${basis}`, payload.message].join('\n')
  return [
    `来源：${basis}`,
    question.text,
    ...question.options.map(
      (option) =>
        `${option.label}${option.label === question.recommended ? '（推荐）' : ''}：${option.description}`,
    ),
  ].join('\n')
}
