import { createHash } from 'node:crypto'
import {
  type CheckResult,
  type EvidenceRef,
  type NormalizedField,
  parseEvidenceRef,
  SUBMISSION_SUMMARY_MAX,
} from '../ledger/delivery.ts'
import { containsSheetSecret, hideSecrets, type RegisteredSecrets } from './secrets.ts'
import { sheetSizeProblem } from './size.ts'
import type {
  DeliverableFieldSpec,
  DeliverableSpec,
  NormalizedSheet,
  SheetProblem,
} from './types.ts'
import { canonicalJson } from './version.ts'

/**
 * 结果单的规范化、摘要与提交键（add-delivery-tasks D5）。
 *
 * 规范化只按任务固定的约定副本进行，记录全部结构问题而不在第一处退出；有结构问题的结果单
 * 不能用来查找已有提交（无效字段不能被丢掉后误命中旧单）。任何问题的说明都不回显填写的值，
 * 结构化值（证据、选项、字段名）疑似含密钥时记为 `secret_suspected`，字段名也换成标记。
 */

/** 交结果时的原始结果单：结论与按字段名填写的值（值的形状由规范化核对）。 */
export interface SheetInput {
  summary: string
  /** 可能是没有原型的对象：只用 `Object.keys` / `Object.hasOwn` 访问。 */
  fields: Readonly<Record<string, unknown>>
}

export interface NormalizeOptions {
  /** 已登记密钥值的替换函数，与账本写入用的名单相同（中枢注入）。 */
  registeredSecrets: RegisteredSecrets
}

export interface NormalizedResult {
  /** 规范化后的结果单：按副本字段顺序，只含已填且合法的字段。 */
  sheet: NormalizedSheet
  /** 全部结构问题（未知字段、类型、长度、选项、数值、证据写法、疑似密钥、整体大小），每个字段至多一条。 */
  problems: SheetProblem[]
  /** 结构是否合法；不合法时不能算提交键、不能查找已有提交。 */
  valid: boolean
}

/** 问题里展示字段名的上限：未知字段名可能很长。 */
const SHOWN_NAME_MAX = 100

const charCount = (s: string): number => [...s].length

type FieldCheck =
  | { kind: 'filled'; value: NormalizedField }
  | { kind: 'empty' }
  | { kind: 'problem'; code: SheetProblem['code']; message: string }

const invalid = (message: string): FieldCheck => ({ kind: 'problem', code: 'invalid', message })
const secret = (message: string): FieldCheck => ({
  kind: 'problem',
  code: 'secret_suspected',
  message,
})

/** 按一个约定字段核对填写的值。文本、选项去掉首尾空白后为空、证据为空列表，都算没填。 */
function checkField(
  spec: DeliverableFieldSpec,
  value: unknown,
  registered: RegisteredSecrets,
): FieldCheck {
  const { name } = spec
  switch (spec.type) {
    case 'text': {
      if (typeof value !== 'string') return invalid('应填写文本')
      if (value.trim().length === 0) return { kind: 'empty' }
      const n = charCount(value)
      if (n > spec.max_length) return invalid(`不能超过 ${spec.max_length} 字（现在 ${n} 字）`)
      return { kind: 'filled', value: { name, type: 'text', text: value } }
    }
    case 'choice': {
      if (typeof value !== 'string') return invalid('应从可选项里选一个')
      if (value.trim().length === 0) return { kind: 'empty' }
      if (!spec.options.includes(value)) {
        if (containsSheetSecret(value, registered)) return secret('填写的内容疑似含有密钥，请删掉')
        return invalid(`不在可选项里，可选：${spec.options.join('、')}`)
      }
      return { kind: 'filled', value: { name, type: 'choice', choice: value } }
    }
    case 'number': {
      if (typeof value !== 'number' || !Number.isFinite(value)) return invalid('应填写数字')
      if (spec.integer && !Number.isInteger(value)) return invalid('应填写整数')
      if (spec.min !== undefined && value < spec.min) return invalid(`不能小于 ${spec.min}`)
      if (spec.max !== undefined && value > spec.max) return invalid(`不能大于 ${spec.max}`)
      return { kind: 'filled', value: { name, type: 'number', number: value } }
    }
    case 'evidence': {
      if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) {
        return invalid('应填写证据线索列表，每条是一行文字')
      }
      if (value.length === 0) return { kind: 'empty' }
      if (value.length > spec.max_items) {
        return invalid(`最多 ${spec.max_items} 条（现在 ${value.length} 条）`)
      }
      const secrets: number[] = []
      const bad: string[] = []
      const refs: EvidenceRef[] = []
      value.forEach((raw: string, i) => {
        if (containsSheetSecret(raw, registered)) {
          secrets.push(i + 1)
          return
        }
        const parsed = parseEvidenceRef(raw)
        if (parsed.ok) refs.push(parsed.value)
        else bad.push(`第 ${i + 1} 条：${parsed.message}`)
      })
      if (secrets.length > 0) {
        return secret(`第 ${secrets.join('、')} 条疑似含有密钥，请删掉，不要把令牌写进证据`)
      }
      if (bad.length > 0) return invalid(bad.join('；'))
      return { kind: 'filled', value: { name, type: 'evidence', refs } }
    }
  }
}

