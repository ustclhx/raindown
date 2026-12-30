import {
  BRIEF_READ_FIRST_BYTES,
  briefExtraLeft,
  fail,
  leastBriefApproval,
  ok,
  type Result,
} from '@raindown/core'

/** 替使用者建的任务，要求放不放得进它的任务说明：留着一件写到最长的点头。放不下的写还能写多少字节。 */
export function goalRoom(task: {
  id: string
  workspace: string
  contract: { goal: string; context?: string[] | undefined }
  readonly: boolean
  title_note?: string | null
  /** 按做法开的，做法一节最长的样子；没有为 null。 */
  playbook?: string[] | null
}): Result<null> {
  const left = (goal: string) =>
    briefExtraLeft(
      { ...task, contract: { ...task.contract, goal } },
      {
        ...(task.readonly ? {} : { approval: leastBriefApproval([]) }),
        ...(task.playbook ? { playbook: task.playbook } : {}),
      },
    ) - BRIEF_READ_FIRST_BYTES
  return left(task.contract.goal) >= 0
    ? ok(null)
    : fail('failure', 'task_too_long', '太长了，任务说明里放不下', {
        bytes_left: Math.max(0, left('')),
      })
}
