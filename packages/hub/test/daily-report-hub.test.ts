import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type DailyReport,
  loadSource,
  openDatabase,
  raindownPaths,
  renderDailyReport,
  reportShowOp,
  snapshotOf,
} from '@raindown/core'
import { stringify } from 'yaml'
import { observationsPath, openObservations } from '../src/data/observations.ts'
import { openLedger } from '../src/ledger/store.ts'
import type { ProbeService } from '../src/probe/service.ts'
import { probeCron } from '../src/probe/service.ts'
import { createDailyReports, plannedRuns } from '../src/reports/daily.ts'
import { createScheduler } from '../src/scheduler/index.ts'
import { staleNote } from './brain-pages.ts'
import { MemoryChannel, specOf } from './channel-fixtures.ts'
import { WS as DWS, deliveryEnv } from './delivery-fixtures.ts'
import { pageText, setPosts } from './flow-page-fixtures.ts'
import { daily, savePageAt, turn } from './flow-schedule-fixtures.ts'
import { type ProbeTarget, portReleased, startTarget } from './probe-target.ts'
import { cleanRoots, writePrincipal } from './roles-fixtures.ts'
import { FakeClock } from './server-fixtures.ts'
import { startWakeHub, type WakeHub, WS } from './wake-hub-fixtures.ts'

/**
 * 日报在真实中枢里（add-observations-and-triage 第 8 节）：假时钟走完整天（含计划探测），全部正常的一天
 * 零打扰（不进收件箱、不推送、不开任务）；有空档的一天恰好一条条目、一次推送；资料不足；数据过期后
 * 日报还在；看今天到现在不记账本；夏令时那天的应有次数；scheduler"四个命名空间都登记并真实触发"。
 */

const MIN = 60_000
// 下面三条走完整天的用例上限是 240 秒：最长的一条要真的跑近千轮，每轮一次真实 HTTP 探测、一次写采样，外加十次 30 秒清扫，
// 全是实打实的计算。云端 5–17 秒，本机空些时 32 秒，本机负载是核数十倍时实测到过 120 秒。
// 等不到某件事另有 10–30 秒的死线，不靠这个上限发现。
const roots: string[] = []
const hubs: WakeHub[] = []
const targets: ProbeTarget[] = []
afterEach(async () => {
  for (const h of hubs.splice(0)) await h.stop()
  for (const t of targets.splice(0)) {
    await t.close()
    expect(await portReleased(t.port)).toBe(true)
  }
  cleanRoots(roots)
})

const at = (d: number, h = 0, m = 0) => new Date(2026, 11, d, h, m, 0).getTime()

function writeSource(home: string, id: string, body: Record<string, unknown>) {
  mkdirSync(join(raindownPaths(home).config, 'sources'), { recursive: true })
  writeFileSync(
    join(raindownPaths(home).config, 'sources', `${id}.yaml`),
    stringify({ name: id, workspace: WS, origin: 'internal', ...body }),
  )
}

async function target() {
  const t = await startTarget()
  targets.push(t)
  return t
}

/** 起一个带探测的真实中枢；`probes()` 是当前这次启动的探测服务（重启后换新）。 */
async function probeHub(clock: FakeClock, channel = new MemoryChannel()) {
  let probes: ProbeService | undefined
  const h = await startWakeHub(roots, [{ id: 'aa', n: 2 }], {
    clock,
    probe: {
      onReady: (s) => {
        probes = s.probes
      },
    },
    inbox: { watch: false, channels: [specOf(channel)] },
  })
  hubs.push(h)
  return { h, channel, probes: () => probes }
}

/** 等这一刻触发的探测写完（真实网络）。 */
async function settle(probes: () => ProbeService | undefined) {
  const deadline = Date.now() + 10_000
  await Bun.sleep(1)
  while ((probes()?.inflight() ?? 0) > 0) {
    if (Date.now() > deadline) throw new Error('等待探测写完超时')
    await Bun.sleep(2)
  }
}

/** 每 5 分钟一步把假时钟推到 `until`，每步等探测写完。 */
async function runTo(clock: FakeClock, probes: () => ProbeService | undefined, until: number) {
  while (clock.time < until) {
    const step = Math.min(5 * MIN - (clock.time % (5 * MIN)), until - clock.time)
    await clock.advance(step)
    await settle(probes)
  }
}

