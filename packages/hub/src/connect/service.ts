import {
  createPrincipal,
  fail,
  ok,
  type Principal,
  type PrincipalKind,
  type Result,
  readPrincipal,
  removePrincipalFile,
  shownLine,
} from '@raindown/core'
import type { PrincipalService } from '../principals/service.ts'
import type { BoundIdentity, HubTokenStore, TokenTx } from '../server/tokens.ts'
import type { Cimd } from './cimd.ts'
import { redirectAllowed, redirectRegistered, redirectWith, returnTo } from './redirect.ts'
import {
  CONNECT_CODE_RE,
  digestOf,
  GRANT_TTL,
  type Grant,
  type LoginStore,
  MINUTE,
  newAddress,
  OPEN_MAX,
  type PendingRequest,
  pick,
  REMOTE_GRANT_TTL,
  REQUEST_TTL,
  REQUESTS_PER_ADDRESS,
  type StoredAddress,
  type StoredLogin,
  secretOf,
} from './store.ts'
import type {
  ConnectAddressView,
  ConnectProblem,
  ConnectRequestView,
  ConnectService,
} from './types.ts'

/**
 * 登录接入的规则（add-bot-connect D1、D5–D8）：给页面用的 `ConnectService`，和给登录接口用的 `LoginFlow`。
 *
 * 会改地址、申请、授权码、凭据的动作都在 `tokens.exclusive` 里一次一个，轮到时才核对有效期、会话和地址。
 * 令牌、授权码、核对码不进日志，也不进任何一句出错说明。
 */

/** 给客户端登记用的编号前缀；以 `https://` 开头的是元数据文档。 */
const CLIENT_ID_PREFIX = 'rdc_'
const NAME_MAX = 80
/** 核对码只用 20 个辅音（RFC 8628 §6.1）：不易混，也拼不出词。 */
const USER_CODE_ALPHABET = 'BCDFGHJKLMNPQRSTVWXZ'
const WRONG_MAX = 5
const WRONG_WINDOW = 10 * MINUTE
/** 核对码方式要求客户端隔几秒来取一次；太快的每次加这么多（RFC 8628 §3.5）。 */
export const POLL_SECONDS = 5
/** 对外说 1 小时，实际多认 60 秒，免得一次调用中途失效。 */
export const ACCESS_SECONDS = 3600
const ACCESS_TTL = ACCESS_SECONDS * 1000 + MINUTE
const REFRESH_RE = /^rdr_([A-Za-z0-9_-]{22})[A-Za-z0-9_-]{43}$/

/** RFC 6749 §5.2、8628 §3.5、8707 §2 的错误码；页面和说明里不放别的。 */
export type OAuthErrorCode =
  | 'invalid_request'
  | 'invalid_client'
  | 'invalid_grant'
  | 'invalid_target'
  | 'invalid_redirect_uri'
  | 'invalid_client_metadata'
  | 'unsupported_grant_type'
  | 'authorization_pending'
  | 'slow_down'
  | 'access_denied'
  | 'expired_token'
  | 'temporarily_unavailable'
  | 'server_error'
export type Answer<T> = { ok: true; data: T } | { ok: false; error: OAuthErrorCode }

export interface TokenAnswer {
  access_token: string
  token_type: 'Bearer'
  expires_in: number
  refresh_token: string
}

/** 给登录接口用的那一半；进来的都已经查过形状。 */
export interface LoginFlow {
  /** 登记一个客户端。`redirect_uris` 可以为空：只用核对码的没有回跳。 */
  register(req: {
    name: string | null
    redirect_uris: string[]
  }): Promise<
    Answer<{ client_id: string; name: string; redirect_uris: string[]; issued_at: number }>
  >
  /** 开一张申请，返回编号；开不了就是出错页的原因。 */
  authorize(req: {
    client_id: string
    redirect_uri: string
    resource: string
    state: string | null
    challenge: string
  }): Promise<{ ok: true; id: string } | { ok: false; problem: ConnectProblem }>
  startDevice(req: {
    client_id: string
    resource: string
  }): Promise<Answer<{ device_code: string; user_code: string }>>
  redeemCode(req: {
    code: string
    client_id: string
    redirect_uri: string
    resource: string
    verifier: string
  }): Promise<Answer<TokenAnswer>>
  redeemDevice(req: {
    device_code: string
    client_id: string
    resource: string
  }): Promise<Answer<TokenAnswer>>
  refresh(req: {
    refresh_token: string
    client_id: string
    resource: string | null
  }): Promise<Answer<TokenAnswer>>
}

