import { createHash } from 'node:crypto'
import { canonicalJson } from '../deliverables/version.ts'
import { type SampleWriterKind, TRIGGERING_WRITERS } from '../sources/samples.ts'
import type { SourceSnapshot } from '../sources/schema.ts'
import { INTERRUPT_FACTOR } from '../sources/status.ts'
import type { AutomationRule, DataCheck, RuleIf, RuleWhen, ThresholdOp } from './schema.ts'

/**
 * 判定登记表（add-observations-and-triage D9、D10）：纯函数，返回三态 `crossed | recovered | hold`。
 *
 * 窗口只含：同一数据源、快照一致、同一对象、能触发规则的写入者（读取器、接入密钥、本人；不含角色）、
 * 在上一次翻转边界之后（比较（收到时间，库标识，行号），同毫秒按行号；库标识不同的边界视为没有）、
 * 且 `observed_at` 不早于上一次翻转的观测时间（迟到不参与）。
 *
 * 顺序固定：**先在没测成（unknown）和时间缺口处截断，再去掉缺所需字段的，最后取最近 n 条**。
 * 最近 n 条全部越线 → crossed（当前正常时）；全部不越线 → recovered（当前越线时）；其余（含不足 n 条）hold。
 *
 * 另有条件摘要、对象摘要、状态键、分组键、每日上限键：都只由规则、数据源快照和编号算出，重放不依赖文件。
 */

export const JUDGE_VERDICTS = ['crossed', 'recovered', 'hold'] as const
export type JudgeVerdict = (typeof JUDGE_VERDICTS)[number]

/** 状态：正常或越线。 */
export type MonitorState = 'normal' | 'crossed'

/** 翻转边界：（收到时间，库标识，行号）。 */
export interface FlipBound {
  received_at: number
  lib: string
  row: number
}

/** 判定用到的一条采样的最少字段（时间都是毫秒）。 */
export interface WindowSample {
  lib: string
  row: number
  received_at: number
  observed_at: number
  writer: SampleWriterKind
  source: string
  workspace: string
  origin: 'internal' | 'external'
  subject_key: string
  /** 推送的采样可以没有状态；探测的按结果码分为 ok / fail / unknown。 */
  status: 'ok' | 'fail' | 'unknown' | null
  value: number | null
  fields: Readonly<Record<string, number | boolean | string>> | null
}

export interface JudgeInput {
  check: DataCheck
  /** 当前数据源的身份快照：快照不一致的采样当作不存在。 */
  source: SourceSnapshot
  /** 判定哪个对象（对象摘要）。 */
  subject_key: string
  state: MonitorState
  /** 上一次翻转的边界与观测时间；从没翻转过为 null。 */
  bound: FlipBound | null
  bound_observed_at: number | null
  /** 预期间隔（毫秒），相邻两条超过它的 2.5 倍算时间缺口；没有预期间隔（推送类没登记）为 null。 */
  interval_ms: number | null
  /** 候选采样（顺序不限）。 */
  samples: readonly WindowSample[]
}

export interface JudgeResult {
  verdict: JudgeVerdict
  /** 实际参与判定的采样（从早到晚，至多 n 条）；不足 n 条时为截断、去缺字段后剩下的。 */
  used: WindowSample[]
  /** 翻转时的新边界与观测时间：参与判定的最后一条。hold 时没有。 */
  bound?: FlipBound
  observed_at?: number
}

const byReceived = (a: WindowSample, b: WindowSample) =>
  a.received_at - b.received_at || (a.lib < b.lib ? -1 : a.lib > b.lib ? 1 : 0) || a.row - b.row

/** 采样在边界之后：库标识不同的边界视为没有；同库按（收到时间，行号）比较。 */
export function afterBound(
  s: Pick<WindowSample, 'received_at' | 'lib' | 'row'>,
  bound: FlipBound | null,
): boolean {
  if (!bound || bound.lib !== s.lib) return true
  return (
    s.received_at > bound.received_at || (s.received_at === bound.received_at && s.row > bound.row)
  )
}

