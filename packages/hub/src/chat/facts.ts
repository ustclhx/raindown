import {
  type EventOf,
  type LedgerEvent,
  loadPrincipalSync,
  mergeMsgs,
  type Principal,
  type Provenance,
  parseRoleActor,
  viaOf,
} from '@raindown/core'
import type { RoleCaller } from '../delivery/hooks.ts'
import { type ChatText, type ChatTurnRow, newMessages } from '../ledger/chat.ts'
import type { LedgerStore } from '../ledger/store.ts'
import type { BoundTokenLookup } from '../server/tokens.ts'

/**
 * 从账本读出一个对话此刻的样子（add-conversation D1、D2、D5）：全部同步、不缓存，每次现算。
 * 发话、领取、回话和页面都用这一份，所以各处看到的一样。
 */

/** 一轮，连同和它有关的事件。 */
export interface TurnFacts {
  row: ChatTurnRow
  sent: EventOf<'chat.sent'>[]
  claims: EventOf<'chat.claimed'>[]
  end: EventOf<'chat.ended'> | null
}

export interface ChatFacts {
  chat_id: string
  workspace: string
  events: LedgerEvent[]
  texts: ReadonlyMap<number, ChatText>
  /** 按开始等的先后。 */
  turns: TurnFacts[]
  tasks: EventOf<'task.created'>[]
  /** 最新一条事件的序号，从这个对话起的任务也算（D5 的"旧页面"）。 */
  seen: number
  /** 下面几份对照和 `turns` 在同一次遍历里建好：对话长了，读它们也不用再翻一遍事件。 */
  turn: ReadonlyMap<string, TurnFacts>
  /** 每条事件的时间。 */
  ts: ReadonlyMap<number, string>
  /** 使用者的一句先后进过哪几轮，从旧到新。 */
  into: ReadonlyMap<number, { seq: number; turn_id: string }[]>
  /** bot 的一句是回的哪一轮。 */
  saidOn: ReadonlyMap<number, string>
  /** 使用者的一句转了哪几句。 */
  refs: ReadonlyMap<number, number[]>
}

export function chatFacts(ledger: Pick<LedgerStore, 'chats'>, chat_id: string): ChatFacts | null {
  const events = ledger.chats.events(chat_id)
  const last = events.at(-1)
  if (last === undefined || last.type === 'chat.deleted') return null
  const turns = ledger.chats
    .turns({ chat_id })
    .map((row): TurnFacts => ({ row, sent: [], claims: [], end: null }))
  const turn = new Map(turns.map((t) => [t.row.turn_id, t]))
  const ts = new Map<number, string>()
  const into = new Map<number, { seq: number; turn_id: string }[]>()
  const saidOn = new Map<number, string>()
  const refs = new Map<number, number[]>()
  for (const e of events) {
    ts.set(e.seq, e.ts)
    if (e.type === 'chat.sent') {
      const { payload, seq } = e
      const { turn_id } = payload
      turn.get(turn_id)?.sent.push(e)
      for (const n of payload.msgs) {
        const at = into.get(n)
        if (at === undefined) into.set(n, [{ seq, turn_id }])
        else at.push({ seq, turn_id })
      }
      for (const n of newMessages('chat.sent', payload)) refs.set(n, payload.refs)
    } else if (e.type === 'chat.claimed') turn.get(e.payload.turn_id)?.claims.push(e)
    else if (e.type === 'chat.ended') {
      const { payload } = e
      const t = turn.get(payload.turn_id)
      if (t !== undefined) t.end = e
      for (const n of newMessages('chat.ended', payload)) saidOn.set(n, payload.turn_id)
    }
  }
  const tasks = ledger.chats.tasks(chat_id)
  return {
    chat_id,
    workspace: last.workspace as string,
    events,
    texts: new Map(ledger.chats.texts(chat_id).map((t) => [t.n, t])),
    turns,
    tasks,
    seen: Math.max(last.seq, tasks.at(-1)?.seq ?? 0),
    turn,
    ts,
    into,
    saidOn,
    refs,
  }
}

export const textOf = (c: ChatFacts, n: number): ChatText => c.texts.get(n) as ChatText
export const textsOf = (c: ChatFacts, msgs: readonly number[]) => msgs.map((n) => textOf(c, n).text)

