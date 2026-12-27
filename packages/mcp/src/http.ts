import type { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { createRoleMcpServer, type RoleMcpServerOptions } from './server.ts'

export type { Server as McpServer } from '@modelcontextprotocol/sdk/server/index.js'
/**
 * 角色会话的网络传输（add-bot-access D1、D2）：每个外层请求新建一份角色服务和一份无状态、只回 JSON 的
 * Streamable HTTP 传输，处理完即关闭。中枢的网络入口在调用之前已经做完全部消息检查（D4），
 * 这里不依赖开发包自己的大小、主机名、来源检查。
 *
 * 网络入口按 D4 做消息检查时用的开发包模式也从这里导出：中枢的入口目录只许导入 `@raindown/mcp`，
 * 不直接引开发包。
 */
export {
  CallToolRequestSchema,
  InitializeRequestSchema,
  JSONRPCNotificationSchema,
  JSONRPCRequestSchema,
  ListToolsRequestSchema,
  PingRequestSchema,
  SUPPORTED_PROTOCOL_VERSIONS,
} from '@modelcontextprotocol/sdk/types.js'

export interface RoleMcpHttpOptions
  extends Required<Pick<RoleMcpServerOptions, 'home'>>,
    Omit<RoleMcpServerOptions, 'home'> {
  /** 中枢已经读完并检查过的单条 JSON-RPC 消息。 */
  parsedBody: unknown
}

/** 用一份已建好的服务处理一个外层请求：连上新的无状态传输，取到响应后关闭服务与传输。 */
export async function serveMcpHttp(
  server: Server,
  request: Request,
  parsedBody: unknown,
): Promise<Response> {
  // 不给 sessionIdGenerator 即无状态：不发会话编号。
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true })
  try {
    await server.connect(transport)
    return await transport.handleRequest(request, { parsedBody })
  } finally {
    // 关闭失败不影响已经拿到的响应；也不留未处理的拒绝。
    await server.close().catch(() => {})
  }
}

/** 网络入口处理一次角色请求：建角色服务（清单按这次核对出的能力），交给无状态传输。 */
export function handleRoleMcpHttp(request: Request, opts: RoleMcpHttpOptions): Promise<Response> {
  const { parsedBody, ...rest } = opts
  return serveMcpHttp(createRoleMcpServer(rest), request, parsedBody)
}
export { MCP_MODERN_SPEC_VERSION, type NetworkChannel } from '@raindown/core'
