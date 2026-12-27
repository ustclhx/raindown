/**
 * add-bot-access 3A.1：发送器的地址方式（D9、D10）。直接调用发送器，接收端是真实的本机服务。
 * 覆盖：只解析一次（非规范写法规范成回环后被接受、发送用同一个地址对象）、回环判断、鉴权值取不到 /
 * 为空 / 不合法都记 `secret_missing` 且不发、跳转不跟随、拿到状态码即结束、超时、连不上、不重试、
 * 记录里只有结果码。超时用注入的时长，不真等 10 秒。鉴权值与响应标记只比较布尔值。
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { type AddressInfo, createServer } from 'node:net'
import { join } from 'node:path'
import {
  VERSION,
  type WakeConfig,
  type WakeTrigger,
  wakeRecentRecord,
  wakeTestHint,
} from '@raindown/core'
import {
  createWakeSender,
  type WakeSenderOptions,
  wakeSettingsFingerprint,
} from '../src/wake/sender.ts'
import { headerValues, startReceiver, type TestServer } from './wake-test-servers.ts'

const opened: TestServer[] = []
afterEach(async () => {
  await Promise.all(opened.splice(0).map((s) => s.close()))
})

async function receiver(...args: Parameters<typeof startReceiver>) {
  const r = await startReceiver(...args)
  opened.push(r)
  return r
}

function sender(wake: () => WakeConfig | null, o: Partial<WakeSenderOptions> = {}) {
  return createWakeSender({
    readWake: async () => wake(),
    due: (_role, offered) => [...offered],
    secret: () => null,
    httpTimeoutMs: 2000,
    ...o,
  })
}

const queued = (seq: number, task_id = `t${seq}`): WakeTrigger => ({
  kind: 'queued',
  event: 'task.created',
  seq,
  task_id,
})

async function testResult(s: ReturnType<typeof sender>, role = 'aa'): Promise<string> {
  const out = await s.test(role)
  return out.status === 'done' ? out.result : out.status
}

describe('只解析一次与回环判断', () => {
  test('规范化结果和目的地址：0x7f.1、2130706433、尾点写法规范成 127.0.0.1 后带鉴权发出，接收端看到的目的地址是 127.0.0.1', async () => {
    const r = await receiver()
    const secret = `s${randomBytes(6).toString('hex')}`
    for (const host of ['0x7f.1', '2130706433', '127.0.0.1.', '127.0.0.1']) {
      const s = sender(
        () => ({
          url: `http://${host}:${r.port}/hook`,
          authorization: 'secret://bots/hook',
          pickup_minutes: 15,
        }),
        { secret: () => secret },
      )
      expect({ host, result: await testResult(s) }).toEqual({ host, result: 'ok' })
    }
    expect(r.received.length).toBe(4)
    for (const got of r.received) {
      const hosts = headerValues(got, 'host')
      expect(hosts.length === 1 && hosts[0] === `127.0.0.1:${r.port}`).toBe(true)
      expect(headerValues(got, 'authorization')[0] === `Bearer ${secret}`).toBe(true)
    }
  })

  test('IPv6 方括号回环 [::1] 带鉴权发出', async () => {
    const r = await receiver(undefined, '::1')
    const s = sender(
      () => ({ url: r.url('/hook'), authorization: 'secret://bots/hook', pickup_minutes: 15 }),
      { secret: () => 'value-ok' },
    )
    expect(await testResult(s)).toBe('ok')
    expect(r.received.length).toBe(1)
  })

  test('大小写与尾点的 localhost 不算回环：带鉴权时不发；去掉鉴权正常发（正向对照）', async () => {
    const r = await receiver()
    for (const host of ['localhost', 'LOCALHOST.', 'LocalHost']) {
      const s = sender(
        () => ({
          url: `http://${host}:${r.port}/hook`,
          authorization: 'secret://bots/hook',
          pickup_minutes: 15,
        }),
        { secret: () => 'value-ok' },
      )
      expect({ host, result: await testResult(s) }).toEqual({ host, result: 'secret_missing' })
    }
    expect(r.received.length).toBe(0)
    const plain = sender(() => ({ url: `http://LOCALHOST.:${r.port}/hook`, pickup_minutes: 15 }))
    expect(await testResult(plain)).toBe('ok')
    expect(r.received.length).toBe(1)
  })

  test('端口不影响回环判断：同一回环主机换不同端口都按回环处理', async () => {
    const a = await receiver()
    const b = await receiver()
    for (const r of [a, b]) {
      const s = sender(
        () => ({
          url: `http://127.0.0.1:${r.port}/hook`,
          authorization: 'secret://bots/hook',
          pickup_minutes: 15,
        }),
        { secret: () => 'value-ok' },
      )
      expect(await testResult(s)).toBe('ok')
    }
    expect([a.received.length, b.received.length]).toEqual([1, 1])
  })
})

describe('鉴权值（D10）', () => {
  test('取不到、空值、空白、含换行或非 ASCII、取值抛错都记 secret_missing 且不发；之后正常值照常发出', async () => {
    const r = await receiver()
    const url = r.url('/hook')
    // 每一项：取值函数与试一次叫醒内部返回的原因（缺失 / 格式不合法）。
    const bad: [() => string | null | undefined, 'missing' | 'invalid'][] = [
      [() => undefined, 'missing'],
      [() => null, 'missing'],
      [() => '', 'missing'],
      [
        () => {
          throw new Error('boom')
        },
        'missing',
      ],
      [() => '   ', 'invalid'],
      [() => 'abc\r\nX-Evil: 1', 'invalid'],
      [() => 'abc\ndef', 'invalid'],
      [() => ' lead', 'invalid'],
      [() => 'tail ', 'invalid'],
      [() => '值', 'invalid'],
    ]
    let current: () => string | null | undefined = () => undefined
    const s = sender(() => ({ url, authorization: 'secret://bots/hook', pickup_minutes: 15 }), {
      secret: () => current(),
    })
    for (const [i, [value, reason]] of bad.entries()) {
      current = value
      const out = await s.test('aa')
      const got =
        out.status === 'done' ? { result: out.result, reason: out.secret_reason } : out.status
      expect({ i, got }).toEqual({ i, got: { result: 'secret_missing', reason } })
    }
    expect(r.received.length).toBe(0)
    current = () => 'good-value'
    expect(await testResult(s)).toBe('ok')
    expect(r.received.length).toBe(1)
    expect(s.recent('aa').map((x) => x.result)).toEqual([...bad.map(() => 'secret_missing'), 'ok'])
    // 原因只在试发的内部返回里：最近记录里没有，正常结果也不带。
    const records = JSON.stringify(s.recent('aa'))
    expect([records.includes('secret_reason'), records.includes('invalid')]).toEqual([false, false])
    const fine = await s.test('aa')
    expect(fine.status === 'done' && 'secret_reason' in fine).toBe(false)
    // 自动发送走同一条路径，结果只进最近记录，同样没有原因。
    current = () => '   '
    s.enqueue('aa', queued(1))
    await waitFor(
      () => s.recent('aa').at(-1)?.trigger === 'auto' && s.recent('aa').at(-1)?.result !== null,
    )
    const auto = s.recent('aa').at(-1)
    expect([auto?.result, auto !== undefined && 'secret_reason' in auto]).toEqual([
      'secret_missing',
      false,
    ])
    expect(r.received.length).toBe(2)
  })

  test('整条网址取自密钥库：值不能用时都不发，返回与提示分得清是网址还是鉴权密钥，都不带值', async () => {
    let sent = 0
    let store: Record<string, string | null> = {}
    const s = sender(
      () => ({
        url: 'secret://bots/demo',
        authorization: 'secret://bots/hook',
        pickup_minutes: 15,
      }),
      {
        secret: (path) => store[path],
        transport: {
          url: async () => {
            sent++
            return 'ok'
          },
          command: () => {
            throw new Error('不该运行命令')
          },
        },
      },
    )
    const token = `tk${randomBytes(6).toString('hex')}`
    const good = `https://bot.example/hook/${token}`
    const bad: [string | null, string | null, 'url' | 'authorization', 'missing' | 'invalid'][] = [
      [null, 'k', 'url', 'missing'],
      ['', 'k', 'url', 'missing'],
      [token, 'k', 'url', 'invalid'],
      [`http://bot.example/${token}`, 'k', 'url', 'invalid'],
      [`http://localhost:9/${token}`, 'k', 'url', 'invalid'],
      [`ftp://bot.example/${token}`, 'k', 'url', 'invalid'],
      [`https://u:${token}@bot.example/`, 'k', 'url', 'invalid'],
      [`${good}#x`, 'k', 'url', 'invalid'],
      [`${good}${'a'.repeat(2048)}`, 'k', 'url', 'invalid'],
      [good, null, 'authorization', 'missing'],
      [good, `${token}\nx`, 'authorization', 'invalid'],
    ]
    for (const [i, [url, auth, ref, reason]] of bad.entries()) {
      store = { 'bots/demo': url, 'bots/hook': auth }
      const out = await s.test('aa')
      if (out.status !== 'done') throw new Error(out.status)
      const hint = wakeTestHint(out.method, out.result, out)
      expect({
        i,
        result: out.result,
        ref: out.secret_ref,
        reason: out.secret_reason,
        说的是网址: hint.includes('网址'),
        说的是鉴权: hint.includes('鉴权'),
        带出了值: JSON.stringify([out, hint, s.recent('aa')]).includes(token),
      }).toEqual({
        i,
        result: 'secret_missing',
        ref,
        reason,
        说的是网址: ref === 'url',
        说的是鉴权: ref === 'authorization',
        带出了值: false,
      })
    }
    expect(sent).toBe(0)
    // 正向对照：两个值都合格就发；像密钥的网址不被当成疑似密钥拒绝。
    store = { 'bots/demo': `${good}?t=gh${'p'}_${'A1b2C3'.repeat(6)}`, 'bots/hook': 'k' }
    expect(await testResult(s)).toBe('ok')
    expect(sent).toBe(1)
  })

  test('不带鉴权的地址：请求里没有 Authorization', async () => {
    const r = await receiver()
    const s = sender(() => ({ url: r.url('/hook'), pickup_minutes: 15 }))
    expect(await testResult(s)).toBe('ok')
    expect(r.received.length).toBe(1)
    expect(r.received[0] ? headerValues(r.received[0], 'authorization').length : -1).toBe(0)
  })

  test('鉴权值不进最近记录、试一次叫醒的返回（6 个字符的值，只比较布尔值）', async () => {
    const r = await receiver()
    const secret = randomBytes(3).toString('hex')
    const s = sender(
      () => ({ url: r.url('/hook'), authorization: 'secret://bots/hook', pickup_minutes: 15 }),
      { secret: () => secret },
    )
    const outcome = await s.test('aa')
    s.enqueue('aa', queued(1))
    await waitFor(() => s.recent('aa').length === 2 && s.recent('aa')[1]?.result !== null)
    const got = r.received.map((x) => headerValues(x, 'authorization')[0] === `Bearer ${secret}`)
    expect(got).toEqual([true, true])
    const shown = JSON.stringify([outcome, s.recent('aa')])
    expect(shown.includes(secret)).toBe(false)
  })

  test('故意失败的子进程夹具：带鉴权发出、对方回 500 带标记，在指定断言处失败，两路输出里没有鉴权值和响应标记', () => {
    const secret = `probe${randomBytes(8).toString('hex')}`
    const headerMarker = `hdr${randomBytes(8).toString('hex')}`
    const bodyMarker = `body${randomBytes(8).toString('hex')}`
    const fixture = join(import.meta.dir, 'fixtures', 'wake-sender-leak-probe.ts')
    const res = spawnSync(process.execPath, [fixture], {
      env: {
        ...process.env,
        RAINDOWN_LEAK_PROBE_MARKER: secret,
        RAINDOWN_LEAK_PROBE_HEADER: headerMarker,
        RAINDOWN_LEAK_PROBE_BODY: bodyMarker,
      },
      encoding: 'utf8',
      timeout: 60_000,
    })
    const out = `${res.stdout ?? ''}${res.stderr ?? ''}`
    expect({
      failed: res.status !== 0,
      atIntended: out.includes('wake-leak-probe-intentional'),
      precondition: out.includes('叫醒泄露夹具的前置条件不成立'),
      secret: out.includes(secret),
      header: out.includes(headerMarker),
      body: out.includes(bodyMarker),
    }).toEqual({
      failed: true,
      atIntended: true,
      precondition: false,
      secret: false,
      header: false,
      body: false,
    })
  })
})

/** 等一个条件成立（每轮让出事件循环），最多 5 秒。 */
async function waitFor(cond: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('等待超时')
    await new Promise((r) => setTimeout(r, 5))
  }
}

