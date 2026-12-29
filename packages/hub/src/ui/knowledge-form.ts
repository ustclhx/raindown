import { isDeepStrictEqual } from 'node:util'
import {
  DATASET_SECTIONS,
  headerWorkspace,
  measureSchema,
  type NormHeader,
  nextNormVersion,
  normCheckRule,
  normHeader,
  PLAYBOOK_FENCE,
  rewriteHeader,
  skillAliases,
  splitKbText,
} from '@raindown/core'
import { stringify } from 'yaml'
import type { FormValues } from './forms.ts'
import { formValue } from './forms.ts'

/**
 * 知识页新建与编辑表单（add-reviewed-knowledge D16）：表单按级给字段，保存时拼成整份文件交给本人写入
 * （`writeKnowledge`），校验全在写入里。编辑时表单没管到的头部字段（资源的自定义字段、
 * 技能的其他附加信息等）从当前提交里原样带上，不会因为页面没显示就丢掉。
 */

export type KbFormTier = 'norm' | 'internal' | 'skill' | 'file'

export const INTERNAL_TYPE_TEXT = {
  project: '项目说明',
  plan: '计划',
  resource: '资源',
  decision: '决策',
  note: '笔记',
} as const
export type InternalTypeName = keyof typeof INTERNAL_TYPE_TEXT

export const INTERNAL_TYPE_HELP: Record<InternalTypeName, string> = {
  project: '一个项目是做什么的、现在到哪一步',
  plan: '接下来打算怎么做',
  resource: '域名、服务、代码仓库、账号这类东西在哪、归谁',
  decision: '定下来的事，以及当时期待的结果',
  note: '随手记下的东西，不要求写出处',
}

export const RESOURCE_KIND_TEXT = {
  domain: '域名',
  service: '服务',
  repo: '代码仓库',
  account: '账号',
  dataset: '资料库',
  other: '其他',
} as const

export const DATASET_HELP = '一个数据库、表格或接口，里面有什么、口径怎么算、怎么读'

/** 规范怎么核：表单上的选项。 */
export const NORM_CHECK_CHOICES = {
  remind: '只提醒，不核对',
  fields: '由程序核',
  reviewer: '由角色核',
} as const

/** 新建资料库时预填的正文：五个小标题。 */
export const DATASET_BODY = DATASET_SECTIONS.map((name) => `## ${name}\n`).join('\n')

/** 新建做法页时预填的正文，能直接保存。 */
export const PLAYBOOK_BODY = `先写这件活怎么做：第一步做什么，再做什么，写成什么样算好。

\`\`\`${PLAYBOOK_FENCE}
kind: weekly-report
gives:
  - { name: report, label: 周报正文, type: doc, required: true }
  - { name: mood, label: 这周整体如何, type: choice, options: [顺利, 一般, 有风险], required: true }
  - { name: links, label: 相关链接, type: evidence }
# 有必读的页就去掉下一行开头的 #，换成那一页的标识
# reads: [internal/report-terms]
checks: [human_confirm]
\`\`\`
`

export const DECISION_STATUS_TEXT = {
  proposed: '提议中',
  approved: '已批准',
  rejected: '已否决',
  superseded: '已被新决定取代',
} as const

/** 表单的全部项（各级只用其中一部分）。 */
export interface KbFormValues {
  name: string
  title: string
  summary: string
  body: string
  /** 常见问法，每行一个。 */
  aliases: string
  version: string
  effective_on: string
  /** 空串表示所有项目（规范）或全局（笔记、技能）。 */
  workspace: string
  deliverables: string[]
  /** 怎么核；空串是还没选（旧规范没写过）。 */
  check: keyof typeof NORM_CHECK_CHOICES | ''
  /** 由程序核哪几个必填项。 */
  check_fields: string[]
  /** 由哪个角色核。 */
  check_role: string
  type: InternalTypeName | ''
  /** 每行一条出处。 */
  sources: string
  verified_on: string
  /** 取代它的那一条的标识；空表示没有被取代。 */
  superseded_by: string
  resource_kind: string
  /** 资料库：多久更新、怎么读。 */
  updates: string
  read_with: string
  status: string
  expected_outcome: string
  decided_on: string
  description: string
  license: string
  compatibility: string
  /** 技能里其他文件的全文。 */
  content: string
  /** 决策的度量（add-decision-outcomes 第 7 节）：指标为空表示不写度量，度量与判定日一起去掉。 */
  m_metric: string
  m_source: string
  m_subject: string
  /** 越线条件看哪一项：空表示数值（探测是用时），否则是推送里 `fields.` 后面的名字。 */
  m_threshold_key: string
  m_threshold_op: string
  m_threshold_value: string
  m_baseline: string
  m_target: string
  m_observe_days: string
  m_min_samples: string
  judge_on: string
}

