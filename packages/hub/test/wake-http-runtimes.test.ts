/**
 * add-bot-access 3A.1：地址方式在 Bun 与 Node 下各跑一次（role-wake"通知里只有有活和角色标识"
 * "地址方式的发送 / 有代理也直连""地址方式的鉴权 / 带鉴权的地址"）。
 *
 * 子进程环境里设了 HTTP_PROXY、HTTPS_PROXY、ALL_PROXY（大小写两套），Node 另开进程级代理
 * （NODE_USE_ENV_PROXY）。断言：接收端收到恰好一次请求，请求头逐个核对；测试代理没有经过叫醒请求；
 * 正向对照（Bun 的 fetch、Node 的默认 Agent）确实经过了代理。鉴权值只比较布尔值。
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import {
  VERSION,
  WAKE_APP_HEADERS,
  WAKE_TRANSPORT_HEADERS,
  wakeNotificationBody,
} from '@raindown/core'
import { wakeHttpHeaders } from '../src/wake/http.ts'
import {
  headerNames,
  headerValues,
  startProxy,
  startReceiver,
  type TestServer,
} from './wake-test-servers.ts'

const fixture = join(import.meta.dir, 'fixtures', 'wake-send-probe.ts')
const opened: TestServer[] = []
afterEach(async () => {
  await Promise.all(opened.splice(0).map((s) => s.close()))
})

function run(
  program: string,
  arg: string,
  env: Record<string, string>,
  script = fixture,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, [script, arg], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', (c: Buffer) => {
      out += c.toString('utf8')
    })
    child.stderr.on('data', () => {})
    child.on('error', reject)
    // 等 close（输出管道读完）再交出标准输出；exit 可能早于管道读完。
    child.on('close', (code) =>
      code === 0 ? resolve(out) : reject(new Error(`子进程退出码 ${code}`)),
    )
  })
}

/** 探针输出只取预期的三个字段；不是 JSON 时抛固定说明，不带输出原文。 */
function parseProbe(out: string): { runtime: unknown; result: unknown; control: unknown } {
  let parsed: unknown
  try {
    parsed = JSON.parse(out)
  } catch {
    throw new Error('探针输出不是 JSON')
  }
  const o = (parsed ?? {}) as Record<string, unknown>
  return { runtime: o.runtime, result: o.result, control: o.control }
}

const RUNTIMES = [
  { name: 'bun', program: process.execPath, extra: {} as Record<string, string> },
  { name: 'node', program: 'node', extra: { NODE_USE_ENV_PROXY: '1' } },
]

describe('地址方式在两种运行时下：直连、请求头与请求体', () => {
  for (const rt of RUNTIMES) {
    test(`${rt.name}：带鉴权的回环地址，有代理设置也直达接收端`, async () => {
      const receiver = await startReceiver()
      const proxy = await startProxy()
      opened.push(receiver, proxy)
      // 6 个字符，短于脱敏名单下限：只能靠"根本不写进去"。
      const secret = randomBytes(3).toString('hex')
      const role = 'aa'
      const body = wakeNotificationBody(role)
      const userAgent = `raindown/${VERSION}`
      const input = {
        // Bun 走完整发送器，地址用非规范写法，由发送器解析一次。
        rawUrl: `http://0x7f.1:${receiver.port}/hook`,
        url: receiver.url('/hook'),
        role,
        body,
        headers: wakeHttpHeaders(userAgent, secret),
        secret,
        control: receiver.url('/control'),
        timeoutMs: 5000,
      }
      const proxyUrl = proxy.url('')
      const env: Record<string, string> = {
        PATH: process.env.PATH ?? '',
        HOME: process.env.HOME ?? '',
        HTTP_PROXY: proxyUrl,
        HTTPS_PROXY: proxyUrl,
        ALL_PROXY: proxyUrl,
        http_proxy: proxyUrl,
        https_proxy: proxyUrl,
        all_proxy: proxyUrl,
        ...rt.extra,
      }
      const out = parseProbe(await run(rt.program, JSON.stringify(input), env))
      expect({
        runtime: out.runtime === rt.name,
        result: out.result === 'ok',
        control: out.control === 'done',
      }).toEqual({ runtime: true, result: true, control: true })

      // 叫醒请求：直达接收端，恰好一次。
      const hooks = receiver.received.filter((r) => r.path === '/hook')
      expect(hooks.length).toBe(1)
      const got = hooks[0]
      if (!got) throw new Error('接收端没有收到叫醒请求')
      // 一律先算布尔值：失败时不把请求体、请求头原文打进输出。
      expect(got.method === 'POST').toBe(true)
      expect(got.body === body && body === '{"type":"raindown.wake","version":1,"role":"aa"}').toBe(
        true,
      )

      // 应用设置的请求头逐个核对（唯一且相等）。
      const only = (name: string, expected: string) => {
        const values = headerValues(got, name)
        return values.length === 1 && values[0] === expected
      }
      expect({
        contentType: only('content-type', 'application/json'),
        userAgent: only('user-agent', userAgent),
        authorization: only('authorization', `Bearer ${secret}`),
        host: only('host', `127.0.0.1:${receiver.port}`),
      }).toEqual({ contentType: true, userAgent: true, authorization: true, host: true })

      // 其余请求头都在运行时传输头允许名单内。
      const names = headerNames(got)
      const app = new Set<string>(WAKE_APP_HEADERS)
      const transport = new Set<string>(WAKE_TRANSPORT_HEADERS)
      expect({
        enough: names.length > 3,
        allAllowed: names.every((name) => app.has(name) || transport.has(name)),
      }).toEqual({ enough: true, allAllowed: true })

      // 代理：叫醒请求没有经过；正向对照经过了。
      expect(proxy.hits.length).toBeGreaterThan(0)
      expect(proxy.hits.every((h) => h.includes('/control'))).toBe(true)
      expect(proxy.hits.some((h) => h.includes('/hook'))).toBe(false)
    }, 30_000)
  }
})

describe('请求有没有整个交出去，两种运行时说法一样（add-bot-connect 5.2）', () => {
  const outcome = join(import.meta.dir, 'fixtures', 'wake-outcome-probe.ts')
  for (const rt of RUNTIMES) {
    test(`${rt.name}：拒绝连接是没交出去；收下后断开、不回应、回了状态码都是交出去了`, async () => {
      const receiver = await startReceiver((req, res) => {
        const status = Number((req.url ?? '').slice(1))
        if (req.url === '/drop') req.socket.destroy()
        else if (status) res.writeHead(status).end()
      })
      opened.push(receiver)
      const gone = await startReceiver()
      await gone.close()
      const urls = [
        gone.url(),
        ...['/drop', '/hang', '/200', '/404', '/429', '/500', '/503'].map(receiver.url),
      ]
      const env = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' }
      const out = await run(rt.program, JSON.stringify(urls), env, outcome)
      expect(JSON.parse(out)).toEqual([
        ['unreachable', false],
        ['unreachable', true],
        ['timeout', true],
        ['ok', true],
        ['http_404', true],
        ['http_429', true],
        ['http_500', true],
        ['http_503', true],
      ])
    }, 30_000)
  }
})
