import type { LedgerEventDraft, Result, SqlValue } from '@raindown/core'

/**
 * 对话的账本核对（add-conversation），`store.ts` 已经接好。写入与重放共用：只看此前的事实和事件自己的时间，
 * 不读文件、当前配置和时钟；`bound` 是序号上界，按事件表核对时只看它之前的。现在还没有要核的。
 */
export interface ChatChecks {
  structure(draft: LedgerEventDraft, ts: string, bound: number): Result<never> | null
}

export function createChatChecks(_q: {
  get: <T>(sql: string, ...params: SqlValue[]) => T | undefined
  all: <T>(sql: string, ...params: SqlValue[]) => T[]
}): ChatChecks {
  return { structure: () => null }
}
