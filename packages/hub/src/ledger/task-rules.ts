import {
  type ManagedContract,
  REVIEW_EXECUTOR,
  type RoleForKind,
  reviewerRoleProblem,
  type TaskView,
} from '@raindown/core'
import type { LedgerStore } from './store.ts'

/** 建任务时的通用规则：全部是确定性代码，只依据账本与执行配置。 */

/** 中枢内部身份。 */
export const HUB_ACTOR = 'hub'

/**
 * `role:` 幂等键前缀只用于角色建的任务（add-role-claims D9）：中枢把角色的键存成 `role:<标识>:<原键>`，
 * 按建任务的身份隔离。使用者本人与托管入口用它开头一律拒绝，账本写入时另按事件作者核对。
 */
export const ROLE_IDEMPOTENCY_PREFIX = 'role:'
export const isReservedIdempotencyKey = (key: string) =>
  key.toLowerCase().startsWith(ROLE_IDEMPOTENCY_PREFIX)

/** 有效类别的判定定义在 core，中枢与节点共用。 */
export { type RoleForKind, taskKind } from '@raindown/core'

const TERMINAL: ReadonlySet<TaskView['status']> = new Set(['done', 'failed', 'cancelled'])
export const isTerminal = (t: Pick<TaskView, 'status'>) => TERMINAL.has(t.status)

/** 使用者与中枢以外的身份建子任务时，从 `parent` 往上数的任务链（含 `parent`）最多几张。 */
export const MAX_PARENT_CHAIN = 8

/** 从 `parent` 往上数的任务链是否超过上限。遇到环或缺失的祖先时停止。 */
export function parentChainTooLong(
  ledger: Pick<LedgerStore, 'getTask'>,
  parent: TaskView,
): boolean {
  const seen = new Set<string>()
  let cur: TaskView | null = parent
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id)
    if (seen.size > MAX_PARENT_CHAIN) return true
    cur = cur.contract.parent === undefined ? null : ledger.getTask(cur.contract.parent)
  }
  return false
}

/**
 * 是不是审查任务（目标由中枢模板重写）：合同带 `inputs.review`，且执行配置是只读审查配置。
 * 执行配置不满足时节点在启动前以 `review_role_not_read` 结束，见 claude-sdk 执行器。
 */
export const isReviewTask = (
  contract: Pick<ManagedContract, 'inputs' | 'executor'>,
  role: RoleForKind | null,
) =>
  contract.executor === REVIEW_EXECUTOR &&
  contract.inputs?.review !== undefined &&
  role?.executor !== undefined &&
  reviewerRoleProblem({ ...role, executor: role.executor }) === undefined
