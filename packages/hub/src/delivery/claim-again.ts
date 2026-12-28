import type { LedgerEvent, TaskView } from '@raindown/core'
import { answeredSinceClaim } from '../ledger/approvals.ts'
import { rulesOf } from './run-page.ts'

/** 使用者有没有在这次领取之后回答过。 */
const answeredSince = (events: readonly LedgerEvent[], claimId: string): boolean => {
  const got = events.findLastIndex(
    (e) =>
      ((e.type === 'task.claimed' || e.type === 'task.reclaimed') &&
        e.payload.claim_id === claimId) ||
      (e.type === 'task.handed_off' && e.payload.to_claim?.claim_id === claimId),
  )
  return events.slice(got + 1).some((e) => e.type === 'task.replied')
}

/**
 * 旧的领取编号还能不能接着交；能为 null，不能就是要先重新领取。收不收上报、提醒里怎么写，都只问这里。
 * `approval` 是使用者答了点头，这时只收报失败；`old` 是这种来源的任务（工作流）停下来以后旧号一概不收。
 * `awaiting` 是此刻正在等它来取。
 */
export function mustClaimAgain(
  task: Pick<TaskView, 'basis'>,
  events: readonly LedgerEvent[],
  claimId: string,
  awaiting: boolean,
): 'approval' | 'old' | null {
  if (answeredSinceClaim(events)) return 'approval'
  // 不只看"等它来取"的记录：使用者在这次领取之后回答过，旧号就不能用（worker-report）。
  return !rulesOf(task).old_claim_continues && (awaiting || answeredSince(events, claimId))
    ? 'old'
    : null
}

/** 没来取的提醒告诉使用者要不要管：收件箱和任务页写同一句。 */
export const AWAIT_ADVICE = {
  continues: '它要是已经在做，不用管，交了会自动关闭。',
  claim_again: '它要重新领取才能接着做，领走后这条提醒会自动关闭。',
} as const
export type AwaitAdvice = (typeof AWAIT_ADVICE)[keyof typeof AWAIT_ADVICE]

/** 正在等它来取的这张任务该写哪一句。 */
export const awaitAdvice = (
  task: Pick<TaskView, 'basis'>,
  events: readonly LedgerEvent[],
  claimId: string,
): AwaitAdvice =>
  mustClaimAgain(task, events, claimId, true) === null
    ? AWAIT_ADVICE.continues
    : AWAIT_ADVICE.claim_again
