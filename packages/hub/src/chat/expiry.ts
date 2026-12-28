import {
  CHAT_CLAIM_MINUTES,
  CHAT_OVERDUE_MINUTES,
  clipText,
  fail,
  INBOX_TITLE_MAX,
  ok,
  type Result,
} from '@raindown/core'
import { inboxItemCreated } from '../inbox/item.ts'
import type { ChatTurnRow } from '../ledger/chat.ts'
import type { LedgerStore } from '../ledger/store.ts'

/**
 * 一轮取走以后多久没回算作废（add-conversation D2）。到没到期只在这里判：领取、回话按请求到达的时刻，
 * 打开页面和 30 秒清扫按当时的时刻，都先调它把到期的记下，所以清扫没跑到也判得一样。
 */

export const EXPIRED_REASON = `取走 ${CHAT_CLAIM_MINUTES} 分钟了还没回`

/** 到期的时刻算到期，早一毫秒不算。 */
export const isTurnDue = (t: Pick<ChatTurnRow, 'state' | 'due_at'>, at: number): boolean =>
  t.state === 'claimed' && t.due_at !== null && Date.parse(t.due_at) <= at

/**
 * 把到期没回的各记一条 `expired`。已经结束的不动，不因为请求早到而挽回。
 * 某一轮没记成时接着记别的，最后返回那个错；它仍算在回，下次再记。
 */
export function expireTurns(
  ledger: Pick<LedgerStore, 'chats' | 'append'>,
  at: number,
  which: { role?: string; chat_id?: string } = {},
): Result<number> {
  let written = 0
  let failed: Result<never> | null = null
  for (const t of ledger.chats.turns({ ...which, state: 'claimed' })) {
    if (!isTurnDue(t, at)) continue
    const r = ledger.append(
      {
        type: 'chat.ended',
        workspace: t.workspace,
        payload: { chat_id: t.chat_id, turn_id: t.turn_id, how: 'expired' },
      },
      { actor: 'hub' },
    )
    if (r.ok) written++
    else failed ??= fail(r.error.kind, r.error.code, r.error.message)
  }
  return failed ?? ok(written)
}

/** 没人来取的提醒：一次等待只有一条。总入口取走后又并进新话的，是另一次等待。 */
export const chatItemId = (turn_id: string, since_seq: number) => `chat.${turn_id}.${since_seq}`

/**
 * 满 15 分钟没人来取的几轮（D14），`since` 是开始等的时刻：按开始等的那条事件算，重启、换通知编号都不重来。
 * 收件箱的提醒、看板和导航上的"等你"、日报都从这里取，一轮算一件。不读对话正文。
 */
export const overdueTurns = (
  ledger: Pick<LedgerStore, 'chats'>,
  at: number,
  workspace: string | null = null,
): (ChatTurnRow & { since: string })[] =>
  ledger.chats.turns({ state: 'waiting' }).flatMap((t) => {
    if (workspace !== null && t.workspace !== workspace) return []
    const since = ledger.chats.events(t.chat_id).find((e) => e.seq === t.since_seq)?.ts
    return since === undefined || at - Date.parse(since) < CHAT_OVERDUE_MINUTES * 60_000
      ? []
      : [{ ...t, since }]
  })
/** 提醒和看板上写的同一句。 */
export const overdueTitle = (name: string) =>
  `${CHAT_OVERDUE_MINUTES} 分钟了，${name}还没来取你的话`

/**
 * 没人来取的，在"等你"里各开一条提醒（D14）。
 * 不写说了什么：对话删掉以后，提醒里也不能留着原话。关闭在 `inbox/reactor.ts`。
 */
export function remindUnclaimed(
  ledger: Pick<LedgerStore, 'chats' | 'append' | 'getInboxItem'>,
  at: number,
  nameOf: (role: string) => string,
): Result<number> {
  let written = 0
  let failed: Result<never> | null = null
  for (const t of overdueTurns(ledger, at)) {
    const item_id = chatItemId(t.turn_id, t.since_seq)
    if (ledger.getInboxItem(item_id) !== null) continue
    const r = ledger.append(
      inboxItemCreated(ledger, {
        workspace: t.workspace,
        payload: {
          item_id,
          source: 'chat',
          source_ref: t.turn_id,
          title: clipText(overdueTitle(nameOf(t.role)), INBOX_TITLE_MAX),
          body: '可以在对话里改发给别的 bot，或者不等了。它来取走以后，这条提醒会自动关闭。',
          actions: [],
        },
      }),
      { actor: 'hub', at },
    )
    if (r.ok) written++
    else failed ??= fail(r.error.kind, r.error.code, r.error.message)
  }
  return failed ?? ok(written)
}
