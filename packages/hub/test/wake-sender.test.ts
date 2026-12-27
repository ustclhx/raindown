/**
 * add-bot-access 3A.3、3A.4：每角色占位与合并、补发前重核、试发共用占位、最近记录与设置指纹（D12）。
 * 发送用测试注入的传输，每次启动都由测试控制何时结束（受控完成信号），不用固定睡眠。
 */
import { describe, expect, test } from 'bun:test'
import type { LocalCommandRun } from '@raindown/core'
import {
  type WakeConfig,
  type WakeRecentRecord,
  type WakeTrigger,
  wakeRecentRecord,
} from '@raindown/core'
import type { WakeHttpResult } from '../src/wake/http.ts'
import {
  createWakeSender,
  type WakeSender,
  type WakeSenderOptions,
  type WakeTestOutcome,
  type WakeTransport,
  wakeSettingsFingerprint,
} from '../src/wake/sender.ts'

interface Deferred<T> {
  promise: Promise<T>
  resolve: (v: T) => void
}
function deferred<T>(): Deferred<T> {
  let resolve: (v: T) => void = () => {}
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

/** 一次启动：哪个角色、用的什么设置；`finish` 让它结束。 */
interface Start {
  role: string
  target: string
  finish: (result: string) => void
}

/**
 * 受控传输：每次启动记下来，由测试调用 `finish` 结束；`started(n)` 等到第 n 次启动。
 * 同时统计每个角色的在途数与最大并发。
 */
function controlledTransport() {
  const starts: Start[] = []
  const waiters: { n: number; d: Deferred<void> }[] = []
  const active = new Map<string, number>()
  const maxActive = new Map<string, number>()
  let anyActive = 0
  let maxAny = 0
  const begin = (role: string, target: string): Promise<string> => {
    const done = deferred<string>()
    active.set(role, (active.get(role) ?? 0) + 1)
    maxActive.set(role, Math.max(maxActive.get(role) ?? 0, active.get(role) ?? 0))
    anyActive += 1
    maxAny = Math.max(maxAny, anyActive)
    starts.push({
      role,
      target,
      finish: (result) => {
        active.set(role, (active.get(role) ?? 1) - 1)
        anyActive -= 1
        done.resolve(result)
      },
    })
    for (const w of waiters) if (starts.length >= w.n) w.d.resolve()
    return done.promise
  }
  const roleOfBody = (body: string) => (JSON.parse(body) as { role: string }).role
  const transport: WakeTransport = {
    url: (req) => begin(roleOfBody(req.body), req.url.href) as Promise<WakeHttpResult>,
    command(req): LocalCommandRun {
      const role = req.command[1] ?? ''
      const done = begin(role, JSON.stringify(req.command)) as LocalCommandRun['done']
      return { done, stop: async () => {} }
    },
  }
  return {
    transport,
    starts,
    maxActive,
    get maxAny() {
      return maxAny
    },
    started(n: number): Promise<void> {
      if (starts.length >= n) return Promise.resolve()
      const d = deferred<void>()
      waiters.push({ n, d })
      return d.promise
    },
  }
}

const queued = (seq: number, task_id = `t${seq}`): WakeTrigger => ({
  kind: 'queued',
  event: 'task.created',
  seq,
  task_id,
})
const held = (seq: number, claim_id: string, task_id = `t${seq}`): WakeTrigger => ({
  kind: 'held',
  event: 'task.unblocked',
  seq,
  task_id,
  claim_id,
})

/** 每个角色一条命令：第二项是角色标识，受控传输据此区分角色。 */
const commandFor = (role: string): WakeConfig => ({
  command: ['/bin/poke', role],
  pickup_minutes: 15,
})

function make(
  t: ReturnType<typeof controlledTransport>,
  o: Partial<WakeSenderOptions> = {},
): WakeSender {
  let clock = Date.parse('2026-12-21T10:00:00.000Z')
  return createWakeSender({
    readWake: async (role) => commandFor(role),
    due: (_role, offered) => [...offered],
    secret: () => null,
    transport: t.transport,
    now: () => {
      clock += 1
      return clock
    },
    ...o,
  })
}

/** 等这个角色最新一条记录结束。 */
async function settled(s: WakeSender, role: string, count: number): Promise<WakeRecentRecord[]> {
  for (let i = 0; i < 1000; i++) {
    const list = s.recent(role)
    if (list.length >= count && list.every((r) => r.result !== null)) return list
    await Promise.resolve()
    await new Promise((r) => setImmediate(r))
  }
  throw new Error('记录没有结束')
}

const ids = (r: WakeRecentRecord | undefined) => (r?.triggers ?? []).map((x) => x.task_id).sort()

describe('同一角色同一时间只发一条（3A.3）', () => {
  test('在途窗口里的两张合并成一轮；补发中再来一组；结束边界再来一张；最大并发恒为 1', async () => {
    const t = controlledTransport()
    const s = make(t)
    s.enqueue('aa', queued(1))
    await t.started(1)
    // 第一轮在途：放入两张。
    s.enqueue('aa', queued(2))
    s.enqueue('aa', queued(3))
    expect(t.starts.length).toBe(1)
    t.starts[0]?.finish('ok')
    await t.started(2)
    expect(ids(s.recent('aa')[1])).toEqual(['t2', 't3'])
    // 补发在途：再来一组两张。
    s.enqueue('aa', queued(4))
    s.enqueue('aa', queued(5))
    // 结束边界：放行补发的同一时刻再来一张（在发送器的接续运行之前）。
    t.starts[1]?.finish('ok')
    s.enqueue('aa', queued(6))
    await t.started(3)
    t.starts[2]?.finish('ok')
    const list = await settled(s, 'aa', 3)
    expect(t.starts.length).toBe(3)
    expect(list.length).toBe(3)
    expect(list.map(ids)).toEqual([['t1'], ['t2', 't3'], ['t4', 't5', 't6']])
    expect(t.maxActive.get('aa')).toBe(1)
    // 空闲后再来一张：立即开始新一轮。
    s.enqueue('aa', queued(7))
    await t.started(4)
    t.starts[3]?.finish('ok')
    expect((await settled(s, 'aa', 4)).map(ids).at(-1)).toEqual(['t7'])
    expect(t.maxActive.get('aa')).toBe(1)
  })

  test('同一个触发重复放入只算一次；同一任务不同领取编号的持有触发是两个', async () => {
    const t = controlledTransport()
    const seen: WakeTrigger[] = []
    const s = make(t, {
      due: (_role, offered) => {
        seen.push(...offered)
        return [...offered]
      },
    })
    s.enqueue('aa', queued(1))
    await t.started(1)
    s.enqueue('aa', held(5, 'c1', 'tx'))
    s.enqueue('aa', held(5, 'c1', 'tx'))
    s.enqueue('aa', held(5, 'c2', 'tx'))
    t.starts[0]?.finish('ok')
    await t.started(2)
    t.starts[1]?.finish('ok')
    await settled(s, 'aa', 2)
    expect(seen.slice(1).map((x) => (x.kind === 'held' ? x.claim_id : ''))).toEqual(['c1', 'c2'])
  })

  test('补发前重核（重核函数注入）：全部失效记 skipped、不发；部分失效只带有效的', async () => {
    const t = controlledTransport()
    const invalid = new Set<string>()
    const s = make(t, {
      due: (_role, offered) =>
        offered.filter((t) => !invalid.has(t.kind === 'held' ? t.claim_id : `seq${t.seq}`)),
    })
    s.enqueue('aa', queued(1))
    await t.started(1)
    // 第一轮在途时这张被使用者自己领走：重核失效。
    s.enqueue('aa', queued(2))
    invalid.add('seq2')
    t.starts[0]?.finish('ok')
    let list = await settled(s, 'aa', 2)
    expect(t.starts.length).toBe(1)
    expect(list[1]?.result).toBe('skipped')
    expect(ids(list[1])).toEqual(['t2'])
    // 部分失效：放回后再领的旧领取编号失效，新的有效。
    s.enqueue('aa', queued(3))
    await t.started(2)
    s.enqueue('aa', held(4, 'old-claim', 't4'))
    s.enqueue('aa', held(5, 'new-claim', 't5'))
    invalid.add('old-claim')
    t.starts[1]?.finish('ok')
    await t.started(3)
    t.starts[2]?.finish('ok')
    list = await settled(s, 'aa', 4)
    expect(ids(list[3])).toEqual(['t5'])
  })

  test('此刻角色已没有叫醒方式（或已删除）：跳过发送，不记录', async () => {
    const t = controlledTransport()
    let wake: WakeConfig | null = commandFor('aa')
    const s = make(t, { readWake: async () => wake })
    s.enqueue('aa', queued(1))
    await t.started(1)
    s.enqueue('aa', queued(2))
    wake = null
    t.starts[0]?.finish('ok')
    await settled(s, 'aa', 1)
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r))
    expect(t.starts.length).toBe(1)
    expect(s.recent('aa').length).toBe(1)
    // 占位已释放：改回之后新的触发照常发。
    wake = commandFor('aa')
    s.enqueue('aa', queued(3))
    await t.started(2)
    t.starts[1]?.finish('ok')
    expect((await settled(s, 'aa', 2)).map(ids).at(-1)).toEqual(['t3'])
  })

  test('重核、读文件、发送抛错：只记结果码，占位照常接续', async () => {
    const t = controlledTransport()
    let throwSend = true
    const s = createWakeSender({
      readWake: async (role) => commandFor(role),
      due: (_r, offered) => {
        if (offered.some((t) => t.seq === 2)) throw new Error('due')
        return [...offered]
      },
      secret: () => null,
      transport: {
        url: t.transport.url,
        command: (req) => {
          if (throwSend) throw new Error('spawn')
          return t.transport.command(req)
        },
      },
    })
    s.enqueue('aa', queued(1))
    await settled(s, 'aa', 1)
    expect(s.recent('aa')[0]?.result).toBe('spawn_failed')
    throwSend = false
    s.enqueue('aa', queued(2))
    await settled(s, 'aa', 2)
    expect(s.recent('aa')[1]?.result).toBe('skipped')
    s.enqueue('aa', queued(3))
    await t.started(1)
    t.starts[0]?.finish('ok')
    expect((await settled(s, 'aa', 3))[2]?.result).toBe('ok')
  })

  test('不同角色互不等待：两个角色同时在途', async () => {
    const t = controlledTransport()
    const s = make(t)
    s.enqueue('aa', queued(1))
    s.enqueue('bb', queued(2))
    await t.started(2)
    expect(t.starts.map((x) => x.role).sort()).toEqual(['aa', 'bb'])
    expect(t.maxAny).toBe(2)
    t.starts[1]?.finish('ok')
    t.starts[0]?.finish('ok')
    await settled(s, 'aa', 1)
    await settled(s, 'bb', 1)
  })
})

