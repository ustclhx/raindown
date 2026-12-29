import { z } from 'zod'
import {
  CHECKER_ID_RE,
  DELIVERABLE_FIELD_NAME_RE,
  DELIVERABLE_FIELD_TYPES,
  DELIVERABLE_NAME_RE,
  REQUIRED_FIELDS_MAX,
} from '../deliverables/schema.ts'
import { parseFrontmatter } from '../frontmatter.ts'
import {
  judgeOnProblem,
  MEASURE_PAIR_MESSAGE,
  measureSchema,
  VERDICT_REJECT_MESSAGE,
} from '../outcomes/measure.ts'
import { PRINCIPAL_ID_RE } from '../principals/types.ts'
import { fail, ok, type Result } from '../result.ts'
import { dateString, workspaceRef } from '../schema/common.ts'
import { DATASET_SECTIONS } from './dataset.ts'
import { bodyLinksResearch, isResearchSource } from './links.ts'
import { classifyBrainPath, classifyEntryId, type KbTier, SKILL_NAME_RE } from './paths.ts'
import { PLAYBOOK_FENCE, PLAYBOOK_READS_MAX } from './playbook.ts'
import { codePoints, utf8Bytes } from './text.ts'

/**
 * 四级的文件格式（add-reviewed-knowledge design D2）：头部是严格的键集合，全部写死在这里。
 * 第 1B 节把 `kbJsonSchemas()` 注册进 `schema/index.ts` 导出到 `schemas/kb/`，`brain/AGENTS.md` 的字段说明由
 * `kbFieldDocs()` 生成，两者出自同一份模式。
 *
 * 出错说明只写"哪一项、要什么"，**不回显字段的值，也不回显不认识的键名**（键名和值都可能来自角色提的差异）。
 */

// ---------- 上限 ----------

export const KB_TITLE_MAX = 200
export const KB_SUMMARY_MAX = 500
/** 规范正文（去掉首尾空白）的 UTF-8 字节上限。 */
export const NORM_BODY_MAX_BYTES = 1500
/** 规范整个文件的 UTF-8 字节上限。 */
export const NORM_FILE_MAX_BYTES = 4096
/** 内部知识、技能里每个文件的 UTF-8 字节上限。 */
export const TRUSTED_FILE_MAX_BYTES = 65_536
/** 外部调研整个文件的 UTF-8 字节上限。 */
export const RESEARCH_FILE_MAX_BYTES = 32_768
/** 技能文件夹里最多多少个文件（含 `SKILL.md`）。 */
export const SKILL_FILES_MAX = 50
export const SKILL_DESCRIPTION_MAX = 1024
/** 技能通行格式公开说明给 `compatibility` 的上限。 */
export const SKILL_COMPATIBILITY_MAX = 500
export const SKILL_METADATA_VALUE_MAX = 200
export const NORM_DELIVERABLES_MAX = 20
export const KB_SOURCES_MAX = 20
export const KB_SOURCE_MAX = 2000
export const DECISION_OUTCOME_MAX = 2000
/** 常见问法（`aliases`）最多几项、每项最多几个字。 */
export const KB_ALIASES_MAX = 12
export const KB_ALIAS_MAX = 60

/** 每一级的文件字节上限（技能指文件夹里的每个文件）。 */
export const FILE_MAX_BYTES = {
  norm: NORM_FILE_MAX_BYTES,
  internal: TRUSTED_FILE_MAX_BYTES,
  skill: TRUSTED_FILE_MAX_BYTES,
  research: RESEARCH_FILE_MAX_BYTES,
} as const satisfies Record<KbTier, number>

/** 外部调研头部里由中枢填写的字段：写入请求带这些键按格式错误拒绝（D6）。 */
export const RESEARCH_HUB_FIELDS = ['written_by', 'written_at', 'expires_on'] as const

/** 决策头部里一律拒绝的键：成效结论只在账本里（add-decision-outcomes D1）。 */
export const DECISION_RESERVED_KEYS = ['verdict'] as const
export const DECISION_RESERVED_MESSAGE = VERDICT_REJECT_MESSAGE

/** 写入者：`user` 或 `role:<角色标识>`。 */
export const WRITER_RE = /^(?:user|role:[a-z][a-z0-9-]{1,23})$/
export const TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/

// ---------- 字段积木 ----------

const chars = (label: string, min: number, max: number, description: string) =>
  z
    .string({ error: `${label}要是文字` })
    .refine((s) => codePoints(s) >= min && codePoints(s) <= max, {
      message: `${label}要 ${min}–${max} 个字`,
    })
    .meta({ description, minLength: min, maxLength: max })

