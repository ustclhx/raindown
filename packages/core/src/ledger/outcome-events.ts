import { z } from 'zod'
import { OBJECT_ID_RE } from '../kb/git-read.ts'
import { classifyEntryId } from '../kb/paths.ts'
import { KB_TITLE_MAX } from '../kb/schema.ts'
import { CUT_REASONS } from '../outcomes/cut.ts'
import { MISSING_DAY_REASONS, VERDICTS } from '../outcomes/judge.ts'
import {
  MEASURE_DIGEST_RE,
  MIN_SAMPLES_MAX,
  measureSchema,
  observeWindow,
} from '../outcomes/measure.ts'
import { DAY_REASONS, MEASURE_GAPS_MAX } from '../outcomes/tally.ts'
import { dateString, isCalendarDate, workspaceRef } from '../schema/common.ts'
import {
  EXPECT_EVERY_MINUTES_MAX,
  EXPECT_EVERY_MINUTES_MIN,
  MAX_SAMPLES_MAX,
  probeCriteriaDigestSchema,
  sourceSnapshot,
} from '../sources/schema.ts'
import { taskId, timestamp } from './common.ts'

/**
 * 成效的三种事件载荷（add-decision-outcomes design D3、D5、D6、D7）。
 *
 * 第 1 节定形状；第 4 节并进 `eventPayloads`（作用域 workspace、写入者只许中枢），写入收口在
 * `hub/src/ledger/outcome-checks.ts`。
 * 载荷里只有计数、日期、原因码、摘要与定下时的配置，**没有采样原文**（`value`、`fields`、`text`）。
 * `outcome.judged` 只存算不出来的东西：比例、合计、补判、应有次数都由 `outcomes/view.ts` 从计数和日期推出。
 * 这里的检查只看载荷自身是否自洽（重放只验结构）；与账本里其他事件的关系由第 4 节的写入收口核对。
 */

/** 成效编号：`oc-<12 位随机十六进制>`。 */
export const OUTCOME_RECORD_RE = /^oc-[0-9a-f]{12}$/
export const outcomeRecordId = z
  .string()
  .regex(OUTCOME_RECORD_RE, '成效编号应为 oc-<12 位十六进制>')
  .meta({ description: '成效编号：定下时由中枢分配' })

/** 定下时记下的决策任务引用最多几个，超过记 `tasks_truncated`。 */
export const OUTCOME_TASKS_MAX = 20
/** 中枢时区名的上限（IANA 名字）。 */
export const OUTCOME_TIMEZONE_MAX = 64
const TIMEZONE_RE = /^[A-Za-z0-9_+\-/]+$/

const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
const codePoints = (s: string) => [...s].length

/** 决策标识：`internal/` 下的条目标识。 */
export const decisionEntryId = z
  .string()
  .refine((id) => classifyEntryId(id)?.kind === 'internal', { message: '决策标识应为内部知识条目' })
  .meta({ description: '决策的条目标识（internal/ 下）' })

/** 采集方式的快照：探测记判据摘要，推送记定下时登记的间隔。 */
export const outcomeCollect = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('probe'), criteria: probeCriteriaDigestSchema }),
  z.strictObject({
    kind: z.literal('push'),
    every_minutes: z.number().int().min(EXPECT_EVERY_MINUTES_MIN).max(EXPECT_EVERY_MINUTES_MAX),
  }),
])

