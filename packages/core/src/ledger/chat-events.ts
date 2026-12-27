import type { z } from 'zod'

/**
 * 对话的事件（add-conversation）。载荷和作用域都登记在这里，`events.ts` 已经接好，加事件不用再改它。
 * 都带项目、不带任务编号，信封和重放按严格的写法。现在还没有事件。
 */
export const CHAT_EVENT_PAYLOADS = {} as const satisfies Record<`chat.${string}`, z.ZodType>
export type ChatEventType = keyof typeof CHAT_EVENT_PAYLOADS

export const CHAT_EVENT_SCOPES: Readonly<Record<ChatEventType, 'workspace'>> = {}

export const isChatEventType = (type: string): type is ChatEventType =>
  Object.hasOwn(CHAT_EVENT_PAYLOADS, type)