/**
 * 按固定副本规范化结果单，记录全部结构问题（每个字段至多一条）。结论不合法、未知字段、
 * 字段值不合法、整体超过 128 KiB 都记为问题；无效的字段不进入规范化结果。
 */
export function normalizeSheet(
  spec: DeliverableSpec,
  input: SheetInput,
  options: NormalizeOptions,
): NormalizedResult {
  const registered = options.registeredSecrets
  const problems: SheetProblem[] = []

  const summaryLength = charCount(input.summary)
  if (input.summary.trim().length === 0) {
    problems.push({
      target: 'summary',
      field: null,
      label: '结论',
      code: 'missing',
      message: '「结论」必须填写',
    })
  } else if (summaryLength > SUBMISSION_SUMMARY_MAX) {
    problems.push({
      target: 'summary',
      field: null,
      label: '结论',
      code: 'invalid',
      message: `「结论」不能超过 ${SUBMISSION_SUMMARY_MAX} 字（现在 ${summaryLength} 字）`,
    })
  }

  const known = new Set(spec.fields.map((f) => f.name))
  for (const key of Object.keys(input.fields)) {
    if (known.has(key)) continue
    const hasSecret = containsSheetSecret(key, registered)
    const hidden = hideSecrets(key, registered)
    const shown =
      charCount(hidden) > SHOWN_NAME_MAX
        ? `${[...hidden].slice(0, SHOWN_NAME_MAX - 1).join('')}…`
        : hidden
    problems.push({
      target: 'field',
      field: shown,
      label: shown,
      code: hasSecret ? 'secret_suspected' : 'unknown_field',
      message: hasSecret
        ? '约定里没有这个字段，而且字段名疑似含有密钥，请删掉'
        : '约定里没有这个字段，请删掉或改成约定里的字段名',
    })
  }

  const fields: NormalizedField[] = []
  for (const fieldSpec of spec.fields) {
    if (!Object.hasOwn(input.fields, fieldSpec.name)) continue
    const checked = checkField(fieldSpec, input.fields[fieldSpec.name], registered)
    if (checked.kind === 'filled') fields.push(checked.value)
    else if (checked.kind === 'problem') {
      problems.push({
        target: 'field',
        field: fieldSpec.name,
        label: fieldSpec.label,
        code: checked.code,
        message: `「${fieldSpec.label}」${checked.message}`,
      })
    }
  }

  const sheet: NormalizedSheet = { summary: input.summary, fields }
  const tooLarge = sheetSizeProblem(sheet)
  if (tooLarge !== null) problems.push(tooLarge)
  const deduped = dedupeProblems(problems)
  return { sheet, problems: deduped, valid: deduped.length === 0 }
}

const problemKey = (p: SheetProblem): string => `${p.target}\u0000${p.field ?? ''}`

/** 同一位置（同一字段、结论或整单）只保留第一条问题。 */
const dedupeProblems = (problems: readonly SheetProblem[]): SheetProblem[] => {
  const seen = new Set<string>()
  return problems.filter((p) => {
    const key = problemKey(p)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/**
 * 把结构问题与 intake 检查的问题合并，按字段去重后一次返回：同一字段已有结构问题时，
 * 不再重复报它缺失（例如值不合法被剔除后，必填检查会把它当成没填）。
 */
export const collectProblems = (
  structural: readonly SheetProblem[],
  intakeResults: readonly CheckResult[],
): SheetProblem[] =>
  dedupeProblems([
    ...structural,
    ...intakeResults.flatMap((r) => (r.outcome === 'fail' ? r.problems : [])),
  ])

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

/** 结果单内容摘要：规范 JSON `{ summary, fields }` 的 SHA-256（脱敏前计算）。 */
export const sheetDigest = (sheet: NormalizedSheet): string =>
  sha256(canonicalJson({ summary: sheet.summary, fields: sheet.fields }))

/**
 * 提交键：带幂等键时 `k:` + sha256(幂等键)，不带时 `d:` + 内容摘要。两类分开编码，
 * 同一个字符串作为幂等键和作为摘要得到的提交键不同；存的都是摘要，不存原始键。
 */
export const submitKey = (input: {
  idempotencyKey?: string | undefined
  digest: string
}): string =>
  input.idempotencyKey !== undefined ? `k:${sha256(input.idempotencyKey)}` : `d:${input.digest}`