type Ev = Awaited<ReturnType<WakeHub['events']>>[number]
const reportsOf = (events: Ev[]) =>
  events.filter((e) => e.type === 'report.daily').map((e) => e.payload as DailyReport)

/**
 * 等到 `date` 那天的日报入账（算日报要读文件，和假时钟的推进不同步），返回那时的全部事件。
 * 到点之后读日报都用它，不要直接 `h.events()`；还要等推送的再给 `also`。
 */
async function eventsWithReport(
  h: WakeHub,
  date: string,
  also: (events: Ev[]) => boolean = () => true,
) {
  // 只防真的不来：算一份日报要读几天采样、起 git 读知识库，机器忙时可能要十来秒。等到就走，不影响正常耗时。
  const deadline = Date.now() + 30_000
  for (;;) {
    const events = await h.events()
    if (reportsOf(events).some((r) => r.date === date) && also(events)) return events
    if (Date.now() > deadline) throw new Error(`等待 ${date} 的日报入账超时`)
    await Bun.sleep(5)
  }
}

describe('全部正常的一天零打扰（daily-report"全部正常"，inbox"全部正常的一天"）', () => {
  test('假时钟走两天多：日报都不需要看一眼，收件箱、推送、任务、观察与自动化记录都是 0；有空档的一天恰好一条、一次推送', async () => {
    const clock = new FakeClock(at(19, 23, 59))
    const t = await target()
    const { h, channel, probes } = await probeHub(clock)
    writeSource(h.home, 'site', { probe: { url: t.url(), every_minutes: 5 } })
    // 有一条分诊规则：全部正常时它从不越线。
    writePrincipal(h.home, 'aa', {
      name: '角色 aa',
      kind: 'automated',
      workspaces: [WS],
      can: [],
      automation: [
        {
          id: 'site-down',
          when: { on: 'data', source: 'site' },
          if: { check: 'consecutive_failures', n: 3 },
          // biome-ignore lint/suspicious/noThenProperty: then 是规则里定死的字段名
          then: { open: 'triage', goal: '看一下 {source}' },
        },
      ],
    })
    await h.restart()
    // 装好那天（19 日）只跑了 1 分钟、没有采样：第一份日报写资料不足，但单凭这一条不进收件箱、不推送。
    await runTo(clock, probes, at(20, 8, 31))
    const first = await eventsWithReport(h, '2026-12-19')
    expect(reportsOf(first).map((r) => [r.date, r.insufficient, r.attention])).toEqual([
      ['2026-12-19', true, false],
    ])
    expect(renderDailyReport(reportsOf(first)[0] as DailyReport).includes('资料不足')).toBe(true)
    const count = (events: Ev[], p: (e: Ev) => boolean) => events.filter(p).length
    const tally = (events: Ev[]) => ({
      items: count(events, (e) => e.type === 'inbox.item_created'),
      // 新发的推送（旧条目被取代后改写原消息不算新推送）。
      pushed: count(events, (e) => e.type === 'inbox.pushed' && e.payload.op === 'send'),
      sent: channel.sent.length,
      tasks: count(events, (e) => e.type === 'task.created'),
      observations: count(events, (e) => e.type.startsWith('observation.')),
      automation: count(events, (e) => e.type === 'automation.fired'),
    })
    expect(tally(first)).toEqual({
      items: 0,
      pushed: 0,
      sent: 0,
      tasks: 0,
      observations: 0,
      automation: 0,
    })

    // 20、21 两天全部正常（含计划探测）：两份日报，收件箱、推送、任务、观察与自动化记录都不增加。
    await runTo(clock, probes, at(22, 8, 31))
    const events = await eventsWithReport(h, '2026-12-21')
    const reports = reportsOf(events)
    expect(reports.map((r) => [r.date, r.attention, r.insufficient])).toEqual([
      ['2026-12-19', false, true],
      ['2026-12-20', false, false],
      ['2026-12-21', false, false],
    ])
    const day = reports[2]?.sources[0]
    const planned = day?.kind === 'probe' ? day.planned : null
    expect([day?.kind, planned?.ok, planned?.fail, day?.expected, day?.gaps]).toEqual([
      'probe',
      288,
      0,
      288,
      [],
    ])
    expect(renderDailyReport(reports[2] as DailyReport).includes('这一天一切正常')).toBe(true)
    expect(tally(events)).toEqual(tally(first))

    // 正对照：22 日 14:00–15:00 停机（停机错过的探测不补），23 日 08:30 恰好多一条日报条目、一次推送。
    await runTo(clock, probes, at(22, 14, 0) + 1000)
    await h.hub.stop()
    clock.time = at(22, 15, 0) + 1000
    await h.restart()
    await runTo(clock, probes, at(23, 8, 31))
    const after = await eventsWithReport(h, '2026-12-22', (all) =>
      all.some((e) => e.type === 'inbox.pushed'),
    )
    expect(tally(after)).toEqual({ ...tally(first), items: 1, pushed: 1, sent: 1 })
    const items = after.filter((e) => e.type === 'inbox.item_created')
    expect(items.map((e) => e.payload.item_id)).toEqual(['rpt.2026-12-22'])
    expect(channel.sentIds()).toEqual([['rpt.2026-12-22']])
    const body = String(items[0]?.payload.body)
    expect([
      body.includes('14:00 到 15:05 没有数据'),
      body.includes('停机'),
      body.includes('/ui/reports/2026-12-22'),
    ]).toEqual([true, false, true])
    expect(reportsOf(after).at(-1)?.attention_reasons).toEqual(['gap'])
  }, 240_000)
})

