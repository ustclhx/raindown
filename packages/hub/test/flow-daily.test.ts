import { afterEach, expect, test } from 'bun:test'
import type { DailyReport, LedgerEvent } from '@raindown/core'
import { startOfLocalDay } from '../src/inbox/cadence.ts'
import { unboundEvent } from '../src/ledger/unbound.ts'
import { type FlowHubOptions, flowBench, HOUR, threeDrafts } from './flow-hub-fixtures.ts'
import { must, sys } from './ledger-helpers.ts'

/**
 * 日报给不给没有绑定角色的旧工具（add-flows D11）：那天的日报里有工作流的内容，条目、数字、失败提示都算，整份不给，
 * 也不提示少了一份；没有的一个字节不变。
 */

const APP = 'ws/demo-app'
const fresh = flowBench([APP])
const DAY = 24 * HOUR
const TZ = process.env.TZ
afterEach(() => {
  if (TZ === undefined) delete process.env.TZ
  else process.env.TZ = TZ
})
type Item = { id: string; body: string }

async function hub(o: FlowHubOptions = {}) {
  const h = await fresh({ inbox: true, ...o })
  /** 过到第二天早上，出前一天的日报；返回本人和旧工具各看到什么。 */
  const morning = async () => {
    await h.reactor?.idle()
    const planned = startOfLocalDay(h.clock.time, 1) + 8.5 * HOUR
    h.clock.time = planned
    expect(await h.reports.fire(planned)).toBe(true)
    await h.reactor?.idle()
    const pick = (r: { body: { data?: { items: Item[] } } }) =>
      (r.body.data?.items ?? []).filter((i) => i.id.startsWith('rpt.'))
    const [mine, theirs] = await Promise.all([h.user('GET', '/v1/inbox'), h.unbound('/v1/inbox')])
    const written = h.store.latestEvent(undefined, 'report.daily')
    if (written === null) throw new Error('没有写日报')
    return {
      mine: pick(mine)[0],
      theirs: pick(theirs)[0],
      event: unboundEvent(h.store, written),
      written,
      all: theirs.text,
    }
  }
  const plain = async (goal: string) => {
    const r = await h.user('POST', '/v1/delivery-tasks', { workspace: APP, goal, assignee: 'aa' })
    expect(r.status).toBe(201)
    const id = r.body.data.task.id as string
    await h.good(h.claimTask('aa', id))
    await h.good(h.report('aa', id, { status: 'failed', summary: '不成', reason: '额度用完' }))
  }
  /** 换个时区再看同一份。 */
  const again = async (written: LedgerEvent) => {
    const items: Item[] = (await h.unbound('/v1/inbox')).body.data?.items ?? []
    return [items.filter((i) => i.id.startsWith('rpt.')), unboundEvent(h.store, written)]
  }
  return { h, morning, plain, again }
}

test('没有工作流的日子：和以前一个字节不差；第二天有了，那一份才不给', async () => {
  const { h, morning, plain } = await hub()
  await plain('普通的一件')
  const first = await morning()
  expect(first.mine).toBeDefined()
  expect(JSON.stringify(first.theirs)).toBe(JSON.stringify(first.mine as Item))
  expect(first.event).toEqual(first.written)

  const run = await h.start(APP, threeDrafts({ description: '内部演示，合稿代号紫色' }))
  await h.lose(run, 'draft', 1, '额度用完')
  await h.lose(run, 'draft', 2, '连不上')
  const second = await morning()
  expect(second.mine).toBeDefined()
  expect([second.theirs, second.event]).toEqual([undefined, null])
  for (const mark of ['内部演示', '代号紫色', '日报']) expect(second.all).not.toContain(mark)
})

test('只有一个数字和它有关，也整份不给', async () => {
  const { h, morning, plain } = await hub()
  await plain('普通的一件')
  const run = await h.start(APP, threeDrafts())
  // 当天就结束了，没有留下提醒，日报里只有几个数算上了它。
  await h.decide(run, { op: 'stop' })
  await h.reactor?.idle()
  expect(h.store.listInboxItems({ source: 'flow', state: 'open' })).toEqual([])
  const { mine, theirs, event } = await morning()
  expect(mine).toBeDefined()
  expect([theirs, event]).toEqual([undefined, null])
})

test('那天没有动静，但还停着等使用者：日报里有它，不给；都结束以后的那一天照常给', async () => {
  const { h, morning, plain } = await hub()
  const run = await h.start(APP, threeDrafts())
  const { task, role } = await h.claim(run, 'draft', 1)
  await h.good(h.report(role, task, h.question))
  await morning()
  h.clock.time += 1000
  // 又过了整整一天，只有普通任务有动静。
  h.clock.time = startOfLocalDay(h.clock.time, 1) + HOUR
  await plain('普通的一件')
  const waiting = await morning()
  expect(waiting.mine).toBeDefined()
  expect([waiting.theirs, waiting.event]).toEqual([undefined, null])

  await h.decide(run, { op: 'stop' })
  h.clock.time += DAY
  await plain('普通的又一件')
  const after = await morning()
  expect(after.mine).toBeDefined()
  expect(JSON.stringify(after.theirs)).toBe(JSON.stringify(after.mine as Item))
  expect(after.event).toEqual(after.written)
})

test('算进了什么写日报时就记下：写完换个时区再看，还是不给', async () => {
  const { h, morning, plain, again } = await hub()
  process.env.TZ = 'Asia/Taipei'
  // 当地凌晨 1 点，在世界时还是前一天。
  h.clock.time = startOfLocalDay(h.clock.time, 1) + HOUR
  await h.decide(await h.start(APP, threeDrafts()), { op: 'stop' })
  h.clock.time += 12 * HOUR
  await plain('普通的一件')
  const { mine, theirs, event, written } = await morning()
  expect(mine).toBeDefined()
  expect([theirs, event]).toEqual([undefined, null])
  process.env.TZ = 'UTC'
  expect(await again(written)).toEqual([[], null])
})

test('那天工作流只有领取，日报里一个数也没算上它：照常给', async () => {
  const { h, morning, plain } = await hub()
  const run = await h.start(APP, threeDrafts({ limits: { parallel: 2, hours: 168 } }))
  await morning()
  h.clock.time = startOfLocalDay(h.clock.time, 1) + HOUR
  await h.claim(run, 'draft', 1)
  await plain('普通的一件')
  const { mine, theirs, event, written } = await morning()
  expect(mine).toBeDefined()
  expect(JSON.stringify(theirs)).toBe(JSON.stringify(mine as Item))
  expect(event).toEqual(written)
})

test('对话的提醒算进了日报，也整份不给；转述来的任务照常给', async () => {
  const { h, morning, plain } = await hub()
  await plain('普通的一件')
  must(
    h.store.append(
      {
        type: 'inbox.item_created',
        workspace: APP,
        payload: {
          item_id: 'chat.q-0123456789abcdef.1',
          level: 'decide',
          source: 'chat',
          source_ref: 'q-0123456789abcdef',
          title: '等你',
        },
      },
      sys,
    ),
  )
  const { mine, theirs, event, written } = await morning()
  expect(mine).toBeDefined()
  expect([theirs, event]).toEqual([undefined, null])
  const payload = written.payload as DailyReport
  expect(payload.basis_kinds).toEqual(['chat'])
  const as = (basis_kinds?: DailyReport['basis_kinds']) =>
    unboundEvent(h.store, { ...written, payload: { ...payload, basis_kinds } } as LedgerEvent)
  // 以前写的没有这一项。
  for (const kinds of [undefined, ['relayed']] as const)
    expect(as(kinds && [...kinds])).not.toBeNull()
})
