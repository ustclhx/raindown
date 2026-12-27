/**
 * 叫醒的地址方式（add-bot-access D10）：对一个已经通过检查的 URL 对象发一次 `POST`。
 *
 * 只依赖 Node 内置模块，Bun 与 Node 下是同一段代码（两种运行时各有一组测试实测）：
 * - 经与固定地址读取器共用的传输函数 `net/direct.ts` 发送：新建 `Agent`、不走代理、直接用传入的 URL 对象；
 * - 不跟随跳转（3xx 记 `redirect_refused`）；拿到状态码就销毁响应，不读内容、不看响应头；
 * - 连接加等响应头一共 `timeoutMs`，超时记 `timeout`；连接失败记 `unreachable`；不重试；
 * - 结果只有结果码，不保留异常、请求或响应对象；请求有没有整个交出去经 `onSent` 告诉调用方。
 */
import { directRequest } from '../net/direct.ts'

export interface WakeHttpRequest {
  url: URL
  /** 请求体（`wakeRequestBody` 的结果）。 */
  body: string
  /** 应用设置的请求头（`wakeHttpHeaders` 的结果）。 */
  headers: Record<string, string>
  timeoutMs: number
  /** 中枢停止时取消在途请求。 */
  signal?: AbortSignal | undefined
  /** 请求整个交出去时调用一次；没调用过就 `unreachable`，说明对方一定没收到。 */
  onSent?: (() => void) | undefined
}

/** 地址方式的结果码：`ok`、`http_<码>`、`redirect_refused`、`timeout`、`unreachable`。 */
export type WakeHttpResult =
  | 'ok'
  | 'redirect_refused'
  | 'timeout'
  | 'unreachable'
  | `http_${number}`

/**
 * 应用设置的请求头：固定的两个，`Authorization` 只在给了鉴权值时出现（D9），后面是角色文件里另写的
 * （add-bot-connect D15；名字与前面的不重，由文件校验保证）。
 */
export function wakeHttpHeaders(
  userAgent: string,
  authorization: string | null,
  extra: Readonly<Record<string, string>> = {},
): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'User-Agent': userAgent,
    ...(authorization === null ? {} : { Authorization: `Bearer ${authorization}` }),
    ...extra,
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
  return directRequest<WakeHttpResult>({
    url: req.url,
    method: 'POST',
    headers: req.headers,
    body: req.body,
    timeoutMs: req.timeoutMs,
    signal: req.signal,
    ...(req.onSent === undefined ? {} : { sent: req.onSent }),
    timeout: () => 'timeout',
    aborted: () => 'timeout',
    error: () => 'unreachable',
    response(res, finish) {
      const status = res.statusCode ?? 0
      if (status >= 200 && status < 300) finish('ok')
      else if (status >= 300 && status < 400) finish('redirect_refused')
      else finish(`http_${status}`)
    },
  })
}
