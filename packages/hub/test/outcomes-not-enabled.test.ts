import { describe, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeKnowledge } from '@raindown/core'
import { stringify } from 'yaml'
import { fixability } from '../../core/src/outcomes/fixability.ts'
import { readSourceSync } from '../../core/src/sources/load.ts'
import { internalHeaderOf } from '../../core/test/helpers.ts'
import { createDailyReports } from '../src/reports/daily.ts'
import { deliveryEnv, WS } from './delivery-fixtures.ts'
import { doc } from './kb-diff-fixtures.ts'

/**
 * 中间版本（add-decision-outcomes tasks"中间版本"，第 3 节建立，之后只反转、不放宽）：
 * 决策能写度量，但账本里还没有任何 `outcome.*` 事件。第 5 节合并时反转（同一夹具恰好一条 `outcome.fixed`）。
 */

const at = (d: number, h = 8, m = 30) => new Date(2026, 11, d, h, m, 0).getTime()

describe('决策能写度量，但成效还没接上账本', () => {
  test('带度量的已批准决策跑一次真实日报：日报写成，事件里没有 outcome.*', async () => {
    const e = await deliveryEnv()
    try {
      const dir = join(e.home, 'config', 'sources')
      mkdirSync(dir, { recursive: true })
      writeFileSync(
        join(dir, 'demo-site.yaml'),
        stringify({
          name: '演示站点',
          workspace: WS,
          origin: 'internal',
          expect_every_minutes: 10,
        }),
      )
      const decision = {
        id: 'internal/decisions/measured',
        workspace: WS,
        title: '演示站点',
        sources: ['docs/readme.md'],
        decided_on: '2026-12-20',
        judge_on: '2026-12-26',
        measure: {
          metric: 'fail_rate' as const,
          source: 'demo-site',
          baseline: 5,
          target: 2,
          observe_days: 1,
          min_samples: 100,
        },
      }
      const { id, ...header } = decision
      const written = await writeKnowledge(
        e.home,
        { id, content: doc(internalHeaderOf('decision', header)) },
        { actor: 'user' },
      )
      if (!written.ok) throw new Error(written.error.message)

      // 第 5 节反转时由 outcome.fixed 正向断言接替这项检查。
      const read = readSourceSync(e.home, decision.measure.source, [WS])
      if (read.state !== 'ok') throw new Error(read.state)
      const result = fixability(
        { ...decision, commit: written.data.sha },
        { kind: 'ok', source: read.source },
        {
          today: '2026-12-24',
          nextBatchDate: '2026-12-25',
          timezone: 'Asia/Taipei',
          pendingTotal: 0,
          decisionHasPending: false,
          judgedDigests: new Set(),
          maxPlannedRuns: null,
        },
      )
      expect(result).toMatchObject({ kind: 'fix' })

      const reports = createDailyReports({
        ledger: e.store,
        clock: { now: () => at(24) },
        home: e.home,
        logger: { warn: () => {} },
      })
      expect(await reports.fire(at(24))).toBe(true)
      // 正向对照：日报写成了。
      expect(e.store.dailyReport('2026-12-23')).not.toBeNull()
      const types = e.store.eventsAfter(0, undefined, 100_000).map((x) => x.type)
      expect(types.filter((t) => t === 'report.daily')).toHaveLength(1)
      expect(types.filter((t) => t.startsWith('outcome.'))).toEqual([])
    } finally {
      e.cleanup()
    }
  })
})