describe('响应与失败（D10）', () => {
  test('307 跳转到另一个本机端口：不跟随，另一端口零请求，记 redirect_refused', async () => {
    const other = await receiver()
    const r = await receiver((_req, res) => {
      res.writeHead(307, { Location: other.url('/elsewhere') })
      res.end()
    })
    const s = sender(
      () => ({ url: r.url('/hook'), authorization: 'secret://bots/hook', pickup_minutes: 15 }),
      { secret: () => 'value-ok' },
    )
    expect(await testResult(s)).toBe('redirect_refused')
    expect([r.received.length, other.received.length]).toEqual([1, 0])
  })

  test('回 200 的头后一直发响应体、或超大响应体：立即记成功，下一次照常发出', async () => {
    const timers = new Set<ReturnType<typeof setInterval>>()
    let closed = 0
    const r = await receiver((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      if (req.url === '/huge') {
        res.end(Buffer.alloc(8 * 1024 * 1024, 0x61))
        return
      }
      const t = setInterval(() => res.write('x'.repeat(1024)), 5)
      timers.add(t)
      res.on('close', () => {
        closed++
        clearInterval(t)
      })
    })
    try {
      let path = '/stream'
      const s = sender(() => ({ url: r.url(path), pickup_minutes: 15 }), { httpTimeoutMs: 3000 })
      const started = Date.now()
      expect(await testResult(s)).toBe('ok')
      expect(Date.now() - started).toBeLessThan(2000)
      // 发送器确实取消了这个连接：接收端看到连接关闭（只读完响应体不算，流式响应永远读不完）。
      await waitFor(() => closed === 1)
      path = '/huge'
      expect(await testResult(s)).toBe('ok')
      path = '/stream'
      expect(await testResult(s)).toBe('ok')
      expect(r.received.length).toBe(3)
    } finally {
      for (const t of timers) clearInterval(t)
    }
  })

  test('接受连接但一直不回响应头：按注入的时长记 timeout，下一次照常发出', async () => {
    let hang = true
    const r = await receiver((_req, res) => {
      if (!hang) res.end()
    })
    const s = sender(() => ({ url: r.url('/hook'), pickup_minutes: 15 }), { httpTimeoutMs: 150 })
    expect(await testResult(s)).toBe('timeout')
    hang = false
    expect(await testResult(s)).toBe('ok')
    expect(r.received.length).toBe(2)
  })

  test('没有监听的端口记 unreachable；下一次发往正常地址照常', async () => {
    const gone = await receiver()
    const port = gone.port
    await gone.close()
    opened.splice(opened.indexOf(gone), 1)
    const r = await receiver()
    let url = `http://127.0.0.1:${port}/hook`
    const s = sender(() => ({ url, pickup_minutes: 15 }))
    expect(await testResult(s)).toBe('unreachable')
    url = r.url('/hook')
    expect(await testResult(s)).toBe('ok')
  })

  test('回 500，响应头和响应体里带标记：记 http_500，只发一次不重试；记录与返回里没有标记', async () => {
    const marker = `m${randomBytes(8).toString('hex')}`
    const r = await receiver((_req, res) => {
      res.writeHead(500, { 'X-Marker': marker })
      res.end(`error ${marker}`)
    })
    const s = sender(() => ({ url: r.url('/hook'), pickup_minutes: 15 }))
    const outcome = await s.test('aa')
    expect(outcome.status === 'done' ? outcome.result : outcome.status).toBe('http_500')
    expect(r.received.length).toBe(1)
    const shown = JSON.stringify([outcome, s.recent('aa')])
    expect(shown.includes(marker)).toBe(false)
    // 记录只有规定的字段。
    for (const rec of s.recent('aa')) expect(wakeRecentRecord.safeParse(rec).success).toBe(true)
  })

  test('请求体不带任务信息：触发里的任务编号含标记，接收端的请求体与路径都没有它', async () => {
    const marker = `m${randomBytes(8).toString('hex')}`
    const r = await receiver()
    const s = sender(() => ({ url: r.url('/hook'), pickup_minutes: 15 }))
    s.enqueue('aa', queued(7, `task-${marker}`))
    await waitFor(() => s.recent('aa')[0]?.result === 'ok')
    expect(r.received.length).toBe(1)
    const got = r.received[0]
    expect(got?.body === '{"type":"raindown.wake","version":1,"role":"aa"}').toBe(true)
    expect(JSON.stringify(got).includes(marker)).toBe(false)
    // 正向对照：标记确实在触发里（最近记录列出任务编号）。
    expect(s.recent('aa')[0]?.triggers[0]?.task_id === `task-${marker}`).toBe(true)
  })
})

