import { afterAll, beforeAll, expect, test } from 'bun:test'
import type { FlowDefinition } from '@raindown/core'
import { sweepExpiredClaims } from '../src/delivery/expiry.ts'
import { type FlowHubOptions, flowBench, HOUR, PEOPLE, threeDrafts } from './flow-hub-fixtures.ts'
import { startReceiver, type WakeReceiver } from './wake-hub-fixtures.ts'

/**
 * 放行到发通知（add-flows 4.8 第 3 条、D10）：真实中枢、本机接收端。"没收到"靠同一个 bot 之后的正向对照证明：
 * 同一个 bot 的通知严格一条接一条，先到的一定先数到。
 */

const APP = 'ws/demo-app'
const TIMES = 20
const rx: WakeReceiver = startReceiver()
afterAll(() => rx.stop())
const fresh = flowBench([APP])
type Hub = Awaited<ReturnType<typeof fresh>>

let made = 0
/** 每次一套新的接收地址，互不相混；`count`、`nth` 按 bot 数。 */
async function hub(o: FlowHubOptions = {}) {
  const h = await fresh({ wake: true, ...o })
  const tag = `h${made++}`
  for (const id of Object.keys(PEOPLE))
    h.edit(id, { wake: { url: rx.url(`${tag}-${id}`), pickup_minutes: 60 } })
  return {
    h,
    count: (id: string) => rx.count(`${tag}-${id}`),
    nth: (id: string, n: number) => rx.nth(`${tag}-${id}`, n),
    /** 给他另派一件普通的活，等这一条到了，前面该发的都已经发了。 */
    async settled(id: string, before: number) {
      const r = await h.user('POST', '/v1/delivery-tasks', {
        workspace: APP,
        goal: '普通的一件',
        assignee: id,
      })
      expect(r.status).toBe(201)
      await rx.nth(`${tag}-${id}`, before + 1)
      expect(rx.count(`${tag}-${id}`)).toBe(before + 1)
    },
  }
}
const limited = (parallel: number, over: Partial<FlowDefinition> = {}) =>
  threeDrafts({ limits: { hours: 24, parallel }, ...over })

beforeAll(() => {
  // 接收端先热一次，第一组的用时里不混进去。
  return fetch(rx.url('warm')).then((r) => r.text())
})

test(`放行到发通知 ${TIMES} 次，都不超过 2 秒，各收到恰好一次`, async () => {
  const took: number[] = []
  for (let i = 0; i < TIMES; i++) {
    const { h, nth, count } = await hub()
    let at = performance.now()
    const run = await h.start(APP, threeDrafts())
    await Promise.all(['aa', 'bb', 'cc'].map((id) => nth(id, 1)))
    took.push(performance.now() - at)
    for (const n of [1, 2]) await h.submit(run, 'draft', n)
    expect(count('demo-bot')).toBe(0)
    at = performance.now()
    await h.submit(run, 'draft', 3)
    const got = await nth('demo-bot', 1)
    took.push(performance.now() - at)
    // 通知里只有去哪里领，没有工作流的内容。
    for (const mark of ['写好了', run, '多方独立出方案', h.sheetsOf(run, 'draft')[0] as string])
      expect(got.body).not.toContain(mark)
  }
  expect(Math.max(...took)).toBeLessThan(2000)
}, 60_000)

/** 名额是 1：aa 占着，bb、cc 等着。空出来的办法各一种，之后 bb 和 cc 各收到恰好一次。 */
const FREED: Record<string, (h: Hub, run: string, task: string) => Promise<unknown>> = {
  交了: (h, run) => h.submit(run, 'draft', 1),
  报失败: (h, _run, task) =>
    h.good(h.report('aa', task, { status: 'failed', summary: '不成', reason: '额度用完' })),
  提问: (h, _run, task) => h.good(h.report('aa', task, h.question)),
  到期: async (h) => {
    h.edit('aa', { claim_minutes: 30 })
    h.clock.time += HOUR
    expect(sweepExpiredClaims(h.store, h.clock.now)).toBe(1)
  },
  点了不要: (h, run) => h.decide(run, { op: 'drop', step: 'draft', seat: 1 }),
  换人: (h, run, task) => {
    h.edit('dd', { model: 'model-e' })
    return h.decide(run, {
      op: 'swap',
      step: 'draft',
      seat: 1,
      to: 'dd',
      stopped_claim: h.claimOf(task),
    })
  },
}
for (const [how, free] of Object.entries(FREED))
  test(`满员时等着的不发通知；${how}空出以后，等着的真的收到一次`, async () => {
    const { h, nth, count, settled } = await hub()
    h.edit('aa', { claim_minutes: 30 })
    const run = await h.start(APP, limited(1))
    // 开跑时还没有人在做，三个都收得到；aa 先领走，名额就满了，来领的被拒，说空出来会再通知。
    await Promise.all(['aa', 'bb', 'cc'].map((id) => nth(id, 1)))
    const { task } = await h.claim(run, 'draft', 1)
    const refused = await h.claimTask('bb', h.taskOf(run, 'draft', 2))
    expect(refused.body.error.code).toBe('flow_full')
    // 满着时有别的动静，也不发。
    await settled('bb', 1)
    await settled('cc', 1)
    await free(h, run, task)
    await Promise.all(['bb', 'cc'].map((id) => nth(id, 3)))
    await settled('bb', 3)
    await settled('cc', 3)
    expect(count('bb')).toBe(4)
    expect((await h.claimTask('bb', h.taskOf(run, 'draft', 2))).status).toBe(200)
  }, 20_000)

