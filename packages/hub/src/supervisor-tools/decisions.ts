import {
  type DecisionReviewData,
  type DecisionReviewRequest,
  fail,
  type Result,
} from '@raindown/core'
import type { WakeCaller } from '../server/wake-tokens.ts'
import type { SupervisorToolsDeps } from './common.ts'

// 决策回看已停用。历史唤醒仍可查询，不再扫描文件或自动关闭旧提醒。
/**
 * 本次唤醒关联的回看决策：唤醒合并的事件（`supervisor.wake_started.events`）中的 `decision.review_due`。
 */
export function reviewTargets(deps: Pick<SupervisorToolsDeps, 'ledger'>, wakeTaskId: string) {
  const wake = deps.ledger.wakeOf(wakeTaskId)
  if (!wake) return []
  const out: { path: string; workspace: string | undefined }[] = []
  for (const seq of wake.events) {
    const e = deps.ledger.eventsAfter(seq - 1, {}, 1)[0]
    if (e?.seq === seq && e.type === 'decision.review_due') {
      out.push({ path: e.payload.path, workspace: e.workspace })
    }
  }
  return out
}

export async function decisionReview(
  deps: SupervisorToolsDeps,
  wake: WakeCaller,
  input: DecisionReviewRequest,
): Promise<Result<DecisionReviewData>> {
  const target = reviewTargets(deps, wake.task_id).find(
    (t) => t.path === input.path && t.workspace === wake.workspace,
  )
  return fail(
    'failure',
    'not_review_target',
    target
      ? '决策回看已停用：新格式的决策没有回看日期，这条旧决策请使用者自己处理'
      : `${input.path} 不是本次回看唤醒关联的决策；decision_review 只能回看唤醒原因中的那条决策`,
    { path: input.path },
  )
}
