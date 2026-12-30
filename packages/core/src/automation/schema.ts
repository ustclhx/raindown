import { z } from 'zod'
import type { BuiltinDeliverable } from '../deliverables/builtin.ts'
import { deliverableName } from '../deliverables/schema.ts'
import { SKILL_NAME_RE } from '../kb/paths.ts'
import { workspaceRef } from '../schema/common.ts'
import { SOURCE_ID_MAX, sourceId } from '../sources/schema.ts'

/**
 * 自动化规则（add-observations-and-triage D9）：写在自动化角色文件里的"三句话"——什么时候（`when`）、
 * 满足什么（`if`）、做什么（`then`），外加每天上限 `per_day`。
 *
 * 第 1A 节只定模式与写入时能单看一条规则判断的检查（组合、参数、占位、最长展开、凑不齐的条件）；
 * 角色文件在第 4 节才接受 `automation`，之前加载器把它当不认识的键。
 * 条件只能从登记过的几种判定里选并填参数，不能写脚本、表达式或正则。
 */

export const AUTOMATION_RULES_MAX = 8
export const RULE_ID_RE = /^[a-z][a-z0-9-]{1,31}$/
export const PER_DAY_MIN = 1
export const PER_DAY_MAX = 20
export const PER_DAY_DEFAULT = 3
export const RULE_N_MIN = 1
export const RULE_N_MAX = 100
export const DELIVERABLE_IS_NAMES_MAX = 8
/** 规则目标自己的上限（UTF-8 字节）。 */
export const RULE_GOAL_MAX_BYTES = 1000
/** 目标按占位最长展开后不能超过的字节数（合同目标的上限）。 */
export const RULE_GOAL_EXPANDED_MAX_BYTES = 4000
/** 中枢生成的任务编号定长：`t-YYYYMMDD-HHMMSS-xxxxxx`。`{task}` 按它算最长展开。 */
export const TASK_ID_EXPANDED_LENGTH = 24
/** 定时规则的间隔只能取这几个值（分钟）。 */
export const SCHEDULE_EVERY_MINUTES = [60, 120, 180, 240, 360, 720, 1440] as const
export const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const
export const THRESHOLD_OPS = ['gt', 'gte', 'lt', 'lte'] as const
export type ThresholdOp = (typeof THRESHOLD_OPS)[number]
/** 规则开的任务种类：分诊、审查、定时任务。 */
export const RULE_OPENS = ['triage', 'review', 'task'] as const
export type RuleOpen = (typeof RULE_OPENS)[number]

/** 每种任务不选做法时用的自带约定（D9）。 */
export const RULE_DEFAULT_DELIVERABLE: Readonly<Record<RuleOpen, BuiltinDeliverable>> = {
  triage: 'triage',
  review: 'review',
  task: 'general',
}

const HHMM_RE = /^([01][0-9]|2[0-3]):[0-5][0-9]$/
const hhmm = z.string().regex(HHMM_RE, '时间要写成 HH:MM（24 小时制）')

export const ruleId = z
  .string()
  .regex(RULE_ID_RE, '规则标识只能用 2–32 个小写字母、数字或短横线（-），并以字母开头')
  .meta({ description: '规则标识，角色内唯一' })

// ---------- when ----------

