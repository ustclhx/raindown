import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { readRaindownEnv } from '../env.ts'
import { raindownPaths } from '../home.ts'
import type { InboxActRequest, inboxListQuery } from '../inbox/schema.ts'
import { fillPath, pathParamNames } from '../ledger/common.ts'
import type { UnsubscribeTaskRequest } from '../ledger/pr-subscription.ts'
import {
  type AskUserRequest,
  type BriefUpdateRequest,
  type CancelTaskRequest,
  CREDENTIAL_MISSING,
  CREDENTIAL_MISSING_MESSAGE,
  type CreateDeliveryTaskRequest,
  type CreateTaskRequest,
  compatibleTaskShowResponse,
  type DecisionReviewRequest,
  ENDPOINTS,
  type EndpointDef,
  errorBody,
  HEADERS,
  type HealthData,
  HUB_UNAVAILABLE,
  type HubStatusData,
  type IssueTokenRequest,
  type listTasksQuery,
  type MergeRequestRequest,
  okBody,
  type PatrolReportRequest,
  type PolicyCheckRequest,
  type ReplyTaskRequest,
  type RetryTaskRequest,
  type RoleClaimTaskData,
  type RoleCreateTaskData,
  roleClaimTaskData,
  roleCreateTaskData,
  type roleListTasksQuery,
  type ShowTaskData,
  type ShowTaskQuery,
  type TaskProposeRequest,
  type TaskRespondRequest,
  type TaskShowResponse,
  type TelegramLinkCodeRequest,
} from '../ledger/protocol.ts'
import type { SupervisorWakeRequest } from '../ledger/supervisor-api.ts'
import type { NetworkChannel, OpBinding } from '../ops/operation.ts'
import {
  type BriefHistoryPage,
  briefHistoryPageSchema,
  type TaskBrief,
  taskBriefSchema,
} from '../principals/brief.ts'
import { ROLE_TOKEN_PREFIX } from '../principals/types.ts'
import {
  type RoleTaskContract,
  type RoleTaskListData,
  type RoleTaskShowData,
  roleTaskContract,
  roleTaskListData,
} from '../principals/visibility.ts'
import { fail, ok, type Result } from '../result.ts'
import { loadHubConfig, resolveHubUrl } from './config.ts'

export interface HubClientOptions {
  home: string
  /** 写入 `X-Raindown-Actor`。user token 可以借此降级；绑定 token 必须与绑定身份一致。 */
  actor: string
  /**
   * 显式的中枢 token。缺省时依次取 `RAINDOWN_LEASE_TOKEN_FILE`（worker 派工）、`RAINDOWN_HUB_TOKEN_FILE` 指向的文件（supervisor 唤醒的
   * MCP 进程，见 add-m1-supervisor D6）、`RAINDOWN_HUB_TOKEN`（例如签发给某个 AI 的绑定 token），
   * 最后取 `state/hub.token`（user token）。角色会话不用这一串，见 `binding`。
   */
  token?: string
  /**
   * 会话绑定（操作把整个 `OpContext` 传进来）。角色会话（`kind: 'role'`，add-role-claims D7）
   * 只用 `RAINDOWN_HUB_TOKEN_FILE` 里的角色凭据，忽略 `token` 与其他一切凭据来源，见 `roleCredential`；
   * 带网络通道（`channel`，add-bot-access D2）的角色会话只用通道，不读任何文件、环境变量或配置。
   */
  binding?: OpBinding
  /** 默认 5 秒；覆盖整个 HTTP 请求与响应体读取。 */
  timeoutMs?: number
  /** 常驻服务只检查本目录配置的中枢，不使用当前终端的派工地址和凭据。 */
  localUser?: boolean
  fetch?: (request: Request) => Promise<Response>
}

