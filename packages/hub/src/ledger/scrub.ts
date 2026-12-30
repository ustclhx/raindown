import {
  APPROVAL_DETAIL_MAX,
  APPROVAL_TARGET_MAX,
  AUTO_APPLY_REASON_MAX,
  DECISION_TEXT_MAX,
  type EventType,
  FLOW_ASK_MAX,
  FLOW_MISSED_DETAIL_MAX,
  FLOW_MISSING_WHY_MAX,
  FLOW_NOTE_MAX,
  findHighConfidenceSecrets,
  HANDOFF_NOTE_MAX,
  INBOX_BODY_MAX,
  INBOX_NOTE_MAX,
  INBOX_PUSH_REASON_MAX,
  INBOX_TITLE_MAX,
  KB_MISSED_QUERY_MAX,
  KNOWLEDGE_NOTE_MAX,
  NOTES_UNREAD_CHARS_MAX,
  PROTOCOL_MESSAGE_MAX,
  redactKnownSecrets,
  redactSecrets,
  redactThenClip,
  SUBMISSION_SUMMARY_MAX,
  SUGGESTION_REJECT_REASON_MAX,
  TEXT_FIELD_MAX_LENGTH,
} from '@raindown/core'
import { redactDeep } from '../secrets/redactor.ts'

/**
 * 账本写入前的脱敏（secret-hygiene "已知密钥值写出前遮掉"）分两档：
 *
 * - **名单替换**（已知密钥值 → `[secret:<路径>]`）作用于载荷中的**所有**字符串：精确匹配，不会误伤；
 * - **正则兜底**（疑似密钥 → `[REDACTED:<规则>]`）只作用于下面列出的**自由文本**字段：
 *   说明、结论、回复文字等。
 *
 * 合同（task.created 的 contract）等结构化、
 * 会被执行或被程序读取的字段只做名单替换，不跑正则：正则的误报会悄悄改掉它们
 * （例如 `tokenizer: bert-base-uncased`、`--token=localtest123`）。合同里的高置信度疑似密钥
 * 在创建任务时直接拒绝（`checkContractSecrets`）。
 */

/** 路径中的 `*` 表示数组的每一项。 */
type FieldPath = readonly string[]

export const FREE_TEXT_FIELDS: Partial<Record<EventType, readonly FieldPath[]>> = {
  'task.failed': [['message']],
  'task.cancelled': [['reason']],
  'task.blocked': [
    ['missing'],
    ['tried'],
    ['question', 'text'],
    ['question', 'options', '*', 'label'],
    ['question', 'options', '*', 'description'],
    ['question', 'recommended'],
    ['message'],
    ['approval', 'target'],
    ['approval', 'detail'],
  ],
  'task.unblocked': [['note'], ['approval', 'note']],
  // 补话（add-conversation D13）：接着做的 bot 会看到。
  'task.noted': [['text']],
  'task.replied': [['text']],
  // 工作流缺席的原因引自别的角色报的失败，下一步的人会看到。
  'task.created': [['basis', 'missing', '*', 'why']],
  'task.requeued': [['note'], ['retry_reason'], ['return_reason'], ['missing', '*', 'why']],
  // 收件箱条目的文字会外发到渠道（notify-channel "外发内容脱敏"），入账前就按自由文本处理。
  'inbox.item_created': [['title'], ['body'], ['options', '*']],
  'inbox.item_updated': [['title'], ['body']],
  'inbox.item_closed': [['note']],
  'inbox.pushed': [['reason']],
  // 交付任务（add-delivery-tasks D10）：结论与文本字段、退回原因、签收备注是自由文本。
  // 选项、证据、键等结构化值不在这里：含密钥时交付服务在写入前就拒收，名单替换不会改动它们。
  // 长文不列长度：它按字节限长，交的时候已经核过，不能按短文本的字数截。
  'task.submitted': [
    ['summary'],
    ['fields', '*', 'text'],
    ['fields', '*', 'doc'],
    ['knowledge', 'problems', '*', 'note'],
    ['did', '*', 'target'],
    ['did', '*', 'detail'],
  ],
  'task.returned': [['reason']],
  'task.accepted': [['note']],
  // 换手留言（add-role-claims D17）：接手的人会在任务说明里看到。
  'task.handed_off': [['note']],
  // 知识演进（add-knowledge-evolution D2、D5、D7）：检索的原话、开关的原因、退回的理由。
  'kb.missed': [['query']],
  'knowledge.auto_apply': [['reason']],
  'suggestion.reverted': [['note']],
  // 工作流（add-flows）：使用者开跑时、退回时写的话，每一步的说明里都有。
  'flow.started': [['ask']],
  'flow.decided': [['note']],
  // 没开成的原因里可能引了做法页写坏的那一处。
  'flow.missed': [['detail']],
}

