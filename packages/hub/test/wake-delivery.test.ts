import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  LOCAL_COMMAND_ENV,
  ok,
  type Result,
  raindownPaths,
  VERSION,
  WAKE_TRANSPORT_HEADERS,
} from '@raindown/core'
import { stringify } from 'yaml'
import { cleanRoots, roleSecret } from './roles-fixtures.ts'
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
    // 没登记鉴权：先设期望"不带"，收到后核对确实没带（夹具会删掉这个头，不设期望就无从核对）。
    rx.expectAuth('aa', null)
    const id = await userCreate(h, 'aa', `整理 ${marker} 的周报`)
    const arrival = await rx.nth('aa', 1)

    // 正向对照：标记确实在任务目标、项目显示名、知识正文里。
    const created = (await h.events()).find((e) => e.type === 'task.created' && e.task_id === id)
    expect(JSON.stringify(created?.payload).includes(marker)).toBe(true)
    expect(
      readFileSync(join(paths.config, 'workspaces', 'demo.yaml'), 'utf8').includes(marker),
    ).toBe(true)
    expect(readFileSync(join(paths.brain, `${marker}.md`), 'utf8').includes(marker)).toBe(true)

    // 先算布尔值再断言：内容不符时失败输出里也不会出现收到的原文。
    expect(arrival.authMatches).toBe(true)
    expect(arrival.body === '{"type":"raindown.wake","version":1,"role":"aa"}').toBe(true)
    expect(arrival.headers['content-type'] === 'application/json').toBe(true)
    expect(arrival.headers['user-agent'] === `raindown/${VERSION}`).toBe(true)
    const allowed = new Set<string>(['content-type', 'user-agent', ...WAKE_TRANSPORT_HEADERS])
    expect(Object.keys(arrival.headers).every((k) => allowed.has(k))).toBe(true)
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
    const id = await userCreate(h, 'cc', `整理 ${marker}`)
    // 正向对照：标记确实在任务里。
    expect(
      (await h.events()).some(
        (e) =>
          e.task_id === id &&
          e.type === 'task.created' &&
          JSON.stringify(e.payload).includes(marker),
      ),
    ).toBe(true)
    await fileAppears(out)
    const got = JSON.parse(readFileSync(out, 'utf8')) as {
      args: string[]
      env: Record<string, string>
      stdin: string
      cwd: string
    }
    // 先算布尔值再断言：不符时失败输出里不会出现命令收到的参数、环境和输入原文。
    expect(JSON.stringify(got.args) === JSON.stringify(['--mode=a', 'two words', "it's"])).toBe(
      true,
    )
    const whitelist = new Set<string>(LOCAL_COMMAND_ENV)
    expect(Object.keys(got.env).every((k) => whitelist.has(k))).toBe(true)
    expect(got.env.PATH === hubEnv.PATH).toBe(true)
    expect(got.stdin === '').toBe(true)
    const everything = JSON.stringify(got)
    const leaks = {
      marker: everything.includes(marker),
      task: everything.includes(id),
      workspace: everything.includes(WS),
      roleCredential: everything.includes(roleSecret(4)),
      userToken: everything.includes(h.userToken),
      hubHome: everything.includes(hubEnv.RAINDOWN_HOME),
      hubTokenFile: everything.includes(hubEnv.RAINDOWN_HUB_TOKEN_FILE),
    }
    expect(Object.values(leaks).some(Boolean)).toBe(false)
  })
})

/**
 * 密钥服务的注入：库文件真实存在，值由测试改；每次重新加载经 `onChange` 通知。
 * 每次 `set` 是新的一代；`reload` 只认"读到这一代之后"的那次完成回调，并核对它报的错误码与这一代相符。
 * 文件监听可能漏掉一次改动，所以等待期间每隔一段时间再碰一次同一个文件（只是重新触发同一次改动）。
 */
