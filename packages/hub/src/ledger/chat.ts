import {
  CHAT_BOT_ENDS,
  type ChatEnd,
  chatText,
  type Database,
  type EventOf,
  fail,
  type LedgerEvent,
  mergeMsgs,
  type Principal,
  type Result,
  roleActor,
  type SqlValue,
} from '@raindown/core'
import type { ChatTurn } from '../chat/types.ts'
import { spokenSecret } from './scrub.ts'

/**
 * 对话的存放（add-conversation D1、D14）：投影 `chat_turns` 由 `chat.*` 事件折叠，正文 `chat_texts` 不是投影，
 * 重建时不清。正文只在这一处写和删，和事件同一个写事务。
 */

/** `events_chat` 是部分索引：查询里原样写上这个条件才用得到它。 */
export const CHAT_EVENTS = `type IN ('chat.sent', 'chat.claimed', 'chat.ended', 'chat.deleted')`

export const CHAT_DDL = `
-- 对话的一轮（add-conversation D1；由 chat.* 派生）。wait_seq 是通知用的编号，回完一轮会换（D14）；
-- since_seq 是真正开始等的那条，不换：谁先轮到、等了多久都看它。
CREATE TABLE IF NOT EXISTS chat_turns (
  turn_id     TEXT PRIMARY KEY,
  chat_id     TEXT NOT NULL,
  workspace   TEXT NOT NULL,
  role        TEXT NOT NULL,
  state       TEXT NOT NULL CHECK (state IN ('waiting', 'claimed', 'ended')),
  msgs        TEXT NOT NULL,
  claim_id    TEXT,
  claimed_seq INTEGER,
  due_at      TEXT,
  how         TEXT,
  wait_seq    INTEGER NOT NULL,
  since_seq   INTEGER NOT NULL,
  entry       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS chat_turns_chat ON chat_turns (chat_id, since_seq);
CREATE INDEX IF NOT EXISTS chat_turns_open ON chat_turns (role, state, since_seq) WHERE state <> 'ended';
-- 一个 bot 同时只回一轮；同一个对话里给它的最多一轮在等。
CREATE UNIQUE INDEX IF NOT EXISTS chat_turns_claimed ON chat_turns (role) WHERE state = 'claimed';
CREATE UNIQUE INDEX IF NOT EXISTS chat_turns_waiting ON chat_turns (chat_id, role) WHERE state = 'waiting';

CREATE INDEX IF NOT EXISTS events_chat ON events (json_extract(payload_json, '$.chat_id'), seq)
  WHERE ${CHAT_EVENTS};
CREATE INDEX IF NOT EXISTS events_chat_key ON events (json_extract(payload_json, '$.key'))
  WHERE type = 'chat.sent';
-- 从一个对话起的任务。
CREATE INDEX IF NOT EXISTS events_chat_task ON events (json_extract(payload_json, '$.basis.chat_id'), seq)
  WHERE type = 'task.created';

-- 对话的正文。不是投影：事件里没有正文，重建时不清；删对话时真的删掉。
CREATE TABLE IF NOT EXISTS chat_texts (
  chat_id  TEXT NOT NULL,
  n        INTEGER NOT NULL,
  "from"   TEXT NOT NULL,
  "to"     TEXT,
  text     TEXT NOT NULL,
  external INTEGER NOT NULL,
  at       TEXT NOT NULL,
  PRIMARY KEY (chat_id, n)
);
`

/** 投影的一行：`ChatTurn` 之外多一个真正开始等的那条事件的序号。 */
export type ChatTurnRow = ChatTurn & { since_seq: number }

/** 一句正文。`from` 是写它的人（`user` 或 `role:<标识>`），`to` 是使用者发给哪个 bot，bot 说的为空。 */
export interface ChatText {
  chat_id: string
  n: number
  from: string
  to: string | null
  text: string
  external: boolean
  at: string
}
/** 和事件一起写的正文；谁说的、发给谁、什么时候都从事件取，写不错。 */
export type ChatTextInput = Pick<ChatText, 'chat_id' | 'n' | 'text' | 'external'>

export interface ChatReader {
  turn(turn_id: string): ChatTurnRow | null
  /** 按真正开始等的先后。 */
  turns(filter: { chat_id?: string; role?: string; state?: ChatTurn['state'] }): ChatTurnRow[]
  /** 这个对话的事件，从旧到新。 */
  events(chat_id: string): LedgerEvent[]
  /** 正文，按编号；`after` 之后的。 */
  texts(chat_id: string, after?: number): ChatText[]
  /** 从这个对话起的建单事件，从旧到新；对话删掉以后是空的。 */
  tasks(chat_id: string): EventOf<'task.created'>[]
  /** `role` 当总入口时问回来、还挂着的那几句，从小到大。换了总入口，原来那位挂着的不归新的。 */
  held(chat_id: string, role: string): number[]
  /** 下一句的编号。 */
  nextNo(chat_id: string): number
  /** 删掉的对话在预写日志里还没清完：别的连接正占着，或清的时候出了错。 */
  pendingCleanup(): boolean
  /** 再清一次：清掉了或没有要清的返回 true，没清掉返回 false。不抛错，不等超过几百毫秒。 */
  retryCleanup(): boolean
}

