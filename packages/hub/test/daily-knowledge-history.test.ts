import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { git, initRaindownHome, renderDailyReport, reportPatrolOf } from '@raindown/core'
import { openLedger } from '../src/ledger/store.ts'
import { createDailyReports } from '../src/reports/daily.ts'

test('跨缺报、读不到、截断、重启和补算，按最近一次实际巡检比较，重复触发只入账一次', async () => {
  const home = mkdtempSync(join(tmpdir(), 'daily-history-'))
  const brain = join(home, 'brain')
  const db = join(home, 'history.db')
  let ledger = await openLedger(db)
  try {
    expect((await initRaindownHome(home)).ok).toBe(true)
    mkdirSync(join(brain, 'internal'), { recursive: true })
    mkdirSync(join(brain, 'research/red'), { recursive: true })
    const mark = '不应写进日报的文字'
    writeFileSync(join(brain, 'research/red', `${mark}\n${'x'.repeat(154)}.md`), mark)
    writeFileSync(join(brain, 'research/red/r-111111111111.md'), `---\nbad: [\n${mark}`)
    let seed = 3281
    const random = () => (seed = (seed * 48271) % 2147483647)
    const days = [
      0,
      -1,
      2,
      2,
      0,
      2,
      501,
      -1,
      3,
      500,
      501,
      0,
      ...Array.from({ length: 22 }, () => (random() % 10) - 2),
    ]
    let known: string[] | undefined
    const logs: unknown[] = []
    for (const [i, n] of days.entries()) {
      if (n === -2) continue
      if (i % 6 === 2) {
        ledger.close()
        ledger = await openLedger(db)
        expect(ledger.rebuild().ok).toBe(true)
      }
      const planned = new Date(2026, 0, i + 2, 8, 30).getTime()
      const clock = { now: () => planned + 2 * 86400000 }
      const options = {
        ledger,
        clock,
        ...(n < 0 ? {} : { home }),
        logger: { warn: (...args: unknown[]) => logs.push(args) },
      }
      const targets = Array.from({ length: Math.max(n, 0) }, (_, j) => `internal/m${j}`).sort()
      if (n >= 0) {
        writeFileSync(
          join(brain, 'internal/demo.md'),
          '---\ntype: note\ntitle: 自建\nsummary: 摘要\n---\n正文' +
            targets.map((t) => `[[${t}]]`).join('\n'),
        )
        expect((await git(brain, ['add', 'internal', 'research'])).code).toBe(0)
        expect(
          (
            await git(brain, [
              '-c',
              'user.name=test',
              '-c',
              'user.email=test@example.invalid',
              'commit',
              '--allow-empty',
              '-qm',
              'day',
            ])
          ).code,
        ).toBe(0)
      }
      const reports = createDailyReports(options)
      const results = await Promise.all([
        reports.fire(planned),
        createDailyReports(options).fire(planned),
      ])
      expect(results.filter(Boolean)).toHaveLength(1)
      const r = reports.latest()
      if (!r) throw Error('没有日报')
      const item = ledger.getInboxItem(`rpt.${r.date}`)
      expect(JSON.stringify([r, item, logs])).not.toContain(mark)
      if (n < 0) {
        expect(r.knowledge).toBeUndefined()
        continue
      }
      const keys = targets.map((t) =>
        createHash('sha256').update(`broken_link\0internal/demo\0${t}`).digest('hex').slice(0, 12),
      )
      const old = new Set(known)
      const fresh =
        known === undefined || known.length > 500 || n > 500
          ? []
          : keys.filter((k) => !old.has(k)).slice(0, 50)
      expect(reportPatrolOf(r)?.keys).toEqual(keys.slice(0, 500))
      expect(reportPatrolOf(r)?.new).toEqual(fresh)
      expect(renderDailyReport(r).includes('没列全')).toBe(n > 500)
      expect(r.attention_reasons.includes('knowledge_new')).toBe(fresh.length > 0)
      expect(item !== null).toBe(fresh.length > 0)
      known = keys
    }
  } finally {
    ledger.close()
    rmSync(home, { recursive: true, force: true })
  }
}, 30000)