export type HubStatus = HealthData & {
  pid: number | null
  schedules: HubStatusData['schedules']
  last_backup: HubStatusData['last_backup']
  secrets?: HubStatusData['secrets']
  wake_secrets?: HubStatusData['wake_secrets']
  role_conflicts?: HubStatusData['role_conflicts']
  policies?: HubStatusData['policies']
  channels?: HubStatusData['channels']
  pr_watch?: HubStatusData['pr_watch']
}

/**
 * `HubClient` 能请求的 JSON 接口：去掉事件流（`stream: 'sse'`）和 MCP 网络入口（`envelope: 'mcp'`，
 * add-bot-access D17）。泛型版本供测试用夹具接口验证排除规则。
 */
export type JsonEndpointOf<E extends Readonly<Record<string, EndpointDef>>> = {
  [N in keyof E & string]: E[N] extends { stream: 'sse' } | { envelope: 'mcp' } ? never : N
}[keyof E & string]
export type JsonEndpoint = JsonEndpointOf<typeof ENDPOINTS>
type ResponseData<N extends JsonEndpoint> = z.infer<(typeof ENDPOINTS)[N]['response']>
/** 进程以绑定 token 访问中枢时设置的环境变量（design D9）。 */
export const HUB_TOKEN_ENV = 'RAINDOWN_HUB_TOKEN'
/**
 * 进程从文件读取中枢 token 时设置的环境变量（add-m1-supervisor D6；优先于 `RAINDOWN_HUB_TOKEN`）：
 * 节点把唤醒绑定 token 写进 `state/wake/<task>.token`，只把路径交给 MCP 进程，token 本身不进 argv 与 env。
 */
export const HUB_TOKEN_FILE_ENV = 'RAINDOWN_HUB_TOKEN_FILE'
/** worker 派工凭证的文件路径；优先于通用中枢凭证，读取失败时不降级。 */
export const LEASE_TOKEN_FILE_ENV = 'RAINDOWN_LEASE_TOKEN_FILE'
/**
 * 节点随派工令牌交给受管 MCP 的中枢地址（不是凭证；add-worker-credential-isolation D2、D3）。
 * 只在任务绑定会话（设置了 `RAINDOWN_LEASE_TOKEN_FILE`）中使用：worker 侧不读 `config/hub.yaml`，
 * 隔离后 `config/` 对 worker 不可读。无绑定与唤醒绑定仍按 `config/hub.yaml` 解析。
 */
export const HUB_URL_ENV = 'RAINDOWN_HUB_URL'

/** 任务绑定会话的中枢地址：只接受 http(s) 地址；不合法时返回 undefined（回退到配置）。 */
export function leaseHubUrl(): string | undefined {
  if (!readRaindownEnv(LEASE_TOKEN_FILE_ENV)) return undefined
  const raw = readRaindownEnv(HUB_URL_ENV)
  if (!raw) return undefined
  try {
    const url = new URL(raw)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    return raw.replace(/\/+$/, '')
  } catch {
    return undefined
  }
}

/**
 * 角色会话的凭据（D7）：直接读 `process.env.RAINDOWN_HUB_TOKEN_FILE`（不经 `FLOW_*` 回退），每次现读、
 * 不缓存。变量没设、文件不存在、为空、读不出，或内容不是 `fhr_` 开头的角色凭据，都是本地
 * `credential_missing`：不发请求，也不改用任何别的凭据。
 */
async function roleCredential(): Promise<Result<string>> {
  const missing = () => fail('failure', CREDENTIAL_MISSING, CREDENTIAL_MISSING_MESSAGE)
  const file = process.env[HUB_TOKEN_FILE_ENV]?.trim()
  if (!file) return missing()
  let token: string
  try {
    token = (await readFile(file, 'utf8')).trim()
  } catch {
    return missing()
  }
  if (!token.startsWith(ROLE_TOKEN_PREFIX)) return missing()
  return ok(token)
}

const unavailable = () =>
  fail('retryable', HUB_UNAVAILABLE, '无法连接中枢，请运行 raindown daemon status 检查')
