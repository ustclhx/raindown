import {
  ENDPOINTS,
  fail,
  type HealthData,
  PROTOCOL_ERRORS,
  type Principal,
  type ProtocolErrorCode,
  type Result,
  type RevokeTokenData,
  type RoleWakeTestData,
  readPrincipal,
  redactSecrets,
  roleWakeTestData,
  type SessionBindingData,
  toJsonDocument,
  VERSION,
  wakeTestHint,
} from '@raindown/core'
import type { Context } from 'hono'
import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { type ConnectBackend, createOauthRoutes, resourceMetadataUrl } from './connect/index.ts'
import type { LedgerReader } from './ledger/port.ts'
import { createMcpEntryRoutes, type McpEntryOptions, mcpOriginGuard } from './mcp-entry/index.ts'
import { MCP_CONNECT_PATH, MCP_ENTRY_PATH } from './mcp-entry/origin.ts'
import { type AuthInfo, asMiddleware, connectEnv, hubAuth, userOnly } from './server/auth.ts'
import type { HubClock } from './server/clock.ts'
import { createEventsApp } from './server/events.ts'
import { createTokenRoutes } from './server/token-routes.ts'
import type { HubTokenStore } from './server/tokens.ts'

/**
 * 中枢的 HTTP 应用（design D3）。这里只定义路由，不感知运行时；
 * 启动与监听在 `serve.ts`。
 *
 * 认证和 actor 先于所有 /v1 路由；账本等子应用由 mount 组合。
 */

/**
 * 试一次叫醒的结果（与叫醒发送器 `test` 的返回同形）：`done` 带方式、结果码、用时，`secret_missing` 时另带
 * 不含值的原因与出问题的引用，`url_stored` 表示地址取自密钥库；`busy` 同一角色正在发；`not_configured` 没登记；`stopped` 中枢正在停止。
 */
export type WakeTestResult =
  | {
      status: 'done'
      method: 'url' | 'command'
      result: string
      duration_ms: number
      secret_reason?: 'missing' | 'invalid'
      secret_ref?: 'url' | 'authorization' | 'headers'
      url_stored?: boolean
    }
  | { status: 'busy' }
  | { status: 'not_configured' }
  | { status: 'stopped' }

export interface HubDeps {
  /** 中枢版本，默认 `@raindown/core` 的 VERSION。 */
  version?: string
  /** user token（`state/hub.token`）。不提供时，只有绑定 token 能访问受保护路由。 */
  token?: string
  /** 绑定 token 的存储；提供时启用绑定 token 鉴权并挂载 token 管理路由。 */
  tokens?: HubTokenStore
  /** 撤销登记记录（含角色凭据的受影响任务，add-role-claims D3）；不提供时直接撤销记录。 */
  revokeToken?: (id: string) => Promise<Result<RevokeTokenData>>
  /** 现读角色文件（add-role-claims D2）；不提供时角色凭据一律 403 role_unavailable。 */
  principals?: (id: string) => Promise<Result<Principal>>
  /** 角色已固定的事实（add-observations-and-triage D11）：与角色管理同一个证据入口。 */
  roleEvidence?: (id: string) => { reads_external: boolean } | null
  ledger?: LedgerReader
  mount?: Array<{ path: string; app: Hono }>
  clock?: HubClock
  signal?: AbortSignal
  /** 毫秒时钟，默认 `Date.now`；测试可注入。 */
  now?: () => number
  /** 启动时刻（毫秒），默认创建 app 的时刻。 */
  startedAt?: number
  /** 账本最新序号；账本实现之前恒为 0。 */
  ledgerSeq?: () => number
  /**
   * raindown-home（add-bot-access D2）：只交给网络入口的操作上下文；网络通道下不按它读任何文件。
   * 不提供时不挂网络入口。
   */
  home?: string
  /** 网络入口的测试与预探选项（诊断记录、包住内部请求）；生产启动不传。 */
  mcpEntry?: McpEntryOptions
  /**
   * 登录接入（add-bot-connect）：登录接口和专用地址用它。不提供时没有登录接口，专用地址一律
   * 404 `connect_address_invalid`。
   */
  connect?: ConnectBackend
  /**
   * 试一次叫醒的发送入口（add-bot-access D12）：叫醒发送器的 `test`，与自动发送共用同一个占位。
   * 不写账本、不写叫醒计划。不提供时接口返回 `internal_error`。
   */
  wakeTest?: (role: string) => Promise<WakeTestResult>
}

