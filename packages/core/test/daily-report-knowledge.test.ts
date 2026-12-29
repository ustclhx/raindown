import { describe, expect, test } from 'bun:test'
import {
  buildDailyReport,
  type DailyReport,
  type DailyReportInput,
  parseLedgerEvent,
  parseLedgerEventDraft,
  REPORT_KNOWLEDGE_TRUNCATED_TEXT,
  type ReportKnowledge,
  renderDailyReport,
  reportAllClear,
  reportDailyPayload,
  reportDailyWriteProblem,
  reportHeadline,
  reportKnowledgeLine,
  reportPatrolOf,
} from '../src/index.ts'
import { type PatrolIssue, type PatrolKind, patrolKey } from '../src/kb/patrol.ts'
import { VALID_PAYLOADS } from './fixtures/observation-events.ts'

/**
 * 日报的知识一节（add-reviewed-knowledge 8A，design D12；knowledge-patrol"日报的知识一节"、
 * daily-report"只在有事的日子进收件箱"增量）：纯函数部分——计数、key、截断、新增比对、理由、正文，
 * 以及账本的写入收口与重放。
 */

const at = (d: number, h: number, m = 0) => new Date(2026, 11, d, h, m).getTime()

function input(o: Partial<DailyReportInput> = {}): DailyReportInput {
  return {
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
    other: {
      policy: 0,
      retries: 0,
      quiet_blocked: 0,
      quiet_pickups: 0,
      decide_items: 0,
    },
    digest_items: 0,
    ...o,
  }
}

const issue = (kind: PatrolKind, id: string, target?: string): PatrolIssue =>
  target === undefined
    ? { kind, id, key: patrolKey(kind, id) }
    : { kind, id, target, key: patrolKey(kind, id, target) }

/** 某一天的知识库：n 条断链（同一条目指向 n 个不存在的目标），可再加别的问题。 */
const brokenLinks = (n: number, from = 0): PatrolIssue[] =>
  Array.from({ length: n }, (_, i) =>
    issue('broken_link', 'internal/hub', `internal/nope-${String(from + i).padStart(4, '0')}`),
  )

/** 算一份日报，并确认它是账本接受的载荷（结构与写入收口都过）。 */
function day(issues: readonly PatrolIssue[] | undefined, previous: ReportKnowledge | null) {
  const r = buildDailyReport(input(issues === undefined ? {} : { knowledge: { issues, previous } }))
  expect(reportDailyPayload.safeParse(r).success).toBe(true)
  expect(reportDailyWriteProblem({ type: 'report.daily', payload: r })).toBeNull()
  return r
}
const k = (r: DailyReport): ReportKnowledge => {
  const patrol = reportPatrolOf(r)
  if (!patrol) throw new Error('没有知识一节')
  return patrol
}

describe('计数、key 与只计数的几类', () => {
  test('每一类都计数；keys 只列要提醒的六类，按巡检的稳定顺序；旧格式、孤页、外部调研过期只计数', () => {
    const issues = [
      issue('invalid', 'internal/bad'),
      issue('legacy', 'resources/x.md'),
      issue('norm_too_long', 'norms/a', '全局 × 全部'),
      issue('playbook_broken', 'skills/weekly', '第 5 行'),
      issue('broken_link', 'internal/a', 'internal/nope'),
      issue('no_source', 'internal/r'),
      issue('stale', 'internal/old'),
      issue('orphan', 'internal/lonely'),
      issue('research_expired', 'research/demo/r-0123456789ab'),
    ]
    const r = day(issues, null)
    expect(k(r).counts).toEqual({
      invalid: 1,
      legacy: 1,
      norm_too_long: 1,
      playbook_broken: 1,
      broken_link: 1,
      no_source: 1,
      stale: 1,
      orphan: 1,
      research_expired: 1,
    })
    expect(k(r).keys).toEqual([0, 2, 3, 4, 5, 6].map((i) => (issues[i] as PatrolIssue).key))
    expect([k(r).truncated, k(r).new]).toEqual([false, []])
  })

  test('只计数的几类新出现不提醒：上一份什么都没有，今天多了旧格式文件、孤页、过期的外部调研', () => {
    const before = day([], null)
    const r = day(
      [
        issue('legacy', 'resources/x.md'),
        issue('orphan', 'internal/lonely'),
        issue('research_expired', 'research/demo/r-0123456789ab'),
      ],
      k(before),
    )
    expect([k(r).keys, k(r).new, r.attention]).toEqual([[], [], false])
  })

  test('升级前的日报没有“做法不能用”这一类：照样读得进，下一份也接得上', () => {
    const r = day([], null)
    const { playbook_broken: _none, ...counts } = k(r).counts
    const old = { ...r, knowledge: { ...k(r), counts } }
    expect(reportDailyPayload.safeParse(old).success).toBe(true)
    const next = day([issue('playbook_broken', 'skills/weekly', '第 5 行')], old.knowledge)
    expect([k(next).new.length, next.attention]).toEqual([1, true])
  })

  test('知识一节只有计数与 key：模式不收标题、正文、出处之类的字段', () => {
    const r = day([issue('broken_link', 'internal/a', 'internal/nope')], null)
    const extra = { ...r, knowledge: { ...k(r), titles: ['某条目的标题'] } }
    expect(reportDailyPayload.safeParse(extra).success).toBe(false)
    const notKey = { ...r, knowledge: { ...k(r), keys: ['internal/a'] } }
    expect(reportDailyPayload.safeParse(notKey).success).toBe(false)
  })
})