describe('请求头和正文样板（add-bot-connect D15）', () => {
  /** 收下一个请求的全部原始字节，回 200。 */
  async function raw(wake: (url: string) => WakeConfig, o: Partial<WakeSenderOptions> = {}) {
    let bytes = ''
    const server = createServer((socket) => {
      socket.on('error', () => {})
      socket.on('data', (d) => {
        bytes += d.toString('latin1')
        if (bytes.endsWith('}')) socket.end('HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n')
      })
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const { port } = server.address() as AddressInfo
    try {
      expect(await testResult(sender(() => wake(`http://127.0.0.1:${port}/hook`), o))).toBe('ok')
    } finally {
      server.close()
    }
    return bytes.replaceAll(`:${port}`, ':PORT').replaceAll(`raindown/${VERSION}`, 'raindown/X')
  }

  test('没设置的角色：发出的全部字节与升级前录下的相同，带不带鉴权都是', async () => {
    // 升级前的版本（33464f0d）在 Bun 与 Node 下录的，两边一样；只换掉端口和版本号。
    const recorded = (auth: string) =>
      `POST /hook HTTP/1.1\r\nContent-Type: application/json\r\nUser-Agent: raindown/X\r\n${auth}Host: 127.0.0.1:PORT\r\nConnection: close\r\nContent-Length: 48\r\n\r\n{"type":"raindown.wake","version":1,"role":"aa"}`
    const plain = await raw((url) => ({ url, pickup_minutes: 15 }))
    expect(plain === recorded('')).toBe(true)
    const authed = await raw(
      (url) => ({ url, authorization: 'secret://bots/hook', pickup_minutes: 15 }),
      { secret: () => 'value' },
    )
    expect(authed === recorded('Authorization: Bearer value\r\n')).toBe(true)
  })

  test('写了的：每个请求头带自己的值，Authorization 用存的整个值；正文按样板填好', async () => {
    const r = await receiver()
    const s = sender(
      () => ({
        url: r.url('/hook'),
        headers: {
          'X-Api-Key': 'secret://bots/aa/one',
          Authorization: 'secret://bots/aa/two',
          'X-Demo': 'plain',
        },
        body: '{"input":"{{text}}","from":"{{role}}","id":"{{id}}"}',
        pickup_minutes: 15,
      }),
      { secret: (path) => `value of ${path}` },
    )
    expect(await testResult(s)).toBe('ok')
    const got = r.received[0]
    if (!got) throw new Error('没有收到')
    expect(headerValues(got, 'x-api-key')).toEqual(['value of bots/aa/one'])
    expect(headerValues(got, 'authorization')).toEqual(['value of bots/aa/two'])
    expect(headerValues(got, 'x-demo')).toEqual(['plain'])
    expect(JSON.parse(got.body)).toEqual({
      input: 'Raindown 有事要你处理，请调用 task_claim。',
      from: 'aa',
      id: expect.stringMatching(/^[0-9a-f]{32}$/),
    })
  })

  test('引用取不到、值不能用、地址不受保护：不发，记 secret_missing 并指明是请求头', async () => {
    const r = await receiver()
    const cases: [url: string, value: string | null, reason: string][] = [
      [r.url('/hook'), null, 'missing'],
      [r.url('/hook'), 'a\nb', 'invalid'],
      [`http://localhost:${r.port}/hook`, 'ok', 'missing'],
    ]
    for (const [url, value, reason] of cases) {
      const s = sender(
        () => ({ url, headers: { 'X-Api-Key': 'secret://bots/aa/one' }, pickup_minutes: 15 }),
        { secret: () => value },
      )
      expect(await s.test('aa')).toMatchObject({
        result: 'secret_missing',
        secret_ref: 'headers',
        secret_reason: reason,
      })
    }
    expect(r.received.length).toBe(0)
  })

  test('换了请求头或正文算换了设置；没写这两项的指纹不变', () => {
    const base = { url: 'https://bot.example/hook', pickup_minutes: 15 }
    const prints = [
      base,
      { ...base, headers: { 'X-Demo': 'a' } },
      { ...base, headers: { 'X-Demo': 'b' } },
      { ...base, body: '{}' },
    ].map(wakeSettingsFingerprint)
    expect(new Set(prints).size).toBe(4)
    expect(wakeSettingsFingerprint({ ...base, pickup_minutes: 30 })).toBe(prints[0] as string)
  })

  test('试发不补', async () => {
    const timers: number[] = []
    const r = await startReceiver((_req, res) => {
      res.statusCode = 503
      res.end()
    })
    opened.push(r)
    const s = sender(() => ({ url: r.url(), pickup_minutes: 15 }), {
      setTimeout: (_fn, ms) => {
        timers.push(ms)
        return () => {}
      },
    })
    expect(await testResult(s)).toBe('http_503')
    expect(timers).toEqual([])
    // 正向对照：自动发的会排 30 秒后的补发。
    s.enqueue('aa', queued(1))
    while (s.activeRoles().length > 0) await new Promise((x) => setImmediate(x))
    expect(timers).toEqual([30_000])
  })
})
