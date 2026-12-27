import type { TaskView } from '@raindown/core'

/** 建任务时的通用规则：全部是确定性代码，只依据账本。 */

/**
 * `role:` 幂等键前缀只用于角色建的任务（add-role-claims D9）：中枢把角色的键存成 `role:<标识>:<原键>`，
 * 按建任务的身份隔离。使用者本人用它开头一律拒绝，账本写入时另按事件作者核对。
 */
export const ROLE_IDEMPOTENCY_PREFIX = 'role:'
export const isReservedIdempotencyKey = (key: string) =>
  key.toLowerCase().startsWith(ROLE_IDEMPOTENCY_PREFIX)

const TERMINAL: ReadonlySet<TaskView['status']> = new Set(['done', 'failed', 'cancelled'])
export const isTerminal = (t: Pick<TaskView, 'status'>) => TERMINAL.has(t.status)