test('满着时才建好的那份：一直没收到，空出来才收到恰好一次；重启也不丢、不重复', async () => {
  const { h, nth, count } = await hub()
  const run = await h.start(APP, limited(2))
  await Promise.all(['aa', 'bb', 'cc'].map((id) => nth(id, 1)))
  await h.submit(run, 'draft', 1)
  await h.claim(run, 'draft', 2)
  await h.claim(run, 'draft', 3)
  // 两个在做，满了；这时退回第一份，重来的那张已经建好。
  await h.decide(run, { op: 'rework', step: 'draft', seat: 1, note: '再细一点' })
  const refused = await h.claimTask('aa', h.taskOf(run, 'draft', 1))
  expect(refused.body.error.code).toBe('flow_full')
  const back = await h.restart()
  back.wake?.review()
  await back.user('POST', '/v1/delivery-tasks', {
    workspace: APP,
    goal: '普通的一件',
    assignee: 'aa',
  })
  await nth('aa', 2)
  expect(count('aa')).toBe(2)
  await back.submit(run, 'draft', 2)
  await nth('aa', 3)
  expect((await back.claimTask('aa', back.taskOf(run, 'draft', 1))).status).toBe(200)
  await back.submit(run, 'draft', 1)
  expect(count('aa')).toBe(3)
}, 20_000)

test('停下时来领被拒；换好人恢复以后，那个 bot 再收到一次并领到', async () => {
  const { h, nth, settled } = await hub()
  h.edit('dd', { model: 'model-e' })
  const run = await h.start(APP, threeDrafts())
  await nth('cc', 1)
  await h.lose(run, 'draft', 1, '额度用完')
  await h.lose(run, 'draft', 2, '连不上')
  const cc = h.taskOf(run, 'draft', 3)
  expect((await h.claimTask('cc', cc)).body.error.code).toBe('flow_paused')
  await settled('cc', 1)
  await h.decide(run, { op: 'swap', step: 'draft', seat: 1, to: 'dd' })
  await Promise.all([nth('dd', 1), nth('cc', 3)])
  await settled('cc', 3)
  expect((await h.claimTask('cc', cc)).status).toBe(200)
}, 20_000)

test('选好人时还停着：不通知；延长时限以后，换上的那位收到一次', async () => {
  const { h, nth, settled } = await hub()
  const run = await h.start(APP, threeDrafts())
  h.edit('dd', { model: 'model-e' })
  await h.lose(run, 'draft', 1, '额度用完')
  await h.lose(run, 'draft', 2, '连不上')
  h.clock.time += 25 * HOUR
  await h.runtime.sweep()
  await h.decide(run, { op: 'swap', step: 'draft', seat: 1, to: 'dd' })
  expect(h.view(run).pauses.map((p) => p.pause.reason)).toEqual(['deadline'])
  await h.decide(run, { op: 'more_time', hours: 5 })
  await nth('dd', 1)
  // 恰好一次：停着的时候没有先发过。
  await settled('dd', 1)
  expect((await h.claimTask('dd', h.taskOf(run, 'draft', 1))).status).toBe(200)
}, 20_000)

test('登记改错又改对：没有别的动静，定时看一遍也会再叫', async () => {
  const { h, nth, settled } = await hub()
  const run = await h.start(APP, threeDrafts())
  await nth('bb', 1)
  h.edit('bb', { model: undefined })
  await h.submit(run, 'draft', 1)
  expect((await h.claimTask('bb', h.taskOf(run, 'draft', 2))).status).toBe(409)
  await settled('bb', 1)
  h.edit('bb', { model: 'model-b' })
  h.wake?.refreshSlots()
  await nth('bb', 3)
  await settled('bb', 3)
}, 20_000)

test('停掉以后不再有通知；重发的上报不多一次', async () => {
  const { h, nth, settled } = await hub()
  const run = await h.start(APP, threeDrafts())
  for (const n of [1, 2]) await h.submit(run, 'draft', n)
  const { task, claim } = await h.claim(run, 'draft', 3)
  const body = { ...h.readyBody(run, 'draft', 'cc'), idempotency_key: 'k' }
  await h.good(h.report('cc', task, body, claim))
  await nth('demo-bot', 1)
  for (let i = 0; i < 5; i++) await h.good(h.report('cc', task, body, claim))
  await settled('demo-bot', 1)
  await h.decide(run, { op: 'stop' })
  await settled('demo-bot', 2)
}, 20_000)
