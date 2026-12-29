import { isDeepStrictEqual } from 'node:util'
import {
  CHAT_MSGS_MAX,
  CHAT_OVERDUE_MINUTES,
  CHAT_SLOW_SECONDS,
  type ChatRequeue,
  chatRoom,
  type EventOf,
  type LedgerEvent,
  listPrincipals,
  mergeMsgs,
  ok,
  type Principal,
  parseRoleActor,
  type Result,
  taskStageNote,
  USER_ACTOR,
  wakeResultPhrase,
} from '@raindown/core'
import type { DeliveryHooks } from '../delivery/hooks.ts'
import { talkOf } from '../delivery/notes.ts'
import { waitingApproval } from '../ledger/approvals.ts'
import type { ChatText, ChatTextInput } from '../ledger/chat.ts'
import type { EventInput } from '../ledger/store.ts'
import { taskKeyPrefix } from '../ledger/task-rules.ts'
import { readTaskStage, settlingOf } from '../ledger/task-stage.ts'
import { createClaims } from './claim.ts'
import {
  bad,
  type ChatContext,
  type ChatServiceDeps,
  gone,
  hasSecret,
  isEntryNow,
  newChatId,
  newTurnId,
  notifiable,
  notWritten,
  refuse,
  reused,
  sentKey,
  stale,
  wakePlanFor,
} from './context.ts'
import { EXPIRED_REASON, expireTurns } from './expiry.ts'
import {
  type ChatFacts,
  chatFacts,
  plannedFor,
  refsOf,
  roleIn,
  type TurnFacts,
  textOf,
  textsOf,
  turnOfMsg,
} from './facts.ts'
import { createTaskMaker } from './new-task.ts'
import { createReports } from './report.ts'
import type {
  ChatCard,
  ChatMessage,
  ChatService,
  ChatSummary,
  ChatTurn,
  ChatTurnView,
} from './types.ts'

/**
 * 对话服务（add-conversation 第 3 节）：使用者这一头的发话、改发、再问、停、转成任务、删，和页面要的数据；
 * bot 那一头在 `claim.ts`、`report.ts`。
 *
 * 只有建任务前要等文件，其余从读到写都是同步的一段：核过的事写下之前不会变。要等的，等完重新读一遍再核。
 */

const SECOND = 1000
const EXCERPT_MAX = 60

