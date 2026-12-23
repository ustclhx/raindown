import { describe, expect, test } from 'bun:test'
import {
  earliestJudgeOn,
  JUDGE_ON_AFTER_DECIDED_MESSAGE,
  judgeOnProblem,
  type Measure,
  measureDigest,
  measureSchema,
  observeWindow,
  targetBasisPoints,
  VERDICT_REJECT_MESSAGE,
} from '../src/outcomes/index.ts'

/** 决策里的度量（1.1、design D1）。 */

const BASE: Measure = {
  metric: 'fail_rate',
  source: 'demo-site',
  baseline: 5,
  target: 2,
  observe_days: 1,
  min_samples: 100,
}
const ok = (m: unknown) => measureSchema.safeParse(m).success

describe('度量模式', () => {
  test('合法的失败比例与越线比例', () => {
    expect(ok(BASE)).toBe(true)
    expect(
      ok({
        ...BASE,
        metric: 'over_threshold',
        subject: 'home',
        threshold: { field: 'fields.latency_ms', op: 'gte', value: 800 },
      }),
    ).toBe(true)
  })

  test('基线与目标：0、100 可以，100.01 不行；两位小数可以，三位不行；必填', () => {
    for (const k of ['baseline', 'target'] as const) {
      expect(ok({ ...BASE, [k]: 0 })).toBe(true)
      expect(ok({ ...BASE, [k]: 100 })).toBe(true)
      expect(ok({ ...BASE, [k]: 100.01 })).toBe(false)
      expect(ok({ ...BASE, [k]: -0.01 })).toBe(false)
      expect(ok({ ...BASE, [k]: 0.29 })).toBe(true)
      expect(ok({ ...BASE, [k]: 0.291 })).toBe(false)
      expect(ok({ ...BASE, [k]: '2' })).toBe(false)
      const { [k]: _gone, ...rest } = BASE
      expect(ok(rest)).toBe(false)
    }
  })

  test('观察天数 1/90 可以、0/91/小数不行；最少次数 1/1000000 可以、0/1000001 不行', () => {
    expect(ok({ ...BASE, observe_days: 1 })).toBe(true)
    expect(ok({ ...BASE, observe_days: 90 })).toBe(true)
    expect(ok({ ...BASE, observe_days: 91 })).toBe(false)
    expect(ok({ ...BASE, observe_days: 0 })).toBe(false)
    expect(ok({ ...BASE, observe_days: 1.5 })).toBe(false)
    expect(ok({ ...BASE, min_samples: 1 })).toBe(true)
    expect(ok({ ...BASE, min_samples: 1_000_000 })).toBe(true)
    expect(ok({ ...BASE, min_samples: 1_000_001 })).toBe(false)
    expect(ok({ ...BASE, min_samples: 0 })).toBe(false)
  })

  test('threshold 与 metric 的搭配', () => {
    const t = { field: 'value', op: 'gt', value: 800 }
    expect(ok({ ...BASE, threshold: t })).toBe(false)
    expect(ok({ ...BASE, metric: 'over_threshold' })).toBe(false)
    expect(ok({ ...BASE, metric: 'over_threshold', threshold: t })).toBe(true)
    expect(ok({ ...BASE, metric: 'over_threshold', threshold: { ...t, op: 'eq' } })).toBe(false)
    expect(ok({ ...BASE, metric: 'over_threshold', threshold: { ...t, field: 'text' } })).toBe(
      false,
    )
    expect(ok({ ...BASE, metric: 'over_threshold', threshold: { ...t, value: Infinity } })).toBe(
      false,
    )
    expect(ok({ ...BASE, metric: 'over_threshold', threshold: { ...t, extra: 1 } })).toBe(false)
    const missing = measureSchema.safeParse({ ...BASE, metric: 'over_threshold' })
    expect(
      !missing.success && missing.error.issues.some((i) => i.message.includes('怎样算异常')),
    ).toBe(true)
  })

  test('不认识的键、坏的指标、坏的数据源与对象都拒绝', () => {
    expect(ok({ ...BASE, verdict: 'met' })).toBe(false)
    expect(ok({ ...BASE, metric: 'mean' })).toBe(false)
    expect(ok({ ...BASE, source: 'Demo Site' })).toBe(false)
    expect(ok({ ...BASE, subject: 'a b' })).toBe(false)
    expect(ok('x')).toBe(false)
  })

  test('出错说明不回显值，也不回显不认识的键名', () => {
    const mark = ['MARK', 'ab12'].join('_')
    const bad = [
      { ...BASE, source: mark },
      { ...BASE, subject: `${mark} ` },
      { ...BASE, metric: mark },
      { ...BASE, target: mark },
      { ...BASE, [mark]: 1 },
      {
        ...BASE,
        metric: 'over_threshold',
        threshold: { field: mark, op: mark, value: mark, [mark]: 1 },
      },
      mark,
    ]
    for (const m of bad) {
      const r = measureSchema.safeParse(m)
      expect(r.success).toBe(false)
      const leaked =
        !r.success && JSON.stringify(r.error.issues.map((i) => i.message)).includes(mark)
      expect(leaked).toBe(false)
      // 每条说明都是我们写的中文。
      expect(!r.success && r.error.issues.every((i) => /[\u4e00-\u9fff]/.test(i.message))).toBe(
        true,
      )
    }
  })

  test('verdict 的说明', () => {
    expect(VERDICT_REJECT_MESSAGE).toBe('成效结论由 Raindown 到期算出、记在账本里，不能写在文件里')
  })
})

