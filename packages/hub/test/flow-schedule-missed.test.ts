import { expect, setDefaultTimeout, test } from 'bun:test'
import { registerKnownSecrets } from '@raindown/core'
import { type FlowHub, HOUR, wakeQuiet } from './flow-hub-fixtures.ts'
import { pageText, setPosts } from './flow-page-fixtures.ts'
import {
  APP,
  broken,
  daily,
  local,
  MIN,
  type ScheduleBench,
  savePageAt,
  scheduleBench,
  turn,
} from './flow-schedule-fixtures.ts'
import { must } from './ledger-helpers.ts'

/** 没开成的、重启后核漏开、和预期不同：记在账本里、写给本人看（add-playbook-flows F5、F6，2.2、2.3）。 */

setDefaultTimeout(30_000)
const fresh = scheduleBench([APP])
const iso = (time: string) => new Date(local(time)).toISOString()
const PAGE = 'daily-check'
/** 12 月 28 日 08:00 打开了每天 09:00 的一页。 */
async function opened(o: Parameters<typeof fresh>[1] = {}, every?: unknown) {
  const b = await fresh('2026-12-28T08:00', o)
  await b.open(daily(every), '2026-12-28T08:00')
  await b.boot()
  return b
}
const open = async (b: ScheduleBench) => (await b.items()).filter((i) => i.state === 'open')
const missedLast = (b: ScheduleBench) => {
  const last = b.state()?.last
  if (last?.state !== 'missed') throw new Error(`最近一次不是没开成：${JSON.stringify(last)}`)
  return last
}
const now = (h: FlowHub, key: string) =>
  h.runtime.startRun({ workspace: APP, page: PAGE, by: { kind: 'user' }, ask: '看一遍', key })

/** 本人收起一条。 */
const dismiss = (b: ScheduleBench, item_id: string) =>
  must(
    b.h.store.append(
      { type: 'inbox.item_closed', workspace: APP, payload: { item_id, reason: 'dismissed' } },
      { actor: 'user', at: b.clock.now() },
    ),
  )
/** 之后取知识库快照的都卡住；返回怎么放开。 */
function hold(b: ScheduleBench): () => void {
  let go = () => {}
  b.kb.gate = new Promise((r) => {
    go = r
  })
  return go
}

// ---------- 五种原因 ----------

test('上一次还没走完：11 点、12 点都没开新的，收件箱仍只有一条，写最近一次', async () => {
  const b = await opened({}, { every_minutes: 60 })
  await b.until('2026-12-28T09:01')
  b.clock.time = local('2026-12-28T09:59')
  await b.until('2026-12-28T10:01')
  const [first] = await open(b)
  expect(first?.title).toBe(`[${APP}] 该自己开始的没开成：${daily().description}`)
  expect(first?.body).toContain('2026-12-28 10:00 那次没开成：上一次还没走完。不会自动补开。')
  b.clock.time = local('2026-12-28T10:59')
  await b.until('2026-12-28T11:01')
  expect(b.records()).toEqual([
    ['2026-12-28T09:00', 'started'],
    ['2026-12-28T10:00', 'still_running'],
    ['2026-12-28T11:00', 'still_running'],
  ])
  expect(b.runs()).toHaveLength(1)
  const items = await b.items()
  expect(items).toHaveLength(1)
  expect(items[0]).toMatchObject({ id: first?.id as string, state: 'open' })
  expect(items[0]?.body).toContain('2026-12-28 11:00')

  // 上一次走完了，照常开；那条自动关掉。
  await b.h.submit(b.runs()[0]?.run_id as string, 'look', 1, { verdict: '正常' })
  b.clock.time = local('2026-12-28T11:59')
  await b.until('2026-12-28T12:01')
  expect(b.records().at(-1)).toEqual(['2026-12-28T12:00', 'started'])
  expect(await open(b)).toEqual([])
})

