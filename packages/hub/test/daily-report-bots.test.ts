import { afterEach, describe, expect, test } from 'bun:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  type BotAlert,
  buildReportBots,
  type DailyReport,
  fail,
  ok,
  renderDailyReport,
  reportAllClear,
} from '@raindown/core'
import { createElement } from 'react'
import { createDailyReports } from '../src/reports/daily.ts'
import type { ProjectNames } from '../src/ui/project-names.ts'
import { fragment } from '../src/ui/render.ts'
import { ReportPage } from '../src/ui/report-views.tsx'
import { inShell } from './bare-page.ts'
import { botDetail, type FakeBots, fakeBots } from './bot-fixtures.ts'
import { inboxRig, local, MemoryChannel, specOf } from './channel-fixtures.ts'
import { deliveryEnv } from './delivery-fixtures.ts'
import { boundSecret } from './roles-fixtures.ts'
import { sseReader, testToken } from './server-fixtures.ts'
import { mainOf } from './shell-html.ts'
import { visibleText, webWordingProblems } from './web-wording.ts'

/**
 * 日报的"bot 的存档"一节（add-bot-archive 2.2，design D7、D8）：四类异常新出现时各提醒一次，读不到时照样有日报，
 * 名字和文件只在本人打开的日报里。
 */

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
})
const BOUND = 9
async function env() {
  const e = await deliveryEnv({ roles: true, boundToken: BOUND })
  cleanups.push(e.cleanup)
  return e
}
type Env = Awaited<ReturnType<typeof env>>

/** 12 月 d 日 08:30 算前一天的日报。 */
const at = (d: number, h = 8, m = 30) => new Date(2026, 11, d, h, m, 0).getTime()
const dateOf = (d: number) => `2026-12-${String(d - 1).padStart(2, '0')}`

async function fire(e: Pick<Env, 'store'>, d: number, bots?: FakeBots, logs: string[] = []) {
  const reports = createDailyReports({
    ledger: e.store,
    clock: { now: () => at(d) },
    ...(bots ? { bots: bots.service } : {}),
    logger: { warn: (m, x) => logs.push(`${m} ${JSON.stringify(x ?? '')}`) },
  })
  expect(await reports.fire(at(d))).toBe(true)
  const report = e.store.dailyReport(dateOf(d))
  if (!report) throw new Error('没有入账')
  return { report, item: e.store.getInboxItem(`rpt.${dateOf(d)}`), text: renderDailyReport(report) }
}

const alert = (key: string, o: Partial<BotAlert> = {}): BotAlert => ({
  key,
  bot: 'demo-bot',
  name: '示例机器人',
  kind: 'secret',
  ...(o.kind === undefined ? { path: 'notes/key.md' } : {}),
  ...o,
})
const deletion = (key: string) =>
  alert(key, { kind: 'large_deletion', path: 'MEMORY.md', deleted_lines: 60 })
const withAlerts = (list: () => BotAlert[]) => {
  const f = fakeBots([botDetail('demo-bot', { bot: { name: '示例机器人' } })])
  f.alerts = () => ok(list())
  return f
}

test('五类各提醒一次：写明哪个 bot、哪个文件；第二天还在也不再提醒，只写还有几处', async () => {
  const cases: [BotAlert, RegExp][] = [
    [deletion('del:v1'), /示例机器人（demo-bot）的 MEMORY\.md .*60 行/],
    [
      alert('del:v2', { kind: 'large_deletion', deleted_files: 5 }),
      /示例机器人（demo-bot）.*5 个文件/,
    ],
    [
      alert('new:v3', { kind: 'new_script', path: 'skills/a/run.sh' }),
      /示例机器人（demo-bot）.*skills\/a\/run\.sh/,
    ],
    [alert('secret:x'), /示例机器人（demo-bot）.*notes\/key\.md.*密钥/],
    [
      alert('stale', {
        kind: 'stale',
        last_success_at: '2026-12-20T01:00:00.000Z',
      }),
      /示例机器人（demo-bot）.*超过一天.*2026-12-20/,
    ],
    [
      alert('stale', { kind: 'stale', last_success_at: null }),
      /示例机器人（demo-bot）.*存档一直没成功/,
    ],
    [
      alert('list', {
        kind: 'list_stale',
        list: '日程',
        last_success_at: '2026-12-20T01:00:00.000Z',
      }),
      /示例机器人（demo-bot）.*“日程”超过一天没有读到.*2026-12-20/,
    ],
    [
      alert('list', { kind: 'list_stale', list: '日程', last_success_at: null }),
      /示例机器人（demo-bot）.*“日程”一直没有读到/,
    ],
  ]
  const check = async ([a, words]: (typeof cases)[number]) => {
    const e = await env()
    const bots = withAlerts(() => [a])
    const first = await fire(e, 22, bots)
    expect(first.report.attention_reasons).toEqual(['bots_new'])
    expect(first.text).toMatch(words)
    expect(first.item).not.toBeNull()
    const second = await fire(e, 23, bots)
    expect([second.report.attention, second.item]).toEqual([false, null])
    expect(second.text).not.toMatch(words)
    expect(second.text).toContain('1 处')
  }
  await Promise.all(cases.map(check))
})

