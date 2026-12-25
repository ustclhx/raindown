import { afterEach, beforeEach, expect, test } from 'bun:test'
import { closeSync, existsSync, openSync, symlinkSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  checkDaemonPlists,
  type DaemonOptions,
  fail,
  GIT_REPOS,
  gitInit,
  ok,
  VERSION,
} from '@raindown/core'
import { createDaemonCommands } from '../src/commands/daemon.ts'
import { commands } from '../src/commands/index.ts'
import { runCli } from '../src/run.ts'

let root: string
let options: DaemonOptions
let calls: string[][]
const health = { version: '0.1.0', uptime: 3, ledger_seq: 42 }
const printed = await readFile(
  new URL('../../core/test/fixtures/launchctl-finder.txt', import.meta.url),
  'utf8',
)
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'raindown-cli-daemon-'))
  calls = []
  let running = false
  let installed = false
  for (const repo of GIT_REPOS) {
    await mkdir(join(root, 'raindown-home', repo), { recursive: true })
    expect((await gitInit(join(root, 'raindown-home', repo))).ok).toBe(true)
  }
  options = {
    home: join(root, 'raindown-home'),
    launchAgentsDir: join(root, 'LaunchAgents'),
    uid: 123,
    servingPid: async () => ok(749),
    launchctl: async (args) => {
      calls.push(args)
      if (args[0] === 'bootstrap') running = true
      return { code: 0, stdout: printed, stderr: '' }
    },
    health: async () => {
      if (running && !installed) {
        installed = true
        return ok({ ...health, version: VERSION })
      }
      return running ? ok(health) : fail('retryable', 'hub_unavailable', '离线')
    },
  }
})
afterEach(() => rm(root, { recursive: true, force: true }))

test('注册三个命令；安装解析当前 bun 和 CLI 入口，并以表格显示完整健康状态', async () => {
  for (const name of ['daemon install', 'daemon uninstall', 'daemon status'])
    expect(commands.some((c) => c.name === name)).toBe(true)
  const injected = createDaemonCommands(options)
  const installed = await runCli(['daemon', 'install'], injected)
  expect(installed.exitCode).toBe(0)
  expect(installed.stdout).toContain('已就绪')
  expect(installed.stdout).toContain(`数据目录：${options.home}`)
  expect(installed.stdout).toContain(join(import.meta.dir, '../src/main.ts'))
  const check = checkDaemonPlists(options.launchAgentsDir as string)[0]
  expect(check?.bunPath).toBe(process.execPath)
  expect(check?.cliPath).toBe(join(import.meta.dir, '../src/main.ts'))
  const status = await runCli(['daemon', 'status'], injected)
  expect(status.exitCode).toBe(0)
  for (const field of [
    '项目',
    '状态',
    'dev.raindown.hub',
    'dev.raindown.node',
    'PID 749',
    '中枢版本',
    '0.1.0',
    '3.0 秒',
    '账本序号',
    '42',
    '最近一次备份',
    '（无）',
  ])
    expect(status.stdout).toContain(field)
  expect((await runCli(['daemon', 'uninstall'], injected)).exitCode).toBe(0)
  expect(calls.map((c) => c[0])).toEqual([
    'bootout',
    'bootout',
    'bootout',
    'bootstrap',
    'bootout',
    'bootstrap',
    'print',
    'print',
    'print',
    'print',
    'print',
    'bootout',
    'bootout',
    'bootout',
    'bootout',
  ])
})

test('status 有问题时非零退出仍显示表格，JSON 的 details 保留完整报告', async () => {
  const injected = createDaemonCommands({
    ...options,
    health: async () => ok(health),
    launchctl: async () => ({ code: 3, stdout: '', stderr: 'No such process' }),
  })
  const status = await runCli(['daemon', 'status'], injected)
  expect(status.exitCode).toBe(1)
  expect(status.stdout).toContain('未加载')
  expect(status.stdout).toContain('未安装')
  expect(status.stdout).toContain('中枢版本')
  expect(status.stderr).toContain('daemon_unhealthy')
  const json = await runCli(['daemon', 'status', '--json'], injected)
  expect(json.exitCode).toBe(1)
  expect(JSON.parse(json.stdout)).toMatchObject({
    ok: false,
    error: {
      code: 'daemon_unhealthy',
      details: { health: ok(health), services: [{ loaded: false }, { loaded: false }] },
    },
  })
})

