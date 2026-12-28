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
  type TaskView,
  taskAssignee,
  USER_ACTOR,
} from '@raindown/core'
import { arrivalOf, arrivalProblem } from './arrival.ts'
import { CHAT_EVENTS, type ChatTurnRow, createChatQueries, newMessages } from './chat.ts'

type Failure = Result<never> | null

/**
 * 对话的账本核对（add-conversation 2.2–2.4），`store.ts` 已经接好。`structure` 写入与重放共用：只看此前的事实
 * 和事件自己带的时间，不读文件、当前配置和时钟；`bound` 是序号上界，按事件表核对时只看它之前的。
 *
 * 一批里的先后：先写做的事（建任务、补话、停），再写 `chat.ended`，最后写重新排队的 `chat.sent`。
 * 谁此刻是总入口账本不知道，只认领取时写下的 `entry`。
 */
export interface ChatChecks {
  structure(draft: LedgerEventDraft, ts: string, bound: number): Failure
  /** 只在写入收口核：要一起写的都在这一批里。 */
  finishBatch(written: readonly LedgerEvent[]): Failure
  /** 重放完核一次：该重新排队的都排了。 */
  finishReplay(): Failure
}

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

/** 到没到期看到达的时刻；回完后的 30 秒从事件自己的时间算（D14）。 */
const arrivalFailure = (p: Parameters<typeof arrivalProblem>[0], ts: string): Failure => {
  const problem = arrivalProblem(p, ts)
  return problem === null ? null : invalid(problem)
}

/** 从对话来的才有依据的几句；别的来源为 null。 */
const chatBasis = (basis: TaskBasis | undefined) => (basis?.kind === 'chat' ? basis : null)

/** 重新排队的每种原因，来源那一轮得是怎么结束的。 */
const REQUEUE_AFTER: Readonly<Record<ChatRequeue['why'], readonly ChatEnd[]>> = {
  moved: ['moved'],
  rest: ['tasked'],
  again: ['failed', 'expired'],
}
/** 总入口取走以后，出过这些事的任务就算变过了：换人、交了、退回、结束了又重来。 */
export const TASK_CHANGED: readonly string[] = [
  'task.created',
  'task.handed_off',
  'task.submitted',
  'task.returned',
  'task.requeued',
  'task.failed',
]
/** 或者被派给的那个以外的人领走了：使用者自己接手、没指给谁的有人来领。 */
export const claimedByOther = (task: TaskView, e: LedgerEvent): boolean =>
  e.type === 'task.claimed' && e.actor !== `role:${taskAssignee(task)}`
const TASK_CHANGED_SQL = `(${TASK_CHANGED.map((t) => `'${t}'`).join(', ')})`

