import { afterEach, describe, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { loadWorkspaces, raindownPaths } from '../packages/core/src/index.ts'
import { acquireHubLock } from '../packages/hub/src/index.ts'
import { buildChildEnv, checkDemoHome, type DemoDeps, EXIT, main, probePort } from './demo.ts'

// 所有测试只用临时目录和临时的假主目录，绝不触碰真实的 ~/raindown-home、~/flow-home、~/raindown-demo。
const cleanups: Array<() => void> = []
afterEach(() => {
  for (const c of cleanups.splice(0)) c()
})

function tempDir(prefix = 'demo-test-'): string {
  // 取解析符号链接后的路径（macOS 的 /var 是 /private/var 的链接），与脚本输出的路径一致。
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** 递归记录除 .git 内部以外每个文件的内容，用于比较"没有任何变化"。 */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name)
      if (e.name === '.git') continue
      if (e.isDirectory()) walk(p)
      else if (e.isFile()) out[relative(dir, p)] = readFileSync(p, 'utf8')
    }
  }
  walk(dir)
  return out
}

interface Harness {
  deps: DemoDeps
  out: string[]
  err: string[]
  spawned: Array<{ cmd: string; args: string[]; env: Record<string, string | undefined> }>
  fakeHome: string
  demoHome: string
}

function harness(
  env: Record<string, string | undefined> = {},
  opts: { exitCode?: number; fetch?: typeof fetch } = {},
): Harness {
  const fakeHome = realTemp()
  const demoHome = join(fakeHome, 'demo')
  const h: Harness = {
    out: [],
    err: [],
    spawned: [],
    fakeHome,
    demoHome,
    deps: undefined as unknown as DemoDeps,
  }
  h.deps = {
    env: { PATH: process.env.PATH, RAINDOWN_DEMO_HOME: demoHome, ...env },
    homeDir: fakeHome,
    out: (l) => h.out.push(l),
    err: (l) => h.err.push(l),
    probePort,
    fetch: opts.fetch ?? fetch,
    spawn: ((cmd: string, args: string[], o: { env: Record<string, string> }) => {
      h.spawned.push({ cmd, args, env: o.env })
      const child = new EventEmitter() as EventEmitter & { kill: () => boolean }
      child.kill = () => true
      queueMicrotask(() => child.emit('exit', opts.exitCode ?? 0, null))
      return child
    }) as unknown as DemoDeps['spawn'],
  }
  return h
}

const realTemp = () => tempDir()

/** 占住一个端口，返回端口号；测试结束时关闭。 */
async function occupyPort(): Promise<number> {
  const srv = createServer()
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  cleanups.push(() => srv.close())
  return (srv.address() as { port: number }).port
}