describe('资料不足、数据过期后日报还在、看今天到现在（daily-report）', () => {
  test('中午换成空库：资料不足、进收件箱；停 3 天补算也是资料不足；5 天前的日报在采样清除后照常显示；--today 不记账本', async () => {
    const clock = new FakeClock(at(19, 23, 59))
    const t = await target()
    const { h, probes } = await probeHub(clock)
    writeSource(h.home, 'site', { retention_days: 2, probe: { url: t.url(), every_minutes: 5 } })
    await h.restart()
    // 20 日中间停两小时，留一段没有数据的时段。
    await runTo(clock, probes, at(20, 14, 0) + 1000)
    await h.hub.stop()
    clock.time = at(20, 16, 0) + 1000
    await h.restart()
    // 21 日中午采样文件换成空库，下午继续正常采样。
    await runTo(clock, probes, at(21, 12, 0) + 1000)
    await h.hub.stop()
    const obs = observationsPath(h.home)
    for (const f of [obs, `${obs}-wal`, `${obs}-shm`]) rmSync(f, { force: true })
    await h.restart()
    await runTo(clock, probes, at(22, 8, 31))
    let events = await eventsWithReport(h, '2026-12-21')
    const byDate = (d: string) => reportsOf(events).find((r) => r.date === d)
    const d20 = byDate('2026-12-20')
    const d21 = byDate('2026-12-21')
    expect([d20?.attention_reasons, d20?.insufficient]).toEqual([['gap'], false])
    expect([
      d21?.attention,
      d21?.insufficient,
      d21?.attention_reasons.includes('insufficient'),
    ]).toEqual([true, true, true])
    const text21 = renderDailyReport(d21 as DailyReport)
    expect([text21.includes('资料不足'), text21.includes('一切正常')]).toEqual([true, false])
    const items = () =>
      events.filter((e) => e.type === 'inbox.item_created').map((e) => e.payload.item_id)
    expect(items()).toEqual(['rpt.2026-12-20', 'rpt.2026-12-21'])

    // 另一次：22 日 09:00 停到 25 日 10:00，补算 24 日：资料不足、进收件箱，不写一切正常。
    await runTo(clock, probes, at(22, 9, 0))
    await h.hub.stop()
    clock.time = at(25, 10, 0)
    await h.restart()
    await clock.advance(MIN)
    await settle(probes)
    events = await eventsWithReport(h, '2026-12-24')
    const d24 = byDate('2026-12-24')
    expect([d24?.planned_at, d24?.insufficient, d24?.attention]).toEqual([
      new Date(at(25, 8, 30)).toISOString(),
      true,
      true,
    ])
    expect(renderDailyReport(d24 as DailyReport).includes('一切正常')).toBe(false)
    expect(items()).toEqual(['rpt.2026-12-20', 'rpt.2026-12-21', 'rpt.2026-12-24'])

    // 保留 2 天：20 日的采样已清除，5 天前的日报照常显示那天的次数与没有数据的时段。
    const db = await openDatabase(observationsPath(h.home))
    const left = (
      db.prepare('SELECT COUNT(*) AS n FROM samples WHERE received_at < ?').get(at(21)) as {
        n: number
      }
    ).n
    db.close()
    expect(left).toBe(0)
    const shown = await h.call('GET', '/v1/reports/daily?date=2026-12-20', h.userToken)
    expect([shown.status, shown.body.data.stored]).toEqual([200, true])
    expect(shown.body.data.report).toEqual(d20)
    const page = renderDailyReport(shown.body.data.report)
    expect([page.includes('14:00 到 16:05 没有数据'), /计划探测 \d+ 次正常/.test(page)]).toEqual([
      true,
      true,
    ])

    // 看今天到现在：有今天的次数，账本没有新事件；命令行同样。
    await runTo(clock, probes, at(25, 11, 0))
    const before = (await h.events()).length
    const today = await h.call('GET', '/v1/reports/daily?today=true', h.userToken)
    const cli = {
      home: h.home,
      actor: 'user',
      via: 'cli' as const,
      token: h.userToken,
      fetch: (req: Request) =>
        fetch(new Request(req.url.replace(/^https?:\/\/[^/]+/, h.hub.url), req)),
    }
    const shownToday = await reportShowOp.run({ today: true }, cli)
    const human = shownToday.ok ? String(reportShowOp.human?.(shownToday.data)) : ''
    expect([
      today.status,
      today.body.data.stored,
      today.body.data.report.date,
      today.body.data.report.sources[0].planned.ok,
      human.startsWith('今天（2026-12-25）到现在'),
    ]).toEqual([200, false, '2026-12-25', 11, true])
    expect((await h.events()).length).toBe(before)
  }, 240_000)
})

