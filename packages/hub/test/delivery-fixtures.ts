import { expect } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  HubClient,
  type KnowledgeSnapshots,
  kbReaderOfRole,
  knowledgeSnapshots,
  loadPrincipal,
  raindownPaths,
  readableEntryIds,
  type TaskView,
} from '@raindown/core'
import { initTempHome } from '../../core/test/helpers.ts'
import type { ChatServiceDeps } from '../src/chat/context.ts'
import { createEntryService } from '../src/chat/entry.ts'
import { chatHooks, createChatService } from '../src/chat/service.ts'
import type { EntryService } from '../src/chat/types.ts'
import { observationsPath, openObservations } from '../src/data/observations.ts'
import { createEvidenceService, type EvidenceServiceOptions } from '../src/delivery/evidence.ts'
import { type DeliveryHooks, joinDeliveryHooks } from '../src/delivery/hooks.ts'
import { createDeliveryRoutes } from '../src/delivery/routes.ts'
import {
  createDeliveryService,
  createRejectionLog,
  type DeliveryServiceOptions,
} from '../src/delivery/service.ts'
import {
  createHubApp,
  createInboxReactor,
  createInboxRoutes,
  createTaskRoutes,
  createTaskService,
  type HubTokenStore,
  type LedgerStore,
  openLedger,
  openTokenStore,
  type TaskServiceOptions,
  workspaceCheckFromHome,
} from '../src/index.ts'
import { createKbRoutes } from '../src/kb/index.ts'
import { catalogueReaderFromHome } from '../src/ledger/catalogue-brief.ts'
import type { SampleAccess } from '../src/ledger/observation-brief.ts'
import { knownSecretRedactor } from '../src/ledger/scrub.ts'
import { principalNowFrom } from '../src/ledger/tasks.ts'
import { createProbeRoutes } from '../src/probe/routes.ts'
import { createProbeService, type ProbeServiceOptions } from '../src/probe/service.ts'
import { createDailyReports } from '../src/reports/daily.ts'
import { createReportRoutes } from '../src/reports/routes.ts'
import { SecretRedactor } from '../src/secrets/redactor.ts'
import { createSuggestionRoutes } from '../src/suggestions/routes.ts'
import { createSuggestionService, type SuggestionServiceDeps } from '../src/suggestions/service.ts'
import { createWorkerReportRoutes } from '../src/worker-report/routes.ts'
import { saveEntry } from './chat-fake.ts'
import { must, stepClock, testApprovalUrl } from './ledger-helpers.ts'
import {
  boundRecord,
  roleRecord,
  roleSecret,
  writePrincipal,
  writeRegistry,
} from './roles-fixtures.ts'
import { testToken } from './server-fixtures.ts'

/**
 * 交付任务测试的环境（add-delivery-tasks 第 4 节）：数据目录经 `raindown init` 同一个初始化函数建立
 * （自带默认约定 `general`），账本、交付服务、任务服务、收件箱路由与上报路由都挂在真实的中枢应用上，
 * 认证用 user token；冒用身份用 `X-Raindown-Actor`。
 */

/** 初始化时定义的两个项目。 */
export const WS = 'ws/product-app'
export const OTHER_WS = 'ws/website-saas'

/** 已登记的测试密钥值：不匹配任何常见密钥样式，运行时拼出来。 */
export const REGISTERED = ['qzv', 'mopl', 'wurt', 'xane'].join('-')

/** 测试按路径读取响应 JSON 的各层字段。 */
// biome-ignore lint/suspicious/noExplicitAny: 响应体的形状随接口而变，测试里逐层读取并断言
export type ResponseJson = Record<string, any>

export type Env = Awaited<ReturnType<typeof deliveryEnv>>