/**
 * 自由文本字段的长度上限（字符）：正则兜底前后各截断一次（同 core 的 sanitizeText），
 * 保证脱敏后的载荷仍不超过 schema 的上限。未列出的字段由各自的协议 / 写入方限长。
 */
export const FREE_TEXT_LIMITS: Partial<Record<EventType, Readonly<Record<string, number>>>> = {
  'task.blocked': {
    missing: PROTOCOL_MESSAGE_MAX,
    tried: PROTOCOL_MESSAGE_MAX,
    'question.text': PROTOCOL_MESSAGE_MAX,
    'question.options.*.label': 100,
    'question.options.*.description': PROTOCOL_MESSAGE_MAX,
    'question.recommended': 100,
    'approval.target': APPROVAL_TARGET_MAX,
    'approval.detail': APPROVAL_DETAIL_MAX,
  },
  'task.unblocked': { 'approval.note': DECISION_TEXT_MAX },
  'task.noted': { text: NOTES_UNREAD_CHARS_MAX },
  'task.created': { 'basis.missing.*.why': FLOW_MISSING_WHY_MAX },
  'task.requeued': {
    retry_reason: PROTOCOL_MESSAGE_MAX,
    return_reason: DECISION_TEXT_MAX,
    'missing.*.why': FLOW_MISSING_WHY_MAX,
  },
  'inbox.item_created': { title: INBOX_TITLE_MAX, body: INBOX_BODY_MAX },
  'inbox.item_updated': { title: INBOX_TITLE_MAX, body: INBOX_BODY_MAX },
  'inbox.item_closed': { note: INBOX_NOTE_MAX },
  'inbox.pushed': { reason: INBOX_PUSH_REASON_MAX },
  'task.submitted': {
    summary: SUBMISSION_SUMMARY_MAX,
    'fields.*.text': TEXT_FIELD_MAX_LENGTH,
    'knowledge.problems.*.note': KNOWLEDGE_NOTE_MAX,
    'did.*.target': APPROVAL_TARGET_MAX,
    'did.*.detail': APPROVAL_DETAIL_MAX,
  },
  'task.returned': { reason: DECISION_TEXT_MAX },
  'task.accepted': { note: DECISION_TEXT_MAX },
  'task.handed_off': { note: HANDOFF_NOTE_MAX },
  'kb.missed': { query: KB_MISSED_QUERY_MAX },
  'knowledge.auto_apply': { reason: AUTO_APPLY_REASON_MAX },
  'suggestion.reverted': { note: SUGGESTION_REJECT_REASON_MAX },
  'flow.started': { ask: FLOW_ASK_MAX },
  'flow.decided': { note: FLOW_NOTE_MAX },
  'flow.missed': { detail: FLOW_MISSED_DETAIL_MAX },
}

function mapPath(value: unknown, path: FieldPath, fn: (s: string) => string): unknown {
  if (path.length === 0) return typeof value === 'string' ? fn(value) : value
  const [head, ...rest] = path
  if (head === '*') return Array.isArray(value) ? value.map((v) => mapPath(v, rest, fn)) : value
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value
  const obj = value as Record<string, unknown>
  if (!((head as string) in obj)) return value
  return { ...obj, [head as string]: mapPath(obj[head as string], rest, fn) }
}

/**
 * 账本写入用的名单替换：本账本的 extra 名单 + core 中注册的名单（不跑正则）。
 * 只给出替换函数，不暴露名单里的值（`SecretRedactor` 本身也不能枚举）。
 */
export const knownSecretRedactor =
  (extra?: (text: string) => string) =>
  (text: string): string =>
    redactKnownSecrets(extra ? extra(text) : text)

/**
 * 文本是否含有已登记的密钥值：与账本写入同一份名单，命中即替换结果不同。交付约定加载与结果单的
 * 结构化值检查（D2、D10）由中枢注入它，使"写入前的名单替换"永远不会改动这些值。
 */
