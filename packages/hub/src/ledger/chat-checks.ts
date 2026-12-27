import {
  CHAT_MSGS_MAX,
  type ChatDone,
  type ChatEnd,
  type ChatRequeue,
  type Credential,
  ENTRY_HELD_MSGS_MAX,
  type EventOf,
  type EventPayload,
  fail,
  type LedgerEvent,
  type LedgerEventDraft,
  mergeMsgs,
  parseRoleActor,
  type Result,
  roleActor,
  type SqlValue,
  type TaskBasis,
  USER_ACTOR,
} from '@raindown/core'
import { CHAT_EVENTS, type ChatTurnRow, createChatQueries, newMessages } from './chat.ts'

/**
 * 对话的账本核对（add-conversation 2.2–2.4），`store.ts` 已经接好。`structure` 写入与重放共用：只看此前的事实
 * 和事件自己的时间，不读文件、当前配置和时钟；`bound` 是序号上界，按事件表核对时只看它之前的。
 *
 * 一批里的先后：先写做的事（建任务、补话、停），再写 `chat.ended`，最后写重新排队的 `chat.sent`。
 * 谁此刻是总入口账本不知道，只认领取时写下的 `entry`。
 */
export interface ChatChecks {
  structure(draft: LedgerEventDraft, ts: string, bound: number): Result<never> | null
  /** 只在写入收口核：要一起写的都在这一批里。 */
  finishBatch(written: readonly LedgerEvent[]): Result<never> | null
}

type Failure = Result<never> | null
type Draft<T extends LedgerEventDraft['type']> = Extract<LedgerEventDraft, { type: T }>

const invalid = (message: string) => fail('failure', 'invalid_event', message)
const wrongWriter = (type: string, want: string, actor: string) =>
  fail('failure', 'actor_mismatch', `${type} 只接受 ${want} 写入（实际为 ${actor}）`, {
    type,
    actor,
  })
const same = (a: readonly number[], b: readonly number[]) =>
  JSON.stringify(mergeMsgs(a)) === JSON.stringify(mergeMsgs(b))
const within = (part: readonly number[], whole: readonly number[]) =>
  part.every((n) => whole.includes(n))
const without = (msgs: readonly number[], gone: readonly number[]) =>
  msgs.filter((n) => !gone.includes(n))
const msgsOf = (done: readonly ChatDone[] | undefined) => (done ?? []).flatMap((d) => d.msgs)

/** 重新排队的每种原因，来源那一轮得是怎么结束的。 */
const REQUEUE_AFTER: Readonly<Record<ChatRequeue['why'], readonly ChatEnd[]>> = {
  moved: ['moved'],
  rest: ['tasked'],
  again: ['failed', 'expired'],
}
/** 总入口取走以后，出过这些事的任务就算变过了：换人、交了、退回、结束了又重来。 */
const TASK_CHANGED = `('task.created', 'task.handed_off', 'task.submitted', 'task.returned',
  'task.requeued', 'task.failed')`

