import { listAt, PathMismatch, valuesAt } from '../bot-progress/paths.ts'
import {
  type JsonCommandFailure,
  type JsonCommandOptions,
  jsonCommandRound,
} from '../local-command/json.ts'
import { cmp } from './collect.ts'
import type { BotList, BotListItem, BotListStatus, BotManifest } from './types.ts'
import { sha256 } from './versions.ts'

/**
 * 平台上的清单（add-bot-restore D7）：照登记运行只读命令，只留写明的字段。几份合用一轮的时限和输出上限，每份单独成败；
 * 对不上就算没读到，不当成空表。原因只带位置和类别，不带命令的输出。
 */

export const LIST_MAX_BYTES = 128 * 1024

export interface ListFailure {
  reason:
    | JsonCommandFailure
    | 'items_missing'
    | 'where_missing'
    | 'field_missing'
    | 'field_invalid'
    | 'too_large'
    | 'secret'
  /** `where` 的位置，或字段名。 */
  field?: string
  /** 输出里的第几项，从 1 数起。 */
  item?: number
}
export type ListReading = { ok: true; items: BotListItem[] } | { ok: false; failure: ListFailure }

type Entry = NonNullable<BotManifest['lists']>[number]

/** 登记里这一份的摘要：改过就不沿用以前读到的。 */
export const listSource = (list: BotList): string => sha256(JSON.stringify(list))

class Unread extends Error {
  constructor(readonly failure: ListFailure) {
    super(failure.reason)
  }
}

/** 逐份读；一份读不到不影响别的。 */
export async function readLists(
  lists: readonly BotList[],
  o: JsonCommandOptions = {},
): Promise<ListReading[]> {
  const run = jsonCommandRound(o)
  const out: ListReading[] = []
  for (const list of lists) {
    const read = await run(list.command)
    if (!read.ok) {
      out.push({ ok: false, failure: { reason: read.reason } })
      continue
    }
    try {
      out.push({ ok: true, items: itemsOf(read.output, list) })
    } catch (err) {
      if (!(err instanceof Unread)) throw err
      out.push({ ok: false, failure: err.failure })
    }
  }
  return out
}

function itemsOf(output: unknown, list: BotList): BotListItem[] {
  let entries: unknown[]
  try {
    entries = listAt(output, list.items)
  } catch {
    throw new Unread({ reason: 'items_missing' })
  }
  const where = Object.entries(list.where ?? {})
  for (const [path] of where) {
    if (entries.length > 0 && entries.every((e) => placeOf(e, path) === undefined))
      throw new Unread({ reason: 'where_missing', field: path })
  }
  const items = entries.flatMap((entry, i) =>
    where.every(([path, want]) => placeOf(entry, path) === want)
      ? [itemOf(entry, list, i + 1)]
      : [],
  )
  // 平台给的先后会变，按内容排好，没变就逐字节相同。
  const sorted = items.map((item) => [JSON.stringify(item), item] as const)
  sorted.sort(([a], [b]) => cmp(a, b))
  const result = sorted.map(([, item]) => item)
  if (Buffer.byteLength(JSON.stringify(result)) > LIST_MAX_BYTES)
    throw new Unread({ reason: 'too_large' })
  return result
}

/** `where` 用：这一项里没有这个位置时为 undefined。 */
function placeOf(entry: unknown, path: string): unknown {
  try {
    return valuesAt(entry, path)[0]
  } catch (err) {
    if (err instanceof PathMismatch) return undefined
    throw err
  }
}

function itemOf(entry: unknown, list: BotList, item: number): BotListItem {
  const read = (field: string, path: string): BotListItem[string] | null => {
    const invalid = new Unread({ reason: 'field_invalid', field, item })
    let value: unknown
    try {
      value = valuesAt(entry, path)[0]
    } catch {
      throw invalid
    }
    if (value === undefined || value === null) return null
    if (typeof value === 'string' || typeof value === 'boolean') return value
    // 太大的整数在解析时已经丢了位数，太大的小数会变成无穷。
    if (
      typeof value !== 'number' ||
      !Number.isFinite(value) ||
      (Number.isInteger(value) && !Number.isSafeInteger(value))
    )
      throw invalid
    return value
  }
  const out: [string, BotListItem[string]][] = []
  for (const [field, path] of Object.entries(list.fields)) {
    const value = read(field, path)
    if (value === null) throw new Unread({ reason: 'field_missing', field, item })
    out.push([field, value])
  }
  for (const [field, path] of Object.entries(list.optional ?? {})) {
    const value = read(field, path)
    if (value !== null) out.push([field, value])
  }
  return Object.fromEntries(out)
}