/**
 * 这个角色此刻领得到的几轮，先来的在前：它进得去的项目里在等的；正在回一轮时，别的都要等它回完，所以是空的。
 * 领取和任务清单里那一句都用它。
 */
export function waitingTurns(
  ledger: { chats: Pick<ChatReader, 'turns'> },
  p: Pick<Principal, 'id' | 'workspaces'>,
): ChatTurnRow[] {
  if (ledger.chats.turns({ role: p.id, state: 'claimed' }).length > 0) return []
  return ledger.chats
    .turns({ role: p.id, state: 'waiting' })
    .filter((t) => p.workspaces.includes(t.workspace))
}

interface Query {
  get: <T>(sql: string, ...params: SqlValue[]) => T | undefined
  all: <T>(sql: string, ...params: SqlValue[]) => T[]
}
type TurnRow = Omit<ChatTurnRow, 'msgs' | 'entry'> & { msgs: string; entry: number }

const toTurn = (r: TurnRow): ChatTurnRow => ({
  ...r,
  msgs: JSON.parse(r.msgs) as number[],
  entry: r.entry === 1,
})

/** 这条事件带来了哪几句新的话：使用者新写的一句，或 bot 说的几句。重新排队的没有。 */
export function newMessages(type: string, payload: unknown): number[] {
  if (type === 'chat.sent') {
    const p = payload as EventOf<'chat.sent'>['payload']
    return p.from === undefined ? [Math.max(...p.msgs)] : []
  }
  if (type !== 'chat.ended') return []
  const p = payload as EventOf<'chat.ended'>['payload']
  return [p.reply, ...(p.done ?? []).map((d) => d.reply)].filter((n) => n !== undefined)
}

/** 账本核对和读都用的几个查询；`bound` 是序号上界，重放时只看它之前的。 */
export function createChatQueries(q: Query) {
  const END = Number.MAX_SAFE_INTEGER
  const turn = (turn_id: string): ChatTurnRow | null => {
    const r = q.get<TurnRow>('SELECT * FROM chat_turns WHERE turn_id = ?', turn_id)
    return r === undefined ? null : toTurn(r)
  }
  const turns: ChatReader['turns'] = (filter) => {
    const by = (['chat_id', 'role', 'state'] as const).filter((k) => filter[k] !== undefined)
    const where = by.length === 0 ? '' : `WHERE ${by.map((k) => `${k} = ?`).join(' AND ')}`
    return q
      .all<TurnRow>(
        `SELECT * FROM chat_turns ${where} ORDER BY since_seq, turn_id`,
        ...by.map((k) => filter[k] as string),
      )
      .map(toTurn)
  }
  /** 这个对话最近一条事件；删掉以后不会再有别的，所以看它就知道在不在。 */
  const last = (chat_id: string, bound = END) =>
    q.get<{ type: string; workspace: string }>(
      `SELECT type, workspace FROM events WHERE ${CHAT_EVENTS}
         AND json_extract(payload_json, '$.chat_id') = ? AND seq < ? ORDER BY seq DESC LIMIT 1`,
      chat_id,
      bound,
    )
  /** 编号只增不减，所以最近一条带来新话的事件里最大的就是。 */
  const nextNo = (chat_id: string, bound = END): number => {
    const r = q.get<{ type: string; payload_json: string }>(
      `SELECT type, payload_json FROM events WHERE ${CHAT_EVENTS}
         AND json_extract(payload_json, '$.chat_id') = ? AND seq < ?
         AND ((type = 'chat.sent' AND json_type(payload_json, '$.from') IS NULL)
           OR (type = 'chat.ended' AND (json_type(payload_json, '$.reply') IS NOT NULL
             OR EXISTS (SELECT 1 FROM json_each(payload_json, '$.done') d
                 WHERE json_extract(d.value, '$.reply') IS NOT NULL))))
       ORDER BY seq DESC LIMIT 1`,
      chat_id,
      bound,
    )
    if (r === undefined) return 1
    return Math.max(...newMessages(r.type, JSON.parse(r.payload_json))) + 1
  }
  /** 使用者自己说过的是哪几句。 */
  const ownerMsgs = (chat_id: string, bound = END): Set<number> =>
    new Set(
      q
        .all<{ payload_json: string }>(
          `SELECT payload_json FROM events WHERE ${CHAT_EVENTS}
             AND json_extract(payload_json, '$.chat_id') = ? AND seq < ? AND type = 'chat.sent'`,
          chat_id,
          bound,
        )
        .flatMap((r) => newMessages('chat.sent', JSON.parse(r.payload_json))),
    )
  const held = (chat_id: string, role: string, bound = END): number[] => {
    const rows = q.all<{ type: string; actor: string; payload_json: string }>(
      `SELECT seq, type, actor, payload_json FROM events WHERE ${CHAT_EVENTS}
         AND json_extract(payload_json, '$.chat_id') = ? AND seq < ?
       UNION ALL
       SELECT seq, type, actor, payload_json FROM events WHERE type = 'task.created'
         AND json_extract(payload_json, '$.basis.chat_id') = ? AND seq < ?
         AND json_extract(payload_json, '$.basis.via') = 'owner'
       ORDER BY seq`,
      chat_id,
      bound,
      chat_id,
      bound,
    )
    const out = new Set<number>()
    for (const r of rows) {
      const p = JSON.parse(r.payload_json)
      if (r.type === 'chat.deleted') out.clear()
      else if (r.type === 'chat.ended') {
        // 问回来的只能是领着那一轮的角色自己写的，写入者就是它。
        if (r.actor !== roleActor(role)) continue
        for (const d of (p as EventOf<'chat.ended'>['payload']).done ?? [])
          if (d.op === 'ask') for (const n of d.msgs) out.add(n)
      } else if (r.type !== 'chat.claimed') {
        const gone: number[] = r.type === 'chat.sent' ? p.msgs : p.basis.msgs
        for (const n of gone) out.delete(n)
      }
    }
    return mergeMsgs([...out])
  }
  return { turn, turns, last, nextNo, ownerMsgs, held }
}
export type ChatQueries = ReturnType<typeof createChatQueries>

