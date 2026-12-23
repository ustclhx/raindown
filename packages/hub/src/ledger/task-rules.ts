import {
  type ManagedContract,
  REVIEW_EXECUTOR,
  type RoleForKind,
  reviewerRoleProblem,
  type TaskView,
} from '@raindown/core'
import type { LedgerStore } from './store.ts'

/** 建任务时与主管无关的通用规则：全部是确定性代码，只依据账本与执行配置。 */

/** 中枢内部身份。 */
export const HUB_ACTOR = 'hub'

/** `supervisor:` 幂等键前缀只保留给 hub（D3，不区分大小写）。 */
export const RESERVED_IDEMPOTENCY_PREFIX = 'supervisor:'
/**
 * `task-proposal:` 幂等键前缀只供中枢接受任务提案时使用（D11）：接受以 user 身份建任务，
 * 由中枢内部调用方显式放行（`CreateTaskOptions.proposalKey`）；任何身份经 HTTP / MCP 使用都被拒绝，
 * 防止抢先注册同名任务让接受命中别人的任务。
 */
export const TASK_PROPOSAL_IDEMPOTENCY_PREFIX = 'task-proposal:'
/**
 * `merge:` 幂等键前缀只保留给 hub（D10）：merger 任务的幂等键为 `merge:<审查任务 id>`，同一次审查最多建一个
 * merger。其他身份使用即拒绝，防止抢先注册同名任务让中枢的批准命中别人的任务。
 */
export const MERGE_IDEMPOTENCY_PREFIX = 'merge:'
/**
 * `role:` 幂等键前缀只用于角色建的任务（add-role-claims D9）：中枢把角色的键存成 `role:<标识>:<原键>`，
 * 按建任务的身份隔离。使用者本人与托管入口用它开头一律拒绝，账本写入时另按事件作者核对。
 */
export const ROLE_IDEMPOTENCY_PREFIX = 'role:'
const RESERVED_PREFIXES = [
  RESERVED_IDEMPOTENCY_PREFIX,
  TASK_PROPOSAL_IDEMPOTENCY_PREFIX,
  MERGE_IDEMPOTENCY_PREFIX,
  ROLE_IDEMPOTENCY_PREFIX,
]
export const isReservedIdempotencyKey = (key: string) =>
  RESERVED_PREFIXES.some((p) => key.toLowerCase().startsWith(p))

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
