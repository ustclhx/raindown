import { fail, type Result, rulesOf, type TaskView } from '@raindown/core'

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
    `这张任务是一次运行里的一步，这里不能处理，要到那次运行${run === null ? '' : `（${run}）`}的页面去`,
    run === null ? undefined : { run_id: run },
  )
}
