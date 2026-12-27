import type { z } from 'zod'

/**
 * 工作流运行的事件（add-flows）。载荷和作用域都登记在这里，`events.ts` 已经接好，加事件不用再改它。
 * 都带项目、不带任务编号，信封和重放按严格的写法。现在还没有事件。
 */
export const FLOW_EVENT_PAYLOADS = {} as const satisfies Record<`flow.${string}`, z.ZodType>
export type FlowEventType = keyof typeof FLOW_EVENT_PAYLOADS

export const FLOW_EVENT_SCOPES: Readonly<Record<FlowEventType, 'workspace'>> = {}

export const isFlowEventType = (type: string): type is FlowEventType =>
  Object.hasOwn(FLOW_EVENT_PAYLOADS, type)
