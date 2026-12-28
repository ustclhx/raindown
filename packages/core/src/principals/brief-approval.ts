import {
  APPROVAL_TARGET_MAX,
  APPROVALS_OPEN_MAX,
  BRIEF_APPROVAL_CUT,
  BRIEF_APPROVAL_PAST_MAX,
  type BriefApproval,
  type BriefApprovalItem,
} from '../ledger/approval-notes.ts'
import { fitString, jsonBytes } from './brief.ts'

/** 问过的一件，细节和附的话都是全文。 */
export type AskedApproval = Omit<BriefApprovalItem, 'cut' | 'detail'> & { detail: string }

const isOpen = (a: { state: string }) => a.state === 'waiting' || a.state === 'agreed'

/**
 * 把问过的几件（从旧到新）装进 `room` 个字节，没有问过返回 null（add-conversation D11）。
 *
 * - 在等的和同意了还没用的一件不漏，编号、状态、动作、对象都是全的。连这些都放不下时照样全给，
 *   由调用处不收：建单、申请点头、补话之前都用 `leastBriefApproval` 去试排（`briefExtraLeft`），
 *   所以收下的总放得下。
 * - 剩下的地方先放最近几件其他结论，再放附的话和细节；没给全的标 `cut`。
 */
export function layoutBriefApproval(
  asked: readonly AskedApproval[],
  room: number,
): BriefApproval | null {
  if (asked.length === 0) return null
  const bare = ({ detail: _detail, note: _note, ...a }: AskedApproval): BriefApprovalItem => ({
    ...a,
    cut: true,
  })
  const shown = new Map<AskedApproval, BriefApprovalItem>(
    asked.filter(isOpen).map((a) => [a, bare(a)]),
  )
  const section = (): BriefApproval => {
    const items = asked.flatMap((a) => shown.get(a) ?? [])
    const more = asked.length - items.length
    return {
      items,
      ...(more > 0 ? { more } : {}),
      ...(items.some((a) => a.cut) ? { how: BRIEF_APPROVAL_CUT } : {}),
    }
  }
  const left = () => room - jsonBytes(section())
  /** 换上去放得下才换。 */
  const put = (a: AskedApproval, item: BriefApprovalItem) => {
    const before = shown.get(a)
    shown.set(a, item)
    if (left() >= 0) return true
    if (before === undefined) shown.delete(a)
    else shown.set(a, before)
    return false
  }
  const past = asked.filter((a) => !isOpen(a)).slice(-BRIEF_APPROVAL_PAST_MAX)
  for (const a of past.toReversed()) if (!put(a, bare(a))) break

  // 还能用的在前，各分到剩下的平均一份；前面没用完的留给后面。
  const rows = [...asked.filter(isOpen), ...past.toReversed()].filter((a) => shown.has(a))
  rows.forEach((a, i) => {
    if (put(a, { ...a })) return
    const share = Math.floor(Math.max(0, left()) / (rows.length - i))
    const base = bare(a)
    const size = (more: Partial<BriefApprovalItem>) =>
      jsonBytes({ ...base, ...more }) - jsonBytes(base)
    const head = (key: 'note' | 'detail', max: number) => {
      const text = fitString(a[key] ?? '', max - size({ [key]: '' }) + 2).text
      return text === '' ? {} : { [key]: text }
    }
    const note = a.note === undefined ? {} : head('note', Math.floor(share / 2))
    put(a, { ...base, ...note, ...head('detail', share - size(note)) })
  })
  return section()
}

/** 写到最长的一件：对象 100 个字，每个编码后占 6 个字节（控制字符写成 `\u0001`）。 */
const LONGEST: AskedApproval = {
  approval_id: `a-${'0'.repeat(16)}`,
  state: 'waiting',
  action: 'publish',
  target: '\u0001'.repeat(APPROVAL_TARGET_MAX),
  detail: 'x',
}

/**
 * 点头那一段最少要占的，写进任务之前试排用它：没有还能用的时，留出写到最长的一件的地方。
 * 建单、补话、申请点头都按它核，所以任何时候都至少问得了一件，不会一件都问不出去、又不能自己动手。
 * 只读任务不能申请点头，不用留。
 */
export const leastBriefApproval = (asked: readonly AskedApproval[]): BriefApproval =>
  layoutBriefApproval(asked.some(isOpen) ? asked : [...asked, LONGEST], 0) as BriefApproval

/** 两种不收都要写的：不能因为问不了就自己做，或者当作做完了。 */
const NOT_ALLOWED = '没得到同意不能做，没做完不能报完成'
/**
 * 能不能再问这一件，不能就给出写给 bot 的说明（409 `approval_limit`）。`open` 是没用完的几件，不含这一件；
 * `left` 是连这一件一起试排（`leastBriefApproval`、没确认过的补话）还剩的字节，
 * 已经减掉 `BRIEF_READ_FIRST_BYTES`。
 */
export function approvalLimit(open: number, left: number): string | null {
  if (open >= APPROVALS_OPEN_MAX)
    return `没用完的点头已经有 ${APPROVALS_OPEN_MAX} 件：先把同意了的做完交结果，或请使用者拆成几张。${NOT_ALLOWED}`
  if (left < 0)
    return `任务说明里放不下这一件了：把 target 写短，仍要看得出是哪一个，细节放进 detail；还放不下就先把同意了的做完交结果。${NOT_ALLOWED}`
  return null
}