/** 转来的资料跟着带它的那句话走：这几句各转了哪几句。 */
export const refsOf = (c: ChatFacts, msgs: readonly number[]): number[] =>
  mergeMsgs(...msgs.map((n) => c.refs.get(n) ?? []))

/** 来源标记最多写几处。 */
const VIA_MAX = 8
/**
 * 依据这几句起的任务，来历里要不要写外部内容：转给它的资料里有，或者起任务的 `reader` 自己能读外部内容。
 * 都没有为 undefined。
 */
export function provenanceOf(
  c: ChatFacts,
  msgs: readonly number[],
  reader?: string,
): Provenance | undefined {
  const outside = refsOf(c, msgs).filter((n) => textOf(c, n).external)
  if (reader === undefined && outside.length === 0) return undefined
  const from = outside.flatMap((n) => parseRoleActor(textOf(c, n).from) ?? [])
  return {
    external: true,
    via: [...new Set([...(reader === undefined ? [] : [reader]), ...from])]
      .slice(0, VIA_MAX)
      .map((r) => viaOf('role', r)),
  }
}

/** 使用者的一句在 `before` 之前最后进的是哪一轮。 */
export const turnOfMsg = (c: ChatFacts, n: number, before = Number.POSITIVE_INFINITY) =>
  c.into.get(n)?.findLast((x) => x.seq < before)?.turn_id

/** 每次回完时，这个对话里最后一句的编号：回执里的 `seen` 用它。键是那条事件的序号。 */
export function lastNos(events: readonly LedgerEvent[]): ReadonlyMap<number, number> {
  const out = new Map<number, number>()
  let last = 0
  for (const e of events) {
    last = Math.max(last, ...newMessages(e.type, e.payload))
    if (e.type === 'chat.ended') out.set(e.seq, last)
  }
  return out
}

/** 它在这一轮里取走过哪几句；没取走过是空的。取走以后才并进来、又没再取的不算。 */
export function takenMsgs(t: TurnFacts): number[] {
  const at = t.claims.at(-1)?.seq ?? 0
  return mergeMsgs(...t.sent.flatMap((e) => (e.seq < at ? [e.payload.msgs] : [])))
}
/** 它在这一轮里说了哪几句。 */
export const saidIn = (t: TurnFacts): number[] =>
  t.end === null ? [] : newMessages(t.end.type, t.end.payload)

/** 领走这一轮的是哪份凭据；`claim_id` 对不上时为 null。 */
export const claimOf = (
  ledger: Pick<LedgerStore, 'chats'>,
  turn: Pick<ChatTurnRow, 'chat_id' | 'turn_id'>,
  claim_id: string,
): EventOf<'chat.claimed'> | null =>
  ledger.chats
    .events(turn.chat_id)
    .find(
      (e): e is EventOf<'chat.claimed'> =>
        e.type === 'chat.claimed' &&
        e.payload.turn_id === turn.turn_id &&
        e.payload.claim_id === claim_id,
    ) ?? null

/** 开始等的那条事件上有没有给它的通知计划；没有的，后来开了通知也不补发（D14）。 */
export const plannedFor = (since: LedgerEvent | undefined, role: string): boolean =>
  since?.type === 'chat.sent' && since.payload.wake_plan?.role === role

// ---------- 角色此刻的样子 ----------

/** 同步现读角色文件；没有、不合法、进不了这个项目时为 null。 */
export function roleIn(home: string, id: string, workspace: string): Principal | null {
  const read = loadPrincipalSync(home, id)
  return read.ok && read.data.workspaces.includes(workspace) ? read.data : null
}

/**
 * 发请求的角色此刻还算不算数：凭据没断开、还是它的，角色文件还在、种类和能不能读外部内容没变。
 * 不算数返回 null。每处最后一次等待之后都用它同步再认一次。
 */
export function callerNow(
  o: { home: string; credentials: Pick<BoundTokenLookup, 'active'> },
  caller: RoleCaller,
): RoleCaller | null {
  if (o.credentials.active(caller.credential.id)?.role?.id !== caller.principal.id) return null
  const read = loadPrincipalSync(o.home, caller.principal.id)
  if (
    !read.ok ||
    read.data.kind !== caller.principal.kind ||
    read.data.reads_external !== caller.principal.reads_external
  )
    return null
  return { ...caller, principal: read.data }
}
