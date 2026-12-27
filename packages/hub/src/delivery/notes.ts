import { createHash } from 'node:crypto'
import {
  BRIEF_READ_FIRST_BYTES,
  type BriefExtra,
  type BriefNotes,
  briefExtraLeft,
  type ClaimView,
  codePoints,
  type EventOf,
  fail,
  findHighConfidenceSecrets,
  isTerminalStatus,
  jsonBytes,
  type LedgerEvent,
  layoutBriefApproval,
  leastBriefApproval,
  NOTES_UNREAD_CHARS_MAX,
  NOTES_UNREAD_MAX,
  type NotesUnread,
  noteCharsLeft,
  noteText,
  ok,
  type Result,
  type RoomLeft,
  roleActor,
  type TaskView,
  taskAssignee,
  USER_ACTOR,
} from '@raindown/core'
import { approvalsOf, unreadNotes } from '../ledger/approvals.ts'
import type { LedgerStore } from '../ledger/store.ts'
import {
  type ActsConcern,
  type Approval,
  askedApprovals,
  type NoteService,
  submittedVerdict,
} from './approval.ts'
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

/** 说明里 `notes` 那一段；一条都没有为空。 */
const notesSection = (n: { unread: readonly string[]; more?: number; read: number }) => {
  const section: BriefNotes = {
    ...(n.unread.length > 0 ? { unread: [...n.unread] } : {}),
    ...(n.more ? { more: n.more } : {}),
    ...(n.read > 0 ? { read: n.read } : {}),
  }
  return Object.keys(section).length === 0 ? {} : { notes: section }
}

/**
 * 点头那一段最少要占的，连同没看过的补话，放进这张任务的说明还剩多少字节；小于 0 就是放不下。
 * 总给还能再问一件留着地方；只读任务不能申请点头，不留。
 */
export function talkRoom(
  task: { id: string; workspace: string; goal: string; context?: string[]; readonly: boolean },
  approvals: readonly Approval[],
  notes: { unread: readonly string[]; more?: number; read: number },
): number {
  const { goal, context } = task
  const extra: BriefExtra = {
    ...(task.readonly ? {} : { approval: leastBriefApproval(askedApprovals(approvals)) }),
    ...notesSection(notes),
  }
  const left = briefExtraLeft(
    {
      id: task.id,
      workspace: task.workspace,
      contract: { goal, ...(context === undefined ? {} : { context }) },
      readonly: task.readonly,
    },
    extra,
  )
  return left - BRIEF_READ_FIRST_BYTES
}

/** 试排要看的任务：原话、上下文、是不是只读，都在建单那条事件里。 */
export function talkTask(task: Pick<TaskView, 'id' | 'workspace'>, events: readonly LedgerEvent[]) {
  const created = events.find((e): e is EventOf<'task.created'> => e.type === 'task.created')
  const { goal = '', context } = created?.payload.contract ?? {}
  return {
    id: task.id,
    workspace: task.workspace,
    goal,
    ...(context === undefined ? {} : { context: [...context] }),
    readonly: created?.payload.readonly === true,
  }
}

/** 接着做的那个人还没看过的，和以前给过几条。 */
export function notesFor(task: TaskView, events: readonly LedgerEvent[]) {
  const assignee = taskAssignee(task)
  const reader =
    task.status === 'queued'
      ? assignee === null
        ? null
        : roleActor(assignee)
      : (task.claim?.claimant ?? task.last_claimant ?? null)
  const unread = unreadNotes(events, reader).map((n) => n.payload.text)
  return { unread, read: events.filter((e) => e.type === 'task.noted').length - unread.length }
}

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
  const { unread, read } = notesFor(task, events)
  const chars = noteCharsLeft(unread)
  if (chars === 0) return refused('它还没看到前面补的话，等它取走再补', { chars_left: 0 })
  const target = talkTask(task, events)
  const approvals = afterNote(approvalsOf(events))
  const left = (last: string) => talkRoom(target, approvals, { unread: [...unread, last], read })
  const over = codePoints(text) > chars
  // 字数也超了的，先看截到字数以内放不放得下：两个限制按更紧的那个写。
  if (left(over ? Array.from(text).slice(0, chars).join('') : text) < 0)
    return refused('太长了，任务说明里放不下，请写短一点', { bytes_left: Math.max(0, left('')) })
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
      if (findHighConfidenceSecrets(text).length > 0)
        return fail('failure', 'secret_detected', '这句话里有密钥，没有补进去。请删掉再写')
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

