import { DATA_CHECKS, type WindowSample } from '../automation/checks.ts'
import { REPORT_GAPS_MAX } from '../ledger/observation-events.ts'
import type { OutcomeFixed, OutcomeTallied } from '../ledger/outcome-events.ts'
import { type SampleWriterKind, TRIGGERING_WRITERS } from '../sources/samples.ts'
import { PROBE_INTERVALS } from '../sources/schema.ts'
import { INTERRUPT_FACTOR } from '../sources/status.ts'
import type { SourceRead } from './fixability.ts'
import type { MeasureRead, MeasureRow } from './rows.ts'

/**
 * 一天怎么算（add-decision-outcomes design D2、D4）：纯函数。日界、计划触发次数、收到日都由调用方（第 5 节）
 * 按中枢时区算好传进来；这里不读时钟、不读文件、不依赖机器时区。
 *
 * 顺序：先过滤（写入者、手动、对象），再按收到日去重，最后分类算数。计数、坏数、没测成与口径检查只看这一天；
 * 放宽的范围只用来找空档的端点。
 */

/** 每天不完整的原因，按这个顺序判（D4）。 */
export const DAY_REASONS = [
  'timezone_changed',
  'source_missing',
  'source_changed',
  'not_covered',
  'no_samples',
  'gap',
] as const
export type DayReason = (typeof DAY_REASONS)[number]

/** 每天最多存几段空档（只用于显示）：与日报同一上限。 */
export const MEASURE_GAPS_MAX = REPORT_GAPS_MAX
/** 探测类的空档还要求其间计划触发不少于几次（夏令时那晚不误报）。 */
export const GAP_MIN_PLANNED_RUNS = 3
/** 探测读取前不知道两端的间隔：按允许的最大探测间隔放宽。 */
export const PROBE_WIDEN_MINUTES = Math.max(...PROBE_INTERVALS)

export type SampleClass = 'ok' | 'bad' | 'unknown' | 'excluded'

/** 推送类算数的写入者：能触发规则的写入者去掉读取器（角色写的不算）。 */
export const PUSH_MEASURE_WRITERS: readonly SampleWriterKind[] = TRIGGERING_WRITERS.filter(
  (w) => w !== 'hub',
)

/** 过滤：探测只要计划探测，推送只要接入密钥与本人，写了对象只看这个对象。 */
function admitted(fixed: OutcomeFixed, row: MeasureRow): boolean {
  if (fixed.collect.kind === 'probe') return row.writer === 'hub' && !row.manual
  if (!PUSH_MEASURE_WRITERS.includes(row.writer)) return false
  return fixed.measure.subject === undefined || row.subject === fixed.measure.subject
}

/** 越线比较：用行里已经按度量字段取出的数，按 `value` 走自动化规则的同一张比较表。 */
function crosses(n: number, t: NonNullable<OutcomeFixed['measure']['threshold']>): boolean {
  const sample = { value: n, fields: null } as Pick<WindowSample, 'value' | 'fields'>
  return DATA_CHECKS.threshold.crosses(sample as WindowSample, {
    check: 'threshold',
    field: 'value',
    op: t.op,
    value: t.value,
    n: 1,
  })
}

/**
 * 一条采样算不算、算不算坏（D2）。`unknown` 一律不算数（带数值也不算）；`fail_rate` 只看 ok/fail；
 * `over_threshold` 要有取到的数。去重不在这里，由 `tallyDay` 在过滤之后、分类之前做。
 */
export function classifySample(fixed: OutcomeFixed, row: MeasureRow): SampleClass {
  if (!admitted(fixed, row)) return 'excluded'
  if (row.status === 'unknown') return 'unknown'
  const m = fixed.measure
  if (m.metric === 'fail_rate') {
    if (row.status === 'ok') return 'ok'
    if (row.status === 'fail') return 'bad'
    return 'excluded'
  }
  if (row.number === null || m.threshold === undefined) return 'excluded'
  return crosses(row.number, m.threshold) ? 'bad' : 'ok'
}

/** 放宽用的间隔（毫秒）：推送取定下时的间隔，探测取允许的最大探测间隔。 */
export const measureWidenMs = (fixed: OutcomeFixed): number =>
  (fixed.collect.kind === 'push' ? fixed.collect.every_minutes : PROBE_WIDEN_MINUTES) * 60_000

