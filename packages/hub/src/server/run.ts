import { join } from 'node:path'
import {
  appendCapture,
  type BotArchive,
  chatDigest,
  createBotArchive,
  EMPTY_INBOX_CONFIG,
  entryProjectsOf,
  fail,
  type HubStatusData,
  inboxActRequest,
  inboxCadence,
  isStoredWakeSecret,
  type KnowledgeSnapshots,
  kbReaderOfRole,
  knowledgeSnapshots,
  listPrincipals,
  listSources,
  loadChannelsConfig,
  loadInboxConfig,
  loadPrincipal,
  loadPrincipalSync,
  ok,
  onMeaningProblem,
  type PrincipalKind,
  type Result,
  raindownPaths,
  readableEntryIds,
  readProgress,
  readRecords,
  redactSecrets,
  registerKnownSecrets,
  type SecretsOptions,
  saveTelegramBinding,
  type TelegramChannelConfig,
  telegramChannelConfigSchema,
  VERSION,
  wakeSecretNotLoaded,
  wakeSecretRefs,
} from '@raindown/core'
import { Hono } from 'hono'
import { type Automation, createAutomation } from '../automation/index.ts'
import { createReviewTrigger, type ReviewTrigger } from '../automation/review.ts'
import { createAnswersCheck } from '../bot-archive/answers.ts'
import { createBotRoutes } from '../bot-archive/routes.ts'
import { createBotArchiveService } from '../bot-archive/service.ts'
import { createProgressRoutes } from '../bot-progress/routes.ts'
import {
  type BotProgressDeps,
  createBotProgressService,
  type HubBotProgress,
  progressSources,
} from '../bot-progress/service.ts'
import { buildStatusSnapshot } from '../channels/telegram/commands.ts'
import { createTelegramLinks, type TelegramLinks } from '../channels/telegram/link.ts'
import {
  TELEGRAM_CHANNEL_ID,
  type TelegramDeps,
  telegramChannelSpec,
} from '../channels/telegram/plugin.ts'
import { createTelegramRoutes } from '../channels/telegram/routes.ts'
import type { ChannelSpec } from '../channels/types.ts'
import { createEntryService } from '../chat/entry.ts'
import { chatHooks, createChatService } from '../chat/service.ts'
import {
  type CimdOptions,
  type ConnectBackend,
  createCimd,
  createConnect,
} from '../connect/index.ts'
import { type ObservationsStore, observationsPath, openObservations } from '../data/observations.ts'
import { createDataRoutes, writeSamples } from '../data/routes.ts'
import { createSourceService, hubSampleAccess } from '../data/sources.ts'
import {
  type ApprovalUpkeep,
  createApprovalService,
  createApprovalUpkeep,
} from '../delivery/approval.ts'
import { createEvidenceService, type EvidenceService } from '../delivery/evidence.ts'
import { startClaimExpiry } from '../delivery/expiry.ts'
import { type DeliveryHooks, joinDeliveryHooks, lateRefuse } from '../delivery/hooks.ts'
import { createNoteService, talkHooks } from '../delivery/notes.ts'
import { createDeliveryRoutes } from '../delivery/routes.ts'
import { createDeliveryService, createRejectionLog } from '../delivery/service.ts'
import { createEntryView } from '../flows/entry-view.ts'
import { createFlowSchedule, type FlowSchedule } from '../flows/schedule.ts'
import { createFlowRuntime, type FlowRuntime } from '../flows/service.ts'
import {
  actOnInbox,
  bindInboxLevels,
  createInboxRoutes,
  type InboxActionDeps,
  type InboxService,
  startInbox,
} from '../inbox/index.ts'
import { createKbRoutes } from '../kb/index.ts'
import { createKbResearchRoutes } from '../kb/research.ts'
import { catalogueReaderFromHome } from '../ledger/catalogue-brief.ts'
import { createTaskRoutes } from '../ledger/routes.ts'
import { knownSecretRedactor } from '../ledger/scrub.ts'
import { type LedgerStore, openLedger } from '../ledger/store.ts'
import {
  createTaskService,
  type PlatformSignOffReader,
  principalNowFrom,
  workspaceCheckFromHome,
} from '../ledger/tasks.ts'
import { sourceNamesOf } from '../outcomes/present.ts'
import { createOutcomePreview } from '../outcomes/preview.ts'
import { createOutcomeRoutes } from '../outcomes/routes.ts'
import {
  createPlatformSignOffService,
  enabledFor,
  type HubPlatformSignOff,
} from '../platform-signoff/service.ts'
import { callerFrom } from '../principals/caller.ts'
import { createPrincipalRoutes } from '../principals/routes.ts'
import { createPrincipalService } from '../principals/service.ts'
import { createTrialService } from '../principals/trial.ts'
import { createProbeRoutes } from '../probe/routes.ts'
import { createProbeService, type ProbeService } from '../probe/service.ts'
import { createDailyReports, type DailyReports } from '../reports/daily.ts'
import { createReportRoutes } from '../reports/routes.ts'
import { createScheduler, type Scheduler } from '../scheduler/index.ts'
import { startSleepWatch } from '../scheduler/sleep.ts'
import { type ConfigSync, createConfigSync } from '../scheduling/config-sync.ts'
import { redactingLogger } from '../secrets/logger.ts'
import { SecretRedactor } from '../secrets/redactor.ts'
import { collectSecretRefs, createHubSecrets, type HubSecretsOptions } from '../secrets/service.ts'
import { currentRuntime } from '../serve.ts'
import { createSuggestionRoutes } from '../suggestions/routes.ts'
import { createSuggestionService, type SuggestionService } from '../suggestions/service.ts'
import { createUiApp, createUiLoginCodeRoutes } from '../ui/app.tsx'
import { loadUiAssets } from '../ui/assets.ts'
import { createUiSessions, uiSessionsPath } from '../ui/sessions.ts'
import { createWakeService, type WakeService } from '../wake/service.ts'
import { createWorkerReportRoutes } from '../worker-report/routes.ts'
import { createWorkspaceRoutes, workspaceCreator } from '../workspaces/index.ts'
import { systemClock } from './clock.ts'
import { consoleLogger } from './maintenance.ts'
import { type RunningHub, type StartHubOptions, startHub } from './start.ts'
import { ensureHubToken } from './token.ts'

