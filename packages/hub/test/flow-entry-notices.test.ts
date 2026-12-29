import { afterAll, expect, setDefaultTimeout, test } from 'bun:test'
import { APP, ENTRY, entryBench, runs } from './flow-entry-fixtures.ts'
import type { FlowHub } from './flow-hub-fixtures.ts'
import { startReceiver, type WakeReceiver } from './wake-hub-fixtures.ts'

/**
 * 运行的事叫总入口几次（add-playbook-flows F7）：真实中枢、本机接收端。"没叫"靠之后给它派一件普通的活证明：
 * 同一个 bot 的通知一条接一条，先到的一定先数到。
 */

setDefaultTimeout(30_000)
const rx: WakeReceiver = startReceiver()
afterAll(() => rx.stop())
const fresh = entryBench()

let made = 0
async function hub(who: readonly string[] = [ENTRY]) {
  const h = await fresh({}, { wake: true })
  const tag = `n${made++}`
  const wake = (id: string) =>
    h.edit(id, { wake: { url: rx.url(`${tag}-${id}`), pickup_minutes: 60 } })
  for (const id of who) wake(id)
  const extra: Record<string, number> = {}
  let now: FlowHub = h
  return {
    h,
    wake,
    tag: `${tag}-${ENTRY}`,
    /** 下一次通知到了先不回，直到调用返回的函数。 */
    hold: () => rx.hold(`${tag}-${ENTRY}`),
    nth: (n: number, id = ENTRY) => rx.nth(`${tag}-${id}`, n + (extra[id] ?? 0)),
    reopened: (next: FlowHub) => {
      now = next
    },
    /** 到此刻为止，运行的事一共叫了它几次。 */
    async told(id = ENTRY): Promise<number> {
      const r = await now.user('POST', '/v1/delivery-tasks', {
        ...{ workspace: APP, goal: '普通的一件', assignee: id },
      })
      expect(r.status).toBe(201)
      const { task } = r.body.data
      const sent = () =>
        now.wake?.sender.recent(id).some((x) => x.triggers.some((t) => t.task_id === task.id))
      while (!sent()) await new Promise((next) => setTimeout(next, 5))
      while (now.wake?.sender.activeRoles().includes(id))
        await new Promise((next) => setTimeout(next, 5))
      extra[id] = (extra[id] ?? 0) + 1
      return rx.count(`${tag}-${id}`) - extra[id]
    },
  }
}
type World = Awaited<ReturnType<typeof hub>>
const open = async ({ h }: World) => {
  await h.allow(runs)
  return (await h.ask({ playbook: runs.id })).body.data.run_id as string
}
/** 改到不能再改，停下来等本人。 */
async function exhaust({ h }: World, run: string) {
  if (h.seatOf(run, 'make').state !== 'submitted') await h.submit(run, 'make')
  while (h.view(run).status === 'running') {
    await h.submit(run, 'check', 1, { verdict: 'fix' })
    if (h.view(run).status === 'running') await h.submit(run, 'make')
  }
  expect(h.view(run).status).toBe('paused')
}

test('停过两次才走完：一共两次，第一次停下、最后走完；中间交了、退回都不叫；通知里没有内容', async () => {
  const w = await hub()
  const run = await open(w)
  await w.h.submit(run, 'make')
  expect(await w.told()).toBe(0)
  await exhaust(w, run)
  const got = await w.nth(1)
  for (const mark of [run, runs.id, '写好了']) expect(got.body).not.toContain(mark)
  expect(await w.told()).toBe(1)
  await w.h.decide(run, { op: 'once_more', step: 'check' })
  await exhaust(w, run)
  await w.h.decide(run, { op: 'use_as_is', step: 'check' })
  expect(w.h.view(run).status).toBe('your_turn')
  expect(await w.told()).toBe(1)
  await w.h.decide(run, { op: 'seen', step: 'confirm' })
  await w.nth(2)
  expect(await w.told()).toBe(2)
  const events = w.h.wake?.sender.recent(ENTRY).flatMap((r) => r.triggers.map((t) => t.event))
  expect(events?.filter((e) => e.startsWith('flow.'))).toEqual(['flow.paused', 'flow.ended'])
})

