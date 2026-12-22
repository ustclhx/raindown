import { describe, expect, test } from 'bun:test'
import { OUTCOME_EVENT_PAYLOADS } from '../src/ledger/outcome-events.ts'
import {
  INVALID_OUTCOME_PAYLOADS,
  RAW_MARK,
  VALID_OUTCOME_PAYLOADS,
} from './fixtures/outcome-events.ts'

/** 成效三种事件的载荷模式（1.6）：合法夹具都过，越界、矛盾、注入采样原文都拒绝。 */
describe('成效事件载荷', () => {
  test('每种事件都有合法夹具，全部通过', () => {
    const types = new Set(VALID_OUTCOME_PAYLOADS.map((f) => f.type))
    expect([...types].sort() as string[]).toEqual(Object.keys(OUTCOME_EVENT_PAYLOADS).sort())
    const failed = VALID_OUTCOME_PAYLOADS.filter(
      (f) => !OUTCOME_EVENT_PAYLOADS[f.type].safeParse(f.payload).success,
    ).map((f) => `${f.type}:${f.name}`)
    expect(failed).toEqual([])
  })

  test('反例全部拒绝', () => {
    const passed = INVALID_OUTCOME_PAYLOADS.filter(
      (f) => OUTCOME_EVENT_PAYLOADS[f.type].safeParse(f.payload).success,
    ).map((f) => `${f.type}:${f.name}`)
    expect(passed).toEqual([])
  })

  test('三种事件都拒绝注入的 value、fields、text，说明里没有原文', () => {
    for (const type of Object.keys(
      OUTCOME_EVENT_PAYLOADS,
    ) as (keyof typeof OUTCOME_EVENT_PAYLOADS)[]) {
      const injected = INVALID_OUTCOME_PAYLOADS.filter(
        (f) => f.type === type && /带 (value|fields|text)$/.test(f.name),
      )
      expect(injected.length).toBe(3)
      for (const f of injected) {
        const r = OUTCOME_EVENT_PAYLOADS[type].safeParse(f.payload)
        expect(r.success).toBe(false)
        const leaked =
          !r.success && JSON.stringify(r.error.issues.map((i) => i.message)).includes(RAW_MARK)
        expect(leaked).toBe(false)
      }
    }
  })

  test('判定载荷只有编号、结论、缺什么、截断原因、判定日期', () => {
    const shape = OUTCOME_EVENT_PAYLOADS['outcome.judged']
    // 比例、合计、补判、应有次数都能推出来，一律不进载荷。
    const base = { record: 'oc-0123456789ab', verdict: 'met', judged_on: '2026-12-23' }
    expect(shape.safeParse(base).success).toBe(true)
    for (const extra of ['ratio_bp', 'counted', 'bad', 'late', 'expected', 'days_recorded']) {
      expect(shape.safeParse({ ...base, [extra]: 1 }).success).toBe(false)
    }
  })

  test('正例允许定下时的配置：越线的数与判据摘要', () => {
    const push = VALID_OUTCOME_PAYLOADS.find((f) => f.name.startsWith('推送越线'))
    const probe = VALID_OUTCOME_PAYLOADS.find((f) => f.name === '探测失败比例')
    expect(
      (push?.payload as { measure: { threshold: { value: number } } } | undefined)?.measure
        .threshold.value,
    ).toBe(800)
    expect(
      (probe?.payload as { collect: { criteria: string } } | undefined)?.collect.criteria,
    ).toMatch(/^[0-9a-f]{64}$/)
  })
})
