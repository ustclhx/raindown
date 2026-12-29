import { type BasisRules, basisRules, fail, type Result, type TaskView } from '@raindown/core'

/** 这张任务按它的来源照什么规矩（add-task-sharing-rules D2）。中枢里要看规矩的地方都从这里取。 */
export const rulesOf = (task: Pick<TaskView, 'basis'>): BasisRules =>
  basisRules(task.basis?.kind ?? null)

/** 只能由指给的那个角色做的（规范复核）：使用者领、转、重试时回这一句；别的任务为 null。 */
export const fixedRoleOnly = (
  task: Pick<TaskView, 'basis' | 'contract'>,
  nameOf: (role: string) => string = (role) => role,
): string | null =>
  rulesOf(task).fixed_role
    ? `这张任务只能由 ${nameOf(task.contract.assignee ?? '')} 核；你可以取消它，或直接处理原任务`
    : null

/**
 * 工作流里的任务只在运行页处理：使用者直接领、取消、重试、转给、接管、放回、签收、退回和平台签收，
 * 九个入口写账本之前都先问这里（`test/run-page-guard.test.ts` 检查）。归任务页管的返回 null。
 */
export function runPageOnly(task: Pick<TaskView, 'basis'>): Result<never> | null {
  if (rulesOf(task).managed_by !== 'run') return null
  const run = task.basis !== undefined && 'run_id' in task.basis ? task.basis.run_id : null
  return fail(
    'failure',
    'use_run_page',
    `这张任务是工作流里的一步，这里不能处理，要到那次运行${run === null ? '' : `（${run}）`}的页面去`,
    run === null ? undefined : { run_id: run },
  )
}