/** 网络通道的固定说明（add-bot-access D4 出错映射 ①②）：不转交中枢内部的说明。 */
export const NETWORK_UNAVAILABLE_MESSAGE = '中枢这次没有及时处理，请先查任务状态再决定是否重做'
export const NETWORK_INTERNAL_MESSAGE = '中枢内部出错'
const networkUnavailable = () => fail('retryable', HUB_UNAVAILABLE, NETWORK_UNAVAILABLE_MESSAGE)
/** 网络通道的基地址：请求不出进程，地址只用来组装路径。 */
const NETWORK_BASE = 'http://127.0.0.1'

/**
 * 和超时信号竞速（add-bot-access D2）：进程内的 `app.fetch` 不看请求上的信号，挂住的处理不会自己结束，
 * 所以等响应、读响应体两步都要与同一个信号比快。信号先到就按超时返回；落后的一方稍后完成或失败都被丢弃
 * （先挂上空的失败处理，不留未处理的拒绝）。
 */
function race<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  work.catch(() => {})
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      },
    )
  })
}
const invalidResponse = () => fail('failure', 'invalid_hub_response', '中枢响应不符合协议')
const isMissing = (err: unknown) => (err as NodeJS.ErrnoException).code === 'ENOENT'

/** `state/hub.pid` 里记的中枢进程号；没有这个文件时返回 null，读不出或格式不对时抛出。 */
export async function readHubPid(home: string): Promise<number | null> {
  try {
    return z
      .object({ pid: z.number().int().positive() })
      .parse(JSON.parse(await readFile(raindownPaths(home).hubPid, 'utf8'))).pid
  } catch (err) {
    if (isMissing(err)) return null
    throw err
  }
}

/** 任务与中枢管理共用的 HTTP 客户端；不打开账本，操作者随每个请求传递。 */
export class HubClient {
  constructor(private readonly options: HubClientOptions) {}

  /**
   * `params` 是路径参数：字符串表示唯一的 `:id`，多个参数传对象（例如 `{ id, run }`），值会做 URL 编码。
   */
  async request<N extends JsonEndpoint>(
    name: N,
    input?: unknown,
    params?: string | Readonly<Record<string, string>>,
  ): Promise<Result<ResponseData<N>>> {
    const schema = name === 'tasks-show' ? compatibleTaskShowResponse : ENDPOINTS[name].response
    return this.send(name, input, params, schema as unknown as z.ZodType<ResponseData<N>>)
  }

