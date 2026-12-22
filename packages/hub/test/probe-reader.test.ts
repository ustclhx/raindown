/**
 * 固定地址读取器（add-observations-and-triage 3.1–3.3；address-probe"探测请求的做法""探测结果"）。
 *
 * 断言只比较结果码、状态码、计数与布尔值；靶子发的标记串只以"结果里有没有"出现。
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import type { SourceProbe } from '@raindown/core'
import type { DirectRequest } from '../src/net/direct.ts'
import {
  PROBE_BODY_MAX_BYTES,
  PROBE_CANCELLED,
  type ProbeReading,
  probeErrorCode,
  readProbe,
} from '../src/probe/reader.ts'
import { type ProbeTarget, portReleased, startTarget } from './probe-target.ts'
import { startProxy } from './wake-test-servers.ts'

const opened: { close(): Promise<void>; port: number }[] = []
afterEach(async () => {
  const all = opened.splice(0)
  await Promise.all(all.map((s) => s.close()))
  // 临时服务器每个测试结束后关闭，端口确实释放。
  for (const s of all) expect(await portReleased(s.port)).toBe(true)
})

async function target(...args: Parameters<typeof startTarget>): Promise<ProbeTarget> {
  const t = await startTarget(...args)
  opened.push(t)
  return t
}

const PROXY_KEYS = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
]

const noSecret = { secret: () => null }

async function read(probe: SourceProbe, o: Partial<Parameters<typeof readProbe>[1]> = {}) {
  const r = await readProbe(probe, { ...noSecret, ...o })
  if (r === PROBE_CANCELLED) throw new Error('探测被取消')
  return r
}

describe('探测请求的做法', () => {
  test('GET、无请求体，应用设置的请求头只有三项', async () => {
    const t = await target((req, res) => {
      let n = 0
      req.on('data', (c: Buffer) => {
        n += c.length
      })
      req.on('end', () => res.end(n === 0 ? 'ok' : 'body'))
    })
    const r = await read({ url: t.url(), every_minutes: 5, expect_text: 'ok' })
    expect(r.code).toBe('ok')
    expect(r.outcome).toBe('ok')
    expect(r.http_status).toBe(200)
    expect(r.matched).toBe(true)
    const names = Object.keys(t.requests[0]?.headers ?? {}).sort()
    // Host、Connection 由传输层加；应用只设了这三项。
    expect(names).toEqual(['accept', 'accept-encoding', 'connection', 'host', 'user-agent'])
    expect(t.requests[0]?.headers['accept-encoding']).toBe('identity')
    expect(t.requests[0]?.headers.accept).toBe('*/*')
    expect(String(t.requests[0]?.headers['user-agent']).startsWith('raindown-probe/')).toBe(true)
  })

  test('登记了密钥：只多一个 Authorization，值只比较布尔', async () => {
    const t = await target()
    const value = randomBytes(6).toString('hex')
    const r = await read(
      { url: t.url(), every_minutes: 5, authorization: 'secret://ops/health' },
      { secret: (p) => (p === 'ops/health' ? value : null) },
    )
    expect(r.code).toBe('ok')
    expect(t.requests[0]?.headers.authorization === `Bearer ${value}`).toBe(true)
  })

  test('设了代理环境变量：请求直达靶子，代理收不到任何连接', async () => {
    const proxy = await startProxy()
    opened.push(proxy)
    const t = await target()
    const proxyUrl = `http://127.0.0.1:${proxy.port}`
    // 代理变量只设在子进程里：测试进程自己的请求不受影响。
    const env: Record<string, string> = { ...(process.env as Record<string, string>) }
    for (const k of PROXY_KEYS) env[k] = proxyUrl
    const child = Bun.spawn(
      [process.execPath, join(import.meta.dir, 'fixtures', 'probe-proxy-read.ts'), t.url()],
      { env, stdout: 'pipe', stderr: 'ignore' },
    )
    const out = await new Response(child.stdout).text()
    expect(await child.exited).toBe(0)
    expect(JSON.parse(out)).toEqual({ code: 'ok' })
    expect(t.requests.length).toBe(1)
    expect(proxy.hits.length).toBe(0)
    // 正向对照：代理本身是通的，显式走代理的请求它能收到。
    await fetch(t.url('/control'), { proxy: proxyUrl }).catch(() => {})
    expect(proxy.hits.length).toBeGreaterThan(0)
  })

  test('对方跳转：不请求跳转目标，结果 http_302', async () => {
    const other = await target()
    const t = await target((_q, s) => {
      s.writeHead(302, { Location: other.url('/elsewhere') })
      s.end()
    })
    const r = await read({ url: t.url(), every_minutes: 5 })
    expect(r.code).toBe('http_302')
    expect(r.outcome).toBe('fail')
    expect(r.http_status).toBe(302)
    expect(other.connections()).toBe(0)
    // 正向对照：期望里写了 302 时算正常。
    const r2 = await read({ url: t.url(), every_minutes: 5, expect_status: [302] })
    expect(r2.code).toBe('ok')
    expect(other.connections()).toBe(0)
  })

  test('状态码不在期望里：http_<码>，不读响应体', async () => {
    const t = await target((_q, s) => {
      s.writeHead(503)
      s.end('ok')
    })
    const r = await read({ url: t.url(), every_minutes: 5, expect_text: 'ok' })
    expect(r.code).toBe('http_503')
    expect(r.matched).toBeNull()
    expect(r.bytes).toBe(0)
  })

  test('超大响应：读到 64 KiB 就断开，结果 text_missing，结果里没有靶子的标记串', async () => {
    const marker = `mk-${randomBytes(8).toString('hex')}`
    const chunk = Buffer.from(`${marker}${'x'.repeat(64 * 1024 - marker.length)}`)
    let written = 0
    let closedEarly = false
    const t = await target((_q, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.on('close', () => {
        closedEarly = !res.writableFinished
      })
      const total = 10 * 1024 * 1024
      const pump = () => {
        while (written < total) {
          written += chunk.length
          if (!res.write(chunk)) {
            res.once('drain', pump)
            return
          }
        }
        res.end()
      }
      pump()
    })
    const r = await read({ url: t.url(), every_minutes: 5, expect_text: 'ok' })
    expect(r.code).toBe('text_missing')
    expect(r.matched).toBe(false)
    expect(r.bytes).toBe(65_536)
    expect(JSON.stringify(r).includes(marker)).toBe(false)
    // 服务器端看到连接被断开，没发完 10 MiB。
    for (let i = 0; i < 100 && !closedEarly; i++) await Bun.sleep(10)
    expect(closedEarly).toBe(true)
    expect(written < 10 * 1024 * 1024).toBe(true)
  })

  /** 分两块发：第一块之后停一下再发第二块。 */
  const twoChunks =
    (a: string, b: string) => (_q: unknown, res: import('node:http').ServerResponse) => {
      res.writeHead(200)
      res.write(a)
      setTimeout(() => res.end(b), 20)
    }

  test('期望文字恰好从界外第 1 个字节开始：text_missing', async () => {
    const t = await target(twoChunks('x'.repeat(PROBE_BODY_MAX_BYTES), 'ok'))
    const r = await read({ url: t.url(), every_minutes: 5, expect_text: 'ok' })
    expect(r.code).toBe('text_missing')
    expect(r.bytes).toBeLessThanOrEqual(65_536)
    // 只差一个字节也不算：o 在界内最后一个字节、k 在界外。
    t.respond(twoChunks('x'.repeat(PROBE_BODY_MAX_BYTES - 1), 'ok'))
    const r2 = await read({ url: t.url(), every_minutes: 5, expect_text: 'ok' })
    expect(r2.code).toBe('text_missing')
    expect(r2.bytes).toBe(65_536)
  })

  test('期望文字跨两个块、结束于界内：命中', async () => {
    const t = await target(
      twoChunks(`${'x'.repeat(PROBE_BODY_MAX_BYTES - 2)}o`, `k${'x'.repeat(5000)}`),
    )
    const r = await read({ url: t.url(), every_minutes: 5, expect_text: 'ok' })
    expect(r.code).toBe('ok')
    expect(r.matched).toBe(true)
    expect(r.bytes).toBeLessThanOrEqual(65_536)
  })

  test('多字节的期望文字跨块：命中', async () => {
    const text = '正常运行'
    const bytes = Buffer.from(text)
    const t = await target((_q, res) => {
      res.writeHead(200)
      res.write(bytes.subarray(0, 4))
      setTimeout(() => res.end(bytes.subarray(4)), 20)
    })
    const r = await read({ url: t.url(), every_minutes: 5, expect_text: text })
    expect(r.code).toBe('ok')
  })

  test('压缩的响应：不解压，结果 encoding_unsupported', async () => {
    const t = await target((_q, s) => {
      s.writeHead(200, { 'Content-Encoding': 'gzip' })
      s.end(gzipSync('ok'))
    })
    const r = await read({ url: t.url(), every_minutes: 5, expect_text: 'ok' })
    expect(r.code).toBe('encoding_unsupported')
    expect(r.outcome).toBe('fail')
    // 没登记期望文字时不看响应体，也就不管压缩。
    const r2 = await read({ url: t.url(), every_minutes: 5 })
    expect(r2.code).toBe('ok')
  })

  test('密钥缺失：不发请求，unknown / secret_missing', async () => {
    const t = await target()
    const r = await read({ url: t.url(), every_minutes: 5, authorization: 'secret://ops/none' })
    expect(r.code).toBe('secret_missing')
    expect(r.outcome).toBe('unknown')
    expect(t.connections()).toBe(0)
    // 值放不进请求头（换行）也一样。
    const r2 = await read(
      { url: t.url(), every_minutes: 5, authorization: 'secret://ops/bad' },
      { secret: () => 'a\nb' },
    )
    expect(r2.code).toBe('secret_missing')
    expect(t.connections()).toBe(0)
  })

  test('超时：10 秒总计（这里注入短超时），记 timeout', async () => {
    const t = await target()
    t.hold()
    const r = await read({ url: t.url(), every_minutes: 5 }, { timeoutMs: 100 })
    expect(r.code).toBe('timeout')
    expect(r.outcome).toBe('fail')
    expect(r.duration_ms).toBeGreaterThanOrEqual(90)
  })

  test('收到部分正文后仍按总时限结束，记录已读字节和状态码', async () => {
    const t = await target((_q, res) => {
      res.writeHead(200)
      res.write('x')
    })
    const r = await read({ url: t.url(), every_minutes: 5, expect_text: 'ok' }, { timeoutMs: 150 })
    expect(r).toMatchObject({ code: 'timeout', http_status: 200, bytes: 1, matched: null })
  })

  test('停机取消：结果是 cancelled，不是失败', async () => {
    const t = await target()
    t.hold()
    const ac = new AbortController()
    const p = readProbe({ url: t.url(), every_minutes: 5 }, { ...noSecret, signal: ac.signal })
    await t.waitRequests(1)
    ac.abort()
    expect(await p).toBe(PROBE_CANCELLED)
  })

  test('连不上：refused', async () => {
    const t = await startTarget()
    const url = t.url()
    await t.close()
    const r = await read({ url, every_minutes: 5 })
    expect(r.code).toBe('refused')
    expect(r.outcome).toBe('fail')
  })
})

