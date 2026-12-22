/**
 * 固定地址读取器（add-observations-and-triage D6；address-probe）：读数据源文件里登记的 `probe.url`，
 * 判断对方此刻是否正常。三个调用者（计划探测、本人"再探一次"、交付取证）都经这一个函数。
 *
 * - 地址只来自调用方传入的探测设置（取自登记的数据源文件），这里不接受任何别的地址；只解析一次。
 * - 与地址叫醒共用传输函数（`net/direct.ts`）：新建 Agent、不经代理环境变量、不跟随跳转、不重试。
 * - 请求：`GET`、无请求体，请求头只有 User-Agent、Accept、`Accept-Encoding: identity` 与可选的鉴权。
 * - 响应体只在登记了 `expect_text` 时读，最多 64 KiB，边读边数、到上限立刻断开；不解压；只判断
 *   "是否包含"。响应头与内容不保存、不记日志、不出现在结果里：结果只有结果码、状态码、用时、
 *   是否命中与读了多少字节。
 * - 总超时 10 秒（含读响应体）；停机时由 `signal` 取消，结果为 `cancelled`，调用方不写它。
 */
import { createSocket } from 'node:dgram'
import {
  isNumericLoopbackHost,
  type ProbeOutcome,
  parseWakeUrl,
  probeOutcomeOf,
  type SourceProbe,
  VERSION,
  wakeSecretPath,
} from '@raindown/core'
import { type DirectRequest, directRequest } from '../net/direct.ts'
import { isSendableSecret } from '../wake/http.ts'

/** 总超时（D6）：连接、等响应头、读响应体一共 10 秒。 */
export const PROBE_TIMEOUT_MS = 10_000
/** 响应体最多读这么多字节（D6），只在这里面找期望文字。 */
export const PROBE_BODY_MAX_BYTES = 64 * 1024

/** 一次探测的结果：只有结果码与几项数字，不含响应头和内容。 */
export interface ProbeReading {
  code: string
  outcome: ProbeOutcome
  /** 对方回的状态码；没有收到合法响应头时为 null。 */
  http_status: number | null
  duration_ms: number
  /** 是否命中期望文字；没登记 `expect_text` 或没读响应体时为 null。 */
  matched: boolean | null
  /** 实际读进来参与匹配的字节数（不超过 64 KiB）。 */
  bytes: number
}

/** 停机取消：不是结果，调用方不写。 */
export const PROBE_CANCELLED = 'cancelled' as const

/** 发请求的那一步；只有测试替换它（注入系统错误码、计数）。 */
export type ProbeTransport = <T>(req: DirectRequest<T>) => Promise<T>

export interface ReadProbeOptions {
  /** 从密钥服务内存里取 `authorization` 引用的值（路径不带 `secret://`）；取不到为 null 或 undefined。 */
  secret(path: string): string | null | undefined
  signal?: AbortSignal
  now?: () => number
  timeoutMs?: number
  transport?: ProbeTransport
  hasRoute?: () => Promise<boolean>
}

// UDP connect 只让内核选路，不发送数据。用数字文档地址，不查域名。
// Bun 在没有路时也可能回调成功，必须确认内核确实选出了源地址。
function hasRouteTo(type: 'udp4' | 'udp6', address: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createSocket(type)
    const finish = (ok: boolean) => {
      socket.close()
      resolve(ok)
    }
    socket.once('error', () => finish(false))
    socket.connect(9, address, (err?: Error) => {
      const local = !err && socket.address().address
      finish(!!local && local !== '0.0.0.0' && local !== '::')
    })
  })
}

async function hasRoute() {
  return (await hasRouteTo('udp4', '192.0.2.1')) || (await hasRouteTo('udp6', '2001:db8::1'))
}

/** 系统错误码到结果码（address-probe"探测结果"）。本机网络不可用的码在隔离环境里实测采集（tasks 3.3）。 */
export function probeErrorCode(err: unknown): string {
  const code =
    err !== null && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : ''
  switch (code) {
    case 'ECONNREFUSED':
      return 'refused'
    case 'DNS_ENOTFOUND':
    case 'ENOTFOUND':
      return 'dns_not_found'
    // 本机网络不可用：Linux 断网（容器 --network none）时域名解析报 EAI_AGAIN、连外网数字地址报 ENETUNREACH。
    case 'EAI_AGAIN':
    case 'ENETUNREACH':
    case 'EADDRNOTAVAIL':
    case 'ENETDOWN':
      return 'local_network'
    case 'ECONNRESET':
    case 'ECONNABORTED':
    case 'EPIPE':
      return 'reset'
    case 'ETIMEDOUT':
      return 'timeout'
    case 'EPROTO':
    case 'DEPTH_ZERO_SELF_SIGNED_CERT':
    case 'SELF_SIGNED_CERT_IN_CHAIN':
    case 'HOSTNAME_MISMATCH':
      return 'tls_error'
  }
  if (/^(ERR_SSL_|ERR_TLS_|CERT_|UNABLE_TO_)/.test(code)) return 'tls_error'
  return 'unreachable'
}