const whenData = z.strictObject({
  on: z.literal('data').meta({ description: '数据进来时' }),
  source: sourceId.meta({ description: '哪个数据源' }),
})
const whenDelivered = z.strictObject({
  on: z.literal('delivered').meta({ description: '交了结果单时' }),
})
/** 几点开始，三选一；定时规则和做法页的 `every` 用同一份取值。 */
export const scheduleShape = {
  every_minutes: z
    .number()
    .int()
    .refine((n) => (SCHEDULE_EVERY_MINUTES as readonly number[]).includes(n), {
      message: `间隔只能是 ${SCHEDULE_EVERY_MINUTES.join('、')} 分钟之一`,
    })
    .optional(),
  daily_at: hhmm.optional().meta({ description: '每天几点（HH:MM，中枢本地时间）' }),
  weekly: z
    .strictObject({ day: z.enum(WEEKDAYS), at: hhmm })
    .optional()
    .meta({ description: '每周哪天几点' }),
}
export const oneSchedule = (
  w: { every_minutes?: unknown; daily_at?: unknown; weekly?: unknown },
  ctx: z.RefinementCtx,
): void => {
  const set = [w.every_minutes, w.daily_at, w.weekly].filter((v) => v !== undefined).length
  if (set !== 1)
    ctx.addIssue({
      code: 'custom',
      path: [],
      message: 'every_minutes、daily_at、weekly 要恰好写一个',
    })
}
const whenSchedule = z
  .strictObject({
    on: z.literal('schedule').meta({ description: '定时' }),
    workspace: workspaceRef.meta({ description: '在哪个项目里建任务；必须写，主人要能进' }),
    ...scheduleShape,
  })
  .superRefine(oneSchedule)

export const ruleWhen = z
  .discriminatedUnion('on', [whenData, whenDelivered, whenSchedule], {
    error: (iss) =>
      iss.code === 'invalid_union' ? '什么时候只能是 data、delivered、schedule 之一' : undefined,
  })
  .meta({ description: '什么时候：数据进来时、交了结果单时、定时' })
export type RuleWhen = z.infer<typeof ruleWhen>

// ---------- if ----------

const nField = z
  .number()
  .int('n 要是整数')
  .min(RULE_N_MIN, `n 至少 ${RULE_N_MIN}`)
  .max(RULE_N_MAX, `n 最多 ${RULE_N_MAX}`)
const subjectField = z
  .string()
  .regex(/^[A-Za-z0-9._:/-]{1,64}$/, '对象名只能是 1–64 个字母、数字或 ._:/-')
  .optional()
  .meta({ description: '只看这个对象；不写时每个对象各判各的' })

export const THRESHOLD_FIELD_RE = /^(value|fields\.[a-z0-9_]{1,32})$/

const consecutiveFailures = z.strictObject({
  check: z.literal('consecutive_failures'),
  n: nField,
  subject: subjectField,
})
const threshold = z.strictObject({
  check: z.literal('threshold'),
  field: z
    .string()
    .regex(THRESHOLD_FIELD_RE, '只能比较 value 或 fields.<键>')
    .meta({ description: 'value 或 fields.<键>' }),
  op: z.enum(THRESHOLD_OPS),
  value: z.number().refine(Number.isFinite, { message: '阈值要是有限的数' }),
  n: nField,
  subject: subjectField,
})
const deliverableIs = z.strictObject({
  check: z.literal('deliverable_is'),
  names: z
    .array(deliverableName)
    .min(1)
    .max(DELIVERABLE_IS_NAMES_MAX)
    .refine((n) => new Set(n).size === n.length, { message: '约定名不能重复' }),
})
/** 到点就开的写在做法页里（add-playbook-flows F10）：升级前写的认得、不执行，不收新的。 */
const always = z.strictObject({ check: z.literal('always') })
const knowledgeSignals = z.strictObject({ check: z.literal('knowledge_signals') })

/** 登记过的判定名：条件只能从这里选。 */
export const RULE_CHECKS = [
  'consecutive_failures',
  'threshold',
  'deliverable_is',
  'knowledge_signals',
] as const
type RuleCheckName = (typeof RULE_CHECKS)[number] | 'always'
export const RULE_CHECK_ONLY_MESSAGE = `条件只能从列出的几种里选：${RULE_CHECKS.join('、')}，并按要求填参数；不能写脚本、表达式或正则`

export const ruleIf = z
  .discriminatedUnion(
    'check',
    [consecutiveFailures, threshold, deliverableIs, knowledgeSignals, always],
    {
      // 不是登记过的判定（含整句表达式字符串）一律同一句说明。
      error: (iss) =>
        iss.code === 'invalid_union' || iss.code === 'invalid_type'
          ? RULE_CHECK_ONLY_MESSAGE
          : undefined,
    },
  )
  .meta({ description: '满足什么：只能从登记过的判定里选' })
