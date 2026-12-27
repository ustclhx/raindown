import { lookup as systemLookup } from 'node:dns/promises'
import { BlockList, isIP, type LookupFunction } from 'node:net'
import { z } from 'zod'
import { type DirectRequest, directRequest } from '../net/direct.ts'
import { redirectAllowed } from './redirect.ts'
import { DAY, MINUTE } from './store.ts'

/**
 * 客户端的元数据文档（add-bot-connect D4）：以 https 网址当 `client_id` 的，去那里取一份文档核对身份。
 *
 * 网址是对方给的，所以按"会被拿来打内网"防：只连公网地址，连接时核对全部解析结果并固定用核对过的那个，不走代理、
 * 不跟跳转，限时限量。失败只分两种，不带对方的内容和网络错误：取不到（可以重试），不合格（重试也没用）。
 */

/** 用来判断这台电脑能不能直接解析公网域名；只查域名，不发请求。 */
const PROBE_HOST = 'modelcontextprotocol.io'
const VERDICT_TTL = 10 * MINUTE
const FETCH_TIMEOUT_MS = 5000
/** 登录说明要等这次探测：解析挂住时按不可用答，客户端还能改用动态登记。 */
const PROBE_TIMEOUT_MS = 2000
const BODY_MAX = 5 * 1024
const CACHE_ENTRIES = 32

export interface ClientDocument {
  client_id: string
  name: string | null
  redirect_uris: string[]
  /** 核对过的主机名。 */
  host: string
}
export type CimdResult =
  | { ok: true; doc: ClientDocument }
  | { ok: false; reason: 'unreachable' | 'rejected' }

export interface Cimd {
  /** 此刻能不能取：说明里据此写不写支持。结果记 10 分钟。 */
  available(): Promise<boolean>
  fetch(clientId: string): Promise<CimdResult>
}

export interface Address {
  address: string
  family: number
}
export interface CimdOptions {
  now?: () => number
  /** 解析一个域名得到的全部地址；测试用它摆出各种内网地址。 */
  resolve?: (host: string) => Promise<Address[]>
  /** 真正发请求的一步；测试用它接到本机的假服务上。 */
  request?: <T>(req: DirectRequest<T>) => Promise<T>
  timeoutMs?: number
}

const V4_RESERVED = new BlockList()
for (const [net, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  V4_RESERVED.addSubnet(net, bits, 'ipv4')
}
/** IPv6 反过来：只有这一段是公网，再去掉里面的特殊用途。映射的 IPv4、NAT64、本地地址都不在这一段。 */
const V6_GLOBAL = new BlockList()
V6_GLOBAL.addSubnet('2000::', 3, 'ipv6')
const V6_RESERVED = new BlockList()
for (const [net, bits] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
] as const) {
  V6_RESERVED.addSubnet(net, bits, 'ipv6')
}

export function isPublicAddress(address: string): boolean {
  const kind = isIP(address)
  if (kind === 4) return !V4_RESERVED.check(address, 'ipv4')
  if (kind !== 6 || address.includes('%') || address.includes('.')) return false
  return V6_GLOBAL.check(address, 'ipv6') && !V6_RESERVED.check(address, 'ipv6')
}
const allPublic = (found: readonly Address[]) =>
  found.length > 0 && found.every((a) => isPublicAddress(a.address))

/** 网址本身合不合规矩；不合的不去解析。 */
export function clientIdUrl(raw: string): URL | null {
  if (raw.length > 512 || !raw.startsWith('https://') || !URL.canParse(raw)) return null
  const url = new URL(raw)
  // 解析后还和原文一样：大小写、`..`、省略写法的 IP 之类的变体一律不收。
  if (url.href !== raw || url.username !== '' || url.password !== '' || raw.includes('#')) {
    return null
  }
  if (url.pathname.length < 2 || /(^|\/)(\.|%2e){1,2}(\/|$)/i.test(url.pathname)) return null
  if (url.hostname.startsWith('[') || isIP(url.hostname) !== 0) return null
  return url
}

const document = z.looseObject({
  client_id: z.string(),
  client_name: z.string().max(1000).optional(),
  redirect_uris: z.array(z.string()).min(1).max(50),
  token_endpoint_auth_method: z.string().optional(),
  token_endpoint_auth_methods_supported: z.array(z.string()).optional(),
})

function check(text: string, clientId: string): ClientDocument | null {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return null
  }
  const parsed = document.safeParse(raw)
  if (!parsed.success) return null
  const d = parsed.data
  if (d.client_id !== clientId || 'client_secret' in d || 'client_secret_expires_at' in d) {
    return null
  }
  const methods = [
    ...(d.token_endpoint_auth_method === undefined ? [] : [d.token_endpoint_auth_method]),
    ...(d.token_endpoint_auth_methods_supported ?? []),
  ]
  // 没有密钥能给它，所以它得肯不带密钥来换；写法不合规矩的回跳地址当它没登记。
  const redirects = d.redirect_uris.filter(redirectAllowed)
  if (!methods.includes('none') || redirects.length === 0) return null
  return {
    client_id: clientId,
    name: d.client_name ?? null,
    redirect_uris: redirects,
    host: new URL(clientId).host,
  }
}

