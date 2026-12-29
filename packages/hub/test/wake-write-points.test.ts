import { afterEach, describe, expect, test } from 'bun:test'
import { loadPrincipal, type Principal, type Result } from '@raindown/core'
import { askedSeq } from './asked-seq.ts'
import { entryInFile } from './entry-file.ts'
import { startGuardHub } from './guard-harness.ts'
import { cleanRoots, roleSecret, writePrincipal } from './roles-fixtures.ts'
import {
  finished,
  setWake,
  startReceiver,
  startWakeHub,
  type WakeHub,
  type WakeReceiver,
  type WakeRoleSpec,
  WS,
} from './wake-hub-fixtures.ts'

/**
 * 入队写入点（add-bot-access 3B2.2，D8；role-wake "入队时记下叫醒计划""什么算有活"，
 * task-ledger "请求里夹带叫醒计划"）。全部走真实中枢与真实接口；"恰好一次"等接收端收到请求，
 * "零次"靠之后同一角色的一次正向对照（同一角色的发送严格串行）。
 */

const roots: string[] = []
const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
  cleanRoots(roots)
})

const wakeOf = (rx: WakeReceiver, role: string, minutes = 15) => ({
  url: rx.url(role),
  pickup_minutes: minutes,
})

/** 可控的读角色文件：按角色挂起一次或失败一次。 */
function controlledReader(home: () => string) {
  const gates = new Map<string, { skip: number; entered: () => void; wait: Promise<void> }>()
  const failures = new Set<string>()
  return {
    /** 跳过接下来 skip 次读取后，再下一次读这个角色时挂起：返回"已经开始读"的信号与放行函数。 */
    pause(id: string, skip = 0) {
      let entered: () => void = () => {}
      let release: () => void = () => {}
      const started = new Promise<void>((r) => {
        entered = r
      })
      const wait = new Promise<void>((r) => {
        release = r
      })
      gates.set(id, { skip, entered, wait })
      return { started, release }
    },
    failOnce(id: string) {
      failures.add(id)
    },
    async read(id: string): Promise<Result<Principal>> {
      const gate = gates.get(id)
      if (gate && gate.skip > 0) gate.skip -= 1
      else if (gate) {
        gates.delete(id)
        gate.entered()
        await gate.wait
      }
      if (failures.delete(id)) {
        return { ok: false, error: { kind: 'failure', code: 'invalid_role', message: '读不出来' } }
      }
      return loadPrincipal(home(), id)
    },
  }
}

async function userCreate(h: WakeHub, assignee?: string, goal = '一张任务') {
  const r = await h.cli.request('delivery-tasks-create', {
    workspace: WS,
    goal,
    owner_sign_off: true,
    ...(assignee === undefined ? {} : { assignee }),
  })
  if (!r.ok) throw new Error(r.error.code)
  if (!('task' in r.data)) throw new Error('该建成一张任务')
  return r.data.task.id
}

/** 正向对照：本人再建一张指给这个角色的任务，等到这一轮明确发送成功（之前该发的都已发完）。 */
async function control(h: WakeHub, role: string) {
  const id = await userCreate(h, role, '对照')
  expect(await finished(h, id, role)).toBe('ok')
}

const plans = async (h: WakeHub) =>
  (await h.events())
    .filter((e) => e.payload?.wake_plan !== undefined)
    .map((e) => ({ type: e.type, task: e.task_id, plan: e.payload.wake_plan }))

const claimAs = async (h: WakeHub, n: number, id: string) => {
  const r = await h.call('POST', `/v1/tasks/${id}/claim`, roleSecret(n), {})
  expect(r.status).toBe(200)
  return r.body.data.claim.claim_id as string
}

/** 持有人用这次领取提问，任务进入等回答。 */
const askAs = async (h: WakeHub, n: number, id: string, claim: string) => {
  const r = await h.call('POST', `/v1/tasks/${id}/report`, roleSecret(n), {
    claim_id: claim,
    status: 'question',
    summary: '标题用哪个',
    question: '标题用哪个？',
    options: [
      { label: 'A', description: '短' },
      { label: 'B', description: '长' },
    ],
    recommended: 'A',
  })
  expect(r.status).toBe(200)
}

/** 持有人用这次领取交结果单，任务进入等验收；返回结果单编号。 */
const submitAs = async (h: WakeHub, n: number, id: string, claim: string) => {
  const r = await h.call('POST', `/v1/tasks/${id}/report`, roleSecret(n), {
    claim_id: claim,
    status: 'ready',
    summary: '写好了',
    fields: { output: '见文档' },
  })
  expect(r.status).toBe(200)
  return r.body.data.submission.submission_id as string
}

