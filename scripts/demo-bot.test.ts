import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HubClient, raindownPaths, wakeNotificationBody } from '../packages/core/src/index.ts'
import { runHub } from '../packages/hub/src/index.ts'
import {
  cleanRoots,
  commitPrincipals,
  credId,
  roleRecord,
  roleSecret,
  writeCredentialFile,
  writePrincipal,
  writeRegistry,
} from '../packages/hub/test/roles-fixtures.ts'
import {
  type Json,
  startWakeHub,
  type WakeHub,
  WS,
} from '../packages/hub/test/wake-hub-fixtures.ts'
import { initDemo, main } from './demo.ts'
import {
  authorizationMatches,
  BOT_EXIT,
  type BotDeps,
  botMain,
  isMine,
  PASS_DONE_PREFIX,
  PASS_FAILED_PREFIX,
  parseBotArgs,
  READY_PREFIX,
  runPass,
  startListener,
  type WakeVerdict,
} from './demo-bot.ts'

/**
 * 演示 bot（add-bot-access 7.1，D20；demo-environment "脚本扮演的常驻 bot"）。
 * 全部用临时目录、临时的假主目录和真实中枢；凭据与鉴权值只比较"是否出现"的布尔值，不把原文送进断言。
 */

const roots: string[] = []
const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
  cleanRoots(roots)
})

function tempDir(prefix = 'demo-bot-test-'): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  roots.push(dir)
  return dir
}

function freePort(): Promise<number> {
  return new Promise((r) => {
    const srv = createServer()
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as { port: number }).port
      srv.close(() => r(port))
    })
  })
}

interface Captured {
  deps: BotDeps
  out: string[]
  err: string[]
  stop: () => void
}

function captured(env: Record<string, string | undefined>, homeDir: string): Captured {
  let stop: () => void = () => {}
  const stopSignal = new Promise<void>((r) => {
    stop = r
  })
  const c: Captured = {
    out: [],
    err: [],
    stop,
    deps: undefined as unknown as BotDeps,
  }
  c.deps = {
    env,
    homeDir,
    out: (l) => c.out.push(l),
    err: (l) => c.err.push(l),
    stopSignal,
  }
  return c
}

/** 等某个条件成立（看得见的完成点），超时就失败。 */
async function until(cond: () => boolean, what: string, ms = 10_000) {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error(`等不到：${what}`)
    await Bun.sleep(10)
  }
}