describe('读文件失败、空闲占位（3A.3）', () => {
  test('readWake 拒绝：这一轮不发、不记录；同一角色下一次照常发出', async () => {
    const t = controlledTransport()
    let reject = true
    const s = make(t, {
      readWake: async (role) => {
        if (reject) throw new Error('read failed')
        return commandFor(role)
      },
    })
    s.enqueue('aa', queued(1))
    await waitIdle(s, 'aa')
    expect([t.starts.length, s.recent('aa').length]).toEqual([0, 0])
    expect(await s.test('aa')).toEqual({ status: 'not_configured' })
    reject = false
    s.enqueue('aa', queued(2))
    await t.started(1)
    t.starts[0]?.finish('ok')
    expect((await settled(s, 'aa', 1)).map(ids)).toEqual([['t2']])
  })

  test('试发未配置的角色若干次后占位数为 0；发送结束后占位释放而记录仍在', async () => {
    const t = controlledTransport()
    const s = make(t, {
      readWake: async (role) => (role.startsWith('no') ? null : commandFor(role)),
    })
    for (const role of ['no1', 'no2', 'no3', 'no1']) {
      expect(await s.test(role)).toEqual({ status: 'not_configured' })
    }
    expect(s.activeRoles()).toEqual([])
    s.enqueue('aa', queued(1))
    // 正向对照：在途时占着位。
    expect(s.activeRoles()).toEqual(['aa'])
    await t.started(1)
    t.starts[0]?.finish('ok')
    await settled(s, 'aa', 1)
    await waitIdle(s, 'aa')
    expect(s.activeRoles()).toEqual([])
    expect(s.recent('aa').length).toBe(1)
  })
})