/** 持有人领走再报失败。 */
const claimAndFail = async (h: WakeHub, n: number, id: string) => {
  const c = await claimAs(h, n, id)
  const r = await h.call('POST', `/v1/tasks/${id}/report`, roleSecret(n), {
    claim_id: c,
    status: 'failed',
    summary: '做不了',
    reason: '缺权限',
  })
  expect(r.status).toBe(200)
}

const statusOf = async (h: WakeHub, id: string) =>
  (await h.call('GET', `/v1/tasks/${id}`, h.userToken)).body.data.task.status as string

test('提问后没等回答就接着交单：不叫醒持有人', async () => {
  const rx = startReceiver()
  cleanups.push(() => rx.stop())
  const h = await startWakeHub(roots, [{ id: 'aa', n: 2, wake: wakeOf(rx, 'aa') }])
  cleanups.push(() => h.stop())
  const id = await userCreate(h, 'aa')
  await rx.nth('aa', 1)
  const c = await claimAs(h, 2, id)
  await askAs(h, 2, id, c)
  await submitAs(h, 2, id, c)
  // 正向对照：再建一张会叫醒一次；中间没有多出来的。
  await control(h, 'aa')
  expect(rx.count('aa')).toBe(2)
})

describe('建单', () => {
  test('本人建单通知返回 500，仍按入队时的计划提醒一次', async () => {
    const rx = startReceiver()
    cleanups.push(() => rx.stop())
    rx.respond('aa', 500)
    const h = await startWakeHub(roots, [{ id: 'aa', n: 2, wake: wakeOf(rx, 'aa', 1) }])
    cleanups.push(() => h.stop())
    const id = await userCreate(h, 'aa')
    expect(await finished(h, id, 'aa')).toBe('http_500')
    const count = async () =>
      (await h.events()).filter((e) => e.task_id === id && e.type === 'task.pickup_overdue').length
    await h.clock.advance(59_999)
    expect(await count()).toBe(0)
    await h.clock.advance(60_001)
    expect([rx.count('aa'), await count(), await statusOf(h, id)]).toEqual([1, 1, 'queued'])
  })

  test('本人建单指给 aa：带计划（aa 当时的分钟数），aa 收到一次，bb 没有；没指派的任务没有计划、谁都不叫醒、aa 自己来领照常成功', async () => {
    const rx = startReceiver()
    cleanups.push(() => rx.stop())
    const h = await startWakeHub(roots, [
      { id: 'aa', n: 2, wake: wakeOf(rx, 'aa', 7) },
      { id: 'bb', n: 3, wake: wakeOf(rx, 'bb') },
    ])
    cleanups.push(() => h.stop())

    const open = await userCreate(h, undefined, '没指派')
    const mine = await userCreate(h, 'aa', '指给 aa')
    await rx.nth('aa', 1)
    expect(await plans(h)).toEqual([
      { type: 'task.created', task: mine, plan: { role: 'aa', pickup_minutes: 7 } },
    ])
    await claimAs(h, 2, open)
    // 正向对照：本人再各建一张指给 aa、bb 的；aa 除对照外只有建单那一次，bb 只有对照。
    await control(h, 'aa')
    await control(h, 'bb')
    expect([rx.count('aa'), rx.count('bb')]).toEqual([2, 1])
  })

  test('改了叫醒方式：cc 自己来时建的那张不叫醒不计时，改成收通知后再建的带计划、收到一次', async () => {
    const rx = startReceiver()
    cleanups.push(() => rx.stop())
    const cc: WakeRoleSpec = { id: 'cc', n: 4 }
    const h = await startWakeHub(roots, [cc])
    cleanups.push(() => h.stop())
    const first = await userCreate(h, 'cc')
    setWake(h.home, cc, wakeOf(rx, 'cc', 3))
    const second = await userCreate(h, 'cc')
    await rx.nth('cc', 1)
    expect(await plans(h)).toEqual([
      { type: 'task.created', task: second, plan: { role: 'cc', pickup_minutes: 3 } },
    ])
    await h.clock.advance(60 * 60_000)
    const overdue = (await h.events()).filter((e) => e.type === 'task.pickup_overdue')
    expect(overdue.map((e) => e.task_id)).toEqual([second])
    expect(first).not.toBe(second)
    await control(h, 'cc')
    expect(rx.count('cc')).toBe(2)
  })

  test('bb 是总入口，替使用者给 aa 建三张：每张都有计划，aa 收到通知，bb 零次；aa 不是总入口，建不了', async () => {
    const rx = startReceiver()
    cleanups.push(() => rx.stop())
    const h = await startWakeHub(roots, [
      { id: 'aa', n: 2, can: ['task_create'], wake: wakeOf(rx, 'aa', 1) },
      { id: 'bb', n: 3, can: ['task_create'], wake: wakeOf(rx, 'bb', 1) },
    ])
    cleanups.push(() => h.stop())
    entryInFile(h.home, WS, 'bb')
    const made: string[] = []
    for (let i = 0; i < 3; i++) {
      const r = await h.call('POST', '/v1/delivery-tasks', roleSecret(3), {
        workspace: WS,
        goal: `第 ${i} 轮`,
        assignee: 'aa',
        idempotency_key: `k${i}`,
      })
      expect(r.status).toBe(201)
      made.push(r.body.data.task.id)
    }
    const other = await h.call('POST', '/v1/delivery-tasks', roleSecret(2), {
      workspace: WS,
      goal: '不是总入口',
      assignee: 'bb',
      idempotency_key: 'k9',
    })
    expect([other.status, other.body.error.code]).toEqual([403, 'not_entry'])
    for (const id of made) expect(await finished(h, id)).toBe('ok')
    expect(await plans(h)).toEqual(
      made.map((task) => ({
        type: 'task.created',
        task,
        plan: { role: 'aa', pickup_minutes: 1 },
      })),
    )
    expect(rx.count('aa')).toBeGreaterThan(0)
    expect(rx.count('bb')).toBe(0)
  })

  test('降级身份、旧绑定令牌建单指给收通知的 aa：都被拒、账本序号不变、零请求；本人建单是 aa 的第一次', async () => {
    const rx = startReceiver()
    cleanups.push(() => rx.stop())
    const g = await startGuardHub(roots)
    cleanups.push(() => g.hub.stop())
    writePrincipal(g.home, 'aa', {
      name: '甲',
      kind: 'automated',
      workspaces: [WS],
      wake: wakeOf(rx, 'aa'),
    })
    const before = await g.seq()
    for (const caller of ['downgraded', 'bound'] as const) {
      const r = await g.call('/v1/delivery-tasks', caller, {
        body: { workspace: WS, goal: '指给 aa', assignee: 'aa' },
      })
      expect([caller, r.status, r.body.error?.code]).toEqual([caller, 403, 'user_only'])
    }
    expect(await g.seq()).toBe(before)
    const made = await g.user('/v1/delivery-tasks', {
      workspace: WS,
      goal: '本人建',
      assignee: 'aa',
    })
    expect(made.status).toBe(201)
    await rx.nth('aa', 1)
    expect(rx.count('aa')).toBe(1)
  })
})