const post = (port: number, body: string, headers: Record<string, string> = {}) =>
  fetch(`http://127.0.0.1:${port}/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body,
  })

// ---------------------------------------------------------------------------

describe('参数与演示目录', () => {
  test('拒绝默认数据目录：不指定演示目录、或指向 ~/raindown-home，都以退出码 2 拒绝；正向对照是演示目录能过这一关', async () => {
    const fakeHome = tempDir()
    const cred = join(fakeHome, 'cred.token')
    writeFileSync(cred, `${roleSecret(2)}\n`)
    const argv = ['bot', 'aa', `--credential-file=${cred}`, '--once']
    // 不指定
    const none = captured({ PATH: process.env.PATH }, fakeHome)
    expect(await main(argv, { ...stubDemoDeps(none), env: none.deps.env })).toBe(BOT_EXIT.usage)
    expect(none.err.join('\n')).toContain('没有指定演示目录')
    // 指向默认数据目录（两种写法）
    for (const target of ['~/raindown-home', join(fakeHome, 'raindown-home', 'sub')]) {
      const c = captured({ RAINDOWN_DEMO_HOME: target }, fakeHome)
      expect(await main(argv, stubDemoDeps(c))).toBe(BOT_EXIT.usage)
      expect(c.err.join('\n')).toContain('默认数据目录')
    }
    // --demo-home 指向默认目录同样拒绝
    const flag = captured({}, fakeHome)
    expect(
      await main([...argv, `--demo-home=${join(fakeHome, 'flow-home')}`], stubDemoDeps(flag)),
    ).toBe(BOT_EXIT.usage)
    // 默认目录没有被建出来
    expect(Bun.file(join(fakeHome, 'raindown-home')).size).toBe(0)
    // 正向对照：真正的演示目录过了目录检查，停在"连不上中枢"（端口上没有中枢）
    const demo = join(fakeHome, 'demo')
    expect((await initDemo(demo, await freePort())).ok).toBe(true)
    const ok = captured({ RAINDOWN_DEMO_HOME: demo }, fakeHome)
    expect(await main(argv, stubDemoDeps(ok))).toBe(BOT_EXIT.failure)
    expect(ok.err).toEqual([])
    expect(ok.out.at(-1)).toStartWith(PASS_FAILED_PREFIX)
  })

  test('凭据文件在默认数据目录里：拒绝读取，说明里没有文件内容', async () => {
    const fakeHome = tempDir()
    const demo = join(fakeHome, 'demo')
    expect((await initDemo(demo, await freePort())).ok).toBe(true)
    mkdirSync(join(fakeHome, 'raindown-home', 'state'), { recursive: true })
    const cred = join(fakeHome, 'raindown-home', 'state', 'x.token')
    writeFileSync(cred, roleSecret(3))
    const c = captured({ RAINDOWN_DEMO_HOME: demo }, fakeHome)
    expect(await botMain(['aa', `--credential-file=${cred}`, '--once'], c.deps)).toBe(
      BOT_EXIT.failure,
    )
    const all = [...c.out, ...c.err].join('\n')
    expect(all).toContain('默认数据目录')
    expect(all.includes(roleSecret(3))).toBe(false)
  })

  test('凭据文件不是角色凭据：拒绝，说明里没有文件内容', async () => {
    const fakeHome = tempDir()
    const demo = join(fakeHome, 'demo')
    expect((await initDemo(demo, await freePort())).ok).toBe(true)
    const marker = `not-a-role-${crypto.randomUUID()}`
    const cred = join(fakeHome, 'bad.token')
    writeFileSync(cred, marker)
    const c = captured({ RAINDOWN_DEMO_HOME: demo }, fakeHome)
    expect(await botMain(['aa', `--credential-file=${cred}`, '--once'], c.deps)).toBe(
      BOT_EXIT.failure,
    )
    expect([...c.out, ...c.err].join('\n').includes(marker)).toBe(false)
  })

  test('参数组合：--once 与 --listen 互斥；--ignore、--expect-auth-file 只能配 --listen；分开写的值照常读', () => {
    const bad = [
      ['aa', '--credential-file=/x', '--once', '--listen=1'],
      ['aa', '--credential-file=/x'],
      ['aa', '--credential-file=/x', '--once', '--ignore'],
      ['aa', '--credential-file=/x', '--once', '--expect-auth-file=/y'],
      ['aa', '--once'],
      ['Bad_Role', '--credential-file=/x', '--once'],
      ['aa', '--credential-file=/x', '--listen=70000'],
      ['aa', '--credential-file=/x', '--once', '--what'],
    ]
    for (const argv of bad) {
      const r = parseBotArgs(argv)
      expect([argv.join(' '), r.ok ? 0 : r.exit]).toEqual([argv.join(' '), BOT_EXIT.usage])
    }
    const ok = parseBotArgs(['aa', '--credential-file', '/x', '--listen', '0', '--ignore'])
    expect(ok.ok && ok.value).toMatchObject({ role: 'aa', listen: 0, ignore: true, once: false })
  })
})

/** demo.ts 的依赖：bot 子命令只用 env、homeDir、out、err。 */
function stubDemoDeps(c: Captured) {
  return {
    env: c.deps.env,
    homeDir: c.deps.homeDir,
    out: c.deps.out,
    err: c.deps.err,
    spawn: (() => {
      throw new Error('bot 不应启动子进程')
    }) as never,
    probePort: async () => 'free' as const,
    fetch,
  }
}

// ---------------------------------------------------------------------------

describe('收通知', () => {
  async function listen(expectAuth: string | null, role = 'aa') {
    const verdicts: WakeVerdict[] = []
    const l = await startListener({ port: 0, role, expectAuth, onVerdict: (v) => verdicts.push(v) })
    cleanups.push(() => l.close())
    return { port: l.port, verdicts }
  }

  test('鉴权不对的通知回 401、什么也不做，不回显收到的值；正确的回 200 并开始处理', async () => {
    const secret = `wake-${crypto.randomUUID()}`
    const { port, verdicts } = await listen(secret)
    const wrong = `Bearer wrong-${crypto.randomUUID()}`
    const r1 = await post(port, wakeNotificationBody('aa'), { Authorization: wrong })
    const t1 = await r1.text()
    expect(r1.status).toBe(401)
    expect(t1.includes(wrong) || t1.includes(secret)).toBe(false)
    // 没带、只差前缀、多一个空格
    for (const h of [{}, { Authorization: secret }, { Authorization: `Bearer  ${secret}` }]) {
      expect((await post(port, wakeNotificationBody('aa'), h)).status).toBe(401)
    }
    expect(verdicts).toEqual(['unauthorized', 'unauthorized', 'unauthorized', 'unauthorized'])
    const r2 = await post(port, wakeNotificationBody('aa'), { Authorization: `Bearer ${secret}` })
    expect(r2.status).toBe(200)
    expect(verdicts.at(-1)).toBe('accepted')
    expect(verdicts.filter((v) => v === 'accepted')).toHaveLength(1)
  })

  test('只认给自己的那一种通知：别的内容、别的角色、多余字段、太大、不是 POST 都不处理', async () => {
    const { port, verdicts } = await listen(null)
    const cases: [string, number][] = [
      ['not json', 400],
      [wakeNotificationBody('bb'), 400],
      [JSON.stringify({ type: 'raindown.wake', version: 1, role: 'aa', task: 't-1' }), 400],
      [JSON.stringify({ type: 'raindown.wake', version: 2, role: 'aa' }), 400],
      [
        JSON.stringify({ type: 'raindown.wake', version: 1, role: 'aa', pad: 'x'.repeat(2000) }),
        413,
      ],
    ]
    for (const [body, status] of cases) expect((await post(port, body)).status).toBe(status)
    const get = await fetch(`http://127.0.0.1:${port}/`)
    expect(get.status).toBe(405)
    expect(verdicts.includes('accepted')).toBe(false)
    // 正向对照
    expect((await post(port, wakeNotificationBody('aa'))).status).toBe(200)
    expect(verdicts.at(-1)).toBe('accepted')
  })

  test('定长比较：只有完全相等才通过', () => {
    expect(authorizationMatches('Bearer abc', 'abc')).toBe(true)
    for (const v of [undefined, '', 'Bearer ab', 'Bearer abcd', 'bearer abc', 'abc']) {
      expect(authorizationMatches(v, 'abc')).toBe(false)
    }
  })

  test('就绪信号：开始监听之后才打印；端口被占用时不打印、退出码 1', async () => {
    const fakeHome = tempDir()
    const demo = join(fakeHome, 'demo')
    expect((await initDemo(demo, await freePort())).ok).toBe(true)
    const cred = join(fakeHome, 'cred.token')
    writeFileSync(cred, roleSecret(2))
    const c = captured({ RAINDOWN_DEMO_HOME: demo }, fakeHome)
    // 打印就绪那一刻，端口必须已经能连上
    let connectable: Promise<boolean> | null = null
    const out = c.deps.out
    c.deps.out = (l) => {
      if (l.startsWith(READY_PREFIX)) {
        const port = Number(l.match(/127\.0\.0\.1:(\d+)/)?.[1])
        connectable = post(port, '{}').then(
          (r) => r.status === 400,
          () => false,
        )
      }
      out(l)
    }
    const run = botMain(['aa', `--credential-file=${cred}`, '--listen=0'], c.deps)
    await until(() => connectable !== null, '就绪文字')
    expect(await (connectable as unknown as Promise<boolean>)).toBe(true)
    expect(c.out.filter((l) => l.startsWith(READY_PREFIX))).toHaveLength(1)
    c.stop()
    expect(await run).toBe(BOT_EXIT.ok)

    // 反例：端口被占用
    const busy = createServer()
    await new Promise<void>((r) => busy.listen(0, '127.0.0.1', r))
    cleanups.push(() => void busy.close())
    const port = (busy.address() as { port: number }).port
    const d = captured({ RAINDOWN_DEMO_HOME: demo }, fakeHome)
    expect(await botMain(['aa', `--credential-file=${cred}`, `--listen=${port}`], d.deps)).toBe(
      BOT_EXIT.failure,
    )
    expect(d.out.some((l) => l.startsWith(READY_PREFIX))).toBe(false)
  })
})

