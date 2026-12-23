/**
 * 决策成效端到端 9.8（时间边界）自己的共用部分。不是测试文件。其余沿用 `outcomes-e2e-fixtures.ts`。
 */
import { expect } from 'bun:test'
import { join } from 'node:path'
import { openDatabase, raindownPaths } from '../packages/core/src/index.ts'
import { dateWords, dayWords } from '../packages/core/src/outcomes/words.ts'
import type { World } from './observations-e2e-fixtures.ts'
import {
  HOUR,
  lastSpringForward,
  type OutcomeRecord,
  push,
  sentenceOf,
} from './outcomes-e2e-fixtures.ts'

/** 与 `lastSpringForward` 同一年 11 月第一个星期日：纽约那天凌晨 2 点拨慢一小时（有 25 小时）。 */
export function sameYearFallBack(): string {
  const y = lastSpringForward().slice(0, 4)
  const firstDow = new Date(`${y}-11-01T00:00:00Z`).getUTCDay()
  return `${y}-11-${String(1 + ((7 - firstDow) % 7)).padStart(2, '0')}`
}

/** 每个用例一个世界：做完或失败都收干净，用例之间不共用中枢。 */
export async function withWorld(make: () => Promise<World>, fn: (w: World) => Promise<void>) {
  const w = await make()
  try {
    await fn(w)
  } finally {
    await w.close()
  }
}

/** 停中枢，把假时钟拨到 `t`（可以早于现在），再起。 */
export async function restartAt(w: World, t: number) {
  await w.stop()
  w.now = t
  await w.start()
}

/** 推进到 `to`；每到一个整点（加 `offset`）停下来做一次 `tick`。 */
export async function hourly(
  w: World,
  to: number,
  tick: (t: number) => Promise<void>,
  offset = 0,
): Promise<void> {
  for (;;) {
    const next = (Math.floor((w.now - offset) / HOUR) + 1) * HOUR + offset
    if (next > to) break
    await w.advance(next - w.now)
    await tick(next)
  }
  if (to > w.now) await w.advance(to - w.now)
}

/** 本人推 `n` 条同样状态的采样，不带观测时间（不去重）；没收下就抛错。 */
export async function send(w: World, source: string, n = 1, status: 'ok' | 'fail' = 'ok') {
  const code = await push(
    w,
    source,
    Array.from({ length: n }, () => ({ status })),
  )
  if (code !== 200) throw new Error(`推送没有收下：${code}`)
}

/** 某个数据源在 `[from, to)` 里还存着的采样（不管到没到期）：总数与坏的条数。 */
export async function stored(w: World, source: string, from: number, to: number) {
  const rows = await w.sampleRows(
    'SELECT status FROM samples WHERE source = ? AND received_at >= ? AND received_at < ?',
    source,
    from,
    to,
  )
  return { all: rows.length, bad: rows.filter((r) => r.status === 'fail').length }
}

/** 接口与命令行给本人看的：是不是补判。 */
export async function lateShown(w: World, o: OutcomeRecord) {
  const api = await w.api('GET', `/v1/outcomes/${o.record}`)
  const cli = await w.rd(['outcome', 'show', o.record], { json: false })
  if (api.status !== 200 || cli.code !== 0) throw new Error('读成效没有成功')
  const d = api.body?.data
  if (!o.judged) throw new Error('应当已经判定')
  expect(d).toMatchObject({
    id: o.record,
    decision: o.decision,
    state: 'judged',
    judge_on: o.fixed.judge_on,
    judged_on: o.judged.judged_on,
    verdict: o.judged.verdict,
    summary: sentenceOf(o),
  })
  expect(d.days).toEqual(
    o.tallies.map((t) => ({
      date: t.date,
      recorded: true,
      complete: t.complete,
      counted: t.counted,
      bad: t.bad,
      unknown: t.unknown,
      note: t.complete ? null : dayWords(t.date, { ...t, gaps: t.gaps ?? [] }, o.fixed.timezone),
    })),
  )
  expect(
    cli.out.includes(o.record) &&
      cli.out.includes(sentenceOf(o)) &&
      cli.out.includes(dateWords(o.judged.judged_on)),
  ).toBe(true)
  return { api: d.late, cli: cli.out.includes('补判') }
}

/**
 * 把采样文件改回上一版的样子：没有覆盖起点表，也没有"明确给了观测时间"这一列（中枢必须已停）。
 * 返回改完后还有没有这两样，用来证明确实是旧样子。
 */
export async function downgradeObservations(w: World) {
  if (w.hub) throw new Error('改采样文件前要先停中枢')
  const db = await openDatabase(join(raindownPaths(w.home).state, 'observations.db'))
  try {
    db.exec('DROP TABLE coverage')
    db.exec('ALTER TABLE samples DROP COLUMN observed_explicit')
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
      name: string
    }[]
    const columns = db.prepare('PRAGMA table_info(samples)').all() as { name: string }[]
    return {
      coverage: tables.some((t) => t.name === 'coverage'),
      explicit: columns.some((c) => c.name === 'observed_explicit'),
    }
  } finally {
    db.close()
  }
}
