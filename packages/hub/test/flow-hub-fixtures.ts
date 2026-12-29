import { afterAll, beforeAll } from 'bun:test'
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  type FlowDefinition,
  type FlowWorkStep,
  flowTemplates,
  giveName,
  giveOptional,
  isOwnerStep,
  type KnowledgeSnapshots,
  kbReaderOfRole,
  knowledgeSnapshots,
  loadPrincipal,
  type Principal,
  raindownPaths,
  readableEntryIds,
} from '@raindown/core'
import { initTempHome, writeWorkspace } from '../../core/test/helpers.ts'
import { createEntryService } from '../src/chat/entry.ts'
import { chatHooks, createChatService } from '../src/chat/service.ts'
import { type DeliveryHooks, joinDeliveryHooks, type RoleCaller } from '../src/delivery/hooks.ts'
import { createDeliveryRoutes } from '../src/delivery/routes.ts'
import { createDeliveryService, createRejectionLog } from '../src/delivery/service.ts'
import { flowBasisOf } from '../src/flows/basis.ts'
import { createFlowRuntime, type FlowRuntime } from '../src/flows/service.ts'
import type { RunSeatView, RunView } from '../src/flows/types.ts'
import {
  createHubApp,
  createInboxReactor,
  createInboxRoutes,
  createTaskRoutes,
  createTaskService,
  type LedgerStore,
  openLedger,
  openTokenStore,
  workspaceCheckFromHome,
} from '../src/index.ts'
import { createKbRoutes } from '../src/kb/index.ts'
import { catalogueReaderFromHome } from '../src/ledger/catalogue-brief.ts'
import { knownSecretRedactor } from '../src/ledger/scrub.ts'
import { principalNowFrom } from '../src/ledger/tasks.ts'
import { createDailyReports } from '../src/reports/daily.ts'
import { createReportRoutes } from '../src/reports/routes.ts'
import type { WakeTransport } from '../src/wake/sender.ts'
import { createWakeService, type WakeService } from '../src/wake/service.ts'
import { createWorkerReportRoutes } from '../src/worker-report/routes.ts'
import { must, testApprovalUrl } from './ledger-helpers.ts'
import { roleRecord, roleSecret, writePrincipal, writeRegistry } from './roles-fixtures.ts'
import { FakeClock, testToken } from './server-fixtures.ts'

/**
 * 工作流的真实中枢（add-flows 第 4 块）：真账本、真文件、真路由，角色带自己的凭据经 HTTP 领活、交活；
 * 使用者的操作直接调 `FlowService`（页面和接口由第 5、6 块接上）。重启就是关了账本用同一份目录再开。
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
): Promise<FlowHome> {
  const home = await initTempHome('raindown-flow-')
  for (const ref of workspaces) {
    const id = ref.slice('ws/'.length)
    writeWorkspace(home, id, { id, kind: 'product', name: id, description: '测试', repos: [] })
  }
  const all = structuredClone(people)
  for (const p of Object.values(all)) p.workspaces ??= [...workspaces]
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
/** 只取一次的知识库快照。 */
export function onceKnowledge({ home }: FlowHome): KnowledgeSnapshots {
  const real = knowledgeSnapshots(raindownPaths(home).brain)
  let taken: ReturnType<KnowledgeSnapshots['take']> | undefined
  return {
    ...real,
    take: () => {
      taken ??= real.take()
      return taken
    },
  }
}
/** 整份复制出一个新的，原来的不动。 */
export function copyHome(from: FlowHome): FlowHome {
  const home = join(mkdtempSync(join(tmpdir(), 'raindown-flow-copy-')), 'home')
  cpSync(from.home, home, { recursive: true })
  return { home, people: structuredClone(from.people) }
}

/** 模板填好人。 */
export function filledIn(
  template: 'three-drafts' | 'make-and-check',
  who: Record<string, string[]>,
  over: Partial<FlowDefinition> = {},
): FlowDefinition {
  const def = flowTemplates().find((t) => t.id === template)?.definition as FlowDefinition
  for (const [key, ids] of Object.entries(who)) (def.places[key] as { who: string[] }).who = ids
  return { ...def, ...over }
}
export const threeDrafts = (over: Partial<FlowDefinition> = {}) =>
  filledIn(
    'three-drafts',
    { writer: ['aa', 'bb', 'cc'], lead: ['demo-bot'], reviewer: ['bb'] },
    over,
  )

