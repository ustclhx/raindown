import type { EventOf, TaskBasis, TaskView } from '@raindown/core'
import type { LedgerStore } from '../ledger/store.ts'

/** 工作流的任务是哪次运行的哪一步；不是工作流的为 null。收发格式、推进、收件箱、通知要认它时都从这里取。 */
export const flowBasisOf = (
  task: Pick<TaskView, 'basis'> | null,
): Extract<TaskBasis, { kind: 'flow' }> | null => (task?.basis?.kind === 'flow' ? task.basis : null)

/** 总入口开的和自己开始的，总入口读得到、也为它们被叫；本人开的、升级前的不算。 */
export function sharedRun(
  ledger: Pick<LedgerStore, 'eventsAfter'>,
  run: { legacy: boolean; started_seq: number },
): boolean {
  if (run.legacy) return false
  const { payload } = ledger.eventsAfter(run.started_seq - 1, {}, 1)[0] as EventOf<'flow.started'>
  return 'by' in payload && payload.by.kind !== 'user'
}