describe('停止顺序（D11）', () => {
  for (const order of [
    ['command', 'url'],
    ['url', 'command'],
  ] as const) {
    test(`两种方式同时在途（先登记${order[0] === 'command' ? '命令' : '地址'}）：先取消地址、再结束命令；待发丢弃；全部结束后 stop 才完成`, async () => {
      const log: string[] = []
      const commandDone = deferred<LocalCommandRun['done'] extends Promise<infer R> ? R : never>()
      const commandStopped = deferred<void>()
      let starts = 0
      const startedBoth = deferred<void>()
      const begin = () => {
        starts++
        if (starts === 2) startedBoth.resolve()
      }
      const transport: WakeTransport = {
        url: (req) =>
          new Promise<WakeHttpResult>((resolve) => {
            begin()
            req.signal?.addEventListener('abort', () => {
              log.push('url')
              resolve('timeout')
            })
          }),
        command: () => {
          begin()
          return {
            done: commandDone.promise,
            stop: async () => {
              log.push('command')
              // 由测试决定命令组何时回收完。
              await commandStopped.promise
              commandDone.resolve('signal_SIGKILL')
            },
          }
        },
      }
      const wakes: Record<string, WakeConfig> = {
        cm: { command: ['/bin/poke'], pickup_minutes: 15 },
        ur: { url: 'http://127.0.0.1:9/hook', pickup_minutes: 15 },
      }
      const s = createWakeSender({
        readWake: async (role) => wakes[role] ?? null,
        due: (_role, offered) => [...offered],
        secret: () => null,
        transport,
      })
      for (const method of order) s.enqueue(method === 'command' ? 'cm' : 'ur', queued(1))
      await startedBoth.promise
      // 在途期间来的待发：停止时丢弃。
      s.enqueue('cm', queued(2))
      s.enqueue('ur', queued(3))
      let stopped = false
      const stopping = s.stop().then(() => {
        stopped = true
      })
      expect(log).toEqual(['url', 'command'])
      // 命令组还没回收完：stop 不完成。
      for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r))
      expect(stopped).toBe(false)
      commandStopped.resolve()
      await stopping
      expect(starts).toBe(2)
      expect(s.activeRoles()).toEqual([])
      expect([s.recent('cm').map(ids), s.recent('ur').map(ids)]).toEqual([[['t1']], [['t1']]])
    })
  }
})

