import { join } from 'node:path'
import {
  checkHomeInitialized,
  checkWritableHome,
  describeAffected,
  fail,
  HubClient,
  type HubStatus,
  type HubTokenView,
  ok,
  type Result,
  raindownPaths,
  renderTable,
  resolveRaindownHome,
  rotateLog,
} from '@raindown/core'
import { HUB_STOPPED_DURING_START, type RunningHub, runHub } from '@raindown/hub'
import { defineCommand } from '../command.ts'

export const hubStartCommand = defineCommand({
  name: 'hub start',
  summary: '在前台运行中枢，收到 SIGINT 或 SIGTERM 后退出',
  run: async (): Promise<Result<{ url?: string }>> => {
    const home = resolveRaindownHome(process.env)
    // 先于日志轮转：不能用的目录里什么也不动。
    const writable = await checkWritableHome(home)
    if (!writable.ok) return writable
    const initialized = await checkHomeInitialized(home)
    if (!initialized.ok) return initialized
    const rotated = await rotateLog(join(raindownPaths(home).logs, 'hub.log'))
    if (!rotated.ok) return rotated
    // launchd 已在启动前打开标准流；轮转后退出一次，让 KeepAlive 重新打开新的日志。
    if (rotated.data && process.env.XPC_SERVICE_NAME === 'dev.raindown.hub') {
      return fail('retryable', 'log_rotated', '日志已轮转，等待 launchd 重新启动中枢')
    }
    let hub: RunningHub | undefined
    // main.ts 会在命令返回后退出，因此必须等待信号及完整的优雅关闭。
    const stopped = new Promise<void>((resolve, reject) => {
      // 处理函数从启动之前一直留到进程退出：启动期间的信号由中枢自己停下；停机期间和停机做完之后再来的信号
      // （终端把 Ctrl+C 发给整组、外层脚本又转发一次）也都接住，不让它按默认动作直接结束进程。
      // hub.stop() 重复调用拿到的是同一次停机。
      const stop = () => {
        void hub?.stop().then(resolve, reject)
      }
      process.on('SIGINT', stop)
      process.on('SIGTERM', stop)
    })
    const started = await runHub({
      home,
      logger: { info: console.error, warn: console.error },
    })
    if (!started.ok) {
      // 启动途中被要求停止，也是正常停止。
      return started.error.code === HUB_STOPPED_DURING_START ? ok({}) : started
    }
    hub = started.data
    process.stderr.write(`中枢监听于 ${hub.url}\n`)
    await stopped
    return ok({ url: hub.url })
  },
  human: () => '中枢已停止',
})

const CHANNEL_STATE: Record<string, string> = {
  running: '正常',
  backoff: '重试中',
  disabled: '未启动',
  stopped: '已停止',
}

/** 渠道状态一行：缺少密钥的渠道列出缺少的路径（secret-provider "token 未配置"）。 */
function channelSummary(channels: NonNullable<HubStatus['channels']>): string {
  if (channels.length === 0) return '（未配置）'
  return channels
    .map((c) => {
      const extra =
        c.missing_secrets.length > 0
          ? `，缺少 ${c.missing_secrets.map((p) => `secret://${p}`).join('、')}`
          : c.state === 'backoff'
            ? `，已连续失败 ${c.failures} 次，${c.next_retry_at ?? ''} 重试`
            : c.state === 'disabled' && c.last_error
              ? `，${c.last_error}`
              : ''
      const failed = c.failed_items > 0 ? `，推送失败 ${c.failed_items} 条` : ''
      const ignored = c.ignored_inbound > 0 ? `，已忽略 ${c.ignored_inbound} 次陌生访问` : ''
      const warning = c.warning ? `，⚠ ${c.warning}` : ''
      const rebound = c.last_rebound_at
        ? `，最近一次改绑 ${new Date(c.last_rebound_at).toLocaleString()}`
        : ''
      return `${c.id}：${CHANNEL_STATE[c.state] ?? c.state}${extra}${failed}${ignored}${warning}${rebound}`
    })
    .join('；')
}

