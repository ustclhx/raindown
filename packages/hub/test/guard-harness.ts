import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  defaultSupervisorConfig,
  ENDPOINTS,
  type EndpointDef,
  type EndpointName,
  fillPath,
  ok,
  raindownPaths,
} from '@raindown/core'
import { handleRoleMcpHttp } from '@raindown/mcp'
import { fixedOf, tallied } from '../../core/test/fixtures/outcome-events.ts'
import { writeSupervisorRoles } from '../../core/test/fixtures/supervisor-role-files.ts'
import type { EvidenceService } from '../src/delivery/evidence.ts'
import {
  createTaskService,
  type EventInput,
  type LedgerStore,
  openLedger,
  type RunningHub,
  runHub,
} from '../src/index.ts'
import type { McpEntryTrace } from '../src/mcp-entry/index.ts'
import type { CallerName } from './guard-table.ts'
import { seedOutcome } from './outcome-seed.ts'
import {
  credId,
  roleHome,
  roleRecord,
  roleSecret,
  writePrincipal,
  writeRegistry,
} from './roles-fixtures.ts'

/**
 * "接口 × 身份"守卫（add-role-claims 4.6）用的真实中枢：九种调用方（`guard-table.ts` 的 `CALLERS`）各一份真实凭据。
 * - 本人、降级：使用者令牌（降级带 `X-Raindown-Actor: claude`）；
 * - 绑定：普通本机绑定令牌，现在的签发不能生成，用登记表里的既有记录夹具；
 * - 节点：经令牌签发接口真实签发；
 * - 唤醒、派工：节点真实领到的唤醒任务与托管任务的凭据；
 * - 角色：登记表夹具；第 9B 节另用真实签发出的凭据换掉它再跑一遍角色那一列（`tokens.role` 可替换）；
 * - 接入密钥：登记表夹具（数据源 `site`，add-observations-and-triage D4）；签发接口在第 2 节；
 * - 无令牌。
 */

export { CALLERS, type CallerName } from './guard-table.ts'

export interface Reply {
  status: number
  // biome-ignore lint/suspicious/noExplicitAny: 测试里读任意响应
  body: Record<string, any>
  text: string
}

/** 绑定夹具的明文（运行时拼出）。 */
const boundSecret = `fht_${'b'.repeat(43)}`
/** 接入密钥夹具的明文（运行时拼出，不写成整段字面量）。 */
const keySecret = `${'fh'}k_${'k'.repeat(43)}`
export const GUARD_KEY_ID = 'tok_00000000beef'
/** 接入密钥绑定的数据源（签发时的身份快照）。 */
export const GUARD_KEY_SOURCE = { id: 'site', workspace: 'ws/demo', origin: 'internal' } as const

export const GUARD_ROLE = 'bot'
/** 登记了叫醒方式的角色（没有凭据）：守卫表里"试一次叫醒"那一行请求它。 */
export const GUARD_WAKE_ROLE = 'waker'
export const GUARD_WS = 'ws/demo'
/** 带探测的内部数据源与指向它的取证约定（第 3 节"再探一次""再查一次"两行）：地址是本机没人听的端口。 */
export const GUARD_PROBE_SOURCE = 'guard-site'
export const GUARD_PROBE_DELIVERABLE = 'guard-probe'
export const OTHER_WS = 'ws/demo-other'

export interface GuardHub {
  hub: RunningHub
  home: string
  tokens: Record<CallerName, string | null>
  call(
    path: string,
    caller: CallerName,
    o?: { method?: string; body?: unknown; raw?: string; headers?: Record<string, string> },
  ): Promise<Reply>
  /** 网络入口把请求交给角色服务的次数（被拒的格子应不增加）。 */
  mcpHandled(): number
  /** 网络入口经网络通道发出的内部请求次数。 */
  mcpInternal(): number
  /** 网络入口每个请求的诊断记录（含服务端请求对象的 `bodyUsed`），按到达顺序。 */
  mcpTraces(): McpEntryTrace[]
  /** "试一次叫醒"交给发送入口的次数（被拒的格子应不增加）。 */
  wakeTested(): number
  user(path: string, body?: unknown): Promise<Reply>
  seq(): Promise<number>
  newDelivery(ws?: string, deliverable?: string): Promise<string>
  newManaged(ws?: string): Promise<string>
  /** 本人领取，返回领取编号。 */
  claim(id: string): Promise<string>
  /** 角色 bot 用 `tokens.role` 当前那份凭据领取，返回领取编号。 */
  roleClaim(id: string): Promise<string>
  /** 本人领取并交一份结果单，返回提交编号。 */
  submitted(
    ws?: string,
    deliverable?: string,
  ): Promise<{ id: string; claim: string; submission: string }>
  /** 等中枢取证的延后第 1 次与在途尝试都写完（取证任务交完结果单后，后台还会写一条完成）。 */
  evidenceIdle(): Promise<void>
  /** 角色 bot 提一条新建议（第 6 节），返回编号。 */
  suggested(): Promise<string>
  wakeTask: string
  dispatchTask: string
  /** 启动前写进账本的一份已判成效（成效接口的本人那格要 200）。 */
  outcome: string
}