/** 等这个角色的占位释放。 */
async function waitIdle(s: WakeSender, role: string): Promise<void> {
  for (let i = 0; i < 1000; i++) {
    if (!s.activeRoles().includes(role)) return
    await new Promise((r) => setImmediate(r))
  }
  throw new Error('占位没有释放')
}

describe('试发与自动发送共用占位（3A.3）', () => {
  test('试发在途时：再试发返回 busy；来了真任务，试发结束后补发一次', async () => {
    const t = controlledTransport()
    const s = make(t)
    const first = s.test('aa')
    await t.started(1)
    expect(await s.test('aa')).toEqual({ status: 'busy' })
    s.enqueue('aa', queued(1))
    expect(t.starts.length).toBe(1)
    t.starts[0]?.finish('exit_3')
    const outcome = await first
    expect(outcome.status === 'done' && [outcome.method, outcome.result]).toEqual([
      'command',
      'exit_3',
    ])
    await t.started(2)
    t.starts[1]?.finish('ok')
    const list = await settled(s, 'aa', 2)
    expect(list.map((r) => [r.trigger, ids(r)])).toEqual([
      ['test', []],
      ['auto', ['t1']],
    ])
    expect(t.maxActive.get('aa')).toBe(1)
  })

  test('自动发送在途时试发返回 busy；结束后试发照常', async () => {
    const t = controlledTransport()
    const s = make(t)
    s.enqueue('aa', queued(1))
    await t.started(1)
    expect(await s.test('aa')).toEqual({ status: 'busy' })
    t.starts[0]?.finish('ok')
    await settled(s, 'aa', 1)
    const next = s.test('aa')
    await t.started(2)
    t.starts[1]?.finish('ok')
    expect((await next).status).toBe('done')
  })

  for (const method of ['url', 'command'] as const) {
    test(`试发在途时中枢停止（${method === 'url' ? '地址' : '命令'}）：返回 stopped，记录仍按实际结果码`, async () => {
      const transport: WakeTransport = {
        url: (req) =>
          new Promise<WakeHttpResult>((resolve) => {
            req.signal?.addEventListener('abort', () => resolve('timeout'))
          }),
        command: () => {
          const done = deferred<LocalCommandRun['done'] extends Promise<infer R> ? R : never>()
          return { done: done.promise, stop: async () => done.resolve('signal_SIGTERM') }
        },
      }
      const begun = deferred<void>()
      const s = createWakeSender({
        readWake: async () =>
          method === 'url'
            ? { url: 'http://127.0.0.1:9/hook', pickup_minutes: 15 }
            : { command: ['/bin/poke'], pickup_minutes: 15 },
        due: (_role, offered) => [...offered],
        secret: () => null,
        transport: {
          url: (req) => {
            begun.resolve()
            return transport.url(req)
          },
          command: (req) => {
            begun.resolve()
            return transport.command(req)
          },
        },
      })
      const pending = s.test('aa')
      await begun.promise
      await s.stop()
      expect(await pending).toEqual({ status: 'stopped' })
      expect(s.recent('aa').map((r) => [r.trigger, r.result])).toEqual([
        ['test', method === 'url' ? 'timeout' : 'signal_SIGTERM'],
      ])
    })
  }

  test('正常的超时与命令自己退出：试发照常返回 done 和结果码，不是 stopped', async () => {
    const results: Record<string, string> = { ur: 'timeout', cm: 'exit_3' }
    const s = createWakeSender({
      readWake: async (role) =>
        role === 'ur'
          ? { url: 'http://127.0.0.1:9/hook', pickup_minutes: 15 }
          : { command: ['/bin/poke'], pickup_minutes: 15 },
      due: (_role, offered) => [...offered],
      secret: () => null,
      transport: {
        url: async () => 'timeout',
        command: () => ({
          done: Promise.resolve('exit_3') as LocalCommandRun['done'],
          stop: async () => {},
        }),
      },
    })
    for (const role of ['ur', 'cm']) {
      const got = await s.test(role)
      expect(got.status === 'done' && got.result).toBe(results[role] as string)
    }
    // 发送都已结束后再停：不影响已经拿到的结果。
    await s.stop()
    expect(s.recent('ur').map((r) => r.result)).toEqual(['timeout'])
  })

  test('没有登记叫醒方式：not_configured，不占位', async () => {
    const t = controlledTransport()
    const s = make(t, { readWake: async () => null })
    expect(await s.test('aa')).toEqual({ status: 'not_configured' })
    expect(await s.test('aa')).toEqual({ status: 'not_configured' })
    expect(t.starts.length).toBe(0)
  })
})

