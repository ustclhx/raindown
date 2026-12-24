import { createHash } from 'node:crypto'
import { z } from 'zod'
import { redactSecrets, redactThenClip } from '../ledger/redact.ts'
import { valuesAt } from './paths.ts'
import { progressTime } from './schema.ts'
import type { BotProgressConfig, ProgressFailure, ProgressField, ProgressItem } from './types.ts'

/** 一个平台事项按对照转成统一样子（add-platform-progress D1、D4、D5）。对不上就抛 `Mismatch`，不猜。 */

/** 对不上的是什么；`read.ts` 补上是哪条命令、第几个事项。 */
export class Mismatch extends Error {
  constructor(readonly fact: Pick<ProgressFailure, 'reason' | 'field' | 'status'>) {
    super(fact.reason)
  }
}
const invalid = (field: ProgressField) => new Mismatch({ reason: 'field_invalid', field })

/** 每一项文字的上限。 */
export const PROGRESS_TEXT_MAX = 500
const ID_MAX = 200

const clean = (text: string, max = PROGRESS_TEXT_MAX): string => redactThenClip(text, max)

/** 中枢生成的任务编号（`generateTaskId`），前后不能还连着编号用的字符。 */
const TASK_ID_RE = /(?<![A-Za-z0-9_-])t-\d{8}-\d{6}-[0-9a-f]{6}(?![A-Za-z0-9_-])/g

/** 文字里写着的全部任务编号，去重。 */
export const taskIdsIn = (texts: readonly string[]): string[] => [
  ...new Set(texts.flatMap((t) => t.match(TASK_ID_RE) ?? [])),
]

/** 文字或数字；没有值、空白为 null。太大的整数在解析时已经丢了位数，不能用。 */
function scalar(value: unknown, field: ProgressField): string | null {
  if (value === undefined || value === null) return null
  if (typeof value === 'string') return value.trim() === '' ? null : value
  if (typeof value !== 'number' || (Number.isInteger(value) && !Number.isSafeInteger(value)))
    throw invalid(field)
  return String(value)
}

const isoWithZone = z.iso.datetime({ offset: true })
/** 小于它的数字当作秒（到公元 5138 年），否则当作毫秒（从 1973 年起）。 */
const SECONDS_BELOW = 1e11

/** 换成账本与快照的时间格式（UTC，写到毫秒）；写法认不出来为 null。 */
export function utcTime(value: unknown): string | null {
  const ms =
    typeof value === 'number'
      ? value * (value < SECONDS_BELOW ? 1000 : 1)
      : typeof value === 'string' && isoWithZone.safeParse(value).success
        ? Date.parse(value)
        : Number.NaN
  const date = new Date(ms)
  if (!(ms > 0) || Number.isNaN(date.getTime())) return null
  const time = date.toISOString()
  // 公元 9999 年以后的写法快照不认（多半是把微秒当成了毫秒）。
  return progressTime.safeParse(time).success ? time : null
}

function timeOf(value: unknown): string {
  const time = utcTime(value)
  if (time === null) throw invalid('updated_at')
  return time
}

export interface MappedItem {
  item: ProgressItem
  /** 遮蔽和截短之前的全部内容，用来认出"同一编号、内容不同"。 */
  raw: string
}

export function mapItem(entry: unknown, config: BotProgressConfig): MappedItem {
  const { fields, status } = config
  const at = (field: ProgressField): unknown[] => {
    const path = fields[field]
    if (path === undefined) return []
    try {
      return valuesAt(entry, path)
    } catch {
      throw invalid(field)
    }
  }
  const required = (field: ProgressField, value: unknown): string => {
    const text = scalar(value, field)
    if (text === null) throw new Mismatch({ reason: 'field_missing', field })
    return text
  }
  const list = (field: ProgressField): string[] => at(field).flatMap((v) => scalar(v, field) ?? [])
  const joined = (field: ProgressField): string | null => {
    const texts = list(field)
    return texts.length === 0 ? null : texts.join('\n')
  }

  const id = required('id', at('id')[0])
  if (id.length > ID_MAX) throw invalid('id')
  const title = required('title', at('title')[0])
  // 状态也可能是数字或真假。
  const given = at('status')[0]
  const word = required('status', typeof given === 'boolean' ? String(given) : given)
  const state = Object.hasOwn(status, word) ? status[word] : undefined
  if (state === undefined)
    throw new Mismatch({ reason: 'status_unknown', status: clean(word, 100) })
  const updated = at('updated_at')[0]
  if (updated === undefined || updated === null)
    throw new Mismatch({ reason: 'field_missing', field: 'updated_at' })

  const raw = {
    id,
    title,
    state,
    updated_at: timeOf(updated),
    waiting_for: joined('waiting_for'),
    question: joined('question'),
    note: joined('note'),
    place: joined('place'),
    number: joined('number'),
    links: list('links'),
  }
  const optional = (text: string | null) => (text === null ? null : clean(text))
  return {
    raw: JSON.stringify(raw),
    item: {
      // 编号只用来认是不是同一件事；万一长得像密钥，换成它的摘要。
      id: redactSecrets(id) === id ? id : `sha256:${createHash('sha256').update(id).digest('hex')}`,
      title: clean(title),
      state,
      updated_at: raw.updated_at,
      waiting_for: optional(raw.waiting_for),
      question: optional(raw.question),
      note: optional(raw.note),
      place: optional(raw.place),
      number: optional(raw.number),
      links: raw.links.map((l) => clean(l)),
      task_ids: taskIdsIn([title, raw.note ?? '', raw.question ?? '', ...raw.links]),
    },
  }
}