  /** 发请求并按调用方指定的响应模式解码；不按响应内容猜模式。 */
  private async send<T>(
    name: JsonEndpoint,
    input: unknown,
    params: string | Readonly<Record<string, string>> | undefined,
    schema: z.ZodType<T>,
  ): Promise<Result<T>> {
    const endpoint = ENDPOINTS[name]
    // 字符串形式沿用原语义：省略编号时请求空路径段，由中枢返回失败。对象形式缺参属于用法错误，不发请求。
    const pathParams = typeof params === 'object' ? params : { id: params ?? '' }
    const missing = pathParamNames(endpoint.path).filter((key) => !Object.hasOwn(pathParams, key))
    if (missing.length > 0) {
      return fail('usage', 'invalid_arguments', `接口路径缺少参数：${missing.join('、')}`)
    }
    const binding = this.options.binding?.kind === 'role' ? this.options.binding : undefined
    // 网络入口（add-bot-access D2）：先看通道，在任何读取之前；有通道就只用它。
    if (binding?.channel) {
      return this.exchange(
        endpoint,
        input,
        pathParams,
        schema,
        NETWORK_BASE,
        {
          [HEADERS.authorization]: `Bearer ${binding.channel.bearer}`,
          [HEADERS.expectRole]: binding.role,
        },
        binding.channel,
      )
    }
    if (binding !== undefined)
      return this.sendAsRole(binding.role, endpoint, input, pathParams, schema)
    let base = this.options.localUser ? undefined : leaseHubUrl()
    if (base === undefined) {
      const config = await loadHubConfig(this.options.home)
      if (!config.ok) return config
      base = resolveHubUrl(config.data)
    }
    let token: string | undefined
    if (endpoint.auth) {
      token = this.options.token?.trim() || undefined
      const tokenFile = this.options.localUser
        ? undefined
        : (readRaindownEnv(LEASE_TOKEN_FILE_ENV) ?? readRaindownEnv(HUB_TOKEN_FILE_ENV))
      if (token === undefined && tokenFile) {
        // 指定了 token 文件就只用它：读不到时失败，不回退到 user token。
        try {
          token = (await readFile(tokenFile, 'utf8')).trim()
        } catch (err) {
          if (isMissing(err))
            return fail('failure', 'token_file_missing', '中枢 token 文件不存在（派工可能已结束）')
          return fail('failure', 'read_failed', '无法读取中枢 token 文件')
        }
        if (!token) return fail('failure', 'token_file_missing', '中枢 token 文件为空')
      }
      if (!this.options.localUser) token ??= readRaindownEnv(HUB_TOKEN_ENV)
      if (token === undefined) {
        try {
          token = (await readFile(raindownPaths(this.options.home).hubToken, 'utf8')).trim()
        } catch (err) {
          if (isMissing(err)) return unavailable()
          return fail('failure', 'read_failed', '无法读取中枢 token 文件')
        }
      }
      if (!token) return unavailable()
    }
    return this.exchange(endpoint, input, pathParams, schema, base, {
      ...(token ? { [HEADERS.authorization]: `Bearer ${token}` } : {}),
      [HEADERS.actor]: this.options.actor,
    })
  }

  /**
   * 角色会话发请求（D7）：先取角色凭据（缺了不发请求），中枢地址只取 `config/hub.yaml`，
   * 只带预期角色头、不带声明身份的头。
   */
  private async sendAsRole<T>(
    role: string,
    endpoint: (typeof ENDPOINTS)[JsonEndpoint],
    input: unknown,
    pathParams: Readonly<Record<string, string>>,
    schema: z.ZodType<T>,
  ): Promise<Result<T>> {
    const token = await roleCredential()
    if (!token.ok) return token
    const config = await loadHubConfig(this.options.home)
    if (!config.ok) return config
    return this.exchange(endpoint, input, pathParams, schema, resolveHubUrl(config.data), {
      [HEADERS.authorization]: `Bearer ${token.data}`,
      [HEADERS.expectRole]: role,
    })
  }