/**
 * 本人才有的叫醒密钥诊断（add-bot-access D17）一行：角色叫醒方式引用、中枢却取不到的密钥路径。
 * 只写路径与角色，不涉及密钥值。
 */
function wakeSecretsSummary(w: NonNullable<HubStatus['wake_secrets']>): string {
  const missing = w.missing.map((m) => `secret://${m.path}（角色 ${m.role}）`).join('、')
  // 密钥库文件不在：从没加载过时是"未初始化"；加载过（成功或失败都算）时不断言内存里一定有值，只提醒重启后取不到。
  const library =
    w.library === 'not_initialized'
      ? w.last_load === 'never'
        ? w.missing.length > 0
          ? ['密钥库未初始化']
          : []
        : ['找不到密钥库文件。如有已加载的值，重启后将取不到。请检查并恢复密钥库']
      : []
  const parts = [
    ...library,
    ...(w.last_load === 'failed' ? ['上次解密失败；之前成功加载过的值仍可用'] : []),
    ...(w.missing.length > 0 ? [`缺少 ${missing}`] : []),
  ]
  return parts.join('；') || '（无缺失）'
}

export const hubStatusCommand = defineCommand({
  name: 'hub status',
  summary: '查看中枢版本、运行时长、账本与备份状态',
  run: ({ actor }) => new HubClient({ home: resolveRaindownHome(process.env), actor }).status(),
  human: (status) =>
    renderTable(
      [
        ['版本', status.version],
        ['PID', String(status.pid ?? '未知')],
        ['运行时长', `${status.uptime.toFixed(1)} 秒`],
        ['账本序号', String(status.ledger_seq)],
        ['策略版本', status.policies?.version ?? '（未知）'],
        [
          '定时规则错误',
          status.schedules.errors.map((e) => `${e.rule_id ?? ''} ${e.message}`.trim()).join('；') ||
            '（无）',
        ],
        [
          '策略规则错误',
          status.policies?.errors
            .map((e) => (e.rule_index === undefined ? e.message : `${e.file}：${e.message}`))
            .join('；') || '（无）',
        ],
        ['策略规则警告', status.policies?.warnings?.map((e) => e.message).join('；') || '（无）'],
        [
          '最近一次备份',
          status.last_backup ? `${status.last_backup.at} ${status.last_backup.path}` : '（无）',
        ],
        ['已解析的密钥', String(status.secrets?.loaded ?? 0)],
        [
          '缺少的密钥',
          status.secrets?.missing.map((m) => `secret://${m.path}（${m.file}）`).join('；') ||
            '（无）',
        ],
        ...(status.secrets?.error ? [['密钥解析错误', status.secrets.error]] : []),
        ...(status.wake_secrets ? [['叫醒用的密钥', wakeSecretsSummary(status.wake_secrets)]] : []),
        ['推送渠道', channelSummary(status.channels ?? [])],
        ...(status.pr_watch?.shared.length
          ? status.pr_watch.shared.map((x) => [`PR 共享身份（${x.workspace}）`, x.reason])
          : []),
        ...(status.pr_watch?.warnings.length
          ? [['PR 订阅提示', status.pr_watch.warnings.join('；')]]
          : []),
        ...(status.pr_watch && (status.pr_watch.watched > 0 || status.pr_watch.errors.length)
          ? [
              [
                'PR 订阅采集',
                `轮询 ${status.pr_watch.watched} 个 PR；中枢 gh 登录：${status.pr_watch.identity ? (status.pr_watch.identity.login ?? `无法确认（${status.pr_watch.identity.message ?? ''}）`) : '尚未查询'}`,
              ],
              [
                'PR 查询失败',
                status.pr_watch.errors
                  .map((e) => `${e.pr}（${e.workspace}）连续 ${e.failures} 次：${e.message}`)
                  .join('；') || '（无）',
              ],
            ]
          : []),
      ],
      [
        { header: '项目', value: (row) => row[0] ?? '' },
        { header: '值', value: (row) => row[1] ?? '' },
      ],
    ),
})