export type RuleIf = z.infer<typeof ruleIf>
export type ConsecutiveFailuresCheck = z.infer<typeof consecutiveFailures>
export type ThresholdCheck = z.infer<typeof threshold>
export type DataCheck = ConsecutiveFailuresCheck | ThresholdCheck

// ---------- then ----------

const utf8Bytes = (t: string) => Buffer.byteLength(t, 'utf8')

/** 每种任务的目标里认哪个占位（D9）：分诊 `{source}`、审查 `{task}`、定时不认任何占位。 */
export const RULE_PLACEHOLDERS: Readonly<Record<RuleOpen, readonly string[]>> = {
  triage: ['source'],
  review: ['task'],
  task: [],
}
/** 占位按最长展开的长度（字节）。 */
export const PLACEHOLDER_MAX_BYTES: Readonly<Record<string, number>> = {
  source: SOURCE_ID_MAX,
  task: TASK_ID_EXPANDED_LENGTH,
}
export const PLACEHOLDER_ONLY_MESSAGE =
  '目标里只能用 {source}、{task}；对象名会出现在任务说明的数据部分'

const PLACEHOLDER_RE = /\{([^{}]*)\}/g

/** 目标里出现的全部占位名（花括号里的文字）。 */
export const goalPlaceholders = (goal: string): string[] =>
  [...goal.matchAll(PLACEHOLDER_RE)].map((m) => m[1] as string)

/** 目标按占位最长展开后的字节数。 */
export function goalExpandedMaxBytes(goal: string): number {
  return utf8Bytes(
    goal.replace(PLACEHOLDER_RE, (whole, name: string) =>
      Object.hasOwn(PLACEHOLDER_MAX_BYTES, name)
        ? 'x'.repeat(PLACEHOLDER_MAX_BYTES[name] as number)
        : whole,
    ),
  )
}

/** 把目标里的占位填成实际的值（只填这种任务认的占位；规则写入时已保证没有别的）。 */
export function expandGoal(goal: string, values: { source?: string; task?: string }): string {
  return goal.replace(PLACEHOLDER_RE, (whole, name: string) =>
    name === 'source' && values.source !== undefined
      ? values.source
      : name === 'task' && values.task !== undefined
        ? values.task
        : whole,
  )
}

export const ruleThen = z
  .strictObject({
    open: z.enum(RULE_OPENS).meta({ description: 'triage 分诊、review 审查、task 定时任务' }),
    goal: z
      .string()
      .refine((g) => g.trim().length > 0 && utf8Bytes(g) <= RULE_GOAL_MAX_BYTES, {
        message: `目标要 1–${RULE_GOAL_MAX_BYTES} 字节`,
      })
      .meta({
        description: `目标文字，1–${RULE_GOAL_MAX_BYTES} 字节；分诊可用 {source}，审查可用 {task}`,
      }),
    deliverable: deliverableName.optional().meta({
      description:
        '升级前写的交付约定名；自带的名字等同没写，别的名字这条规则不执行，要改选 playbook',
    }),
    playbook: z
      .string()
      .regex(SKILL_NAME_RE, '要写做法页的名字，例如 triage-check')
      .optional()
      .meta({
        description:
          '按哪一页做法开，只能是开普通任务的单步页；不写时分诊、审查、定时各用自带的约定',
      }),
  })
  .meta({ description: '做什么：建一张只读任务' })
export type RuleThen = z.infer<typeof ruleThen>

/** 三种合法组合（D9）。 */
const COMBINATIONS: Readonly<
  Record<RuleWhen['on'], { checks: readonly RuleCheckName[]; open: RuleOpen }>
> = {
  data: { checks: ['consecutive_failures', 'threshold'], open: 'triage' },
  delivered: { checks: ['deliverable_is'], open: 'review' },
  schedule: { checks: ['always', 'knowledge_signals'], open: 'task' },
}