test('到点时读不到知识库：没有任务，记原因；修好后现在开一次，那条自动关掉', async () => {
  const b = await opened()
  b.kb.down = true
  b.clock.time = local('2026-12-28T08:59')
  await b.until('2026-12-28T09:02')
  expect(b.records()).toEqual([['2026-12-28T09:00', 'kb_unavailable']])
  expect(b.runs()).toEqual([])
  expect(b.state()?.unregistered).toBe('现在读不到知识库')
  expect(missedLast(b).why).toBe('那时读不到知识库')
  const [item] = await open(b)
  expect(item?.body).toContain('09:00 那次没开成：那时读不到知识库')
  expect(item?.body).toContain('raindown doctor')
  expect(item?.body).toContain('去处理：/ui/projects/demo-app')

  b.kb.down = false
  b.clock.time = local('2026-12-28T10:00')
  await b.schedule.sync()
  expect(b.runs()).toEqual([])
  expect(b.state()).toMatchObject({ unregistered: null, last: { state: 'missed' } })
  must(await now(b.h, 'k-1'))
  expect(b.runs()).toHaveLength(1)
  expect(await open(b)).toEqual([])
  // 本人开的是另一次，09:00 那次照旧是没开成。
  expect(b.records()).toEqual([['2026-12-28T09:00', 'kb_unavailable']])
})

test('页面或岗位有问题：岗位空了，写哪里有问题；到了上限：写够了几次', async () => {
  const b = await opened()
  await b.open(daily({ daily_at: '10:00' }, 'other-check'), '2026-12-28T08:00')
  setPosts(b.home, APP, { checker: [] })
  b.clock.time = local('2026-12-28T08:59')
  await b.until('2026-12-28T09:01')
  expect(b.records()).toEqual([['2026-12-28T09:00', 'page_or_post']])
  expect(missedLast(b).why).toContain('checker')

  setPosts(b.home, APP, { checker: ['aa'] })
  for (const key of ['k-1', 'k-2', 'k-3']) must(await now(b.h, key))
  b.clock.time = local('2026-12-28T09:59')
  await b.until('2026-12-28T10:01')
  expect(b.records('other-check')).toEqual([['2026-12-28T10:00', 'limit']])
  const [item] = await open(b)
  expect(item?.body).toContain('已经有 3 次在跑')
  expect(b.runs()).toHaveLength(3)
})

test('本人收起过的：不再开回来，下一次没开成才是新的一条', async () => {
  const b = await opened({}, { every_minutes: 60 })
  await b.down('2026-12-28T09:30')
  const [first] = await open(b)
  must(
    b.h.store.append(
      {
        type: 'inbox.item_closed',
        workspace: APP,
        payload: { item_id: first?.id as string, reason: 'dismissed' },
      },
      { actor: 'user', at: b.clock.now() },
    ),
  )
  await b.down('2026-12-28T09:40')
  expect(await open(b)).toEqual([])
  await b.down('2026-12-28T10:30')
  const items = await b.items()
  expect(items.map((i) => i.state).toSorted()).toEqual(['closed', 'open'])
  expect((await open(b))[0]?.body).toContain('10:00 那次没开成')
})

// ---------- 重启和醒来 ----------

test('停机错过：不补开，记当时没在运行，下一次照常；再重启不再记', async () => {
  const b = await opened()
  await b.down('2026-12-28T10:00')
  expect(b.runs()).toEqual([])
  expect(b.records()).toEqual([['2026-12-28T09:00', 'not_on_time']])
  const [event] = b.h.store.eventsAfter(0, {}, 10_000).filter((e) => e.type === 'flow.missed')
  expect(b.state()).toEqual({
    ...{ next: iso('2026-12-29T09:00'), unregistered: null },
    last: {
      ...{ planned: '2026-12-28T09:00', state: 'missed' },
      ...{ why: '那时 Raindown 没在运行', id: `miss-${event?.seq}` },
    },
  })
  expect((await open(b))[0]?.body).toContain('那时 Raindown 没在运行')
  await b.down('2026-12-28T10:10')
  expect(b.records()).toHaveLength(1)
  expect(await b.items()).toHaveLength(1)
})

