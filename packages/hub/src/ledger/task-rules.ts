import { parseRoleActor, type TaskBasisKind, type TaskView } from '@raindown/core'

/** 建任务时的通用规则：全部是确定性代码，只依据账本。 */

/**
 * `role:` 幂等键前缀只用于角色建的任务（add-role-claims D9）：中枢把角色的键存成 `role:<标识>:<原键>`，
 * 按建任务的身份隔离。使用者本人用它开头一律拒绝，账本写入时另按事件作者核对。
 */
export const ROLE_IDEMPOTENCY_PREFIX = 'role:'
export const isReservedIdempotencyKey = (key: string) =>
  key.toLowerCase().startsWith(ROLE_IDEMPOTENCY_PREFIX)

/** 从哪里建的：`null` 是普通建单，其余是对话、别处交代、工作流。 */
export type TaskEntry = TaskBasisKind | null

/**
 * 建任务的幂等键落账时加的前缀（add-role-claims D9、add-task-sharing-rules D4）：先按写入者隔离（角色加
 * `role:<标识>:`），再按入口隔离（普通建单之外加 `role:@<入口>:`），同一个原键在各处互不命中。
 * 请求的原键不能以 `role:` 开头，角色标识里没有 `@`，所以拼出来的不会撞。各个入口都用它，账本也按它核对。
 */
export function taskKeyPrefix(actor: string, entry: TaskEntry): string {
  const role = parseRoleActor(actor)
  return `${role === null ? '' : `${ROLE_IDEMPOTENCY_PREFIX}${role}:`}${
    entry === null ? '' : `${ROLE_IDEMPOTENCY_PREFIX}@${entry}:`
  }`
}

const TERMINAL: ReadonlySet<TaskView['status']> = new Set(['done', 'failed', 'cancelled'])
export const isTerminal = (t: Pick<TaskView, 'status'>) => TERMINAL.has(t.status)
