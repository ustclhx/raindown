import {
  AUTO_APPLY_TRIAL_SAMPLES,
  AUTO_APPLY_TRIAL_WRONG_MAX,
  AUTO_APPLY_WINDOW_DAYS,
  autoApplyReady,
} from '../ledger/knowledge-events.ts'

/**
 * 自动生效的说法（add-knowledge-evolution design D5、D6）：可以自动生效的修改为什么还在等本人批，稳定代码加一句中文。
 * 只在它还待批时现算，不入账。
 */

export const AUTO_HELD_TEXT = {
  trial: `这类修改以后可以自动生效，现在先由你批，攒够 ${AUTO_APPLY_TRIAL_SAMPLES} 条看准不准`,
  before_on: '按规则可以自动生效，但它是你开启之前提的，要你来批',
  proposer_invalid: '没有自动生效：提议的角色已经不能往这个项目提知识修改了',
  rules_failed: '没有自动生效：提出之后情况变了，已经不符合自动生效的条件，要你来批',
  base_changed: '没有自动生效：提出之后这条知识又被改过',
  uncommitted_changes:
    '没有自动生效：知识库里有还没存好的改动，可能是你正在改，也可能是中枢写到一半停过。这些改动都原样留着',
  unavailable: '没有自动生效：现在读不到知识库',
  check_failed: '没有自动生效：写进知识库之前的检查没有通过',
  not_finished: '没有自动生效：当时没能写进知识库，中枢不会再试，要你来批',
} as const satisfies Record<string, string>
export type AutoHeld = keyof typeof AUTO_HELD_TEXT
export const AUTO_HELD_REASONS = Object.keys(AUTO_HELD_TEXT) as [AutoHeld, ...AutoHeld[]]

/** 最近 30 天对错：命令行、网页、日报同一句。 */
export const autoRecentText = (n: { applied: number; wrong: number }): string =>
  `最近 ${AUTO_APPLY_WINDOW_DAYS} 天自动生效 ${n.applied} 条，其中 ${n.wrong} 条内容有误`

/** 还没开启时攒到哪了、能不能开：命令行、网页、日报同一句。 */
export function autoTrialText(n: { judged: number; wrong: number; missing: number }): string {
  if (n.missing > 0) {
    return `已经攒了 ${n.judged} 条，其中 ${n.wrong} 条内容有误，还差 ${n.missing} 条`
  }
  return autoApplyReady(n)
    ? `可以开启了：最近 ${n.judged} 条里 ${n.wrong} 条内容有误`
    : `还不能开启：最近 ${n.judged} 条里 ${n.wrong} 条内容有误，最多只能错 ${AUTO_APPLY_TRIAL_WRONG_MAX} 条`
}
