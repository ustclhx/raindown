import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdirSync } from 'node:fs'
import { raindownPaths } from '@raindown/core'
import * as pickupOverdue from '../src/delivery/pickup-overdue.ts'
import * as ledgerStore from '../src/ledger/store.ts'
import { entryInFile } from './entry-file.ts'
import { cleanRoots, roleSecret } from './roles-fixtures.ts'
import { FakeClock } from './server-fixtures.ts'
import {
  finished,
  START,
  setWake,
  startReceiver,
  startWakeHub,
  type WakeHub,
  type WakeReceiver,
  type WakeRoleSpec,
  WS,
} from './wake-hub-fixtures.ts'
import { createdDraft } from './wake-ledger-fixtures.ts'

/**
 * 叫醒"已打开"（add-bot-access tasks.md "中间版本"，3B-2 合并时由"还没打开"反转而来）。
 *
 * 三件事在同一个版本里启用：入队写入点写计划、提交后订阅发送、定时检查没人来领。按路径各用一组数据，
 * 不统一写成"到期写一条"：
 * - 普通创建、失败后重试、放回：本轮有计划、恰好一次发送、到期后写一条 `task.pickup_overdue`；
 * - 试单主任务：有计划、恰好一次发送、零超时事件；试单对照任务：计划、发送、超时全为零；
 * - 角色建单（含代交凭据）：计划、发送、超时全为零。
 *
 * "恰好一次"和"零次"都靠之后同一角色的一次正向对照，并等到对照这一轮有了明确结果（`finished`）
 * 再数接收端：同一角色的发送严格串行、入队触发同步放入，对照有了结果，前面该发的都已发完。
 */

const roots: string[] = []
const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
  cleanRoots(roots)
})

const SWEEP = 30_000
const PICKUP = 1

async function setup(roles: (rx: WakeReceiver) => WakeRoleSpec[]) {
  const rx = startReceiver()
  cleanups.push(() => rx.stop())
  const specs = roles(rx)
  const h = await startWakeHub(roots, specs)
  cleanups.push(() => h.stop())
  return { rx, h, specs }
}

const urlWake = (rx: WakeReceiver, role: string) => ({
  url: rx.url(role),
  pickup_minutes: PICKUP,
})

async function userCreate(h: WakeHub, assignee: string | undefined, goal = '一张任务') {
  const r = await h.cli.request('delivery-tasks-create', {
    workspace: WS,
    goal,
    ...(assignee === undefined ? {} : { assignee }),
  })
  if (!r.ok) throw new Error(r.error.code)
  if (!('task' in r.data)) throw new Error('该建成一张任务')
  return r.data.task.id
}

// biome-ignore lint/suspicious/noExplicitAny: 测试里读任意载荷
const planOf = (e: { payload: any }) => e.payload?.wake_plan ?? null

/** 正向对照：本人再建一张指给这个角色的任务，等到这一轮明确发送成功。 */
async function control(h: WakeHub, role = 'aa') {
  const id = await userCreate(h, role, '对照')
  expect(await finished(h, id, role)).toBe('ok')
}

/** 推进到计划期限之后，再走一个清扫周期。 */
const pastDeadline = (h: WakeHub) => h.clock.advance(PICKUP * 60_000 + SWEEP)

