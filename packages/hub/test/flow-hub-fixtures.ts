import { afterAll, beforeAll } from 'bun:test'
import { cpSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  editWorkspaceItem,
  type FlowDefinition,
  type FlowWorkStep,
  flowVersionOf,
  isOwnerStep,
  type KnowledgeSnapshots,
  kbReaderOfRole,
  loadPrincipal,
  type Principal,
  raindownPaths,
  readableEntryIds,
  readWorkspaceItemsSync,
  type WorkspaceItemEdit,
} from '@raindown/core'
import { initTempHome, writeText, writeWorkspace } from '../../core/test/helpers.ts'
import { createEntryService } from '../src/chat/entry.ts'
import { chatHooks, createChatService } from '../src/chat/service.ts'
import { type DeliveryHooks, joinDeliveryHooks, type RoleCaller } from '../src/delivery/hooks.ts'
import { createDeliveryRoutes } from '../src/delivery/routes.ts'
import { createDeliveryService, createRejectionLog } from '../src/delivery/service.ts'
import { flowBasisOf } from '../src/flows/basis.ts'
import { createEntryView } from '../src/flows/entry-view.ts'
import { createFlowRuntime, type FlowRuntime } from '../src/flows/service.ts'
import type { RunSeatView, RunView } from '../src/flows/types.ts'
import {
  createHubApp,
  createInboxReactor,
  createInboxRoutes,
  createTaskRoutes,
  createTaskService,
  type EventInput,
  type LedgerStore,
  openLedger,
  openTokenStore,
  workspaceCheckFromHome,
} from '../src/index.ts'
import { createKbRoutes } from '../src/kb/index.ts'
import { catalogueReaderFromHome } from '../src/ledger/catalogue-brief.ts'
import { unreadPages } from '../src/ledger/page-reads.ts'
import { knownSecretRedactor } from '../src/ledger/scrub.ts'
import { principalNowFrom } from '../src/ledger/tasks.ts'
import { createDailyReports } from '../src/reports/daily.ts'
import { createReportRoutes } from '../src/reports/routes.ts'
import type { WakeTransport } from '../src/wake/sender.ts'
import { createWakeService, type WakeService } from '../src/wake/service.ts'
import { createWorkerReportRoutes } from '../src/worker-report/routes.ts'
import {
  type FlowPage,
  pageKnowledge,
  savePages,
  setPosts,
  threeDrafts,
} from './flow-page-fixtures.ts'
import { must, testApprovalUrl } from './ledger-helpers.ts'
import { roleRecord, roleSecret, writePrincipal, writeRegistry } from './roles-fixtures.ts'
import { FakeClock, testToken } from './server-fixtures.ts'

export {
  type FlowPage,
  flowPage,
  makeAndCheck,
  type PageStep,
  pageStep,
  sideBySide,
  threeDrafts,
} from './flow-page-fixtures.ts'

/**
 * 工作流的真实中枢（add-flows 第 4 块）：真账本、真文件、真路由，角色带自己的凭据经 HTTP 领活、交活；
 * 使用者的操作直接调 `FlowService`。重启就是关了账本用同一份目录再开。
 */

export const HOUR = 3_600_000
export const START = Date.parse('2026-12-28T01:00:00.000Z')
/** 任务里写的要求。 */
export const ASK = '给新功能写一份方案，预算不超过两周'

/** 测试按路径读取响应 JSON 的各层字段。 */
// biome-ignore lint/suspicious/noExplicitAny: 响应体的形状随接口而变，测试里逐层读取并断言
export type Json = Record<string, any>
export interface Reply {
  status: number
  body: Json
  text: string
}

