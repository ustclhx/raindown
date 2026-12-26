import {
  type ApprovedWrite,
  type Caller,
  canSeeTask,
  judgeLane,
  kbReaderOf,
  type Lane,
  type LaneKnowledge,
  type LaneTask,
  laneKnowledgeFor,
  laneRefsOf,
  localDate,
  type Principal,
  USER_ACTOR,
} from '@raindown/core'
import type { LedgerStore } from '../ledger/store.ts'

/**
 * 一份知识差异能不能自动生效（add-knowledge-evolution design D4）：在这里补上账本里的事实，判定在 core 的 `judgeLane`。
 * 全是同步读取，提的时候与写入之前都可以放在最后一次等待之后调用。
 */

type LaneLedger = Pick<
  LedgerStore,
  'getSuggestion' | 'roleTaskLookup' | 'taskObservation' | 'taskSubmissions' | 'taskEvents'
>

/** 一张任务按这个角色此刻看的样子；看不到与不存在都是 null。 */
export function laneTaskOf(ledger: LaneLedger, me: Principal, id: string): LaneTask {
  const found = ledger.roleTaskLookup(id)
  if (!found || !canSeeTask(me, found.task)) return null
  // 签收撤回、又退回之后状态不再是完成；重新做完、自动完成的，最后一份结果单不是"已签收"。
  const last = found.task.status === 'done' ? ledger.taskSubmissions(id).at(-1) : undefined
  return {
    workspace: found.task.workspace,
    external: ledger.taskObservation(id)?.external != null,
    accepted_by_owner:
      last?.state === 'accepted' &&
      ledger
        .taskEvents(id)
        .some(
          (e) =>
            e.type === 'task.accepted' &&
            e.actor === USER_ACTOR &&
            e.payload.submission_id === last.submission_id,
        ),
  }
}

/** 账本里本人批准、没有退回的一份知识差异写进去的那次提交。 */
const approvedIn =
  (ledger: LaneLedger): ApprovedWrite =>
  (id) => {
    const s = ledger.getSuggestion(id)
    return s?.state === 'approved' &&
      s.decided_by === USER_ACTOR &&
      s.reverted === null &&
      s.effect?.kind === 'kb_diff'
      ? s.effect
      : null
  }

export function laneOf(
  ledger: LaneLedger,
  me: Principal,
  diff: {
    id: string
    after: string
    workspace: string
    from_task?: string | undefined
    /** 带来源标记。 */
    external: boolean
  },
  knowledge: LaneKnowledge,
  now: Date,
): Lane {
  const reader = kbReaderOf({ kind: 'role', principal: me } as Caller)
  return judgeLane({
    id: diff.id,
    after: diff.after,
    workspace: diff.workspace,
    today: localDate(now),
    external: diff.external,
    reads_external: me.reads_external,
    ...(diff.from_task === undefined ? {} : { from_task: laneTaskOf(ledger, me, diff.from_task) }),
    tasks: new Map(
      laneRefsOf(diff.id, diff.after).tasks.map((id) => [id, laneTaskOf(ledger, me, id)]),
    ),
    ...laneKnowledgeFor(knowledge, reader, diff.workspace, approvedIn(ledger)),
  })
}