describe('三个外部请求夹带叫醒计划', () => {
  test('建任务、重试、放回夹带 wake_plan 都按格式错误被拒、序号不变；去掉后成功', async () => {
    const rx = startReceiver()
    cleanups.push(() => rx.stop())
    const h = await startWakeHub(roots, [{ id: 'aa', n: 2, wake: wakeOf(rx, 'aa') }])
    cleanups.push(() => h.stop())
    const plan = { role: 'aa', pickup_minutes: 1 }
    const seq = async () => (await h.events()).at(-1)?.seq ?? 0

    let at = await seq()
    const bad = await h.call('POST', '/v1/delivery-tasks', h.userToken, {
      workspace: WS,
      goal: '夹带',
      assignee: 'aa',
      wake_plan: plan,
    })
    expect([bad.status, bad.body.error.code]).toEqual([400, 'invalid_arguments'])
    expect(await seq()).toBe(at)
    const id = await userCreate(h, 'aa')
    await rx.nth('aa', 1)

    const c1 = await claimAs(h, 2, id)
    await h.call('POST', `/v1/tasks/${id}/report`, roleSecret(2), {
      claim_id: c1,
      status: 'failed',
      summary: '做不了',
      reason: '缺权限',
    })
    at = await seq()
    const badRetry = await h.call('POST', `/v1/tasks/${id}/retry`, h.userToken, {
      reason: '再试',
      wake_plan: plan,
    })
    expect([badRetry.status, badRetry.body.error.code]).toEqual([400, 'invalid_arguments'])
    expect(await seq()).toBe(at)
    const retried = await h.call('POST', `/v1/tasks/${id}/retry`, h.userToken, { reason: '再试' })
    expect(retried.status).toBe(200)
    await rx.nth('aa', 2)

    const c2 = await claimAs(h, 2, id)
    at = await seq()
    const badRelease = await h.call('POST', `/v1/tasks/${id}/handoff`, h.userToken, {
      mode: 'release',
      seen_claim_id: c2,
      stop_confirmed: true,
      wake_plan: plan,
    })
    expect([badRelease.status, badRelease.body.error.code]).toEqual([400, 'invalid_arguments'])
    expect(await seq()).toBe(at)
    const released = await h.call('POST', `/v1/tasks/${id}/handoff`, h.userToken, {
      mode: 'release',
      seen_claim_id: c2,
      stop_confirmed: true,
    })
    expect(released.status).toBe(200)
    await rx.nth('aa', 3)
    // 计划是中枢按文件算的 15 分钟，不是请求里的 1 分钟。
    expect((await plans(h)).map((p) => [p.type, p.plan.pickup_minutes])).toEqual([
      ['task.created', 15],
      ['task.requeued', 15],
      ['task.handed_off', 15],
    ])
  })
})