test('status 写明两边的数据目录，正在运行的中枢不是现在的代码时提示怎么生效', async () => {
  await runCli(['daemon', 'install'], createDaemonCommands(options))
  const other = join(root, 'other')
  const elsewhere = await runCli(
    ['daemon', 'status'],
    createDaemonCommands({ ...options, home: other }),
  )
  expect(elsewhere.stdout).toContain(other)
  expect(elsewhere.stdout).toContain(`${options.home}（和当前的不一样）`)
  expect(elsewhere.stdout).toContain(`${health.version}（现在的代码是 ${VERSION}`)
  const same = await runCli(
    ['daemon', 'status'],
    createDaemonCommands({ ...options, health: async () => ok({ ...health, version: VERSION }) }),
  )
  expect(same.stdout).not.toContain('不一样')
  // 换一种写法指向同一个目录，不算两个目录。
  const alias = join(root, 'alias')
  symlinkSync(options.home, alias)
  const linked = await runCli(
    ['daemon', 'status'],
    createDaemonCommands({ ...options, home: alias }),
  )
  expect(linked.stdout).not.toContain('和当前的不一样')
  expect(same.stdout).not.toContain('现在的代码是')
})

test('备份目录无法读取时保留诊断并非零退出', async () => {
  const injected = createDaemonCommands(options)
  await runCli(['daemon', 'install'], injected)
  // 用目录内同名非目录文件制造跨平台一致的 ENOTDIR。
  await mkdir(join(options.home, 'state'), { recursive: true })
  await writeFile(join(options.home, 'state/backups'), 'not a directory')
  const status = await runCli(['daemon', 'status'], injected)
  expect(status.exitCode).toBe(1)
  expect(status.stdout).toContain('ENOTDIR')
})

for (const service of ['hub', 'node']) {
  test(`${service} start 轮转后让 launchd 重开标准流，避免继续写归档`, async () => {
    const logs = join(options.home, 'state/logs')
    await mkdir(logs, { recursive: true })
    const path = join(logs, `${service}.log`)
    await writeFile(path, '')
    await truncate(path, 10 * 1024 * 1024 + 1)
    // 只模拟 launchd 预先打开日志的行为，不调用 launchctl。
    const fd = openSync(path, 'a')
    const child = Bun.spawn(
      [process.execPath, join(import.meta.dir, '../src/main.ts'), service, 'start'],
      {
        env: {
          ...process.env,
          RAINDOWN_HOME: options.home,
          XPC_SERVICE_NAME: `dev.raindown.${service}`,
        },
        stdout: fd,
        stderr: fd,
      },
    )
    try {
      expect(await child.exited).toBe(3)
      expect(existsSync(`${path}.1`)).toBe(true)
      expect(existsSync(path)).toBe(false)
      // 下一次 launchd 启动会重新创建当前日志，归档因此不会持续增长。
    } finally {
      closeSync(fd)
      if (child.exitCode === null) child.kill()
    }
  })
}

test('安装先构建网页：构建不成就停下，不动正在运行的服务', async () => {
  const seen: string[] = []
  const broken = createDaemonCommands(options, async (bunPath) => {
    seen.push(bunPath)
    return fail('failure', 'ui_build_failed', '网页的样式和脚本没有构建成')
  })
  const result = await runCli(['daemon', 'install'], broken)
  expect(result.exitCode).toBe(1)
  expect(result.stderr).toContain('网页的样式和脚本没有构建成')
  expect(seen).toEqual([process.execPath])
  expect(calls).toEqual([])
  expect(existsSync(options.launchAgentsDir as string)).toBe(false)
})
