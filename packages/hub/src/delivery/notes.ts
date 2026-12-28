import { createHash } from 'node:crypto'
import {
  type BriefExtra,
  type ClaimView,
  codePoints,
  type EventOf,
  fail,
  isTerminalStatus,
  jsonBytes,
  type LedgerEvent,
  layoutBriefApproval,
  type NotesUnread,
  noteCharsLeft,
  noteText,
  ok,
  type Result,
  type RoomLeft,
  redactSecrets,
  roleActor,
  type TaskView,
  taskAssignee,
  USER_ACTOR,
} from '@raindown/core'
import { approvalsOf, NOTES_FULL, unreadNotes } from '../ledger/approvals.ts'
import {
  askedApprovals,
  firstNotes,
  notesSection,
  talkRoom,
  talkTask,
} from '../ledger/brief-room.ts'
import type { LedgerStore } from '../ledger/store.ts'
import { type ActsConcern, type Approval, type NoteService, submittedVerdict } from './approval.ts'
import type { DeliveryHooks } from './hooks.ts'
import { runPageOnly } from './run-page.ts'

/**
 * 使用者给在做的任务补话（add-conversation D13），和任务说明里点头、补话两段。写进任务之前都先试排：
 * 收下的，领取时一定放得下。
 */

type Noted = EventOf<'task.noted'>
type TalkLedger = Pick<LedgerStore, 'getTask' | 'taskEvents' | 'append'>

// ---------- 放不放得下 ----------

/** 补话以后，同意了还没用的就不算了。 */
const afterNote = (approvals: readonly Approval[]): Approval[] =>
  approvals.map((a) => (a.state === 'agreed' ? { ...a, state: 'void', why: 'note' } : a))

/** 已经没人领着的（做完、失败、到期），看最后经手的是谁。 */
function lastHolder(events: readonly LedgerEvent[]): string | null {
  for (const e of events.toReversed()) {
    if (e.type === 'task.claimed' || e.type === 'task.reclaimed') return e.payload.claimant
    if (e.type === 'task.submitted') return e.actor
  }
  return null
}

/** 接着做的那个人；没人领、也没指给谁为 null。 */
function readerOf(task: TaskView, events: readonly LedgerEvent[]): string | null {
  if (task.status !== 'queued') return task.claim?.claimant ?? lastHolder(events)
  const assignee = taskAssignee(task)
  return assignee === null ? null : roleActor(assignee)
}

/** 接着做的那个人还没确认过的。 */
const notesFor = (task: TaskView, events: readonly LedgerEvent[]) =>
  unreadNotes(events, readerOf(task, events))

/** 此刻的状态收不收补话；收为 null。返回的话写给使用者看。 */
export function noteClosed(task: TaskView): string | null {
  if (isTerminalStatus(task.status)) return '已经结束了。要接着做请另派一张'
  if (task.contract.trial !== undefined) return '试一试的任务不能补话'
  if (task.status === 'verifying') return '已经交了。要改请退回并写一句，或另派一张'
  if (task.status !== 'blocked') return null
  switch (task.blocked?.reason) {
    case 'claim_expired':
      return '它领了没按时交，现在没人在做。先安排谁接着做，再补话'
    case 'other':
      return '它做不下去停住了，先答复它。要补的话写在答复里'
    default:
      return null
  }
}

/** 再补这一句收不收：条数、字数、任务说明的字节，碰到哪个就写哪个还能写多少。总入口补话也用它。 */
export function noteFits(
  task: TaskView,
  events: readonly LedgerEvent[],
  text: string,
): Result<null> {
  const refused = (message: string, left: RoomLeft) =>
    fail('failure', 'note_refused', message, left)
  const unread = notesFor(task, events).map((n) => n.payload.text)
  const chars = noteCharsLeft(unread)
  if (chars === 0) return refused(NOTES_FULL, { chars_left: 0 })
  const target = talkTask(events)
  const approvals = afterNote(approvalsOf(events))
  const left = (last: string) => talkRoom(target, approvals, [...unread, last])
  const over = codePoints(text) > chars
  // 字数也超了的，先看截到字数以内放不放得下：两个限制按更紧的那个写。
  if (left(over ? Array.from(text).slice(0, chars).join('') : text) < 0)
    return left('') > 0
      ? refused('太长了，任务说明里放不下，请写短一点', { bytes_left: left('') })
      : refused(NOTES_FULL, { bytes_left: 0 })
  return over ? refused(`太长了，还能写 ${chars} 个字`, { chars_left: chars }) : ok(null)
}

