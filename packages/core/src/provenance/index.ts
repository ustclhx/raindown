/**
 * 来源标记与外部内容的出口（add-observations-and-triage D12，★ 与下一个变更共用）。
 * 清洗、切片、包裹、推导与出口函数都在这里；中枢写事件时推导，返回文字时过出口。
 */

export * from './derive.ts'
export * from './exit.ts'
export * from './fence.ts'
export * from './sanitize.ts'
export * from './types.ts'
export * from './views.ts'
