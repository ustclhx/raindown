import { describe, expect, test } from 'bun:test'
import type { OutcomesShowData } from '../src/ledger/outcome-protocol.ts'
import { outcomeDetailWords, outcomeListWords } from '../src/outcomes/words.ts'

/**
 * 命令行人读输出（add-decision-outcomes 第 7 节第二步，与网页同一类位置）：中途截断的那天写"停止检查"，
 * 不再列早已不作数的判定日；一天都没记下时不列合计，占位的 0 不当成测出来的。
 */

const base: OutcomesShowData = {
  id: 'oc-0123456789ab',
  workspace: 'ws/demo',
  decision: 'internal/decisions/cache',
  title: '首页加缓存',
  state: 'judged',
  measure:
    '首页加缓存：演示官网的失败比例不超过 2%（现在约 5%）。观察 12 月 23 日这一天，至少 100 次。',
  judge_on: '2026-12-24',
  first_day: '2026-12-23',
  last_day: '2026-12-23',
  verdict: 'insufficient',
  cut: 'measure_changed',
  judged_on: '2026-12-22',
  late: false,
  summary: '证据不足：观察期中途改了度量，原来那份到此为止。',
  fixed_on: '2026-12-21',
  observe: '观察 12 月 23 日这一天，至少 100 次。',
  counted: 0,
  bad: 0,
  unknown: 0,
  ratio: null,
  days: [
    {
      date: '2026-12-23',
      recorded: false,
      complete: false,
      counted: 0,
      bad: 0,
      unknown: 0,
      note: '12 月 23 日这一天没统计到',
    },
  ],
  tasks: [],
}

describe('命令行：截断与没记下的天', () => {
  test('截断：写"12 月 22 日停止检查"，不写判定日和判出', () => {
    const show = outcomeDetailWords(base)
    expect(show).toContain('定下于 12 月 21 日，12 月 22 日停止检查。')
    expect(show).not.toContain('判定日')
    expect(show).not.toContain('判出')
    const list = outcomeListWords(base)
    expect(list).toContain('12 月 22 日停止检查，证据不足')
    expect(list).not.toContain('判定日')
  })

  test('一天都没记下不列合计；记下过的照列', () => {
    expect(outcomeDetailWords(base)).not.toContain('合计')
    const recorded = {
      ...base,
      cut: undefined,
      verdict: 'missed' as const,
      judged_on: '2026-12-24',
      counted: 100,
      bad: 3,
      ratio: '3.0%',
      days: [
        { ...base.days[0]!, recorded: true, complete: true, counted: 100, bad: 3, note: null },
      ],
    }
    delete (recorded as { cut?: unknown }).cut
    const show = outcomeDetailWords(recorded)
    expect(show).toContain('合计：算数 100 次，坏 3 次，没测成 0 次，坏的比例 3.0%。')
    expect(show).toContain('判定日 12 月 24 日，12 月 24 日判出。')
  })
})
