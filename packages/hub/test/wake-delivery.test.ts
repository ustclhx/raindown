import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ok,
  type Result,
  raindownPaths,
  VERSION,
  WAKE_COMMAND_ENV,
  WAKE_TRANSPORT_HEADERS,
} from '@raindown/core'
import { stringify } from 'yaml'
import { cleanRoots, roleSecret } from './roles-fixtures.ts'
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
 * 叫醒接通后的发送（add-bot-access 3B2.3、3B2.5、3B2.6；role-wake "通知里只有有活和角色标识"
 * "地址方式的鉴权""换值真的生效""不再用这个引用的三种做法""中枢停止时回收叫醒"，
 * hub-daemon "停止时有叫醒命令在跑"）。全部经真实中枢、真实建单接口。
 */

const roots: string[] = []
const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
  cleanRoots(roots)
})

const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), 'raindown-wake-send-'))
  roots.push(dir)
  return dir
}

async function userCreate(h: WakeHub, assignee: string, goal = '一张任务') {
  const r = await h.cli.request('delivery-tasks-create', { workspace: WS, goal, assignee })
  if (!r.ok) throw new Error(r.error.code)
  return r.data.task.id
}

/** 等某个文件出现（命令在另一个进程里写；按条件轮询，不固定等待）。 */
async function fileAppears(path: string): Promise<void> {
  for (let i = 0; i < 1000; i++) {
    if (existsSync(path)) return
    await Bun.sleep(10)
  }
  throw new Error(`等不到 ${path}`)
}

describe('通知里只有有活和角色标识', () => {
  test('地址方式：目标、项目显示名、知识正文都带标记（先确认标记在），收到的请求头与请求体只有规定的内容，标记、凭据、中枢地址都不在', async () => {
    const rx = startReceiver()
    cleanups.push(() => rx.stop())
    const h = await startWakeHub(roots, [{ id: 'aa', n: 2, wake: { url: rx.url('aa') } }])
    cleanups.push(() => h.stop())
    const marker = `mk${randomBytes(6).toString('hex')}`
    const paths = raindownPaths(h.home)
    writeFileSync(
      join(paths.config, 'workspaces', 'demo.yaml'),
      stringify({
        id: 'demo',
        kind: 'product',
        name: `项目${marker}`,
        description: '测试',
        repos: [],
      }),
    )
    writeFileSync(join(paths.brain, `${marker}.md`), `# 知识\n\n正文里有 ${marker}\n`)
    const id = await userCreate(h, 'aa', `整理 ${marker} 的周报`)
    const arrival = await rx.nth('aa', 1)

    // 正向对照：标记确实在任务目标、项目显示名、知识正文里。
    const created = (await h.events()).find((e) => e.type === 'task.created' && e.task_id === id)
    expect(JSON.stringify(created?.payload).includes(marker)).toBe(true)
    expect(
      readFileSync(join(paths.config, 'workspaces', 'demo.yaml'), 'utf8').includes(marker),
    ).toBe(true)
    expect(readFileSync(join(paths.brain, `${marker}.md`), 'utf8').includes(marker)).toBe(true)

    expect(arrival.body).toBe('{"type":"raindown.wake","version":1,"role":"aa"}')
    expect(arrival.headers['content-type']).toBe('application/json')
    expect(arrival.headers['user-agent']).toBe(`raindown/${VERSION}`)
    const others = Object.keys(arrival.headers).filter(
      (k) => k !== 'content-type' && k !== 'user-agent',
    )
    const allowed = new Set<string>(WAKE_TRANSPORT_HEADERS)
    expect(others.filter((k) => !allowed.has(k))).toEqual([])
    const everything = JSON.stringify(arrival)
    const leaks = {
      marker: everything.includes(marker),
      task: everything.includes(id),
      workspace: everything.includes(WS),
      roleCredential: everything.includes(roleSecret(2)),
      userToken: everything.includes(h.userToken),
      hubPort: everything.includes(String(h.hub.port)),
      eventType: everything.includes('task.created'),
    }
    expect(Object.values(leaks).some(Boolean)).toBe(false)
  })

  test('命令方式：参数与登记的一致，环境变量只在白名单内（PATH 与中枢的相同），标准输入为空；标记、中枢的变量都不在', async () => {
    const dir = scratch()
    const out = join(dir, 'got.json')
    const script = join(dir, 'record.ts')
    writeFileSync(
      script,
      [
        "import { writeFileSync } from 'node:fs'",
        'const stdin = await Bun.stdin.text()',
        'const [out, ...args] = process.argv.slice(2)',
        'writeFileSync(out, JSON.stringify({ args, env: { ...process.env }, stdin, cwd: process.cwd() }))',
      ].join('\n'),
    )
    const command = [process.execPath, script, out, '--mode=a', 'two words', "it's"]
    const marker = `mk${randomBytes(6).toString('hex')}`
    const hubEnv = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: dir,
      LANG: 'C',
      RAINDOWN_HOME: '/somewhere/raindown',
      RAINDOWN_HUB_TOKEN_FILE: '/somewhere/hub.token',
      HTTPS_PROXY: 'http://127.0.0.1:9',
      http_proxy: 'http://127.0.0.1:9',
    }
    const h = await startWakeHub(
      roots,
      [{ id: 'cc', n: 4, wake: { command, pickup_minutes: 15 } }],
      { wake: { env: hubEnv, home: dir } },
    )
    cleanups.push(() => h.stop())
    await userCreate(h, 'cc', `整理 ${marker}`)
    await fileAppears(out)
    const got = JSON.parse(readFileSync(out, 'utf8')) as {
      args: string[]
      env: Record<string, string>
      stdin: string
      cwd: string
    }
    expect(got.args).toEqual(['--mode=a', 'two words', "it's"])
    const whitelist = new Set<string>(WAKE_COMMAND_ENV)
    expect(Object.keys(got.env).filter((k) => !whitelist.has(k))).toEqual([])
    expect(got.env.PATH).toBe(hubEnv.PATH)
    expect(got.stdin).toBe('')
    expect(JSON.stringify(got).includes(marker)).toBe(false)
  })
})

