import { afterEach, expect, test } from 'bun:test'
import { join } from 'node:path'
import { parseInboxConfig, renderDailyReport } from '@raindown/core'
import { sweepAwaitPickup, sweepPickupOverdue } from '../src/delivery/pickup-overdue.ts'
import { createInboxPusher } from '../src/inbox/pusher.ts'
import { createInboxReactor, type EventInput, type InboxReactor } from '../src/index.ts'
import {
  answerDrafts,
  askDraft,
  awaitOf,
  claimedTask,
  failDraft,
  reassignDraft,
  reclaimDraft,
  returnDraft,
  submitDrafts,
  write,
} from './connect-ledger-fixtures.ts'
import { tempLedger } from './ledger-helpers.ts'
import { FakeClock } from './server-fixtures.ts'
import { createdDraft, minutes, releaseDraft, roleClaimDraft, T0 } from './wake-ledger-fixtures.ts'

/** 收件箱"没来取"的条目（add-bot-connect D16；inbox"没人来取的条目""没人来领的条目怎么补偿"）。 */

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c()
})

/** 条目按创建它的事件先后排（短编号就是那条事件的序号）。 */
const seqOf = (i: { short_id: string }) => Number.parseInt(i.short_id, 36)

async function rig() {
  let now = T0
  const l = await tempLedger({ now: () => now })
  cleanups.push(l.cleanup)
  const { store } = l
  let reactor: InboxReactor | null = null
  const boot = async () => {
    reactor = createInboxReactor({ ledger: store, cursorPath: join(l.dir, 'cursor.json') })
    reactor.start()
    await reactor.idle()
  }
  const crash = async () => {
    await reactor?.idle()
    reactor?.stop()
    reactor = null
  }
  await boot()
  cleanups.push(() => reactor?.stop())
  return {
    store,
    boot,
    crash,
    async put(m: number, drafts: EventInput | EventInput[]) {
      now = T0 + minutes(m)
      const seq = write(store, m, drafts)
      await reactor?.idle()
      return seq
    },
    async sweep(m: number) {
      now = T0 + minutes(m)
      const n = sweepPickupOverdue(store) + sweepAwaitPickup(store)
      await reactor?.idle()
      return n
    },
    picks: () =>
      store.listInboxItems({ source: 'pick', limit: -1 }).toSorted((a, b) => seqOf(a) - seqOf(b)),
    states: () =>
      store
        .listInboxItems({ source: 'pick', limit: -1 })
        .toSorted((a, b) => seqOf(a) - seqOf(b))
        .map((i) => i.closed?.reason ?? 'open'),
  }
}
type R = Awaited<ReturnType<typeof rig>>
const wait = { await_pickup: awaitOf('aa', 15) }

/** 三种情形各自走到"等它来取"。 */
const START: Record<string, { title: string; did: string; run(r: R): Promise<unknown> }> = {
  回答: {
    title: '回答后没见它来取：整理对比',
    did: '回答了它的提问',
    run: async (r) => {
      claimedTask(r.store, 't-1', 1)
      await r.put(0, askDraft('t-1'))
      await r.put(0, answerDrafts('t-1', wait))
    },
  },
  退回: {
    title: '退回后没见它来取：整理对比',
    did: '退回了它交的结果',
    run: async (r) => {
      claimedTask(r.store, 't-1', 1)
      await r.put(0, submitDrafts('t-1', 1, 1))
      await r.put(0, returnDraft('t-1', 1, wait))
    },
  },
  转给: {
    title: '转给它后没见它来取：整理对比',
    did: '把这张任务转给了它',
    run: async (r) => {
      await r.put(0, createdDraft('t-1'))
      await r.put(0, reassignDraft('t-1', 1, 60, wait))
    },
  },
}

