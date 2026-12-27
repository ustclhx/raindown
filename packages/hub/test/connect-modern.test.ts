import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createRoleMcpServer } from '@raindown/mcp'
import { hubClient } from './connect-rig.ts'
import { startConnectHub } from './connect-start.ts'
import { AA, ACCEPT, type EntryHub, type RpcDoc, toolDoc } from './mcp-entry-fixtures.ts'
import { cleanRoots, roleSecret } from './roles-fixtures.ts'

/**
 * 新版协议 2026-07-28 的头部核对（add-bot-connect D10）：手填入口和专用地址同一套结果。
 */

setDefaultTimeout(60_000)
const roots: string[] = []
const hubs: EntryHub[] = []
afterEach(async () => {
  for (const h of hubs.splice(0)) await h.hub.stop()
  cleanRoots(roots)
})

const V = '2026-07-28'
const META = 'io.modelcontextprotocol/'
const base = {
  [`${META}protocolVersion`]: V,
  [`${META}clientCapabilities`]: {},
  [`${META}clientInfo`]: { name: 'demo', version: '1' },
}
interface Sent {
  method: string
  params?: Record<string, unknown>
  meta?: Record<string, unknown>
  headers?: Record<string, string | null>
}
const MARK = 'zz-not-echoed'
const b64 = (s: string) => `=?base64?${Buffer.from(s).toString('base64')}?=`

/** 对着一个地址发请求：`post` 是原样的一条（旧版就用它），`send` 补齐新版要的头和 `_meta`。 */
function caller(url: string, token: string) {
  const post = async (body: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: ACCEPT,
        ...headers,
      },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })
    const text = await res.text()
    expect(text).not.toContain(MARK)
    return { status: res.status, text, body: (text ? JSON.parse(text) : {}) as RpcDoc }
  }
  const send = ({ method, params = {}, meta = {}, headers = {} }: Sent) => {
    const all: Record<string, string | null> = {
      'MCP-Protocol-Version': V,
      'Mcp-Method': method,
      ...(typeof params.name === 'string' ? { 'Mcp-Name': params.name } : {}),
      ...headers,
    }
    return post(
      { jsonrpc: '2.0', id: 7, method, params: { ...params, _meta: { ...base, ...meta } } },
      Object.fromEntries(Object.entries(all).filter((e): e is [string, string] => e[1] !== null)),
    )
  }
  return { post, send }
}

