import { expect } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { HubClient, type TaskView } from '@raindown/core'
import { initTempHome } from '../../core/test/helpers.ts'
import { createDeliveryRoutes } from '../src/delivery/routes.ts'
import { createDeliveryService, type DeliveryServiceOptions } from '../src/delivery/service.ts'
import {
  createHubApp,
  createInboxReactor,
  createInboxRoutes,
  createTaskRoutes,
  createTaskService,
  createWakeTokenAuthority,
  type LedgerStore,
  openLedger,
  type TaskServiceOptions,
  workspaceCheckFromHome,
  workspaceLookupFromHome,
} from '../src/index.ts'
import { knownSecretRedactor } from '../src/ledger/scrub.ts'
import { createNodeService } from '../src/nodes/service.ts'
import { SecretRedactor } from '../src/secrets/redactor.ts'
import { createTaskTokenAuthority } from '../src/server/lease-tokens.ts'
import { createWorkerReportRoutes } from '../src/worker-report/routes.ts'
import { anyRole, drafts, must, stepClock, sys } from './ledger-helpers.ts'
import { testToken } from './server-fixtures.ts'

/**
 * 交付任务测试的环境（add-delivery-tasks 第 4 节）：数据目录经 `raindown init` 同一个初始化函数建立
 * （自带默认约定 `general`），账本、交付服务、任务服务、收件箱路由与上报路由都挂在真实的中枢应用上，
 * 认证用 user token；冒用身份用 `X-Raindown-Actor`。
 */

/** 初始化时定义的两个项目。 */
export const WS = 'ws/product-res'
export const OTHER_WS = 'ws/xuanxue-saas'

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
    /** 任务服务的策略加载器（托管建任务与重试用）。 */
    policy?: TaskServiceOptions['policy']
  } = {},
) {
  const home = await initTempHome('raindown-delivery-')
  const dir = mkdtempSync(join(tmpdir(), 'raindown-delivery-ledger-'))
  const ledgerPath = join(dir, 'ledger.db')
  const redactor = new SecretRedactor()
  redactor.add('test/registered', REGISTERED)
  const clock = stepClock()
  const store: LedgerStore = await openLedger(ledgerPath, { now: clock, redact: redactor.redact })
  const registeredSecrets = knownSecretRedactor(redactor.redact)
  const tasks = createTaskService({
    ledger: store,
    workspaceExists: workspaceCheckFromHome(home),
    workspaces: workspaceLookupFromHome(home),
    roles: anyRole,
    now: clock,
    ...(opts.policy ? { policy: opts.policy } : {}),
  })
  const delivery = createDeliveryService({
    ledger: store,
    home,
    workspaceExists: workspaceCheckFromHome(home),
    registeredSecrets,
    now: clock,
    ...opts.service,
  })
  const wakeTokens = createWakeTokenAuthority({
    ledger: () => store,
    now: () => Date.parse('2026-10-24T00:30:00Z'),
  })
  const taskTokens = createTaskTokenAuthority({ ledger: () => store })
  const reactor = opts.reactor ? createInboxReactor({ ledger: store }) : undefined
  reactor?.start()
  /** 收件箱操作的依赖（路由、网页与渠道入口共用）。 */
  const inboxDeps = { ledger: store, home, tasks, scanProposals: async () => {} }
  const app = createHubApp({
    token: testToken,
    ledger: store,
    wakeTokens,
    taskTokens,
    mount: [
      { path: '/', app: createTaskRoutes({ ledger: store, tasks }) },
      { path: '/', app: createDeliveryRoutes(delivery, store) },
      { path: '/', app: createWorkerReportRoutes({ ledger: store, delivery }) },
      { path: '/', app: createInboxRoutes(inboxDeps) },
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
  const as = (actor: string) => ({ 'X-Raindown-Actor': actor })
  const post = (path: string, body?: unknown, actor?: string) =>
    call('POST', path, body ?? {}, actor ? as(actor) : {})

  async function create(over: Record<string, unknown> = {}): Promise<TaskView> {
    const r = await post('/v1/delivery-tasks', { goal: '整理上周的反馈', workspace: WS, ...over })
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
  async function verifying(over: Record<string, unknown> = {}) {
    const task = await create(over)
    const claimId = await claim(task.id)
    const submissionId = await submitted(task.id, claimId)
    return { task, claimId, submissionId }
  }
  const show = async (id: string) => {
    const r = await call('GET', `/v1/tasks/${id}`)
    if (!r.body.ok) throw new Error(JSON.stringify(r.body))
    return r.body.data
  }
  const events = (id: string) => store.taskEvents(id)
  const types = (id: string) => store.taskEvents(id).map((e) => e.type)

  /** 建一个绑定唤醒（hub 建的唤醒任务 + 节点租约），返回唤醒令牌。 */
  async function wakeToken(origin: 'instruction' | 'reply' = 'instruction', workspace = WS) {
    const wake = must(
      await tasks.createTask(
        { goal: '唤醒', workspace, role: 'supervisor-dev', executor: 'fake' },
        {
          actor: 'hub',
          ...(origin === 'reply' ? {} : { origin }),
          withCreated: (id) => [
            {
              type: 'supervisor.wake_started',
              task_id: id,
              workspace,
              payload: { task_id: id, workspace, origin, events: [], generation: ++wakes },
            },
          ],
        },
      ),
    ).task
    const d = drafts(wake.id, { ws: workspace })
    must(store.appendMany([d['task.started'], d['lease.granted']], sys))
    const token = wakeTokens.issue({
      task_id: wake.id,
      lease_id: store.activeLease(wake.id)?.lease_id ?? '',
    })
    if (!token) throw new Error('未签发唤醒令牌')
    return { wake: wake.id, token }
  }
  let wakes = 0

  /** 一张由 fake 节点领到的托管任务，以及它的真实派工令牌。 */
  async function managedLease(executor = 'fake') {
    const task = must(
      await tasks.createTask(
        { goal: '托管任务', workspace: WS, role: 'developer', executor },
        { actor: 'user' },
      ),
    ).task
    const nodes = createNodeService({ ledger: store, leaseTtlS: 600, leaseWaitMaxS: 0 })
    closers.push(() => nodes.close())
    must(
      nodes.registerNode(
        { node_id: 'n1', hostname: 'host', version: '1', capabilities: [`executor:${executor}`] },
        'user',
      ),
    )
    const lease = must(
      await nodes.acquire(
        { node_id: 'n1', capabilities: [`executor:${executor}`] },
        { actor: 'user' },
      ),
    ).lease
    if (lease?.task_id !== task.id) throw new Error('托管任务未派工')
    const token = taskTokens.issue({ lease_id: lease.lease_id, task_id: lease.task_id })
    if (!token) throw new Error('未签发派工令牌')
    return { task, lease, token, nodes }
  }
  const closers: (() => void)[] = []

  const cleanup = () => {
    for (const close of closers.splice(0)) close()
    reactor?.stop()
    try {
      store.close()
    } catch {
      // 已关闭
    }
    rmSync(dir, { recursive: true, force: true })
    rmSync(dirname(home), { recursive: true, force: true })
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
    wakeTokens,
    taskTokens,
    reactor,
    inboxDeps,
    app,
    clock,
    client,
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
    wakeToken,
    managedLease,
    cleanup,
    must,
  }
}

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
    no_delegate: true,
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
