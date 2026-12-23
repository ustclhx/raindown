import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { type ExecResult, execCommand } from '../git.ts'
import { checkHomeInitialized, raindownPaths, sameHome } from '../home.ts'
import { checkWritableHome } from '../ledger/compat.ts'
import type { HealthData } from '../ledger/protocol.ts'
import { redactSecrets } from '../ledger/redact.ts'
import { fail, ok, type Result } from '../result.ts'
import { checkoutCommit, VERSION } from '../version.ts'
import { HubClient, readHubPid } from './client.ts'
import {
  checkDaemonPlists,
  DAEMON_LABELS,
  generatePlist,
  LEGACY_DAEMON_LABELS,
  launchAgentsDirectory,
  type PlistCheck,
} from './plist.ts'

export interface DaemonOptions {
  home: string
  launchAgentsDir?: string
  uid?: number
  /** 注入后可在 Linux 测试；生产默认只允许 macOS。 */
  launchctl?: (args: string[]) => Promise<ExecResult>
  /** 用本目录的凭据问正在应答的中枢：它的进程号是多少。 */
  servingPid?: () => Promise<Result<number>>
  health?: (timeoutMs: number) => Promise<Result<HealthData>>
}

export interface InstallDaemonOptions extends DaemonOptions {
  bunPath: string
  cliPath: string
  path?: string
  /** 默认最多等 10 秒；测试可缩短等待时间。 */
  healthWaitMs?: number
}

function context(options: DaemonOptions) {
  if (process.platform !== 'darwin' && !options.launchctl) {
    return fail('failure', 'unsupported_platform', 'launchd 托管仅支持 macOS')
  }
  return ok({
    directory: options.launchAgentsDir ?? launchAgentsDirectory(),
    domain: `gui/${options.uid ?? process.getuid?.() ?? 0}`,
    launchctl: options.launchctl ?? ((args: string[]) => execCommand('launchctl', args)),
    servingPid:
      options.servingPid ??
      (async () => {
        const result = await new HubClient({
          home: options.home,
          actor: 'user',
          localUser: true,
          timeoutMs: 3000,
        }).request('hub-status')
        return result.ok ? ok(result.data.pid) : result
      }),
    health:
      options.health ??
      ((timeoutMs: number) =>
        new HubClient({
          home: options.home,
          actor: 'user',
          localUser: true,
          timeoutMs,
        }).health()),
  })
}

const missingService = (result: ExecResult) =>
  result.code === 3 ||
  /could not find service|no such process|service not found/i.test(result.stderr)

const launchctlFailure = (args: string[], result: ExecResult, note = '') =>
  fail(
    'failure',
    'launchctl_failed',
    `launchctl ${args.join(' ')} 失败：${result.stderr.trim()}${note}`,
  )