const statusExpected = (status: number, expect: readonly number[] | undefined) =>
  expect ? expect.includes(status) : status >= 200 && status <= 299

/**
 * 按登记的探测设置探一次。地址只来自 `probe.url`；调用方负责出发前与返回后核对数据源快照（D6）。
 */
export async function readProbe(
  probe: SourceProbe,
  o: ReadProbeOptions,
): Promise<ProbeReading | typeof PROBE_CANCELLED> {
  const now = o.now ?? Date.now
  const started = now()
  const done = (
    code: string,
    extra: Partial<Pick<ProbeReading, 'http_status' | 'matched' | 'bytes'>> = {},
  ): ProbeReading => ({
    code,
    outcome: probeOutcomeOf(code) ?? 'fail',
    http_status: extra.http_status ?? null,
    duration_ms: Math.max(0, now() - started),
    matched: extra.matched ?? null,
    bytes: extra.bytes ?? 0,
  })
  // 地址只解析这一次：判断（鉴权能不能带）与发送用同一个 URL 对象。登记时已核对过格式。
  const parsed = parseWakeUrl(probe.url)
  if (!parsed.ok) return done('unreachable')
  const url = parsed.url
  let authorization: string | null = null
  if (probe.authorization !== undefined) {
    const path = wakeSecretPath(probe.authorization)
    const value = path === null ? null : o.secret(path)
    // 取不到、值放不进请求头、地址不是 https 或数字回环：本机原因，不发请求。
    if (!isSendableSecret(value) || (url.protocol !== 'https:' && !isNumericLoopbackHost(url))) {
      return done('secret_missing')
    }
    authorization = value
  }
  const headers: Record<string, string> = {
    'User-Agent': `raindown-probe/${VERSION}`,
    Accept: '*/*',
    'Accept-Encoding': 'identity',
    ...(authorization === null ? {} : { Authorization: `Bearer ${authorization}` }),
  }
  const needle = probe.expect_text === undefined ? null : Buffer.from(probe.expect_text, 'utf8')
  type Outcome = ProbeReading | typeof PROBE_CANCELLED
  const send = o.transport ?? directRequest
  let status: number | null = null
  let bytes = 0
  const failed = (code: string) => done(code, { http_status: status, bytes })
  const result = await send<Outcome | 'check_host_route'>({
    url,
    method: 'GET',
    headers,
    timeoutMs: o.timeoutMs ?? PROBE_TIMEOUT_MS,
    signal: o.signal,
    timeout: () => failed('timeout'),
    aborted: () => PROBE_CANCELLED,
    error: (err) =>
      (err as { code?: string } | null)?.code === 'EHOSTUNREACH'
        ? 'check_host_route'
        : failed(probeErrorCode(err)),
    response(res, finish) {
      const received = res.statusCode ?? 0
      // 账本与采样只接受 100–599，非标准响应不能让取证一直停在正在查。
      if (received < 100 || received > 599) return finish(done('unreachable'))
      status = received
      if (!statusExpected(status, probe.expect_status)) {
        // 跳转不跟随：3xx 不在期望里就是 http_<码>。不读响应体。
        finish(done(`http_${status}`, { http_status: status }))
        return
      }
      if (needle === null) {
        finish(done('ok', { http_status: status }))
        return
      }
      const encoding = res.headers['content-encoding']
      if (encoding !== undefined && encoding.trim().toLowerCase() !== 'identity') {
        finish(done('encoding_unsupported', { http_status: status }))
        return
      }
      // 边读边数：只保留前 64 KiB 用于匹配，到上限立即结束（传输函数随之断开连接）。
      const body = Buffer.allocUnsafe(PROBE_BODY_MAX_BYTES)
      const verdict = (matched: boolean) =>
        finish(done(matched ? 'ok' : 'text_missing', { http_status: status, matched, bytes }))
      let complete = false
      res.on('data', (chunk: Buffer) => {
        const room = PROBE_BODY_MAX_BYTES - bytes
        if (complete || room <= 0) return
        const part = chunk.length > room ? chunk.subarray(0, room) : chunk
        const start = Math.max(0, bytes - needle.length + 1)
        part.copy(body, bytes)
        bytes += part.length
        const matched = body.subarray(start, bytes).includes(needle)
        if (matched || bytes >= PROBE_BODY_MAX_BYTES) {
          complete = true
          verdict(matched)
        }
      })
      res.on('end', () => {
        if (!complete) verdict(false)
      })
    },
  })
  if (result === PROBE_CANCELLED) return result
  if (result !== 'check_host_route' && result.code !== 'dns_not_found') return result
  // macOS 断网和域名不存在可能同报 ENOTFOUND。只在错误有歧义时查路由。
  const online = await (o.hasRoute ?? hasRoute)()
  if (o.signal?.aborted) return PROBE_CANCELLED
  return failed(
    online ? (result === 'check_host_route' ? 'unreachable' : 'dns_not_found') : 'local_network',
  )
}
