import { type BasisRules, basisRules } from './basis.ts'
import type { TaskView } from './task.ts'

/** 这张任务按它的来源照什么规矩（add-task-sharing-rules D2）。中枢、网页和命令行要看规矩的地方都从这里取。 */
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
