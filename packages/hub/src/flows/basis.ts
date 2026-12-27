import type { TaskBasis, TaskView } from '@raindown/core'

/** 工作流的任务是哪次运行的哪一步；不是工作流的为 null。收发格式、推进、收件箱、通知要认它时都从这里取。 */
export const flowBasisOf = (
  task: Pick<TaskView, 'basis'> | null,
): Extract<TaskBasis, { kind: 'flow' }> | null => (task?.basis?.kind === 'flow' ? task.basis : null)
