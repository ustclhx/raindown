import { CHAT_MSGS_MAX } from '../ledger/basis.ts'
import { codePoints } from '../principals/types.ts'
import { CHAT_OPEN_BYTES_MAX, CHAT_OPEN_CHARS_MAX, type RoomLeft } from './schema.ts'

/** 一句话和它在对话里的编号，和领取返回的 `owner` 同一种写法。 */
type Said = readonly [n: number, text: string]

const charsOf = (msgs: readonly Said[]) => msgs.reduce((n, [, text]) => n + codePoints(text), 0)
const bytesOf = (msgs: readonly Said[]) => new TextEncoder().encode(JSON.stringify(msgs)).length
const fits = (msgs: readonly Said[]) =>
  msgs.length <= CHAT_MSGS_MAX &&
  charsOf(msgs) <= CHAT_OPEN_CHARS_MAX &&
  bytesOf(msgs) <= CHAT_OPEN_BYTES_MAX

export type ChatRoom =
  | { ok: true }
  /** `left` 按真正碰到的那个限制写；`chars` 是最后那句留多少个字就放得下，给人看用它。 */
  | { ok: false; left: RoomLeft; chars: number }

/**
 * 同一个对话里给同一个 bot、还没得到回话的话，合起来装不装得进一轮（add-conversation D1）。
 *
 * `msgs` 是合并以后的全部：取走了还没回的、等着的、总入口挂着的，加上这次要排进去的，用真的编号、
 * 从小到大。发话、改发、再问、转成任务后剩下的都先用它试过，放不下就什么都不改。
 */
export function chatRoom(msgs: readonly Said[]): ChatRoom {
  if (fits(msgs)) return { ok: true }
  const last = msgs.at(-1)
  if (last === undefined || msgs.length > CHAT_MSGS_MAX)
    return { ok: false, left: { chars_left: 0 }, chars: 0 }
  const before = msgs.slice(0, -1)
  const points = Array.from(last[1])
  const byChars = Math.max(0, CHAT_OPEN_CHARS_MAX - charsOf(before))
  const cut = (n: number): Said[] => [...before, [last[0], points.slice(0, n).join('')]]
  if (byChars < points.length && fits(cut(byChars)))
    return { ok: false, left: { chars_left: byChars }, chars: byChars }
  let low = 0
  let high = Math.min(byChars, points.length)
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (fits(cut(mid))) low = mid
    else high = mid - 1
  }
  const bytes_left = Math.max(0, CHAT_OPEN_BYTES_MAX - bytesOf(cut(0)))
  return { ok: false, left: { bytes_left }, chars: low }
}
