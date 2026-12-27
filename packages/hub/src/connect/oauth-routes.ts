import type { Context } from 'hono'
import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { z } from 'zod'
import { asMiddleware } from '../server/auth.ts'
import { readLimitedBody } from '../server/body.ts'
import { readLimitedForm } from '../ui/forms.ts'
import {
  type Answer,
  type ConnectBackend,
  type LoginFlow,
  type OAuthErrorCode,
  POLL_SECONDS,
} from './service.ts'
import { REQUEST_TTL } from './store.ts'
import { type ConnectProblem, connectProblemPath } from './types.ts'

/**
 * 登录的六个接口（add-bot-connect D2、D5、D6）：都在认证之前、`/v1/*` 之外。这里只查形状、换格式，规则都在 `service.ts`。
 *
 * - 只认本机的 `Host`，带 `Origin` 的 POST 一律拒绝，不回任何跨站响应头；
 * - 出错按 RFC 6749 §5.2 的格式，只有错误码和固定的一句，不回显请求；
 * - 授权请求出错只跳到站内的出错页，任何情况下都不跳请求里带来的地址。
 */

export const OAUTH_BODY_MAX = 16 * 1024
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code'
const GRANTS = ['authorization_code', 'refresh_token', DEVICE_GRANT]

export const OAUTH_PATHS = {
  resource: '/.well-known/oauth-protected-resource/v1/mcp/:code',
  server: '/.well-known/oauth-authorization-server',
  register: '/oauth/register',
  authorize: '/oauth/authorize',
  device: '/oauth/device_authorization',
  token: '/oauth/token',
} as const
/** 401 里给客户端的那一条：去哪里看这个地址怎么登录。 */
export const resourceMetadataUrl = (issuer: string, code: string) =>
  `${issuer}${OAUTH_PATHS.resource.replace(':code', code)}`

const ERROR_TEXT: Record<OAuthErrorCode, string> = {
  invalid_request: '请求缺了必需的部分，或写法不支持',
  invalid_client: '没有这个客户端，或者它的身份不合格',
  invalid_grant: '这份授权不能用了，请重新登录',
  invalid_target: '这个接入地址不能用了，请让使用者重新生成',
  invalid_redirect_uri: '回跳地址只收 https 和本机的 http，不能带用户名、片段和登录用的参数',
  invalid_client_metadata: '登记的内容不对，或者写了不支持的登录方式',
  unsupported_grant_type: '不支持这种授权方式',
  authorization_pending: '使用者还没批准',
  slow_down: '来得太快，请隔久一点再来',
  access_denied: '使用者拒绝了',
  expired_token: '这个核对码过期了，请重新开始',
  temporarily_unavailable: '没能核对这个客户端的身份，请稍后重试',
  server_error: '中枢没能写下这次登录，请重新登录',
}
const statusOf = (code: OAuthErrorCode): ContentfulStatusCode =>
  code === 'server_error' ? 500 : code === 'temporarily_unavailable' ? 503 : 400

const oauthError = (
  c: Context,
  error: OAuthErrorCode,
  status: ContentfulStatusCode = statusOf(error),
) => c.json({ error, error_description: ERROR_TEXT[error] }, status)

const registration = z.looseObject({
  client_name: z.string().max(1000).optional(),
  redirect_uris: z.array(z.string().max(2048)).max(20).optional(),
  grant_types: z.array(z.string().max(200)).max(20).optional(),
  response_types: z.array(z.string().max(200)).max(20).optional(),
})
const text = (max: number) => z.string().min(1).max(max)
/** RFC 7636 §4.1：43–128 个不用转义的字符。 */
const verifier = z.string().regex(/^[A-Za-z0-9\-._~]{43,128}$/)
const authorization = z.object({
  response_type: z.literal('code'),
  client_id: text(512),
  redirect_uri: text(2048),
  resource: text(2048),
  code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  code_challenge_method: z.literal('S256'),
  state: z.string().max(4096).optional(),
})
const tokenForms = {
  authorization_code: z.object({
    code: text(512),
    client_id: text(512),
    redirect_uri: text(2048),
    resource: text(2048),
    code_verifier: verifier,
  }),
  refresh_token: z.object({
    refresh_token: text(512),
    client_id: text(512),
    resource: text(2048).optional(),
  }),
  [DEVICE_GRANT]: z.object({
    device_code: text(512),
    client_id: text(512),
    resource: text(2048),
  }),
}
const deviceForm = z.object({ client_id: text(512), resource: text(2048) })

