/**
 * 自动生效的说法（add-knowledge-evolution design D5、D6）：可以自动生效的修改为什么还在等本人批，稳定代码加一句中文。
 * 只在它还待批时现算，不入账。
 */

export const AUTO_HELD_TEXT = {
  trial: '按规则可以自动生效，现在还在试判，要你来批',
  before_on: '按规则可以自动生效，但它是你开启自动生效之前提的，要你来批',
  proposer_invalid: '没有自动生效：提议的角色已经不能往这个项目提知识修改了',
  rules_failed: '没有自动生效：提出之后情况变了，按规则要你来批',
  base_changed: '没有自动生效：提出之后这条知识又被改过',
  uncommitted_changes:
    '没有自动生效：知识库里有没提交的改动，可能是你正在改，也可能是中枢写到一半停过。这些改动都原样留着',
  unavailable: '没有自动生效：现在读不到知识库',
  check_failed: '没有自动生效：写进知识库之前的检查没有通过',
  not_finished: '没有自动生效：当时没能写完，中枢不会再试，要你来批',
} as const satisfies Record<string, string>
export type AutoHeld = keyof typeof AUTO_HELD_TEXT
export const AUTO_HELD_REASONS = Object.keys(AUTO_HELD_TEXT) as [AutoHeld, ...AutoHeld[]]