// ---------------------------------------------------------------------------

async function userCreate(h: WakeHub, assignee?: string, goal = '一张任务'): Promise<string> {
  const r = await h.cli.request('delivery-tasks-create', {
    workspace: WS,
    goal,
    ...(assignee === undefined ? {} : { assignee }),
  })
  if (!r.ok) throw new Error(r.error.code)
  return r.data.task.id
}

const statusOf = async (h: WakeHub, id: string) =>
  (await h.call('GET', `/v1/tasks/${id}`, h.userToken)).body.data.task.status as string

describe('做一遍（真实中枢的网络入口）', () => {
  test('不碰没指派的任务：只领指给自己的那张；翻页时后面几页的也取到；别人的、没指派的仍待领', async () => {
    const h = await startWakeHub(roots, [
      { id: 'aa', n: 2 },
      { id: 'bb', n: 3 },
    ])
    cleanups.push(() => h.stop())
    // 先建的排在前面：自己的那张放到最后，每页 2 张时它在第 3 页
    const unassigned = await userCreate(h, undefined, '没指派')
    const others = [await userCreate(h, 'bb', '给 bb'), await userCreate(h, undefined, '没指派 2')]
    const mine = await userCreate(h, 'aa', '给 aa')
    const r = await runPass({
      url: `${h.hub.url}/v1/mcp`,
      token: roleSecret(2),
      role: 'aa',
      pageSize: 2,
    })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.handled).toEqual([{ id: mine, trial: false, result: 'done' }])
    expect(await statusOf(h, mine)).toBe('verifying')
    for (const id of [unassigned, ...others]) expect(await statusOf(h, id)).toBe('queued')
    // 再来一遍：没有新活，什么也不做（重复的通知正常处理）
    const again = await runPass({ url: `${h.hub.url}/v1/mcp`, token: roleSecret(2), role: 'aa' })
    expect(again.ok && again.handled).toEqual([])
  })

  test('转给它的任务（已经是它持有）照样做完；等验收的不再碰', async () => {
    const h = await startWakeHub(roots, [{ id: 'aa', n: 2 }])
    cleanups.push(() => h.stop())
    const id = await userCreate(h)
    const handed = await h.call('POST', `/v1/tasks/${id}/handoff`, h.userToken, {
      mode: 'reassign',
      to: 'aa',
      seen_claim_id: null,
    })
    expect(handed.status).toBe(200)
    expect(isMine({ assignee: null, claimant: 'role:aa', status: 'running' }, 'aa')).toBe(true)
    const r = await runPass({ url: `${h.hub.url}/v1/mcp`, token: roleSecret(2), role: 'aa' })
    expect(r.ok && r.handled).toEqual([{ id, trial: false, result: 'done' }])
    expect(await statusOf(h, id)).toBe('verifying')
  })

  test('试单：按固定模板做完四步，试单通过', async () => {
    const h = await startWakeHub(roots, [{ id: 'aa', n: 2 }])
    cleanups.push(() => h.stop())
    const t = await h.call('POST', '/v1/roles/aa/trials', h.userToken, {})
    expect(t.status).toBe(201)
    const r = await runPass({ url: `${h.hub.url}/v1/mcp`, token: roleSecret(2), role: 'aa' })
    expect(r.ok && r.handled).toEqual([
      { id: t.body.data.main_task_id, trial: true, result: 'done' },
    ])
    const shown = await h.call('GET', `/v1/roles/aa/trials/${t.body.data.run_id}`, h.userToken)
    expect(shown.body.data.passed).toBe(true)
  })

  test('凭据被撤销：这一遍报 401，输出里没有凭据', async () => {
    const h = await startWakeHub(roots, [{ id: 'aa', n: 2 }])
    cleanups.push(() => h.stop())
    expect(
      (await h.call('POST', `/v1/hub/tokens/${credId(2)}/revoke`, h.userToken, {})).status,
    ).toBe(200)
    const r = await runPass({ url: `${h.hub.url}/v1/mcp`, token: roleSecret(2), role: 'aa' })
    expect(r).toEqual({ ok: false, reason: 'unauthorized', status: 401 })
  })
})