describe('试单', () => {
  test('真实试单接口：只有主任务带计划（文件里的值，请求体传的不起作用），收到一次；重跑时上一轮的结束事件不触发叫醒', async () => {
    const rx = startReceiver()
    cleanups.push(() => rx.stop())
    const h = await startWakeHub(roots, [{ id: 'aa', n: 2, wake: wakeOf(rx, 'aa', 9) }])
    cleanups.push(() => h.stop())
    const first = await h.call('POST', '/v1/roles/aa/trials', h.userToken, {
      wake_plan: { role: 'aa', pickup_minutes: 1 },
    })
    expect(first.status).toBe(201)
    await rx.nth('aa', 1)
    const second = await h.call('POST', '/v1/roles/aa/trials', h.userToken, {})
    expect(second.status).toBe(201)
    await rx.nth('aa', 2)
    const events = await h.events()
    expect(events.filter((e) => e.type === 'task.trial_finished').length).toBeGreaterThan(0)
    expect(await plans(h)).toEqual([
      {
        type: 'task.created',
        task: first.body.data.main_task_id,
        plan: { role: 'aa', pickup_minutes: 9 },
      },
      {
        type: 'task.created',
        task: second.body.data.main_task_id,
        plan: { role: 'aa', pickup_minutes: 9 },
      },
    ])
    // 正向对照：本人建一张，等它有了结果，一共三次——两轮试单各一次，结束事件没有多发。
    await control(h, 'aa')
    expect(rx.count('aa')).toBe(3)
  })
})