describe('夏令时那天的应有次数（D16"日期按中枢本地时区"）', () => {
  const zone = process.env.TZ
  afterEach(() => {
    if (zone === undefined) delete process.env.TZ
    else process.env.TZ = zone
  })

  test('纽约时间：短的一天 23 小时、长的一天 25 小时；应有次数与调度器真实触发次数一致（定时库不在重复的一小时里再触发）', async () => {
    process.env.TZ = 'America/New_York'
    const day = (y: number, m: number, d: number) => new Date(y, m, d).getTime()
    const short = [day(2026, 2, 8), day(2026, 2, 9)] as const
    const long = [day(2026, 10, 1), day(2026, 10, 2)] as const
    expect([(short[1] - short[0]) / 3_600_000, (long[1] - long[0]) / 3_600_000]).toEqual([23, 25])
    expect([plannedRuns(5, ...short), plannedRuns(5, ...long), plannedRuns(60, ...long)]).toEqual([
      276, 288, 24,
    ])
    // 调度器同一个表达式在长的一天里真实触发几次。
    const root = mkdtempSync(join(tmpdir(), 'raindown-dst-'))
    roots.push(root)
    const ledger = await openLedger(join(root, 'ledger.db'))
    const clock = new FakeClock(long[0] - 1000)
    const scheduler = createScheduler({ ledger, clock })
    const fired: number[] = []
    scheduler.setInternalRules('probe:', [
      { id: 'probe:dst', cron: probeCron(5), onFire: (p) => void fired.push(p.getTime()) },
    ])
    await clock.advance(long[1] - long[0])
    scheduler.stop()
    ledger.close()
    expect(fired.filter((t) => t >= long[0] && t < long[1]).length).toBe(plannedRuns(5, ...long))
  })
})

/** 带单调时钟的假时钟（打开睡眠检测），统计 1 秒的重复计时：同时存在几个、一共建了几次。 */
class CountingClock extends FakeClock {
  monotonic = () => this.time
  private live = new Map<number, number>()
  private seq = 0
  maxLiveSecond = 0
  createdSecond = 0
  override setTimeout(callback: () => void | Promise<void>, delayMs: number) {
    const id = ++this.seq
    this.live.set(id, delayMs)
    if (delayMs === 1000) {
      this.createdSecond++
      const n = [...this.live.values()].filter((d) => d === 1000).length
      this.maxLiveSecond = Math.max(this.maxLiveSecond, n)
    }
    const cancel = super.setTimeout(async () => {
      this.live.delete(id)
      await callback()
    }, delayMs)
    return () => {
      this.live.delete(id)
      cancel()
    }
  }
}

