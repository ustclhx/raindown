/**
 * 演示靶子（add-observations-and-triage D19）：`bun run demo target [ok|fail]`。
 *
 * 一个只在本机的小网站，给演示用的数据源 `demo-site` 探：`/healthz` 回 200（正常）或 503（故障）。
 * 现在是哪种，存在演示目录的 `state/demo-target.json` 里，`target ok|fail` 改它，不用重启靶子。
 *
 * 靶子只做这几件事（其余都不做）：
 * - 只绑 127.0.0.1，端口是演示中枢的端口加一；
 * - 只认 `GET`/`HEAD /healthz`，别的路径回 404、别的方法回 405；
 * - 回的内容是固定的几个字，不回显请求里的任何东西；
 * - 只读写演示目录里的这一个状态文件。拒绝默认数据目录的检查由调用方（`demo.ts`）在任何读写之前做。
 */
import {
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { raindownPaths } from '../packages/core/src/index.ts'

export type TargetMode = 'ok' | 'fail'
export const TARGET_MODES: readonly TargetMode[] = ['ok', 'fail']
export const targetStatePath = (home: string) => join(raindownPaths(home).state, 'demo-target.json')

/** 现在的状态；文件不存在算正常，文件坏了算故障（别让一个坏文件看起来像一切正常）。 */
export function readTargetMode(home: string): TargetMode {
  const path = targetStatePath(home)
  try {
    const state = raindownPaths(home).state
    if (realpathSync.native(state) !== state) return 'fail'
    if (!existsSync(path)) return 'ok'
    if (!lstatSync(path).isFile()) return 'fail'
    const mode = (JSON.parse(readFileSync(path, 'utf8')) as { mode?: unknown }).mode
    return mode === 'ok' ? 'ok' : 'fail'
  } catch {
    return 'fail'
  }
}

/** 先写临时文件再改名：靶子读到的不是半截。 */
export function writeTargetMode(home: string, mode: TargetMode): void {
  const path = targetStatePath(home)

  const tmp = `${path}.${crypto.randomUUID()}.tmp`
  writeFileSync(tmp, `${JSON.stringify({ mode })}\n`, { flag: 'wx' })
  renameSync(tmp, path)
}

export interface RunningTarget {
  port: number
  close(): Promise<void>
}

/** 开始监听之后才 resolve；端口被占用等情况 reject（说明里只有错误码）。 */
export function startDemoTarget(o: { home: string; port: number }): Promise<RunningTarget> {
  const server: Server = createServer((req, res) => {
    const path = (req.url ?? '').split('?')[0]
    const reply = (status: number, text: string, extra: Record<string, string> = {}) => {
      res.writeHead(status, {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'close',
        ...extra,
      })
      res.end(req.method === 'HEAD' ? undefined : `${text}\n`)
    }
    if (path !== '/healthz') return reply(404, 'not found')
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return reply(405, 'method not allowed', { allow: 'GET, HEAD' })
    }
    return readTargetMode(o.home) === 'ok' ? reply(200, 'ok') : reply(503, 'unavailable')
  })
  return new Promise((resolve, reject) => {
    server.once('error', (e: NodeJS.ErrnoException) => reject(new Error(e.code ?? 'listen_failed')))
    server.listen(o.port, '127.0.0.1', () => {
      const addr = server.address()
      resolve({
        port: typeof addr === 'object' && addr ? addr.port : o.port,
        close: () =>
          new Promise<void>((r) => {
            server.close(() => r())
            server.closeAllConnections()
          }),
      })
    })
  })
}
