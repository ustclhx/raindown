import { afterEach, describe, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { raindownPaths } from '@raindown/core'
import { cleanRoots, roleSecret } from '../../hub/test/roles-fixtures.ts'
import {
  setWake,
  startReceiver,
  startWakeHub,
  type WakeHub,
  type WakeReceiver,
  type WakeRoleSpec,
} from '../../hub/test/wake-hub-fixtures.ts'
import { commands } from '../src/commands/index.ts'
import { runCli } from '../src/run.ts'
import { useIsolatedEnv } from './isolated-env.ts'

/**
 * 试单里的叫醒观察（add-bot-access 3B2.4，D16；role-onboarding "试单里的叫醒观察"）：
 * 真实中枢、真实试单接口、真实 `raindown role trial show`。中枢用固定起点的假时钟，
 * 叫醒的开始时间与领取时间都由它给出，"同一毫秒""领取早于响应返回"因此可以精确构造。
 * 五个分支各一例；地址 A 换 B 后不点亮；四步判定不变，账本里没有发送结果。
 */

useIsolatedEnv({ home: true })
const roots: string[] = []
const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
  cleanRoots(roots)
})

const json = async (...argv: string[]) => {
  const r = await runCli([...argv, '--json'], commands)
  return { code: r.exitCode, doc: JSON.parse(r.stdout || r.stderr) }
}
const human = async (...argv: string[]) => {
  const r = await runCli(argv, commands)
  return { code: r.exitCode, text: `${r.stdout}${r.stderr}` }
}

async function setup(aa: WakeRoleSpec | ((rx: WakeReceiver) => WakeRoleSpec)) {
  const rx = startReceiver()
  cleanups.push(() => rx.stop())
  const h = await startWakeHub(roots, [typeof aa === 'function' ? aa(rx) : aa])
  cleanups.push(() => h.stop())
  // 命令行连上这个中枢。
  writeFileSync(raindownPaths(h.home).hubConfig, `port: ${h.hub.port}\n`)
  process.env.RAINDOWN_HOME = h.home
  return { rx, h }
}

const urlWake = (rx: WakeReceiver, path = 'aa') => ({ url: rx.url(path), pickup_minutes: 15 })

async function startTrial(h: WakeHub) {
  const r = await h.call('POST', '/v1/roles/aa/trials', h.userToken, {})
  expect(r.status).toBe(201)
  return r.body.data as { run_id: string; main_task_id: string }
}

/** 接口与命令行各看一次；返回接口里的整份结果与命令行的文字。 */
async function show(h: WakeHub, run: string) {
  const api = await h.call('GET', `/v1/roles/aa/trials/${run}`, h.userToken)
  expect(api.status).toBe(200)
  const cli = await json('role', 'trial', 'show', 'aa', run)
  expect(cli.code).toBe(0)
  // 命令行拿到的结构化结果与接口相同。
  expect(cli.doc.data).toEqual(api.body.data)
  const text = await human('role', 'trial', 'show', 'aa', run)
  expect(text.code).toBe(0)
  return { data: api.body.data, text: text.text }
}

const claim = async (h: WakeHub, task: string) => {
  const r = await h.call('POST', `/v1/tasks/${task}/claim`, roleSecret(2), {})
  expect(r.status).toBe(200)
}

