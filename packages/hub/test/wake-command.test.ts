/**
 * add-bot-access 3A.2：叫醒的命令方式（D11，role-wake"命令方式的保护""通知里只有有活和角色标识 /
 * 命令收到的东西"）。真实起进程；超时与宽限用注入的时长，不真等 30 秒。每个用例结束都按进程组核对
 * 没有残留进程。
 */
import { afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LOCAL_COMMAND_ENV, type LocalCommandRequest, runLocalCommand } from '@raindown/core'
import { createWakeSender, defaultWakeTransport } from '../src/wake/sender.ts'

// `bun test` 里进程一开始就起的第一个命令，偶尔收不到它结束的通知（约百分之一）；先让事件循环转一圈就不会。
beforeAll(() => Bun.sleep(20))
const roots: string[] = []
/** 用例里记下的进程组与进程，结束时核对、兜底清理。 */
const groups: number[] = []
const pids: number[] = []

const alive = (target: number): boolean => {
  try {
    process.kill(target, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

async function waitFor(cond: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('等待超时')
    await new Promise((r) => setTimeout(r, 5))
  }
}

afterEach(() => {
  const leftover = [...groups.map((g) => -g), ...pids].filter(alive)
  for (const t of leftover) {
    try {
      process.kill(t, 'SIGKILL')
    } catch {}
  }
  groups.length = 0
  pids.length = 0
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
  expect(leftover).toEqual([])
})

function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'raindown-wake-cmd-'))
  roots.push(dir)
  return dir
}

function script(dir: string, name: string, body: string): string {
  const path = join(dir, name)
  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
  return path
}

const readNumber = (path: string) => Number(readFileSync(path, 'utf8').trim())

function req(command: string[], home: string, o: Partial<LocalCommandRequest> = {}) {
  return {
    command,
    home,
    env: process.env,
    timeoutMs: 20_000,
    killGraceMs: 300,
    ...o,
  }
}

const capture = join(import.meta.dir, 'fixtures', 'wake-command-capture.ts')

describe('命令收到的东西', () => {
  test('参数原样（空格、引号、控制字符、外壳元字符）、白名单环境、主目录、空标准输入', async () => {
    const home = tmp()
    const out = join(home, 'capture.json')
    const marker = `m${randomBytes(8).toString('hex')}`
    const args = [
      '--mode=a',
      'two words',
      "it's",
      'say "hi"',
      '\x01\x02ctl\tTab',
      '$HOME',
      '*',
      '; echo pwned',
      '\\"\\',
      'a b',
    ]
    const env = {
      ...process.env,
      RAINDOWN_HOME: `/tmp/${marker}`,
      RAINDOWN_HUB_TOKEN_FILE: `/tmp/${marker}`,
      HTTP_PROXY: `http://127.0.0.1:1/${marker}`,
      HTTPS_PROXY: `http://127.0.0.1:1/${marker}`,
      ALL_PROXY: `http://127.0.0.1:1/${marker}`,
      LANG: 'en_US.UTF-8',
      TMPDIR: process.env.TMPDIR ?? '/tmp',
    }
    const run = runLocalCommand(req([process.execPath, capture, out, ...args], home, { env }))
    expect(await run.done).toBe('ok')
    const got = JSON.parse(readFileSync(out, 'utf8')) as {
      args: string[]
      env: Record<string, string>
      stdin: string
      cwd: string
    }
    expect(got.args).toEqual(args)
    expect(got.stdin).toBe('')
    expect(got.cwd).toBe(realpathSync(home))
    const allowed = new Set<string>(LOCAL_COMMAND_ENV)
    const names = Object.keys(got.env)
    expect(names.length).toBeGreaterThan(0)
    expect(names.filter((n) => !allowed.has(n))).toEqual([])
    expect(got.env.PATH).toBe(process.env.PATH)
    expect(got.env.LANG).toBe('en_US.UTF-8')
    for (const name of ['RAINDOWN_HOME', 'RAINDOWN_HUB_TOKEN_FILE', 'HTTP_PROXY', 'ALL_PROXY']) {
      expect({ name, present: name in got.env }).toEqual({ name, present: false })
    }
    expect(readFileSync(out, 'utf8').includes(marker)).toBe(false)
  })

  test('白名单变量只在中枢环境里有时才传', async () => {
    const home = tmp()
    const out = join(home, 'capture.json')
    const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home }
    const run = runLocalCommand(req([process.execPath, capture, out], home, { env }))
    expect(await run.done).toBe('ok')
    const got = JSON.parse(readFileSync(out, 'utf8')) as { env: Record<string, string> }
    expect(Object.keys(got.env).sort()).toEqual(['HOME', 'PATH'])
  })
})

