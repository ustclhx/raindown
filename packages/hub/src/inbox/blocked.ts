import type { EventOf, TaskKind } from '@raindown/core'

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
  if (!question) {
    return [
      `来源：${basis}`,
      payload.message,
      ...(kind === 'delivery' && payload.missing ? [`缺什么：${payload.missing}`] : []),
      ...(kind === 'delivery' && payload.tried ? [`试过什么：${payload.tried}`] : []),
    ].join('\n')
  }
  return [
    `来源：${basis}`,
    question.text,
    ...question.options.map(
      (option) =>
        `${option.label}${option.label === question.recommended ? '（推荐）' : ''}：${option.description}`,
    ),
  ].join('\n')
}