describe('init', () => {
  test('首次初始化', async () => {
    const h = harness()
    expect(await main(['init'], h.deps)).toBe(EXIT.ok)
    const p = raindownPaths(h.demoHome)
    for (const d of [p.config, p.brain, p.raw, p.state]) expect(existsSync(d)).toBe(true)
    expect(readFileSync(p.hubConfig, 'utf8')).toContain('port: 7487')
    const ws = await loadWorkspaces(h.demoHome)
    expect(ws.ok).toBe(true)
    if (!ws.ok) return
    expect(ws.data.issues).toEqual([])
    const demo = ws.data.workspaces.find((w) => w.ref === 'ws/demo')
    expect(demo?.repos).toEqual([join(h.demoHome, 'sandbox-repo')])
    expect(ws.data.workspaces.find((w) => w.ref === 'ws/demo-other')).toBeDefined()
    const sandbox = Bun.spawnSync(['git', '-C', join(h.demoHome, 'sandbox-repo'), 'log'])
    expect(sandbox.exitCode).not.toBe(0) // 没有任何提交
    expect(existsSync(join(h.demoHome, 'sandbox-repo', '.git'))).toBe(true)
    expect(existsSync(join(p.state, 'demo-instance.json'))).toBe(true)
  })

  test('旧目录补项目：只有 ws/demo 的演示目录补上 ws/demo-other，其余文件不变', async () => {
    const h = harness()
    expect(await main(['init'], h.deps)).toBe(EXIT.ok)
    const otherFile = join(raindownPaths(h.demoHome).config, 'workspaces', 'demo-other.yaml')
    // 还原成本变更之前的样子：只有 ws/demo，提交里也没有 demo-other。
    rmSync(otherFile)
    const git = (...a: string[]) =>
      Bun.spawnSync(['git', '-C', raindownPaths(h.demoHome).config, ...a])
    git('add', '-A')
    git(
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@t',
      'commit',
      '-q',
      '-m',
      'remove other',
      '--no-verify',
    )
    const before = snapshot(h.demoHome)
    expect(before['config/workspaces/demo-other.yaml']).toBeUndefined()
    expect(await main(['init'], h.deps)).toBe(EXIT.ok)
    const after = snapshot(h.demoHome)
    expect(after['config/workspaces/demo-other.yaml']).toContain('id: demo-other')
    const { 'config/workspaces/demo-other.yaml': _added, ...rest } = after
    expect(rest).toEqual(before)
    const ws = await loadWorkspaces(h.demoHome)
    if (!ws.ok) throw new Error('加载失败')
    expect(ws.data.issues).toEqual([])
    expect(ws.data.workspaces.map((w) => w.ref).sort()).toContain('ws/demo-other')
  })

  test('RAINDOWN_DEMO_PORT 决定写入的端口', async () => {
    const h = harness({ RAINDOWN_DEMO_PORT: '7999' })
    expect(await main(['init'], h.deps)).toBe(EXIT.ok)
    expect(readFileSync(raindownPaths(h.demoHome).hubConfig, 'utf8')).toContain('port: 7999')
  })

  test('重复初始化不改变已有内容', async () => {
    const h = harness()
    expect(await main(['init'], h.deps)).toBe(EXIT.ok)
    const before = snapshot(h.demoHome)
    expect(await main(['init'], h.deps)).toBe(EXIT.ok)
    expect(snapshot(h.demoHome)).toEqual(before)
  })

  test('主管关闭', async () => {
    const h = harness()
    await main(['init'], h.deps)
    const ws = await loadWorkspaces(h.demoHome)
    if (!ws.ok) throw new Error('加载失败')
    expect(ws.data.workspaces.find((w) => w.ref === 'ws/demo')?.supervisor.enabled).toBe(false)
  })

  test('没有通知渠道，也没有密钥文件', async () => {
    const h = harness()
    await main(['init'], h.deps)
    const p = raindownPaths(h.demoHome)
    expect(existsSync(p.channelsConfig)).toBe(false)
    const files = Object.keys(snapshot(h.demoHome))
    expect(files.filter((f) => /secret|\.age$|token|\.sops/i.test(f))).toEqual([])
  })
})

