/**
 * 不开模型的端到端测试（add-bot-access 第 8 节）的进程、接收端与收尾。不是测试文件。
 *
 * 隔离：一切都在 `mkdtemp` 建的根目录里（假主目录、演示目录、密钥库、凭据、临时脚本）；子进程的环境一律显式给出，
 * 不继承测试进程的任何变量（`RAINDOWN_*`、`CLAUDE_*`、`FLOW_*` 都进不去）。端口由系统分配。
 *
 * 收尾：常驻的子进程（中枢、bot）各自在新的进程组里启动，组号记进根目录里的清单；另起一个看门进程，
 * 测试进程一消失（含被强杀）就把清单里的组整组杀掉、删掉根目录。正常结束时由测试自己按次序停掉，再停看门进程。
 *
 * 输出：子进程的输出只收在内存里供判断，不打印；所有等待都有上限，超时只报固定说明（等的是哪件事），不带读到的内容。
 */
import { type ChildProcess, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const REPO = join(import.meta.dir, '..')
export const BUN = process.execPath
export const CLI_MAIN = join(REPO, 'packages', 'cli', 'src', 'main.ts')
/** `bun run demo` 就是 `bun scripts/demo.ts`（package.json）；直接起它，停机信号只发给这一个进程。 */
export const DEMO = join(REPO, 'scripts', 'demo.ts')
export const HUB_LAUNCHER = join(REPO, 'scripts', 'bot-access-e2e-hub.ts')
/** 固定时区与固定时钟起点（上午 10 点），结果不随运行的钟点和日期变。 */
export const TZ = 'Asia/Shanghai'
export const CLOCK_START = Date.parse('2031-01-06T02:00:00.000Z')

// biome-ignore lint/suspicious/noExplicitAny: 测试里逐层读任意形状的响应
export type Json = any

/** 超时只带固定说明。 */
export class WaitTimeout extends Error {
  constructor(what: string) {
    super(`等不到：${what}`)
  }
}

const pause = () => new Promise<void>((r) => setTimeout(r, 25))

/** 反复检查直到得到值；`what` 是固定说明。检查本身抛错也只报固定说明。 */
export async function waitFor<T>(
  what: string,
  check: () => Promise<T | undefined> | T | undefined,
  withinMs = 20_000,
): Promise<T> {
  const deadline = performance.now() + withinMs
  for (;;) {
    let got: T | undefined
    try {
      got = await check()
    } catch {
      got = undefined
    }
    if (got !== undefined) return got
    if (performance.now() > deadline) throw new WaitTimeout(what)
    await pause()
  }
}

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port
      s.close(() => resolve(port))
    })
  })
}

/** 一个常驻子进程：输出按行收在内存里。 */
export interface Proc {
  name: string
  child: ChildProcess
  out: string[]
  err: string[]
  exited: Promise<number | null>
  /** 等某一行出现（只看此后新到的或已有的行），返回那一行。 */
  line(what: string, match: (l: string) => boolean, withinMs?: number): Promise<string>
  /** 某个条件的行数。 */
  count(match: (l: string) => boolean): number
  write(text: string): void
  /** SIGTERM 给进程本身（演示脚本会转给它起的中枢），等退出；超时整组 SIGKILL。返回退出码。 */
  stop(withinMs?: number): Promise<number | null>
}

export interface Sandbox {
  root: string
  home: string
  demo: string
  /** 显式环境：只有这些。 */
  env(extra?: Record<string, string>): Record<string, string>
  spawn(name: string, argv: string[], env: Record<string, string>): Proc
  /** 跑一个会自己结束的命令（命令行等），收齐输出。 */
  run(
    argv: string[],
    env: Record<string, string>,
    o?: { stdinFile?: string; cwd?: string },
  ): Promise<{ code: number | null; stdout: string; stderr: string }>
  /** 按次序停掉全部常驻子进程、停看门进程、删根目录。 */
  close(): Promise<void>
}

function splitLines(into: string[], stream: NodeJS.ReadableStream | null) {
  if (!stream) return
  let buffer = ''
  stream.setEncoding('utf8')
  stream.on('data', (chunk: string) => {
    buffer += chunk
    for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
      into.push(buffer.slice(0, i))
      buffer = buffer.slice(i + 1)
    }
  })
  stream.on('end', () => {
    if (buffer !== '') into.push(buffer)
    buffer = ''
  })
}