export interface RunHubOptions
  extends Omit<
    StartHubOptions,
    'ledger' | 'openLedger' | 'onLedgerOpen' | 'onListening' | 'routes' | 'onStop'
  > {
  /** 网页构建结果的目录（测试用）。 */
  uiDist?: string
  /** 密钥解析的注入点（测试用）；默认用 sops 解密 `config/secrets.sops.yaml`。 */
  secrets?: Pick<HubSecretsOptions, 'load' | 'debounceMs' | 'onChange'> & {
    /** 是否监听 config/ 的变化，默认 true。 */
    watch?: boolean
    /** 网页上填的通知地址和密钥存进去时用的私钥与 sops（测试用）；读取另由 `load` 给。 */
    store?: SecretsOptions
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
  > & {
    pickupOverdue?: Parameters<typeof startClaimExpiry>[0]['pickupOverdue']
    /** 拿到中枢里的通知服务（测试等它手上的事做完）。 */
    onReady?: (s: WakeService) => void
  }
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
  /** bot 存档的注入点（测试用，add-bot-archive）：替换 core 的存档实现。生产不传。 */
  botArchive?: BotArchive
  /** 平台进度的注入点（测试用，add-platform-progress）：替换登记与读取。生产不传。 */
  botProgress?: Partial<Pick<BotProgressDeps, 'sources' | 'read'>> & {
    /** 建好之后交给测试，用来等一轮读完。 */
    onReady?: (s: { progress: HubBotProgress; signOff: HubPlatformSignOff }) => void
  }
  /**
   * 登录接入的注入点（测试用，add-bot-connect）：取客户端文档时替换域名解析和发请求的那一步；
   * 拿到登录后端，替使用者生成地址、点批准。生产不传。
   */
  connect?: Partial<Pick<CimdOptions, 'resolve' | 'request'>> & {
    onReady?: (backend: ConnectBackend) => void
  }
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
 * 生产用的中枢组合：取得锁后打开 `state/ledger-v2.db`，挂载任务路由，
 * 启动睡眠检测与定时调度，把每日备份写成 `hub.backup_done`，启动成功后写入 `hub.started`，
 * 然后启动收件箱（反应器、提案目录监听、推送节奏与渠道管理器）。
 * 注入的 clock 同时用于账本的事件时间戳，保证领取到期时间与清扫用同一个时钟。
 */
export async function runHub(input: RunHubOptions): Promise<Result<RunningHub>> {
  // 没有网页的样式和脚本就不启动，此时还没动任何数据。
  const assets = loadUiAssets(input.uiDist)
  if (!assets.ok) return assets
  const clock = input.clock ?? systemClock
  // 脱敏名单在任何事件写入之前就绪：取得锁后、打开账本时先解析一次密钥。
  // 名单注册进 core 的 redactSecrets，使正则兜底之前先替换已知值（名单优先）。
  const redactor = new SecretRedactor()
  const unregister = registerKnownSecrets(redactor.redact)
  const logger = redactingLogger(input.logger ?? consoleLogger, redactSecrets)
  const options: RunHubOptions = { ...input, logger }
  // 小模型第一次检索时才加载，失败只会发生一次。
  onMeaningProblem((p) => logger.warn(`检索现在只按词找：${p.reason}。${p.hint}`))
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
      // 通知缺密钥、没发出去的话，补上以后接着发（add-conversation D14）。
      wake?.refreshSlots()
    },
  })
  /** 密钥库里这个位置现在的值；没有就是 null。 */
  const secretValue = (path: string) => {
    const r = secrets.resolve(`secret://${path}`)
    return r.missing.length === 0 ? r.value : null
  }
  /** bot 存档（add-bot-archive D5）：定时、接口、网页与日报共用这一个。 */
  const botTrials = new AbortController()
  const bots = createBotArchiveService({
    abortTrials: () => botTrials.abort(),
    archive:
      options.botArchive ??
      createBotArchive({
        home: options.home,
        now: () => new Date(clock.now()),
        progress: { signal: botTrials.signal },
      }),
    logger,
  })
  /** 平台进度（add-platform-progress D2、D3）：定时、接口、网页与日报共用这一个；账本打开后建好。 */
  let progress: HubBotProgress | undefined
  /** 平台签收（add-platform-signoff D5）：每轮平台进度读完之后接着读本人的答复。 */
  let signOff: HubPlatformSignOff | undefined
  let stopWatch: (() => void) | undefined
  /** 角色领取的到期清扫（add-role-claims D10）：hub.started 之后立即扫一次，之后每 30 秒。 */
  let stopClaimExpiry: (() => Promise<void>) | undefined
  let closeMissedApprovals: ApprovalUpkeep | undefined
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
  /** 做法页自己开始（add-playbook-flows F5）：调度器建好后登记，之后 30 秒清扫里核对。 */
  let schedule: FlowSchedule | undefined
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
  let inbox: InboxService | undefined
  let suggestions: SuggestionService | undefined
  /** 现在设的每天算日报的时间（`config/inbox.yaml` 的 `digest.time`）。 */
  const digestTime = () => inboxCadence(inbox?.config() ?? EMPTY_INBOX_CONFIG).digest_time
  /** 收件箱操作的依赖：HTTP 路由与中枢内渠道共用同一个实现（actOnInbox）。 */
  let inboxActions: InboxActionDeps | undefined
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
  /** 睡眠检测：醒来后让定时规则补发错过的那一次。 */
  let stopSleepWatch: (() => void) | undefined
  // Web 页面（6.1）：会话在打开账本时从状态文件读回；Host 校验需要实际监听的端口，启动成功后才填入。
  const uiSessions = createUiSessions({
    path: uiSessionsPath(options.home),
    now: () => clock.now(),
    logger,
  })
  const activeLedgerFor = () => {
    if (!ledger) throw new Error('账本尚未打开')
    return ledger
  }
  // Telegram 绑定码（5.1）：只在内存中，HTTP 路由申请、插件兑换。
  const telegramLinks = createTelegramLinks({ now: () => clock.now() })
  let uiPort: number | undefined
  let connect: ConnectBackend | undefined
  /** 工作流（add-flows）和知识库快照，账本打开后建好。 */
  let wired: { flows: FlowRuntime; knowledge: KnowledgeSnapshots } | undefined
  const activeFlows = () => {
    if (!wired) throw new Error('工作流尚未接上')
    return wired
  }
  // 对话和工作流的接入点（add-task-sharing-rules D8）：领取、上报、重试、说明和通知用同一份。对话要等接口挂载时才建好，之前先用工作流的。
  let hooks: DeliveryHooks | undefined
  const refuse = lateRefuse(() => hooks)
  // 试一次叫醒（D12）：与自动发送共用同一个发送器与占位；中枢停止后不再试发。测试可以注入替身。
  // 接口与网页角色页用同一个入口。
  const wakeTest: NonNullable<RunHubOptions['wakeTest']> =
    options.wakeTest ??
    (async (role) => (wake ? wake.sender.test(role) : { status: 'stopped' as const }))
  const started = await startHub({
    ...options,
    wakeTest,
    openLedger: async (stop) => {
      const token = await ensureHubToken(options.home)
      if (token.ok) redactor.add('state/hub.token', token.data)
      await secrets.reload()
      await uiSessions.load()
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
      // 接请求之前就按本人的设置分级：收件箱要等监听之后才启动，上报可能先到（之后由 startInbox 接着热加载）。
      const levels = await loadInboxConfig(options.home)
      if (levels.ok) bindInboxLevels(ledger, () => levels.data)
      const lastEvent = ledger.latestEvent()
      if (lastEvent) lastRunAt = Date.parse(lastEvent.ts)
      return ledger
    },
    onLedgerOpen: async () => {
      if (!ledger) return
      // 知识库快照（add-reviewed-knowledge D15）：交付服务、工作流与自动化共用一份，按提交缓存。
      const brainSnapshots = knowledgeSnapshots(raindownPaths(options.home).brain)
      const knowledge = options.knowledge?.(brainSnapshots) ?? brainSnapshots
      const flows = createFlowRuntime({
        ledger,
        home: options.home,
        knowledge,
        now: () => clock.now(),
        logger,
      })
      reports = createDailyReports({
        ledger,
        flows: flows.service,
        every: flows,
        clock,
        home: options.home,
        observations: () => observations ?? null,
        bots,
        // 平台进度在账本打开后才建好；日报都在那之后算。
        progress: {
          alerts: async (range) => (await progress?.alerts(range)) ?? [],
          view: async () =>
            (await progress?.view()) ?? { bots: [], registrations_unreadable: false },
        },
        registeredSecrets: knownSecretRedactor(redactor.redact),
        held: (itemId) => suggestions?.held(itemId) === true,
        logger,
      })
      hooks = flows.hooks
      wired = { flows, knowledge }
      // 叫醒：账本打开后立即订阅提交，接口开始接请求之前就位，不漏掉任何一张本人建的任务。
      const readPrincipal = options.wake?.principals
      wake = createWakeService({
        ledger,
        refuse,
        flows,
        dataHome: options.home,
        now: () => clock.now(),
        setTimeout: (callback, ms) => clock.setTimeout(callback, ms),
        logger,
        secret: secretValue,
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
      options.wake?.onReady?.(wake)
      probes = createProbeService({
        home: options.home,
        observations: () => observations ?? null,
        secret: secretValue,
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
    routes: (_ledger, { tokens, logins, config }) => {
      if (!ledger) return { mount: [] }
      const store = ledger
      const { flows, knowledge } = activeFlows()
      progress = createBotProgressService({
        sources: options.botProgress?.sources ?? (() => progressSources(options.home)),
        read: options.botProgress?.read ?? readProgress,
        statePath: join(raindownPaths(options.home).state, 'bot-progress.json'),
        afterRound: () => void signOff?.readAll(),
        linkable: (id) => {
          const contract = store.getTask(id)?.contract
          return contract !== undefined && !('trial' in contract && contract.trial !== undefined)
        },
        now: () => clock.now(),
        logger,
      })
      // 角色管理（add-role-claims D2、D3、D16）：与登记表共用一条写入队列。
      const approvals = createApprovalUpkeep({ tokens, ledger, logger })
      closeMissedApprovals = approvals
      // 对话和总入口（add-conversation）：总入口的设置写在项目文件里，对话、交付、角色三处问的是同一个。
      const registeredSecrets = knownSecretRedactor(redactor.redact)
      const chatNow = () => clock.now()
      const entry = createEntryService({
        ledger,
        home: options.home,
        credentials: tokens,
        registeredSecrets,
        now: chatNow,
        refuse,
        knowledge,
      })
      const chat = createChatService({
        ledger,
        home: options.home,
        credentials: tokens,
        registeredSecrets,
        now: chatNow,
        entry,
        refuse,
        wake: { notified: (role, seq) => wake?.notified(role, seq) ?? null },
        knowledge,
      })
      const joined = joinDeliveryHooks(
        chatHooks(chat),
        flows.hooks,
        talkHooks(ledger, approvals.missed),
      )
      hooks = joined
      const roleService = createPrincipalService({
        home: options.home,
        tokens,
        ledger,
        entryOf: (id) => entryProjectsOf(options.home, id),
        // 最近的叫醒记录（只给本人，D12）：取自同一个发送器。
        recentWakes: (id) => wake?.sender.recent(id) ?? [],
        // 角色文件变了，定时规则立即核对（调度器还没建好时由启动时的那次核对补上）。
        onWritten: () => {
          configSync?.sync()
          // 调高上限也算名额从满变成有空（add-bot-connect D16）。
          wake?.refreshSlots()
        },
        onRemoved: (id) => logins.roleRemoved(id),
      })
      // 角色文件里新写了密钥引用：先重新加载密钥库再保存（add-bot-connect D15），刚存的新值马上能用，不等文件监听。
      // 系统这次代存的（在代存前缀下、角色原来没用着）还要确认真的读得出来，读不出就不保存；手填的引用允许先写后存。
      const loadSecretsFor = async (id: string, req: object) => {
        const refs = collectSecretRefs(req)
        if (refs.size === 0) return null
        await secrets.reload()
        const stored = [...refs].filter(isStoredWakeSecret)
        if (stored.length === 0) return null
        const before = await loadPrincipal(options.home, id)
        const used = collectSecretRefs(before.ok ? before.data.wake : undefined)
        const fresh = stored.filter((path) => !used.has(path)).map((path) => `secret://${path}`)
        return secrets.resolve(fresh).missing.length > 0 ? wakeSecretNotLoaded() : null
      }
      const principals: typeof roleService = {
        ...roleService,
        add: async (req) => (await loadSecretsFor(req.id, req)) ?? roleService.add(req),
        edit: async (id, req) => (await loadSecretsFor(id, req)) ?? roleService.edit(id, req),
      }
      // 自动化规则（第 4 节）：首次签发的事实取自角色服务，凭据取自登记表，写账本与开任务都在中枢。
      automation = createAutomation({
        stopping: () => stopping,
        home: options.home,
        ledger,
        evidence: (id) => principals.evidence(id),
        hasCredential: (id) => tokens.roleCredentials(id).some((c) => c.revoked_at === null),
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
      // 平台签收到哪一步了（add-platform-signoff D5）：任务详情接口与网页读同一个。
      const signOffStatus: PlatformSignOffReader = (id) => signOff?.status(id) ?? null
      // 任务说明"知识目录"一节：读任务与领取用同一个。
      const catalogue = catalogueReaderFromHome(options.home)
      const tasks = createTaskService({
        ledger,
        home: options.home,
        hooks: joined,
        readDoc: flows.readDoc,
        rejections,
        principals: readPrincipalFrom(options),
        principalNow: principalNowFrom(options.home),
        samples,
        catalogue,
        readableEntries: (p, ids) => readableEntryIds(options.home, ids, kbReaderOfRole(p)),
        signOffStatus,
      })
      // 交付服务（add-delivery-tasks D4–D8）：约定加载与结果单的登记值名单与账本写入用的相同。
      const delivery = createDeliveryService({
        stopping: () => stopping,
        ledger,
        home: options.home,
        hooks: joined,
        entry,
        approvalUrl: (task, approval) =>
          `http://127.0.0.1:${uiPort}/ui/tasks/${encodeURIComponent(task)}#${approval}`,
        rejections,
        credentials: tokens,
        workspaceExists: workspaceCheckFromHome(options.home),
        registeredSecrets: knownSecretRedactor(redactor.redact),
        principals: readPrincipalFrom(options),
        knowledge,
        platformSignOff: (q) => enabledFor(options.home, q),
        approvals,
        runs: flows,
        now: () => clock.now(),
      })
      const checkAnswers = createAnswersCheck({
        home: options.home,
        ledger: store,
        delivery,
        track: bots.track,
        signal: botTrials.signal,
        now: () => clock.now(),
        logger,
      })
      signOff = createPlatformSignOffService({
        home: options.home,
        delivery,
        held: progress.held,
        read: readRecords,
        statePath: join(raindownPaths(options.home).state, 'platform-signoff.json'),
        now: () => clock.now(),
        logger,
      })
      options.botProgress?.onReady?.({ progress, signOff })
      // HTTP 路由、/ui 与中枢内渠道共用同一个收件箱操作实现（actOnInbox）。
      const inboxDeps: InboxActionDeps = {
        ledger,
        tasks,
        home: options.home,
      }
      inboxActions = inboxDeps
      const status = new Hono()
      status.get('/v1/hub/status', async (c) => {
        // 叫醒引用的密钥诊断只给本人（add-bot-access D17）：按 callerFrom 同时看认证种类和实际身份，
        // 只在本人分支里读角色文件、组装；其他调用方的响应与原来完全相同。
        const auth = c.get('auth')
        const self = auth !== undefined && callerFrom(auth, c.get('actor') ?? '').kind === 'user'
        const wakeSecrets = self
          ? secrets.wakeSecrets(await roleWakeSecretRefs(options.home))
          : null
        // 角色文件与固定下来的值不一致（add-observations-and-triage D11）：也只给本人，供 doctor 报告文件与字段。
        const roleConflicts = self
          ? await fixedRoleConflicts(options.home, principals.evidence)
          : null
        const backup = ledger?.latestEvent(undefined, 'hub.backup_done')
        const data: HubStatusData = {
          version: options.version ?? VERSION,
          pid: process.pid,
          started_at: new Date(startedAt).toISOString(),
          runtime: options.runtime ?? currentRuntime(),
          uptime: Math.max(0, (clock.now() - startedAt) / 1000),
          ledger_seq: ledger?.seq() ?? 0,
          last_backup:
            backup?.type === 'hub.backup_done'
              ? { path: backup.payload.path, at: backup.ts }
              : null,
          secrets: secrets.status(),
          ...(wakeSecrets ? { wake_secrets: wakeSecrets } : {}),
          ...(roleConflicts ? { role_conflicts: roleConflicts } : {}),
          channels: inbox?.channels.status() ?? [],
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
      // 登录接入（add-bot-connect）：登录接口、专用地址和网页共用这一份。
      const backend = createConnect({
        home: options.home,
        logins,
        tokens,
        cimd: createCimd({ now: () => clock.now(), ...options.connect }),
        principals,
        startTrial: trials.startBound,
        latestTrial: (credentialId) => store.credentialLatestTrialRun(credentialId),
        onRoleWritten: () => {
          configSync?.sync()
        },
        port: () => uiPort,
        logger,
      })
      connect = backend
      options.connect?.onReady?.(backend)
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
      suggestions = createSuggestionService({
        ledger,
        home: options.home,
        delivery,
        principals: readPrincipalFrom(options),
        registeredSecrets: knownSecretRedactor(redactor.redact),
        stopping: () => stopping,
        now: () => new Date(clock.now()),
        onReleased: () => {
          void inbox?.pusher.tick()
        },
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
        { path: '/', app: createBotRoutes(bots, checkAnswers) },
        { path: '/', app: createProgressRoutes(progress) },
        // 建议（add-observations-and-triage 第 6 节）：批准走同一个交付服务建任务。
        {
          path: '/',
          app: createSuggestionRoutes(suggestions),
        },
        {
          path: '/',
          app: createTaskRoutes({
            ...{ ledger, tasks, chat, logger },
            runs: createEntryView({
              ...{ ledger, flows, tasks: delivery, entry, knowledge },
              home: options.home,
              now: () => clock.now(),
            }),
            now: () => clock.now(),
          }),
        },
        {
          path: '/',
          app: createDeliveryRoutes(delivery, ledger, {
            home: options.home,
            samples,
            catalogue,
            briefExtra: joined.briefExtra,
            chat,
            ...(evidence ? { evidence } : {}),
          }),
        },
        ...(probes ? [{ path: '/', app: createProbeRoutes(probes) }] : []),
        ...(reports ? [{ path: '/', app: createReportRoutes(reports, digestTime) }] : []),
        // 查看成效（add-decision-outcomes 第 6 节）：只给本人。
        {
          path: '/',
          app: createOutcomeRoutes(ledger, { names: () => sourceNamesOf(options.home) }),
        },
        {
          path: '/',
          app: createWorkerReportRoutes({ ledger, delivery, chat }),
        },
        { path: '/', app: createInboxRoutes(inboxDeps) },
        // 角色的知识读取（add-role-claims D6）：只接受角色凭据。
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
            logger,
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
              signOffStatus,
            },
            // 对话、总入口（add-conversation D15）；点头和补话（D11、D13）只有网页上点的算。
            chats: {
              chat,
              entry,
              approvals: createApprovalService({
                ledger,
                principals: readPrincipalFrom(options),
                upkeep: approvals,
                now: chatNow,
              }),
              notes: createNoteService({ ledger, now: chatNow }),
              backupDays: () => config.backup_keep,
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
              secret: secretValue,
              ...(options.secrets?.store ? { secretsOptions: options.secrets.store } : {}),
            },
            connect: backend.service,
            // bot 的存档（add-bot-archive 2.1）：角色页下方一节与详情页，与 /v1/bots 同一个服务。
            bots,
            // 看板与任务页（add-platform-progress D6）：与 /v1 的平台进度接口同一个服务。
            progress,
            flows: {
              flows: flows.service,
              everyState: (workspace, page) => schedule?.everyState(workspace, page) ?? null,
              everySync: async () => schedule?.sync(),
            },
            // 建议页（add-observations-and-triage 第 9B 节）：与 /v1/suggestions 同一个建议服务。
            suggestions,
            // 知识页（add-reviewed-knowledge 8B）：停机时不写。
            knowledge: {
              stopping: () => stopping,
              reportTime: digestTime,
            },
            // 决策成效（add-decision-outcomes 第 7 节）：与日报同一个账本、知识库与数据源目录；钟点取日报的摘要时间。
            outcomes: {
              preview: createOutcomePreview({ home: options.home, ledger }),
              reportTime: digestTime,
              names: () => sourceNamesOf(options.home),
            },
          }),
        },
      ]
      // hub token revoke 与 role credential revoke 用同一段"撤销并分组"（add-role-claims D3）。
      return {
        mount,
        revokeToken: (id: string) => principals.revokeToken(id),
        // 认证与角色管理用同一个证据入口（add-observations-and-triage D11）。
        roleEvidence: (id: string) => principals.evidence(id),
        connect: backend,
      }
    },
    // 监听之后的启动步骤：每次等待之后看一眼是否收到了停止信号，收到就停在那里，由 startHub 收尾。
    onListening: async (port, stop) => {
      if (!ledger) throw new Error('账本尚未打开')
      uiPort = port
      // 让一轮事件循环：开始监听前后收到的停止信号先处理，没走完启动的不留下启动记录。
      await new Promise<void>((resolve) => setImmediate(resolve))
      stop.throwIfAborted()
      const marker = ledger.append(
        {
          type: 'hub.started',
          payload: {
            version: options.version ?? VERSION,
            pid: process.pid,
            runtime: options.runtime ?? currentRuntime(),
            port,
          },
        },
        { actor: 'hub' },
      )
      if (!marker.ok) return marker
      // 启动完成后立即检查一次角色领取是否到期（补上停机期间到期的），之后每 30 秒一次。
      // 同一次清扫里接着检查没人来领、没来取（add-bot-access D13、add-bot-connect D16）。
      stopClaimExpiry = startClaimExpiry({
        ledger,
        clock,
        logger,
        ...(options.wake?.pickupOverdue ? { pickupOverdue: options.wake.pickupOverdue } : {}),
        slots: wake,
        configSync: () => {
          configSync?.sync()
          void schedule?.sync()
        },
        // 推进之后，停着的提醒照此刻改过来：设置坏了又修好，账本里没有新事件（add-flows D11）。
        flows: async () => {
          await activeFlows().flows.sweep()
          inbox?.reactor.syncFlows()
        },
        ...(closeMissedApprovals ? { approvals: closeMissedApprovals } : {}),
        chat: {
          ledger,
          nameOf: (id) => {
            const role = loadPrincipalSync(options.home, id)
            return role.ok ? role.data.name : id
          },
        },
      })
      // 到期和没来取扫过之后，再给每个角色看一遍：停机期间没叫成的在这里补上（add-bot-connect D16）。
      wake?.review()
      scheduler = createScheduler({
        ledger,
        clock,
        ...(lastRunAt === undefined ? {} : { lastRunAt }),
        ...(options.logger ? { logger: options.logger } : {}),
      })
      stop.throwIfAborted()
      // 采样每小时清除一次（D5）；启动时已在监听之前清过。
      const dataRules = scheduler.setInternalRules('data:', [
        { id: 'data:purge', cron: '7 * * * *', onFire: () => purgeObservations() },
      ])
      if (!dataRules.ok) logger.warn('采样定时清除没有登记上', dataRules.error)
      // 登录接入（add-bot-connect D7）：停在半路的、太久没用的登录，启动后收拾一次，之后每小时一次。
      const login = connect
      if (login) {
        await login.sweep()
        stop.throwIfAborted()
        const rules = scheduler.setInternalRules('connect:', [
          { id: 'connect:sweep', cron: '23 * * * *', onFire: () => login.sweep() },
        ])
        if (!rules.ok) logger.warn('登录接入的定时清理没有登记上', rules.error)
      }
      // bot 存档（add-bot-archive D5）：每 15 分钟一轮，启动后补一轮；补的这一轮不等它做完。
      const botRules = scheduler.setInternalRules('bots:', bots.rules)
      if (!botRules.ok) logger.warn('bot 存档的定时核对没有登记上', botRules.error)
      void bots.syncAll()
      // 平台进度（add-platform-progress D3）：每分钟一轮，启动后立即读一轮；同样不等它做完。
      if (progress) {
        const rules = scheduler.setInternalRules('progress:', progress.rules)
        if (!rules.ok) logger.warn('平台进度的定时读取没有登记上', rules.error)
        void progress.readAll()
      }
      // 配置核对（D8）：启动时登记一次 `probe:`，之后在 30 秒清扫里核对，变了才重新登记。
      const groups = [...(probes ? [probes.rules] : []), ...(automation ? [automation.rules] : [])]
      if (groups.length > 0) {
        configSync = createConfigSync({ scheduler, groups, logger })
        configSync.sync()
        // 上次停机前没来得及关的隔日条目，启动时补关一次。
        automation?.closeDayOver()
      }
      const { flows, knowledge } = activeFlows()
      schedule = createFlowSchedule({
        ...{ ledger, runtime: flows, scheduler, knowledge, home: options.home },
        ...{ startedAt, lastRunAt, logger },
        now: () => clock.now(),
      })
      await schedule.sync()
      stop.throwIfAborted()
      const activeLedger = ledger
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
          },
        }))
      stop.throwIfAborted()
      // 自动写入（add-knowledge-evolution D6）：停机前已经写进知识库的先补记，再开放推送；补不上的继续压着。
      const settledAuto = await suggestions?.settle()
      if (settledAuto && !settledAuto.ok) {
        logger.warn('停机前自动生效的知识修改没有补记上', settledAuto.error)
      }
      stop.throwIfAborted()
      // 收件箱（add-m1-inbox 3.1）：hub.started 之后补处理停机期间的事件，再开始监听。
      inbox = await startInbox({
        ledger,
        flows: activeFlows().flows,
        home: options.home,
        clock,
        logger,
        scheduler,
        ...(reports ? { reports } : {}),
        held: (itemId) => suggestions?.held(itemId) === true,
        resolve: (value) => secrets.resolve(value),
        channels,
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
      const activeScheduler = scheduler
      stopSleepWatch = startSleepWatch({
        ledger,
        clock,
        logger,
        onResume: () => activeScheduler.resume(),
      })
      if (options.secrets?.watch !== false) stopWatch = secrets.watch()
      return ok(null)
    },
    onStop: async () => {
      stopping = true
      // 叫醒最先停（D11）：停订阅、丢弃待发、取消在途地址请求、整组结束在途命令，之后才停其余部分、关账本。
      const stoppingWake = wake?.stop()
      // 到期清扫：不再开新的一轮，在途的工作流推进等它写完。
      const stoppingExpiry = stopClaimExpiry?.()
      const stoppingSchedule = schedule?.stop()
      // bot 存档：不再开始新的核对、登记改动和取出；已经开始的等它做完，不留下写了一半的文件。
      const stoppingBots = bots.stop()
      // 平台进度、平台签收：中止在途的命令，等它们结束。
      const stoppingProgress = progress?.stop()
      const stoppingSignOff = signOff?.stop()
      // 探测与取证：停订阅、取消在途请求（被取消的那次不写结果，D6、D22）。
      evidence?.stop()
      probes?.stop()
      // 审查：停订阅，排上了还没执行的判定不再执行（不补扫）。
      review?.stop()
      await stoppingWake
      await stoppingExpiry
      await stoppingSchedule
      await stoppingBots
      await stoppingProgress
      await stoppingSignOff
      await inbox?.stop()
      await reports?.drain()
      scheduler?.stop()
      stopSleepWatch?.()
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
  deps: Pick<TelegramDeps, 'ledger' | 'wake' | 'status'>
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
 * 此刻合法角色文件里叫醒方式引用的密钥（add-bot-access D17、add-secret-wake-url）：看 `wake.url` 与
 * `wake.authorization`，命令参数里像引用的文字不算。每次查询现读，不依赖配置目录的监听（角色文件在子目录里）。
 */
async function roleWakeSecretRefs(home: string): Promise<{ role: string; path: string }[]> {
  const { entries } = await listPrincipals(home)
  return entries.flatMap((e) =>
    e.ok ? wakeSecretRefs(e.principal.wake).map(({ path }) => ({ role: e.id, path })) : [],
  )
}