describe('拒绝默认数据目录', () => {
  test('直接指向默认目录：退出码 2，目录没有任何变化', async () => {
    for (const name of ['raindown-home', 'flow-home']) {
      const h = harness()
      const target = join(h.fakeHome, name)
      mkdirSync(target)
      writeFileSync(join(target, 'keep.txt'), '真实数据')
      const before = snapshot(h.fakeHome)
      for (const sub of ['init', 'start', 'status', 'ui', 'env', 'reset']) {
        const run = harness({ RAINDOWN_DEMO_HOME: target })
        run.deps.homeDir = h.fakeHome
        expect(await main([sub, ...(sub === 'reset' ? ['--yes'] : [])], run.deps)).toBe(EXIT.usage)
        expect(run.spawned).toEqual([])
      }
      expect(snapshot(h.fakeHome)).toEqual(before)
    }
  })

  test('用 ~ 写法指向默认目录同样被拒绝', async () => {
    const h = harness({ RAINDOWN_DEMO_HOME: '~/raindown-home' })
    expect(await main(['init'], h.deps)).toBe(EXIT.usage)
    expect(existsSync(join(h.fakeHome, 'raindown-home'))).toBe(false)
  })

  test('经符号链接指向默认目录（含悬空链接）：退出码 2，目录没有任何变化', async () => {
    const h = harness()
    const real = join(h.fakeHome, 'raindown-home')
    mkdirSync(real)
    writeFileSync(join(real, 'keep.txt'), '真实数据')
    const link = join(h.fakeHome, 'link-to-home')
    symlinkSync(real, link)
    const dangling = join(h.fakeHome, 'dangling')
    symlinkSync(join(h.fakeHome, 'flow-home'), dangling) // flow-home 尚不存在
    const before = snapshot(h.fakeHome)
    for (const target of [link, dangling, join(link, 'sub'), join(dangling, 'sub')]) {
      const run = harness({ RAINDOWN_DEMO_HOME: target })
      run.deps.homeDir = h.fakeHome
      expect(await main(['init'], run.deps)).toBe(EXIT.usage)
    }
    expect(snapshot(h.fakeHome)).toEqual(before)
    expect(existsSync(join(h.fakeHome, 'flow-home'))).toBe(false)
  })

  test('默认目录的上级（主目录本身）也被拒绝', () => {
    const fakeHome = realTemp()
    expect(checkDemoHome(fakeHome, fakeHome).ok).toBe(false)
    expect(checkDemoHome(join(fakeHome, '..'), fakeHome).ok).toBe(false)
  })

  test('名字相近的目录不被误判', async () => {
    const fakeHome = realTemp()
    mkdirSync(join(fakeHome, 'raindown-home'))
    const h = harness({ RAINDOWN_DEMO_HOME: join(fakeHome, 'raindown-home-demo') })
    h.deps.homeDir = fakeHome
    expect(await main(['init'], h.deps)).toBe(EXIT.ok)
    expect(existsSync(join(fakeHome, 'raindown-home-demo', 'state', 'demo-instance.json'))).toBe(
      true,
    )
    expect(readdirSync(join(fakeHome, 'raindown-home'))).toEqual([])
  })

  test('缺省目录是主目录下的 raindown-demo', async () => {
    const fakeHome = realTemp()
    const h = harness({ RAINDOWN_DEMO_HOME: undefined })
    h.deps.homeDir = fakeHome
    expect(await main(['init'], h.deps)).toBe(EXIT.ok)
    expect(existsSync(join(fakeHome, 'raindown-demo', 'state', 'demo-instance.json'))).toBe(true)
  })

  test('脚本作为独立进程运行时同样以退出码 2 拒绝', () => {
    const fakeHome = realTemp()
    mkdirSync(join(fakeHome, 'raindown-home'))
    const r = Bun.spawnSync([process.execPath, join(import.meta.dir, 'demo.ts'), 'init'], {
      env: { PATH: process.env.PATH, HOME: fakeHome, RAINDOWN_DEMO_HOME: '~/raindown-home' },
    })
    expect(r.exitCode).toBe(2)
    expect(readdirSync(join(fakeHome, 'raindown-home'))).toEqual([])
  })
})

