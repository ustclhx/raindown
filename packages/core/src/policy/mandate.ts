import { fail, ok, type Result } from '../result.ts'
import type { Role } from '../roles.ts'

/** 恢复已结束的任务前核对它的执行配置还在；读不到（已删除或内容有错）时传 null。 */
export function checkTaskMandateForResume(role: Pick<Role, 'name'> | null): Result<void> {
  return role
    ? ok(undefined)
    : fail(
        'failure',
        'role_missing',
        '任务的执行配置没有了，或者文件写坏了，不能恢复任务；运行 raindown doctor 看是哪种',
      )
}
