import { describe, expect, test } from 'bun:test'
import { outcomeFixedPayload } from '../src/ledger/outcome-events.ts'
import {
  type DecisionWithMeasure,
  type FixContext,
  fixability,
  measureDigest,
  measureSourceProblem,
  type SourceRead,
  UNFIXABLE_REASONS,
} from '../src/outcomes/index.ts'
import { type DataSource, probeCriteriaDigest } from '../src/sources/schema.ts'
import { COMMIT, FAIL_RATE } from './fixtures/outcome-events.ts'

/** 能不能定下（1.2、design D3）与数据源检查（D1）。 */

const PROBE: DataSource = {
  id: 'demo-site',
  name: '演示网站',
  workspace: 'ws/demo',
  origin: 'internal',
  retention_days: 7,
  max_samples: 10_000,
  writers: [],
  probe: { url: 'https://example.com/', every_minutes: 5 },
}
const PUSH: DataSource = {
  id: 'demo-site',
  name: '演示推送',
  workspace: 'ws/demo',
  origin: 'internal',
  retention_days: 7,
  max_samples: 10_000,
  writers: ['feeder'],
  expect_every_minutes: 60,
}
const DECISION: DecisionWithMeasure = {
  id: 'internal/decisions/faster-home',
  workspace: 'ws/demo',
  title: '首页加缓存',
  commit: COMMIT,
  measure: FAIL_RATE,
  judge_on: '2026-12-23',
  sources: ['用户确认（2026-12-20）', 'task:t-20261220-080000-abc123', 'task:不是编号'],
}
const CTX: FixContext = {
  today: '2026-12-21',
  nextBatchDate: '2026-12-22',
  timezone: 'Asia/Shanghai',
  pendingTotal: 0,
  decisionHasPending: false,
  judgedDigests: new Set(),
  maxPlannedRuns: 288,
}
const ok = (source: DataSource): SourceRead => ({ kind: 'ok', source })
const run = (
  d: Partial<DecisionWithMeasure> = {},
  s: SourceRead = ok(PROBE),
  c: Partial<FixContext> = {},
) => fixability({ ...DECISION, ...d }, s, { ...CTX, ...c })
const reasonOf = (r: ReturnType<typeof run>) => (r.kind === 'unfixable' ? r.reason : r.kind)

describe('数据源检查（写入时与定下时共用）', () => {
  test('同项目内部 → 没问题；不存在 → null（由调用方决定）；别的项目、外部 → 原因码', () => {
    expect(measureSourceProblem('ws/demo', PROBE)).toBeNull()
    expect(measureSourceProblem('ws/demo', null)).toBeNull()
    expect(measureSourceProblem('ws/other', PROBE)).toBe('source_other_workspace')
    expect(measureSourceProblem('ws/demo', { ...PUSH, origin: 'external' })).toBe('source_external')
  })
})

describe('能定下', () => {
  test('探测：定下的内容齐全、合模式；任务只取合法编号', () => {
    const r = run()
    expect(r.kind).toBe('fix')
    if (r.kind !== 'fix') return
    expect(r.fixed).toEqual({
      workspace: 'ws/demo',
      decision: DECISION.id,
      title: DECISION.title,
      commit: COMMIT,
      measure: FAIL_RATE,
      judge_on: '2026-12-23',
      digest: measureDigest(FAIL_RATE, '2026-12-23'),
      first_day: '2026-12-22',
      last_day: '2026-12-22',
      fixed_on: '2026-12-21',
      timezone: 'Asia/Shanghai',
      source: { id: 'demo-site', workspace: 'ws/demo', origin: 'internal' },
      collect: {
        kind: 'probe',
        criteria: probeCriteriaDigest(PROBE.probe as NonNullable<DataSource['probe']>),
      },
      tasks: ['t-20261220-080000-abc123'],
    })
    expect(outcomeFixedPayload.safeParse({ record: 'oc-0123456789ab', ...r.fixed }).success).toBe(
      true,
    )
  })

  test('推送：记定下时的间隔；每天推一次（1440）可以定', () => {
    const r = run({}, ok({ ...PUSH, expect_every_minutes: 1440 }), { maxPlannedRuns: null })
    expect(r.kind === 'fix' && r.fixed.collect).toEqual({ kind: 'push', every_minutes: 1440 })
  })

  test('任务引用超过 20 个：只留前 20 个并记没列全；正好 20 个不记', () => {
    const tasks = (n: number) =>
      Array.from({ length: n }, (_, i) => `task:t-20261220-080000-a${String(i).padStart(5, '0')}`)
    const r21 = run({ sources: tasks(21) })
    expect(r21.kind === 'fix' && r21.fixed.tasks.length).toBe(20)
    expect(r21.kind === 'fix' && r21.fixed.tasks_truncated).toBe(true)
    const r20 = run({ sources: tasks(20) })
    expect(r20.kind === 'fix' && 'tasks_truncated' in r20.fixed).toBe(false)
  })
})