export const outcomeFixedPayload = z
  .strictObject({
    record: outcomeRecordId,
    workspace: workspaceRef,
    decision: decisionEntryId,
    title: z.string().refine((t) => codePoints(t) >= 1 && codePoints(t) <= KB_TITLE_MAX, {
      message: `标题要 1–${KB_TITLE_MAX} 个字`,
    }),
    /** 定下时读到的 `brain` 提交号（只给本人看）。 */
    commit: z.string().regex(OBJECT_ID_RE, '提交号应为 40 或 64 位十六进制'),
    measure: measureSchema,
    judge_on: dateString,
    digest: z.string().regex(MEASURE_DIGEST_RE, '度量摘要应为 64 位十六进制'),
    first_day: dateString,
    last_day: dateString,
    fixed_on: dateString,
    timezone: z
      .string()
      .min(1)
      .max(OUTCOME_TIMEZONE_MAX)
      .regex(TIMEZONE_RE, '时区名只能有字母、数字和 _+-/'),
    source: sourceSnapshot,
    collect: outcomeCollect,
    tasks: z
      .array(taskId)
      .max(OUTCOME_TASKS_MAX)
      .refine((t) => new Set(t).size === t.length, { message: '任务不能重复' }),
    tasks_truncated: z.literal(true).optional(),
  })
  .superRefine((p, ctx) => {
    // 字段本身不合法时 zod 仍会跑到这里：先挡住，免得拿坏值去算观察期。
    if (!isCalendarDate(p.judge_on) || !measureSchema.safeParse(p.measure).success) return
    const w = observeWindow(p.judge_on, p.measure.observe_days)
    if (p.first_day !== w.first || p.last_day !== w.last) {
      ctx.addIssue({
        code: 'custom',
        path: ['first_day'],
        message: '观察期应由判定日与观察天数算出',
      })
    }
    if (!(p.fixed_on < p.first_day)) {
      ctx.addIssue({ code: 'custom', path: ['fixed_on'], message: '观察期要晚于定下的日期' })
    }
    if (
      p.source.id !== p.measure.source ||
      p.source.workspace !== p.workspace ||
      p.source.origin !== 'internal'
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['source'],
        message: '数据源应是度量写的、同项目的内部数据源',
      })
    }
    if (
      p.collect.kind === 'probe' &&
      (p.measure.subject !== undefined ||
        (p.measure.threshold !== undefined && p.measure.threshold.field !== 'value'))
    ) {
      ctx.addIssue({ code: 'custom', path: ['measure'], message: '探测不分对象，只能比较用时' })
    }
    if (p.tasks_truncated && p.tasks.length !== OUTCOME_TASKS_MAX) {
      ctx.addIssue({ code: 'custom', path: ['tasks'], message: '没列全时应列满前 20 个' })
    }
  })
  .meta({ title: 'outcome.fixed', description: '定下一份度量的口径' })
export type OutcomeFixed = z.infer<typeof outcomeFixedPayload>

/** 一段空档（只用于显示）。 */
export const outcomeGap = z
  .strictObject({ from: timestamp, to: timestamp })
  .refine((g) => Date.parse(g.from) < Date.parse(g.to), { message: '空档的结束要晚于开始' })

export const outcomeTalliedPayload = z
  .strictObject({
    record: outcomeRecordId,
    date: dateString,
    complete: z.boolean(),
    reasons: z.array(z.enum(DAY_REASONS)).max(DAY_REASONS.length),
    counted: count,
    bad: count,
    unknown: count,
    gaps: z.array(outcomeGap).max(MEASURE_GAPS_MAX),
  })
  .superRefine((p, ctx) => {
    if (p.complete !== (p.reasons.length === 0)) {
      ctx.addIssue({
        code: 'custom',
        path: ['reasons'],
        message: '完整时没有原因，不完整时要有原因',
      })
    }
    const order = p.reasons.map((r) => DAY_REASONS.indexOf(r))
    if (order.some((n, i) => i > 0 && n <= (order[i - 1] as number))) {
      ctx.addIssue({ code: 'custom', path: ['reasons'], message: '原因按固定顺序、不能重复' })
    }
    if (p.reasons.includes('timezone_changed') && p.reasons.length !== 1) {
      ctx.addIssue({ code: 'custom', path: ['reasons'], message: '时区变了只记这一条' })
    }
    // 同一身份每次写完都裁到单源上限。这样 90 天合计再乘万分数仍是安全整数。
    if (p.counted + p.unknown > MAX_SAMPLES_MAX) {
      ctx.addIssue({
        code: 'custom',
        path: ['counted'],
        message: '算数和没测成的总数不能超过单个数据源的保留上限',
      })
    }
    if (
      p.reasons.includes('timezone_changed')
        ? p.counted + p.unknown !== 0
        : (p.counted === 0) !== p.reasons.includes('no_samples')
    ) {
      ctx.addIssue({ code: 'custom', path: ['reasons'], message: '当天的计数与不完整原因不符' })
    }
    if (p.bad > p.counted) {
      ctx.addIssue({ code: 'custom', path: ['bad'], message: '坏的条数不能超过算数的条数' })
    }
    if (p.reasons.includes('gap') !== p.gaps.length > 0) {
      ctx.addIssue({ code: 'custom', path: ['gaps'], message: '有空档原因才列空档' })
    }
  })
  .meta({ title: 'outcome.tallied', description: '一份度量一天的计数' })
