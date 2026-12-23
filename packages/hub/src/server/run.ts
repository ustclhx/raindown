import {
  appendCapture,
  chatDigest,
  EMPTY_INBOX_CONFIG,
  fail,
  findSupervisorRole,
  type HubConfig,
  type HubStatusData,
  inboxActRequest,
  inboxCadence,
  type KnowledgeSnapshots,
  knowledgeSnapshots,
  listPrincipals,
  listSources,
  loadChannelsConfig,
  loadHubConfig,
  loadPrincipal,
  loadRoles,
  loadWorkspaces,
  ok,
  type PrincipalKind,
  policyActionsOf,
  policyRuleHash,
  type Result,
  raindownPaths,
  redactSecrets,
  registerKnownSecrets,
  saveTelegramBinding,
  type TelegramChannelConfig,
  telegramChannelConfigSchema,
  VERSION,
  wakeSecretPath,
} from '@raindown/core'
import { Hono } from 'hono'
import { type Automation, createAutomation } from '../automation/index.ts'
import { createReviewTrigger, type ReviewTrigger } from '../automation/review.ts'
import { createBriefRoutes, wakeBinding } from '../briefs/index.ts'
import { buildStatusSnapshot } from '../channels/telegram/commands.ts'
import { createTelegramLinks, type TelegramLinks } from '../channels/telegram/link.ts'
import {
  TELEGRAM_CHANNEL_ID,
  type TelegramDeps,
  telegramChannelSpec,
} from '../channels/telegram/plugin.ts'
import { createTelegramRoutes } from '../channels/telegram/routes.ts'
import type { ChannelSpec } from '../channels/types.ts'
import { type ObservationsStore, observationsPath, openObservations } from '../data/observations.ts'
import { createDataRoutes, writeSamples } from '../data/routes.ts'
import { createSourceService, hubSampleAccess } from '../data/sources.ts'
import { createEvidenceService, type EvidenceService } from '../delivery/evidence.ts'
import { startClaimExpiry } from '../delivery/expiry.ts'
import { createDeliveryRoutes } from '../delivery/routes.ts'
import { createDeliveryService, createRejectionLog } from '../delivery/service.ts'
import {
  actOnInbox,
  createInboxRoutes,
  type InboxActionDeps,
  type InboxService,
  startInbox,
} from '../inbox/index.ts'
import { createKbRoutes } from '../kb/index.ts'
import { createKbResearchRoutes } from '../kb/research.ts'
import { createTaskRoutes } from '../ledger/routes.ts'
import { knownSecretRedactor } from '../ledger/scrub.ts'
import { type LedgerStore, openLedger } from '../ledger/store.ts'
import {
  createTaskService,
  roleLookupFromHome,
  workspaceCheckFromHome,
  workspaceLookupFromHome,
} from '../ledger/tasks.ts'
import { createExistingPrReactor, type ExistingPrLookup } from '../nodes/existing-pr.ts'
import { createNodeProtocol, type NodeProtocol } from '../nodes/protocol.ts'
import { roleIsolationFromHome } from '../nodes/role-isolation.ts'
import { sourceNamesOf } from '../outcomes/present.ts'
import { createOutcomePreview } from '../outcomes/preview.ts'
import { createOutcomeRoutes } from '../outcomes/routes.ts'
import { createPolicyRoutes } from '../policy/routes.ts'
import { createPolicyService, type PolicyService } from '../policy/service.ts'
import { verifyPolicyFromHome } from '../policy/verify.ts'
import { createGhApi, type GhApi, type RepoOriginLookup } from '../pr/github.ts'
import { createPrPassthrough } from '../pr/passthrough.ts'
import { createPrSubscriptionReactor } from '../pr/subscriptions.ts'
import { createPrWatcher, type PrWatcher } from '../pr/watcher.ts'
import { callerFrom } from '../principals/caller.ts'
import { createPrincipalRoutes } from '../principals/routes.ts'
import { createPrincipalService } from '../principals/service.ts'
import { createTrialService } from '../principals/trial.ts'
import { createProbeRoutes } from '../probe/routes.ts'
import { createProbeService, type ProbeService } from '../probe/service.ts'
import { createDailyReports, type DailyReports } from '../reports/daily.ts'
import { createReportRoutes } from '../reports/routes.ts'
import { createScheduler, type Scheduler } from '../scheduler/index.ts'
import { type ConfigSync, createConfigSync } from '../scheduling/config-sync.ts'
import { redactingLogger } from '../secrets/logger.ts'
import { SecretRedactor } from '../secrets/redactor.ts'
import { createHubSecrets, type HubSecretsOptions } from '../secrets/service.ts'
import { currentRuntime } from '../serve.ts'
import { createSuggestionRoutes } from '../suggestions/routes.ts'
import { createSuggestionService } from '../suggestions/service.ts'
import { createDelegationService, type DelegationService } from '../supervisor/delegation.ts'
import { createSupervisorRoutes } from '../supervisor/routes.ts'
import {
  createWakeScheduler,
  type WakeScheduler,
  workspaceConfigFromHome,
} from '../supervisor/scheduler.ts'
import {
  acceptTaskProposal,
  approveMergeRequest,
  createSupervisorToolRoutes,
  rejectMergeRequest,
  rejectTaskProposal,
  type SupervisorToolsDeps,
  startSupervisorTools,
  supervisorActiveFromHome,
} from '../supervisor-tools/index.ts'
import { createUiApp, createUiLoginCodeRoutes } from '../ui/app.tsx'
import { createUiSessions } from '../ui/sessions.ts'
import { createWakeService, type WakeService } from '../wake/service.ts'
import { createWorkerReportRoutes } from '../worker-report/routes.ts'
import { createWorkspaceRoutes, workspaceCreator } from '../workspaces/index.ts'
import { systemClock } from './clock.ts'
import { createTaskTokenAuthority } from './lease-tokens.ts'
import { consoleLogger } from './maintenance.ts'
import { type RunningHub, type StartHubOptions, startHub } from './start.ts'
import { ensureHubToken } from './token.ts'
import { createWakeTokenAuthority } from './wake-tokens.ts'