describe('结果分类', () => {
  /** 注入系统错误码：发送函数直接报错。 */
  const failing =
    (code: string) =>
    <T>(req: DirectRequest<T>): Promise<T> =>
      Promise.resolve(req.error(Object.assign(new Error('x'), { code })))

  test('本机断网：隔离环境实测的两个码都记 unknown / local_network', async () => {
    // Linux 容器 --network none：域名 → getaddrinfo EAI_AGAIN；外网数字地址 → connect ENETUNREACH。
    for (const code of ['EAI_AGAIN', 'ENETUNREACH']) {
      const r: ProbeReading = await read(
        { url: 'http://127.0.0.1:9/healthz', every_minutes: 5 },
        { transport: failing(code) },
      )
      expect(r.code).toBe('local_network')
      expect(r.outcome).toBe('unknown')
    }
  })

  test('域名解析或主机不可达时用本机路由区分断网与对方失败', async () => {
    for (const code of ['ENOTFOUND', 'DNS_ENOTFOUND', 'EHOSTUNREACH']) {
      for (const online of [false, true]) {
        const r = await read(
          { url: 'http://example.invalid', every_minutes: 5 },
          { transport: failing(code), hasRoute: async () => online },
        )
        expect(r.code).toBe(
          !online ? 'local_network' : code === 'EHOSTUNREACH' ? 'unreachable' : 'dns_not_found',
        )
        expect(r.outcome).toBe(online ? 'fail' : 'unknown')
      }
    }
  })

  test('对方的错误都归 fail', () => {
    const table: [string, string][] = [
      ['ECONNREFUSED', 'refused'],
      ['ENOTFOUND', 'dns_not_found'],
      ['ECONNRESET', 'reset'],
      ['EPIPE', 'reset'],
      ['ETIMEDOUT', 'timeout'],
      ['EPROTO', 'tls_error'],
      ['ERR_SSL_WRONG_VERSION_NUMBER', 'tls_error'],
      ['CERT_HAS_EXPIRED', 'tls_error'],
      ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'tls_error'],
      ['DEPTH_ZERO_SELF_SIGNED_CERT', 'tls_error'],
      ['EHOSTUNREACH', 'unreachable'],
      ['SOMETHING_ELSE', 'unreachable'],
    ]
    for (const [sys, code] of table) expect(probeErrorCode({ code: sys })).toBe(code)
    expect(probeErrorCode(new Error('no code'))).toBe('unreachable')
  })
})
