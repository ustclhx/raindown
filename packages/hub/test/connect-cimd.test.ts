import { afterEach, expect, test } from 'bun:test'
import { createServer, type RequestListener, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  type Address,
  type CimdOptions,
  clientIdUrl,
  createCimd,
  isPublicAddress,
} from '../src/connect/cimd.ts'
import { type DirectRequest, directRequest } from '../src/net/direct.ts'

/**
 * 取客户端元数据文档（add-bot-connect D4、D9"借元数据文档打内网"）。解析结果由测试给，
 * 真的连接走的是 `directRequest` 自己：内网地址要是没拦住，本机的接收端就会收到连接。
 */

const servers: Server[] = []
afterEach(() => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections()
    s.close()
  }
})

/** 本机的一个接收端，记下收到几个连接。 */
async function receiver(handler: RequestListener = (_q, r) => void r.end('{}')) {
  let connections = 0
  const server = createServer(handler)
  server.on('connection', () => {
    connections++
  })
  servers.push(server)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return { port: (server.address() as AddressInfo).port, connections: () => connections }
}

const PUBLIC: Address = { address: '93.184.216.34', family: 4 }
const ID = 'https://client.example/oauth/client.json'
const doc = (over: Record<string, unknown> = {}) => ({
  client_id: ID,
  client_name: 'Demo Client',
  redirect_uris: ['http://localhost/callback'],
  token_endpoint_auth_method: 'none',
  ...over,
})
const json =
  (body: unknown, headers: Record<string, string> = {}): RequestListener =>
  (_q, r) => {
    r.writeHead(200, { 'Content-Type': 'application/json', ...headers })
    r.end(typeof body === 'string' ? body : JSON.stringify(body))
  }

/** 正文是一份合格的文档，只有状态码不对。 */
const withStatus =
  (status: number, headers: Record<string, string> = {}): RequestListener =>
  (_q, r) => {
    r.writeHead(status, { 'Content-Type': 'application/json', ...headers })
    r.end(JSON.stringify(doc()))
  }

/** 探测用的域名总是公网；其余按给的答。连接时的那次解析照常做完核对，然后才接到本机的接收端上。 */
function cimdAt(port: number, found: Address[] = [PUBLIC], o: CimdOptions = {}) {
  const asked: string[] = []
  const cimd = createCimd({
    resolve: async (host) => {
      asked.push(host)
      return host === 'modelcontextprotocol.io' ? [PUBLIC] : found
    },
    request: <T>(req: DirectRequest<T>) =>
      new Promise<T>((resolve) => {
        req.lookup?.(req.url.hostname, {}, (err) => {
          if (err) return resolve(req.error(err))
          const { lookup: _checked, ...rest } = req
          resolve(directRequest({ ...rest, url: new URL(`http://127.0.0.1:${port}/doc`) }))
        })
      }),
    ...o,
  })
  return { cimd, asked }
}

test('公网地址的判断：每一类保留地址都不算', () => {
  for (const bad of [
    '127.0.0.1',
    '10.0.0.5',
    '172.16.3.4',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '198.18.0.7',
    '198.19.255.255',
    '0.0.0.0',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    'fe80::1',
    'fe80::1%en0',
    'fc00::1',
    'fd12:3456::1',
    'ff02::1',
    '::ffff:10.0.0.5',
    '::ffff:a00:5',
    '::ffff:8.8.8.8',
    '64:ff9b::a00:5',
    '2001::1',
    '2001:db8::1',
    '2002:a00:5::1',
    'client.example',
    '',
  ]) {
    expect([bad, isPublicAddress(bad)]).toEqual([bad, false])
  }
  for (const good of ['93.184.216.34', '198.20.0.1', '172.32.0.1', '2606:4700::1111']) {
    expect([good, isPublicAddress(good)]).toEqual([good, true])
  }
})

test('网址的写法：不是规规矩矩的 https 网址就不去解析', async () => {
  const { port, connections } = await receiver()
  const bad = [
    'http://client.example/a',
    'https://client.example',
    'https://client.example/',
    'https://CLIENT.example/a',
    'https://client.example/a/../b',
    'https://client.example/./a',
    'https://client.example/%2e%2e/a',
    'https://client.example/a#x',
    'https://client.example/a#',
    'https://user@client.example/a',
    'https://user:pw@client.example/a',
    'https://127.0.0.1/a',
    'https://2130706433/a',
    'https://0x7f.1/a',
    'https://[::1]/a',
    'https://client.example/a b',
    `https://client.example/${'a'.repeat(500)}`,
    'https://',
  ]
  const { cimd, asked } = cimdAt(port)
  for (const url of bad) {
    expect([url, clientIdUrl(url)]).toEqual([url, null])
    expect(await cimd.fetch(url)).toEqual({ ok: false, reason: 'rejected' })
  }
  expect(asked).toEqual([])
  expect(connections()).toBe(0)
  expect(clientIdUrl(ID)?.hostname).toBe('client.example')
})

