import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { chmod, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fail, hubTokenId, ok, principalId, type Result, raindownPaths } from '@raindown/core'
import { z } from 'zod'
import { type LoginRecords, type TokenFs, writeAtomic } from '../server/tokens.ts'

/**
 * 登录接入的状态（add-bot-connect D1、D7）。两半：
 * - 落盘的 `state/role-logins.json`（0600，严格模式，原子写）：专用地址、动态登记的客户端、登录签发的令牌摘要、
 *   刚换过的授权码。令牌和授权码只存摘要；
 * - 只在内存里的：没走完的申请、授权码、核对码。地址一有变化就用 `drop` 当场删掉，所以"还在"就等于"地址没变过"。
 *
 * 两半都只在登记表的写入队列里改（`tokens.exclusive`），这里不另设队列。文件读不懂时中枢拒绝启动，
 * 不静默清空：清空以后，角色页上还列着的登录会全部说不清。
 */

export const MINUTE = 60_000
export const HOUR = 60 * MINUTE
export const DAY = 24 * HOUR
/** 没批准的地址多久过期。 */
export const ADDRESS_TTL = 30 * MINUTE
export const OPEN_MAX = 20
/** 不能再用的地址留最近这么多个，好让页面说"过期了"而不是"没有"。 */
const CLOSED_MAX = 100
export const CLIENTS_MAX = 200
/** 登记了却从没被批准过的客户端留多久。 */
const CLIENT_UNUSED_TTL = DAY
export const REQUEST_TTL = 10 * MINUTE
export const REQUESTS_PER_ADDRESS = 5
/** 授权码的有效期；换过的也记到这时。回到本机的程序当场就来换。 */
export const GRANT_TTL = MINUTE
/** 回到别的网站的：那里只显示一串代码，要人复制、贴回工具里，一分钟来不及。 */
export const REMOTE_GRANT_TTL = 5 * MINUTE
/** 续期令牌多久没用就失效。 */
export const REFRESH_IDLE = 90 * DAY

const sha = z.string().regex(/^[0-9a-f]{64}$/)
const at = z.iso.datetime()
/** 去掉易混字符的 31 个小写字母和数字。 */
const CODE_ALPHABET = '23456789abcdefghjkmnpqrstuvwxyz'
export const CONNECT_CODE_RE = /^[2-9a-hjkmnp-z]{10}$/
const addressCode = z.string().regex(CONNECT_CODE_RE)

const loginSchema = z.strictObject({
  credential_id: hubTokenId,
  code: addressCode,
  client: z.strictObject({ id: z.string().max(512), name: z.string().max(200) }),
  /** 这份登录自己的随机串的摘要，续期不变。 */
  family: sha,
  access: z.array(z.strictObject({ sha256: sha, expires_at: at })),
  refresh: z.strictObject({ sha256: sha, last_used_at: at }).nullable(),
  ended: z.enum(['reused', 'expired']).nullable(),
})
const fileSchema = z.strictObject({
  version: z.literal(1),
  addresses: z.array(
    z.strictObject({
      code: addressCode,
      state: z.enum(['open', 'bound', 'closed']),
      role: principalId.nullable(),
      created_at: at,
      expires_at: at.nullable(),
    }),
  ),
  clients: z.array(
    z.strictObject({
      client_id: z.string().max(200),
      name: z.string().max(200),
      redirect_uris: z.array(z.string().max(2048)),
      created_at: at,
      last_used_at: at.nullable(),
    }),
  ),
  logins: z.array(loginSchema),
  used_codes: z.array(z.strictObject({ sha256: sha, credential_id: hubTokenId, expires_at: at })),
})
export type RoleLoginsFile = z.infer<typeof fileSchema>
export type StoredLogin = z.infer<typeof loginSchema>
export type StoredAddress = RoleLoginsFile['addresses'][number]

/** 一张没处理的申请。 */
export interface PendingRequest {
  id: string
  code: string
  expires: number
  client: { id: string; name: string; verified_host: string | null }
  /** 浏览器方式才有。`redirect_uri` 是授权请求里的原串。 */
  browser: { redirect_uri: string; state: string | null; challenge: string } | null
  /** 核对码方式才有。`session` 是输对了的那个网页会话。 */
  device: { sha256: string; user_code: string; session: string | null; polled: Poll } | null
}
/** 核对码方式来取的节奏：上次来取的时刻和现在要求的间隔（秒）。 */
export interface Poll {
  at: number | null
  interval: number
}
/** 批准了、等客户端来换的一份。 */
export interface Grant {
  client: { id: string; name: string }
  code: string
  role: string
  expires: number
  browser: { redirect_uri: string; challenge: string } | null
}

export const roleLoginsPath = (home: string) => join(raindownPaths(home).state, 'role-logins.json')
export const digestOf = (value: string) => createHash('sha256').update(value).digest('hex')
const same = (a: string, b: string) => timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'))
export const secretOf = (bytes: number) => randomBytes(bytes).toString('base64url')
export const pick = (alphabet: string, n: number) =>
  Array.from({ length: n }, () => alphabet[randomInt(alphabet.length)]).join('')