const title = chars('title', 1, KB_TITLE_MAX, `标题，1–${KB_TITLE_MAX} 字`)
const summary = chars('summary', 1, KB_SUMMARY_MAX, `摘要，1–${KB_SUMMARY_MAX} 字`)
const date = (label: string, description: string) =>
  z
    .string({ error: `${label}要是 YYYY-MM-DD 格式的日期` })
    .refine((s) => dateString.safeParse(s).success, {
      message: `${label}要是 YYYY-MM-DD 格式的真实日期`,
    })
    .meta({ description, format: 'date' })
const ws = (label: string, description: string) =>
  z
    .string({ error: `${label}要写成 ws/<项目>` })
    .refine((s) => workspaceRef.safeParse(s).success, { message: `${label}要写成 ws/<项目>` })
    .meta({ description, pattern: '^ws/[a-z0-9][a-z0-9-]*$' })

const source = chars(
  'sources 的每一项',
  1,
  KB_SOURCE_MAX,
  '一条出处：网址、raw/ 路径、项目仓库内路径、另一条条目的标识、task:<编号> 或"用户确认（YYYY-MM-DD）"',
).refine((s) => s.trim().length > 0, { message: 'sources 的每一项不能只有空白' })
const unique = (items: readonly unknown[]) => new Set(items).size === items.length

const sourcesList = (min: number) =>
  z
    .array(source, { error: 'sources 要是列表' })
    .min(min, `sources 至少 ${min} 项`)
    .max(KB_SOURCES_MAX, `sources 最多 ${KB_SOURCES_MAX} 项`)
    .refine(unique, { message: 'sources 不能重复' })

const aliases = z
  .array(
    chars('aliases 的每一项', 1, KB_ALIAS_MAX, `一种问法或叫法，1–${KB_ALIAS_MAX} 字`).refine(
      (s) => s.trim().length > 0,
      { message: 'aliases 的每一项不能只有空白' },
    ),
    { error: 'aliases 要是列表' },
  )
  .min(1, 'aliases 写了就至少 1 项')
  .max(KB_ALIASES_MAX, `aliases 最多 ${KB_ALIASES_MAX} 项`)
  .refine(unique, { message: 'aliases 不能重复' })
  .meta({
    description: `常见问法与别名（1–${KB_ALIASES_MAX} 项，每项 1–${KB_ALIAS_MAX} 字）：别人会怎么问、怎么叫，例如中英文名、旧称、常见问句；检索靠它找到换了说法的内容`,
    uniqueItems: true,
  })

/** 能取代别的条目的：规范、内部知识或技能（不含技能里的附件与外部调研）。 */
const isTrustedEntryId = (s: string): boolean => {
  const kind = classifyEntryId(s)?.kind
  return kind === 'norm' || kind === 'internal' || kind === 'skill'
}
const SUPERSEDED_BY_MESSAGE = 'superseded_by 要写规范、内部知识或技能的标识'
const supersededBy = z
  .string({ error: SUPERSEDED_BY_MESSAGE })
  .refine(isTrustedEntryId, { message: SUPERSEDED_BY_MESSAGE })
  .meta({
    description:
      '被哪一条取代：写同一个项目里（全局的写全局的）内部知识、规范或技能的标识；写了之后检索和目录里不再出现这一条，按标识仍能读到',
  })

// ---------- 规范 ----------

export const NORM_CHECK_TEXT =
  'check 只有三种写法：remind（提醒，不拦）；{checker: required_fields, fields: [字段名]}（由程序核）；{reviewer: <角色标识>}（交结果后由这个角色核）'
/** 规范怎么核（add-playbook-pages P6）。新写入必填由写入口核，旧文件没有它也照读。 */
export const normCheckRule = z
  .union(
    [
      z.literal('remind'),
      z.strictObject({
        checker: z.literal('required_fields'),
        fields: z
          .array(z.string().regex(DELIVERABLE_FIELD_NAME_RE))
          .min(1)
          .max(REQUIRED_FIELDS_MAX)
          .refine(unique),
      }),
      z.strictObject({ reviewer: z.string().regex(PRINCIPAL_ID_RE) }),
    ],
    { error: NORM_CHECK_TEXT },
  )
  .meta({
    description:
      '怎么核：remind 提醒，不拦；{checker: required_fields, fields: [字段名]} 由程序核；{reviewer: <角色标识>} 交结果后由这个角色核',
  })
export type NormCheckRule = z.infer<typeof normCheckRule>

/** 原来的版本号写坏了时的说法。 */
export const VERSION_BROKEN_TEXT =
  '原来的 version 写坏了，没法往上加。请到知识库文件夹里把它改成从 1 开始的整数，改完提交，再来改这条规范'
/** 规范的下一版从几算起：原来没写的是 1；原来写的不是整数、是负数，或大到加不了一，为 null。 */
export function nextNormVersion(old: unknown): number | null {
  if (old === undefined || old === null) return 1
  const n = typeof old === 'string' && /^\d+$/.test(old.trim()) ? Number(old) : old
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) return null
  return n < Number.MAX_SAFE_INTEGER ? n + 1 : null
}

