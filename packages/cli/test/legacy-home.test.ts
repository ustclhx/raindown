import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  computeIsolationSpec,
  initRaindownHome,
  ok,
  operations,
  raindownPaths,
  renderSeatbeltProfile,
} from '@raindown/core'
import { runHub } from '@raindown/hub'
import { createDaemonCommands } from '../src/commands/daemon.ts'
import { commands } from '../src/commands/index.ts'
import { createSecretsCommands } from '../src/commands/secrets.ts'
import { runCli } from '../src/run.ts'
import { useIsolatedEnv } from './isolated-env.ts'

/** 旧版本建的数据目录只能看不能写；"未授权"要说明用的是哪个数据目录。旧目录都是模拟的。 */

useIsolatedEnv({ home: true })

/**
 * 不往数据目录里写东西的命令。经中枢写的也在这里：旧目录开不了中枢，它们只会得到"未授权"或"连不上"。
 * 新命令不在这里也没有拦，下面的测试就会失败：会写数据目录的，在动手之前调用 `checkWritableHome`；
 * 不写的，登记在这里。由操作生成的命令不用登记，按 `access` 归类。
 */
const NOT_WRITING_HOME = [
  'ask',
  'daemon status',
  'daemon uninstall',
  'doctor',
  'hub rebuild',
  'hub status',
  'hub token issue',
  'hub token list',
  'hub token revoke',
  'kb validate',
  'mcp',
  'node list',
  'policy check',
  'secrets get',
  'secrets list',
  'supervisor report',
  'supervisor status',
  'supervisor wake',
  'telegram link',
  'telegram unlink',
  'ui',
]
/** 要带参数才走得到检查的命令。 */
const ARGS: Record<string, string[]> = { 'secrets set': ['a/b'] }

let root: string
let home: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'raindown-legacy-home-'))
  home = join(root, 'home')
  mkdirSync(raindownPaths(home).state, { recursive: true })
  writeFileSync(join(raindownPaths(home).state, 'ledger.db'), '')
  process.env.RAINDOWN_HOME = home
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const tree = () => readdirSync(home, { recursive: true }).sort()

test('不在"不写数据目录"名单里的命令，在旧目录里都拒绝，目录不变', async () => {
  const fromOps = new Set(operations.flatMap((op) => [op.cli, ...(op.cliAliases ?? [])]))
  const own = commands.map((c) => c.name).filter((name) => !fromOps.has(name))
  expect(NOT_WRITING_HOME.filter((name) => !own.includes(name))).toEqual([])
  const guarded = own.filter((name) => !NOT_WRITING_HOME.includes(name))
  expect(guarded.sort()).toEqual([
    'agents sync',
    'daemon install',
    'hub start',
    'init',
    'node start',
    'secrets init',
    'secrets set',
  ])
  const before = tree()
  // 安装常驻服务用替换过的系统加载命令和目录：就算没拦住，也不会装到真的系统里。
  const calls: string[][] = []
  const install = await runCli(
    ['daemon', 'install'],
    createDaemonCommands({
      home,
      launchAgentsDir: join(root, 'LaunchAgents'),
      launchctl: async (args) => {
        calls.push(args)
        return { code: 0, stdout: '', stderr: '' }
      },
    }),
  )
  expect(install.stderr).toContain('error[ledger_incompatible]')
  expect([calls, existsSync(join(root, 'LaunchAgents')), tree()]).toEqual([[], false, before])
  for (const name of guarded.filter((n) => n !== 'daemon install')) {
    // 子进程里跑：万一没拦住，不会在测试进程里真的启动服务。
    const r = Bun.spawnSync(
      [
        process.execPath,
        join(import.meta.dir, '../src/main.ts'),
        ...name.split(' '),
        ...(ARGS[name] ?? []),
      ],
      {
        env: { PATH: process.env.PATH ?? '', HOME: root, RAINDOWN_HOME: home },
        stdin: new Blob(['x']),
        timeout: 60_000,
      },
    )
    const stderr = r.stderr.toString()
    expect([name, r.exitCode]).toEqual([name, 1])
    expect(stderr).toContain('error[ledger_incompatible]')
    expect(stderr).toContain(home)
    // 报错里已经写明目录，不再重复提醒。
    expect(stderr).not.toContain('提醒：')
    expect([name, tree()]).toEqual([name, before])
  }
}, 180_000)

