import { createHash } from 'node:crypto'
import { classifyEntryId } from '../kb/paths.ts'
import {
  type CheckResult,
  type EvidenceRef,
  KNOWLEDGE_NOTE_MAX,
  type KnowledgeProblem,
  type NormalizedField,
  parseEvidenceRef,
  SUBMISSION_SUMMARY_MAX,
} from '../ledger/delivery.ts'
import type { KnowledgeReport } from '../ledger/worker-report.ts'
import { DOC_FIELD_MAX_BYTES } from './schema.ts'
import {
  containsSheetSecret,
  containsSpecSecret,
  hideSecrets,
  type RegisteredSecrets,
} from './secrets.ts'
import { type SheetExtra, sheetJson, sheetSizeProblem } from './size.ts'
import type {
  DeliverableFieldSpec,
  DeliverableSpec,
  NormalizedSheet,
  SheetProblem,
} from './types.ts'

/**
 * 结果单的规范化、摘要与提交键（add-delivery-tasks D5）。
 *
 * 规范化只按任务固定的约定副本进行，记录全部结构问题而不在第一处退出；有结构问题的结果单
 * 不能用来查找已有提交（无效字段不能被丢掉后误命中旧单）。任何问题的说明都不回显填写的值；
 * 结构化值（证据、选项、数值位置上的文字、字段名、幂等键）疑似含密钥时记为 `secret_suspected`，
 * 且优先于其他问题。固定副本之后才登记的值也可能出现在约定的字段名、标签里，
 * 所以问题里的字段名和标签一律先遮蔽，字段名命中时改用"第几个字段"定位。
 */

/** 交结果时的原始结果单：结论、按字段名填写的值（值的形状由规范化核对）与可选的幂等键。 */
export interface SheetInput {
  summary: string
  /** 可能是没有原型的对象：只用 `Object.keys` / `Object.hasOwn` 访问。 */
  fields: Readonly<Record<string, unknown>>
  /**
   * 请求的控制字段幂等键（不是结果单字段）。不进入摘要，只检查是否疑似含密钥：
   * 它会被散列成提交键，含密钥时整单拒收。与名叫 `idempotency_key` 的业务字段互不相干。
   */
  idempotency_key?: string | undefined
  /** 用了哪几条知识、有什么问题。 */
  knowledge?: KnowledgeReport | undefined
  /** 自报的模型：长短由请求的格式核过，这里只查密钥。 */
  model?: string | undefined
}

export interface NormalizeOptions {
  /** 已登记密钥值的替换函数，与账本写入用的名单相同（中枢注入）。 */
  registeredSecrets: RegisteredSecrets
}

export interface NormalizedResult {
  /** 规范化后的结果单：按副本字段顺序，只含已填且合法的字段。 */
  sheet: NormalizedSheet
  /**
   * 全部结构问题（未知字段、类型、长度、选项、数值、证据写法、疑似密钥、幂等键、整体大小）。
   * 约定字段每个至多一条；每个未知字段各一条。字段名、标签已遮蔽。
   */
  problems: SheetProblem[]
  /** 已有结构问题的约定字段在副本里的序号，`collectProblems` 按它去重（不用可能被遮蔽的名字）。 */
  problemFieldIndexes: number[]
  /** 结构是否合法；不合法时不能算提交键、不能查找已有提交。 */
  valid: boolean
}

/** 问题里展示字段名的上限：未知字段名可能很长。 */
const SHOWN_NAME_MAX = 100

const charCount = (s: string): number => [...s].length

const clipShown = (s: string): string =>
  charCount(s) > SHOWN_NAME_MAX ? `${[...s].slice(0, SHOWN_NAME_MAX - 1).join('')}…` : s

/**
 * 约定字段在问题里的位置：字段名命中密钥时用"第几个字段"代替，标签命中时同样代替；
 * 都没命中时照原样。说明里的标签用这里返回的 `label`。
 */
function fieldLocation(
  spec: DeliverableSpec,
  index: number,
  registered: RegisteredSecrets,
): { field: string; label: string } {
  const f = spec.fields[index] as DeliverableFieldSpec
  const placeholder = `[第 ${index + 1} 个字段]`
  return {
    field: containsSheetSecret(f.name, registered) ? placeholder : f.name,
    label: containsSheetSecret(f.label, registered) ? placeholder : f.label,
  }
}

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