test('停了三天：只记最近一个，更早的不补记', async () => {
  const b = await opened()
  await b.down('2026-12-31T10:00')
  expect(b.records()).toEqual([['2026-12-31T09:00', 'not_on_time']])
})

test('电脑睡着了错过：醒来就记，不补开', async () => {
  const b = await opened()
  await b.clock.sleep(2 * HOUR)
  await b.quiet()
  expect(b.runs()).toEqual([])
  expect(b.records()).toEqual([['2026-12-28T09:00', 'not_on_time']])
  expect(missedLast(b).why).toContain('电脑睡着了')
})

test('到点没写成又重启：启动后记这一次没开成', async () => {
  const b = await opened()
  const { store } = b.h
  const real = { append: store.append, withTaskSnapshot: store.withTaskSnapshot }
  const locked = () => {
    throw new Error('database is locked')
  }
  b.clock.time = local('2026-12-28T08:59')
  Object.assign(store, { append: locked, withTaskSnapshot: locked })
  await b.clock.advance(MIN)
  await b.quiet()
  Object.assign(store, real)
  expect(b.records()).toEqual([])
  expect(b.state()?.last).toEqual({ planned: '2026-12-28T09:00', state: 'unknown' })
  // 09:01 有别的事件，09:02 重启。
  b.clock.time = local('2026-12-28T09:01')
  must(store.append({ type: 'hub.resumed', payload: { slept_ms: 1 } }, { actor: 'hub' }))
  await b.down('2026-12-28T09:02')
  expect(b.records()).toEqual([['2026-12-28T09:00', 'not_on_time']])
  expect(b.runs()).toEqual([])
  expect(missedLast(b).why).toBe('到点没能记下来，之后 Raindown 重启过')
})

test('下午才打开：不记今天上午的，下一次是明天', async () => {
  const b = await fresh('2026-12-28T15:00')
  await b.open(daily(), '2026-12-28T15:00')
  await b.boot()
  await b.down('2026-12-28T16:00')
  expect(b.records()).toEqual([])
  expect(b.state()).toEqual({ next: iso('2026-12-29T09:00'), unregistered: null, last: null })
})

test('停机时改了几点：说不准，不记没开成，也不写成正常；下一个照常记', async () => {
  const b = await opened()
  await b.down('2026-12-28T13:00', () =>
    savePageAt(
      ...([b.home, PAGE] as const),
      ...([pageText(daily({ daily_at: '10:00' })), local('2026-12-28T12:00')] as const),
    ),
  )
  expect(b.records()).toEqual([])
  expect(b.state()?.last).toEqual({ planned: '2026-12-28T10:00', state: 'unknown' })
  expect(await open(b)).toEqual([])
  await b.down('2026-12-29T13:00')
  expect(b.records()).toEqual([['2026-12-29T10:00', 'not_on_time']])
})

test('页面坏着的时候过了点：说不准那时写的是几点，写无法确认', async () => {
  const b = await opened()
  await b.down('2026-12-28T10:00', () =>
    savePageAt(b.home, PAGE, broken(daily()), local('2026-12-28T08:30')),
  )
  expect(b.records()).toEqual([])
  expect(b.state()?.unregistered).toContain('evry')
  // 启动时就是坏的，从来没读出过几点：没有能写的时刻，只写没登记上。
  expect(b.state()?.last).toBeNull()
})

test('启动时刚过点几秒：立即补记，不等半分钟；补记前本人已经开过的，记账但不提醒', async () => {
  const b = await opened()
  await b.down('2026-12-28T09:00:05')
  expect(b.records()).toEqual([['2026-12-28T09:00', 'not_on_time']])
  expect(await open(b)).toHaveLength(1)

  // 知识库一时读不到，补记晚了；这中间本人已经现在开了一次。
  const c = await opened()
  await c.down('2026-12-28T09:00:05', () => {
    c.kb.down = true
  })
  expect(c.records()).toEqual([])
  c.kb.down = false
  must(await now(c.h, 'k-1'))
  await c.until('2026-12-28T09:01')
  expect(c.records()).toEqual([['2026-12-28T09:00', 'not_on_time']])
  expect(await c.items()).toEqual([])
  await c.down('2026-12-28T09:05')
  must(c.h.store.rebuild())
  c.h.reactor?.syncFlows()
  expect(await c.items()).toEqual([])
})

