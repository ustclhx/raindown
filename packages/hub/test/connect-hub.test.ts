import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import * as next from '@modelcontextprotocol/client'
import * as v1 from '@modelcontextprotocol/sdk/client/index.js'
import * as v1http from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { ConnectBackend } from '../src/connect/index.ts'
import type { RunHubOptions } from '../src/index.ts'
import { type DirectRequest, directRequest } from '../src/net/direct.ts'
import { behindProxy, NEW, REDIRECT, SESSION } from './connect-rig.ts'
import { type ConnectStart, startConnectHub } from './connect-start.ts'
import { type EntryHub, type RpcDoc, toolDoc } from './mcp-entry-fixtures.ts'
import { cleanRoots } from './roles-fixtures.ts'

/**
 * 真的中枢加官方开发包的客户端（add-bot-connect D3）：两种登记、两版协议四种组合都登录得上、领得到试单。
 * 使用者那一头的点击由测试直接调登录后端。
 */

setDefaultTimeout(60_000)
const roots: string[] = []
const hubs: EntryHub[] = []
const servers: Server[] = []
afterEach(async () => {
  for (const h of hubs.splice(0)) await h.hub.stop()
  for (const s of servers.splice(0)) s.close()
  cleanRoots(roots)
})

const DOC_URL = 'https://client.example/oauth/client.json'
const start = (...o: ConnectStart) => startConnectHub(roots, hubs, ...o)

/** 元数据文档由本机的假服务给：域名"解析"成公网地址、核对通过之后才接过来。 */
async function documentServer(): Promise<NonNullable<RunHubOptions['connect']>> {
  const server = createServer((_q, r) => {
    r.writeHead(200, { 'Content-Type': 'application/json' })
    r.end(
      JSON.stringify({
        client_id: DOC_URL,
        client_name: 'Official Client',
        redirect_uris: ['http://127.0.0.1/callback'],
        token_endpoint_auth_method: 'none',
      }),
    )
  })
  servers.push(server)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const { port } = server.address() as AddressInfo
  return {
    resolve: async () => [{ address: '93.184.216.34', family: 4 }],
    request: <T>({ lookup, ...rest }: DirectRequest<T>) =>
      new Promise<T>((resolve) => {
        lookup?.(rest.url.hostname, {}, (err) =>
          resolve(
            err
              ? rest.error(err)
              : directRequest({ ...rest, url: new URL(`http://127.0.0.1:${port}/`) }),
          ),
        )
      }),
  }
}

/** 开发包要的那几个存取，全放在内存里。 */
function provider(byDocument: boolean) {
  const kept: { client?: unknown; tokens?: unknown; verifier?: string; url?: URL } = {}
  return {
    kept,
    redirectUrl: REDIRECT,
    ...(byDocument ? { clientMetadataUrl: DOC_URL } : {}),
    clientMetadata: {
      client_name: 'Official Client',
      redirect_uris: [REDIRECT],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    },
    state: () => 'demo-state',
    clientInformation: () => kept.client as never,
    saveClientInformation: (c: unknown) => {
      kept.client = c
    },
    tokens: () => kept.tokens as never,
    saveTokens: (t: unknown) => {
      kept.tokens = t
    },
    redirectToAuthorization: (url: URL) => {
      kept.url = url
    },
    saveCodeVerifier: (v: string) => {
      kept.verifier = v
    },
    codeVerifier: () => kept.verifier ?? '',
  }
}

/** 使用者那一头：打开客户端给的网址、批准，返回回跳地址里的参数。 */
async function approveIn(
  backend: ConnectBackend,
  url: URL,
  verified_host: string | null,
): Promise<URLSearchParams> {
  const res = await fetch(url, { redirect: 'manual' })
  const id = /^\/ui\/connect\/requests\/([\w-]+)$/.exec(res.headers.get('location') ?? '')?.[1]
  if (!id) throw new Error(`没有到批准页：${res.headers.get('location')}`)
  // 名字是自称的；核对过的主机名只有元数据文档才有。
  expect(backend.service.request(id, SESSION)?.client).toEqual({
    name: 'Official Client',
    verified_host,
  })
  const done = await backend.service.approve(id, NEW, SESSION)
  if (!done.ok || done.data.next.kind !== 'redirect') throw new Error('没有批准')
  return new URL(done.data.next.url).searchParams
}

interface Session {
  connect(): Promise<void>
  finish(params: URLSearchParams): Promise<void>
  instructions(): string | undefined
  tools(): Promise<unknown[]>
  call(name: string, args: Record<string, unknown>): Promise<RpcDoc>
  close(): Promise<void>
}
/** 旧版用现在装着的开发包，新版用另一个包：每次连接都新建，和真的客户端一样。 */
const CLIENTS: Record<string, (url: URL, auth: ReturnType<typeof provider>) => Session> = {
  旧版: (url, auth) => {
    let transport = new v1http.StreamableHTTPClientTransport(url, { authProvider: auth as never })
    let client = new v1.Client({ name: 'demo', version: '1' })
    return {
      connect: () => client.connect(transport as never),
      async finish(params) {
        await transport.finishAuth(params.get('code') as string)
        transport = new v1http.StreamableHTTPClientTransport(url, { authProvider: auth as never })
        client = new v1.Client({ name: 'demo', version: '1' })
      },
      instructions: () => client.getInstructions(),
      tools: async () => (await client.listTools()).tools,
      call: async (name, args) => ({ result: await client.callTool({ name, arguments: args }) }),
      close: () => client.close(),
    }
  },
  新版: (url, auth) => {
    const open = () => ({
      transport: new next.StreamableHTTPClientTransport(url, { authProvider: auth as never }),
      client: new next.Client(
        { name: 'demo', version: '1' },
        { versionNegotiation: { mode: { pin: '2026-07-28' } } },
      ),
    })
    let now = open()
    return {
      connect: () => now.client.connect(now.transport),
      async finish(params) {
        // 新版要求核对回跳里的 iss，由开发包自己做。
        await now.transport.finishAuth(params)
        now = open()
      },
      instructions: () => now.client.getInstructions(),
      tools: async () => (await now.client.listTools()).tools,
      call: async (name, args) => ({
        result: await now.client.callTool({ name, arguments: args }),
      }),
      close: () => now.client.close(),
    }
  },
}

