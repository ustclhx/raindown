import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { connect, createServer } from 'node:net'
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
  parseBotArgs,
  readExpectAuth,
  runPass,
  startListener,
  type WakeVerdict,
} from './demo-bot.ts'

/**
 * 演示 bot（add-bot-access 7.1，D20；demo-environment "脚本扮演的常驻 bot"）。
 * 全部用临时目录、临时的假主目录和真实中枢；凭据与鉴权值只比较"是否出现"的布尔值，不把原文送进断言。
 */

/** 三个固定开头在这里独立写一遍：脚本改了文字，这些用例就会失败（8、9 节的脚本靠它们判断）。 */
const READY_PREFIX = '演示 bot 已就绪'
const PASS_DONE_PREFIX = '这一遍做完：'
const PASS_FAILED_PREFIX = '这一遍没做成：'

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
    expect(none.err.join('\n').includes('没有指定演示目录')).toBe(true)
    // 指向默认数据目录（两种写法）
    for (const target of ['~/raindown-home', join(fakeHome, 'raindown-home', 'sub')]) {
      const c = captured({ RAINDOWN_DEMO_HOME: target }, fakeHome)
      expect(await main(argv, stubDemoDeps(c))).toBe(BOT_EXIT.usage)
      expect(c.err.join('\n').includes('默认数据目录')).toBe(true)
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
    expect(ok.err.length).toBe(0)
    expect(ok.out.at(-1)?.startsWith(PASS_FAILED_PREFIX)).toBe(true)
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
    expect(all.includes('默认数据目录')).toBe(true)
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
      // --task 只和 --once 一起用，编号要像编号
      ['aa', '--credential-file=/x', '--listen=1', '--task=t-1'],
      ['aa', '--credential-file=/x', '--task=t-1'],
      ['aa', '--credential-file=/x', '--once', '--task=bad id'],
      ['aa', '--credential-file=/x', '--once', '--task='],
    ]
    for (const argv of bad) {
      const r = parseBotArgs(argv)
      expect([argv.join(' '), r.ok ? 0 : r.exit]).toEqual([argv.join(' '), BOT_EXIT.usage])
    }
    const ok = parseBotArgs(['aa', '--credential-file', '/x', '--listen', '0', '--ignore'])
    expect(ok.ok && ok.value).toMatchObject({ role: 'aa', listen: 0, ignore: true, once: false })
    const one = parseBotArgs([
      'aa',
      '--credential-file=/x',
      '--once',
      '--task',
      't-20260101-000000-000000',
    ])
    expect(one.ok && one.value).toMatchObject({ once: true, task: 't-20260101-000000-000000' })
    const plain = parseBotArgs(['aa', '--credential-file=/x', '--once'])
    expect(plain.ok && plain.value).toMatchObject({ task: null })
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
    expect(c.out.filter((l) => l.startsWith(READY_PREFIX)).length).toBe(1)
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
    // 按创建序号倒序列出，mine 不含指给 bb 的任务。四张未指派的排在前面，aa 的在第三页。
    const mine = await userCreate(h, 'aa', '给 aa')
    const unassigned = await userCreate(h, undefined, '没指派')
    const others = [
      await userCreate(h, 'bb', '给 bb'),
      await userCreate(h, undefined, '没指派 2'),
      await userCreate(h, undefined, '没指派 3'),
      await userCreate(h, undefined, '没指派 4'),
    ]
    const r = await runPass({
      url: `${h.hub.url}/v1/mcp`,
      token: roleSecret(2),
      role: 'aa',
      pageSize: 2,
    })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.handled).toEqual([{ id: mine, trial: false, result: 'done', experience: '无' }])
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
    expect(r.ok && r.handled).toEqual([{ id, trial: false, result: 'done', experience: '无' }])
    expect(await statusOf(h, id)).toBe('verifying')
  })

  test('试单：按固定模板做完四步，试单通过', async () => {
    const h = await startWakeHub(roots, [{ id: 'aa', n: 2 }])
    cleanups.push(() => h.stop())
    const t = await h.call('POST', '/v1/roles/aa/trials', h.userToken, {})
    expect(t.status).toBe(201)
    const r = await runPass({ url: `${h.hub.url}/v1/mcp`, token: roleSecret(2), role: 'aa' })
    expect(r.ok && r.handled).toEqual([
      { id: t.body.data.main_task_id, trial: true, result: 'done', experience: '无' },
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

/**
 * 夹在 bot 与中枢之间的转发：记下角色经 `/v1/mcp` 发出的工具调用，能把某一次列表的回应挂起、
 * 让指定任务的领取返回一个错误码、在第几次交单之后让后续请求回 500，或改写列表请求的起点。
 * 别的请求原样转发。
 */
interface HubProxy {
  listPage?: (offset: number, limit: number) => Json
  port: number
  /** 工具调用，按到达顺序。 */
  calls: { name: string; args: Json }[]
  /** `start`：一遍开始（客户端握手）；`end`：bot 打出这一遍的总结行（由用例写入）。 */
  timeline: ('start' | 'end')[]
  /** 第 k 次（从 1 数）起点为 0 的 `task_list`：拿到中枢回应后先挂起，直到放行。 */
  holdList(k: number): { entered: Promise<void>; release: () => void }
  /** 这些任务的 `task_claim` 不转发，直接回这个错误码。 */
  failClaim: Map<string, string>
  /** 第几次交单（`raindown_report`）转发之后，后面的工具调用一律回 500。 */
  breakAfterReports: number | null
  /** 改写 `task_list` 请求的起点（模拟翻页期间列表变化或游标不前进）。 */
  rewriteListOffset: ((offset: number) => number) | null
}

function startProxy(target: () => number): HubProxy {
  const holds = new Map<number, { gate: Promise<void>; enter: () => void }>()
  let lists = 0
  let reports = 0
  let broken = false
  const p: HubProxy = {
    port: 0,
    calls: [],
    timeline: [],
    holdList(k) {
      let release: () => void = () => {}
      let enter: () => void = () => {}
      const gate = new Promise<void>((r) => {
        release = r
      })
      const entered = new Promise<void>((r) => {
        enter = r
      })
      holds.set(k, { gate, enter })
      return { entered, release }
    },
    failClaim: new Map(),
    breakAfterReports: null,
    rewriteListOffset: null,
  }
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    idleTimeout: 0,
    fetch: async (req) => {
      const url = new URL(req.url)
      let body: ArrayBuffer | string | undefined =
        req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.arrayBuffer()
      let rpc: Json = null
      if (url.pathname === '/v1/mcp' && body !== undefined) {
        try {
          rpc = JSON.parse(new TextDecoder().decode(body as ArrayBuffer))
        } catch {}
      }
      let hold: { gate: Promise<void>; enter: () => void } | undefined
      let isReport = false
      if (rpc?.method === 'initialize') p.timeline.push('start')
      if (rpc?.method === 'tools/call') {
        const name = rpc.params.name as string
        const args = rpc.params.arguments ?? {}
        p.calls.push({ name, args })
        if (broken) return new Response('', { status: 500 })
        if (name === 'task_claim' && p.failClaim.has(args.id)) {
          const doc = { ok: false, error: { code: p.failClaim.get(args.id), message: '测试注入' } }
          return Response.json({
            jsonrpc: '2.0',
            id: rpc.id,
            result: { content: [{ type: 'text', text: JSON.stringify(doc) }], isError: true },
          })
        }
        if (name === 'task_list') {
          if (p.listPage) {
            const text = JSON.stringify({ ok: true, data: p.listPage(args.offset, args.limit) })
            return Response.json({
              jsonrpc: '2.0',
              id: rpc.id,
              result: { content: [{ type: 'text', text }] },
            })
          }
          if (args.offset === 0) hold = holds.get(++lists)
          if (p.rewriteListOffset) {
            rpc.params.arguments = { ...args, offset: p.rewriteListOffset(args.offset) }
            body = JSON.stringify(rpc)
          }
        }
        isReport = name === 'raindown_report'
      }
      const headers = new Headers(req.headers)
      headers.delete('host')
      headers.delete('content-length')
      const r = await fetch(`http://127.0.0.1:${target()}${url.pathname}${url.search}`, {
        method: req.method,
        headers,
        ...(body === undefined ? {} : { body }),
      })
      const buf = await r.arrayBuffer()
      if (isReport && p.breakAfterReports !== null && ++reports >= p.breakAfterReports) {
        broken = true
      }
      if (hold) {
        hold.enter()
        await hold.gate
      }
      const out = new Headers(r.headers)
      for (const h of ['content-encoding', 'content-length', 'transfer-encoding']) out.delete(h)
      return new Response(buf, { status: r.status, headers: out })
    },
  })
  p.port = server.port as number
  cleanups.push(() => server.stop(true))
  return p
}

/** 等一个完成信号，超时只给固定说明。 */
async function within<T>(p: Promise<T>, what: string, ms = 10_000): Promise<T> {
  const r = await Promise.race([p, Bun.sleep(ms).then(() => TIMEOUT)])
  if (r === TIMEOUT) throw new Error(`等不到：${what}`)
  return r as T
}
const TIMEOUT = Symbol('timeout')

/**
 * 一个按演示目录建好、中枢在跑的环境：角色 aa（凭据 2）、bb（凭据 3）。
 * `proxy` 时演示目录的配置端口是转发的端口，bot 与使用者的命令都经过它。
 */
async function demoHub(
  o: { wakeOf?: (role: string) => Record<string, unknown> | undefined; proxy?: boolean } = {},
) {
  // 中枢环境的叫醒命令、密钥都不涉及；角色 bb 只用来证明"别人的任务不碰"。
  const fakeHome = tempDir()
  const demo = join(fakeHome, 'demo')
  const hubPort = await freePort()
  const proxy = o.proxy ? startProxy(() => hubPort) : null
  expect((await initDemo(demo, proxy ? proxy.port : hubPort)).ok).toBe(true)
  for (const id of ['aa', 'bb']) {
    const wake = o.wakeOf?.(id)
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
    port: hubPort,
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
  return { fakeHome, demo, port: hubPort, cred, token, cli, create, status, proxy }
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
    expect(
      JSON.stringify(c.out) ===
        JSON.stringify([
          `已处理 ${id}：领取并交了结果单`,
          `  ${id} 领取时的经验一节：无`,
          `${PASS_DONE_PREFIX}处理 1 张，失败 0 张`,
        ]),
    ).toBe(true)
    expect(await d.status(id)).toBe('verifying')
    expect(await d.status(free)).toBe('queued')

    const revoked = await d.cli.request('hub-tokens-revoke', {}, credId(2))
    expect(revoked.ok).toBe(true)
    const e = captured({ RAINDOWN_DEMO_HOME: d.demo }, d.fakeHome)
    expect(await main(['bot', 'aa', `--credential-file=${kept}`, '--once'], stubDemoDeps(e))).toBe(
      BOT_EXIT.failure,
    )
    expect(e.out.length).toBe(1)
    expect(e.out[0] === `${PASS_FAILED_PREFIX}中枢拒绝了这份凭据（401），可能已被撤销`).toBe(true)
    expect([...e.out, ...e.err].join('\n').includes(roleSecret(2))).toBe(false)
  })

  test('叫醒接通：指给它的任务收到通知后被它领走并交了结果；没指派的不叫醒、仍待领；--ignore 时什么也不做', async () => {
    const listenPort = await freePort()
    const d = await demoHub({
      wakeOf: (role) =>
        role === 'aa' ? { url: `http://127.0.0.1:${listenPort}/`, pickup_minutes: 15 } : undefined,
    })
    const c = captured({ RAINDOWN_DEMO_HOME: d.demo }, d.fakeHome)
    const run = botMain(['aa', `--credential-file=${d.cred}`, `--listen=${listenPort}`], c.deps)
    await until(() => c.out.some((l) => l.startsWith(READY_PREFIX)), '就绪文字')
    const id = await d.create('aa')
    await until(() => c.out.some((l) => l.startsWith(PASS_DONE_PREFIX)), '这一遍做完')
    expect(c.out.includes(`已处理 ${id}：领取并交了结果单`)).toBe(true)
    expect(await d.status(id)).toBe('verifying')
    // 没指派的：不叫醒。正向对照：随后再派一张指给它的，只收到这一次通知、只处理这一张。
    const free = await d.create()
    const id2 = await d.create('aa')
    await until(
      () => c.out.filter((l) => l.startsWith(PASS_DONE_PREFIX)).length === 2,
      '第二遍做完',
    )
    expect(c.out.filter((l) => l === '收到通知，开始处理').length).toBe(2)
    expect(c.out.includes(`已处理 ${id2}：领取并交了结果单`)).toBe(true)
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
    // 等不到时只给固定说明，不带已经读到的输出。
    const readLine = async (pred: (s: string) => boolean, what: string) => {
      const deadline = Date.now() + 10_000
      while (!pred(stdout)) {
        const left = deadline - Date.now()
        const chunk = await Promise.race([
          reader.read(),
          Bun.sleep(Math.max(left, 0)).then(() => 'timeout' as const),
        ])
        if (chunk === 'timeout') throw new Error(`等不到独立进程的输出：${what}`)
        if (chunk.done) throw new Error(`独立进程提前退出：${what}`)
        stdout += new TextDecoder().decode(chunk.value)
      }
    }
    await readLine((s) => s.includes(READY_PREFIX), '就绪文字')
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
    await readLine((s) => s.includes(PASS_DONE_PREFIX), '这一遍做完')
    proc.kill('SIGTERM')
    expect(await proc.exited).toBe(0)
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      stdout += new TextDecoder().decode(value)
    }
    const stderr = await new Response(proc.stderr).text()
    const all = stdout + stderr
    expect(all.includes('拒绝了一个通知：鉴权不对（回 401）')).toBe(true)
    expect([roleSecret(2), secret, wrong, bodyMarker].map((m) => all.includes(m))).toEqual([
      false,
      false,
      false,
      false,
    ])
  }, 30_000)
})