/** 以协议错误码返回失败响应，形态与 CLI `--json` 一致。 */
export function errorResponse(
  c: Context,
  code: ProtocolErrorCode,
  message: string,
  details?: unknown,
): Response {
  const { status, kind } = PROTOCOL_ERRORS[code]
  return c.json(toJsonDocument(fail(kind, code, message, details)), status as ContentfulStatusCode)
}

/**
 * `GET /v1/binding` 的出参：角色显式映射成公开字段（add-role-claims D4），不返回内部角色对象；
 * 其他绑定照旧原样返回。
 */
function bindingView(auth: AuthInfo): SessionBindingData | AuthInfo {
  if (auth.kind !== 'role') return auth
  const { id, name, kind, workspaces, can, reads_external, claim_minutes } = auth.principal
  return {
    kind: 'role',
    role: { id, name, kind, workspaces, can, reads_external, claim_minutes },
    credential: { id: auth.credential.id, delegate: auth.credential.delegate },
  }
}

export function createHubApp(deps: HubDeps = {}): Hono {
  const version = deps.version ?? VERSION
  const now = deps.now ?? deps.clock?.now.bind(deps.clock) ?? Date.now
  const startedAt = deps.startedAt ?? now()
  const { ledger, connect } = deps
  const ledgerSeq = ledger ? () => ledger.seq() : (deps.ledgerSeq ?? (() => 0))

  const app = new Hono()
  // 网络入口的来源检查（add-bot-access D4）：精确路径，注册在 /v1/* 认证之前。
  if (deps.home !== undefined) {
    const originGuard = mcpOriginGuard({
      errorResponse,
      ...(deps.mcpEntry?.trace ? { trace: deps.mcpEntry.trace } : {}),
    })
    app.use(MCP_ENTRY_PATH, originGuard)
    // 专用地址（add-bot-connect D1、D2）：先认地址，再认令牌。不能用的一律 404，不看带没带凭据、不读请求体；
    // 能用而没认出人的，401 里写明去哪里看怎么登录。只有专用地址给登录提示，`/v1/mcp` 的 401 不变。
    app.use(MCP_CONNECT_PATH, originGuard)
    app.use(
      MCP_CONNECT_PATH,
      asMiddleware(async (c, next) => {
        const code = c.req.param('code') ?? ''
        if (connect === undefined || !connect.usable(code)) {
          // 记下码，来源检查层就不会把这句说明换成认证层的固定文字。
          c.get('mcpTrace').code = 'connect_address_invalid'
          return errorResponse(
            c,
            'connect_address_invalid',
            '这个接入地址不能用了，请让使用者重新生成',
          )
        }
        c.set('connectCode', code)
        await next()
        if (c.res.status === 401) {
          const where = `resource_metadata="${resourceMetadataUrl(connect.issuer(), code)}"`
          const refused = c.req.header('authorization') !== undefined
          c.header('WWW-Authenticate', `Bearer ${refused ? 'error="invalid_token", ' : ''}${where}`)
        }
      }),
    )
  }
  // 登录接口在 `/v1/*` 之外，不经认证（add-bot-connect D2）。
  if (connect) app.route('/', createOauthRoutes(connect))
  // 中间件按处理器身份登记（asMiddleware），挂载守卫与角色鉴权据此把它从路由里去掉。
  app.use(
    '/v1/*',
    asMiddleware(
      hubAuth({
        ...(deps.token === undefined ? {} : { token: deps.token }),
        ...(deps.tokens ? { tokens: deps.tokens } : {}),
        ...(deps.principals ? { principals: deps.principals } : {}),
        ...(deps.roleEvidence ? { roleEvidence: deps.roleEvidence } : {}),
        ...(connect ? { connect: connect.authenticate } : {}),
      }),
    ),
  )
  app.get(ENDPOINTS['session-binding'].path, (c) =>
    c.json({ ok: true as const, data: bindingView(c.get('auth')) }),
  )
  if (deps.tokens) app.route('/', createTokenRoutes(deps.tokens, deps.revokeToken))

  app.get(ENDPOINTS.health.path, (c) => {
    const data: HealthData = {
      version,
      uptime: Math.max(0, (now() - startedAt) / 1000),
      ledger_seq: ledgerSeq(),
    }
    return c.json({ ok: true as const, data })
  })

  if (deps.ledger) {
    app.route(
      '/',
      createEventsApp(deps.ledger, {
        ...(deps.clock ? { clock: deps.clock } : {}),
        ...(deps.signal ? { signal: deps.signal } : {}),
      }),
    )
  }
  // 网络入口（add-bot-access D1、D2）：工具调用经 app.fetch 在进程内重走 /v1。
  if (deps.home !== undefined) {
    app.route(
      '/',
      createMcpEntryRoutes({
        ...deps.mcpEntry,
        home: deps.home,
        appFetch: (request, code) =>
          code === undefined ? app.fetch(request) : app.fetch(request, connectEnv(code)),
        errorResponse,
      }),
    )
  }
  // 试一次叫醒（add-bot-access D12）：只给本人；按此刻的角色文件发一次，只回方式、结果码、用时和排查提示。
  if (deps.home !== undefined) {
    const home = deps.home
    const wakeTest = deps.wakeTest
    app.post(ENDPOINTS['role-wake-test'].path, userOnly('试一次叫醒'), async (c) => {
      const id = c.req.param('id')
      const read = await readPrincipal(home, id)
      if (read.state === 'absent') {
        return errorResponse(c, 'role_not_found', `没有角色 ${redactSecrets(id)}`)
      }
      if (read.state === 'invalid') {
        return errorResponse(
          c,
          'invalid_role',
          `角色 ${id} 的文件有问题，没有试发；请先用 raindown doctor 查看并改好角色文件`,
        )
      }
      const notConfigured = () =>
        errorResponse(
          c,
          'wake_not_configured',
          `角色 ${id} 是自己来的，没有登记叫醒方式。网址本身就能叫醒它时，先把整条网址存进密钥库，登记时只写 --wake-url=secret://路径。普通地址请先用 raindown role edit ${id} --wake-url=地址 --wake-no-auth 登记。需要鉴权时把 --wake-no-auth 换成 --wake-auth=secret://路径。运行本机程序请用 --wake-command=程序的绝对路径`,
        )
      if (read.principal.wake === undefined) return notConfigured()
      if (!wakeTest) {
        return errorResponse(c, 'internal_error', '中枢没有接上叫醒发送，这次没有试发')
      }
      const outcome = await wakeTest(id)
      if (outcome.status === 'busy') {
        return errorResponse(
          c,
          'wake_busy',
          `角色 ${id} 正在发送一次叫醒（有活时的通知或另一次试发），这次没有试发；请等它结束后再试`,
        )
      }
      if (outcome.status === 'not_configured') return notConfigured()
      if (outcome.status === 'stopped') {
        return errorResponse(
          c,
          'hub_busy',
          '中枢正在停止，无法确认这次试发的结果。请先检查接收端或命令的执行情况',
        )
      }
      // 只挑公开字段：不把试发的内部结果（含密钥原因）整个展开。
      const data: RoleWakeTestData = {
        method: outcome.method,
        result: outcome.result,
        duration_ms: outcome.duration_ms,
        hint: wakeTestHint(outcome.method, outcome.result, outcome),
      }
      // 与其他接口一样按协议模式校验出参。
      return c.json({ ok: true as const, data: roleWakeTestData.parse(data) })
    })
  }
  for (const { path, app: child } of deps.mount ?? []) app.route(path, child)
  // 在浏览器里直接打开根地址：转到网页。其他客户端照旧得到 JSON 的 not_found。
  app.get('/', (c, next) =>
    c.req.header('accept')?.includes('text/html') ? c.redirect('/ui', 303) : next(),
  )

  // 网页地址末尾多打一个斜杠：转到同一页，不返回接口的 not_found。
  app.get('/ui/', (c) => c.redirect('/ui', 303))

  app.notFound((c) => errorResponse(c, 'not_found', `没有这个接口：${c.req.method} ${c.req.path}`))
  app.onError((err, c) => errorResponse(c, 'internal_error', redactSecrets(err.message)))

  return app
}
