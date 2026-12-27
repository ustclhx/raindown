import { fail, ok, type Result } from '@raindown/core'
import type {
  ConnectAddressView,
  ConnectRequestView,
  ConnectService,
  LoginView,
} from '../src/connect/types.ts'

/**
 * `ConnectService` 的假实现（add-bot-connect 1.4）：全在内存、有状态，按 design 的规则答，
 * 页面不等登录后端就能做完。`CONNECT_FAKE` 里每种情形各有一份现成数据；
 * 客户端那一头的动作（发起申请、换到令牌）用返回的 `client` 触发，时间用 `advance` 推。
 */

const MINUTE = 60_000
const ADDRESS_TTL = 30 * MINUTE
const REQUEST_TTL = 10 * MINUTE
const OPEN_MAX = 20
const REQUESTS_PER_ADDRESS = 5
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
    denied: 'dndaaaaaaa',
    connected: 'cnntaaaaaa',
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
}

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

  const iso = (ms: number) => new Date(ms).toISOString()
  const urlOf = (code: string) => `http://127.0.0.1:8123/v1/mcp/${code}`
  const gone = (details?: unknown): Result<never> =>
    fail('failure', 'connect_request_gone', '这个申请不在了', details)
  const dropRequests = (code: string) => {
    for (const r of [...requests.values()]) if (r.code === code) requests.delete(r.id)
  }
  const close = (a: FakeAddress) => {
    a.state = 'closed'
    dropRequests(a.code)
  }
  /** 过期的先清掉，再答。 */
  const sweep = () => {
    for (const a of addresses.values()) {
      if (a.state === 'open' && a.created + ADDRESS_TTL <= now) close(a)
    }
    for (const r of [...requests.values()]) if (r.expires <= now) requests.delete(r.id)
  }
  const addressView = (a: FakeAddress): ConnectAddressView => ({
    code: a.code,
    url: urlOf(a.code),
    state: a.state,
    role: a.role,
    expires_at: a.state === 'open' ? iso(a.created + ADDRESS_TTL) : null,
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
    sweep()
    const r = requests.get(id)
    return r === undefined || (r.mode === 'code' && r.session !== sessionId) ? null : r
  }
  const backTo = (r: FakeRequest, query: string): string =>
    `${r.return_to?.local === false ? 'https' : 'http'}://${r.return_to?.host}/callback?${query}`

  const nextCode = (): string => {
    serial += 1
    // 末四位用 2–9 写序号，取自同样的 31 个字符。
    const digits = [...serial.toString(8).padStart(4, '0')].map((d) => String(Number(d) + 2))
    return `fakeaa${digits.join('')}`
  }

  const service: ConnectService = {
    async createAddress({ role, replaces }) {
      sweep()
      if (role !== undefined && !roles.has(role)) {
        return fail('failure', 'role_not_found', '没有这个角色')
      }
      if (replaces !== undefined) {
        const old = addresses.get(replaces)
        if (old?.state !== 'open') {
          return fail('failure', 'connect_address_invalid', '只能替换还没批准的接入地址')
        }
        close(old)
      }
      const open = [...addresses.values()].filter((a) => a.state === 'open')
      if (open.length >= OPEN_MAX) {
        close(open.reduce((a, b) => (b.created < a.created ? b : a)))
      }
      const made: FakeAddress = {
        code: nextCode(),
        state: 'open',
        role: role ?? null,
        created: now,
      }
      addresses.set(made.code, made)
      return ok(addressView(made))
    },

    address(code) {
      sweep()
      const a = addresses.get(code)
      return a === undefined ? null : addressView(a)
    },

    pending() {
      sweep()
      return [...requests.values()].map((r) =>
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

    enterCode(userCode, sessionId) {
      sweep()
      const until = locked.get(sessionId) ?? 0
      if (until > now) return gone({ retry_at: iso(until) })
      const wanted = userCode.replace(/[\s-]/g, '').toUpperCase()
      const found = [...requests.values()].find(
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
    },

    async approve(id, input, sessionId) {
      const r = visible(id, sessionId)
      const a = r === null ? undefined : addresses.get(r.code)
      if (r === null || a === undefined) return gone()
      if ((a.role === null) !== (input.kind === 'new')) {
        return fail('usage', 'invalid_arguments', '新接的要填名字和项目，已有的只能确认')
      }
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
        a.role = `bot-${String(serial).padStart(6, 'a')}`
        roles.add(a.role)
      } else if (a.role === null || !roles.has(a.role)) {
        return fail('failure', 'role_not_found', '没有这个角色')
      }
      a.state = 'bound'
      dropRequests(a.code)
      return ok({
        role: a.role,
        next:
          r.mode === 'code'
            ? { kind: 'wait' as const }
            : { kind: 'redirect' as const, url: backTo(r, 'code=demo&state=demo') },
      })
    },

    async deny(id, sessionId) {
      const r = visible(id, sessionId)
      if (r === null) return gone()
      requests.delete(id)
      return ok({
        notify:
          r.return_to === null
            ? null
            : { host: r.return_to.host, url: backTo(r, 'error=access_denied&state=demo') },
      })
    },

    logins: (role) => (logins.get(role) ?? []).map((l) => ({ ...l })),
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
    } = {},
  ): string => {
    sweep()
    const a = addresses.get(code)
    if (a === undefined || a.state === 'closed') throw new Error(`地址 ${code} 不能用了`)
    const waiting = [...requests.values()].filter((r) => r.code === code)
    if (waiting.length >= REQUESTS_PER_ADDRESS) requests.delete((waiting[0] as FakeRequest).id)
    serial += 1
    const id = init.id ?? `req-${serial}`
    requests.set(id, {
      id,
      code,
      expires: now + REQUEST_TTL,
      mode: init.user_code === undefined ? 'browser' : 'code',
      client: { name: init.name ?? 'Demo Client', verified_host: init.verified_host ?? null },
      return_to:
        init.user_code === undefined
          ? (init.return_to ?? { host: '127.0.0.1:51945', local: true })
          : null,
      user_code: init.user_code ?? null,
      session: null,
    })
    return id
  }

  /** 客户端换到了令牌：角色多出一份登录，同一地址原来的那份作废、不再列出。 */
  const finish = (
    code: string,
    init: Partial<Pick<LoginView, 'client_name' | 'last_used_at' | 'ended'>> = {},
  ): LoginView => {
    const a = addresses.get(code)
    if (a === undefined || a.state !== 'bound' || a.role === null) {
      throw new Error(`地址 ${code} 还没有批准`)
    }
    serial += 1
    const login: LoginView = {
      credential_id: `tok_${serial.toString(16).padStart(12, '0')}`,
      client_name: init.client_name ?? 'Demo Client',
      code,
      connected_at: iso(now),
      last_used_at: init.last_used_at ?? null,
      ended: init.ended ?? null,
    }
    logins.set(a.role, [...(logins.get(a.role) ?? []).filter((l) => l.code !== code), login])
    return login
  }

  if (o.seed !== false) {
    const { codes, requests: ids, user_codes, roles: names, session } = CONNECT_FAKE
    const put = (code: string, extra: Partial<FakeAddress> = {}) =>
      addresses.set(code, { code, state: 'open', role: null, created: now, ...extra })
    const bound = (role: string) => ({ state: 'bound' as const, role })

    put(codes.waiting)
    put(codes.browser)
    ask(codes.browser, { id: ids.browser })
    put(codes.verified)
    ask(codes.verified, {
      id: ids.verified,
      verified_host: 'client.example',
      return_to: { host: 'client.example', local: false },
    })
    put(codes.code_waiting)
    ask(codes.code_waiting, { id: ids.code_waiting, user_code: user_codes.waiting })
    put(codes.code_entered)
    ask(codes.code_entered, { id: ids.code_entered, user_code: user_codes.entered })
    service.enterCode(user_codes.entered, session)
    put(codes.relogin, bound(names.relogin))
    finish(codes.relogin, { last_used_at: iso(now) })
    ask(codes.relogin, { id: ids.relogin, name: 'Another Client' })
    put(codes.switching, { role: names.switching })
    ask(codes.switching, { id: ids.switching })
    put(codes.denied)
    put(codes.connected, bound(names.connected))
    finish(codes.connected, { last_used_at: iso(now) })
    put(codes.reused, bound(names.ended))
    finish(codes.reused, { last_used_at: iso(now), ended: 'reused' })
    put(codes.login_expired, bound(names.ended))
    finish(codes.login_expired, { last_used_at: iso(now), ended: 'expired' })
    put(codes.expired, { created: now - ADDRESS_TTL })
    sweep()
  }

  return {
    service,
    client: { ask, finish },
    now: () => now,
    advance(ms: number) {
      now += ms
    },
  }
}
