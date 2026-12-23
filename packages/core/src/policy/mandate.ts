import { fail, ok, type Result } from '../result.ts'
import type { Role } from '../roles.ts'

/** 恢复已结束的任务前核对它的执行配置还在；读不到（已删除或内容有错）时传 null。 */
export function checkTaskMandateForResume(role: Pick<Role, 'name'> | null): Result<void> {
  return role
    ? ok(undefined)
    : fail('failure', 'role_missing', '任务执行配置已不存在，不能恢复任务')
}