test('两个地址同一套：三个方法、头和正文不一致、版本不认识、没有的方法、参数不对、通知、坏正文', async () => {
  const logs: string[] = []
  const log = (...a: unknown[]) => void logs.push(JSON.stringify(a))
  const { h, backend } = await startConnectHub(
    roots,
    hubs,
    {},
    { logger: { info: log, warn: log } },
  )
  const signed = await hubClient(h.hub.url, backend).signIn()
  const places = [
    { path: '/v1/mcp', token: roleSecret(AA) },
    { path: `/v1/mcp/${signed.code}`, token: signed.access },
  ]
  for (const at of places) {
    const { post, send } = caller(`${h.hub.url}${at.path}`, at.token)
    const list = { method: 'tools/call', params: { name: 'task_list', arguments: {} } }

    const found = await send({ method: 'server/discover' })
    expect([found.status, found.body.id]).toEqual([200, 7])
    expect(found.body.result).toMatchObject({
      resultType: 'complete',
      ttlMs: 0,
      cacheScope: 'private',
      instructions: expect.stringContaining('有活先 task_claim'),
    })
    expect(found.body.result.supportedVersions).toContain(V)
    expect(found.body.result.supportedVersions).toContain('2025-11-25')

    const modern = await send({ method: 'tools/list' })
    expect(modern.body.result).toMatchObject({ resultType: 'complete', ttlMs: 0 })
    const legacy = await post({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, {})
    expect(modern.body.result.tools).toEqual(legacy.body.result.tools)
    expect(legacy.body.result.resultType).toBeUndefined()

    for (const name of ['task_list', b64('task_list')]) {
      const r = await send({ ...list, headers: { 'Mcp-Name': name } })
      expect([r.status, r.body.result?.resultType, r.body.result?.isError ?? false]).toEqual([
        200,
        'complete',
        false,
      ])
    }

    const before = h.internal.length
    const no: [string, Sent, number, number][] = [
      ['没带版本头', { ...list, headers: { 'MCP-Protocol-Version': null } }, 400, -32020],
      ['版本头是旧版', { ...list, headers: { 'MCP-Protocol-Version': '2025-11-25' } }, 400, -32020],
      ['正文没有版本', { ...list, meta: { [`${META}protocolVersion`]: undefined } }, 400, -32020],
      ['没带方法头', { ...list, headers: { 'Mcp-Method': null } }, 400, -32020],
      ['方法头不一致', { ...list, headers: { 'Mcp-Method': 'tools/list' } }, 400, -32020],
      ['没带名字头', { ...list, headers: { 'Mcp-Name': null } }, 400, -32020],
      ['名字头不一致', { ...list, headers: { 'Mcp-Name': MARK } }, 400, -32020],
      ['编码后的名字不一致', { ...list, headers: { 'Mcp-Name': b64(MARK) } }, 400, -32020],
      ['清单请求多带了名字', { method: 'tools/list', headers: { 'Mcp-Name': MARK } }, 400, -32020],
      ['编码不成立', { ...list, headers: { 'Mcp-Name': '=?base64?/w==?=' } }, 400, -32020],
      [
        '不认识的版本',
        {
          ...list,
          meta: { [`${META}protocolVersion`]: MARK },
          headers: { 'MCP-Protocol-Version': V },
        },
        400,
        -32022,
      ],
      ['没有的方法', { method: 'ping' }, 404, -32601],
      ['没有的方法带标记', { method: MARK }, 404, -32601],
      ['没写能力', { ...list, meta: { [`${META}clientCapabilities`]: undefined } }, 400, -32602],
      ['客户端信息不对', { ...list, meta: { [`${META}clientInfo`]: MARK } }, 400, -32602],
      ['没写工具名', { method: 'tools/call' }, 400, -32602],
    ]
    for (const [why, sent, status, code] of no) {
      const r = await send(sent)
      expect([why, r.status, r.body.error?.code]).toEqual([why, status, code])
      if (code === -32022) expect(r.body.error.data.supported).toContain(V)
    }

    const note = await post(
      { jsonrpc: '2.0', method: 'notifications/cancelled', params: { _meta: base } },
      { 'MCP-Protocol-Version': V, 'Mcp-Method': 'notifications/cancelled' },
    )
    expect([note.status, note.text]).toEqual([202, ''])
    // 通知也核对：方法不一致、版本头不一致、只有头是新版。
    for (const [params, headers] of [
      [{ _meta: base }, { 'MCP-Protocol-Version': V, 'Mcp-Method': 'tools/call' }],
      [{ _meta: base }, { 'Mcp-Method': 'notifications/cancelled' }],
      [{}, { 'MCP-Protocol-Version': V }],
    ] as [object, Record<string, string>][]) {
      const r = await post({ jsonrpc: '2.0', method: 'notifications/cancelled', params }, headers)
      expect([r.status, r.body.error?.code]).toEqual([400, -32020])
    }

    // 超过 2 MiB、坏 JSON、批量数组：两个地址结果相同。
    const bad = ['x'.repeat(3 * 1024 * 1024), '{', '[]']
    const got: [number, string][] = []
    for (const body of bad) {
      const r = await post(body)
      got.push([r.status, r.body.error.code])
    }
    expect(got).toEqual([
      [413, 'body_too_large'],
      [400, 'invalid_arguments'],
      [400, 'invalid_arguments'],
    ])
    // 上面这些一个工具也没有执行。
    expect(h.internal.length).toBe(before)
  }
  expect(logs.join('')).not.toContain(MARK)
})

test('同一套工具：读、参数错误、不认识的工具逐字节相同；领取和交结果换掉编号与时间后相同', async () => {
  const runs: Record<'modern' | 'legacy', { same: string[]; written: string[]; ids: string[] }> = {
    modern: { same: [], written: [], ids: [] },
    legacy: { same: [], written: [], ids: [] },
  }
  for (const kind of ['modern', 'legacy'] as const) {
    const { h } = await startConnectHub(roots, hubs)
    const { post, send } = caller(`${h.hub.url}/v1/mcp`, roleSecret(AA))
    const call = async (name: string, args: Record<string, unknown>) => {
      const params = { name, arguments: args }
      const r =
        kind === 'modern'
          ? await send({ method: 'tools/call', params })
          : await post({ jsonrpc: '2.0', id: 7, method: 'tools/call', params })
      expect(r.status).toBe(200)
      return toolDoc(r.body)
    }
    const { same, written, ids } = runs[kind]
    const text = (d: { isError: boolean; text: string }) => `${d.isError} ${d.text}`
    same.push(
      text(await call('task_show', { id: 't_20260101_000000' })),
      text(await call('raindown_report', { id: 5 })),
      text(await call(MARK, {})),
    )
    const made = await h.user('/v1/delivery-tasks', { goal: '整理周报', workspace: 'ws/demo' })
    const id = made.body.data.task.id as string
    const claimed = await call('task_claim', { id })
    const claim_id = claimed.body.data.claim.claim_id as string
    const done = await call('raindown_report', {
      id,
      claim_id,
      status: 'ready',
      summary: '整理好了',
      fields: { output: '周报正文' },
    })
    expect([claimed.isError, done.isError]).toEqual([false, false])
    ids.push(id, claim_id)
    // 编号和时间每次不同，其余一个字也不能差。
    const plain = (s: string) =>
      s
        .replaceAll(id, '<task>')
        .replaceAll(claim_id, '<claim>')
        .replace(/"s-[0-9a-f]{16}"/g, '"<submission>"')
        .replace(/\d{4}-\d\d-\d\dT[\d:.]+(Z|[+-]\d\d:\d\d)/g, '<time>')
    written.push(plain(claimed.text), plain(done.text))
  }
  const { modern, legacy } = runs
  expect(modern.same).toEqual(legacy.same)
  expect(modern.written).toEqual(legacy.written)
  expect(modern.ids[1]).not.toBe(legacy.ids[1])
  for (const { ids } of [modern, legacy]) expect(ids[1]).toMatch(/^[\w-]{8,}$/)
})

test('服务说明：旧版、新版、本机会话三处逐字相同', async () => {
  const { h } = await startConnectHub(roots, hubs)
  const { post, send } = caller(`${h.hub.url}/v1/mcp`, roleSecret(AA))
  const init = {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'demo', version: '1' },
  }
  const legacy = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: init })
  const modern = await send({ method: 'server/discover' })
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'demo', version: '1' })
  const server = createRoleMcpServer({ home: h.home, role: 'aa' })
  await Promise.all([client.connect(clientSide), server.connect(serverSide)])
  const local = client.getInstructions()
  await client.close()
  expect(local).toContain('有活先 task_claim')
  expect([legacy.body.result.instructions, modern.body.result.instructions]).toEqual([local, local])
})
