import {
  APPROVALS_OPEN_MAX,
  type ApprovalVoid,
  codePoints,
  type EventOf,
  type EventPayload,
  type EventType,
  type LedgerEvent,
  noteCharsLeft,
  parseRoleActor,
  USER_ACTOR,
} from '@raindown/core'
import type { Approval, ApprovalsOf } from '../delivery/approval.ts'

/**
 * 点头和补话从任务事件算出来的结果，与账本的核对（add-conversation D11、D13）。都是纯函数：
 * 账本写入、重放和交付服务、页面用的是同一份。返回的说明里不带编号，会原样到 bot 手里。
 */

/** 这条事件让在等的、同意了还没用的从此不算；不影响的为 null。 */
function voids(e: LedgerEvent): ApprovalVoid | null {
  switch (e.type) {
    case 'task.returned':
      return 'returned'
    case 'task.requeued':
      return e.payload.reason === 'owner_return' || e.payload.reason === 'flow_rework'
        ? 'returned'
        : null
    case 'task.failed':
      return 'failed'
    // 被取代、随试一试结束的，和取消一样不会再做。
    case 'task.cancelled':
    case 'task.auto_closed':
    case 'task.trial_finished':
      return 'cancelled'
    case 'task.handed_off':
      return e.payload.mode === 'release' ? 'released' : 'handed_off'
    default:
      return null
  }
}

const isOpen = (a: Approval) => a.state === 'waiting' || a.state === 'agreed'

export const approvalsOf: ApprovalsOf = (events) => {
  const out: Approval[] = []
  const close = (why: ApprovalVoid, which: (a: Approval) => boolean) => {
    for (const a of out) if (isOpen(a) && which(a)) Object.assign(a, { state: 'void', why })
  }
  for (const e of events) {
    if (e.type === 'task.blocked' && e.payload.approval !== undefined) {
      out.push({
        ...e.payload.approval,
        asked_at: e.ts,
        asked_seq: e.seq,
        note: null,
        state: 'waiting',
      })
    } else if (e.type === 'task.unblocked' && e.payload.approval !== undefined) {
      const { approval_id, decision, note = null } = e.payload.approval
      const a = out.find((x) => x.approval_id === approval_id)
      if (a) Object.assign(a, { state: decision, note })
    } else if (e.type === 'task.noted') {
      close('note', (a) => a.state === 'agreed')
    } else if (e.type === 'task.submitted') {
      const did = new Set(e.payload.did?.map((d) => ('approval_id' in d ? d.approval_id : '')))
      for (const a of out)
        if (a.state === 'agreed' && did.has(a.approval_id)) Object.assign(a, { state: 'used' })
    } else if (e.type === 'task.approval_closed') {
      close('disconnected', (a) => e.payload.approval_ids.includes(a.approval_id))
    } else {
      const why = voids(e)
      if (why !== null) close(why, () => true)
    }
  }
  return out
}

/** 正在等点头的那一件；没有为 null。断开时关掉的不算在等。 */
export const waitingApproval = (events: readonly LedgerEvent[]): Approval | null =>
  approvalsOf(events).find((a) => a.state === 'waiting') ?? null

/**
 * `who`（经手的人；没人领、也没指给谁为 null）还没确认过的补话，从旧到新。只有它自己交结果时带回的
 * `seen_note` 算数，到那一条为止都算看过；领过几次、给过没有都不看。编号只和要确认的那一批正文一起给，
 * 而且从最早没确认的给起，所以带得出一批的编号，这一批和之前的就都给过它。
 */
export function unreadNotes(
  events: readonly LedgerEvent[],
  who: string | null,
): EventOf<'task.noted'>[] {
  let out: EventOf<'task.noted'>[] = []
  for (const e of events) {
    if (e.type === 'task.noted') out.push(e)
    else if (e.type === 'task.submitted' && e.actor === who) {
      const seen = out.findIndex((n) => n.payload.note_id === e.payload.seen_note)
      out = out.slice(seen + 1)
    }
  }
  return out
}

