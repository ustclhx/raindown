import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, symlinkSync } from 'node:fs'
import { appendFile, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type DaemonInstallReport,
  daemonStatus,
  type InstallDaemonOptions,
  installDaemons,
  parseLaunchctlPid,
  uninstallDaemons,
} from '../src/daemon/launchd.ts'
import { rotateLog } from '../src/daemon/logs.ts'
import {
  checkDaemonPlists,
  DAEMON_LABELS,
  generatePlist,
  LEGACY_DAEMON_LABELS,
  parsePlistPaths,
} from '../src/daemon/plist.ts'
import { type ExecResult, gitInit } from '../src/git.ts'
import { GIT_REPOS, raindownPaths } from '../src/home.ts'
import { fail, ok, type Result } from '../src/result.ts'

import { VERSION } from '../src/version.ts'

let root: string
let options: InstallDaemonOptions
let calls: string[][]
/** 模拟的中枢：加载启动项后才应答；测试可以改成一直在应答。 */
let running: boolean

const healthy = { version: VERSION, uptime: 12, ledger_seq: 7 }
const success: ExecResult = { code: 0, stdout: '', stderr: '' }
const missing: ExecResult = { code: 3, stdout: '', stderr: 'No such process' }
// 2026-10-24 在 macOS 上以 launchctl print gui/$(id -u)/com.apple.Finder 采集。
const printed = await readFile(new URL('./fixtures/launchctl-finder.txt', import.meta.url), 'utf8')

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'raindown-daemon-'))
  calls = []
  running = false
  const bunPath = join(root, 'bun & <"\'>')
  const cliPath = join(root, 'main & <"\'>.ts')
  await writeFile(bunPath, '')
  await writeFile(cliPath, '')
  // 初始化过的数据目录：三个仓库都在。
  for (const repo of GIT_REPOS) {
    await mkdir(join(root, 'home', repo), { recursive: true })
    expect((await gitInit(join(root, 'home', repo))).ok).toBe(true)
  }
  options = {
    home: join(root, 'home'),
    launchAgentsDir: join(root, 'LaunchAgents'),
    uid: 123,
    servingPid: async () => ok(749),
    bunPath,
    cliPath,
    path: '/tools/git:/tools/gitleaks:/tools/gh:/tools/codex:/tools/orca',
    launchctl: async (args) => {
      calls.push(args)
      if (args[0] === 'bootstrap') running = true
      return args[0] === 'bootout' ? missing : { ...success, stdout: printed }
    },
    health: async () => (running ? ok(healthy) : offline),
  }
})
const offline = fail('retryable', 'hub_unavailable', '离线')
const installedReport = (removedLegacyLabels: string[] = []): Result<DaemonInstallReport> =>
  ok({
    ...healthy,
    removedLegacyLabels,
    home: options.home,
    code: { path: options.cliPath, commit: null },
  })
afterEach(() => rm(root, { recursive: true, force: true }))

describe('plist', () => {
  test('两个服务的 plist 快照包含启动、重启、环境和日志设置', () => {
    for (const service of ['hub', 'node']) {
      expect(
        generatePlist({
          label: `dev.raindown.${service}`,
          bunPath: '/opt/bun',
          cliPath: '/src/main.ts',
          command: [service, 'start'],
          home: '/raindown',
          logPath: `/raindown/state/logs/${service}.log`,
          path: '/opt:/usr/bin',
        }),
      ).toMatchSnapshot(service)
    }
  })

  test('XML 特殊字符在所有字符串中转义，路径解析仅解码一次', () => {
    const special = '/a&<>"\'/&lt;'
    const xml = generatePlist({
      label: special,
      bunPath: special,
      cliPath: special,
      command: [special],
      home: special,
      logPath: special,
      path: special,
    })
    expect(xml).toMatchSnapshot('xml-escaping')
    expect(parsePlistPaths(xml)).toEqual({ bunPath: special, cliPath: special })
    expect(
      parsePlistPaths('<key>ProgramArguments</key><array><string>relative</string></array>'),
    ).toBeNull()
    expect(
      parsePlistPaths('<key>ProgramArguments</key><array><integer>1</integer></array>'),
    ).toBeNull()
  })
})