/** 总等待时间有上限，包括单次 health 请求与响应体读取。 */
async function waitForHealth(
  health: (timeoutMs: number) => Promise<Result<HealthData>>,
  waitMs: number,
): Promise<Result<HealthData>> {
  const timeout = () => fail('failure', 'hub_health_timeout', '中枢没有在期限内就绪')
  const deadline = performance.now() + waitMs
  while (performance.now() < deadline) {
    const remaining = Math.max(1, Math.ceil(deadline - performance.now()))
    let timer: ReturnType<typeof setTimeout> | undefined
    let result: Result<HealthData>
    try {
      result = await Promise.race([
        health(Math.min(1000, remaining)),
        new Promise<Result<HealthData>>((resolve) => {
          timer = setTimeout(() => resolve(timeout()), remaining)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
    if (result.ok) return result
    const delay = Math.min(200, deadline - performance.now())
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay))
  }
  return timeout()
}

export interface DaemonInstallReport extends HealthData {
  removedLegacyLabels: string[]
  /** 常驻服务用的数据目录。 */
  home: string
  /** 常驻服务跑的那份代码：命令入口，以及它所在检出的提交编号（不是 git 检出时为 null）。 */
  code: { path: string; commit: string | null }
}

/**
 * 写启动项之前的检查：任何一条不过就什么也不写、不停也不启动任何服务。
 * 依次是旧版本建的目录、没初始化过、启动项已经指向别的数据目录、已经有别的中枢在跑。
 */
async function checkBeforeInstall(
  home: string,
  ctx: {
    directory: string
    domain: string
    launchctl: NonNullable<DaemonOptions['launchctl']>
    servingPid: () => Promise<Result<number>>
  },
  health: () => Promise<Result<HealthData>>,
): Promise<Result<void>> {
  const writable = await checkWritableHome(home)
  if (!writable.ok) return writable
  const initialized = await checkHomeInitialized(home)
  if (!initialized.ok) return initialized
  for (const plist of checkDaemonPlists(ctx.directory)) {
    if (!plist.installed || (plist.home && sameHome(plist.home, home))) continue
    return fail(
      'failure',
      'daemon_home_mismatch',
      [
        '常驻服务已经装过，用的是另一个数据目录，这次没有改动它。',
        `现在用的：${plist.home ?? `看不出来（启动项 ${plist.plistPath} 读不懂）`}`,
        `这次要用的：${home}`,
        '确定要换，请先运行 raindown daemon uninstall（只停服务，不删数据），再运行 raindown daemon install。不想换，请把环境变量 RAINDOWN_HOME 设成现在用的那个目录。',
      ].join('\n'),
      { installed_home: plist.home, requested_home: home },
    )
  }
  const servicePid = async (label: string) => {
    const printed = await ctx.launchctl(['print', `${ctx.domain}/${label}`])
    return printed.code === 0 ? parseLaunchctlPid(printed.stdout) : null
  }
  const probe = await health()
  if (!probe.ok && probe.error.code === 'hub_unavailable') return ok(undefined)
  // 有程序在应答：是常驻服务自己的（含改名前的旧服务，安装时会先停掉它）才能继续。
  if ((await servicePid(LEGACY_DAEMON_LABELS[0])) !== null) return ok(undefined)
  if (!probe.ok) {
    if (probe.error.code !== 'invalid_hub_response') return probe
    return fail(
      'failure',
      'hub_port_busy',
      '中枢要用的端口被别的程序占着，这次没有安装。请先关闭那个程序，或者把 config/hub.yaml 里的 port 改成别的端口，然后再运行 raindown daemon install。',
    )
  }
  const pid = await readHubPid(home).catch(() => null)
  const own = await servicePid(DAEMON_LABELS[0])
  if (own !== null && own === pid) {
    const serving = await ctx.servingPid()
    // 升级时在跑的是上一版，状态的格式可能对不上：凭据它认，就按进程号文件算。
    if (serving.ok ? serving.data === own : serving.error.code === 'invalid_hub_response')
      return ok(undefined)
  }
  return fail(
    'failure',
    'hub_already_running',
    `已经有一个中枢在运行${pid === null ? '（不是用这个数据目录启动的）' : `（进程号 ${pid}）`}，它不是常驻服务，会占住位置让常驻服务起不来。这次没有安装。请先停掉它：在运行 raindown hub start 的那个窗口按 Ctrl+C，然后再运行 raindown daemon install。`,
    pid === null ? undefined : { pid },
  )
}

const logSize = async (path: string): Promise<number> => {
  try {
    return (await stat(path)).size
  } catch {
    return 0
  }
}

/** 中枢日志里这次安装之后的最后一条报错（不复制其他日志行），给"没就绪"当原因；没有新内容时返回 null。 */
async function lastLogError(path: string, from: number): Promise<string | null> {
  let bytes: Buffer
  try {
    bytes = await readFile(path)
  } catch {
    return null
  }
  // 日志比安装前还短，说明刚轮转过：整份都是新的。
  const lines = bytes
    .subarray(bytes.length < from ? 0 : from)
    .toString('utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
  const at = lines.findLastIndex((line) => line.startsWith('error['))
  const line = lines[at]
  // 本机中枢的凭据没有前缀，普通的凭据规则无法识别。
  return line
    ? redactSecrets(line)
        .replace(/[A-Za-z0-9_-]{43,}/g, '[已隐藏]')
        .slice(0, 512)
    : null
}

export async function installDaemons(
  options: InstallDaemonOptions,
): Promise<Result<DaemonInstallReport>> {
  const ctx = context(options)
  if (!ctx.ok) return ctx
  const { directory, domain, launchctl, health } = ctx.data
  const paths = raindownPaths(resolve(options.home))
  const hubLog = join(paths.logs, 'hub.log')
  const cliPath = resolve(options.cliPath)
  const checked = await checkBeforeInstall(paths.home, ctx.data, () => health(1000))
  if (!checked.ok) return checked
  const logStart = await logSize(hubLog)
  const removedLegacyLabels: string[] = []
  const cleanupNote = () =>
    removedLegacyLabels.length ? `；已停止并移除旧服务 ${removedLegacyLabels.join('、')}` : ''
  try {
    // 先停止旧服务，再移除旧 plist，避免新旧服务同时读写同一个 home。
    for (const label of LEGACY_DAEMON_LABELS) {
      const path = join(directory, `${label}.plist`)
      const hadPlist = existsSync(path)
      const args = ['bootout', `${domain}/${label}`]
      const stopped = await launchctl(args)
      if (stopped.code !== 0 && !missingService(stopped))
        return launchctlFailure(args, stopped, cleanupNote())
      if (hadPlist) await rm(path)
      if (hadPlist || stopped.code === 0) removedLegacyLabels.push(label)
    }
    await mkdir(directory, { recursive: true })
    await mkdir(paths.logs, { recursive: true })
    for (const label of DAEMON_LABELS) {
      const service = label === 'dev.raindown.hub' ? 'hub' : 'node'
      await writeFile(
        join(directory, `${label}.plist`),
        generatePlist({
          label,
          bunPath: resolve(options.bunPath),
          cliPath,
          command: [service, 'start'],
          home: paths.home,
          logPath: join(paths.logs, `${service}.log`),
          path: [
            dirname(resolve(options.bunPath)),
            options.path ?? process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin',
          ].join(':'),
        }),
      )
    }
    for (const label of DAEMON_LABELS) {
      const args = ['bootout', `${domain}/${label}`]
      const stopped = await launchctl(args)
      if (stopped.code !== 0 && !missingService(stopped))
        return launchctlFailure(args, stopped, cleanupNote())
      const load = ['bootstrap', domain, join(directory, `${label}.plist`)]
      const started = await launchctl(load)
      if (started.code !== 0) return launchctlFailure(load, started, cleanupNote())
    }
  } catch (err) {
    return fail(
      'failure',
      'daemon_install_failed',
      `无法安装守护进程：${(err as Error).message}${cleanupNote()}`,
    )
  }
  const ready = await waitForHealth(async (timeout) => {
    const response = await health(timeout)
    if (!response.ok) return response
    // 应答的可能是别的中枢：要是系统刚启动的那个进程、认本目录的凭据、版本也对，才算装好。
    const printed = await launchctl(['print', `${domain}/${DAEMON_LABELS[0]}`])
    const pid = printed.code === 0 ? parseLaunchctlPid(printed.stdout) : null
    const serving = await ctx.data.servingPid()
    if (!serving.ok || serving.data !== pid || response.data.version !== VERSION)
      return fail('failure', 'hub_not_ready', '应答的中枢和本次安装的服务或版本不一致')
    return response
  }, options.healthWaitMs ?? 10_000)
  if (!ready.ok) {
    const reason = await lastLogError(hubLog, logStart)
    return fail(
      ready.error.kind,
      ready.error.code,
      [
        `安装没有成功：启动项已经写好，但中枢没有在期限内就绪${cleanupNote()}。`,
        reason === null
          ? '原因：没有找到本次启动的报错。请检查端口是否被占用，并查看下方日志。'
          : `原因（日志里最近的报错）：${reason}`,
        `数据目录：${paths.home}`,
        `日志：${hubLog}`,
        '系统会一直尝试重新启动它。处理好原因后再运行一次 raindown daemon install；先不装了，请运行 raindown daemon uninstall。',
      ].join('\n'),
      { home: paths.home, log: hubLog },
    )
  }
  return ok({
    ...ready.data,
    removedLegacyLabels,
    home: paths.home,
    // 入口是 <代码目录>/packages/cli/src/main.ts。
    code: { path: cliPath, commit: checkoutCommit(resolve(dirname(cliPath), '../../..')) },
  })
}

/** 停止新旧服务并删除 plist，绝不删除 state/ 中的文件。 */
export async function uninstallDaemons(
  options: DaemonOptions,
): Promise<Result<{ labels: readonly string[] }>> {
  const ctx = context(options)
  if (!ctx.ok) return ctx
  const { directory, domain, launchctl } = ctx.data
  const errors: string[] = []
  const labels = [...DAEMON_LABELS, ...LEGACY_DAEMON_LABELS]
  for (const label of labels) {
    try {
      const args = ['bootout', `${domain}/${label}`]
      const stopped = await launchctl(args)
      if (stopped.code !== 0 && !missingService(stopped)) {
        errors.push(`${label}：${stopped.stderr.trim()}`)
        continue
      }
      await rm(join(directory, `${label}.plist`), { force: true })
    } catch (err) {
      errors.push(`${label}：${(err as Error).message}`)
    }
  }
  return errors.length
    ? fail('failure', 'daemon_uninstall_failed', errors.join('；'))
    : ok({ labels })
}

/** launchctl print 的顶层 pid 字段；没有 pid 的等待/退出状态视为未加载。 */
export function parseLaunchctlPid(output: string): number | null {
  const pid = /^\s+pid = ([1-9]\d*)\s*$/m.exec(output)?.[1]
  const value = Number(pid)
  return pid && Number.isSafeInteger(value) ? value : null
}

export interface DaemonStatus {
  services: (PlistCheck & { pid: number | null; loaded: boolean; launchctlError?: string })[]
  /** 旧标签仅用于迁移诊断，不参与新服务健康判定。 */
  legacyServices: DaemonStatus['services']
  health: Result<HealthData>
  /** 当前终端用的数据目录；常驻服务用的在 `services[].home`。 */
  home: string
  /** 现在这份代码的版本；正在运行的中枢的版本在 `health` 里，两者不同说明还没用上新代码。 */
  codeVersion: string
  lastBackup: { path: string; at: string } | null
  backupError?: string
}

async function latestBackup(home: string): Promise<DaemonStatus['lastBackup']> {
  const directory = raindownPaths(home).backups
  let names: string[]
  try {
    names = await readdir(directory)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
  const backups = await Promise.all(
    names
      .filter((name) => /^(?:raindown|flow)-\d{8}-\d{6}\.db$/.test(name))
      .map(async (name) => {
        const path = join(directory, name)
        const info = await stat(path)
        return info.isFile() ? { path, at: info.mtime.toISOString() } : null
      }),
  )
  return backups.filter((b) => b !== null).sort((a, b) => b.at.localeCompare(a.at))[0] ?? null
}

export async function daemonStatus(options: DaemonOptions): Promise<Result<DaemonStatus>> {
  const ctx = context(options)
  if (!ctx.ok) return ctx
  const { directory, domain, launchctl, health } = ctx.data
  const services: DaemonStatus['services'] = []
  const legacyServices: DaemonStatus['services'] = []
  for (const check of checkDaemonPlists(directory, [...DAEMON_LABELS, ...LEGACY_DAEMON_LABELS])) {
    const printed = await launchctl(['print', `${domain}/${check.label}`])
    const pid = printed.code === 0 ? parseLaunchctlPid(printed.stdout) : null
    const target = (LEGACY_DAEMON_LABELS as readonly string[]).includes(check.label)
      ? legacyServices
      : services
    target.push({
      ...check,
      pid,
      loaded: pid !== null,
      ...(printed.code !== 0 ? { launchctlError: printed.stderr.trim() } : {}),
    })
  }
  const report: DaemonStatus = {
    services,
    legacyServices,
    health: await health(5000),
    home: resolve(options.home),
    codeVersion: VERSION,
    lastBackup: null,
  }
  try {
    report.lastBackup = await latestBackup(options.home)
  } catch (err) {
    report.backupError = (err as Error).message
  }
  return services.every((s) => s.loaded && s.installed && !s.error && s.bunExists && s.cliExists) &&
    report.health.ok &&
    !report.backupError
    ? ok(report)
    : fail(
        'failure',
        'daemon_unhealthy',
        '守护进程检查未通过，请查看状态表；路径失效时重新运行 raindown daemon install',
        report,
      )
}