/**
 * 结构化字段（选项、数值、证据）位置上出现的文字里有没有密钥：先于类型、条数、写法、
 * 是否可选判断，保证调用方（例如网页）知道要清掉这一项，而不是只看到"写法不对"。
 */
function structuredSecret(value: unknown, registered: RegisteredSecrets): FieldCheck | null {
  if (typeof value === 'string') {
    return containsSheetSecret(value, registered) ? secret('填写的内容疑似含有密钥，请删掉') : null
  }
  if (!Array.isArray(value)) return null
  const hits = value.flatMap((v, i) =>
    typeof v === 'string' && containsSheetSecret(v, registered) ? [i + 1] : [],
  )
  return hits.length > 0
    ? secret(`第 ${hits.join('、')} 条疑似含有密钥，请删掉，不要把令牌写进证据`)
    : null
}

/** 按一个约定字段核对填写的值。文本、选项去掉首尾空白后为空、证据为空列表，都算没填。 */
function checkField(
  spec: DeliverableFieldSpec,
  value: unknown,
  registered: RegisteredSecrets,
): FieldCheck {
  const { name } = spec
  // 字段名本身是固定副本之后才登记的值：这一项不能入账（账本写入会改掉名字），整项拒收。
  // 判定与约定加载（D2）相同：登记值或高置信规则。只命中低置信规则的名字已经通过约定校验，照常填写。
  if (containsSpecSecret(name, registered)) {
    return secret('这个字段的名字疑似含有密钥，暂时不能填写，请联系任务负责人')
  }
  // 长文和短文本一样是自由文字：入账时遮蔽，不整份拒收。
  if (spec.type !== 'text' && spec.type !== 'doc') {
    const hit = structuredSecret(value, registered)
    if (hit !== null) return hit
  }
  switch (spec.type) {
    case 'text': {
      if (typeof value !== 'string') return invalid('应填写文本')
      if (value.trim().length === 0) return { kind: 'empty' }
      const n = charCount(value)
      if (n > spec.max_length) return invalid(`不能超过 ${spec.max_length} 字（现在 ${n} 字）`)
      return { kind: 'filled', value: { name, type: 'text', text: value } }
    }
    case 'doc': {
      if (typeof value !== 'string') return invalid('应填写文本')
      if (value.trim().length === 0) return { kind: 'empty' }
      const n = Buffer.byteLength(value, 'utf8')
      if (n > DOC_FIELD_MAX_BYTES)
        return invalid(`不能超过 ${DOC_FIELD_MAX_BYTES} 字节（现在 ${n} 字节）`)
      return { kind: 'filled', value: { name, type: 'doc', doc: value } }
    }
    case 'choice': {
      if (typeof value !== 'string') return invalid('应从可选项里选一个')
      if (value.trim().length === 0) return { kind: 'empty' }
      // 不列出候选值：选项可能在固定副本之后才被登记。
      if (!spec.options.includes(value)) return invalid('不在可选项里，请从约定给出的选项中选一个')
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
      const bad: string[] = []
      const refs: EvidenceRef[] = []
      value.forEach((raw: string, i) => {
        const parsed = parseEvidenceRef(raw)
        if (parsed.ok) refs.push(parsed.value)
        else bad.push(`第 ${i + 1} 条：${parsed.message}`)
      })
      if (bad.length > 0) return invalid(bad.join('；'))
      return { kind: 'filled', value: { name, type: 'evidence', refs } }
    }
  }
}

/** 标识写得不对、条目不存在、交的人看不到，都是这一句。 */
export const KNOWLEDGE_ENTRY_MISSING_TEXT = '没有这个条目，或者你看不到它'

const knowledgeIssue = (
  list: 'used' | 'problems',
  index: number,
  message: string,
  code: SheetProblem['code'] = 'invalid',
): SheetProblem => ({
  target: 'sheet',
  field: null,
  label: list === 'used' ? `用到的知识第 ${index + 1} 项` : `知识的问题第 ${index + 1} 项`,
  code,
  message,
})

