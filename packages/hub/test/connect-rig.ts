import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { loadPrincipal, readPrincipal } from '@raindown/core'
import { createHubApp } from '../src/app.ts'
import {
  type CimdOptions,
  type ConnectBackend,
  createCimd,
  createConnect,
  openLoginStore,
} from '../src/connect/index.ts'
import { type LoginFs, roleLoginsPath } from '../src/connect/store.ts'
import type { ApproveInput } from '../src/connect/types.ts'
import { openTokenStore, type TokenFs } from '../src/index.ts'
import { createPrincipalService } from '../src/principals/service.ts'
import { must, tempLedger } from './ledger-helpers.ts'
import { roleHome } from './roles-fixtures.ts'

/**
 * 真的登录后端，搭在临时目录上（add-bot-connect 第 3 节测试共用）：登记表、令牌表、角色文件都是真的，
 * 接口经 `app.fetch` 走全套路由，时间由测试推。试单只记下来，不写账本；整个中枢的走法在 `connect-hub.test.ts`。
 */

export const PORT = 8123
export const ISSUER = `http://127.0.0.1:${PORT}`
export const USER_TOKEN = 'user-token-for-tests'
export const SESSION = 'session-aa'
export const NEW: ApproveInput = {
  kind: 'new',
  name: '示例',
  workspaces: ['ws/demo'],
  can: [],
  principal_kind: 'automated',
  reads_external: false,
}
export const EXISTING: ApproveInput = { kind: 'existing' }
export const DEVICE = 'urn:ietf:params:oauth:grant-type:device_code'
export const REDIRECT = 'http://127.0.0.1:51945/callback'

/** 全部公网域名都解析成保留地址：开着代理软件的电脑，不会往外发请求。 */
export const behindProxy: NonNullable<CimdOptions['resolve']> = async () => [
  { address: '198.18.0.7', family: 4 },
]

export interface RigOptions {
  /** 给了就在这个数据目录上重新打开，相当于重启。 */
  home?: string
  now?: number
  cimd?: Pick<CimdOptions, 'resolve' | 'request' | 'timeoutMs'>
  loginFs?: Partial<LoginFs>
  tokenFs?: Partial<TokenFs>
  startTrial?: (role: string, credentialId: string) => Promise<{ ok: boolean }>
}

export interface Pkce {
  verifier: string
  challenge: string
}
export const pkce = (): Pkce => {
  const verifier = randomBytes(32).toString('base64url')
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }
}

// biome-ignore lint/suspicious/noExplicitAny: 测试里逐层读任意形状的响应
export type Doc = Record<string, any>
export interface Reply {
  status: number
  headers: Headers
  text: string
  body: Doc
}

type Http = (path: string, init?: RequestInit) => Promise<Reply>
export const replyOf = async (res: Response): Promise<Reply> => {
  const text = await res.text()
  let body: Doc = {}
  try {
    body = JSON.parse(text) as Doc
  } catch {}
  return { status: res.status, headers: res.headers, text, body }
}

/** 客户端那一头的每一步，自己写的、不经开发包：给搭出来的后端和真的中枢共用。 */
export function connectClient(http: Http, backend: ConnectBackend, issuer: string) {
  const post = (path: string, form: Record<string, string>, headers: Record<string, string> = {}) =>
    http(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
      body: new URLSearchParams(form).toString(),
    })
  const register = async (name = 'Demo Client', redirect_uris = [REDIRECT]): Promise<string> => {
    const r = await http('/oauth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: name,
        redirect_uris,
        grant_types: ['authorization_code', 'refresh_token', DEVICE],
      }),
    })
    if (r.status !== 201) throw new Error(`没有登记成：${r.text}`)
    return r.body.client_id
  }
  const urlOf = (code: string) => `${issuer}/v1/mcp/${code}`
  const authorizeQuery = (
    code: string,
    client_id: string,
    challenge: string,
    over: Record<string, string | undefined> = {},
  ): string => {
    const all: Record<string, string | undefined> = {
      response_type: 'code',
      client_id,
      redirect_uri: REDIRECT,
      resource: urlOf(code),
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'demo',
      ...over,
    }
    const q = Object.entries(all).filter((e): e is [string, string] => e[1] !== undefined)
    return `/oauth/authorize?${new URLSearchParams(q)}`
  }
  /** 发起一张浏览器申请。 */
  const ask = async (
    code: string,
    given: { client_id?: string; name?: string; redirect_uri?: string } = {},
  ) => {
    const redirect_uri = given.redirect_uri ?? REDIRECT
    const client_id = given.client_id ?? (await register(given.name, [redirect_uri]))
    const { verifier, challenge } = pkce()
    const r = await http(authorizeQuery(code, client_id, challenge, { redirect_uri }))
    const id = /^\/ui\/connect\/requests\/([\w-]+)$/.exec(r.headers.get('location') ?? '')?.[1]
    if (r.status !== 303 || id === undefined) throw new Error('没有开出申请')
    return { id, client_id, code, verifier, redirect_uri }
  }
  type Asked = Omit<Awaited<ReturnType<typeof ask>>, 'redirect_uri'> & { redirect_uri?: string }
  /** 批准它，拿到回跳里的授权码。 */
  const approve = async (asked: { id: string }, input: ApproveInput = NEW) => {
    const r = must(await backend.service.approve(asked.id, input, SESSION))
    if (r.next.kind !== 'redirect') throw new Error('不是浏览器方式')
    const url = new URL(r.next.url)
    return { role: r.role as string, url, grant: url.searchParams.get('code') as string }
  }
  const redeem = (asked: Asked, grant: string, over: Record<string, string> = {}) =>
    post('/oauth/token', {
      grant_type: 'authorization_code',
      code: grant,
      client_id: asked.client_id,
      redirect_uri: asked.redirect_uri ?? REDIRECT,
      resource: urlOf(asked.code),
      code_verifier: asked.verifier,
      ...over,
    })
  const refresh = (asked: Asked, token: string, over: Record<string, string> = {}) =>
    post('/oauth/token', {
      grant_type: 'refresh_token',
      refresh_token: token,
      client_id: asked.client_id,
      ...over,
    })
  const address = async (opts: { role?: string; replaces?: string } = {}) =>
    must(await backend.service.createAddress(opts)).code
  /** 从头到尾接上一个：返回令牌和它是谁。 */
  const signIn = async (code?: string) => {
    const at = code ?? (await address())
    const relogin = backend.service.address(at)?.role != null
    const asked = await ask(at)
    const { role, grant } = await approve(asked, relogin ? EXISTING : NEW)
    const r = await redeem(asked, grant)
    if (r.status !== 200) throw new Error(`没有换到：${r.text}`)
    const login = backend.service.logins(role).find((l) => l.code === at && l.ended === null)
    return {
      asked,
      role,
      code: at,
      grant,
      access: r.body.access_token as string,
      refresh: r.body.refresh_token as string,
      credential: login?.credential_id as string,
    }
  }
  /** 拿着令牌在一个地址上列一次工具，返回状态码。 */
  const call = async (token: string | null, code: string | null) =>
    (
      await http(code === null ? '/v1/mcp' : `/v1/mcp/${code}`, {
        method: 'POST',
        headers: {
          ...(token === null ? {} : { Authorization: `Bearer ${token}` }),
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      })
    ).status

  return {
    http,
    post,
    register,
    urlOf,
    authorizeQuery,
    ask,
    approve,
    redeem,
    refresh,
    address,
    signIn,
    call,
  }
}

