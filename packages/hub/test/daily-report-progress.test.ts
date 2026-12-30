import { afterEach, expect, test } from 'bun:test'
import {
  ok,
  ownerOnlyEvent,
  type ProgressAlert,
  type ProgressView,
  renderDailyReport,
  reportAllClear,
} from '@raindown/core'
import { createElement } from 'react'
import { type HeldBot, takeProblem, takeSnapshot } from '../src/bot-progress/held.ts'
import { progressAlerts } from '../src/bot-progress/view.ts'
import { createDailyReports } from '../src/reports/daily.ts'
import type { ProjectNames } from '../src/ui/project-names.ts'
import { fragment } from '../src/ui/render.ts'
import { ReportPage } from '../src/ui/report-views.tsx'
import { inShell } from './bare-page.ts'
import { botDetail, type FakeBots, fakeBots } from './bot-fixtures.ts'
import { deliveryEnv } from './delivery-fixtures.ts'
import { mainOf } from './shell-html.ts'
import { visibleText, webWordingProblems } from './web-wording.ts'

/** 日报里的平台进度（add-platform-progress D3、D7）：连续半小时以上没读成，每次故障提一次。 */

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
})

/** 12 月 d 日 08:30 算前一天的日报。 */
const at = (d: number, h = 8, m = h === 8 ? 30 : 0) => new Date(2026, 11, d, h, m, 0).getTime()
const iso = (ms: number) => new Date(ms).toISOString()
const dateOf = (d: number) => `2026-12-${String(d - 1).padStart(2, '0')}`

const outage = (since: number, until: number | null, o: Partial<ProgressAlert> = {}) => ({
  key: `demo-bot:progress:${iso(since)}`,
  bot: 'demo-bot',
  name: '示例机器人',
  platform: '示例平台',
  since: iso(since),
  until: until === null ? null : iso(until),
  last_success_at: iso(since - 60_000),
  ...o,
})

type Sources = Pick<ProgressView, 'bots' | 'registrations_unreadable'>
const NONE: Sources = { bots: [], registrations_unreadable: false }
const DEMO: Sources = {
  bots: [
    {
      id: 'demo-bot',
      name: '示例机器人',
      platform: '示例平台',
      last_success_at: null,
      problem: null,
      failing_since: null,
    },
  ],
  registrations_unreadable: false,
}

async function rig() {
  const e = await deliveryEnv({ roles: true })
  cleanups.push(e.cleanup)
  const asked: { from: number; to: number; now: number }[] = []
  return {
    e,
    asked,
    async fire(d: number, alerts?: ProgressAlert[], bots?: FakeBots, sources = NONE) {
      const reports = createDailyReports({
        ledger: e.store,
        clock: { now: () => at(d) },
        ...(bots ? { bots: bots.service } : {}),
        ...(alerts
          ? {
              progress: {
                alerts: async (o) => {
                  asked.push(o)
                  return alerts
                },
                view: async () => sources,
              },
            }
          : {}),
      })
      expect(await reports.fire(at(d))).toBe(true)
      const report = e.store.dailyReport(dateOf(d))
      if (!report) throw new Error('没有入账')
      return {
        report,
        text: renderDailyReport(report),
        item: e.store.getInboxItem(`rpt.${dateOf(d)}`),
      }
    },
  }
}

test('一直没好的只提一次，第二天不重复，但也不说一切正常；好了以后恢复原样', async () => {
  const r = await rig()
  const still = outage(at(20, 10), null)
  const first = await r.fire(21, [still])
  expect(first.text).toMatch(
    /示例机器人（demo-bot）在 示例平台 上：从 12 月 20 日 10:00 起一直没读到/,
  )
  // 只写在日报里：单凭它不进收件箱、不推送。
  expect([first.report.attention, first.item]).toEqual([false, null])
  expect(reportAllClear(first.report)).toBe(false)
  // 写着名字，这条事件只给本人；没有这一节的日报照旧。
  const seen = () =>
    ownerOnlyEvent(r.e.store.latestEvent(undefined, 'report.daily') ?? { type: '', payload: null })
  expect(seen()).toBe(true)
  const second = await r.fire(22, [still])
  expect(second.text).not.toContain('示例机器人')
  expect(second.text).not.toContain('一切正常')
  const fine = await r.fire(23, [])
  expect(fine.report.progress).toBeUndefined()
  expect(seen()).toBe(false)
  expect(reportAllClear(fine.report)).toBe(true)
})