export type LoginFs = Pick<TokenFs, 'writeFile' | 'rename' | 'chmod' | 'unlink'>

export interface LoginStoreOptions {
  now?: () => number
  /** 测试用：让某一次写失败，或停在某一步。 */
  fs?: Partial<LoginFs>
  logger?: { warn(message: string, detail?: unknown): void }
}

export interface LoginStore extends LoginRecords {
  now(): number
  /** 落盘的那一半，只读；要改用 `commit`。 */
  readonly data: Readonly<RoleLoginsFile>
  /** 改完整份写盘，写成了才生效；写不成返回 false，什么都不变。只在写入队列里调用。 */
  commit(change: (draft: RoleLoginsFile) => void): Promise<boolean>
  /** 此刻还能用的地址（`open` 没过期，或 `bound`）；不能用的、没有过的返回 null。 */
  usable(code: string): StoredAddress | null
  requests: Map<string, PendingRequest>
  /** 都按摘要找。授权码和设备码各记各的，不能互相顶替。 */
  codeGrants: Map<string, Grant>
  deviceGrants: Map<string, Grant>
  /** 被拒绝的设备码，留到原来的过期时间，好告诉客户端。 */
  denied: Map<string, { client_id: string; code: string; expires: number }>
  /** 还在的申请：没过期，地址也还能用。 */
  live(): PendingRequest[]
  /** 地址有变化：它上面没走完的申请、授权码、核对码当场删掉。断开一份登录时由 `revoked` 调用。 */
  drop(code: string): void
  /** 角色的全部连接断开或角色删除：绑到它的和只给它留的地址，都 `drop`。返回这些地址。 */
  dropRole(role: string): string[]
  /** 这个地址上访问令牌对得上的那份的凭据编号。它还有没有效由登记表判断，调用方接着问。 */
  authenticate(code: string, presented: string): string | null
  /** 断开的原因；还能用为 null。太久没用是现算的，只在这里算。 */
  endedOf(login: StoredLogin): StoredLogin['ended']
  /** 角色删掉了：绑到它的和只给它留的地址都不能再用。在写入队列里调用。 */
  roleRemoved(role: string): Promise<void>
  /** 撤销时留着这几份的记录：断开的原因要给本人看。 */
  keepEnded: Set<string>
}

const empty = (): RoleLoginsFile => ({
  version: 1,
  addresses: [],
  clients: [],
  logins: [],
  used_codes: [],
})

/** 每次写之前顺手清：过期的令牌和授权码、旧地址、没用过的客户端。 */
function prune(f: RoleLoginsFile, now: number): void {
  const past = (iso: string) => Date.parse(iso) <= now
  for (const a of f.addresses) {
    if (a.state === 'open' && a.expires_at !== null && past(a.expires_at)) {
      a.state = 'closed'
      a.expires_at = null
    }
  }
  const closed = f.addresses.filter((a) => a.state === 'closed')
  const old = new Set(closed.slice(0, Math.max(0, closed.length - CLOSED_MAX)).map((a) => a.code))
  f.addresses = f.addresses.filter((a) => !old.has(a.code))
  f.clients = f.clients.filter(
    (c) => c.last_used_at !== null || Date.parse(c.created_at) + CLIENT_UNUSED_TTL > now,
  )
  // 满了先清从没批准过的里最早的，都批准过才清最久没用的。刚登记的那个（最后一个）不算：清了它就谁也登记不上。
  while (f.clients.length > CLIENTS_MAX) {
    const others = f.clients.slice(0, -1)
    const unused = others.filter((c) => c.last_used_at === null)
    const pool = unused.length > 0 ? unused : others
    const oldest = pool.reduce((a, b) =>
      (b.last_used_at ?? b.created_at) < (a.last_used_at ?? a.created_at) ? b : a,
    )
    f.clients = f.clients.filter((c) => c !== oldest)
  }
  for (const l of f.logins) l.access = l.access.filter((t) => !past(t.expires_at))
  f.used_codes = f.used_codes.filter((u) => !past(u.expires_at))
}

const corrupt = (path: string) =>
  fail(
    'failure',
    'invalid_role_logins',
    `${path} 无法读取或格式不合法，中枢没有改动它。请从备份恢复这个文件；没有备份就把它移走再启动，之后每个登录接入的 bot 要重新接入一次`,
  )

