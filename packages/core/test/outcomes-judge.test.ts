import { describe, expect, test } from 'bun:test'
import type { OutcomeJudged, OutcomeTallied } from '../src/ledger/outcome-events.ts'
import { outcomeJudgedPayload } from '../src/ledger/outcome-events.ts'
import {
  type CurrentDecision,
  checkJudgement,
  cutOutcome,
  cutReason,
  judgeOutcome,
  measureDigest,
  outcomeView,
} from '../src/outcomes/index.ts'
import { FAIL_RATE, fixedOf, tallied } from './fixtures/outcome-events.ts'

/** 到期判定、截断、推出的数（1.4、design D6）。 */

const ONE = fixedOf() // 目标 2、至少 100、观察 1 天（12-22），判定日 12-23
const THREE = fixedOf({ measure: { ...FAIL_RATE, observe_days: 3 }, judge_on: '2026-12-25' })
const day = (date: string, o: Partial<OutcomeTallied> = {}) => tallied({ date, ...o })

describe('到期判定', () => {
  test('目标 2、至少 100：100/1 达标，100/2 达标（含等于），100/3 未达标，20/0 证据不足', () => {
    const v = (counted: number, bad: number) =>
      judgeOutcome(ONE, [day('2026-12-22', { counted, bad })], '2026-12-23')
    expect(v(100, 1)).toEqual({ verdict: 'met', judged_on: '2026-12-23' })
    expect(v(100, 2)).toEqual({ verdict: 'met', judged_on: '2026-12-23' })
    expect(v(100, 3)).toEqual({ verdict: 'missed', judged_on: '2026-12-23' })
    expect(v(20, 0)).toEqual({
      verdict: 'insufficient',
      missing: { days: [], samples: { have: 20, need: 100 } },
      judged_on: '2026-12-23',
    })
    expect(v(99, 0).verdict).toBe('insufficient')
    expect(v(100, 0).verdict).toBe('met')
  })

  test('小数目标 0.29：10000 条坏 29 达标，坏 30 未达标', () => {
    const f = fixedOf({ measure: { ...FAIL_RATE, target: 0.29, min_samples: 10_000 } })
    const v = (bad: number) =>
      judgeOutcome(f, [day('2026-12-22', { counted: 10_000, bad })], '2026-12-23').verdict
    expect(v(29)).toBe('met')
    expect(v(30)).toBe('missed')
  })

  test('观察 3 天，其中一天不完整 → 证据不足，只列那一天；没记的写 not_tallied', () => {
    const r = judgeOutcome(
      THREE,
      [
        day('2026-12-22'),
        day('2026-12-23', {
          complete: false,
          reasons: ['gap'],
          gaps: [{ from: '2026-12-23T06:00:00.000Z', to: '2026-12-23T08:00:00.000Z' }],
        }),
        day('2026-12-24'),
      ],
      '2026-12-25',
    )
    expect(r).toEqual({
      verdict: 'insufficient',
      missing: { days: [{ date: '2026-12-23', reasons: ['gap'] }] },
      judged_on: '2026-12-25',
    })
    const notTallied = judgeOutcome(THREE, [day('2026-12-22'), day('2026-12-24')], '2026-12-25')
    expect(notTallied.missing?.days).toEqual([{ date: '2026-12-23', reasons: ['not_tallied'] }])
  })

  test('缺天与条数不够同时列；别的度量、观察期外的计数不算', () => {
    const r = judgeOutcome(
      THREE,
      [
        day('2026-12-22', { counted: 30 }),
        day('2026-12-23', { complete: false, reasons: ['no_samples'], counted: 0, bad: 0 }),
        day('2026-12-24', { counted: 30 }),
        day('2026-12-25', { counted: 500 }),
        day('2026-12-24', { record: 'oc-ffffffffffff', counted: 500 }),
      ],
      '2026-12-26',
    )
    expect(r).toEqual({
      verdict: 'insufficient',
      missing: {
        days: [{ date: '2026-12-23', reasons: ['no_samples'] }],
        samples: { have: 60, need: 100 },
      },
      judged_on: '2026-12-26',
    })
  })

  test('合计 99 条 → 证据不足；三天合计 100 才判', () => {
    const t = [
      day('2026-12-22', { counted: 33, bad: 0 }),
      day('2026-12-23', { counted: 33, bad: 0 }),
      day('2026-12-24', { counted: 33, bad: 0 }),
    ]
    expect(judgeOutcome(THREE, t, '2026-12-25').missing?.samples).toEqual({ have: 99, need: 100 })
    t[2] = day('2026-12-24', { counted: 34, bad: 2 })
    expect(judgeOutcome(THREE, t, '2026-12-25').verdict).toBe('met')
  })

  test('判出的载荷都合模式', () => {
    for (const j of [
      judgeOutcome(ONE, [day('2026-12-22')], '2026-12-23'),
      judgeOutcome(ONE, [], '2026-12-26'),
      cutOutcome(ONE, '2026-12-22', 'measure_changed'),
    ]) {
      expect(outcomeJudgedPayload.safeParse({ record: ONE.record, ...j }).success).toBe(true)
    }
  })
})