export interface RunHubOptions
  extends Omit<
    StartHubOptions,
    'ledger' | 'openLedger' | 'onLedgerOpen' | 'onListening' | 'routes' | 'onStop' | 'leaseHolders'
  > {
  /** 已有 PR 判定的只读查询注入点（测试用）。 */
  existingPrQuery?: ExistingPrLookup
  /** PR 订阅采集的注入点（测试用）：假的 gh 查询、登记仓库 origin 与轮询间隔。 */
  prWatch?: { gh?: GhApi; origin?: RepoOriginLookup; tickMs?: number }
  /** 密钥解析的注入点（测试用）；默认用 sops 解密 `config/secrets.sops.yaml`。 */
  secrets?: Pick<HubSecretsOptions, 'load' | 'debounceMs' | 'onChange'> & {
    /** 是否监听 config/ 的变化，默认 true。 */
    watch?: boolean
  }
  /**
   * 叫醒的注入点（测试用，add-bot-access D10–D12）：命令方式的主目录与环境、超时、
   * 读角色文件（计数或制造失败）、没人来领的检查（计数或制造异常）。生产不传。
   */
  wake?: Partial<
    Pick<
      Parameters<typeof createWakeService>[0],
      'home' | 'env' | 'httpTimeoutMs' | 'commandTimeoutMs' | 'killGraceMs' | 'principals'
    >
  > & { pickupOverdue?: Parameters<typeof startClaimExpiry>[0]['pickupOverdue'] }
  /**
   * 探测与中枢取证的注入点（测试用，add-observations-and-triage 第 3 节）：替换发请求的那一步、缩短超时、
   * 控制延后的第 1 次取证。生产不传。
   */
  probe?: Partial<Pick<Parameters<typeof createProbeService>[0], 'transport' | 'timeoutMs'>> & {
    defer?: (fn: () => void) => void
    /** 拿到中枢里的探测与取证服务（测试等它们清空）。 */
    onReady?: (s: { probes: ProbeService; evidence: EvidenceService }) => void
  }
  /**
   * 交付后自动审查的注入点（测试用，add-observations-and-triage 第 7 节）：控制延后的审查判定（摆出"判定还没
   * 执行就停机""两个回调倒序"），拿到触发器等它清空。生产不传。
   */
  review?: {
    defer?: (fn: () => void) => void
    onReady?: (s: { trigger: ReviewTrigger }) => void
  }
  /** 知识库快照的注入点（测试用）：在取快照期间摆出"等待中改了状态"。缺省按 `brain/` 现取并按提交缓存。 */
  knowledge?: (real: KnowledgeSnapshots) => KnowledgeSnapshots
  /** 收件箱的注入点（测试用）。 */
  inbox?: {
    /** 是否监听 config/inbox.yaml，默认 true。 */
    watch?: boolean
    /**
     * 推送渠道；缺省时按 `config/channels.yaml` 注册 Telegram 渠道（`telegram.enabled: false` 时不注册）。
     * 测试可以注入假渠道。
     */
    channels?: readonly ChannelSpec[]
    /** Telegram 插件的测试注入点（假的 Telegram 服务、fetch、等待函数等）。 */
    telegram?: Partial<
      Pick<TelegramDeps, 'fetch' | 'apiBase' | 'env' | 'pollTimeoutS' | 'sleep' | 'now'>
    >
    backoff?: { baseMs?: number; maxMs?: number }
  }
}

/**
 * 生产用的中枢组合：取得锁后打开 `state/ledger-v2.db`，挂载任务路由与节点协议路由，
 * 启动租约过期扫描、睡眠检测与定时调度，把每日备份写成 `hub.backup_done`，启动成功后写入 `hub.started`，
 * 然后启动收件箱（反应器、提案目录监听、推送节奏与渠道管理器）。
 * 注入的 clock 同时用于账本的事件时间戳，保证租约到期时间与扫描用同一个时钟。
 */