test('连着两天各删一次是两件事，各提醒一次；好了又出现也再提醒', async () => {
  const e = await env()
  let list: BotAlert[] = [deletion('del:v1'), alert('secret:x')]
  const bots = withAlerts(() => list)
  expect((await fire(e, 20, bots)).report.attention).toBe(true)
  list = [deletion('del:v2'), alert('secret:x')]
  const second = (await fire(e, 21, bots)).report
  expect(second.bots?.read && second.bots.new.map((a) => a.kind)).toEqual(['large_deletion'])
  list = []
  expect((await fire(e, 22, bots)).report.attention).toBe(false)
  list = [alert('secret:x')]
  expect((await fire(e, 23, bots)).report.attention).toBe(true)
})

test('没有登记 bot 时，载荷、正文和条目与没有这个功能时逐字相同', async () => {
  const [plain, empty] = [await env(), await env()]
  const before = await fire(plain, 22)
  const after = await fire(empty, 22, fakeBots())
  expect(JSON.stringify(after.report)).toBe(JSON.stringify(before.report))
  expect([after.text, after.item]).toEqual([before.text, before.item])
})

test('读不出来：日报照常有并写明没读到、不提醒；下一份不重复提醒旧的，也不漏掉中间存下的', async () => {
  const e = await env()
  const windows: [number, number][] = []
  let mode: 'ok' | 'fail' | 'throw' = 'ok'
  let list = [alert('secret:x')]
  const bots = withAlerts(() => list)
  bots.alerts = (o) => {
    windows.push([o.from, o.to])
    if (mode === 'throw') throw new Error('里面有不该写的原文')
    return mode === 'fail' ? fail('failure', 'internal_error', '里面有不该写的原文') : ok(list)
  }
  await fire(e, 20, bots)
  const logs: string[] = []
  for (const [d, m] of [
    [21, 'fail'],
    [22, 'throw'],
  ] as const) {
    mode = m
    const r = await fire(e, d, bots, logs)
    expect([r.report.bots, r.report.attention]).toEqual([{ read: false }, false])
    expect(r.text).toContain('没读到')
  }
  expect(logs.length).toBe(2)
  expect(logs.join()).not.toContain('不该写的原文')
  mode = 'ok'
  list = [alert('secret:x'), deletion('del:v9')]
  const back = (await fire(e, 23, bots)).report
  expect(back.bots?.read && back.bots.new.map((a) => a.kind)).toEqual(['large_deletion'])
  // 接着 19 日那份（20 日早上算的）往后看，到 22 日结束。
  expect(windows.at(-1)).toEqual([at(20, 0, 0), at(23, 0, 0)])
})

test('第一次就读不到、连着几天都这样：恢复后从最早没读到的那天算起，中间的删除提醒一次', async () => {
  const e = await env()
  // 20 日存下的一版删了大段内容：只有从 20 日看起才看得到。
  const deletedAt = at(20, 12, 0)
  let broken = true
  const bots = withAlerts(() => [])
  bots.alerts = ({ from, to }) => {
    if (broken) return fail('failure', 'internal_error', '读不出')
    return ok(from <= deletedAt && deletedAt < to ? [deletion('del:v1')] : [])
  }
  await fire(e, 21, bots)
  await fire(e, 22, bots)
  broken = false
  const back = await fire(e, 23, bots)
  expect(back.report.attention_reasons).toEqual(['bots_new'])
  expect(back.text).toContain('MEMORY.md')
  expect((await fire(e, 24, bots)).report.attention).toBe(false)
})