describe('叫醒已打开：每条入队路径各一组数据', () => {
  test('普通创建：本人建单带计划、恰好一次发送、到期写一条没人来领', async () => {
    const { rx, h } = await setup((rx) => [{ id: 'aa', n: 2, wake: urlWake(rx, 'aa') }])
    const id = await userCreate(h, 'aa')
    await rx.nth('aa', 1)
    const created = (await h.events()).find((e) => e.type === 'task.created' && e.task_id === id)
    expect(planOf(created ?? { payload: {} })).toEqual({ role: 'aa', pickup_minutes: PICKUP })

    await pastDeadline(h)
    const overdue = (await h.events()).filter((e) => e.type === 'task.pickup_overdue')
    expect(overdue.map((e) => [e.task_id, e.payload.role])).toEqual([[id, 'aa']])
    const item = `pick.${overdue[0]?.seq}`
    const picks = async (type: string) =>
      (await h.events()).filter((e) => e.type === type && e.payload.item_id === item)
    expect(
      (await picks('inbox.item_created')).map((e) => [
        e.task_id,
        e.payload.source,
        e.payload.source_seq,
      ]),
    ).toEqual([[id, 'pick', overdue[0]?.seq]])
    expect(await picks('inbox.item_closed')).toHaveLength(0)
    expect((await h.call('POST', `/v1/tasks/${id}/claim`, roleSecret(2), {})).status).toBe(200)
    const claim = (await h.events()).find((e) => e.type === 'task.claimed' && e.task_id === id)
    expect(claim).toBeDefined()
    expect(
      (await picks('inbox.item_closed')).map((e) => [
        e.payload.reason,
        e.payload.cause_seq,
        e.payload.cause_actor,
      ]),
    ).toEqual([['task_running', claim?.seq, 'role:aa']])
    await control(h)
    expect(rx.count('aa')).toBe(2)
  })

  test('失败后重试：本人重试那一轮带计划、恰好一次发送、到期写一条没人来领', async () => {
    // 建单时 aa 还是自己来：建单不叫醒、不计时，只看重试这一轮。
    let aa: WakeRoleSpec = { id: 'aa', n: 2 }
    const { rx, h } = await setup(() => [aa])
    const id = await userCreate(h, 'aa')
    const claim = await h.call('POST', `/v1/tasks/${id}/claim`, roleSecret(2), {})
    await h.call('POST', `/v1/tasks/${id}/report`, roleSecret(2), {
      claim_id: claim.body.data.claim.claim_id,
      status: 'failed',
      summary: '做不了',
      reason: '缺权限',
    })
    aa = { ...aa, wake: urlWake(rx, 'aa') }
    setWake(h.home, aa, aa.wake)
    const retried = await h.cli.request('tasks-retry', { reason: '权限开好了' }, id)
    expect(retried.ok && retried.data.task.status).toBe('queued')
    await rx.nth('aa', 1)

    const events = await h.events()
    expect(events.filter((e) => planOf(e) !== null).map((e) => e.type)).toEqual(['task.requeued'])
    await pastDeadline(h)
    const overdue = (await h.events()).filter((e) => e.type === 'task.pickup_overdue')
    expect(overdue.map((e) => e.task_id)).toEqual([id])
    await control(h)
    expect(rx.count('aa')).toBe(2)
  })

  test('放回：本人放回那一轮带计划、恰好一次发送、到期写一条没人来领', async () => {
    let aa: WakeRoleSpec = { id: 'aa', n: 2 }
    const { rx, h } = await setup(() => [aa])
    const id = await userCreate(h, 'aa')
    const claim = await h.call('POST', `/v1/tasks/${id}/claim`, roleSecret(2), {})
    aa = { ...aa, wake: urlWake(rx, 'aa') }
    setWake(h.home, aa, aa.wake)
    const released = await h.call('POST', `/v1/tasks/${id}/handoff`, h.userToken, {
      mode: 'release',
      seen_claim_id: claim.body.data.claim.claim_id,
      stop_confirmed: true,
    })
    expect(released.status).toBe(200)
    await rx.nth('aa', 1)

    const events = await h.events()
    expect(events.filter((e) => planOf(e) !== null).map((e) => [e.type, e.payload.mode])).toEqual([
      ['task.handed_off', 'release'],
    ])
    await pastDeadline(h)
    const overdue = (await h.events()).filter((e) => e.type === 'task.pickup_overdue')
    expect(overdue.map((e) => e.task_id)).toEqual([id])
    await control(h)
    expect(rx.count('aa')).toBe(2)
  })

  test('试单：主任务带计划、恰好一次发送、零超时；对照任务计划、发送、超时全为零', async () => {
    const { rx, h } = await setup((rx) => [{ id: 'aa', n: 2, wake: urlWake(rx, 'aa') }])
    const started = await h.call('POST', '/v1/roles/aa/trials', h.userToken, {})
    expect(started.status).toBe(201)
    const { main_task_id: main, decoy_task_id: decoy } = started.body.data
    await rx.nth('aa', 1)

    const created = (await h.events()).filter((e) => e.type === 'task.created')
    expect(created.map((e) => [e.task_id, planOf(e)])).toEqual([
      [main, { role: 'aa', pickup_minutes: PICKUP }],
      [decoy, null],
    ])
    // 远远超过期限：试单不计没人来领。
    await h.clock.advance(30 * 60_000)
    expect((await h.events()).filter((e) => e.type === 'task.pickup_overdue')).toEqual([])
    // 正向对照：本人随后建一张指给 aa 的任务，等它有了结果，aa 一共收到两次——试单只发过一次。
    await control(h)
    expect(rx.count('aa')).toBe(2)
    // 自动发送的记录里：主任务那一轮成功；对照任务从没出现在任何一轮的触发里。
    expect(await finished(h, main)).toBe('ok')
    const shown = await h.call('GET', '/v1/roles/aa', h.userToken)
    const triggered = shown.body.data.recent_wakes.flatMap(
      (r: { triggers: { task_id: string }[] }) => r.triggers.map((t) => t.task_id),
    )
    expect(triggered.includes(decoy)).toBe(false)
  })

  test('总入口建单（含代交凭据）：照样写计划，通知派给的那个一次', async () => {
    const { rx, h } = await setup((rx) => [
      { id: 'aa', n: 2, wake: urlWake(rx, 'aa') },
      { id: 'bb', n: 3, can: ['task_create'], wake: urlWake(rx, 'bb') },
      // 代交凭据：人类角色的凭据带代交标记。
      { id: 'dd', n: 4, kind: 'human', can: ['task_create'] },
    ])
    const made: string[] = []
    for (const [n, id] of [
      [3, 'bb'],
      [4, 'dd'],
    ] as const) {
      entryInFile(h.home, WS, id)
      const r = await h.call('POST', '/v1/delivery-tasks', roleSecret(n), {
        workspace: WS,
        goal: `第 ${n} 份凭据建的`,
        assignee: 'aa',
        idempotency_key: id,
      })
      expect(r.status).toBe(201)
      made.push(r.body.data.task.id)
    }
    for (const id of made) expect(await finished(h, id)).toBe('ok')
    const created = (await h.events()).filter((e) => e.type === 'task.created')
    expect(created.map((e) => [e.actor, planOf(e)])).toEqual([
      ['role:bb', { role: 'aa', pickup_minutes: PICKUP }],
      ['role:dd', { role: 'aa', pickup_minutes: PICKUP }],
    ])
    expect(rx.count('aa')).toBeGreaterThan(0)
    expect(rx.count('bb')).toBe(0)
  })
})

