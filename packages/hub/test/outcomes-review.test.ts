import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  initRaindownHome,
  ownerOnlyEvent,
  REPORT_OUTCOMES_HEADING,
  toEventOut,
} from '@raindown/core'
import { openObservations } from '../src/data/observations.ts'
import { stripOwnerOnly } from '../src/inbox/reactor.ts'
import { openLedger } from '../src/ledger/store.ts'
import { createDailyReports } from '../src/reports/daily.ts'

test('一份来源读失败不耽误其他判定，日报附加内容不重复、不丢原有提醒', async () => {
  const home = mkdtempSync(join(tmpdir(), 'daily-outcomes-'))
  const brain = join(home, 'brain')
  const at = (day: number) => new Date(2026, 11, day, 8).getTime()
  let now = at(20)
  try {
    expect((await initRaindownHome(home)).ok).toBe(true)
    mkdirSync(join(home, 'config/sources'), { recursive: true })
    mkdirSync(join(brain, 'internal'), { recursive: true })
    writeFileSync(
      join(home, 'config/workspaces/demo.yaml'),
      `id: demo\nname: 演示\nkind: product\ndescription: 验收\nrepos: [${home}/repo]\n`,
    )
    for (const id of ['alpha', 'beta']) {
      writeFileSync(
        join(home, 'config/sources', `${id}.yaml`),
        `name: 计数\nworkspace: ws/demo\norigin: internal\nexpect_every_minutes: 60\n`,
      )
      writeFileSync(
        join(brain, 'internal', `${id}.md`),
        `---
type: decision
title: ${id}决策
summary: 摘要
workspace: ws/demo
sources: [docs/demo.md]
status: approved
verified_on: 2026-12-19
decided_on: 2026-12-19
expected_outcome: 改善
judge_on: 2026-12-22
measure: {metric: fail_rate, source: ${id}, baseline: 8, target: 2, observe_days: 1, min_samples: 10}
---
正文
`,
      )
    }
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', brain, ...args], { stdio: 'pipe' })
    git('add', 'internal')
    git('-c', 'user.name=测试', '-c', 'user.email=test@example.invalid', 'commit', '-m', '记录决策')
    const ledger = await openLedger(join(home, 'state/l.db'), { now: () => now })
    const obs = await openObservations(join(home, 'state/obs.db'), { now: () => now })
    try {
      const daily = createDailyReports({
        ledger,
        clock: { now: () => now },
        home,
        observations: () => obs,
      })
      expect(await daily.fire(now)).toBe(true)
      expect(ledger.pendingOutcomes()).toHaveLength(2)
      now = at(22)
      const original = obs.statusRows
      obs.statusRows = (s) => {
        if (s.id === 'alpha') throw new Error('读取失败')
        return original(s)
      }
      expect(await daily.fire(now)).toBe(true)
      expect(ledger.dailyReport('2026-12-21')?.outcomes).toHaveLength(2)
      const body = ledger.getInboxItem('rpt.2026-12-21')?.body ?? ''
      expect(body.split(REPORT_OUTCOMES_HEADING)).toHaveLength(2)
      expect(body.split('beta决策')).toHaveLength(2)
      expect(body).toContain('/ui/outcomes/')
      expect(stripOwnerOnly(body, true)).not.toContain('beta决策')
      expect(stripOwnerOnly(body, true)).toContain('/ui/reports/2026-12-21')
    } finally {
      obs.close()
      ledger.close()
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
test('收件箱事件不论种类与来源都只给本人；普通正文提到成效标题时保留', () => {
  for (const type of [
    'inbox.item_created',
    'inbox.item_updated',
    'inbox.item_closed',
    'inbox.pushed',
  ]) {
    expect([type, ownerOnlyEvent({ type, payload: { item_id: 'blk.9' } })]).toEqual([type, true])
    expect(toEventOut({ type, payload: { item_id: 'blk.9' } } as never, { kind: 'other' })).toBe(
      null,
    )
  }
  const text = `请核对${REPORT_OUTCOMES_HEADING}这一行`
  expect(stripOwnerOnly(text, true)).toBe(text)
  const section = `\n\n${REPORT_OUTCOMES_HEADING}\n- 私有结论`
  expect(stripOwnerOnly(text + section, false)).toBe(text + section)
  expect(stripOwnerOnly(text + section, true)).toBe(text)
})