export async function deliveryEnv(
  opts: {
    reactor?: boolean
    service?: Partial<DeliveryServiceOptions>
    /** 交付服务和总入口取到知识库之后、接着往下做之前。 */
    afterKnowledge?: () => Promise<void>
    /** 账本、交付服务与任务服务共用的时钟；缺省每次读前进一秒。截止时间测试注入步长为 0 的时钟。 */
    clock?: ReturnType<typeof stepClock>
    /** 写入 ROLES 里的角色文件与凭据登记（add-role-claims 第 5 节），角色凭据经 `roleCall` 调用。 */
    roles?: boolean
    /** 认证读角色文件之后、返回之前调用（测试在这一刻完成管理操作）。 */
    afterPrincipalRead?: (id: string) => Promise<void>
    /** 交付路由读账本时换一层（测试让任务说明生成失败）。 */
    routesLedger?: (store: LedgerStore) => LedgerStore
    /**
     * 探测与中枢取证（add-observations-and-triage 第 3 节）：给出时打开数据目录里的采样文件，
     * 建探测与取证服务，挂上"再探一次"和"再查一次"两个接口。
     */
    probe?: Pick<ProbeServiceOptions, 'transport' | 'timeoutMs'> &
      Pick<EvidenceServiceOptions, 'defer'>
    /** ROLES 之外再加的角色（同样写文件与登记，凭据编号不要和 ROLES 重复）。 */
    boundToken?: number
    extraRoles?: Record<string, RoleFixture>
    /** 任务说明"观察"一节读采样的入口（任务服务与领取共用）。 */
    samples?: SampleAccess
    /** 平台签收到哪一步了（add-platform-signoff D5）：任务详情接口与网页共用。 */
    signOffStatus?: TaskServiceOptions['signOffStatus']
    /** 对话和工作流的接入点：交付服务、任务服务和交付路由用同一份。 */
    hooks?: DeliveryHooks
    /** 对话有角色凭据就一直装着（add-conversation 第 3 节）；这里换掉其中几样。 */
    chat?: Partial<ChatServiceDeps>
    /** 真的总入口外面包一层。总入口一直装着：角色建单归它管（add-conversation D10），用 `setEntry` 指定谁当。 */
    entry?: (entry: EntryService) => EntryService
    /** 交付服务、任务服务和交付路由读的账本换一层（测试补上任务来源）。 */
    servicesLedger?: (store: LedgerStore) => LedgerStore
    /** 建议服务的额外依赖（知识差异的中断替身、时钟等）。 */
    suggestionDeps?: Partial<SuggestionServiceDeps>
  } = {},
) {
  const roles: Record<string, RoleFixture> = { ...ROLES, ...opts.extraRoles }
  const home = await initTempHome('raindown-delivery-')
  const dir = mkdtempSync(join(tmpdir(), 'raindown-delivery-ledger-'))
  const ledgerPath = join(dir, 'ledger.db')
  const redactor = new SecretRedactor()
  redactor.add('test/registered', REGISTERED)
  const clock = opts.clock ?? stepClock()
  const store: LedgerStore = await openLedger(ledgerPath, { now: clock, redact: redactor.redact })
  let tokenStore: HubTokenStore | undefined
  if (opts.roles) {
    for (const [id, r] of Object.entries(roles)) writePrincipal(home, id, r.file)
    writeRegistry(home, [
      ...Object.entries(roles).flatMap(([id, r]) =>
        r.creds.map((n) =>
          roleRecord(n, id, r.file.kind, {
            reads_external: (r.file as { reads_external?: boolean }).reads_external === true,
            trial_first: r.trial_first?.includes(n) === true,
          }),
        ),
      ),
      ...(opts.boundToken ? [boundRecord(opts.boundToken, 'codex')] : []),
    ])
    // 和账本同一个钟：撤凭据和申请点头的先后要比得出来。
    tokenStore = must(await openTokenStore(home, { now: clock.peek }))
  }
  /** 换手、到期后旧领取被拒的计数：交付服务记，任务详情读。 */
  const rejections = createRejectionLog()
  const registeredSecrets = knownSecretRedactor(redactor.redact)
  const services = opts.servicesLedger?.(store) ?? store
  const real = knowledgeSnapshots(raindownPaths(home).brain)
  const { afterKnowledge } = opts
  const knowledge: KnowledgeSnapshots =
    afterKnowledge === undefined
      ? real
      : {
          ...real,
          take: async () => {
            const snap = await real.take()
            await afterKnowledge()
            return snap
          },
        }
  const made = createEntryService({
    ledger: store,
    home,
    // 没有角色的夹具也没有凭据登记。
    credentials: tokenStore ?? { roleCredentials: () => [] },
    registeredSecrets,
    now: clock.peek,
    refuse: opts.hooks?.refuse ?? null,
    knowledge,
  })
  const entry = opts.entry?.(made) ?? made
  const chat = tokenStore
    ? createChatService({
        ledger: store,
        home,
        credentials: tokenStore,
        registeredSecrets,
        now: clock,
        entry,
        refuse: opts.hooks?.refuse ?? null,
        wake: null,
        ...opts.chat,
      })
    : null
  const parts = [...(chat ? [chatHooks(chat)] : []), ...(opts.hooks ? [opts.hooks] : [])]
  const joined = parts.length === 0 ? undefined : joinDeliveryHooks(...parts)
  const hooks = joined === undefined ? {} : { hooks: joined }
  const tasks = createTaskService({
    ledger: services,
    home,
    ...hooks,
    principals: (id: string) => loadPrincipal(home, id),
    principalNow: principalNowFrom(home),
    ...(opts.samples ? { samples: opts.samples } : {}),
    catalogue: catalogueReaderFromHome(home),
    readableEntries: (p, ids) => readableEntryIds(home, ids, kbReaderOfRole(p)),
    rejections,
    ...(opts.signOffStatus ? { signOffStatus: opts.signOffStatus } : {}),
  })
  const delivery = createDeliveryService({
    ledger: services,
    ...hooks,
    home,
    workspaceExists: workspaceCheckFromHome(home),
    registeredSecrets,
    now: clock,
    rejections,
    ...(tokenStore ? { credentials: tokenStore } : {}),
    entry,
    approvalUrl: testApprovalUrl,
    knowledge,
    ...opts.service,
  })
  const observations = opts.probe ? await openObservations(observationsPath(home)) : undefined
  const probes =
    opts.probe && observations
      ? createProbeService({
          home,
          observations: () => observations,
          secret: () => undefined,
          ...(opts.probe.transport ? { transport: opts.probe.transport } : {}),
          ...(opts.probe.timeoutMs === undefined ? {} : { timeoutMs: opts.probe.timeoutMs }),
        })
      : undefined
  const evidence = probes
    ? createEvidenceService({
        ledger: store,
        probes,
        ...(opts.probe?.defer ? { defer: opts.probe.defer } : {}),
      })
    : undefined
  evidence?.start()
  const reactor = opts.reactor ? createInboxReactor({ ledger: store }) : undefined
  reactor?.start()
  /** 收件箱操作的依赖（路由、网页与渠道入口共用）。 */
  const inboxDeps = { ledger: store, home, tasks }
  /** 日报（add-observations-and-triage 第 8 节）：测试直接 `reports.fire(计划时刻)`。 */
  const reports = createDailyReports({
    registeredSecrets,
    ledger: store,
    clock: { now: clock },
    home,
    observations: () => observations ?? null,
  })
  const suggestions = createSuggestionService({
    ledger: store,
    home,
    delivery,
    principals: (id: string) => loadPrincipal(home, id),
    registeredSecrets,
    ...opts.suggestionDeps,
  })
  const app = createHubApp({
    token: testToken,
    ledger: store,
    now: clock.peek,
    ...(tokenStore
      ? {
          tokens: tokenStore,
          principals: async (id: string) => {
            const loaded = await loadPrincipal(home, id)
            await opts.afterPrincipalRead?.(id)
            return loaded
          },
        }
      : {}),
    mount: [
      {
        path: '/',
        app: createTaskRoutes({ runs: null, ledger: store, tasks, chat, now: clock.peek }),
      },
      {
        path: '/',
        app: createDeliveryRoutes(delivery, opts.routesLedger?.(store) ?? services, {
          home,
          ...(joined === undefined ? {} : { briefExtra: joined.briefExtra }),
          chat,
          ...(evidence ? { evidence } : {}),
          ...(opts.samples ? { samples: opts.samples } : {}),
          catalogue: catalogueReaderFromHome(home),
        }),
      },
      ...(probes ? [{ path: '/', app: createProbeRoutes(probes) }] : []),
      {
        path: '/',
        app: createWorkerReportRoutes({ ledger: store, delivery, chat }),
      },
      { path: '/', app: createInboxRoutes(inboxDeps) },
      { path: '/', app: createReportRoutes(reports, () => '08:30') },
      { path: '/', app: createKbRoutes({ home, ledger: store, now: clock.peek }) },
      // 建议（add-observations-and-triage 第 6 节）：批准走同一个交付服务；网页建议页用同一个服务。
      { path: '/', app: createSuggestionRoutes(suggestions) },
    ],
  })
  const client = (actor = 'user') =>
    new HubClient({ home, actor, token: testToken, fetch: async (req) => app.fetch(req) })

  /** 直接发 HTTP 请求；返回状态码与解析后的响应体。 */
  async function call(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; body: ResponseJson }> {
    const res = await app.request(path, {
      method,
      headers: {
        Authorization: `Bearer ${testToken}`,
        'Content-Type': 'application/json',
        ...headers,
      },
      ...(body === undefined
        ? {}
        : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    })
    return { status: res.status, body: (await res.json()) as ResponseJson }
  }
  /** 用第 n 份角色凭据发请求（不声明身份，由凭据认出角色）。 */
  async function roleCall(
    n: number,
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: ResponseJson; text: string }> {
    const res = await app.request(path, {
      method,
      headers: { Authorization: `Bearer ${roleSecret(n)}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await res.text()
    return { status: res.status, body: JSON.parse(text) as ResponseJson, text }
  }
  /**
   * 请求体由测试控制什么时候发完的角色请求：`opened` 在路由第一次读请求体时完成，`release()` 之后才交出
   * 请求体；`reads()` 是路由读请求体的次数（读之前就被拒的请求为 0）。
   */
  function slowRoleCall(n: number, path: string, body: unknown) {
    let reads = 0
    let opened!: () => void
    const openedP = new Promise<void>((r) => {
      opened = r
    })
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    let sent = false
    const stream = new ReadableStream<Uint8Array>(
      {
        async pull(ctrl) {
          reads++
          if (sent) return ctrl.close()
          opened()
          await gate
          sent = true
          ctrl.enqueue(new TextEncoder().encode(JSON.stringify(body)))
        },
      },
      { highWaterMark: 0 },
    )
    const response = (async () => {
      const res = await app.request(path, {
        method: 'POST',
        headers: { Authorization: `Bearer ${roleSecret(n)}`, 'Content-Type': 'application/json' },
        body: stream,
        duplex: 'half',
      } as RequestInit)
      const text = await res.text()
      return { status: res.status, body: JSON.parse(text) as ResponseJson, text }
    })()
    return { opened: openedP, release, response, reads: () => reads }
  }
  /** 以第 n 份角色凭据构造的客户端（身份按凭据所属角色声明）。 */
  const roleClient = (n: number) => {
    const id =
      Object.entries(roles).find(([, r]) => (r.creds as readonly number[]).includes(n))?.[0] ?? ''
    return new HubClient({
      home,
      actor: `role:${id}`,
      token: roleSecret(n),
      fetch: async (req) => app.fetch(req),
    })
  }
  const as = (actor: string) => ({ 'X-Raindown-Actor': actor })
  const post = (path: string, body?: unknown, actor?: string) =>
    call('POST', path, body ?? {}, actor ? as(actor) : {})

  /**
   * 建一张任务，缺省要使用者亲自看（交了停在等验收，签收与退回的用例都靠它）；
   * 查过就完成的用例写 `owner_sign_off: false`。
   */
  async function create(over: Record<string, unknown> = {}): Promise<TaskView> {
    const r = await post('/v1/delivery-tasks', {
      goal: '整理上周的反馈',
      workspace: WS,
      owner_sign_off: true,
      ...over,
    })
    if (!r.body.ok) throw new Error(JSON.stringify(r.body))
    return r.body.data.task
  }
  async function claim(id: string): Promise<string> {
    const r = await post(`/v1/tasks/${id}/claim`)
    if (!r.body.ok) throw new Error(JSON.stringify(r.body))
    return r.body.data.claim.claim_id
  }
  const report = (id: string, body: Record<string, unknown>, actor?: string) =>
    post(`/v1/tasks/${id}/report`, body, actor)
  const submit = (id: string, claimId: string, extra: Record<string, unknown> = {}) =>
    report(id, {
      claim_id: claimId,
      status: 'ready',
      summary: '整理好了',
      fields: { output: '见共享文档第三节' },
      ...extra,
    })
  async function submitted(id: string, claimId: string, extra: Record<string, unknown> = {}) {
    const r = await submit(id, claimId, extra)
    if (!r.body.ok) throw new Error(JSON.stringify(r.body))
    return r.body.data.submission.submission_id as string
  }
  /** 建、领、交一份齐全的结果单：任务停在 verifying。 */
  async function verifying(
    over: Record<string, unknown> = {},
    extra: Record<string, unknown> = {},
  ) {
    const task = await create(over)
    const claimId = await claim(task.id)
    const submissionId = await submitted(task.id, claimId, extra)
    return { task, claimId, submissionId }
  }
  const show = async (id: string) => {
    const r = await call('GET', `/v1/tasks/${id}`)
    if (!r.body.ok) throw new Error(JSON.stringify(r.body))
    return r.body.data
  }
  const events = (id: string) => store.taskEvents(id)
  const types = (id: string) => store.taskEvents(id).map((e) => e.type)

  /** 使用者把这个角色设成项目的总入口：角色里只有它能建任务（add-conversation D10）。 */
  const setEntry = (role: string, workspace = WS) =>
    saveEntry(entry, workspace, { role, can_send_to: null, playbook: null, paused: false })

  const cleanup = () => {
    evidence?.stop()
    probes?.stop()
    observations?.close()
    reactor?.stop()
    const closed = tokenStore?.close()
    try {
      store.close()
    } catch {
      // 已关闭
    }
    const remove = () => {
      rmSync(dir, { recursive: true, force: true })
      rmSync(dirname(home), { recursive: true, force: true })
    }
    remove()
    // 凭据关的时候还会写一次文件，会把删掉的目录又建出来；写完再删一遍。
    return Promise.resolve(closed).then(remove)
  }
  return {
    home,
    dir,
    ledgerPath,
    store,
    redactor,
    registeredSecrets,
    tasks,
    delivery,
    chat,
    entry,
    setEntry,
    reactor,
    inboxDeps,
    reports,
    suggestions,
    app,
    clock,
    client,
    roleClient,
    roleCall,
    slowRoleCall,
    tokens: tokenStore,
    rejections,
    observations,
    probes,
    evidence,
    call,
    post,
    as,
    create,
    claim,
    report,
    submit,
    submitted,
    verifying,
    show,
    events,
    types,
    cleanup,
    must,
  }
}

/** 夹具里的一个角色：角色文件与它的凭据编号。 */
export interface RoleFixture {
  file: { kind: 'human' | 'automated'; [k: string]: unknown }
  creds: readonly number[]
  /** 其中填请求头接入签的几份：做通试一试之前只给试单。 */
  trial_first?: readonly number[]
}

/** 24 个字符的角色标识（标识的最大长度），键的边界用例用。 */
export const LONG_ROLE = 'long-role-name-for-keys1'

/**
 * 角色夹具（第 5 节）：`helper` 是人带着的助手（代交凭据 1 与 4），`bot`、`bot2` 是自动化角色；
 * `bot` 能建任务。都能进 WS，`bot` 还能进 OTHER_WS。LONG_ROLE（凭据 5）能建任务，测键的长度边界。
 */
export const ROLES = {
  helper: {
    file: { name: '写作助手', kind: 'human', workspaces: [WS], claim_minutes: 60, max_active: 20 },
    creds: [1, 4],
  },
  bot: {
    file: {
      name: '自动评审',
      kind: 'automated',
      workspaces: [WS, OTHER_WS],
      can: ['task_create'],
      claim_minutes: 60,
      max_active: 20,
    },
    creds: [2],
  },
  bot2: {
    file: {
      name: '整理机器人',
      kind: 'automated',
      workspaces: [WS],
      claim_minutes: 30,
      max_active: 20,
    },
    creds: [3],
  },
  [LONG_ROLE]: {
    file: {
      name: '长标识角色',
      kind: 'automated',
      workspaces: [WS],
      can: ['task_create'],
      max_active: 20,
    },
    creds: [5],
  },
} as const

/** 交付提问的两个选项（推荐 A）。 */
export const QUESTION_OPTIONS = [
  { label: 'A', description: '简短标题' },
  { label: 'B', description: '详细标题' },
]

/** 建、领一张交付任务并卡在提问；等收件箱反应器开好条目，返回任务与条目。 */
export async function deliveryQuestion(e: Env) {
  const task = await e.create()
  const claimId = await e.claim(task.id)
  const r = await e.report(task.id, {
    claim_id: claimId,
    status: 'question',
    summary: '需要选定标题',
    question: '标题用哪个？',
    options: QUESTION_OPTIONS,
    recommended: 'A',
  })
  if (!r.body.ok) throw new Error(JSON.stringify(r.body))
  await e.reactor?.idle()
  const item = e.store.listInboxItems({ task_id: task.id, state: 'open' })[0]
  if (!item) throw new Error('没有提问条目')
  return { task, claimId, item }
}

/**
 * 经某个入口答复交付提问之后的账本：回复与解除卡住相邻、解除卡住指向这条回复、
 * 回复与条目关闭都记下来源渠道、回复有送达时间，任务回到进行中且领取不变。
 */
export async function expectAnsweredVia(
  e: Env,
  q: Awaited<ReturnType<typeof deliveryQuestion>>,
  via: 'cli' | 'web' | 'telegram',
  text: string,
) {
  await e.reactor?.idle()
  const events = e.events(q.task.id)
  const replied = events.find((ev) => ev.type === 'task.replied')
  const unblocked = events.find((ev) => ev.type === 'task.unblocked')
  if (replied?.type !== 'task.replied' || unblocked?.type !== 'task.unblocked') {
    throw new Error('没有回复或解除卡住')
  }
  expect(unblocked.seq - replied.seq).toBe(1)
  expect(replied.payload).toMatchObject({ via, text })
  expect(unblocked.payload.reply_id).toBe(replied.payload.reply_id)
  expect(events.map((ev) => ev.type)).not.toContain('task.requeued')
  // 卡住事件里问题、选项与推荐项原样保留。
  expect(events.find((ev) => ev.type === 'task.blocked')?.payload).toMatchObject({
    question: { text: '标题用哪个？', options: QUESTION_OPTIONS, recommended: 'A' },
  })
  const task = e.store.getTask(q.task.id)
  expect(task?.status).toBe('running')
  expect(e.store.activeClaim(q.task.id)?.claim_id).toBe(q.claimId)
  const deliveredAt = e.store.getReply(replied.payload.reply_id)?.delivered_at
  expect(typeof deliveredAt).toBe('string')
  expect(deliveredAt).not.toBe('')
  const closed = e.store.getInboxItem(q.item.id)
  expect(closed?.state).toBe('closed')
  expect(closed?.closed?.via).toBe(via)
}