describe('launchd 托管', () => {
  test('安装顺序为每个服务 bootout → bootstrap，重装会更新 plist', async () => {
    expect(await installDaemons(options)).toEqual(installedReport())
    const expected = [
      ...LEGACY_DAEMON_LABELS.map((label) => ['bootout', `gui/123/${label}`]),
      ...DAEMON_LABELS.flatMap((label) => [
        ['bootout', `gui/123/${label}`],
        ['bootstrap', 'gui/123', join(options.launchAgentsDir as string, `${label}.plist`)],
      ]),
    ]
    expected.push(['print', 'gui/123/dev.raindown.hub'])
    expect(calls).toEqual(expected)
    const checks = checkDaemonPlists(options.launchAgentsDir as string)
    expect(checks.every((c) => c.bunExists && c.cliExists)).toBe(true)
    const plist = await readFile(checks[0]?.plistPath as string, 'utf8')
    expect(plist).toContain(options.path as string)
    expect(plist).toContain(join(raindownPaths(options.home).logs, 'hub.log'))
    const newCli = join(root, 'updated.ts')
    await writeFile(newCli, '')
    running = false
    expect((await installDaemons({ ...options, cliPath: newCli })).ok).toBe(true)
    expect(calls).toEqual([...expected, ...expected])
    expect(checkDaemonPlists(options.launchAgentsDir as string)[0]?.cliPath).toBe(newCli)
  })

  test('安装先停止并删除旧 plist，报告清理标签；停止失败时保留旧文件', async () => {
    const directory = options.launchAgentsDir as string
    await mkdir(directory, { recursive: true })
    for (const label of LEGACY_DAEMON_LABELS)
      await writeFile(join(directory, `${label}.plist`), 'legacy')
    const result = await installDaemons(options)
    expect(result).toEqual(installedReport([...LEGACY_DAEMON_LABELS]))
    expect(calls.slice(0, 2)).toEqual(
      LEGACY_DAEMON_LABELS.map((label) => ['bootout', `gui/123/${label}`]),
    )
    for (const label of LEGACY_DAEMON_LABELS)
      expect(existsSync(join(directory, `${label}.plist`))).toBe(false)
    const legacy = join(directory, 'dev.flow.hub.plist')
    await writeFile(legacy, 'legacy')
    calls = []
    running = false
    const failed = await installDaemons({
      ...options,
      launchctl: async (args) => {
        calls.push(args)
        return { code: 5, stdout: '', stderr: 'Input/output error' }
      },
    })
    expect(failed).toMatchObject({ ok: false, error: { code: 'launchctl_failed' } })
    expect(await readFile(legacy, 'utf8')).toBe('legacy')
    expect(calls).toHaveLength(1)
  })

  test('旧 plist 缺失时仍停止已加载的旧服务，并只报告实际清理的标签', async () => {
    const result = await installDaemons({
      ...options,
      launchctl: async (args) => {
        calls.push(args)
        if (args[0] === 'bootstrap') running = true
        if (args[0] === 'print') return { ...success, stdout: printed }
        return args[0] === 'bootout' && args[1] !== 'gui/123/dev.flow.hub' ? missing : success
      },
    })
    expect(result).toEqual(installedReport(['dev.flow.hub']))
    expect(calls.slice(0, 2)).toEqual(
      LEGACY_DAEMON_LABELS.map((label) => ['bootout', `gui/123/${label}`]),
    )
    for (const label of LEGACY_DAEMON_LABELS)
      expect(existsSync(join(options.launchAgentsDir as string, `${label}.plist`))).toBe(false)
  })

  test('旧服务状态只作迁移诊断，不使新服务健康检查失败', async () => {
    await installDaemons(options)
    const legacy = join(options.launchAgentsDir as string, 'dev.flow.hub.plist')
    await writeFile(legacy, 'invalid old plist')
    const result = await daemonStatus(options)
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.error.message)
    expect(result.data.legacyServices[0]).toMatchObject({
      installed: true,
      loaded: true,
      error: expect.any(String),
    })
    expect((await uninstallDaemons(options)).ok).toBe(true)
    expect(existsSync(legacy)).toBe(false)
  })

  for (const command of ['bootout', 'bootstrap']) {
    test(`${command} 的非缺失错误必须报告，不能继续安装或检查 health`, async () => {
      let healthCalls = 0
      const result = await installDaemons({
        ...options,
        launchctl: async (args) => {
          calls.push(args)
          return args[0] === command
            ? { code: 5, stdout: '', stderr: 'Input/output error' }
            : success
        },
        health: async () => {
          healthCalls++
          return offline
        },
      })
      expect(result).toMatchObject({ ok: false, error: { code: 'launchctl_failed' } })
      expect(calls).toHaveLength(command === 'bootout' ? 1 : 4)
      // 只有安装前那一次。
      expect(healthCalls).toBe(1)
    })
  }

  test('安装后轮询 health，启动稍慢也能成功', async () => {
    let probes = 0
    const result = await installDaemons({
      ...options,
      health: async (timeout) => {
        expect(timeout).toBeLessThanOrEqual(1000)
        return ++probes <= 2 ? offline : ok(healthy)
      },
    })
    expect(result).toEqual(installedReport())
    expect(probes).toBe(3)
  })

  test('health 永久挂起也受总等待期限约束，并报告已清理的旧服务', async () => {
    const legacy = join(options.launchAgentsDir as string, 'dev.flow.hub.plist')
    await mkdir(options.launchAgentsDir as string, { recursive: true })
    await writeFile(legacy, 'legacy')
    const started = performance.now()
    let probes = 0
    const result = await installDaemons({
      ...options,
      healthWaitMs: 25,
      health: () => (++probes === 1 ? Promise.resolve(offline) : new Promise(() => {})),
    })
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'hub_health_timeout',
        kind: 'failure',
        message: expect.stringContaining('已停止并移除旧服务 dev.flow.hub'),
      },
    })
    expect(existsSync(legacy)).toBe(false)
    expect(performance.now() - started).toBeLessThan(1000)
  })

  describe('写启动项之前先检查，不过就什么也不写', () => {
    /** 拒绝之后：没有启动项变化、没有停止或加载任何服务、数据目录没有新文件。 */
    const refused = async (code: string, overrides: Partial<InstallDaemonOptions> = {}) => {
      const directory = options.launchAgentsDir as string
      const snapshot = () => [
        existsSync(directory) ? readdirSync(directory).sort() : null,
        existsSync(options.home) ? readdirSync(options.home, { recursive: true }).sort() : null,
      ]
      const before = snapshot()
      calls = []
      const result = await installDaemons({ ...options, ...overrides })
      expect(result).toMatchObject({ ok: false, error: { code } })
      expect(snapshot()).toEqual(before)
      expect(calls.filter((c) => c[0] !== 'print')).toEqual([])
      return result.ok ? '' : result.error.message
    }

    test('数据目录里有旧账本', async () => {
      await mkdir(raindownPaths(options.home).state)
      await writeFile(join(raindownPaths(options.home).state, 'ledger.db'), '')
      const message = await refused('ledger_incompatible')
      expect(message).toContain(options.home)
      expect(message).toContain('RAINDOWN_HOME')
    })

    test('空的 .git 目录不能当作有效仓库', async () => {
      const path = join(options.home, 'brain', '.git')
      await rm(path, { recursive: true })
      await mkdir(path)
      await refused('not_initialized')
    })
    test('其他程序占用端口，不停止服务或改写启动项', async () => {
      await refused('hub_port_busy', {
        launchctl: async (args) => {
          calls.push(args)
          return missing
        },
        health: async () => fail('failure', 'invalid_hub_response', '响应格式不符'),
      })
    })
    test('重复安装可以用指向同一目录的链接', async () => {
      expect((await installDaemons(options)).ok).toBe(true)
      running = false
      const link = join(root, 'alias')
      symlinkSync(options.home, link)
      expect((await installDaemons({ ...options, home: link })).ok).toBe(true)
    })
    test('应答的是别的进程、别的版本或不认本目录凭据的中枢：不能报告安装成功', async () => {
      const unauthorized = async () => fail('failure', 'unauthorized', '未授权')
      const old = async () =>
        running
          ? ok({ ...healthy, version: '0.0.0+0000000' })
          : fail('retryable', 'hub_unavailable', '离线')
      for (const wrong of [
        { servingPid: async () => ok(750) },
        { servingPid: unauthorized },
        { health: old },
      ]) {
        running = false
        expect(await installDaemons({ ...options, ...wrong, healthWaitMs: 50 })).toMatchObject({
          ok: false,
          error: { code: 'hub_health_timeout' },
        })
      }
    })
    test('改名前的旧服务在应答：健康检查的格式对不上也照常迁移', async () => {
      let probed = false
      const health = async () => {
        if (probed) return ok(healthy)
        probed = true
        return fail('failure', 'invalid_hub_response', '响应格式不符')
      }
      const launchctl = async () => ({ ...success, stdout: printed })
      expect((await installDaemons({ ...options, health, launchctl })).ok).toBe(true)
    })
    test('还没有初始化', async () => {
      await rm(options.home, { recursive: true })
      expect(await refused('not_initialized')).toContain('raindown init')
    })

    test('启动项指向另一个数据目录：说明两边是哪里；先卸载就能换', async () => {
      expect((await installDaemons(options)).ok).toBe(true)
      const other = join(root, 'other')
      for (const repo of GIT_REPOS) {
        await mkdir(join(other, repo), { recursive: true })
        expect((await gitInit(join(other, repo))).ok).toBe(true)
      }
      const plist = checkDaemonPlists(options.launchAgentsDir as string)[0]?.plistPath as string
      const before = await readFile(plist, 'utf8')
      const message = await refused('daemon_home_mismatch', { home: other })
      for (const part of [options.home, other, 'raindown daemon uninstall'])
        expect(message).toContain(part)
      expect(await readFile(plist, 'utf8')).toBe(before)

      await uninstallDaemons(options)
      running = false
      expect((await installDaemons({ ...options, home: other })).ok).toBe(true)
      expect(checkDaemonPlists(options.launchAgentsDir as string).map((c) => c.home)).toEqual([
        other,
        other,
      ])
    })

    test('启动项读不懂：看不出指向哪里，也不覆盖', async () => {
      await mkdir(options.launchAgentsDir as string)
      await writeFile(join(options.launchAgentsDir as string, 'dev.raindown.node.plist'), 'broken')
      expect(await refused('daemon_home_mismatch')).toContain('看不出来')
    })

    test('手动开着的中枢在应答：用这个目录或别的目录开的都拒绝', async () => {
      running = true
      const print = async (args: string[]) => {
        calls.push(args)
        return missing
      }
      expect(await refused('hub_already_running', { launchctl: print })).toContain('Ctrl+C')
      await mkdir(raindownPaths(options.home).state)
      await writeFile(raindownPaths(options.home).hubPid, '{"pid":4242,"token":"x"}')
      expect(await refused('hub_already_running', { launchctl: print })).toContain('4242')
    })

    test('常驻服务自己在运行：照常重装', async () => {
      expect((await installDaemons(options)).ok).toBe(true)
      // 模拟的系统命令报告进程号 749；只有新服务在跑，改名前的旧服务不在。
      await writeFile(raindownPaths(options.home).hubPid, '{"pid":749,"token":"x"}')
      const launchctl = async (args: string[]) =>
        args[1]?.includes('dev.flow') ? missing : { ...success, stdout: printed }
      expect(await installDaemons({ ...options, launchctl })).toEqual(installedReport())
      await refused('hub_already_running', { launchctl, servingPid: async () => ok(750) })
      await refused('hub_already_running', {
        launchctl,
        servingPid: async () => fail('failure', 'unauthorized', '未授权'),
      })
      // 升级：第一次问到的是上一版（状态格式对不上），装完再问是新版。
      let asked = false
      const servingPid = async () => {
        if (asked) return ok(749)
        asked = true
        return fail('failure', 'invalid_hub_response', '响应格式不符')
      }
      expect((await installDaemons({ ...options, launchctl, servingPid })).ok).toBe(true)
      // 进程号对不上：应答的是手动开的那个。
      await writeFile(raindownPaths(options.home).hubPid, '{"pid":750,"token":"x"}')
      expect(await installDaemons({ ...options, launchctl })).toMatchObject({
        ok: false,
        error: { code: 'hub_already_running' },
      })
    })
  })

  test('没就绪算失败：写出这次安装之后最近的报错和日志位置，不拿安装前的旧报错充数', async () => {
    const paths = raindownPaths(options.home)
    await mkdir(paths.logs, { recursive: true })
    const log = join(paths.logs, 'hub.log')
    await writeFile(log, 'error[old_error]: 上次的报错\n')
    const install = (line: string) =>
      installDaemons({
        ...options,
        healthWaitMs: 25,
        health: async () => offline,
        launchctl: async (args) => {
          if (args[0] === 'bootstrap' && line) await appendFile(log, line)
          return args[0] === 'bootout' ? missing : success
        },
      })
    const silent = await install('')
    if (silent.ok) throw new Error('应该失败')
    expect(silent.error.message).toContain(log)
    expect(silent.error.message).not.toContain('old_error')
    const secret = `fhr_${'x'.repeat(43)}`
    const local = 'a'.repeat(43)
    const failed = await install(
      `error[invalid_config]: 端口写错了 ${secret} ${local}\n其他日志内容\n`,
    )
    expect(JSON.stringify(failed).includes(secret)).toBe(false)
    expect(JSON.stringify(failed).includes(local)).toBe(false)
    expect(JSON.stringify(failed).includes('其他日志内容')).toBe(false)
    if (failed.ok) throw new Error('应该失败')
    expect(failed.error.message).toContain('端口写错了')
    expect(failed.error.message).toContain(options.home)
    expect(failed.error.message).not.toContain('安装已完成')
  })

  test('卸载两个服务并移除 plist，可重复执行，state 文件内容不变', async () => {
    await installDaemons(options)
    const paths = raindownPaths(options.home)
    await writeFile(paths.ledgerDb, 'ledger remains')
    await writeFile(paths.hubToken, 'token remains')
    calls = []
    expect((await uninstallDaemons(options)).ok).toBe(true)
    expect(calls).toEqual(
      [...DAEMON_LABELS, ...LEGACY_DAEMON_LABELS].map((label) => ['bootout', `gui/123/${label}`]),
    )
    expect(checkDaemonPlists(options.launchAgentsDir as string).every((c) => !c.installed)).toBe(
      true,
    )
    expect(await readFile(paths.ledgerDb, 'utf8')).toBe('ledger remains')
    expect(await readFile(paths.hubToken, 'utf8')).toBe('token remains')
    expect((await uninstallDaemons(options)).ok).toBe(true)
  })

  test('卸载失败保留对应 plist，仍尝试停止另一服务', async () => {
    await installDaemons(options)
    calls = []
    const result = await uninstallDaemons({
      ...options,
      launchctl: async (args) => {
        calls.push(args)
        return args[1]?.endsWith('hub')
          ? { code: 5, stdout: '', stderr: 'Input/output error' }
          : success
      },
    })
    expect(result).toMatchObject({ ok: false, error: { code: 'daemon_uninstall_failed' } })
    expect(calls).toHaveLength(4)
    expect(checkDaemonPlists(options.launchAgentsDir as string).map((c) => c.installed)).toEqual([
      true,
      false,
    ])
  })

  test('真实 launchctl print fixture 提取 pid，等待或缺少 pid 显示未加载', () => {
    expect(parseLaunchctlPid(printed)).toBe(749)
    expect(parseLaunchctlPid(printed.replace('\tpid = 749\n', ''))).toBeNull()
    expect(
      parseLaunchctlPid(
        'gui/123/dev.raindown.node = {\n\tstate = waiting\n\tlast exit code = 1\n}',
      ),
    ).toBeNull()
    expect(parseLaunchctlPid('')).toBeNull()
  })

  test('status 合并进程、有效路径、health 与最近一次实际备份', async () => {
    await installDaemons(options)
    const paths = raindownPaths(options.home)
    await mkdir(paths.backups)
    for (const [name, date] of [
      ['raindown-20260101-033000.db', '2026-01-01'],
      ['flow-20260201-033000.db', '2026-02-01'],
      ['unrelated.txt', '2026-03-01'],
    ]) {
      const path = join(paths.backups, name as string)
      await writeFile(path, '')
      await utimes(path, new Date(date as string), new Date(date as string))
    }
    calls = []
    const result = await daemonStatus(options)
    expect(result).toMatchObject({
      ok: true,
      data: {
        health: ok(healthy),
        lastBackup: { at: '2026-02-01T00:00:00.000Z' },
      },
    })
    if (!result.ok) throw new Error(result.error.message)
    expect(
      result.data.services.every((s) => s.loaded && s.pid === 749 && s.bunExists && s.cliExists),
    ).toBe(true)
    expect(calls).toEqual(
      [...DAEMON_LABELS, ...LEGACY_DAEMON_LABELS].map((label) => ['print', `gui/123/${label}`]),
    )
  })

  test('status 失败保留完整诊断：未加载、缺失路径、中枢不可用、无备份', async () => {
    await installDaemons(options)
    await rm(options.bunPath)
    await rm(options.cliPath)
    const result = await daemonStatus({
      ...options,
      launchctl: async () => missing,
      health: async () => fail('retryable', 'hub_unavailable', '离线'),
    })
    expect(result).toMatchObject({
      ok: false,
      error: { code: 'daemon_unhealthy', details: { lastBackup: null, health: { ok: false } } },
    })
    if (result.ok) throw new Error('应该失败')
    expect(result.error.details).toMatchObject({
      services: [
        { loaded: false, bunExists: false, cliExists: false },
        { loaded: false, bunExists: false, cliExists: false },
      ],
    })
  })
})

