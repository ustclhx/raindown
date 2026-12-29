import {
  type AskedApproval,
  BRIEF_NOTES_HOW,
  BRIEF_READ_FIRST_BYTES,
  type BriefApproval,
  type BriefExtra,
  type BriefNotes,
  briefExtraLeft,
  briefPlaybook,
  codePoints,
  type EventOf,
  handedContract,
  jsonBytes,
  type LedgerEvent,
  leastBriefApproval,
  mustRead,
  NOTES_UNREAD_CHARS_MAX,
  NOTES_UNREAD_MAX,
  pinnedPageText,
  type TaskKnowledge,
  titleNote,
} from '@raindown/core'
import type { Approval } from '../delivery/approval.ts'
import { knowledgeIn } from './page-reads.ts'

/**
 * 点头和补话在任务说明里放不放得下（add-conversation D11、D13）。都是纯函数，只看任务自己的事件：
 * 收不收、领取时给出去哪几句，用的是这里的同一份。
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

/** 说明里 `notes` 那一段；一条都没有为空。`given` 是这一批，没给的写 `more`。 */
export const notesSection = (n: {
  given: { texts: readonly string[]; seen_note: string } | null
  more: number
  read: number
}) => {
  const section: BriefNotes = {
    ...(n.given === null
      ? {}
      : { unread: [...n.given.texts], seen_note: n.given.seen_note, how: BRIEF_NOTES_HOW }),
    ...(n.more > 0 ? { more: n.more } : {}),
    ...(n.read > 0 ? { read: n.read } : {}),
  }
  return Object.keys(section).length === 0 ? {} : { notes: section }
}
/** 试排时条数和编号按最长的留：以后换了人、没给的有几条、确认过几条，都不会把收下的话挤出去。 */
const TRIAL = { seen_note: `n-${'0'.repeat(16)}`, count: 999_999_999 }

/** 试排要看的任务。 */
export interface RoomTask {
  id: string
  workspace: string
  goal: string
  context?: string[]
  readonly: boolean
  /** 总入口派的一份写明只做哪一份；没有为 null。 */
  title_note: string | null
  /** 按做法开的任务，做法一节最长的样子；没有为 null。 */
  playbook: string[] | null
}

/** 做法一节以后最长能有多长：全都读得到，或者最短的一页换成"有页读不到"那一句。 */
export function playbookRoom(knowledge: TaskKnowledge | undefined): string[] | null {
  const pages = mustRead(knowledge).toSorted(
    (a, b) => jsonBytes(pinnedPageText(a)) - jsonBytes(pinnedPageText(b)),
  )
  if (pages.length === 0) return null
  const [full, lost] = [briefPlaybook(pages, false), briefPlaybook(pages.slice(1), true)]
  return jsonBytes(full) >= jsonBytes(lost) ? full : lost
}

/** 原话、标题、上下文、是不是只读，都在建单那条事件里。 */
export function talkTask(events: readonly LedgerEvent[]): RoomTask {
  const created = events.find((e): e is EventOf<'task.created'> => e.type === 'task.created')
  const { goal, context } =
    created === undefined
      ? { goal: '', context: undefined }
      : handedContract(created.payload.basis, created.payload.contract)
  return {
    id: created?.task_id ?? '',
    workspace: created?.workspace ?? '',
    goal,
    ...(context === undefined ? {} : { context: [...context] }),
    readonly: created?.payload.readonly === true,
    title_note:
      created === undefined
        ? null
        : titleNote(created.payload, { external: created.payload.provenance !== undefined }),
    playbook: playbookRoom(knowledgeIn(events)),
  }
}

/**
 * 点头那一段最少要占的，连同没确认过的补话，放进这张任务的说明还剩多少字节；小于 0 就是放不下。
 * 现在的样子，和在用的几件全关掉、给再问一件最长的留着地方的样子，按剩得少的算：关掉一件短的，不会把
 * 已经收下的话挤出去，补满以后也总还问得了一件。只读任务不能申请点头，不留。
 */
export function talkRoom(
  task: RoomTask,
  approvals: readonly Approval[],
  unread: readonly string[],
): number {
  const { goal, context } = task
  const left = (approval: BriefApproval) => {
    const extra: BriefExtra = {
      ...(task.readonly ? {} : { approval }),
      ...(task.playbook === null ? {} : { playbook: task.playbook }),
      ...(unread.length === 0
        ? {}
        : notesSection({
            given: { texts: unread, seen_note: TRIAL.seen_note },
            more: TRIAL.count,
            read: TRIAL.count,
          })),
    }
    return briefExtraLeft(
      {
        id: task.id,
        workspace: task.workspace,
        contract: { goal, ...(context === undefined ? {} : { context }) },
        readonly: task.readonly,
        title_note: task.title_note,
      },
      extra,
    )
  }
  const now = leastBriefApproval(askedApprovals(approvals))
  // 以前问过几件只占 `more` 一个数。
  const closed = { ...leastBriefApproval([]), more: TRIAL.count }
  return Math.min(left(now), left(closed)) - BRIEF_READ_FIRST_BYTES
}

/** 一次给得出去的一批：从最早的起，不超过条数和字数，也过得了 `fits`。 */
export function firstNotes(
  notes: readonly EventOf<'task.noted'>[],
  fits: (texts: string[]) => boolean = () => true,
): EventOf<'task.noted'>[] {
  const texts: string[] = []
  let chars = 0
  for (const { payload } of notes) {
    chars += codePoints(payload.text)
    if (texts.length === NOTES_UNREAD_MAX || chars > NOTES_UNREAD_CHARS_MAX) break
    if (!fits([...texts, payload.text])) break
    texts.push(payload.text)
  }
  return notes.slice(0, texts.length)
}