describe('截断与核对', () => {
  test('截断：证据不足，带原因，不附缺项', () => {
    expect(cutOutcome(ONE, '2026-12-22', 'decision_withdrawn')).toEqual({
      verdict: 'insufficient',
      cut: 'decision_withdrawn',
      judged_on: '2026-12-22',
    })
  })

  const tallies = [day('2026-12-22', { counted: 100, bad: 3 })]
  const judged = (o: Partial<OutcomeJudged> = {}): OutcomeJudged => ({
    record: ONE.record,
    ...judgeOutcome(ONE, tallies, '2026-12-23'),
    ...o,
  })

  test('原样通过；改了结论、缺什么、编号都不一致', () => {
    expect(judged().verdict).toBe('missed')
    expect(checkJudgement(ONE, tallies, judged())).toBe(true)
    expect(checkJudgement(ONE, tallies, judged({ verdict: 'met' }))).toBe(false)
    expect(checkJudgement(ONE, tallies, judged({ record: 'oc-ffffffffffff' }))).toBe(false)
    const short = [day('2026-12-22', { counted: 20, bad: 0 })]
    const right: OutcomeJudged = { record: ONE.record, ...judgeOutcome(ONE, short, '2026-12-23') }
    expect(checkJudgement(ONE, short, right)).toBe(true)
    expect(
      checkJudgement(ONE, short, {
        ...right,
        missing: { days: [], samples: { have: 19, need: 100 } },
      }),
    ).toBe(false)
    expect(
      checkJudgement(ONE, short, {
        ...right,
        missing: {
          days: [{ date: '2026-12-22', reasons: ['gap'] }],
          samples: { have: 20, need: 100 },
        },
      }),
    ).toBe(false)
  })

  test('没有截断原因时判定日期不早于判定日：判定日当天可以，前一天不行', () => {
    expect(checkJudgement(ONE, tallies, judged({ judged_on: '2026-12-23' }))).toBe(true)
    expect(checkJudgement(ONE, tallies, judged({ judged_on: '2026-12-26' }))).toBe(true)
    expect(checkJudgement(ONE, tallies, judged({ judged_on: '2026-12-22' }))).toBe(false)
  })

  test('截断只认未到期：判定日前一天可以，判定日当天及以后不行；截断却达标也不行', () => {
    const cut = (on: string): OutcomeJudged => ({
      record: ONE.record,
      ...cutOutcome(ONE, on, 'measure_changed'),
    })
    expect(checkJudgement(ONE, tallies, cut('2026-12-22'))).toBe(true)
    expect(checkJudgement(ONE, tallies, cut('2026-12-23'))).toBe(false)
    expect(checkJudgement(ONE, tallies, cut('2026-12-24'))).toBe(false)
    expect(checkJudgement(ONE, tallies, { ...cut('2026-12-22'), verdict: 'met' })).toBe(false)
    expect(
      checkJudgement(ONE, tallies, {
        ...cut('2026-12-22'),
        missing: { days: [{ date: '2026-12-22', reasons: ['gap'] }] },
      }),
    ).toBe(false)
  })
})