for (const [name, start] of Object.entries(START)) {
  test(`${name}后没来取：多一条，写明哪个角色、等了多久、不用管的情形，没有回复动作；重启仍开着且只有一条；来取之后关闭`, async () => {
    const r = await rig()
    await start.run(r)
    expect(await r.sweep(14)).toBe(0)
    expect(await r.sweep(17)).toBe(1)
    const [item] = r.picks()
    expect(item?.title).toBe(start.title)
    expect(item?.actions).toEqual([])
    expect(item?.task_id).toBe('t-1')
    expect(item?.body).toContain(`${start.did}，角色 aa 等了 17 分钟还没来取。`)
    expect(item?.body).toContain('它要是已经在做，不用管，交了会自动关闭。')
    expect(item?.body).toContain('/ui/roles/aa')
    expect(item?.body).not.toContain('通知失败')
    for (let i = 0; i < 2; i++) {
      await r.crash()
      await r.boot()
      expect(r.states()).toEqual(['open'])
    }
    await r.put(20, reclaimDraft('t-1', 1, 2, 80))
    expect(r.states()).toEqual(['task_running'])
    expect(r.picks()[0]?.closed?.note).toBe('任务已经有人在做，这条提醒自动关闭')
  })
}

test('旧编号直接续报（交、又提问、报失败）、取消、放回、又转给它：都关闭', async () => {
  const cases: [EventInput[], string][] = [
    [submitDrafts('t-1', 1, 2), 'task_running'],
    [[askDraft('t-1')], 'task_running'],
    [[failDraft('t-1')], 'task_failed'],
    [[releaseDraft('t-1', 'aa', 1)], 'superseded'],
    [[reassignDraft('t-1', 2, 90, { from: { n: 1, role: 'aa' }, ...wait })], 'task_running'],
  ]
  for (const [drafts, reason] of cases) {
    const r = await rig()
    await START.回答?.run(r)
    await r.sweep(15)
    await r.put(16, drafts)
    expect(r.states().map(String)).toEqual([reason])
  }
})

test('关掉之后（使用者忽略）重启不复活', async () => {
  const r = await rig()
  await START.退回?.run(r)
  await r.sweep(15)
  const id = r.picks()[0]?.id as string
  const closed = r.store.append(
    {
      type: 'inbox.item_closed',
      task_id: 't-1',
      workspace: 'ws/demo',
      payload: { item_id: id, reason: 'dismissed' },
    } as EventInput,
    { actor: 'user' },
  )
  expect(closed.ok).toBe(true)
  await r.crash()
  await r.boot()
  expect(r.states()).toEqual(['dismissed'])
})

test('两种提醒混在一起：没人来领的补关为 task_running；没来取的开着且只有一条；补偿连跑两次相同', async () => {
  const r = await rig()
  await r.put(0, createdDraft('t-1', { assignee: 'aa', plan: { role: 'aa', pickup_minutes: 5 } }))
  await r.sweep(5)
  expect(r.states()).toEqual(['open'])
  await r.crash()
  await r.put(6, roleClaimDraft('t-1', 'aa', 1, T0 + minutes(66)))
  await r.put(7, askDraft('t-1'))
  await r.put(8, answerDrafts('t-1', wait))
  expect(await r.sweep(23)).toBe(1)
  for (let i = 0; i < 2; i++) {
    await r.boot()
    expect(r.states()).toEqual(['task_running', 'open'])
    await r.crash()
  }
})

test('日报：一张没人来领、一张回答后没来取，都开着，写"没人来领或没来取 2 个"', async () => {
  const r = await rig()
  await START.回答?.run(r)
  await r.put(0, createdDraft('t-2', { assignee: 'aa', plan: { role: 'aa', pickup_minutes: 5 } }))
  expect(await r.sweep(16)).toBe(2)
  const at = T0 + minutes(20)
  const config = parseInboxConfig({})
  if (!config.ok) throw new Error(config.error.code)
  const clock = new FakeClock(at)
  const pusher = createInboxPusher({ ledger: r.store, clock, config: () => config.data })
  cleanups.push(() => pusher.stop())
  await pusher.fireReport(at)
  // 计划时刻出的是前一天的日报。
  const report = r.store.dailyReport('2026-12-20')
  if (!report) throw new Error('没有日报')
  expect(renderDailyReport(report)).toContain('没人来领或没来取 2 个')
})
