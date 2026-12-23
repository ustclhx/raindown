import { expect, test } from 'bun:test'
import {
  measureDigest,
  outcomeFixedPayload,
  outcomeJudgedPayload,
  outcomeListOp,
  outcomeShowOp,
  outcomeTalliedPayload,
} from '@raindown/core'
import type { OutcomeRecord } from '../src/ledger/store.ts'
import { detailOf, kbOutcomeOf } from '../src/outcomes/present.ts'

const workspace = 'ws/north',
  decision = 'internal/bridge',
  record = 'oc-0a0b0c0d0e0f',
  date = '2026-11-09',
  judge_on = '2026-11-10'
const measure = {
  source: 'traffic',
  metric: 'fail_rate',
  baseline: 8,
  target: 2,
  observe_days: 1,
  min_samples: 100,
} as const
const digest = measureDigest(measure, judge_on)
const fixed = outcomeFixedPayload.parse({
  record,
  workspace,
  decision,
  title: '桥',
  commit: 'c'.repeat(40),
  measure,
  judge_on,
  digest,
  first_day: date,
  last_day: date,
  fixed_on: '2026-11-08',
  timezone: 'UTC',
  source: { id: measure.source, workspace, origin: 'internal' },
  collect: { kind: 'probe', criteria: 'e'.repeat(64) },
  tasks: [],
})
const pending: OutcomeRecord = {
  record,
  workspace,
  decision,
  state: 'pending',
  judge_on,
  digest,
  fixed,
  fixed_seq: 41,
  judged: null,
  judged_seq: null,
}

test('旧账本的时区在本机不可用，仍能看结论和缺失时段', () => {
  const t = outcomeTalliedPayload.parse({
    record,
    date,
    complete: false,
    reasons: ['gap'],
    counted: 100,
    bad: 2,
    unknown: 0,
    gaps: [{ from: `${date}T12:00:00.000Z`, to: `${date}T13:00:00.000Z` }],
  })
  const judged = outcomeJudgedPayload.parse({
    record,
    judged_on: judge_on,
    verdict: 'insufficient',
    missing: { days: [{ date, reasons: ['gap'] }] },
  })
  const row: OutcomeRecord = {
    ...pending,
    fixed: outcomeFixedPayload.parse({ ...fixed, timezone: 'Former/Zone' }),
    state: 'judged',
    judged,
    judged_seq: 44,
  }
  const detail = detailOf(row, [t])
  expect(detail.summary).toContain('证据不足')
  expect(detail.days[0]?.note).toContain('世界时')
  expect(detail.summary).toBe(kbOutcomeOf(row, [t]).sentence)
  const line = outcomeShowOp
    .human?.(detail)
    .split('\n')
    .find((s) => s.includes('数据不全'))
  expect(line?.match(/11 月 9 日/g)).toHaveLength(1)
})
test('在测的列表和详情都写明判定日，空筛选不声称所有项目都没有度量', () => {
  const detail = detailOf(pending, [])
  expect(outcomeListOp.human?.({ outcomes: [detail] })).toContain('11 月 10 日')
  expect(outcomeShowOp.human?.(detail)).toContain('观察中')
  expect(outcomeListOp.human?.({ outcomes: [] })).toContain('符合条件')
})