test('解析到内网、保留地址、公私混合、什么都没有：一个连接也没有发出去', async () => {
  const { port, connections } = await receiver()
  const four = (address: string): Address => ({ address, family: 4 })
  const six = (address: string): Address => ({ address, family: 6 })
  for (const found of [
    [four('127.0.0.1')],
    [four('10.0.0.5')],
    [four('169.254.169.254')],
    [four('198.18.0.7')],
    [six('::1')],
    [six('fd00::1')],
    [six('fe80::1')],
    [six('::ffff:127.0.0.1')],
    [PUBLIC, four('10.0.0.5')],
    [four('10.0.0.5'), PUBLIC],
    [],
  ]) {
    const { cimd } = cimdAt(port, found)
    expect([found, await cimd.fetch(ID)]).toEqual([found, { ok: false, reason: 'rejected' }])
  }
  expect(connections()).toBe(0)
})

test('真的连接用的就是核对过的那个地址：不替换请求，直接看 directRequest 去连谁', async () => {
  // 域名每次解析都换：第一次公网，第二次就变成本机。连接只许用第一次的。
  const answers = [[PUBLIC], [{ address: '127.0.0.1', family: 4 }]]
  let n = 0
  const connected: unknown[] = []
  const cimd = createCimd({
    resolve: async (host) =>
      host === 'modelcontextprotocol.io' ? [PUBLIC] : (answers[Math.min(n++, 1)] as Address[]),
    request: <T>(req: DirectRequest<T>) =>
      new Promise<T>((resolve) => {
        // 两种问法（要全部、只要一个）给的都只有核对过的那一个。
        req.lookup?.(req.url.hostname, { all: true }, (err, address) => {
          connected.push(err ?? address)
          resolve(req.error(new Error('不真的连公网')))
        })
      }),
  })
  expect(await cimd.fetch(ID)).toEqual({ ok: false, reason: 'unreachable' })
  expect(connected).toEqual([[PUBLIC]])
  expect(n).toBe(1)
})

test('directRequest 会用给它的解析：指到哪就连哪，拒绝了就不连', async () => {
  const { port, connections } = await receiver()
  const go = (lookup: NonNullable<DirectRequest<string>['lookup']>) =>
    directRequest<string>({
      url: new URL(`http://client.example:${port}/`),
      method: 'GET',
      headers: {},
      timeoutMs: 2000,
      lookup,
      timeout: () => 'timeout',
      aborted: () => 'aborted',
      error: () => 'error',
      response: (res, finish) => finish(String(res.statusCode)),
    })
  // 两个运行时问法不同：有的要全部，有的只要一个。
  const pinned: DirectRequest<string>['lookup'] = (_h, o, cb) =>
    o.all ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(null, '127.0.0.1', 4)
  expect(await go(pinned)).toBe('200')
  expect(connections()).toBe(1)
  expect(await go((_h, _o, cb) => cb(new Error('不许连'), '', 4))).toBe('error')
  expect(connections()).toBe(1)
})

test('文档不合格：跳转、不是 200、不是 JSON、编号对不上、带密钥、不肯不带密钥来换、没有能用的回跳', async () => {
  const internal = await receiver()
  const cases: [string, RequestListener][] = [
    [
      '跳到内网',
      (_q, r) => {
        r.writeHead(302, { Location: `http://127.0.0.1:${internal.port}/` })
        r.end()
      },
    ],
    ['跳转，正文合格', withStatus(302, { Location: 'https://client.example/other' })],
    ['201，正文合格', withStatus(201)],
    ['404', (_q, r) => void r.writeHead(404).end()],
    ['网页', (_q, r) => void r.writeHead(200, { 'Content-Type': 'text/html' }).end('<p>')],
    ['坏 JSON', json('{"client_id":')],
    ['数组', json([])],
    ['编号不同', json(doc({ client_id: `${ID}?x` }))],
    ['带密钥', json(doc({ client_secret: 'x' }))],
    ['要密钥来换', json(doc({ token_endpoint_auth_method: 'client_secret_basic' }))],
    ['没写怎么换', json(doc({ token_endpoint_auth_method: undefined }))],
    ['没有回跳', json(doc({ redirect_uris: [] }))],
    ['回跳都不合格', json(doc({ redirect_uris: ['http://client.example/cb'] }))],
    ['超过 5 KB', json(doc({ note: 'x'.repeat(6000) }))],
  ]
  for (const [what, handler] of cases) {
    const { port } = await receiver(handler)
    expect([what, await cimdAt(port).cimd.fetch(ID)]).toEqual([
      what,
      { ok: false, reason: 'rejected' },
    ])
  }
  expect(internal.connections()).toBe(0)
})