/** 按任务、写的人、重发号算：同一次提交重复送达是同一条。 */
export const noteIdOf = (taskId: string, actor: string, key: string): string =>
  `n-${createHash('sha256')
    .update(JSON.stringify([taskId, actor, key]))
    .digest('hex')
    .slice(0, 16)}`

export function createNoteService(o: { ledger: TalkLedger; now?: () => number }): NoteService {
  const { ledger } = o
  return {
    // 从读账本到写入没有等待：同时补两句，后一句按前一句写下之后再核。
    async add(taskId, input) {
      const task = ledger.getTask(taskId)
      if (task === null) return fail('failure', 'not_found', '没有这张任务')
      const elsewhere = runPageOnly(task)
      if (elsewhere !== null) return elsewhere
      const text = input.text.trim()
      const events = ledger.taskEvents(taskId)
      const note_id = noteIdOf(taskId, USER_ACTOR, input.key)
      const before = events.find(
        (e): e is Noted => e.type === 'task.noted' && e.payload.note_id === note_id,
      )
      if (before !== undefined)
        return before.payload.text === text
          ? ok({ note_id })
          : fail('failure', 'submission_conflict', '前一句已经补进去了。要再补一句，请刷新页面再写')
      const closed = noteClosed(task)
      if (closed !== null) return fail('failure', 'note_refused', closed)
      if (text === '') return fail('usage', 'invalid_arguments', '补的话还没有写')
      const fits = noteFits(task, events, text)
      if (!fits.ok) return fits
      const parsed = noteText.safeParse(text)
      if (!parsed.success) return fail('usage', 'invalid_arguments', '补的话还没有写')
      const written = ledger.append(
        {
          type: 'task.noted',
          task_id: taskId,
          workspace: task.workspace,
          payload: { note_id, text: parsed.data },
        },
        { actor: USER_ACTOR, ...(o.now === undefined ? {} : { at: o.now() }) },
      )
      return written.ok ? ok({ note_id }) : written
    },
  }
}

/** 一批补话的正文，和其中最后一条的编号；一条都没有为 null。编号只在这里和正文放在一起给出去。 */
const batchOf = (notes: readonly Noted[]) => {
  const last = notes.at(-1)
  return last === undefined
    ? null
    : { texts: notes.map((n) => n.payload.text), seen_note: last.payload.note_id }
}

/**
 * 这个人交结果时还没确认的补话，除去这次带回 `seen` 确认的；都确认了为 null。一次放不下的从旧到新分几次给。
 * 没带、带的不是这张任务的，从最早没确认的给起。
 */
export function unseenNotes(
  events: readonly LedgerEvent[],
  who: string,
  seen?: string,
): NotesUnread | null {
  const unread = unreadNotes(events, who)
  const left = unread.slice(unread.findIndex((n) => n.payload.note_id === seen) + 1)
  const batch = batchOf(firstNotes(left))
  return batch === null ? null : { notes: batch.texts, seen_note: batch.seen_note }
}

/** 一张任务上点过的头、补过的话、要使用者看的原因：任务页和对话里的卡片用同一份。 */
export interface TaskTalk {
  /** 每一次申请，从旧到新。 */
  approvals: Approval[]
  /** 在等使用者看的那份，因为重要动作要看：每条一个原因。 */
  concerns: ActsConcern[]
  /** 补过的话，从旧到新；`seen` 是这句之后接着做的那个人来领过没有，只用来显示。 */
  notes: { note_id: string; text: string; at: string; from: 'owner' | 'entry'; seen: boolean }[]
  /** 不能补话的原因，直接显示；能补是 null。 */
  note_refusal: string | null
}