// ---------------------------------------------------------------------------

/** 一个按演示目录建好、中枢在跑的环境：角色 aa（凭据 2）、bb（凭据 3）。 */
async function demoHub(wakeOf?: (role: string) => Record<string, unknown> | undefined) {
  // 中枢环境的叫醒命令、密钥都不涉及；角色 bb 只用来证明"别人的任务不碰"。
  const fakeHome = tempDir()
  const demo = join(fakeHome, 'demo')
  const port = await freePort()
  expect((await initDemo(demo, port)).ok).toBe(true)
  for (const id of ['aa', 'bb']) {
    const wake = wakeOf?.(id)
    writePrincipal(demo, id, {
      name: `角色 ${id}`,
      kind: 'automated',
      workspaces: ['ws/demo'],
      can: [],
      ...(wake ? { wake } : {}),
    })
  }
  commitPrincipals(demo)
  writeRegistry(demo, [roleRecord(2, 'aa', 'automated'), roleRecord(3, 'bb', 'automated')])
  const cred = writeCredentialFile(demo, 2)
  writeCredentialFile(demo, 3)
  const started = await runHub({
    home: demo,
    port,
    logger: { info() {}, warn() {} },
    secrets: { watch: false },
    inbox: { watch: false },
  })
  if (!started.ok) throw new Error(started.error.message)
  cleanups.push(() => started.data.stop())
  const token = readFileSync(raindownPaths(demo).hubToken, 'utf8').trim()
  const cli = new HubClient({ home: demo, actor: 'user', token })
  const create = async (assignee?: string) => {
    const r = await cli.request('delivery-tasks-create', {
      workspace: 'ws/demo',
      goal: '一张任务',
      ...(assignee === undefined ? {} : { assignee }),
    })
    if (!r.ok) throw new Error(r.error.code)
    return r.data.task.id as string
  }
  const status = async (id: string) => {
    const r = await cli.request('tasks-show', {}, id)
    if (!r.ok) throw new Error(r.error.code)
    return (r.data as Json).task.status as string
  }
  return { fakeHome, demo, port, cred, token, cli, create, status }
}

