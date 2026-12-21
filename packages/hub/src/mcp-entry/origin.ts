import type { Context, MiddlewareHandler } from 'hono'
import { asMiddleware } from '../server/auth.ts'
import type { McpEntryDeps, McpEntryTrace } from './types.ts'

/** 网络入口的路径（与 `ENDPOINTS.mcp.path` 相同，`test/mcp-entry.test.ts` 核对）。 */
export const MCP_ENTRY_PATH = '/v1/mcp'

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

/**
 * 来源检查（add-bot-access D4）：以精确路径注册在 `/v1/*` 认证之前，只作用于 `/v1/mcp`。
 * 请求带 `Origin` 头（含空值）就 403 `origin_not_allowed`，不认证、不读请求体、不回任何 `Access-Control-*`；
 * 浏览器页面因此拿不到凭据是否有效的任何信息。注入了诊断记录函数时，每个请求结束记一条。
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
    if (deps.trace) {
      let code = c.get('mcpTrace').code
      if (code === undefined && c.res.status >= 400) {
        // 认证层的拒绝（401、403）：从 `/v1` 信封取机器码。
        try {
          const body = (await c.res.clone().json()) as { error?: { code?: unknown } }
          if (typeof body.error?.code === 'string') code = body.error.code
        } catch {
          // 不是 JSON：只记状态码。
        }
      }
      record({
        ...c.get('mcpTrace'),
        status: c.res.status,
        ...(code === undefined ? {} : { code }),
      })
    }
  })
}
