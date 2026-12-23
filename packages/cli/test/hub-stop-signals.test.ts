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

/** 建好数据目录，起一个命令（`hub start` 或 `node start`）；返回进程、数据目录和等它退出的办法。 */
async function launch(name: string, command: 'hub' | 'node') {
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
  // 节点启动要读使用者令牌；没有中枢在跑，它会一直重试注册。
  if (command === 'node') writeFileSync(join(home, 'state', 'hub.token'), 'x'.repeat(43))
  const start = () => {
    const child = spawn(process.execPath, [MAIN, command, 'start'], {
      env,
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    children.push(child)
    return { child, ...watchChild(child, port) }
  }
  return { ...start(), home, port, start, prepared: init.status === 0 }
}

function watchChild(child: ChildProcess, port: number) {
  let seen = ''
  const exited = new Promise<number | string>((resolve) =>
    child.once('exit', (code, signal) => resolve(code ?? signal ?? 'unknown')),
  )
  // 等启动全部做完才算就绪：这一行在各部分都起来之后才打印（只看健康检查会早于启动完成）。
  const ready = new Promise<boolean>((resolve) => {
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
  return { exited, ready, stderr: () => seen }
}

/** 每毫秒看一次，直到条件成立或超时。 */
async function until(ok: () => boolean | Promise<boolean>): Promise<boolean> {
  for (const deadline = Date.now() + 20_000; Date.now() < deadline; ) {
    if (await ok()) return true
    await new Promise((r) => setTimeout(r, 1))
  }
  return false
}

const within = <T>(p: Promise<T>, ms: number): Promise<T | 'timeout'> =>
  Promise.race([p, new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), ms))])

for (const [first, second] of [
  ['SIGINT', 'SIGINT'],
  ['SIGTERM', 'SIGINT'],
  ['SIGINT', 'SIGTERM'],
] as const) {
  test(`收到 ${first} 后停机期间不断再收到 ${second}：照常做完停机，退出码 0，进程号文件已删`, async () => {
    const hub = await launch(`${first}-${second}`.toLowerCase(), 'hub')
    const pidFile = join(hub.home, 'state', 'hub.pid')
    expect([hub.prepared, await hub.ready, existsSync(pidFile)]).toEqual([true, true, true])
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

/**
 * 启动途中收到停止信号（真实命令）：刚拿到锁、刚开库、健康检查刚通时各停一次，之后还不断再来信号。
 * 逐步停住的完整清单在 `packages/hub/test/start-stop.test.ts`，这里守的是命令自己的收尾与退出码。
 */
const answers = (port: number) =>
  fetch(`http://127.0.0.1:${port}/v1/health`).then(
    (r) => r.ok,
    () => false,
  )
for (const [name, what, reached] of [
  ['lock', '刚拿到锁', (home: string) => existsSync(join(home, 'state', 'hub.pid'))],
  ['db', '刚开库', (home: string) => existsSync(join(home, 'state', 'ledger-v2.db'))],
  ['health', '健康检查刚通', (_home: string, port: number) => answers(port)],
] as const) {
  test(`中枢启动到${what}时收到停止信号：退出码 0、没有报错、端口与锁释放，马上能再启动`, async () => {
    const hub = await launch(`early-${name}`, 'hub')
    expect(hub.prepared).toBe(true)
    expect(await until(() => reached(hub.home, hub.port))).toBe(true)
    let gone = false
    void hub.exited.then(() => {
      gone = true
    })
    hub.child.kill('SIGTERM')
    await until(() => {
      if (!gone) hub.child.kill('SIGINT')
      return gone
    })
    expect(await within(hub.exited, 1000)).toBe(0)
    expect(hub.stderr()).not.toMatch(/closed database|失败|Error/)
    expect(existsSync(join(hub.home, 'state', 'hub.pid'))).toBe(false)
    expect(await answers(hub.port)).toBe(false)

    const again = hub.start()
    expect(await again.ready).toBe(true)
    again.child.kill('SIGTERM')
    expect(await within(again.exited, 20_000)).toBe(0)
  }, 60_000)
}

test('节点刚拿到锁、还在启动时反复收到 SIGTERM：退出码 0、没有报错', async () => {
  const node = await launch('early-node', 'node')
  expect(node.prepared).toBe(true)
  expect(await until(() => existsSync(join(node.home, 'state', 'node.lock')))).toBe(true)
  let gone = false
  void node.exited.then(() => {
    gone = true
  })
  node.child.kill('SIGTERM')
  await until(() => {
    if (!gone) node.child.kill('SIGTERM')
    return gone
  })
  expect(await within(node.exited, 1000)).toBe(0)
  expect(node.stderr()).not.toMatch(/closed database|Error/)
}, 60_000)
