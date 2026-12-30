import { readFileSync } from 'node:fs'
import { connect, type Socket } from 'node:net'
import { raindownPaths } from '@raindown/core'
import { handleRoleMcpHttp } from '@raindown/mcp'
import { type RunHubOptions, type RunningHub, runHub } from '../src/index.ts'
import type { McpEntryOptions, McpEntryTrace } from '../src/mcp-entry/index.ts'
import {
  credId,
  roleHome,
  roleRecord,
  roleSecret,
  writePrincipal,
  writeRegistry,
} from './roles-fixtures.ts'

/**
 * MCP 网络入口测试（add-bot-access 第 2 节）共用的真实中枢：角色 aa（凭据 2）、bb（凭据 3）都在 ws/demo，
 * 注入诊断记录、内部请求包装（可替换）与交给角色服务的计数。时间用调用方给的时钟。
 */

export const AA = 2
export const BB = 3
export const ACCEPT = 'application/json, text/event-stream'

export interface EntryHub {
  hub: RunningHub
  home: string
  userToken: string
  /** 每个 `/v1/mcp` 请求的诊断记录。 */
  traces: McpEntryTrace[]
  /** 进程内的内部请求（方法、路径、凭据是否等于外层、预期角色）。 */
  internal: { method: string; path: string; bearer: string; expectRole: string | null }[]
  /** 交给角色服务的次数。 */
  handled(): number
  /** 替换内部请求的包装（测试里注入失败、挂起、撤销）；传 undefined 恢复直通。 */
  setInternal(fn: McpEntryOptions['internalFetch']): void
  /** 替换角色服务的处理（让开发包或传输抛错）；传 undefined 恢复。 */
  setHandle(fn: McpEntryOptions['handle']): void
  /** 发一条 MCP 消息（缺省角色 aa 的凭据、双 Accept、JSON）。 */
  rpc(
    body: unknown,
    o?: {
      token?: string | null
      headers?: Record<string, string>
      raw?: string | ReadableStream<Uint8Array>
    },
  ): Promise<{ status: number; headers: Headers; text: string; json: () => RpcDoc }>
  /** 本人请求 `/v1`。 */
  user(path: string, body?: unknown): Promise<{ status: number; body: RpcDoc }>
}

// biome-ignore lint/suspicious/noExplicitAny: 测试里逐层读任意形状的响应
export type RpcDoc = Record<string, any>