describe('命令入口（bun run demo bot）', () => {
  test('--once：做一遍就退出，退出码如实；撤销后报 401、退出码 1、输出里没有凭据', async () => {
    const d = await demoHub()
    const id = await d.create('aa')
    const free = await d.create()
    // bot 一直拿着内存里的凭据：撤销会删掉凭据文件，所以先另存一份（相当于 bot 在别处保管的那份）
    const kept = join(d.fakeHome, 'kept.token')
    writeFileSync(kept, readFileSync(d.cred))
    const c = captured({ RAINDOWN_DEMO_HOME: d.demo }, d.fakeHome)
    expect(
      await main(['bot', 'aa', `--credential-file=${d.cred}`, '--once'], stubDemoDeps(c)),
    ).toBe(BOT_EXIT.ok)
    expect(c.out).toEqual([
      `已处理 ${id}：领取并交了结果单`,
      `${PASS_DONE_PREFIX}处理 1 张，失败 0 张`,
    ])
    expect(await d.status(id)).toBe('verifying')
    expect(await d.status(free)).toBe('queued')

    const revoked = await d.cli.request('hub-tokens-revoke', {}, credId(2))
    expect(revoked.ok).toBe(true)
    const e = captured({ RAINDOWN_DEMO_HOME: d.demo }, d.fakeHome)
    expect(await main(['bot', 'aa', `--credential-file=${kept}`, '--once'], stubDemoDeps(e))).toBe(
      BOT_EXIT.failure,
    )
    expect(e.out).toEqual([`${PASS_FAILED_PREFIX}中枢拒绝了这份凭据（401），可能已被撤销`])
    expect([...e.out, ...e.err].join('\n').includes(roleSecret(2))).toBe(false)
  })

  test('叫醒接通：指给它的任务收到通知后被它领走并交了结果；没指派的不叫醒、仍待领；--ignore 时什么也不做', async () => {
    const listenPort = await freePort()
    const d = await demoHub((role) =>
      role === 'aa' ? { url: `http://127.0.0.1:${listenPort}/`, pickup_minutes: 15 } : undefined,
    )
    const c = captured({ RAINDOWN_DEMO_HOME: d.demo }, d.fakeHome)
    const run = botMain(['aa', `--credential-file=${d.cred}`, `--listen=${listenPort}`], c.deps)
    await until(() => c.out.some((l) => l.startsWith(READY_PREFIX)), '就绪文字')
    const id = await d.create('aa')
    await until(() => c.out.some((l) => l.startsWith(PASS_DONE_PREFIX)), '这一遍做完')
    expect(c.out).toContain(`已处理 ${id}：领取并交了结果单`)
    expect(await d.status(id)).toBe('verifying')
    // 没指派的：不叫醒。正向对照：随后再派一张指给它的，只收到这一次通知、只处理这一张。
    const free = await d.create()
    const id2 = await d.create('aa')
    await until(
      () => c.out.filter((l) => l.startsWith(PASS_DONE_PREFIX)).length === 2,
      '第二遍做完',
    )
    expect(c.out.filter((l) => l === '收到通知，开始处理')).toHaveLength(2)
    expect(c.out).toContain(`已处理 ${id2}：领取并交了结果单`)
    expect(await d.status(free)).toBe('queued')
    c.stop()
    expect(await run).toBe(BOT_EXIT.ok)

    // --ignore：收到通知什么也不做，任务仍待领
    const g = captured({ RAINDOWN_DEMO_HOME: d.demo }, d.fakeHome)
    const ignoring = botMain(
      ['aa', `--credential-file=${d.cred}`, `--listen=${listenPort}`, '--ignore'],
      g.deps,
    )
    await until(() => g.out.some((l) => l.startsWith(READY_PREFIX)), '就绪文字')
    const id3 = await d.create('aa')
    await until(() => g.out.includes('收到通知，按 --ignore 什么也不做'), '收到通知')
    expect(await d.status(id3)).toBe('queued')
    expect(g.out.some((l) => l.startsWith(PASS_DONE_PREFIX))).toBe(false)
    g.stop()
    expect(await ignoring).toBe(BOT_EXIT.ok)
  }, 30_000)

  test('独立进程：就绪之后才收通知；鉴权不对回 401，输出里没有凭据、鉴权值和请求原文', async () => {
    const d = await demoHub()
    const authFile = join(d.fakeHome, 'wake-auth')
    const secret = `wake-${crypto.randomUUID()}`
    writeFileSync(authFile, `${secret}\n`)
    const proc = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, 'demo.ts'),
        'bot',
        'aa',
        `--credential-file=${d.cred}`,
        '--listen=0',
        `--expect-auth-file=${authFile}`,
      ],
      {
        env: { PATH: process.env.PATH, HOME: d.fakeHome, RAINDOWN_DEMO_HOME: d.demo },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    cleanups.push(() => {
      proc.kill()
    })
    const reader = proc.stdout.getReader()
    let stdout = ''
    const readLine = async (pred: (s: string) => boolean) => {
      while (!pred(stdout)) {
        const { value, done } = await reader.read()
        if (done) throw new Error('进程提前退出')
        stdout += new TextDecoder().decode(value)
      }
    }
    await readLine((s) => s.includes(READY_PREFIX))
    const port = Number(stdout.match(/127\.0\.0\.1:(\d+)/)?.[1])
    const bodyMarker = `body-${crypto.randomUUID()}`
    const wrong = `Bearer wrong-${crypto.randomUUID()}`
    const r = await post(
      port,
      JSON.stringify({ type: 'raindown.wake', version: 1, role: 'aa', x: bodyMarker }),
      { Authorization: wrong },
    )
    expect(r.status).toBe(401)
    const ok = await post(port, wakeNotificationBody('aa'), { Authorization: `Bearer ${secret}` })
    expect(ok.status).toBe(200)
    await readLine((s) => s.includes(PASS_DONE_PREFIX))
    proc.kill('SIGTERM')
    expect(await proc.exited).toBe(0)
    const stderr = await new Response(proc.stderr).text()
    const all = stdout + stderr
    expect(all).toContain('拒绝了一个通知：鉴权不对（回 401）')
    expect([roleSecret(2), secret, wrong, bodyMarker].map((m) => all.includes(m))).toEqual([
      false,
      false,
      false,
      false,
    ])
  })
})