test('同一毫秒里改过又收起：重启、重建都不复活；之后又没开成，重新出现', async () => {
  const b = await opened({}, { every_minutes: 60 })
  await b.down('2026-12-28T09:30')
  await b.down('2026-12-28T10:30')
  const [one, ...none] = await open(b)
  expect(none).toEqual([])
  expect(one?.body).toContain('10:00')
  dismiss(b, one?.id as string)
  for (const rebuilt of [false, true]) {
    if (rebuilt) must(b.h.store.rebuild())
    await b.down(`2026-12-28T10:3${rebuilt ? 2 : 1}`)
    expect(await open(b)).toEqual([])
  }
  await b.down('2026-12-28T11:30')
  const again = await open(b)
  expect(again).toHaveLength(1)
  expect(again[0]?.body).toContain('11:00')
  expect(again[0]?.id).not.toBe(one?.id as string)
})

test('收起的时候新的一次还没写上去：收起的是旧的，新的照样出现', async () => {
  const b = await opened({}, { every_minutes: 60 })
  await b.down('2026-12-28T09:30')
  const [one] = await open(b)
  // 账本里先有新的没开成，收件箱还没来得及改，本人就收起了。
  must(
    b.h.runtime.recordMissed({
      ...{ workspace: APP, page: PAGE, planned: '2026-12-28T10:00', reason: 'still_running' },
    }),
  )
  dismiss(b, one?.id as string)
  const now = await open(b)
  expect(now).toHaveLength(1)
  expect(now[0]?.body).toContain('10:00')
})

test('提醒的标题写做法叫什么：改了名字的跟着改，写坏了的照样写，还是同一条', async () => {
  const b = await opened({}, { every_minutes: 60 })
  await b.down('2026-12-28T09:30')
  const [one] = await open(b)
  const titled = (name: string) => `[${APP}] 该自己开始的没开成：${name}`
  expect(one?.title).toBe(titled('测试用的做法'))

  const renamed = { ...daily({ every_minutes: 60 }), description: '每小时看一遍注册' }
  await b.down('2026-12-28T10:30', () =>
    savePageAt(b.home, PAGE, pageText(renamed), local('2026-12-28T09:40')),
  )
  const [two] = await open(b)
  expect(two?.id).toBe(one?.id as string)
  expect(two?.title).toBe(titled('每小时看一遍注册'))
  expect(two?.body).toContain('10:00')

  // 写坏了，标题还读得到。
  await savePageAt(b.home, PAGE, broken(renamed), local('2026-12-28T10:40'))
  b.clock.time = local('2026-12-28T10:59')
  await b.until('2026-12-28T11:01')
  const [three] = await open(b)
  expect([three?.id, three?.title]).toEqual([one?.id as string, titled('每小时看一遍注册')])
  expect(three?.body).toContain('11:00')
})

test('以前写着“来源：工作流”的条目：只是叫法改了的不动它', async () => {
  const b = await opened()
  await b.down('2026-12-28T10:00')
  const [item] = await open(b)
  expect(item?.body).toStartWith('来源：做法\n')
  const body = String(item?.body).replace('来源：做法', '来源：工作流')
  const old = { item_id: item?.id as string, body }
  must(
    b.h.store.append(
      { type: 'inbox.item_updated', workspace: APP, payload: old },
      { actor: 'hub', at: b.clock.now() },
    ),
  )
  await b.down('2026-12-28T10:10')
  expect((await open(b)).map((i) => i.body)).toEqual([body])
})