const isBotEnd = (how: ChatEnd) => (CHAT_BOT_ENDS as readonly ChatEnd[]).includes(how)

/** 把一条 `chat.*` 折叠进 `chat_turns`；增量写入与重建都走它。 */
export function createChatApplier(db: Database): (e: LedgerEvent) => void {
  const q: Query = {
    get: <T>(sql: string, ...p: SqlValue[]) => db.prepare(sql).get(...p) as T | undefined,
    all: <T>(sql: string, ...p: SqlValue[]) => db.prepare(sql).all(...p) as T[],
  }
  const run = (sql: string, ...p: SqlValue[]) => db.prepare(sql).run(...p)
  const { turn } = createChatQueries(q)
  return (e) => {
    switch (e.type) {
      case 'chat.sent': {
        const p = e.payload
        const now = turn(p.turn_id)
        if (now === null) {
          run(
            `INSERT INTO chat_turns (turn_id, chat_id, workspace, role, state, msgs, wait_seq, since_seq, entry)
             VALUES (?, ?, ?, ?, 'waiting', ?, ?, ?, 0)`,
            p.turn_id,
            p.chat_id,
            e.workspace ?? '',
            p.to,
            JSON.stringify(mergeMsgs(p.msgs)),
            e.seq,
            e.seq,
          )
          return
        }
        run(
          'UPDATE chat_turns SET msgs = ? WHERE turn_id = ?',
          JSON.stringify(mergeMsgs(now.msgs, p.msgs)),
          p.turn_id,
        )
        // 总入口取走了还没回，使用者又说了话：当前领取作废，重新等它来取，算新的一次通知（D7）。
        if (now.state === 'claimed')
          run(
            `UPDATE chat_turns SET state = 'waiting', claim_id = NULL, claimed_seq = NULL, due_at = NULL,
               entry = 0, wait_seq = ?, since_seq = ? WHERE turn_id = ?`,
            e.seq,
            e.seq,
            p.turn_id,
          )
        return
      }
      case 'chat.claimed': {
        const p = e.payload
        run(
          `UPDATE chat_turns SET state = 'claimed', claim_id = ?, claimed_seq = ?, due_at = ?, entry = ?
           WHERE turn_id = ?`,
          p.claim_id,
          e.seq,
          p.due_at,
          p.entry ? 1 : 0,
          p.turn_id,
        )
        return
      }
      case 'chat.ended': {
        const p = e.payload
        run(`UPDATE chat_turns SET state = 'ended', how = ? WHERE turn_id = ?`, p.how, p.turn_id)
        // 它回完了，还有别的在等：最早的那一轮换通知编号，不管在哪个对话（D14）。
        if (isBotEnd(p.how))
          run(
            `UPDATE chat_turns SET wait_seq = ? WHERE turn_id =
               (SELECT w.turn_id FROM chat_turns w WHERE w.state = 'waiting'
                  AND w.role = (SELECT role FROM chat_turns WHERE turn_id = ?)
                ORDER BY w.since_seq LIMIT 1)`,
            e.seq,
            p.turn_id,
          )
        return
      }
      case 'chat.deleted':
        run('DELETE FROM chat_turns WHERE chat_id = ?', e.payload.chat_id)
        return
      default:
        return
    }
  }
}