export const normHeader = z
  .strictObject({
    title,
    summary,
    version: z
      .number({ error: 'version 要是不小于 1 的整数' })
      .int('version 要是不小于 1 的整数')
      .min(1, 'version 要是不小于 1 的整数')
      .max(Number.MAX_SAFE_INTEGER, 'version 太大了')
      .meta({ description: '版本，从 1 开始；改了正文要加 1' }),
    effective_on: date('effective_on', '生效日期：这一天（含）以后新建的任务才带它'),
    owner: z
      .literal('user', { error: 'owner 只能是 user' })
      .meta({ description: '负责人，只能是 user（使用者本人）' }),
    workspace: ws('workspace', '只适用于这个项目；不写表示所有项目').optional(),
    aliases: aliases.optional(),
    deliverables: z
      .array(
        z
          .string({ error: 'deliverables 的每一项要是交付约定名' })
          .regex(DELIVERABLE_NAME_RE, 'deliverables 的每一项要是交付约定名'),
        { error: 'deliverables 要是列表' },
      )
      .min(1, 'deliverables 写了就至少 1 个')
      .max(NORM_DELIVERABLES_MAX, `deliverables 最多 ${NORM_DELIVERABLES_MAX} 个`)
      .refine(unique, { message: 'deliverables 不能重复' })
      .meta({
        description: `只适用于这些交付约定（1–${NORM_DELIVERABLES_MAX} 个）；不写表示所有约定`,
      })
      .optional(),
    check: normCheckRule.optional(),
    enforced_by: z
      .strictObject(
        { checker: z.string().regex(CHECKER_ID_RE).meta({ description: '检查器登记名' }) },
        { error: 'enforced_by 只能写 {checker: <检查器>}' },
      )
      .meta({
        description: '旧文件才有，不起作用，只作提醒；要拦的改写 check',
      })
      .optional(),
  })
  .meta({ title: '规范', description: 'brain/norms/<名>.md 的头部' })
export type NormHeader = z.infer<typeof normHeader>

// ---------- 内部知识 ----------

export const INTERNAL_TYPES = ['project', 'plan', 'resource', 'decision', 'note'] as const
export type InternalType = (typeof INTERNAL_TYPES)[number]
export const RESOURCE_KINDS = ['domain', 'service', 'repo', 'account', 'dataset', 'other'] as const
/** 资料库页（`resource_kind: dataset`）比别的资源多的两项，都必填。 */
export const DATASET_FIELDS = {
  updates: chars(
    'updates',
    1,
    200,
    '资料库多久更新一次，1–200 字；resource_kind 是 dataset 时必填',
  ),
  read_with: chars(
    'read_with',
    1,
    500,
    '用什么工具或入口去读，1–500 字，不写密码；resource_kind 是 dataset 时必填',
  ),
} as const
export const DECISION_STATUSES = ['proposed', 'approved', 'rejected', 'superseded'] as const

/**
 * "至少一条不是外部调研的出处"（D2）的说明。这条是语义规则：结构合法、只违反它时，问题的 `code` 是
 * `no_trusted_source`，巡检（第 3 节）据此单独报 `no_source`，不报 `invalid`。
 */
export const NO_TRUSTED_SOURCE_MESSAGE =
  'sources 至少要有一条不是外部调研的出处（外部调研可以作为额外的出处）'

/** 非笔记的出处：至少一项，而且至少一项不是外部调研（D2）。 */
const trustedSources = sourcesList(1)
  .refine((items) => items.some((s) => !isResearchSource(s)), {
    message: NO_TRUSTED_SOURCE_MESSAGE,
  })
  .meta({
    description: `出处，1–${KB_SOURCES_MAX} 项，至少一项不是外部调研`,
    minItems: 1,
    maxItems: KB_SOURCES_MAX,
    uniqueItems: true,
  })

const verifiedOn = date('verified_on', '最近一次核实的日期；空表示从未核实')
  .nullable()
  .meta({ description: '最近一次核实的日期；空表示从未核实' })

const internalCommon = (type: Exclude<InternalType, 'note'>) => ({
  type: z.literal(type).meta({ description: '内部知识的种类' }),
  title,
  summary,
  workspace: ws('workspace', '属于哪个项目'),
  sources: trustedSources,
  verified_on: verifiedOn,
  aliases: aliases.optional(),
  superseded_by: supersededBy.optional(),
})

