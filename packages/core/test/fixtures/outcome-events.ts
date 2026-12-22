import type {
  OutcomeFixed,
  OutcomeJudged,
  OutcomeTallied,
} from '../../src/ledger/outcome-events.ts'
import type { Measure } from '../../src/outcomes/measure.ts'
import { measureDigest, observeWindow } from '../../src/outcomes/measure.ts'

/**
 * 成效三种事件的载荷夹具（add-decision-outcomes 1.6）。第 4 节并进事件表时直接复用：
 * - `VALID_OUTCOME_PAYLOADS`：每种事件每个分支一份合法载荷（可省的字段也写上）；
 * - `INVALID_OUTCOME_PAYLOADS`：每种字段越界、自相矛盾、注入采样原文各一份。
 * 编号、时间、摘要都是虚构的固定值。
 */

export const HEX64 = 'c'.repeat(64)
export const COMMIT = '0123456789abcdef0123456789abcdef01234567'
export const TASK = 't-20261221-080000-abc123'

export const FAIL_RATE: Measure = {
  metric: 'fail_rate',
  source: 'demo-site',
  baseline: 5,
  target: 2,
  observe_days: 1,
  min_samples: 100,
}

export const OVER_THRESHOLD: Measure = {
  metric: 'over_threshold',
  source: 'demo-feed',
  subject: 'home',
  threshold: { field: 'fields.latency', op: 'gt', value: 800 },
  baseline: 5,
  target: 2,
  observe_days: 3,
  min_samples: 100,
}

/** 一份合法的 `outcome.fixed`：按度量与判定日把摘要、观察期都算对。 */
export function fixedOf(
  o: {
    measure?: Measure
    judge_on?: string
    fixed_on?: string
    kind?: 'probe' | 'push'
    every_minutes?: number
    timezone?: string
    record?: string
    title?: string
  } = {},
): OutcomeFixed {
  const measure = o.measure ?? FAIL_RATE
  const judge_on = o.judge_on ?? '2026-12-23'
  const w = observeWindow(judge_on, measure.observe_days)
  const kind = o.kind ?? 'probe'
  return {
    record: o.record ?? 'oc-0123456789ab',
    workspace: 'ws/demo',
    decision: 'internal/decisions/faster-home',
    title: o.title ?? '首页加缓存',
    commit: COMMIT,
    measure,
    judge_on,
    digest: measureDigest(measure, judge_on),
    first_day: w.first,
    last_day: w.last,
    fixed_on: o.fixed_on ?? '2026-12-21',
    timezone: o.timezone ?? 'Asia/Shanghai',
    source: { id: measure.source, workspace: 'ws/demo', origin: 'internal' },
    collect:
      kind === 'probe'
        ? { kind: 'probe', criteria: HEX64 }
        : { kind: 'push', every_minutes: o.every_minutes ?? 60 },
    tasks: [TASK],
  }
}

export const tallied = (o: Partial<OutcomeTallied> = {}): OutcomeTallied => ({
  record: 'oc-0123456789ab',
  date: '2026-12-22',
  complete: true,
  reasons: [],
  counted: 100,
  bad: 1,
  unknown: 0,
  gaps: [],
  ...o,
})

const PUSH_FIXED = fixedOf({ measure: OVER_THRESHOLD, judge_on: '2026-12-25', kind: 'push' })

export const VALID_OUTCOME_PAYLOADS: {
  type: 'outcome.fixed' | 'outcome.tallied' | 'outcome.judged'
  name: string
  payload: unknown
}[] = [
  { type: 'outcome.fixed', name: '探测失败比例', payload: fixedOf() },
  {
    type: 'outcome.fixed',
    name: '推送越线比例，任务没列全',
    payload: {
      ...PUSH_FIXED,
      tasks: Array.from(
        { length: 20 },
        (_, i) => `t-20261221-080000-abc${String(i).padStart(3, '0')}`,
      ),
      tasks_truncated: true,
    },
  },
  { type: 'outcome.tallied', name: '完整的一天', payload: tallied() },
  {
    type: 'outcome.tallied',
    name: '有空档的一天',
    payload: tallied({
      complete: false,
      reasons: ['not_covered', 'gap'],
      gaps: [{ from: '2026-12-22T06:00:00.000Z', to: '2026-12-22T08:00:00.000Z' }],
    }),
  },
  {
    type: 'outcome.tallied',
    name: '时区变了',
    payload: tallied({ complete: false, reasons: ['timezone_changed'], counted: 0, bad: 0 }),
  },
  {
    type: 'outcome.judged',
    name: '达标',
    payload: { record: 'oc-0123456789ab', verdict: 'met', judged_on: '2026-12-23' },
  },
  {
    type: 'outcome.judged',
    name: '证据不足：缺天与条数不够',
    payload: {
      record: 'oc-0123456789ab',
      verdict: 'insufficient',
      missing: {
        days: [{ date: '2026-12-22', reasons: ['not_tallied'] }],
        samples: { have: 20, need: 100 },
      },
      judged_on: '2026-12-24',
    },
  },
  {
    type: 'outcome.judged',
    name: '截断',
    payload: {
      record: 'oc-0123456789ab',
      verdict: 'insufficient',
      cut: 'measure_changed',
      judged_on: '2026-12-22',
    },
  },
]

