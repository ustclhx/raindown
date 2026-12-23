import { isDeepStrictEqual } from 'node:util'
import { parseDocument, stringify } from 'yaml'
import type { FormValues } from './forms.ts'
import { formValue } from './forms.ts'

/**
 * 知识页新建与编辑表单（add-reviewed-knowledge D16）：表单按级给字段，保存时拼成整份文件交给本人写入
 * （`writeKnowledge`），校验全在写入里。编辑时表单没管到的头部字段（资源的自定义字段、决策的度量与判定日、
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
  other: '其他',
} as const

export const DECISION_STATUS_TEXT = {
  proposed: '提议中',
  approved: '已通过',
  rejected: '已否决',
  superseded: '已被新决定取代',
} as const

/** 表单的全部项（各级只用其中一部分）。 */
export interface KbFormValues {
  name: string
  title: string
  summary: string
  body: string
  version: string
  effective_on: string
  /** 空串表示所有项目（规范）或全局（笔记、技能）。 */
  workspace: string
  deliverables: string[]
  /** `human`、`checker:<登记名>` 或 `policy:<策略动作>`。 */
  check: string
  type: InternalTypeName | ''
  /** 每行一条出处。 */
  sources: string
  verified_on: string
  resource_kind: string
  status: string
  expected_outcome: string
  decided_on: string
  description: string
  license: string
  compatibility: string
  skill_version: string
  /** 技能里其他文件的全文。 */
  content: string
}

export const emptyKbForm = (): KbFormValues => ({
  name: '',
  title: '',
  summary: '',
  body: '',
  version: '1',
  effective_on: '',
  workspace: '',
  deliverables: [],
  check: 'human',
  type: '',
  sources: '',
  verified_on: '',
  resource_kind: '',
  status: '',
  expected_outcome: '',
  decided_on: '',
  description: '',
  license: '',
  compatibility: '',
  skill_version: '',
  content: '',
})

/** 表单认得的项（其余一律按不认识的表单拒绝）。 */
export const KB_FORM_FIELDS = new Set<string>([
  '_base',
  ...Object.keys(emptyKbForm()).filter((k) => k !== 'deliverables'),
  'deliverables',
])

/** 换行统一成 LF（读表单时已统一过；预填的旧文件里可能还有 CRLF）。 */
const lf = (s: string) => s.replace(/\r\n?/g, '\n')

/** 从提交上来的表单读出各项。 */
export function kbFormFrom(form: FormValues): KbFormValues {
  const v = emptyKbForm()
  for (const k of Object.keys(v) as (keyof KbFormValues)[]) {
    if (k === 'deliverables') continue
    const raw = formValue(form, k)
    if (raw !== undefined) (v as unknown as Record<string, string>)[k] = lf(raw)
  }
  v.deliverables = (form.get('deliverables') ?? []).filter((x) => x !== '')
  const type = v.type as string
  v.type = Object.hasOwn(INTERNAL_TYPE_TEXT, type) ? (type as InternalTypeName) : ''
  return v
}

const str = (v: unknown): string => (typeof v === 'string' ? v : v === undefined ? '' : String(v))

