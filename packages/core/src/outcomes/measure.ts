import { createHash } from 'node:crypto'
import { z } from 'zod'
import { THRESHOLD_FIELD_RE, THRESHOLD_OPS } from '../automation/schema.ts'
import { canonicalJson } from '../deliverables/version.ts'
import { isCalendarDate } from '../schema/common.ts'
import { SAMPLE_SUBJECT_RE } from '../sources/samples.ts'
import { SOURCE_ID_RE, SOURCE_RESERVED_IDS } from '../sources/schema.ts'

/**
 * 决策里的度量（add-decision-outcomes design D1）：严格模式、判定日与决定日的比较、度量摘要、观察期。
 *
 * 只有模式与纯函数：第 3 节把 `measureSchema` 接进 `decisionHeader`。出错说明只写"哪一项、要什么"，
 * 不回显写进来的值，也不回显不认识的键名（键名和值可能来自角色提的差异）。
 */

export const MEASURE_METRICS = ['fail_rate', 'over_threshold'] as const
export type MeasureMetric = (typeof MEASURE_METRICS)[number]

export const OBSERVE_DAYS_MIN = 1
export const OBSERVE_DAYS_MAX = 90
export const MIN_SAMPLES_MIN = 1
export const MIN_SAMPLES_MAX = 1_000_000
export const PERCENT_MIN = 0
export const PERCENT_MAX = 100
/** 基线与目标最多几位小数。 */
export const PERCENT_DECIMALS_MAX = 2
/** 比例的整数单位：万分之一。 */
export const BASIS_POINTS = 10_000

/** `verdict` 的拒绝说明（D1）：结论只在账本。 */
export const VERDICT_REJECT_MESSAGE = '成效结论由 Raindown 到期算出、记在账本里，不能写在文件里'
/** 成效目标与判定日只写一半时的说明。 */
export const MEASURE_PAIR_MESSAGE = '成效目标（measure）与判定日（judge_on）要一起写，或者都不写'
/** 判定日不晚于决定日时的说明。 */
export const JUDGE_ON_AFTER_DECIDED_MESSAGE = '判定日（judge_on）要晚于决定的日期（decided_on）'

const THRESHOLD_REQUIRED_MESSAGE =
  '越线比例（over_threshold）要写 threshold：一条采样怎样算异常（field、op、value）'
const THRESHOLD_FORBIDDEN_MESSAGE = '失败比例（fail_rate）按状态算异常，不能写 threshold'

/** 十进制写法里最多两位小数的非负数（0.29、2、100）。用 `String(n)` 取写法，不靠浮点乘法。 */
const PERCENT_TEXT_RE = /^(\d+)(?:\.(\d{1,2}))?$/

const percentOk = (n: number): boolean =>
  Number.isFinite(n) && n >= PERCENT_MIN && n <= PERCENT_MAX && PERCENT_TEXT_RE.test(String(n))

/**
 * 百分数 → 万分整数，按十进制小数位换算（0.29 → 29，2 → 200），不截断浮点乘积。
 * 只接受模式允许的写法（0–100、最多两位小数），其余抛出：调用方应先过模式。
 */
export function targetBasisPoints(percent: number): number {
  const m = percentOk(percent) ? PERCENT_TEXT_RE.exec(String(percent)) : null
  if (!m) throw new RangeError('目标要是 0–100、最多两位小数的数')
  const whole = Number(m[1])
  const frac = Number((m[2] ?? '').padEnd(PERCENT_DECIMALS_MAX, '0'))
  return whole * 100 + frac
}

const percent = (label: string, description: string) =>
  z
    .number({ error: `${label}要是 0–100 的数` })
    .refine(percentOk, {
      message: `${label}要是 ${PERCENT_MIN}–${PERCENT_MAX} 的数，最多 ${PERCENT_DECIMALS_MAX} 位小数`,
    })
    .meta({ description, minimum: PERCENT_MIN, maximum: PERCENT_MAX })

const intIn = (label: string, min: number, max: number, description: string) =>
  z
    .number({ error: `${label}要是 ${min}–${max} 的整数` })
    .int(`${label}要是 ${min}–${max} 的整数`)
    .min(min, `${label}要是 ${min}–${max} 的整数`)
    .max(max, `${label}要是 ${min}–${max} 的整数`)
    .meta({ description, minimum: min, maximum: max })

export const measureThreshold = z
  .strictObject(
    {
      field: z
        .string({ error: 'threshold.field 只能是 value 或 fields.<键>' })
        .regex(THRESHOLD_FIELD_RE, 'threshold.field 只能是 value 或 fields.<键>')
        .meta({ description: 'value 或 fields.<键>（与自动化规则的 threshold 同一写法）' }),
      op: z
        .enum(THRESHOLD_OPS, { error: `threshold.op 只能是 ${THRESHOLD_OPS.join('、')}` })
        .meta({ description: 'gt 大于、gte 不小于、lt 小于、lte 不大于' }),
      value: z
        .number({ error: 'threshold.value 要是有限的数' })
        .refine(Number.isFinite, { message: 'threshold.value 要是有限的数' })
        .meta({ description: '比较的那个数' }),
    },
    { error: 'threshold 只能写 field、op、value 三项' },
  )
  .meta({ description: '一条采样怎样算"坏"：按 op 越过 value' })