test('轮到本人看稿算停下；被停掉也叫一次；本人开的一次也不叫', async () => {
  const w = await hub()
  const mine = await w.h.start(APP, runs)
  await w.h.submit(mine, 'make')
  await w.h.submit(mine, 'check')
  await w.h.decide(mine, { op: 'seen', step: 'confirm' })
  expect(await w.told()).toBe(0)
  const run = await open(w)
  await w.h.submit(run, 'make')
  await w.h.submit(run, 'check')
  expect(await w.told()).toBe(1)
  await w.h.decide(run, { op: 'stop' })
  expect(await w.told()).toBe(2)
})

test('例行的走完叫一次，没开成的每条都通知到；换了总入口、重启都不重发，本人什么都收不到', async () => {
  const w = await hub([ENTRY, 'dd'])
  const run = await w.h.every('2026-12-28')
  await w.h.submit(run, 'look', 1, { verdict: '正常' })
  await w.nth(1)
  expect(w.h.runtime.inbox(run)).toEqual([])
  expect(w.h.service.waitingRuns(null)).toEqual([])
  for (const day of ['2026-12-29', '2026-12-30']) {
    w.h.miss(day)
    w.h.miss(day)
    await w.nth(day === '2026-12-29' ? 2 : 3)
  }
  expect(await w.told()).toBe(3)
  w.h.edit('dd', { can: ['task_create'] })
  w.h.set({ role: 'dd' })
  const next = await w.h.restart()
  w.reopened(next)
  next.wake?.review()
  expect(await w.told('dd')).toBe(0)
  expect(await w.told()).toBe(3)
})

test('连着没开成、停下和走完撞在一起：每条都通知到一次，前一次没发完时到的合成一次，放不下的写还有几条', async () => {
  const w = await hub()
  const run = await open(w)
  const release = w.hold()
  const ids = [w.h.miss('2026-12-20')]
  await w.nth(1)
  // 第一次还没发完，又来了十二条：停下、停掉，和十次没开成。
  await w.h.submit(run, 'make')
  await w.h.submit(run, 'check')
  await w.h.decide(run, { op: 'stop' })
  for (let day = 10; day < 20; day++) ids.push(w.h.miss(`2026-12-${day}`))
  expect(rx.count(w.tag)).toBe(1)
  release()
  await w.nth(2)
  expect(await w.told()).toBe(2)
  const [first, second] = w.h.wake?.sender.recent(ENTRY) ?? []
  expect(first).toMatchObject({
    triggers: [{ event: 'flow.missed', task_id: ids[0] }],
    more_triggers: 0,
  })
  expect(second?.triggers).toEqual([
    { event: 'flow.paused', task_id: run },
    { event: 'flow.ended', task_id: run },
    ...ids.slice(1, 9).map((task_id) => ({ event: 'flow.missed' as const, task_id })),
  ])
  expect(second?.more_triggers).toBe(2)
  // 是哪几条在列表里，放不下的写还有几条，按编号都读得到。
  const { runs: listed } = (await w.h.tool(ENTRY, 'task_list', {})).body.data
  expect(listed.at(-1)).toBe('还有 7 次没列')
  for (const id of ids)
    expect((await w.h.tool(ENTRY, 'task_show', { id })).body.data).toMatchObject({ id })
})

test('停下时叫过，重启以后再停不再叫，走完照叫', async () => {
  const w = await hub()
  const run = await open(w)
  await exhaust(w, run)
  expect(await w.told()).toBe(1)
  const next = await w.h.restart()
  w.reopened(next)
  await next.decide(run, { op: 'once_more', step: 'check' })
  const at = { ...w, h: { ...w.h, ...next } } as World
  await exhaust(at, run)
  expect(await w.told()).toBe(1)
  await next.decide(run, { op: 'stop' })
  expect(await w.told()).toBe(2)
})

test('暂停时停下、走完、没开成：都没有通知，恢复后也不补；没登记通知的不出错，登记以后也不补', async () => {
  for (const how of ['暂停', '没登记'] as const) {
    const w = await hub(how === '暂停' ? [ENTRY] : [])
    const run = await open(w)
    if (how === '暂停') w.h.set({ paused: true })
    await w.h.submit(run, 'make')
    await w.h.submit(run, 'check')
    w.h.miss('2026-12-28')
    if (how === '暂停') w.h.set({})
    else {
      while (w.h.wake?.sender.activeRoles().length) await new Promise((next) => setImmediate(next))
      w.wake(ENTRY)
    }
    w.h.wake?.refreshSlots()
    expect([how, await w.told()]).toEqual([how, 0])
    await w.h.decide(run, { op: 'seen', step: 'confirm' })
    expect([how, await w.told()]).toEqual([how, 1])
  }
})