  /** 组装请求、发出并按调用方指定的响应模式解码。 */
  private async exchange<T>(
    endpoint: (typeof ENDPOINTS)[JsonEndpoint],
    input: unknown,
    pathParams: Readonly<Record<string, string>>,
    schema: z.ZodType<T>,
    base: string,
    headers: Record<string, string>,
    channel?: NetworkChannel,
  ): Promise<Result<T>> {
    const url = new URL(fillPath(endpoint.path, pathParams), base)
    if (endpoint.method === 'GET' && input) {
      for (const [key, value] of Object.entries(input)) {
        if (value === undefined) continue
        // 查询串只放标量；对象（例如历史翻页的 next）要先按协议拆成标量（historyCursorQuery），
        // 否则会被写成 [object Object]（add-role-claims D8）。
        if (value !== null && typeof value === 'object') {
          return fail('usage', 'invalid_arguments', `查询参数 ${key} 不能是对象，请拆成单独的参数`)
        }
        url.searchParams.set(key, String(value))
      }
    }
    const signal = AbortSignal.timeout(this.options.timeoutMs ?? 5000)
    let text: string
    let response: Response
    try {
      const request = new Request(url.toString(), {
        method: endpoint.method,
        headers: { ...headers, 'Content-Type': 'application/json' },
        ...(endpoint.method === 'POST' ? { body: JSON.stringify(input ?? {}) } : {}),
        signal,
      })
      if (channel) {
        // 网络通道：等响应、读响应体都和同一个信号竞速，第二步只剩第一步用剩的时长。
        response = await race(channel.fetch(request), signal)
        text = await race(response.text(), signal)
      } else {
        response = await (this.options.fetch ?? fetch)(request)
        text = await response.text()
      }
    } catch {
      return channel ? networkUnavailable() : unavailable()
    }
    // 网络通道下中枢内部出错（500）只给固定说明，不转交内部说明（D4 映射 ②）。
    if (channel && response.status === 500) {
      return fail('failure', 'internal_error', NETWORK_INTERNAL_MESSAGE)
    }
    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      return invalidResponse()
    }
    const error = errorBody.safeParse(body)
    if (error.success) {
      const { kind, code, message, details } = error.data.error
      return fail(kind, code, message, details)
    }
    const parsed = okBody(schema).safeParse(body)
    if (!response.ok || !parsed.success) return invalidResponse()
    return ok(parsed.data.data as T)
  }

  createTask(input: CreateTaskRequest) {
    return this.request('tasks-create', input)
  }
  listTasks(input: z.input<typeof listTasksQuery> = {}) {
    return this.request('tasks-list', input)
  }
  showTask(id: string): Promise<Result<ShowTaskData>>
  showTask(id: string, query: ShowTaskQuery): Promise<Result<TaskShowResponse>>
  showTask(id: string, query?: ShowTaskQuery): Promise<Result<TaskShowResponse>> {
    return this.request('tasks-show', query, id)
  }
  /** 角色读任务列表（add-role-claims D6、D8）：精简列表项与分页信息。 */
  listRoleTasks(input: z.input<typeof roleListTasksQuery> = {}): Promise<Result<RoleTaskListData>> {
    return this.send('tasks-list', input, undefined, roleTaskListData)
  }
  /**
   * 角色读任务详情（D8）：不带 section 是任务说明；`history` 是历史分页（续页把上一页交给
   * `historyCursorQuery` 得到三个标量）；`contract` 是目标、上下文与约定。按请求的读法选响应模式。
   */
  showRoleTask(id: string): Promise<Result<TaskBrief>>
  showRoleTask(
    id: string,
    query: { section: 'history'; until_seq?: number; seq?: number; part?: number },
  ): Promise<Result<BriefHistoryPage>>
  showRoleTask(id: string, query: { section: 'contract' }): Promise<Result<RoleTaskContract>>
  showRoleTask(
    id: string,
    query: {
      section?: 'history' | 'contract'
      until_seq?: number
      seq?: number
      part?: number
    } = {},
  ): Promise<Result<RoleTaskShowData>> {
    const schema =
      query.section === 'history'
        ? briefHistoryPageSchema
        : query.section === 'contract'
          ? roleTaskContract
          : taskBriefSchema
    return this.send('tasks-show', query, id, schema as z.ZodType<RoleTaskShowData>)
  }
  /**
   * 角色建交付任务（add-role-claims D6、D9）：返回不含授权依据、幂等键是原键的任务。
   * 本人与其他身份用 `request('delivery-tasks-create', …)`，返回完整任务。
   */
  createRoleDeliveryTask(input: CreateDeliveryTaskRequest): Promise<Result<RoleCreateTaskData>> {
    return this.send('delivery-tasks-create', input, undefined, roleCreateTaskData)
  }
  /** 角色领取（D16）：领取、是否新领取与任务说明。本人用 `request('tasks-claim', …)`。 */
  claimRoleTask(id: string): Promise<Result<RoleClaimTaskData>> {
    return this.send('tasks-claim', {}, id, roleClaimTaskData)
  }
  getEvent(seq: number) {
    return this.request('events-get', undefined, String(seq))
  }
  cancelTask(id: string, input: CancelTaskRequest = {}) {
    return this.request('tasks-cancel', input, id)
  }
  retryTask(id: string, input: RetryTaskRequest = {}) {
    return this.request('tasks-retry', input, id)
  }
  unsubscribeTask(id: string, input: UnsubscribeTaskRequest) {
    return this.request('tasks-unsubscribe', input, id)
  }
  replyTask(id: string, input: ReplyTaskRequest) {
    return this.request('tasks-reply', input, id)
  }
  updateBrief(input: BriefUpdateRequest) {
    return this.request('briefs-update', input)
  }
  briefContext(workspace: string) {
    return this.request('briefs-context', { workspace })
  }
  askUser(input: AskUserRequest) {
    return this.request('supervisor-ask', input)
  }
  reportPatrol(input: PatrolReportRequest) {
    return this.request('supervisor-patrol-report', input)
  }
  proposeTask(input: TaskProposeRequest) {
    return this.request('task-proposals-create', input)
  }
  reviewDecision(input: DecisionReviewRequest) {
    return this.request('decisions-review', input)
  }
  requestMerge(input: MergeRequestRequest) {
    return this.request('merge-requests-create', input)
  }
  respondTask(input: TaskRespondRequest) {
    return this.request('supervisor-respond', input)
  }
  listInbox(input: z.input<typeof inboxListQuery> = {}) {
    return this.request('inbox-list', input)
  }
  actInbox(id: string, input: InboxActRequest) {
    return this.request('inbox-act', input, id)
  }
  checkPolicy(input: PolicyCheckRequest) {
    return this.request('policy-check', input)
  }
  health() {
    return this.request('health')
  }
  rebuild() {
    return this.request('hub-rebuild')
  }
  issueToken(input: IssueTokenRequest) {
    return this.request('hub-tokens-issue', input)
  }
  listTokens() {
    return this.request('hub-tokens-list')
  }
  revokeToken(id: string) {
    return this.request('hub-tokens-revoke', {}, id)
  }
  uiLoginCode() {
    return this.request('ui-login-code', {})
  }
  telegramLinkCode(input: TelegramLinkCodeRequest = {}) {
    return this.request('telegram-link-code', input)
  }
  telegramUnlink() {
    return this.request('telegram-unlink', {})
  }
  /** `raindown ask` / `raindown supervisor wake`（仅 user）。 */
  supervisorWake(input: SupervisorWakeRequest) {
    return this.request('supervisor-wake', input)
  }
  /** `raindown supervisor status`（仅 user）。 */
  supervisorStatus(input: { workspace?: string } = {}) {
    return this.request('supervisor-status', input)
  }

  /** `raindown supervisor report`（D10，tasks 7.4）：observe 一致率、卡住 basis 与未执行的自主动作。 */
  supervisorReport(input: { workspace?: string; since?: string; until?: string } = {}) {
    return this.request('supervisor-report', input)
  }

  /** 旧中枢没有 status 路由时，用 health 加本地文件补足可观测信息。 */
  async status(): Promise<Result<HubStatus>> {
    const status = await this.request('hub-status')
    if (status.ok || status.error.code !== 'not_found') return status
    const health = await this.health()
    if (!health.ok) return health
    const paths = raindownPaths(this.options.home)
    try {
      const pid = await readHubPid(this.options.home)
      let names: string[] = []
      try {
        names = await readdir(paths.backups)
      } catch (err) {
        if (!isMissing(err)) throw err
      }
      const backups = await Promise.all(
        names.map(async (name) => {
          const path = join(paths.backups, name)
          const info = await stat(path)
          return info.isFile() ? { path, at: info.mtime.toISOString() } : null
        }),
      )
      const latest = backups.filter((b) => b !== null).sort((a, b) => b.at.localeCompare(a.at))[0]
      return ok({
        ...health.data,
        pid,
        schedules: { loaded: 0, errors: [] },
        last_backup: latest ?? null,
      })
    } catch {
      return fail('failure', 'read_failed', '无法读取中枢状态文件')
    }
  }
}