test('前一天有 501 处，第二天全新的一处照样提醒；都没变时一处也不算新出现', async () => {
  const e = await env()
  let list = Array.from({ length: 501 }, (_, i) => alert(`secret:${i}`))
  const bots = withAlerts(() => list)
  await fire(e, 21, bots)
  expect((await fire(e, 22, bots)).report.attention).toBe(false)
  list = [deletion('del:v1')]
  const next = await fire(e, 23, bots)
  expect(next.report.attention_reasons).toEqual(['bots_new'])
  expect(next.text).toContain('MEMORY.md')
  expect(next.item).not.toBeNull()
})

test('存档没读到、或以前提过的还在：不提醒，但也不说一切正常；读到了且没有异常才说', async () => {
  const e = await env()
  let result: ReturnType<FakeBots['alerts']> = ok([])
  const bots = withAlerts(() => [])
  bots.alerts = () => result
  const clear = await fire(e, 20, bots)
  expect([reportAllClear(clear.report), clear.text.includes('一切正常')]).toEqual([true, true])
  result = fail('failure', 'internal_error', '读不出')
  const unread = await fire(e, 21, bots)
  result = ok([alert('s')])
  await fire(e, 22, bots)
  const old = await fire(e, 23, bots)
  for (const r of [unread, old]) {
    expect([r.report.attention, reportAllClear(r.report)]).toEqual([false, false])
    expect(r.text).not.toContain('一切正常')
  }
  expect(unread.text.split('\n')[0]).toContain('没读到')
  // 异常按一段时间算，可能当天就好了：不说"没解决"。
  expect(old.text).toContain('以前提过的有 1 处这次又看到了')
  expect(old.text).not.toContain('没解决')
})

test('日报很长、条目正文要截断时，仍写着有几个 bot 要看', async () => {
  const e = await env()
  const { home } = e
  await mkdir(join(home, 'config/sources'), { recursive: true })
  await Promise.all(
    Array.from({ length: 180 }, (_, i) =>
      writeFile(join(home, `config/sources/broken-source-${i}.yaml`), 'version: 9\n'),
    ),
  )
  const reports = createDailyReports({
    ledger: e.store,
    clock: { now: () => at(22) },
    home,
    bots: withAlerts(() => [alert('s')]).service,
  })
  expect(await reports.fire(at(22))).toBe(true)
  const body = e.store.getInboxItem(`rpt.${dateOf(22)}`)?.body ?? ''
  expect(body).toContain('\n…')
  expect(body).toContain('有 1 个 bot 要看一眼')
})

test('异常很多：正文列前 20 处并写还有几处', () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => alert(`secret:${i}`))
  const first = buildReportBots(many(600), null)
  expect([first.keys.length, first.new.length, first.new_total]).toEqual([600, 20, 600])
  expect(buildReportBots(many(600), first).new_total).toBe(0)
  // 文件名里的换行不能在日报里另起一行。
  const sneaky = buildReportBots([alert('k', { path: 'a\n- 假的一行.md' })], null)
  expect(sneaky.new[0]?.path).toBe('a\\u{a}- 假的一行.md')
})

const LEAKS = ['demo-bot', '示例机器人', 'MEMORY.md', 'notes', 'key.md']
const leaks = (text: string) => LEAKS.filter((x) => text.includes(x))