export const knownSecretMatcher = (extra?: (text: string) => string) => {
  const known = knownSecretRedactor(extra)
  return (text: string): boolean => known(text) !== text
}

/** 使用者和 bot 的原话能不能照存：含登记过的密钥，或明显是密钥的不收。对话发话和点头、补话都用它。 */
export const spokenSecret = (text: string, known: (text: string) => boolean): boolean =>
  known(text) || findHighConfidenceSecrets(text).length > 0

/**
 * 使用者写的、要照原样存的几栏：点头和补话里同意的是哪一件、补了什么（add-conversation D11–D13），开跑和退回时写的
 * 话（add-flows D3）。差一个字就不是那件事，所以像密钥的整条不收，收下的写入时不再过正则、不截（`scrubPayload` 的
 * `checked`）；名单替换仍作用于它们，查过之后不会命中。
 */
const VERBATIM_FIELDS: Partial<Record<EventType, Readonly<Record<string, FieldPath>>>> = {
  'flow.started': { 开跑时写的话: ['ask'] },
  'flow.decided': { 退回时写的话: ['note'] },
  'task.blocked': { 对象: ['approval', 'target'], 细节: ['approval', 'detail'] },
  'task.unblocked': { 附的话: ['approval', 'note'] },
  'task.noted': { 补的话: ['text'] },
  'task.submitted': { 对象: ['did', '*', 'target'], 细节: ['did', '*', 'detail'] },
}

/** 写入前查照原样存的几栏，返回有密钥的是哪一栏；没有为 null。 */
export function verbatimSecret(
  type: string,
  payload: unknown,
  extra?: (text: string) => string,
): string | null {
  const known = knownSecretMatcher(extra)
  for (const [name, path] of Object.entries(VERBATIM_FIELDS[type as EventType] ?? {})) {
    let hit = false
    mapPath(payload, path, (s) => {
      hit ||= spokenSecret(s, known)
      return s
    })
    if (hit) return name
  }
  return null
}

/**
 * 交付任务与知识演进的自由文本（D10）与它们的 schema 一样按 Unicode 码点限长：按 UTF-16 单元截断会把
 * 合法的表情、生僻字文本截短，还可能切断一个字符。
 */
const CODE_POINT_LIMITED: ReadonlySet<string> = new Set([
  'task.created',
  'task.submitted',
  'task.returned',
  'task.accepted',
  'task.handed_off',
  'task.requeued',
  'kb.missed',
  'suggestion.reverted',
  'task.noted',
  // 同一种事件里别的字段按字符限长，只有这几项按码点。
  'task.blocked:approval.target',
  'task.blocked:approval.detail',
  'task.unblocked:approval.note',
  'task.submitted:did.*.target',
  'task.submitted:did.*.detail',
  'flow.started',
  'flow.decided',
])

/** 按码点截到 max 个字符以内（不切断字符）；未超限时原样返回。 */
export function clipCodePoints(text: string, max: number): string {
  if (text.length <= max) return text
  const points = Array.from(text)
  return points.length <= max ? text : points.slice(0, max).join('')
}

/**
 * 返回脱敏后的载荷：先对全部字符串做名单替换（本账本的 extra 名单 + core 中注册的名单），
 * 再对该事件类型的自由文本字段做正则兜底。`checked`：已经用 `verbatimSecret` 查过，照原样存的几栏不过正则。
 */
export function scrubPayload(
  type: string,
  payload: unknown,
  extra?: (text: string) => string,
  o: { checked?: true } = {},
): unknown {
  const known = knownSecretRedactor(extra)
  const asIs = o.checked
    ? Object.values(VERBATIM_FIELDS[type as EventType] ?? {}).map((path) => path.join('.'))
    : []
  let out = redactDeep(payload, known)
  const limits = FREE_TEXT_LIMITS[type as EventType] ?? {}
  for (const path of FREE_TEXT_FIELDS[type as EventType] ?? []) {
    if (asIs.includes(path.join('.'))) continue
    const max = limits[path.join('.')]
    out = mapPath(
      out,
      path,
      max === undefined
        ? redactSecrets
        : CODE_POINT_LIMITED.has(type) || CODE_POINT_LIMITED.has(`${type}:${path.join('.')}`)
          ? (s) => redactThenClip(s, max, clipCodePoints)
          : (s) => redactThenClip(s, max),
    )
  }
  return out
}