describe('最近记录与设置指纹（3A.4）', () => {
  test('第 21 次：只留最近 20 条，第 1 次已不在，第 2 次结果为 http_500', async () => {
    const t = controlledTransport()
    const s = make(t, {
      readWake: async () => ({ url: 'http://127.0.0.1:9/hook', pickup_minutes: 15 }),
    })
    for (let i = 1; i <= 21; i++) {
      const p = s.test('aa')
      await t.started(i)
      t.starts[i - 1]?.finish(i === 2 ? 'http_500' : 'ok')
      await p
    }
    const list = s.recent('aa')
    expect(list.length).toBe(20)
    expect(list[0]?.result).toBe('http_500')
    expect(list.slice(1).every((r) => r.result === 'ok')).toBe(true)
    expect(list.map((r) => r.started_at)).toEqual([...list.map((r) => r.started_at)].sort())
  })

  test('触发最多列 10 个，超出记数量', async () => {
    const t = controlledTransport()
    const s = make(t)
    s.enqueue('aa', queued(100))
    await t.started(1)
    for (let i = 1; i <= 13; i++) s.enqueue('aa', queued(i))
    t.starts[0]?.finish('ok')
    await t.started(2)
    t.starts[1]?.finish('ok')
    const rec = (await settled(s, 'aa', 2))[1]
    expect(rec?.triggers.length).toBe(10)
    expect(rec?.more_triggers).toBe(3)
  })

  test('返回给调用方的结构里没有设置指纹（运行时）', async () => {
    const t = controlledTransport()
    const wake: WakeConfig = {
      url: 'https://bot.example/hook',
      authorization: 'secret://bots/hook',
      pickup_minutes: 15,
    }
    const s = make(t, { readWake: async () => wake, secret: () => 'value-ok' })
    const p = s.test('aa')
    await t.started(1)
    t.starts[0]?.finish('ok')
    const outcome = await p
    s.enqueue('aa', queued(1))
    await t.started(2)
    t.starts[1]?.finish('ok')
    await settled(s, 'aa', 2)
    const fp = wakeSettingsFingerprint(wake)
    expect(fp.length).toBeGreaterThan(0)
    const returned: unknown[] = [outcome, s.recent('aa'), s.recentWithSettings('aa', wake)]
    expect(s.recentWithSettings('aa', wake).length).toBe(2)
    const text = JSON.stringify(returned)
    expect([text.includes(fp), text.includes('fingerprint')]).toEqual([false, false])
    const keys = Object.keys(wakeRecentRecord.shape).sort()
    for (const rec of [...s.recent('aa'), ...s.recentWithSettings('aa', wake)]) {
      expect(Object.keys(rec).sort()).toEqual(keys)
      expect(wakeRecentRecord.safeParse(rec).success).toBe(true)
    }
    expect(Object.keys(outcome).sort()).toEqual(['duration_ms', 'method', 'result', 'status'])
  })

  test('发送进行中改了设置：这条记录按发送开始时的设置算', async () => {
    const t = controlledTransport()
    const a: WakeConfig = { command: ['/bin/poke', 'aa', 'A'], pickup_minutes: 15 }
    const b: WakeConfig = { command: ['/bin/poke', 'aa', 'B'], pickup_minutes: 15 }
    let current = a
    const s = make(t, { readWake: async () => structuredClone(current) })
    s.enqueue('aa', queued(1))
    await t.started(1)
    current = b
    t.starts[0]?.finish('ok')
    await settled(s, 'aa', 1)
    expect(t.starts[0]?.target).toBe(JSON.stringify(a.command))
    expect([s.recentWithSettings('aa', a).length, s.recentWithSettings('aa', b).length]).toEqual([
      1, 0,
    ])
    // 下一次按新设置。
    s.enqueue('aa', queued(2))
    await t.started(2)
    t.starts[1]?.finish('ok')
    await settled(s, 'aa', 2)
    expect([s.recentWithSettings('aa', a).length, s.recentWithSettings('aa', b).length]).toEqual([
      1, 1,
    ])
  })

  test('指纹只含方式、目标与鉴权引用：区分参数边界，不含等待分钟和密钥值', () => {
    const fp = wakeSettingsFingerprint
    expect(fp({ command: ['/bin/x', 'a b'], pickup_minutes: 15 })).not.toBe(
      fp({ command: ['/bin/x', 'a', 'b'], pickup_minutes: 15 }),
    )
    expect(fp({ command: ['/bin/x'], pickup_minutes: 5 })).toBe(
      fp({ command: ['/bin/x'], pickup_minutes: 15 }),
    )
    const url = 'https://bot.example/hook'
    expect(fp({ url, pickup_minutes: 15 })).not.toBe(
      fp({ url, authorization: 'secret://bots/a', pickup_minutes: 15 }),
    )
    expect(fp({ url, authorization: 'secret://bots/a', pickup_minutes: 15 })).not.toBe(
      fp({ url, authorization: 'secret://bots/b', pickup_minutes: 15 }),
    )
    expect(fp({ url, pickup_minutes: 15 })).not.toBe(
      fp({ url: 'https://bot.example/other', pickup_minutes: 15 }),
    )
    expect(fp({ command: [url], pickup_minutes: 15 })).not.toBe(fp({ url, pickup_minutes: 15 }))
  })

  test('换了密钥值、只改等待分钟：之前的记录仍算按当前设置发出', async () => {
    const t = controlledTransport()
    let secret = 'first-value'
    const base = { url: 'https://bot.example/hook', authorization: 'secret://bots/hook' }
    const s = make(t, {
      readWake: async () => ({ ...base, pickup_minutes: 15 }),
      secret: () => secret,
    })
    const p = s.test('aa')
    await t.started(1)
    t.starts[0]?.finish('ok')
    await p
    secret = 'second-value'
    expect(s.recentWithSettings('aa', { ...base, pickup_minutes: 5 }).length).toBe(1)
  })
})