export const measureSchema = z
  .strictObject(
    {
      metric: z
        .enum(MEASURE_METRICS, { error: `metric 只能是 ${MEASURE_METRICS.join('、')}` })
        .meta({ description: 'fail_rate 失败的比例；over_threshold 越过某个数的比例' }),
      source: z
        .string({ error: 'source 要是数据源标识' })
        .regex(SOURCE_ID_RE, 'source 要是数据源标识：2–32 个小写字母、数字或短横线（-），字母开头')
        .refine((id) => !SOURCE_RESERVED_IDS.some((reserved) => reserved === id), {
          message: '数据源标识不能使用保留名称',
        })
        .meta({ description: '数据源标识：同一个项目的内部数据源' }),
      subject: z
        .string({ error: 'subject 要是对象名' })
        .regex(SAMPLE_SUBJECT_RE, 'subject 只能是 1–64 个字母、数字或 ._:/-')
        .optional()
        .meta({ description: '只对推送类：只看这个对象；不写把所有对象合在一起' }),
      threshold: measureThreshold.optional(),
      baseline: percent('baseline', '基线：原来异常的比例大约是百分之几（只用于显示）'),
      target: percent('target', '目标：异常的比例不超过百分之几（含等于）'),
      observe_days: intIn(
        'observe_days',
        OBSERVE_DAYS_MIN,
        OBSERVE_DAYS_MAX,
        `观察判定日之前的几个完整自然日，${OBSERVE_DAYS_MIN}–${OBSERVE_DAYS_MAX}`,
      ),
      min_samples: intIn(
        'min_samples',
        MIN_SAMPLES_MIN,
        MIN_SAMPLES_MAX,
        `观察期合计至少多少条有效的采样，${MIN_SAMPLES_MIN}–${MIN_SAMPLES_MAX}`,
      ),
    },
    {
      error: (iss) =>
        iss.code === 'unrecognized_keys'
          ? `measure 里有不认识的字段（${iss.keys.length} 个）`
          : 'measure 要写成一组字段',
    },
  )
  .superRefine((m, ctx) => {
    if (m.metric === 'over_threshold' && m.threshold === undefined) {
      ctx.addIssue({ code: 'custom', path: ['threshold'], message: THRESHOLD_REQUIRED_MESSAGE })
    }
    if (m.metric === 'fail_rate' && m.threshold !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['threshold'], message: THRESHOLD_FORBIDDEN_MESSAGE })
    }
  })
  .meta({
    title: '成效目标',
    description: '决策的成效目标：到期由 Raindown 按它算异常的比例，判达标、未达标或证据不足',
  })
export type Measure = z.infer<typeof measureSchema>

/**
 * 判定日与决定日（D1）：有决定日时判定日必须晚于它。返回说明，没问题为 null。
 * 不回显日期本身。
 */
export function judgeOnProblem(judgeOn: string, decidedOn: string | undefined): string | null {
  if (!isCalendarDate(judgeOn)) return 'judge_on 要是 YYYY-MM-DD 格式的真实日期'
  if (decidedOn !== undefined && isCalendarDate(decidedOn) && judgeOn <= decidedOn) {
    return JUDGE_ON_AFTER_DECIDED_MESSAGE
  }
  return null
}

// ---------- 日期（日历日，不涉及时区） ----------

const DAY_MS = 86_400_000

/** 日历日加减天数：按 UTC 午夜算，与机器时区无关。 */
export function addDays(date: string, days: number): string {
  if (!isCalendarDate(date)) throw new RangeError('日期要是 YYYY-MM-DD')
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10)
}

/**
 * 观察期（D1）：判定日之前的 `observeDays` 个完整自然日，`[judgeOn - observeDays, judgeOn - 1]`。
 */
export function observeWindow(
  judgeOn: string,
  observeDays: number,
): { first: string; last: string; dates: string[] } {
  const dates = Array.from({ length: observeDays }, (_, i) => addDays(judgeOn, i - observeDays))
  return { first: dates[0] as string, last: dates.at(-1) as string, dates }
}

/** 最早可行的判定日（D3）：下一次算日报的日期 + 1 + 观察天数。表单按它预填。 */
export const earliestJudgeOn = (nextBatchDate: string, observeDays: number): string =>
  addDays(nextBatchDate, 1 + observeDays)

/**
 * 度量摘要（D3）：度量加判定日的规范 JSON（键排序、数字按 JSON 规范写法：2 与 2.0 相同）的 sha256。
 * 同一写法摘要相同；"同一写法判过了""观察期里改了口径"都按它比。
 */
export function measureDigest(measure: Measure, judgeOn: string): string {
  return createHash('sha256')
    .update(canonicalJson({ judge_on: judgeOn, measure }))
    .digest('hex')
}

export const MEASURE_DIGEST_RE = /^[0-9a-f]{64}$/