describe('放回与重试：先读后写', () => {
  test('原指派 aa（15 分钟）→ 转给 bb → aa 改成 5 分钟 → 本人放回：计划是 aa、5 分钟；没指派的任务放回没有计划', async () => {
    const rx = startReceiver()
    cleanups.push(() => rx.stop())
    const aa: WakeRoleSpec = { id: 'aa', n: 2, wake: wakeOf(rx, 'aa', 15) }
    const h = await startWakeHub(roots, [aa, { id: 'bb', n: 3, wake: wakeOf(rx, 'bb') }])
    cleanups.push(() => h.stop())
    const id = await userCreate(h, 'aa')
    await rx.nth('aa', 1)
    const moved = await h.call('POST', `/v1/tasks/${id}/handoff`, h.userToken, {
      mode: 'reassign',
      to: 'bb',
      seen_claim_id: null,
    })
    expect(moved.status).toBe(200)
    await rx.nth('bb', 1)
    setWake(h.home, aa, wakeOf(rx, 'aa', 5))
    const released = await h.call('POST', `/v1/tasks/${id}/handoff`, h.userToken, {
      mode: 'release',
      seen_claim_id: moved.body.data.claim.claim_id,
      stop_confirmed: true,
    })
    expect(released.status).toBe(200)
    await rx.nth('aa', 2)

    const open = await userCreate(h, undefined, '没指派')
    const c = await claimAs(h, 2, open)
    const back = await h.call('POST', `/v1/tasks/${open}/handoff`, h.userToken, {
      mode: 'release',
      seen_claim_id: c,
      stop_confirmed: true,
    })
    expect(back.status).toBe(200)
    expect(await plans(h)).toEqual([
      { type: 'task.created', task: id, plan: { role: 'aa', pickup_minutes: 15 } },
      { type: 'task.handed_off', task: id, plan: { role: 'aa', pickup_minutes: 5 } },
    ])
  })

  test('读原指派的角色文件失败：这次放回照常写、不带计划、不叫醒；之后再放回读成功，带计划并叫醒', async () => {
    const rx = startReceiver()
    cleanups.push(() => rx.stop())
    let home = ''
    const reader = controlledReader(() => home)
    const h = await startWakeHub(roots, [{ id: 'aa', n: 2, wake: wakeOf(rx, 'aa') }], {
      wake: { principals: (id) => reader.read(id) },
    })
    home = h.home
    cleanups.push(() => h.stop())
    const id = await userCreate(h, 'aa')
    await rx.nth('aa', 1)
    const c1 = await claimAs(h, 2, id)
    reader.failOnce('aa')
    const first = await h.call('POST', `/v1/tasks/${id}/handoff`, h.userToken, {
      mode: 'release',
      seen_claim_id: c1,
      stop_confirmed: true,
    })
    expect(first.status).toBe(200)
    const c2 = await claimAs(h, 2, id)
    const second = await h.call('POST', `/v1/tasks/${id}/handoff`, h.userToken, {
      mode: 'release',
      seen_claim_id: c2,
      stop_confirmed: true,
    })
    expect(second.status).toBe(200)
    await rx.nth('aa', 2)
    const releases = (await h.events()).filter((e) => e.type === 'task.handed_off')
    expect(releases.map((e) => e.payload.wake_plan ?? null)).toEqual([
      null,
      { role: 'aa', pickup_minutes: 15 },
    ])
    await control(h, 'aa')
    expect(rx.count('aa')).toBe(3)
  })

  test('读文件期间：本人另一次放回后又被领走、直接转手、或持有人用同一领取提问，旧的放回按过期失败，不写事件', async () => {
    const rx = startReceiver()
    cleanups.push(() => rx.stop())
    let home = ''
    const reader = controlledReader(() => home)
    const h = await startWakeHub(
      roots,
      [
        { id: 'aa', n: 2, wake: wakeOf(rx, 'aa') },
        { id: 'bb', n: 3 },
      ],
      { wake: { principals: (id) => reader.read(id) } },
    )
    home = h.home
    cleanups.push(() => h.stop())

    for (const variant of ['release-then-claim', 'reassign', 'question'] as const) {
      const id = await userCreate(h, 'aa', variant)
      const c1 = await claimAs(h, 2, id)
      const gate = reader.pause('aa')
      const stale = h.call('POST', `/v1/tasks/${id}/handoff`, h.userToken, {
        mode: 'release',
        seen_claim_id: c1,
        stop_confirmed: true,
      })
      await gate.started
      if (variant === 'release-then-claim') {
        const other = await h.call('POST', `/v1/tasks/${id}/handoff`, h.userToken, {
          mode: 'release',
          seen_claim_id: c1,
          stop_confirmed: true,
        })
        expect(other.status).toBe(200)
        await claimAs(h, 2, id)
      } else if (variant === 'question') {
        // 领取编号没变：只有"读文件前后状态事件序号"能认出任务已经变成等回答。
        await askAs(h, 2, id, c1)
      } else {
        const other = await h.call('POST', `/v1/tasks/${id}/handoff`, h.userToken, {
          mode: 'reassign',
          to: 'bb',
          seen_claim_id: c1,
          stop_confirmed: true,
        })
        expect(other.status).toBe(200)
      }
      const before = (await h.events()).length
      gate.release()
      const r = await stale
      expect([variant, r.status, r.body.error.code]).toEqual([variant, 409, 'handoff_stale'])
      expect((await h.events()).length).toBe(before)
      if (variant === 'question') expect(await statusOf(h, id)).toBe('blocked')
    }
  })

  test('没有并发变化时，进行中、等回答、等验收三种状态都能放回，各带计划、各叫醒原指派一次', async () => {
    const rx = startReceiver()
    cleanups.push(() => rx.stop())
    const h = await startWakeHub(roots, [{ id: 'aa', n: 2, wake: wakeOf(rx, 'aa') }])
    cleanups.push(() => h.stop())
    for (const from of ['running', 'blocked', 'verifying'] as const) {
      const id = await userCreate(h, 'aa', from)
      expect(await finished(h, id)).toBe('ok')
      const c = await claimAs(h, 2, id)
      let submission: string | undefined
      if (from === 'blocked') await askAs(h, 2, id, c)
      if (from === 'verifying') submission = await submitAs(h, 2, id, c)
      expect(await statusOf(h, id)).toBe(from)
      const released = await h.call('POST', `/v1/tasks/${id}/handoff`, h.userToken, {
        mode: 'release',
        seen_claim_id: c,
        stop_confirmed: true,
        ...(submission === undefined ? {} : { seen_submission_id: submission }),
      })
      expect([from, released.status]).toEqual([from, 200])
      expect(await statusOf(h, id)).toBe('queued')
    }
    await control(h, 'aa')
    // 三张各建单一次、放回一次，再加对照。
    expect(rx.count('aa')).toBe(7)
    expect((await plans(h)).filter((p) => p.type === 'task.handed_off').length).toBe(3)
  })

  for (const after of ['claimed', 'failed-again'] as const) {
    test(`重试：读文件期间任务被别的重试放回待领、又被${after === 'claimed' ? '领走' : '领走并再次失败'}，旧的重试拒绝、不写事件；重试取的是新的等待时长`, async () => {
      const rx = startReceiver()
      cleanups.push(() => rx.stop())
      let home = ''
      const reader = controlledReader(() => home)
      const aa: WakeRoleSpec = { id: 'aa', n: 2, wake: wakeOf(rx, 'aa', 15) }
      const h = await startWakeHub(roots, [aa], { wake: { principals: (id) => reader.read(id) } })
      home = h.home
      cleanups.push(() => h.stop())
      const id = await userCreate(h, 'aa')
      expect(await finished(h, id)).toBe('ok')
      await claimAndFail(h, 2, id)
      setWake(h.home, aa, wakeOf(rx, 'aa', 4))
      const gate = reader.pause('aa')
      const stale = h.call('POST', `/v1/tasks/${id}/retry`, h.userToken, { reason: '第一次' })
      await gate.started
      const other = await h.call('POST', `/v1/tasks/${id}/retry`, h.userToken, { reason: '第二次' })
      expect(other.status).toBe(200)
      await rx.nth('aa', 2)
      if (after === 'claimed') await claimAs(h, 2, id)
      else await claimAndFail(h, 2, id)
      const before = (await h.events()).length
      gate.release()
      const r = await stale
      expect([r.status, r.body.error.code]).toEqual([409, 'invalid_transition'])
      expect((await h.events()).length).toBe(before)
      expect(await statusOf(h, id)).toBe(after === 'claimed' ? 'running' : 'failed')
      expect((await plans(h)).map((p) => [p.type, p.plan.pickup_minutes])).toEqual([
        ['task.created', 15],
        ['task.requeued', 4],
      ])
      await control(h, 'aa')
      expect(rx.count('aa')).toBe(3)
    })
  }

  test('重试时读原指派的角色文件失败：照常重试、不带计划；下一次失败后再重试读成功，带计划并叫醒', async () => {
    const rx = startReceiver()
    cleanups.push(() => rx.stop())
    let home = ''
    const reader = controlledReader(() => home)
    const h = await startWakeHub(roots, [{ id: 'aa', n: 2, wake: wakeOf(rx, 'aa') }], {
      wake: { principals: (id) => reader.read(id) },
    })
    home = h.home
    cleanups.push(() => h.stop())
    const id = await userCreate(h, 'aa')
    // 建单那次叫醒已读完文件，下面的失败只落在重试的那次读取上。
    expect(await finished(h, id)).toBe('ok')
    await claimAndFail(h, 2, id)
    reader.failOnce('aa')
    const first = await h.call('POST', `/v1/tasks/${id}/retry`, h.userToken, { reason: '第一次' })
    expect(first.status).toBe(200)
    await claimAndFail(h, 2, id)
    const second = await h.call('POST', `/v1/tasks/${id}/retry`, h.userToken, { reason: '第二次' })
    expect(second.status).toBe(200)
    const retries = (await h.events()).filter((e) => e.type === 'task.requeued')
    expect(retries.map((e) => e.payload.wake_plan ?? null)).toEqual([
      null,
      { role: 'aa', pickup_minutes: 15 },
    ])
    await control(h, 'aa')
    // 建单一次、第二次重试一次、对照一次；第一次重试没有计划，不叫醒。
    expect(rx.count('aa')).toBe(3)
  })
})