// ---------------------------------------------------------------------------

/** 目录树快照：路径、类型、链接目标、文件内容摘要与修改时间。用来证明拒绝时什么文件也没动。 */
function snapshot(root: string): string {
  const rows: string[] = []
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name)
      const st = lstatSync(path)
      if (st.isSymbolicLink()) rows.push(`${path} -> ${readlinkSync(path)}`)
      else if (st.isDirectory()) {
        rows.push(`${path}/`)
        walk(path)
      } else {
        const sum = createHash('sha256').update(readFileSync(path)).digest('hex')
        rows.push(`${path} ${sum} ${st.mtimeMs}`)
      }
    }
  }
  walk(root)
  return rows.join('\n')
}

describe('默认数据目录：演示目录、凭据文件、鉴权文件都按路径段比较，确认不了就不读', () => {
  for (const dflt of ['raindown-home', 'flow-home']) {
    test(`${dflt}：直接路径、现有链接、目录链接、解析不了的路径、两个点开头的普通目录都拒绝；合法路径与指向合法文件的链接能用`, async () => {
      const fakeHome = tempDir()
      // 演示目录的中枢端口指向一个计数的接收端：拒绝时中枢一次也没被叫到。
      let hubHits = 0
      const counter = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        fetch: () => {
          hubHits++
          return new Response('', { status: 500 })
        },
      })
      cleanups.push(() => counter.stop(true))
      const legal = join(fakeHome, 'legal-demo')
      expect((await initDemo(legal, counter.port as number)).ok).toBe(true)
      const authValue = `wake-${crypto.randomUUID()}`
      const legalCred = join(fakeHome, 'cred.token')
      const legalAuth = join(fakeHome, 'wake-auth')
      writeFileSync(legalCred, `${roleSecret(2)}\n`)
      writeFileSync(legalAuth, `${authValue}\n`)

      // 默认目录里放好"看起来完全合法"的样本：检查一旦失效，bot 就会读到它们并就绪。
      const D = join(fakeHome, dflt)
      for (const sub of ['state', '..x']) {
        mkdirSync(join(D, sub), { recursive: true })
        cpSync(legal, join(D, sub, 'demo'), { recursive: true })
        writeFileSync(join(D, sub, 'x.token'), `${roleSecret(2)}\n`)
        writeFileSync(join(D, sub, 'wake-auth'), `${authValue}\n`)
      }
      const outside = join(fakeHome, 'outside')
      mkdirSync(outside)
      symlinkSync(join(D, 'state', 'demo'), join(outside, 'demo-link'))
      symlinkSync(join(D, 'state', 'x.token'), join(outside, 'cred-link'))
      symlinkSync(join(D, 'state', 'wake-auth'), join(outside, 'auth-link'))
      symlinkSync(D, join(outside, 'home-link'))
      symlinkSync('loop', join(outside, 'loop'))
      symlinkSync(legal, join(outside, 'legal-demo-link'))
      symlinkSync(legalCred, join(outside, 'legal-cred-link'))
      symlinkSync(legalAuth, join(outside, 'legal-auth-link'))

      const refused: Record<string, Record<'demo' | 'cred' | 'auth', string>> = {
        直接路径: {
          demo: join(D, 'state', 'demo'),
          cred: join(D, 'state', 'x.token'),
          auth: join(D, 'state', 'wake-auth'),
        },
        现有链接: {
          demo: join(outside, 'demo-link'),
          cred: join(outside, 'cred-link'),
          auth: join(outside, 'auth-link'),
        },
        目录链接: {
          demo: join(outside, 'home-link', 'state', 'demo'),
          cred: join(outside, 'home-link', 'state', 'x.token'),
          auth: join(outside, 'home-link', 'state', 'wake-auth'),
        },
        解析不了: {
          demo: join(outside, 'loop', 'demo'),
          cred: join(outside, 'loop', 'x.token'),
          auth: join(outside, 'loop', 'wake-auth'),
        },
        两个点开头的目录: {
          demo: join(D, '..x', 'demo'),
          cred: join(D, '..x', 'x.token'),
          auth: join(D, '..x', 'wake-auth'),
        },
      }
      const good = { demo: legal, cred: legalCred, auth: legalAuth }
      const goodLinks = {
        demo: join(outside, 'legal-demo-link'),
        cred: join(outside, 'legal-cred-link'),
        auth: join(outside, 'legal-auth-link'),
      }
      const run = async (p: { demo: string; cred: string; auth: string }) => {
        const c = captured({}, fakeHome)
        const exit = botMain(
          [
            'aa',
            `--credential-file=${p.cred}`,
            '--listen=0',
            `--expect-auth-file=${p.auth}`,
            `--demo-home=${p.demo}`,
          ],
          c.deps,
        )
        const settled = await Promise.race([exit, Bun.sleep(3_000).then(() => null)])
        const ready = c.out.some((l) => l.startsWith(READY_PREFIX))
        if (settled === null) c.stop()
        return { exit: settled ?? (await exit), ready, said: [...c.out, ...c.err].join('\n') }
      }

      const before = snapshot(fakeHome)
      for (const [label, paths] of Object.entries(refused)) {
        for (const kind of ['demo', 'cred', 'auth'] as const) {
          const r = await run({ ...good, [kind]: paths[kind] })
          const wantExit = kind === 'demo' ? BOT_EXIT.usage : BOT_EXIT.failure
          expect([label, kind, r.exit === wantExit, r.ready, hubHits]).toEqual([
            label,
            kind,
            true,
            false,
            0,
          ])
          expect([label, kind, r.said.includes(roleSecret(2)), r.said.includes(authValue)]).toEqual(
            [label, kind, false, false],
          )
        }
      }
      expect(snapshot(fakeHome) === before).toBe(true)
      expect(existsInside(D)).toBe(true)

      // 正向对照：合法路径、指向合法文件的链接都能就绪（就绪后没收到通知，不会去叫中枢）。
      for (const p of [good, goodLinks]) {
        const r = await run(p)
        expect([r.exit, r.ready]).toEqual([BOT_EXIT.ok, true])
      }
      expect(hubHits).toBe(0)
    }, 60_000)
  }
})