export const automationRule = z
  .strictObject({
    id: ruleId,
    when: ruleWhen,
    if: ruleIf,
    // biome-ignore lint/suspicious/noThenProperty: then 是 D9 定死的字段名（做什么），模式对象不是 Promise
    then: ruleThen,
    per_day: z
      .number()
      .int('每天上限要是整数')
      .min(PER_DAY_MIN, `每天至少 ${PER_DAY_MIN} 张`)
      .max(PER_DAY_MAX, `每天最多 ${PER_DAY_MAX} 张`)
      .default(PER_DAY_DEFAULT)
      .meta({
        description: `每天最多建几张，${PER_DAY_MIN}–${PER_DAY_MAX}，缺省 ${PER_DAY_DEFAULT}`,
      }),
  })
  .superRefine((r, ctx) => {
    const combo = COMBINATIONS[r.when.on]
    if (!combo.checks.includes(r.if.check) || r.then.open !== combo.open) {
      ctx.addIssue({
        code: 'custom',
        path: [],
        message:
          '只允许三种组合：数据进来时 + 连续失败或越过阈值 → 分诊；交了结果单时 + 交付约定是哪几种 → 审查；定时 + 有新的知识线索 → 定时任务',
      })
      return
    }
    const allowed = RULE_PLACEHOLDERS[r.then.open]
    const bad = goalPlaceholders(r.then.goal).filter((p) => !allowed.includes(p))
    if (bad.length > 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['then', 'goal'],
        message:
          r.then.open === 'triage'
            ? `${PLACEHOLDER_ONLY_MESSAGE}（分诊规则只认 {source}）`
            : r.then.open === 'review'
              ? `${PLACEHOLDER_ONLY_MESSAGE}（审查规则只认 {task}）`
              : `${PLACEHOLDER_ONLY_MESSAGE}（定时规则不认任何占位）`,
      })
      return
    }
    const expanded = goalExpandedMaxBytes(r.then.goal)
    if (expanded > RULE_GOAL_EXPANDED_MAX_BYTES) {
      ctx.addIssue({
        code: 'custom',
        path: ['then', 'goal'],
        message: `目标按占位最长展开后有 ${expanded} 字节，超过合同目标的上限 ${RULE_GOAL_EXPANDED_MAX_BYTES} 字节；请缩短目标文字`,
      })
    }
  })
  .meta({ description: '一条自动化规则：什么时候、满足什么、做什么，加每天上限' })
export type AutomationRule = z.infer<typeof automationRule>

/** 角色文件里的 `automation`（第 4 节才被加载器接受）：最多 8 条，标识不重复。 */
export const automationRules = z
  .array(automationRule)
  .max(AUTOMATION_RULES_MAX, `最多 ${AUTOMATION_RULES_MAX} 条规则`)
  .superRefine((rules, ctx) => {
    const seen = new Set<string>()
    rules.forEach((r, i) => {
      if (seen.has(r.id))
        ctx.addIssue({ code: 'custom', path: [i, 'id'], message: '规则标识不能重复' })
      seen.add(r.id)
    })
  })
  .meta({ description: `自动化规则，最多 ${AUTOMATION_RULES_MAX} 条；只有 kind: automated 能写` })

// ---------- 不可能凑齐的条件（D9） ----------

/**
 * 探测数据源上永远凑不齐的条件：`n × 探测间隔` 超过保留期，或 `n` 超过最多条数。
 * 凑得齐、不是探测类或不是数据规则时返回 null。推送类不在保存时检查（写进文档）。
 */
export function impossibleConditionProblem(
  rule: Pick<AutomationRule, 'if'>,
  source: {
    retention_days: number
    max_samples: number
    probe?: { every_minutes: number } | undefined
  },
): string | null {
  if (!source.probe) return null
  if (rule.if.check !== 'consecutive_failures' && rule.if.check !== 'threshold') return null
  const n = rule.if.n
  const every = source.probe.every_minutes
  if (n * every > source.retention_days * 1440) {
    return `${n} 次 × ${every} 分钟超过保留的 ${source.retention_days} 天，这个条件永远凑不齐`
  }
  if (n > source.max_samples) {
    return `${n} 次超过这个数据源最多存的 ${source.max_samples} 条，这个条件永远凑不齐`
  }
  return null
}
