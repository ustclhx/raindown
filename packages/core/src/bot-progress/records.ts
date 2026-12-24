import { redactSecrets } from '../ledger/redact.ts'
import { type JsonCommandOptions, jsonCommandRound } from '../local-command/json.ts'
import { utcTime } from './map.ts'
import { listAt, PathMismatch, valuesAt } from './paths.ts'
import { ARG_RE } from './read.ts'
import { AFTER_ARG, ITEM_ARG } from './schema.ts'
import type {
  BotAnswersConfig,
  PlatformRecord,
  ProgressFailureReason,
  ReadBudget,
  ReadRecords,
} from './types.ts'

/**
 * 读一个事项的一页记录（add-platform-signoff D2、D4、D5）。命令怎么运行、输出怎么解析见 `local-command/json.ts`。
 * 登记的字段对不上，这一页就算没读到，不当成没有回答；只有"是不是本人"对不上时记成不是本人。
 */

/** 一个 bot 一轮的上限（D5）；`deadline` 按这台电脑的时钟算，因为等的是真的命令。 */
export const recordsBudget = (signal?: AbortSignal): ReadBudget => ({
  commands: 20,
  bytes: 4 * 1024 * 1024,
  deadline: Date.now() + 60_000,
  ...(signal === undefined ? {} : { signal }),
})

/** 只在本文件里用来从中间退出；对外是返回值。 */
class Unread extends Error {
  constructor(readonly reason: ProgressFailureReason) {
    super(reason)
  }
}

/** 进度里把像密钥的事项编号换成了摘要（`map.ts`），平台不认得它。 */
const MASKED_ID_RE = /^sha256:[0-9a-f]{64}$/
/** 编号能不能放进命令、写进账本和状态文件：像选项、像密钥的不能。 */
const usableId = (id: string): boolean => ARG_RE.test(id) && redactSecrets(id) === id
/** 这个事项编号能不能拿去读：像密钥、在进度里被换成摘要的不能。 */
export const recordsReadable = (item: string): boolean => usableId(item) && !MASKED_ID_RE.test(item)

export const readRecords: ReadRecords = async (config, item, after, budget) => {
  if (!recordsReadable(item) || (after !== null && !usableId(after)))
    return { ok: false, reason: 'field_invalid' }
  if (budget.signal?.aborted) return { ok: false, reason: 'stopped' }
  if (budget.commands <= 0) return { ok: false, reason: 'too_many_pages' }
  if (budget.bytes <= 0) return { ok: false, reason: 'output_too_large' }
  const options: JsonCommandOptions = {
    limits: { totalMs: budget.deadline - Date.now(), bytes: budget.bytes },
    ...(budget.signal === undefined ? {} : { signal: budget.signal }),
  }
  const run = jsonCommandRound(options, (bytes) => {
    budget.bytes -= bytes
  })
  budget.commands -= 1
  const values = new Map([
    [ITEM_ARG, item],
    [AFTER_ARG, after ?? ''],
  ])
  const argv = after === null ? config.read : config.read_after
  const read = await run(argv.map((arg) => values.get(arg) ?? arg))
  if (!read.ok) return read
  try {
    return { ok: true, records: pageOf(read.output, config, after) }
  } catch (err) {
    if (err instanceof Unread) return { ok: false, reason: err.reason }
    throw err
  }
}

function pageOf(output: unknown, config: BotAnswersConfig, after: string | null) {
  let entries: unknown[]
  try {
    entries = listAt(output, config.records)
  } catch {
    throw new Unread('items_missing')
  }
  const seen = new Set<string>()
  return entries.map((entry) => {
    const record = recordOf(entry, config)
    // 又给出了已经读过的那一条：没有往前走，再读也读不完。
    if (record.id === after) throw new Unread('cursor_invalid')
    if (seen.has(record.id)) throw new Unread('duplicate_conflict')
    seen.add(record.id)
    return record
  })
}

function recordOf(entry: unknown, { fields, owner }: BotAnswersConfig): PlatformRecord {
  const id = idAt(entry, fields.id)
  if (id === null) throw new Unread('field_missing')
  const when = at(entry, fields.at)[0]
  if (when === undefined || when === null) throw new Unread('field_missing')
  const time = utcTime(when)
  if (time === null) throw new Unread('field_invalid')
  return {
    id,
    at: time,
    by_owner: isOwner(entry, owner),
    questions: listed(entry, fields.questions).map((q) => ({
      prompt: textAt(q, fields.prompt),
      options: listed(q, fields.options).map((o) => ({
        label: textAt(o, fields.label),
        extra: hasMore(o, fields.label.split('.')),
      })),
    })),
    answers: idAt(entry, fields.answers),
    text: optionalText(entry, fields.text),
  }
}

function at(root: unknown, path: string): unknown[] {
  try {
    return valuesAt(root, path)
  } catch (err) {
    if (err instanceof PathMismatch) throw new Unread('field_invalid')
    throw err
  }
}

/** 几题、几个选项：整个没有是零个；摊开之后少了其中一个的内容，是对不上，不能少数一个。 */
function listed(root: unknown, path: string): unknown[] {
  const found = at(root, path)
  const missing = found.some((v) => v === undefined || v === null)
  if (!missing) return found
  if (path.includes('[]')) throw new Unread('field_missing')
  return []
}

/** 编号：文字或整数；没有、为空为 null。不能用的，这一页不收。 */
function idAt(root: unknown, path: string): string | null {
  const value = at(root, path)[0]
  if (value === undefined || value === null || value === '') return null
  const id = Number.isSafeInteger(value) ? String(value) : value
  if (typeof id !== 'string' || !usableId(id)) throw new Unread('field_invalid')
  return id
}

function optionalText(root: unknown, path: string): string | null {
  const value = at(root, path)[0]
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw new Unread('field_invalid')
  return value
}
function textAt(root: unknown, path: string): string {
  const text = optionalText(root, path)
  if (text === null) throw new Unread('field_missing')
  return text
}

/** 一个选项除了名称还有没有别的内容；null 和空文字不算内容。 */
function hasMore(option: unknown, [key, ...rest]: string[]): boolean {
  return Object.entries(option as Record<string, unknown>).some(([k, v]) =>
    k === key ? rest.length > 0 && hasMore(v, rest) : v !== null && v !== '',
  )
}

/** 逐项与登记相符才算本人：缺了必有的、值或类型不对、多出没登记的字段（哪怕是空的），都不算。 */
function isOwner(entry: unknown, owner: BotAnswersConfig['owner']): boolean {
  let who: unknown
  try {
    who = valuesAt(entry, owner.at)[0]
  } catch {
    return false
  }
  if (typeof who !== 'object' || who === null || Array.isArray(who)) return false
  if (Object.keys(who).some((key) => !Object.hasOwn(owner.only, key))) return false
  return Object.entries(owner.only).every(([key, allowed]) => {
    const value: unknown = Object.hasOwn(who, key) ? (who as Record<string, unknown>)[key] : null
    return allowed.some((a) => a === value)
  })
}