describe('该不该截断（cutReason）', () => {
  const present = (
    o: Partial<Extract<CurrentDecision, { kind: 'present' }>> = {},
  ): CurrentDecision => ({
    kind: 'present',
    workspace: ONE.workspace,
    type: 'decision',
    status: 'approved',
    digest: ONE.digest,
    ...o,
  })
  test('读不到、格式不合法 → 不截断', () => {
    expect(cutReason(ONE, { kind: 'unreadable' })).toBeNull()
    expect(cutReason(ONE, { kind: 'invalid' })).toBeNull()
  })
  test('不在了、换了类型或项目 → decision_removed', () => {
    expect(cutReason(ONE, { kind: 'absent' })).toBe('decision_removed')
    expect(cutReason(ONE, present({ type: 'note' }))).toBe('decision_removed')
    expect(cutReason(ONE, present({ workspace: 'ws/other' }))).toBe('decision_removed')
  })
  test('不再 approved → decision_withdrawn', () => {
    expect(cutReason(ONE, present({ status: 'superseded' }))).toBe('decision_withdrawn')
    expect(cutReason(ONE, present({ status: 'proposed' }))).toBe('decision_withdrawn')
  })
  test('摘要不同、删了度量 → measure_changed；改判定日也算', () => {
    expect(
      cutReason(ONE, present({ digest: measureDigest({ ...FAIL_RATE, target: 5 }, ONE.judge_on) })),
    ).toBe('measure_changed')
    expect(cutReason(ONE, present({ digest: measureDigest(FAIL_RATE, '2026-12-24') }))).toBe(
      'measure_changed',
    )
    expect(cutReason(ONE, present({ digest: null }))).toBe('measure_changed')
  })
  test('只改正文、标题、sources 不截断（摘要只由度量与判定日算出）', () => {
    expect(cutReason(ONE, present())).toBeNull()
    expect(measureDigest(FAIL_RATE, ONE.judge_on)).toBe(ONE.digest)
  })
})

describe('推出的数（outcomeView）', () => {
  test('合计、比例（向上取整的万分数）、已记天数；零分母没有比例', () => {
    const v = outcomeView(
      THREE,
      [
        day('2026-12-22', { counted: 149, bad: 3, unknown: 2 }),
        day('2026-12-23', { counted: 0, bad: 0, complete: false, reasons: ['no_samples'] }),
      ],
      null,
    )
    expect(v).toEqual({
      counted: 149,
      bad: 3,
      unknown: 2,
      ratio_bp: 202,
      late: false,
      days_recorded: 2,
    })
    expect(outcomeView(THREE, [], null).ratio_bp).toBeNull()
    expect(outcomeView(ONE, [day('2026-12-22', { counted: 150, bad: 3 })], null).ratio_bp).toBe(200)
    expect(outcomeView(ONE, [day('2026-12-22', { counted: 100, bad: 3 })], null).ratio_bp).toBe(300)
  })
  test('补判：到期判定的日期晚于判定日才算；截断不算', () => {
    const t = [day('2026-12-22')]
    const j = (judged_on: string, cut?: 'measure_changed'): OutcomeJudged =>
      cut
        ? { record: ONE.record, ...cutOutcome(ONE, judged_on, cut) }
        : { record: ONE.record, ...judgeOutcome(ONE, t, judged_on) }
    expect(outcomeView(ONE, t, j('2026-12-23')).late).toBe(false)
    expect(outcomeView(ONE, t, j('2026-12-26')).late).toBe(true)
    expect(outcomeView(ONE, t, j('2026-12-22', 'measure_changed')).late).toBe(false)
  })
})