export interface Person {
  name: string
  model?: string | undefined
  can?: string[]
  reads_external?: boolean
  workspaces?: string[]
  max_active?: number
  claim_minutes?: number
  wake?: Record<string, unknown> | undefined
}
/** 和假服务里的是同一批人。 */
export const PEOPLE: Record<string, Person> = {
  aa: { name: '示例甲', model: 'model-a' },
  bb: { name: '示例乙', model: 'model-b' },
  cc: { name: '示例丙', model: 'model-c' },
  dd: { name: '示例丁' },
  'demo-bot': { name: '示例合稿', model: 'model-d' },
  'entry-bot': { name: '示例总入口', model: 'model-a', can: ['task_create'] },
}

/** 建一个只有这几个项目、这几个人的数据目录。第几个人就用第几份凭据，从 1 数。 */
export async function flowHome(
  workspaces: readonly string[],
  people: Record<string, Person> = PEOPLE,
  pages: readonly FlowPage[] = [threeDrafts()],
): Promise<FlowHome> {
  const home = await initTempHome('raindown-flow-')
  for (const ref of workspaces) {
    const id = ref.slice('ws/'.length)
    writeWorkspace(home, id, { id, kind: 'product', name: id, description: '测试', repos: [] })
  }
  const all = structuredClone(people)
  // 做法页属于全局，读得到才做得了。
  for (const p of Object.values(all)) p.workspaces ??= [...workspaces, 'ws/global']
  await savePages(home, pages)
  const made: FlowHome = { home, people: all }
  for (const id of Object.keys(all)) savePerson(made, id)
  writeRegistry(
    home,
    Object.entries(all).map(([id, p], i) =>
      roleRecord(i + 1, id, 'automated', p.reads_external ? { reads_external: true } : {}),
    ),
  )
  return made
}
export interface FlowHome {
  home: string
  people: Record<string, Person>
}
function savePerson({ home, people }: FlowHome, id: string) {
  const { model, wake, reads_external, ...p } = people[id] as Person
  writePrincipal(home, id, {
    kind: 'automated',
    can: [],
    max_active: 20,
    claim_minutes: 10_080,
    ...p,
    ...(model === undefined ? {} : { model }),
    ...(wake === undefined ? {} : { wake }),
    ...(reads_external ? { reads_external } : {}),
  })
}
/** 整份复制出一个新的，原来的不动。 */
export function copyHome(from: FlowHome): FlowHome {
  const home = join(mkdtempSync(join(tmpdir(), 'raindown-flow-copy-')), 'home')
  cpSync(from.home, home, { recursive: true })
  return { home, people: structuredClone(from.people) }
}

/** 按 `gives` 填一份像样的结果；长文至少几百字。 */
export function fieldsOf(step: FlowWorkStep, who: string, verdict = 'ok'): Record<string, string> {
  const plan = [
    `# 方案（${who}）`,
    ...Array.from({ length: 12 }, (_, i) => `${i + 1}. 写清楚要做什么、为什么这样做、怎么验。`),
  ].join('\n\n')
  return Object.fromEntries(
    step.gives.flatMap((give): [string, string][] => {
      if (give.type === 'choice') return [[give.name, verdict]]
      if (give.type === 'doc') return [[give.name, plan]]
      if (!give.required && verdict === 'ok') return []
      const text =
        give.type === 'text' && give.max_length <= 200
          ? '费用还没有核实'
          : '第二节的数字没有出处\n第四节和第一节说法不一致'
      return [[give.name, text]]
    }),
  )
}

export interface WakeReads {
  /** 关着时读角色文件的都停在这里。 */
  gate: Promise<void> | null
  now: number
}
/** 要发的都发完，也没有在读角色文件的。 */
export async function wakeQuiet(h: Pick<FlowHub, 'wake'>, reads: WakeReads): Promise<void> {
  do await new Promise((ok) => setImmediate(ok))
  while (reads.now > 0 || (h.wake?.sender.activeRoles().length ?? 0) > 0)
}