export async function runHub(input: RunHubOptions): Promise<Result<RunningHub>> {
  const clock = input.clock ?? systemClock
  // 脱敏名单在任何事件写入之前就绪：取得锁后、打开账本时先解析一次密钥。
  // 名单注册进 core 的 redactSecrets，使正则兜底之前先替换已知值（名单优先）。
  const redactor = new SecretRedactor()
  const unregister = registerKnownSecrets(redactor.redact)
  const logger = redactingLogger(input.logger ?? consoleLogger, redactSecrets)
  const options: RunHubOptions = { ...input, logger }
  const secrets = createHubSecrets({
    home: options.home,
    redactor,
    logger,
    ...(options.secrets?.load ? { load: options.secrets.load } : {}),
    ...(options.secrets?.debounceMs !== undefined
      ? { debounceMs: options.secrets.debounceMs }
      : {}),
    onChange: (status) => {
      options.secrets?.onChange?.(status)
      // 密钥补上后，之前因缺少密钥未启动的渠道重试启动。
      void inbox?.channels.refresh()
    },
  })
  let stopWatch: (() => void) | undefined
  /** 角色领取的到期清扫（add-role-claims D10）：hub.started 之后立即扫一次，之后每 30 秒。 */
  let stopClaimExpiry: (() => void) | undefined
  /**
   * 叫醒（add-bot-access D8–D12）：账本打开后建好、开始订阅提交；停止时最先停（D11），
   * 回收完在途叫醒之后其余部分才停、最后关账本。
   */
  let wake: WakeService | undefined
  /**
   * 探测与中枢取证（add-observations-and-triage D6、D22）：账本打开后建好；停止时取消在途探测（被取消的不写）。
   */
  let probes: ProbeService | undefined
  let evidence: EvidenceService | undefined
  /** 配置核对（D8）：调度器建好后登记 `probe:` 与 `auto:`，之后 30 秒清扫里每次核对。 */
  let configSync: ConfigSync | undefined
  let stopping = false
  /** 自动化规则（add-observations-and-triage 第 4 节）：接口挂载时建好，收数据口、探测与定时共用。 */
  let automation: Automation | undefined
  /** 交付后自动审查的触发（D15）：账本打开后订阅结果单，判定延后执行；停止时取消，排上的不再执行。 */
  let review: ReviewTrigger | undefined
  /** 上次运行最后一条事件的时间：打开账本时就取，之后启动过程会写进新的事件。 */
  let lastRunAt: number | undefined
  /** 日报（add-observations-and-triage D16）：账本打开后建好，`report:daily` 与看日报的接口共用。 */
  let reports: DailyReports | undefined
  /** 换手或到期后旧领取被拒的计数（D11）：交付服务记、任务详情读，只在内存里。 */
  const rejections = createRejectionLog()
  const startedAt = clock.now()
  let scheduler: Scheduler | undefined
  /** supervisor 唤醒调度器（add-m1-supervisor 3.1–3.4）：hub.started 之后启动。 */
  let wakes: WakeScheduler | undefined
  let taskService: ReturnType<typeof createTaskService> | undefined
  let inbox: InboxService | undefined
  /** 收件箱操作的依赖：HTTP 路由与中枢内渠道共用同一个实现（actOnInbox）。 */
  let inboxActions: InboxActionDeps | undefined
  let policiesService: PolicyService | undefined
  let ledger: LedgerStore | undefined
  /** 采样数据文件（add-observations-and-triage D5）：监听之前打开并清除一次，停机时最后关。 */
  let observations: ObservationsStore | undefined
  const activeObservations = () => {
    if (!observations) throw new Error('采样数据文件尚未打开')
    return observations
  }
  /** 清除过期与超量的采样：按此刻合法的数据源文件取最多条数。 */
  const purgeObservations = async (startup = false) => {
    if (!observations) return
    const { entries } = await listSources(options.home)
    const r = observations.purge(
      entries.flatMap((e) =>
        e.ok
          ? [
              {
                id: e.source.id,
                workspace: e.source.workspace,
                origin: e.source.origin,
                max_samples: e.source.max_samples,
              },
            ]
          : [],
      ),
    )
    if (r.busy) {
      if (startup)
        throw new Error('采样数据文件正被占用，启动前清除未完成。请关闭其他写入程序后重试')
      logger.warn('采样数据文件正被占用，这次没有清除，下次清除时再试')
    } else if (!r.truncated) logger.warn('采样数据文件清除后没能截断预写日志，下次清除时再试')
  }
  let config: HubConfig | undefined
  let protocol: NodeProtocol | undefined
  /** supervisor 的提问、任务提案与决策回看（add-m1-supervisor 4.4–4.7）。 */
  let supervisorTools: SupervisorToolsDeps | undefined
  /** 卡住时由 supervisor 代用户回复（add-m1-supervisor 3.5、4.9）。 */
  let delegation: DelegationService | undefined
  let stopSupervisorTools: (() => void) | undefined
  let existingPr: ReturnType<typeof createExistingPrReactor> | undefined
  /** PR 自动订阅与采集（harness-neutral 8.1、8.3）：只对 github.watch 的 workspace 生效。 */
  let prSubscriptions: ReturnType<typeof createPrSubscriptionReactor> | undefined
  let prWatcher: PrWatcher | undefined
  let prPassthrough: ReturnType<typeof createPrPassthrough> | undefined
  // Web 页面（6.1）：会话只在内存中；Host 校验需要实际监听的端口，启动成功后才填入。
  const uiSessions = createUiSessions({ now: () => clock.now() })
  const activeLedgerFor = () => {
    if (!ledger) throw new Error('账本尚未打开')
    return ledger
  }
  // Telegram 绑定码（5.1）：只在内存中，HTTP 路由申请、插件兑换。
  const telegramLinks = createTelegramLinks({ now: () => clock.now() })
  let uiPort: number | undefined
  const leaseHolders = (taskId: string) => {
    const lease = ledger?.activeLease(taskId)
    return lease && Date.parse(lease.expires_at) > clock.now() ? [lease.node_id] : []
  }
  // 唤醒绑定 token（add-m1-supervisor D6）：领租约时签发，鉴权时按账本核对租约与唤醒。
  const wakeTokens = createWakeTokenAuthority({ ledger: () => ledger, now: () => clock.now() })
  const taskTokens = createTaskTokenAuthority({ ledger: () => ledger, now: () => clock.now() })
  // 试一次叫醒（D12）：与自动发送共用同一个发送器与占位；中枢停止后不再试发。测试可以注入替身。
  // 接口与网页角色页用同一个入口。
  const wakeTest: NonNullable<RunHubOptions['wakeTest']> =
    options.wakeTest ??
    (async (role) => (wake ? wake.sender.test(role) : { status: 'stopped' as const }))
  const started = await startHub({
    ...options,
    wakeTest,
    leaseHolders,
    wakeTokens,
    taskTokens,
    openLedger: async (stop) => {
      // startHub 在打开账本之前已校验过 hub.yaml，这里再读一次取租约参数。
      const loaded = await loadHubConfig(options.home)
      if (!loaded.ok) throw new Error(loaded.error.message)
      config = loaded.data
      const token = await ensureHubToken(options.home)
      if (token.ok) redactor.add('state/hub.token', token.data)
      await secrets.reload()
      stop.throwIfAborted()
      // 采样数据文件：开始接请求之前打开，并先清除一次（补上停机期间到期的）。
      observations = await openObservations(observationsPath(options.home), {
        now: () => clock.now(),
        logger,
      })
      await purgeObservations(true)
      stop.throwIfAborted()
      ledger = await openLedger(raindownPaths(options.home).ledgerDb, {
        now: () => clock.now(),
        redact: redactor.redact,
      })
      const lastEvent = ledger.latestEvent()
      if (lastEvent) lastRunAt = Date.parse(lastEvent.ts)
      return ledger
    },
    onLedgerOpen: async () => {
      if (!ledger || !config) return
      policiesService = createPolicyService({ home: options.home, ledger, clock, logger })
      reports = createDailyReports({
        ledger,
        clock,
        home: options.home,
        observations: () => observations ?? null,
        logger,
      })
      // 策略文件错误由 status 报告；后续判定继续失败关闭，定期检查会重试。
      const initialPolicies = await policiesService.load()
      if (!initialPolicies.ok) logger.warn('策略加载失败', initialPolicies.error)
      // 中枢停机期间节点无法续约：重启后给每个活动租约至少一个 TTL 的宽限，
      // 让仍在运行的节点有机会续上，而不是在第一次扫描时被误判为 node_lost（hub-daemon "崩溃后自动恢复"）。
      const graceUntil = new Date(clock.now() + config.lease_ttl_s * 1000).toISOString()
      for (const lease of ledger.activeLeases()) {
        if (lease.expires_at < graceUntil) ledger.renewLease(lease.lease_id, graceUntil)
      }
      // 叫醒：账本打开后立即订阅提交，接口开始接请求之前就位，不漏掉任何一张本人建的任务。
      const readPrincipal = options.wake?.principals
      wake = createWakeService({
        ledger,
        dataHome: options.home,
        now: () => clock.now(),
        secret: (path) => {
          const r = secrets.resolve(`secret://${path}`)
          return r.missing.length === 0 ? r.value : null
        },
        ...(options.wake?.home === undefined ? {} : { home: options.wake.home }),
        ...(options.wake?.env === undefined ? {} : { env: options.wake.env }),
        ...(options.wake?.httpTimeoutMs === undefined
          ? {}
          : { httpTimeoutMs: options.wake.httpTimeoutMs }),
        ...(options.wake?.commandTimeoutMs === undefined
          ? {}
          : { commandTimeoutMs: options.wake.commandTimeoutMs }),
        ...(options.wake?.killGraceMs === undefined
          ? {}
          : { killGraceMs: options.wake.killGraceMs }),
        ...(readPrincipal ? { principals: readPrincipal } : {}),
      })
      wake.start()
      probes = createProbeService({
        home: options.home,
        observations: () => observations ?? null,
        secret: (path) => {
          const r = secrets.resolve(`secret://${path}`)
          return r.missing.length === 0 ? r.value : null
        },
        now: () => clock.now(),
        logger,
        judge: () => automation?.judge ?? null,
        ...(options.probe?.transport ? { transport: options.probe.transport } : {}),
        ...(options.probe?.timeoutMs === undefined ? {} : { timeoutMs: options.probe.timeoutMs }),
      })
      // 取证：账本打开后立即订阅结果单，接口开始接请求之前就位。
      evidence = createEvidenceService({
        ledger,
        probes,
        logger,
        ...(options.probe?.defer ? { defer: options.probe.defer } : {}),
      })
      evidence.start()
      options.probe?.onReady?.({ probes, evidence })
      // 交付后自动审查：结果单入账后延后判定（自动化在接口挂载时建好，之前入账的结果单不会有）。
      review = createReviewTrigger({
        ledger,
        automation: () => automation ?? null,
        logger,
        ...(options.review?.defer ? { defer: options.review.defer } : {}),
      })
      review.start()
      options.review?.onReady?.({ trigger: review })
    },
    routes: (_ledger, { tokens }) => {
      if (!ledger || !config || !policiesService) return { mount: [] }
      const policy = policiesService
      // 知识库快照（add-reviewed-knowledge D15）：交付服务与自动化共用一份，按提交缓存。
      const brainSnapshots = knowledgeSnapshots(raindownPaths(options.home).brain)
      const knowledge = options.knowledge?.(brainSnapshots) ?? brainSnapshots
      // 角色管理（add-role-claims D2、D3、D16）：与登记表共用一条写入队列。
      const principals = createPrincipalService({
        home: options.home,
        tokens,
        ledger,
        // 最近的叫醒记录（只给本人，D12）：取自同一个发送器。
        recentWakes: (id) => wake?.sender.recent(id) ?? [],
        // 角色文件变了，定时规则立即核对（调度器还没建好时由启动时的那次核对补上）。
        onWritten: () => {
          configSync?.sync()
        },
      })
      // 自动化规则（第 4 节）：首次签发的事实取自角色服务，凭据取自登记表，写账本与开任务都在中枢。
      automation = createAutomation({
        stopping: () => stopping,
        home: options.home,
        ledger,
        evidence: (id) => principals.evidence(id),
        hasCredential: (id) => tokens.roleCredentials(id).some((c) => c.revoked_at === null),
        policyVersion: () => policy.version(),
        policyActions: () => policyActionsOf(policy.current()?.rules ?? []),
        knowledge,
        registeredSecrets: knownSecretRedactor(redactor.redact),
        now: () => clock.now(),
        logger,
      })
      // 数据源与采样（add-observations-and-triage 第 2 节）：读外部内容的证据取自角色服务（D11），
      // 还没签发过为 null（按角色文件判）。
      const readsExternal = (id: string) => principals.evidence(id)?.reads_external ?? null
      // 任务说明"观察"一节的采样（D12、D14）：每次现读数据源文件，查询权与数据查询同一条规则（P5–P7）。
      const samples = hubSampleAccess({
        home: options.home,
        store: activeObservations,
        readsExternal,
      })
      const tasks = createTaskService({
        ledger,
        policy,
        rejections,
        workspaceExists: workspaceCheckFromHome(options.home),
        workspaces: workspaceLookupFromHome(options.home),
        verifyPolicy: verifyPolicyFromHome(options.home, policy),
        roles: roleLookupFromHome(options.home),
        principals: readPrincipalFrom(options),
        samples,
        now: () => clock.now(),
      })
      // 交付服务（add-delivery-tasks D4–D8）：约定加载与结果单的登记值名单与账本写入用的相同。
      const delivery = createDeliveryService({
        stopping: () => stopping,
        ledger,
        home: options.home,
        policy,
        rejections,
        credentials: tokens,
        workspaceExists: workspaceCheckFromHome(options.home),
        registeredSecrets: knownSecretRedactor(redactor.redact),
        principals: readPrincipalFrom(options),
        knowledge,
        now: () => clock.now(),
      })
      delegation = createDelegationService({
        ledger,
        policy,
        clock,
        workspaces: workspaceLookupFromHome(options.home),
        roles: roleLookupFromHome(options.home),
        supervisorRole: async () => {
          const loaded = await loadRoles(options.home)
          return loaded.ok ? findSupervisorRole(loaded.data.roles) : loaded
        },
        logger,
        // 判定为不委托、委托被转交后，条目按原级别推送。
        onRelease: () => {
          void inbox?.pusher.tick()
        },
      })
      const tools: SupervisorToolsDeps = {
        ledger,
        tasks,
        delegation,
        policy,
        home: options.home,
        workspaces: workspaceLookupFromHome(options.home),
        roles: roleLookupFromHome(options.home),
        verifyPolicy: verifyPolicyFromHome(options.home, policy),
        levels: () => inbox?.config() ?? EMPTY_INBOX_CONFIG,
        supervisorActive: supervisorActiveFromHome(options.home),
        now: () => clock.now(),
      }
      supervisorTools = tools
      taskService = tasks
      protocol = createNodeProtocol({
        ledger,
        clock,
        leaseTtlS: config.lease_ttl_s,
        leaseWaitMaxS: config.lease_wait_max_s,
        issueWakeToken: (grant) => wakeTokens.issue(grant),
        issueTaskToken: (grant) => taskTokens.issue(grant),
        renewTaskToken: (grant) => taskTokens.ensure(grant),
        onResume: () => scheduler?.resume(),
        roleIsolation: roleIsolationFromHome(options.home, { now: () => clock.now() }),
        ...(options.logger ? { logger: options.logger } : {}),
      })
      // HTTP 路由、/ui 与中枢内渠道共用同一个收件箱操作实现（actOnInbox）。
      const inboxDeps: InboxActionDeps = {
        ledger,
        tasks,
        home: options.home,
        taskProposals: {
          accept: (item, o) => acceptTaskProposal(tools, item, o),
          reject: (item, o) => rejectTaskProposal(tools, item, o),
        },
        mergeRequests: {
          approve: (item, o) => approveMergeRequest(tools, item, o),
          reject: (item, o) => rejectMergeRequest(tools, item, o),
        },
      }
      inboxActions = inboxDeps
      const status = new Hono()
      status.get('/v1/hub/status', async (c) => {
        const policies = await policy.load()
        // 叫醒引用的密钥诊断只给本人（add-bot-access D17）：按 callerFrom 同时看认证种类和实际身份，
        // 只在本人分支里读角色文件、组装；其他调用方的响应与原来完全相同。
        const auth = c.get('auth')
        const self = auth !== undefined && callerFrom(auth, c.get('actor') ?? '').kind === 'user'
        const wakeSecrets = self ? secrets.wakeSecrets(await wakeSecretRefs(options.home)) : null
        // 角色文件与固定下来的值不一致（add-observations-and-triage D11）：也只给本人，供 doctor 报告文件与字段。
        const roleConflicts = self
          ? await fixedRoleConflicts(options.home, principals.evidence)
          : null
        const backup = ledger?.latestEvent(undefined, 'hub.backup_done')
        const scheduleErrors = scheduler?.errors() ?? []
        const data: HubStatusData = {
          version: options.version ?? VERSION,
          pid: process.pid,
          started_at: new Date(startedAt).toISOString(),
          runtime: options.runtime ?? currentRuntime(),
          uptime: Math.max(0, (clock.now() - startedAt) / 1000),
          ledger_seq: ledger?.seq() ?? 0,
          schedules: { loaded: scheduler?.loaded() ?? 0, errors: scheduleErrors },
          schedule_errors: scheduleErrors,
          last_backup:
            backup?.type === 'hub.backup_done'
              ? { path: backup.payload.path, at: backup.ts }
              : null,
          secrets: secrets.status(),
          ...(wakeSecrets ? { wake_secrets: wakeSecrets } : {}),
          ...(roleConflicts ? { role_conflicts: roleConflicts } : {}),
          policies: policies.ok
            ? {
                loaded: policies.data.rules.length,
                version: policies.data.version,
                errors: policies.data.errors,
                ...(policies.data.warnings.length ? { warnings: policies.data.warnings } : {}),
              }
            : {
                loaded: 0,
                errors: [
                  {
                    file: 'config/policies.yaml',
                    code: policies.error.code,
                    message: redactSecrets(policies.error.message),
                  },
                ],
              },
          channels: inbox?.channels.status() ?? [],
          pr_watch: prWatcher?.status() ?? {
            watched: 0,
            errors: [],
            identity: null,
            shared: [],
            warnings: [],
          },
        }
        return c.json({ ok: true as const, data })
      })
      // 试单（D13）：与删除角色排在同一条写入队列里，同一角色的新开、重跑与删除串行。
      const trials = createTrialService({
        home: options.home,
        tokens,
        ledger,
        principals: readPrincipalFrom(options),
        now: () => clock.now(),
        ...(wake ? { wakes: wake.sender } : {}),
      })
      const sources = createSourceService({
        home: options.home,
        tokens,
        store: activeObservations,
        readsExternal,
        now: () => clock.now(),
        // 官方写入后立即核对探测定时（D8）：调度器还没建好时由启动时的那次核对补上。
        onWritten: () => {
          configSync?.sync()
        },
      })
      // 新建项目（add-workspace-create）：接口与网页共用同一个写入口。
      const createProject = workspaceCreator({
        home: options.home,
        tokens,
        onWritten: () => {
          configSync?.sync()
        },
      })
      // 建议（add-observations-and-triage D13）：接口与网页建议页共用同一个服务。
      const suggestions = createSuggestionService({
        ledger,
        home: options.home,
        delivery,
        principals: readPrincipalFrom(options),
        registeredSecrets: knownSecretRedactor(redactor.redact),
        levels: () => inbox?.config() ?? EMPTY_INBOX_CONFIG,
        stopping: () => stopping,
      })
      const mount = [
        { path: '/', app: status },
        {
          path: '/',
          app: createDataRoutes({
            stopping: () => stopping,
            home: options.home,
            tokens,
            sources,
            store: activeObservations,
            readsExternal,
            now: () => clock.now(),
            judge: automation.judge,
          }),
        },
        { path: '/', app: createPrincipalRoutes(principals, trials) },
        { path: '/', app: createWorkspaceRoutes(createProject) },
        // 建议（add-observations-and-triage 第 6 节）：批准走同一个交付服务建任务。
        {
          path: '/',
          app: createSuggestionRoutes(suggestions),
        },
        { path: '/', app: createTaskRoutes({ ledger, tasks, logger }) },
        {
          path: '/',
          app: createDeliveryRoutes(delivery, ledger, {
            samples,
            ...(evidence ? { evidence } : {}),
          }),
        },
        ...(probes ? [{ path: '/', app: createProbeRoutes(probes) }] : []),
        ...(reports ? [{ path: '/', app: createReportRoutes(reports) }] : []),
        // 查看成效（add-decision-outcomes 第 6 节）：只给本人。
        {
          path: '/',
          app: createOutcomeRoutes(ledger, { names: () => sourceNamesOf(options.home) }),
        },
        {
          path: '/',
          app: createWorkerReportRoutes({ ledger, delivery, now: () => clock.now() }),
        },
        { path: '/', app: createInboxRoutes(inboxDeps) },
        {
          path: '/',
          app: createSupervisorRoutes({ scheduler: () => wakes, ledger, now: () => clock.now() }),
        },
        {
          path: '/',
          app: createBriefRoutes({
            ledger,
            home: options.home,
            // 调用方的唤醒只取自鉴权中间件按唤醒绑定 token 认定的结果（D6）；其他认证方式没有绑定，
            // supervisor 的写请求因此失败即拒绝。
            binding: wakeBinding,
          }),
        },
        { path: '/', app: createSupervisorToolRoutes(tools) },
        // 任务绑定的知识读取（add-worker-credential-isolation D3）：只接受派工令牌。
        { path: '/', app: createKbRoutes({ home: options.home, now: () => clock.now(), ledger }) },
        // 写外部调研（add-reviewed-knowledge 第 7 节）：本人与开了"写外部调研"的角色；写锁与批准知识差异同一把。
        {
          path: '/',
          app: createKbResearchRoutes({
            home: options.home,
            now: () => clock.now(),
            stopping: () => stopping,
          }),
        },
        { path: '/', app: createUiLoginCodeRoutes(uiSessions) },
        {
          path: '/',
          app: createTelegramRoutes({
            links: telegramLinks,
            unavailable: () => telegramUnavailable(inbox?.channels.status() ?? []),
            isBound: async () => {
              const loaded = await loadChannelsConfig(options.home)
              return loaded.ok && loaded.data.telegram?.chat_id !== undefined
            },
            unlink: () => unlinkTelegram(options.home, activeLedgerFor(), telegramLinks),
          }),
        },
        {
          path: '/',
          app: createUiApp({
            sessions: uiSessions,
            inbox: inboxDeps,
            port: () => uiPort,
            settle: async () => {
              await inbox?.idle()
            },
            now: () => clock.now(),
            // 看板与任务页（add-delivery-tasks 7B）：与接口共用同一个交付服务与登记值名单。
            delivery: {
              delivery,
              registeredSecrets: knownSecretRedactor(redactor.redact),
              rejections,
              // 再查一次（add-observations-and-triage D22）：与接口同一个取证服务。
              ...(evidence ? { evidence } : {}),
            },
            // 项目与数据源页（add-observations-and-triage 9A）：与接口同一个数据源服务、采样文件、探测服务，
            // 上传走收数据口同一段写入与判定。
            sources: {
              sources,
              createProject,
              store: activeObservations,
              stopping: () => stopping,
              prepareWrite: async () => {
                const judge = automation ? await automation.judge.prepare() : null
                return (source, samples) =>
                  writeSamples({ store: activeObservations }, judge, source, 'user', samples)
              },
              ...(probes
                ? { probe: (id: string) => (probes as ProbeService).probe(id, 'manual') }
                : {}),
              keyFile: (id) => tokens.credentialPath(id),
              // 日报页（第 8 节）：与 GET /v1/reports/daily 同一份日报。
              ...(reports ? { reports } : {}),
            },
            // 角色页（add-role-claims 10A）：与 /v1 的角色接口共用同一份角色服务与试单服务。
            // 网页的试一次叫醒与缺少密钥的提示（add-bot-access 第 6 节）：与接口同一个发送入口、同一个诊断。
            roles: {
              principals,
              trials,
              ledger,
              wakeTest,
              wakeSecrets: (refs) => secrets.wakeSecrets(refs),
            },
            // 建议页（add-observations-and-triage 第 9B 节）：与 /v1/suggestions 同一个建议服务。
            suggestions,
            // 知识页（add-reviewed-knowledge 8B）：停机时不写；规范"怎么检查"的选项与建任务用同一份策略。
            knowledge: {
              stopping: () => stopping,
              policyActions: () => policyActionsOf(policy.current()?.rules ?? []),
              reportTime: () => inboxCadence(inbox?.config() ?? EMPTY_INBOX_CONFIG).digest_time,
            },
            // 决策成效（add-decision-outcomes 第 7 节）：与日报同一个账本、知识库与数据源目录；钟点取日报的摘要时间。
            outcomes: {
              preview: createOutcomePreview({ home: options.home, ledger }),
              reportTime: () => inboxCadence(inbox?.config() ?? EMPTY_INBOX_CONFIG).digest_time,
              names: () => sourceNamesOf(options.home),
            },
          }),
        },
        {
          path: '/',
          app: createPolicyRoutes({
            home: options.home,
            ledger,
            policy,
            leaseHolders,
            now: () => clock.now(),
          }),
        },
        { path: '/', app: protocol.routes },
      ]
      // hub token revoke 与 role credential revoke 用同一段"撤销并分组"（add-role-claims D3）。
      return {
        mount,
        revokeToken: (id: string) => principals.revokeToken(id),
        // 认证与角色管理用同一个证据入口（add-observations-and-triage D11）。
        roleEvidence: (id: string) => principals.evidence(id),
      }
    },
    // 监听之后的启动步骤：每次等待之后看一眼是否收到了停止信号，收到就停在那里，由 startHub 收尾。
    onListening: async (port, stop) => {
      if (!ledger || !policiesService) throw new Error('账本尚未打开')
      uiPort = port
      const baseline = await policiesService.load()
      stop.throwIfAborted()
      const marker = ledger.append(
        {
          type: 'hub.started',
          payload: {
            version: options.version ?? VERSION,
            pid: process.pid,
            runtime: options.runtime ?? currentRuntime(),
            port,
            ...(baseline.ok
              ? {
                  policy_version: baseline.data.version,
                  policy_rules: baseline.data.rules.map(policyRuleHash),
                }
              : {}),
          },
        },
        { actor: 'hub' },
      )
      if (!marker.ok) return marker
      policiesService.start()
      // 启动完成后立即检查一次角色领取是否到期（补上停机期间到期的），之后每 30 秒一次。
      // 同一次清扫里接着检查没人来领（add-bot-access D13）。
      stopClaimExpiry = startClaimExpiry({
        ledger,
        clock,
        logger,
        ...(options.wake?.pickupOverdue ? { pickupOverdue: options.wake.pickupOverdue } : {}),
        configSync: () => configSync?.sync(),
      })
      scheduler = await createScheduler({
        ledger,
        clock,
        home: options.home,
        ...(lastRunAt === undefined ? {} : { lastRunAt }),
        ...(options.logger ? { logger: options.logger } : {}),
      })
      stop.throwIfAborted()
      // 采样每小时清除一次（D5）；启动时已在监听之前清过。
      const dataRules = scheduler.setInternalRules('data:', [
        { id: 'data:purge', cron: '7 * * * *', onFire: () => purgeObservations() },
      ])
      if (!dataRules.ok) logger.warn('采样定时清除没有登记上', dataRules.error)
      // 配置核对（D8）：启动时登记一次 `probe:`，之后在 30 秒清扫里核对，变了才重新登记。
      const groups = [...(probes ? [probes.rules] : []), ...(automation ? [automation.rules] : [])]
      if (groups.length > 0) {
        configSync = createConfigSync({ scheduler, groups, logger })
        configSync.sync()
        // 上次停机前没来得及关的隔日条目，启动时补关一次。
        automation?.closeDayOver()
      }
      const activeLedger = ledger
      // 代回复先于唤醒调度器与收件箱启动：判定中的卡住要先挡住推送，调度器的 onReplyUnavailable 要能转交。
      delegation?.start()
      if (taskService) {
        const activeDelegation = delegation
        wakes = createWakeScheduler({
          ledger,
          tasks: taskService,
          clock,
          logger,
          workspaces: workspaceLookupFromHome(options.home),
          // 每次调度只读一次 config/workspaces/（状态与加载结果一并给出）。
          workspaceConfig: workspaceConfigFromHome(options.home),
          listWorkspaces: async () => {
            const loaded = await loadWorkspaces(options.home)
            return loaded.ok ? loaded.data.workspaces : []
          },
          supervisorRole: async () => {
            const loaded = await loadRoles(options.home)
            return loaded.ok ? findSupervisorRole(loaded.data.roles) : loaded
          },
          ...(activeDelegation
            ? { onReplyUnavailable: (info) => activeDelegation.onReplyUnavailable(info) }
            : {}),
        })
        wakes.start()
      }
      const channels =
        options.inbox?.channels ??
        (await defaultChannels({
          home: options.home,
          logger,
          links: telegramLinks,
          overrides: options.inbox?.telegram ?? {},
          deps: {
            ledger: activeLedger,
            wake: () => {
              void inbox?.channels.wake(TELEGRAM_CHANNEL_ID)
            },
            status: () =>
              buildStatusSnapshot({
                ledger: activeLedger,
                now: clock.now(),
                startedAt,
                version: options.version ?? VERSION,
                channels: inbox?.channels.status() ?? [],
              }),
            // /ask：写 user.instruction（user 身份、via telegram）并调度唤醒（3.4）。
            ask: async (workspace, text) =>
              wakes
                ? wakes.instruct(workspace, text, 'telegram')
                : fail('retryable', 'hub_busy', '中枢尚未就绪，请稍后重试'),
          },
        }))
      stop.throwIfAborted()
      // 收件箱（add-m1-inbox 3.1）：hub.started 之后补处理停机期间的事件，再开始监听。
      inbox = await startInbox({
        ledger,
        home: options.home,
        clock,
        logger,
        scheduler,
        ...(reports ? { reports } : {}),
        resolve: (value) => secrets.resolve(value),
        channels,
        ...(delegation ? { held: delegation.held } : {}),
        // 渠道在中枢进程内运行，不经过 HTTP 鉴权，直接以 user 身份执行并记录 via（design D9）。
        act: async (id, action, text, via) => {
          if (!inboxActions) return fail('retryable', 'hub_starting', '中枢尚未就绪')
          const input = inboxActRequest.safeParse({ action, ...(text ? { text } : {}), via })
          if (!input.success) return fail('usage', 'invalid_arguments', '条目操作参数不合法')
          return actOnInbox(inboxActions, id, input.data, 'user')
        },
        ...(options.inbox?.backoff ? { backoff: options.inbox.backoff } : {}),
        ...(options.inbox?.watch !== undefined ? { watch: options.inbox.watch } : {}),
      })
      stop.throwIfAborted()
      if (supervisorTools) {
        const tools = await startSupervisorTools(supervisorTools, { scheduler, logger })
        stopSupervisorTools = tools.stop
      }
      stop.throwIfAborted()
      existingPr = createExistingPrReactor({
        ledger,
        clock,
        roles: roleLookupFromHome(options.home),
        workspaces: workspaceLookupFromHome(options.home),
        logger,
        ...(options.existingPrQuery ? { query: options.existingPrQuery } : {}),
      })
      existingPr.start()
      prSubscriptions = createPrSubscriptionReactor({
        ledger,
        workspaces: workspaceLookupFromHome(options.home),
        logger,
      })
      prSubscriptions.start(clock.now())
      // 直通先于采集启动：pr-watcher 写下的事件都能被分发（harness-neutral 8.4–8.6）。
      prPassthrough = createPrPassthrough({
        ledger,
        workspaces: workspaceLookupFromHome(options.home),
        roles: roleLookupFromHome(options.home),
        supervisorActive: supervisorActiveFromHome(options.home),
        logger,
        now: () => clock.now(),
      })
      prPassthrough.start()
      prWatcher = createPrWatcher({
        ledger,
        workspaces: workspaceLookupFromHome(options.home),
        gh: options.prWatch?.gh ?? createGhApi(),
        ...(options.prWatch?.origin ? { origin: options.prWatch.origin } : {}),
        ...(options.prWatch?.tickMs !== undefined ? { tickMs: options.prWatch.tickMs } : {}),
        clock,
        logger,
      })
      prWatcher.start()
      protocol?.start()
      if (options.secrets?.watch !== false) stopWatch = secrets.watch()
      return ok(null)
    },
    onStop: async () => {
      stopping = true
      // 叫醒最先停（D11）：停订阅、丢弃待发、取消在途地址请求、整组结束在途命令，之后才停其余部分、关账本。
      const stoppingWake = wake?.stop()
      // 探测与取证：停订阅、取消在途请求（被取消的那次不写结果，D6、D22）。
      evidence?.stop()
      probes?.stop()
      // 审查：停订阅，排上了还没执行的判定不再执行（不补扫）。
      review?.stop()
      await stoppingWake
      await policiesService?.stop()
      await existingPr?.stop()
      await prWatcher?.stop()
      await prPassthrough?.stop()
      await prSubscriptions?.stop()
      stopSupervisorTools?.()
      wakes?.stop()
      delegation?.stop()
      await inbox?.stop()
      await reports?.drain()
      scheduler?.stop()
      stopClaimExpiry?.()
      protocol?.stop()
      stopWatch?.()
      observations?.close()
      observations = undefined
      secrets.close()
      // 账本写入端的 redact 仍直接持有名单；这里只撤下 core 正则之前的全局名单。
      unregister()
    },
    onBackupDone: (info) => {
      options.onBackupDone?.(info)
      ledger?.append(
        {
          type: 'hub.backup_done',
          payload: {
            path: info.path,
            size_bytes: info.size_bytes,
            duration_ms: info.duration_ms,
            removed: info.removed,
          },
        },
        { actor: 'hub' },
      )
    },
  })
  if (!started.ok) {
    secrets.close()
    unregister()
  }
  return started
}