/** 使用者答过以后它还没重新领：这之前旧的领取编号只能报失败。 */
export function answeredSinceClaim(events: readonly LedgerEvent[]): boolean {
  const last = events.findLast(
    (e) =>
      e.type === 'task.claimed' ||
      e.type === 'task.reclaimed' ||
      e.type === 'task.handed_off' ||
      (e.type === 'task.unblocked' && e.payload.approval !== undefined),
  )
  return last?.type === 'task.unblocked'
}
const RECLAIM = '使用者已经答了，请重新领取再接着做'

// ---------- 核对：返回为什么不收，能收为 null ----------

type Check<T extends EventType> = (
  events: readonly LedgerEvent[],
  draft: { actor: string; payload: EventPayload<T> },
) => string | null

export function askProblem(
  events: readonly LedgerEvent[],
  draft: { actor: string; payload: EventPayload<'task.blocked'> },
  readonly: boolean,
): string | null {
  const { approval, report } = draft.payload
  if (approval === undefined) return '等点头要写明是哪一件'
  if (parseRoleActor(draft.actor) === null) return '只有 bot 要申请点头'
  if (readonly) return '这张是只读的，不能做这些事'
  const asked = events.filter(
    (e): e is EventOf<'task.blocked'> =>
      e.type === 'task.blocked' && e.payload.approval !== undefined,
  )
  if (asked.some((e) => e.payload.approval?.approval_id === approval.approval_id))
    return '这个点头编号用过了'
  // 按任务、角色、重发号认，换了会话也是同一次；换了人是新的。
  if (asked.some((e) => e.actor === draft.actor && e.payload.report?.key === report?.key))
    return '这个重发号已经问过了'
  return approvalsOf(events).filter(isOpen).length >= APPROVALS_OPEN_MAX
    ? `没用完的点头最多 ${APPROVALS_OPEN_MAX} 件`
    : null
}

export const decideProblem: Check<'task.unblocked'> = (events, { payload }) => {
  if (payload.reply_id !== undefined || payload.resumed !== undefined)
    return '点头的决定不能同时带回复或接着做'
  const now = waitingApproval(events)
  if (now === null) return '这一件已经关了，不用再点'
  return now.approval_id === payload.approval?.approval_id ? null : '在等的不是这一件'
}

export const closeProblem: Check<'task.approval_closed'> = (events, { payload }) => {
  const open = new Set(approvalsOf(events).flatMap((a) => (isOpen(a) ? [a.approval_id] : [])))
  return payload.approval_ids.every((id) => open.has(id)) ? null : '只能关在等的，和同意了还没用的'
}

/** 没确认过的补话放满了，写给使用者看。 */
export const NOTES_FULL = '补的话太多了，等它交上来再补，或停掉另派一张'

/** `reader` 是接着做的那个人，见 `unreadNotes`。依据哪几句由对话那边核。 */
export function noteProblem(
  events: readonly LedgerEvent[],
  draft: { actor: string; payload: EventPayload<'task.noted'> },
  reader: string | null,
): string | null {
  if (draft.actor !== USER_ACTOR && parseRoleActor(draft.actor) === null)
    return '补话只能由使用者或总入口写'
  if (events.some((e) => e.type === 'task.noted' && e.payload.note_id === draft.payload.note_id))
    return '这一条补话已经写过了'
  const left = noteCharsLeft(unreadNotes(events, reader).map((n) => n.payload.text))
  return codePoints(draft.payload.text) > left ? NOTES_FULL : null
}

export const submitProblem: Check<'task.submitted'> = (events, { actor, payload }) => {
  if (answeredSinceClaim(events)) return RECLAIM
  const unread = unreadNotes(events, actor)
  const last = unread.at(-1)?.payload.note_id
  if (last !== undefined && payload.seen_note !== last)
    return '有补话还没确认看过，看完带上编号再交'
  if (
    payload.seen_note !== undefined &&
    !events.some((e) => e.type === 'task.noted' && e.payload.note_id === payload.seen_note)
  )
    return '没有这一条补话'
  const asked = approvalsOf(events)
  return (payload.did ?? []).every(
    (d) => !('approval_id' in d) || asked.some((a) => a.approval_id === d.approval_id),
  )
    ? null
    : '没有这个点头编号'
}

/** 再问一件之前也要先重新领。 */
export const blockProblem = (events: readonly LedgerEvent[]): string | null =>
  answeredSinceClaim(events) ? RECLAIM : null