test('写类操作在旧目录里拒绝，只读操作照常；命令结束时说明用的是哪个目录', async () => {
  const before = tree()
  for (const argv of [
    ['capture', '一句话'],
    ['kb', 'journal', '一句话'],
    ['task', 'new', 'x', '--workspace', 'ws/global'],
  ]) {
    const r = await runCli([...argv, '--json'], commands)
    expect(JSON.parse(r.stdout)).toMatchObject({
      ok: false,
      error: { code: 'ledger_incompatible', message: expect.stringContaining(home) },
    })
  }
  expect(tree()).toEqual(before)
  const r = Bun.spawnSync(
    [process.execPath, join(import.meta.dir, '../src/main.ts'), 'ws', 'list', '--json'],
    { env: { PATH: process.env.PATH ?? '', HOME: root, RAINDOWN_HOME: home } },
  )
  expect(JSON.parse(r.stdout.toString())).toMatchObject({ ok: true })
  expect(r.stderr.toString()).toContain(home)
  expect(r.stderr.toString()).toContain('只能查看')
}, 60_000)

test('旧目录里 agents sync --check 照常可用', async () => {
  const before = tree()
  const r = await runCli(['agents', 'sync', '--check', '--json'], commands)
  expect(r.stdout).not.toContain('ledger_incompatible')
  expect(tree()).toEqual(before)
})

test('旧目录里 secrets set 先拒绝，不会先让人输入密钥', async () => {
  let asked = false
  const readValue = async () => {
    asked = true
    return ok('x')
  }
  const r = await runCli(
    ['secrets', 'set', 'a/b', '--json'],
    createSecretsCommands({ home, readValue }),
  )
  expect([JSON.parse(r.stdout).error.code, asked]).toEqual(['ledger_incompatible', false])
})

test('没有初始化过：hub start 提示先运行 init，不启动也不建目录', async () => {
  process.env.RAINDOWN_HOME = join(root, 'empty')
  const r = await runCli(['hub', 'start', '--json'], commands)
  expect(JSON.parse(r.stdout).error).toMatchObject({
    code: 'not_initialized',
    message: expect.stringContaining('raindown init'),
  })
  expect(existsSync(join(root, 'empty'))).toBe(false)
})