// ---------- 类型测试：返回给调用方的结构里没有指纹 ----------

/** 联合类型里任何一个成员带 `fingerprint` 都算有（不分配，避免得到 boolean）。 */
type HasFingerprint<T> = [Extract<T, { fingerprint?: unknown }>] extends [never] ? false : true
const noFingerprintInRecent: HasFingerprint<ReturnType<WakeSender['recent']>[number]> = false
const noFingerprintInSettings: HasFingerprint<
  ReturnType<WakeSender['recentWithSettings']>[number]
> = false
const noFingerprintInTest: HasFingerprint<WakeTestOutcome> = false
void [noFingerprintInRecent, noFingerprintInSettings, noFingerprintInTest]

/** 联合类型里任何一个成员带 `secret_reason` 都算有。 */
type HasSecretReason<T> = [Extract<T, { secret_reason?: unknown }>] extends [never] ? false : true
// 试发的内部返回里有（正向对照），最近记录和自动发送（enqueue 不返回结果）里没有。
const reasonInTest: HasSecretReason<WakeTestOutcome> = true
const reasonInRecent: HasSecretReason<ReturnType<WakeSender['recent']>[number]> = false
const reasonInSettings: HasSecretReason<ReturnType<WakeSender['recentWithSettings']>[number]> =
  false
const enqueueReturnsNothing: ReturnType<WakeSender['enqueue']> extends void ? true : false = true
void [reasonInTest, reasonInRecent, reasonInSettings, enqueueReturnsNothing]
function typeOnly(s: WakeSender) {
  // @ts-expect-error 最近记录里没有设置指纹
  void s.recent('aa')[0]?.fingerprint
}
void typeOnly