/** 读角色文件：测试注入的实现优先，否则现读 `config/principals/<标识>.yaml`。 */
const readPrincipalFrom = (o: RunHubOptions) =>
  o.wake?.principals ?? ((id: string) => loadPrincipal(o.home, id))

/** `raindown telegram unlink`：删掉 channels.yaml 中的绑定并提交，插件立即停止接受原 chat，记 `channel.unlinked`。 */
async function unlinkTelegram(
  home: string,
  ledger: LedgerStore,
  links: TelegramLinks,
): Promise<Result<{ unlinked: boolean }>> {
  const loaded = await loadChannelsConfig(home)
  if (!loaded.ok) return loaded
  const chat = loaded.data.telegram?.chat_id
  if (chat === undefined) {
    links.onUnlinked?.()
    return ok({ unlinked: false })
  }
  const saved = await saveTelegramBinding(home, null)
  if (!saved.ok) return saved
  links.onUnlinked?.()
  const r = ledger.append(
    {
      type: 'channel.unlinked',
      payload: {
        channel: TELEGRAM_CHANNEL_ID,
        chat: chatDigest(TELEGRAM_CHANNEL_ID, chat),
        via: 'cli',
      },
    },
    { actor: 'user' },
  )
  if (!r.ok) return r
  return ok({ unlinked: true })
}

