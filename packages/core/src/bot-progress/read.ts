import { JSON_COMMAND_LIMITS, jsonCommandRound } from '../local-command/json.ts'
import { type MappedItem, Mismatch, mapItem } from './map.ts'
import { listAt, valuesAt } from './paths.ts'
import { CURSOR_ARG } from './schema.ts'
import type {
  BotProgressConfig,
  ProgressFailure,
  ProgressLimits,
  ProgressState,
  ReadProgress,
  ReadProgressOptions,
} from './types.ts'

/**
 * 读一轮平台上的进度（add-platform-progress D1–D3）：先把没关的一页页读完，再读最近变化的一页。
 * 任何一步不成，整份不给。命令怎么运行、输出怎么解析见 `local-command/json.ts`；输出不进说明。
 */

export const PROGRESS_LIMITS: ProgressLimits = {
  ...JSON_COMMAND_LIMITS,
  pages: 10,
}

type Command = ProgressFailure['command']

/** 只在本文件里用来从中间退出；对外是返回值。 */
class Unread extends Error {
  constructor(readonly failure: ProgressFailure) {
    super(failure.reason)
  }
}

/** 平台给的编号、游标能不能放进命令：可见 ASCII、200 字以内、不以 `-` 开头，不会变成另一个选项。 */
export const ARG_RE = /^(?!-)[\x21-\x7e]{1,200}$/

const isClosed = (state: ProgressState) => state === 'done' || state === 'cancelled'

export const readProgress: ReadProgress = async (config, o = {}) => {
  try {
    const run = runner(o)
    const open = await readOpen(config, run, o.limits?.pages ?? PROGRESS_LIMITS.pages)
    const recent: Found = new Map()
    collect(recent, await run('recent', config.recent), config, 'recent')
    const items = [...newest(open, recent).values()].map((m) => m.item)
    return {
      ok: true,
      snapshot: {
        platform: config.platform,
        read_at: (o.now?.() ?? new Date()).toISOString(),
        open: items.filter((i) => !isClosed(i.state)),
        closed: items.filter((i) => isClosed(i.state)),
      },
    }
  } catch (err) {
    if (err instanceof Unread) return { ok: false, failure: err.failure }
    throw err
  }
}

/** 按编号收着的事项；`at` 是它在那一页里的第几个。 */
type Found = Map<string, MappedItem & { at: number }>

/**
 * 两份合成一份：`recent` 里没关的也留着（可能是翻页时漏掉的）；两份里都有的，平台上更新时间新的为准，
 * 不看哪条命令后运行（`recent` 可能给出旧的）。时间相同、内容不同，说不清哪个对，整份不收。
 */
function newest(open: Found, recent: Found): Found {
  const all = new Map(open)
  for (const [id, r] of recent) {
    const o = open.get(id)
    if (o !== undefined && o.raw !== r.raw && o.item.updated_at === r.item.updated_at)
      throw new Unread({ reason: 'duplicate_conflict', command: 'recent', item: r.at })
    // 都是同一种写法的 UTC 时间，按文字比就是按先后比。
    if (o === undefined || r.item.updated_at > o.item.updated_at) all.set(id, r)
  }
  return all
}

type Run = (command: Command, argv: readonly string[]) => Promise<unknown>

/** 依次运行这一轮的命令，共用整轮的时限与输出上限；返回解析好的输出。 */
function runner(o: ReadProgressOptions): Run {
  const round = jsonCommandRound(o)
  return async (command, argv) => {
    const read = await round(argv)
    if (!read.ok) throw new Unread({ reason: read.reason, command })
    return read.output
  }
}

async function readOpen(config: BotProgressConfig, run: Run, pages: number): Promise<Found> {
  const found: Found = new Map()
  const used = new Set<string>()
  let command: Command = 'open'
  let argv = config.open
  for (let page = 1; ; page++) {
    const output = await run(command, argv)
    collect(found, output, config, command)
    const cursor = nextCursor(output, config, command)
    if (cursor === null || config.open_next === undefined) return found
    // 转回已经读过的一页，再读也读不完。
    if (used.has(cursor)) throw new Unread({ reason: 'cursor_invalid', command })
    if (page >= pages) throw new Unread({ reason: 'too_many_pages', command })
    used.add(cursor)
    command = 'open_next'
    argv = config.open_next.map((arg) => (arg === CURSOR_ARG ? cursor : arg))
  }
}

/** 下一页的游标；没有、为 null 或空串就是读完了。 */
function nextCursor(output: unknown, config: BotProgressConfig, command: Command): string | null {
  if (config.next === undefined) return null
  const bad = () => new Unread({ reason: 'cursor_invalid', command })
  let value: unknown
  try {
    value = valuesAt(output, config.next)[0]
  } catch {
    throw bad()
  }
  if (value === undefined || value === null || value === '') return null
  const cursor = Number.isSafeInteger(value) ? String(value) : value
  if (typeof cursor !== 'string' || !ARG_RE.test(cursor)) throw bad()
  return cursor
}

/** 把一页里的事项收进来；同一个编号再出现，内容必须一样。 */
function collect(into: Found, output: unknown, config: BotProgressConfig, command: Command): void {
  let entries: unknown[]
  try {
    entries = listAt(output, config.items)
  } catch {
    throw new Unread({ reason: 'items_missing', command })
  }
  entries.forEach((entry, i) => {
    let mapped: MappedItem
    try {
      mapped = mapItem(entry, config)
    } catch (err) {
      if (err instanceof Mismatch) throw new Unread({ ...err.fact, command, item: i + 1 })
      throw err
    }
    const same = into.get(mapped.item.id)
    if (same !== undefined && same.raw !== mapped.raw)
      throw new Unread({ reason: 'duplicate_conflict', command, item: i + 1 })
    into.set(mapped.item.id, { ...mapped, at: i + 1 })
  })
}