for (const byDocument of [true, false]) {
  test(`官方客户端：${byDocument ? '元数据文档' : '动态登记'}，新旧两版都能登录、列工具、领到试单`, async () => {
    const { h, backend, client } = await start(byDocument ? await documentServer() : {})
    const lists: unknown[][] = []
    for (const make of Object.values(CLIENTS)) {
      const code = await client.address()
      const auth = provider(byDocument)
      const session = make(new URL(client.urlOf(code)), auth)
      await expect(session.connect()).rejects.toThrow()
      const url = auth.kept.url as URL
      expect(url.searchParams.get('client_id') === DOC_URL).toBe(byDocument)
      expect(url.searchParams.get('resource')).toBe(client.urlOf(code))
      const params = await approveIn(backend, url, byDocument ? 'client.example' : null)
      expect([params.get('state'), params.get('iss')]).toEqual(['demo-state', h.hub.url])
      await session.finish(params)
      await session.connect()
      expect(session.instructions()).toContain('有活先 task_claim')
      lists.push(await session.tools())

      // 试单在发令牌之前就建好了，绑定的就是这份凭据，它领得到。
      const role = backend.service.address(code)?.role as string
      const [login] = backend.service.logins(role)
      expect(login?.client_name).toBe('Official Client')
      const trial = await h.user(`/v1/roles/${role}/trials/${login?.trial_run_id}`)
      const id = trial.body.data.main_task_id as string
      const task = await h.user(`/v1/tasks/${id}`)
      expect(JSON.stringify(task.body)).toContain(login?.credential_id as string)
      const claimed = toolDoc(await session.call('task_claim', { id }))
      expect([claimed.isError, claimed.body.ok]).toEqual([false, true])
      await session.close()
    }
    const [old, modern] = lists
    expect((old as { name: string }[]).length).toBeGreaterThan(0)
    expect(modern).toEqual(old as unknown[])
  })
}

test('找不到令牌：走完登录、续期、出错、撤销，数据目录、日志、接口返回里都搜不到用过的任何一个值', async () => {
  const logs: string[] = []
  const log = (...a: unknown[]) => void logs.push(JSON.stringify(a))
  const { h, backend, client } = await start({}, { logger: { info: log, warn: log } })
  const secrets = new Set<string>()
  const a = await client.signIn()
  for (const s of [a.grant, a.access, a.refresh, a.asked.verifier]) secrets.add(s)
  const renewed = await client.refresh(a.asked, a.refresh)
  secrets.add(renewed.body.access_token).add(renewed.body.refresh_token)
  expect(await client.call(renewed.body.access_token, a.code)).toBe(200)

  const device = await client.post('/oauth/device_authorization', {
    client_id: a.asked.client_id,
    resource: client.urlOf(await client.address()),
  })
  secrets.add(device.body.device_code).add(device.body.user_code)
  // 出错的几种：重复使用、把令牌放进网址、放错位置。
  expect((await client.refresh(a.asked, a.refresh)).status).toBe(400)
  const errors = [
    await client.http(`/v1/mcp/${a.access.slice(0, 10)}?access_token=${a.access}`),
    await client.http(`/oauth/authorize?code=${a.grant}&state=${a.refresh}`),
    await client.redeem(a.asked, a.grant),
  ]
  const shown = [
    await h.user(`/v1/roles/${a.role}`),
    await h.user('/v1/hub/tokens'),
    await h.user('/v1/tasks'),
    backend.service.logins(a.role),
  ]
  const b = await client.signIn()
  for (const s of [b.grant, b.access, b.refresh]) secrets.add(s)
  await backend.service.disconnectAll(b.role)
  await h.hub.stop()
  hubs.splice(0)

  const files: string[] = []
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) walk(path)
      else files.push(readFileSync(path, 'latin1'))
    }
  }
  walk(h.home)
  // 正向对照：确实读到了那两份文件。
  expect(files.some((f) => f.includes(a.credential))).toBe(true)
  const outside = [
    ...logs,
    JSON.stringify(shown),
    ...errors.map((e) => `${e.text}${JSON.stringify([...e.headers])}`),
  ]
  const leaked = [...secrets].filter((s) => [...files, ...outside].some((text) => text.includes(s)))
  expect(leaked.length).toBe(0)
  expect(secrets.size).toBe(11)
})

test('重启整个中枢：没撤销的令牌照常能用，撤销的仍然不行', async () => {
  const { h, backend, client } = await start()
  const a = await client.signIn()
  const b = await client.signIn()
  await backend.service.disconnectAll(b.role)
  const { port } = h.hub
  await h.hub.stop()
  hubs.splice(0)
  const { runHub } = await import('../src/index.ts')
  const again = await runHub({
    home: h.home,
    port,
    logger: { info() {}, warn() {} },
    secrets: { watch: false },
    inbox: { watch: false, channels: [] },
    connect: { resolve: behindProxy },
  })
  if (!again.ok) throw new Error(again.error.message)
  hubs.push({ ...h, hub: again.data })
  expect(await client.call(a.access, a.code)).toBe(200)
  expect(await client.call(b.access, b.code)).toBe(401)
})
