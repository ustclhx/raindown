import { canSeeTask, loadPrincipalSync, visibilityOfTask } from '@raindown/core'
import type { LedgerStore } from '../src/index.ts'

/**
 * 给角色的话里只能有它此刻看得到的编号（add-conversation D3）：从文字里找出全部编号，减去它看得到的，剩下的就是
 * 漏出去的。
 */

const ID =
  /\b(?:[a-z]-[0-9a-f]{16}|t-\d{8}-\d{6}-[0-9a-z]{6}|t-[a-z]\d+|tr-[0-9a-f]{12}|tok_[0-9a-f]{12})\b/g
export const idsIn = (text: string): string[] => [...new Set(text.match(ID))]

/** `role` 此刻看得到的：能进的项目里给它的几轮和看得见的任务，连同对话编号、它自己的领取编号。 */
function visibleTo(ledger: LedgerStore, home: string, role: string): Set<string> {
  const read = loadPrincipalSync(home, role)
  if (!read.ok) return new Set()
  const turns = ledger.chats
    .turns({ role })
    .filter((t) => read.data.workspaces.includes(t.workspace))
    .flatMap((t) => [
      t.turn_id,
      t.chat_id,
      ...ledger.chats
        .events(t.chat_id)
        .flatMap((e) =>
          e.type === 'chat.claimed' && e.payload.role === role ? [e.payload.claim_id] : [],
        ),
    ])
  const tasks = ledger
    .listTasks({ limit: -1 })
    .filter((t) => canSeeTask(read.data, visibilityOfTask(t)))
    .flatMap((t) => [
      t.id,
      ...ledger
        .taskClaims(t.id)
        .flatMap((c) => (c.claimant === `role:${role}` ? [c.claim_id] : [])),
    ])
  return new Set([...turns, ...tasks])
}

/** 漏出去的编号；`asked` 是它自己在请求里写的，回给它不算漏。 */
export function leaked(
  ledger: LedgerStore,
  home: string,
  role: string,
  text: string,
  asked = '',
): string[] {
  const known = visibleTo(ledger, home, role)
  const own = new Set(idsIn(asked))
  return idsIn(text).filter((id) => !known.has(id) && !own.has(id))
}
