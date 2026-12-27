import {
  type AskedApproval,
  BRIEF_READ_FIRST_BYTES,
  type BriefExtra,
  type BriefNotes,
  briefExtraLeft,
  codePoints,
  type EventOf,
  type LedgerEvent,
  leastBriefApproval,
  NOTES_UNREAD_CHARS_MAX,
  NOTES_UNREAD_MAX,
} from '@raindown/core'
import type { Approval } from '../delivery/approval.ts'

/**
 * 点头和补话在任务说明里放不放得下（add-conversation D11、D13）。都是纯函数，只看任务自己的事件：
 * 收不收、领取时给出去哪几句、哪几句算看过，用的是这里的同一份。
 */

/** 说明里那一段的样子（`layoutBriefApproval` 的输入）。 */
export const askedApprovals = (approvals: readonly Approval[]): AskedApproval[] =>
  approvals.map(({ approval_id, action, target, detail, note, ...a }) => ({
    approval_id,
    state: a.state,
    ...(a.state === 'void' ? { why: a.why } : {}),
    ...(note === null ? {} : { note }),
    action,
    target,
    detail,
  }))

/** 说明里 `notes` 那一段；一条都没有为空。 */
export const notesSection = (n: { unread: readonly string[]; more?: number; read: number }) => {
  const section: BriefNotes = {
    ...(n.unread.length > 0 ? { unread: [...n.unread] } : {}),
    ...(n.more ? { more: n.more } : {}),
    ...(n.read > 0 ? { read: n.read } : {}),
  }
  return Object.keys(section).length === 0 ? {} : { notes: section }
}

/** 试排要看的任务。 */
export interface RoomTask {
  id: string
  workspace: string
  goal: string
  context?: string[]
  readonly: boolean
}

/** 原话、上下文、是不是只读，都在建单那条事件里。 */
export function talkTask(events: readonly LedgerEvent[]): RoomTask {
  const created = events.find((e): e is EventOf<'task.created'> => e.type === 'task.created')
  const { goal = '', context } = created?.payload.contract ?? {}
  return {
    id: created?.task_id ?? '',
    workspace: created?.workspace ?? '',
    goal,
    ...(context === undefined ? {} : { context: [...context] }),
    readonly: created?.payload.readonly === true,
  }
}

/**
 * 点头那一段最少要占的，连同没看过的补话，放进这张任务的说明还剩多少字节；小于 0 就是放不下。
 * 现在的样子，和在用的几件全关掉、给再问一件最长的留着地方的样子，按剩得少的算：关掉一件短的，不会把
 * 已经收下的话挤出去。只读任务不能申请点头，不留。
 */
export function talkRoom(
  task: RoomTask,
  approvals: readonly Approval[],
  notes: { unread: readonly string[]; more?: number; read: number },
): number {
  const { goal, context } = task
  const left = (asked: AskedApproval[]) => {
    const extra: BriefExtra = {
      ...(task.readonly ? {} : { approval: leastBriefApproval(asked) }),
      ...notesSection(notes),
    }
    return briefExtraLeft(
      {
        id: task.id,
        workspace: task.workspace,
        contract: { goal, ...(context === undefined ? {} : { context }) },
        readonly: task.readonly,
      },
      extra,
    )
  }
  const now = askedApprovals(approvals)
  const closed = now.map((a): AskedApproval => ({ ...a, state: 'declined' }))
  return Math.min(left(now), left(closed)) - BRIEF_READ_FIRST_BYTES
}

/** 最近的几条，不超过条数和字数，也放得进说明；`first` 是要先放的几条，它们自己都放不下时不先放。 */
export function latestNotes<T extends { payload: { text: string } }>(
  notes: readonly T[],
  fits: (texts: string[]) => boolean,
  first: readonly T[] = [],
): T[] {
  const ok = (some: readonly T[]) => {
    const texts = some.map((n) => n.payload.text)
    const chars = texts.reduce((n, t) => n + codePoints(t), 0)
    return texts.length <= NOTES_UNREAD_MAX && chars <= NOTES_UNREAD_CHARS_MAX && fits(texts)
  }
  let kept: readonly T[] = ok(first) ? first : []
  for (const n of notes.toReversed()) {
    if (kept.includes(n)) continue
    const next = notes.filter((x) => x === n || kept.includes(x))
    if (!ok(next)) break
    kept = next
  }
  return [...kept]
}
