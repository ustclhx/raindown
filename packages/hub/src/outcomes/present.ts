import {
  dayWords,
  type KbOutcomeView,
  measureSentence,
  type OutcomeSummaryView,
  type OutcomesShowData,
  type OutcomeTallied,
  observeWindow,
  outcomeView,
  progressWords,
  ratioWords,
  roleOutcomeSentence,
  verdictSentence,
  windowTallies,
  windowWords,
} from '@raindown/core'
import type { OutcomeRecord } from '../ledger/store.ts'

/**
 * 一份成效给人看的样子（add-decision-outcomes D8，第 6 节）：接口、命令行、以后的网页都从这里取。
 * 人话只来自 `core/src/outcomes/words.ts`，比例、合计、补判只来自 `outcomeView`，这里不另写模板。
 * 提交号、账本序号、判据摘要、数据源快照留在 `OutcomeRecord` 里，不进任何一个视图。
 */

type Tallies = readonly OutcomeTallied[]

export function summaryOf(rec: OutcomeRecord, tallies: Tallies): OutcomeSummaryView {
  const { fixed, judged } = rec
  return {
    id: rec.record,
    workspace: rec.workspace,
    decision: rec.decision,
    title: fixed.title,
    state: rec.state,
    measure: measureSentence({
      title: fixed.title,
      sourceName: fixed.source.id,
      kind: fixed.collect.kind,
      measure: fixed.measure,
      judge_on: fixed.judge_on,
    }),
    judge_on: fixed.judge_on,
    first_day: fixed.first_day,
    last_day: fixed.last_day,
    ...(judged
      ? {
          verdict: judged.verdict,
          ...(judged.cut === undefined ? {} : { cut: judged.cut }),
          judged_on: judged.judged_on,
        }
      : {}),
    late: outcomeView(fixed, tallies, judged).late,
    summary: judged ? verdictSentence(fixed, tallies, judged) : progressWords(fixed, tallies),
  }
}

export function detailOf(rec: OutcomeRecord, tallies: Tallies): OutcomesShowData {
  const { fixed, judged } = rec
  const v = outcomeView(fixed, tallies, judged)
  const byDate = windowTallies(fixed, tallies)
  const days = observeWindow(fixed.judge_on, fixed.measure.observe_days).dates.map((date) => {
    const t = byDate.get(date)
    if (!t) {
      // 在测的度量，没记下的天可能只是还没算到；已判的才说"没统计到"。
      return {
        date,
        recorded: false,
        complete: false,
        counted: 0,
        bad: 0,
        unknown: 0,
        note: judged ? dayWords(date, ['not_tallied'], [], fixed.timezone) : null,
      }
    }
    return {
      date,
      recorded: true,
      complete: t.complete,
      counted: t.counted,
      bad: t.bad,
      unknown: t.unknown,
      note: t.complete ? null : dayWords(date, t.reasons, t.gaps, fixed.timezone),
    }
  })
  return {
    ...summaryOf(rec, tallies),
    fixed_on: fixed.fixed_on,
    observe: windowWords(fixed.judge_on, fixed.measure),
    counted: v.counted,
    bad: v.bad,
    unknown: v.unknown,
    ratio: v.ratio_bp === null ? null : `${ratioWords(v.ratio_bp)}%`,
    days,
    tasks: [...fixed.tasks],
    ...(fixed.tasks_truncated ? { tasks_truncated: true as const } : {}),
  }
}

/** 角色读决策时带的一份：只有编号、状态、结论、判定日、是否补判、截断原因和固定模板的一句话。 */
export function kbOutcomeOf(rec: OutcomeRecord, tallies: Tallies): KbOutcomeView {
  const { fixed, judged } = rec
  return {
    id: rec.record,
    state: rec.state,
    ...(judged
      ? {
          verdict: judged.verdict,
          late: outcomeView(fixed, tallies, judged).late,
          ...(judged.cut === undefined ? {} : { cut: judged.cut }),
        }
      : {}),
    judge_on: rec.judge_on,
    sentence: roleOutcomeSentence(fixed, tallies, judged),
  }
}
