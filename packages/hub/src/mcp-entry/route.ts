import {
  CallToolRequestSchema,
  handleRoleMcpHttp,
  InitializeRequestSchema,
  JSONRPCNotificationSchema,
  JSONRPCRequestSchema,
  ListToolsRequestSchema,
  PingRequestSchema,
} from '@raindown/mcp'
import { type Context, Hono } from 'hono'
import { readLimitedBody } from '../server/body.ts'
import { checkModern, RPC_VERSIONS, type RpcFailure, serveModern } from './modern.ts'
import { MCP_CONNECT_PATH, MCP_ENTRY_PATH } from './origin.ts'
import { entryAuthText } from './text.ts'
import { type EntryErrorCode, type McpEntryDeps, TRACE_METHODS, type TraceMethod } from './types.ts'

/** 网络入口的请求体上限（D4）。 */
export const MCP_BODY_MAX = 2 * 1024 * 1024

/** 入口自己生成的 JSON-RPC 错误：数字码与固定文字（D4 消息检查第 4、5 步）。 */
export const RPC_METHOD_NOT_FOUND = { code: -32601, message: '没有这个方法' } as const
export const RPC_INVALID_PARAMS = { code: -32602, message: '参数格式不对' } as const

/** 交给开发包处理的请求方法与对应的参数模式。 */
const METHOD_SCHEMAS = {
  initialize: InitializeRequestSchema,
  ping: PingRequestSchema,
  'tools/list': ListToolsRequestSchema,
  'tools/call': CallToolRequestSchema,
} as const
/** 交给开发包处理的通知；其他通知照规范回 202 空体、不处理。 */
const HANDLED_NOTIFICATIONS = new Set(['notifications/initialized', 'notifications/cancelled'])

/** 固定文字（不回显请求里的任何内容）。 */
const TEXT = {
  roleOnly: '网络入口只接受角色凭据',
  getNotAllowed: '网络入口只接受 POST：每条 MCP 消息用一个 POST 发送，不开推送流',
  mediaType: '请求体要用 Content-Type: application/json',
  encoding: '请求体不支持压缩，请省略 Content-Encoding 或使用 identity',
  accept: '请求头 Accept 要同时包含 application/json 和 text/event-stream',
  tooLarge: '请求体超过 2 MiB',
  badJson: '请求体不是合法的 JSON 对象',
  notMessage: '不是合法的 MCP 请求',
  internal: '中枢内部出错',
} as const

/** 这次请求的诊断信息（来源检查那一层建；没经过它时就地新建，只是不会被记下）。 */
function traceOf(c: Context) {
  let trace = c.get('mcpTrace')
  if (!trace) {
    trace = {}
    c.set('mcpTrace', trace)
  }
  return trace
}

const traceMethod = (method: unknown): TraceMethod =>
  typeof method !== 'string'
    ? 'none'
    : (TRACE_METHODS as readonly string[]).includes(method)
      ? (method as TraceMethod)
      : 'other'

/** `Content-Type` 按媒体类型比较（允许 `; charset=utf-8` 之类的参数），不按子串。 */
const isJsonMedia = (value: string | undefined) =>
  value?.split(';')[0]?.trim().toLowerCase() === 'application/json'

/**
 * MCP 网络入口的路由（add-bot-access D1–D4）。挂在 `/v1/*` 认证之后，本身不做任何业务判断：
 * 只认角色凭据，检查消息格式，消息检查通过后重新核对角色（取最新能力），再交给与本机会话同一个角色服务；
 * 每次工具调用都由 `HubClient` 的网络通道带着同一份凭据在进程内重走 `/v1`。
 */
