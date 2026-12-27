/**
 * 中枢向外发请求的共用传输函数（add-bot-access D10；add-observations-and-triage D6）：
 * 地址叫醒与固定地址读取器共用这一段，外部心跳不走这里。
 *
 * - 用 `node:http`/`node:https` 的 `request`，显式传入新建的 `Agent`，不走全局代理与代理环境变量；
 * - 直接用调用方传入的 URL 对象发送（调用方只解析一次，判断与发送用同一个解析结果），不从字符串重新解析；
 * - 一共 `timeoutMs`（连接、等响应头、读响应体都算在内）；停机时由 `signal` 取消；不重试；
 * - 结果只经 `onResponse` / `onError` 由调用方换成自己的结果码，不保留异常、请求或响应对象；
 *   结束时（无论哪种结局）销毁请求与 Agent，响应体没读完的连接随之断开。
 *
 * 只依赖 Node 内置模块：Bun 与 Node 下是同一段代码（叫醒的跨运行时测试在 Node 子进程里直接加载它）。
 */
import * as http from 'node:http'
import * as https from 'node:https'
import type { LookupFunction } from 'node:net'

export interface DirectRequest<T> {
  url: URL
  method: 'GET' | 'POST'
  /** 应用设置的全部请求头。 */
  headers: Record<string, string>
  /** 请求体；`GET` 不带。 */
  body?: string
  timeoutMs: number
  /** 自带的域名解析：连接时核对地址并固定用它返回的那个（add-bot-connect D4）；不给就用系统的。 */
  lookup?: LookupFunction
  /** 中枢停止时取消在途请求。 */
  signal?: AbortSignal | undefined
  /**
   * 请求整个交出去了（`ClientRequest` 触发 `finish`）时调用一次。没调用过就出错，说明对方一定没收到完整的请求；
   * 调用过之后出错、超时，对方可能已经收下（add-bot-connect D16）。
   */
  sent?(): void
  /** 超时的结果（到时才算，调用方可以在里面量用时）。 */
  timeout(): T
  /** 被 `signal` 取消的结果。 */
  aborted(): T
  /** 连接或请求出错（含发送前就抛出的异常）时的结果；拿到的只是错误对象，调用方只取错误码。 */
  error(err: unknown): T
  /**
   * 收到响应头：调用方决定读不读响应体，读完（或读够）后调用 `finish`。
   * `finish` 只认第一次；之后的超时、出错都不再改结果。
   */
  response(res: http.IncomingMessage, finish: (result: T) => void): void
}

export function directRequest<T>(req: DirectRequest<T>): Promise<T> {
  return new Promise((resolve) => {
    let settled = false
    let outgoing: http.ClientRequest | null = null
    let incoming: http.IncomingMessage | null = null
    const finish = (result: T) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      req.signal?.removeEventListener('abort', onAbort)
      incoming?.destroy()
      outgoing?.destroy()
      agent.destroy()
      resolve(result)
    }
    const onAbort = () => finish(req.aborted())
    const timer = setTimeout(() => finish(req.timeout()), req.timeoutMs)
    const secure = req.url.protocol === 'https:'
    const agent = secure
      ? new https.Agent({ keepAlive: false })
      : new http.Agent({ keepAlive: false })
    if (req.signal?.aborted) return finish(req.aborted())
    req.signal?.addEventListener('abort', onAbort, { once: true })
    try {
      outgoing = (secure ? https : http).request(
        req.url,
        {
          method: req.method,
          agent,
          headers: req.headers,
          ...(req.lookup === undefined ? {} : { lookup: req.lookup }),
        },
        (res) => {
          incoming = res
          // 读响应体途中连接断了：按出错处理（已经给出结果的不受影响）。
          res.on('error', (err) => finish(req.error(err)))
          req.response(res, finish)
        },
      )
    } catch (err) {
      return finish(req.error(err))
    }
    outgoing.once('finish', () => req.sent?.())
    outgoing.on('error', (err) => finish(req.error(err)))
    outgoing.end(req.body)
  })
}