describe('总入口建的任务，本人放回、重试', () => {
  test('bb 给 aa 建两张：建单各有计划；本人放回、本人重试各写一个新计划，各到期一次，bb 零次', async () => {
    const rx = startReceiver()
    cleanups.push(() => rx.stop())
    const h = await startWakeHub(roots, [
      { id: 'aa', n: 2, can: ['task_create'], wake: wakeOf(rx, 'aa', 1) },
      { id: 'bb', n: 3, can: ['task_create'], wake: wakeOf(rx, 'bb', 1) },
    ])
    cleanups.push(() => h.stop())
    entryInFile(h.home, WS, 'bb')
    const roleCreate = async (n: number, goal: string) => {
      const r = await h.call('POST', '/v1/delivery-tasks', roleSecret(n), {
        workspace: WS,
        goal,
        assignee: 'aa',
        idempotency_key: goal,
      })
      expect(r.status).toBe(201)
      return r.body.data.task.id as string
    }
    const mine = await roleCreate(3, 'bb 给 aa 建的第一张')
    const theirs = await roleCreate(3, 'bb 给 aa 建的第二张')
    const first = [mine, theirs].map((task) => ({
      type: 'task.created',
      task,
      plan: { role: 'aa', pickup_minutes: 1 },
    }))
    expect(await plans(h)).toEqual(first)
    expect(await finished(h, mine)).toBe('ok')
    expect(await finished(h, theirs)).toBe('ok')

    // 一张由 aa 领走后本人放回；另一张 aa 领走报失败后本人重试。
    const c = await claimAs(h, 2, mine)
    const released = await h.call('POST', `/v1/tasks/${mine}/handoff`, h.userToken, {
      mode: 'release',
      seen_claim_id: c,
      stop_confirmed: true,
    })
    expect(released.status).toBe(200)
    await claimAndFail(h, 2, theirs)
    const retried = await h.call('POST', `/v1/tasks/${theirs}/retry`, h.userToken, {
      reason: '再来',
    })
    expect(retried.status).toBe(200)
    expect(await plans(h)).toEqual([
      ...first,
      { type: 'task.handed_off', task: mine, plan: { role: 'aa', pickup_minutes: 1 } },
      { type: 'task.requeued', task: theirs, plan: { role: 'aa', pickup_minutes: 1 } },
    ])
    expect(await finished(h, mine)).toBe('ok')
    expect(await finished(h, theirs)).toBe('ok')

    await h.clock.advance(60_000 + 30_000)
    const overdue = (await h.events()).filter((e) => e.type === 'task.pickup_overdue')
    expect(overdue.map((e) => e.task_id).sort()).toEqual([mine, theirs].sort())
    await control(h, 'aa')
    await control(h, 'bb')
    // aa：建单两次、放回一次、重试一次、对照一次；bb 只有对照。
    expect([rx.count('aa'), rx.count('bb')]).toEqual([5, 1])
  })
})