/** 密钥服务的注入：库文件真实存在，值由测试改；每次重新加载经 `onChange` 通知。 */
function secretsHarness() {
  let values: Result<Map<string, string>> = ok(new Map())
  const waiters: (() => void)[] = []
  return {
    set(v: Result<Map<string, string>>) {
      values = v
    },
    options: {
      load: async () => values,
      watch: true,
      debounceMs: 10,
      onChange: () => {
        for (const w of waiters.splice(0)) w()
      },
    },
    /** 改动库文件触发一次真实的重新加载，等加载完成回调。 */
    async reload(home: string) {
      const done = new Promise<void>((r) => waiters.push(r))
      const lib = join(raindownPaths(home).config, 'secrets.sops.yaml')
      writeFileSync(lib, 'sops: {}\n')
      const now = new Date()
      utimesSync(lib, now, now)
      await done
    },
  }
}

async function authHub(rx: WakeReceiver, s: ReturnType<typeof secretsHarness>, logs: string[]) {
  const aa: WakeRoleSpec = {
    id: 'aa',
    n: 2,
    wake: { url: rx.url('aa'), authorization: 'secret://bots/hook', pickup_minutes: 15 },
  }
  const h = await startWakeHub(roots, [aa], {
    secrets: s.options,
    logger: {
      info: (...a: unknown[]) => void logs.push(JSON.stringify(a)),
      warn: (...a: unknown[]) => void logs.push(JSON.stringify(a)),
    },
  })
  cleanups.push(() => h.stop())
  return { h, aa }
}

describe('地址方式的鉴权与换值', () => {
  test('换值真的生效：初值、新值、库解密不了时仍用最后一次成功的值；值不进日志', async () => {
    const rx = startReceiver()
    cleanups.push(() => rx.stop())
    const s = secretsHarness()
    // 6 个字符的随机值：短于遮蔽名单的下限，靠"不写进去"而不是遮蔽。
    const first = randomBytes(3).toString('hex')
    const second = randomBytes(3).toString('hex')
    s.set(ok(new Map([['bots/hook', first]])))
    const logs: string[] = []
    const { h } = await authHub(rx, s, logs)
    // 库文件要真实存在，加载结果才算"已初始化"。
    await s.reload(h.home)

    rx.expectAuth('aa', first)
    await userCreate(h, 'aa')
    const a1 = await rx.nth('aa', 1)

    s.set(ok(new Map([['bots/hook', second]])))
    await s.reload(h.home)
    rx.expectAuth('aa', second)
    await userCreate(h, 'aa')
    const a2 = await rx.nth('aa', 2)

    s.set({
      ok: false,
      error: { kind: 'failure', code: 'secrets_decrypt_failed', message: '解密失败' },
    })
    await s.reload(h.home)
    await userCreate(h, 'aa')
    const a3 = await rx.nth('aa', 3)

    expect([a1.authMatches, a2.authMatches, a3.authMatches]).toEqual([true, true, true])
    const logged = logs.join('\n')
    expect([logged.includes(first), logged.includes(second)]).toEqual([false, false])
  })

  test('不再用这个引用的三种做法：改成明确不带鉴权一次请求无 Authorization；改回自己来零请求；保留引用而库里没值零请求', async () => {
    for (const variant of ['no-auth', 'self', 'missing'] as const) {
      const rx = startReceiver()
      cleanups.push(() => rx.stop())
      const s = secretsHarness()
      s.set(ok(new Map([['bots/hook', randomBytes(3).toString('hex')]])))
      const { h, aa } = await authHub(rx, s, [])
      await s.reload(h.home)
      if (variant === 'no-auth') setWake(h.home, aa, { url: rx.url('aa'), pickup_minutes: 15 })
      if (variant === 'self') setWake(h.home, aa, undefined)
      if (variant === 'missing') {
        s.set(ok(new Map()))
        await s.reload(h.home)
      }
      rx.expectAuth('aa', null)
      await userCreate(h, 'aa')
      if (variant === 'no-auth') {
        const a = await rx.nth('aa', 1)
        expect([variant, a.authMatches]).toEqual([variant, true])
        continue
      }
      // 正向对照：改成不带鉴权的同一地址后本人再建一张，这是第一次请求。
      setWake(h.home, aa, { url: rx.url('aa'), pickup_minutes: 15 })
      await userCreate(h, 'aa')
      await rx.nth('aa', 1)
      expect([variant, rx.count('aa')]).toEqual([variant, 1])
    }
  })
})