/** 这条采样在不在窗口里（截断之前）。 */
export function inWindow(
  s: WindowSample,
  input: Omit<JudgeInput, 'samples' | 'state' | 'interval_ms' | 'check'>,
): boolean {
  return (
    s.source === input.source.id &&
    s.workspace === input.source.workspace &&
    s.origin === input.source.origin &&
    s.subject_key === input.subject_key &&
    TRIGGERING_WRITERS.includes(s.writer) &&
    afterBound(s, input.bound) &&
    (input.bound_observed_at === null || s.observed_at >= input.bound_observed_at)
  )
}

/** 取比较用的数：`value` 或 `fields.<键>`；取不到有限数时为 null。 */
export function thresholdOperand(
  s: Pick<WindowSample, 'value' | 'fields'>,
  field: string,
): number | null {
  const v = field === 'value' ? s.value : (s.fields?.[field.slice('fields.'.length)] ?? null)
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

const OPS: Readonly<Record<ThresholdOp, (a: number, b: number) => boolean>> = {
  gt: (a, b) => a > b,
  gte: (a, b) => a >= b,
  lt: (a, b) => a < b,
  lte: (a, b) => a <= b,
}

/** 一种判定：这条采样有没有所需字段；有的话算不算越线。 */
interface CheckDef<C extends DataCheck> {
  usable: (s: WindowSample, c: C) => boolean
  crosses: (s: WindowSample, c: C) => boolean
}

/** 判定登记表：数据规则能用的判定。加一种判定要在这里登记，条件模式（schema.ts）同步加一支。 */
export const DATA_CHECKS: {
  [K in DataCheck['check']]: CheckDef<Extract<DataCheck, { check: K }>>
} = {
  consecutive_failures: {
    usable: (s) => s.status === 'ok' || s.status === 'fail',
    crosses: (s) => s.status === 'fail',
  },
  threshold: {
    usable: (s, c) => thresholdOperand(s, c.field) !== null,
    crosses: (s, c) => OPS[c.op](thresholdOperand(s, c.field) as number, c.value),
  },
}

/**
 * 判定一个对象（D9、D10）。顺序：窗口过滤 → 在 unknown 与时间缺口处截断 → 去掉缺所需字段的 → 取最近 n 条。
 */
export function judge(input: JudgeInput): JudgeResult {
  const def = DATA_CHECKS[input.check.check] as CheckDef<DataCheck>
  // 写了对象名的规则只看那一个对象。
  if (input.check.subject !== undefined && subjectKey(input.check.subject) !== input.subject_key) {
    return { verdict: 'hold', used: [] }
  }
  const window = input.samples.filter((s) => inWindow(s, input)).sort(byReceived)
  // 1. 从最近一条往前，遇到 unknown 或相邻间隔超过 2.5 倍预期间隔就停。
  const gapMs = input.interval_ms === null ? null : INTERRUPT_FACTOR * input.interval_ms
  let start = window.length
  for (let i = window.length - 1; i >= 0; i--) {
    const s = window[i] as WindowSample
    if (s.status === 'unknown') break
    const newer = window[i + 1]
    if (gapMs !== null && newer && newer.received_at - s.received_at > gapMs) break
    start = i
  }
  // 2. 去掉缺所需字段的。3. 取最近 n 条。
  const usable = window.slice(start).filter((s) => def.usable(s, input.check))
  const used = usable.slice(-input.check.n)
  if (used.length < input.check.n) return { verdict: 'hold', used }
  const all = used.every((s) => def.crosses(s, input.check))
  const none = used.every((s) => !def.crosses(s, input.check))
  const verdict: JudgeVerdict =
    input.state === 'normal' && all
      ? 'crossed'
      : input.state === 'crossed' && none
        ? 'recovered'
        : 'hold'
  if (verdict === 'hold') return { verdict, used }
  const last = used.at(-1) as WindowSample
  return {
    verdict,
    used,
    bound: { received_at: last.received_at, lib: last.lib, row: last.row },
    observed_at: last.observed_at,
  }
}

/** 越线、恢复事件里的采样引用：参与判定的最近至多 10 个行号与实际参与总数（D17）。 */
export const SAMPLE_ROWS_IN_EVENT_MAX = 10
export function sampleRowsOf(used: readonly WindowSample[]): {
  lib: string
  rows: number[]
  total: number
} {
  const last = used.at(-1)
  if (!last) throw new Error('没有参与判定的采样')
  return {
    lib: last.lib,
    rows: used.slice(-SAMPLE_ROWS_IN_EVENT_MAX).map((s) => s.row),
    total: used.length,
  }
}

// ---------- 摘要与键（D10、D12） ----------

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

export const COND_DIGEST_RE = /^[0-9a-f]{16}$/
export const SUBJECT_KEY_RE = /^[0-9a-f]{12}$/

/**
 * 条件摘要（D10）：sha256(规范 JSON{ when, if, 数据源快照 }) 的前 16 位。数据规则带数据源的标识、项目、来源；
 * 定时与审查规则没有数据源，只取 when 和 if。规则改了条件、数据源或项目，状态按新条件重新开始。
 */
export function conditionDigest(
  rule: { when: RuleWhen; if: RuleIf },
  source?: SourceSnapshot,
): string {
  const body = source
    ? {
        when: rule.when,
        if: rule.if,
        source: { id: source.id, workspace: source.workspace, origin: source.origin },
      }
    : { when: rule.when, if: rule.if }
  return sha256(canonicalJson(body)).slice(0, 16)
}

/** 对象摘要（D12）：sha256(对象名) 的前 12 位；没写对象名的采样按空串算（对象名至少 1 个字，不会撞）。 */
export const subjectKey = (subject: string | null | undefined): string =>
  sha256(subject ?? '').slice(0, 12)

/** 没写对象名的采样（例如网站探测）的对象摘要：指数据源整体，给人看时不要当成"某个对象"。 */
export const WHOLE_SOURCE_KEY = subjectKey(undefined)

/** 对象只写"某个对象"加摘要前 6 位（D12"对象名只存摘要"）；没写对象名的是数据源整体。 */
export const subjectLabel = (key: string): string =>
  key === WHOLE_SOURCE_KEY ? '整个数据源' : `某个对象（${key.slice(0, 6)}）`

/** 状态键（D10）：（主人，规则标识，条件摘要，对象摘要）。 */
export interface StateKey {
  role: string
  rule: string
  cond: string
  subject_key: string
}
export const stateKeyId = (k: StateKey): string => `${k.role}|${k.rule}|${k.cond}|${k.subject_key}`

/** 分组键（D10）：同一分组同时只开一张。 */
export const triageGroup = (role: string, rule: string, cond: string) =>
  `triage:${role}:${rule}:${cond}`
export const scheduleGroup = (role: string, rule: string, workspace: string) =>
  `task:${role}:${rule}:${workspace}`
export const reviewGroup = (role: string, rule: string, task: string, submission: string) =>
  `review:${role}:${rule}:${task}:${submission}`

/** 每日上限键：按规则标识与本地日期算（规则改了条件也共用当天的额度）。 */
export const dailyLimitKey = (role: string, rule: string, day: string) => `${role}:${rule}:${day}`

/** 规则开的任务所在分组（数据规则需要数据源快照，审查需要原任务与提交编号）。 */
export function groupOf(
  role: string,
  rule: Pick<AutomationRule, 'id' | 'when' | 'if'>,
  ctx: { source?: SourceSnapshot; review?: { task: string; submission_id: string } },
): string {
  switch (rule.when.on) {
    case 'data':
      if (!ctx.source) throw new Error('数据规则的分组要数据源快照')
      return triageGroup(role, rule.id, conditionDigest(rule, ctx.source))
    case 'schedule':
      return scheduleGroup(role, rule.id, rule.when.workspace)
    case 'delivered':
      if (!ctx.review) throw new Error('审查规则的分组要原任务与提交编号')
      return reviewGroup(role, rule.id, ctx.review.task, ctx.review.submission_id)
  }
}
