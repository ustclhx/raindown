/**
 * 叫醒的地址方式（add-bot-access D10）：对一个已经通过检查的 URL 对象发一次 `POST`。
 *
 * 只依赖 Node 内置模块，Bun 与 Node 下是同一段代码（两种运行时各有一组测试实测）：
 * - 用 `node:http`/`node:https` 的 `request`，显式传入新建的 `Agent`，不走全局代理与代理环境变量；
 * - 直接用传入的 URL 对象发送，不从字符串重新解析；
 * - 不跟随跳转（3xx 记 `redirect_refused`）；拿到状态码就销毁响应，不读内容、不看响应头；
 * - 连接加等响应头一共 `timeoutMs`，超时记 `timeout`；连接失败记 `unreachable`；不重试；
 * - 结果只有结果码，不保留异常、请求或响应对象。
 */
import * as http from 'node:http'
import * as https from 'node:https'

export interface WakeHttpRequest {
  url: URL
  /** 请求体（`wakeNotificationBody` 的结果）。 */
  body: string
  /** 应用设置的请求头（`wakeHttpHeaders` 的结果）。 */
  headers: Record<string, string>
  timeoutMs: number
  /** 中枢停止时取消在途请求。 */
  signal?: AbortSignal | undefined
}

/** 地址方式的结果码：`ok`、`http_<码>`、`redirect_refused`、`timeout`、`unreachable`。 */
export type WakeHttpResult =
  | 'ok'
  | 'redirect_refused'
  | 'timeout'
  | 'unreachable'
  | `http_${number}`

/** 应用设置的请求头：只有这三个，`Authorization` 只在给了鉴权值时出现（D9）。 */
export function wakeHttpHeaders(
  userAgent: string,
  authorization: string | null,
): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'User-Agent': userAgent,
    ...(authorization === null ? {} : { Authorization: `Bearer ${authorization}` }),
  }
}

/**
 * 鉴权值能不能放进请求头：非空、首尾不是空白，只含可见 ASCII 与中间的空格或制表符。
 * 不合法时调用方记 `secret_missing` 且不发。
 */
export function isSendableSecret(value: string | null | undefined): value is string {
  return typeof value === 'string' && /^[\x21-\x7e](?:[\t\x20-\x7e]*[\x21-\x7e])?$/.test(value)
}

export function postWake(req: WakeHttpRequest): Promise<WakeHttpResult> {
  return new Promise((resolve) => {
    let settled = false
    let outgoing: http.ClientRequest | null = null
    const finish = (result: WakeHttpResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      req.signal?.removeEventListener('abort', onAbort)
      outgoing?.destroy()
      agent.destroy()
      resolve(result)
    }
    const onAbort = () => finish('timeout')
    const timer = setTimeout(() => finish('timeout'), req.timeoutMs)
    const secure = req.url.protocol === 'https:'
    const agent = secure
      ? new https.Agent({ keepAlive: false })
      : new http.Agent({ keepAlive: false })
    if (req.signal?.aborted) return finish('timeout')
    req.signal?.addEventListener('abort', onAbort, { once: true })
    try {
      outgoing = (secure ? https : http).request(
        req.url,
        { method: 'POST', agent, headers: req.headers },
        (res) => {
          const status = res.statusCode ?? 0
          res.destroy()
          if (status >= 200 && status < 300) finish('ok')
          else if (status >= 300 && status < 400) finish('redirect_refused')
          else finish(`http_${status}`)
        },
      )
    } catch {
      return finish('unreachable')
    }
    outgoing.on('error', () => finish('unreachable'))
    outgoing.end(req.body)
  })
}
