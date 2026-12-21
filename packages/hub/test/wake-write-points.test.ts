import { afterEach, describe, expect, test } from 'bun:test'
import { loadPrincipal, type Principal, type Result } from '@raindown/core'
import { startGuardHub } from './guard-harness.ts'
import { cleanRoots, roleSecret, writePrincipal } from './roles-fixtures.ts'
import {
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
  const gates = new Map<string, { entered: () => void; wait: Promise<void> }>()
  const failures = new Set<string>()
  return {
    /** 下一次读这个角色时挂起：返回"已经开始读"的信号与放行函数。 */
    pause(id: string) {
      let entered: () => void = () => {}
      let release: () => void = () => {}
      const started = new Promise<void>((r) => {
        entered = r
      })
      const wait = new Promise<void>((r) => {
        release = r
      })
      gates.set(id, { entered, wait })
      return { started, release }
    },
    failOnce(id: string) {
      failures.add(id)
    },
    async read(id: string): Promise<Result<Principal>> {
      const gate = gates.get(id)
      if (gate) {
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
    ...(assignee === undefined ? {} : { assignee }),
  })
  if (!r.ok) throw new Error(r.error.code)
  return r.data.task.id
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

describe('建单', () => {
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
    // 正向对照：本人再建一张指给 bb 的，这是 bb 的第一次；aa 仍只有建单那一次。
    await userCreate(h, 'bb')
    await rx.nth('bb', 1)
    expect([rx.count('aa'), rx.count('bb')]).toEqual([1, 1])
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
    expect(rx.count('cc')).toBe(1)
  })

  test('aa、bb 都能建任务，轮流给对方建三张：没有计划、零请求、推进时钟没有没人来领；本人把其中一张转给 bb，bb 恰好被叫醒一次', async () => {
    const rx = startReceiver()
    cleanups.push(() => rx.stop())
    const h = await startWakeHub(roots, [
      { id: 'aa', n: 2, can: ['task_create'], wake: wakeOf(rx, 'aa', 1) },
      { id: 'bb', n: 3, can: ['task_create'], wake: wakeOf(rx, 'bb', 1) },
    ])
    cleanups.push(() => h.stop())
    const made: string[] = []
    for (let i = 0; i < 3; i++) {
      for (const [n, to] of [
        [2, 'bb'],
        [3, 'aa'],
      ] as const) {
        const r = await h.call('POST', '/v1/delivery-tasks', roleSecret(n), {
          workspace: WS,
          goal: `第 ${i} 轮`,
          assignee: to,
        })
        expect(r.status).toBe(201)
        made.push(r.body.data.task.id)
      }
    }
    await h.clock.advance(30 * 60_000)
    const events = await h.events()
    expect(events.filter((e) => e.type === 'task.created')).toHaveLength(6)
    expect(await plans(h)).toEqual([])
    expect(events.filter((e) => e.type === 'task.pickup_overdue')).toEqual([])

    // 本人把 aa 建给 bb 的第一张转给 bb（立即产生 bb 的领取）：bb 的第一次请求就是它。
    const moved = await h.call('POST', `/v1/tasks/${made[0]}/handoff`, h.userToken, {
      mode: 'reassign',
      to: 'bb',
      seen_claim_id: null,
    })
    expect(moved.status).toBe(200)
    await rx.nth('bb', 1)
    // 正向对照：本人建一张指给 aa 的，这是 aa 的第一次。
    await userCreate(h, 'aa')
    await rx.nth('aa', 1)
    expect([rx.count('aa'), rx.count('bb')]).toEqual([1, 1])
  })

  test('降级身份、主管、派工令牌建单指给收通知的 aa：都被拒、账本序号不变、零请求；本人建单是 aa 的第一次', async () => {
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
    for (const caller of ['downgraded', 'wake', 'task'] as const) {
      const r = await g.call('/v1/delivery-tasks', caller, {
        body: { workspace: WS, goal: '指给 aa', assignee: 'aa' },
      })
      // 派工令牌在接口层就按默认拒绝（forbidden），另两个到服务层按"只有本人"拒绝。
      const code = caller === 'task' ? 'forbidden' : 'user_only'
      expect([caller, r.status, r.body.error?.code]).toEqual([caller, 403, code])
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
    // 正向对照：本人建一张，这是第三次——两轮试单各一次，结束事件没有多发。
    await userCreate(h, 'aa')
    await rx.nth('aa', 3)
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
    expect(rx.count('aa')).toBe(2)
  })

  test('读文件期间：本人另一次放回后又被领走、或直接转手，旧的放回按过期失败，不写事件', async () => {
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

    for (const variant of ['release-then-claim', 'reassign'] as const) {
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
    }
  })

  test('重试：读文件期间任务被别的重试放回待领、又被领走，旧的重试按状态不对拒绝、不写事件；重试取的是新的等待时长', async () => {
    const rx = startReceiver()
    cleanups.push(() => rx.stop())
    let home = ''
    const reader = controlledReader(() => home)
    const aa: WakeRoleSpec = { id: 'aa', n: 2, wake: wakeOf(rx, 'aa', 15) }
    const h = await startWakeHub(roots, [aa], { wake: { principals: (id) => reader.read(id) } })
    home = h.home
    cleanups.push(() => h.stop())
    const id = await userCreate(h, 'aa')
    const fail = async () => {
      const c = await claimAs(h, 2, id)
      const r = await h.call('POST', `/v1/tasks/${id}/report`, roleSecret(2), {
        claim_id: c,
        status: 'failed',
        summary: '做不了',
        reason: '缺权限',
      })
      expect(r.status).toBe(200)
    }
    await fail()
    setWake(h.home, aa, wakeOf(rx, 'aa', 4))
    const gate = reader.pause('aa')
    const stale = h.call('POST', `/v1/tasks/${id}/retry`, h.userToken, { reason: '第一次' })
    await gate.started
    const other = await h.call('POST', `/v1/tasks/${id}/retry`, h.userToken, { reason: '第二次' })
    expect(other.status).toBe(200)
    await claimAs(h, 2, id)
    const before = (await h.events()).length
    gate.release()
    const r = await stale
    expect([r.status, r.body.error.code]).toEqual([409, 'invalid_transition'])
    expect((await h.events()).length).toBe(before)
    expect((await plans(h)).map((p) => [p.type, p.plan.pickup_minutes])).toEqual([
      ['task.created', 15],
      ['task.requeued', 4],
    ])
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
      kind: 'text',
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
    await rx.nth('bb', 3)
    expect([rx.count('aa'), rx.count('bb')]).toEqual([1, 3])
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
    // 正向对照：重建之后本人再建一张，这是第二次——重建本身没有发送。
    await userCreate(h, 'bb')
    await rx.nth('bb', 2)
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