export function talkOf(task: TaskView, events: readonly LedgerEvent[]): TaskTalk {
  const verdict = task.status === 'verifying' ? submittedVerdict(events) : null
  const who = readerOf(task, events)
  const unread = new Set(unreadNotes(events, who))
  const taken =
    events.findLast(
      (e) =>
        (e.type === 'task.claimed' || e.type === 'task.reclaimed') && e.payload.claimant === who,
    )?.seq ?? 0
  const notes = events.filter((e): e is Noted => e.type === 'task.noted')
  return {
    approvals: approvalsOf(events),
    concerns: verdict?.kind === 'owner' ? verdict.concerns : [],
    notes: notes.map((n) => ({
      note_id: n.payload.note_id,
      text: n.payload.text,
      at: n.ts,
      from: n.actor === USER_ACTOR ? 'owner' : 'entry',
      // 交结果时才拿到、已经确认了的，也是给过了。
      seen: n.seq < taken || !unread.has(n),
    })),
    note_refusal: noteClosed(task),
  }
}

// ---------- 任务说明里的两段 ----------

/**
 * `events` 走到这里时，`who` 来领会给它的那一批：没确认过的从最早的起，放得下几条给几条。领取的说明和
 * 申请点头前的试排都用它：后面几批交结果时才给，不占说明的地方。
 */
export function claimBatch(events: readonly LedgerEvent[], who: string): Noted[] {
  const [task, asked] = [talkTask(events), approvalsOf(events)]
  return firstNotes(unreadNotes(events, who), (texts) => talkRoom(task, asked, texts) >= 0)
}

/**
 * 说明里的 `approval` 和 `notes`：没问过也没补过就没有。补话固定给领取那一刻的那一批：没确认过的从旧到新，
 * 放得下几条给几条；之后又补的写进 `more`，交结果时给。确认之后再读说明，确认过的不再给。使用者的话不截短，
 * 点头那一段在剩下的地方里放。
 */
export function talkBrief(
  claim: Pick<ClaimView, 'claim_id' | 'claimant'>,
  events: readonly LedgerEvent[],
  room: number,
  missed: readonly string[] = [],
): BriefExtra | null {
  /** 换过人的，前一个 bot 写的先遮蔽；自己写的照原样，差一个字就不是同意的那件事。 */
  const written = (a: Approval): Approval =>
    events.find((e) => e.seq === a.asked_seq)?.actor === claim.claimant
      ? a
      : { ...a, target: redactSecrets(a.target), detail: redactSecrets(a.detail) }
  const approvals = approvalsOf(events).map(
    (a): Approval =>
      written(missed.includes(a.approval_id) ? { ...a, state: 'void', why: 'disconnected' } : a),
  )
  const notes = events.filter((e): e is Noted => e.type === 'task.noted')
  if (approvals.length === 0 && notes.length === 0) return null
  const taken = Math.max(
    0,
    events.findIndex(
      (e) =>
        ((e.type === 'task.claimed' || e.type === 'task.reclaimed') &&
          e.payload.claim_id === claim.claim_id) ||
        (e.type === 'task.handed_off' && e.payload.to_claim?.claim_id === claim.claim_id),
    ),
  )
  const batch = claimBatch(events.slice(0, taken + 1), claim.claimant)
  const unread = unreadNotes(events, claim.claimant)
  const given = batch.filter((n) => unread.includes(n))
  const shown = notesSection({
    given: batchOf(given),
    more: unread.length - given.length,
    read: notes.length - unread.length,
  })
  // 两段并在一起写：先扣掉补话和 `"approval":` 自己占的。
  const approval = layoutBriefApproval(
    askedApprovals(approvals),
    room - jsonBytes({ ...shown, approval: null }) + jsonBytes(null),
  )
  return { ...(approval === null ? {} : { approval }), ...shown }
}

/**
 * 点头和补话的接入点：只往说明里加这两段，别的都不管。`missed` 是断开时没能关掉的几件，见 `ApprovalUpkeep`：
 * 还没补关也不说它们算。
 */
export const talkHooks = (
  ledger: Pick<LedgerStore, 'taskEvents'>,
  missed: (taskId: string) => readonly string[],
): DeliveryHooks => ({
  beforeTasks: () => null,
  refuse: () => null,
  briefExtra: (task, claim, room) =>
    talkBrief(claim, ledger.taskEvents(task.id), room, missed(task.id)),
  prepareSettle: async () => null,
})