/** 对着一个真的在监听的中枢。 */
export const hubClient = (url: string, backend: ConnectBackend) =>
  connectClient(
    async (path, init = {}) =>
      replyOf(await fetch(`${url}${path}`, { redirect: 'manual', ...init })),
    backend,
    url,
  )

export async function connectRig(roots: string[], cleanups: (() => unknown)[], o: RigOptions = {}) {
  const home = o.home ?? (await roleHome(roots, 'raindown-connect-'))
  let time = o.now ?? Date.parse('2026-01-01T08:00:00.000Z')
  const now = () => time
  const logs: string[] = []
  const logger = {
    info: (...a: unknown[]) => void logs.push(JSON.stringify(a)),
    warn: (...a: unknown[]) => void logs.push(JSON.stringify(a)),
  }
  const logins = must(
    await openLoginStore(home, { now, logger, ...(o.loginFs ? { fs: o.loginFs } : {}) }),
  )
  const tokens = must(
    await openTokenStore(home, { now, logins, ...(o.tokenFs ? { fs: o.tokenFs } : {}) }),
  )
  const ledger = await tempLedger()
  const principals = createPrincipalService({
    entryOf: () => [],
    home,
    tokens,
    ledger: ledger.store,
    onRemoved: (id) => logins.roleRemoved(id),
  })
  const trials: { role: string; credential_id: string; run_id: string }[] = []
  const backend = createConnect({
    home,
    logins,
    tokens,
    cimd: createCimd({ now, resolve: behindProxy, ...o.cimd }),
    principals,
    startTrial: async (role, credential_id) => {
      const made = await (o.startTrial?.(role, credential_id) ?? { ok: true })
      if (made.ok) {
        trials.unshift({ role, credential_id, run_id: `tr-${randomBytes(6).toString('hex')}` })
      }
      return made as never
    },
    latestTrial: (id) => trials.find((t) => t.credential_id === id)?.run_id ?? null,
    port: () => PORT,
    logger,
  })
  const app = createHubApp({
    home,
    token: USER_TOKEN,
    tokens,
    principals: (id) => loadPrincipal(home, id),
    roleEvidence: principals.evidence,
    connect: backend,
  })
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    await tokens.close()
    await ledger.cleanup()
  }
  cleanups.push(close)

  const http = async (path: string, init: RequestInit = {}): Promise<Reply> => {
    const res = await app.fetch(
      new Request(`${ISSUER}${path}`, {
        redirect: 'manual',
        ...init,
        headers: { host: `127.0.0.1:${PORT}`, ...(init.headers as Record<string, string>) },
      }),
    )
    return replyOf(res)
  }
  return {
    home,
    app,
    backend,
    service: backend.service,
    logins,
    tokens,
    principals,
    logs,
    trials,
    ...connectClient(http, backend, ISSUER),
    now,
    advance(ms: number) {
      time += ms
    },
    close,
    roleExists: async (id: string) => (await readPrincipal(home, id)).state === 'ok',
    file: () => readFileSync(roleLoginsPath(home), 'utf8'),
  }
}
export type Rig = Awaited<ReturnType<typeof connectRig>>