/** 绑定码路由用：Telegram 渠道不能接收绑定码时的原因。 */
function telegramUnavailable(
  statuses: readonly {
    id: string
    state: string
    missing_secrets: string[]
    last_error: string | null
  }[],
): string | null {
  const s = statuses.find((c) => c.id === TELEGRAM_CHANNEL_ID)
  if (!s) return 'Telegram 渠道未启用（config/channels.yaml 中 telegram.enabled 为 false）'
  if (s.state === 'stopped') return '中枢正在停止'
  if (s.state !== 'disabled') return null
  if (s.missing_secrets.length > 0) {
    return `Telegram 渠道未启动：缺少 ${s.missing_secrets.map((p) => `secret://${p}`).join('、')}，先运行 raindown secrets set telegram/bot-token`
  }
  return s.last_error ?? 'Telegram 渠道未启动'
}

/**
 * 默认的推送渠道：按 `config/channels.yaml` 注册 Telegram（add-m1-inbox 5.1）。
 * - 文件不存在或没有 telegram 段时也注册（token 引用默认为 `secret://telegram/bot-token`）：
 *   没有设置 token 时渠道为 disabled，`raindown hub status` 报告缺少的密钥路径；
 * - `telegram.enabled: false` 时不注册；
 * - 配置写错时注册一个创建即失败的渠道，状态中报告错误，中枢其他功能照常。
 */