/** 启动前直接写一张唤醒任务：中枢不再自己建唤醒任务，节点领到它时照样签发唤醒令牌。 */
async function seedWakeTask(ledger: LedgerStore) {
  const role = {
    name: 'supervisor',
    executor: 'claude-sdk',
    kind: 'supervisor' as const,
    creatable_by: ['*'],
  }
  const tasks = createTaskService({
    ledger,
    workspaceExists: async (ref) => ref === GUARD_WS,
    workspaces: async (ref) =>
      ref === GUARD_WS ? { ref, repos: [], supervisor: defaultSupervisorConfig() } : null,
    roles: async (name) => ok(name === 'supervisor' ? role : null),
  })
  const made = await tasks.createTask(
    {
      goal: '看一下进度',
      workspace: GUARD_WS,
      role: 'supervisor',
      executor: 'claude-sdk',
      idempotency_key: `supervisor:${GUARD_WS}:1`,
      inputs: { wake: { origin: 'instruction', generation: 1, events: [] } },
    },
    {
      actor: 'hub',
      origin: 'instruction',
      withCreated: (id): EventInput[] => [
        {
          type: 'supervisor.wake_started',
          task_id: id,
          workspace: GUARD_WS,
          payload: {
            task_id: id,
            workspace: GUARD_WS,
            origin: 'instruction',
            events: [],
            generation: 1,
          },
        },
      ],
    },
  )
  if (!made.ok) throw new Error(`${made.error.code}: ${made.error.message}`)
}