export function createMcpEntryRoutes(deps: McpEntryDeps): Hono {
  const app = new Hono()
  const handle = deps.handle ?? handleRoleMcpHttp
  const err = (c: Context, code: EntryErrorCode, message: string) => {
    traceOf(c).code = code
    return deps.errorResponse(c, code, message)
  }
  const rpcError = (
    c: Context,
    id: string | number | undefined,
    error: Omit<RpcFailure, 'status'> & { status?: RpcFailure['status'] },
  ) => {
    traceOf(c).code = error.code
    const { code, message, data } = error
    return c.json(
      {
        jsonrpc: '2.0',
        ...(id === undefined ? {} : { id }),
        error: { code, message, ...(data === undefined ? {} : { data }) },
      },
      error.status ?? 200,
    )
  }

  // 拉流（D1）：不开推送流。非角色按认证出的身份种类拒绝。
  // 两个地址是同一个处理（add-bot-connect D1）：差别只在认证认的是哪种令牌。
  app.on('GET', [MCP_ENTRY_PATH, MCP_CONNECT_PATH], (c) => {
    if (c.get('auth').kind !== 'role') return err(c, 'forbidden', TEXT.roleOnly)
    c.header('Allow', 'POST')
    return err(c, 'method_not_allowed', TEXT.getNotAllowed)
  })

  app.on('POST', [MCP_ENTRY_PATH, MCP_CONNECT_PATH], async (c) => {
    // ① 只认角色凭据：按认证出的身份种类判断，在读请求体之前。
    const auth = c.get('auth')
    if (auth.kind !== 'role') return err(c, 'forbidden', TEXT.roleOnly)
    try {
      // ② 消息检查第 1 步：请求头。版本头由入口自己判，开发包回显头值的路径走不到。
      if (!isJsonMedia(c.req.header('content-type'))) {
        return err(c, 'unsupported_media_type', TEXT.mediaType)
      }
      // 请求体不解压（RFC 9110：不支持的内容编码回 415）：非空且不是 identity 的编码（含编码列表）一律拒绝，
      // 不按原字节当 JSON 解析。
      const encoding = c.req.header('content-encoding')?.trim().toLowerCase()
      if (encoding !== undefined && encoding !== '' && encoding !== 'identity') {
        return err(c, 'unsupported_media_type', TEXT.encoding)
      }
      const accept = c.req.header('accept') ?? ''
      if (!accept.includes('application/json') || !accept.includes('text/event-stream')) {
        return err(c, 'not_acceptable', TEXT.accept)
      }
      const version = c.req.header('mcp-protocol-version')
      if (version !== undefined && !RPC_VERSIONS.supported.includes(version)) {
        return rpcError(c, undefined, RPC_VERSIONS.unsupported)
      }
      // 第 2 步：有界读取，只接受单个对象（不接受批量数组）。
      const read = await readLimitedBody(c, MCP_BODY_MAX)
      traceOf(c).body_bytes = read.bytes
      if (!read.ok) {
        return read.reason === 'too_large'
          ? err(c, 'body_too_large', TEXT.tooLarge)
          : err(c, 'invalid_arguments', TEXT.badJson)
      }
      const body = read.value
      if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        return err(c, 'invalid_arguments', TEXT.badJson)
      }
      traceOf(c).method = traceMethod((body as { method?: unknown }).method)
      // 第 3 步：信封。
      let ignore = false
      const request = JSONRPCRequestSchema.safeParse(body)
      const modern = checkModern(c, body as Record<string, unknown>, !request.success)
      if (!request.success) {
        const notification = JSONRPCNotificationSchema.safeParse(body)
        if (!notification.success) return err(c, 'invalid_arguments', TEXT.notMessage)
        if (modern?.ok === false) return rpcError(c, undefined, modern.error)
        // 不处理的通知照规范回 202 空体（仍要先过下面的角色复核）。
        ignore = modern !== null || !HANDLED_NOTIFICATIONS.has(notification.data.method)
      } else if (modern !== null) {
        // 新版（add-bot-connect D10）：核对自己的那一套请求头、方法和参数。
        if (!modern.ok) return rpcError(c, request.data.id, modern.error)
      } else {
        // 第 4 步：方法；第 5 步：方法参数。都由入口回固定文字，不交给开发包。
        const { id, method } = request.data
        const schema = METHOD_SCHEMAS[method as keyof typeof METHOD_SCHEMAS]
        if (!Object.hasOwn(METHOD_SCHEMAS, method) || !schema) {
          return rpcError(c, id, RPC_METHOD_NOT_FOUND)
        }
        if (!schema.safeParse({ method, params: request.data.params }).success) {
          return rpcError(c, id, RPC_INVALID_PARAMS)
        }
      }
      // ③ 消息检查全部通过、交给角色服务之前，重新核对角色（D2）：读请求体期间撤销、删除、改了类别
      // 立即生效；能力取最新（tools/list 不经内部请求）。两者都有错时先报消息错误。说明用固定文字。
      const current = await c.get('roleRecheck')()
      if (!current.ok) {
        const code = current.error.code as EntryErrorCode
        return err(c, code, entryAuthText(code))
      }
      if (ignore) return c.body(null, 202)
      // 第 6 步：交给与本机会话同一个角色服务。通道只属于这一次外层请求。
      const bearer = /^Bearer (\S+)$/i.exec(c.req.header('authorization') ?? '')?.[1] ?? ''
      const internalFetch = deps.internalFetch
      const appFetch = async (r: Request) => deps.appFetch(r, c.get('connectCode'))
      const session = {
        role: current.data.principal.id,
        can: current.data.principal.can,
        home: deps.home,
        channel: {
          kind: 'network',
          bearer,
          fetch: internalFetch ? (r: Request) => internalFetch(r, appFetch) : appFetch,
        },
      } as const
      if (modern?.ok && modern.call && request.success) {
        const result = await serveModern(modern.call, session)
        const names = (result as { tools?: { name: string }[] }).tools?.map((t) => t.name)
        if (names) traceOf(c).tool_names = names
        return c.json({ jsonrpc: '2.0', id: request.data.id, result }, 200)
      }
      return await settle(c, await handle(c.req.raw, { ...session, parsedBody: body }))
    } catch {
      // 映射 ③：开发包或入口自己抛错，不带底层文字。
      return err(c, 'internal_error', TEXT.internal)
    }
  })

  /**
   * 传输返回之后的检查（映射 ④）：202 空体与 JSON-RPC 结果（含 `isError` 的工具结果）原样放行；
   * 顶层 JSON-RPC 错误不是入口自己生成的（第 4、5 步在交给开发包之前就返回了），一律换成 500 固定文字，
   * 不透传 `message` 和 `data`；开发包回的其他状态同样按内部错误处理。
   */
  async function settle(c: Context, response: Response): Promise<Response> {
    if (response.status === 202) {
      await response.body?.cancel()
      return new Response(null, { status: 202 })
    }
    if (response.status !== 200) {
      await response.body?.cancel()
      return err(c, 'internal_error', TEXT.internal)
    }
    const text = await response.text()
    let doc: { error?: unknown; result?: { tools?: { name?: unknown }[]; content?: unknown } }
    try {
      doc = JSON.parse(text)
    } catch {
      return err(c, 'internal_error', TEXT.internal)
    }
    if (doc === null || typeof doc !== 'object' || Array.isArray(doc) || doc.error !== undefined) {
      return err(c, 'internal_error', TEXT.internal)
    }
    const trace = traceOf(c)
    if (trace.method === 'tools/list' && Array.isArray(doc.result?.tools)) {
      trace.tool_names = doc.result.tools.map((t) => String(t?.name))
    }
    return new Response(text, { status: 200, headers: { 'Content-Type': 'application/json' } })
  }

  return app
}
