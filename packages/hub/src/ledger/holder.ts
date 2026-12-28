import { type TaskView, taskAssignee } from '@raindown/core'

/**
 * 实际经手的人：正领着的；没人领着的看最后一次是谁领的（重新等人领的不算）；没人领过的看指给谁。换过手的，
 * 指派仍是原来那个，所以不能只看指派。看板、对话、任务页和总入口那一包都从这里算；一个都没有是 null。
 */
export const holderOf = (
  task: TaskView,
  lastClaimant: () => string | null | undefined,
): string | null => {
  const assignee = taskAssignee(task)
  return (
    task.claim?.claimant ??
    (task.status === 'queued' ? null : lastClaimant()) ??
    (assignee === null ? null : `role:${assignee}`)
  )
}