export interface FlowHubOptions {
  /** 挂上收件箱。 */
  inbox?: boolean
  /** 挂上叫醒，通知发到角色文件里写的地址；给了收发的一端就不真的发出去。 */
  wake?: boolean | WakeTransport
  /** 叫醒读角色文件的闸门和还在读的个数：结果不随机器快慢变。 */
  reads?: WakeReads
  clock?: FakeClock
  /** 把接入点换一层（测试让推进写到一半出错、在中间插一手）。 */
  hooks?: (real: DeliveryHooks) => DeliveryHooks
  /** 任务服务和交付服务读写的账本换一层。 */
  services?: (store: LedgerStore) => LedgerStore
  now?: () => number
  /** 知识库快照；缺省同一个提交只取一次。 */
  knowledge?: KnowledgeSnapshots
  /** 推进或收件箱写不进去的警告。 */
  logger?: { warn(message: string, detail?: unknown): void }
}
export type FlowHub = Awaited<ReturnType<typeof openFlowHub>>

/** 开始时固定的时限和同时几份换成测试要的；别的照原样写。 */
function startedWithLimits(
  store: LedgerStore,
  limits: () => FlowDefinition['limits'] | undefined,
): LedgerStore {
  const changed = (e: EventInput): EventInput => {
    const over = limits()
    if (over === undefined || e.type !== 'flow.started') return e
    const { definition } = e.payload as { definition: FlowDefinition }
    const tight = { ...definition, limits: over }
    return {
      ...e,
      payload: { ...e.payload, definition: tight, version: flowVersionOf(tight) },
    } as EventInput
  }
  const withTaskSnapshot: LedgerStore['withTaskSnapshot'] = (id, fn) =>
    store.withTaskSnapshot(id, (snap, tx) =>
      fn(snap, { ...tx, append: (events, by) => tx.append(events.map(changed), by) }),
    )
  return new Proxy(store, {
    get: (target, key) =>
      key === 'withTaskSnapshot' ? withTaskSnapshot : Reflect.get(target, key),
  })
}