describe('start', () => {
  test('调用方环境里的令牌与数据目录不会传给子进程', async () => {
    const h = harness({
      RAINDOWN_HUB_TOKEN: 'secret-token',
      RAINDOWN_HUB_TOKEN_FILE: '/tmp/x',
      RAINDOWN_LEASE_TOKEN_FILE: '/tmp/y',
      RAINDOWN_HOME: '/somewhere/else',
      FLOW_HUB_TOKEN: 'old-token',
      FLOW_HOME: '/old/home',
    })
    await main(['init'], h.deps)
    // 用一个空闲端口，避免和本机其他进程冲突。
    const free = await occupyPort()
    const p = raindownPaths(h.demoHome)
    writeFileSync(
      p.hubConfig,
      readFileSync(p.hubConfig, 'utf8').replace(/port: \d+/, `port: ${free}`),
    )
    cleanupServer()
    expect(await main(['start'], h.deps)).toBe(EXIT.ok)
    expect(h.spawned).toHaveLength(1)
    const env = h.spawned[0]?.env ?? {}
    expect(env.RAINDOWN_HOME).toBe(h.demoHome)
    expect(Object.keys(env).filter((k) => /^(RAINDOWN|FLOW)_/.test(k))).toEqual(['RAINDOWN_HOME'])
    expect(env.PATH).toBe(process.env.PATH)
    expect(h.spawned[0]?.args.slice(-2)).toEqual(['hub', 'start'])
  })

  test('子进程的退出码就是脚本的退出码', async () => {
    const h = harness({}, { exitCode: 3 })
    await main(['init'], h.deps)
    const free = await occupyPort()
    cleanupServer()
    const p = raindownPaths(h.demoHome)
    writeFileSync(p.hubConfig, `port: ${free}\n`)
    expect(await main(['start'], h.deps)).toBe(3)
  })

  test('端口被占用：报错、非零退出、不启动子进程、占用者仍在运行', async () => {
    const h = harness()
    await main(['init'], h.deps)
    const busy = await occupyPort()
    const p = raindownPaths(h.demoHome)
    writeFileSync(p.hubConfig, `port: ${busy}\n`)
    expect(await main(['start'], h.deps)).toBe(EXIT.failure)
    expect(h.spawned).toEqual([])
    expect(h.err.join('\n')).toContain(String(busy))
    // 占用者仍在监听：再探测一次仍是忙。
    expect(await probePort(busy)).toBe('busy')
  })

  test('没有初始化：提示先执行 init', async () => {
    const h = harness()
    expect(await main(['start'], h.deps)).toBe(EXIT.failure)
    expect(h.err.join('\n')).toContain('init')
    expect(h.spawned).toEqual([])
    expect(existsSync(h.demoHome)).toBe(false)
  })

  test('上一版建的演示目录：提示另建演示目录，不启动中枢，旧账本逐字节不变', async () => {
    const h = harness()
    await main(['init'], h.deps)
    const p = raindownPaths(h.demoHome)
    // 上一版代码真实建出的账本（固化在 hub 的测试夹具里）。
    const fixture = join(import.meta.dir, '../packages/hub/test/fixtures/ledger-v1/with-tasks')
    mkdirSync(p.state, { recursive: true })
    for (const name of readdirSync(fixture)) {
      writeFileSync(join(p.state, name), readFileSync(join(fixture, name)))
    }
    const before = readFileSync(join(p.state, 'ledger.db'))
    expect(await main(['target', 'fail'], h.deps)).toBe(EXIT.failure)
    expect(existsSync(join(p.state, 'demo-target.json'))).toBe(false)
    expect(await main(['reset'], h.deps)).toBe(EXIT.failure)
    expect(await main(['reset', '--yes'], h.deps)).toBe(EXIT.failure)
    expect(await main(['start'], h.deps)).toBe(EXIT.failure)
    expect(h.spawned).toEqual([])
    const err = h.err.join('\n')
    expect(err).toContain('上一版')
    expect(err).toContain('ledger.db')
    expect(err).toContain('RAINDOWN_DEMO_HOME')
    expect(readFileSync(join(p.state, 'ledger.db')).equals(before)).toBe(true)
    expect(existsSync(p.ledgerDb)).toBe(false)
  })

  test('buildChildEnv 只保留与数据目录无关的变量', () => {
    const env = buildChildEnv(
      { PATH: '/bin', HOME: '/h', RAINDOWN_HUB_TOKEN: 't', FLOW_HOME: '/f', RAINDOWN_ACTOR: 'x' },
      '/demo',
    )
    expect(env).toEqual({ PATH: '/bin', HOME: '/h', RAINDOWN_HOME: '/demo' })
  })
})

/** occupyPort 返回时端口仍被占着；这里立即释放，让后面把它当作"空闲端口"使用。 */
function cleanupServer(): void {
  const last = cleanups.pop()
  last?.()
}

describe('reset', () => {
  test('正常重置：回到刚初始化的状态', async () => {
    const h = harness()
    await main(['init'], h.deps)
    const fresh = Object.keys(snapshot(h.demoHome)).sort()
    writeFileSync(join(h.demoHome, 'brain', 'extra.md'), '临时内容')
    writeFileSync(join(h.demoHome, 'sandbox-repo', 'x.txt'), '临时内容')
    expect(await main(['reset', '--yes'], h.deps)).toBe(EXIT.ok)
    expect(Object.keys(snapshot(h.demoHome)).sort()).toEqual(fresh)
    expect(existsSync(join(h.demoHome, 'sandbox-repo', 'x.txt'))).toBe(false)
  })

  test('不带 --yes 只打印路径，不删除', async () => {
    const h = harness()
    await main(['init'], h.deps)
    const before = snapshot(h.demoHome)
    expect(await main(['reset'], h.deps)).toBe(EXIT.ok)
    expect(h.out.join('\n')).toContain(h.demoHome)
    expect(snapshot(h.demoHome)).toEqual(before)
  })

  test('中枢还在运行：报错退出，内容不变', async () => {
    const h = harness()
    await main(['init'], h.deps)
    const before = snapshot(h.demoHome)
    const lock = await acquireHubLock(h.demoHome)
    if (!lock.ok) throw new Error('测试里取不到中枢锁')
    cleanups.push(() => void lock.data.release())
    expect(await main(['reset', '--yes'], h.deps)).toBe(EXIT.failure)
    const after = snapshot(h.demoHome)
    // hub.pid 与锁文件是运行中的中枢自己写的，其余内容不变。
    for (const k of Object.keys(before)) expect(after[k]).toBe(before[k] as string)
    expect(existsSync(join(h.demoHome, 'brain', 'index.md'))).toBe(true)
  })

  test('目录没有演示标记：报错退出，内容不变', async () => {
    const h = harness()
    mkdirSync(h.demoHome)
    writeFileSync(join(h.demoHome, 'important.txt'), '别删')
    expect(await main(['reset', '--yes'], h.deps)).toBe(EXIT.failure)
    expect(readFileSync(join(h.demoHome, 'important.txt'), 'utf8')).toBe('别删')
  })
})

