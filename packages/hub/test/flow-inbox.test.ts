import { expect, test } from 'bun:test'
import { flowBench, HOUR, threeDrafts } from './flow-hub-fixtures.ts'

/** "等你"里工作流的条目（add-flows 4.9；inbox "工作流等你的条目"）：什么时候有、什么时候关、什么时候是新的一条。 */

const APP = 'ws/demo-app'
const OTHER = 'ws/demo-other'
const fresh = flowBench([APP, OTHER])
type Hub = Awaited<ReturnType<typeof fresh>>

const items = async (h: Pick<Hub, 'store' | 'reactor'>) => {
  await h.reactor?.idle()
  return h.store
    .listInboxItems({ source: 'flow', limit: -1 })
    .sort((a, b) => Number.parseInt(a.short_id, 36) - Number.parseInt(b.short_id, 36))
}
const openIds = async (h: Pick<Hub, 'store' | 'reactor'>) =>
  (await items(h)).filter((i) => i.state === 'open').map((i) => i.id)
const threeWithSpare = async (h: Hub) => {
  h.edit('dd', { model: 'model-e' })
  return h.start(APP, threeDrafts())
}

test('换了人、份数够得着了：那条关；换上的人也没成又停，是新的一条', async () => {
  const h = await fresh({ inbox: true })
  const run = await threeWithSpare(h)
  for (const n of [1, 2]) await h.lose(run, 'draft', n, '额度用完')
  const [first] = await items(h)
  expect(first).toMatchObject({ state: 'open', source_ref: run, task_id: null, actions: [] })
  expect(first?.title).toBe('[ws/demo-app] 工作流停下了：多方独立出方案')
  expect(first?.body).toContain('现在最多只能凑齐 1 份')
  expect(first?.body).toContain('示例甲（aa） 报失败：额度用完')
  expect(first?.body).toContain(`/ui/runs/${run}`)
  await h.decide(run, { op: 'swap', step: 'draft', seat: 1, to: 'dd' })
  expect(await openIds(h)).toEqual([])

  // 换上的也没成：又停，是新的一条。
  await h.lose(run, 'draft', 1, '也不行')
  const [, second] = await items(h)
  expect(second).toMatchObject({ state: 'open' })
  expect(second?.id).not.toBe(first?.id as string)
  expect(second?.body).toContain('示例丁（dd） 报失败：也不行')
})

test('三个都报失败才停，只换一个还不够：同一条，字跟着变，不重新提醒', async () => {
  const h = await fresh({ inbox: true })
  const run = await threeWithSpare(h)
  // 三个都先领走，停下以后在做的照样能报。
  const held = await Promise.all([1, 2, 3].map((n) => h.claim(run, 'draft', n)))
  for (const { role, task } of held)
    await h.good(
      h.report(role, task, { status: 'failed', summary: '不成', reason: `${role} 没成` }),
    )
  const [one] = await items(h)
  expect(one?.body).toContain('最多只能凑齐 0 份')
  expect(await openIds(h)).toEqual([one?.id as string])
  await h.decide(run, { op: 'swap', step: 'draft', seat: 1, to: 'dd' })
  const now = await items(h)
  expect(now).toHaveLength(1)
  expect(now[0]).toMatchObject({ id: one?.id, state: 'open' })
  expect(now[0]?.body).toContain('最多只能凑齐 1 份')
  expect(now[0]?.body).not.toContain('示例甲')
  h.edit('entry-bot', { can: [], model: 'model-f' })
  await h.decide(run, { op: 'swap', step: 'draft', seat: 2, to: 'entry-bot' })
  expect(await openIds(h)).toEqual([])
})

test('两处停因只解除一处：另一条还在', async () => {
  const h = await fresh({ inbox: true })
  const run = await threeWithSpare(h)
  for (const n of [1, 2]) await h.lose(run, 'draft', n, '额度用完')
  h.clock.time += 25 * HOUR
  await h.runtime.sweep()
  const both = await items(h)
  expect(both.map((i) => i.state)).toEqual(['open', 'open'])
  const [short, late] = both
  expect(late?.body).toContain('已超过 24 小时')
  await h.decide(run, { op: 'more_time', hours: 5 })
  expect(await openIds(h)).toEqual([short?.id as string])
  // 又到了时限：新的一条，写的是延长后的。
  h.clock.time += 6 * HOUR
  await h.runtime.sweep()
  const last = (await items(h)).at(-1)
  expect(last?.id).not.toBe(late?.id as string)
  expect(last?.body).toContain('已超过延长后的时间')
  await h.decide(run, { op: 'stop' })
  expect(await openIds(h)).toEqual([])
})