async function defaultChannels(o: {
  home: string
  logger: TelegramDeps['logger']
  links: TelegramLinks
  overrides: Partial<TelegramDeps>
  deps: Pick<TelegramDeps, 'ledger' | 'wake' | 'status' | 'ask'>
}): Promise<ChannelSpec[]> {
  const loaded = await loadChannelsConfig(o.home)
  if (!loaded.ok) {
    o.logger?.warn('config/channels.yaml 无法加载，Telegram 渠道不启动', loaded.error.message)
    const message = loaded.error.message
    return [
      {
        id: TELEGRAM_CHANNEL_ID,
        create: () => {
          throw new Error(message)
        },
      },
    ]
  }
  const config: TelegramChannelConfig =
    loaded.data.telegram ?? telegramChannelConfigSchema.parse({})
  if (!config.enabled) return []
  const deps: TelegramDeps = {
    links: o.links,
    ...(o.logger ? { logger: o.logger } : {}),
    redact: redactSecrets,
    statePath: raindownPaths(o.home).telegramState,
    loadConfig: () => loadChannelsConfig(o.home),
    saveBinding: (binding) => saveTelegramBinding(o.home, binding),
    capture: async (text) => {
      const r = await appendCapture(o.home, { text, source: 'telegram' }, { actor: 'user' })
      return r.ok ? ok({ file: r.data.file }) : r
    },
    ...o.deps,
    ...o.overrides,
  }
  return [telegramChannelSpec(config, deps) as ChannelSpec]
}