export type OutcomeTallied = z.infer<typeof outcomeTalliedPayload>

/** 到期证据不足时缺什么：逐天的原因（没有记录的写 not_tallied），条数不够时有多少、要多少。 */
export const outcomeMissing = z
  .strictObject({
    days: z
      .array(
        z.strictObject({
          date: dateString,
          reasons: z.array(z.enum(MISSING_DAY_REASONS)).min(1).max(MISSING_DAY_REASONS.length),
        }),
      )
      .max(90),
    samples: z
      .strictObject({ have: count, need: z.number().int().min(1).max(MIN_SAMPLES_MAX) })
      .refine((s) => s.have < s.need, { message: '有的条数应少于要的条数' })
      .optional(),
  })
  .refine((m) => m.days.length > 0 || m.samples !== undefined, { message: '缺什么至少写一项' })

export const outcomeJudgedPayload = z
  .strictObject({
    record: outcomeRecordId,
    verdict: z.enum(VERDICTS),
    missing: outcomeMissing.optional(),
    cut: z.enum(CUT_REASONS).optional(),
    judged_on: dateString,
  })
  .superRefine((p, ctx) => {
    if (p.cut !== undefined) {
      if (p.verdict !== 'insufficient' || p.missing !== undefined) {
        ctx.addIssue({ code: 'custom', path: ['cut'], message: '截断只能是证据不足，不附缺项' })
      }
    } else if ((p.verdict === 'insufficient') !== (p.missing !== undefined)) {
      ctx.addIssue({ code: 'custom', path: ['missing'], message: '只有证据不足时写缺什么' })
    }
  })
  .meta({ title: 'outcome.judged', description: '一份度量的结论：到期判定或中途截断' })
export type OutcomeJudged = z.infer<typeof outcomeJudgedPayload>

export const OUTCOME_EVENT_PAYLOADS = {
  'outcome.fixed': outcomeFixedPayload,
  'outcome.tallied': outcomeTalliedPayload,
  'outcome.judged': outcomeJudgedPayload,
} as const
export type OutcomeEventType = keyof typeof OUTCOME_EVENT_PAYLOADS
export const OUTCOME_EVENT_TYPES = Object.keys(OUTCOME_EVENT_PAYLOADS) as OutcomeEventType[]
export const isOutcomeEventType = (type: string): type is OutcomeEventType =>
  Object.hasOwn(OUTCOME_EVENT_PAYLOADS, type)

/** 作用域（D7）：都是决策所在项目，信封不带任务编号。 */
export const OUTCOME_EVENT_SCOPES = {
  'outcome.fixed': 'workspace',
  'outcome.tallied': 'workspace',
  'outcome.judged': 'workspace',
} as const satisfies Record<OutcomeEventType, 'workspace'>

/** 写入者（D7）：只许中枢。 */
export const OUTCOME_EVENT_WRITER = 'hub'

/**
 * 日报一批里判出的成效最多几行：判定只来自批前在测的度量，在测全部项目合计最多 20 项
 * （与 `outcomes/fixability.ts` 的 `PENDING_OUTCOMES_MAX` 相同，测试核对两者一致）。
 */
export const REPORT_OUTCOMES_MAX = 20

/**
 * 日报的成效一行（D8）：这一批判出的一份度量。比例、补判、结论那句话都由计数推出，不存。
 * 写入收口按编号与本批的 `outcome.judged` 一一对应，决策与标题对定下快照，结论与截断原因对判定。
 */
export const reportOutcomeRow = z.strictObject({
  record: outcomeRecordId,
  decision: decisionEntryId,
  title: z.string().refine((t) => codePoints(t) >= 1 && codePoints(t) <= KB_TITLE_MAX, {
    message: `标题要 1–${KB_TITLE_MAX} 个字`,
  }),
  verdict: z.enum(VERDICTS),
  cut: z.enum(CUT_REASONS).optional(),
})
export type ReportOutcomeRow = z.infer<typeof reportOutcomeRow>

/** 日报的成效一段：编号不能重复；旧日报和没有判定的日报没有这一段。 */
export const reportOutcomes = z
  .array(reportOutcomeRow)
  .max(REPORT_OUTCOMES_MAX)
  .refine((rows) => new Set(rows.map((r) => r.record)).size === rows.length, {
    message: '成效编号不能重复',
  })
  .meta({ description: '这一批判出的成效，每份度量一行（达标也列）；没有判定时没有这一段' })
