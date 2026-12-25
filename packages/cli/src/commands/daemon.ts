import { fileURLToPath } from 'node:url'
import {
  type DaemonOptions,
  type DaemonStatus,
  daemonStatus,
  execCommand,
  fail,
  findExecutable,
  installDaemons,
  ok,
  type Result,
  renderTable,
  resolveRaindownHome,
  sameHome,
  uninstallDaemons,
} from '@raindown/core'
import { defineCommand } from '../command.ts'

export function formatDaemonStatus(status: DaemonStatus): string {
  const installed = status.services.filter((s) => s.installed)
  const serviceHomes = [...new Set(installed.map((s) => s.home ?? '看不出来'))].join('、')
  const rows: string[][] = [
    ['当前数据目录', status.home],
    [
      '常驻服务的数据目录',
      installed.length === 0
        ? '未安装'
        : installed.every((s) => s.home && sameHome(s.home, status.home))
          ? serviceHomes
          : `${serviceHomes}（和当前的不一样）`,
    ],
  ]
  for (const service of status.services) {
    rows.push(
      [service.label, service.loaded ? `已加载（PID ${service.pid}）` : '未加载'],
      [
        `${service.label} plist`,
        service.installed ? (service.error ?? service.plistPath) : '未安装',
      ],
      [
        `${service.label} bun`,
        `${service.bunExists ? '有效' : '失效'}：${service.bunPath ?? '未知'}`,
      ],
      [
        `${service.label} 入口`,
        `${service.cliExists ? '有效' : '失效'}：${service.cliPath ?? '未知'}`,
      ],
    )
    if (service.launchctlError) rows.push([`${service.label} launchctl`, service.launchctlError])
  }
  for (const service of status.legacyServices) {
    if (service.installed || service.loaded) {
      rows.push([
        `${service.label}（旧服务）`,
        `${service.loaded ? `已加载（PID ${service.pid}）` : '未加载'}；运行 raindown daemon install 清理旧服务`,
      ])
    }
  }
  if (status.health.ok) {
    rows.push(
      [
        '中枢版本',
        status.health.data.version === status.codeVersion
          ? status.health.data.version
          : `${status.health.data.version}（现在的代码是 ${status.codeVersion}，重新运行 raindown daemon install 后生效）`,
      ],
      ['运行时长', `${status.health.data.uptime.toFixed(1)} 秒`],
      ['账本序号', String(status.health.data.ledger_seq)],
    )
  } else {
    rows.push(['中枢 health', `${status.health.error.code}：${status.health.error.message}`])
  }
  if (!status.health.ok) rows.push(['代码版本', status.codeVersion])
  rows.push([
    '最近一次备份',
    status.backupError ??
      (status.lastBackup ? `${status.lastBackup.at} ${status.lastBackup.path}` : '（无）'),
  ])
  return renderTable(rows, [
    { header: '项目', value: (row) => row[0] ?? '' },
    { header: '状态', value: (row) => row[1] ?? '' },
  ])
}

const CODE_ROOT = fileURLToPath(new URL('../../../../', import.meta.url))

/** 构建网页的样式和脚本：代码更新后漏了 `bun install`，也不会用旧的。 */
async function buildUiAssets(bunPath: string): Promise<Result<unknown>> {
  const built = await execCommand(bunPath, ['run', 'ui:build'], { cwd: CODE_ROOT })
  if (built.code === 0) return ok({})
  return fail(
    'failure',
    'ui_build_failed',
    `网页的样式和脚本没有构建成，服务没有改动。请在 ${CODE_ROOT} 运行 bun install，再运行一次 raindown daemon install。原因：${(built.stderr || built.stdout).trim().slice(-800)}`,
  )
}

/** 命令工厂让测试注入所有系统边界，默认注册表使用真实适配器。 */
export function createDaemonCommands(
  overrides: Partial<DaemonOptions> = {},
  buildUi: (bunPath: string) => Promise<Result<unknown>> = buildUiAssets,
) {
  const options = (): DaemonOptions => ({ home: resolveRaindownHome(process.env), ...overrides })
  return [
    defineCommand({
      name: 'daemon install',
      summary: '安装或更新 launchd 中枢与节点，并等待中枢就绪',
      run: async () => {
        const bunPath = process.versions.bun ? process.execPath : findExecutable('bun')
        if (!bunPath) return fail('failure', 'bun_not_found', '未找到 bun，请先安装 bun')
        // 先构建再动服务：构建不成时，正在运行的服务照旧。
        const built = await buildUi(bunPath)
        if (!built.ok) return built
        return installDaemons({
          ...options(),
          bunPath,
          cliPath: fileURLToPath(new URL('../main.ts', import.meta.url)),
        })
      },
      human: (health) =>
        [
          `已安装 dev.raindown.hub 和 dev.raindown.node；中枢 ${health.version} 已就绪（账本序号 ${health.ledger_seq}）${health.removedLegacyLabels.length ? `；已停止并移除旧服务 ${health.removedLegacyLabels.join('、')}` : ''}`,
          `数据目录：${health.home}`,
          `运行的代码：${health.code.path}${health.code.commit === null ? '' : `（提交 ${health.code.commit}）`}`,
        ].join('\n'),
    }),
    defineCommand({
      name: 'daemon uninstall',
      summary: '停止并移除 launchd 中枢与节点，保留全部账本数据',
      run: () => uninstallDaemons(options()),
      human: ({ labels }) => `已停止并移除 ${labels.join('、')}`,
    }),
    defineCommand({
      name: 'daemon status',
      summary: '检查 launchd 进程、安装路径、中枢健康与最近备份',
      run: () => daemonStatus(options()),
      human: formatDaemonStatus,
      humanError: (error) =>
        error.code === 'daemon_unhealthy' ? formatDaemonStatus(error.details as DaemonStatus) : '',
    }),
  ]
}

export const daemonCommands = createDaemonCommands()
