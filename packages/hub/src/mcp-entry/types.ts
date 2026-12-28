import type { handleRoleMcpHttp, NetworkChannel } from '@raindown/mcp'
import type { Context } from 'hono'

/**
 * MCP 网络入口（add-bot-access D1–D4）的依赖与诊断记录。入口目录只许导入 `@raindown/mcp`、`hono`、
 * 本目录、`../server/auth.ts`、`../server/body.ts`（`test/mcp-entry-imports.test.ts` 守着）；
 * 需要的其他东西（`/v1` 信封、进程内请求函数）由 `app.ts` 注入。
 */

/** 入口会回的 `/v1` 错误码（都在 `PROTOCOL_ERRORS` 里）。 */
export type EntryErrorCode =
  | 'unauthorized'
  | 'forbidden'
  | 'role_unavailable'
  | 'origin_not_allowed'
  | 'method_not_allowed'
  | 'not_acceptable'
  | 'unsupported_media_type'
  | 'invalid_arguments'
  | 'body_too_large'
  | 'internal_error'

/** 诊断记录里的方法名：只记这几个固定值，其他方法记 `other`，读不到方法记 `none`，不记原文。 */
export const TRACE_METHODS = [
  'initialize',
  'server/discover',
  'ping',
  'tools/list',
  'tools/call',
  'notifications/initialized',
  'notifications/cancelled',
] as const
export type TraceMethod = (typeof TRACE_METHODS)[number] | 'other' | 'none'

/**
 * 一条诊断记录（只在测试和预探时由调用方注入记录函数，生产启动不传，见 `McpEntryOptions.trace`）。
 * 不含请求原文、凭据和请求头的值。
 */
export interface McpEntryTrace {
  method: TraceMethod
  /** HTTP 状态码。 */
  status: number
  /** `/v1` 信封的机器码、JSON-RPC 的数字码或工具结果里的机器码；成功没有。 */
  code?: string | number
  /** 请求带了 `Origin` 头（含空值）。 */
  has_origin: boolean
  /** `tools/list` 成功时这次列出的工具名，由记录函数自己比较后只留比较结果。 */
  tool_names?: readonly string[]
  /** 入口实际从请求体读到的字节数；没读请求体时没有。 */
  body_bytes?: number
  /**
   * 请求结束时服务端请求对象的 `bodyUsed`：请求体流被任何代码读过（哪怕一块）就是 true。
   * "读请求体之前就被拒"以它为准，不靠 `body_bytes` 有没有赋值。
   */
  body_used: boolean
  /** 服务端看到的连接端口（同一连接复用的证据）；拿不到时没有。 */
  peer_port?: number
}

/** 测试与预探用的入口选项：生产启动路径不传（`raindown hub start` 构造中枢时不带这一项）。 */
export interface McpEntryOptions {
  /** 每个 `/v1/mcp` 请求结束时调用一次。 */
  trace?: (record: McpEntryTrace) => void
  /** 包住进程内的内部请求（计数、注入失败、挂起、在发出前撤销）。 */
  internalFetch?: (
    request: Request,
    next: (request: Request) => Promise<Response>,
  ) => Promise<Response>
  /** 换掉角色服务的处理（让开发包或传输抛错）。 */
  handle?: typeof handleRoleMcpHttp
}

export interface McpEntryDeps extends McpEntryOptions {
  /** raindown-home：只交给操作的上下文；网络通道下 `HubClient` 不按它读任何文件。 */
  home: string
  /**
   * 中枢应用自己的 `fetch`：内部请求不出进程，但完整经过认证、路由与服务。
   * `outer` 是外层请求：从它带上专用地址（登录签发的令牌靠它认，add-bot-connect D7）和到达的时刻。
   */
  appFetch: (request: Request, outer: Context) => Response | Promise<Response>
  /** `/v1` 信封的错误响应（`app.ts` 的 `errorResponse`）。 */
  errorResponse: (c: Context, code: EntryErrorCode, message: string) => Response
}

export type { NetworkChannel }

// 入口路由把这次请求的方法、码和工具名交给来源检查那一层的记录（只在注入了记录函数时有用）。
declare module 'hono' {
  interface ContextVariableMap {
    mcpTrace: Partial<Pick<McpEntryTrace, 'method' | 'code' | 'tool_names' | 'body_bytes'>>
  }
}
