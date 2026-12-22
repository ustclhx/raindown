import { afterAll, expect, test } from 'bun:test'
import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * 真实的中枢进程：停机期间再收到信号，仍然做完正常停机（退出码 0、释放锁、删掉进程号文件）。
 * 终端里按 Ctrl+C 时信号发给整个前台进程组，外层脚本（`bun run demo start`）又转发一次，
 * 中枢会连着收到两次；第二次不能按默认动作直接结束进程。
 */

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts')
const root = mkdtempSync(join(tmpdir(), 'raindown-stop-signals-'))
const children: ChildProcess[] = []

afterAll(() => {
  for (const c of children) c.kill('SIGKILL')
  rmSync(root, { recursive: true, force: true })
})

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port
      s.close(() => resolve(port))
    })
  })
}

/** 起一个中枢，等它就绪；返回进程、数据目录和等它退出的办法。 */
async function startHub(name: string) {
  const home = join(root, name)
  // 显式环境：不继承会话里的 RAINDOWN_*、CLAUDE_* 变量。
  const env = {
    HOME: join(root, `${name}-user`),
    PATH: process.env.PATH ?? '',
    RAINDOWN_HOME: home,
  }
  const init = spawnSync(process.execPath, [MAIN, 'init', '--json'], { env, encoding: 'utf8' })
  const port = await freePort()
  if (init.status === 0) writeFileSync(join(home, 'config', 'hub.yaml'), `port: ${port}\n`)
  const child = spawn(process.execPath, [MAIN, 'hub', 'start'], {
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  children.push(child)
  const exited = new Promise<number | string>((resolve) =>
    child.once('exit', (code, signal) => resolve(code ?? signal ?? 'unknown')),
  )
  // 等启动全部做完才算就绪：这一行在各部分都起来之后才打印（只看健康检查会早于启动完成）。
  const ready = await new Promise<boolean>((resolve) => {
    let seen = ''
    const timer = setTimeout(() => resolve(false), 20_000)
    const finish = (v: boolean) => {
      clearTimeout(timer)
      resolve(v)
    }
    child.stderr?.on('data', (chunk: Buffer) => {
      seen += chunk.toString('utf8')
      if (seen.includes(`中枢监听于 http://127.0.0.1:${port}`)) finish(true)
    })
    child.once('exit', () => finish(false))
  })
  return { child, home, exited, ready, prepared: init.status === 0 }
}

const within = <T>(p: Promise<T>, ms: number): Promise<T | 'timeout'> =>
  Promise.race([p, new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), ms))])

for (const [first, second] of [
  ['SIGINT', 'SIGINT'],
  ['SIGTERM', 'SIGINT'],
  ['SIGINT', 'SIGTERM'],
] as const) {
  test(`收到 ${first} 后停机期间不断再收到 ${second}：照常做完停机，退出码 0，进程号文件已删`, async () => {
    const hub = await startHub(`${first}-${second}`.toLowerCase())
    const pidFile = join(hub.home, 'state', 'hub.pid')
    expect([hub.prepared, hub.ready, existsSync(pidFile)]).toEqual([true, true, true])
    // 停机只要几毫秒到几十毫秒：第一次之后每隔 1 毫秒再发一次，直到进程退出，保证有信号落在停机过程中。
    let gone = false
    void hub.exited.then(() => {
      gone = true
    })
    hub.child.kill(first)
    let extra = 0
    for (const deadline = Date.now() + 20_000; !gone && Date.now() < deadline; extra++) {
      await new Promise((r) => setTimeout(r, 1))
      if (!gone) hub.child.kill(second)
    }
    expect(extra > 0).toBe(true)
    expect(await within(hub.exited, 1000)).toBe(0)
    expect(existsSync(pidFile)).toBe(false)
  }, 60_000)
}