export async function startEntryHub(
  roots: string[],
  o: {
    principals?: Record<string, Record<string, unknown>>
    registry?: Record<string, unknown>[]
    hub?: Partial<RunHubOptions>
    /** 启动中枢之前对数据目录做的准备（例如放一个密钥库文件）。 */
    beforeStart?: (home: string) => void | Promise<void>
  } = {},
): Promise<EntryHub> {
  const home = await roleHome(roots, 'raindown-mcp-entry-')
  await o.beforeStart?.(home)
  for (const [id, over] of Object.entries(
    o.principals ?? {
      aa: { name: '网络入口', kind: 'automated', workspaces: ['ws/demo'], max_active: 20 },
      bb: { name: '另一个', kind: 'automated', workspaces: ['ws/demo'], max_active: 20 },
    },
  )) {
    writePrincipal(home, id, over)
  }
  writeRegistry(
    home,
    o.registry ?? [roleRecord(AA, 'aa', 'automated'), roleRecord(BB, 'bb', 'automated')],
  )
  const traces: McpEntryTrace[] = []
  const internal: EntryHub['internal'] = []
  let wrap: McpEntryOptions['internalFetch']
  let handle: McpEntryOptions['handle']
  let handled = 0
  const started = await runHub({
    home,
    port: 0,
    logger: { info() {}, warn() {} },
    secrets: { watch: false },
    inbox: { watch: false, channels: [] },
    ...o.hub,
    mcpEntry: {
      trace: (r) => traces.push(r),
      internalFetch: (request, next) => {
        const url = new URL(request.url)
        const bearer = /^Bearer (\S+)$/.exec(request.headers.get('authorization') ?? '')?.[1] ?? ''
        internal.push({
          method: request.method,
          path: `${url.pathname}${url.search}`,
          bearer,
          expectRole: request.headers.get('x-raindown-expect-role'),
        })
        return wrap ? wrap(request, next) : next(request)
      },
      handle: (request, opts) => {
        handled++
        return (handle ?? handleRoleMcpHttp)(request, opts)
      },
    },
  })
  if (!started.ok) throw new Error(started.error.message)
  const hub = started.data
  const userToken = readFileSync(raindownPaths(home).hubToken, 'utf8').trim()
  return {
    hub,
    home,
    userToken,
    traces,
    internal,
    handled: () => handled,
    setInternal: (fn) => {
      wrap = fn
    },
    setHandle: (fn) => {
      handle = fn
    },
    rpc: async (body, ro = {}) => {
      const token = ro.token === undefined ? roleSecret(AA) : ro.token
      const res = await fetch(`${hub.url}/v1/mcp`, {
        method: 'POST',
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          'Content-Type': 'application/json',
          Accept: ACCEPT,
          ...ro.headers,
        },
        body: ro.raw ?? JSON.stringify(body),
      })
      const text = await res.text()
      return { status: res.status, headers: res.headers, text, json: () => JSON.parse(text) }
    },
    user: async (path, body) => {
      const res = await fetch(`${hub.url}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      return { status: res.status, body: (await res.json()) as RpcDoc }
    },
  }
}

/** `tools/call` 的消息。 */
export const callMsg = (
  name: string,
  args: Record<string, unknown> = {},
  id: string | number = 1,
) => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: { name, arguments: args },
})

/** 工具结果的正文（唯一一段 text 解析成 JSON）与是否出错。 */
export function toolDoc(doc: RpcDoc): { isError: boolean; text: string; body: RpcDoc } {
  const text = doc.result?.content?.[0]?.text
  if (typeof text !== 'string') throw new Error('不是工具结果')
  return { isError: doc.result.isError === true, text, body: JSON.parse(text) }
}

export { credId, roleSecret }

/** 在同一个套接字上依次发 HTTP/1.1 请求（keep-alive），按 Content-Length 读完每个响应。 */
export function keepAliveClient(port: number) {
  const socket: Socket = connect(port, '127.0.0.1')
  let buffer = Buffer.alloc(0)
  let waiter: (() => void) | undefined
  socket.on('data', (d: Buffer) => {
    buffer = Buffer.concat([buffer, d])
    waiter?.()
  })
  const ready = new Promise<void>((r) => socket.once('connect', () => r()))
  return {
    socket,
    /** 已收到、还没被读走的字节数（证明没有多出来的响应）。 */
    pending: () => buffer.length,
    async send(
      token: string,
      body: unknown,
    ): Promise<{ status: number; text: string; at: number }> {
      await ready
      const payload = Buffer.from(JSON.stringify(body))
      socket.write(
        [
          'POST /v1/mcp HTTP/1.1',
          `Host: 127.0.0.1:${port}`,
          `Authorization: Bearer ${token}`,
          'Content-Type: application/json',
          `Accept: ${ACCEPT}`,
          'Connection: keep-alive',
          `Content-Length: ${payload.length}`,
          '',
          '',
        ].join('\r\n'),
      )
      socket.write(payload)
      for (;;) {
        const end = buffer.indexOf('\r\n\r\n')
        if (end >= 0) {
          const head = buffer.subarray(0, end).toString()
          const length = Number(/content-length: *(\d+)/i.exec(head)?.[1] ?? 0)
          if (buffer.length >= end + 4 + length) {
            const text = buffer.subarray(end + 4, end + 4 + length).toString()
            buffer = buffer.subarray(end + 4 + length)
            return { status: Number(head.split(' ')[1]), text, at: Date.now() }
          }
        }
        await new Promise<void>((r) => {
          waiter = r
        })
      }
    },
  }
}