/** 默认目录还在（用例没有误删）。 */
function existsInside(dir: string): boolean {
  return lstatSync(dir).isDirectory()
}

// ---------------------------------------------------------------------------

/**
 * 原样发一段 HTTP 请求（可以只发一半），返回状态码和连接关闭用时。15 秒还没关就自己断开，
 * 用时记成无穷大（用例据此失败，而不是等到整个用例超时）。
 */
function rawRequest(
  port: number,
  parts: string[],
): Promise<{ status: number | null; closedAfterMs: number }> {
  return new Promise((resolve) => {
    const t0 = performance.now()
    let data = ''
    const s = connect(port, '127.0.0.1', () => {
      for (const part of parts) s.write(part)
    })
    const cap = setTimeout(() => {
      resolve({ status: null, closedAfterMs: Number.POSITIVE_INFINITY })
      s.destroy()
    }, 15_000)
    s.on('close', () => clearTimeout(cap))
    s.on('data', (d) => {
      data += d.toString('latin1')
    })
    s.on('error', () => {})
    s.on('close', () => {
      const m = data.match(/^HTTP\/1\.1 (\d{3})/)
      resolve({ status: m ? Number(m[1]) : null, closedAfterMs: performance.now() - t0 })
    })
  })
}

const head = (extra: string) =>
  `POST / HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nConnection: close\r\n${extra}\r\n`