export function createSandbox(): Sandbox {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'raindown-ba8-')))
  // 路径只含安全字符：看门进程、临时脚本里按原样拼进单引号。
  if (!/^[\w/.-]+$/.test(root)) throw new Error('临时目录路径含特殊字符')
  const home = join(root, 'home')
  const demo = join(root, 'demo')
  const tmp = join(root, 'tmp')
  for (const d of [home, tmp]) mkdirSync(d, { recursive: true })
  const groups = join(root, 'process-groups')
  appendFileSync(groups, '')
  const path = process.env.PATH ?? '/usr/bin:/bin'
  // 看门进程：测试进程消失后整组杀掉清单里的进程组并删根目录。它自己只用最小的环境。
  const watcher = spawn(
    '/bin/sh',
    [
      '-c',
      `while kill -0 ${process.pid} 2>/dev/null; do sleep 0.5; done; ` +
        `for g in $(cat '${groups}' 2>/dev/null); do /bin/kill -KILL -- "-$g" 2>/dev/null; done; ` +
        `rm -rf '${root}'`,
    ],
    { detached: true, stdio: 'ignore', env: { PATH: '/usr/bin:/bin' } },
  )
  watcher.unref()
  const procs: Proc[] = []

  const env = (extra: Record<string, string> = {}) => ({
    HOME: home,
    PATH: path,
    TMPDIR: `${tmp}/`,
    TZ,
    LANG: 'en_US.UTF-8',
    ...extra,
  })

  const sandbox: Sandbox = {
    root,
    home,
    demo,
    env,
    spawn(name, argv, childEnv) {
      const [cmd, ...args] = argv as [string, ...string[]]
      const child = spawn(cmd, args, {
        cwd: REPO,
        env: childEnv,
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      if (child.pid) appendFileSync(groups, `${child.pid}\n`)
      const out: string[] = []
      const err: string[] = []
      splitLines(out, child.stdout)
      splitLines(err, child.stderr)
      const exited = new Promise<number | null>((resolve) => {
        if (child.exitCode !== null) resolve(child.exitCode)
        else child.once('exit', (code) => resolve(code))
      })
      let done = false
      void exited.then(() => {
        done = true
      })
      const p: Proc = {
        name,
        child,
        out,
        err,
        exited,
        line: (what, match, withinMs = 20_000) =>
          waitFor(
            what,
            () => {
              const hit = out.find(match)
              if (hit !== undefined) return hit
              if (done) throw new Error('exited')
              return undefined
            },
            withinMs,
          ),
        count: (match) => out.filter(match).length,
        write(text) {
          child.stdin?.write(text)
        },
        async stop(withinMs = 15_000) {
          if (!done && child.pid) {
            try {
              process.kill(child.pid, 'SIGTERM')
            } catch {}
          }
          const timer = new Promise<'late'>((r) => setTimeout(() => r('late'), withinMs))
          const r = await Promise.race([exited, timer])
          if (r === 'late') {
            killGroup(child.pid)
            await exited
            return null
          }
          // 进程组里如果还有剩下的（不应有），一并收掉。
          killGroup(child.pid)
          return r
        },
      }
      procs.push(p)
      return p
    },
    run(argv, childEnv, o = {}) {
      const [cmd, ...args] = argv as [string, ...string[]]
      return new Promise((resolve) => {
        const child = spawn(cmd, args, {
          cwd: o.cwd ?? REPO,
          env: childEnv,
          stdio: [o.stdinFile ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        })
        let stdout = ''
        let stderr = ''
        child.stdout?.setEncoding('utf8').on('data', (d: string) => {
          stdout += d
        })
        child.stderr?.setEncoding('utf8').on('data', (d: string) => {
          stderr += d
        })
        if (o.stdinFile) {
          child.stdin?.end(readFileSync(o.stdinFile))
        }
        child.once('close', (code) => resolve({ code, stdout, stderr }))
      })
    },
    async close() {
      for (const p of procs.splice(0).reverse()) await p.stop(10_000)
      try {
        if (watcher.pid) process.kill(watcher.pid, 'SIGKILL')
      } catch {}
      rmSync(root, { recursive: true, force: true })
    },
  }
  return sandbox
}

function killGroup(pid: number | undefined) {
  if (!pid) return
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {}
}

/** 整棵目录的摘要：相对路径、类型、链接目标、文件内容。 */
export function treeDigest(dir: string): string {
  const h = createHash('sha256')
  const walk = (rel: string) => {
    const abs = join(dir, rel)
    const st = lstatSync(abs)
    if (st.isSymbolicLink()) {
      h.update(`L ${rel} ${readlinkSync(abs)}\n`)
    } else if (st.isDirectory()) {
      h.update(`D ${rel}\n`)
      for (const name of readdirSync(abs).sort()) walk(rel === '' ? name : `${rel}/${name}`)
    } else {
      h.update(`F ${rel} ${st.size}\n`)
      h.update(readFileSync(abs))
    }
  }
  walk('')
  return h.digest('hex')
}

// ---------------------------------------------------------------------------
// 接收端：中枢的叫醒地址指到这里；按路径分角色计数，再按设定转给 bot 或直接回状态码
// ---------------------------------------------------------------------------

export interface Arrival {
  /** 方法、类型、请求体都符合叫醒通知的格式（只记布尔值）。 */
  formatOk: boolean
  /** `Authorization` 是否等于期望（没设期望为 null；只记布尔值）。 */
  authMatches: boolean | null
  /** 回给中枢的状态码。 */
  status: number
}

export interface Receiver {
  port: number
  url(key: string): string
  count(key: string): number
  arrivals(key: string): Arrival[]
  /** 这个路径的通知转给监听在 `port` 上的 bot，回 bot 的状态码。 */
  forward(key: string, port: number): void
  /** 这个路径的通知不转，直接回状态码。 */
  respond(key: string, status: number): void
  expectAuth(key: string, value: string | null): void
  stop(): void
}

export function startReceiver(roleOf: (key: string) => string): Receiver {
  const got = new Map<string, Arrival[]>()
  const modes = new Map<string, { forward: number } | { status: number }>()
  const expected = new Map<string, string | null>()
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: async (req) => {
      const key = new URL(req.url).pathname.slice(1)
      const body = await req.text()
      const auth = req.headers.get('authorization')
      const want = expected.get(key)
      const formatOk =
        req.method === 'POST' &&
        (req.headers.get('content-type') ?? '').startsWith('application/json') &&
        body === JSON.stringify({ type: 'raindown.wake', version: 1, role: roleOf(key) })
      const mode = modes.get(key) ?? { status: 404 }
      let status: number
      if ('forward' in mode) {
        try {
          const res = await fetch(`http://127.0.0.1:${mode.forward}/`, {
            method: req.method,
            headers: {
              'content-type': req.headers.get('content-type') ?? 'application/octet-stream',
              ...(auth === null ? {} : { authorization: auth }),
            },
            body,
          })
          await res.arrayBuffer()
          status = res.status
        } catch {
          status = 502
        }
      } else status = mode.status
      const list = got.get(key) ?? []
      list.push({
        formatOk,
        authMatches: want === undefined ? null : auth === (want === null ? null : `Bearer ${want}`),
        status,
      })
      got.set(key, list)
      return new Response(null, { status })
    },
  })
  const port = server.port as number
  return {
    port,
    url: (key) => `http://127.0.0.1:${port}/${key}`,
    count: (key) => got.get(key)?.length ?? 0,
    arrivals: (key) => [...(got.get(key) ?? [])],
    forward: (key, p) => {
      modes.set(key, { forward: p })
    },
    respond: (key, status) => {
      modes.set(key, { status })
    },
    expectAuth: (key, value) => {
      expected.set(key, value)
    },
    stop: () => server.stop(true),
  }
}

/** 两个 JSON 值不相同的位置（只给路径，不给值）。 */
export function diffPaths(a: unknown, b: unknown, at = ''): string[] {
  if (Object.is(a, b)) return []
  if (
    a === null ||
    b === null ||
    typeof a !== 'object' ||
    typeof b !== 'object' ||
    Array.isArray(a) !== Array.isArray(b)
  )
    return [at || '(整体)']
  const keys = new Set([...Object.keys(a), ...Object.keys(b)])
  const out: string[] = []
  for (const k of keys) {
    out.push(
      ...diffPaths(
        (a as Record<string, unknown>)[k],
        (b as Record<string, unknown>)[k],
        at === '' ? k : `${at}.${k}`,
      ),
    )
  }
  return out
}
