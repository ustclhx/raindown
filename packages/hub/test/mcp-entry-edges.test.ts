import { afterAll, describe, expect, spyOn, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { connect } from 'node:net'
import { gzipSync } from 'node:zlib'
import { createHubApp } from '../src/app.ts'
import { ENTRY_AUTH_TEXT, MCP_BODY_MAX } from '../src/mcp-entry/index.ts'
import * as serverAuth from '../src/server/auth.ts'
import type { BoundTokenLookup } from '../src/server/tokens.ts'
import {
  AA,
  ACCEPT,
  BB,
  callMsg,
  credId,
  type EntryHub,
  roleSecret,
  startEntryHub,
  toolDoc,
} from './mcp-entry-fixtures.ts'
import { cleanRoots, principalPath } from './roles-fixtures.ts'

/**
 * 网络入口的边界（add-bot-access 第 2 节验收后补测）：畸形认证头、路径变体、请求体长度与编码、
 * 调用过程中凭据与角色的变化、带 Origin 时与凭据无关。都在真实监听的中枢上发原始报文（fetch 会改写的写法用套接字发），
 * 每组有正向对照；断言只比较状态码、机器码、布尔值和计数。
 */

const roots: string[] = []
const hubs: EntryHub[] = []
afterAll(async () => {
  for (const h of hubs.splice(0)) await h.hub.stop()
  cleanRoots(roots)
})
const start = async (o: Parameters<typeof startEntryHub>[1] = {}) => {
  const h = await startEntryHub(roots, o)
  hubs.push(h)
  return h
}

const LIST = { jsonrpc: '2.0', id: 'edge-1', method: 'tools/list' }
const LIST_TEXT = JSON.stringify(LIST)

interface RawReply {
  /** 0 表示连接上没有收到响应。 */
  status: number
  headers: [string, string][]
  body: Buffer
  /** 连接上收到的响应个数（按状态行数）。 */
  responses: number
}

/**
 * 用套接字发一份原始请求（请求头逐字照写），收齐响应。`parts` 依次写出，`gapMs` 是两段之间的间隔；
 * 对方关连接或等满 `waitMs` 就结束；没给 `stopWhen` 时第一个响应收完整就结束，给了就只按它判断
 * （`() => false` 表示一直看到连接结束或到期，用来数连接上一共来了几个响应）。只解析第一个响应。
 * `closed` 是对方关了连接或连接出错，不是等到期限。
 */
async function rawHttp(
  port: number,
  parts: (string | Buffer)[],
  o: { gapMs?: number; waitMs?: number; stopWhen?: (got: Buffer) => boolean } = {},
): Promise<RawReply & { sentAll: boolean; closed: boolean }> {
  const socket = connect(port, '127.0.0.1')
  let got = Buffer.alloc(0)
  let closed = false
  socket.on('data', (d: Buffer) => {
    got = Buffer.concat([got, d])
  })
  socket.on('close', () => {
    closed = true
  })
  socket.on('error', () => {
    closed = true
  })
  await new Promise<void>((r) => socket.once('connect', () => r()))
  let sentAll = true
  for (const [i, part] of parts.entries()) {
    if (closed || got.length > 0) {
      sentAll = false
      break
    }
    socket.write(part)
    if (o.gapMs && i < parts.length - 1) await Bun.sleep(o.gapMs)
  }
  const deadline = Date.now() + (o.waitMs ?? 3000)
  while (!closed && Date.now() < deadline) {
    if (o.stopWhen ? o.stopWhen(got) : complete(got)) break
    await Bun.sleep(10)
  }
  socket.destroy()
  return { ...parse(got), sentAll, closed }
}

/** 收到的字节里第一个响应是否完整（按 Content-Length）。 */
function complete(got: Buffer): boolean {
  const end = got.indexOf('\r\n\r\n')
  if (end < 0) return false
  const head = got.subarray(0, end).toString('latin1')
  const length = Number(/\r\ncontent-length: *(\d+)/i.exec(head)?.[1] ?? 0)
  return got.length >= end + 4 + length
}

function parse(got: Buffer): RawReply {
  const end = got.indexOf('\r\n\r\n')
  if (end < 0) return { status: 0, headers: [], body: Buffer.alloc(0), responses: 0 }
  const lines = got.subarray(0, end).toString('latin1').split('\r\n')
  const status = Number(lines[0]?.split(' ')[1] ?? 0)
  const headers = lines.slice(1).map((l) => {
    const i = l.indexOf(':')
    return [l.slice(0, i).trim().toLowerCase(), l.slice(i + 1).trim()] as [string, string]
  })
  const length = Number(headers.find(([k]) => k === 'content-length')?.[1] ?? 0)
  const body = got.subarray(end + 4, end + 4 + length)
  const responses = (got.toString('latin1').match(/HTTP\/1\.1 \d{3} /g) ?? []).length
  return { status, headers, body, responses }
}

const codeOf = (r: RawReply) => {
  try {
    return String(JSON.parse(r.body.toString('utf8')).error?.code)
  } catch {
    return 'not-json'
  }
}
const messageOf = (r: RawReply) => {
  try {
    return String(JSON.parse(r.body.toString('utf8')).error?.message)
  } catch {
    return ''
  }
}

/** 一份完整的请求报文（逐字照写请求行与请求头）。 */
const request = (o: {
  target?: string
  method?: string
  headers: string[]
  body?: string | Buffer
  port: number
}) => {
  const body = typeof o.body === 'string' ? Buffer.from(o.body) : (o.body ?? Buffer.alloc(0))
  // 没写长度也没写分块时，按实际字节补上 Content-Length。
  const framed = o.headers.some((x) => /^(content-length|transfer-encoding):/i.test(x))
  const head = [
    `${o.method ?? 'POST'} ${o.target ?? '/v1/mcp'} HTTP/1.1`,
    `Host: 127.0.0.1:${o.port}`,
    ...o.headers,
    ...(framed || (o.method ?? 'POST') !== 'POST' ? [] : [`Content-Length: ${body.length}`]),
    'Connection: close',
    '',
    '',
  ].join('\r\n')
  return Buffer.concat([Buffer.from(head, 'latin1'), body])
}
const json = ['Content-Type: application/json', `Accept: ${ACCEPT}`]

/** 发一次后，交给角色服务次数、内部请求数与诊断记录的增量。 */
async function counted<T>(h: EntryHub, fn: () => Promise<T>) {
  const handled = h.handled()
  const internal = h.internal.length
  const traces = h.traces.length
  const result = await fn()
  const added = h.traces.slice(traces)
  return {
    result,
    handled: h.handled() - handled,
    internal: h.internal.length - internal,
    traces: added.length,
    bodyUsed: added.some((t) => t.body_used),
  }
}

describe('畸形的 Authorization：都在读请求体之前按未认证处理，说明是固定文字', () => {
  test('缺前缀、只有前缀、多个空格、控制字符、非 ASCII、同名头两次、超长值', async () => {
    const h = await start()
    const secret = roleSecret(AA)
    const cases: [string, string[]][] = [
      ['没有 Bearer 前缀', [`Authorization: ${secret}`]],
      ['别的方案', [`Authorization: Token ${secret}`]],
      ['只有前缀', ['Authorization: Bearer']],
      ['前缀加空格', ['Authorization: Bearer ']],
      ['两个空格', [`Authorization: Bearer  ${secret}`]],
      ['值后多一段', [`Authorization: Bearer ${secret} x`]],
      ['控制字符', [`Authorization: Bearer ${secret.slice(0, 10)}\x01${secret.slice(10)}`]],
      ['制表符', [`Authorization: Bearer\t${secret}`]],
      ['非 ASCII', [`Authorization: Bearer ${secret.slice(0, 10)}秘${secret.slice(10)}`]],
      [
        '同名头两次（都有效）',
        [`Authorization: Bearer ${secret}`, `Authorization: Bearer ${secret}`],
      ],
      ['同名头两次（一好一坏）', ['Authorization: Bearer nope', `Authorization: Bearer ${secret}`]],
      ['超长值', [`Authorization: Bearer ${'a'.repeat(60_000)}`]],
    ]
    const got: string[] = []
    for (const [what, auth] of cases) {
      const body = Buffer.from(
        latin1Safe(request({ port: h.hub.port, headers: [...auth, ...json], body: LIST_TEXT })),
      )
      const c = await counted(h, () => rawHttp(h.hub.port, [body]))
      const r = c.result
      // 到了入口的：401 unauthorized、固定说明、请求体没读；没到入口的（中枢的 HTTP 解析层直接回 4xx）：不交给任何处理。
      const reached = c.traces > 0
      got.push(
        [
          what,
          reached ? `${r.status} ${codeOf(r)}` : `解析层 ${r.status >= 400 && r.status < 500}`,
          `固定 ${!reached || messageOf(r) === ENTRY_AUTH_TEXT.unauthorized}`,
          `回显 ${r.body.toString('utf8').includes(secret.slice(0, 12))}`,
          `读体 ${c.bodyUsed}`,
          `处理 ${c.handled}`,
        ].join('，'),
      )
    }
    const refused = (what: string) =>
      `${what}，401 unauthorized，固定 true，回显 false，读体 false，处理 0`
    expect(got).toEqual([
      refused('没有 Bearer 前缀'),
      refused('别的方案'),
      refused('只有前缀'),
      refused('前缀加空格'),
      refused('两个空格'),
      refused('值后多一段'),
      // 控制字符：中枢的 HTTP 解析层就拒绝了这条请求头，入口和认证都没碰到它。
      '控制字符，解析层 true，固定 true，回显 false，读体 false，处理 0',
      refused('制表符'),
      refused('非 ASCII'),
      refused('同名头两次（都有效）'),
      refused('同名头两次（一好一坏）'),
      // 超长值：解析层按请求头过大拒绝（431），没进入口。
      '超长值，解析层 true，固定 true，回显 false，读体 false，处理 0',
    ])
    // 正向对照：同样的报文换成标准写法，200 拿到清单；方案名不分大小写（RFC 7235），bearer、BEARER 与 Bearer 同样处理。
    for (const scheme of ['Bearer', 'bearer', 'BEARER']) {
      const ok = await counted(h, () =>
        rawHttp(h.hub.port, [
          request({
            port: h.hub.port,
            headers: [`Authorization: ${scheme} ${secret}`, ...json],
            body: LIST_TEXT,
          }),
        ]),
      )
      expect([scheme, ok.result.status, ok.handled, ok.bodyUsed]).toEqual([scheme, 200, 1, true])
    }
    // 方案名不分大小写不等于放宽凭据：小写前缀加无效值同样 401。
    const bad = await counted(h, () =>
      rawHttp(h.hub.port, [
        request({
          port: h.hub.port,
          headers: ['Authorization: bearer nope', ...json],
          body: LIST_TEXT,
        }),
      ]),
    )
    expect([bad.result.status, codeOf(bad.result), bad.bodyUsed, bad.handled]).toEqual([
      401,
      'unauthorized',
      false,
      0,
    ])
  })
})

/** 报文里的非 ASCII 字符按 UTF-8 写出（`request` 拼头时用 latin1，这里先转成 UTF-8 字节再按 latin1 读回）。 */
function latin1Safe(b: Buffer): Buffer {
  return Buffer.from(Buffer.from(b.toString('latin1'), 'utf8').toString('latin1'), 'latin1')
}

describe('路径变体：要么是入口并受全部检查，要么不是入口', () => {
  test('每个变体：带角色凭据、带 Origin、不带凭据三次；到了入口处理函数的，一定也过了来源检查与认证', async () => {
    const h = await start()
    const secret = roleSecret(AA)
    const targets = [
      '/v1/mcp',
      '/v1/mcp/',
      '/V1/MCP',
      '//v1/mcp',
      '/v1//mcp',
      '/v1/./mcp',
      '/v1/x/../mcp',
      '/v1/%6dcp',
      '/v1/%6Dcp',
      '/v1%2Fmcp',
      '/v1/mcp%2F',
      '/v1/mcp?x=1',
      '/v1/mcp#frag',
      '/v1/mcp;x',
      'http://127.0.0.1/v1/mcp',
    ]
    const lines: string[] = []
    const problems: string[] = []
    for (const target of targets) {
      const send = (headers: string[]) =>
        counted(h, () =>
          rawHttp(h.hub.port, [
            request({ port: h.hub.port, target, headers: [...headers, ...json], body: LIST_TEXT }),
          ]),
        )
      const role = await send([`Authorization: Bearer ${secret}`])
      const origin = await send([`Authorization: Bearer ${secret}`, 'Origin: http://evil.example'])
      const none = await send([])
      const entry = role.handled > 0
      if (entry) {
        // 是入口：三次都留下一条诊断记录（都过了来源检查那一层），带角色凭据的那次读了请求体、处理 1 次。
        expect([role.handled, role.traces, role.bodyUsed, origin.traces, none.traces]).toEqual([
          1,
          1,
          true,
          1,
          1,
        ])
        // 带 Origin 必须 403 origin_not_allowed，不带凭据必须 401，两者都不交给角色服务、不读请求体。
        if (
          origin.result.status !== 403 ||
          codeOf(origin.result) !== 'origin_not_allowed' ||
          origin.handled !== 0 ||
          origin.bodyUsed
        )
          problems.push(`${target} 到了入口却绕过了来源检查`)
        if (none.result.status !== 401 || none.handled !== 0 || none.bodyUsed)
          problems.push(`${target} 到了入口却绕过了认证`)
      } else if (origin.handled + none.handled > 0) {
        problems.push(`${target} 不是入口，却有请求交给了角色服务`)
      }
      lines.push(
        `${target} ${entry ? '入口' : '不是入口'} ${role.result.status}/${origin.result.status}/${none.result.status}`,
      )
    }
    expect(problems).toEqual([])
    // 记下每个变体实际落到哪里（Bun 先把 . 与 .. 段、百分号编码的字母规整掉，再交给路由）。
    expect(lines).toEqual([
      '/v1/mcp 入口 200/403/401',
      '/v1/mcp/ 不是入口 403/403/401',
      '/V1/MCP 不是入口 404/404/404',
      '//v1/mcp 不是入口 404/404/404',
      '/v1//mcp 不是入口 403/403/401',
      '/v1/./mcp 入口 200/403/401',
      '/v1/x/../mcp 入口 200/403/401',
      '/v1/%6dcp 入口 200/403/401',
      '/v1/%6Dcp 入口 200/403/401',
      '/v1%2Fmcp 不是入口 404/404/404',
      '/v1/mcp%2F 不是入口 403/403/401',
      '/v1/mcp?x=1 入口 200/403/401',
      '/v1/mcp#frag 入口 200/403/401',
      '/v1/mcp;x 不是入口 403/403/401',
      'http://127.0.0.1/v1/mcp 入口 200/403/401',
    ])
  })
})

describe('请求体长度与编码', () => {
  test('Content-Length 比实际小：不处理，回 400；多出的字节不会被当成第二个请求处理', async () => {
    const h = await start()
    const c = await counted(h, () =>
      rawHttp(
        h.hub.port,
        [
          Buffer.concat([
            request({
              port: h.hub.port,
              headers: [`Authorization: Bearer ${roleSecret(AA)}`, ...json, 'Content-Length: 10'],
            }),
            Buffer.from(LIST_TEXT),
          ]),
        ],
        // 一直看到对方关连接：多出的字节若被当成第二个请求处理，会多一个响应。
        { stopWhen: () => false },
      ),
    )
    // 入口按声明的 10 个字节读到坏 JSON 回 400 invalid_arguments，或中枢的解析层把多出的字节当坏请求回 400 并断开
    // （入口的异步响应来不及写出）：两种都是 400、只有一个响应，都不交给角色服务、不发内部请求。
    expect([c.result.status, c.handled, c.internal, c.result.responses, c.result.closed]).toEqual([
      400,
      0,
      0,
      1,
      true,
    ])
    // 正文是 `/v1` 错误信封时（入口回的），码只能是 invalid_arguments；解析层回的不是 JSON。
    if (codeOf(c.result) !== 'not-json') expect(codeOf(c.result) === 'invalid_arguments').toBe(true)
    expect(h.handled()).toBe(0)
    // 正向对照：长度写对的同一条请求 200。
    expect((await h.rpc(LIST)).status).toBe(200)
  })

  test('Content-Length 比实际大：一直等不到完整请求体，不处理、不回成功；断开后中枢照常', async () => {
    const h = await start()
    const c = await counted(h, () =>
      rawHttp(
        h.hub.port,
        [
          request({
            port: h.hub.port,
            headers: [
              `Authorization: Bearer ${roleSecret(AA)}`,
              ...json,
              `Content-Length: ${LIST_TEXT.length + 50}`,
            ],
            body: LIST_TEXT,
          }),
        ],
        { waitMs: 800 },
      ),
    )
    expect([c.result.status >= 200 && c.result.status < 300, c.handled, c.internal]).toEqual([
      false,
      0,
      0,
    ])
    // 正向对照：中枢照常处理下一条完整请求。
    expect((await h.rpc(LIST)).status).toBe(200)
  })

  test('Content-Length 与分块同时出现：按分块读（或解析层拒绝），只有一个响应，不会把夹带的字节当成第二个请求', async () => {
    const h = await start()
    const smuggled = `POST /v1/mcp HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${roleSecret(AA)}\r\nContent-Type: application/json\r\nAccept: ${ACCEPT}\r\nContent-Length: ${LIST_TEXT.length}\r\n\r\n${LIST_TEXT}`
    const chunk = `${Buffer.byteLength(LIST_TEXT).toString(16)}\r\n${LIST_TEXT}\r\n0\r\n\r\n`
    const c = await counted(h, () =>
      rawHttp(
        h.hub.port,
        [
          request({
            port: h.hub.port,
            headers: [
              `Authorization: Bearer ${roleSecret(AA)}`,
              ...json,
              'Transfer-Encoding: chunked',
              `Content-Length: ${chunk.length + smuggled.length}`,
            ],
            body: chunk + smuggled,
          }),
        ],
        { waitMs: 1500, stopWhen: () => false },
      ),
    )
    // 两种合规结果都可以：解析层拒绝（400、没交给入口），或按分块读出那一条 tools/list（200、处理 1 次）；
    // 夹带的第二个请求一定不被处理。
    const outcome =
      c.result.status === 400 && c.handled === 0
        ? '解析层拒绝'
        : c.result.status === 200 && c.handled === 1
          ? '按分块读'
          : `其他 ${c.result.status} ${c.handled}`
    // 看到对方关连接为止：只有一个响应；入口的诊断记录条数与结果对得上（拒绝 0 条、按分块读 1 条），没有内部请求。
    expect([
      ['解析层拒绝', '按分块读'].includes(outcome),
      c.result.closed,
      c.traces === (c.result.status === 200 ? 1 : 0),
      c.internal,
      c.result.responses,
    ]).toEqual([true, true, true, 0, 1])
  })

  test('慢速分块上传：超过 2 MiB 时就截停回 413，不等上传完；读到的字节不超过上限加一块', async () => {
    const h = await start()
    const size = 256 * 1024
    const chunks: Buffer[] = [
      request({
        port: h.hub.port,
        headers: [`Authorization: Bearer ${roleSecret(AA)}`, ...json, 'Transfer-Encoding: chunked'],
      }),
    ]
    for (let i = 0; i < 24; i++) {
      chunks.push(Buffer.from(`${size.toString(16)}\r\n${' '.repeat(size)}\r\n`))
    }
    chunks.push(Buffer.from('0\r\n\r\n'))
    const c = await counted(h, () => rawHttp(h.hub.port, chunks, { gapMs: 20, waitMs: 5000 }))
    const bytes = h.traces.at(-1)?.body_bytes ?? -1
    expect([
      c.result.status,
      codeOf(c.result),
      c.result.sentAll,
      bytes > MCP_BODY_MAX,
      bytes <= MCP_BODY_MAX + size,
      c.handled,
    ]).toEqual([413, 'body_too_large', false, true, true, 0])
  })

  test('Content-Encoding：不解压，声明了编码（gzip、明文却声明 gzip、编码列表）一律 415，请求体不读；identity、留空照常', async () => {
    const h = await start()
    const send = (encoding: string, body: string | Buffer) =>
      counted(h, () =>
        rawHttp(h.hub.port, [
          request({
            port: h.hub.port,
            headers: [
              `Authorization: Bearer ${roleSecret(AA)}`,
              ...json,
              `Content-Encoding: ${encoding}`,
            ],
            body,
          }),
        ]),
      )
    const gz = await send('gzip', gzipSync(LIST_TEXT))
    const plain = await send('gzip', LIST_TEXT)
    const br = await send('br', LIST_TEXT)
    const list = await send('identity, gzip', LIST_TEXT)
    const identity = await send('identity', LIST_TEXT)
    const upper = await send('IDENTITY', LIST_TEXT)
    const empty = await send('', LIST_TEXT)
    const row = (c: Awaited<ReturnType<typeof send>>) =>
      `${c.result.status} ${codeOf(c.result)} 读体 ${c.bodyUsed} 处理 ${c.handled}`
    expect([row(gz), row(plain), row(br), row(list)]).toEqual([
      '415 unsupported_media_type 读体 false 处理 0',
      '415 unsupported_media_type 读体 false 处理 0',
      '415 unsupported_media_type 读体 false 处理 0',
      '415 unsupported_media_type 读体 false 处理 0',
    ])
    // 没有声明压缩方式的三种写法照常：identity、大写、留空。
    expect([row(identity), row(upper), row(empty)]).toEqual([
      '200 undefined 读体 true 处理 1',
      '200 undefined 读体 true 处理 1',
      '200 undefined 读体 true 处理 1',
    ])
  })

  test('嵌套上千层的 JSON、单个接近上限的长字符串：不崩、不超时，按格式回结果；之后中枢照常', async () => {
    const h = await start()
    const depth = 5000
    const nested = `${'['.repeat(depth)}${']'.repeat(depth)}`
    const deepParams = `{"jsonrpc":"2.0","id":"deep-1","method":"tools/list","params":{"cursor":"c","x":${nested}}}`
    const deepArgs = `{"jsonrpc":"2.0","id":"deep-2","method":"tools/call","params":{"name":"task_list","arguments":{"x":${nested}}}}`
    const deepObject = `{"jsonrpc":"2.0","id":"deep-3","method":"tools/list","params":${'{"a":'.repeat(depth)}1${'}'.repeat(depth)}}`
    const long = JSON.stringify(
      callMsg('task_list', { workspace: 'x'.repeat(MCP_BODY_MAX - 200) }, 'long-1'),
    )
    expect(Buffer.byteLength(long) <= MCP_BODY_MAX).toBe(true)
    const got: string[] = []
    for (const [what, raw] of [
      ['参数里深层数组', deepParams],
      ['工具参数里深层数组', deepArgs],
      ['深层对象', deepObject],
      ['长字符串', long],
    ] as const) {
      const t0 = Date.now()
      const r = await h.rpc(null, { raw })
      let kind = `${r.status}`
      try {
        const doc = JSON.parse(r.text)
        kind += doc.error
          ? ` ${doc.error.code}`
          : doc.result?.isError
            ? ' 工具出错'
            : Array.isArray(doc.result?.tools)
              ? ' 成功'
              : ' 没有清单'
      } catch {
        kind += ' 不是 JSON'
      }
      got.push(
        `${what} ${kind} 快 ${Date.now() - t0 < 5000} 回显 ${r.text.includes('x'.repeat(1000))}`,
      )
    }
    expect(got).toEqual([
      '参数里深层数组 200 成功 快 true 回显 false',
      '工具参数里深层数组 200 工具出错 快 true 回显 false',
      '深层对象 200 成功 快 true 回显 false',
      '长字符串 200 工具出错 快 true 回显 false',
    ])
    expect((await h.rpc(LIST)).status).toBe(200)
  })
})

describe('调用过程中凭据与角色变化（外层认证之后、内部请求之前；下一次请求）', () => {
  test('凭据轮换：签发新凭据、撤销旧的；调用中撤销旧的，这次就被拒；下一次旧的 401、新的可用', async () => {
    const h = await start()
    const issued = await h.user('/v1/roles/aa/credentials', {})
    expect(issued.status === 200 || issued.status === 201).toBe(true)
    const fresh = issued.body.data.secret as string
    expect(typeof fresh === 'string' && fresh !== roleSecret(AA)).toBe(true)
    // 正向对照：轮换前旧的、新的都能用。
    const before = await Promise.all([
      h.rpc(callMsg('task_list')),
      h.rpc(callMsg('task_list'), { token: fresh }),
    ])
    expect(before.map((r) => [r.status, toolDoc(r.json()).isError])).toEqual([
      [200, false],
      [200, false],
    ])
    h.setInternal(async (request, next) => {
      if (request.headers.get('authorization') === `Bearer ${roleSecret(AA)}`) {
        const res = await h.user(`/v1/role-credentials/${credId(AA)}/revoke`, {})
        if (res.status !== 200) throw new Error('撤销失败')
      }
      return next(request)
    })
    try {
      const during = toolDoc((await h.rpc(callMsg('task_list'))).json())
      expect([during.isError, during.body.error?.code]).toEqual([true, 'unauthorized'])
    } finally {
      h.setInternal(undefined)
    }
    const oldNext = await h.rpc(LIST)
    const freshNext = await h.rpc(callMsg('task_list'), { token: fresh })
    expect([
      oldNext.status,
      oldNext.json().error.code,
      freshNext.status,
      toolDoc(freshNext.json()).isError,
    ]).toEqual([401, 'unauthorized', 200, false])
  })

  test('调用中删掉角色文件：这次 role_unavailable；下一次 403 role_unavailable（固定说明）', async () => {
    const h = await start()
    expect(toolDoc((await h.rpc(callMsg('task_list'))).json()).isError).toBe(false)
    h.setInternal(async (request, next) => {
      rmSync(principalPath(h.home, 'aa'), { force: true })
      return next(request)
    })
    try {
      const during = toolDoc((await h.rpc(callMsg('task_list'))).json())
      expect([during.isError, during.body.error?.code]).toEqual([true, 'role_unavailable'])
    } finally {
      h.setInternal(undefined)
    }
    const next = await h.rpc(LIST)
    expect([
      next.status,
      next.json().error.code,
      next.json().error.message === ENTRY_AUTH_TEXT.role_unavailable,
    ]).toEqual([403, 'role_unavailable', true])
    // 正向对照：别的角色照常。
    expect((await h.rpc(LIST, { token: roleSecret(BB) })).status).toBe(200)
  })

  test('调用中把角色移出项目：这次读那张任务 not_found；下一次列表里没有它、读它 not_found；正向对照移出前读得到', async () => {
    const h = await start()
    const created = await h.user('/v1/delivery-tasks', { goal: '整理周报', workspace: 'ws/demo' })
    const id = created.body.data.task.id as string
    expect(toolDoc((await h.rpc(callMsg('task_show', { id }))).json()).isError).toBe(false)
    h.setInternal(async (request, next) => {
      const res = await h.user('/v1/roles/aa', { workspaces: ['ws/demo-other'] })
      if (res.status !== 200) throw new Error('改项目失败')
      return next(request)
    })
    try {
      const during = toolDoc((await h.rpc(callMsg('task_show', { id }))).json())
      expect([during.isError, during.body.error?.code]).toEqual([true, 'not_found'])
    } finally {
      h.setInternal(undefined)
    }
    const list = toolDoc((await h.rpc(callMsg('task_list'))).json())
    const show = toolDoc((await h.rpc(callMsg('task_show', { id }))).json())
    expect([
      list.isError,
      (list.body.data.tasks as { id: string }[]).some((t) => t.id === id),
      show.body.error?.code,
    ]).toEqual([false, false, 'not_found'])
  })
})

describe('带 Origin 时与凭据无关', () => {
  test('有效、无效、没有凭据三种：状态码、响应头（除日期）、正文逐字节相同；没有 Access-Control-*；OPTIONS 预检同样拒绝', async () => {
    const h = await start()
    const send = (auth: string[], method = 'POST', extra: string[] = []) =>
      rawHttp(h.hub.port, [
        request({
          port: h.hub.port,
          method,
          headers: [...auth, ...json, 'Origin: http://evil.example', ...extra],
          ...(method === 'POST' ? { body: LIST_TEXT } : {}),
        }),
      ])
    const replies = [
      await send([`Authorization: Bearer ${roleSecret(AA)}`]),
      await send(['Authorization: Bearer nope']),
      await send([]),
    ]
    const shape = (r: RawReply) =>
      JSON.stringify({
        status: r.status,
        headers: r.headers.filter(([k]) => k !== 'date').sort(),
        body: r.body.toString('base64'),
      })
    const [a, b, c] = replies.map(shape)
    expect([a === b, b === c, replies[0]?.status, codeOf(replies[0] as RawReply)]).toEqual([
      true,
      true,
      403,
      'origin_not_allowed',
    ])
    const preflight = await send([], 'OPTIONS', [
      'Access-Control-Request-Method: POST',
      'Access-Control-Request-Headers: authorization',
    ])
    expect([preflight.status, codeOf(preflight)]).toEqual([403, 'origin_not_allowed'])
    const ac = [...replies, preflight].flatMap((r) =>
      r.headers.filter(([k]) => k.startsWith('access-control-')),
    )
    expect(ac.length).toBe(0)
  })

  test('带 Origin 时认证函数一次都不调用（数调用次数）；不带 Origin 时会调用（正向对照）', async () => {
    let authenticate = 0
    let principals = 0
    const tokens: BoundTokenLookup = {
      authenticate: () => {
        authenticate++
        return null
      },
      active: () => null,
    }
    // 数认证中间件本身进了几次：没有凭据时它在查令牌之前就返回，只数令牌查询数不到。
    let entered = 0
    const make = serverAuth.hubAuth
    const spy = spyOn(serverAuth, 'hubAuth').mockImplementation((options) => {
      const handler = make(options)
      return (c, next) => {
        entered++
        return handler(c, next)
      }
    })
    const app = (() => {
      try {
        return createHubApp({
          home: '/nonexistent-raindown-home',
          token: `user-${crypto.randomUUID()}`,
          tokens: tokens as never,
          principals: async () => {
            principals++
            throw new Error('不该读角色文件')
          },
        })
      } finally {
        spy.mockRestore()
      }
    })()
    const send = (auth: string | null, origin: boolean) =>
      app.fetch(
        new Request('http://127.0.0.1/v1/mcp', {
          method: 'POST',
          headers: {
            ...(auth ? { Authorization: auth } : {}),
            'Content-Type': 'application/json',
            Accept: ACCEPT,
            ...(origin ? { Origin: 'http://evil.example' } : {}),
          },
          body: LIST_TEXT,
        }),
      )
    for (const auth of [`Bearer ${roleSecret(AA)}`, 'Bearer nope', null]) {
      const r = await send(auth, true)
      expect(r.status).toBe(403)
    }
    expect([entered, authenticate, principals]).toEqual([0, 0, 0])
    // 正向对照：不带 Origin，带令牌的两次都进了认证中间件、都查了令牌。
    await send(`Bearer ${roleSecret(AA)}`, false)
    await send('Bearer nope', false)
    expect([entered, authenticate]).toEqual([2, 2])
  })
})
