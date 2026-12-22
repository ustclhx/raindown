/**
 * 读取器测试用的本机靶子（add-observations-and-triage 第 3 节）：按路径决定怎么回，
 * 记下连接数、请求路径与请求头名字、连接是否被对方断开；可以挂起响应，放行后才回。
 * 不打印任何内容；测试结束后 `close()` 并确认端口已释放。
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { type AddressInfo, connect, type Socket } from 'node:net'

export type TargetHandler = (req: IncomingMessage, res: ServerResponse) => void

export interface ProbeTarget {
  port: number
  url(path?: string): string
  /** 收到的连接数（含没发完请求就断开的）。 */
  connections(): number
  /** 收到的请求：路径与请求头（名字小写）。 */
  requests: { path: string; headers: Record<string, string | string[] | undefined> }[]
  /** 换一个处理函数。 */
  respond(handler: TargetHandler): void
  /** 之后的请求先挂起，`release()` 后才交给处理函数。 */
  hold(): void
  release(): void
  /** 当前挂起的请求数。 */
  held(): number
  /** 等到收到第 n 个请求。 */
  waitRequests(n: number): Promise<void>
  close(): Promise<void>
}

/** 端口已释放：再连会被拒绝。 */
export function portReleased(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect(port, '127.0.0.1')
    s.once('connect', () => {
      s.destroy()
      resolve(false)
    })
    s.once('error', () => resolve(true))
  })
}

export async function startTarget(
  handler: TargetHandler = (_q, s) => s.end('ok'),
): Promise<ProbeTarget> {
  let current = handler
  let holding = false
  let pending: (() => void)[] = []
  const waiters: { n: number; resolve: () => void }[] = []
  const requests: ProbeTarget['requests'] = []
  const sockets = new Set<Socket>()
  let connections = 0
  const server = createServer((req, res) => {
    requests.push({ path: req.url ?? '', headers: { ...req.headers } })
    for (const w of waiters.splice(0)) {
      if (requests.length >= w.n) w.resolve()
      else waiters.push(w)
    }
    const run = () => current(req, res)
    if (holding) pending.push(run)
    else run()
  })
  server.on('connection', (s) => {
    connections++
    sockets.add(s)
    s.on('close', () => sockets.delete(s))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as AddressInfo).port
  return {
    port,
    url: (path = '/healthz') => `http://127.0.0.1:${port}${path}`,
    connections: () => connections,
    requests,
    respond(h) {
      current = h
    },
    hold() {
      holding = true
    },
    release() {
      holding = false
      const run = pending
      pending = []
      for (const r of run) r()
    },
    held: () => pending.length,
    waitRequests: (n) =>
      requests.length >= n
        ? Promise.resolve()
        : new Promise<void>((resolve) => waiters.push({ n, resolve })),
    close: () =>
      new Promise<void>((r) => {
        pending = []
        for (const s of sockets) s.destroy()
        server.close(() => r())
      }),
  }
}