describe('跳过', () => {
  test('已有在测的一份 → skip', () => {
    expect(run({}, ok(PROBE), { decisionHasPending: true })).toEqual({ kind: 'skip' })
  })
  test('同一写法有过到期判定 → skip；别的写法判过（如只截断过的不在集合里）不挡', () => {
    const digest = measureDigest(FAIL_RATE, '2026-12-23')
    expect(run({}, ok(PROBE), { judgedDigests: new Set([digest]) })).toEqual({ kind: 'skip' })
    expect(
      run({}, ok(PROBE), { judgedDigests: new Set([measureDigest(FAIL_RATE, '2026-12-24')]) }).kind,
    ).toBe('fix')
  })
})

describe('不能定下：每个原因一个只触发它的样例', () => {
  const cases: [string, () => ReturnType<typeof run>][] = [
    ['source_missing', () => run({}, { kind: 'missing' })],
    ['source_invalid', () => run({}, { kind: 'invalid' })],
    ['source_other_workspace', () => run({}, ok({ ...PROBE, workspace: 'ws/other' }))],
    [
      'source_external',
      () => run({}, ok({ ...PUSH, origin: 'external' }), { maxPlannedRuns: null }),
    ],
    [
      'no_interval',
      () => {
        const { expect_every_minutes: _gone, ...noInterval } = PUSH
        return run({}, ok(noInterval), { maxPlannedRuns: null })
      },
    ],
    ['field_unsupported', () => run({ measure: { ...FAIL_RATE, subject: 'home' } })],
    ['samples_unreachable', () => run({}, ok(PROBE), { maxPlannedRuns: 99 })],
    ['window_started', () => run({ judge_on: '2026-12-22' })],
    ['too_many', () => run({}, ok(PROBE), { pendingTotal: 20 })],
  ]
  test('覆盖全部九个原因', () => {
    expect(cases.map(([r]) => r).sort()).toEqual([...UNFIXABLE_REASONS].sort() as string[])
  })
  for (const [reason, make] of cases) {
    test(reason, () => expect(reasonOf(make()) as string).toBe(reason))
  }

  test('探测比较 fields.<键> 也是 field_unsupported；比较 value 可以', () => {
    const over = (field: string) => ({
      ...FAIL_RATE,
      metric: 'over_threshold' as const,
      threshold: { field, op: 'gt' as const, value: 800 },
    })
    expect(reasonOf(run({ measure: over('fields.latency') }))).toBe('field_unsupported')
    expect(reasonOf(run({ measure: over('value') }))).toBe('fix')
    // 推送可以写对象、比较 fields.<键>。
    expect(
      reasonOf(
        run({ measure: { ...over('fields.latency'), subject: 'home' } }, ok(PUSH), {
          maxPlannedRuns: null,
        }),
      ),
    ).toBe('fix')
  })

  test('计划次数等于最少次数可以定，少 1 不行，并带上最多次数；算不出按 0 次', () => {
    expect(reasonOf(run({}, ok(PROBE), { maxPlannedRuns: 100 }))).toBe('fix')
    expect(run({}, ok(PROBE), { maxPlannedRuns: 99 })).toEqual({
      kind: 'unfixable',
      reason: 'samples_unreachable',
      max_runs: 99,
    })
    expect(run({}, ok(PROBE), { maxPlannedRuns: null })).toEqual({
      kind: 'unfixable',
      reason: 'samples_unreachable',
      max_runs: 0,
    })
    // 每 15 分钟、观察 1 天最多 96 次，凑不够 100 次。
    expect(
      reasonOf(
        run({}, ok({ ...PROBE, probe: { url: 'https://example.com/', every_minutes: 15 } }), {
          maxPlannedRuns: 96,
        }),
      ),
    ).toBe('samples_unreachable')
  })

  test('观察期第一天等于今天 → window_started，最早判定日按下一批日期算（21 日这批、下一批 22 日 → 24 日）；晚一天可以定', () => {
    expect(run({ judge_on: '2026-12-22' })).toEqual({
      kind: 'unfixable',
      reason: 'window_started',
      earliest_judge_on: '2026-12-24',
    })
    expect(reasonOf(run({ judge_on: '2026-12-21' }))).toBe('window_started')
    expect(reasonOf(run({ judge_on: '2026-12-23' }))).toBe('fix')
    // 改到推荐的日期后，下一批（22 日）能定下。
    expect(
      reasonOf(
        run({ judge_on: '2026-12-24' }, ok(PROBE), {
          today: '2026-12-22',
          nextBatchDate: '2026-12-23',
        }),
      ),
    ).toBe('fix')
    expect(
      reasonOf(
        run({ judge_on: '2026-12-23' }, ok(PROBE), {
          today: '2026-12-22',
          nextBatchDate: '2026-12-23',
        }),
      ),
    ).toBe('window_started')
  })

  test('在测上限：已有 19 项时第 20 项可定，已有 20 项时第 21 项 too_many', () => {
    expect(reasonOf(run({}, ok(PROBE), { pendingTotal: 19 }))).toBe('fix')
    expect(reasonOf(run({}, ok(PROBE), { pendingTotal: 20 }))).toBe('too_many')
  })
})