describe('名字和文件只给本人（当天只有 bot 有异常，没有成效）', () => {
  test('单条事件、补发、实时流、收件箱都看不到；本人在日报里看得到', async () => {
    const e = await env()
    const readers = {
      degraded: { Authorization: `Bearer ${testToken}`, 'X-Raindown-Actor': 'claude' },
      bound: { Authorization: `Bearer ${boundSecret(BOUND)}` },
    }
    const owner = { Authorization: `Bearer ${testToken}` }
    const after = e.store.latestEvent()?.seq ?? 0
    const live = {
      degraded: await e.app.request(`/v1/events?after=${after}`, { headers: readers.degraded }),
      bound: await e.app.request(`/v1/events?after=${after}`, { headers: readers.bound }),
    }
    const { item } = await fire(
      e,
      22,
      withAlerts(() => [deletion('d'), alert('s')]),
    )
    const sentinel = (await e.create({ goal: '普通任务' })).id
    expect(item?.body).toContain('有 1 个 bot')
    expect(leaks(`${item?.title}${item?.body}`)).toEqual([])
    const seq = e.store.eventsAfter(0).find((x) => x.type === 'report.daily')?.seq
    const get = async (path: string, headers: Record<string, string>) => {
      const res = await e.app.request(path, { headers })
      return { status: res.status, text: await res.text() }
    }
    const readUntil = async (res: Response) => {
      expect(res.status).toBe(200)
      const reader = sseReader(res)
      let seen = ''
      while (!seen.includes(sentinel)) seen += await reader.next()
      await reader.cancel()
      return seen
    }
    for (const who of ['degraded', 'bound'] as const) {
      const headers = readers[who]
      const one = await get(`/v1/events/${seq}`, headers)
      const absent = await get('/v1/events/99999999', headers)
      expect([who, one.status, one.text]).toEqual([who, absent.status, absent.text])
      const inbox = await get('/v1/inbox?state=open', headers)
      expect(inbox.text).toContain(`rpt.${dateOf(22)}`)
      const replay = await readUntil(await e.app.request('/v1/events?after=0', { headers }))
      const pushed = await readUntil(live[who])
      expect([who, leaks(inbox.text + replay + pushed)]).toEqual([who, []])
    }
    expect(leaks((await get(`/v1/events/${seq}`, owner)).text)).toContain('MEMORY.md')
    const daily = await get(`/v1/reports/daily?date=${dateOf(22)}`, owner)
    expect(leaks(daily.text)).toContain('MEMORY.md')
  })

  test('推送只写有几个 bot', async () => {
    const channel = new MemoryChannel()
    const r = await inboxRig({ start: local(26, 9), channels: [specOf(channel)] })
    cleanups.push(r.cleanup)
    await r.settle()
    const reports = createDailyReports({
      ledger: r.ledger,
      clock: r.clock,
      bots: withAlerts(() => [deletion('d')]).service,
    })
    expect(await reports.fire(local(26, 8, 30))).toBe(true)
    await r.settle()
    await r.inbox.pusher.tick()
    const sent = JSON.stringify(channel.sent)
    expect(sent).toContain('有 1 个 bot')
    expect(leaks(sent)).toEqual([])
  })
})

test('日报页：逐处列出，链到角色页的存档一节；没有这一节的日报不显示', async () => {
  const e = await env()
  const without = await fire(e, 21)
  const { report } = await fire(
    e,
    22,
    withAlerts(() => [deletion('d'), alert('s', { path: '<img src=x>.md' })]),
  )
  const page = (r: DailyReport) =>
    fragment(
      inShell(
        createElement(ReportPage, {
          model: {
            date: r.date,
            today: false,
            report: r,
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
  expect(page(without.report)).not.toContain('data-report-bots')
  const html = page(report)
  expect(webWordingProblems(html)).toEqual([])
  expect(html).toContain('href="/ui/roles#bots"')
  expect(html).toMatch(
    /<a href="\/ui\/bots\/demo-bot"[^>]*>示例机器人（demo-bot）<\/a>的 MEMORY\.md/,
  )
  expect(mainOf(html)).not.toContain('<img')
  expect(visibleText(html)).toContain('MEMORY.md')
})

test('账本不收和上一份对不上的"新出现"', async () => {
  const e = await env()
  const bots = withAlerts(() => [alert('s')])
  await fire(e, 21, bots)
  const { report } = await fire(e, 22, bots)
  const first = e.store.dailyReport(dateOf(21))
  const forged: DailyReport = {
    ...report,
    date: dateOf(23),
    bots: first?.bots,
    attention: true,
    attention_reasons: ['bots_new'],
  }
  const r = e.store.appendMany([{ type: 'report.daily', payload: forged }], { actor: 'hub' })
  expect(!r.ok && r.error.code).toBe('invalid_event')
})

test('只看平台进度的 bot 不算进存档：日报没有这一节；有一份看不出有没有文件夹时写明没读到', async () => {
  const only = botDetail('watcher', { head: null, files: [] })
  delete only.bot.root
  const bots = fakeBots([only])
  bots.invalid.push({ id: 'broken-watcher', message: 'x', progress: 'only' })
  const e = await env()
  const quiet = await fire(e, 22, bots)
  expect(quiet.text).not.toContain('bot 的存档')
  bots.invalid.push({ id: 'unknown', message: 'x' })
  bots.alerts = () => fail('failure', 'git_failed', 'x')
  expect((await fire(e, 23, bots)).text).toContain('bot 的存档：这次没读到')
})
