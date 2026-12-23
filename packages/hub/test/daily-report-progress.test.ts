import { afterEach, expect, test } from 'bun:test'
import {
  ok,
  ownerOnlyEvent,
  type ProgressAlert,
  renderDailyReport,
  reportAllClear,
} from '@raindown/core'
import { createDailyReports } from '../src/reports/daily.ts'
import type { ProjectNames } from '../src/ui/project-names.ts'
import { ReportPage } from '../src/ui/report-views.tsx'
import { botDetail, type FakeBots, fakeBots } from './bot-fixtures.ts'
import { deliveryEnv } from './delivery-fixtures.ts'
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

async function rig() {
  const e = await deliveryEnv({ roles: true })
  cleanups.push(e.cleanup)
  const asked: { from: number; to: number; now: number }[] = []
  return {
    e,
    asked,
    async fire(d: number, alerts?: ProgressAlert[], bots?: FakeBots) {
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
  expect((await r.fire(21, [one])).text).toContain('现在已经恢复，不用处理')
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
  expect((await r.fire(22, [outage(at(21, 9), null, o)])).text).toContain(
    'demo-bot（demo-bot）在平台上：从',
  )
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
  const html = String(
    ReportPage({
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
        outcomes: new Map(),
      },
    }),
  )
  expect(webWordingProblems(html)).toEqual([])
  expect(html).not.toContain('<img')
  expect(visibleText(html)).toContain(
    '（demo-bot）在 示例平台 上：从 12 月 20 日 09:00 起一直没读到',
  )
})

test('没接上或没有故障：日报里没有这一节', async () => {
  const r = await rig()
  expect((await r.fire(21)).report).not.toHaveProperty('progress')
  expect((await r.fire(22, [])).report).not.toHaveProperty('progress')
})