export function createChatChecks(q: {
  get: <T>(sql: string, ...params: SqlValue[]) => T | undefined
  all: <T>(sql: string, ...params: SqlValue[]) => T[]
  credentialProblem: (actor: string, cred: Credential) => string | null
}): ChatChecks {
  const { turn, turns, last, nextNo, held } = createChatQueries(q)

  /** 对话还在、项目对得上。 */
  const chatProblem = (chat_id: string, workspace: string, bound: number): Failure => {
    const at = last(chat_id, bound)
    if (at === undefined || at.type === 'chat.deleted')
      return fail('failure', 'not_found', '没有这个对话')
    return at.workspace === workspace ? null : invalid('这个对话属于另一个项目')
  }
  /** 还没结束的那一轮。 */
  const openTurn = (p: { chat_id: string; turn_id: string }): ChatTurnRow | null => {
    const t = turn(p.turn_id)
    return t !== null && t.chat_id === p.chat_id && t.state !== 'ended' ? t : null
  }
  const endOf = (t: ChatTurnRow, bound: number): EventPayload<'chat.ended'> => {
    const row = q.get<{ payload_json: string }>(
      `SELECT payload_json FROM events WHERE ${CHAT_EVENTS}
         AND json_extract(payload_json, '$.chat_id') = ? AND seq < ? AND type = 'chat.ended'
         AND json_extract(payload_json, '$.turn_id') = ?`,
      t.chat_id,
      bound,
      t.turn_id,
    )
    return JSON.parse((row as { payload_json: string }).payload_json)
  }

  // ---------- chat.sent ----------

  /** 重新排队的：来源真有那一轮和那几句，一句不多一句不少，而且只排过这一次。 */
  function requeueProblem(p: EventPayload<'chat.sent'>, from: ChatRequeue, bound: number): Failure {
    const src = turn(from.turn_id)
    if (src === null || src.chat_id !== p.chat_id) return invalid('来源那一轮不在这个对话里')
    if (src.how === null || !REQUEUE_AFTER[from.why].includes(src.how))
      return invalid('来源那一轮不是这样结束的')
    if ((from.why === 'moved') === (src.role === p.to))
      return invalid(
        from.why === 'moved' ? '改发要换一个 bot' : '剩下的和再问一次的，只能发给原来的 bot',
      )
    const again = q.get(
      `SELECT 1 FROM events WHERE ${CHAT_EVENTS} AND json_extract(payload_json, '$.chat_id') = ?
         AND seq < ? AND json_extract(payload_json, '$.from.turn_id') = ? LIMIT 1`,
      p.chat_id,
      bound,
      from.turn_id,
    )
    if (again !== undefined) return invalid('来源那一轮已经重新排过了')
    const want = from.why === 'rest' ? without(src.msgs, msgsOf(endOf(src, bound).done)) : src.msgs
    return same(p.msgs, want) ? null : invalid('重新排的和来源那一轮的几句对不上')
  }

  function sent(d: Draft<'chat.sent'>, ts: string, bound: number): Failure {
    const p = d.payload
    if (d.actor !== USER_ACTOR) return wrongWriter(d.type, USER_ACTOR, d.actor)
    const first = last(p.chat_id, bound) === undefined
    if (!first) {
      const chat = chatProblem(p.chat_id, d.workspace as string, bound)
      if (chat !== null) return chat
    }
    if (p.wake_plan !== undefined && p.wake_plan.role !== p.to)
      return invalid('叫醒计划的角色必须是收件的 bot')
    // 一次请求写出的几条在同一批里，时间相同；别的时候再见到同一个重发号，就是重复送达。
    const before = q.get<{ ts: string }>(
      `SELECT ts FROM events WHERE type = 'chat.sent' AND json_extract(payload_json, '$.key') = ?
         AND seq < ? ORDER BY seq DESC LIMIT 1`,
      p.key,
      bound,
    )
    if (before !== undefined && before.ts !== ts) return invalid('这个重发号已经用过')

    const open = turns({ chat_id: p.chat_id, role: p.to }).filter((t) => t.state !== 'ended')
    const waiting = open.find((t) => t.state === 'waiting')
    const at = turn(p.turn_id)
    if (waiting !== undefined) {
      if (waiting.turn_id !== p.turn_id) return invalid('它还有一轮没取走，要并进那一轮')
    } else if (at !== null) {
      const merges = at.chat_id === p.chat_id && at.role === p.to && at.state === 'claimed'
      if (!merges || !at.entry) return invalid('这一轮已经取走或结束了，要另起一轮')
    }

    if (p.from !== undefined) {
      const from = first ? invalid('来源那一轮不在这个对话里') : requeueProblem(p, p.from, bound)
      if (from !== null) return from
    } else {
      const n = Math.max(...p.msgs)
      if (n !== nextNo(p.chat_id, bound)) return invalid('新的一句要接着编号')
      if (p.refs.some((r) => r >= n)) return invalid('转的话不在这个对话里')
      const more = without(p.msgs, [n])
      if (more.length > 0 && !same(more, held(p.chat_id, bound)))
        return invalid('除了新的一句，只能带上问回来还挂着的，而且要全带上')
    }
    return mergeMsgs(p.msgs, ...open.map((t) => t.msgs)).length > CHAT_MSGS_MAX
      ? invalid(`没得到回话的最多 ${CHAT_MSGS_MAX} 句`)
      : null
  }

  // ---------- chat.claimed ----------

  function claimed(d: Draft<'chat.claimed'>, ts: string, bound: number): Failure {
    const p = d.payload
    if (d.actor !== roleActor(p.role)) return wrongWriter(d.type, '领取的那个角色', d.actor)
    const cred = q.credentialProblem(d.actor, p.credential)
    if (cred !== null) return invalid(cred)
    const t = openTurn(p)
    if (t === null || t.role !== p.role) return invalid('这一轮不在等这个角色')
    if (t.state === 'claimed' && Date.parse(ts) >= Date.parse(t.due_at as string))
      return invalid('上一次领取已经到期，要先记到期')
    if (turns({ role: p.role, state: 'claimed' }).some((x) => x.turn_id !== t.turn_id))
      return invalid('一个 bot 同时只回一轮')
    if (Date.parse(p.due_at) <= Date.parse(ts)) return invalid('到期的时刻必须在领取之后')
    const used = q.get(
      `SELECT 1 FROM events WHERE ${CHAT_EVENTS} AND json_extract(payload_json, '$.chat_id') = ?
         AND seq < ? AND type = 'chat.claimed' AND json_extract(payload_json, '$.claim_id') = ?`,
      p.chat_id,
      bound,
      p.claim_id,
    )
    return used === undefined ? null : invalid('这个领取编号用过了')
  }

  // ---------- chat.ended ----------

  /** 写着做了的那一件，这次领取之后真的做了：同一个对话、同样几句、同一个角色。 */
  function doneProblem(t: ChatTurnRow, how: ChatEnd, one: ChatDone, bound: number): Failure {
    const lie = invalid(`${one.op} 写的那张任务，和这几句对不上`)
    if (one.op === 'attach' || one.op === 'stop') {
      const hit = q.all<{ basis: string | null }>(
        `SELECT json_extract(payload_json, '$.basis') AS basis FROM events
          WHERE task_id = ? AND type = ? AND actor = ? AND seq > ? AND seq < ?`,
        one.task as string,
        one.op === 'attach' ? 'task.noted' : 'task.cancelled',
        roleActor(t.role),
        t.claimed_seq as number,
        bound,
      )
      return hit.some(({ basis }) => {
        const b = basis === null ? null : (JSON.parse(basis) as { chat_id: string; msgs: number[] })
        return b?.chat_id === t.chat_id && same(b.msgs, one.msgs)
      })
        ? null
        : lie
    }
    const row = createdOf(one.task as string, bound)
    if (row === null || row.workspace !== t.workspace) return lie
    const { basis } = row
    if (basis.chat_id !== t.chat_id) return lie
    // 使用者转成任务的，一张可以用上好几轮里的话；这一轮选中了哪几句要写全。
    if (how === 'tasked')
      return basis.via === 'owner' &&
        same(
          one.msgs,
          t.msgs.filter((n) => basis.msgs.includes(n)),
        )
        ? null
        : lie
    const via = one.op === 'start' ? 'self' : 'entry'
    return basis.via === via &&
      row.actor === roleActor(t.role) &&
      row.seq > (t.claimed_seq as number) &&
      same(basis.msgs, one.msgs)
      ? null
      : lie
  }
  /** 从对话起的那条建单；不是从对话来的为 null。 */
  function createdOf(task_id: string, bound: number) {
    const r = q.get<{ seq: number; actor: string; workspace: string; basis: string | null }>(
      `SELECT seq, actor, workspace, json_extract(payload_json, '$.basis') AS basis FROM events
        WHERE task_id = ? AND type = 'task.created' AND seq < ?`,
      task_id,
      bound,
    )
    if (r === undefined || r.basis === null) return null
    const basis = JSON.parse(r.basis) as TaskBasis
    return basis.kind === 'chat' ? { ...r, basis } : null
  }

  function ended(d: Draft<'chat.ended'>, ts: string, bound: number): Failure {
    const p = d.payload
    const t = openTurn(p)
    if (t === null) return invalid('这一轮不在了，或已经结束')
    const due = t.due_at !== null && Date.parse(ts) >= Date.parse(t.due_at)
    if (p.how === 'expired') {
      if (d.actor !== 'hub') return wrongWriter('到期', 'hub', d.actor)
      return t.state === 'claimed' && due ? null : invalid('还没到期')
    }
    if (p.claim_id === undefined) {
      if (d.actor !== USER_ACTOR) return wrongWriter(d.type, USER_ACTOR, d.actor)
    } else {
      if (d.actor !== roleActor(t.role)) return wrongWriter(d.type, '领取的那个角色', d.actor)
      // 被接手、并进了新的话、到了期，都是这一句：不说这一轮后来怎样了。
      if (t.state !== 'claimed' || t.claim_id !== p.claim_id || due)
        return fail('failure', 'claim_inactive', '这次领取已经失效，请停手')
    }
    const nos = newMessages(d.type, p)
    const next = nextNo(p.chat_id, bound)
    if (nos.some((n, i) => n !== next + i)) return invalid('说的话要接着编号')

    const about = msgsOf(p.done)
    if (!within(about, t.msgs)) return invalid('依据的话不在这一轮里')
    if (p.how === 'routed') {
      if (!t.entry) return invalid('只有总入口的那一包能这样回')
      const missed = without(t.msgs, about)
      if (missed.length > 0) return invalid(`第 ${missed.join('、')} 句没有去向`)
      const asked = (p.done ?? []).filter((x) => x.op === 'ask').flatMap((x) => x.msgs)
      if (asked.length > 0 && mergeMsgs(held(p.chat_id, bound), asked).length > ENTRY_HELD_MSGS_MAX)
        return invalid(`问回来还挂着的最多 ${ENTRY_HELD_MSGS_MAX} 句`)
    }
    if (p.how === 'started' && !same(about, t.msgs))
      return invalid('自己起的任务，要依据这一轮的每一句')
    const seen = new Set<string>()
    for (const one of p.done ?? []) {
      if (one.task === undefined) continue
      const lie = doneProblem(t, p.how, one, bound)
      if (lie !== null) return lie
      if (one.op === 'dispatch') {
        if (seen.has(one.task)) return invalid('一次派活只对应一张任务')
        seen.add(one.task)
      }
    }
    return null
  }

  // ---------- 总入口补进、停掉 ----------

  /** 角色写的补话和取消，要指得出是哪一轮的哪几句，而且只能动自己在这个对话里派出去、此后没变过的（D8）。 */
  function acted(d: Draft<'task.noted' | 'task.cancelled'>, ts: string, bound: number): Failure {
    const basis = d.payload.basis
    const role = parseRoleActor(d.actor)
    if (basis === undefined)
      return role === null || d.type === 'task.cancelled'
        ? null
        : invalid('总入口补的话，要写明依据哪几句')
    if (role === null) return invalid('依据哪几句只有总入口写')
    const t = turns({ chat_id: basis.chat_id, role, state: 'claimed' })[0]
    if (!t?.entry || Date.parse(ts) >= Date.parse(t.due_at as string))
      return invalid('它此刻没有在回这个对话，或者不是总入口的那一包')
    if (!within(basis.msgs, t.msgs)) return invalid('依据的话不在这一轮里')
    const task = createdOf(d.task_id as string, bound)
    if (
      task?.basis.via !== 'entry' ||
      task.basis.chat_id !== basis.chat_id ||
      task.actor !== d.actor
    )
      return invalid('只能动自己在这个对话里派出去的任务')
    const changed = q.get(
      `SELECT 1 FROM events WHERE task_id = ? AND seq > ? AND seq < ? AND type IN ${TASK_CHANGED} LIMIT 1`,
      d.task_id as string,
      t.claimed_seq as number,
      bound,
    )
    const handedIn = q.get(
      `SELECT 1 FROM tasks WHERE id = ? AND status = 'verifying'`,
      d.task_id as string,
    )
    return changed === undefined && handedIn === undefined
      ? null
      : invalid('这张任务刚才变了，请带着编号重领一次再决定')
  }

  return {
    structure(draft, ts, bound) {
      switch (draft.type) {
        case 'task.noted':
        case 'task.cancelled':
          return acted(draft, ts, bound)
        case 'chat.sent':
          return sent(draft, ts, bound)
        case 'chat.claimed':
        case 'chat.ended':
        case 'chat.deleted': {
          const chat = chatProblem(draft.payload.chat_id, draft.workspace as string, bound)
          if (chat !== null) return chat
          if (draft.type === 'chat.claimed') return claimed(draft, ts, bound)
          if (draft.type === 'chat.ended') return ended(draft, ts, bound)
          return draft.actor === USER_ACTOR
            ? null
            : wrongWriter(draft.type, USER_ACTOR, draft.actor)
        }
        default:
          return null
      }
    },
    finishBatch(written) {
      const of = <T extends LedgerEvent['type']>(type: T) =>
        written.filter((e): e is EventOf<T> => e.type === type)
      const requeued = new Set(of('chat.sent').map((e) => e.payload.from?.turn_id))
      const ends = of('chat.ended')
      for (const { payload: p } of ends) {
        const left =
          p.how === 'moved' ||
          (p.how === 'tasked' &&
            without((turn(p.turn_id) as ChatTurnRow).msgs, msgsOf(p.done)).length > 0)
        if (left && !requeued.has(p.turn_id))
          return invalid('没处理的话要在同一批里重新排队，不能丢下')
        if (
          p.how === 'tasked' &&
          !written.some((e) => e.type === 'task.created' && e.task_id === p.done?.[0]?.task)
        )
          return invalid('转成任务的，要和建任务一起写')
      }
      const done = new Set(
        ends.flatMap((e) => e.payload.done ?? []).map((d) => `${d.op} ${d.task}`),
      )
      for (const e of [...of('task.noted'), ...of('task.cancelled')])
        if (
          e.payload.basis !== undefined &&
          !done.has(`${e.type === 'task.noted' ? 'attach' : 'stop'} ${e.task_id}`)
        )
          return invalid('总入口补进、停掉的，要和它那一轮的结束一起写')
      return null
    },
  }
}