describe('试单结果里的叫醒观察：五个分支', () => {
  test('① 自己来的角色：不适用', async () => {
    const { h } = await setup({ id: 'aa', n: 2 })
    const { run_id } = await startTrial(h)
    const { data, text } = await show(h, run_id)
    expect(data.wake).toEqual({ state: 'not_applicable' })
    expect(text).toContain('叫醒：不适用')
  })

  test('② 试单开始时还是自己来、之后登记了地址：这次试单没有叫醒', async () => {
    const aa: WakeRoleSpec = { id: 'aa', n: 2 }
    const { rx, h } = await setup(aa)
    const { run_id } = await startTrial(h)
    setWake(h.home, aa, urlWake(rx))
    const { data, text } = await show(h, run_id)
    expect(data.wake).toEqual({ state: 'not_woken', method: 'url' })
    expect(text).toContain('叫醒：这次试单没有叫醒')
    expect(rx.count('aa')).toBe(0)
  })

  test('③ 叫醒成功后把地址从 A 换成 B：A 的成功不给 B 点亮，显示没有这次的记录', async () => {
    const aa: WakeRoleSpec = { id: 'aa', n: 2 }
    const { rx, h } = await setup((rx) => ({ ...aa, wake: urlWake(rx, 'a') }))
    const { run_id, main_task_id } = await startTrial(h)
    await rx.nth('a', 1)
    await h.clock.advance(1)
    await claim(h, main_task_id)
    // 换地址之前：成功并点亮。
    const lit = await waitState(h, run_id, 'succeeded')
    expect(lit.wake.lit).toBe(true)
    setWake(h.home, aa, urlWake(rx, 'b'))
    const { data, text } = await show(h, run_id)
    expect(data.wake).toEqual({ state: 'no_record', method: 'url' })
    expect(text).toContain('叫醒：没有这次的叫醒记录')
  })

  test('④ 还在进行、没成功：对方挂着时显示还在进行；对方回 500 时显示结果码', async () => {
    const aa: WakeRoleSpec = { id: 'aa', n: 2 }
    const { rx, h } = await setup(aa)
    setWake(h.home, aa, urlWake(rx))
    const release = rx.hold('aa')
    const first = await startTrial(h)
    await rx.nth('aa', 1)
    const going = await show(h, first.run_id)
    expect(going.data.wake.state).toBe('in_progress')
    expect(going.data.wake.started_at).toBe(new Date(h.clock.now()).toISOString())
    expect(going.text).toContain('叫醒：还在进行')
    release()
    await waitState(h, first.run_id, 'succeeded')

    rx.respond('aa', 500)
    const second = await startTrial(h)
    await rx.nth('aa', 2)
    const failed = await waitState(h, second.run_id, 'failed')
    expect(failed.wake).toMatchObject({ state: 'failed', method: 'url', result: 'http_500' })
    const { text } = await show(h, second.run_id)
    expect(text).toContain('叫醒：没成功，结果 http_500')
  })

  test('⑤ 成功：领取早于响应返回也点亮；同一毫秒不点亮；四步判定不变、账本里没有发送结果', async () => {
    const aa: WakeRoleSpec = { id: 'aa', n: 2 }
    const { rx, h } = await setup(aa)
    setWake(h.home, aa, urlWake(rx))

    // 领取早于响应返回：对方收到请求后挂着，时钟走 1 毫秒，角色来领，然后对方才回 200。
    const release = rx.hold('aa')
    const early = await startTrial(h)
    await rx.nth('aa', 1)
    await h.clock.advance(1)
    await claim(h, early.main_task_id)
    release()
    const earlyShown = await waitState(h, early.run_id, 'succeeded')
    expect(earlyShown.wake.lit).toBe(true)
    expect(Date.parse(earlyShown.wake.claimed_at)).toBe(Date.parse(earlyShown.wake.started_at) + 1)
    const { text: litText } = await show(h, early.run_id)
    expect(litText).toContain('叫醒返回成功，之后有领取：是')
    expect(litText).toContain('不证明领取是通知引起的')

    // 同一毫秒：时钟不走，领取时间等于叫醒开始时间，不点亮。
    const same = await startTrial(h)
    await rx.nth('aa', 2)
    await claim(h, same.main_task_id)
    const sameShown = await waitState(h, same.run_id, 'succeeded')
    expect(sameShown.wake.claimed_at).toBe(sameShown.wake.started_at)
    expect(sameShown.wake.lit).toBe(false)
    const { text: sameText } = await show(h, same.run_id)
    expect(sameText).toContain('叫醒返回成功，之后有领取：否')

    // 四步判定不变：只领取了，四步里只有领取通过，整轮没通过；账本里没有任何叫醒相关的事件。
    expect(sameShown.passed).toBe(false)
    expect(sameShown.steps.claimed.passed).toBe(true)
    expect(sameShown.steps.submitted.passed).toBe(false)
    const types = new Set((await h.events()).map((e) => e.type))
    expect([...types].filter((t) => /wake/.test(t))).toEqual([])

    // 重启中枢：最近记录清空，叫醒观察变成"没有这次的记录"，四步结论不变。
    await h.restart()
    writeFileSync(raindownPaths(h.home).hubConfig, `port: ${h.hub.port}\n`)
    const after = await show(h, same.run_id)
    expect(after.data.wake).toEqual({ state: 'no_record', method: 'url' })
    expect({ passed: after.data.passed, steps: after.data.steps }).toEqual({
      passed: sameShown.passed,
      steps: sameShown.steps,
    })
  })
})

/** 等到试单结果里叫醒观察进入某个状态（读接口；只让出事件循环，不固定睡眠）。 */
// biome-ignore lint/suspicious/noExplicitAny: 测试里读任意响应
async function waitState(h: WakeHub, run: string, state: string): Promise<any> {
  for (let i = 0; i < 500; i++) {
    const r = await h.call('GET', `/v1/roles/aa/trials/${run}`, h.userToken)
    if (r.body?.data?.wake?.state === state) return r.body.data
    await new Promise((resolve) => setImmediate(resolve))
  }
  throw new Error(`叫醒观察没有进入 ${state}`)
}
