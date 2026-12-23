import {
  PROGRESS_VIEW_MAX,
  type ProgressAlert,
  type ProgressEntry,
  type ProgressSourceStatus,
  type ProgressView,
} from '@raindown/core'
import { CLOSED_KEEP_MS, type HeldBot, type HeldItem, OUTAGE_MIN_MS } from './held.ts'

/** 由中枢手里的各份平台进度算出给本人看的一份（add-platform-progress D3、D5）。 */

/** 现在登记着的一个 bot，和手里它的那一份；还没读过为 undefined。 */
export interface ShownBot {
  status: ProgressSourceStatus
  held: HeldBot | undefined
}

interface Copy {
  bot: ProgressSourceStatus
  platform: string
  item: HeldItem
}

const newer = (a: string | null, b: string | null) =>
  (b === null ? 0 : Date.parse(b)) - (a === null ? 0 : Date.parse(a))

/** 同一件事读到几份时，用平台上最后更新的那份；一样新用后读到的。 */
const byFreshness = (a: Copy, b: Copy) =>
  newer(a.item.updated_at, b.item.updated_at) || newer(a.bot.last_success_at, b.bot.last_success_at)

const kindOf = (e: ProgressEntry): keyof ProgressView['not_shown'] =>
  e.closed_at !== null ? 'closed' : e.state === 'needs_owner' ? 'needs_owner' : 'open'
const RANK = { needs_owner: 0, open: 1, closed: 2 } as const

export function progressView(
  bots: readonly ShownBot[],
  o: { linkable: (taskId: string) => boolean; now: number; task?: string; unreadable: boolean },
): ProgressView {
  const same = new Map<string, Copy[]>()
  for (const { status, held } of bots) {
    // 没读成过的没有平台，也没有事项。
    if (held === undefined || held.platform === null) continue
    const { platform } = held
    for (const item of held.items) {
      const key = JSON.stringify([platform, item.id])
      const copies = same.get(key) ?? []
      copies.push({ bot: status, platform, item })
      same.set(key, copies)
    }
  }
  const entries: ProgressEntry[] = []
  for (const copies of same.values()) {
    copies.sort(byFreshness)
    const { item, platform } = copies[0] as Copy
    if (item.closed_at !== null && o.now - Date.parse(item.closed_at) >= CLOSED_KEEP_MS) continue
    const { task_ids, missed: _, ...shown } = item
    const tasks = [...new Set(task_ids)].filter(o.linkable)
    const task_id = tasks.length === 1 ? (tasks[0] as string) : null
    if (o.task !== undefined && task_id !== o.task) continue
    entries.push({
      ...shown,
      platform,
      bots: copies.map(({ bot }) => ({ id: bot.id, name: bot.name })),
      task_id,
    })
  }
  entries.sort((a, b) => RANK[kindOf(a)] - RANK[kindOf(b)] || newer(a.updated_at, b.updated_at))
  const not_shown = { needs_owner: 0, open: 0, closed: 0 }
  for (const e of entries.slice(PROGRESS_VIEW_MAX)) not_shown[kindOf(e)]++
  return {
    bots: bots.map((b) => b.status),
    registrations_unreadable: o.unreadable,
    items: entries.slice(0, PROGRESS_VIEW_MAX),
    not_shown,
  }
}

/** [from, to) 里有过的、或此刻还没好的，连续半小时以上的故障；每个 bot 最多一条，还没好的优先。 */
export function progressAlerts(
  bots: readonly ShownBot[],
  o: { from: number; to: number; now: number },
): ProgressAlert[] {
  return bots.flatMap(({ status, held }) => {
    const { id, name, platform, last_success_at, failing_since } = status
    const alert = (since: string, until: string | null): ProgressAlert[] => [
      { key: `${id}:progress:${since}`, bot: id, name, platform, since, until, last_success_at },
    ]
    if (failing_since !== null && o.now - Date.parse(failing_since) >= OUTAGE_MIN_MS) {
      return alert(failing_since, null)
    }
    const past = held?.outage
    return past && Date.parse(past.until) >= o.from && Date.parse(past.since) < o.to
      ? alert(past.since, past.until)
      : []
  })
}