export const hubRebuildCommand = defineCommand({
  name: 'hub rebuild',
  summary: '请求中枢重放事件并重建投影',
  run: ({ actor }) => new HubClient({ home: resolveRaindownHome(process.env), actor }).rebuild(),
  human: (data) =>
    `已重放 ${data.events_replayed} 条事件，耗时 ${data.duration_ms} 毫秒（账本序号 ${data.ledger_seq}）`,
})

// RAINDOWN_ACTOR 的降级规则已在 runCli 中统一处理（resolveActor）。
const hubClient = (actor: string) =>
  new HubClient({ home: resolveRaindownHome(process.env), actor })

const tokenRows = (tokens: HubTokenView[]) =>
  renderTable(tokens, [
    { header: 'ID', value: (t) => t.id },
    {
      header: '身份',
      value: (t) =>
        t.role
          ? `${t.actor}（角色凭据：${t.role.kind === 'human' ? '人带着的 agent，代你交' : '自动化'}）`
          : t.actor,
    },
    { header: '状态', value: (t) => (t.revoked_at ? `已撤销 ${t.revoked_at}` : '有效') },
    { header: '签发时间', value: (t) => t.issued_at },
    { header: '最近使用', value: (t) => t.last_used_at ?? '（从未）' },
    { header: '备注', value: (t) => t.note ?? '', max: 40 },
  ])

export const hubTokenIssueCommand = defineCommand({
  name: 'hub token issue',
  usage: 'hub token issue <actor> [--note <备注>]',
  summary:
    '签发绑定身份的中枢 token（仅 user；现在只能签发 node:<id> 节点令牌；token 只输出这一次）',
  options: {
    note: { type: 'string', description: '备注，例如用途' },
  },
  run: ({ args, options, actor }) => {
    if (args.length !== 1)
      return Promise.resolve(
        fail(
          'usage',
          'invalid_arguments',
          '用法：raindown hub token issue <actor> [--note <备注>]',
        ),
      )
    return hubClient(actor).issueToken({
      actor: args[0] as string,
      ...(typeof options.note === 'string' ? { note: options.note } : {}),
    })
  },
  human: ({ token, secret }) =>
    [
      `已签发 ${token.id}（身份 ${token.actor}）。token 只显示这一次，请立即妥善保存：`,
      secret,
      '使用方式：设置环境变量 RAINDOWN_HUB_TOKEN，或作为 Authorization: Bearer 头。',
    ].join('\n'),
})

export const hubTokenListCommand = defineCommand({
  name: 'hub token list',
  summary: '列出绑定 token（不显示 token 本身；仅 user）',
  run: ({ args, actor }) =>
    args.length
      ? Promise.resolve(fail('usage', 'invalid_arguments', 'hub token list 不接受位置参数'))
      : hubClient(actor).listTokens(),
  human: ({ tokens }) => tokenRows(tokens),
})

export const hubTokenRevokeCommand = defineCommand({
  name: 'hub token revoke',
  usage: 'hub token revoke <id>',
  summary: '撤销一个绑定 token，立即生效（仅 user）',
  run: ({ args, actor }) =>
    args.length !== 1
      ? Promise.resolve(fail('usage', 'invalid_arguments', '用法：raindown hub token revoke <id>'))
      : hubClient(actor).revokeToken(args[0] as string),
  human: ({ token, credential_file, affected }) =>
    [
      `已撤销 ${token.id}（身份 ${token.actor}）`,
      credential_file && !credential_file.removed
        ? `凭据文件没删掉：${credential_file.path}。本机会话还能读到旧值，但中枢会拒绝它；请手动删除这个文件。`
        : '',
      describeAffected(affected ?? []),
    ]
      .filter(Boolean)
      .join('\n'),
})
