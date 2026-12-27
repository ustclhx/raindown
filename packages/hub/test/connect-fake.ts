import { type AffectedTasksView, fail, ok, type Result } from '@raindown/core'
import { redirectAllowed, returnTo } from '../src/connect/redirect.ts'
import type {
  ConnectAddressView,
  ConnectRequestView,
  ConnectService,
  LoginView,
} from '../src/connect/types.ts'

/**
 * `ConnectService` 的假实现（add-bot-connect 1.4）：全在内存、有状态，按 design 的规则答，
 * 页面不等登录后端就能做完。`CONNECT_FAKE` 里每种情形各有一份现成数据；
 * 客户端那一头的动作（发起申请、换令牌）用返回的 `client` 触发，时间用 `advance` 推。换令牌是真的一次性兑换：
 * 批准时留下一份待兑换的记录，绑定申请的客户端、地址和期限，用过即失效（D5、D7）。
 */

const MINUTE = 60_000
const ADDRESS_TTL = 30 * MINUTE
const REQUEST_TTL = 10 * MINUTE
/** 授权码的有效期；换过的也记到这时，再用一次就让换出的凭据作废。 */
/** 回到本机的 1 分钟，回到别的网站、要人贴代码的 5 分钟。 */
const grantTtl = (local: boolean) => (local ? 1 : 5) * MINUTE
const ISSUER = 'http://127.0.0.1:8123'
const OPEN_MAX = 20
const REQUESTS_PER_ADDRESS = 5
const LOGIN_IDLE = 90 * 24 * 60 * MINUTE
const WRONG_MAX = 5
const WRONG_WINDOW = 10 * MINUTE

export const CONNECT_FAKE = {
  /** 输对了核对码的那个会话。 */
  session: 'session-aa',
  /** 每种情形用的专用地址（10 位，只用不易混的 31 个字符）。 */
  codes: {
    waiting: 'watgaaaaaa',
    browser: 'brwsaaaaaa',
    verified: 'vrfyaaaaaa',
    code_waiting: 'cdwtaaaaaa',
    code_entered: 'cdntaaaaaa',
    relogin: 'rgnaaaaaaa',
    switching: 'swtcaaaaaa',
    switching_old: 'swdaaaaaaa',
    denied: 'dndaaaaaaa',
    connected: 'cnntaaaaaa',
    /** `connected` 那个角色的另一个连接：两份登录都有效，试单各是各的。 */
    connected_second: 'cnndaaaaaa',
    reused: 'rsdaaaaaaa',
    login_expired: 'gnxpaaaaaa',
    expired: 'xprdaaaaaa',
  },
  /** 申请编号。`denied`、`expired` 是已经不在了的。 */
  requests: {
    browser: 'req-browser',
    verified: 'req-verified',
    code_waiting: 'req-code-waiting',
    code_entered: 'req-code-entered',
    relogin: 'req-relogin',
    switching: 'req-switching',
    denied: 'req-denied',
    expired: 'req-expired',
  },
  /** 核对码：一个还没人输，一个已由 `session` 输对。 */
  user_codes: { waiting: 'BDF-KMP', entered: 'GHJ-LNR' },
  roles: { connected: 'demo-bot', relogin: 'aa', switching: 'bb', ended: 'cc' },
} as const

interface FakeAddress {
  code: string
  state: ConnectAddressView['state']
  role: string | null
  created: number
}
interface FakeRequest extends Omit<ConnectRequestView, 'expires_at' | 'role'> {
  expires: number
  session: string | null
  asked: FakeAsked
}
/** 客户端手里的东西：换令牌时原样带来。`device_code` 只有核对码方式有。 */
export interface FakeAsked {
  id: string
  client_id: string
  /** 申请用的专用地址（`resource`）。 */
  code: string
  device_code: string | null
}
/** 一份批准了、等客户端来换的记录：浏览器方式按授权码找，核对码方式按设备码找。 */
interface FakeGrant {
  client_id: string
  client_name: string
  code: string
  role: string
  expires: number
}
/** 换令牌出错时按 RFC 6749、8628 的说法。 */
export type FakeExchangeError =
  | 'invalid_grant'
  | 'authorization_pending'
  | 'access_denied'
  | 'expired_token'
export type FakeExchange = { ok: true; login: LoginView } | { ok: false; error: FakeExchangeError }

export interface ConnectFakeOptions {
  /** 起始时刻（毫秒），默认 2026-01-01T08:00:00Z。 */
  now?: number
  /** `false`：从空的开始，不放现成数据。 */
  seed?: boolean
  /** 已有的角色；默认是现成数据里的四个。 */
  roles?: string[]
}