export function createOauthRoutes(deps: ConnectBackend): Hono {
  const { flow } = deps
  const app = new Hono()

  const guard = asMiddleware(async (c, next) => {
    const port = deps.port()
    const host = c.req.header('host')?.toLowerCase()
    c.header('Cache-Control', 'no-store')
    c.header('Pragma', 'no-cache')
    c.header('X-Content-Type-Options', 'nosniff')
    c.header('Referrer-Policy', 'no-referrer')
    if (port === undefined || (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`)) {
      return oauthError(c, 'invalid_request', 421)
    }
    if (c.req.method !== 'GET' && c.req.raw.headers.has('origin')) {
      return oauthError(c, 'invalid_request', 403)
    }
    await next()
  })
  for (const path of Object.values(OAUTH_PATHS)) app.use(path, guard)

  /** 只收普通表单，重复的参数算写错（RFC 6749 §3.2）。 */
  const formOf = async (c: Context): Promise<Record<string, string> | Response> => {
    const type = c.req.header('content-type')?.split(';')[0]?.trim().toLowerCase()
    if (type !== 'application/x-www-form-urlencoded') return oauthError(c, 'invalid_request')
    const form = await readLimitedForm(c, OAUTH_BODY_MAX)
    if (!form.ok) return oauthError(c, 'invalid_request')
    const out: Record<string, string> = Object.create(null)
    for (const [name, values] of form.data) {
      if (values.length !== 1) return oauthError(c, 'invalid_request')
      // 空的当没给（RFC 6749 §3.2）。
      if (values[0] !== undefined && values[0] !== '') out[name] = values[0]
    }
    return out
  }

  app.get(OAUTH_PATHS.resource, (c) => {
    const code = c.req.param('code')
    // 不能用的地址不写说明，免得客户端一路走到登录页才发现。
    if (!deps.usable(code)) return oauthError(c, 'invalid_target', 404)
    return c.json({
      resource: `${deps.issuer()}/v1/mcp/${code}`,
      authorization_servers: [deps.issuer()],
      bearer_methods_supported: ['header'],
      resource_name: 'Raindown',
    })
  })

  app.get(OAUTH_PATHS.server, async (c) => {
    const issuer = deps.issuer()
    return c.json({
      issuer,
      authorization_endpoint: `${issuer}${OAUTH_PATHS.authorize}`,
      token_endpoint: `${issuer}${OAUTH_PATHS.token}`,
      registration_endpoint: `${issuer}${OAUTH_PATHS.register}`,
      device_authorization_endpoint: `${issuer}${OAUTH_PATHS.device}`,
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: GRANTS,
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      authorization_response_iss_parameter_supported: true,
      // 此刻取得到才声明：声明了又取不到，客户端不会换别的办法（D4）。
      ...((await deps.cimd.available()) ? { client_id_metadata_document_supported: true } : {}),
    })
  })

  app.post(OAUTH_PATHS.register, async (c) => {
    // 只收 JSON：网页要发它得先问，我们不答应。
    if (c.req.header('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
      return oauthError(c, 'invalid_client_metadata')
    }
    const read = await readLimitedBody(c, OAUTH_BODY_MAX)
    if (!read.ok) {
      return oauthError(c, 'invalid_client_metadata', read.reason === 'too_large' ? 413 : 400)
    }
    const parsed = registration.safeParse(read.value)
    if (!parsed.success) return oauthError(c, 'invalid_client_metadata')
    // 缺省就是授权码（RFC 7591 §2）；不支持的不算错，登记成我们支持的那几种。
    const grants = (parsed.data.grant_types ?? ['authorization_code']).filter((g) =>
      GRANTS.includes(g),
    )
    const byCode = grants.includes('authorization_code')
    const redirects = parsed.data.redirect_uris ?? []
    if (!byCode && !grants.includes(DEVICE_GRANT)) return oauthError(c, 'invalid_client_metadata')
    if (byCode && redirects.length === 0) return oauthError(c, 'invalid_redirect_uri')
    const made = await flow.register({
      name: parsed.data.client_name ?? null,
      redirect_uris: redirects,
    })
    if (!made.ok) return oauthError(c, made.error)
    return c.json(
      {
        client_id: made.data.client_id,
        client_id_issued_at: made.data.issued_at,
        client_name: made.data.name,
        redirect_uris: made.data.redirect_uris,
        grant_types: grants,
        response_types: byCode ? ['code'] : [],
        token_endpoint_auth_method: 'none',
      },
      201,
    )
  })

  app.get(OAUTH_PATHS.authorize, async (c) => {
    const problem = (reason: ConnectProblem) => c.redirect(connectProblemPath(reason), 303)
    const given: Record<string, string> = Object.create(null)
    for (const [name, values] of Object.entries(c.req.queries())) {
      if (values.length !== 1) return problem('request-incomplete')
      if (values[0] !== undefined && values[0] !== '') given[name] = values[0]
    }
    const parsed = authorization.safeParse(given)
    if (!parsed.success) return problem('request-incomplete')
    const { client_id, redirect_uri, resource, state, code_challenge } = parsed.data
    const opened = await flow.authorize({
      client_id,
      redirect_uri,
      resource,
      state: state ?? null,
      challenge: code_challenge,
    })
    return opened.ok
      ? c.redirect(`/ui/connect/requests/${opened.id}`, 303)
      : problem(opened.problem)
  })

  app.post(OAUTH_PATHS.device, async (c) => {
    const form = await formOf(c)
    if (form instanceof Response) return form
    const parsed = deviceForm.safeParse(form)
    if (!parsed.success) return oauthError(c, 'invalid_request')
    const started = await flow.startDevice(parsed.data)
    if (!started.ok) return oauthError(c, started.error)
    return c.json({
      ...started.data,
      verification_uri: `${deps.issuer()}/ui/connect/code`,
      expires_in: REQUEST_TTL / 1000,
      interval: POLL_SECONDS,
    })
  })

  app.post(OAUTH_PATHS.token, async (c) => {
    const form = await formOf(c)
    if (form instanceof Response) return form
    const redeemed = await redeem(flow, form)
    return redeemed.ok ? c.json(redeemed.data) : oauthError(c, redeemed.error)
  })

  app.onError((_err, c) => oauthError(c, 'server_error'))
  return app
}

async function redeem(flow: LoginFlow, form: Record<string, string>): Promise<Answer<unknown>> {
  const bad = { ok: false, error: 'invalid_request' } as const
  switch (form.grant_type) {
    case undefined:
      return bad
    case 'authorization_code': {
      const f = tokenForms.authorization_code.safeParse(form)
      if (!f.success) return bad
      const { code_verifier, ...rest } = f.data
      return flow.redeemCode({ ...rest, verifier: code_verifier })
    }
    case 'refresh_token': {
      const f = tokenForms.refresh_token.safeParse(form)
      return f.success ? flow.refresh({ ...f.data, resource: f.data.resource ?? null }) : bad
    }
    case DEVICE_GRANT: {
      const f = tokenForms[DEVICE_GRANT].safeParse(form)
      return f.success ? flow.redeemDevice(f.data) : bad
    }
    default:
      return { ok: false, error: 'unsupported_grant_type' }
  }
}