describe('结果码', () => {
  test('正常非零退出 exit_3；信号结束 signal_SIGTERM；起不来 spawn_failed；大量输出照常成功', async () => {
    const dir = tmp()
    const exit3 = script(dir, 'exit3.sh', 'echo marker >&2\nexit 3')
    const killed = script(dir, 'killed.sh', 'kill -TERM $$\nsleep 5')
    const loud = script(
      dir,
      'loud.sh',
      'head -c 8000000 /dev/zero\nhead -c 8000000 /dev/zero >&2\nexit 0',
    )
    expect(await runLocalCommand(req([exit3], dir)).done).toBe('exit_3')
    expect(await runLocalCommand(req([killed], dir)).done).toBe('signal_SIGTERM')
    expect(await runLocalCommand(req([join(dir, 'missing')], dir)).done).toBe('spawn_failed')
    expect(await runLocalCommand(req(['/bin/sh', '-c', 'exit 0'], join(dir, 'nope'))).done).toBe(
      'spawn_failed',
    )
    expect(await runLocalCommand(req([loud], dir)).done).toBe('ok')
  })
})

/**
 * 由测试决定何时触发的超时：`fire()` 才触发，不靠真实时长。卡住的用例在组长和子进程都就绪后才触发，
 * 所以测的是超时之后的回收，不是启动速度；不该超时的用例从不触发，证明结束不是靠超时。
 */
function manualTimeout() {
  let pending: (() => void) | null = null
  let fired = false
  return {
    startTimeout: (fire: () => void) => {
      pending = fire
      return () => {
        pending = null
      }
    },
    fire() {
      fired = true
      pending?.()
    },
    get fired() {
      return fired
    },
  }
}

/** 等脚本写出组长与子进程编号（条件等待，不用固定时长）。 */
async function ready(dir: string): Promise<{ leader: number; child: number }> {
  const has = (name: string) =>
    existsSync(join(dir, name)) && readFileSync(join(dir, name), 'utf8').trim() !== ''
  await waitFor(() => has('leader') && has('child'), 10_000)
  const leader = readNumber(join(dir, 'leader'))
  const child = readNumber(join(dir, 'child'))
  groups.push(leader)
  pids.push(child)
  return { leader, child }
}

const stuckScript = (dir: string, name: string) =>
  script(
    dir,
    name,
    `trap '' TERM\necho $$ > "${dir}/leader"\nsleep 60 &\necho $! > "${dir}/child"\nwait`,
  )

describe('进程组与超时', () => {
  test('命令卡住：组长与它起的子进程都忽略 SIGTERM，超时后整组被结束，记 timeout', async () => {
    const dir = tmp()
    const timer = manualTimeout()
    const run = runLocalCommand(
      req([stuckScript(dir, 'stuck.sh')], dir, {
        killGraceMs: 300,
        startTimeout: timer.startTimeout,
      }),
    )
    const { leader, child } = await ready(dir)
    expect([alive(-leader), alive(child)]).toEqual([true, true])
    // 都就绪之后才让超时到点。
    const fired = performance.now()
    timer.fire()
    expect(await run.done).toBe('timeout')
    // 宽限期内忽略了 TERM，靠 KILL 才结束：从超时到结束不短于宽限。
    expect(performance.now() - fired).toBeGreaterThanOrEqual(300)
    expect([alive(-leader), alive(child)]).toEqual([false, false])
  }, 20_000)

  test('组长先退出（子进程关闭了继承的输出）：记成功，组内剩余子进程被结束', async () => {
    const dir = tmp()
    const timer = manualTimeout()
    const sh = script(
      dir,
      'detach.sh',
      `echo $$ > "${dir}/leader"\nsleep 60 >/dev/null 2>&1 &\necho $! > "${dir}/child"\nexit 0`,
    )
    const run = runLocalCommand(req([sh], dir, { startTimeout: timer.startTimeout }))
    expect(await run.done).toBe('ok')
    const { leader, child } = await ready(dir)
    expect(timer.fired).toBe(false)
    expect([alive(-leader), alive(child)]).toEqual([false, false])
  }, 20_000)

  test('组长退出但子进程还握着输出管道：不等管道关闭、也不靠超时，整组结束并回收', async () => {
    const dir = tmp()
    const timer = manualTimeout()
    const sh = script(
      dir,
      'holder.sh',
      `echo $$ > "${dir}/leader"\nsleep 60 &\necho $! > "${dir}/child"\nexit 0`,
    )
    // 超时从不触发：如果等管道关闭，done 永远不会完成，用例在期限内失败。
    const run = runLocalCommand(req([sh], dir, { startTimeout: timer.startTimeout }))
    expect(await run.done).toBe('ok')
    const { leader, child } = await ready(dir)
    expect(timer.fired).toBe(false)
    expect([alive(-leader), alive(child)]).toEqual([false, false])
  }, 20_000)

  test('组长退出、管道被组外进程握着：组长退出与管道关闭分开识别，照样结束', async () => {
    const dir = tmp()
    const timer = manualTimeout()
    // perl 子进程换到自己的进程组（不在叫醒命令的组里），继续握着标准输出。
    const sh = script(
      dir,
      'outside.sh',
      `echo $$ > "${dir}/leader"\n/usr/bin/perl -e 'setpgrp(0,0); open(F, ">", "${dir}/outside"); print F $$; close F; sleep 60' &\nwhile [ ! -s "${dir}/outside" ]; do sleep 0.01; done\nexit 0`,
    )
    const run = runLocalCommand(req([sh], dir, { startTimeout: timer.startTimeout }))
    expect(await run.done).toBe('ok')
    expect(timer.fired).toBe(false)
    const leader = readNumber(join(dir, 'leader'))
    const outside = readNumber(join(dir, 'outside'))
    groups.push(leader)
    // 组外的进程不归叫醒管，管道仍被它握着，但发送已经结束；测试自己清理它。
    expect([alive(-leader), alive(outside)]).toEqual([false, true])
    process.kill(outside, 'SIGKILL')
    await waitFor(() => !alive(outside))
  }, 20_000)

  test('stop()：忽略 SIGTERM 的在途命令整组 TERM，宽限后 KILL 并核实', async () => {
    const dir = tmp()
    const timer = manualTimeout()
    const run = runLocalCommand(
      req([stuckScript(dir, 'stop.sh')], dir, {
        killGraceMs: 200,
        startTimeout: timer.startTimeout,
      }),
    )
    const { leader, child } = await ready(dir)
    const started = performance.now()
    await run.stop()
    expect(performance.now() - started).toBeGreaterThanOrEqual(200)
    expect(timer.fired).toBe(false)
    expect([alive(-leader), alive(child)]).toEqual([false, false])
    expect(await run.done).toBe('signal_SIGKILL')
  }, 20_000)

  test('宽限期内系统时钟回拨：停止用时不变（宽限按单调时钟算）', async () => {
    const dir = tmp()
    const timer = manualTimeout()
    const run = runLocalCommand(
      req([stuckScript(dir, 'clock.sh')], dir, {
        killGraceMs: 200,
        startTimeout: timer.startTimeout,
      }),
    )
    const { leader, child } = await ready(dir)
    const realNow = Date.now
    const started = performance.now()
    try {
      const stopping = run.stop()
      // stop 已经开始计算宽限之后，把日历时钟往回拨 2 秒。
      Date.now = () => realNow() - 2000
      await stopping
    } finally {
      Date.now = realNow
    }
    const elapsed = performance.now() - started
    // 按日历时钟算宽限会多等约 2 秒。
    expect([elapsed >= 200, elapsed < 1500]).toEqual([true, true])
    expect([alive(-leader), alive(child)]).toEqual([false, false])
  }, 20_000)
})