export function createConnectFake(o: ConnectFakeOptions = {}) {
  let now = o.now ?? Date.parse('2026-01-01T08:00:00.000Z')
  let serial = 0
  const roles = new Set<string>(o.roles ?? Object.values(CONNECT_FAKE.roles))
  const addresses = new Map<string, FakeAddress>()
  const requests = new Map<string, FakeRequest>()
  const logins = new Map<string, LoginView[]>()
  const wrong = new Map<string, number[]>()
  const locked = new Map<string, number>()
  /** 批准了、还没换的：授权码和设备码各记各的，不能互相顶替。 */
  const codeGrants = new Map<string, FakeGrant>()
  const deviceGrants = new Map<string, FakeGrant>()
  /** 换成功过的授权码。 */
  const used = new Map<string, { credential_id: string; expires: number }>()
  const denied = new Set<string>()
  const approvals = new Map<string, { session: string; code: string; expires: number }>()
  /** 手填的凭据：不在 `logins` 里，断开全部时一起撤销。 */
  const manual = new Map<string, string[]>()
  const tasks = new Map<string, AffectedTasksView>()

  /** 改东西的动作一次一个，轮到时才开始核对（真的排在登记表的写入队列里）。 */
  let chain: Promise<unknown> = Promise.resolve()
  const exclusive = <T>(fn: () => T): Promise<T> => {
    const run = chain.then(fn)
    chain = run.catch(() => {})
    return run
  }

  const iso = (ms: number) => new Date(ms).toISOString()
  const urlOf = (code: string) => `${ISSUER}/v1/mcp/${code}`
  const gone = (details?: unknown): Result<never> =>
    fail('failure', 'connect_request_gone', '这个申请不在了', details)
  /** 地址一有变化，它上面没走完的申请、授权码、核对码都不在了（D1）。 */
  const dropPending = (code: string) => {
    for (const r of [...requests.values()]) if (r.code === code) requests.delete(r.id)
    for (const grants of [codeGrants, deviceGrants]) {
      for (const [key, g] of [...grants]) if (g.code === code) grants.delete(key)
    }
  }
  const close = (a: FakeAddress) => {
    a.state = 'closed'
    dropPending(a.code)
  }
  /** 此刻的状态：到期没批准的就是不能用了，不管有没有清理过。 */
  const stateOf = (a: FakeAddress): FakeAddress['state'] =>
    a.state === 'open' && a.created + ADDRESS_TTL <= now ? 'closed' : a.state
  const usable = (code: string): FakeAddress | null => {
    const a = addresses.get(code)
    return a === undefined || stateOf(a) === 'closed' ? null : a
  }
  /** 还在的申请：没过期，地址也还能用。只过滤，不清理：同步的查询不改任何东西。 */
  const live = (): FakeRequest[] =>
    [...requests.values()].filter((r) => r.expires > now && usable(r.code) !== null)
  const newCredential = (): string => {
    serial += 1
    return `tok_${serial.toString(16).padStart(12, '0')}`
  }
  const newTrial = (): string => {
    serial += 1
    return `tr-${serial.toString(16).padStart(12, '0')}`
  }
  const addressView = (a: FakeAddress): ConnectAddressView => ({
    code: a.code,
    url: urlOf(a.code),
    state: stateOf(a),
    role: a.role,
    expires_at: stateOf(a) === 'open' ? iso(a.created + ADDRESS_TTL) : null,
    awaiting_login:
      stateOf(a) === 'bound' &&
      [...codeGrants.values(), ...deviceGrants.values()].some(
        (g) => g.code === a.code && g.expires > now,
      ),
  })
  const requestView = (r: FakeRequest): ConnectRequestView => ({
    id: r.id,
    code: r.code,
    expires_at: iso(r.expires),
    mode: r.mode,
    client: { ...r.client },
    return_to: r.return_to === null ? null : { ...r.return_to },
    user_code: r.user_code,
    role: addresses.get(r.code)?.role ?? null,
  })
  const visible = (id: string, sessionId: string): FakeRequest | null => {
    const r = live().find((x) => x.id === id)
    return r === undefined || (r.mode === 'code' && r.session !== sessionId) ? null : r
  }
  const backTo = (r: FakeRequest, query: Record<string, string>): string =>
    `${r.return_to?.local === false ? 'https' : 'http'}://${r.return_to?.host}/callback?${new URLSearchParams({ ...query, state: 'demo', iss: ISSUER })}`

  /** 假的不会续期，所以从接上那时算起。 */
  const endedOf = (l: LoginView): LoginView['ended'] =>
    l.ended ?? (Date.parse(l.connected_at) + LOGIN_IDLE <= now ? 'expired' : null)

  const nextCode = (): string => {
    serial += 1
    // 末四位用 2–9 写序号，取自同样的 31 个字符。
    const digits = [...serial.toString(8).padStart(4, '0')].map((d) => String(Number(d) + 2))
    return `fakeaa${digits.join('')}`
  }

  const service: ConnectService = {
    createAddress: ({ role: wanted, replaces }) =>
      exclusive(() => {
        const old = replaces === undefined ? undefined : usable(replaces)
        if (old === null || old?.state === 'bound') {
          return fail('failure', 'connect_address_invalid', '只能替换还没批准的接入地址')
        }
        if (old !== undefined && wanted !== undefined && wanted !== old.role) {
          return fail('usage', 'invalid_arguments', '重新生成的地址只能接到原来那个角色')
        }
        const role = old === undefined ? (wanted ?? null) : old.role
        if (role !== null && !roles.has(role)) {
          return fail('failure', 'role_not_found', '没有这个角色')
        }
        if (old !== undefined) close(old)
        const open = [...addresses.values()].filter((a) => stateOf(a) === 'open')
        if (open.length >= OPEN_MAX) {
          close(open.reduce((a, b) => (b.created < a.created ? b : a)))
        }
        const made: FakeAddress = { code: nextCode(), state: 'open', role, created: now }
        addresses.set(made.code, made)
        return ok(addressView(made))
      }),

    address(code) {
      const a = addresses.get(code)
      return a === undefined ? null : addressView(a)
    },

    pending() {
      return live().map((r) =>
        r.mode === 'code'
          ? { mode: 'code' as const, expires_at: iso(r.expires) }
          : {
              mode: 'browser' as const,
              id: r.id,
              client: { ...r.client },
              role: addresses.get(r.code)?.role ?? null,
              expires_at: iso(r.expires),
            },
      )
    },

    request(id, sessionId) {
      const r = visible(id, sessionId)
      return r === null ? null : requestView(r)
    },

    approved(id, sessionId) {
      const a = approvals.get(id)
      return a?.session === sessionId && a.expires > now ? a.code : null
    },

    enterCode: (userCode, sessionId) =>
      exclusive(() => {
        const until = locked.get(sessionId) ?? 0
        if (until > now) return gone({ retry_at: iso(until) })
        const wanted = userCode.replace(/[\s-]/g, '').toUpperCase()
        const found = live().find(
          (r) =>
            r.mode === 'code' &&
            r.user_code?.replace('-', '') === wanted &&
            (r.session === null || r.session === sessionId),
        )
        if (found) {
          found.session = sessionId
          return ok(requestView(found))
        }
        const recent = [...(wrong.get(sessionId) ?? []).filter((t) => t > now - WRONG_WINDOW), now]
        if (recent.length < WRONG_MAX) {
          wrong.set(sessionId, recent)
          return gone()
        }
        wrong.delete(sessionId)
        locked.set(sessionId, now + WRONG_WINDOW)
        return gone({ retry_at: iso(now + WRONG_WINDOW) })
      }),

    approve: (id, input, sessionId) =>
      exclusive(() => {
        const r = visible(id, sessionId)
        const a = r === null ? undefined : addresses.get(r.code)
        if (r === null || a === undefined) return gone()
        if ((a.role === null) !== (input.kind === 'new')) {
          return fail('usage', 'invalid_arguments', '新接的要填名字和项目，已有的只能确认')
        }
        let role = a.role
        if (input.kind === 'new') {
          const problems = [
            ...(input.name.trim() === '' ? [{ path: 'name', message: '名字不能为空' }] : []),
            ...(input.workspaces.length === 0
              ? [{ path: 'workspaces', message: '至少选一个项目' }]
              : []),
          ]
          if (problems.length > 0) {
            return fail('failure', 'invalid_role', '填写的内容有问题', { problems })
          }
          serial += 1
          role = `bot-${String(serial).padStart(6, 'a')}`
          roles.add(role)
        }
        if (role === null || !roles.has(role)) {
          return fail('failure', 'role_not_found', '没有这个角色')
        }
        a.role = role
        a.state = 'bound'
        dropPending(a.code)
        approvals.set(id, { session: sessionId, code: a.code, expires: now + REQUEST_TTL })
        serial += 1
        const key = r.asked.device_code ?? `grant-${serial}`
        const grants = r.asked.device_code === null ? codeGrants : deviceGrants
        grants.set(key, {
          client_id: r.asked.client_id,
          client_name: r.client.name,
          code: r.code,
          role,
          expires: r.mode === 'code' ? r.expires : now + grantTtl(r.return_to?.local ?? true),
        })
        return ok({
          role,
          next:
            r.mode === 'code'
              ? { kind: 'wait' as const }
              : { kind: 'redirect' as const, url: backTo(r, { code: key }) },
        })
      }),

    deny: (id, sessionId) =>
      exclusive(() => {
        const r = visible(id, sessionId)
        if (r === null) return gone()
        requests.delete(id)
        if (r.asked.device_code !== null) denied.add(r.asked.device_code)
        return ok({
          notify:
            r.return_to === null
              ? null
              : { host: r.return_to.host, url: backTo(r, { error: 'access_denied' }) },
        })
      }),

    disconnectAll: (role) =>
      exclusive(() => {
        if (!roles.has(role)) return fail('failure', 'role_not_found', '没有这个角色')
        const revoked = [
          ...(logins.get(role) ?? []).map((l) => l.credential_id),
          ...(manual.get(role) ?? []),
        ]
        logins.delete(role)
        manual.delete(role)
        for (const a of addresses.values()) {
          if (a.state !== 'closed' && a.role === role) dropPending(a.code)
        }
        return ok({
          role,
          revoked,
          files_not_removed: [],
          affected: revoked.length === 0 ? [] : structuredClone(tasks.get(role) ?? []),
        })
      }),

    logins: (role) => (logins.get(role) ?? []).map((l) => ({ ...l, ended: endedOf(l) })),
  }

  /** 客户端那一头：发起一张申请，地址不能用时抛错（真实的登录后端会跳到出错页）。 */
  const ask = (
    code: string,
    init: {
      id?: string
      name?: string
      verified_host?: string | null
      /** 给了就是核对码方式。 */
      user_code?: string
      return_to?: { host: string; local: boolean }
      /** 给了就按它核对写法，并由它得出 `return_to`。 */
      redirect_uri?: string
    } = {},
  ): FakeAsked => {
    const redirect = init.redirect_uri
    if (redirect !== undefined && !redirectAllowed(redirect)) throw new Error('回跳地址不合规矩')
    if (usable(code) === null) throw new Error(`地址 ${code} 不能用了`)
    const waiting = live().filter((r) => r.code === code)
    if (waiting.length >= REQUESTS_PER_ADDRESS) requests.delete((waiting[0] as FakeRequest).id)
    serial += 1
    const id = init.id ?? `req-${serial}`
    const asked: FakeAsked = {
      id,
      client_id: `client-${serial}`,
      code,
      device_code: init.user_code === undefined ? null : `device-${serial}`,
    }
    requests.set(id, {
      id,
      code,
      asked,
      expires: now + REQUEST_TTL,
      mode: init.user_code === undefined ? 'browser' : 'code',
      client: { name: init.name ?? 'Demo Client', verified_host: init.verified_host ?? null },
      return_to:
        init.user_code === undefined
          ? (init.return_to ??
            (redirect === undefined ? undefined : returnTo(redirect)) ?? {
              host: '127.0.0.1:51945',
              local: true,
            })
          : null,
      user_code: init.user_code ?? null,
      session: null,
    })
    return { ...asked }
  }

  /** 这个地址上换出一份登录：同一地址原来的那份作废、不再列出，试单绑定新的这份。 */
  const signIn = (a: { code: string; role: string }, init: Partial<LoginView> = {}): LoginView => {
    const login: LoginView = {
      credential_id: newCredential(),
      client_name: 'Demo Client',
      code: a.code,
      connected_at: iso(now),
      last_used_at: null,
      trial_run_id: newTrial(),
      ended: null,
      ...init,
    }
    logins.set(a.role, [...(logins.get(a.role) ?? []).filter((l) => l.code !== a.code), login])
    return login
  }
  const loginOf = (credentialId: string): LoginView | undefined =>
    [...logins.values()].flat().find((l) => l.credential_id === credentialId)

  /**
   * 客户端来换令牌。浏览器方式带上回跳地址里的 `code`；核对码方式不带，用它自己的设备码。
   * 授权码先取走再核对，核对不过也不能再用；换成功过的再来一次，换出的那份凭据作废（D5）。
   */
  const finish = (asked: FakeAsked, authorizationCode?: string): Promise<FakeExchange> =>
    exclusive(() => {
      const no = (error: FakeExchangeError): FakeExchange => ({ ok: false, error })
      const byDevice = authorizationCode === undefined
      const key = authorizationCode ?? asked.device_code
      if (key === null) return no('invalid_grant')
      const grants = byDevice ? deviceGrants : codeGrants
      const grant = grants.get(key)
      const matches = (g: { client_id: string; code: string }) =>
        g.client_id === asked.client_id && g.code === asked.code
      if (grant === undefined) {
        if (byDevice) {
          const r = [...requests.values()].find((x) => x.asked.device_code === key)
          if (r !== undefined && matches(r.asked)) {
            return no(live().includes(r) ? 'authorization_pending' : 'expired_token')
          }
          return no(denied.has(key) ? 'access_denied' : 'invalid_grant')
        }
        const before = used.get(key)
        const login = before && before.expires > now ? loginOf(before.credential_id) : undefined
        if (login && endedOf(login) === null) {
          login.ended = 'reused'
          dropPending(login.code)
        }
        return no('invalid_grant')
      }
      if (!byDevice) grants.delete(key)
      if (!matches(grant)) return no('invalid_grant')
      grants.delete(key)
      if (grant.expires <= now) return no(byDevice ? 'expired_token' : 'invalid_grant')
      const a = addresses.get(grant.code)
      if (a?.state !== 'bound' || a.role !== grant.role || !roles.has(grant.role)) {
        return no('invalid_grant')
      }
      const login = signIn(
        { code: grant.code, role: grant.role },
        { client_name: grant.client_name },
      )
      if (!byDevice) used.set(key, { credential_id: login.credential_id, expires: grant.expires })
      return { ok: true, login: { ...login } }
    })

  /** 删掉一个角色：凭据撤销、绑到它的地址不能再用。 */
  const removeRole = (role: string): Promise<void> =>
    exclusive(() => {
      roles.delete(role)
      logins.delete(role)
      manual.delete(role)
      for (const a of addresses.values()) if (a.role === role) close(a)
    })

  const asked = new Map<string, FakeAsked>()
  if (o.seed !== false) {
    const { codes, requests: ids, user_codes, roles: names, session } = CONNECT_FAKE
    const put = (code: string, extra: Partial<FakeAddress> = {}) =>
      addresses.set(code, { code, state: 'open', role: null, created: now, ...extra })
    // 预置的登录直接写成，不走兑换。
    const connected = (code: string, role: string, init: Partial<LoginView> = {}) => {
      put(code, { state: 'bound', role })
      signIn({ code, role }, { last_used_at: iso(now), ...init })
    }
    const request = (code: string, id: string, init: Parameters<typeof ask>[1] = {}) =>
      asked.set(id, ask(code, { ...init, id }))

    put(codes.waiting)
    put(codes.browser)
    request(codes.browser, ids.browser)
    put(codes.verified)
    request(codes.verified, ids.verified, {
      verified_host: 'client.example',
      return_to: { host: 'client.example', local: false },
    })
    put(codes.code_waiting)
    request(codes.code_waiting, ids.code_waiting, { user_code: user_codes.waiting })
    put(codes.code_entered)
    request(codes.code_entered, ids.code_entered, { user_code: user_codes.entered })
    const entered = requests.get(ids.code_entered)
    if (entered) entered.session = session
    connected(codes.relogin, names.relogin)
    request(codes.relogin, ids.relogin, { name: 'Another Client' })
    connected(codes.switching_old, names.switching)
    put(codes.switching, { role: names.switching })
    request(codes.switching, ids.switching)
    put(codes.denied)
    connected(codes.connected, names.connected)
    connected(codes.connected_second, names.connected, { client_name: 'Another Client' })
    manual.set(names.connected, [newCredential()])
    tasks.set(names.connected, [
      {
        group: 'running',
        actions: ['takeover', 'reassign'],
        tasks: [{ id: 't_demo', goal: '整理周报', status: 'running', due_at: null }],
      },
    ])
    connected(codes.reused, names.ended, { ended: 'reused' })
    connected(codes.login_expired, names.ended, { ended: 'expired', trial_run_id: null })
    put(codes.expired, { created: now - ADDRESS_TTL })
  }

  return {
    service,
    client: {
      ask,
      finish,
      /** 预置的申请在客户端手里的那一份。 */
      seeded: (id: string): FakeAsked => {
        const found = asked.get(id)
        if (found === undefined) throw new Error(`没有预置的申请 ${id}`)
        return { ...found }
      },
    },
    removeRole,
    now: () => now,
    advance(ms: number) {
      now += ms
    },
  }
}
