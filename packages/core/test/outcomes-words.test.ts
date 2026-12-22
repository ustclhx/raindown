import { describe, expect, test } from 'bun:test'
import type { OutcomeJudged, OutcomeTallied } from '../src/ledger/outcome-events.ts'
import {
  CUT_REASON_WORDS,
  CUT_REASONS,
  cutOutcome,
  DAY_REASON_WORDS,
  DAY_REASONS,
  dayReasonWords,
  fixWhenWords,
  judgeOutcome,
  MISSING_DAY_REASONS,
  measureSentence,
  NO_OUTCOMES_TEXT,
  nextJudgeWords,
  progressWords,
  ratioWords,
  roleOutcomeSentence,
  UNFIXABLE_REASONS,
  type UnfixableReason,
  unfixableWords,
  verdictSentence,
} from '../src/outcomes/index.ts'
import { FAIL_RATE, fixedOf, OVER_THRESHOLD, tallied } from './fixtures/outcome-events.ts'

/** 成效的人话（1.5）：原因码到说法只有一张表；示例句由这里生成后逐字比对。 */

const ONE = fixedOf() // 目标 2、基线 5、至少 100、观察 12-22，判定 12-23，时区 Asia/Shanghai
const judged = (tallies: OutcomeTallied[], on = '2026-12-23'): OutcomeJudged => ({
  record: ONE.record,
  ...judgeOutcome(ONE, tallies, on),
})
/** 说法里不该出现的东西：原因码与英文键。 */
const CODES = [
  ...MISSING_DAY_REASONS,
  ...CUT_REASONS,
  ...UNFIXABLE_REASONS,
  'met',
  'missed',
  'insufficient',
]
const technical = (s: string) => CODES.some((c) => s.includes(c)) || /[A-Za-z_]{3,}/.test(s)

describe('每个原因都有说法', () => {
  test('每天的六个原因与 not_tallied：漏一个就在 words.ts 的 DAY_REASON_WORDS 里补', () => {
    expect(Object.keys(DAY_REASON_WORDS).sort()).toEqual([...MISSING_DAY_REASONS].sort())
    expect(MISSING_DAY_REASONS.length as number).toBe(DAY_REASONS.length + 1)
    for (const r of MISSING_DAY_REASONS) {
      expect(dayReasonWords(r).length).toBeGreaterThan(0)
      expect(technical(dayReasonWords(r))).toBe(false)
    }
  })

  test('三个截断原因的说法与改法：漏一个就在 words.ts 的 CUT_REASON_WORDS 里补', () => {
    expect(Object.keys(CUT_REASON_WORDS).sort()).toEqual([...CUT_REASONS].sort())
    for (const r of CUT_REASONS) {
      const w = CUT_REASON_WORDS[r]
      expect(w.what.length * w.fix.length).toBeGreaterThan(0)
      expect(technical(w.what + w.fix)).toBe(false)
    }
  })

  test('九个不能定下的原因都有说法与改法：漏一个就在 words.ts 的 unfixableWords 里补', () => {
    const texts = UNFIXABLE_REASONS.map((reason: UnfixableReason) =>
      unfixableWords(
        { kind: 'unfixable', reason, earliest_judge_on: '2026-12-24', max_runs: 96 },
        { measure: FAIL_RATE, everyMinutes: 15 },
      ),
    )
    expect(new Set(texts).size).toBe(UNFIXABLE_REASONS.length)
    for (const t of texts) {
      expect(t.includes('；') || t.includes('，')).toBe(true)
      expect(technical(t.replaceAll(FAIL_RATE.source, ''))).toBe(false)
    }
  })
})