/** 度量各项在表单上的名字（拼文件、预填、报错时用）。 */
export const MEASURE_FORM_FIELDS = [
  'm_metric',
  'm_source',
  'm_subject',
  'm_threshold_key',
  'm_threshold_op',
  'm_threshold_value',
  'm_baseline',
  'm_target',
  'm_observe_days',
  'm_min_samples',
  'judge_on',
] as const

/** 新写度量时的缺省：观察 7 天、至少 100 次（判定日另按下一次算日报预填）。 */
export const MEASURE_DEFAULTS = { m_observe_days: '7', m_min_samples: '100' } as const

export const emptyKbForm = (): KbFormValues => ({
  name: '',
  title: '',
  summary: '',
  body: '',
  aliases: '',
  version: '1',
  effective_on: '',
  workspace: '',
  deliverables: [],
  check: '',
  check_fields: [],
  check_role: '',
  type: '',
  sources: '',
  verified_on: '',
  superseded_by: '',
  resource_kind: '',
  updates: '',
  read_with: '',
  status: '',
  expected_outcome: '',
  decided_on: '',
  description: '',
  license: '',
  compatibility: '',
  content: '',
  m_metric: '',
  m_source: '',
  m_subject: '',
  m_threshold_key: '',
  m_threshold_op: '',
  m_threshold_value: '',
  m_baseline: '',
  m_target: '',
  m_observe_days: '',
  m_min_samples: '',
  judge_on: '',
})

/** 原来的项目写坏了，表单上的占位：认不出是哪个，要本人重选，不能当成全局。 */
export const WORKSPACE_BROKEN = 'invalid'
export const WORKSPACE_BROKEN_TEXT = '原来写的项目不对，请重新选'

/** 表单认得的项（其余一律按不认识的表单拒绝）。 */
export const KB_FORM_FIELDS = new Set<string>(['_base', ...Object.keys(emptyKbForm())])
/** 勾选的几项。 */
const LISTS = ['deliverables', 'check_fields'] as const
const isList = (k: string): k is (typeof LISTS)[number] => (LISTS as readonly string[]).includes(k)

/** 换行统一成 LF（读表单时已统一过；预填的旧文件里可能还有 CRLF）。 */
const lf = (s: string) => s.replace(/\r\n?/g, '\n')

/** 从提交上来的表单读出各项。 */
export function kbFormFrom(form: FormValues): KbFormValues {
  const v = emptyKbForm()
  for (const k of Object.keys(v) as (keyof KbFormValues)[]) {
    if (isList(k)) continue
    const raw = formValue(form, k)
    if (raw !== undefined) (v as unknown as Record<string, string>)[k] = lf(raw)
  }
  for (const k of LISTS) v[k] = (form.get(k) ?? []).filter((x) => x !== '')
  if (!Object.hasOwn(NORM_CHECK_CHOICES, v.check)) v.check = ''
  const type = v.type as string
  v.type = Object.hasOwn(INTERNAL_TYPE_TEXT, type) ? (type as InternalTypeName) : ''
  return v
}

const str = (v: unknown): string => (typeof v === 'string' ? v : v === undefined ? '' : String(v))

/** 文件里写着、表单认不出的一项，照原样写成一行；键写了、后面没写内容的也要看得出来。 */
export const rawText = (v: unknown): string =>
  v === null || (typeof v === 'string' && v.trim() === '')
    ? '（空着）'
    : typeof v === 'object'
      ? stringify(v, { collectionStyle: 'flow', lineWidth: 0 }).trim()
      : String(v)
/** 单个的字照填，一组东西填不进去。 */
const scalar = (v: unknown): string => (v !== null && typeof v === 'object' ? '' : str(v ?? ''))

/** 规范头部里写坏了的几项：键 → 原来写的。键没写的也算，原来是空的。 */
export function brokenNormItems(header: Record<string, unknown>): ReadonlyMap<string, string> {
  const read = normHeader.safeParse(header)
  if (read.success) return new Map()
  const keys = new Set(read.error.issues.flatMap((i) => (i.path[0] ? [String(i.path[0])] : [])))
  return new Map([...keys].map((k) => [k, Object.hasOwn(header, k) ? rawText(header[k]) : '']))
}

