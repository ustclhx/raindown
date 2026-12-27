import type { Context, MiddlewareHandler } from 'hono'
import { asMiddleware } from '../server/auth.ts'
import { entryAuthText } from './text.ts'
import type { McpEntryDeps, McpEntryTrace } from './types.ts'

/** 网络入口的路径（与 `ENDPOINTS.mcp.path` 相同，`test/mcp-entry.test.ts` 核对）。 */
export const MCP_ENTRY_PATH = '/v1/mcp'
/** 登录接入的专用地址（与 `ENDPOINTS['mcp-connect'].path` 相同，同一处核对）。 */
export const MCP_CONNECT_PATH = '/v1/mcp/:code'

/**
 * 服务端看到的连接端口：Bun 下由 `server.requestIP` 给出，Node 下取套接字的对端端口。
 * 只给诊断记录用（证明同一连接复用），拿不到就不记。
 */
function peerPort(c: Context): number | undefined {
  const env = c.env as
    | {
        requestIP?: (r: Request) => { port?: number } | null
        incoming?: { socket?: { remotePort?: number } }
      }
    | undefined
  try {
    const port = env?.requestIP?.(c.req.raw)?.port ?? env?.incoming?.socket?.remotePort
    return typeof port === 'number' ? port : undefined
  } catch {
    return undefined
  }
}

/** 把认证层等回的 `/v1` 错误响应的说明换成固定文字，去掉 `details`，返回它的码；不是 `/v1` 错误信封（`ok: false` 加 `error.code`）时不动。 */
async function fixAuthText(c: Context): Promise<string | undefined> {
  type Envelope = { ok?: unknown; error?: Record<string, unknown> } | null
  let body: Envelope = null
  try {
    body = (await c.res.clone().json()) as Envelope
  } catch {
    body = null
  }
  const code = body?.error?.code
  if (body?.ok !== false || !body.error || typeof code !== 'string') return undefined
  const { details: _details, ...rest } = body.error
  const { status } = c.res
  const headers = new Headers(c.res.headers)
  headers.delete('content-length')
  c.res = undefined
  c.res = new Response(
    JSON.stringify({ ...body, error: { ...rest, message: entryAuthText(code) } }),
    { status, headers },
  )
  return code
}

/**
 * 来源检查（add-bot-access D4）：以精确路径注册在 `/v1/*` 认证之前，只作用于 `/v1/mcp` 和登录接入的专用地址
 * `/v1/mcp/<码>`（add-bot-connect D1）。
 * 请求带 `Origin` 头（含空值）就 403 `origin_not_allowed`，不认证、不读请求体、不回任何 `Access-Control-*`；
 * 浏览器页面因此拿不到凭据是否有效的任何信息。它包住认证与入口路由：不是入口路由自己回的错误，
 * 出去前把说明换成固定文字（`text.ts`）。注入了诊断记录函数时，每个请求结束记一条。
 */
export function mcpOriginGuard(
  deps: Pick<McpEntryDeps, 'errorResponse' | 'trace'>,
): MiddlewareHandler {
  return asMiddleware(async (c, next) => {
    const hasOrigin = c.req.raw.headers.has('origin')
    const record = (extra: Partial<McpEntryTrace>) => {
      if (!deps.trace) return
      const port = peerPort(c)
      deps.trace({
        method: 'none',
        status: c.res.status,
        has_origin: hasOrigin,
        body_used: c.req.raw.bodyUsed,
        ...extra,
        ...(port === undefined ? {} : { peer_port: port }),
      })
    }
    if (hasOrigin) {
      const res = deps.errorResponse(
        c,
        'origin_not_allowed',
        '网络入口不接受浏览器发来的请求：请去掉 Origin 请求头',
      )
      record({ status: res.status, code: 'origin_not_allowed' })
      return res
    }
    c.set('mcpTrace', {})
    await next()
    let code = c.get('mcpTrace').code
    if (code === undefined && c.res.status >= 400) {
      // 不是入口路由自己回的错误（认证层的 401、403，没有这个方法的 404，抛错的 500）：
      // 按 `/v1` 信封的码换成固定说明，码与状态不变，不回显请求里的身份、路径或底层文字。
      code = await fixAuthText(c)
    }
    if (deps.trace) {
      record({
        ...c.get('mcpTrace'),
        status: c.res.status,
        ...(code === undefined ? {} : { code }),
      })
    }
  })
}