describe('四个命名空间都登记并真实触发（scheduler）', () => {
  test('2 个探测、1 条每日定时规则、1 页每日做法、日报、采样清除各自按间隔触发；每秒的检查只有一个重复计时', async () => {
    const start = at(21, 8, 0) + 30_000
    const clock = new CountingClock(start)
    const a = await target()
    const b = await target()
    const { h, probes } = await probeHub(clock)
    writeSource(h.home, 'demo-site', { probe: { url: a.url(), every_minutes: 5 } })
    writeSource(h.home, 'other-site', { probe: { url: b.url(), every_minutes: 5 } })
    writeSource(h.home, 'feed', { retention_days: 2, writers: [] })
    writePrincipal(h.home, 'aa', {
      name: '角色 aa',
      kind: 'automated',
      workspaces: [WS, 'ws/global'],
      can: [],
      automation: [
        {
          id: 'morning',
          when: { on: 'schedule', daily_at: '09:00', workspace: WS },
          if: { check: 'knowledge_signals' },
          // biome-ignore lint/suspicious/noThenProperty: then 是规则里定死的字段名
          then: { open: 'task', goal: '整理昨天的情况' },
        },
      ],
    })
    const page = daily()
    await savePageAt(h.home, page.id, pageText(page), start - MIN)
    setPosts(h.home, WS, page.posts)
    turn(h.home, page.id, start, WS)
    staleNote(h.home, 'old', WS)
    // 一条两天前收到、08:05 过期的采样（另开一个连接写入）：启动时的清除留着它，09:07 的定时清除删掉它。
    const feed = await loadSource(h.home, 'feed')
    if (!feed.ok) throw new Error(feed.error.code)
    const writer = await openObservations(observationsPath(h.home), {
      now: () => start - 2 * 24 * 60 * MIN + 5 * MIN,
    })
    writer.write(
      { ...snapshotOf(feed.data), retention_days: 2, max_samples: feed.data.max_samples },
      'user',
      [{ status: 'ok' }],
    )
    writer.close()
    await h.restart()
    const feedRows = async () => {
      const db = await openDatabase(observationsPath(h.home))
      try {
        return (
          db.prepare("SELECT COUNT(*) AS n FROM samples WHERE source = 'feed'").get() as {
            n: number
          }
        ).n
      } finally {
        db.close()
      }
    }
    expect(await feedRows()).toBe(1)
    const createdBefore = clock.createdSecond
    const end = at(22, 9, 10)
    // 21 日 09:00 开的任务结束后，22 日 09:00 才会再开（分组里有没结束的任务时不开）。
    await runTo(clock, probes, at(21, 9, 10))
    // 做法页自己开始的也建了任务，要的是规则开的那张。
    const byRule = (e: Ev) => e.type === 'automation.fired' && e.payload.outcome === 'opened'
    const opened = (await eventsWithReport(h, '2026-12-20', (all) => all.some(byRule))).find(byRule)
    const cancel = await h.call('POST', `/v1/tasks/${opened?.payload.task}/cancel`, h.userToken, {})
    staleNote(h.home, 'older', WS)
    expect(cancel.status).toBe(200)
    await runTo(clock, probes, end)
    const fired = (all: Ev[]) => all.filter((e) => e.type === 'automation.fired')
    const events = await eventsWithReport(h, '2026-12-21', (all) => fired(all).length >= 2)
    const fires = plannedRuns(5, start, end + 1)
    expect([a.requests.length, b.requests.length]).toEqual([fires, fires])
    expect(
      fired(events).map((e) => [e.payload.rule, e.payload.outcome, e.payload.planned_at]),
    ).toEqual([
      ['morning', 'opened', new Date(at(21, 9, 0)).toISOString()],
      ['morning', 'opened', new Date(at(22, 9, 0)).toISOString()],
    ])
    // 做法页也到点就开；第二天那次还没人来做完，所以记没开成。
    expect(
      events.flatMap((e) =>
        e.type === 'flow.started' || e.type === 'flow.missed'
          ? [[e.type, e.payload.key, e.payload.reason]]
          : [],
      ),
    ).toEqual([
      ['flow.started', 'every:daily-check:2026-12-21T09:00', undefined],
      ['flow.missed', 'every:daily-check:2026-12-22T09:00', 'still_running'],
    ])
    expect(reportsOf(events).map((r) => [r.date, r.planned_at])).toEqual([
      ['2026-12-20', new Date(at(21, 8, 30)).toISOString()],
      ['2026-12-21', new Date(at(22, 8, 30)).toISOString()],
    ])
    expect(await feedRows()).toBe(0)
    // 每秒的检查：任何时刻只有一个 1 秒的重复计时，一秒建一次。
    const seconds = (end - start) / 1000
    expect(clock.maxLiveSecond).toBe(1)
    expect(Math.abs(clock.createdSecond - createdBefore - seconds) <= 2).toBe(true)
  }, 240_000)
})