describe('docs/demo.md 的“网络入口与叫醒”', () => {
  const md = readFileSync(new URL('../docs/demo.md', import.meta.url), 'utf8')
  const section = md.split('## 网络入口与叫醒\n')[1] ?? ''
  const commands = [...section.matchAll(/^```bash\n([\s\S]*?)^```/gm)].flatMap(([, b]) =>
    (b as string).split('\n').filter(Boolean),
  )

  test('按 D20 的顺序：接入与试单 → 指给它的 → 没指派的 → 跨项目读 → --ignore → 撤销放最后', () => {
    expect(commands.length).toBeGreaterThan(10)
    const at = (re: RegExp) => {
      const i = commands.findIndex((c) => re.test(c))
      expect([re.source, i >= 0]).toEqual([re.source, true])
      return i
    }
    const order = [
      at(/^bun run demo init$/),
      at(/^bun run demo start$/),
      at(/^bun run demo bot bot-n .*--listen=7601$/),
      at(/^rd role trial start bot-n$/),
      at(/^rd task new 演示：给 bot 的活 --workspace=ws\/demo --assignee=bot-n$/),
      at(/^rd task new 演示：没指派的活 --workspace=ws\/demo$/),
      at(/^mcp "\$CRED_N" .*"<别的项目>"/),
      at(/--ignore$/),
      at(/^rd role credential revoke /),
    ]
    expect(order).toEqual([...order].sort((a, b) => a - b))
    // 撤销之后只有试一次叫醒，不再有别的步骤
    expect(commands.slice((order.at(-1) as number) + 1)).toEqual(['rd role wake bot-n'])
  })

  test('选项一律写成 --选项=<值>；命令方式的每一项写全绝对路径', () => {
    const separated = (c: string) =>
      /\s--(wake-[a-z]+|credential-file|listen|workspace|assignee|note|name|kind|pickup-minutes|stage|demo-home)\s+[^-\s]/.test(
        c,
      )
    // 守卫自证：分开写的写法会被认出来
    expect(
      ['rd role edit bot-n --wake-arg x', 'bun run demo bot bot-n --listen 7601'].map(separated),
    ).toEqual([true, true])
    const optionWithSeparateValue = commands.filter(separated)
    expect(optionWithSeparateValue).toEqual([])
    const wakeCommand = commands.find((c) => c.includes('--wake-command='))
    expect(wakeCommand).toBeDefined()
    expect(wakeCommand).toContain('--wake-command="$BUN"')
    expect(wakeCommand).toContain('--wake-arg="$REPO/scripts/demo-bot.ts"')
    expect(wakeCommand).toContain('--wake-arg="--credential-file=$CRED_N"')
    expect(wakeCommand).toContain('--wake-arg="--demo-home=$RAINDOWN_DEMO_HOME"')
    expect(commands).toContain('BUN=$(command -v bun)')
    expect(commands).toContain('REPO=$(pwd)')
  })
})