test('标题一次也没读到过的，写文件名', async () => {
  const b = await opened()
  must(
    b.h.runtime.recordMissed({
      ...{ workspace: APP, page: 'gone-page', planned: '2026-12-28T07:00' },
      reason: 'page_or_post',
    }),
  )
  expect((await open(b)).map((i) => i.title)).toEqual([`[${APP}] 该自己开始的没开成：gone-page`])
})

test('标题里有登记过的密钥值：提醒和日报都遮掉，截短的地方也不露半截', async () => {
  const value = 'plain-words-kept-as-a-value'
  const forget = registerKnownSecrets((text) => text.replaceAll(value, '[secret:demo]'))
  try {
    const b = await opened()
    const page = {
      ...daily(),
      description: `每天早上打开后台，把昨天的注册和付费都看一遍 ${value}`,
    }
    await savePageAt(b.home, PAGE, pageText(page), local('2026-12-28T08:10'))
    await b.down('2026-12-28T10:00')
    const [item] = await open(b)
    b.clock.time = local('2026-12-29T08:30')
    await b.h.reports.fire(b.clock.time)
    const shown = await b.h.reports.playbookTitles(b.h.reports.latest())
    for (const title of [item?.title, shown[PAGE]]) {
      expect(title).toContain('把昨天的注册和付费都看一遍')
      expect(title).not.toContain(value.slice(0, 6))
    }
  } finally {
    forget()
  }
})

test('停机时在计划的同一秒里改过：说不准先后，写无法确认', async () => {
  const b = await opened()
  await b.down('2026-12-28T10:00', () =>
    savePageAt(
      ...([b.home, PAGE] as const),
      ...([pageText(daily({ daily_at: '09:15' })), local('2026-12-28T09:15:00.900')] as const),
    ),
  )
  expect(b.records()).toEqual([])
  expect(b.state()?.last).toEqual({ planned: '2026-12-28T09:15', state: 'unknown' })
})

// ---------- 到点以后又动过、没做完就停 ----------

test('到点还没写进去，开关关了又开：不开，记没开成', async () => {
  const b = await opened()
  b.clock.time = local('2026-12-28T08:59')
  const go = hold(b)
  await b.clock.advance(MIN)
  turn(b.home, PAGE, null)
  b.clock.time = local('2026-12-28T09:00:02')
  turn(b.home, PAGE, b.clock.now())
  go()
  await b.quiet()
  expect(b.runs()).toEqual([])
  expect(b.records()).toEqual([['2026-12-28T09:00', 'page_or_post']])
})

test('到点前刚重新打开、还没核对过：照常开', async () => {
  const b = await opened()
  b.clock.time = local('2026-12-28T08:59')
  turn(b.home, PAGE, b.clock.now())
  await b.clock.advance(MIN)
  await b.quiet()
  expect(b.records()).toEqual([['2026-12-28T09:00', 'started']])
})

test('一个卡住、下一个先开了：停止要等两个都结束，返回以后不再写账本', async () => {
  const b = await opened({}, { every_minutes: 60 })
  b.clock.time = local('2026-12-28T08:59')
  const go = hold(b)
  await b.clock.advance(MIN)
  b.kb.gate = null
  b.clock.time = local('2026-12-28T09:59')
  await b.clock.advance(MIN)
  while (b.records().length === 0) await Bun.sleep(1)
  expect(b.records()).toEqual([['2026-12-28T10:00', 'started']])
  let stopped = false
  const stopping = b.stop().then(() => {
    stopped = true
  })
  await Bun.sleep(20)
  expect(stopped).toBe(false)
  go()
  await stopping
  const seq = b.h.store.seq()
  expect(b.records()).toHaveLength(2)
  await Bun.sleep(20)
  expect(b.h.store.seq()).toBe(seq)
})

test('一页都没打开：核对不取知识库的快照', async () => {
  const b = await fresh('2026-12-28T08:00')
  await b.boot()
  expect(b.kb.taken).toBe(0)
  await b.open(daily(), '2026-12-28T08:00')
  await b.schedule.sync()
  expect(b.kb.taken).toBe(1)
})

