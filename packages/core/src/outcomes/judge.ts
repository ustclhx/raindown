import { canonicalJson } from '../deliverables/version.ts'
import type { OutcomeFixed, OutcomeJudged, OutcomeTallied } from '../ledger/outcome-events.ts'
import { cutOutcome } from './cut.ts'
import { BASIS_POINTS, observeWindow, targetBasisPoints } from './measure.ts'
import { DAY_REASONS } from './tally.ts'

/**
 * 到期判定（add-decision-outcomes design D6）：纯函数，只读账本里的计数，不读采样。
 *
 * 1. 观察期每一天都有一条完整的计数？缺的逐天列出（没有记录的写 not_tallied）。
 * 2. 合计算数的条数不少于 min_samples？不够写有多少、要多少。两项分别检查，可以同时列出。
 * 3. 都满足时按整数比较：`坏 × 10000 ≤ 目标万分数 × 算数的条数` 为达标，否则未达标。
 */

export const VERDICTS = ['met', 'missed', 'insufficient'] as const
export type Verdict = (typeof VERDICTS)[number]

/** 缺天的原因：每天的六个原因，加"没统计到这一天"。 */
export const MISSING_DAY_REASONS = [...DAY_REASONS, 'not_tallied'] as const
export type MissingDayReason = (typeof MISSING_DAY_REASONS)[number]

/** 这份度量在观察期里已记下的计数，按日期取（同一天只认第一条）。 */
export function windowTallies(
  fixed: OutcomeFixed,
  tallies: readonly OutcomeTallied[],
): Map<string, OutcomeTallied> {
  const dates = new Set(observeWindow(fixed.judge_on, fixed.measure.observe_days).dates)
  const out = new Map<string, OutcomeTallied>()
  for (const t of tallies) {
    if (t.record === fixed.record && dates.has(t.date) && !out.has(t.date)) out.set(t.date, t)
  }
  return out
}

export function judgeOutcome(
  fixed: OutcomeFixed,
  tallies: readonly OutcomeTallied[],
  today: string,
): Omit<OutcomeJudged, 'record'> {
  const { dates } = observeWindow(fixed.judge_on, fixed.measure.observe_days)
  const byDate = windowTallies(fixed, tallies)
  const days: { date: string; reasons: MissingDayReason[] }[] = []
  let counted = 0
  let bad = 0
  for (const date of dates) {
    const t = byDate.get(date)
    if (!t) {
      days.push({ date, reasons: ['not_tallied'] })
      continue
    }
    counted += t.counted
    bad += t.bad
    if (!t.complete) days.push({ date, reasons: [...t.reasons] })
  }
  const need = fixed.measure.min_samples
  const short = counted < need
  if (days.length > 0 || short) {
    return {
      verdict: 'insufficient',
      missing: { days, ...(short ? { samples: { have: counted, need } } : {}) },
      judged_on: today,
    }
  }
  const met = bad * BASIS_POINTS <= targetBasisPoints(fixed.measure.target) * counted
  return { verdict: met ? 'met' : 'missed', judged_on: today }
}

/**
 * 判定与定下的口径、已记计数是否一致（第 4 节写入收口用）：
 * 没有截断原因时判定日期不早于判定日、结论与缺什么按计数重算相同；有截断原因时判定日期早于判定日、结论是证据不足、不附缺项。
 */
export function checkJudgement(
  fixed: OutcomeFixed,
  tallies: readonly OutcomeTallied[],
  judged: OutcomeJudged,
): boolean {
  if (judged.record !== fixed.record) return false
  const { record: _record, ...rest } = judged
  if (judged.cut === undefined) {
    if (judged.judged_on < fixed.judge_on) return false
    return canonicalJson(judgeOutcome(fixed, tallies, judged.judged_on)) === canonicalJson(rest)
  }
  if (!(judged.judged_on < fixed.judge_on)) return false
  return canonicalJson(cutOutcome(fixed, judged.judged_on, judged.cut)) === canonicalJson(rest)
}
