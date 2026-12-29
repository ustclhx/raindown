import {
  type EventOf,
  FLOW_RUN_ID_RE,
  type LedgerEvent,
  missedId,
  type WakeTrigger,
} from '@raindown/core'
import { entryRoleNow } from '../chat/entry.ts'
import { flowBasisOf } from '../flows/basis.ts'
import type { FlowRuntime } from '../flows/service.ts'
import type { LedgerStore } from '../ledger/store.ts'
import type { WakeState } from './state.ts'

/**
 * 运行的事叫总入口（add-playbook-flows F7）：第一次停下来等本人（轮到本人看稿也算）、走完或停掉、没开成，各叫一次；
 * 本人开的不叫。结束和没开成在账本里各只有一条，跟着那一条叫；停下可以有好几次，叫过没有记在状态文件里，按运行记，和是
 * 哪个总入口无关。当时没有总入口、它没登记通知的，也算过去了，以后不补。
 */
export type RunTrigger = Extract<WakeTrigger, { kind: 'run' }>

export interface EntryNotices {
  onEvent(event: LedgerEvent): void
  /** 引起这次通知的那个项目，总入口此刻还是它。 */
  current(role: string, trigger: RunTrigger): boolean
}

export function createEntryNotices(o: {
  ledger: Pick<LedgerStore, 'eventsAfter' | 'flowRun' | 'getTask'>
  flows: Pick<FlowRuntime, 'running' | 'inbox'>
  home: string
  state: Pick<WakeState, 'firstStop'>
  call(role: string, trigger: RunTrigger): void
}): EntryNotices {
  const { ledger, flows, state } = o

  const isShared = (run_id: string): boolean => {
    const run = ledger.flowRun(run_id)
    if (run === null || run.legacy) return false
    const { payload } = ledger.eventsAfter(run.started_seq - 1, {}, 1)[0] as EventOf<'flow.started'>
    return 'by' in payload && payload.by.kind !== 'user'
  }

  // 启动前就停着的，不当成刚停下。
  for (const run_id of flows.running())
    if (isShared(run_id) && flows.inbox(run_id).length > 0) state.firstStop(run_id)

  /** 这一条写下以后，要告诉总入口的是哪件事；没有是 null。 */
  function newsOf(event: LedgerEvent): Pick<RunTrigger, 'event' | 'task_id'> | null {
    if (event.type === 'flow.missed') return { event: event.type, task_id: missedId(event.seq) }
    const run_id =
      event.task_id === undefined
        ? 'run_id' in event.payload && String(event.payload.run_id)
        : flowBasisOf(ledger.getTask(event.task_id))?.run_id
    if (!run_id || !FLOW_RUN_ID_RE.test(run_id) || !isShared(run_id)) return null
    if (event.type === 'flow.ended') return { event: event.type, task_id: run_id }
    return flows.inbox(run_id).length > 0 && state.firstStop(run_id)
      ? { event: 'flow.paused', task_id: run_id }
      : null
  }

  return {
    onEvent(event) {
      const { workspace, seq } = event
      if (workspace === undefined) return
      const news = newsOf(event)
      const role = news === null ? null : entryRoleNow(o.home, workspace)
      if (news !== null && role !== null) o.call(role, { kind: 'run', seq, workspace, ...news })
    },
    current: (role, trigger) => entryRoleNow(o.home, trigger.workspace) === role,
  }
}