/** 中枢用的整个登录后端。 */
export interface ConnectBackend {
  service: ConnectService
  flow: LoginFlow
  cimd: Pick<Cimd, 'available'>
  /** 固定用 `127.0.0.1`，不看请求的 `Host`。 */
  issuer(): string
  port(): number | undefined
  /** 这个码此刻是不是一个能用的专用地址。 */
  usable(code: string): boolean
  /** 令牌在这个专用地址上有没有效：令牌、登记、角色、地址四样都要对上。 */
  authenticate(code: string, presented: string): BoundIdentity | null
  /** 启动时和每小时：把停在半路的、太久没用的收拾掉。 */
  sweep(): Promise<void>
}

export interface ConnectDeps {
  home: string
  logins: LoginStore
  tokens: HubTokenStore
  cimd: Cimd
  principals: Pick<PrincipalService, 'evidence' | 'issuable' | 'affectedWithoutCredentials'>
  /** 建一轮绑定这份凭据的试单；已经在写入队列里，不能再排一次。 */
  startTrial(role: string, credentialId: string): Promise<Result<unknown>>
  /** 绑定这份凭据的最近一轮试单编号。 */
  latestTrial(credentialId: string): string | null
  /** 角色文件写成之后通知一声，和角色管理相同。 */
  onRoleWritten?: () => void
  /** 正在监听的端口；还没开始监听时没有。 */
  port(): number | undefined
  logger?: { warn(message: string, detail?: unknown): void }
}

const no = (error: OAuthErrorCode): { ok: false; error: OAuthErrorCode } => ({ ok: false, error })
const iso = (ms: number) => new Date(ms).toISOString()
/** 对方自称的名字：去掉控制符和像密钥的，截短；空了就用给的那个。 */
const displayName = (raw: string | null, otherwise: string) =>
  shownLine(raw ?? '', NAME_MAX) || otherwise