/**
 * 角色文件里与第一次签发起固定下来的值不一致的字段（add-observations-and-triage D11）：与签发、认证用同一个
 * 证据入口。坏文件由 doctor 自己逐个报告，这里只看合法的文件。
 */
async function fixedRoleConflicts(
  home: string,
  evidence: (id: string) => { kind: PrincipalKind; reads_external: boolean } | null,
): Promise<NonNullable<HubStatusData['role_conflicts']>> {
  const { entries } = await listPrincipals(home)
  return entries.flatMap((e) => {
    if (!e.ok) return []
    const fixed = evidence(e.id)
    if (fixed === null) return []
    const file = `config/principals/${e.file}`
    return [
      ...(fixed.kind === e.principal.kind ? [] : [{ role: e.id, file, field: 'kind' as const }]),
      ...(fixed.reads_external === e.principal.reads_external
        ? []
        : [{ role: e.id, file, field: 'reads_external' as const }]),
    ]
  })
}

/**
 * 此刻合法角色文件里叫醒方式的鉴权引用（add-bot-access D17）：只看 `wake.authorization`，
 * 命令参数里像引用的文字不算。每次查询现读，不依赖配置目录的监听（角色文件在子目录里）。
 */
async function wakeSecretRefs(home: string): Promise<{ role: string; path: string }[]> {
  const { entries } = await listPrincipals(home)
  return entries.flatMap((e) => {
    const wake = e.ok ? e.principal.wake : undefined
    if (!e.ok || wake === undefined || !('url' in wake) || wake.authorization === undefined) {
      return []
    }
    const path = wakeSecretPath(wake.authorization)
    return path === null ? [] : [{ role: e.id, path }]
  })
}