const projectHeader = z.strictObject(internalCommon('project')).meta({ title: '项目' })
const planHeader = z.strictObject(internalCommon('plan')).meta({ title: '计划' })
const resourceHeader = z
  .strictObject({
    ...internalCommon('resource'),
    tier: z.never({ error: '级由目录决定，不能写 tier' }).optional(),
    resource_kind: z
      .enum(RESOURCE_KINDS, { error: `resource_kind 只能是 ${RESOURCE_KINDS.join('、')}` })
      .meta({ description: `资源的种类：${RESOURCE_KINDS.join('、')}` }),
  })
  .catchall(z.unknown())
  .superRefine((r, ctx) => {
    if (r.resource_kind !== 'dataset') return
    for (const [key, field] of Object.entries(DATASET_FIELDS)) {
      const value = r[key]
      const parsed = field.safeParse(value)
      if (parsed.success) continue
      ctx.addIssue({
        code: 'custom',
        path: [key],
        message:
          value === undefined ? `资料库页缺少 ${key}` : (parsed.error.issues[0]?.message ?? ''),
      })
    }
  })
  .meta({
    title: '资源',
    description: `资源：除了列出的字段，其余键随意；资料库（dataset）另必填 ${Object.keys(DATASET_FIELDS).join('、')}`,
  })
const decisionHeader = z
  .strictObject({
    ...internalCommon('decision'),
    status: z
      .enum(DECISION_STATUSES, { error: `status 只能是 ${DECISION_STATUSES.join('、')}` })
      .meta({ description: `决策的状态：${DECISION_STATUSES.join('、')}` }),
    expected_outcome: chars('expected_outcome', 1, DECISION_OUTCOME_MAX, '预期结果'),
    decided_on: date('decided_on', '决定的日期；proposed 以外必填').optional(),
    measure: measureSchema.optional(),
    judge_on: date(
      'judge_on',
      '判定日：这一天早上按成效目标判成效；要晚于 decided_on，与 measure 一起写',
    ).optional(),
    ...Object.fromEntries(
      DECISION_RESERVED_KEYS.map((k) => [
        k,
        z
          .never({ error: DECISION_RESERVED_MESSAGE })
          .optional()
          .meta({
            description: `不接受：${DECISION_RESERVED_MESSAGE}`,
          }),
      ]),
    ),
  })
  .superRefine((d, ctx) => {
    if (d.status !== 'proposed' && d.decided_on === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['decided_on'],
        message: '状态不是“提议中”时要写 decided_on',
      })
    }
    if (d.superseded_by !== undefined && d.status !== 'superseded') {
      ctx.addIssue({
        code: 'custom',
        path: ['status'],
        message: '写了 superseded_by 的决策，status 要是 superseded',
      })
    }
    if ((d.measure === undefined) !== (d.judge_on === undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: [d.measure === undefined ? 'measure' : 'judge_on'],
        message: MEASURE_PAIR_MESSAGE,
      })
    } else if (d.judge_on !== undefined) {
      const late = judgeOnProblem(d.judge_on, d.decided_on)
      if (late !== null) ctx.addIssue({ code: 'custom', path: ['judge_on'], message: late })
    }
  })
  .meta({ title: '决策' })
const noteHeader = z
  .strictObject({
    type: z.literal('note').meta({ description: '内部知识的种类' }),
    title,
    summary,
    workspace: ws('workspace', '属于哪个项目；不写按全局').optional(),
    sources: sourcesList(0)
      .meta({ description: `出处，最多 ${KB_SOURCES_MAX} 项；笔记可以不写` })
      .optional(),
    verified_on: verifiedOn.optional(),
    aliases: aliases.optional(),
    superseded_by: supersededBy.optional(),
  })
  .meta({ title: '笔记' })

/** 每种内部知识的头部模式。 */
export const INTERNAL_HEADERS = {
  project: projectHeader,
  plan: planHeader,
  resource: resourceHeader,
  decision: decisionHeader,
  note: noteHeader,
} as const satisfies Record<InternalType, z.ZodType>

export const internalHeader = z
  .discriminatedUnion('type', [
    projectHeader,
    planHeader,
    resourceHeader,
    decisionHeader,
    noteHeader,
  ])
  .meta({ title: '内部知识', description: 'brain/internal/<名>.md 的头部，按 type 分五种' })
export type InternalHeader = z.infer<typeof internalHeader>

// ---------- 技能 ----------