describe('新出现的问题（knowledge-patrol 场景）', () => {
  test('真正无问题的一天：计数全为 0，不要看一眼，写"一切正常"', () => {
    const r = day([], k(day([], null)))
    expect(Object.values(k(r).counts).every((n) => n === 0)).toBe(true)
    expect([r.attention, reportAllClear(r)]).toEqual([false, true])
    const text = renderDailyReport(r)
    expect(text.split('\n')[0]).toContain('2026-12-21 这一天一切正常')
    expect(text).toContain('知识库：没有发现要整理的地方。')
  })

  test('只有旧问题的一天：上一份日报里出现过的断链照样计数，不提醒', () => {
    const issues = [issue('broken_link', 'internal/a', 'internal/nope')]
    const r = day(issues, k(day(issues, null)))
    expect([k(r).counts.broken_link, k(r).new, r.attention]).toEqual([1, [], false])
    expect(reportAllClear(r)).toBe(true)
    expect(renderDailyReport(r)).toContain('知识库：有 1 处要整理（链接断了 1 处）。')
  })

  test('新出现的问题提醒一次：今天多一条没出处，理由里有"知识库有新问题"；第二天仍在但没别的新问题，不提醒', () => {
    const old = [issue('broken_link', 'internal/a', 'internal/nope')]
    const first = day(old, null)
    const added = [...old, issue('no_source', 'internal/r')]
    const second = day(added, k(first))
    expect(k(second).new).toEqual([patrolKey('no_source', 'internal/r')])
    expect([second.attention, second.attention_reasons]).toEqual([true, ['knowledge_new']])
    const head = reportHeadline(second)
    expect(head.reasons).toEqual(['知识库有新问题'])
    expect(renderDailyReport(second)).toContain(
      '知识库：有 2 处要整理（链接断了 1 处、没写出处 1 处），其中 1 处是新出现的。',
    )
    const third = day(added, k(second))
    expect([k(third).new, third.attention]).toEqual([[], false])
  })

  test('同一问题修好后又出现，算新出现', () => {
    const broken = [issue('broken_link', 'internal/a', 'internal/nope')]
    const d1 = day(broken, null)
    const d2 = day([], k(d1))
    const d3 = day(broken, k(d2))
    expect([k(d2).new, k(d3).new]).toEqual([[], [(broken[0] as PatrolIssue).key]])
    expect(d3.attention_reasons).toEqual(['knowledge_new'])
  })

  test('升级当天：此前没有过知识一节，30 条问题（含旧格式文件）全算已知', () => {
    const issues = [
      ...brokenLinks(25),
      ...Array.from({ length: 5 }, (_, i) => issue('legacy', `resources/x-${i}.md`)),
    ]
    const r = day(issues, null)
    expect([k(r).keys.length, k(r).new, r.attention]).toEqual([25, [], false])
  })

  test('问题太多：要提醒的 600 条，truncated 为真、keys 列 500 个、不判新增、不提醒，写"没列全"', () => {
    const r = day(brokenLinks(600), k(day([], null)))
    expect([k(r).truncated, k(r).keys.length, k(r).new, r.attention]).toEqual([
      true,
      500,
      [],
      false,
    ])
    expect(renderDailyReport(r)).toContain(REPORT_KNOWLEDGE_TRUNCATED_TEXT)
    expect(REPORT_KNOWLEDGE_TRUNCATED_TEXT).toBe('知识库问题超过 500 条，没列全，请到知识页看。')
    // 恰好 500 条不算没列全。
    expect(k(day(brokenLinks(500), null)).truncated).toBe(false)
  })

  test('上一份没列全、今天列全了：仍不判新增', () => {
    const prev = k(day(brokenLinks(600), null))
    const r = day(brokenLinks(10, 900), prev)
    expect([k(r).truncated, k(r).new, r.attention]).toEqual([false, [], false])
  })

  test('新出现的超过 50 条只记前 50 个，正文写"至少 50 处"', () => {
    const r = day(brokenLinks(80), k(day([], null)))
    expect(k(r).new).toEqual(k(r).keys.slice(0, 50))
    expect(renderDailyReport(r)).toContain('其中至少 50 处是新出现的')
  })

  test('知识库读不到：没有知识一节，日报照常生成，正文不写知识库那一行', () => {
    const r = day(undefined, null)
    expect([r.knowledge, reportKnowledgeLine(r), r.attention]).toEqual([undefined, null, false])
    expect(renderDailyReport(r).includes('知识库')).toBe(false)
  })

  test('新问题与别的理由并存：理由按顺序排在最后', () => {
    const r = buildDailyReport(
      input({
        tasks: { created: 1, done: 0, failed: ['t-20261221-080000-abc123'] },
        knowledge: { issues: [issue('stale', 'internal/old')], previous: k(day([], null)) },
      }),
    )
    expect(r.attention_reasons).toEqual(['task_failed', 'knowledge_new'])
  })
})