// ---------- 停在三处 ----------

test('写入之前停掉：没有运行，记一条没开成；放开以后旧的也写不进去', async () => {
  const b = await opened()
  b.clock.time = local('2026-12-28T08:59')
  let go = () => {}
  b.kb.gate = new Promise((r) => {
    go = r
  })
  await b.clock.advance(MIN)
  await b.crash('2026-12-28T09:10')
  go()
  await b.quiet()
  expect(b.runs()).toEqual([])
  expect(b.records()).toEqual([['2026-12-28T09:00', 'not_on_time']])
})

for (const [where, wake] of [
  ['写入之后、还没开始叫人', false],
  ['通知发出之前', true],
] as const)
  test(`${where}停掉：只有一次运行，那个 bot 恰好收到一次`, async () => {
    const reads = { gate: null as Promise<void> | null, now: 0 }
    const got: string[] = []
    const transport = {
      url: async (req: { body?: unknown }) => {
        got.push(JSON.stringify(req))
        return { ok: true, result: 'ok', status: 200 } as never
      },
      command: () => {
        throw new Error('用不到')
      },
    }
    const b = await opened(wake ? { wake: transport, reads } : {})
    b.h.edit('aa', { wake: { url: 'http://127.0.0.1:9/aa', pickup_minutes: 60 } })
    b.clock.time = local('2026-12-28T08:59')
    let go = () => {}
    if (wake)
      reads.gate = new Promise((r) => {
        go = r
      })
    await b.clock.advance(MIN)
    await b.quiet()
    expect(b.records()).toEqual([['2026-12-28T09:00', 'started']])
    expect(got).toEqual([])
    // 停的那一边等在途的读完就不再发。
    setTimeout(() => {
      reads.gate = null
      go()
    }, 5)
    await b.crash('2026-12-28T09:01', { wake: transport, reads })
    await wakeQuiet(b.h, reads)
    await b.until('2026-12-28T09:03')
    await wakeQuiet(b.h, reads)
    expect(b.records()).toEqual([['2026-12-28T09:00', 'started']])
    expect(b.runs()).toHaveLength(1)
    expect(got).toHaveLength(1)
    must(b.h.store.rebuild())
    expect(b.records()).toEqual([['2026-12-28T09:00', 'started']])
    expect(b.runs()).toHaveLength(1)
  })

// ---------- 是否符合预期 ----------

test('没读到数据算和预期不同，收件箱一条写着选的那一项；第二天正常，什么都不打扰', async () => {
  const b = await opened()
  b.clock.time = local('2026-12-28T08:59')
  await b.until('2026-12-28T09:01')
  const run = b.runs()[0]?.run_id as string
  await b.h.submit(run, 'look', 1, { verdict: '没读到数据' })
  const [item] = await b.items()
  expect(item).toMatchObject({ state: 'open', source_ref: run })
  expect(item?.title).toContain('和预期不同')
  expect(item?.body).toContain('交来的选项是“没读到数据”，预期是“正常”')
  expect(item?.body).toContain(`/ui/runs/${run}`)

  b.clock.time = local('2026-12-29T08:59')
  await b.until('2026-12-29T09:01')
  const next = b.runs().find((r) => r.run_id !== run)?.run_id as string
  await b.h.submit(next, 'look', 1, { verdict: '正常' })
  expect(b.h.view(next).verdict).toBe('as_expected')
  expect((await b.items()).filter((i) => i.source_ref !== run)).toEqual([])
  await b.down('2026-12-29T10:00')
  expect(await b.items()).toHaveLength(1)
})

test('本人自己开的和预期不同：他就在看，不另写一条', async () => {
  const b = await opened()
  const { run_id } = must(await now(b.h, 'k-1'))
  await b.h.submit(run_id, 'look', 1, { verdict: '有异常' })
  expect(b.h.view(run_id).verdict).toBe('differs')
  expect(await b.items()).toEqual([])
})
