/**
 * 知识库提交说明最后一行的标记（add-reviewed-knowledge D5，add-knowledge-evolution D6、D7）：这次提交是哪条建议的
 * 哪个动作。谁写的只看标记，不按建议的 `lane` 推断；标记真不真由 `findKbMark` 核对。
 */

export const KB_MARKS = {
  /** 本人批准：后面是批准时的指纹。 */
  approve: 'Raindown-Approval: ',
  /** 中枢自动写入：后面是写入时的指纹。 */
  auto: 'Raindown-Auto: ',
  /** 本人退回：后面是被退回的那次提交。 */
  revert: 'Raindown-Revert: ',
} as const
export type KbAct = keyof typeof KB_MARKS

/** 自动写入的提交作者与 `log.md` 操作者。 */
export const KB_AUTO_ACTOR = '自动'

export interface KbMark {
  act: KbAct
  /** 建议编号。 */
  id: string
  /** 批准、自动是指纹，退回是提交号。 */
  ref: string
}

export const kbMark = ({ act, id, ref }: KbMark): string => `${KB_MARKS[act]}${id} ${ref}`

/** 只认说明最后一行、固定格式；不是标记为 null。 */
export function parseKbMark(message: string): KbMark | null {
  const last = message.replace(/\n+$/, '').split('\n').at(-1) ?? ''
  for (const act of Object.keys(KB_MARKS) as KbAct[]) {
    if (!last.startsWith(KB_MARKS[act])) continue
    const m = /^(sg-[0-9a-f]{12}) ([0-9a-f]{64}|[0-9a-f]{40})$/.exec(
      last.slice(KB_MARKS[act].length),
    )
    if (!m || (act !== 'revert' && m[2]?.length !== 64)) return null
    return { act, id: m[1] as string, ref: m[2] as string }
  }
  return null
}
