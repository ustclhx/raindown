import { readFileSync } from 'node:fs'
import { raindownPaths } from '@raindown/core'
import { type RunningHub, runHub } from '../src/index.ts'
import type { HubClock } from '../src/server/clock.ts'

/**
 * 角色领取端到端测试（add-role-claims 第 12 节）共用的中枢夹具：真实的 `runHub`（真实端口、真实定时器），
 * 墙钟可由测试推进。只给测试用。
 *
 * 时钟：`now()` 从当天本地 10:00 起步、随真实时间流逝，再加上测试推进的偏移；`monotonic()` 是真实的单调时间加偏移。每个定时器同时按真实延迟排一次、
 * 按墙钟记一笔——`advance(ms)` 把偏移加上后，立即依次执行墙钟已到点的定时器（并取消它们的真实计时），
 * 所以中枢每 30 秒一次的领取到期清扫在推进之后马上跑一轮，不用真等；
 * 没推进时一切照真实时间走（事件流心跳、请求超时等不受影响）。
 */
/** 测试时钟起步的本地钟点（上午 10 点）：离静默时段和每日摘要时间都远，推进几个小时也碰不到。 */
const E2E_CLOCK_START_HOUR_MS = 10 * 3_600_000

const startOfLocalToday = () => {
  const d = new Date()
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

export class E2eClock implements HubClock {
  private offset = 0
  private nextId = 0
  private readonly timers = new Map<
    number,
    { at: number; callback: () => void | Promise<void>; cancelReal: () => void }
  >()

  /**
   * 起点固定在当天本地时间 10:00，不从真实时刻起步：收件箱的静默时段（默认 23:00–08:00）、每日摘要这类
   * 按"几点钟"走的行为，不能随测试是白天跑还是夜里跑而变。只用当天的日期，免得和按真实日期命名的东西差出几天。
   */
  private readonly base = E2E_CLOCK_START_HOUR_MS + startOfLocalToday()
  private readonly startedAt = Date.now()

  now = () => this.base + (Date.now() - this.startedAt) + this.offset
  /** 单调时钟与墙钟一起推进（推进表示机器醒着过了这么久，不是睡眠），免得中枢把推进当成睡眠恢复。 */
  monotonic = () => performance.now() + this.offset

  setTimeout(callback: () => void | Promise<void>, delayMs: number) {
    const id = ++this.nextId
    const real = setTimeout(() => {
      if (!this.timers.delete(id)) return
      void callback()
    }, delayMs)
    this.timers.set(id, {
      at: this.now() + delayMs,
      callback,
      cancelReal: () => clearTimeout(real),
    })
    return () => {
      const t = this.timers.get(id)
      if (!t) return
      t.cancelReal()
      this.timers.delete(id)
    }
  }

  /** 推进墙钟，并按到点先后执行墙钟已到的定时器（执行中新排的、也已到点的接着执行）。 */
  async advance(ms: number) {
    this.offset += ms
    for (;;) {
      const now = this.now()
      const due = [...this.timers].filter(([, t]) => t.at <= now).sort((a, b) => a[1].at - b[1].at)
      const first = due[0]
      if (!first) break
      const [id, t] = first
      this.timers.delete(id)
      t.cancelReal()
      await t.callback()
    }
    await new Promise<void>((r) => setImmediate(r))
  }
}

/** 中枢写出的日志，逐条存成文字（扫明文与摘要时用）。 */
export type LogLines = string[]

/**
 * 把日志逐条收成文字的记录器。details 里的 Error 连同 message 与 stack 一起记下
 * （直接 `JSON.stringify(new Error())` 只得到 `{}`，扫描就看不到堆栈）。
 */
export function collectingLogger(lines: LogLines) {
  const plain = (_key: string, value: unknown) =>
    value instanceof Error
      ? { name: value.name, message: value.message, stack: value.stack }
      : value
  const keep =
    (level: string) =>
    (message: string, details?: unknown): void => {
      lines.push(
        `${level} ${message} ${details === undefined ? '' : JSON.stringify(details, plain)}`,
      )
    }
  return { info: keep('info'), warn: keep('warn'), error: keep('error') }
}

/** 起一个真实中枢：可推进的时钟、不监听配置、不开推送渠道；日志收进 `logs`。 */
export async function startE2eHub(
  home: string,
  clock: E2eClock,
  logs: LogLines,
): Promise<RunningHub> {
  const started = await runHub({
    home,
    port: 0,
    clock,
    logger: collectingLogger(logs) as never,
    secrets: { watch: false },
    inbox: { watch: false, channels: [] },
  })
  // 只带错误码，不把说明原文带进失败输出。
  if (!started.ok) throw new Error(`中枢没起来：${started.error.code}`)
  return started.data
}

/** 数据目录里的本人令牌。 */
export const userTokenOf = (home: string) =>
  readFileSync(raindownPaths(home).hubToken, 'utf8').trim()

/** 一次 HTTP 调用的结果：状态码、原始文字与解析后的响应体。 */
export interface Reply {
  status: number
  text: string
  // biome-ignore lint/suspicious/noExplicitAny: 响应体的形状随接口而变，测试里逐层读取并断言
  body: Record<string, any>
}

/** 直接请求中枢：带令牌，POST 时带 JSON 请求体。 */
export async function httpCall(
  url: string,
  path: string,
  token: string | null,
  o: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<Reply> {
  const method = o.method ?? (o.body === undefined ? 'GET' : 'POST')
  const res = await fetch(`${url}${path}`, {
    method,
    headers: {
      ...(token === null ? {} : { Authorization: `Bearer ${token}` }),
      'Content-Type': 'application/json',
      ...o.headers,
    },
    ...(method === 'POST' ? { body: JSON.stringify(o.body ?? {}) } : {}),
  })
  const text = await res.text()
  let body: Reply['body'] = {}
  try {
    body = text ? JSON.parse(text) : {}
  } catch {
    body = {}
  }
  return { status: res.status, text, body }
}