function secretsHarness() {
  let values: Result<Map<string, string>> = ok(new Map())
  let generation = 0
  let loaded = -1
  let waiter: ((error: string | null) => void) | undefined
  return {
    set(v: Result<Map<string, string>>) {
      generation++
      values = v
    },
    options: {
      load: async () => {
        loaded = generation
        return values
      },
      watch: true,
      debounceMs: 10,
      onChange: ({ error }: { error: string | null }) => {
        if (loaded === generation) waiter?.(error)
      },
    },
    /** 改动库文件触发真实的重新加载，等到加载了当前这一代的那次完成回调。 */
    async reload(home: string) {
      const lib = join(raindownPaths(home).config, 'secrets.sops.yaml')
      const done = new Promise<string | null>((resolve) => {
        waiter = resolve
      })
      const touch = () => writeFileSync(lib, 'sops: {}\n')
      touch()
      const pulse = setInterval(touch, 150)
      try {
        const error = await done
        expect(error === (values.ok ? null : values.error.code)).toBe(true)
      } finally {
        clearInterval(pulse)
        waiter = undefined
      }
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

  test('不再用这个引用：改成明确不带鉴权，一次请求，没有 Authorization', async () => {
    const rx = startReceiver()
    cleanups.push(() => rx.stop())
    const s = secretsHarness()
    s.set(ok(new Map([['bots/hook', randomBytes(3).toString('hex')]])))
    const { h, aa } = await authHub(rx, s, [])
    await s.reload(h.home)
    setWake(h.home, aa, { url: rx.url('aa'), pickup_minutes: 15 })
    rx.expectAuth('aa', null)
    const id = await userCreate(h, 'aa')
    expect(await finished(h, id)).toBe('ok')
    expect(rx.count('aa')).toBe(1)
    expect(rx.arrivals('aa')[0]?.authMatches).toBe(true)
  })

  test('不再用这个引用：改回自己来，建单没有计划、零请求；恢复成不带鉴权的地址后照常收到', async () => {
    const rx = startReceiver()
    cleanups.push(() => rx.stop())
    const s = secretsHarness()
    s.set(ok(new Map([['bots/hook', randomBytes(3).toString('hex')]])))
    const { h, aa } = await authHub(rx, s, [])
    await s.reload(h.home)
    setWake(h.home, aa, undefined)
    const id = await userCreate(h, 'aa')
    const created = (await h.events()).find((e) => e.type === 'task.created' && e.task_id === id)
    expect(created?.payload.wake_plan).toBeUndefined()
    // 正向对照：恢复成不带鉴权的同一地址后本人再建一张，等它有了结果，这是第一次请求。
    setWake(h.home, aa, { url: rx.url('aa'), pickup_minutes: 15 })
    rx.expectAuth('aa', null)
    const control = await userCreate(h, 'aa')
    expect(await finished(h, control)).toBe('ok')
    expect(rx.count('aa')).toBe(1)
    expect(rx.arrivals('aa')[0]?.authMatches).toBe(true)
  })

  test('保留引用而库里没值：这一轮结果是 secret_missing、零请求；补上值后同一中枢再建单，带新值送达', async () => {
    const rx = startReceiver()
    cleanups.push(() => rx.stop())
    const s = secretsHarness()
    s.set(ok(new Map([['bots/hook', randomBytes(3).toString('hex')]])))
    const { h } = await authHub(rx, s, [])
    await s.reload(h.home)
    s.set(ok(new Map()))
    await s.reload(h.home)
    const id = await userCreate(h, 'aa')
    expect(await finished(h, id)).toBe('secret_missing')
    expect(rx.count('aa')).toBe(0)
    // 引用不动，库里补上值：下一张带这个新值送达。
    const fresh = randomBytes(3).toString('hex')
    s.set(ok(new Map([['bots/hook', fresh]])))
    await s.reload(h.home)
    rx.expectAuth('aa', fresh)
    const next = await userCreate(h, 'aa')
    expect(await finished(h, next)).toBe('ok')
    expect(rx.count('aa')).toBe(1)
    expect(rx.arrivals('aa')[0]?.authMatches).toBe(true)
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
    // pgrep 退出码 1 表示"一个都没找到"；执行出错（2、3）不能算没有残留。
    expect(left.status).toBe(1)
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
    expect(tried.body.data.method === 'url' && tried.body.data.result === 'ok').toBe(true)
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
    // 先算布尔值再断言：不符时失败输出里不会出现记录原文。
    const shape = JSON.stringify(
      records.map((r) => [r.trigger, r.result, r.triggers.map((t) => t.task_id)]),
    )
    expect(
      shape ===
        JSON.stringify([
          ['test', 'ok', []],
          ['auto', 'ok', [id]],
        ]),
    ).toBe(true)
    const keys = JSON.stringify([
      'duration_ms',
      'method',
      'more_triggers',
      'result',
      'started_at',
      'trigger',
      'triggers',
    ])
    expect(records.every((r) => JSON.stringify(Object.keys(r).sort()) === keys)).toBe(true)
    // 角色自己读不到这个本人接口。
    const asRole = await h.call('GET', '/v1/roles/aa', roleSecret(2))
    expect(asRole.status).toBe(403)
  })
})

describe('试一次叫醒与发送结果不影响任务（经真实中枢）', () => {
  test('试发的命令往标准错误写标记并以 3 退出：返回 exit_3，响应里没有标记', async () => {
    const dir = scratch()
    const marker = `mk${randomBytes(6).toString('hex')}`
    const markFile = join(dir, 'mark')
    writeFileSync(markFile, marker)
    const script = join(dir, 'loud.ts')
    writeFileSync(
      script,
      [
        "import { readFileSync } from 'node:fs'",
        'const mark = readFileSync(process.argv[2], "utf8")',
        'process.stdout.write(mark + "\\n")',
        'process.stderr.write(mark + "\\n")',
        'process.exit(3)',
      ].join('\n'),
    )
    const h = await startWakeHub(roots, [
      { id: 'cc', n: 4, wake: { command: [process.execPath, script, markFile] } },
    ])
    cleanups.push(() => h.stop())
    const tried = await h.call('POST', '/v1/roles/cc/wake-test', h.userToken, {})
    expect(tried.status).toBe(200)
    expect(tried.body.data.method === 'command' && tried.body.data.result === 'exit_3').toBe(true)
    expect(JSON.stringify(tried.body).includes(marker)).toBe(false)
  })

  test('试发在途时建两张任务、再试发一次：第二次试发 409 wake_busy；试发结束后两张合并成一轮补发', async () => {
    const rx = startReceiver()
    cleanups.push(() => rx.stop())
    const h = await startWakeHub(roots, [{ id: 'aa', n: 2, wake: { url: rx.url('aa') } }])
    cleanups.push(() => h.stop())
    const release = rx.hold('aa')
    const first = h.call('POST', '/v1/roles/aa/wake-test', h.userToken, {})
    await rx.nth('aa', 1)
    const one = await userCreate(h, 'aa', '第一张')
    const two = await userCreate(h, 'aa', '第二张')
    const again = await h.call('POST', '/v1/roles/aa/wake-test', h.userToken, {})
    expect([again.status, again.body.error?.code]).toEqual([409, 'wake_busy'])
    release()
    expect((await first).status).toBe(200)
    expect(await finished(h, one)).toBe('ok')
    expect(await finished(h, two)).toBe('ok')
    const shown = await h.call('GET', '/v1/roles/aa', h.userToken)
    const auto = shown.body.data.recent_wakes.filter(
      (r: { trigger: string }) => r.trigger === 'auto',
    )
    expect(
      auto.map((r: { triggers: { task_id: string }[] }) => r.triggers.map((t) => t.task_id).sort()),
    ).toEqual([[one, two].sort()])
    expect(rx.count('aa')).toBe(2)
  })

  test('地址一直回 500：角色照常领取，任务事件与回 200 的一组去掉编号和时间后相同', async () => {
    // 去掉各种编号、时间、任务号与各自知识库的提交号，只比较事件类型、写入者与载荷的其余内容。
    const strip = (v: unknown, id: string): unknown => {
      if (Array.isArray(v)) return v.map((x) => strip(x, id))
      if (v && typeof v === 'object') {
        return Object.fromEntries(
          Object.entries(v)
            .filter(
              ([k]) => k !== 'id' && k !== 'commit' && !k.endsWith('_id') && !k.endsWith('_at'),
            )
            .map(([k, x]) => [k, strip(x, id)]),
        )
      }
      return v === id ? '<task>' : v
    }
    const group = async (status: number) => {
      const rx = startReceiver()
      cleanups.push(() => rx.stop())
      rx.respond('aa', status)
      const h = await startWakeHub(roots, [{ id: 'aa', n: 2, wake: { url: rx.url('aa') } }])
      cleanups.push(() => h.stop())
      const id = await userCreate(h, 'aa')
      const result = await finished(h, id)
      const claimed = await h.call('POST', `/v1/tasks/${id}/claim`, roleSecret(2), {})
      expect(claimed.status).toBe(200)
      const events = (await h.events())
        .filter((e) => e.task_id === id)
        .map((e) => ({ type: e.type, actor: e.actor, payload: strip(e.payload, id) }))
      return { result, events }
    }
    const failing = await group(500)
    const fine = await group(200)
    expect([failing.result, fine.result]).toEqual(['http_500', 'ok'])
    expect(failing.events.map((e) => e.type)).toEqual(['task.created', 'task.claimed'])
    expect(JSON.stringify(failing.events) === JSON.stringify(fine.events)).toBe(true)
  })
})