describe('设置有问题的数据源（daily-report"数据源设置写坏"）', () => {
  test('写坏的数据源单列标识、进收件箱，不带文件内容；好的不列；修好后第二天不再出现', async () => {
    const e = await deliveryEnv()
    try {
      const dir = join(raindownPaths(e.home).config, 'sources')
      mkdirSync(dir, { recursive: true })
      const good = stringify({ name: '官网', workspace: DWS, origin: 'internal', writers: [] })
      writeFileSync(join(dir, 'site.yaml'), good)
      // 写坏的文件里有一段文字，日报只写标识，不能带出它。
      const marker = ['RD', 'BROKEN', 'FILE', '原文'].join('-')
      writeFileSync(join(dir, 'broken.yaml'), `name: [${marker}\n`)
      const day = 24 * 60 * MIN
      const planned = e.clock.peek() + day
      expect(await e.reports.fire(planned)).toBe(true)
      const first = e.reports.latest()
      const item = e.store.listInboxItems({ state: 'open' }).find((i) => i.id.startsWith('rpt.'))
      const event = e.store
        .eventsAfter(0, undefined, 100_000)
        .find((x) => x.type === 'report.daily')
      expect([
        first?.invalid_sources,
        first?.attention_reasons.includes('invalid_source'),
        first?.sources.map((s) => s.id),
        item?.body.includes('- broken：设置有问题，读不出来，没法知道这一天监测得怎样'),
        JSON.stringify(event).includes(marker),
        String(item?.body).includes(marker),
      ]).toEqual([['broken'], true, ['site'], true, false, false])
      // 修好后第二天：不再列出。
      writeFileSync(join(dir, 'broken.yaml'), good.replace('官网', '修好了'))
      expect(await e.reports.fire(planned + day)).toBe(true)
      const second = e.reports.latest()
      expect([
        second?.invalid_sources,
        second?.attention_reasons.includes('invalid_source'),
        second?.sources.map((s) => s.id).sort(),
      ]).toEqual([[], false, ['broken', 'site']])
    } finally {
      e.cleanup()
    }
  })
})

test('日报条目写失败整批回滚，两个实例同时补算只成功一次，回拨不取代新日期', async () => {
  const e = await deliveryEnv()
  try {
    const dir = join(raindownPaths(e.home).config, 'sources')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'broken.yaml'), 'name: [')
    const planned = at(22, 8, 30)
    const options = { home: e.home, clock: { now: () => planned }, ledger: e.store }
    const failWrite = createDailyReports({
      ...options,
      ledger: {
        ...e.store,
        appendMany: (batch, opts) => {
          const item = batch.find((d) => d.type === 'inbox.item_created')
          if (!item) throw new Error('没有同批日报条目')
          return e.store.appendMany([...batch, item], opts)
        },
      },
    })
    expect(await failWrite.fire(planned)).toBe(false)
    expect(e.store.latestDailyReport()).toBeNull()
    expect(e.store.getInboxItem('rpt.2026-12-21')).toBeNull()
    const a = createDailyReports(options)
    const b = createDailyReports(options)
    expect((await Promise.all([a.fire(planned), b.fire(planned)])).sort()).toEqual([false, true])
    expect(e.store.eventsAfter(0).filter((e) => e.type === 'report.daily')).toHaveLength(1)
    expect(await b.fire(at(21, 8, 30))).toBe(true)
    expect(e.store.getInboxItem('rpt.2026-12-21')?.state).toBe('open')
  } finally {
    e.cleanup()
  }
})