export async function startGuardHub(roots: string[]): Promise<GuardHub> {
  const home = await roleHome(roots, 'raindown-guard-')
  writeSupervisorRoles(home)
  // 唤醒令牌需要启用 supervisor 的项目（登记一个仓库作为工作目录）。
  const repo = mkdtempSync(join(tmpdir(), 'raindown-guard-repo-'))
  roots.push(repo)
  writeFileSync(
    join(home, 'config', 'workspaces', 'demo.yaml'),
    `id: demo\nkind: product\nname: demo\ndescription: 测试\nrepos: [${JSON.stringify(repo)}]\n`,
  )
  writeFileSync(
    join(home, 'config', 'roles', 'dev.yaml'),
    'name: dev\nexecutor: fake\nprompt: 测试\n',
  )
  // 角色开了建任务、提建议、往数据源写数据、查数据的能力：守卫表里这几格验角色成功（add-role-claims 第 5 节、
  // add-observations-and-triage 第 2、6 节）。
  writePrincipal(home, GUARD_ROLE, {
    name: '自动评审',
    kind: 'automated',
    can: ['task_create', 'task_propose', 'data_put', 'data_query'],
  })
  // 接入密钥的数据源：角色 bot 在写入名单里。
  mkdirSync(join(home, 'config', 'sources'), { recursive: true })
  writeFileSync(
    join(home, 'config', 'sources', `${GUARD_KEY_SOURCE.id}.yaml`),
    `name: 站点\nworkspace: ${GUARD_KEY_SOURCE.workspace}\norigin: ${GUARD_KEY_SOURCE.origin}\nwriters: [${GUARD_ROLE}]\n`,
  )
  writeFileSync(
    join(home, 'config', 'sources', `${GUARD_PROBE_SOURCE}.yaml`),
    `name: 守卫探测\nworkspace: ${GUARD_WS}\norigin: internal\nprobe:\n  url: http://127.0.0.1:1/healthz\n  every_minutes: 1440\n`,
  )
  writeFileSync(
    join(home, 'config', 'deliverables', `${GUARD_PROBE_DELIVERABLE}.yaml`),
    [
      'title: 守卫取证',
      'fields:',
      '  - { name: output, label: 产出, type: text }',
      'checks:',
      '  - { checker: required_fields, params: { fields: [output] } }',
      `  - { checker: hub_probe, params: { source: ${GUARD_PROBE_SOURCE} } }`,
      '',
    ].join('\n'),
  )
  writePrincipal(home, GUARD_WAKE_ROLE, {
    name: '收通知的',
    kind: 'automated',
    wake: { command: ['/usr/bin/true'], pickup_minutes: 15 },
  })
  writeRegistry(home, [
    roleRecord(2, GUARD_ROLE, 'automated'),
    {
      id: 'tok_00000000b0b0',
      actor: 'codex',
      sha256: (await import('../src/index.ts')).sha256Hex(boundSecret),
      issued_at: '2026-12-01T00:00:00.000Z',
      last_used_at: null,
      revoked_at: null,
    },
    {
      id: GUARD_KEY_ID,
      actor: `key:${GUARD_KEY_ID}`,
      sha256: (await import('../src/index.ts')).sha256Hex(keySecret),
      issued_at: '2026-12-01T00:00:00.000Z',
      last_used_at: null,
      revoked_at: null,
      source: { ...GUARD_KEY_SOURCE },
    },
  ])
  // 一份已判的成效（add-decision-outcomes 第 6 节）：启动前直接写进账本，成效接口本人那格读得到。
  const seeded = await openLedger(raindownPaths(home).ledgerDb)
  const outcome = seedOutcome(seeded, {
    fixed: fixedOf({ judge_on: '2026-12-23' }),
    tallies: [tallied({ date: '2026-12-22', counted: 100, bad: 1 })],
    judged: { record: 'oc-0123456789ab', verdict: 'met', judged_on: '2026-12-23' },
  })
  await seedWakeTask(seeded)
  seeded.close()
  // 网络入口交给角色服务的次数：被拒的格子断言它不变（add-bot-access D3）。
  let handled = 0
  let internal = 0
  // 试一次叫醒的发送入口换成计数的替身：只验到达，真实发送见 role-wake-test.test.ts。
  let wakeTests = 0
  const traces: McpEntryTrace[] = []
  let evidence: EvidenceService | undefined
  const started = await runHub({
    home,
    port: 0,
    logger: { info() {}, warn() {} },
    secrets: { watch: false },
    inbox: { watch: false },
    probe: {
      onReady: (s) => {
        evidence = s.evidence
      },
    },
    wakeTest: async () => {
      wakeTests++
      return { status: 'done', method: 'command', result: 'ok', duration_ms: 1 }
    },
    mcpEntry: {
      handle: (request, opts) => {
        handled++
        return handleRoleMcpHttp(request, opts)
      },
      internalFetch: (request, next) => {
        internal++
        return next(request)
      },
      trace: (record) => {
        traces.push(record)
      },
    },
  })
  if (!started.ok) throw new Error(started.error.message)
  const hub = started.data
  const userToken = readFileSync(raindownPaths(home).hubToken, 'utf8').trim()
  const raw = async (
    path: string,
    token: string | null,
    o: {
      method?: string
      body?: unknown
      raw?: string
      actor?: string
      headers?: Record<string, string>
    } = {},
  ): Promise<Reply> => {
    const method = o.method ?? (o.body === undefined && o.raw === undefined ? 'GET' : 'POST')
    const res = await fetch(`${hub.url}${path}`, {
      method,
      redirect: 'manual',
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(o.actor ? { 'X-Raindown-Actor': o.actor } : {}),
        'Content-Type': 'application/json',
        ...o.headers,
      },
      ...(method === 'POST' ? { body: o.raw ?? JSON.stringify(o.body ?? {}) } : {}),
    })
    // 事件流是长连接：只看状态，不读正文。
    if (res.headers.get('content-type')?.startsWith('text/event-stream')) {
      await res.body?.cancel()
      return { status: res.status, body: {}, text: '' }
    }
    const text = await res.text()
    let body: Reply['body'] = {}
    try {
      body = JSON.parse(text)
    } catch {
      // 事件流等
    }
    return { status: res.status, body, text }
  }
  const user = (path: string, body?: unknown) =>
    raw(path, userToken, body === undefined ? {} : { body })
  const must = async (r: Promise<Reply>, status: number[] = [200, 201]) => {
    const got = await r
    if (!status.includes(got.status)) throw new Error(`${got.status} ${got.text}`)
    return got.body.data
  }
  const nodeToken = (await must(user('/v1/hub/tokens', { actor: 'node:n-guard' }))).secret as string
  const newManaged = async (ws = GUARD_WS) =>
    (
      await must(
        user('/v1/tasks', {
          goal: '托管任务',
          workspace: ws,
          role: 'dev',
          executor: 'fake',
          idempotency_key: `m-${Math.random()}`,
        }),
      )
    ).task.id as string
  const newDelivery = async (ws = GUARD_WS, deliverable?: string) =>
    (
      await must(
        user('/v1/delivery-tasks', {
          goal: '整理周报',
          workspace: ws,
          ...(deliverable === undefined ? {} : { deliverable }),
        }),
      )
    ).task.id as string
  // 派工令牌：节点领到的托管任务。
  const dispatchTask = await newManaged()
  await must(
    user('/v1/nodes', {
      node_id: 'n-fake',
      hostname: 'h',
      version: '0',
      capabilities: ['executor:fake'],
    }),
  )
  const fake = await must(
    user('/v1/leases', { node_id: 'n-fake', capabilities: ['executor:fake'], wait_s: 0 }),
  )
  const dispatch = fake.lease.dispatch_token as string
  // 唤醒令牌：节点领到启动前写进账本的那张唤醒任务。
  await must(
    user('/v1/nodes', {
      node_id: 'n-sup',
      hostname: 'h',
      version: '0',
      capabilities: ['executor:claude-sdk'],
    }),
  )
  const sup = await must(
    user('/v1/leases', { node_id: 'n-sup', capabilities: ['executor:claude-sdk'], wait_s: 0 }),
  )
  const wake = sup.lease.wake_token as string
  const tokens: Record<CallerName, string | null> = {
    user: userToken,
    downgraded: userToken,
    bound: boundSecret,
    node: nodeToken,
    wake,
    task: dispatch,
    role: roleSecret(2),
    key: keySecret,
    none: null,
  }
  const call: GuardHub['call'] = (path, caller, o = {}) =>
    raw(path, tokens[caller], { ...o, ...(caller === 'downgraded' ? { actor: 'claude' } : {}) })
  const claim = async (id: string) =>
    (await must(user(`/v1/tasks/${id}/claim`, {}))).claim.claim_id as string
  const roleClaim = async (id: string) =>
    (await must(raw(`/v1/tasks/${id}/claim`, tokens.role, { body: {} }))).claim.claim_id as string
  const submitted = async (ws = GUARD_WS, deliverable?: string) => {
    const id = await newDelivery(ws, deliverable)
    const c = await claim(id)
    const r = await must(
      user(`/v1/tasks/${id}/report`, {
        claim_id: c,
        status: 'ready',
        summary: '整理好了',
        fields: { output: '周报正文' },
      }),
    )
    return { id, claim: c, submission: r.submission.submission_id as string }
  }
  return {
    hub,
    home,
    tokens,
    call,
    mcpHandled: () => handled,
    mcpInternal: () => internal,
    mcpTraces: () => [...traces],
    wakeTested: () => wakeTests,
    user,
    seq: async () => (await raw('/v1/health', null)).body.data.ledger_seq as number,
    newDelivery,
    newManaged,
    claim,
    roleClaim,
    submitted,
    evidenceIdle: async () => {
      await evidence?.idle()
    },
    suggested: async () =>
      (
        await must(
          raw('/v1/suggestions', tokens.role, {
            body: {
              workspace: GUARD_WS,
              kind: 'task',
              task: { goal: '把健康检查超时从 2 秒调到 5 秒' },
              why: '连续失败',
              touches: ['config'],
            },
          }),
        )
      ).suggestion.id as string,
    outcome,
    wakeTask: sup.lease.task_id as string,
    dispatchTask,
  }
}