test('写日报时已经恢复的也提一次；跨天的同一次不重复，另一次照提', async () => {
  const r = await rig()
  const one = outage(at(20, 23, 30), at(21, 1))
  expect((await r.fire(21, [one])).text).toContain('没读到，那次已经恢复。')
  expect((await r.fire(22, [one])).text).not.toContain('示例机器人')
  const again = await r.fire(23, [outage(at(22, 9), at(22, 11), { last_success_at: null })])
  expect(again.text).toContain('12 月 22 日 09:00 到 12 月 22 日 11:00 没读到')
})

test('从没读到过的写明"还没有读到过"', async () => {
  const r = await rig()
  const { text } = await r.fire(21, [outage(at(20, 9), null, { last_success_at: null })])
  expect(text).toContain('还没有读到过')
  // 登记写坏、又从没读成过：看不出是哪个平台。
  const o = { name: 'demo-bot', platform: null, last_success_at: null }
  expect((await r.fire(22, [outage(at(21, 9), null, o)])).text).toContain('- demo-bot 在平台上：从')
})

test('中间缺了几天：从上一份日报之后算起', async () => {
  const r = await rig()
  await r.fire(18, [])
  await r.fire(21, [])
  expect(r.asked[1]).toEqual({ from: at(18, 0, 0), to: at(21, 0, 0), now: at(21) })
})

test('因为别的事进收件箱时只写有几个，不带名字；带这一节的事件只给本人', async () => {
  const r = await rig()
  // 存档里有新情况，这份日报要看一眼。
  const bots = fakeBots([botDetail('demo-bot', { bot: { name: '示例机器人' } })])
  bots.alerts = () =>
    ok([{ key: 'k', bot: 'demo-bot', name: '示例机器人', kind: 'secret', path: 'a.md' }])
  const daily = await r.fire(21, [outage(at(20, 9), null)], bots)
  expect(daily.item?.body).toContain('平台上的进度：有 1 个 bot 连续半小时以上没读到')
  expect(`${daily.item?.title}${daily.item?.body}`).not.toMatch(/示例机器人|demo-bot|示例平台/)
  const event = r.e.store.latestEvent(undefined, 'report.daily')
  if (!event) throw new Error('没有事件')
  expect(ownerOnlyEvent(event)).toBe(true)
  expect(daily.report.progress?.failing).toBe(1)
})

test('日报页：有这一节时逐条列出，名字当普通文字', async () => {
  const r = await rig()
  const { report } = await r.fire(21, [outage(at(20, 9), null, { name: '<img src=x>' })])
  const html = fragment(
    inShell(
      createElement(ReportPage, {
        model: {
          date: report.date,
          today: false,
          report,
          prev: null,
          next: null,
          latest: null,
          reportTime: '08:30',
          projects: { of: (ref: string) => ref } as ProjectNames,
          names: new Map(),
          titles: new Map(),
          questions: new Map(),
          changes: new Map(),
          pages: new Map(),
          outcomes: new Map(),
        },
      }),
    ),
  )
  expect(webWordingProblems(html)).toEqual([])
  expect(mainOf(html)).not.toContain('<img')
  expect(visibleText(html)).toContain(
    '（demo-bot）在 示例平台 上：从 12 月 20 日 09:00 起一直没读到',
  )
})