/** 按对方的缓存头，夹在 5 分钟到 24 小时之间。 */
function cacheFor(header: string | undefined): number {
  const seconds = Number(/(?:^|[\s,])max-age=(\d{1,9})/i.exec(header ?? '')?.[1] ?? 0)
  return Math.min(DAY, Math.max(5 * MINUTE, seconds * 1000))
}

class PrivateAddress extends Error {}
type Fetched = { kind: 'ok'; text: string; cache: number } | { kind: 'bad' | 'network' | 'private' }

export function createCimd(o: CimdOptions = {}): Cimd {
  const now = o.now ?? Date.now
  const resolve = o.resolve ?? ((host: string) => systemLookup(host, { all: true }))
  const send = o.request ?? directRequest
  let verdict: { ok: boolean; until: number } | null = null
  const cache = new Map<string, { doc: ClientDocument; until: number }>()

  const probe = async (): Promise<boolean> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<false>((r) => {
      timer = setTimeout(r, Math.min(PROBE_TIMEOUT_MS, o.timeoutMs ?? PROBE_TIMEOUT_MS), false)
    })
    const ok = await Promise.race([resolve(PROBE_HOST).then(allPublic, () => false), late])
    clearTimeout(timer)
    verdict = { ok, until: now() + VERDICT_TTL }
    return ok
  }
  /** 同时来的共用一次探测。 */
  let probing: Promise<boolean> | null = null
  const judge = (): Promise<boolean> => {
    probing ??= probe().finally(() => {
      probing = null
    })
    return probing
  }
  const available = async () =>
    verdict !== null && verdict.until > now() ? verdict.ok : await judge()

  /** 连接时才解析，核对全部结果，再把核对过的那一个交给连接：中间没有第二次解析。 */
  const pinned: LookupFunction = (host, options, done) => {
    resolve(host).then(
      (found) => {
        const [first] = found
        if (first === undefined || !allPublic(found)) {
          done(new PrivateAddress(), '', 4)
        } else if (options.all) {
          done(null, [{ address: first.address, family: first.family }])
        } else done(null, first.address, first.family)
      },
      (err) => done(err as NodeJS.ErrnoException, '', 4),
    )
  }

  const get = (url: URL) =>
    send<Fetched>({
      url,
      method: 'GET',
      headers: { Accept: 'application/json', 'User-Agent': 'Raindown' },
      timeoutMs: o.timeoutMs ?? FETCH_TIMEOUT_MS,
      lookup: pinned,
      timeout: () => ({ kind: 'network' }),
      aborted: () => ({ kind: 'network' }),
      error: (err) => ({ kind: err instanceof PrivateAddress ? 'private' : 'network' }),
      response(res, finish) {
        const type = (res.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
        if (res.statusCode !== 200) {
          return finish({ kind: (res.statusCode ?? 0) >= 500 ? 'network' : 'bad' })
        }
        if (type !== 'application/json' && !/^application\/[\w.-]+\+json$/.test(type)) {
          return finish({ kind: 'bad' })
        }
        const chunks: Buffer[] = []
        let size = 0
        res.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > BODY_MAX) return finish({ kind: 'bad' })
          chunks.push(chunk)
        })
        res.on('end', () => {
          const header = res.headers['cache-control']
          finish({
            kind: 'ok',
            text: Buffer.concat(chunks).toString('utf8'),
            cache: cacheFor(header),
          })
        })
        // 没收完就断了。
        res.on('close', () => finish({ kind: 'network' }))
      },
    })

  return {
    available,
    async fetch(clientId) {
      const url = clientIdUrl(clientId)
      if (url === null) return { ok: false, reason: 'rejected' }
      const hit = cache.get(clientId)
      if (hit !== undefined && hit.until > now()) return { ok: true, doc: hit.doc }
      cache.delete(clientId)
      if (!(await available())) return { ok: false, reason: 'unreachable' }
      const got = await get(url)
      if (got.kind === 'network') {
        verdict = { ok: false, until: now() + VERDICT_TTL }
        return { ok: false, reason: 'unreachable' }
      }
      // 解析到内网：是这台电脑刚开了代理，还是这个网址本身就指着内网，再看一眼别的公网域名就知道。
      if (got.kind === 'private') {
        return { ok: false, reason: (await judge()) ? 'rejected' : 'unreachable' }
      }
      const doc = got.kind === 'ok' ? check(got.text, clientId) : null
      if (got.kind !== 'ok' || doc === null) return { ok: false, reason: 'rejected' }
      const oldest = cache.keys().next().value
      if (cache.size >= CACHE_ENTRIES && oldest !== undefined) cache.delete(oldest)
      cache.set(clientId, { doc, until: now() + got.cache })
      return { ok: true, doc }
    },
  }
}
