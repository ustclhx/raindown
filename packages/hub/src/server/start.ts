import {
  checkNoLegacyLedger,
  fail,
  type HubConfig,
  loadHubConfig,
  loadPrincipal,
  ok,
  type Result,
  raindownPaths,
} from '@raindown/core'
import { createHubApp, type HubDeps } from '../app.ts'
import { type LoginStore, openLoginStore } from '../connect/index.ts'
import type { LedgerMaintenance, LedgerReader } from '../ledger/port.ts'
import { type RunningServer, type Runtime, serve } from '../serve.ts'
import { type MountedRoute, mountedRoutes } from './auth.ts'
import { systemClock } from './clock.ts'
import { acquireHubLock } from './lock.ts'
import { type MaintenanceOptions, startMaintenance } from './maintenance.ts'
import { ensureHubToken } from './token.ts'
import { type HubTokenStore, openTokenStore, readTokenRegistry } from './tokens.ts'

type HubLedger = LedgerReader & LedgerMaintenance

export interface HubRoutes {
  mount: NonNullable<HubDeps['mount']>
  revokeToken?: HubDeps['revokeToken']
  roleEvidence?: HubDeps['roleEvidence']
  connect?: HubDeps['connect']
}

export interface StartHubOptions
  extends Pick<HubDeps, 'version' | 'mount' | 'clock' | 'mcpEntry' | 'wakeTest'>,
    Pick<MaintenanceOptions, 'fetch' | 'logger' | 'onBackupDone'> {
  home: string
  /** 已打开的账本由调用者确保单实例；优先使用 openLedger，在取得锁后才打开数据库。 */
  ledger?: HubLedger
  openLedger?: (stop: AbortSignal) => HubLedger | Promise<HubLedger>
  /** 账本打开之后、挂路由与监听之前的准备。 */
  onLedgerOpen?: () => Promise<void>
  /**
   * 账本打开后再构造的子应用（例如任务路由），与 mount 一起挂载在认证之后。
   * `config` 是启动时读到的中枢设置。`tokens` 是登记表与它的写入队列（角色管理与撤销共用，add-role-claims D2、D3）；
   * 返回的 `revokeToken` 交给 `hub token revoke` 的路由，让它和角色凭据的撤销用同一段"撤销并分组"。
   */
  routes?: (
    ledger: HubLedger,
    ctx: { tokens: HubTokenStore; logins: LoginStore; config: HubConfig },
  ) => HubRoutes
  /** 测试可用 0 申请随机端口；默认读取 hub.yaml。 */
  port?: number
  runtime?: Runtime
  /**
   * 开始监听之后调用方自己的启动步骤，做完 `startHub` 才返回；返回失败时整个中枢停下。
   * 步骤里每次等待之后调用 `stop.throwIfAborted()`：启动途中收到停止信号时在那里停住，由 `startHub` 收尾。
   */
  onListening?: (port: number, stop: AbortSignal) => Promise<Result<unknown>>
  /** 停止时最先调用（关闭 HTTP 与账本之前），用于停止调用方自己的定时器；启动只做了一半时也会调用。 */
  onStop?: () => void | Promise<void>
}

export interface RunningHub {
  url: string
  port: number
  /** 实际挂载后的路由只读快照（方法、原始路径、是否中间件），挂载守卫用（add-role-claims 0A.7）。 */
  routes: readonly MountedRoute[]
  /** 取消定时任务和订阅，关闭 HTTP 与账本，最后释放单实例锁；可重复调用。 */
  stop(): Promise<void>
}

/** 启动还没做完就收到停止信号：已经起来的部分都收掉了，中枢没有在运行。 */
export const HUB_STOPPED_DURING_START = 'hub_stopped_during_start'

/**
 * 锁 → 旧账本检查 → 配置 → token → 打开账本 → 路由 → 监听 → 定时维护 → 调用方的启动步骤。
 *
 * 停止信号从头就接住。启动期间收到时只记在 `shutdown` 上，不当场收尾：启动流程在每次等待之后看一眼，
 * 自己停住再收尾，所以收尾（含关账本）时没有启动步骤还在用账本，也不会在收尾之后又装上新的定时器。
 */