/** 采样原文的标记串：反例把它当 value、fields、text 塞进载荷。 */
export const RAW_MARK = ['raw', 'sample', 'marker', '7f3a'].join('-')

const fixedBase = fixedOf()
const talliedBase = tallied()
const judgedBase: OutcomeJudged = {
  record: 'oc-0123456789ab',
  verdict: 'met',
  judged_on: '2026-12-23',
}

export const INVALID_OUTCOME_PAYLOADS: {
  type: 'outcome.fixed' | 'outcome.tallied' | 'outcome.judged'
  name: string
  payload: unknown
}[] = [
  // 注入采样原文：三种事件都拒绝。
  ...(['value', 'fields', 'text'] as const).flatMap((k) => {
    const raw = k === 'fields' ? { note: RAW_MARK } : k === 'value' ? 812.5 : RAW_MARK
    return [
      {
        type: 'outcome.fixed' as const,
        name: `fixed 带 ${k}`,
        payload: { ...fixedBase, [k]: raw },
      },
      {
        type: 'outcome.tallied' as const,
        name: `tallied 带 ${k}`,
        payload: { ...talliedBase, [k]: raw },
      },
      {
        type: 'outcome.judged' as const,
        name: `judged 带 ${k}`,
        payload: { ...judgedBase, [k]: raw },
      },
    ]
  }),
  // outcome.fixed 每个字段越界
  { type: 'outcome.fixed', name: '编号格式', payload: { ...fixedBase, record: 'oc-XYZ' } },
  { type: 'outcome.fixed', name: '项目格式', payload: { ...fixedBase, workspace: 'demo' } },
  {
    type: 'outcome.fixed',
    name: '决策不是内部知识',
    payload: { ...fixedBase, decision: 'norms/x' },
  },
  { type: 'outcome.fixed', name: '标题超长', payload: { ...fixedBase, title: '字'.repeat(201) } },
  { type: 'outcome.fixed', name: '标题为空', payload: { ...fixedBase, title: '' } },
  { type: 'outcome.fixed', name: '提交号', payload: { ...fixedBase, commit: 'abc' } },
  {
    type: 'outcome.fixed',
    name: '度量不合法',
    payload: { ...fixedBase, measure: { ...FAIL_RATE, target: 100.01 } },
  },
  {
    type: 'outcome.fixed',
    name: '度量带样本数值',
    payload: { ...fixedBase, measure: { ...FAIL_RATE, value: 3 } },
  },
  { type: 'outcome.fixed', name: '判定日', payload: { ...fixedBase, judge_on: '2026-02-30' } },
  { type: 'outcome.fixed', name: '摘要格式', payload: { ...fixedBase, digest: 'x' } },
  { type: 'outcome.fixed', name: '观察期算错', payload: { ...fixedBase, first_day: '2026-12-21' } },
  {
    type: 'outcome.fixed',
    name: '定下当天就是观察期',
    payload: { ...fixedBase, fixed_on: '2026-12-22' },
  },
  { type: 'outcome.fixed', name: '时区名', payload: { ...fixedBase, timezone: 'Asia/上海' } },
  {
    type: 'outcome.fixed',
    name: '时区名超长',
    payload: { ...fixedBase, timezone: 'A'.repeat(65) },
  },
  {
    type: 'outcome.fixed',
    name: '外部数据源',
    payload: { ...fixedBase, source: { ...fixedBase.source, origin: 'external' } },
  },
  {
    type: 'outcome.fixed',
    name: '数据源与度量不一致',
    payload: { ...fixedBase, source: { ...fixedBase.source, id: 'other-site' } },
  },
  {
    type: 'outcome.fixed',
    name: '数据源不在项目里',
    payload: { ...fixedBase, source: { ...fixedBase.source, workspace: 'ws/other' } },
  },
  {
    type: 'outcome.fixed',
    name: '判据摘要',
    payload: { ...fixedBase, collect: { kind: 'probe', criteria: 'x' } },
  },
  {
    type: 'outcome.fixed',
    name: '推送间隔超上限',
    payload: { ...fixedBase, collect: { kind: 'push', every_minutes: 1441 } },
  },
  {
    type: 'outcome.fixed',
    name: '推送间隔为 0',
    payload: { ...fixedBase, collect: { kind: 'push', every_minutes: 0 } },
  },
  {
    type: 'outcome.fixed',
    name: '探测带对象',
    payload: fixedOf({ measure: { ...FAIL_RATE, subject: 'home' } }),
  },
  {
    type: 'outcome.fixed',
    name: '任务超过 20 个',
    payload: {
      ...fixedBase,
      tasks: Array.from(
        { length: 21 },
        (_, i) => `t-20261221-080000-abc${String(i).padStart(3, '0')}`,
      ),
    },
  },
  { type: 'outcome.fixed', name: '任务重复', payload: { ...fixedBase, tasks: [TASK, TASK] } },
  {
    type: 'outcome.fixed',
    name: '没列满却标没列全',
    payload: { ...fixedBase, tasks_truncated: true },
  },
  {
    type: 'outcome.fixed',
    name: '没列全写成 false',
    payload: { ...fixedBase, tasks_truncated: false },
  },
  // outcome.tallied
  { type: 'outcome.tallied', name: '日期', payload: tallied({ date: '2026-13-01' }) },
  { type: 'outcome.tallied', name: '完整却有原因', payload: tallied({ reasons: ['gap'] }) },
  { type: 'outcome.tallied', name: '不完整却没原因', payload: tallied({ complete: false }) },
  {
    type: 'outcome.tallied',
    name: '原因重复',
    payload: tallied({ complete: false, reasons: ['no_samples', 'no_samples'] }),
  },
  {
    type: 'outcome.tallied',
    name: '原因乱序',
    payload: tallied({ complete: false, reasons: ['no_samples', 'not_covered'] }),
  },
  {
    type: 'outcome.tallied',
    name: '时区变了还有别的原因',
    payload: tallied({ complete: false, reasons: ['timezone_changed', 'gap'] }),
  },
  {
    type: 'outcome.tallied',
    name: '不认识的原因',
    payload: tallied({ complete: false, reasons: ['not_tallied' as never] }),
  },
  { type: 'outcome.tallied', name: '负数', payload: tallied({ unknown: -1 }) },
  { type: 'outcome.tallied', name: '小数', payload: tallied({ counted: 1.5 }) },
  { type: 'outcome.tallied', name: '坏数超过算数', payload: tallied({ counted: 2, bad: 3 }) },
  {
    type: 'outcome.tallied',
    name: '空档超过 5 段',
    payload: tallied({
      complete: false,
      reasons: ['gap'],
      gaps: Array.from({ length: 6 }, (_, i) => ({
        from: `2026-12-22T0${i}:00:00.000Z`,
        to: `2026-12-22T0${i}:30:00.000Z`,
      })),
    }),
  },
  {
    type: 'outcome.tallied',
    name: '空档倒过来',
    payload: tallied({
      complete: false,
      reasons: ['gap'],
      gaps: [{ from: '2026-12-22T08:00:00.000Z', to: '2026-12-22T06:00:00.000Z' }],
    }),
  },
  {
    type: 'outcome.tallied',
    name: '有空档却没原因',
    payload: tallied({
      complete: false,
      reasons: ['no_samples'],
      gaps: [{ from: '2026-12-22T06:00:00.000Z', to: '2026-12-22T08:00:00.000Z' }],
    }),
  },
  { type: 'outcome.tallied', name: '带比例', payload: { ...talliedBase, ratio_bp: 100 } },
  // outcome.judged
  { type: 'outcome.judged', name: '结论', payload: { ...judgedBase, verdict: 'ok' } },
  { type: 'outcome.judged', name: '判定日期', payload: { ...judgedBase, judged_on: '2026/12/23' } },
  {
    type: 'outcome.judged',
    name: '达标却写缺什么',
    payload: { ...judgedBase, missing: { days: [{ date: '2026-12-22', reasons: ['gap'] }] } },
  },
  {
    type: 'outcome.judged',
    name: '证据不足却没写缺什么',
    payload: { ...judgedBase, verdict: 'insufficient' },
  },
  {
    type: 'outcome.judged',
    name: '缺什么是空的',
    payload: { ...judgedBase, verdict: 'insufficient', missing: { days: [] } },
  },
  {
    type: 'outcome.judged',
    name: '有的不少于要的',
    payload: {
      ...judgedBase,
      verdict: 'insufficient',
      missing: { days: [], samples: { have: 100, need: 100 } },
    },
  },
  {
    type: 'outcome.judged',
    name: '要的超上限',
    payload: {
      ...judgedBase,
      verdict: 'insufficient',
      missing: { days: [], samples: { have: 1, need: 1_000_001 } },
    },
  },
  {
    type: 'outcome.judged',
    name: '缺天原因为空',
    payload: {
      ...judgedBase,
      verdict: 'insufficient',
      missing: { days: [{ date: '2026-12-22', reasons: [] }] },
    },
  },
  {
    type: 'outcome.judged',
    name: '截断却达标',
    payload: { ...judgedBase, cut: 'measure_changed' },
  },
  {
    type: 'outcome.judged',
    name: '截断附缺项',
    payload: {
      ...judgedBase,
      verdict: 'insufficient',
      cut: 'decision_removed',
      missing: { days: [{ date: '2026-12-22', reasons: ['gap'] }] },
    },
  },
  {
    type: 'outcome.judged',
    name: '截断原因',
    payload: { ...judgedBase, verdict: 'insufficient', cut: 'renamed' },
  },
  { type: 'outcome.judged', name: '带比例', payload: { ...judgedBase, ratio_bp: 100 } },
  { type: 'outcome.judged', name: '带合计', payload: { ...judgedBase, counted: 100 } },
  { type: 'outcome.judged', name: '带补判', payload: { ...judgedBase, late: true } },
  { type: 'outcome.judged', name: '带应有次数', payload: { ...judgedBase, expected: 288 } },
]
