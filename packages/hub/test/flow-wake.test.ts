import { afterAll, beforeAll, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import type { FlowDefinition } from '@raindown/core'
import { sweepExpiredClaims } from '../src/delivery/expiry.ts'
import { sweepPickupOverdue } from '../src/delivery/pickup-overdue.ts'
import { wakeStatePath } from '../src/wake/state.ts'
import {
  type FlowHubOptions,
  flowBench,
  HOUR,
  PEOPLE,
  type Person,
  threeDrafts,
} from './flow-hub-fixtures.ts'
import { startReceiver, type WakeReceiver } from './wake-hub-fixtures.ts'

/**
 * 放行到发通知（add-flows 4.8 第 3 条、D10）：真实中枢、本机接收端。"没收到"靠同一个 bot 之后的正向对照证明：
 * 同一个 bot 的通知严格一条接一条，先到的一定先数到。
 */

const APP = 'ws/demo-app'
const TIMES = 20
const rx: WakeReceiver = startReceiver()
afterAll(() => rx.stop())
/** 八个位置用的人，模型各不相同。 */
const EIGHT = Array.from({ length: 8 }, (_, i) => `w${i + 1}`)
const ALL: Record<string, Person> = {
  ...PEOPLE,
  ...Object.fromEntries(EIGHT.map((id) => [id, { name: `示例 ${id}`, model: `model-${id}` }])),
}
const fresh = flowBench([APP], ALL)
type Hub = Awaited<ReturnType<typeof fresh>>

let made = 0
/** 每次一套新的接收地址，互不相混；`count`、`nth` 按 bot 数。 */
async function hub(o: FlowHubOptions = {}) {
  const h = await fresh({ wake: true, ...o })
  const tag = `h${made++}`
  const wake = (id: string) => ({ url: rx.url(`${tag}-${id}`), pickup_minutes: 60 })
  for (const id of Object.keys(ALL)) h.edit(id, { wake: wake(id) })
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

/** 名额是 1：aa 占着，bb、cc 等着。空出来的办法各一种，之后只叫下一个，恰好一次。 */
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
}
for (const [how, free] of Object.entries(FREED))
  test(`空几个位置就叫几个；${how}空出一个，只叫下一个，恰好一次`, async () => {
    const { h, nth, settled } = await hub()
    h.edit('aa', { claim_minutes: 30 })
    const run = await h.start(APP, limited(1))
    await nth('aa', 1)
    const { task } = await h.claim(run, 'draft', 1)
    const refused = await h.claimTask('bb', h.taskOf(run, 'draft', 2))
    expect(refused.body.error.code).toBe('flow_full')
    // 没轮到的一次也没叫过。
    await settled('bb', 0)
    await settled('cc', 0)
    await free(h, run, task)
    await nth('bb', 2)
    await settled('bb', 2)
    await settled('cc', 1)
    expect((await h.claimTask('bb', h.taskOf(run, 'draft', 2))).status).toBe(200)
  }, 20_000)

test('换人空出来的位置，先叫排在前面的；换上来的等下一个', async () => {
  const { h, nth, settled } = await hub()
  h.edit('dd', { model: 'model-e' })
  const run = await h.start(APP, limited(1))
  const { task } = await h.claim(run, 'draft', 1)
  const stopped_claim = h.claimOf(task)
  await h.decide(run, { op: 'swap', step: 'draft', seat: 1, to: 'dd', stopped_claim })
  await nth('dd', 1)
  await settled('dd', 1)
  await settled('bb', 0)
  await settled('cc', 0)
}, 20_000)

/** 八个位置、同时做一个的一步，之后合稿。 */
const eight = (): FlowDefinition => {
  const def = limited(1)
  return {
    ...def,
    places: { ...def.places, writer: { who: EIGHT, different_models: true } },
  } as FlowDefinition
}

test('八个位置同时做一个：每人恰好叫一次，来了都领得到', async () => {
  const { h, nth, count } = await hub()
  const run = await h.start(APP, eight())
  for (const [i, id] of EIGHT.entries()) {
    await nth(id, 1)
    for (const [j, other] of EIGHT.entries()) expect(count(other)).toBe(j <= i ? 1 : 0)
    await h.submit(run, 'draft', i + 1)
  }
  await nth('demo-bot', 1)
  for (const id of EIGHT) expect(count(id)).toBe(1)
}, 30_000)

test('叫了 5 分钟还没来领，再叫下一个；先来的先领，被抢先的等空出来再叫', async () => {
  const { h, nth, count, settled } = await hub()
  const run = await h.start(APP, limited(1))
  await nth('aa', 1)
  h.clock.time += 5 * 60_000 - 1
  h.wake?.refreshSlots()
  await settled('bb', 0)
  h.clock.time += 1
  h.wake?.refreshSlots()
  await nth('bb', 2)
  expect(count('cc')).toBe(0)
  await h.claim(run, 'draft', 2)
  expect((await h.claimTask('aa', h.taskOf(run, 'draft', 1))).body.error.code).toBe('flow_full')
  await h.submit(run, 'draft', 2)
  await nth('aa', 2)
  expect((await h.claimTask('aa', h.taskOf(run, 'draft', 1))).status).toBe(200)
  await settled('cc', 0)
}, 20_000)

/** 等发出去的通知都收完尾：收尾的那一刻，催领按规矩先不算。 */
const quiet = async (h: Pick<Hub, 'wake'>) => {
  while ((h.wake?.sender.activeRoles().length ?? 0) > 0) await Bun.sleep(5)
}
/** 有没有哪张提醒过没人来领；正在发的先等它发完。 */
const overdue = async (h: Pick<Hub, 'store' | 'wake'>) => {
  await quiet(h)
  sweepPickupOverdue(h.store, undefined, h.wake?.waited)
  return h.store.pickupOverdueRounds().map((r) => r.task_id)
}

test('催领从轮到那一刻起算；重启沿用，按那一轮回收', async () => {
  const { h, nth } = await hub()
  const run = await h.start(APP, limited(1))
  await h.claim(run, 'draft', 1)
  h.clock.time += 2 * HOUR
  expect(await overdue(h)).toEqual([])
  await h.submit(run, 'draft', 1)
  await nth('bb', 1)
  const file = () => JSON.parse(readFileSync(wakeStatePath(h.home), 'utf8'))
  const seq = h.store.taskRound(h.taskOf(run, 'draft', 2))?.seq as number
  expect(Object.keys(file().turns)).toEqual([String(seq)])
  h.clock.time += 60_000
  const back = await h.restart()
  back.wake?.review()
  expect(await overdue(back)).toEqual([])
  back.clock.time += 58 * 60_000
  back.wake?.refreshSlots()
  expect(await overdue(back)).toEqual([])
  back.clock.time += 60_000
  expect(await overdue(back)).toEqual([back.taskOf(run, 'draft', 2)])
  await back.submit(run, 'draft', 2)
  await back.submit(run, 'draft', 3)
  expect(file().turns?.[String(seq)]).toBeUndefined()
}, 20_000)

test('没登记通知的也按轮次：没轮到的不催，叫不到的 5 分钟后让给下一个', async () => {
  const { h, nth } = await hub()
  h.people.aa = { ...PEOPLE.aa, name: '示例甲', workspaces: [APP] }
  h.edit('aa', {})
  const run = await h.start(APP, limited(1))
  h.wake?.refreshSlots()
  h.clock.time += 5 * 60_000
  h.wake?.refreshSlots()
  await nth('bb', 1)
  const seqOf = (n: number) => h.store.taskRound(h.taskOf(run, 'draft', n))
  const waited = (id: string, n: number) => {
    const round = seqOf(n) as { seq: number; ts: string }
    return h.wake?.waited(id, { ...round, task_id: h.taskOf(run, 'draft', n) }, h.clock.now())
  }
  h.clock.time += 1000
  await quiet(h)
  expect(waited('aa', 1)).toBe(5 * 60_000 + 1000)
  expect(waited('cc', 3)).toBeNull()
}, 20_000)

test('以前的去重记录里没有轮次也认；没有工作流时一个字不多', async () => {
  const { h, nth, settled } = await hub()
  await settled('aa', 0)
  const path = wakeStatePath(h.home)
  const before = readFileSync(path, 'utf8')
  expect(Object.keys(JSON.parse(before))).toEqual(['version', 'sent', 'waited', 'open'])
  const run = await h.start(APP, limited(1))
  await nth('aa', 2)
  await h.submit(run, 'draft', 1)
  await nth('bb', 1)
  const { turns, ...old } = JSON.parse(readFileSync(path, 'utf8'))
  expect(Object.keys(turns)).toHaveLength(1)
  writeFileSync(path, JSON.stringify(old))
  const back = await h.restart()
  back.wake?.review()
  // 不知道轮到过谁，就从头轮：排在最前面的 bb 再叫一次。
  await nth('bb', 2)
  expect((await back.claimTask('bb', back.taskOf(run, 'draft', 2))).status).toBe(200)
}, 20_000)

test('满着时才重来的那份：一直没叫，空出来才叫恰好一次；重启也不丢、不重复', async () => {
  const { h, nth, count } = await hub()
  const run = await h.start(APP, limited(2))
  await Promise.all(['aa', 'bb'].map((id) => nth(id, 1)))
  await h.submit(run, 'draft', 1)
  await nth('cc', 1)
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

test('登记改错又改对：停下请使用者换人，改回来就自己接着走，再叫一次', async () => {
  const { h, nth, settled } = await hub()
  const run = await h.start(APP, threeDrafts())
  await nth('bb', 1)
  h.edit('bb', { model: undefined })
  await h.runtime.sweep()
  expect(h.view(run).pauses.map((p) => p.message)).toEqual([
    expect.stringContaining('示例乙 还没填用的是什么模型'),
  ])
  expect((await h.claimTask('bb', h.taskOf(run, 'draft', 2))).status).toBe(409)
  await settled('bb', 1)
  h.edit('bb', { model: 'model-b' })
  await h.runtime.sweep()
  await nth('bb', 3)
  await settled('bb', 3)
  expect(h.view(run).status).toBe('running')
  expect((await h.claimTask('bb', h.taskOf(run, 'draft', 2))).status).toBe(200)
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

/** 催的是哪几张，按提醒真的写下的那一条。 */
const reminded = async (h: Pick<Hub, 'store' | 'wake'>) => {
  await overdue(h)
  return h.store
    .eventsAfter(0, {}, -1)
    .flatMap((e) => (e.type === 'task.pickup_overdue' ? [[e.payload.role, e.task_id]] : []))
}

test('没登记通知的人轮到了也催，从轮到那一刻算；没轮到的不催', async () => {
  const { h, nth } = await hub()
  h.people.aa = { ...PEOPLE.aa, name: '示例甲', workspaces: [APP], claim_minutes: 120 }
  h.edit('aa', {})
  const run = await h.start(APP, limited(1))
  h.wake?.refreshSlots()
  h.clock.time += 5 * 60_000
  h.wake?.refreshSlots()
  await nth('bb', 1)
  h.clock.time += 55 * 60_000
  h.wake?.refreshSlots()
  // 自己来的等一次领取那么久，收通知的照他登记的。
  expect(await reminded(h)).toEqual([])
  h.clock.time += 5 * 60_000
  h.wake?.refreshSlots()
  expect(await reminded(h)).toEqual([['bb', h.taskOf(run, 'draft', 2)]])
  h.clock.time += 55 * 60_000
  h.wake?.refreshSlots()
  expect(await reminded(h)).toContainEqual(['aa', h.taskOf(run, 'draft', 1)])
}, 20_000)

/** 三步同时开始，前两步是同一个人；都交了再合。 */
const twice = (parallel: number): FlowDefinition => {
  const def = limited(parallel)
  const [draft, merge] = def.steps
  const one = (id: string, by: string) => ({ ...draft, id, by, separate: undefined })
  return {
    ...def,
    places: { one: { who: ['aa'] }, two: { who: ['bb'] }, lead: { who: ['demo-bot'] } },
    steps: [
      one('first', 'one'),
      one('second', 'one'),
      one('third', 'two'),
      { ...merge, after: ['first', 'second', 'third'], at_least: undefined },
    ].map((s) => JSON.parse(JSON.stringify(s))),
  } as FlowDefinition
}

test('一个人占两个位置、只能领一份：先分给他一份，另一个空位给下一个人；催的就是叫过的那几份', async () => {
  const { h, nth, count, settled } = await hub()
  h.edit('aa', { max_active: 1 })
  const run = await h.start(APP, twice(2))
  await Promise.all([nth('aa', 1), nth('bb', 1)])
  await settled('bb', 1)
  expect(count('aa')).toBe(1)
  for (let i = 0; i < 12; i++) {
    h.clock.time += 5 * 60_000
    h.wake?.refreshSlots()
  }
  const [first, second] = [h.taskOf(run, 'first'), h.taskOf(run, 'second')]
  // 轮到过的到时都催；第二份一直没轮到他，不催。
  expect((await reminded(h)).filter(([, t]) => t !== undefined)).toEqual(
    expect.arrayContaining([
      ['aa', first],
      ['bb', h.taskOf(run, 'third')],
    ]),
  )
  expect((await reminded(h)).map(([, t]) => t)).not.toContain(second)
  // 交了一份，才轮到他的第二份。
  await h.submit(run, 'first')
  await h.clock.advance(60_000)
  await nth('aa', 2)
  expect((await h.claimTask('aa', second)).status).toBe(200)
}, 20_000)

test('名额按这个人的全部运行一起扣', async () => {
  const { h, nth, count, settled } = await hub()
  h.edit('aa', { max_active: 1 })
  const one = await h.start(APP, twice(2))
  await nth('aa', 1)
  const two = await h.start(APP, twice(1))
  // 另一次运行里他也排第一，但名额已经分出去了：那个空位给 bb。
  await nth('bb', 2)
  await settled('bb', 2)
  expect(count('aa')).toBe(1)
  await h.submit(one, 'first')
  await h.clock.advance(60_000)
  await nth('aa', 2)
  expect((await h.claimTask('aa', h.taskOf(one, 'second'))).status).toBe(200)
  expect(h.view(two).status).toBe('running')
}, 20_000)

test('没送到、停着等补发的，不算轮到他了就一起作罢；重新轮到是新的一次通知', async () => {
  const ids: string[] = []
  const { h } = await hub({
    wake: {
      async url({ body, onSent }) {
        ids.push((JSON.parse(body) as { id: string }).id)
        // 第一次没连上，之后都收到。
        if (ids.length === 1) return 'unreachable'
        onSent?.()
        return 'ok'
      },
      command: () => {
        throw new Error('这里只用地址')
      },
    },
  })
  h.edit('aa', { wake: { url: 'http://127.0.0.1:9/aa', body: '{"id":"{{id}}"}' } })
  const run = await h.start(APP, limited(1))
  await quiet(h)
  expect(ids.length).toBe(1)
  // 到了补发的时候他不合适：先停着，轮次收回以后作罢。
  h.edit('aa', { model: undefined })
  await h.clock.advance(30_000)
  await quiet(h)
  await h.runtime.sweep()
  h.wake?.refreshSlots()
  await quiet(h)
  expect([h.view(run).pauses.length, ids.length]).toEqual([1, 1])
  h.edit('aa', { model: 'model-a' })
  await h.runtime.sweep()
  h.wake?.refreshSlots()
  await quiet(h)
  await h.clock.advance(5 * 60_000 - 1000)
  await quiet(h)
  expect(ids.length).toBe(2)
  expect(ids[1]).not.toBe(ids[0] as string)
}, 20_000)