describe('中枢停止时回收叫醒', () => {
  test('一条忽略 SIGTERM、并起了子进程的命令在跑，另有一条待发：停止中枢后整组进程都结束、待发的没有发出、中枢正常退出', async () => {
    const dir = scratch()
    const script = join(dir, 'stubborn.ts')
    writeFileSync(
      script,
      [
        "import { appendFileSync, writeFileSync } from 'node:fs'",
        'const dir = process.argv[2]',
        "process.on('SIGTERM', () => {})",
        "appendFileSync(dir + '/runs', 'x\\n')",
        'const child = Bun.spawn([process.execPath, "-e", "process.on(\'SIGTERM\', () => {}); setInterval(() => {}, 1000)"], { stdio: ["ignore", "ignore", "ignore"] })',
        "writeFileSync(dir + '/pids', JSON.stringify({ leader: process.pid, child: child.pid }))",
        'setInterval(() => {}, 1000)',
      ].join('\n'),
    )
    const h = await startWakeHub(roots, [
      { id: 'cc', n: 4, wake: { command: [process.execPath, script, dir], pickup_minutes: 15 } },
    ])
    let stopped = false
    cleanups.push(async () => {
      if (!stopped) await h.stop()
    })
    await userCreate(h, 'cc', '第一张')
    await fileAppears(join(dir, 'pids'))
    // 第一条还在跑：第二张的触发进了待发。
    await userCreate(h, 'cc', '第二张')
    const pids = JSON.parse(readFileSync(join(dir, 'pids'), 'utf8')) as {
      leader: number
      child: number
    }
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    }
    expect([alive(pids.leader), alive(pids.child)]).toEqual([true, true])

    await h.stop()
    stopped = true
    expect([alive(pids.leader), alive(pids.child)]).toEqual([false, false])
    // 按进程组核对：组里没有剩下的进程。
    const left = spawnSync('pgrep', ['-g', String(pids.leader)], { encoding: 'utf8' })
    expect(left.stdout.trim()).toBe('')
    // 待发的第二张没有再起命令。
    expect(readFileSync(join(dir, 'runs'), 'utf8')).toBe('x\n')
  })
})

describe('试一次叫醒与最近记录接上同一个真实发送器', () => {
  test('经真实中枢试发一次：到了接收端，账本没有新事件；之后一次自动发送也进了最近记录（只给本人、没有设置指纹）', async () => {
    const rx = startReceiver()
    cleanups.push(() => rx.stop())
    const h = await startWakeHub(roots, [{ id: 'aa', n: 2, wake: { url: rx.url('aa') } }])
    cleanups.push(() => h.stop())
    const before = (await h.events()).length
    const tried = await h.call('POST', '/v1/roles/aa/wake-test', h.userToken, {})
    expect(tried.status).toBe(200)
    expect(tried.body.data).toMatchObject({ method: 'url', result: 'ok' })
    expect(rx.count('aa')).toBe(1)
    const after = await h.events()
    expect(after.length).toBe(before)

    const id = await userCreate(h, 'aa')
    await rx.nth('aa', 2)
    let records: { trigger: string; result: string | null; triggers: { task_id: string }[] }[] = []
    for (let i = 0; i < 500; i++) {
      const shown = await h.call('GET', '/v1/roles/aa', h.userToken)
      records = shown.body.data.recent_wakes
      if (records.length === 2 && records.every((r) => r.result !== null)) break
      await new Promise((r) => setImmediate(r))
    }
    expect(records.map((r) => [r.trigger, r.result, r.triggers.map((t) => t.task_id)])).toEqual([
      ['test', 'ok', []],
      ['auto', 'ok', [id]],
    ])
    for (const r of records) {
      expect(Object.keys(r).sort()).toEqual([
        'duration_ms',
        'method',
        'more_triggers',
        'result',
        'started_at',
        'trigger',
        'triggers',
      ])
    }
    // 角色自己读不到这个本人接口。
    const asRole = await h.call('GET', '/v1/roles/aa', roleSecret(2))
    expect(asRole.status).toBe(403)
  })
})