/** 分组，按第一次出现的先后。 */
function groupBy<T>(items: readonly T[], keyOf: (item: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>()
  for (const x of items) out.set(keyOf(x), [...(out.get(keyOf(x)) ?? []), x])
  return out
}

/** 这个 bot 在这个对话里没结束的几轮，给它排话时只看这几样。 */
type Open = Pick<ChatTurn, 'turn_id' | 'role' | 'state' | 'entry'>

export function createChatService(deps: ChatServiceDeps): ChatService {
  const d: ChatContext = { ...deps, taskMaker: createTaskMaker(deps) }
  const { ledger, now } = d

  const openOf = (c: ChatFacts | null, role: string): TurnFacts[] =>
    (c?.turns ?? []).filter((t) => t.row.role === role && t.row.state !== 'ended')
  /** 排进哪一轮：没取走的那一轮；总入口正在回的也并进去，它那次领取随之作废（D7）；都没有就另起。 */
  const place = (open: readonly Open[]): string =>
    (open.find((t) => t.state === 'waiting') ?? open.find((t) => t.state === 'claimed' && t.entry))
      ?.turn_id ?? newTurnId()

  /** 它问回来还挂着的几句。此刻不是总入口（暂停、换人）的，照普通 bot 发，先不带。 */
  const heldBy = (workspace: string, chat_id: string, to: string): number[] =>
    isEntryNow(d, workspace, to) ? ledger.chats.held(chat_id, to) : []

  const recipient = (workspace: string, to: string): Result<Principal> => {
    const role = roleIn(d.home, to, workspace)
    return role === null ? bad('它不能进这个项目，请换一个') : ok(role)
  }
  /** 能不能给它看这几句；带外部内容的只给能读的。 */
  const readable = (c: ChatFacts | null, refs: readonly number[], to: Principal) =>
    to.reads_external || c === null || !refs.some((n) => textOf(c, n).external)

  /**
   * 再排进这几句，它没回的话合起来装不装得下：取走了没回的、等着的、问回来挂着的都算，用真的编号。
   * 所有要排队的地方都先问它。`text` 是这次新写的一句。
   */
  function room(c: ChatFacts | null, to: string, more: number[], text?: string): Result<null> {
    const msgs =
      c === null
        ? []
        : mergeMsgs(
            ...openOf(c, to).map((t) => t.row.msgs),
            heldBy(c.workspace, c.chat_id, to),
            more,
          )
    const said = msgs.map((n): [number, string] => [n, textOf(c as ChatFacts, n).text])
    if (text !== undefined) said.push([c === null ? 1 : ledger.chats.nextNo(c.chat_id), text])
    const r = chatRoom(said)
    if (r.ok) return ok(null)
    return refuse(
      'chat_full',
      text === undefined
        ? '它手上没回的话已经很多，放不下这几句，等它回了再来'
        : said.length > CHAT_MSGS_MAX
          ? `一次最多 ${CHAT_MSGS_MAX} 句，等它回了再接着说`
          : `太长了，这句最多还能写 ${r.chars} 个字`,
      r.left,
    )
  }

  const sentDraft = (i: {
    workspace: string
    chat_id: string
    turn_id: string
    to: string
    msgs: number[]
    refs?: number[]
    from?: ChatRequeue
    key: string
  }): EventInput => ({
    type: 'chat.sent',
    workspace: i.workspace,
    payload: {
      chat_id: i.chat_id,
      turn_id: i.turn_id,
      to: i.to,
      msgs: i.msgs,
      refs: i.refs ?? [],
      key: i.key,
      ...(i.from === undefined ? {} : { from: i.from }),
      ...wakePlanFor(roleIn(d.home, i.to, i.workspace)),
    },
  })
  const endedDraft = (
    t: TurnFacts,
    how: 'stopped' | 'moved' | 'tasked',
    done?: { op: 'task'; msgs: number[]; task: string }[],
  ): EventInput => ({
    type: 'chat.ended',
    workspace: t.row.workspace,
    payload: {
      chat_id: t.row.chat_id,
      turn_id: t.row.turn_id,
      how,
      ...(done === undefined ? {} : { done }),
    },
  })
  const write = (drafts: EventInput[], at: number, texts: ChatTextInput[] = []) => {
    const r = ledger.appendMany(drafts, { actor: USER_ACTOR, at, texts })
    return r.ok ? r : notWritten(r)
  }
  /** 同一个重发号写过的几条。 */
  const sentBefore = (key: string) =>
    ledger.eventsByPayload('chat.sent', 'key', key) as EventOf<'chat.sent'>[]

  /** 同一个重发号又送来一次：和上次一样就回原来的结果，不一样不给回旧的。对话删掉了的当没有。 */
  function sentAgain(
    e: EventOf<'chat.sent'>,
    i: { workspace: string; chat_id?: string; to: string },
    text: string,
    refs: readonly number[],
  ): ReturnType<typeof gone> | Result<{ chat_id: string; turn_id: string; n: number }> {
    const { chat_id, turn_id, to, msgs, refs: sent } = e.payload
    const c = chatFacts(ledger, chat_id)
    if (c === null) return gone()
    const n = Math.max(...msgs)
    // 没写对话的，上次也要是新开的那一句。
    const where = i.chat_id === undefined ? n === 1 : i.chat_id === chat_id
    return where &&
      i.workspace === c.workspace &&
      i.to === to &&
      textOf(c, n).text === text &&
      isDeepStrictEqual(mergeMsgs(sent), refs)
      ? ok({ chat_id, turn_id, n })
      : reused()
  }

  /** 先把到期的记下，再读这一轮和它的对话。 */
  const findTurn = (turn_id: string, at: number): { c: ChatFacts; t: TurnFacts } | null => {
    const row = ledger.chats.turn(turn_id)
    if (row === null) return null
    expireTurns(ledger, at, { chat_id: row.chat_id })
    const c = chatFacts(ledger, row.chat_id)
    const t = c?.turn.get(turn_id)
    return c !== null && t !== undefined ? { c, t } : null
  }

  // ---------- 页面 ----------

  /** 只看这一次等待的（`wait_seq`）；开始等的时候没有计划的，从来不发。 */
  function noticeOf({ row, sent }: TurnFacts): ChatTurnView['notice'] {
    if (
      !plannedFor(
        sent.find((e) => e.seq === row.since_seq),
        row.role,
      )
    )
      return { state: 'none' }
    const result = d.wake?.notified(row.role, row.wait_seq) ?? null
    if (result === null) {
      // 还没发，它的通知又关了、或进不了这个项目了：不会再发。
      const off =
        row.state === 'waiting' && roleIn(d.home, row.role, row.workspace)?.wake === undefined
      return { state: off ? 'none' : 'pending' }
    }
    if (result === 'sending') return { state: 'pending' }
    if (result === 'tried') return { state: 'tried' }
    return result === 'ok'
      ? { state: 'sent' }
      : { state: 'failed', result, reason: wakeResultPhrase(result) }
  }

  function turnView(c: ChatFacts, t: TurnFacts, at: number): ChatTurnView {
    const { row, end } = t
    const since = c.ts.get(row.since_seq) as string
    const waited = at - Date.parse(since)
    const reply = end?.payload.reply ?? null
    return {
      turn_id: row.turn_id,
      to: row.role,
      msgs: row.msgs,
      state: row.state,
      how: row.how,
      since,
      claimed_at: row.claimed_seq === null ? null : (c.ts.get(row.claimed_seq) ?? null),
      due_at: row.due_at,
      waited:
        row.state !== 'waiting' || waited < CHAT_SLOW_SECONDS * SECOND
          ? 'ok'
          : waited < CHAT_OVERDUE_MINUTES * 60 * SECOND
            ? 'slow'
            : 'overdue',
      notice: noticeOf(t),
      reason:
        row.how === 'expired'
          ? EXPIRED_REASON
          : row.how === 'failed' && reply !== null
            ? textOf(c, reply).text
            : null,
      reply,
      from: t.sent.flatMap(({ payload: p }) =>
        p.from === undefined ? [] : [{ ...p.from, msgs: mergeMsgs(p.msgs) }],
      ),
      done: end?.payload.done ?? [],
    }
  }

  function messageView(c: ChatFacts, m: ChatText): ChatMessage {
    const role = parseRoleActor(m.from)
    const turn_id = (role === null ? turnOfMsg(c, m.n) : c.saidOn.get(m.n)) as string
    const t = c.turn.get(turn_id) as TurnFacts
    const about = (t.end?.payload.done ?? []).filter((x) => x.msgs.includes(m.n))
    return {
      n: m.n,
      from: role === null ? 'owner' : { role },
      to: m.to,
      text: m.text,
      external: m.external,
      at: m.at,
      refs: role === null ? refsOf(c, [m.n]) : [],
      turn_id,
      ignored: role === null && about.length > 0 && about.every((x) => x.op === 'ignore'),
    }
  }

  function cardOf(c: ChatFacts, created: EventOf<'task.created'>): ChatCard[] {
    const task = ledger.getTask(created.task_id as string)
    const { basis } = created.payload
    if (task === null || basis === undefined || !('msgs' in basis)) return []
    const events = ledger.taskEvents(task.id)
    const by = groupBy(mergeMsgs(basis.msgs), (n) => turnOfMsg(c, n, created.seq) as string)
    const stage = readTaskStage(ledger, task)
    const submission = ledger.pendingSubmission(task.id)
    const reviewers = ledger.taskObservation(task.id)?.reviewers ?? []
    const { knowledge } = created.payload
    const unchecked =
      settlingOf(ledger, task, submission?.submission_id ?? null, knowledge)?.held === 'unchecked'
    const asking = task.status === 'blocked' ? task.blocked?.reason : undefined
    const block_seq =
      asking === 'approval'
        ? (waitingApproval(events)?.asked_seq ?? null)
        : asking === 'question'
          ? (events.findLast((e) => e.type === 'task.blocked')?.seq ?? null)
          : null
    return [
      {
        task,
        stage,
        stage_note:
          asking === 'approval' && block_seq === null
            ? '它已经断开，这一次不用点了。可以换人或停'
            : taskStageNote(task, stage, events, reviewers),
        from: [...by].map(([turn_id, msgs]) => ({ turn_id, msgs })),
        block_seq,
        submission,
        ...(reviewers.length > 0 || unchecked ? { norms: { reviewers, unchecked } } : {}),
        ...talkOf(task, events),
      },
    ]
  }

  const lastSent = (events: readonly LedgerEvent[]) =>
    events.findLast((e): e is EventOf<'chat.sent'> => e.type === 'chat.sent')?.payload.to as string

  // ---------- 服务 ----------

  return {
    async send(i) {
      const at = now()
      const key = sentKey('send', i.key)
      const text = i.text.trim()
      const refs = mergeMsgs(i.refs ?? [])
      const before = sentBefore(key)[0]
      if (before !== undefined) return sentAgain(before, i, text, refs)
      if (i.chat_id !== undefined) expireTurns(ledger, at, { chat_id: i.chat_id })
      const c = i.chat_id === undefined ? null : chatFacts(ledger, i.chat_id)
      if (i.chat_id !== undefined && c?.workspace !== i.workspace) return gone()
      const to = recipient(i.workspace, i.to)
      if (!to.ok) return to
      if (text === '') return bad('还没有写内容')
      if (hasSecret(d, text))
        return refuse('secret_detected', '这句话里有密钥，没有发出去。请删掉再发')
      if (refs.some((n) => !c?.texts.has(n))) return bad('转的话不在这个对话里')
      if (!readable(c, refs, to.data))
        return refuse('external_task', `这几句里有外部内容，${to.data.name}不能读，请换一个`)
      if (refs.length > CHAT_MSGS_MAX)
        return refuse('chat_full', `一次最多转 ${CHAT_MSGS_MAX} 句，请少选几句`, { chars_left: 0 })
      const fits = room(c, i.to, [], text)
      if (!fits.ok) return fits

      const chat_id = c?.chat_id ?? newChatId()
      const n = c === null ? 1 : ledger.chats.nextNo(chat_id)
      const turn_id = place(openOf(c, i.to).map((t) => t.row))
      // 它上次问回来还挂着的，和这一句一起给它。
      const msgs = c === null ? [n] : [...heldBy(c.workspace, chat_id, i.to), n]
      const r = write(
        [sentDraft({ workspace: i.workspace, chat_id, turn_id, to: i.to, msgs, refs, key })],
        at,
        [{ chat_id, n, text, external: false }],
      )
      return r.ok ? ok({ chat_id, turn_id, n }) : r
    },

    async move(i) {
      const at = now()
      const key = sentKey('move', i.key)
      const before = sentBefore(key)[0]?.payload
      if (before !== undefined)
        return before.from?.turn_id === i.turn_id && before.to === i.to
          ? ok({ turn_id: before.turn_id })
          : reused()
      const hit = findTurn(i.turn_id, at)
      if (hit === null) return gone()
      const { c, t } = hit
      if (c.seen !== i.seen || t.row.state === 'ended') return stale()
      const to = recipient(c.workspace, i.to)
      if (!to.ok) return to
      if (i.to === t.row.role) return bad('本来就是发给它的')
      if (!readable(c, refsOf(c, t.row.msgs), to.data))
        return refuse('external_task', `转的话里有外部内容，${to.data.name}不能读，请换一个`)
      const fits = room(c, i.to, t.row.msgs)
      if (!fits.ok) return fits
      const turn_id = place(openOf(c, i.to).map((x) => x.row))
      const from = { turn_id: t.row.turn_id, why: 'moved' as const }
      const { workspace, chat_id } = c
      const r = write(
        [
          endedDraft(t, 'moved'),
          sentDraft({ workspace, chat_id, turn_id, to: i.to, msgs: t.row.msgs, from, key }),
        ],
        at,
      )
      return r.ok ? ok({ turn_id }) : r
    },

    async again(i) {
      const at = now()
      const key = sentKey('again', i.key)
      const before = sentBefore(key)[0]?.payload
      if (before !== undefined)
        return before.from?.turn_id === i.turn_id ? ok({ turn_id: before.turn_id }) : reused()
      const hit = findTurn(i.turn_id, at)
      if (hit === null) return gone()
      const { c, t } = hit
      if (c.seen !== i.seen) return stale()
      if (t.row.how !== 'failed' && t.row.how !== 'expired') return bad('这几句不用再问')
      const to = recipient(c.workspace, t.row.role)
      if (!to.ok) return to
      if (c.turns.some((x) => x.sent.some((e) => e.payload.from?.turn_id === t.row.turn_id)))
        return bad('这几句已经重新问过了，请看下面新的那一次')
      const fits = room(c, t.row.role, t.row.msgs)
      if (!fits.ok) return fits
      const turn_id = place(openOf(c, t.row.role).map((x) => x.row))
      const from = { turn_id: t.row.turn_id, why: 'again' as const }
      const { workspace, chat_id } = c
      const r = write(
        [sentDraft({ workspace, chat_id, turn_id, to: t.row.role, msgs: t.row.msgs, from, key })],
        at,
      )
      return r.ok ? ok({ turn_id }) : r
    },

    stop(turn_id, seen) {
      const at = now()
      const hit = findTurn(turn_id, at)
      if (hit === null) return gone()
      const { c, t } = hit
      if (c.seen !== seen || t.row.state === 'ended') return stale()
      // 等着的补话一起撤掉：同一个 bot 的都停。
      const r = write(
        openOf(c, t.row.role).map((x) => endedDraft(x, 'stopped')),
        at,
      )
      return r.ok ? ok(null) : r
    },

    async toTask(i) {
      const key = sentKey('task', i.key)
      /** 建单事件上存着这个号；剩下的重新排队用的也是它。 */
      const before = () => {
        const task = ledger.findTaskByIdempotencyKey(`${taskKeyPrefix(USER_ACTOR, 'chat')}${key}`)
        if (task === null) return null
        const { basis, contract } = task
        const same =
          basis?.kind === 'chat' &&
          basis.chat_id === i.chat_id &&
          isDeepStrictEqual(mergeMsgs(basis.msgs), mergeMsgs(i.msgs)) &&
          contract.assignee === i.to
        return !same
          ? reused()
          : ok({
              task_id: task.id,
              rest: [...new Set(sentBefore(key).map((e) => e.payload.turn_id))],
            })
      }
      const early = before()
      if (early !== null) return early
      const workspace = chatFacts(ledger, i.chat_id)?.workspace
      if (workspace === undefined) return gone()
      const make = await d.taskMaker(workspace)

      // 从这里到写入没有等待：重发号、对话、收件人都按此刻的重新读。
      const late = before()
      if (late !== null) return late
      const at = now()
      expireTurns(ledger, at, { chat_id: i.chat_id })
      const c = chatFacts(ledger, i.chat_id)
      if (c === null) return gone()
      if (c.seen !== i.seen) return stale()
      const msgs = mergeMsgs(i.msgs)
      if (msgs.length === 0 || msgs.some((n) => c.texts.get(n)?.from !== USER_ACTOR))
        return bad('只能选你自己说的话')
      const to = recipient(c.workspace, i.to)
      if (!to.ok) return to
      if (!make.ok) return make
      const made = make.data({
        texts: textsOf(c, msgs),
        basis: { kind: 'chat', chat_id: c.chat_id, msgs, via: 'owner' },
        actor: USER_ACTOR,
        assignee: to.data,
        key,
      })
      if (!made.ok) return made
      const { task_id, event } = made.data

      const picked = c.turns.filter(
        (t) => t.row.state !== 'ended' && t.row.msgs.some((n) => msgs.includes(n)),
      )
      // 选中的几轮整轮结束，剩下的各排各的。它们本来就在它没回的话里，只会变少，一定装得下。
      const open: Open[] = c.turns
        .filter((t) => t.row.state !== 'ended' && !picked.includes(t))
        .map((t) => t.row)
      const rest: string[] = []
      const requeued = picked.flatMap((t): EventInput[] => {
        const others = t.row.msgs.filter((n) => !msgs.includes(n))
        if (others.length === 0) return []
        const { role } = t.row
        const turn_id = place(open.filter((x) => x.role === role))
        open.push({ turn_id, role, state: 'waiting', entry: false })
        rest.push(turn_id)
        const from = { turn_id: t.row.turn_id, why: 'rest' as const }
        const chat = { workspace: c.workspace, chat_id: c.chat_id }
        return [sentDraft({ ...chat, turn_id, to: role, msgs: others, from, key })]
      })
      const ends = picked.map((t) =>
        endedDraft(t, 'tasked', [
          { op: 'task', msgs: t.row.msgs.filter((n) => msgs.includes(n)), task: task_id },
        ]),
      )
      const r = write([event, ...ends, ...requeued], at)
      return r.ok ? ok({ task_id, rest: [...new Set(rest)] }) : r
    },

    remove(chat_id) {
      const last = ledger.chats.events(chat_id).at(-1)
      if (last === undefined) return gone()
      if (last.type !== 'chat.deleted') {
        const workspace = last.workspace as string
        const r = write([{ type: 'chat.deleted', workspace, payload: { chat_id } }], now())
        if (!r.ok) return r
      }
      return ok({ cleaned: !ledger.chats.pendingCleanup() })
    },

    list(filter = {}) {
      expireTurns(ledger, now())
      const by = groupBy(ledger.chats.turns({}), (t) => t.chat_id)
      const all = [...by].flatMap(([chat_id, turns]): (ChatSummary & { seq: number })[] => {
        const workspace = turns[0]?.workspace as string
        if (filter.workspace !== undefined && workspace !== filter.workspace) return []
        const last = ledger.chats.events(chat_id).at(-1) as LedgerEvent
        const said = ledger.chats.texts(chat_id, ledger.chats.nextNo(chat_id) - 2).at(-1)
        return [
          {
            chat_id,
            workspace,
            excerpt: [...(said?.text ?? '').replaceAll(/\s+/g, ' ')].slice(0, EXCERPT_MAX).join(''),
            last_external: said?.external ?? false,
            last_at: last.ts,
            roles: [...new Set(turns.map((t) => t.role))],
            waiting: turns.some((t) => t.state !== 'ended'),
            needs_you: ledger.chats.tasks(chat_id).some((e) => {
              const status = ledger.getTask(e.task_id as string)?.status
              return status === 'verifying' || status === 'blocked'
            }),
            seq: last.seq,
          },
        ]
      })
      return all.sort((a, b) => b.seq - a.seq).map(({ seq: _seq, ...s }) => s)
    },

    view(chat_id, after = 0) {
      const at = now()
      expireTurns(ledger, at, { chat_id })
      const c = chatFacts(ledger, chat_id)
      if (c === null) return gone()
      const byStart = c.turns.toSorted((a, b) => (a.sent[0]?.seq ?? 0) - (b.sent[0]?.seq ?? 0))
      return ok({
        chat_id,
        workspace: c.workspace,
        seen: c.seen,
        last_to: lastSent(c.events),
        messages: [...c.texts.values()].filter((m) => m.n > after).map((m) => messageView(c, m)),
        turns: byStart.map((t) => turnView(c, t, at)),
        cards: c.tasks.flatMap((e) => cardOf(c, e)),
      })
    },

    async compose({ workspace, chat_id }) {
      const [{ entries }, entry] = await Promise.all([
        listPrincipals(d.home),
        d.entry?.setting(workspace) ?? null,
      ])
      const c = chat_id === undefined ? null : chatFacts(ledger, chat_id)
      if (chat_id !== undefined && c?.workspace !== workspace) return gone()
      const usable = d.entry?.usable(workspace)?.role ?? null
      // 暂停、不合格的总入口不当默认：换成这个对话里上次用的别的 bot。
      const stopped = usable === null ? entry?.role : undefined
      const last = c?.events.findLast(
        (e): e is EventOf<'chat.sent'> => e.type === 'chat.sent' && e.payload.to !== stopped,
      )?.payload.to
      return ok({
        recipients: entries.flatMap((e) =>
          e.ok && e.principal.workspaces.includes(workspace)
            ? [
                {
                  id: e.principal.id,
                  name: e.principal.name,
                  is_entry: usable === e.principal.id,
                  notifiable: notifiable(e.principal),
                  reads_external: e.principal.reads_external,
                },
              ]
            : [],
        ),
        default_to: last ?? usable,
        entry,
      })
    },

    ...createClaims(d),
    ...createReports(d),
  }
}

/** 接到领取上的那一处：先看有没有等着的对话，再给普通任务（D2）。别的几处不归这里。 */
export const chatHooks = (chat: Pick<ChatService, 'claimNext'>): DeliveryHooks => ({
  beforeTasks: (caller, at) => chat.claimNext(caller, at),
  refuse: () => null,
  briefExtra: () => null,
  prepareSettle: async () => null,
})
