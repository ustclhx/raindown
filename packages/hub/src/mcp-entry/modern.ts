import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  MCP_MODERN_SPEC_VERSION,
  ROLE_INSTRUCTIONS,
  type RoleMcpServerOptions,
  roleToolset,
  SERVER_CAPABILITIES,
  SERVER_INFO,
  SUPPORTED_PROTOCOL_VERSIONS,
} from '@raindown/mcp'
import type { Context } from 'hono'

/**
 * 新版协议 2026-07-28（add-bot-connect D10）：没有握手，每个请求自带版本和能力，只有三个方法。
 * 工具清单和执行与旧版是同一份（`roleToolset`），这里只核对新版自己的请求头，并包上它要的几个字段。
 * 出错说明都是固定文字，不回显请求里的内容。
 */

export const MODERN_VERSION = MCP_MODERN_SPEC_VERSION
const META = 'io.modelcontextprotocol/'
const supported: readonly string[] = [MODERN_VERSION, ...SUPPORTED_PROTOCOL_VERSIONS]

export interface RpcFailure {
  code: number
  message: string
  status: 200 | 400 | 404
  data?: unknown
}
/** 两版都算上的版本表，和版本不认识时的回答。 */
export const RPC_VERSIONS: { supported: readonly string[]; unsupported: RpcFailure } = {
  supported,
  unsupported: { code: -32022, message: '不支持这个协议版本', status: 400, data: { supported } },
}
const HEADER_MISMATCH: RpcFailure = {
  code: -32020,
  message: '请求头里的版本、方法或工具名与正文不一致',
  status: 400,
}
const NO_METHOD: RpcFailure = { code: -32601, message: '没有这个方法', status: 404 }
const BAD_PARAMS: RpcFailure = { code: -32602, message: '参数格式不对', status: 400 }

export type ModernCall =
  | { method: 'server/discover' }
  | { method: 'tools/list' }
  | { method: 'tools/call'; name: string; args: Record<string, unknown> | undefined }

const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v)

/** 名字里有请求头放不下的字符时，客户端写成 `=?base64?…?=`。 */
function headerName(raw: string | undefined): string | null {
  if (raw === undefined) return null
  const encoded = /^=\?base64\?([A-Za-z0-9+/]*={0,2})\?=$/.exec(raw)?.[1]
  if (encoded === undefined) return raw
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(encoded, 'base64'))
  } catch {
    return null
  }
}

/** 不是新版的请求返回 null，照旧版处理；是新版就核对完再给出要做的事。通知只核对版本和方法，没有要做的事。 */
export function checkModern(
  c: Context,
  body: Record<string, unknown>,
  notification: boolean,
): { ok: true; call: ModernCall | null } | { ok: false; error: RpcFailure } | null {
  const no = (error: RpcFailure) => ({ ok: false as const, error })
  const header = c.req.header('mcp-protocol-version')
  const params = isObject(body.params) ? body.params : {}
  const meta = isObject(params._meta) ? params._meta : {}
  const version = meta[`${META}protocolVersion`]
  if (version === undefined) return header === MODERN_VERSION ? no(HEADER_MISMATCH) : null
  if (version !== MODERN_VERSION) {
    if (typeof version !== 'string' || !supported.includes(version)) {
      return no(RPC_VERSIONS.unsupported)
    }
    return header === MODERN_VERSION ? no(HEADER_MISMATCH) : null
  }
  const { method } = body
  if (header !== MODERN_VERSION || c.req.header('mcp-method') !== method) return no(HEADER_MISMATCH)
  if (notification) return { ok: true, call: null }
  if (method === 'tools/call') {
    if (typeof params.name !== 'string') return no(BAD_PARAMS)
    if (headerName(c.req.header('mcp-name')) !== params.name) return no(HEADER_MISMATCH)
  }
  if (method !== 'server/discover' && method !== 'tools/list' && method !== 'tools/call') {
    return no(NO_METHOD)
  }
  // 只有调工具才有名字；别的方法带了，就是头和正文说的不是一件事。
  if (method !== 'tools/call' && c.req.header('mcp-name') !== undefined) return no(HEADER_MISMATCH)
  const client = meta[`${META}clientInfo`]
  if (!isObject(meta[`${META}clientCapabilities`])) return no(BAD_PARAMS)
  if (client !== undefined && (!isObject(client) || typeof client.name !== 'string')) {
    return no(BAD_PARAMS)
  }
  if (method === 'server/discover') return { ok: true, call: { method } }
  if (method === 'tools/list') {
    return ListToolsRequestSchema.safeParse({ method, params }).success
      ? { ok: true, call: { method } }
      : no(BAD_PARAMS)
  }
  const call = CallToolRequestSchema.safeParse({ method, params })
  if (!call.success) return no(BAD_PARAMS)
  return {
    ok: true,
    call: { method, name: call.data.params.name, args: call.data.params.arguments },
  }
}

/** 做一次新版的调用，返回要放进 `result` 的内容。 */
export async function serveModern(
  call: ModernCall,
  session: RoleMcpServerOptions,
): Promise<Record<string, unknown>> {
  const _meta = { [`${META}serverInfo`]: SERVER_INFO }
  // 清单随角色的能力变，按人不同：不许共用，也不许存着用旧的。
  const fresh = { resultType: 'complete', ttlMs: 0, cacheScope: 'private', _meta }
  if (call.method === 'server/discover') {
    return {
      ...fresh,
      supportedVersions: supported,
      capabilities: SERVER_CAPABILITIES,
      instructions: ROLE_INSTRUCTIONS,
    }
  }
  const { tools, call: run } = roleToolset(session)
  if (call.method === 'tools/list') return { ...fresh, tools }
  return { resultType: 'complete', _meta, ...(await run(call.name, call.args)) }
}
