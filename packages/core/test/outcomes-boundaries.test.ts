import { expect, test } from 'bun:test'
import { outcomeFixedPayload, outcomeTalliedPayload } from '../src/ledger/outcome-events.ts'
import {
  checkJudgement,
  dayReasonWords,
  earliestJudgeOn,
  fixability,
  judgeOutcome,
  measureSchema,
  observeWindow,
  outcomeView,
  tallyDay,
  unfixableWords,
} from '../src/outcomes/index.ts'
import { MAX_SAMPLES_MAX } from '../src/sources/schema.ts'

const source = {
  id: 'rain',
  workspace: 'ws/rain',
  origin: 'internal' as const,
  name: '降雨',
  writers: [],
  retention_days: 10,
  max_samples: 10000,
  probe: { url: 'https://example.org/', every_minutes: 5 as const },
}
const decision = {
  id: 'internal/decisions/rain',
  title: '降雨',
  workspace: source.workspace,
  commit: 'e'.repeat(40),
  measure: {
    metric: 'fail_rate' as const,
    source: 'rain',
    target: 2,
    baseline: 5,
    observe_days: 1,
    min_samples: 1,
  },
  judge_on: '2027-01-01',
  sources: [],
}
const ctx = {
  today: '2026-12-30',
  nextBatchDate: '2026-12-31',
  timezone: 'UTC',
  pendingTotal: 0,
  decisionHasPending: false,
  judgedDigests: new Set<string>(),
  maxPlannedRuns: 288,
}
const result = fixability(decision, { kind: 'ok', source }, ctx)
if (result.kind !== 'fix') throw Error('合法决策应能定下')
const fixed = outcomeFixedPayload.parse({ ...result.fixed, record: 'oc-abcdef123456' })

test('次日才少了第一条，不扣掉前一天。当天还少一条时仍然算空档', () => {
  const start = Date.parse('2026-12-31T00:00Z')
  const end = start + 86400000
  const step = 300000
  const rows = Array.from({ length: 289 }, (_, row) => ({
    row: row + 1,
    received_at: start + (row - 1) * step,
    observed_at: null,
    writer: 'hub' as const,
    manual: false,
    subject: null,
    status: 'ok' as const,
    value: 1,
    number: null,
    every_minutes: 5,
    criteria: fixed.collect.kind === 'probe' ? fixed.collect.criteria : null,
  }))
  const run = () =>
    tallyDay({
      fixed,
      date: fixed.first_day,
      dayStart: start,
      dayEnd: end,
      now: end + 7200000,
      timezone: 'UTC',
      source: { kind: 'ok', source },
      read: { rows, covered_after: start - 86400000 },
      localDate: (t) => new Date(t).toISOString().slice(0, 10),
      runsBetween: (_, a, b) => Math.ceil(b / step) - Math.ceil(a / step),
    })
  expect(run()).toMatchObject({ counted: 288, complete: true, gaps: [] })
  rows.pop()
  expect(run()).toMatchObject({
    counted: 287,
    complete: false,
    gaps: [{ from: end - 2 * step, to: end }],
  })
})

test('可先写不存在的数据源，但名称必须能登记，定下时只认同一个数据源', () => {
  expect(measureSchema.safeParse({ ...decision.measure, source: 'show' }).success).toBe(false)
  expect(measureSchema.safeParse({ ...decision.measure, source: 'future-feed' }).success).toBe(true)
  expect(fixability(decision, { kind: 'ok', source: { ...source, id: 'other' } }, ctx)).toEqual({
    kind: 'unfixable',
    reason: 'source_missing',
  })
  const missing = fixability(decision, { kind: 'ok', source }, { ...ctx, maxPlannedRuns: null })
  if (missing.kind !== 'unfixable') throw Error('不能把未知次数当成够用')
  expect(unfixableWords(missing, { measure: decision.measure, everyMinutes: 5 })).toContain(
    '无法确定',
  )
})

test('不能把零条记作完整，也不能让没测成或时区变化挤进算数的条数', () => {
  const base = {
    record: fixed.record,
    date: fixed.first_day,
    complete: true,
    reasons: [],
    gaps: [],
    counted: 0,
    bad: 0,
    unknown: 1,
  }
  const accepts = (more: object) => outcomeTalliedPayload.safeParse({ ...base, ...more }).success
  expect(dayReasonWords('no_samples')).toContain('没有可用于判定的数据')
  expect(accepts({})).toBe(false)
  expect(accepts({ complete: false, reasons: ['no_samples'] })).toBe(true)
  expect(accepts({ complete: false, reasons: ['no_samples'], counted: 1 })).toBe(false)
  expect(accepts({ complete: false, reasons: ['timezone_changed'] })).toBe(false)
  expect(accepts({ counted: MAX_SAMPLES_MAX })).toBe(false)
  expect(accepts({ counted: 9007199254740349, bad: 180143985094807, unknown: 0 })).toBe(false)
})

test('满九十天的最大计数也能分清恰好达标与多坏一条', () => {
  const judge_on = '2027-03-02'
  const window = observeWindow(judge_on, 90)
  expect([window.first, window.last, earliestJudgeOn('2026-12-01', 90)]).toEqual([
    '2026-12-02',
    '2027-03-01',
    judge_on,
  ])
  const f = fixability(
    { ...decision, measure: { ...decision.measure, observe_days: 90 }, judge_on },
    { kind: 'ok', source },
    { ...ctx, today: '2026-12-01' },
  )
  if (f.kind !== 'fix') throw Error('跨年观察期应能定下')
  const full = { ...f.fixed, record: fixed.record }
  const tallies = window.dates.map((date) =>
    outcomeTalliedPayload.parse({
      record: full.record,
      date,
      complete: true,
      reasons: [],
      gaps: [],
      counted: MAX_SAMPLES_MAX,
      bad: MAX_SAMPLES_MAX / 50,
      unknown: 0,
    }),
  )
  const judged = { ...judgeOutcome(full, tallies, judge_on), record: full.record }
  expect(judged.verdict).toBe('met')
  expect(outcomeView(full, tallies, judged).ratio_bp).toBe(200)
  const last = tallies.at(-1)
  if (!last) throw Error('观察期为空')
  last.bad++
  expect(checkJudgement(full, tallies, judged)).toBe(false)
  expect(judgeOutcome(full, tallies, judge_on).verdict).toBe('missed')
  expect(outcomeView(full, tallies, null).ratio_bp).toBe(201)
})