/** 几步同时开始，都交了再合；`who` 是每一步的人，同一个人可以占好几步。 */
export function sideBySide(
  limits: FlowDefinition['limits'],
  who: Record<string, string>,
): FlowDefinition {
  const def = threeDrafts({ limits })
  const [draft, merge] = def.steps
  const ids = Object.keys(who)
  const steps = [
    ...ids.map((id) => ({ ...draft, id, by: id, separate: undefined })),
    { ...merge, by: 'lead', after: ids, at_least: undefined },
  ]
  const places = Object.entries({ ...who, lead: 'demo-bot' }).map(([id, one]) => [
    id,
    { who: [one] },
  ])
  return { ...def, places: Object.fromEntries(places), steps: JSON.parse(JSON.stringify(steps)) }
}

/** 按 `gives` 填一份像样的结果；长文至少几百字。 */
export function fieldsOf(step: FlowWorkStep, who: string, verdict = 'ok'): Record<string, string> {
  const plan = [
    `# 方案（${who}）`,
    ...Array.from({ length: 12 }, (_, i) => `${i + 1}. 写清楚要做什么、为什么这样做、怎么验。`),
  ].join('\n\n')
  return Object.fromEntries(
    Object.entries(step.gives).flatMap(([key, give]) => {
      if (Array.isArray(give)) return [[giveName(key), verdict]]
      if (give === 'doc') return [[key, plan]]
      if (giveOptional(key) && verdict === 'ok') return []
      const text =
        give === 'line' ? '费用还没有核实' : '第二节的数字没有出处\n第四节和第一节说法不一致'
      return [[giveName(key), text]]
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
  /** 知识库快照。缺省现取，每次要跑几条 git；知识库不变的用例取一次给大家用。 */
  knowledge?: KnowledgeSnapshots | undefined
  /** 推进或收件箱写不进去的警告。 */
  logger?: { warn(message: string, detail?: unknown): void }
}
export type FlowHub = Awaited<ReturnType<typeof openFlowHub>>

/** 在这份数据目录上开一个中枢。 */
export async function openFlowHub(at: FlowHome, o: FlowHubOptions = {}) {
  const { home, people } = at
  const clock = o.clock ?? new FakeClock(START)
  const now = o.now ?? clock.now
  const store = await openLedger(raindownPaths(home).ledgerDb, { now })
  const runtime: FlowRuntime = createFlowRuntime({
    ledger: store,
    home,
    now,
    ...(o.knowledge ? { knowledge: o.knowledge } : {}),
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
    approvalUrl: testApprovalUrl,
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
      { path: '/', app: createTaskRoutes({ ledger: store, tasks, chat, now }) },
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

  const view = (run: string): RunView => must(runtime.service.run(run))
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
  const claimTask = (role: string, task: string) => as(role, 'POST', `/v1/tasks/${task}/claim`, {})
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

  async function start(workspace: string, definition: FlowDefinition, ask = ASK) {
    const { service } = runtime
    const known = await service.get(workspace, definition.id)
    const version = known.ok
      ? known.data.version
      : must(await service.save(workspace, definition, null)).version
    const key = `start-${now()}-${keys++}`
    return must(await service.start({ workspace, flow: definition.id, version, ask, key })).run_id
  }
  const decide = async (run: string, d: Parameters<typeof runtime.service.decide>[1]) =>
    must(await runtime.service.decide(run, d, view(run).seq))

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
    report,
    readyBody,
    good,
    claim,
    submit,
    lose,
    question,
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

/** 写一个读不出来的定义文件。 */
export function writeBrokenFlow(home: string, workspace: string, id: string) {
  const dir = join(home, 'config', 'flows', workspace.slice('ws/'.length))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${id}.yaml`), 'name: [没写完\n')
}

/** 一个测试文件共用一份准备好的数据目录，每次要一个新的中枢就复制一份；开过的最后一起关掉删掉。 */
export function flowBench(workspaces: readonly string[], people?: Record<string, Person>) {
  let base: FlowHome
  let knowledge: KnowledgeSnapshots
  const open: (() => Promise<void>)[] = []
  beforeAll(async () => {
    base = await flowHome(workspaces, people)
    knowledge = onceKnowledge(base)
  }, 30_000)
  afterAll(async () => {
    for (const drop of open) await drop()
    rmSync(dirname(base.home), { recursive: true, force: true })
  })
  return async (o: FlowHubOptions = {}) => {
    const at = copyHome(base)
    let h = await openFlowHub(at, { knowledge, ...o })
    open.push(() => h.drop())
    return {
      ...h,
      /** 关了用同一份数据目录、同一个时钟再开；原来那个不能再用。 */
      async restart(more: FlowHubOptions = {}) {
        await h.close()
        h = await openFlowHub(at, { knowledge, ...o, clock: h.clock, ...more })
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
