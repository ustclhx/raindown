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

function run(program: string, arg: string, env: Record<string, string>): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, [fixture, arg], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', (c: Buffer) => {
      out += c.toString('utf8')
    })
    child.stderr.on('data', () => {})
    child.on('error', reject)
    child.on('exit', (code) =>
      code === 0 ? resolve(out) : reject(new Error(`子进程退出码 ${code}`)),
    )
  })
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
      const out = JSON.parse(await run(rt.program, JSON.stringify(input), env)) as {
        runtime: string
        result: string
        control: string
      }
      expect(out).toEqual({ runtime: rt.name, result: 'ok', control: 'done' })

      // 叫醒请求：直达接收端，恰好一次。
      const hooks = receiver.received.filter((r) => r.path === '/hook')
      expect(hooks.length).toBe(1)
      const got = hooks[0]
      if (!got) throw new Error('接收端没有收到叫醒请求')
      expect(got.method).toBe('POST')
      expect(got.body).toBe(`{"type":"raindown.wake","version":1,"role":"aa"}`)
      expect(got.body).toBe(body)

      // 应用设置的请求头逐个核对。
      expect(headerValues(got, 'content-type')).toEqual(['application/json'])
      expect(headerValues(got, 'user-agent')).toEqual([userAgent])
      const auth = headerValues(got, 'authorization')
      expect([auth.length === 1, auth[0] === `Bearer ${secret}`]).toEqual([true, true])
      expect(headerValues(got, 'host')).toEqual([`127.0.0.1:${receiver.port}`])

      // 其余请求头都在运行时传输头允许名单内。
      const names = headerNames(got)
      expect(names.length).toBeGreaterThan(3)
      const app = new Set<string>(WAKE_APP_HEADERS)
      const transport = new Set<string>(WAKE_TRANSPORT_HEADERS)
      for (const name of names) {
        expect({ name, allowed: app.has(name) || transport.has(name) }).toEqual({
          name,
          allowed: true,
        })
      }

      // 代理：叫醒请求没有经过；正向对照经过了。
      expect(proxy.hits.length).toBeGreaterThan(0)
      expect(proxy.hits.every((h) => h.includes('/control'))).toBe(true)
      expect(proxy.hits.some((h) => h.includes('/hook'))).toBe(false)
    }, 30_000)
  }
})
