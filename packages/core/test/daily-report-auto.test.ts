import { describe, expect, test } from 'bun:test'
import {
  buildDailyReport,
  type DailyReport,
  type DailyReportInput,
  REPORT_AUTO_PAGE_TEXT,
  type ReportKnowledgeAuto,
  renderDailyReport,
  reportAllClear,
  reportDailyPayload,
  reportDailyWriteProblem,
} from '../src/index.ts'

/** 日报的自动生效一段（add-knowledge-evolution D9、daily-report 增量）：纯函数部分。 */

const at = (d: number, h: number, m = 0) => new Date(2026, 11, d, h, m).getTime()
const QUIET: DailyReportInput = {
  date: '2026-12-21',
  planned_at: new Date(at(22, 8, 30)).toISOString(),
  previous_day_start: at(20, 0),
  day_start: at(21, 0),
  day_end: at(22, 0),
  now: at(22, 8, 30),
  library_created_at: at(10, 0),
  expected_runs: () => 288,
  runs_between: () => 0,
  sources: [],
  invalid_sources: [],
  earlier_reports: true,
  automation: [],
  tasks: { created: 0, done: 0, failed: [] },
  waiting: { verifying: 0, questions: 0, suggestions: 0, unclaimed: 0 },
  other: { policy: 0, retries: 0, quiet_blocked: 0, quiet_pickups: 0, decide_items: 0 },
  digest_items: 0,
}
const NONE = { applied: { count: 0, suggestions: [] }, reverted: 0 }
const trial = (judged: number, wrong: number, missing: number) =>
  ({ ...NONE, state: 'trial', judged, wrong, missing }) as const

function report(auto: ReportKnowledgeAuto): DailyReport {
  const r = buildDailyReport({ ...QUIET, knowledge_auto: auto })
  expect(reportDailyPayload.safeParse(r).success).toBe(true)
  expect(reportDailyWriteProblem({ type: 'report.daily', payload: r })).toBeNull()
  return r
}

describe('哪些天要看一眼', () => {
  const IDS = Array.from({ length: 10 }, (_, i) => `sg-00000000000${i}`)
  test('只有自动生效和退回：照写，不要看一眼；给了标题逐条列，没给只写几条', () => {
    const r = report({
      applied: { count: 12, suggestions: IDS },
      reverted: 1,
      state: 'on',
      recent: { applied: 20, wrong: 1 },
    })
    expect([r.attention, r.attention_reasons]).toEqual([false, []])
    const changes = new Map([['sg-000000000000', { title: '列表翻页', by: '整理员' }]])
    const text = renderDailyReport(r, { changes })
    expect(text).toContain(
      '自动生效的知识修改 12 条：列表翻页（整理员 提的，sg-000000000000）、sg-000000000001、',
    )
    expect(text).toContain('sg-000000000009，还有 2 条。没有经过你确认。')
    expect(text).toContain('你退回了 1 条知识修改。')
    expect(text).toContain('最近 30 天自动生效 20 条，其中 1 条内容有误')
    const pushed = renderDailyReport(r)
    expect([pushed.includes('12 条，没有经过你确认'), pushed.includes('sg-')]).toEqual([
      true,
      false,
    ])
  })

  test('攒到一半：写还差几条，不要看一眼，仍算一切正常', () => {
    const r = report(trial(12, 1, 38))
    expect([r.attention, reportAllClear(r)]).toEqual([false, true])
    expect(renderDailyReport(r)).toContain('已经攒了 12 条，其中 1 条内容有误，还差 38 条')
  })

  test('刚达标：要看一眼，写去哪里开启；之后只写可以开启了，不再提醒', () => {
    const r = report({ ...trial(50, 1, 0), ready: true })
    expect([r.attention_reasons, reportAllClear(r)]).toEqual([['auto_ready'], false])
    const later = report(trial(50, 1, 0))
    expect(later.attention).toBe(false)
    for (const x of [r, later]) expect(renderDailyReport(x)).toContain(REPORT_AUTO_PAGE_TEXT)
  })

  test('被停用、又没有巡检计数：写停用和原因，要看一眼，不写一切正常', () => {
    const r = report({ ...trial(0, 0, 50), stopped: [{ applied: 15, wrong: 2 }] })
    expect(Object.keys(r.knowledge ?? {})).toEqual(['auto'])
    expect([r.attention_reasons, reportAllClear(r)]).toEqual([['auto_stopped'], false])
    const text = renderDailyReport(r)
    expect(text).toContain('停用过：停用前最近 30 天自动生效 15 条，其中 2 条内容有误')
    expect(text).toContain('现在都等你批，重新攒够 50 条才能再开启')
    expect(text.includes('一切正常')).toBe(false)
  })

  test('停用过两次：按先后各写各的数字，现在的状态只写一次', () => {
    const stopped = [
      { applied: 2, wrong: 2 },
      { applied: 4, wrong: 2 },
    ]
    const text = renderDailyReport(report({ ...trial(0, 0, 50), stopped }))
    expect(text).toContain(
      '停用过 2 次：第 1 次停用前最近 30 天自动生效 2 条，其中 2 条内容有误；第 2 次停用前最近 30 天自动生效 4 条，其中 2 条内容有误，错得太多。',
    )
    expect(text.split('等你批')).toHaveLength(2)
  })

  test('停用之后又开启了：停用写成过去的事，只说现在开着，不说还要等你批', () => {
    const r = report({
      ...NONE,
      state: 'on',
      recent: { applied: 1, wrong: 0 },
      stopped: [{ applied: 2, wrong: 2 }],
    })
    expect(r.attention_reasons).toEqual(['auto_stopped'])
    const text = renderDailyReport(r)
    expect(text).toContain('停用过：停用前最近 30 天自动生效 2 条，其中 2 条内容有误，错得太多。')
    expect(text).toContain('现在开着：最近 30 天自动生效 1 条，其中 0 条内容有误')
    expect(text.includes('等你批')).toBe(false)
  })
})

test('提醒的理由和这一段对不上：写入时拒绝', () => {
  const ready = report({ ...trial(50, 1, 0), ready: true })
  const stopped = report({ ...trial(0, 0, 50), stopped: [{ applied: 15, wrong: 2 }] })
  const quiet = { attention: false, attention_reasons: [] }
  const bad: DailyReport[] = [
    { ...ready, ...quiet },
    { ...stopped, ...quiet },
    { ...ready, knowledge: { auto: trial(50, 1, 0) } },
    { ...stopped, knowledge: { auto: trial(0, 0, 50) } },
    // 没判满、错的太多，都不能说达标。
    { ...ready, knowledge: { auto: { ...trial(49, 1, 1), ready: true } } },
    { ...ready, knowledge: { auto: { ...trial(50, 2, 0), ready: true } } },
  ]
  for (const payload of bad)
    expect(reportDailyWriteProblem({ type: 'report.daily', payload })).not.toBeNull()
})