export const skillHeader = z
  .strictObject({
    name: z
      .string({ error: 'name 要是技能文件夹名' })
      .regex(
        SKILL_NAME_RE,
        'name 只能用小写字母、数字和单个连字符，1–64 字符，不以连字符开头或结尾',
      )
      .meta({ description: '技能名，等于技能文件夹名' }),
    description: chars(
      'description',
      1,
      SKILL_DESCRIPTION_MAX,
      `这个技能做什么、什么时候用，1–${SKILL_DESCRIPTION_MAX} 字`,
    ),
    license: chars('license', 1, KB_SOURCE_MAX, '许可：名称或技能里许可文件的说明').optional(),
    compatibility: chars(
      'compatibility',
      1,
      SKILL_COMPATIBILITY_MAX,
      `运行环境要求，1–${SKILL_COMPATIBILITY_MAX} 字`,
    ).optional(),
    'allowed-tools': chars(
      'allowed-tools',
      1,
      KB_SOURCE_MAX,
      '预先允许的工具，空格分隔（通行格式里的试验字段；Raindown 不读它）',
    ).optional(),
    metadata: z
      .record(
        z.string(),
        z
          .string({ error: 'metadata 的每个值要是文字' })
          .refine((s) => codePoints(s) <= SKILL_METADATA_VALUE_MAX, {
            message: `metadata 的每个值不超过 ${SKILL_METADATA_VALUE_MAX} 字`,
          }),
        { error: 'metadata 要是"名字: 文字"的映射' },
      )
      .superRefine((m, ctx) => {
        if (m.workspace !== undefined && !workspaceRef.safeParse(m.workspace).success) {
          ctx.addIssue({
            code: 'custom',
            path: ['workspace'],
            message: 'metadata.workspace 要写成 ws/<项目>',
          })
        }
      })
      .meta({
        description: `附加信息，名字到文字的映射，每个值不超过 ${SKILL_METADATA_VALUE_MAX} 字；workspace（属于哪个项目，不写为全局）、aliases（常见问法与别名，空格或顿号隔开）有特别含义`,
      })
      .optional(),
  })
  .meta({ title: '技能', description: 'brain/skills/<名>/SKILL.md 的头部（技能通行格式）' })
export type SkillHeader = z.infer<typeof skillHeader>

// ---------- 外部调研 ----------

export const researchHeader = z
  .strictObject({
    title,
    summary,
    workspace: ws('workspace', '属于哪个项目，与所在目录一致'),
    sources: sourcesList(1).meta({
      description: `出处，1–${KB_SOURCES_MAX} 项`,
      minItems: 1,
      maxItems: KB_SOURCES_MAX,
      uniqueItems: true,
    }),
    written_by: z
      .string({ error: 'written_by 由中枢填写' })
      .regex(WRITER_RE, 'written_by 由中枢填写')
      .meta({ description: '谁写的：user 或 role:<角色>（中枢填写）' }),
    written_at: z
      .string({ error: 'written_at 由中枢填写' })
      .regex(TIMESTAMP_RE, 'written_at 由中枢填写')
      .refine((s) => z.iso.datetime({ offset: true }).safeParse(s).success, {
        message: 'written_at 要是真实的日期时间',
      })
      .meta({ description: '写入时间（中枢填写）' }),
    expires_on: date('expires_on', '保质期：过了这一天就不进任何检索结果（中枢填写）'),
  })
  .meta({
    title: '外部调研',
    description: 'brain/research/<项目>/r-<编号>.md 的头部：未核实，默认查不到',
  })
export type ResearchHeader = z.infer<typeof researchHeader>

/** 每一级的头部模式（内部知识是按 type 的联合）。 */
export const TIER_HEADERS = {
  norm: normHeader,
  internal: internalHeader,
  skill: skillHeader,
  research: researchHeader,
} as const satisfies Record<KbTier, z.ZodType>

// ---------- 两个字段的读法（add-knowledge-finding design D1） ----------

/**
 * 条目还现行：没写 `superseded_by`，也不是 `status: superseded` 的决策。检索、目录、简报、巡检都用这一处判断。
 * 驳回的决策仍算现行（它是当时的记录），要不要列由各处自己定。
 */
export function isCurrent(entry: { tier: KbTier; header: object }): boolean {
  if (entry.tier !== 'internal') return true
  const h = entry.header as { type?: unknown; status?: unknown; superseded_by?: unknown }
  return h.superseded_by === undefined && !(h.type === 'decision' && h.status === 'superseded')
}

/** 技能的常见问法写成一段文字：有顿号就按顿号分，没有才按空格分。 */
export const skillAliases = (text: string): string[] =>
  text
    .split(/[、\n]/.test(text) ? /[、\n]/ : /\s+/)
    .map((s) => s.trim())
    .filter(Boolean)

/** 条目写的常见问法，一种说法一项。 */
export function aliasesOf(entry: { tier: KbTier; header: object }): string[] {
  const h = entry.header as { aliases?: string[]; metadata?: Record<string, string> }
  if (entry.tier !== 'skill') return h.aliases ?? []
  return skillAliases(h.metadata?.aliases ?? '')
}

// ---------- 出错说明 ----------

/** 一处格式问题：`field` 是模式里的字段（不含使用者写的键名），空串表示整个头部或整个文件。 */
export interface KbIssue {
  field: string
  code: KbIssueCode
  message: string
}

/**
 * 问题的种类：缺字段、字段不对、不认识的字段、整个文件的问题（编码、篇幅、头部语法、正文），
 * 以及"非笔记只有外部调研作出处"（`no_trusted_source`，巡检单独认成 `no_source`）。
 */
export type KbIssueCode =
  | 'missing_field'
  | 'invalid_field'
  | 'unknown_field'
  | 'invalid_file'
  | 'no_trusted_source'