/** 编辑：由当前提交里的头部与正文预填。规范预填"当前版本 + 1"和今天。 */
export function kbFormOf(
  tier: Exclude<KbFormTier, 'file'>,
  header: Record<string, unknown>,
  body: string,
  today: string,
): KbFormValues {
  const v = emptyKbForm()
  v.title = str(header.title)
  v.summary = str(header.summary)
  v.body = body
  if (tier === 'norm') {
    const version = typeof header.version === 'number' ? header.version : 0
    v.version = String(version + 1)
    v.effective_on = today
    v.workspace = str(header.workspace)
    v.deliverables = Array.isArray(header.deliverables) ? header.deliverables.map(str) : []
    const by = header.enforced_by as { checker?: string; policy?: string } | undefined
    v.check = by?.checker ? `checker:${by.checker}` : by?.policy ? `policy:${by.policy}` : 'human'
  } else if (tier === 'internal') {
    v.type = Object.hasOwn(INTERNAL_TYPE_TEXT, str(header.type))
      ? (str(header.type) as InternalTypeName)
      : ''
    v.workspace = str(header.workspace)
    v.sources = Array.isArray(header.sources) ? header.sources.map(str).join('\n') : ''
    v.verified_on = header.verified_on === null ? '' : str(header.verified_on)
    v.resource_kind = str(header.resource_kind)
    v.status = str(header.status)
    v.expected_outcome = str(header.expected_outcome)
    v.decided_on = str(header.decided_on)
  } else {
    v.name = str(header.name)
    v.description = str(header.description)
    v.license = str(header.license)
    v.compatibility = str(header.compatibility)
    const meta = (header.metadata ?? {}) as Record<string, unknown>
    v.skill_version = str(meta.version)
    v.workspace = str(meta.workspace)
  }
  return v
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

/** 拼出整份文件（头部 + 正文）。`current` 是编辑时当前提交里的头部，新建为 null。 */
export function kbFileOf(
  tier: Exclude<KbFormTier, 'file'>,
  v: KbFormValues,
  current: Record<string, unknown> | null,
  original?: string | null,
): string {
  let managed: Record<string, unknown>
  if (tier === 'norm') {
    const [kind, ...rest] = v.check.split(':')
    const target = rest.join(':')
    managed = {
      title: v.title.trim(),
      summary: v.summary.trim(),
      version: versionOf(v.version),
      effective_on: v.effective_on.trim(),
      owner: 'user',
      workspace: opt(v.workspace),
      deliverables: v.deliverables.length > 0 ? v.deliverables : undefined,
      enforced_by:
        kind === 'checker' && target
          ? { checker: target }
          : kind === 'policy' && target
            ? { policy: target }
            : undefined,
    }
  } else if (tier === 'internal') {
    const type = v.type || str(current?.type)
    const note = type === 'note'
    const sources = linesOf(v.sources)
    managed = {
      type,
      title: v.title.trim(),
      summary: v.summary.trim(),
      workspace: opt(v.workspace),
      sources: note && sources.length === 0 ? undefined : sources,
      // 笔记以外必须有这个键：空表示从未核实。
      verified_on: opt(v.verified_on) ?? (note ? undefined : null),
      ...(type === 'resource' ? { resource_kind: opt(v.resource_kind) } : {}),
      ...(type === 'decision'
        ? {
            status: opt(v.status),
            expected_outcome: opt(v.expected_outcome),
            decided_on: opt(v.decided_on),
          }
        : {}),
    }
  } else {
    // 技能：附加信息里只管显示版本与项目两项，其余原样保留。
    const meta = { ...((current?.metadata ?? {}) as Record<string, unknown>) }
    delete meta.version
    delete meta.workspace
    const version = opt(v.skill_version)
    const workspace = opt(v.workspace)
    const metadata = {
      ...meta,
      ...(version === undefined ? {} : { version }),
      ...(workspace === undefined ? {} : { workspace }),
    }
    managed = {
      name: str(current?.name ?? v.name.trim()),
      description: v.description.trim(),
      license: opt(v.license),
      compatibility: opt(v.compatibility),
      metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
    }
  }
  const next = merge(current, managed)
  // 只改正文时，头部连注释、空行和引号都保留。改字段时只碰变化的节点。
  const parts =
    original &&
    /^(\uFEFF?---[ \t]*\r?\n)([\s\S]*?)(\r?\n---[ \t]*(?:\r?\n|$))([\s\S]*)$/.exec(original)
  if (current && parts) {
    const [, start, yaml = '', end = '', oldBody = ''] = parts
    const body = lf(oldBody) === lf(v.body) ? oldBody : bodyOf(v.body)
    const close = end.endsWith('\n') || !body ? end : `${end}\n`
    if (isDeepStrictEqual({ ...next }, current)) return start + yaml + close + body
    const doc = parseDocument(yaml)
    for (const key of Object.keys(managed)) {
      if (isDeepStrictEqual(current[key], next[key])) continue
      if (next[key] === undefined) doc.delete(key)
      else doc.set(key, next[key])
    }
    return start + doc.toString({ lineWidth: 0 }).replace(/\n$/, '') + close + body
  }
  return `---\n${stringify(next)}---\n${bodyOf(v.body)}`
}