export async function openLoginStore(
  home: string,
  opts: LoginStoreOptions = {},
): Promise<Result<LoginStore>> {
  const path = roleLoginsPath(home)
  const now = opts.now ?? Date.now
  const fs: LoginFs = { writeFile, rename, chmod, unlink, ...opts.fs }
  let data = empty()
  try {
    const parsed = fileSchema.safeParse(JSON.parse(await readFile(path, 'utf8')))
    if (!parsed.success) return corrupt(path)
    data = parsed.data
    await chmod(path, 0o600)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return corrupt(path)
  }

  const requests: LoginStore['requests'] = new Map()
  const codeGrants: LoginStore['codeGrants'] = new Map()
  const deviceGrants: LoginStore['deviceGrants'] = new Map()
  const denied: LoginStore['denied'] = new Map()
  const keepEnded = new Set<string>()

  const expired = (a: StoredAddress) =>
    a.state === 'open' && a.expires_at !== null && Date.parse(a.expires_at) <= now()
  const usable = (code: string) => {
    const a = data.addresses.find((x) => x.code === code)
    return a === undefined || a.state === 'closed' || expired(a) ? null : a
  }
  const endedOf = (l: StoredLogin): StoredLogin['ended'] =>
    l.ended ??
    (l.refresh !== null && Date.parse(l.refresh.last_used_at) + REFRESH_IDLE <= now()
      ? 'expired'
      : null)
  /** 内存里过期的：申请多留一轮，好告诉客户端"过期了"而不是"没有"。 */
  const pruneMemory = () => {
    const t = now()
    for (const [id, r] of requests) if (r.expires + REQUEST_TTL <= t) requests.delete(id)
    for (const m of [codeGrants, deviceGrants, denied])
      for (const [k, v] of m) if (v.expires + REQUEST_TTL <= t) m.delete(k)
  }

  const store: LoginStore = {
    now,
    get data() {
      return data
    },
    async commit(change) {
      const draft = structuredClone(data)
      change(draft)
      prune(draft, now())
      pruneMemory()
      try {
        await writeAtomic(fs, path, `${JSON.stringify(draft)}\n`)
      } catch {
        opts.logger?.warn('登录接入的状态没能写进文件')
        return false
      }
      data = draft
      return true
    },
    usable,
    requests,
    codeGrants,
    deviceGrants,
    denied,
    keepEnded,
    live: () => [...requests.values()].filter((r) => r.expires > now() && usable(r.code) !== null),
    drop(code) {
      for (const [id, r] of requests) if (r.code === code) requests.delete(id)
      for (const m of [codeGrants, deviceGrants])
        for (const [k, g] of m) if (g.code === code) m.delete(k)
    },
    authenticate(code, presented) {
      const digest = digestOf(presented)
      const t = now()
      let found: string | null = null
      // 每一条都比，不因命中提前结束。
      for (const l of data.logins)
        for (const a of l.access)
          if (same(a.sha256, digest) && Date.parse(a.expires_at) > t && l.code === code)
            found = l.credential_id
      return usable(code)?.state === 'bound' ? found : null
    },
    endedOf,
    dropRole(role) {
      const codes = data.addresses
        .filter((a) => a.role === role && a.state !== 'closed')
        .map((a) => a.code)
      for (const code of codes) store.drop(code)
      return codes
    },
    stopped(id) {
      const l = data.logins.find((x) => x.credential_id === id)
      if (l === undefined) return { since: null }
      if (endedOf(l) === null) return null
      const idle = l.ended === null && l.refresh !== null
      return {
        since: idle
          ? new Date(
              Date.parse((l.refresh as { last_used_at: string }).last_used_at) + REFRESH_IDLE,
            ).toISOString()
          : null,
      }
    },
    async revoked(ids, saved) {
      const cut = data.logins.filter((l) => ids.includes(l.credential_id))
      // 断开就是地址有变化：批准了还没换的也一起作废，不能断开之后又冒出一份。留着原因的那几份也一样。
      for (const l of cut) store.drop(l.code)
      const codes = new Set(cut.map((l) => l.credential_id).filter((id) => !keepEnded.has(id)))
      if (!saved || codes.size === 0) return
      // 写不成也不要紧：登记表里已经撤销，两边对不上的一律不认，下次启动时再清。
      await store.commit((f) => {
        f.logins = f.logins.filter((l) => !codes.has(l.credential_id))
      })
    },
    async roleRemoved(role) {
      const codes = store.dropRole(role)
      if (codes.length === 0) return
      // 写不成也不要紧：角色和凭据都不在了，谁也用不了；下次启动时再关。
      await store.commit((f) => {
        for (const a of f.addresses) {
          if (a.role === role) Object.assign(a, { state: 'closed', expires_at: null })
        }
        f.logins = f.logins.filter((l) => !codes.includes(l.code))
      })
    },
  }
  return ok(store)
}

export function newAddress(
  f: RoleLoginsFile,
  role: string | null,
  now: number,
): RoleLoginsFile['addresses'][number] {
  let code: string
  do code = pick(CODE_ALPHABET, 10)
  while (f.addresses.some((a) => a.code === code))
  const made = {
    code,
    state: 'open' as const,
    role,
    created_at: new Date(now).toISOString(),
    expires_at: new Date(now + ADDRESS_TTL).toISOString(),
  }
  f.addresses.push(made)
  return made
}