/** 校验失败里只剩"非笔记只有外部调研作出处"这一类问题（其余全部合法）。巡检用它判 `no_source`。 */
export const onlyNoTrustedSource = (issues: readonly KbIssue[]): boolean =>
  issues.length > 0 && issues.every((i) => i.code === 'no_trusted_source')

const TIER_LABEL: Record<KbTier, string> = {
  norm: '规范',
  internal: '内部知识',
  skill: '技能',
  research: '外部调研',
}

/** zod 路径 → 只含模式里字段名的路径：`metadata` 里有特别含义的几项之外，使用者自己起的键收成 `metadata`。 */
function fieldOf(path: readonly PropertyKey[]): string {
  const parts = path.map(String)
  if (
    parts[0] === 'metadata' &&
    parts.length > 1 &&
    !['version', 'workspace', 'aliases'].includes(parts[1] as string)
  ) {
    return 'metadata'
  }
  return parts.join('.')
}

function valueAt(data: unknown, path: readonly PropertyKey[]): unknown {
  let cur: unknown = data
  for (const key of path) {
    if (cur === null || typeof cur !== 'object') return undefined
    cur = (cur as Record<PropertyKey, unknown>)[key]
  }
  return cur
}

/**
 * zod 的问题 → 不回显值与键名的说明。我们给每个检查都写了中文说明；没写到的（zod 缺省说明）
 * 统一换成"`<字段>` 的写法不对"，因为缺省说明的措辞不受我们控制。
 */
function issuesOf(
  error: z.ZodError,
  data: unknown,
  tier: KbTier,
  allowed: readonly string[],
): KbIssue[] {
  const out: KbIssue[] = []
  for (const issue of error.issues) {
    const field = fieldOf(issue.path)
    if (issue.code === 'unrecognized_keys') {
      out.push({
        field: field,
        code: 'unknown_field',
        message:
          field === ''
            ? `头部有${TIER_LABEL[tier]}不认识的字段（${issue.keys.length} 个）；允许的字段：${allowed.join('、')}`
            : `${field} 里有不认识的字段（${issue.keys.length} 个）`,
      })
      continue
    }
    if (issue.code === 'invalid_type' && valueAt(data, issue.path) === undefined) {
      out.push({ field, code: 'missing_field', message: `缺少必填字段 ${field}` })
      continue
    }
    if (issue.message === NO_TRUSTED_SOURCE_MESSAGE) {
      out.push({ field: 'sources', code: 'no_trusted_source', message: issue.message })
      continue
    }
    const ours = /[\u4e00-\u9fff]/.test(issue.message)
    out.push({
      field,
      code: 'invalid_field',
      message: ours ? issue.message : `${field === '' ? '头部' : field} 的写法不对`,
    })
  }
  return out
}

const keysOf = (schema: z.ZodType): string[] => {
  const shape = (schema as unknown as { shape?: Record<string, unknown> }).shape
  return shape === undefined
    ? []
    : Object.keys(shape).filter(
        (k) => !(['tier', ...DECISION_RESERVED_KEYS] as readonly string[]).includes(k),
      )
}

/** 按级校验一份已解析的头部；内部知识按 `type` 选模式。 */
export function checkHeader(
  tier: KbTier,
  data: unknown,
): { ok: true; header: unknown } | { ok: false; issues: KbIssue[] } {
  let schema: z.ZodType = TIER_HEADERS[tier]
  if (tier === 'internal') {
    const type = (data as { type?: unknown } | null)?.type
    if (type === undefined) {
      return {
        ok: false,
        issues: [{ field: 'type', code: 'missing_field', message: '缺少必填字段 type' }],
      }
    }
    if (typeof type !== 'string' || !Object.hasOwn(INTERNAL_HEADERS, type)) {
      return {
        ok: false,
        issues: [
          {
            field: 'type',
            code: 'invalid_field',
            message: `type 只能是 ${INTERNAL_TYPES.join('、')}`,
          },
        ],
      }
    }
    schema = INTERNAL_HEADERS[type as InternalType]
  }
  const parsed = schema.safeParse(data)
  if (parsed.success) return { ok: true, header: parsed.data }
  return { ok: false, issues: issuesOf(parsed.error, data, tier, keysOf(schema)) }
}

// ---------- 整个文件 ----------

/** 校验通过的一个文件。`body` 是头部之后的正文（原样，不去空白）。 */
export type KbFile =
  | { tier: 'norm'; path: string; id: string; header: NormHeader; body: string; bytes: number }
  | {
      tier: 'internal'
      path: string
      id: string
      header: InternalHeader
      body: string
      bytes: number
    }
  | { tier: 'skill'; path: string; id: string; header: SkillHeader; body: string; bytes: number }
  | { tier: 'skill_file'; path: string; id: string; root: string; text: string; bytes: number }
  | {
      tier: 'research'
      path: string
      id: string
      header: ResearchHeader
      body: string
      bytes: number
    }