test('太大的读到 5 KB 就断，一直不结束的到时间就断；取不到之后 10 分钟内不再声明支持', async () => {
  let sent = 0
  const huge = await receiver((_q, r) => {
    r.writeHead(200, { 'Content-Type': 'application/json' })
    const more = () => {
      if (r.destroyed || sent > 1024 * 1024) return
      sent += 1024
      r.write('x'.repeat(1024))
      setImmediate(more)
    }
    more()
  })
  expect(await cimdAt(huge.port).cimd.fetch(ID)).toEqual({ ok: false, reason: 'rejected' })
  expect(sent).toBeLessThan(1024 * 1024)

  let time = 0
  const stuck = await receiver((_q, r) => {
    r.writeHead(200, { 'Content-Type': 'application/json' })
    r.write('{')
  })
  const { cimd } = cimdAt(stuck.port, [PUBLIC], { timeoutMs: 100, now: () => time })
  expect(await cimd.available()).toBe(true)
  expect(await cimd.fetch(ID)).toEqual({ ok: false, reason: 'unreachable' })
  expect(await cimd.available()).toBe(false)
  expect(await cimd.fetch(ID)).toEqual({ ok: false, reason: 'unreachable' })
  expect(stuck.connections()).toBe(1)
  time += 10 * 60_000
  expect(await cimd.available()).toBe(true)
})

test('开着代理：公网域名解析成保留地址，就不声明支持，也不去取；后来才开的，取的时候认得出', async () => {
  const { port, connections } = await receiver(json(doc()))
  let proxied = true
  const fake: Address = { address: '198.18.0.7', family: 4 }
  let time = 0
  const cimd = createCimd({
    now: () => time,
    resolve: async () => (proxied ? [fake] : [PUBLIC]),
    request: <T>(req: DirectRequest<T>) =>
      new Promise<T>((resolve) => {
        req.lookup?.(req.url.hostname, {}, (err) => {
          if (err) return resolve(req.error(err))
          const { lookup: _checked, ...rest } = req
          resolve(directRequest({ ...rest, url: new URL(`http://127.0.0.1:${port}/`) }))
        })
      }),
  })
  expect(await cimd.available()).toBe(false)
  expect(await cimd.fetch(ID)).toEqual({ ok: false, reason: 'unreachable' })
  proxied = false
  time += 10 * 60_000
  expect(await cimd.available()).toBe(true)
  // 记着"可用"的时候开了代理：不是对方的错，说成取不到，不说成不合格。
  proxied = true
  expect(await cimd.fetch(ID)).toEqual({ ok: false, reason: 'unreachable' })
  expect(await cimd.available()).toBe(false)
  expect(connections()).toBe(0)
})

test('探测的解析一直不返回：到时间就当不可用；同时来的只解析一次，之后晚到的结果不算', async () => {
  let asked = 0
  let answer: (found: Address[]) => void = () => {}
  const cimd = createCimd({
    timeoutMs: 50,
    resolve: () => {
      asked++
      return new Promise((r) => {
        answer = r
      })
    },
  })
  const all = await Promise.race([
    Promise.all([cimd.available(), cimd.available(), cimd.fetch(ID)]),
    new Promise((r) => setTimeout(r, 2000, '没有返回')),
  ])
  expect(all).toEqual([false, false, { ok: false, reason: 'unreachable' }])
  expect(asked).toBe(1)
  answer([PUBLIC])
  await Promise.resolve()
  expect(await cimd.available()).toBe(false)
  expect(asked).toBe(1)
})

test('合格的按缓存头留着，最短 5 分钟、最长 24 小时；不合格的不留', async () => {
  const MINUTE = 60_000
  for (const [header, kept, gone] of [
    ['max-age=1', 4 * MINUTE, 6 * MINUTE],
    ['public, max-age=1200', 19 * MINUTE, 21 * MINUTE],
    ['max-age=999999999', 23 * 60 * MINUTE, 25 * 60 * MINUTE],
  ] as const) {
    const { port, connections } = await receiver(json(doc(), { 'Cache-Control': header }))
    let time = 0
    const { cimd } = cimdAt(port, [PUBLIC], { now: () => time })
    const first = await cimd.fetch(ID)
    expect(first).toEqual({
      ok: true,
      doc: {
        client_id: ID,
        name: 'Demo Client',
        redirect_uris: ['http://localhost/callback'],
        host: 'client.example',
      },
    })
    time = kept
    await cimd.fetch(ID)
    expect([header, connections()]).toEqual([header, 1])
    time = gone
    await cimd.fetch(ID)
    expect([header, connections()]).toEqual([header, 2])
  }
  let good = false
  const flaky = await receiver((q, r) => json(good ? doc() : doc({ client_secret: 'x' }))(q, r))
  const { cimd } = cimdAt(flaky.port)
  expect((await cimd.fetch(ID)).ok).toBe(false)
  good = true
  expect((await cimd.fetch(ID)).ok).toBe(true)
})