const chunked = (pieces: string[]) =>
  [head('Transfer-Encoding: chunked\r\n')]
    .concat(pieces.map((p) => `${Buffer.byteLength(p).toString(16)}\r\n${p}\r\n`))
    .concat(['0\r\n\r\n'])

describe('收通知的边界', () => {
  async function listen() {
    const verdicts: WakeVerdict[] = []
    const l = await startListener({
      port: 0,
      role: 'aa',
      expectAuth: null,
      onVerdict: (v) => verdicts.push(v),
    })
    cleanups.push(() => l.close())
    return { port: l.port, verdicts }
  }

  test('请求头读不完、请求体读不完：各自在约 10 秒时断开，不做任何处理；之后的通知照常处理', async () => {
    const { port, verdicts } = await listen()
    const body = wakeNotificationBody('aa')
    const [headers, partialBody] = await Promise.all([
      rawRequest(port, ['POST / HTTP/1.1\r\nHost: 127.0.0.1\r\n']),
      rawRequest(port, [head(`Content-Length: ${Buffer.byteLength(body)}\r\n`), body.slice(0, 10)]),
    ])
    for (const r of [headers, partialBody]) {
      // 期限 10 秒，最晚约 10.25 秒断开（留一点余量给机器忙时）。请求头没读完的连接由 Bun 的空闲计时断开，
      // 它每 4 秒才巡一次，10 秒会落在 8–12 秒之间（错开时刻实测 8.5–10.1 秒），看连接赶上哪一拍，与机器快慢无关。
      expect([r.closedAfterMs >= 7_900, r.closedAfterMs <= 12_000]).toEqual([true, true])
    }
    expect(verdicts.length).toBe(0)
    expect((await post(port, body)).status).toBe(200)
    expect(verdicts).toEqual(['accepted'])
  }, 25_000)

  test('1024 字节（合法通知加尾随空白）能过，1025 字节拒绝；分段发送的合计同样有上限', async () => {
    const { port, verdicts } = await listen()
    const body = wakeNotificationBody('aa')
    const pad = (n: number) => body + ' '.repeat(n - Buffer.byteLength(body))
    expect(Buffer.byteLength(pad(1024))).toBe(1024)
    expect((await post(port, pad(1024))).status).toBe(200)
    expect((await post(port, pad(1025))).status).toBe(413)
    // 分段：每段都不大，合计 1024 能过、1025 拒绝
    const split = (s: string) => [s.slice(0, 300), s.slice(300, 700), s.slice(700)]
    expect((await rawRequest(port, chunked(split(pad(1024))))).status).toBe(200)
    expect((await rawRequest(port, chunked(split(pad(1025))))).status).toBe(413)
    expect(verdicts).toEqual(['accepted', 'too_large', 'accepted', 'too_large'])
  })

  test('鉴权文件和发送端同一条规则：没有换行、LF、CRLF 结尾一样；中间的空格和制表符可以；双换行、空文件、不可见字符拒绝启动', async () => {
    const dir = tempDir()
    const value = `wake ${crypto.randomUUID()}\tx`
    const read = (name: string, text: string) => {
      const path = join(dir, name)
      writeFileSync(path, text)
      return readExpectAuth(path, dir)
    }
    for (const [name, text] of [
      ['plain', value],
      ['lf', `${value}\n`],
      ['crlf', `${value}\r\n`],
    ] as const) {
      const r = read(name, text)
      expect([name, r.ok && r.value === value]).toEqual([name, true])
    }
    for (const [name, text] of [
      ['double-lf', `${value}\n\n`],
      ['double-crlf', `${value}\r\n\r\n`],
      ['empty', ''],
      ['only-lf', '\n'],
      ['zero-width', `${value}​`],
      ['bell', `a\u0007b`],
      ['leading-space', ` ${value}`],
      ['trailing-tab', `${value}\t`],
    ] as const) {
      expect([name, read(name, text).ok]).toEqual([name, false])
    }
    // 拒绝启动：不就绪，说明里没有文件内容
    const demo = join(dir, 'demo')
    expect((await initDemo(demo, await freePort())).ok).toBe(true)
    const cred = join(dir, 'cred.token')
    writeFileSync(cred, roleSecret(2))
    const c = captured({ RAINDOWN_DEMO_HOME: demo }, dir)
    const exit = await botMain(
      [
        'aa',
        `--credential-file=${cred}`,
        '--listen=0',
        `--expect-auth-file=${join(dir, 'double-lf')}`,
      ],
      c.deps,
    )
    const said = [...c.out, ...c.err].join('\n')
    expect([exit, c.out.some((l) => l.startsWith(READY_PREFIX)), said.includes(value)]).toEqual([
      BOT_EXIT.failure,
      false,
      false,
    ])
  })
})