const invalid = (issues: KbIssue[]): Result<never> =>
  fail('failure', 'validation_failed', issues.map((i) => i.message).join('；'), { issues })

const fileIssue = (message: string, field = ''): KbIssue => ({
  field,
  code: 'invalid_file',
  message,
})

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/**
 * 校验 `brain/` 下一个文件（D2）：路径、UTF-8 文本、字节上限、头部、规范正文上限、技能名与文件夹、
 * 外部调研的项目与目录、可信正文不链接外部调研。`content` 给字节时能查出不是 UTF-8 的内容。
 * 失败返回 `invalid_path`（不是条目的路径）或 `validation_failed`（`details.issues` 逐项说明）。
 */
export function validateKbFile(path: string, content: string | Uint8Array): Result<KbFile> {
  const p = classifyBrainPath(path)
  if (p.kind === 'legacy' || p.kind === 'reserved' || p.kind === 'bot_archive') {
    return fail(
      'failure',
      'invalid_path',
      '这个路径不是知识条目：名字或目录不符合 brain/AGENTS.md 里的写法',
    )
  }
  let text: string
  if (typeof content === 'string') text = content
  else {
    try {
      text = utf8.decode(content)
    } catch {
      return invalid([fileIssue('文件必须是 UTF-8 文本')])
    }
  }
  if (text.includes('\0')) return invalid([fileIssue('文件必须是文本，不能含空字节')])
  const bytes = typeof content === 'string' ? utf8Bytes(content) : content.byteLength
  const tier: KbTier = p.kind === 'skill_file' ? 'skill' : p.kind
  const max = FILE_MAX_BYTES[tier]
  if (bytes > max) {
    return invalid([fileIssue(`${TIER_LABEL[tier]}的文件不超过 ${max} 字节，现在 ${bytes}`)])
  }
  if (p.kind === 'skill_file') {
    return ok({ tier: 'skill_file', path, id: p.id, root: p.root, text, bytes })
  }
  const doc = parseFrontmatter(text)
  if (!doc.ok) {
    const message =
      doc.error.code === 'missing_frontmatter'
        ? '文件开头要有用 --- 包住的头部'
        : doc.error.code === 'invalid_yaml'
          ? '头部不是合法的 YAML'
          : '头部必须是"字段: 值"的映射'
    return invalid([fileIssue(message)])
  }
  const { data, body } = doc.data
  const checked = checkHeader(tier, data)
  const issues = checked.ok ? [] : [...checked.issues]
  if (p.kind === 'norm') {
    const n = utf8Bytes(body.trim())
    if (n > NORM_BODY_MAX_BYTES) {
      issues.push(
        fileIssue(
          `规范正文太长：最多 ${NORM_BODY_MAX_BYTES} 字节（大约 ${Math.floor(NORM_BODY_MAX_BYTES / 3)} 个汉字），现在 ${n} 字节`,
          'body',
        ),
      )
    }
  }
  if (p.kind === 'skill' && checked.ok && (checked.header as SkillHeader).name !== p.skill) {
    issues.push({ field: 'name', code: 'invalid_field', message: 'name 要等于技能文件夹名' })
  }
  if (
    p.kind === 'research' &&
    checked.ok &&
    (checked.header as ResearchHeader).workspace !== p.workspace
  ) {
    issues.push({
      field: 'workspace',
      code: 'invalid_field',
      message: 'workspace 要与所在目录的项目一致',
    })
  }
  if (p.kind !== 'research' && bodyLinksResearch(body, path)) {
    issues.push(fileIssue('正文里不能链接外部调研；要引用它，请写进 sources', 'body'))
  }
  if (issues.length > 0) return invalid(issues)
  return ok({
    tier: p.kind,
    path,
    id: p.id,
    header: checked.ok ? checked.header : null,
    body,
    bytes,
  } as KbFile)
}

/** 技能文件夹的文件数（含 `SKILL.md`）是否在上限内（D2）。 */
export function checkSkillFolderSize(count: number): Result<void> {
  return count <= SKILL_FILES_MAX
    ? ok(undefined)
    : invalid([fileIssue(`技能文件夹最多 ${SKILL_FILES_MAX} 个文件，现在 ${count}`)])
}

// ---------- 导出与字段说明 ----------

type JsonSchema = Record<string, unknown>

/** 第 1B 节注册到 `schemas/kb/` 的 JSON Schema（键是相对 `schemas/` 的文件路径）。本节不注册。 */
export function kbJsonSchemas(): Record<string, JsonSchema> {
  const files: Record<string, z.ZodType> = {
    'kb/norm.schema.json': normHeader,
    'kb/internal.schema.json': internalHeader,
    'kb/skill.schema.json': skillHeader,
    'kb/research.schema.json': researchHeader,
  }
  return Object.fromEntries(
    Object.entries(files).map(([file, schema]) => [file, z.toJSONSchema(schema) as JsonSchema]),
  )
}