describe('日志轮转', () => {
  test('超过阈值后后移三份归档并删除最旧一份', async () => {
    const path = join(root, 'hub.log')
    await writeFile(path, 'current')
    for (const n of [1, 2, 3]) await writeFile(`${path}.${n}`, `old-${n}`)
    expect(await rotateLog(path, { maxBytes: 3, keep: 3 })).toEqual(ok(true))
    expect(existsSync(path)).toBe(false)
    expect(await readFile(`${path}.1`, 'utf8')).toBe('current')
    expect(await readFile(`${path}.2`, 'utf8')).toBe('old-1')
    expect(await readFile(`${path}.3`, 'utf8')).toBe('old-2')
    expect(existsSync(`${path}.4`)).toBe(false)
  })

  test('缺少日志、等于阈值时不动文件，首次轮转允许归档缺失', async () => {
    const path = join(root, 'node.log')
    expect(await rotateLog(path)).toEqual(ok(false))
    await writeFile(path, '123')
    expect(await rotateLog(path, { maxBytes: 3, keep: 3 })).toEqual(ok(false))
    expect(await readFile(path, 'utf8')).toBe('123')
    expect(await rotateLog(path, { maxBytes: 2, keep: 3 })).toEqual(ok(true))
    expect(await readFile(`${path}.1`, 'utf8')).toBe('123')
  })
})