describe('status 与 env', () => {
  test('中枢运行中：输出目录、端口，标明可达', async () => {
    const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => Response.json({}) })
    cleanups.push(() => void server.stop(true))
    const h = harness()
    await main(['init'], h.deps)
    writeFileSync(raindownPaths(h.demoHome).hubConfig, `port: ${server.port}\n`)
    expect(await main(['status'], h.deps)).toBe(EXIT.ok)
    const text = h.out.join('\n')
    expect(text).toContain(h.demoHome)
    expect(text).toContain(String(server.port))
    expect(text).toContain('可达')
    expect(text).not.toContain('不可达')
  })

  test('中枢没有运行：标明不可达', async () => {
    const h = harness()
    await main(['init'], h.deps)
    const free = await occupyPort()
    cleanupServer()
    writeFileSync(raindownPaths(h.demoHome).hubConfig, `port: ${free}\n`)
    expect(await main(['status'], h.deps)).toBe(EXIT.failure)
    expect(h.out.join('\n')).toContain('不可达')
  })

  test('env 输出目录、端口、角色页地址、角色会话的启动形式和网络入口地址，不含 --actor', async () => {
    const h = harness({ RAINDOWN_DEMO_PORT: '7999' })
    await main(['init'], h.deps)
    h.out.length = 0
    expect(await main(['env'], h.deps)).toBe(EXIT.ok)
    const text = h.out.join('\n')
    expect(text).toContain(h.demoHome)
    expect(text).toContain('7999')
    expect(text).toContain('http://127.0.0.1:7999/ui/roles')
    expect(text).not.toContain('--actor')
    const cmd = h.out.find((l) => l.includes(' mcp --role '))
    expect(cmd).toBeDefined()
    expect(cmd).toContain(`RAINDOWN_HOME=${h.demoHome}`)
    expect(cmd).toContain('packages/cli/src/main.ts')
    // 网络入口地址用演示端口（add-bot-access D20）；正向对照：默认端口不出现在这一行。
    const entry = h.out.find((l) => l.includes('/v1/mcp'))
    expect(entry).toBeDefined()
    expect(entry).toContain('http://127.0.0.1:7999/v1/mcp')
    expect(entry).not.toContain('7487')
  })

  test('env 的输出不出现裸的本人管理命令（照它另开终端会连到日常配置）', async () => {
    const h = harness()
    await main(['init'], h.deps)
    h.out.length = 0
    expect(await main(['env'], h.deps)).toBe(EXIT.ok)
    const text = h.out.join('\n')
    expect(text).not.toMatch(/raindown role (add|edit|remove|credential|config|trial)/)
    expect(text).toContain('rd')
    expect(text).toContain('docs/demo.md')
  })

  test('文档里签发凭据的命令样例：带空格的备注按一个参数运行，角色名和备注都对', () => {
    const root = new URL('..', import.meta.url).pathname
    const examples: string[][] = []
    for (const file of ['docs/demo.md', 'docs/roles.md']) {
      for (const line of readFileSync(join(root, file), 'utf8').split('\n')) {
        if (!/^(rd|raindown) role credential issue /.test(line)) continue
        const run = Bun.spawnSync([
          'bash',
          '-c',
          line.replace(/^(rd|raindown) /, 'printf "%s\\n" '),
        ])
        // `--note=<备注>`（网络入口一节的写法）与 `--note <备注>` 等价：拆成两项再比较。
        examples.push(
          run.stdout
            .toString()
            .trimEnd()
            .split('\n')
            .flatMap((arg) => (arg.startsWith('--note=') ? ['--note', arg.slice(7)] : [arg])),
        )
      }
    }
    expect(examples.length).toBeGreaterThanOrEqual(4)
    for (const args of examples) {
      // role credential issue <角色> --note <备注>：备注只占一个参数
      expect(args.slice(0, 3)).toEqual(['role', 'credential', 'issue'])
      expect(args[3]).toMatch(/^[a-z][a-z0-9-]{1,23}$/)
      expect(args[4]).toBe('--note')
      expect(args).toHaveLength(6)
    }
    expect(examples.some((a) => /\s/.test(a[5] ?? ''))).toBe(true)
  })

  test('当场演示能粘进默认交互式 zsh', () => {
    const md = readFileSync(new URL('../docs/demo.md', import.meta.url), 'utf8')
    const section = md.split('## 当场演示\n')[1] ?? ''
    expect([...section.matchAll(/^```bash\n([\s\S]*?)^```/gm)].length).toBeGreaterThan(0)
    // 同类一起拦：docs/demo.md 全文和 docs/roles.md 的 bash、sh 代码块都不许带 # 说明
    for (const file of ['demo.md', 'roles.md']) {
      const text = readFileSync(new URL(`../docs/${file}`, import.meta.url), 'utf8')
      const blocks = [...text.matchAll(/^```(?:bash|sh)\n([\s\S]*?)^```/gm)]
      expect(blocks.length, `${file} 里应该有命令代码块`).toBeGreaterThan(0)
      for (const [, block] of blocks) {
        expect(block, `${file}：默认交互式 zsh 不识别 # 注释，请把说明移到代码块外`).not.toMatch(
          /(^|[ \t])#([ \t]|$)/m,
        )
      }
    }
  })

  test('非默认端口的 status：输出实际端口，不是默认的 7487', async () => {
    const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => Response.json({}) })
    cleanups.push(() => void server.stop(true))
    const h = harness({ RAINDOWN_DEMO_PORT: '7999' }) // 环境变量与 hub.yaml 不同：以 hub.yaml 为准
    await main(['init'], h.deps)
    writeFileSync(raindownPaths(h.demoHome).hubConfig, `port: ${server.port}\n`)
    expect(await main(['status'], h.deps)).toBe(EXIT.ok)
    const text = h.out.join('\n')
    expect(text).toContain(`端口：${server.port}`)
    expect(text).not.toContain('7487')
  })

  test('上一版账本：status 提示另建演示目录，旧账本逐字节不变', async () => {
    const h = harness()
    await main(['init'], h.deps)
    const p = raindownPaths(h.demoHome)
    const fixture = join(import.meta.dir, '../packages/hub/test/fixtures/ledger-v1/with-tasks')
    for (const name of readdirSync(fixture)) {
      writeFileSync(join(p.state, name), readFileSync(join(fixture, name)))
    }
    const before = readFileSync(join(p.state, 'ledger.db'))
    h.out.length = 0
    expect(await main(['status'], h.deps)).toBe(EXIT.failure)
    const text = h.out.join('\n')
    expect(text).toContain('上一版')
    expect(text).toContain('ledger.db')
    expect(text).toContain('RAINDOWN_DEMO_HOME')
    expect(readFileSync(join(p.state, 'ledger.db')).equals(before)).toBe(true)
    expect(existsSync(p.ledgerDb)).toBe(false)
  })

  test('ui 以 --print 调用命令行并使用干净环境', async () => {
    const h = harness({ RAINDOWN_HUB_TOKEN: 'x' })
    await main(['init'], h.deps)
    expect(await main(['ui'], h.deps)).toBe(EXIT.ok)
    expect(h.spawned[0]?.args.slice(-2)).toEqual(['ui', '--print'])
    expect(h.spawned[0]?.env.RAINDOWN_HUB_TOKEN).toBeUndefined()
    expect(h.spawned[0]?.env.RAINDOWN_HOME).toBe(h.demoHome)
  })
})

describe('用法', () => {
  test('未知子命令退出码 2', async () => {
    const h = harness()
    expect(await main(['nope'], h.deps)).toBe(EXIT.usage)
    expect(await main([], h.deps)).toBe(EXIT.usage)
    expect(await main(['init', '--yes'], h.deps)).toBe(EXIT.usage)
  })
})