/** 模式为了读得了旧文件标成可选、写入口另有要求的键。 */
const WRITE_RULES: Readonly<Record<string, string>> = {
  check: '新写、改动时必填；以前写的没有也读得了，只作提醒',
  enforced_by: '新写的不能写',
}

function fieldLines(schema: z.ZodType): string[] {
  const json = z.toJSONSchema(schema) as JsonSchema
  const props = (json.properties ?? {}) as Record<string, JsonSchema>
  const required = new Set((json.required ?? []) as string[])
  return Object.entries(props)
    .filter(([name]) => !(['tier', ...DECISION_RESERVED_KEYS] as readonly string[]).includes(name))
    .map(([name, prop]) => {
      const desc = typeof prop.description === 'string' ? prop.description : ''
      return `- \`${name}\`（${WRITE_RULES[name] ?? (required.has(name) ? '必填' : '可选')}）：${desc}`
    })
}

const DATASET_DOCS = `资料库页写 \`resource_kind: dataset\`，头部再加：

${Object.entries(DATASET_FIELDS)
  .map(([name, field]) => `- \`${name}\`（必填）：${field.meta()?.description ?? ''}`)
  .join('\n')}

正文要有这几个标题，每个下面都写上内容：${DATASET_SECTIONS.map((s) => `\`## ${s}\``).join('、')}。Raindown 不连接、不执行里面的查询。`

const playbookDocs = () => `### 做法页

正文里多写一段 \`${PLAYBOOK_FENCE}\` 代码块的技能是做法页，本人能按它建任务，交结果时就按它核。一页只能有一段：

~~~~markdown
---
name: weekly-report
description: 写一份周报
metadata: { workspace: ws/demo }
---
先写做成了什么，再写没做到的和下周先做什么。

\`\`\`${PLAYBOOK_FENCE}
kind: weekly-report
gives:
  - { name: report, label: 周报正文, type: doc, required: true }
  - { name: links, label: 相关链接, type: evidence }
reads: [internal/report-terms]
\`\`\`
~~~~

- \`kind\`（必填）：这类活的名字，规范的 \`deliverables\` 按它认
- \`gives\`（必填）：要交什么；类型有 ${DELIVERABLE_FIELD_TYPES.join('、')}，\`text\` 要写 \`max_length\`；必须交的加 \`required: true\`
- \`reads\`（可选）：必读哪几页，最多 ${PLAYBOOK_READS_MAX} 页，写内部知识或技能的标识，要先存好
- \`checks\`（可选）：只能写 \`[human_confirm]\`，每张都要本人签收
- \`acts\`（可选）：会做哪几种重要的事

至少有一项必须交，或者写上 \`checks: [human_confirm]\`，不然存不进去。`

/**
 * `brain/AGENTS.md` 里的字段说明（Markdown），由上面的模式生成；第 1B 节的 `init` 模板引用它。
 * 篇幅上限一起写进去，免得说明与校验各说各的。
 */
export function kbFieldDocs(): string {
  const parts: string[] = []
  parts.push(
    `## 规范（norms/<名>.md）\n\n${fieldLines(normHeader).join('\n')}\n\n正文去掉首尾空白后不超过 ${NORM_BODY_MAX_BYTES} 字节；整个文件不超过 ${NORM_FILE_MAX_BYTES} 字节。`,
  )
  const internal = INTERNAL_TYPES.map(
    (t) =>
      `### type: ${t}\n\n${fieldLines(INTERNAL_HEADERS[t]).join('\n')}${t === 'resource' ? `\n\n${DATASET_DOCS}` : ''}`,
  ).join('\n\n')
  parts.push(
    `## 内部知识（internal/<名>.md 或 internal/<子目录>/<名>.md）\n\n${internal}\n\n决策不接受 ${DECISION_RESERVED_KEYS.join('、')}（${DECISION_RESERVED_MESSAGE}）。整个文件不超过 ${TRUSTED_FILE_MAX_BYTES} 字节。`,
  )
  parts.push(
    `## 技能（skills/<名>/SKILL.md 及文件夹里的其他文件）\n\n${fieldLines(skillHeader).join('\n')}\n\n每个文件不超过 ${TRUSTED_FILE_MAX_BYTES} 字节、必须是 UTF-8 文本；整个文件夹不超过 ${SKILL_FILES_MAX} 个文件；其他文件的名字不能以点开头。Raindown 不执行技能里的任何文件。\n\n${playbookDocs()}`,
  )
  parts.push(
    `## 外部调研（research/<项目>/r-<编号>.md，由 Raindown 生成）\n\n${fieldLines(researchHeader).join('\n')}\n\n整个文件不超过 ${RESEARCH_FILE_MAX_BYTES} 字节。未核实，默认检索查不到。`,
  )
  return parts.join('\n\n')
}