describe('目标换成万分整数', () => {
  test('按十进制小数位换算，不截断浮点乘积', () => {
    expect(0.29 * 100).not.toBe(29) // 浮点乘积是 28.999…，直接截断会错
    expect(targetBasisPoints(0.29)).toBe(29)
    expect(targetBasisPoints(2)).toBe(200)
    expect(targetBasisPoints(2.5)).toBe(250)
    expect(targetBasisPoints(0)).toBe(0)
    expect(targetBasisPoints(100)).toBe(10_000)
    expect(targetBasisPoints(0.07)).toBe(7)
    expect(targetBasisPoints(33.33)).toBe(3333)
  })
  test('模式外的写法抛出', () => {
    expect(() => targetBasisPoints(0.291)).toThrow()
    expect(() => targetBasisPoints(-1)).toThrow()
    expect(() => targetBasisPoints(100.01)).toThrow()
  })
})

describe('度量摘要', () => {
  test('键顺序打乱、2 与 2.0 摘要相同；改任何一项、改判定日摘要不同', () => {
    const a = measureDigest(BASE, '2026-12-23')
    const shuffled = JSON.parse(
      '{"min_samples":100,"target":2.0,"observe_days":1,"baseline":5,"source":"demo-site","metric":"fail_rate"}',
    )
    expect(measureDigest(shuffled, '2026-12-23')).toBe(a)
    expect(a).toMatch(/^[0-9a-f]{64}$/)
    expect(measureDigest({ ...BASE, target: 2.01 }, '2026-12-23')).not.toBe(a)
    expect(measureDigest({ ...BASE, min_samples: 101 }, '2026-12-23')).not.toBe(a)
    expect(measureDigest(BASE, '2026-12-24')).not.toBe(a)
  })
})

describe('判定日、观察期、最早可行的判定日', () => {
  test('判定日要晚于决定日', () => {
    expect(judgeOnProblem('2026-12-23', '2026-12-20')).toBeNull()
    expect(judgeOnProblem('2026-12-20', '2026-12-20')).toBe(JUDGE_ON_AFTER_DECIDED_MESSAGE)
    expect(judgeOnProblem('2026-12-19', '2026-12-20')).toBe(JUDGE_ON_AFTER_DECIDED_MESSAGE)
    expect(judgeOnProblem('2026-12-20', undefined)).toBeNull()
    expect(judgeOnProblem('2026-02-30', undefined)).not.toBeNull()
  })

  test('观察期是判定日之前的 N 个完整自然日，跨月跨年', () => {
    expect(observeWindow('2026-12-23', 1)).toEqual({
      first: '2026-12-22',
      last: '2026-12-22',
      dates: ['2026-12-22'],
    })
    expect(observeWindow('2027-01-02', 3)).toEqual({
      first: '2026-12-30',
      last: '2027-01-01',
      dates: ['2026-12-30', '2026-12-31', '2027-01-01'],
    })
    expect(observeWindow('2026-03-02', 2).dates).toEqual(['2026-02-28', '2026-03-01'])
    expect(observeWindow('2026-12-23', 90).dates.length).toBe(90)
  })

  test('最早可行的判定日 = 下一批日期 + 1 + 观察天数（21 日这批拒绝、下一批 22 日、观察 1 天 → 24 日）', () => {
    expect(earliestJudgeOn('2026-12-22', 1)).toBe('2026-12-24')
    expect(earliestJudgeOn('2026-12-31', 2)).toBe('2027-01-03')
  })
})
