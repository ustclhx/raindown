import type { OutcomeFixed, OutcomeJudged, OutcomeTallied } from '../ledger/outcome-events.ts'
import { windowTallies } from './judge.ts'
import { BASIS_POINTS } from './measure.ts'

/**
 * 由计数和日期推出的东西（add-decision-outcomes design D6、D8）：网页、命令行、日报共用这一个函数，账本里不存。
 *
 * - 合计：观察期里已记下的每一天（完整与否）相加。
 * - 比例：坏 / 算数，单位万分之一，**向上取整**，使显示的比例与结论不矛盾（未达标时一定大于目标）；零分母为 null。
 * - 补判：到期判定（不是截断）的判定日期晚于判定日。
 */
export interface OutcomeView {
  counted: number
  bad: number
  unknown: number
  ratio_bp: number | null
  late: boolean
  days_recorded: number
}

export function outcomeView(
  fixed: OutcomeFixed,
  tallies: readonly OutcomeTallied[],
  judged: OutcomeJudged | null,
): OutcomeView {
  const days = [...windowTallies(fixed, tallies).values()]
  const counted = days.reduce((n, t) => n + t.counted, 0)
  const bad = days.reduce((n, t) => n + t.bad, 0)
  const unknown = days.reduce((n, t) => n + t.unknown, 0)
  return {
    counted,
    bad,
    unknown,
    ratio_bp: counted === 0 ? null : Math.floor((bad * BASIS_POINTS + counted - 1) / counted),
    late: judged !== null && judged.cut === undefined && judged.judged_on > fixed.judge_on,
    days_recorded: days.length,
  }
}