describe('叫醒已打开：没人来领的检查接进了定时清扫', () => {
  test('带计划、已经到期的夹具账本：真实启动的第一次清扫就写一条，之后每个周期都调用检查函数', async () => {
    // 先建好数据目录，再把一张早已到期的任务写进它的账本。
    const rx = startReceiver()
    cleanups.push(() => rx.stop())
    const probe = await startWakeHub(roots, [{ id: 'aa', n: 2, wake: urlWake(rx, 'aa') }])
    await probe.stop()
    const paths = raindownPaths(probe.home)
    mkdirSync(paths.state, { recursive: true })
    const fixture = await ledgerStore.openLedger(paths.ledgerDb, { now: () => START })
    const queued = fixture.append(
      createdDraft('t-due', { ws: WS, assignee: 'aa', plan: { role: 'aa', pickup_minutes: 1 } }),
      { actor: 'user', at: START },
    )
    if (!queued.ok) throw new Error(queued.error.message)
    fixture.close()

    let sweeps = 0
    const original = pickupOverdue.sweepPickupOverdue
    const spy = spyOn(pickupOverdue, 'sweepPickupOverdue').mockImplementation((...args) => {
      sweeps++
      return original(...args)
    })
    cleanups.push(() => spy.mockRestore())

    const { runHub } = await import('../src/index.ts')
    const clock = new FakeClock(START + 10 * 60_000)
    const started = await runHub({
      home: probe.home,
      port: 0,
      clock,
      logger: { info() {}, warn() {} },
      secrets: { watch: false },
      inbox: { watch: false },
    })
    if (!started.ok) throw new Error(started.error.message)
    cleanups.push(() => started.data.stop())
    expect(sweeps).toBe(1)
    await clock.advance(3 * SWEEP)
    expect(sweeps).toBe(4)
    await started.data.stop()

    const direct = await ledgerStore.openLedger(paths.ledgerDb, { now: () => START })
    const written = direct.taskEvents('t-due').filter((e) => e.type === 'task.pickup_overdue')
    // 没人来领的提醒进了收件箱（第 4 节的收件箱接收者照常处理）。
    expect(direct.listInboxItems({ source: 'pick', limit: 10 }).map((i) => i.id)).toEqual([
      `pick.${written[0]?.seq}`,
    ])
    direct.close()
    expect(written.map((e) => e.payload)).toEqual([{ queued_seq: queued.data.seq, role: 'aa' }])
    // 夹具里的计划是在中枢外写的：启动不补发它的通知（只有提交时的订阅才叫醒）。
    expect(rx.count('aa')).toBe(0)
  })

  test('检查函数抛出非业务异常：这一次报告出来，领取到期照常检查，之后的周期仍然调度', async () => {
    const warnings: string[] = []
    let calls = 0
    const rx = startReceiver()
    cleanups.push(() => rx.stop())
    const h = await startWakeHub(roots, [{ id: 'aa', n: 2, wake: urlWake(rx, 'aa') }], {
      logger: {
        info() {},
        warn(message: string) {
          warnings.push(message)
        },
      },
      wake: {
        pickupOverdue: (ledger, logger) => {
          calls++
          if (calls === 2) throw new Error('磁盘出错')
          return pickupOverdue.sweepPickupOverdue(ledger, logger)
        },
      },
    })
    cleanups.push(() => h.stop())
    const id = await userCreate(h, 'aa')
    await rx.nth('aa', 1)
    await h.clock.advance(SWEEP)
    expect(calls).toBe(2)
    expect(warnings.filter((w) => w === '没人来领的检查失败')).toHaveLength(1)
    await h.clock.advance(PICKUP * 60_000)
    expect(calls).toBeGreaterThan(2)
    const overdue = (await h.events()).filter((e) => e.type === 'task.pickup_overdue')
    expect(overdue.map((e) => e.task_id)).toEqual([id])
  })
})