test('没有合适的人：登记改对，清扫以后关；再出现是新的一条', async () => {
  const h = await fresh({ inbox: true })
  const run = await h.start(APP, threeDrafts())
  for (const n of [1, 2, 3]) await h.submit(run, 'draft', n)
  h.edit('bb', { model: 'model-d' })
  await h.submit(run, 'merge')
  const [one] = await items(h)
  expect(one?.body).toContain('示例乙')
  h.edit('bb', { model: 'model-b' })
  await h.runtime.sweep()
  expect(await openIds(h)).toEqual([])
  h.edit('bb', { model: 'model-d' })
  await h.decide(run, { op: 'rework', step: 'merge', seat: 1, note: '再短一点' })
  await h.submit(run, 'merge')
  const ids = await openIds(h)
  expect(ids).toHaveLength(1)
  expect(ids).not.toContain(one?.id as string)
})

test('轮到使用者看：有一条；退回上游就关，重新轮到是新的一条；看完就关；重启不重复', async () => {
  const h = await fresh({ inbox: true })
  const run = await h.start(APP, threeDrafts())
  for (const n of [1, 2, 3]) await h.submit(run, 'draft', n)
  await h.submit(run, 'merge')
  await h.submit(run, 'review')
  const [one] = await items(h)
  expect(one?.title).toBe('[ws/demo-app] 轮到你看：多方独立出方案')
  await h.decide(run, { op: 'rework', step: 'merge', seat: 1, note: '再短一点' })
  expect(await openIds(h)).toEqual([])
  await h.submit(run, 'merge')
  expect(await openIds(h)).toEqual([])
  await h.submit(run, 'review')
  const again = await openIds(h)
  expect(again).toHaveLength(1)
  expect(again).not.toContain(one?.id as string)
  const seq = h.store.seq()
  const back = await h.restart()
  await back.runtime.sweep()
  expect(await openIds(back)).toEqual(again)
  expect(back.store.seq()).toBe(seq)
  await back.decide(run, { op: 'seen', step: 'confirm' })
  expect(await openIds(back)).toEqual([])
  expect((await items(back)).at(-1)?.closed?.reason).toBe('task_done')
})

test('中枢停着的时候停下、恢复的：开起来补上该有的，关掉不该有的', async () => {
  const h = await fresh({ inbox: true })
  const run = await threeWithSpare(h)
  const off = await h.restart({ inbox: false })
  for (const n of [1, 2]) await off.lose(run, 'draft', n, '额度用完')
  const on = await h.restart({ inbox: true })
  expect(await openIds(on)).toHaveLength(1)
  const off2 = await h.restart({ inbox: false })
  await off2.decide(run, { op: 'swap', step: 'draft', seat: 1, to: 'dd' })
  const on2 = await h.restart({ inbox: true })
  expect(await openIds(on2)).toEqual([])
})

test('只给使用者本人：角色读不了收件箱，没绑定角色的旧工具从列表、事件里都看不到', async () => {
  const h = await fresh({ inbox: true })
  const run = await threeWithSpare(h)
  for (const n of [1, 2]) await h.lose(run, 'draft', n, '额度用完')
  const [item] = await items(h)
  const mine = await h.user('GET', '/v1/inbox')
  expect(mine.text).toContain(item?.id as string)
  expect((await h.as('aa', 'GET', '/v1/inbox')).status).toBe(403)
  const plain = await h.user('POST', '/v1/delivery-tasks', { workspace: APP, goal: '普通的一件' })
  expect(plain.status).toBe(201)
  expect((await h.unbound('/v1/tasks')).text).toContain('普通的一件')
  for (const path of ['/v1/inbox', '/v1/inbox?state=all', '/v1/tasks']) {
    const text = (await h.unbound(path)).text
    for (const mark of [item?.id as string, run, '额度用完']) expect(text).not.toContain(mark)
  }
})
