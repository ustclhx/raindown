import { expect } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type DataSource,
  git,
  type OutcomeTallied,
  probeCriteriaDigest,
  raindownPaths,
  readSourceSync,
  snapshotOf,
} from '@raindown/core'
import { stringify } from 'yaml'
import { internalHeaderOf } from '../../core/test/helpers.ts'
import { type NewSample, openObservations } from '../src/data/observations.ts'
import { createDailyReports, type DailyReports } from '../src/reports/daily.ts'
import { deliveryEnv, OTHER_WS, WS } from './delivery-fixtures.ts'

/**
 * 决策成效第 5 节的中枢测试夹具：真实账本、真实采样库、真实 `brain` 仓库，假时钟（本机时区）。
 * 决策直接写文件再提交（与本人在磁盘上手改提交是同一条路），日报按计划时刻触发。
 */

export { OTHER_WS, WS }
export const MIN = 60_000

/** 2026 年某月某日的本地时刻（月份从 1 起）。 */
export const at = (d: number, h = 0, m = 0, month = 12) =>
  new Date(2026, month - 1, d, h, m, 0).getTime()
/** 12 月 d 日的日历日。 */
export const dec = (d: number) => `2026-12-${String(d).padStart(2, '0')}`

export type OutcomeEnv = Awaited<ReturnType<typeof outcomeEnv>>

export interface DecisionSpec {
  workspace?: string
  title?: string
  status?: string
  decided_on?: string
  sources?: string[]
  judge_on?: string
  measure?: Record<string, unknown> | null
}

export const failRate = (over: Record<string, unknown> = {}) => ({
  metric: 'fail_rate',
  source: 'site',
  baseline: 5,
  target: 2,
  observe_days: 1,
  min_samples: 100,
  ...over,
})