/** 标识本身的问题：含登记过的密钥（写账本时会被改掉），或者不是条目的写法。 */
function entryIdIssue(id: string, registered: RegisteredSecrets) {
  if (containsSpecSecret(id, registered))
    return { message: '标识疑似含有密钥，请删掉', code: 'secret_suspected' as const }
  return classifyEntryId(id) === null
    ? { message: KNOWLEDGE_ENTRY_MISSING_TEXT, code: 'invalid' as const }
    : null
}

/** 规范化 `knowledge`：重复的标识只留一个，空的列表和空的整项都当没写。看不看得到由 `hiddenKnowledgeProblems` 核。 */
function normalizeKnowledge(
  input: KnowledgeReport | undefined,
  registered: RegisteredSecrets,
): { knowledge?: NormalizedSheet['knowledge']; problems: SheetProblem[] } {
  const found: SheetProblem[] = []
  const used: string[] = []
  for (const [i, id] of (input?.used ?? []).entries()) {
    const issue = entryIdIssue(id, registered)
    if (issue !== null) found.push(knowledgeIssue('used', i, issue.message, issue.code))
    else if (!used.includes(id)) used.push(id)
  }
  const problems: KnowledgeProblem[] = []
  for (const [i, p] of (input?.problems ?? []).entries()) {
    const bad = (message: string, code?: SheetProblem['code']) =>
      found.push(knowledgeIssue('problems', i, message, code))
    const note = p.note.trim()
    const length = charCount(note)
    const issue = p.id === undefined ? null : entryIdIssue(p.id, registered)
    if (length === 0) bad('note 要写清哪里有问题')
    else if (length > KNOWLEDGE_NOTE_MAX)
      bad(`note 不能超过 ${KNOWLEDGE_NOTE_MAX} 字（现在 ${length} 字）`)
    else if (p.kind === 'missing') {
      if (p.id === undefined) problems.push({ kind: p.kind, note })
      else bad('missing 是缺一条知识，不写 id')
    } else if (p.id === undefined) bad(`${p.kind} 要用 id 写明是哪一条`)
    else if (issue !== null) bad(issue.message, issue.code)
    else problems.push({ kind: p.kind, id: p.id, note })
  }
  if (used.length === 0 && problems.length === 0) return { problems: found }
  return {
    knowledge: {
      ...(used.length > 0 ? { used } : {}),
      ...(problems.length > 0 ? { problems } : {}),
    },
    problems: found,
  }
}

/** 交的人看不到的条目，按他写的次序各报一条。 */
export function hiddenKnowledgeProblems(
  input: KnowledgeReport | undefined,
  visible: ReadonlySet<string>,
): SheetProblem[] {
  // 写法不对的在规范化里已经报过，不重复。
  const hidden = (id: string | undefined) =>
    id !== undefined && classifyEntryId(id) !== null && !visible.has(id)
  return [
    ...(input?.used ?? []).flatMap((id, i) =>
      hidden(id) ? [knowledgeIssue('used', i, KNOWLEDGE_ENTRY_MISSING_TEXT)] : [],
    ),
    ...(input?.problems ?? []).flatMap((p, i) =>
      p.kind !== 'missing' && hidden(p.id)
        ? [knowledgeIssue('problems', i, KNOWLEDGE_ENTRY_MISSING_TEXT)]
        : [],
    ),
  ]
}

/**
 * 按固定副本规范化结果单，记录全部结构问题。结论不合法、未知字段、字段值不合法、
 * 幂等键疑似含密钥、整体超过 128 KiB 都记为问题；无效的字段不进入规范化结果。
 */