/** 在这份数据目录上开一个中枢。 */
export async function openFlowHub(at: FlowHome, o: FlowHubOptions = {}) {
  const { home, people } = at
  const clock = o.clock ?? new FakeClock(START)
  const now = o.now ?? clock.now
  const store = await openLedger(raindownPaths(home).ledgerDb, { now })
  const knowledge = o.knowledge ?? pageKnowledge(home)
  let limits: FlowDefinition['limits'] | undefined
  const runtime: FlowRuntime = createFlowRuntime({
    ledger: startedWithLimits(store, () => limits),
    home,
    now,
    knowledge,
    ...(o.logger ? { logger: o.logger } : {}),
  })
  const services = o.services?.(store) ?? store
  const credentials = must(await openTokenStore(home))
  const rejections = createRejectionLog()
  const registeredSecrets = knownSecretRedactor((t) => t)
  const flowHooks = o.hooks?.(runtime.hooks) ?? runtime.hooks
  let wake: WakeService | undefined
  const { refuse } = flowHooks
  const entry = createEntryService({
    ledger: store,
    home,
    credentials,
    registeredSecrets,
    now,
    refuse,
  })
  const chat = createChatService({
    ledger: store,
    home,
    credentials,
    registeredSecrets,
    now,
    entry,
    refuse,
    wake: { notified: (role, seq) => wake?.notified(role, seq) ?? null },
  })
  const hooks = joinDeliveryHooks(chatHooks(chat), flowHooks)
  const catalogue = catalogueReaderFromHome(home)
  const tasks = createTaskService({
    ledger: services,
    home,
    hooks,
    readDoc: runtime.readDoc,
    principals: (id: string) => loadPrincipal(home, id),
    principalNow: principalNowFrom(home),
    catalogue,
    readableEntries: (p, ids) => readableEntryIds(home, ids, kbReaderOfRole(p)),
    rejections,
  })
  const delivery = createDeliveryService({
    ledger: services,
    hooks,
    home,
    workspaceExists: workspaceCheckFromHome(home),
    registeredSecrets,
    now,
    rejections,
    credentials,
    entry,
    runs: runtime,
    knowledge,
    approvalUrl: testApprovalUrl,
    runs: runtime,
    knowledge,
  })
  const reactor = o.inbox
    ? createInboxReactor({
        ledger: store,
        home,
        flows: runtime,
        ...(o.logger ? { logger: o.logger } : {}),
      })
    : undefined
  reactor?.start()
  if (o.wake) {
    const { reads } = o
    wake = createWakeService({
      ledger: store,
      dataHome: home,
      refuse: hooks.refuse,
      flows: runtime,
      ...(reads === undefined
        ? {}
        : {
            principals: async (id: string) => {
              reads.now++
              try {
                await reads.gate
                return await loadPrincipal(home, id)
              } finally {
                reads.now--
              }
            },
          }),
      secret: () => null,
      now,
      setTimeout: (callback, ms) => clock.setTimeout(callback, ms),
      logger: { warn() {} },
      ...(o.wake === true ? {} : { transport: o.wake }),
    })
    wake.start()
  }
  const reports = createDailyReports({
    registeredSecrets,
    ledger: store,
    clock: { now },
    home,
    observations: () => null,
  })
  const app = createHubApp({
    token: testToken,
    ledger: store,
    home,
    now,
    tokens: credentials,
    principals: (id: string) => loadPrincipal(home, id),
    mount: [
      {
        path: '/',
        app: createTaskRoutes({
          ...{ ledger: store, tasks, chat, now },
          runs: createEntryView({ ledger: store, home, flows: runtime, entry, knowledge, now }),
        }),
      },
      {
        path: '/',
        app: createDeliveryRoutes(delivery, services, {
          home,
          briefExtra: hooks.briefExtra,
          chat,
          catalogue,
        }),
      },
      { path: '/', app: createWorkerReportRoutes({ ledger: store, delivery, chat }) },
      { path: '/', app: createInboxRoutes({ ledger: store, home, tasks }) },
      { path: '/', app: createReportRoutes(reports, () => '08:30') },
      { path: '/', app: createKbRoutes({ home, ledger: store, now }) },
    ],
  })

  async function send(
    secret: string,
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) {
    const res = await app.request(path, {
      method,
      headers: {
        Authorization: `Bearer ${secret}`,
        'Content-Type': 'application/json',
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await res.text()
    return { status: res.status, body: JSON.parse(text), text } as Reply
  }
  const secretOf = (role: string) => roleSecret(Object.keys(people).indexOf(role) + 1)
  /** 角色带自己的凭据来。 */
  const as = (role: string, method: 'GET' | 'POST', path: string, body?: unknown) =>
    send(secretOf(role), method, path, body)
  /** 使用者本人。 */
  const user = (method: 'GET' | 'POST', path: string, body?: unknown) =>
    send(testToken, method, path, body)

  /** 没有绑定角色的旧会话。 */
  const unbound = (path: string) =>
    send(testToken, 'GET', path, undefined, { 'X-Raindown-Actor': 'claude' })
  /** 经网络入口调一个工具，拿回整个返回；工具报错也原样拿回。 */
  async function tool(role: string, name: string, args: Json): Promise<Reply> {
    const res = await app.request('/v1/mcp', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secretOf(role)}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    })
    const text = await res.text()
    const said = JSON.parse(text).result?.content?.[0]?.text
    return { status: res.status, body: said === undefined ? {} : JSON.parse(said), text }
  }

  const view = (run: string): RunView => {
    const v = must(runtime.service.run(run))
    if (v.legacy) throw new Error('这一次是升级前开始的')
    return v
  }
  const seatOf = (run: string, step: string, n = 1): RunSeatView => {
    const found = view(run)
      .rows.flat()
      .find((s) => s.id === step)
      ?.seats.at(n - 1)
    if (found === undefined) throw new Error(`没有 ${step}.${n}`)
    return found
  }
  /** 这一格此刻的任务。 */
  const taskOf = (run: string, step: string, n = 1): string => {
    const id = seatOf(run, step, n).task_id
    if (id === null) throw new Error(`${step}.${n} 还没有任务`)
    return id
  }
  /** 这一步交过的全部结果单，先交的在前。 */
  const sheetsOf = (run: string, step: string): string[] =>
    (store.flowFacts(run)?.facts ?? []).flatMap((f) =>
      f.kind === 'submitted' && flowBasisOf(store.getTask(f.task_id))?.step === step
        ? [f.submission_id]
        : [],
    )
  const claimOf = (task: string): string => store.activeClaim(task)?.claim_id ?? ''
  const stepOf = (run: string, id: string): FlowWorkStep => {
    const def = store.flowFacts(run)?.definition as FlowDefinition
    const step = def.steps.find((s) => s.id === id)
    if (step === undefined || isOwnerStep(step)) throw new Error(`${id} 不是 bot 做的一步`)
    return step
  }
  let keys = 0
  /** 照说明把固定的几页读完，交的时候才收。 */
  async function readPages(role: string, task: string) {
    for (const page of unreadPages(store.taskEvents(task), claimOf(task)))
      await good(as(role, 'POST', '/v1/kb/get', { id: page.id, task }))
  }
  /** 领走，领到了就把要读的页读完。 */
  async function claimTask(role: string, task: string): Promise<Reply> {
    const got = await as(role, 'POST', `/v1/tasks/${task}/claim`, {})
    if (got.status === 200) await readPages(role, task)
    return got
  }
  const report = (role: string, task: string, body: Json, claim = claimOf(task)) =>
    as(role, 'POST', `/v1/tasks/${task}/report`, {
      claim_id: claim,
      idempotency_key: `k-${keys++}`,
      ...body,
    })
  const good = async (reply: Promise<Reply>): Promise<Json> => {
    const { status, body, text } = await reply
    if (status !== 200 || body.ok !== true) throw new Error(`${status} ${text}`)
    return body.data
  }

  /** 这一格的人领走。 */
  async function claim(run: string, step: string, n = 1) {
    const { who } = seatOf(run, step, n)
    const task = taskOf(run, step, n)
    const data = await good(claimTask(who.id, task))
    return { task, role: who.id, data, claim: claimOf(task) }
  }
  const readyBody = (run: string, step: string, role: string, o: SubmitOptions = {}): Json => {
    const { verdict, summary, fields, model = people[role]?.model, key } = o
    return {
      status: 'ready',
      summary: summary ?? (verdict === 'fix' ? '有两处必须改' : `写好了，${role} 的这一份`),
      fields: { ...fieldsOf(stepOf(run, step), role, verdict), ...fields },
      ...(model ? { model } : {}),
      ...(key === undefined ? {} : { idempotency_key: key }),
    }
  }
  /** 领走（没领的话）再交。 */
  async function submit(run: string, step: string, n = 1, o: SubmitOptions = {}) {
    const { who } = seatOf(run, step, n)
    const task = taskOf(run, step, n)
    if (claimOf(task) === '' || o.reclaim) await good(claimTask(who.id, task))
    else if (store.activeClaim(task)?.credential === null) await good(claimTask(who.id, task))
    return good(report(who.id, task, readyBody(run, step, who.id, o)))
  }
  async function lose(run: string, step: string, n: number, reason: string) {
    const { task, role } = await claim(run, step, n)
    return good(report(role, task, { status: 'failed', summary: reason, reason }))
  }
  const question = {
    status: 'question',
    summary: '等你定预算',
    question: '预算包不包括买数据？',
    options: [
      { label: '包括', description: '买数据也算在里面' },
      { label: '不包括', description: '买数据另算' },
    ],
    recommended: '包括',
  }

  /** 存好这一页、填好岗位，此刻开始会是什么样。 */
  async function prepare(workspace: string, page: FlowPage) {
    await savePages(home, [page])
    setPosts(home, workspace, page.posts)
    limits = page.limits
  }
  /** 改项目文件里的一项岗位或开关，照页面用的那个改法。 */
  function change(workspace: string, edit: WorkspaceItemEdit) {
    const read = readWorkspaceItemsSync(home, workspace)
    const text = read && editWorkspaceItem(read.text, edit)
    if (!read || text === null) throw new Error(`${workspace} 没改成`)
    writeText(join(raindownPaths(home).workspaces, read.name), text)
  }
  /** 本人开始一次，不成的原样返回。 */
  async function tryStart(workspace: string, page: FlowPage, ask = ASK, key = `start-${keys++}`) {
    await prepare(workspace, page)
    return runtime.startRun({ workspace, page: page.id, by: { kind: 'user' }, ask, key })
  }
  const start = async (workspace: string, page: FlowPage, ask = ASK) =>
    must(await tryStart(workspace, page, ask, `start-${now()}-${keys++}`)).run_id
  const decide = async (run: string, d: Parameters<typeof runtime.service.decide>[1]) => {
    must(await runtime.service.decide(run, d, view(run).seq))
    return view(run)
  }

  /** 改一个人的角色文件，下一次读就生效。 */
  function edit(role: string, over: Partial<Person>) {
    people[role] = { ...(people[role] as Person), ...over }
    savePerson(at, role)
  }
  const callerOf = async (role: string): Promise<RoleCaller> => {
    const principal: Principal = must(await loadPrincipal(home, role))
    return { kind: 'role', principal } as RoleCaller
  }

  async function close() {
    reactor?.stop()
    await wake?.stop()
    store.close()
  }

  return {
    home,
    people,
    clock,
    store,
    runtime,
    service: runtime.service,
    app,
    reactor,
    wake,
    tasks,
    delivery,
    chat,
    reports,
    send,
    secretOf,
    as,
    tool,
    user,
    unbound,
    view,
    seatOf,
    taskOf,
    stepOf,
    sheetsOf,
    claimOf,
    claimTask,
    readPages,
    report,
    readyBody,
    good,
    claim,
    submit,
    lose,
    question,
    prepare,
    change,
    tryStart,
    start,
    decide,
    edit,
    callerOf,
    close,
    /** 关掉并删掉数据目录。 */
    async drop() {
      await close()
      rmSync(dirname(home), { recursive: true, force: true })
    },
  }
}
export interface SubmitOptions {
  verdict?: string
  summary?: string
  fields?: Record<string, string>
  /** 自报的模型；缺省照登记的，给空文字就是不报。 */
  model?: string
  key?: string
  reclaim?: boolean
}

/** 一个测试文件共用一份准备好的数据目录，每次要一个新的中枢就复制一份；开过的最后一起关掉删掉。 */
export function flowBench(
  workspaces: readonly string[],
  people?: Record<string, Person>,
  pages?: readonly FlowPage[],
) {
  let base: FlowHome
  const open: (() => Promise<void>)[] = []
  beforeAll(async () => {
    base = await flowHome(workspaces, people, pages)
  }, 30_000)
  afterAll(async () => {
    for (const drop of open) await drop()
    rmSync(dirname(base.home), { recursive: true, force: true })
  })
  return async (o: FlowHubOptions = {}) => {
    const at = copyHome(base)
    let h = await openFlowHub(at, o)
    open.push(() => h.drop())
    return {
      ...h,
      /** 关了用同一份数据目录、同一个时钟再开；原来那个不能再用。 */
      async restart(more: FlowHubOptions = {}) {
        await h.close()
        h = await openFlowHub(at, { ...o, clock: h.clock, ...more })
        return h
      },
    }
  }
}

/** 这次运行里每一步建过几张任务。 */
export const createdSteps = (h: Pick<FlowHub, 'store'>, run: string) => {
  const n: Record<string, number> = {}
  for (const f of h.store.flowFacts(run)?.facts ?? [])
    if (f.kind === 'created') n[f.step] = (n[f.step] ?? 0) + 1
  return n
}
export const stepStates = (h: Pick<FlowHub, 'view'>, run: string) =>
  h
    .view(run)
    .rows.flat()
    .map((s) => [s.id, s.state])