/**
 * 按接口的信封取一格的结果（add-bot-access D4"守卫测试按三种信封各自取码"）：
 * - `/v1` 信封（缺省）：状态码，有 `error.code` 时加上它；
 * - `envelope: 'mcp'`：入口与认证层的错误同样是 `/v1` 信封；HTTP 200 时取 JSON-RPC 的数字错误码
 *   （`200 jsonrpc -32601`），或工具结果 `isError` 正文里的 `error.code`（`200 tool not_found`），都没有就只记状态码。
 */
export function cellOf(def: EndpointDef, r: Pick<Reply, 'status' | 'body'>): string {
  const code = r.body?.error?.code
  if (typeof code === 'string') return `${r.status} ${code}`
  if (def.envelope !== 'mcp' || r.status !== 200) return `${r.status}`
  if (typeof code === 'number') return `${r.status} jsonrpc ${code}`
  const result = r.body?.result
  if (result?.isError === true) {
    const text = result.content?.find((c: { type?: string }) => c.type === 'text')?.text
    let tool: unknown
    try {
      tool = JSON.parse(typeof text === 'string' ? text : '')?.error?.code
    } catch {
      tool = undefined
    }
    return `${r.status} tool ${typeof tool === 'string' ? tool : 'unknown'}`
  }
  return `${r.status}`
}

export const pathFor = (name: EndpointName, params: Record<string, string>) =>
  fillPath(ENDPOINTS[name].path, params)

export { credId }