export async function startHub(options: StartHubOptions): Promise<Result<RunningHub>> {
  const shutdown = new AbortController()
  let running = false
  const onSignal = () => {
    shutdown.abort()
    if (running) void stop().catch((err) => (options.logger ?? console).warn('停止中枢失败', err))
  }
  const releaseSignals = () => {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
  }
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)
  // 拿锁之前对已有的登记表做只读预检（add-bot-access D5）：不合规就拒绝启动，不留下锁文件和使用者令牌。
  // 旧账本仍按原顺序先判：有旧账本时跳过预检，交给持锁后的原有检查，两种拒绝的先后不变。
  // 预检无法列目录时，由下面的拿锁和持锁检查按原顺序报告错误。
  const preflight = await checkNoLegacyLedger(raindownPaths(options.home).state).catch(() => null)
  if (preflight?.ok) {
    const registry = await readTokenRegistry(options.home)
    if (!registry.ok) {
      releaseSignals()
      return registry
    }
  }
  const acquired = await acquireHubLock(options.home)
  if (!acquired.ok) {
    releaseSignals()
    return acquired
  }
  const lock = acquired.data
  let ledger: HubLedger | undefined
  let server: RunningServer | undefined
  let maintenance: ReturnType<typeof startMaintenance> | undefined
  let tokens: HubTokenStore | undefined
  let stopping: Promise<void> | undefined
  const stop = (): Promise<void> => {
    stopping ??= (async () => {
      shutdown.abort()
      try {
        await options.onStop?.()
      } catch (err) {
        ;(options.logger ?? console).warn('停止回调失败', String(err))
      }
      // 即使服务关闭失败，也必须尝试关闭账本并释放锁。
      try {
        await maintenance?.stop()
      } finally {
        try {
          await server?.close()
        } finally {
          try {
            ledger?.close()
          } finally {
            try {
              await tokens?.close()
            } finally {
              try {
                await lock.release()
              } finally {
                // 停机做完才摘掉：停机期间再来的信号仍由 onSignal 接住（只会拿到同一个停机过程），
                // 不会按默认动作直接结束进程、跳过上面的收尾。
                releaseSignals()
              }
            }
          }
        }
      }
    })()
    return stopping
  }
  try {
    shutdown.signal.throwIfAborted()
    // 旧账本（D10）：在初始化令牌、打开账本之前，只按文件名判断，不打开旧文件；拒绝时不改动任何文件。
    const legacy = await checkNoLegacyLedger(raindownPaths(options.home).state)
    if (!legacy.ok) {
      await stop()
      return legacy
    }
    // 配置先于令牌初始化：配置写错时不生成使用者令牌，也不收紧登记表权限、不清理凭据文件
    // （只恢复了一部分数据目录时，登记表可能还没放回，清理会把仍然有用的凭据文件删掉）。
    const config = await loadHubConfig(options.home)
    if (!config.ok) {
      await stop()
      return config
    }
    const token = await ensureHubToken(options.home)
    if (!token.ok) {
      await stop()
      return token
    }
    const clock = options.clock ?? systemClock
    // 登录签发的凭据（add-bot-connect D7）：先读它，登记表据此知道哪些没有凭据文件。
    const logins = await openLoginStore(options.home, {
      now: () => clock.now(),
      logger: options.logger ?? console,
    })
    if (!logins.ok) {
      await stop()
      return logins
    }
    const opened = await openTokenStore(options.home, { logins: logins.data })
    if (!opened.ok) {
      await stop()
      return opened
    }
    tokens = opened.data
    shutdown.signal.throwIfAborted()
    if (options.ledger && options.openLedger) throw new Error('ledger 与 openLedger 不能同时提供')
    ledger = options.openLedger ? await options.openLedger(shutdown.signal) : options.ledger
    shutdown.signal.throwIfAborted()
    await options.onLedgerOpen?.()
    shutdown.signal.throwIfAborted()
    const routes: HubRoutes =
      ledger && options.routes
        ? options.routes(ledger, { tokens, logins: logins.data, config: config.data })
        : { mount: [] }
    const app = createHubApp({
      home: options.home,
      ...(options.mcpEntry ? { mcpEntry: options.mcpEntry } : {}),
      ...(options.wakeTest ? { wakeTest: options.wakeTest } : {}),
      token: token.data,
      tokens,
      // 每次用角色凭据认证都现读角色文件（add-role-claims D2）。
      principals: (id) => loadPrincipal(options.home, id),
      clock,
      signal: shutdown.signal,
      ...(ledger ? { ledger } : {}),
      ...(options.version ? { version: options.version } : {}),
      ...(routes.revokeToken ? { revokeToken: routes.revokeToken } : {}),
      ...(routes.roleEvidence ? { roleEvidence: routes.roleEvidence } : {}),
      ...(routes.connect ? { connect: routes.connect } : {}),
      mount: [...(options.mount ?? []), ...routes.mount],
    })
    server = await serve(app.fetch, {
      port: options.port ?? config.data.port,
      ...(options.runtime ? { runtime: options.runtime } : {}),
    })
    shutdown.signal.throwIfAborted()
    maintenance = startMaintenance({
      ...options,
      config: config.data,
      clock,
      ...(ledger ? { ledger } : {}),
    })
    const ready = await options.onListening?.(server.port, shutdown.signal)
    shutdown.signal.throwIfAborted()
    if (ready && !ready.ok) {
      await stop()
      return ready
    }
    running = true
    return ok({ url: server.url, port: server.port, routes: mountedRoutes(app.routes), stop })
  } catch (err) {
    await stop()
    if (err === shutdown.signal.reason)
      return fail('failure', HUB_STOPPED_DURING_START, '中枢还没启动完就收到了停止信号，已停止')
    return fail('failure', 'hub_start_failed', `无法启动中枢：${(err as Error).message}`)
  }
}