test('终端用错了数据目录：未授权写明目录、来源和检查办法；接口本身的说明不变', async () => {
  const running = join(root, 'running')
  const other = join(root, 'other')
  for (const dir of [running, other]) expect((await initRaindownHome(dir)).ok).toBe(true)
  const hub = await runHub({ home: running, port: 0, secrets: { watch: false } })
  if (!hub.ok) throw new Error(hub.error.message)
  try {
    writeFileSync(raindownPaths(other).hubConfig, `port: ${hub.data.port}\n`)
    writeFileSync(raindownPaths(other).hubToken, 'fht_wrong')
    process.env.RAINDOWN_HOME = other
    for (const argv of [
      ['task', 'list'],
      ['role', 'list'],
      ['ui', '--print'],
      ['hub', 'status'],
      ['node', 'list'],
    ]) {
      const r = await runCli(argv, commands)
      expect(r.stderr).toContain('error[unauthorized]')
      for (const part of [other, '来自环境变量 RAINDOWN_HOME', 'raindown daemon status'])
        expect(r.stderr).toContain(part)
      expect(r.stderr).not.toContain('fht_wrong')
    }
    process.env.RAINDOWN_HUB_TOKEN = 'fht_also_wrong'
    const r = await runCli(['task', 'list'], commands)
    expect(r.stderr).toContain('RAINDOWN_HUB_TOKEN')
    expect(r.stderr).not.toContain('fht_also_wrong')

    delete process.env.RAINDOWN_HUB_TOKEN
    process.env.FLOW_HUB_TOKEN = 'invalid'
    delete process.env.RAINDOWN_HOME
    process.env.FLOW_HOME = other
    const legacy = await runCli(['task', 'list'], commands)
    expect(legacy.stderr).toContain('来自环境变量 FLOW_HOME')
    expect(legacy.stderr).toContain('凭据来自环境变量 FLOW_HUB_TOKEN')
    process.env.RAINDOWN_LEASE_TOKEN_FILE = raindownPaths(other).hubToken
    expect((await runCli(['task', 'list'], commands)).stderr).toContain(
      '凭据来自环境变量 RAINDOWN_LEASE_TOKEN_FILE',
    )
    expect((await runCli(['node', 'list'], commands)).stderr).toContain(
      '凭据来自环境变量 FLOW_HUB_TOKEN',
    )
    const page = await fetch(`${hub.data.url}/`, {
      headers: { Accept: 'text/html,application/xhtml+xml' },
      redirect: 'manual',
    })
    expect([page.status, page.headers.get('location')]).toEqual([303, '/ui'])
    const api = await fetch(`${hub.data.url}/`, { headers: { Accept: 'application/json' } })
    expect([api.status, ((await api.json()) as { error: { code: string } }).error.code]).toEqual([
      404,
      'not_found',
    ])
  } finally {
    await hub.data.stop()
  }
}, 60_000)

const SANDBOX_EXEC = '/usr/bin/sandbox-exec'
test.skipIf(process.platform !== 'darwin' || !existsSync(SANDBOX_EXEC))(
  'macOS 实测：隔离里的 worker 用命令行做经中枢的写操作，不被目录检查拦住',
  async () => {
    const base = realpathSync(root)
    const own = join(base, 'isolated')
    const cwd = join(base, 'work')
    mkdirSync(cwd)
    expect((await initRaindownHome(own)).ok).toBe(true)
    const hub = await runHub({ home: own, port: 0, secrets: { watch: false } })
    if (!hub.ok) throw new Error(hub.error.message)
    try {
      const tokens = join(own, 'run/tasks/t-1/dispatch-tokens')
      mkdirSync(tokens, { recursive: true })
      const leaseTokenFile = join(tokens, 'l-1.token')
      writeFileSync(leaseTokenFile, readFileSync(raindownPaths(own).hubToken))
      const spec = await computeIsolationSpec({
        home: own,
        taskId: 't-1',
        executor: 'codex-exec',
        cwd,
        access: 'write',
        leaseTokenFile,
        hubPort: hub.data.port,
        userHome: join(base, 'user'),
        env: {},
      })
      if (!spec.ok) throw new Error(spec.error.message)
      const profile = renderSeatbeltProfile(spec.data)
      if (!profile.ok) throw new Error(profile.error.message)
      const profilePath = join(base, 'worker.sb')
      writeFileSync(profilePath, profile.data)
      const run = (argv: string[]) =>
        Bun.spawn([SANDBOX_EXEC, '-f', profilePath, ...argv], {
          cwd,
          env: {
            PATH: process.env.PATH ?? '',
            HOME: join(base, 'user'),
            RAINDOWN_HOME: own,
            RAINDOWN_HUB_URL: hub.data.url,
            RAINDOWN_LEASE_TOKEN_FILE: leaseTokenFile,
          },
          stdout: 'pipe',
          stderr: 'pipe',
        })
      // 对照：沙箱里确实列不了 state/。
      expect(await run(['/bin/ls', raindownPaths(own).state]).exited).not.toBe(0)
      const main = join(import.meta.dir, '../src/main.ts')
      const write = run([
        process.execPath,
        main,
        'task',
        'new',
        '测试',
        '--workspace',
        'ws/global',
        '--json',
      ])
      const out = await new Response(write.stdout).text()
      expect(JSON.parse(out)).toMatchObject({ ok: true })
    } finally {
      await hub.data.stop()
    }
  },
  60_000,
)