export function createConnect(deps: ConnectDeps): ConnectBackend {
  const { home, logins, tokens, cimd, principals } = deps
  const { now, requests, codeGrants, deviceGrants, denied } = logins
  const wrong = new Map<string, number[]>()
  const locked = new Map<string, number>()
  /** 批准过的申请：谁批的、接的是哪个地址。 */
  const approvals = new Map<string, { session: string; code: string; expires: number }>()

  const issuer = () => `http://127.0.0.1:${deps.port() ?? 0}`
  const urlOf = (code: string) => `${issuer()}/v1/mcp/${code}`
  /** 授权码已经取走、登录还没写好的地址：这一小会儿也算在等。 */
  const signing = new Set<string>()
  const addressOf = (code: string) => logins.data.addresses.find((a) => a.code === code)
  /** `resource` 指的是哪个专用地址：只认逐字相同的写法。 */
  const codeOf = (resource: string): string | null => {
    const code = resource.slice(-10)
    return CONNECT_CODE_RE.test(code) && resource === urlOf(code) ? code : null
  }

  // ---- 给页面看的 ----

  const addressView = (a: StoredAddress): ConnectAddressView => {
    const state = logins.usable(a.code)?.state ?? 'closed'
    return {
      code: a.code,
      url: urlOf(a.code),
      state,
      role: a.role,
      expires_at: state === 'open' ? a.expires_at : null,
      awaiting_login:
        state === 'bound' &&
        (signing.has(a.code) ||
          [...codeGrants.values(), ...deviceGrants.values()].some(
            (g) => g.code === a.code && g.expires > now(),
          )),
    }
  }
  const requestView = (r: PendingRequest): ConnectRequestView => ({
    id: r.id,
    code: r.code,
    expires_at: iso(r.expires),
    mode: r.browser ? 'browser' : 'code',
    client: { name: r.client.name, verified_host: r.client.verified_host },
    return_to: r.browser ? returnTo(r.browser.redirect_uri) : null,
    user_code: r.device?.user_code ?? null,
    role: addressOf(r.code)?.role ?? null,
  })
  const visible = (id: string, session: string): PendingRequest | null => {
    const r = logins.live().find((x) => x.id === id)
    return r === undefined || (r.device && r.device.session !== session) ? null : r
  }
  const valid = (l: StoredLogin) => tokens.active(l.credential_id) !== null
  /** 有效的，加上因故断开、要说明原因的；同一个地址又登录过了，断开的那份就不用再说。 */
  const shownLogins = (): StoredLogin[] => {
    const taken = new Set(logins.data.logins.filter(valid).map((l) => l.code))
    return logins.data.logins.filter(
      (l) => valid(l) || (logins.endedOf(l) !== null && !taken.has(l.code)),
    )
  }
  const loginsOf = (role: string): StoredLogin[] => {
    const mine = new Set(tokens.roleCredentials(role).map((c) => c.id))
    return shownLogins().filter((l) => mine.has(l.credential_id))
  }

  const gone = (details?: unknown): Result<never> =>
    fail('failure', 'connect_request_gone', '这个申请不在了，请回到你的 bot 那里重新登录', details)
  const noRole = (): Result<never> => fail('failure', 'role_not_found', '没有这个角色')
  const unsaved = (): Result<never> =>
    fail('failure', 'write_failed', '没能写进数据目录，这次没有生效，请重试')
  const backTo = (b: NonNullable<PendingRequest['browser']>, params: Record<string, string>) =>
    redirectWith(b.redirect_uri, {
      ...params,
      ...(b.state === null ? {} : { state: b.state }),
      iss: issuer(),
    })

  const service: ConnectService = {
    createAddress: ({ role: wanted, replaces }) =>
      tokens.exclusive(async () => {
        const old = replaces === undefined ? undefined : logins.usable(replaces)
        if (old === null || old?.state === 'bound') {
          return fail('failure', 'connect_address_invalid', '只能替换还没批准的接入地址')
        }
        if (old !== undefined && wanted !== undefined && wanted !== old.role) {
          return fail('usage', 'invalid_arguments', '重新生成的地址只能接到原来那个角色')
        }
        const role = old === undefined ? (wanted ?? null) : old.role
        if (role !== null && (await readPrincipal(home, role)).state === 'absent') return noRole()
        const closing = old === undefined ? [] : [old.code]
        const open = logins.data.addresses.filter(
          (a) => logins.usable(a.code)?.state === 'open' && !closing.includes(a.code),
        )
        const [earliest] = open
        if (earliest !== undefined && open.length >= OPEN_MAX) {
          closing.push(open.reduce((a, b) => (b.created_at < a.created_at ? b : a), earliest).code)
        }
        let code = ''
        const saved = await logins.commit((f) => {
          for (const a of f.addresses) {
            if (closing.includes(a.code)) Object.assign(a, { state: 'closed', expires_at: null })
          }
          code = newAddress(f, role, now()).code
        })
        if (!saved) return unsaved()
        for (const c of closing) logins.drop(c)
        return ok(addressView(addressOf(code) as StoredAddress))
      }),

    address(code) {
      const a = addressOf(code)
      return a === undefined ? null : addressView(a)
    },

    pending: () =>
      logins.live().map((r) => {
        const { id, client, role, expires_at } = requestView(r)
        return r.device
          ? { mode: 'code' as const, expires_at }
          : { mode: 'browser' as const, id, client, role, expires_at }
      }),

    request(id, session) {
      const r = visible(id, session)
      return r === null ? null : requestView(r)
    },

    approved(id, session) {
      const a = approvals.get(id)
      return a?.session === session && a.expires > now() ? a.code : null
    },

    enterCode: (userCode, session) =>
      tokens.exclusive(async () => {
        const until = locked.get(session) ?? 0
        if (until > now()) return gone({ retry_at: iso(until) })
        locked.delete(session)
        const typed = userCode.replace(/[\s-]/g, '').toUpperCase()
        for (const r of logins.live()) {
          const d = r.device
          if (d === null || d.user_code.replace('-', '') !== typed) continue
          if (d.session !== null && d.session !== session) continue
          d.session = session
          return ok(requestView(r))
        }
        const recent = [
          ...(wrong.get(session) ?? []).filter((t) => t > now() - WRONG_WINDOW),
          now(),
        ]
        if (recent.length < WRONG_MAX) {
          wrong.set(session, recent)
          return gone()
        }
        wrong.delete(session)
        const retry = now() + WRONG_WINDOW
        locked.set(session, retry)
        return gone({ retry_at: iso(retry) })
      }),

    approve: (id, input, session) =>
      tokens.exclusive(async () => {
        const r = visible(id, session)
        const a = r === null ? null : logins.usable(r.code)
        if (r === null || a === null) return gone()
        if ((a.role === null) !== (input.kind === 'new')) {
          return fail('usage', 'invalid_arguments', '新接的要填名字和项目，已有的只能确认')
        }
        let role = a.role
        if (input.kind === 'new') {
          let fresh: string
          do fresh = `bot-${pick('23456789abcdefghjkmnpqrstuvwxyz', 6)}`
          while (
            principals.evidence(fresh) !== null ||
            (await readPrincipal(home, fresh)).state !== 'absent'
          )
          const made = await createPrincipal(
            home,
            fresh,
            {
              name: input.name.trim(),
              kind: input.principal_kind,
              workspaces: input.workspaces,
              can: input.can,
              reads_external: input.reads_external,
            },
            principals.evidence,
          )
          if (!made.ok) return made
          role = fresh
        } else if (role === null || (await readPrincipal(home, role)).state === 'absent') {
          return noRole()
        }
        const bound = role
        const at = now()
        const saved = await logins.commit((f) => {
          for (const x of f.addresses) {
            if (x.code === r.code)
              Object.assign(x, { state: 'bound', role: bound, expires_at: null })
          }
          for (const c of f.clients) if (c.client_id === r.client.id) c.last_used_at = iso(at)
        })
        if (!saved) {
          if (input.kind === 'new' && !(await removePrincipalFile(home, bound)).ok) {
            deps.logger?.warn('没有接上，刚建的角色也没能删掉，请在角色页删除', { role: bound })
          }
          return unsaved()
        }
        logins.drop(r.code)
        for (const [k, x] of approvals) if (x.expires <= at) approvals.delete(k)
        approvals.set(id, { session, code: r.code, expires: at + REQUEST_TTL })
        if (input.kind === 'new') deps.onRoleWritten?.()
        const grant: Grant = {
          client: { id: r.client.id, name: r.client.name },
          code: r.code,
          role: bound,
          expires: r.device
            ? r.expires
            : at +
              (r.browser === null || returnTo(r.browser.redirect_uri).local
                ? GRANT_TTL
                : REMOTE_GRANT_TTL),
          browser: r.browser,
        }
        if (r.browser === null) {
          if (r.device) deviceGrants.set(r.device.sha256, grant)
          return ok({ role: bound, next: { kind: 'wait' as const } })
        }
        const code = secretOf(32)
        codeGrants.set(digestOf(code), grant)
        return ok({
          role: bound,
          next: { kind: 'redirect' as const, url: backTo(r.browser, { code }) },
        })
      }),

    deny: (id, session) =>
      tokens.exclusive(async () => {
        const r = visible(id, session)
        if (r === null) return gone()
        requests.delete(id)
        if (r.device) {
          denied.set(r.device.sha256, { client_id: r.client.id, code: r.code, expires: r.expires })
        }
        return ok({
          notify: r.browser
            ? {
                host: returnTo(r.browser.redirect_uri).host,
                url: backTo(r.browser, { error: 'access_denied' }),
              }
            : null,
        })
      }),

    disconnectAll: (role) =>
      tokens.exclusive(async (tx) => {
        const held = tokens.roleCredentials(role)
        if (held.length === 0 && (await readPrincipal(home, role)).state === 'absent') {
          return noRole()
        }
        logins.dropRole(role)
        const ids = [
          ...new Set([
            ...held.filter((c) => c.revoked_at === null).map((c) => c.id),
            ...loginsOf(role).map((l) => l.credential_id),
          ]),
        ]
        const batch = await tx.revoke(ids, { stopIfUnsaved: true })
        if (!batch.saved) {
          return fail(
            'failure',
            'hub_tokens_write_failed',
            '全部连接已在本次运行中断开，但没能写进登记表，中枢重启后可能恢复，请重试',
          )
        }
        return ok({
          role,
          revoked: ids,
          files_not_removed: batch.outcomes.flatMap((o) =>
            o.credential_file?.removed === false && o.credential_file.path !== null
              ? [o.credential_file.path]
              : [],
          ),
          affected: ids.length === 0 ? [] : principals.affectedWithoutCredentials(role),
        })
      }),

    logins(role) {
      const mine = loginsOf(role)
      if (mine.length === 0) return []
      const records = new Map(tokens.roleCredentials(role).map((c) => [c.id, c]))
      return mine.flatMap((l) => {
        const c = records.get(l.credential_id)
        if (c === undefined) return []
        return {
          credential_id: l.credential_id,
          client_name: l.client.name,
          code: l.code,
          connected_at: c.issued_at,
          last_used_at: c.last_used_at,
          trial_run_id: deps.latestTrial(l.credential_id),
          ended: logins.endedOf(l),
        }
      })
    },
  }

  // ---- 给登录接口用的 ----

  interface KnownClient {
    id: string
    name: string
    verified_host: string | null
    redirect_uris: string[]
  }
  /** 这个客户端是谁：登记过的，或者去取它的元数据文档。取文档要等网络，不放在写入队列里。 */
  const clientOf = async (
    id: string,
  ): Promise<{ ok: true; client: KnownClient } | { ok: false; unreachable: boolean }> => {
    if (!id.startsWith('https://')) {
      const c = logins.data.clients.find((x) => x.client_id === id)
      return c === undefined
        ? { ok: false, unreachable: false }
        : {
            ok: true,
            client: { id, name: c.name, verified_host: null, redirect_uris: c.redirect_uris },
          }
    }
    const got = await cimd.fetch(id)
    if (!got.ok) return { ok: false, unreachable: got.reason === 'unreachable' }
    const { doc } = got
    return {
      ok: true,
      client: {
        id,
        name: displayName(doc.name, doc.host),
        verified_host: doc.host,
        redirect_uris: doc.redirect_uris,
      },
    }
  }

  /** 一个地址最多 5 张没处理的，再来的把最早的顶掉。 */
  const open = (r: PendingRequest) => {
    const waiting = logins.live().filter((x) => x.code === r.code)
    const [oldest] = waiting
    if (oldest !== undefined && waiting.length >= REQUESTS_PER_ADDRESS) requests.delete(oldest.id)
    requests.set(r.id, r)
  }

  /** 断开一份登录并留下原因：令牌当场清掉，登记也撤销，列表里还看得到为什么断。 */
  const end = async (tx: TokenTx, id: string, reason: 'reused' | 'expired') => {
    const marked = await logins.commit((f) => {
      for (const l of f.logins) {
        if (l.credential_id === id) Object.assign(l, { ended: reason, access: [], refresh: null })
      }
    })
    if (marked) logins.keepEnded.add(id)
    try {
      await tx.revoke([id])
    } finally {
      logins.keepEnded.delete(id)
    }
  }

  /**
   * 已经不能用、登记表还没写撤销的，收拾掉：太久没用的留下原因；令牌表里没有记录的（文件丢了）直接撤销，记一条。
   * 有人在这个地址上重新登录之前也先收拾它，免得之后的定时收拾把刚开的申请一起清掉。
   */
  const settle = async (tx: TokenTx, code?: string) => {
    for (const id of tokens.stoppedLogins()) {
      const l = logins.data.logins.find((x) => x.credential_id === id)
      if (code !== undefined && l?.code !== code) continue
      if (l !== undefined) await end(tx, id, logins.endedOf(l) ?? 'expired')
      else {
        deps.logger?.warn('登录签发的凭据没有对应的登录记录，已经撤销，那个 bot 要重新接入一次', {
          credential_id: id,
        })
        await tx.revoke([id])
      }
    }
  }

  const newAccess = () => {
    const token = `rda_${secretOf(32)}`
    return { token, stored: { sha256: digestOf(token), expires_at: iso(now() + ACCESS_TTL) } }
  }
  const newRefresh = (family: string) => {
    const token = `rdr_${family}${secretOf(32)}`
    return { token, stored: { sha256: digestOf(token), last_used_at: iso(now()) } }
  }
  const answer = (access: string, refresh: string): Answer<TokenAnswer> => ({
    ok: true,
    data: {
      access_token: access,
      token_type: 'Bearer',
      expires_in: ACCESS_SECONDS,
      refresh_token: refresh,
    },
  })

  /**
   * 签发（D7）：先写令牌表，后写登记表，登记表那一次写入才算数。第 3 步之前停在哪里，新的都用不了、旧的照常；
   * 之后停下，新的可用、旧的已撤销。
   */
  const signOnce = async (
    tx: TokenTx,
    grant: Grant,
    usedCode: string | null,
  ): Promise<Answer<TokenAnswer>> => {
    const address = logins.usable(grant.code)
    if (address?.state !== 'bound' || address.role !== grant.role) return no('invalid_grant')
    const role: Result<Principal> = await principals.issuable(grant.role)
    if (!role.ok) return no('invalid_grant')
    const id = tx.freshId()
    const family = secretOf(16)
    const access = newAccess()
    const refresh = newRefresh(family)
    const same = logins.data.logins.filter((l) => l.code === grant.code).map((l) => l.credential_id)
    const saved = await logins.commit((f) => {
      f.logins.push({
        credential_id: id,
        code: grant.code,
        client: { ...grant.client },
        family: digestOf(family),
        access: [access.stored],
        refresh: refresh.stored,
        ended: null,
      })
      if (usedCode !== null) {
        f.used_codes.push({
          sha256: usedCode,
          credential_id: id,
          expires_at: iso(grant.expires),
        })
      }
    })
    if (!saved) return no('server_error')
    const forget = (ids: string[]) =>
      logins.commit((f) => {
        f.logins = f.logins.filter((l) => !ids.includes(l.credential_id))
      })
    const trial = await deps.startTrial(grant.role, id)
    const kind: PrincipalKind = role.data.kind
    const swapped =
      trial.ok &&
      (await tx.swapLogin({
        id,
        role: grant.role,
        kind,
        reads_external: role.data.reads_external,
        note: `登录：${grant.client.name}`,
        revoke: same,
      }))
    if (!swapped) {
      deps.logger?.warn('登录没有完成：试单或凭据没能写下，旧的连接不受影响', { role: grant.role })
      await forget([id])
      return no('server_error')
    }
    if (same.length > 0) await forget(same)
    return answer(access.token, refresh.token)
  }
  const sign: typeof signOnce = async (tx, grant, usedCode) => {
    signing.add(grant.code)
    try {
      return await signOnce(tx, grant, usedCode)
    } finally {
      signing.delete(grant.code)
    }
  }

  const flow: LoginFlow = {
    register: ({ name, redirect_uris }) =>
      tokens.exclusive(async () => {
        if (!redirect_uris.every(redirectAllowed)) return no('invalid_redirect_uri')
        const client = {
          client_id: `${CLIENT_ID_PREFIX}${secretOf(16)}`,
          name: displayName(name, '没有写名字的工具'),
          redirect_uris,
          created_at: iso(now()),
          last_used_at: null,
        }
        const saved = await logins.commit((f) => {
          f.clients.push(client)
        })
        if (!saved) return no('server_error')
        const { client_id } = client
        return {
          ok: true,
          data: {
            client_id,
            name: client.name,
            redirect_uris,
            issued_at: Math.floor(now() / 1000),
          },
        }
      }),

    async authorize({ client_id, redirect_uri, resource, state, challenge }) {
      const problem = (p: ConnectProblem) => ({ ok: false as const, problem: p })
      const code = codeOf(resource)
      // 先认地址再取文档：没有本人刚生成的地址，谁也不能让中枢往外发请求。
      if (code === null || logins.usable(code) === null) return problem('address-unavailable')
      const found = await clientOf(client_id)
      if (!found.ok) {
        return problem(found.unreachable ? 'identity-unreachable' : 'identity-rejected')
      }
      const { client } = found
      if (
        !redirectAllowed(redirect_uri) ||
        !redirectRegistered(redirect_uri, client.redirect_uris)
      ) {
        return problem('return-address')
      }
      return await tokens.exclusive(async (tx) => {
        if (logins.usable(code) === null) return problem('address-unavailable')
        await settle(tx, code)
        const id = secretOf(16)
        open({
          id,
          code,
          expires: now() + REQUEST_TTL,
          client: { id: client.id, name: client.name, verified_host: client.verified_host },
          browser: { redirect_uri, state, challenge },
          device: null,
        })
        return { ok: true as const, id }
      })
    },

    async startDevice({ client_id, resource }) {
      const code = codeOf(resource)
      if (code === null || logins.usable(code) === null) return no('invalid_target')
      const found = await clientOf(client_id)
      if (!found.ok) return no(found.unreachable ? 'temporarily_unavailable' : 'invalid_client')
      const { client } = found
      return await tokens.exclusive(async (tx) => {
        if (logins.usable(code) === null) return no('invalid_target')
        await settle(tx, code)
        const taken = new Set([...requests.values()].map((r) => r.device?.user_code))
        let user_code: string
        do user_code = `${pick(USER_CODE_ALPHABET, 3)}-${pick(USER_CODE_ALPHABET, 3)}`
        while (taken.has(user_code))
        const device_code = secretOf(32)
        open({
          id: secretOf(16),
          code,
          expires: now() + REQUEST_TTL,
          client: { id: client.id, name: client.name, verified_host: client.verified_host },
          browser: null,
          device: {
            sha256: digestOf(device_code),
            user_code,
            session: null,
            polled: { at: null, interval: POLL_SECONDS },
          },
        })
        return { ok: true as const, data: { device_code, user_code } }
      })
    },

    redeemCode: ({ code, client_id, redirect_uri, resource, verifier }) =>
      tokens.exclusive(async (tx) => {
        const key = digestOf(code)
        const grant = codeGrants.get(key)
        // 先取走再核对：核对不过也不能再用。
        codeGrants.delete(key)
        if (grant === undefined) {
          const before = logins.data.used_codes.find(
            (u) => u.sha256 === key && Date.parse(u.expires_at) > now(),
          )
          const login = logins.data.logins.find((l) => l.credential_id === before?.credential_id)
          if (login && valid(login)) await end(tx, login.credential_id, 'reused')
          return no('invalid_grant')
        }
        const b = grant.browser
        if (
          b === null ||
          grant.expires <= now() ||
          grant.client.id !== client_id ||
          b.redirect_uri !== redirect_uri ||
          codeOf(resource) !== grant.code ||
          b.challenge !== Buffer.from(digestOf(verifier), 'hex').toString('base64url')
        ) {
          return no('invalid_grant')
        }
        return await sign(tx, grant, key)
      }),

    redeemDevice: ({ device_code, client_id, resource }) =>
      tokens.exclusive(async (tx) => {
        const key = digestOf(device_code)
        const mine = (x: { client: { id: string }; code: string }) =>
          x.client.id === client_id && codeOf(resource) === x.code
        const grant = deviceGrants.get(key)
        if (grant !== undefined) {
          if (!mine(grant)) return no('invalid_grant')
          deviceGrants.delete(key)
          return grant.expires <= now() ? no('expired_token') : await sign(tx, grant, null)
        }
        const r = [...requests.values()].find((x) => x.device?.sha256 === key)
        if (r?.device && mine(r)) {
          if (!logins.live().includes(r)) return no('expired_token')
          const { polled } = r.device
          const early = polled.at !== null && now() - polled.at < polled.interval * 1000
          polled.at = now()
          if (!early) return no('authorization_pending')
          polled.interval += POLL_SECONDS
          return no('slow_down')
        }
        const d = denied.get(key)
        return no(
          d && mine({ client: { id: d.client_id }, code: d.code })
            ? 'access_denied'
            : 'invalid_grant',
        )
      }),

    refresh: ({ refresh_token, client_id, resource }) =>
      tokens.exclusive(async (tx) => {
        const family = REFRESH_RE.exec(refresh_token)?.[1]
        const login =
          family === undefined
            ? undefined
            : logins.data.logins.find((l) => l.family === digestOf(family))
        if (login?.refresh == null) return no('invalid_grant')
        const id = login.credential_id
        // 已经断开、太久没用的到此为止，不改写它为什么断开。
        const record = tokens.active(id)
        if (!record?.role) return no('invalid_grant')
        // 随机串对得上、整个令牌却不是当前这个：用过的又来了，不管是谁拿来的，整份作废。
        if (login.refresh.sha256 !== digestOf(refresh_token)) {
          await end(tx, id, 'reused')
          return no('invalid_grant')
        }
        const address = logins.usable(login.code)
        if (
          login.client.id !== client_id ||
          (resource !== null && codeOf(resource) !== login.code) ||
          address?.state !== 'bound' ||
          record.role.id !== address.role ||
          (await readPrincipal(home, record.role.id)).state === 'absent'
        ) {
          return no('invalid_grant')
        }
        const access = newAccess()
        const next = newRefresh(family as string)
        // 先落盘再回：写不成就回错误，手上那个还能再试。
        const saved = await logins.commit((f) => {
          for (const l of f.logins) {
            if (l.credential_id !== id) continue
            l.access.push(access.stored)
            l.refresh = next.stored
          }
        })
        return saved ? answer(access.token, next.token) : no('server_error')
      }),
  }

  return {
    service,
    flow,
    cimd,
    issuer,
    port: deps.port,
    usable: (code) => logins.usable(code) !== null,
    authenticate(code, presented) {
      const id = logins.authenticate(code, presented)
      const record = id === null ? null : tokens.active(id)
      if (id === null || !record?.role || record.role.id !== addressOf(code)?.role) return null
      return tokens.use(id)
    },
    sweep: () =>
      tokens.exclusive(async (tx) => {
        await settle(tx)
        const absent = new Set<string>()
        for (const role of new Set(logins.data.addresses.map((a) => a.role))) {
          if (role !== null && (await readPrincipal(home, role)).state === 'absent')
            absent.add(role)
        }
        // 列表里不会出现的登录：第 3 步之前停下的、断开时没清完的、换掉了没清掉的。
        const known = new Set(tokens.list().map((t) => t.id))
        const keep = new Set(shownLogins().filter((l) => known.has(l.credential_id)))
        const stale = new Set(
          logins.data.logins.filter((l) => !keep.has(l)).map((l) => l.credential_id),
        )
        const orphaned = logins.data.addresses.filter(
          (a) => a.state !== 'closed' && a.role !== null && absent.has(a.role),
        )
        if (stale.size === 0 && orphaned.length === 0) return
        for (const a of orphaned) logins.drop(a.code)
        await logins.commit((f) => {
          f.logins = f.logins.filter((l) => !stale.has(l.credential_id))
          for (const a of f.addresses) {
            if (a.role !== null && absent.has(a.role)) {
              Object.assign(a, { state: 'closed', expires_at: null })
            }
          }
        })
      }),
  }
}