/**
 * 读取与找端点的范围：向两边各放宽 2.5 倍间隔，后端不超过此刻（D4）。
 * 推送类读库时左界还要向前取整到所在当地日的零点（调用方做），以便按整日去重。
 */
export function widenRange(
  dayStart: number,
  dayEnd: number,
  intervalMs: number,
  now: number,
): { from: number; to: number } {
  const pad = INTERRUPT_FACTOR * intervalMs
  return { from: dayStart - pad, to: Math.min(dayEnd + pad, now) }
}

export interface DayInput {
  fixed: OutcomeFixed
  date: string
  /** 这一天当地 0 点与次日当地 0 点（毫秒）。 */
  dayStart: number
  dayEnd: number
  now: number
  /** 统计时中枢的时区名。 */
  timezone: string
  source: SourceRead
  /** 按 `widenRange` 的范围取（推送类左界取整到当地日零点）。 */
  read: MeasureRead
  /** 某个间隔的计划探测在 [from, to) 里触发几次（日报的 `plannedRuns`）。 */
  runsBetween: (everyMinutes: number, from: number, to: number) => number
  /** 收到时间所在的当地日期：放宽范围可能跨几个当地日，按收到日去重。 */
  localDate: (receivedAt: number) => string
}

export interface DayTally {
  complete: boolean
  reasons: DayReason[]
  counted: number
  bad: number
  unknown: number
  /** 最多 5 段（最长的 5 段，按时间排）。 */
  gaps: { from: number; to: number }[]
}

const byTime = (a: MeasureRow, b: MeasureRow) => a.received_at - b.received_at || a.row - b.row

/** 过滤之后去重：推送方明确给了观测时间的，同一收到日内（对象，观测时间）只留行号最小的。探测不去重。 */
function dedupe(fixed: OutcomeFixed, rows: MeasureRow[], localDate: (t: number) => string) {
  if (fixed.collect.kind === 'probe') return rows.slice().sort(byTime)
  const seen = new Set<string>()
  const kept: MeasureRow[] = []
  for (const r of rows.slice().sort((a, b) => a.row - b.row)) {
    if (r.observed_at !== null) {
      const key = JSON.stringify([localDate(r.received_at), r.subject, r.observed_at])
      if (seen.has(key)) continue
      seen.add(key)
    }
    kept.push(r)
  }
  return kept.sort(byTime)
}

function sourceChanged(input: DayInput, day: readonly MeasureRow[]): boolean {
  const { fixed, source } = input
  const probe = fixed.collect.kind === 'probe'
  if (source.kind === 'ok' && (source.source.probe !== undefined) !== probe) return true
  for (const r of day) {
    if ((r.writer === 'hub') !== probe) return true
    if (
      fixed.collect.kind === 'probe' &&
      r.writer === 'hub' &&
      r.criteria !== fixed.collect.criteria
    ) {
      return true
    }
  }
  return false
}

function sourceMissing(input: DayInput): boolean {
  const { fixed, source } = input
  if (source.kind !== 'ok') return true
  const s = source.source
  return (
    s.id !== fixed.source.id ||
    s.workspace !== fixed.source.workspace ||
    s.origin !== fixed.source.origin
  )
}

/** 一天的计数与是否完整（D4）。 */
export function tallyDay(input: DayInput): DayTally {
  const { fixed, dayStart, dayEnd, read } = input
  const empty = { counted: 0, bad: 0, unknown: 0, gaps: [] }
  if (input.timezone !== fixed.timezone) {
    return { complete: false, reasons: ['timezone_changed'], ...empty }
  }

  const inDay = (r: MeasureRow) => r.received_at >= dayStart && r.received_at < dayEnd
  const rawDay = read.rows.filter(inDay)
  const kept = dedupe(
    fixed,
    read.rows.filter((r) => admitted(fixed, r)),
    input.localDate,
  )

  let counted = 0
  let bad = 0
  let unknown = 0
  for (const r of kept) {
    if (!inDay(r)) continue
    const c = classifySample(fixed, r)
    if (c === 'ok') counted++
    else if (c === 'bad') {
      counted++
      bad++
    } else if (c === 'unknown') unknown++
  }

  const gaps = findGaps(input, kept)
  const reasons: DayReason[] = []
  if (sourceMissing(input)) reasons.push('source_missing')
  if (sourceChanged(input, rawDay)) reasons.push('source_changed')
  if (read.covered_after >= dayStart) reasons.push('not_covered')
  if (counted === 0) reasons.push('no_samples')
  if (gaps.length > 0) reasons.push('gap')

  const shown = gaps
    .slice()
    .sort((x, y) => y.to - y.from - (x.to - x.from) || x.from - y.from)
    .slice(0, MEASURE_GAPS_MAX)
    .sort((x, y) => x.from - y.from)
  return { complete: reasons.length === 0, reasons, counted, bad, unknown, gaps: shown }
}