/** 头部里的常见问法 → 表单上每行一个。 */
function aliasLines(tier: Exclude<KbFormTier, 'file'>, header: Record<string, unknown>): string {
  if (tier === 'norm') return [header.aliases ?? []].flat().map(scalar).filter(Boolean).join('\n')
  if (tier === 'skill') {
    const meta = (header.metadata ?? {}) as Record<string, unknown>
    return skillAliases(str(meta.aliases)).join('\n')
  }
  return Array.isArray(header.aliases) ? header.aliases.map(str).join('\n') : str(header.aliases)
}

/** 编辑：由当前提交里的头部与正文预填。规范预填"当前版本 + 1"和今天。 */
export function kbFormOf(
  tier: Exclude<KbFormTier, 'file'>,
  header: Record<string, unknown>,
  body: string,
  today: string,
): KbFormValues {
  const v = emptyKbForm()
  const at = headerWorkspace(header, tier === 'skill')
  v.workspace = at.kind === 'at' ? at.ref : at.kind === 'none' ? '' : WORKSPACE_BROKEN
  v.title = str(header.title)
  v.summary = str(header.summary)
  v.body = body
  v.aliases = aliasLines(tier, header)
  if (tier === 'norm') {
    v.title = scalar(header.title)
    v.summary = scalar(header.summary)
    // 接不下去的空着：修改页不打开，见 `nextNormVersion`。
    v.version = String(nextNormVersion(header.version) ?? '')
    v.effective_on = today
    v.deliverables = [header.deliverables ?? []].flat().map((d) => scalar(d) || rawText(d))
    const check = normCheckRule.safeParse(header.check)
    if (!check.success) v.check = ''
    else if (check.data === 'remind') v.check = 'remind'
    else if ('reviewer' in check.data) {
      v.check = 'reviewer'
      v.check_role = check.data.reviewer
    } else {
      v.check = 'fields'
      v.check_fields = check.data.fields
    }
  } else if (tier === 'internal') {
    v.type = Object.hasOwn(INTERNAL_TYPE_TEXT, str(header.type))
      ? (str(header.type) as InternalTypeName)
      : ''
    v.sources = Array.isArray(header.sources) ? header.sources.map(str).join('\n') : ''
    v.verified_on = header.verified_on === null ? '' : str(header.verified_on)
    v.superseded_by = str(header.superseded_by)
    v.resource_kind = str(header.resource_kind)
    if (v.resource_kind === 'dataset') {
      v.updates = str(header.updates)
      v.read_with = str(header.read_with)
    }
    v.status = str(header.status)
    v.expected_outcome = str(header.expected_outcome)
    v.decided_on = str(header.decided_on)
    measureFormOf(v, header.measure, header.judge_on)
    // 旧目标无法完整映射到表单时，必须明确重选或移除，不能把空选项当作本人决定。
    if (
      v.type === 'decision' &&
      (header.measure !== undefined || header.judge_on !== undefined) &&
      (!measureSchema.safeParse(header.measure).success || typeof header.judge_on !== 'string')
    ) {
      v.m_metric = 'invalid'
      v.judge_on = str(header.judge_on)
    }
  } else {
    v.name = str(header.name)
    v.description = str(header.description)
    v.license = str(header.license)
    v.compatibility = str(header.compatibility)
  }
  return v
}

/** 文件里的度量 → 表单各项（读不懂的项原样转成文字，保存时交给校验去说明）。 */
function measureFormOf(v: KbFormValues, measure: unknown, judgeOn: unknown): void {
  if (measure === null || typeof measure !== 'object' || Array.isArray(measure)) return
  const m = measure as Record<string, unknown>
  v.m_metric = str(m.metric)
  v.m_source = str(m.source)
  v.m_subject = str(m.subject)
  const t = (m.threshold ?? {}) as Record<string, unknown>
  const field = str(t.field)
  v.m_threshold_key = field.startsWith('fields.') ? field.slice('fields.'.length) : ''
  v.m_threshold_op = str(t.op)
  v.m_threshold_value = str(t.value)
  v.m_baseline = str(m.baseline)
  v.m_target = str(m.target)
  v.m_observe_days = str(m.observe_days)
  v.m_min_samples = str(m.min_samples)
  v.judge_on = str(judgeOn)
}

/** 数字项：写成数的按数，其余（含空）原样交给校验，按这一项报错。 */
const numberOf = (s: string): number | string => {
  const t = s.trim()
  return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : t
}

/**
 * 表单 → 度量与判定日。指标没选表示不写度量：两项一起去掉。失败比例不带越线条件；探测类数据源不带对象、
 * 越线条件只看数值（`probe` 由调用方按所选数据源给）。
 */