test('恢复以后又坏：不说现在已经恢复；坏满半小时改写成一直没读到', async () => {
  const read = (old: HeldBot | undefined, t: number) =>
    takeSnapshot(
      old,
      '示例机器人',
      { platform: '示例平台', read_at: iso(t), open: [], closed: [] },
      t,
    )
  const fail = (old: HeldBot, t: number) =>
    takeProblem(
      old,
      { name: '示例机器人', platform: '示例平台' },
      { reason: 'timeout', command: 'open' },
      t,
    )
  const recovered = read(fail(read(undefined, at(21, 14)), at(21, 15)), at(21, 16))
  const alertsFor = (held: HeldBot) =>
    progressAlerts(
      [
        {
          status: {
            id: 'demo-bot',
            name: held.name,
            platform: held.platform,
            last_success_at: held.last_success_at,
            problem: held.problem,
            failing_since: held.failing_since,
          },
          held,
        },
      ],
      { from: at(21, 0, 0), to: at(22, 0, 0), now: at(22) },
    )
  const short = await (await rig()).fire(22, alertsFor(fail(recovered, at(22, 8, 20))))
  expect(short.text).toContain(
    '12 月 21 日 15:00 到 12 月 21 日 16:00 没读到，那次已经恢复。现在读不读得到，到看板看。',
  )
  expect(short.text).not.toMatch(/现在已经恢复|不用处理/)
  const long = await (await rig()).fire(22, alertsFor(fail(recovered, at(22, 7, 30))))
  expect(long.text).toContain('从 12 月 22 日 07:30 起一直没读到')
  expect(long.text).not.toContain('恢复')
})

test('推送按不同的 bot 计数：同一个 bot 的两次故障算一个', async () => {
  const r = await rig()
  const bots = fakeBots([botDetail('demo-bot', { bot: { name: '示例机器人' } })])
  bots.alerts = () =>
    ok([{ key: 'k', bot: 'demo-bot', name: '示例机器人', kind: 'secret', path: 'a.md' }])
  const daily = await r.fire(
    21,
    [
      outage(at(20, 9), at(20, 10)),
      outage(at(20, 12), at(20, 13)),
      outage(at(20, 12), null, { key: 'other', bot: 'other-bot' }),
    ],
    bots,
    DEMO,
  )
  expect(daily.report.progress?.new).toHaveLength(3)
  expect(daily.item?.body).toContain('有 2 个 bot 连续半小时以上没读到')
  // 推送里也写明平台上的事要到看板看，但不带名字。
  expect(daily.item?.body).toContain('bot 平台上有没有事在等你，请到看板看。')
  expect(`${daily.item?.title}${daily.item?.body}`).not.toMatch(/示例机器人|demo-bot|示例平台/)
})

test.each([
  ['登记了平台进度', DEMO],
  ['登记目录读不了', { bots: [], registrations_unreadable: true }],
] as const)('%s：结论只说 Raindown 里的，平台上的请到看板看', async (_, sources) => {
  const r = await rig()
  const { report, text } = await r.fire(21, [], undefined, sources as Sources)
  expect(reportAllClear(report)).toBe(true)
  expect(text).toContain('这一天 Raindown 里一切正常：')
  expect(text).toContain('现在 Raindown 里没有在等你的事。bot 平台上有没有事在等你，请到看板看。')
  expect(text).not.toMatch(/这一天一切正常|现在没有在等你的事/)
  // Raindown 里有事在等时，也写明平台上的不在内。
  const busy = renderDailyReport({ ...report, waiting: { ...report.waiting, verifying: 1 } })
  expect(busy).toContain('这一天 Raindown 里没有要特别处理的事')
  expect(busy).toContain(
    '现在 Raindown 里在等你：等你签收 1 个。bot 平台上有没有事在等你，请到看板看。',
  )
})

test('没有登记：接上了也与没接上时的日报逐字相同', async () => {
  const off = await (await rig()).fire(21)
  const on = await (await rig()).fire(21, [])
  expect(on.report).toEqual(off.report)
  expect(on.text).toBe(off.text)
  expect(on.text).toContain('这一天一切正常：')
  expect(on.text).toContain('现在没有在等你的事。')
})

test('没接上或没有故障：日报里没有这一节', async () => {
  const r = await rig()
  expect((await r.fire(21)).report).not.toHaveProperty('progress')
  expect((await r.fire(22, [])).report).not.toHaveProperty('progress')
})
