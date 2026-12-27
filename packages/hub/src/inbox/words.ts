import type { BlockedReason } from '@raindown/core'

/**
 * 提醒与任务页共用的说法：账本里的状态、原因都是给程序用的英文值，写进标题和正文前
 * 一律先在这里换成中文。`test/reminder-words-guard.test.ts` 守着：生成提醒的文件里不许把这些字段直接拼进文字。
 */

/** 任务为什么停下来（标题、标签、经过共用）。 */
export const BLOCKED_LABEL: Readonly<Record<BlockedReason, string>> = {
  question: '提问',
  other: '卡住',
  claim_expired: '领取到期',
  approval: '等你点头',
}

const pad2 = (n: number) => String(n).padStart(2, '0')
/** 中枢所在时区的"年-月-日 时:分"，给人看的时间。 */
export function localMinute(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}