export function measureOfForm(
  v: KbFormValues,
  probe: boolean,
): { measure: Record<string, unknown> | undefined; judge_on: string | undefined } {
  if (v.m_metric.trim() === '') return { measure: undefined, judge_on: undefined }
  const metric = v.m_metric.trim()
  const subject = probe ? '' : v.m_subject.trim()
  const key = probe ? '' : v.m_threshold_key.trim()
  return {
    measure: {
      metric,
      source: v.m_source.trim(),
      ...(subject === '' ? {} : { subject }),
      ...(metric === 'over_threshold'
        ? {
            threshold: {
              field: key === '' ? 'value' : `fields.${key}`,
              op: v.m_threshold_op.trim(),
              // 合法的极小或极大越线值会以科学计数法预填。
              value: /^-?\d+(\.\d+)?[eE][+-]?\d+$/.test(v.m_threshold_value.trim())
                ? Number(v.m_threshold_value)
                : numberOf(v.m_threshold_value),
            },
          }
        : {}),
      baseline: numberOf(v.m_baseline),
      target: numberOf(v.m_target),
      observe_days: numberOf(v.m_observe_days),
      min_samples: numberOf(v.m_min_samples),
    },
    judge_on: opt(v.judge_on),
  }
}

/** 版本照写；是整数就按数，不是就原样交给校验去说明。 */
const versionOf = (s: string): number | string => (/^\d{1,16}$/.test(s.trim()) ? Number(s) : s)
const linesOf = (s: string) =>
  s
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
const opt = (s: string) => (s.trim() === '' ? undefined : s.trim())

/**
 * 按表单与当前头部拼出新头部：当前头部里表单管的键换成表单的值（值为空就去掉），表单不管的键原样保留、
 * 顺序不变；表单新有的键接在后面。
 */
function merge(
  current: Record<string, unknown> | null,
  managed: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = Object.create(null)
  for (const [k, v] of Object.entries(current ?? {})) {
    if (!Object.hasOwn(managed, k)) out[k] = v
    else if (managed[k] !== undefined) out[k] = managed[k]
  }
  for (const [k, v] of Object.entries(managed)) {
    if (v !== undefined && !Object.hasOwn(out, k)) out[k] = v
  }
  return out
}

/** 正文：统一换行，非空时以换行结尾。 */
const bodyOf = (s: string) => {
  const b = lf(s)
  return b === '' || b.endsWith('\n') ? b : `${b}\n`
}

type FormKey = keyof KbFormValues

/**
 * 头部的键由表单上的哪几项决定。表单没动过的，保存时照文件里的原样留着。规范的版本和生效日期不在这里：
 * 表单预填的是新的一版，本来就要改。
 */
const FIELDS_OF: Record<string, readonly FormKey[]> = {
  type: ['type'],
  title: ['title'],
  summary: ['summary'],
  aliases: ['aliases'],
  workspace: ['workspace'],
  deliverables: ['deliverables'],
  check: ['check', 'check_fields', 'check_role'],
  sources: ['sources'],
  verified_on: ['verified_on'],
  superseded_by: ['superseded_by'],
  resource_kind: ['resource_kind'],
  updates: ['updates'],
  read_with: ['read_with'],
  status: ['status'],
  expected_outcome: ['expected_outcome'],
  decided_on: ['decided_on'],
  measure: MEASURE_FORM_FIELDS,
  judge_on: MEASURE_FORM_FIELDS,
  description: ['description'],
  license: ['license'],
  compatibility: ['compatibility'],
}
/** 技能附加信息里表单管的几项。 */
const META_FIELDS_OF: Record<string, readonly FormKey[]> = {
  workspace: ['workspace'],
  aliases: ['aliases'],
}

/** 这几项和打开表单时一样。勾选的只看勾了哪些，不看次序。 */
function untouched(v: KbFormValues, before: KbFormValues, fields: readonly FormKey[]): boolean {
  // 读不懂的成效目标要明确重选或移除，不算没动过。
  if (fields === MEASURE_FORM_FIELDS && v.m_metric === 'invalid') return false
  return fields.every((key) =>
    isList(key)
      ? isDeepStrictEqual([...v[key]].sort(), [...before[key]].sort())
      : lf(v[key]) === lf(before[key]),
  )
}

/** 表单没动过、文件里又写着的键，换回文件里的值（空值也照留）。`broken` 是写坏了的几项，照留就永远存不了。 */
function keepUntouched(
  managed: Record<string, unknown>,
  current: Record<string, unknown>,
  fieldsOf: Record<string, readonly FormKey[]>,
  v: KbFormValues,
  before: KbFormValues,
  broken: ReadonlyMap<string, string> = new Map(),
): void {
  for (const key of Object.keys(managed)) {
    const fields = fieldsOf[key]
    if (fields && !broken.has(key) && Object.hasOwn(current, key) && untouched(v, before, fields))
      managed[key] = current[key]
  }
}