export function createChatChecks(q: {
  get: <T>(sql: string, ...params: SqlValue[]) => T | undefined
  all: <T>(sql: string, ...params: SqlValue[]) => T[]
  credentialProblem: (actor: string, cred: Credential) => string | null
  /** 正在写的这一批第一条的序号；重放时为 null。 */
  batchFrom: () => number | null
}): ChatChecks {
  const { turn, turns, last, nextNo, ownerMsgs, held } = createChatQueries(q)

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
    // 一次请求写出的几条在同一批里；别的时候再见到同一个重发号，就是重复送达。重放时不知道哪几条是一批，
    // 只能看时间：同一批的一定相同。
    const before = q.get<{ seq: number; ts: string }>(
      `SELECT seq, ts FROM events WHERE type = 'chat.sent' AND json_extract(payload_json, '$.key') = ?
         AND seq < ? ORDER BY seq DESC LIMIT 1`,
      p.key,
      bound,
    )
    const from = q.batchFrom()
    if (before !== undefined && (from === null ? before.ts !== ts : before.seq < from))
      return invalid('这个重发号已经用过')

    const open = turns({ chat_id: p.chat_id, role: p.to }).filter((t) => t.state !== 'ended')
    // 在等的、总入口取走还没回的，新话都并进去：后一种让那次领取作废，旧的一方交不上（D7）。
    const into = open.find((t) => t.state === 'waiting' || t.entry)
    if (into !== undefined) {
      if (into.turn_id !== p.turn_id)
        return invalid('它还有一轮没取走，或者正以总入口在回，要并进那一轮')
    } else if (turn(p.turn_id) !== null) return invalid('这一轮已经取走或结束了，要另起一轮')

    if (p.from !== undefined) {
      const src = first ? invalid('来源那一轮不在这个对话里') : requeueProblem(p, p.from, bound)
      if (src !== null) return src
    } else {
      const n = Math.max(...p.msgs)
      if (n !== nextNo(p.chat_id, bound)) return invalid('新的一句要接着编号')
      if (p.refs.some((r) => r >= n)) return invalid('转的话不在这个对话里')
      const more = without(p.msgs, [n])
      if (more.length > 0 && !same(more, held(p.chat_id, p.to, bound)))
        return invalid('除了新的一句，只能带上它自己问回来还挂着的，而且要全带上')
    }
    return mergeMsgs(p.msgs, ...open.map((t) => t.msgs)).length > CHAT_MSGS_MAX
      ? invalid(`没得到回话的最多 ${CHAT_MSGS_MAX} 句`)
      : null
  }

  // ---------- chat.claimed ----------

  function claimed(d: Draft<'chat.claimed'>, ts: string, bound: number): Failure {
    const p = d.payload
    if (d.actor !== roleActor(p.role)) return wrongWriter(d.type, '领取的那个角色', d.actor)
    const early = arrivalFailure(p, ts)
    if (early !== null) return early
    const arrived = arrivalOf(p, ts)
    const cred = q.credentialProblem(d.actor, p.credential)
    if (cred !== null) return invalid(cred)
    const t = openTurn(p)
    if (t === null || t.role !== p.role) return invalid('这一轮不在等这个角色')
    if (t.state === 'claimed' && arrived >= Date.parse(t.due_at as string))
      return invalid('上一次领取已经到期，要先记到期')
    if (turns({ role: p.role, state: 'claimed' }).some((x) => x.turn_id !== t.turn_id))
      return invalid('一个 bot 同时只回一轮')
    // 别的几句可能已经另起一轮在等了，这时换成总入口的一包，新话就没有唯一该并进的一轮。
    if (t.state === 'claimed' && p.entry && !t.entry)
      return invalid('接手普通的一轮，不能换成总入口的那一包')
    if (Date.parse(p.due_at) <= arrived) return invalid('到期的时刻必须在领取之后')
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
    const basis = chatBasis(JSON.parse(r.basis) as TaskBasis)
    return basis === null ? null : { ...r, basis }
  }

  function ended(d: Draft<'chat.ended'>, ts: string, bound: number): Failure {
    const p = d.payload
    const t = openTurn(p)
    if (t === null) return invalid('这一轮不在了，或已经结束')
    const early = arrivalFailure(p, ts)
    if (early !== null) return early
    const due = t.due_at !== null && arrivalOf(p, ts) >= Date.parse(t.due_at)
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
      if (
        asked.length > 0 &&
        mergeMsgs(held(p.chat_id, t.role, bound), asked).length > ENTRY_HELD_MSGS_MAX
      )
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

  // ---------- 从对话起的任务 ----------

  /** 对话已经在账本里的：没删、同一个项目；使用者转成任务的，依据只能是他自己说过的句子。 */
  function created(d: Draft<'task.created'>, bound: number): Failure {
    const basis = chatBasis(d.payload.basis)
    if (basis === null || last(basis.chat_id, bound) === undefined) return null
    const chat = chatProblem(basis.chat_id, d.workspace as string, bound)
    if (chat !== null) return chat
    if (basis.via !== 'owner') return null
    const own = ownerMsgs(basis.chat_id, bound)
    return basis.msgs.every((n) => own.has(n))
      ? null
      : invalid('转成任务的依据只能是使用者自己说过的句子')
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
    const early = arrivalFailure(basis, ts)
    if (early !== null) return early
    const t = turns({ chat_id: basis.chat_id, role, state: 'claimed' })[0]
    if (!t?.entry || arrivalOf(basis, ts) >= Date.parse(t.due_at as string))
      return invalid('它此刻没有在回这个对话，或者不是总入口的那一包')
    if (!within(basis.msgs, t.msgs)) return invalid('依据的话不在这一轮里')
    const task = createdOf(d.task_id as string, bound)
    if (
      task?.basis.via !== 'entry' ||
      task.basis.chat_id !== basis.chat_id ||
      task.workspace !== t.workspace ||
      task.actor !== d.actor
    )
      return invalid('只能动自己在这个对话里派出去的任务')
    const changed = q.get(
      `SELECT 1 FROM events e JOIN tasks t ON t.id = e.task_id
        WHERE e.task_id = ? AND e.seq > ? AND e.seq < ? AND (e.type IN ${TASK_CHANGED_SQL}
          OR (e.type = 'task.claimed' AND e.actor IS NOT 'role:' || t.assignee)) LIMIT 1`,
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

  // ---------- 一批写完以后 ----------

  /** 这一轮结束时丢下的话：改发的全部，转成任务没选中的。 */
  const dropped = (t: ChatTurnRow, done: readonly ChatDone[] | undefined) =>
    t.how === 'moved' || (t.how === 'tasked' && without(t.msgs, msgsOf(done)).length > 0)
  const LEFT_BEHIND = '没处理的话要在同一批里重新排队，不能丢下'

  /** 做的一件事：操作、任务、哪几句。 */
  type Deed = { task: string; what: string }
  const deed = (op: string, task: string | undefined, msgs: readonly number[]): Deed => ({
    task: task as string,
    what: `${op} ${mergeMsgs(msgs).join(',')}`,
  })
  /** 按任务归在一起比；同一张任务上的先后不动，不同任务之间不管先后。 */
  const byTask = (deeds: readonly Deed[]) =>
    JSON.stringify([...deeds].sort((a, b) => (a.task < b.task ? -1 : a.task > b.task ? 1 : 0)))
  const DEED_OPS: readonly ChatDone['op'][] = ['start', 'dispatch', 'attach', 'stop']
  /** 角色从对话做的那件事；不是的为 null。编号对不上任何对话的建单不管。 */
  function deedOf(e: LedgerEvent): { chat_id: string; did: Deed } | null {
    if (e.type === 'task.noted' || e.type === 'task.cancelled') {
      const { basis } = e.payload
      if (basis === undefined) return null
      const op = e.type === 'task.noted' ? 'attach' : 'stop'
      return { chat_id: basis.chat_id, did: deed(op, e.task_id, basis.msgs) }
    }
    if (e.type !== 'task.created') return null
    const basis = createdOf(e.task_id as string, e.seq + 1)?.basis
    if (basis === undefined || basis.via === 'owner' || last(basis.chat_id) === undefined)
      return null
    const op = basis.via === 'self' ? 'start' : 'dispatch'
    return { chat_id: basis.chat_id, did: deed(op, e.task_id, basis.msgs) }
  }

  /**
   * 做的和报的逐条对上：一个角色同时只回一轮，所以它做的每件事都归当时那一次领取，要由那一次领取的结束
   * 报出来；还没报就又领了（接手，或换了一轮），前面做的就没有着落。多做、少做、句子不同、同一张任务上
   * 先后不同、没有结束，都对不上。
   */
  function deedsProblem(written: readonly LedgerEvent[]): Failure {
    const undone = new Map<string, Deed[]>()
    const wrong = invalid(
      '总入口派的、补的、停的和 bot 自己起的，要和它那一轮的结束一起写，逐条对上',
    )
    for (const e of written) {
      const one = deedOf(e)
      if (one !== null) {
        const at = `${e.actor} ${one.chat_id}`
        undone.set(at, [...(undone.get(at) ?? []), one.did])
      } else if (e.type === 'chat.claimed') {
        if (undone.has(`${e.actor} ${e.payload.chat_id}`)) return wrong
      } else if (e.type === 'chat.ended') {
        const at = `${e.actor} ${e.payload.chat_id}`
        const said = (e.payload.done ?? [])
          .filter((d) => DEED_OPS.includes(d.op))
          .map((d) => deed(d.op, d.task, d.msgs))
        if (byTask(undone.get(at) ?? []) !== byTask(said)) return wrong
        undone.delete(at)
      }
    }
    return undone.size > 0 ? wrong : null
  }

  /** 使用者转成任务的：选中的句子落在哪几轮，没结束的都要在这一批里随它结束。 */
  function taskedProblem(written: readonly LedgerEvent[]): Failure {
    const ended = new Map(
      written.flatMap((e) => (e.type === 'chat.ended' ? [[e.payload.turn_id, e.payload]] : [])),
    )
    for (const e of written) {
      if (e.type !== 'task.created') continue
      const basis = createdOf(e.task_id as string, e.seq + 1)?.basis
      if (basis?.via !== 'owner') continue
      for (const t of turns({ chat_id: basis.chat_id })) {
        if (!t.msgs.some((n) => basis.msgs.includes(n))) continue
        const end = ended.get(t.turn_id)
        if (end === undefined ? t.state !== 'ended' : end.done?.[0]?.task !== e.task_id)
          return invalid('选中的话所在的、还没回的几轮，都要一起结束')
      }
    }
    return null
  }

  return {
    structure(draft, ts, bound) {
      switch (draft.type) {
        case 'task.created':
          return created(draft, bound)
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
      const chats = written.flatMap((e) => {
        if (e.type.startsWith('chat.')) return [(e as EventOf<'chat.sent'>).payload.chat_id]
        const one = e.type === 'task.created' ? createdOf(e.task_id as string, e.seq + 1) : null
        return one === null ? [] : [one.basis.chat_id]
      })
      for (const e of written)
        if (e.type === 'chat.deleted' && chats.filter((id) => id === e.payload.chat_id).length > 1)
          return invalid('删对话要单独写，不能和这个对话的别的事一起')
      const requeued = new Set(
        written.flatMap((e) => (e.type === 'chat.sent' ? [e.payload.from?.turn_id] : [])),
      )
      for (const e of written) {
        if (e.type !== 'chat.ended') continue
        const p = e.payload
        if (dropped(turn(p.turn_id) as ChatTurnRow, p.done) && !requeued.has(p.turn_id))
          return invalid(LEFT_BEHIND)
        if (
          p.how === 'tasked' &&
          !written.some((x) => x.type === 'task.created' && x.task_id === p.done?.[0]?.task)
        )
          return invalid('转成任务的，要和建任务一起写')
      }
      return deedsProblem(written) ?? taskedProblem(written)
    },
    finishReplay() {
      const requeued = new Set(
        q
          .all<{ id: string }>(
            `SELECT json_extract(payload_json, '$.from.turn_id') AS id FROM events
              WHERE ${CHAT_EVENTS} AND type = 'chat.sent'
                AND json_type(payload_json, '$.from') IS NOT NULL`,
          )
          .map((r) => r.id),
      )
      const left = turns({ state: 'ended' }).some(
        (t) =>
          (t.how === 'moved' || t.how === 'tasked') &&
          !requeued.has(t.turn_id) &&
          dropped(t, endOf(t, Number.MAX_SAFE_INTEGER).done),
      )
      return left ? invalid(LEFT_BEHIND) : null
    },
  }
}
