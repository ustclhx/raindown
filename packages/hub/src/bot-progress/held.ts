import { createHash } from 'node:crypto'
import {
  clipText,
  PROGRESS_FAILURES,
  PROGRESS_OPTIONAL_FIELDS,
  PROGRESS_REQUIRED_FIELDS,
  PROGRESS_STATES,
  type ProgressItem,
  type ProgressProblem,
  type ProgressSnapshot,
  redactSecrets,
} from '@raindown/core'
import { z } from 'zod'

/**
 * 中枢手里每个 bot 的一份平台进度（add-platform-progress D3、D4）：怎么收一份快照、怎么记一次没读成。
 * 都是纯函数，不知道快照从哪来；存成 `state/bot-progress.json`，整份可丢。
 */

/** 关了的从中枢看到时起留多久。 */
export const CLOSED_KEEP_MS = 7 * 24 * 60 * 60 * 1000
/** 连续多久没读成才写进日报。 */
export const OUTAGE_MIN_MS = 30 * 60 * 1000
const TEXT_MAX = 500

const time = z.iso.datetime()
const heldItem = z.strictObject({
  id: z.string(),
  title: z.string(),
  state: z.enum(PROGRESS_STATES),
  updated_at: time,
  waiting_for: z.string().nullable(),
  question: z.string().nullable(),
  note: z.string().nullable(),
  place: z.string().nullable(),
  number: z.string().nullable(),
  links: z.array(z.string()),
  task_ids: z.array(z.string()),
  /** 中枢看到它关了的时间；没关为 null。 */
  closed_at: time.nullable(),
  /** 没关、但最近读成的那一轮里没有它：再有一轮没有就移除。 */
  missed: z.boolean(),
})
const problem = z.union([
  z.strictObject({
    reason: z.enum(PROGRESS_FAILURES),
    command: z.enum(['open', 'open_next', 'recent']),
    field: z.enum([...PROGRESS_REQUIRED_FIELDS, ...PROGRESS_OPTIONAL_FIELDS]).exactOptional(),
    item: z.number().int().exactOptional(),
    status: z.string().exactOptional(),
  }),
  z.strictObject({ reason: z.literal('registration_invalid') }),
]) satisfies z.ZodType<ProgressProblem>
const heldBot = z.strictObject({
  name: z.string(),
  /** 这些事项是从哪个平台读来的；登记写坏、又从来没读成过时为 null。 */
  platform: z.string().nullable(),
  last_success_at: time.nullable(),
  problem: problem.nullable(),
  failing_since: time.nullable(),
  /** 最近一次已经恢复的、连续半小时以上的故障：日报要提，哪怕写日报时已经好了。 */
  outage: z.strictObject({ since: time, until: time }).nullable(),
  items: z.array(heldItem),
})
export const heldFile = z.strictObject({
  version: z.literal(1),
  bots: z.record(z.string(), heldBot),
})

export type HeldItem = z.infer<typeof heldItem>
export type HeldBot = z.infer<typeof heldBot>

const iso = (ms: number) => new Date(ms).toISOString()

/** 快照以后会由别的机器发来，那里没有中枢的密钥名单：收的时候再遮一遍。 */
const clean = (text: string) => clipText(redactSecrets(text), TEXT_MAX)
const cleanOr = (text: string | null) => (text === null ? null : clean(text))

/** 编号要认得出同一件事，遮蔽或截短会让两件事变成一件：这时换成摘要。 */
function cleanId(id: string): string {
  return clean(id) === id ? id : `sha256-${createHash('sha256').update(id).digest('hex')}`
}

const cleanItem = (i: ProgressItem): ProgressItem => ({
  id: cleanId(i.id),
  title: clean(i.title),
  state: i.state,
  updated_at: i.updated_at,
  waiting_for: cleanOr(i.waiting_for),
  question: cleanOr(i.question),
  note: cleanOr(i.note),
  place: cleanOr(i.place),
  number: cleanOr(i.number),
  links: i.links.map(clean),
  task_ids: i.task_ids.filter((t) => clean(t) === t),
})

/** 收一份读完整的快照（D3）。 */
export function takeSnapshot(
  old: HeldBot | undefined,
  name: string,
  snapshot: ProgressSnapshot,
  now: number,
): HeldBot {
  // 换了平台，编号就不是同一套了。
  const before = new Map(
    old?.platform === snapshot.platform ? old.items.map((i) => [i.id, i] as const) : [],
  )
  const expired = (at: string) => now - Date.parse(at) >= CLOSED_KEEP_MS
  const items = new Map<string, HeldItem>()
  for (const raw of snapshot.open) {
    const item = cleanItem(raw)
    items.set(item.id, { ...item, closed_at: null, missed: false })
  }
  for (const raw of snapshot.closed) {
    const item = cleanItem(raw)
    const known = before.get(item.id)
    // 没见过它没关的样子，又是 7 天前就不再变的：早就关了，不当成刚关的。
    if (known === undefined && expired(item.updated_at)) continue
    // 过了 7 天、平台还在给的，留着原来的时间（不再显示），免得又当成刚关的。
    items.set(item.id, { ...item, closed_at: known?.closed_at ?? iso(now), missed: false })
  }
  for (const item of before.values()) {
    if (items.has(item.id)) continue
    if (item.closed_at !== null) {
      if (!expired(item.closed_at)) items.set(item.id, item)
    } else if (!item.missed) items.set(item.id, { ...item, missed: true })
  }
  const since = old?.failing_since ?? null
  return {
    name,
    platform: snapshot.platform,
    last_success_at: iso(now),
    problem: null,
    failing_since: null,
    outage:
      since !== null && now - Date.parse(since) >= OUTAGE_MIN_MS
        ? { since, until: iso(now) }
        : (old?.outage ?? null),
    items: [...items.values()],
  }
}

/** 这一轮没读成：上一份原样留着，只记原因和从何时起。 */
export function takeProblem(
  old: HeldBot | undefined,
  bot: { name: string; platform: string | null },
  problem: ProgressProblem,
  now: number,
): HeldBot {
  return {
    ...(old ?? { platform: bot.platform, last_success_at: null, outage: null, items: [] }),
    name: bot.name,
    problem:
      'status' in problem && problem.status !== undefined
        ? { ...problem, status: clean(problem.status) }
        : problem,
    failing_since: old?.failing_since ?? iso(now),
  }
}