/** 选了的照写，空串是全局、不写；还停在占位上的照留文件里的原样，由写入拦下。 */
const workspaceTo = (v: KbFormValues, written: unknown): unknown =>
  v.workspace === WORKSPACE_BROKEN ? written : v.workspace || undefined

/** 没选的写成空串：写入时按“怎么核”没写对来报。 */
function normCheckOf(v: KbFormValues): NormHeader['check'] | '' {
  if (v.check === 'fields') return { checker: 'required_fields', fields: v.check_fields }
  if (v.check === 'reviewer') return { reviewer: v.check_role }
  return v.check
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v)

/** 拼出整份文件（头部 + 正文）。`current` 是编辑时当前提交里的头部，新建为 null。 */
export function kbFileOf(
  tier: Exclude<KbFormTier, 'file'>,
  v: KbFormValues,
  current: Record<string, unknown> | null,
  original?: string | null,
  /** 决策度量所选的数据源是探测类（不带对象、越线条件只看数值）。 */
  probe = false,
): string {
  let managed: Record<string, unknown>
  const before = current && kbFormOf(tier, current, '', '')
  const asked = linesOf(v.aliases)
  const aliases = asked.length > 0 ? asked : undefined
  if (tier === 'norm') {
    managed = {
      title: v.title.trim(),
      summary: v.summary.trim(),
      aliases,
      version: versionOf(v.version),
      effective_on: v.effective_on.trim(),
      owner: 'user',
      workspace: workspaceTo(v, current?.workspace),
      deliverables: v.deliverables.length > 0 ? v.deliverables : undefined,
      check: normCheckOf(v),
      // 旧写法，已经不起作用：存新的一版时去掉。
      enforced_by: undefined,
    }
  } else if (tier === 'internal') {
    const type = v.type || str(current?.type)
    const note = type === 'note'
    const sources = linesOf(v.sources)
    managed = {
      type,
      title: v.title.trim(),
      summary: v.summary.trim(),
      workspace: workspaceTo(v, current?.workspace),
      sources: note && sources.length === 0 ? undefined : sources,
      // 笔记以外必须有这个键：空表示从未核实。
      verified_on: opt(v.verified_on) ?? (note ? undefined : null),
      aliases,
      superseded_by: opt(v.superseded_by),
      ...(type === 'resource' ? { resource_kind: opt(v.resource_kind) } : {}),
      ...(type === 'resource' && v.resource_kind === 'dataset'
        ? { updates: opt(v.updates), read_with: opt(v.read_with) }
        : {}),
      ...(type === 'decision'
        ? {
            status: opt(v.status),
            expected_outcome: opt(v.expected_outcome),
            decided_on: opt(v.decided_on),
            // 度量与判定日由表单接管：一起写，或一起去掉（D1）。
            ...measureOfForm(v, probe),
          }
        : {}),
    }
  } else {
    // 技能：附加信息里只管项目与常见问法，其余原样保留。
    const old = isRecord(current?.metadata) ? current.metadata : {}
    const ours: Record<string, unknown> = {
      workspace: workspaceTo(v, old.workspace),
      aliases: asked.length > 0 ? asked.join('、') : undefined,
    }
    if (before) keepUntouched(ours, old, META_FIELDS_OF, v, before)
    const metadata = merge(old, ours)
    // 一项都没改时连空的也照留；改到一项不剩才去掉。
    const same = isDeepStrictEqual({ ...metadata }, { ...old })
    managed = {
      name: str(current?.name ?? v.name.trim()),
      description: v.description.trim(),
      license: opt(v.license),
      compatibility: opt(v.compatibility),
      metadata: same ? current?.metadata : Object.keys(metadata).length > 0 ? metadata : undefined,
    }
  }
  if (current && before)
    keepUntouched(
      managed,
      current,
      FIELDS_OF,
      v,
      before,
      tier === 'norm' ? brokenNormItems(current) : undefined,
    )
  const next = merge(current, managed)
  // 头部只碰变化的几项，其余连注释、空行和引号都保留。
  const parts = original ? splitKbText(original) : null
  if (current && parts) {
    const { open, yaml, close: end, body: oldBody } = parts
    const body = lf(oldBody) === lf(v.body) ? oldBody : bodyOf(v.body)
    const close = end.endsWith('\n') || !body ? end : `${end}\n`
    return open + rewriteHeader(yaml, current, next) + close + body
  }
  return `---\n${stringify(next)}---\n${bodyOf(v.body)}`
}
