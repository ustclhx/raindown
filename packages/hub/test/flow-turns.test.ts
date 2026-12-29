import { expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { raindownPaths } from '@raindown/core'
import { sweepAwaitPickup, sweepPickupOverdue } from '../src/delivery/pickup-overdue.ts'
import type { FlowTurn } from '../src/wake/state.ts'
import { wakeStatePath } from '../src/wake/state.ts'
import {
  type FlowHub,
  type FlowPage,
  flowBench,
  HOUR,
  type Person,
  sideBySide,
  threeDrafts,
} from './flow-hub-fixtures.ts'
import { must } from './ledger-helpers.ts'

/**
 * 轮到一次是一份记录（add-flows D3）：编号、次数、催没催过都跟着它；收回就整份作罢，重新轮到是新的一次。叫之前只问
 * 一处，轮到的就是他领下一件会拿到的。
 */

const APP = 'ws/demo-app'
const fresh = flowBench([APP])

/** 收发的一端在测试手里：谁收到了哪个编号，通不通由 `down` 说了算。 */
async function hub() {
  const got: [string, string][] = []
  const down = new Set<string>()
  const first = await fresh({
    wake: {
      async url({ body, onSent }) {
        const { role, id } = JSON.parse(body) as { role: string; id: string }
        got.push([role, id])
        if (down.has(role)) return 'unreachable'
        onSent?.()
        return 'ok'
      },
      command: () => {
        throw new Error('这里只用地址')
      },
    },
  })
  let h: FlowHub = first
  const listen = (role: string) =>
    h.edit(role, {
      wake: {
        url: `http://127.0.0.1:9/${role}`,
        body: '{"role":"{{role}}","id":"{{id}}"}',
        pickup_minutes: 60,
      },
    })
  for (const role of Object.keys(h.people)) listen(role)
  const quiet = async () => {
    await Bun.sleep(0)
    while ((h.wake?.sender.activeRoles().length ?? 0) > 0) await Bun.sleep(2)
  }
  /** 往后走，到点的定时都跑完。 */
  const pass = async (ms: number) => {
    await h.clock.advance(ms)
    await quiet()
  }
  /** 清扫一次：推进、看轮到谁、催领。 */
  const step = async () => {
    await h.runtime.sweep()
    h.wake?.refreshSlots()
    sweepPickupOverdue(h.store, undefined, h.wake?.waited)
    sweepAwaitPickup(h.store, undefined, h.wake?.waited)
    await quiet()
  }
  const idsOf = (role: string) => got.flatMap(([r, id]) => (r === role ? [id] : []))
  const reminded = () =>
    h.store
      .eventsAfter(0, {}, -1)
      .flatMap((e) => (e.type === 'task.pickup_overdue' ? [e.task_id] : []))
  const task = async (assignee: string) => {
    const r = await h.user('POST', '/v1/delivery-tasks', {
      workspace: APP,
      goal: '普通的',
      assignee,
    })
    expect(r.status).toBe(201)
    return r.body.data.task.id as string
  }
  /** 领下一件，拿到的是哪一张。 */
  const next = async (role: string): Promise<string | null> => {
    const data = await h.good(h.as(role, 'POST', '/v1/tasks/claim-next', {}))
    const mine = h.store.listTasks({ status: 'running', limit: -1 })
    const id = mine.find((t) => t.claim?.claim_id === data.claim?.claim_id)?.id ?? null
    if (id !== null) await h.readPages(role, id)
    return id
  }
  /** 弄坏一个人的角色文件；返回怎么弄好。 */
  const spoil = (role: string) => {
    const path = join(raindownPaths(h.home).config, 'principals', `${role}.yaml`)
    const good = readFileSync(path, 'utf8')
    writeFileSync(path, 'name: [')
    return () => writeFileSync(path, good)
  }
  return {
    get h() {
      return h
    },
    async restart() {
      h = await first.restart()
    },
    down,
    listen,
    quiet,
    pass,
    step,
    idsOf,
    reminded,
    task,
    next,
    spoil,
  }
}
const limited = (parallel: number, over: Partial<FlowPage> = {}): FlowPage =>
  threeDrafts({ limits: { hours: 168, parallel }, ...over })
/** 甲一个人的一次运行，另起名字，好几次同时跑。 */
const named = (id: string) => limited(3, { id })

test('别人的设置坏了，这次运行谁也不叫；轮次留着，好了照原来的编号接着发', async () => {
  const { h, down, quiet, pass, step, idsOf, spoil } = await hub()
  down.add('aa')
  await h.start(APP, limited(1))
  await quiet()
  expect(idsOf('aa')).toHaveLength(1)
  const fix = spoil('bb')
  await pass(30_000)
  await step()
  expect(idsOf('aa')).toHaveLength(1)
  fix()
  down.delete('aa')
  await step()
  const [first, second, ...more] = idsOf('aa')
  expect([second, more]).toEqual([first, []])
})

test('坏着的时候重启也不叫；好了沿用编号，次数接着算', async () => {
  const x = await hub()
  x.down.add('aa')
  await x.h.start(APP, limited(1))
  await x.quiet()
  const fix = x.spoil('bb')
  await x.restart()
  x.h.wake?.review()
  await x.quiet()
  await x.step()
  expect(x.idsOf('aa')).toHaveLength(1)
  fix()
  await x.step()
  await x.pass(300_000)
  await x.step()
  const ids = x.idsOf('aa')
  expect([ids.length, new Set(ids).size]).toEqual([3, 1])
})

test('收回又重新轮到：马上叫，是新的编号，旧的补发到时作罢', async () => {
  const { h, down, quiet, pass, step, idsOf } = await hub()
  down.add('aa')
  await h.start(APP, limited(1))
  await quiet()
  h.edit('aa', { model: undefined })
  await step()
  h.clock.time += 10_000
  down.delete('aa')
  h.edit('aa', { model: 'model-a' })
  await step()
  const ids = idsOf('aa')
  expect(ids).toHaveLength(2)
  expect(ids[1]).not.toBe(ids[0] as string)
  await pass(120_000)
  await step()
  expect(idsOf('aa')).toHaveLength(2)
})

test('催过使用者的这一次不再发；收回再轮到，照常叫', async () => {
  const { h, down, listen, quiet, pass, step, idsOf, reminded } = await hub()
  down.add('aa')
  const run = await h.start(APP, limited(3))
  await quiet()
  h.edit('aa', { wake: undefined, claim_minutes: 60 })
  await pass(30_000)
  h.clock.time += HOUR
  await step()
  expect(reminded()).toContain(h.taskOf(run, 'draft', 1))
  down.delete('aa')
  listen('aa')
  await step()
  await step()
  expect(idsOf('aa')).toHaveLength(1)
  h.edit('aa', { model: undefined })
  await step()
  h.edit('aa', { model: 'model-a' })
  await step()
  const ids = idsOf('aa')
  expect(ids).toHaveLength(2)
  expect(ids[1]).not.toBe(ids[0] as string)
})

test('早已换走、没动过稿的人读不出来，不耽误这次运行', async () => {
  const { h, step, spoil } = await hub()
  h.edit('dd', { model: 'model-e' })
  const run = await h.start(APP, limited(3))
  await h.decide(run, { op: 'swap', step: 'draft', seat: 1, to: 'dd' })
  await h.decide(run, { op: 'swap', step: 'draft', seat: 1, to: 'aa' })
  spoil('dd')
  for (const n of [1, 2, 3]) await h.submit(run, 'draft', n)
  // 都交了，不会再动：谁的坏了都不耽误合稿。
  spoil('cc')
  await step()
  expect(h.seatOf(run, 'merge').task_id).not.toBeNull()
  expect(h.view(run).pauses).toEqual([])
})

test('轮到的就是领下一件会拿到的：几次运行同时有他，按先后来', async () => {
  const { h, quiet, pass, idsOf, next } = await hub()
  h.edit('aa', { max_active: 1 })
  const a = await h.start(APP, named('fa'))
  await h.claim(a, 'draft', 1)
  const later = [await h.start(APP, named('fb')), await h.start(APP, named('fc'))]
  await quiet()
  let called = idsOf('aa').length
  await h.submit(a, 'draft', 1)
  for (const run of later) {
    // 刚空出来先不叫，60 秒后叫一次，领到的就是轮到的那一份。
    expect(idsOf('aa')).toHaveLength(called)
    await pass(61_000)
    expect(idsOf('aa')).toHaveLength(++called)
    const task = h.taskOf(run, 'draft', 1)
    expect(await next('aa')).toBe(task)
    await h.submit(run, 'draft', 1)
  }
})

test('普通的排在前面：先轮不到工作流的那份，做完普通的再叫', async () => {
  const { h, quiet, pass, idsOf, task, next } = await hub()
  h.edit('aa', { max_active: 1 })
  const plain = await task('aa')
  const run = await h.start(APP, limited(3))
  await quiet()
  expect(idsOf('aa')).toHaveLength(1)
  expect(await next('aa')).toBe(plain)
  await h.good(h.report('aa', plain, { status: 'failed', summary: '不成', reason: '额度用完' }))
  await pass(61_000)
  expect(idsOf('aa')).toHaveLength(2)
  expect(await next('aa')).toBe(h.taskOf(run, 'draft', 1))
})

test('没登记通知时派的普通任务，叫过就没人再叫：不挡后面的工作流', async () => {
  const { h, listen, pass, step, idsOf, task, next } = await hub()
  h.edit('aa', { max_active: 1, wake: undefined })
  const plain = await task('aa')
  listen('aa')
  h.wake?.review()
  await step()
  // 普通的叫过这一次就没有下一次，他没来。
  expect(idsOf('aa')).toHaveLength(1)
  const run = await h.start(APP, limited(3))
  await step()
  expect(idsOf('aa')).toHaveLength(2)
  // 来了先领到普通的那张，占满了；做完再叫他领工作流的。
  expect(await next('aa')).toBe(plain)
  await h.good(h.report('aa', plain, { status: 'failed', summary: '不成', reason: '额度用完' }))
  await pass(61_000)
  await step()
  expect(idsOf('aa')).toHaveLength(3)
  expect(await next('aa')).toBe(h.taskOf(run, 'draft', 1))
})

test('没登记通知时派的普通任务，登记以后也没人补叫：后面的工作流照样叫', async () => {
  const { h, listen, step, idsOf, task } = await hub()
  h.edit('aa', { max_active: 1, wake: undefined })
  await task('aa')
  await h.start(APP, limited(3))
  listen('aa')
  await step()
  await step()
  expect(new Set(idsOf('aa')).size).toBeGreaterThan(0)
})

test('回答了等他接着做的那份先领到，占着唯一的位置：后面那份收回，做完再轮到他', async () => {
  const { h, pass, step, idsOf, next } = await hub()
  h.edit('aa', { max_active: 3 })
  const def = sideBySide({ hours: 168, parallel: 1 }, { first: 'aa', second: 'aa' })
  const run = await h.start(APP, def)
  const [one, two] = [h.taskOf(run, 'first'), h.taskOf(run, 'second')]
  const up = () => {
    const seq = h.store.taskRound(two)?.seq as number
    return JSON.parse(readFileSync(wakeStatePath(h.home), 'utf8')).turns?.[seq] as FlowTurn
  }
  expect(await next('aa')).toBe(one)
  await h.good(h.report('aa', one, h.question))
  await pass(61_000)
  await step()
  const before = up()
  expect(before).toBeDefined()
  const block_seq = h.store.taskEvents(one).findLast((e) => e.type === 'task.blocked')?.seq
  await h.good(h.user('POST', `/v1/tasks/${one}/reply`, { text: '包括', block_seq }))
  await step()
  expect(up()).toBeUndefined()
  expect(await next('aa')).toBe(one)
  expect(await next('aa')).toBeNull()
  await h.submit(run, 'first')
  await pass(61_000)
  await step()
  expect(up().id).not.toBe(before.id)
  expect(idsOf('aa')).toContain(up().id)
  expect(await next('aa')).toBe(two)
})

test('对话先给，不占轮到他的那一份：名额只有一个也照样叫，回完接着领到的就是它', async () => {
  const { h, quiet, step, idsOf, task, next } = await hub()
  h.edit('aa', { max_active: 1 })
  const run = await h.start(APP, limited(3))
  await quiet()
  const draft = h.taskOf(run, 'draft', 1)
  const seq = h.store.taskRound(draft)?.seq as number
  const turn = () => JSON.parse(readFileSync(wakeStatePath(h.home), 'utf8')).turns[seq]
  const called = turn()
  expect(idsOf('aa')).toEqual([called.id])
  const plain = await task('aa')
  must(await h.chat.send({ workspace: APP, to: 'aa', text: '在吗', key: 'say-1' }))
  await step()
  expect(turn()).toEqual(called)
  const pack = await h.good(h.as('aa', 'POST', '/v1/tasks/claim-next', {}))
  expect(pack.kind).toBe('chat')
  await step()
  // 正在回的对话也不占名额：还是轮到他，也没有多叫。
  expect(turn()).toEqual(called)
  expect(idsOf('aa').filter((id) => id === called.id)).toHaveLength(1)
  const said = { claim_id: pack.claim_id, status: 'reply', summary: '在', idempotency_key: 'r-1' }
  await h.good(h.as('aa', 'POST', `/v1/tasks/${pack.id}/report`, said))
  expect(await next('aa')).toBe(draft)
  expect(h.store.getTask(plain)?.status).toBe('queued')
})

/** 只有第一步轮得到的几步。 */
const pair = (id: string): FlowPage => ({
  ...sideBySide({ hours: 168, parallel: 2 }, { one: 'aa', two: 'cc' }),
  ...{ id },
})

test('设置坏着时他占满过：旧的那份收回，好了以后 A、C 照先后各叫一次，都是新编号', async () => {
  const { h, quiet, pass, step, idsOf, next, spoil } = await hub()
  h.edit('aa', { max_active: 1 })
  const a = await h.start(APP, limited(3))
  await quiet()
  const old = idsOf('aa')
  expect(old).toHaveLength(1)
  const b = await h.start(APP, pair('fb'))
  const c = await h.start(APP, pair('fc'))
  const mend = spoil('bb')
  await h.claim(b, 'one')
  await step()
  await h.submit(b, 'one')
  await pass(61_000)
  await step()
  // A 停着，正常的 C 先叫。
  expect(idsOf('aa')).toHaveLength(2)
  mend()
  await pass(310_000)
  await step()
  expect(new Set(idsOf('aa')).size).toBe(idsOf('aa').length)
  expect(idsOf('aa')).toHaveLength(3)
  expect(await next('aa')).toBe(h.taskOf(a, 'draft', 1))
  await h.submit(a, 'draft', 1)
  await pass(61_000)
  await step()
  expect(idsOf('aa')).toHaveLength(4)
  expect(await next('aa')).toBe(h.taskOf(c, 'one'))
})

test('首发没送到，设置坏着时占满过：旧编号不再补，名额空出 60 秒后是新的一次', async () => {
  const { h, down, quiet, pass, step, idsOf, spoil } = await hub()
  h.edit('aa', { max_active: 1 })
  down.add('aa')
  await h.start(APP, limited(3))
  await quiet()
  const mend = spoil('bb')
  const b = await h.start(APP, pair('fb'))
  await quiet()
  // A 停着，B 的那份先叫了一次，也没送到。
  const before = idsOf('aa')
  expect(before).toHaveLength(2)
  await h.claim(b, 'one')
  await h.submit(b, 'one')
  await pass(10_000)
  mend()
  down.clear()
  await step()
  await pass(20_000)
  await step()
  expect(idsOf('aa')).toEqual(before)
  await pass(61_000)
  await step()
  expect(idsOf('aa')).toHaveLength(3)
  expect(before).not.toContain(idsOf('aa')[2])
})

test('设置坏着时到时限停下、又延长：好了以后是新的一次；只是坏过、没停也没占满的不变', async () => {
  const { h, quiet, pass, step, idsOf, spoil } = await hub()
  const run = await h.start(APP, limited(1))
  await quiet()
  const old = idsOf('aa')
  const twice = async (between: () => Promise<unknown>) => {
    const mend = spoil('bb')
    await between()
    await step()
    mend()
    await step()
    await pass(61_000)
    await step()
  }
  await twice(step)
  expect(idsOf('aa')).toEqual(old)
  await twice(async () => {
    h.clock.time += 168 * HOUR
    await step()
    expect(h.view(run).pauses.map((p) => p.pause.reason)).toEqual(['deadline'])
    await h.decide(run, { op: 'more_time', hours: 2 })
  })
  expect(idsOf('aa')).toHaveLength(2)
  expect(idsOf('aa')[1]).not.toBe(old[0])
})

for (const [how, more, give] of [
  ['换给别人', true, 'swap'],
  ['换给别人，没有别的运行', false, 'swap'],
  ['整次停掉，再没有在跑的', false, 'stop'],
] as const)
  test(`工作流让开以后，被它挤到后面的普通任务有人叫：${how}`, async () => {
    const { h, quiet, pass, step, idsOf, task, next } = await hub()
    h.edit('aa', { max_active: 1 })
    h.edit('dd', { model: 'model-e' })
    const a = await h.start(APP, limited(3))
    await quiet()
    const plain = await task('aa')
    await quiet()
    expect(idsOf('aa')).toHaveLength(1)
    const c = more ? await h.start(APP, named('fc')) : null
    if (give === 'swap') await h.decide(a, { op: 'swap', step: 'draft', seat: 1, to: 'dd' })
    else await h.decide(a, { op: 'stop' })
    for (let i = 0; i < 12; i++) {
      await pass(30_000)
      await step()
    }
    expect(idsOf('aa')).toHaveLength(2)
    expect(await next('aa')).toBe(plain)
    if (c === null) return
    await h.good(h.report('aa', plain, { status: 'failed', summary: '不成', reason: '额度用完' }))
    await pass(61_000)
    await step()
    expect(idsOf('aa')).toHaveLength(3)
    expect(await next('aa')).toBe(h.taskOf(c, 'draft', 1))
  }, 30_000)

test('自己来领的人，换给他、回答他以后都最多等一天；普通任务照旧', async () => {
  const { h, task } = await hub()
  h.edit('dd', { model: 'model-e', wake: undefined, claim_minutes: 10_080 })
  h.edit('aa', { wake: undefined, claim_minutes: 10_080 })
  const run = await h.start(APP, limited(1))
  const minutes = (id: string) => {
    const p = h.store.taskRound(id)?.payload
    return p !== undefined && 'await_pickup' in p ? p.await_pickup?.minutes : undefined
  }
  const answer = async (id: string) => {
    await h.good(h.report('aa', id, h.question))
    const block_seq = h.store.taskEvents(id).findLast((e) => e.type === 'task.blocked')?.seq
    await h.good(h.user('POST', `/v1/tasks/${id}/reply`, { text: '包括', block_seq }))
  }
  const { task: draft } = await h.claim(run, 'draft', 1)
  await answer(draft)
  expect(minutes(draft)).toBe(1440)
  await h.decide(run, {
    op: 'swap',
    step: 'draft',
    seat: 1,
    to: 'dd',
    stopped_claim: h.claimOf(draft),
  })
  expect(minutes(draft)).toBe(1440)
  const plain = await task('aa')
  await h.good(h.claimTask('aa', plain))
  await answer(plain)
  expect(minutes(plain)).toBe(10_080)
})

test('状态文件里一次轮到是一份记录；没有工作流时一个字不多', async () => {
  const { h, quiet, task } = await hub()
  await task('aa')
  await quiet()
  const file = () => JSON.parse(readFileSync(wakeStatePath(h.home), 'utf8'))
  expect(Object.keys(file())).toEqual(['version', 'sent', 'waited', 'open'])
  const plain = file()
  const run = await h.start(APP, limited(1))
  await quiet()
  const { turns, ...rest } = file()
  expect(rest).toEqual(plain)
  const [[seq, turn]] = Object.entries(turns) as [[string, FlowTurn]]
  expect(Number(seq)).toBe(h.store.taskRound(h.taskOf(run, 'draft', 1))?.seq as number)
  expect(Object.keys(turn)).toEqual(['at', 'from', 'id', 'sent', 'called'])
  expect([turn.sent, turn.called]).toEqual([1, true])
})

for (const how of ['撤下通知', '缺密钥'] as const)
  test(`最后一次运行停掉时正好${how}，又重启：能发了照样为后面的普通任务叫一次`, async () => {
    const t = await hub()
    const { quiet, step, idsOf, task, next, listen, restart } = t
    t.h.edit('aa', { max_active: 1 })
    const a = await t.h.start(APP, limited(3))
    await quiet()
    const plain = await task('aa')
    await quiet()
    const wake = t.h.people.aa?.wake as object
    t.h.edit('aa', {
      wake: how === '缺密钥' ? { ...wake, url: 'secret://bots/none' } : undefined,
    } as Partial<Person>)
    await t.h.decide(a, { op: 'stop' })
    await step()
    await restart()
    await step()
    t.h.wake?.review()
    await quiet()
    expect(idsOf('aa')).toHaveLength(1)
    listen('aa')
    for (let i = 0; i < 12; i++) {
      await t.h.clock.advance(30_000)
      await step()
    }
    expect(idsOf('aa')).toHaveLength(2)
    expect(await next('aa')).toBe(plain)
  }, 30_000)