describe('补发前重核：核完到发出之间不再等待（D12）', () => {
  test('发送器读叫醒设置期间本人取消了任务：这一轮记"已无需通知"，零请求', async () => {
    const rx = startReceiver()
    cleanups.push(() => rx.stop())
    let home = ''
    const reader = controlledReader(() => home)
    const h = await startWakeHub(roots, [{ id: 'aa', n: 2, wake: wakeOf(rx, 'aa') }], {
      wake: { principals: (id) => reader.read(id) },
    })
    home = h.home
    cleanups.push(() => h.stop())
    // 第一次读是建单校验指派，第二次是发送器读设置：挂起第二次。
    const gate = reader.pause('aa', 1)
    const id = await userCreate(h, 'aa')
    await gate.started
    const cancelled = await h.call('POST', `/v1/tasks/${id}/cancel`, h.userToken, {})
    expect(cancelled.status).toBe(200)
    gate.release()
    expect(await finished(h, id)).toBe('skipped')
    expect(rx.count('aa')).toBe(0)
  })

  test('试发占着位时本人给 aa 建单，随后 aa 被移出项目：补发那一轮记"已无需通知"，只有试发那一次请求', async () => {
    const rx = startReceiver()
    cleanups.push(() => rx.stop())
    const aa: WakeRoleSpec = { id: 'aa', n: 2, wake: wakeOf(rx, 'aa') }
    const h = await startWakeHub(roots, [aa])
    cleanups.push(() => h.stop())
    const release = rx.hold('aa')
    const testing = h.call('POST', '/v1/roles/aa/wake-test', h.userToken, {})
    await rx.nth('aa', 1)
    const id = await userCreate(h, 'aa')
    setWake(h.home, { ...aa, workspaces: ['ws/demo-other'] }, wakeOf(rx, 'aa'))
    release()
    expect((await testing).status).toBe(200)
    expect(await finished(h, id)).toBe('skipped')
    expect(rx.count('aa')).toBe(1)
  })
})