export async function outcomeEnv(opts: Parameters<typeof deliveryEnv>[0] = {}) {
  const e = await deliveryEnv(opts)
  let now = at(20, 9)
  const dir = mkdtempSync(join(tmpdir(), 'raindown-outcomes-'))
  const obs = await openObservations(join(dir, 'observations.db'), { now: () => now })
  let open = true
  const logs: string[] = []
  const logger = {
    warn: (m: string, x?: unknown) => {
      logs.push(`${m} ${JSON.stringify(x ?? '')}`)
    },
  }
  const reports: DailyReports = createDailyReports({
    ledger: e.store,
    clock: { now: () => now },
    home: e.home,
    observations: () => (open ? obs : null),
    logger,
  })

  const sourcesDir = join(raindownPaths(e.home).config, 'sources')
  function writeSource(id: string, body: Record<string, unknown>, workspace = WS) {
    mkdirSync(sourcesDir, { recursive: true })
    writeFileSync(
      join(sourcesDir, `${id}.yaml`),
      stringify({ name: `数据源 ${id}`, workspace, origin: 'internal', ...body }),
    )
  }
  /** 写一个读不出来的数据源文件：日报要看一眼，会生成日报条目。 */
  function breakSource() {
    mkdirSync(sourcesDir, { recursive: true })
    writeFileSync(join(sourcesDir, 'broken.yaml'), 'name: [')
  }
  const pushSource = (id = 'site', every = 10, over: Record<string, unknown> = {}, ws = WS) =>
    writeSource(id, { expect_every_minutes: every, ...over }, ws)
  const probeSource = (id = 'site', every = 5, url = 'http://127.0.0.1:1/health', ws = WS) =>
    writeSource(id, { probe: { url, every_minutes: every } }, ws)
  function sourceOf(id: string, ws = WS): DataSource {
    const r = readSourceSync(e.home, id, [WS, OTHER_WS, ws])
    if (r.state !== 'ok') throw new Error(`数据源 ${id} 读不出来`)
    return r.source
  }

  const brain = join(e.home, 'brain')
  const pathOf = (id: string) => join(brain, `${id}.md`)
  /** 写一条决策文件（不提交）。`measure: null` 表示不写度量与判定日。 */
  function writeDecision(id: string, s: DecisionSpec = {}) {
    const header: Record<string, unknown> = internalHeaderOf('decision', {
      workspace: s.workspace ?? WS,
      title: s.title ?? `决策 ${id}`,
      decided_on: s.decided_on ?? '2026-12-01',
      status: s.status ?? 'approved',
      ...(s.sources ? { sources: s.sources } : {}),
    })
    if (s.measure !== null) {
      header.measure = s.measure ?? failRate()
      header.judge_on = s.judge_on ?? dec(23)
    }
    mkdirSync(join(pathOf(id), '..'), { recursive: true })
    writeFileSync(pathOf(id), `---\n${stringify(header)}---\n正文\n`)
  }
  async function commit() {
    expect((await git(brain, ['add', '-A'])).code).toBe(0)
    const c = await git(brain, [
      '-c',
      'user.name=test',
      '-c',
      'user.email=test@example.invalid',
      'commit',
      '-qm',
      'x',
      '--allow-empty',
    ])
    expect(c.code).toBe(0)
  }
  async function decision(id: string, s: DecisionSpec = {}) {
    writeDecision(id, s)
    await commit()
  }
  async function removeDecision(id: string) {
    rmSync(pathOf(id))
    await commit()
  }

  /** 写一条采样，收到时间就是此刻的假时钟。 */
  function write(id: string, writer: 'key' | 'user' | 'hub' | 'role', sample: NewSample, ws = WS) {
    const s = sourceOf(id, ws)
    obs.write(
      {
        ...snapshotOf(s),
        retention_days: s.retention_days,
        max_samples: s.max_samples,
      },
      writer,
      [sample],
    )
  }
  /**
   * 推送：从 `from` 到 `to`（不含）每 `stepMs` 一条，`bad(i, t)` 为真的写 fail；接入密钥写。
   */
  function push(
    id: string,
    from: number,
    to: number,
    stepMs: number,
    bad: (i: number, t: number) => boolean = () => false,
    ws = WS,
  ) {
    let i = 0
    for (let t = from; t < to; t += stepMs, i++) {
      now = t
      write(id, 'key', { status: bad(i, t) ? 'fail' : 'ok' }, ws)
    }
  }
  /** 计划探测：每 `every` 分钟一次，判据按当前数据源文件算（`criteria` 可改写）。 */
  function probe(
    id: string,
    from: number,
    to: number,
    every: number,
    o: {
      bad?: (i: number, t: number) => boolean
      criteria?: (t: number) => string
      manual?: boolean
    } = {},
  ) {
    const s = sourceOf(id)
    const criteria = s.probe ? probeCriteriaDigest(s.probe) : ''
    let i = 0
    for (let t = from; t < to; t += every * MIN, i++) {
      now = t
      const fail = o.bad?.(i, t) ?? false
      write(id, 'hub', {
        status: fail ? 'fail' : 'ok',
        probe: {
          code: fail ? 'http_503' : 'ok',
          manual: o.manual === true,
          every_minutes: every,
          criteria: o.criteria?.(t) ?? criteria,
        },
      })
    }
  }

  /** 按 12 月 d 日 h:m 的计划时刻算一份日报；时钟停在 `clock`（缺省就是计划时刻）。 */
  async function fire(
    d: number,
    o: { h?: number; m?: number; clock?: number; month?: number } = {},
  ) {
    const planned = at(d, o.h ?? 8, o.m ?? 30, o.month ?? 12)
    now = o.clock ?? planned
    return reports.fire(planned)
  }

  const types = () => e.store.eventsAfter(0, undefined, 1_000_000).map((x) => x.type)
  const ofType = (t: string) =>
    e.store.eventsAfter(0, undefined, 1_000_000).filter((x) => x.type === t)
  const fixedOf = (decisionId: string) =>
    e.store
      .eventsAfter(0, undefined, 1_000_000)
      .filter((x) => x.type === 'outcome.fixed')
      .map((x) => x.payload as { record: string; decision: string })
      .filter((p) => p.decision === decisionId)
  const tallies = (record: string): OutcomeTallied[] => e.store.talliesOf(record)
  const outcomeItems = () =>
    e.store.listInboxItems({ source: 'outcome', limit: -1 }).map((i) => ({
      id: i.id,
      state: i.state,
      title: i.title,
      body: i.body,
      level: i.level,
      reason: i.closed?.reason ?? null,
    }))

  return {
    ...e,
    obs,
    logs,
    reports,
    now: () => now,
    setNow: (t: number) => {
      now = t
    },
    setOpen: (v: boolean) => {
      open = v
    },
    brain,
    writeSource,
    breakSource,
    pushSource,
    probeSource,
    sourceOf,
    writeDecision,
    commit,
    decision,
    removeDecision,
    write,
    push,
    probe,
    fire,
    types,
    ofType,
    fixedOf,
    tallies,
    outcomeItems,
    cleanup: () => {
      obs.close()
      rmSync(dir, { recursive: true, force: true })
      return e.cleanup()
    },
  }
}
