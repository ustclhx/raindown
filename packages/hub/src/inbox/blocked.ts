import {
  type EventOf,
  isIsolationUnavailable,
  RETRYABLE_BLOCKED_REASONS,
  type TaskKind,
} from '@raindown/core'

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

/** 因为没有能限制读写范围的电脑而没开始：原文是给排查看的，提醒里换成人话（原文在任务页排查用的一节）。 */
export function blockedMessage(message: string): string {
  if (!isIsolationUnavailable(message)) return message
  return message.includes('无法确认执行配置')
    ? '这张任务用的执行配置找不到，或者写得有问题，所以没有开始。请在电脑上运行 raindown doctor 看哪里要改，改好后再重试。'
    : '这张任务要求限制工具能读写哪些文件，但现在没有做得到的电脑，所以没有开始。请在电脑上运行 raindown doctor 看缺什么，处理好后再重试。'
}

/**
 * 是不是从终端里的输出推断出来的（没写依据的旧记录也按推断）。崩溃、没进展、掉线、文件夹不见了是
 * 节点确实看到的事，有结构化问题的、中枢判定没有开始的也是确定的，都不算推断。
 * Codex 终端也可能停在没有请求编号的文件夹信任提示上。工具接口直接报来的授权没有这层推断。
 */
export function isGuessed(p: BlockedPayload, executor?: string): boolean {
  if (p.basis === 'reported' || isIsolationUnavailable(p.message)) return false
  if (p.reason === 'question') return p.question === undefined
  if (p.reason === 'awaiting_approval') {
    return (
      executor === 'codex-orca' ||
      p.request_id !== undefined ||
      p.approval_fingerprint !== undefined
    )
  }
  return p.reason === 'other'
}

export const GUESSED_TEXT = '（这是根据它最后的输出判断的，不一定准。）'
/** 后面跟着提示时说明的上限：加上提示仍在 Telegram 单条正文上限（1500）以内。 */
const NOTED_MESSAGE_MAX = 1200
const RETRY_TEXT = '回复它，或者到任务页重试，它才会接着做。'
const retryable: readonly string[] = RETRYABLE_BLOCKED_REASONS

/**
 * 各展示渠道共用上报字段，避免再从终端片段提取问题或选项。
 * 交付任务（D7）的来源写"领取人上报"，卡住时列出缺什么、试过什么；不引用执行配置、执行器或节点。
 * 托管任务只在"不一定准"时说明是推断的；能重试的写明不处理就不会接着做。
 */
export function blockedText(
  payload: BlockedPayload,
  kind: TaskKind = 'managed',
  executor?: string,
): string {
  const question = payload.reason === 'question' ? payload.question : undefined
  const source = kind === 'delivery' ? ['来源：领取人上报'] : []
  if (question) {
    return [
      ...source,
      question.text,
      ...question.options.map(
        (option) =>
          `${option.label}${option.label === question.recommended ? '（推荐）' : ''}：${option.description}`,
      ),
    ].join('\n')
  }
  if (kind === 'delivery') {
    // 顺序是来源、缺什么、试过什么、概述：前三项各有上限，概述排最后，被截也不影响前三项。
    return [
      ...source,
      ...(payload.missing ? [`缺什么：${clipChars(payload.missing, BLOCKED_ITEM_MAX)}`] : []),
      ...(payload.tried ? [`试过什么：${clipChars(payload.tried, BLOCKED_ITEM_MAX)}`] : []),
      payload.message,
    ].join('\n')
  }
  const notes = [
    ...(isGuessed(payload, executor) ? [GUESSED_TEXT] : []),
    // 还占着电脑的不能重试；没有开始的那种，说明里已经写了先改好再重试，回复它没有用。
    ...(!payload.lease_held &&
    retryable.includes(payload.reason) &&
    !isIsolationUnavailable(payload.message)
      ? [RETRY_TEXT]
      : []),
  ]
  const message = blockedMessage(payload.message)
  // 后面还有要让使用者看到的话时，说明先截短，免得推送截断时把它们挤掉。
  return [notes.length > 0 ? clipChars(message, NOTED_MESSAGE_MAX) : message, ...notes].join('\n')
}