describe('账本：写入收口与重放分开', () => {
  const draft = (payload: unknown) => ({ type: 'report.daily', actor: 'hub', payload })
  const stored = (payload: unknown) => ({
    ...draft(payload),
    seq: 9,
    ts: '2026-12-22T00:30:00.000Z',
  })

  test('升级前的日报（没有知识一节）照常重放与写入', () => {
    const old = VALID_PAYLOADS.find((f) => f.type === 'report.daily')?.payload as DailyReport
    expect(old.knowledge).toBeUndefined()
    expect(parseLedgerEvent(stored(old)).ok).toBe(true)
    expect(parseLedgerEventDraft(draft(old)).ok).toBe(true)
  })

  test('前后不一致的知识一节：写入收口拒绝，结构解析照收（重放不受写入规则影响）', () => {
    const base = day(brokenLinks(3), k(day([], null)))
    const kb = k(base)
    const bad: [string, DailyReport][] = [
      ['新增不在 keys 里', { ...base, knowledge: { ...kb, new: [patrolKey('stale', 'x')] } }],
      [
        '没列全还判新增',
        {
          ...base,
          knowledge: { ...kb, truncated: true },
        },
      ],
      [
        'keys 少列',
        { ...base, knowledge: { ...kb, keys: kb.keys.slice(1), new: kb.new.slice(1) } },
      ],
      ['有新增却没给理由', { ...base, attention: false, attention_reasons: [] }],
      [
        '没有知识一节却以新问题提醒',
        (() => {
          const { knowledge: _, ...rest } = base
          return rest as DailyReport
        })(),
      ],
      [
        'key 重复',
        {
          ...base,
          knowledge: {
            ...kb,
            counts: { ...kb.counts, broken_link: 4 },
            keys: [...kb.keys, kb.keys[0] as string],
          },
        },
      ],
    ]
    for (const [why, payload] of bad) {
      // 写入收口（中枢账本写入时调用）拒绝；结构解析（重放与写入共用）照收。
      expect([why, reportDailyWriteProblem(draft(payload)) !== null]).toEqual([why, true])
      expect([why, parseLedgerEvent(stored(payload)).ok]).toEqual([why, true])
      expect([why, parseLedgerEventDraft(draft(payload)).ok]).toEqual([why, true])
    }
    expect(reportDailyWriteProblem(draft(base))).toBeNull()
  })
})