// ---------------------------------------------------------------------------

describe('做一遍：任务范围与分页的边界', () => {
  test('有效领取、等回答、等验收、已到期、没指派放在一组：只把有效领取的那张交掉，不新建领取', async () => {
    const h = await startWakeHub(roots, [{ id: 'aa', n: 2 }])
    cleanups.push(() => h.stop())
    const role = (method: string, path: string, body?: unknown) =>
      h.call(method, path, roleSecret(2), body)
    const claim = async (id: string) => {
      const r = await role('POST', `/v1/tasks/${id}/claim`, {})
      expect(r.status).toBe(200)
      return r.body.data.claim.claim_id as string
    }
    // 已到期：领取后把时钟拨过领取时长（缺省 120 分钟），定时检查写到期
    const expired = await userCreate(h, 'aa', '会到期')
    await claim(expired)
    await h.clock.advance(121 * 60_000)
    expect(await statusOf(h, expired)).toBe('blocked')
    const held = await userCreate(h, 'aa', '已领')
    await claim(held)
    const waiting = await userCreate(h, 'aa', '等回答')
    const asked = await role('POST', `/v1/tasks/${waiting}/report`, {
      claim_id: await claim(waiting),
      status: 'blocked',
      summary: '缺资料',
      missing: '上周的反馈表',
      tried: '翻了共享盘',
    })
    expect(asked.status).toBe(200)
    const verifying = await userCreate(h, 'aa', '等验收')
    const sent = await role('POST', `/v1/tasks/${verifying}/report`, {
      claim_id: await claim(verifying),
      status: 'ready',
      summary: '交了',
      fields: { output: '交了' },
    })
    expect(sent.status).toBe(200)
    const free = await userCreate(h, undefined, '没指派')
    const claimsBefore = (await h.events()).filter((e) => e.type === 'task.claimed').length

    const r = await runPass({ url: `${h.hub.url}/v1/mcp`, token: roleSecret(2), role: 'aa' })
    expect(r.ok && r.handled).toEqual([
      { id: held, trial: false, result: 'done', experience: '无' },
    ])
    const claimsAfter = (await h.events()).filter((e) => e.type === 'task.claimed').length
    expect(claimsAfter).toBe(claimsBefore)
    expect(
      await Promise.all([held, waiting, verifying, expired, free].map((id) => statusOf(h, id))),
    ).toEqual(['verifying', 'blocked', 'verifying', 'blocked', 'queued'])
  })

  test('首页总数 10001：第 201 页的任务也能领交', async () => {
    const d = await demoHub({ proxy: true })
    const p = d.proxy as HubProxy
    const mine = await d.create('aa')
    const total = 10_001
    const at = '2026-12-20T00:00:00.000Z'
    p.listPage = (offset, limit) => {
      const tasks = Array.from({ length: Math.min(limit, total - offset) }, (_, i) => {
        const n = offset + i
        const last = n === total - 1
        return {
          id: last ? mine : `t-fake-${n}`,
          workspace: WS,
          status: 'queued',
          stage: null,
          goal: '演示',
          goal_truncated: false,
          assignee: last ? 'aa' : null,
          claimant: null,
          due_at: null,
          created_at: at,
          updated_at: at,
        }
      })
      const more = offset + limit < total
      return {
        tasks,
        total,
        offset,
        limit,
        has_more: more,
        ...(more ? { next_offset: offset + limit } : {}),
      }
    }
    const result = await runPass({
      url: `http://127.0.0.1:${p.port}/v1/mcp`,
      token: roleSecret(2),
      role: 'aa',
    })
    expect(p.calls.filter((x) => x.name === 'task_list').length).toBe(201)
    expect(result.ok && result.handled.length === 1 && result.handled[0]?.id === mine).toBe(true)
    expect(await d.status(mine)).toBe('verifying')
  }, 15_000)

  test('翻页期间同一张又出现：只处理一次；游标不前进：这一遍失败，不领任何任务', async () => {
    const d = await demoHub({ proxy: true })
    const p = d.proxy as HubProxy
    const [a, b, c] = [await d.create('aa'), await d.create('aa'), await d.create('aa')]
    const url = `http://127.0.0.1:${p.port}/v1/mcp`
    // 第二页从 1 起取（像前面新插进一张）：b 在两页里都出现
    p.rewriteListOffset = (o) => (o === 2 ? 1 : o)
    const r = await runPass({ url, token: roleSecret(2), role: 'aa', pageSize: 2 })
    expect(r.ok && r.handled.map((t) => t.id)).toEqual([c, b, a])
    expect(
      [a, b, c].map(
        (id) => p.calls.filter((x) => x.name === 'task_claim' && x.args.id === id).length,
      ),
    ).toEqual([1, 1, 1])

    // 游标不前进：第二页又从 0 起，回来的下一页起点不大于当前起点
    const [e, f, g] = [await d.create('aa'), await d.create('aa'), await d.create('aa')]
    p.calls.length = 0
    p.rewriteListOffset = (o) => (o === 2 ? 0 : o)
    const stuck = await runPass({ url, token: roleSecret(2), role: 'aa', pageSize: 2 })
    expect(stuck).toEqual({ ok: false, reason: 'protocol', status: null })
    // 第二页一回来就判失败，不会一直翻到页数上限
    expect(p.calls.filter((x) => x.name === 'task_list').length).toBe(2)
    expect(p.calls.some((x) => x.name === 'task_claim')).toBe(false)
    for (const id of [e, f, g]) expect(await d.status(id)).toBe('queued')
  })
})