/** 清预写日志时最多等别的连接多久；平时写账本等多久不变。 */
const CLEANUP_BUSY_MS = 100

/**
 * 正文的写和删。写入收口在事务里调用 `write`，提交之后调用 `committed`，它说要清的，通知发完再 `retry`。
 *
 * "删掉就真的没了"靠三样，少一样都会在库文件里留下原文：
 * 1. 连接打开时开 `secure_delete`（`openLedger`）：删掉的行、腾出来的页用零盖掉；
 * 2. 删完把剩下的正文整张重写：页面拆分、合并时挪过的行会在页缝里留下旧副本，第 1 样盖不到它；
 * 3. 提交以后把预写日志收掉：旧的页还在里面。别的连接占着、清理出错都不算删除失败，记下来再试；提交以后
 *    突然退出的，下次打开账本时补上（`recover`）。
 */
export function createChatTexts(db: Database, known: (text: string) => boolean) {
  const columns = 'chat_id, n, "from", "to", text, external, at'
  const insert = (r: SqlValue[]) =>
    db.prepare(`INSERT INTO chat_texts (${columns}) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(...r)
  const deletedIn = (events: readonly LedgerEvent[]) =>
    events.flatMap((e) => (e.type === 'chat.deleted' ? [e.payload.chat_id] : []))

  let pending = false
  const retry = (): boolean => {
    if (!pending) return true
    try {
      const { timeout } = db.prepare('PRAGMA busy_timeout').get() as { timeout: number }
      db.exec(`PRAGMA busy_timeout = ${CLEANUP_BUSY_MS}`)
      try {
        const r = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy: number }
        pending = r.busy !== 0
      } finally {
        db.exec(`PRAGMA busy_timeout = ${timeout}`)
      }
    } catch {
      // 清不掉就还记着没清完，等下一次。
    }
    return !pending
  }

  return {
    texts(chat_id: string, after = 0): ChatText[] {
      const rows = db
        .prepare(`SELECT ${columns} FROM chat_texts WHERE chat_id = ? AND n > ? ORDER BY n`)
        .all(chat_id, after) as (Omit<ChatText, 'external'> & { external: number })[]
      return rows.map((r) => ({ ...r, external: r.external === 1 }))
    },

    /** 新的话和正文一一对上才写；说明里不带正文。 */
    write(events: readonly LedgerEvent[], texts: readonly ChatTextInput[]): Result<never> | null {
      const wrong = (message: string) => fail('failure', 'invalid_event', message)
      const left = new Map(texts.map((t) => [`${t.chat_id}:${t.n}`, t]))
      if (left.size !== texts.length) return wrong('同一句话只能带一份正文')
      for (const e of events) {
        const nos = newMessages(e.type, e.payload)
        if (nos.length === 0) continue
        const { chat_id, to = null } = e.payload as { chat_id: string; to?: string }
        for (const n of nos) {
          const t = left.get(`${chat_id}:${n}`)
          if (t === undefined) return wrong('新说的每一句都要带正文，和事件一起写')
          left.delete(`${chat_id}:${n}`)
          const words = chatText.safeParse(t.text)
          if (!words.success) return wrong('这句话是空的，或者太长')
          if (spokenSecret(words.data, known))
            return fail('failure', 'secret_detected', '话里有密钥，没有存')
          insert([chat_id, n, e.actor, to, words.data, t.external ? 1 : 0, e.ts])
        }
      }
      if (left.size > 0) return wrong('有正文对不上这一批新说的话')
      const deleted = deletedIn(events)
      if (deleted.length === 0) return null
      for (const id of deleted) db.prepare('DELETE FROM chat_texts WHERE chat_id = ?').run(id)
      const rest = db
        .prepare(`SELECT ${columns} FROM chat_texts ORDER BY chat_id, n`)
        .all() as Record<string, SqlValue>[]
      db.prepare('DELETE FROM chat_texts').run()
      for (const r of rest) insert(Object.values(r))
      return null
    },

    /** 提交以后：这一批删过对话就记下要清，先不清；返回要不要当场清一次。 */
    committed(events: readonly LedgerEvent[]): boolean {
      const deleted = deletedIn(events).length > 0
      if (deleted) pending = true
      return deleted
    },
    /** 打开账本以后：以前删过对话的清一次。 */
    recover(): void {
      const deleted = db
        .prepare(`SELECT 1 FROM events WHERE ${CHAT_EVENTS} AND type = 'chat.deleted' LIMIT 1`)
        .get()
      if (!deleted) return
      pending = true
      retry()
    },
    pending: () => pending,
    retry,
  }
}