describe('什么算有活', () => {
  test('原指派 aa、现持有人 bb：转手、本人回答、本人退回各叫醒 bb 一次，从建单那次之后 aa 一次都没有', async () => {
    const rx = startReceiver()
    cleanups.push(() => rx.stop())
    const h = await startWakeHub(roots, [
      { id: 'aa', n: 2, wake: wakeOf(rx, 'aa') },
      { id: 'bb', n: 3, wake: wakeOf(rx, 'bb') },
    ])
    cleanups.push(() => h.stop())
    const id = await userCreate(h, 'aa')
    await rx.nth('aa', 1)
    const moved = await h.call('POST', `/v1/tasks/${id}/handoff`, h.userToken, {
      mode: 'reassign',
      to: 'bb',
      seen_claim_id: null,
    })
    expect(moved.status).toBe(200)
    await rx.nth('bb', 1)
    const claim = moved.body.data.claim.claim_id
    const asked = await h.call('POST', `/v1/tasks/${id}/report`, roleSecret(3), {
      claim_id: claim,
      status: 'question',
      summary: '标题用哪个',
      question: '标题用哪个？',
      options: [
        { label: 'A', description: '短' },
        { label: 'B', description: '长' },
      ],
      recommended: 'A',
    })
    expect(asked.status).toBe(200)
    const replied = await h.call('POST', `/v1/tasks/${id}/reply`, h.userToken, {
      block_seq: askedSeq((await h.call('GET', `/v1/tasks/${id}`, h.userToken)).body.data.events),
      text: 'A',
    })
    expect(replied.status).toBe(200)
    await rx.nth('bb', 2)
    const sheet = await h.call('POST', `/v1/tasks/${id}/report`, roleSecret(3), {
      claim_id: claim,
      status: 'ready',
      summary: '写好了',
      fields: { output: '见文档' },
    })
    expect(sheet.status).toBe(200)
    const returned = await h.call('POST', `/v1/tasks/${id}/return`, h.userToken, {
      submission_id: sheet.body.data.submission.submission_id,
      reason: '再改改',
    })
    expect(returned.status).toBe(200)
    await control(h, 'aa')
    await control(h, 'bb')
    expect([rx.count('aa'), rx.count('bb')]).toEqual([2, 4])
  })

  test('重建投影不发送：跑完有叫醒的一组后重建，前后发送次数相同', async () => {
    const rx = startReceiver()
    cleanups.push(() => rx.stop())
    const h = await startWakeHub(roots, [{ id: 'bb', n: 3, wake: wakeOf(rx, 'bb') }])
    cleanups.push(() => h.stop())
    await userCreate(h, 'bb')
    await rx.nth('bb', 1)
    const rebuilt = await h.call('POST', '/v1/hub/rebuild', h.userToken, {})
    expect(rebuilt.status).toBe(200)
    // 正向对照：重建之后本人再建一张，一共两次——重建本身没有发送。
    await control(h, 'bb')
    expect(rx.count('bb')).toBe(2)
  })
})

describe('本人一侧的客户端认识新字段', () => {
  test('带计划的入队事件和没人来领事件：命令行客户端按严格模式读任务详情、事件分页与单条事件都成功', async () => {
    const rx = startReceiver()
    cleanups.push(() => rx.stop())
    const h = await startWakeHub(roots, [{ id: 'aa', n: 2, wake: wakeOf(rx, 'aa', 1) }])
    cleanups.push(() => h.stop())
    const id = await userCreate(h, 'aa')
    await rx.nth('aa', 1)
    await h.clock.advance(90_000)
    const all = await h.events()
    const planned = all.find((e) => e.task_id === id && e.type === 'task.created')
    const overdue = all.find((e) => e.task_id === id && e.type === 'task.pickup_overdue')
    expect([planned?.payload.wake_plan, overdue?.payload.role]).toEqual([
      { role: 'aa', pickup_minutes: 1 },
      'aa',
    ])

    // 本人读的完整详情与事件分页（角色读的历史另有白名单，不含这两样，见 role-events）。
    const full = await h.cli.request('tasks-show', {}, id)
    expect(full.ok).toBe(true)
    for (const section of ['events'] as const) {
      const r = await h.cli.request('tasks-show', { section }, id)
      expect([section, r.ok]).toEqual([section, true])
      expect(JSON.stringify(r.ok ? r.data : null).includes('task.pickup_overdue')).toBe(true)
    }
    for (const seq of [planned?.seq, overdue?.seq]) {
      const r = await h.cli.request('events-get', {}, String(seq))
      expect([seq, r.ok]).toEqual([seq, true])
    }
  })
})
