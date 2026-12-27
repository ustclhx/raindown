import {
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
 *   由调用处不收：申请点头、补话之前都用 `room` 为 0 的结果去试排（`briefExtraLeft`），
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