export function normalizeSheet(
  spec: DeliverableSpec,
  input: SheetInput,
  options: NormalizeOptions,
): NormalizedResult {
  const registered = options.registeredSecrets
  const problems: SheetProblem[] = []
  const problemFieldIndexes: number[] = []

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

  // 未知字段：输入对象的自有键本来就唯一，逐个各报一条（展示名遮蔽、限长后可能相同，也不合并）。
  const known = new Set(spec.fields.map((f) => f.name))
  for (const key of Object.keys(input.fields)) {
    if (known.has(key)) continue
    const hasSecret = containsSheetSecret(key, registered)
    const shown = clipShown(hideSecrets(key, registered))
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
  spec.fields.forEach((fieldSpec, index) => {
    if (!Object.hasOwn(input.fields, fieldSpec.name)) return
    const checked = checkField(fieldSpec, input.fields[fieldSpec.name], registered)
    if (checked.kind === 'filled') fields.push(checked.value)
    else if (checked.kind === 'problem') {
      const at = fieldLocation(spec, index, registered)
      problemFieldIndexes.push(index)
      problems.push({
        target: 'field',
        field: at.field,
        label: at.label,
        code: checked.code,
        message: `「${at.label}」${checked.message}`,
      })
    }
  })

  if (
    input.idempotency_key !== undefined &&
    containsSheetSecret(input.idempotency_key, registered)
  ) {
    problems.push({
      target: 'sheet',
      field: null,
      label: '幂等键',
      code: 'secret_suspected',
      message: '幂等键疑似含有密钥，请换一个随机生成的键',
    })
  }

  if (input.model !== undefined && containsSheetSecret(input.model, registered)) {
    problems.push({
      target: 'sheet',
      field: null,
      label: '模型',
      code: 'secret_suspected',
      message: '写的模型疑似含有密钥，请只写模型的名字',
    })
  }

  const { knowledge, problems: knowledgeProblems } = normalizeKnowledge(input.knowledge, registered)
  problems.push(...knowledgeProblems)

  const sheet: NormalizedSheet = {
    summary: input.summary,
    fields,
    ...(knowledge === undefined ? {} : { knowledge }),
    ...(input.model === undefined ? {} : { model: input.model }),
  }
  const tooLarge = sheetSizeProblem(sheet)
  if (tooLarge !== null) problems.push(tooLarge)
  return { sheet, problems, problemFieldIndexes, valid: problems.length === 0 }
}

/**
 * 把结构问题与 intake 检查的问题合并后一次返回。按约定字段在副本里的序号去重：
 * 同一字段已有结构问题时，不再重复报它缺失（例如值不合法被剔除后，必填检查会把它当成没填）。
 * 检查器给出的字段名、标签与说明在这里统一遮蔽。
 */
export function collectProblems(
  normalized: Pick<NormalizedResult, 'problems' | 'problemFieldIndexes'>,
  intakeResults: readonly CheckResult[],
  spec: DeliverableSpec,
  options: NormalizeOptions,
): SheetProblem[] {
  const registered = options.registeredSecrets
  const taken = new Set(normalized.problemFieldIndexes)
  const out = [...normalized.problems]
  for (const result of intakeResults) {
    if (result.outcome !== 'fail') continue
    for (const p of result.problems) {
      const index = p.target === 'field' ? spec.fields.findIndex((f) => f.name === p.field) : -1
      if (index >= 0) {
        if (taken.has(index)) continue
        taken.add(index)
        const at = fieldLocation(spec, index, registered)
        const rawLabel = (spec.fields[index] as DeliverableFieldSpec).label
        out.push({
          ...p,
          field: at.field,
          label: at.label,
          message: hideSecrets(p.message.replaceAll(rawLabel, at.label), registered),
        } as SheetProblem)
      } else {
        out.push({
          ...p,
          ...(p.field === null ? {} : { field: clipShown(hideSecrets(p.field, registered)) }),
          label: hideSecrets(p.label, registered),
          message: hideSecrets(p.message, registered),
        } as SheetProblem)
      }
    }
  }
  return out
}

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

/** 结果单内容摘要：规范 JSON（`sheetJson`）的 SHA-256（脱敏前计算）。 */
export const sheetDigest = (sheet: NormalizedSheet, extra?: SheetExtra): string =>
  sha256(sheetJson(sheet, extra))

/**
 * 提交键：带幂等键时 `k:` + sha256(幂等键)，不带时 `d:` + 内容摘要。两类分开编码，
 * 同一个字符串作为幂等键和作为摘要得到的提交键不同；存的都是摘要，不存原始键。
 */
export const submitKey = (input: {
  idempotencyKey?: string | undefined
  digest: string
}): string =>
  input.idempotencyKey !== undefined ? `k:${sha256(input.idempotencyKey)}` : `d:${input.digest}`
