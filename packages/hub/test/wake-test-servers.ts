/**
 * 叫醒测试用的本机接收端与代理（add-bot-access 3A）。接收端只记下请求方法、路径、请求头与请求体，
 * 按路径决定怎么回；代理只记下经过它的请求和隧道，回空响应。不打印任何内容。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'

export interface Received {
  method: string
  path: string
  /** 原始请求头（名字按收到的大小写）。 */
  rawHeaders: string[]
  body: string
}

export interface TestServer {
  server: Server
  port: number
  url: (path?: string) => string
  received: Received[]
  close(): Promise<void>
}

export type Handler = (req: IncomingMessage, res: ServerResponse, body: string) => void

export async function startReceiver(
  handler: Handler = (_req, res) => res.end(),
  host = '127.0.0.1',
  listenOn = 0,
): Promise<TestServer> {
  const received: Received[] = []
  const sockets = new Set<Socket>()
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      received.push({
        method: req.method ?? '',
        path: req.url ?? '',
        rawHeaders: [...req.rawHeaders],
        body,
      })
      handler(req, res, body)
    })
  })
  server.on('connection', (s) => {
    sockets.add(s)
    s.on('close', () => sockets.delete(s))
  })
  await new Promise<void>((r) => server.listen(listenOn, host, r))
  const port = (server.address() as AddressInfo).port
  const shown = host.includes(':') ? `[${host}]` : host
  return {
    server,
    port,
    received,
    url: (path = '/hook') => `http://${shown}:${port}${path}`,
    close: () =>
      new Promise<void>((r) => {
        for (const s of sockets) s.destroy()
        server.close(() => r())
      }),
  }
}

export interface TestProxy extends TestServer {
  /** 经过代理的普通请求的目标（绝对地址）与隧道请求的目标。 */
  hits: string[]
}

export async function startProxy(): Promise<TestProxy> {
  const r = await startReceiver()
  const hits: string[] = []
  r.server.on('request', (req: IncomingMessage) => hits.push(req.url ?? ''))
  r.server.on('connect', (req: IncomingMessage, socket: Socket) => {
    hits.push(`CONNECT ${req.url ?? ''}`)
    socket.destroy()
  })
  return { ...r, hits }
}

/** 收到的请求头名字（小写）。 */
export const headerNames = (r: Received): string[] =>
  r.rawHeaders.filter((_, i) => i % 2 === 0).map((n) => n.toLowerCase())

/** 某个请求头的全部值。 */
export const headerValues = (r: Received, name: string): string[] =>
  r.rawHeaders.flatMap((v, i) =>
    i % 2 === 0 && v.toLowerCase() === name ? [r.rawHeaders[i + 1] ?? ''] : [],
  )
