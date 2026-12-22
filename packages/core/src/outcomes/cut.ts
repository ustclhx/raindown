import type { OutcomeFixed, OutcomeJudged } from '../ledger/outcome-events.ts'

/**
 * 观察期里改口径就截断（add-decision-outcomes design D6）：纯函数。
 *
 * 只比较本次成功读到的当前提交：读不到知识库、条目此刻格式不合法都不算改了（返回 null，照旧在测）。
 * 只改标题、正文、任务引用不截断：比较的只有项目、类型、状态与度量摘要。到期的不在这里判（D6 第 2 步先判到期）。
 */

export const CUT_REASONS = ['decision_removed', 'decision_withdrawn', 'measure_changed'] as const
export type CutReason = (typeof CUT_REASONS)[number]

/** 当前提交里这条决策的样子。`digest` 是度量加判定日的摘要，删了度量为 null。 */
export type CurrentDecision =
  | { kind: 'unreadable' }
  | { kind: 'absent' }
  | { kind: 'invalid' }
  | { kind: 'present'; workspace: string; type: string; status: string; digest: string | null }

export function cutReason(fixed: OutcomeFixed, current: CurrentDecision): CutReason | null {
  if (current.kind === 'unreadable' || current.kind === 'invalid') return null
  if (current.kind === 'absent') return 'decision_removed'
  if (current.type !== 'decision' || current.workspace !== fixed.workspace)
    return 'decision_removed'
  if (current.status !== 'approved') return 'decision_withdrawn'
  if (current.digest !== fixed.digest) return 'measure_changed'
  return null
}

/** 截断：当场记一条结论为证据不足的判定，带截断原因，不附缺项。 */
export const cutOutcome = (
  _fixed: OutcomeFixed,
  today: string,
  reason: CutReason,
): Omit<OutcomeJudged, 'record'> => ({ verdict: 'insufficient', cut: reason, judged_on: today })