/** 供密钥扫描：存下来的样子，和每段文字的原文（引号、换行转义过的认不出来）。 */
export const listForScan = (items: readonly BotListItem[]): string =>
  [
    JSON.stringify(items, null, 2),
    ...items.flatMap((item) => Object.entries(item).map(([k, v]) => `${k}: ${v}`)),
  ].join('\n')

/**
 * 这一版的清单：读到的用新的，没读到的沿用登记没改过的上一份，都没有就不写；登记里去掉的不再写。
 * `readings` 为 null 是这一次不读（退回里的存版）。
 */
export function listEntries(
  lists: readonly BotList[],
  readings: readonly ListReading[] | null,
  previous: BotManifest['lists'],
): Entry[] {
  return lists.flatMap((list, i) => {
    const source = listSource(list)
    const read = readings?.[i]
    if (read?.ok) return [{ title: list.title, source, items: read.items }]
    return previous?.filter((p) => p.source === source).slice(0, 1) ?? []
  })
}

/** 每份的读取状态；中枢停机时没读完的不算失败，状态不变。 */
export function listStatuses(
  lists: readonly BotList[],
  readings: readonly ListReading[],
  old: readonly BotListStatus[],
  at: string,
): BotListStatus[] {
  return lists.map((list, i) => {
    const source = listSource(list)
    const read = readings[i] as ListReading
    const before = old.find((s) => s.source === source) ?? {
      source,
      title: list.title,
      last_success_at: null,
      failed_since: null,
      reason: null,
    }
    if (read.ok) return { ...before, last_success_at: at, failed_since: null, reason: null }
    if (read.failure.reason === 'stopped') return before
    return {
      ...before,
      failed_since: before.failed_since ?? at,
      reason: listFailureText(read.failure),
    }
  })
}

const REASON_TEXT: Record<ListFailure['reason'], (f: ListFailure) => string> = {
  command_not_started: () => '程序没能运行起来。请看看登记里写的程序还在不在、有没有执行权限',
  command_failed: () =>
    '平台的程序报错退出了。请看看平台开着没有、登录过期没有，或者在终端里运行一次登记的命令',
  timeout: () => '等太久没有结果。请看看平台是不是卡住了',
  output_too_large: () => '几份清单的输出加起来太多（最多 4 MiB）。请让登记的命令少输出一些',
  output_invalid: () => '输出不是 JSON。请看看登记的命令是不是少写了输出 JSON 的选项',
  stopped: () => '停下了，没有读完',
  items_missing: () => '在登记的位置（items）没有找到列表。请对照命令的输出改 items',
  where_missing: (f) => `每一项里都没有“${f.field}”这个位置（where）。请对照命令的输出改 where`,
  field_missing: (f) =>
    `第 ${f.item} 项的“${f.field}”没有值，而它必须有。请对照命令的输出改 fields；有的项本来就没有的，写到 optional 里`,
  field_invalid: (f) =>
    `第 ${f.item} 项的“${f.field}”不是文字、数字或真假，存不了。请对照命令的输出改它的位置`,
  too_large: () => '内容超过 128 KiB，太多了。请少登记几个字段，或让命令少给一些',
  secret: () => '内容里像是有密钥，没有存。请在平台上把密钥拿掉',
}
export const listFailureText = (f: ListFailure): string => `${REASON_TEXT[f.reason](f)}。`

/** 该改登记里第几份的哪一项。 */
export function listFailurePath(index: number, list: BotList, f: ListFailure): string {
  const at = `lists.${index}`
  switch (f.reason) {
    case 'items_missing':
    case 'too_large':
    case 'secret':
      return `${at}.items`
    case 'where_missing':
      return `${at}.where`
    case 'field_missing':
    case 'field_invalid':
      return `${at}.${Object.hasOwn(list.fields, f.field ?? '') ? 'fields' : 'optional'}.${f.field}`
    default:
      return `${at}.command`
  }
}