/** 这个人交结果之前还没看过的补话；都看过为 null。一次放不下的先给最近的。 */
export function unseenNotes(events: readonly LedgerEvent[], who: string): NotesUnread | null {
  const unread = unreadNotes(events, who)
  const last = unread.at(-1)
  return last === undefined
    ? null
    : {
        notes: latestNotes(unread.map((n) => n.payload.text)),
        seen_note: last.payload.note_id,
      }
}

/** 最近的几条，不超过条数和字数；一条最长也就这么多字，所以至少有一条。 */
function latestNotes(texts: readonly string[], fits: (kept: string[]) => boolean = () => true) {
  let kept: string[] = []
  let chars = 0
  for (const text of texts.toReversed()) {
    chars += codePoints(text)
    const next = [text, ...kept]
    if (next.length > NOTES_UNREAD_MAX || chars > NOTES_UNREAD_CHARS_MAX || !fits(next)) break
    kept = next
  }
  return kept
}

/** 一张任务上点过的头、补过的话、要使用者看的原因：任务页和对话里的卡片用同一份。 */
export interface TaskTalk {
  /** 每一次申请，从旧到新。 */
  approvals: Approval[]
  /** 在等使用者看的那份，因为重要动作要看：每条一个原因。 */
  concerns: ActsConcern[]
  /** 补过的话，从旧到新；`seen` 是接着做的那个人看过没有。 */
  notes: { note_id: string; text: string; at: string; from: 'owner' | 'entry'; seen: boolean }[]
  /** 不能补话的原因，直接显示；能补是 null。 */
  note_refusal: string | null
}

export function talkOf(task: TaskView, events: readonly LedgerEvent[]): TaskTalk {
  const verdict = task.status === 'verifying' ? submittedVerdict(events) : null
  const { read } = notesFor(task, events)
  const notes = events.filter((e): e is Noted => e.type === 'task.noted')
  return {
    approvals: approvalsOf(events),
    concerns: verdict?.kind === 'owner' ? verdict.concerns : [],
    // 看过的总是更早的那些：看到哪一条，它之前的也都看过。
    notes: notes.map((n, i) => ({
      note_id: n.payload.note_id,
      text: n.payload.text,
      at: n.ts,
      from: n.actor === USER_ACTOR ? 'owner' : 'entry',
      seen: i < read,
    })),
    note_refusal: noteClosed(task),
  }
}

// ---------- 任务说明里的两段 ----------

/**
 * 说明里的 `approval` 和 `notes`：没问过也没补过就没有。补话给这次领取之前没看过的，加上领取之后又补的；
 * 换了人攒得太多时先给最近的。使用者的话不截短，点头那一段在剩下的地方里放。
 */
export function talkBrief(
  task: TaskView,
  claim: Pick<ClaimView, 'claim_id' | 'claimant'>,
  events: readonly LedgerEvent[],
  room: number,
): BriefExtra | null {
  const approvals = approvalsOf(events)
  const notes = events.filter((e): e is Noted => e.type === 'task.noted')
  if (approvals.length === 0 && notes.length === 0) return null
  const found = events.findIndex(
    (e) =>
      ((e.type === 'task.claimed' || e.type === 'task.reclaimed') &&
        e.payload.claim_id === claim.claim_id) ||
      (e.type === 'task.handed_off' && e.payload.to_claim?.claim_id === claim.claim_id),
  )
  const taken = Math.max(0, found)
  const given = [
    ...unreadNotes(events.slice(0, taken), claim.claimant),
    ...events.slice(taken).filter((e): e is Noted => e.type === 'task.noted'),
  ].map((n) => n.payload.text)
  const read = notes.length - given.length
  const target = talkTask(task, events)
  const part = (unread: readonly string[]) => ({ unread, more: given.length - unread.length, read })
  const unread = latestNotes(given, (kept) => talkRoom(target, approvals, part(kept)) >= 0)
  const shown = notesSection(part(unread))
  // 两段并在一起写：先扣掉补话和 `"approval":` 自己占的。
  const approval = layoutBriefApproval(
    askedApprovals(approvals),
    room - jsonBytes({ ...shown, approval: null }) + jsonBytes(null),
  )
  return { ...(approval === null ? {} : { approval }), ...shown }
}

/** 点头和补话的接入点：只往说明里加这两段，别的都不管。 */
export const talkHooks = (ledger: Pick<LedgerStore, 'taskEvents'>): DeliveryHooks => ({
  beforeTasks: () => null,
  refuse: () => null,
  briefExtra: (task, claim, room) => talkBrief(task, claim, ledger.taskEvents(task.id), room),
  prepareSettle: async () => null,
})
