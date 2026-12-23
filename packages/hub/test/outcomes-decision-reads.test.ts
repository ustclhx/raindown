import { afterEach, describe, expect, test } from 'bun:test'
import { openDatabase } from '@raindown/core'
import { fixedOf } from '../../core/test/fixtures/outcome-events.ts'
import { OUTCOME_QUERIES } from '../src/ledger/outcome-checks.ts'
import { tempLedger } from './ledger-helpers.ts'
import { seedOutcome } from './outcome-seed.ts'

/**
 * 读一个决策的成效（add-decision-outcomes 第 6 节；`kb_get` 每次读决策都会用）：
 * 项目与决策标识一起匹配，在测的在前、已判的按判定先后取最近几份，两条查询都走索引。
 */

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups.splice(0)) c()
})

const cutJudged = (record: string) => ({
  record,
  verdict: 'insufficient' as const,
  cut: 'measure_changed' as const,
  judged_on: '2026-12-21',
})

describe('outcomesOfDecision', () => {
  test('同一个决策标识在两个项目里各有成效：只取指定项目的；在测的在前，已判的新的在前并受上限', async () => {
    const l = await tempLedger()
    cleanups.push(l.cleanup)
    const decision = 'internal/decisions/shared-name'
    const mk = (n: number, workspace: string, judge_on: string) => ({
      ...fixedOf({ record: `oc-00000000000${n}`, judge_on }),
      workspace,
      decision,
      source: { id: 'demo-site', workspace, origin: 'internal' as const },
    })
    // 先判的在前：1、2、3 在 ws/demo 里已判（判定先后 1<2<3），4 在 ws/other，5 在 ws/demo 在测。
    seedOutcome(l.store, {
      fixed: mk(1, 'ws/demo', '2026-12-23'),
      judged: cutJudged('oc-000000000001'),
    })
    seedOutcome(l.store, {
      fixed: mk(2, 'ws/demo', '2026-12-24'),
      judged: cutJudged('oc-000000000002'),
    })
    seedOutcome(l.store, {
      fixed: mk(3, 'ws/demo', '2026-12-25'),
      judged: cutJudged('oc-000000000003'),
    })
    seedOutcome(l.store, {
      fixed: mk(4, 'ws/other', '2026-12-23'),
      judged: cutJudged('oc-000000000004'),
    })
    seedOutcome(l.store, { fixed: mk(5, 'ws/demo', '2026-12-26') })
    const ids = (rs: { record: string }[]) => rs.map((r) => r.record)
    expect(ids(l.store.outcomesOfDecision('ws/demo', decision, 2))).toEqual([
      'oc-000000000005',
      'oc-000000000003',
      'oc-000000000002',
    ])
    expect(ids(l.store.outcomesOfDecision('ws/other', decision, 3))).toEqual(['oc-000000000004'])
    expect(l.store.outcomesOfDecision('ws/none', decision, 3)).toEqual([])
    expect(l.store.outcomesOfDecision('ws/demo', 'internal/decisions/other', 3)).toEqual([])
  })

  test('两条查询走索引：在测的走部分唯一索引，已判的走项目加决策索引', async () => {
    const l = await tempLedger()
    cleanups.push(l.cleanup)
    seedOutcome(l.store, {
      fixed: fixedOf({ record: 'oc-000000000001' }),
      judged: cutJudged('oc-000000000001'),
    })
    l.store.close()
    const db = await openDatabase(l.path)
    try {
      const plan = (sql: string, ...args: (string | number)[]) =>
        (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[])
          .map((r) => r.detail)
          .join('\n')
      const pending = plan(OUTCOME_QUERIES.decisionPending, 'ws/demo', 'internal/decisions/d')
      const judged = plan(OUTCOME_QUERIES.decisionJudged, 'ws/demo', 'internal/decisions/d', 3)
      expect(pending).toContain('outcomes_pending')
      expect(judged).toContain('outcomes_decision')
      expect(`${pending}\n${judged}`).not.toMatch(/SCAN outcomes(?! USING)/)
    } finally {
      db.close()
    }
  })
})