describe('发送器的 stop() 回收顺序（D11）', () => {
  test('在途命令被整组结束；待发被丢弃，停止后不再补发、不再接受新的触发', async () => {
    const dir = tmp()
    let starts = 0
    const sender = createWakeSender({
      readWake: async () => ({ command: [stuckScript(dir, 'slow.sh')], pickup_minutes: 15 }),
      due: (_role, offered) => [...offered],
      secret: () => null,
      home: dir,
      commandTimeoutMs: 60_000,
      killGraceMs: 200,
      transport: {
        url: defaultWakeTransport.url,
        command: (r) => {
          starts++
          return defaultWakeTransport.command(r)
        },
      },
    })
    const t = (seq: number) => ({
      kind: 'queued' as const,
      event: 'task.created' as const,
      seq,
      task_id: `t${seq}`,
    })
    sender.enqueue('aa', t(1))
    const { leader, child } = await ready(dir)
    sender.enqueue('aa', t(2))
    expect(starts).toBe(1)
    await sender.stop()
    expect([alive(-leader), alive(child)]).toEqual([false, false])
    // 补发若会发生，必在 stop 完成之前同步开始；stop 已完成，所以计数就是最终值。
    sender.enqueue('aa', t(3))
    expect(await sender.test('aa')).toEqual({ status: 'stopped' })
    expect(starts).toBe(1)
    expect(sender.recent('aa').length).toBe(1)
    expect(sender.activeRoles()).toEqual([])
  }, 20_000)

  // 上面的卡住用例都注入手动计时、自己触发回调；这一例守住生产默认计时器真的会到点，
  // 以及发送器交给传输的默认期限是 30 秒、宽限 2 秒（第 3A 节第二轮复核）。
  test('发送器默认超时为 30 秒、宽限 2 秒，默认计时器能触发', async () => {
    const home = tmp()
    let limits: number[] = []
    const sender = createWakeSender({
      home,
      readWake: async () => ({ command: ['/bin/sleep', '3'], pickup_minutes: 15 }),
      due: (_role, offered) => [...offered],
      secret: () => null,
      transport: {
        ...defaultWakeTransport,
        command(r) {
          limits = [r.timeoutMs, r.killGraceMs]
          return runLocalCommand({ ...r, timeoutMs: 100 })
        },
      },
    })
    const out = await sender.test('aa')
    expect(limits).toEqual([30_000, 2_000])
    expect(out.status === 'done' && out.result === 'timeout').toBe(true)
  }, 10_000)
})