// ---------------------------------------------------------------------------

describe('命令入口：失败如实、忙时合并', () => {
  test('--once 中间一张失败：后面的照做；总结里的失败数和退出码如实；不认识的错误码只写 unknown_error', async () => {
    const d = await demoHub({ proxy: true })
    const p = d.proxy as HubProxy
    const [t1, t2, t3, t4] = [
      await d.create('aa'),
      await d.create('aa'),
      await d.create('aa'),
      await d.create('aa'),
    ]
    const marker = `odd_${crypto.randomUUID().replaceAll('-', '')}`
    p.failClaim.set(t2, 'conflict')
    p.failClaim.set(t3, marker)
    const c = captured({ RAINDOWN_DEMO_HOME: d.demo }, d.fakeHome)
    const exit = await botMain(['aa', `--credential-file=${d.cred}`, '--once'], c.deps)
    expect(exit).toBe(BOT_EXIT.failure)
    // 列表按创建倒序：t4、t3、t2、t1
    const want = [
      `已处理 ${t4}：领取并交了结果单`,
      `  ${t4} 领取时的经验一节：无`,
      `没处理完 ${t3}：unknown_error`,
      `没处理完 ${t2}：conflict`,
      `已处理 ${t1}：领取并交了结果单`,
      `  ${t1} 领取时的经验一节：无`,
      `${PASS_DONE_PREFIX}处理 2 张，失败 2 张`,
    ]
    expect(JSON.stringify(c.out) === JSON.stringify(want)).toBe(true)
    expect([...c.out, ...c.err].join('\n').includes(marker)).toBe(false)
    expect(await Promise.all([t1, t2, t3, t4].map((id) => d.status(id)))).toEqual([
      'verifying',
      'queued',
      'queued',
      'verifying',
    ])

    // 交了一张之后连接出错：只出整遍失败一行，不逐张列已经做完的部分
    p.failClaim.clear()
    p.breakAfterReports = 1
    const e = captured({ RAINDOWN_DEMO_HOME: d.demo }, d.fakeHome)
    expect(await botMain(['aa', `--credential-file=${d.cred}`, '--once'], e.deps)).toBe(
      BOT_EXIT.failure,
    )
    expect(e.out.length).toBe(1)
    expect(e.out[0] === `${PASS_FAILED_PREFIX}中枢拒绝了请求（500）`).toBe(true)
  }, 30_000)

  test('忙时合并：第一遍挂起时来两条通知只补一遍；第二遍挂起时再来一条再补一遍；同一时间最多一遍；停机等这一遍做完', async () => {
    const d = await demoHub({ proxy: true })
    const p = d.proxy as HubProxy
    const listenPort = await freePort()
    const c = captured({ RAINDOWN_DEMO_HOME: d.demo }, d.fakeHome)
    const out = c.deps.out
    c.deps.out = (l) => {
      if (l.startsWith(PASS_DONE_PREFIX) || l.startsWith(PASS_FAILED_PREFIX)) p.timeline.push('end')
      out(l)
    }
    let exited = false
    const run = botMain(['aa', `--credential-file=${d.cred}`, `--listen=${listenPort}`], c.deps)
    void run.then(() => {
      exited = true
    })
    await until(() => c.out.some((l) => l.startsWith(READY_PREFIX)), '就绪文字')
    const wake = async () => (await post(listenPort, wakeNotificationBody('aa'))).status
    const [h1, h2, h3] = [p.holdList(1), p.holdList(2), p.holdList(3)]

    const t1 = await d.create('aa')
    expect(await wake()).toBe(200)
    await within(h1.entered, '第一遍的列表')
    const t2 = await d.create('aa')
    expect([await wake(), await wake()]).toEqual([200, 200])
    h1.release()
    await within(h2.entered, '第二遍的列表（补做）')
    const t3 = await d.create('aa')
    expect(await wake()).toBe(200)
    h2.release()
    await within(h3.entered, '第三遍的列表（再补一遍）')
    // 第三遍还挂着时停机：要等这一遍做完才退出
    c.stop()
    await Bun.sleep(300)
    const closed = await post(listenPort, '{}').then(
      () => false,
      () => true,
    )
    const waiting = !exited
    h3.release()
    const exit = await within(run, '停机')
    expect([closed, waiting, exit]).toEqual([true, true, BOT_EXIT.ok])

    let active = 0
    let most = 0
    for (const e of p.timeline) {
      active += e === 'start' ? 1 : -1
      most = Math.max(most, active)
    }
    expect([most, p.timeline.filter((e) => e === 'start').length]).toEqual([1, 3])
    expect(c.out.filter((l) => l.startsWith(PASS_DONE_PREFIX)).length).toBe(3)
    expect(
      [t1, t2, t3].map((id) =>
        ['task_claim', 'raindown_report'].map(
          (n) => p.calls.filter((x) => x.name === n && x.args.id === id).length,
        ),
      ),
    ).toEqual([
      [1, 1],
      [1, 1],
      [1, 1],
    ])
    expect(await Promise.all([t1, t2, t3].map((id) => d.status(id)))).toEqual([
      'verifying',
      'verifying',
      'verifying',
    ])
  }, 30_000)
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