/**
 * 空档（D4）：算数的采样按收到时间排，相邻两条（含两端）超过 2.5 倍间隔就是没有有效数据；探测类同时要求其间
 * 计划触发不少于 3 次。间隔：探测取两端采样记的间隔里较长的（只有一端用这一端），推送取定下时的间隔。
 * 放宽范围里没有更早的算数采样时，起点取放宽范围起点与覆盖起点中较晚的；没有更晚的，终点取放宽范围终点。
 * 探测类一条算数的采样都没有时不猜间隔，只记 `no_samples`。只记与这一天有正长度交集、且下一次应到时间早于日末的部分。
 */
function findGaps(input: DayInput, kept: readonly MeasureRow[]): { from: number; to: number }[] {
  const { fixed, dayStart, dayEnd, read } = input
  const probe = fixed.collect.kind === 'probe'
  const range = widenRange(dayStart, dayEnd, measureWidenMs(fixed), input.now)
  // 覆盖起点所在那天的首条可能已被删，那天显式给了观测时间的推送可能只是重试，不能用来证明有数据。
  const coveredDay = input.localDate(read.covered_after)
  const points = kept.filter((r) => {
    if (r.received_at < range.from || r.received_at >= range.to) return false
    const c = classifySample(fixed, r)
    if (c !== 'ok' && c !== 'bad') return false
    return probe || r.observed_at === null || input.localDate(r.received_at) !== coveredDay
  })
  if (probe && points.length === 0) return []

  const pushEvery = fixed.collect.kind === 'push' ? fixed.collect.every_minutes : null
  const everyOf = (...rows: MeasureRow[]): number | null => {
    if (pushEvery !== null) return pushEvery
    const known = rows.map((r) => r.every_minutes).filter((n): n is number => n !== null && n > 0)
    return known.length > 0 ? Math.max(...known) : null
  }
  const exceeds = (a: number, b: number, every: number | null) =>
    every !== null &&
    // 先看未裁剪的左端。下一次应在次日零点或更晚才到，不算今天缺数据。
    a + every * 60_000 < dayEnd &&
    b - a > INTERRUPT_FACTOR * every * 60_000 &&
    (!probe || input.runsBetween(every, a, b) >= GAP_MIN_PLANNED_RUNS)

  const out: { from: number; to: number }[] = []
  const push = (a: number, b: number) => {
    const from = Math.max(a, dayStart)
    const to = Math.min(b, dayEnd)
    if (to > from) out.push({ from, to })
  }
  const start = Math.max(range.from, read.covered_after)
  const first = points[0]
  const last = points.at(-1)
  if (!first || !last) {
    if (exceeds(start, range.to, pushEvery)) push(start, range.to)
    return out
  }
  if (start < first.received_at && exceeds(start, first.received_at, everyOf(first))) {
    push(start, first.received_at)
  }
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1] as MeasureRow
    const b = points[i] as MeasureRow
    if (exceeds(a.received_at, b.received_at, everyOf(a, b))) push(a.received_at, b.received_at)
  }
  if (exceeds(last.received_at, range.to, everyOf(last))) push(last.received_at, range.to)
  return out
}

/** 一天的计数 → `outcome.tallied` 载荷（空档换成 ISO 时间）。 */
export const talliedOf = (record: string, date: string, t: DayTally): OutcomeTallied => ({
  record,
  date,
  complete: t.complete,
  reasons: [...t.reasons],
  counted: t.counted,
  bad: t.bad,
  unknown: t.unknown,
  gaps: t.gaps.map((g) => ({
    from: new Date(g.from).toISOString(),
    to: new Date(g.to).toISOString(),
  })),
})