describe('示例句逐字比对（design D3、D8 与规格）', () => {
  test('项目页"当前关注"一句话', () => {
    const s = measureSentence({
      title: '首页加缓存',
      sourceName: '演示网站',
      kind: 'probe',
      measure: ONE.measure,
      judge_on: ONE.judge_on,
    })
    expect(`${s}${nextJudgeWords(ONE.judge_on, '08:30')}`).toBe(
      '首页加缓存：演示网站的失败比例不超过 2%（现在约 5%）。观察 12 月 22 日这一天，至少 100 次。下次判定：12 月 23 日 08:30。',
    )
  })

  test('越线比例、多天、对象、小数目标', () => {
    expect(
      measureSentence({
        title: '接口提速',
        sourceName: '演示推送',
        kind: 'push',
        measure: { ...OVER_THRESHOLD, target: 0.29 },
        judge_on: '2026-12-25',
      }),
    ).toBe(
      '接口提速：演示推送（对象 home）里"latency"这一项大于 800 的比例不超过 0.29%（现在约 5%）。观察 12 月 22 日到 12 月 24 日这 3 天，至少 100 次。',
    )
    expect(
      measureSentence({
        title: '首页提速',
        sourceName: '演示网站',
        kind: 'probe',
        measure: {
          ...FAIL_RATE,
          metric: 'over_threshold',
          threshold: { field: 'value', op: 'gte', value: 800 },
        },
        judge_on: '2026-12-23',
      }),
    ).toBe(
      '首页提速：演示网站里用时不小于 800 毫秒的比例不超过 2%（现在约 5%）。观察 12 月 22 日这一天，至少 100 次。',
    )
  })

  test('进度、定下口径的时间、空状态', () => {
    expect(progressWords(ONE, [])).toBe('已记下 0/1 天')
    expect(
      progressWords(ONE, [
        tallied({
          complete: false,
          reasons: ['gap'],
          gaps: [{ from: '2026-12-22T06:00:00.000Z', to: '2026-12-22T08:00:00.000Z' }],
        }),
      ]),
    ).toBe('已记下 1/1 天；已有 1 天数据不全，到期会判证据不足')
    expect(fixWhenWords('2026-12-21', '08:30')).toBe('12 月 21 日 08:30 定下口径')
    expect(NO_OUTCOMES_TEXT).toBe('还没有在测的度量。给决策写上度量，下一次算日报时定下。')
  })

  test('三种结论与截断的一句话', () => {
    const missed = [tallied({ counted: 100, bad: 3 })]
    expect(verdictSentence(ONE, missed, judged(missed))).toBe(
      '未达标：坏的比例 3.0%（100 次里 3 次），目标不超过 2%。',
    )
    const met = [tallied({ counted: 100, bad: 1 })]
    expect(verdictSentence(ONE, met, judged(met))).toBe(
      '达标：坏的比例 1.0%（100 次里 1 次），目标不超过 2%。',
    )
    const gap = [
      tallied({
        complete: false,
        reasons: ['gap'],
        gaps: [{ from: '2026-12-22T06:00:00.000Z', to: '2026-12-22T08:00:00.000Z' }],
      }),
    ]
    expect(verdictSentence(ONE, gap, judged(gap))).toBe(
      '证据不足：12 月 22 日 14:00 到 16:00 没有有效数据。',
    )
    const few = [tallied({ counted: 20, bad: 0 })]
    expect(verdictSentence(ONE, few, judged(few))).toBe('证据不足：只有 20 次，至少要 100 次。')
    const cut: OutcomeJudged = {
      record: ONE.record,
      ...cutOutcome(ONE, '2026-12-22', 'measure_changed'),
    }
    expect(verdictSentence(ONE, [], cut)).toBe('证据不足：观察期中途改了度量，原来那份到此为止。')
    expect(verdictSentence(ONE, [], judged([], '2026-12-26'))).toBe(
      '证据不足：12 月 22 日这一天没统计到；只有 0 次，至少要 100 次。',
    )
  })

  test('3/149 未达标时显示的比例大于目标（向上取整）', () => {
    const t = [tallied({ counted: 149, bad: 3 })]
    expect(verdictSentence(ONE, t, judged(t))).toBe(
      '未达标：坏的比例 2.02%（149 次里 3 次，比例向上取到小数点后两位），目标不超过 2%。',
    )
    expect(ratioWords(200)).toBe('2.0')
  })

  test('空档到当天结束写成 24:00', () => {
    const t = [
      tallied({
        complete: false,
        reasons: ['gap'],
        gaps: [{ from: '2026-12-22T15:50:00.000Z', to: '2026-12-22T16:00:00.000Z' }],
      }),
    ]
    expect(verdictSentence(ONE, t, judged(t))).toBe(
      '证据不足：12 月 22 日 23:50 到 24:00 没有有效数据。',
    )
  })

  test('不能定下的两句（探测次数凑不够、观察期已开始）', () => {
    expect(
      unfixableWords(
        { kind: 'unfixable', reason: 'samples_unreachable', max_runs: 96 },
        { measure: FAIL_RATE, everyMinutes: 15 },
      ),
    ).toBe('每 15 分钟探测一次，1 天最多 96 次，凑不够 100 次；请加长观察期或调小最少次数')
    expect(
      unfixableWords(
        { kind: 'unfixable', reason: 'window_started', earliest_judge_on: '2026-12-24' },
        { measure: FAIL_RATE, everyMinutes: null },
      ),
    ).toBe('观察期最早从定下的第二天开始；请把判定日改到 12 月 24 日或以后')
    expect(
      unfixableWords(
        { kind: 'unfixable', reason: 'source_external' },
        { measure: FAIL_RATE, everyMinutes: null },
      ),
    ).toBe('度量只能用这个项目的内部数据源；请改用这个项目里的内部数据源')
  })
})

describe('角色用的固定模板', () => {
  test('没有定下时的旧标题、数据源、对象、字段等配置名', () => {
    const marks = ['OLDTITLE', 'srcmark', 'SUBJ', 'fieldmark']
    const f = fixedOf({
      title: `旧标题${marks[0]}`,
      measure: {
        ...OVER_THRESHOLD,
        source: marks[1] as string,
        subject: marks[2],
        threshold: { field: `fields.${marks[3]}`, op: 'gt', value: 800 },
      },
      judge_on: '2026-12-25',
      kind: 'push',
    })
    const t = [
      tallied({ date: '2026-12-22' }),
      tallied({
        date: '2026-12-23',
        complete: false,
        reasons: ['gap'],
        gaps: [{ from: '2026-12-23T06:00:00.000Z', to: '2026-12-23T08:00:00.000Z' }],
      }),
    ]
    const j: OutcomeJudged = { record: f.record, ...judgeOutcome(f, t, '2026-12-25') }
    const texts = [
      roleOutcomeSentence(f, t, null),
      roleOutcomeSentence(f, t, j),
      roleOutcomeSentence(f, t, {
        record: f.record,
        ...cutOutcome(f, '2026-12-23', 'decision_withdrawn'),
      }),
    ]
    expect(texts[0]).toBe('在测：观察 12 月 22 日到 12 月 24 日，12 月 25 日判定。')
    for (const s of texts) {
      expect(marks.some((m) => s.includes(m))).toBe(false)
      expect(technical(s)).toBe(false)
    }
  })
})
