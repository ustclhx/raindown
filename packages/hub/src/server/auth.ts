import { createHash, timingSafeEqual } from 'node:crypto'
import {
  ACTOR_RE,
  ENDPOINTS,
  type EndpointDef,
  type EndpointName,
  fail,
  fillPath,
  HEADERS,
  isHttpDeclarableActor,
  isHubIssuedActor,
  isNodeActor,
  matchPath,
  ok,
  type PathMatch,
  type Principal,
  type ProtocolErrorCode,
  type Result,
  type RoleCredential,
  routeKey,
  type TokenSourceRef,
  USER_ACTOR,
} from '@raindown/core'
import type { Context, MiddlewareHandler } from 'hono'
import { matchedRoutes } from 'hono/route'
import { COMPOSED_HANDLER } from 'hono/utils/constants'
import { errorResponse } from '../app.ts'
import type { TaskCaller, TaskTokenAuthority } from './lease-tokens.ts'
import type { BoundTokenLookup } from './tokens.ts'
import type { WakeCaller, WakeTokenAuthority } from './wake-tokens.ts'

/**
 * 请求的认证方式：user token（`state/hub.token`）、绑定 token、唤醒绑定 token（D6）、派工凭证，
 * 角色凭据（add-role-claims D4：认出带 `role` 的登记记录后，现读角色文件得到的角色与凭据），
 * 以及接入密钥（add-observations-and-triage D4：认出带 `source` 的登记记录，只能往自己的数据源写数据）。
 */
/** 角色凭据的认证结果：现读的角色与认证出的凭据。 */
export type RoleAuth = { kind: 'role'; principal: Principal; credential: RoleCredential }

export type AuthInfo =
  | { kind: 'user' }
  | { kind: 'bound'; token_id: string }
  | RoleAuth
  | { kind: 'key'; token_id: string; source: TokenSourceRef }
  | { kind: 'wake'; wake: WakeCaller }
  | { kind: 'task'; task: TaskCaller }
  | { kind: 'none' }

// 子应用无需额外的 Hono 泛型即可读取已校验的审计身份。
declare module 'hono' {
  interface ContextVariableMap {
    actor: string
    auth: AuthInfo
    /** 角色凭据才有：按认证认定的凭据编号重新读角色文件、查登记表（见下文 `recheck`）。 */
    roleRecheck: () => Promise<Result<RoleAuth>>
  }
}

/**
 * 中间件按处理器身份登记在这里（add-role-claims D4）：`app.use(...)` 注册时包一层 `asMiddleware`，
 * `userOnly()` 与 `endpointGuard()` 工厂返回前自己登记。挂载守卫（`test/route-registry.test.ts`）
 * 和第 2 节请求到达时的角色鉴权都靠它从路由里去掉中间件，不按 ALL、通配路径或子应用整类忽略：
 * 没登记的 `use` 会作为一条没归类的路由被守卫拦下。
 */
const MIDDLEWARE = new WeakSet<object>()

/** 登记一个中间件并原样返回：`app.use(path, asMiddleware(handler))`。 */
export function asMiddleware<T extends MiddlewareHandler>(handler: T): T {
  MIDDLEWARE.add(handler)
  return handler
}

/**
 * 子应用设了 `onError` 时，Hono 挂载它的路由会把处理器包一层，原处理器放在 `COMPOSED_HANDLER` 上
 * （任务、节点、主管路由都是这样），所以先取出原处理器再判定。
 */
export function isMiddleware(handler: unknown): boolean {
  if (typeof handler !== 'function') return false
  const inner = (handler as unknown as Record<string, unknown>)[COMPOSED_HANDLER]
  return MIDDLEWARE.has(handler) || (inner !== undefined && isMiddleware(inner))
}

/** 已挂载路由的只读快照：方法、原始路径模板、是不是登记过的中间件。不含处理器本身。 */
export interface MountedRoute {
  readonly method: string
  readonly path: string
  readonly middleware: boolean
}

export function mountedRoutes(
  routes: readonly { method: string; path: string; handler: unknown }[],
): readonly MountedRoute[] {
  return Object.freeze(
    routes.map((r) =>
      Object.freeze({ method: r.method, path: r.path, middleware: isMiddleware(r.handler) }),
    ),
  )
}

/**
 * **只给挂载守卫的静态核对用**：去掉中间件后按方法和统一参数名的模板（`routeKey`，如 `GET /v1/tasks/:`）去重，
 * 用来和登记表比"有没有这条路由"。请求到达时的角色鉴权（第 2 节）不能用它：那里要先按处理器去掉中间件，
 * 再按原始方法和原始模板去重，`/v1/tasks/:id` 与 `/v1/tasks/:task` 同时命中时算两个模板、一律拒绝。
 */
export function staticRouteKeys(routes: readonly MountedRoute[]): string[] {
  const keys = new Set<string>()
  for (const route of routes) {
    if (!route.middleware) keys.add(routeKey(route.method, route.path))
  }
  return [...keys]
}

/** 接口按"方法 原始模板"索引（请求到达时的角色鉴权用，不统一参数名）。 */
export type EndpointIndex = ReadonlyMap<string, { name: string; role: EndpointDef['role'] }>

export function endpointIndex(
  endpoints: Readonly<Record<string, Pick<EndpointDef, 'method' | 'path' | 'role'>>>,
): EndpointIndex {
  return new Map(
    Object.entries(endpoints).map(([name, def]) => [
      `${def.method} ${def.path}`,
      { name, role: def.role },
    ]),
  )
}
const ENDPOINT_INDEX = endpointIndex(ENDPOINTS)

/**
 * 角色凭据在请求到达时、读请求体之前的放行判定（add-role-claims D4）：取本次请求实际匹配到的全部路由，
 * 按处理器身份去掉中间件，再按**原始方法和原始模板**去重；只有恰好剩下一个模板、它登记在 `ENDPOINTS` 里
 * 且为 `scoped` 时返回接口名，否则（没有候选、未登记、多个不同模板同时命中）返回 null。
 * 只看模板集合，与注册顺序无关；同一模板分层注册的处理器只算一次。`index` 只在测试里换成别的接口表。
 */
export function roleRouteDecision(
  c: Context,
  index: EndpointIndex = ENDPOINT_INDEX,
): string | null {
  const templates = new Set<string>()
  for (const route of matchedRoutes(c)) {
    if (!isMiddleware(route.handler)) templates.add(`${route.method} ${route.path}`)
  }
  if (templates.size !== 1) return null
  const hit = index.get([...templates][0] as string)
  return hit?.role === 'scoped' ? hit.name : null
}

/** 接入密钥能调用的接口（add-observations-and-triage D4）：只有往自己的数据源写数据。健康检查不鉴权，在这之前放行。 */
const KEY_ENDPOINTS: readonly string[] = ['data-put']

/**
 * 接入密钥在读请求体之前的放行判定（D4）：与角色凭据同一套"唯一模板"规则，命中的接口必须是 `data-put`，
 * 而且路径逐字是登记表里签发时那个数据源（百分号编码的同名写法不算）；否则返回 false。`index` 只在测试里换成包含未挂载接口的接口表。
 */
export function keyRouteAllowed(
  c: Context,
  source: TokenSourceRef,
  index: EndpointIndex = ENDPOINT_INDEX,
  paths: Readonly<Record<string, string>> = ENDPOINT_PATHS,
): boolean {
  const templates = new Set<string>()
  for (const route of matchedRoutes(c)) {
    if (!isMiddleware(route.handler)) templates.add(`${route.method} ${route.path}`)
  }
  if (templates.size !== 1) return false
  const hit = index.get([...templates][0] as string)
  if (!hit || !KEY_ENDPOINTS.includes(hit.name)) return false
  const path = paths[hit.name]
  if (path === undefined) return false
  const m = matchPath(path, c.req.path)
  // 原始路径要逐字就是签发时那个数据源（`c.req.path` 已解码）：百分号编码的同名写法也拒绝。
  return (
    m?.ok === true &&
    m.params.source === source.id &&
    new URL(c.req.url).pathname === fillPath(path, { source: source.id })
  )
}
const ENDPOINT_PATHS: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(ENDPOINTS).map(([name, def]) => [name, def.path]),
)

const digest = (value: string) => createHash('sha256').update(value).digest()

export interface HubAuthOptions {
  /** user token（`state/hub.token`）。 */
  token?: string
  tokens?: BoundTokenLookup
  /** 唤醒绑定 token（D6）：只有它能认定 `supervisor` 身份。 */
  wakeTokens?: Pick<WakeTokenAuthority, 'authenticate'>
  /** 当前派工绑定的 worker 凭证。 */
  taskTokens?: Pick<TaskTokenAuthority, 'authenticate'>
  /** 某任务未过期的活动租约所属节点 id；用于任务详情与策略检查的 scope 校验。 */
  leaseHolders?: (taskId: string) => readonly string[]
  /**
   * 现读一个角色的文件（add-role-claims D2：每次用角色凭据认证都读，不缓存）。
   * 不提供时角色凭据一律 403 `role_unavailable`。
   */
  principals?: (id: string) => Promise<Result<Principal>>
  /**
   * 这个角色已经固定下来的事实（add-observations-and-triage D11，与角色管理同一个证据入口
   * `principals.evidence`）：角色文件的 `reads_external` 与它不一致时凭据调用 403 `role_unavailable`。
   * 不提供时按这份凭据签发时记下的值核对。
   */
  roleEvidence?: (id: string) => { reads_external: boolean } | null
}

/** node:* 身份可以访问的接口；任务详情与策略检查还要校验任务级 scope。 */
const NODE_ENDPOINTS: readonly EndpointName[] = [
  'policy-check',
  'nodes-register',
  'nodes-isolation-notice',
  'leases-acquire',
  'leases-renew',
  'leases-complete',
  'leases-ack-reply',
]

/** 接口的路径匹配（共用的多参数匹配，参数值已解码）。 */
const matcher = (name: EndpointName) => {
  const { method, path } = ENDPOINTS[name]
  return (c: Context): PathMatch | null =>
    c.req.method === method ? matchPath(path, c.req.path) : null
}
const nodeMatchers = NODE_ENDPOINTS.map((n) => ({ name: n, match: matcher(n) }))
const taskShow = matcher('tasks-show')
const taskReport = matcher('tasks-report')
const eventGet = matcher('events-get')
const policyCheck = matcher('policy-check')
/** 任务绑定的知识读取（add-worker-credential-isolation D3）：范围由路由按凭证的 workspace 计算。 */
const kbReads = (['kb-search', 'kb-get', 'kb-query'] as const).map(matcher)

/** 任务级 scope：user 可调试任意任务；节点只能操作自己持有未过期活动租约的任务。 */
export function checkTaskScope(
  c: Context,
  taskId: string,
  leaseHolders: HubAuthOptions['leaseHolders'],
): Response | null {
  const actor = c.get('actor')
  if (actor === USER_ACTOR) return null
  if (isNodeActor(actor) && leaseHolders?.(taskId).includes(actor.slice('node:'.length)))
    return null
  return errorResponse(c, 'scope_denied', `身份 ${actor} 不能访问该任务`)
}

/**
 * node:* 身份的权限范围：节点协议接口，以及自己持有活动租约任务的详情和策略检查。
 * 策略检查需要先校验请求并查到任务，再在路由中调用 checkTaskScope。
 * 注册与领取时，请求体中的 node_id 必须与身份一致。
 */
async function checkNodeScope(
  c: Context,
  actor: string,
  leaseHolders: HubAuthOptions['leaseHolders'],
): Promise<Response | null> {
  const nodeId = actor.slice('node:'.length)
  const denied = () => errorResponse(c, 'scope_denied', `节点身份 ${actor} 不能访问该接口`)
  const hit = nodeMatchers.find((m) => m.match(c))
  if (hit) {
    if (hit.name === 'nodes-register' || hit.name === 'leases-acquire') {
      let bodyNode: unknown
      try {
        // Hono 缓存请求体，后续路由仍可再次读取。
        bodyNode = (JSON.parse(await c.req.text()) as { node_id?: unknown } | null)?.node_id
      } catch {
        bodyNode = undefined
      }
      if (bodyNode !== undefined && bodyNode !== nodeId) {
        return errorResponse(c, 'scope_denied', `节点身份 ${actor} 不能代表 ${String(bodyNode)}`)
      }
    }
    // 隔离事实上报：路径中的节点必须是本身份。
    if (hit.name === 'nodes-isolation-notice') {
      const m = hit.match(c)
      // 不合法的百分号编码：按身份不符拒绝（审查第二轮：不能是 500）。
      const pathNode = m?.ok ? m.params.id : undefined
      if (pathNode !== nodeId)
        return errorResponse(c, 'scope_denied', `节点身份 ${actor} 只能以自己的节点 id 上报`)
    }
    return null
  }
  const show = taskShow(c)
  if (show) {
    if (!show.ok) return errorResponse(c, 'invalid_arguments', '任务路径编码不合法')
    return checkTaskScope(c, show.params.id as string, leaseHolders)
  }
  return denied()
}

/**
 * 鉴权中间件（hub-daemon "Token 认证"、design D9）。判定表见 `docs/hub-auth.md`：
 *
 * | token                  | X-Raindown-Actor                    | 结果                    |
 * |------------------------|---------------------------------|-------------------------|
 * | 缺失 / 不认识 / 已撤销  | 任意                            | 401 unauthorized        |
 * | 任意有效 token          | 格式不合法                       | 400 invalid_arguments   |
 * | user token             | 缺省、空或 user                  | user                    |
 * | user token             | 保留身份（不分大小写）或 node:*  | 403 reserved_actor      |
 * | user token             | 其他合法身份                     | 该身份（只能降级）        |
 * | 绑定 token             | 与绑定身份不一致（含 user）       | 403 actor_mismatch      |
 * | 绑定 token（node:<id>） | 缺省或一致                       | node:<id>，限节点协议    |
 * | 唤醒绑定 token          | 缺省或 supervisor                | supervisor（绑定该唤醒）  |
 * | 唤醒绑定 token          | 其他                             | 403 actor_mismatch      |
 * | 角色凭据               | 与 role:<标识> 不一致（含 user）  | 403 actor_mismatch      |
 * | 角色凭据               | 缺省或一致，但角色文件不在、不合法、类别或 reads_external 与依据不符 | 403 role_unavailable |
 * | 角色凭据               | 预期角色头不是这个角色            | 403 role_mismatch       |
 * | 角色凭据               | 命中的接口不是唯一一个 scoped 接口 | 403 forbidden           |
 * | 角色凭据               | 其余                             | role:<标识>（AuthInfo role） |
 * | 接入密钥               | 与 key:<编号> 不一致（含 user）    | 403 actor_mismatch      |
 * | 接入密钥               | 带了预期角色头                    | 403 role_mismatch       |
 * | 接入密钥               | 不是唯一命中的写数据接口，或路径不是自己的数据源 | 403 forbidden |
 * | 接入密钥               | 其余                             | key:<编号>（AuthInfo key） |
 * | 非角色凭据             | 带了预期角色头                    | 403 role_mismatch       |
 *
 * `supervisor` 只能由唤醒绑定 token 认定（D6）：user token 声明它（不分大小写）返回 403 `reserved_actor`，
 * 绑定 token 的身份是它时同样拒绝。
 * 摘要用常数时间比较；错误响应不包含凭证或账本信息。健康检查不鉴权，身份记为 `unknown`。
 */
export function hubAuth(options: HubAuthOptions = {}): MiddlewareHandler {
  const { token, tokens, wakeTokens, taskTokens, leaseHolders, principals, roleEvidence } = options
  const expected = digest(token ?? '')
  return async (c, next) => {
    if (c.req.method === ENDPOINTS.health.method && c.req.path === ENDPOINTS.health.path) {
      c.set('actor', 'unknown')
      c.set('auth', { kind: 'none' })
      await next()
      return
    }
    const header = c.req.header(HEADERS.authorization) ?? ''
    const presented = /^Bearer (\S+)$/i.exec(header)?.[1]
    if (!presented) return errorResponse(c, 'unauthorized', '未授权')
    const isUser =
      timingSafeEqual(digest(presented), expected) && token !== undefined && token !== ''
    // 各种 token 都检查，避免按 token 种类出现时间差。
    const bound = tokens?.authenticate(presented) ?? null
    const wake = wakeTokens?.authenticate(presented) ?? null
    const task = taskTokens?.authenticate(presented) ?? null
    if (!isUser && !bound && !wake && !task) return errorResponse(c, 'unauthorized', '未授权')

    const currentActor = c.req.header(HEADERS.actor)?.trim()
    const legacyActor = c.req.header('X-Flow-Actor')?.trim()
    if (currentActor !== undefined && legacyActor !== undefined && currentActor !== legacyActor) {
      return errorResponse(c, 'invalid_arguments', 'X-Raindown-Actor 与 X-Flow-Actor 必须一致')
    }
    const declared = currentActor ?? legacyActor ?? ''
    if (declared !== '' && !ACTOR_RE.test(declared)) {
      return errorResponse(c, 'invalid_arguments', '操作者标识格式不合法')
    }
    const expectRole = c.req.header(HEADERS.expectRole)
    // 角色凭据（add-role-claims D4）：身份头 → 现读角色文件 → 预期角色头 → 实际路由，都在读请求体之前。
    // 要在普通绑定的保留名判断之前认出来。
    if (!isUser && bound?.role) {
      const role = bound.role
      if (declared !== '' && declared !== bound.actor) {
        return errorResponse(
          c,
          'actor_mismatch',
          `这份角色凭据的身份是 ${bound.actor}，不能声明为 ${declared}`,
        )
      }
      /**
       * 认证里"查登记表 + 读角色文件"这一段：按这份凭据的编号，凭据仍有效、仍属于这个角色，
       * 角色文件可读且类别没变，才给出当前的角色。请求开始时走一次；角色的写请求读完请求体后再走一次。
       */
      const recheck = async (): Promise<Result<RoleAuth>> => {
        // 先等角色文件读完，再取在册状态：读文件期间撤销了凭据，这里一定看得到（撤销结果列出的
        // 受影响任务不会漏掉随后才写成的那一张）。拒绝次序不变：先凭据，再角色文件。
        const loaded = principals ? await principals(role.id) : null
        const current = tokens?.active(bound.id) ?? null
        if (!current?.role || current.role.id !== role.id) {
          return fail('failure', 'unauthorized', '未授权')
        }
        // 能不能读外部内容从第一次签发起固定（D11）：文件被手改成与依据不同的值，这个角色的凭据一律不能用。
        const fixed = roleEvidence?.(role.id) ?? {
          reads_external: current.role.reads_external === true,
        }
        if (
          !loaded?.ok ||
          loaded.data.kind !== current.role.kind ||
          loaded.data.reads_external !== fixed.reads_external
        ) {
          return fail(
            'failure',
            'role_unavailable',
            '这个角色已被删除或配置有误，请使用者在角色页检查',
          )
        }
        return ok({
          kind: 'role',
          principal: loaded.data,
          credential: {
            id: current.id,
            kind: current.role.kind,
            delegate: current.role.delegate,
          },
        })
      }
      const first = await recheck()
      if (!first.ok) {
        return errorResponse(c, first.error.code as ProtocolErrorCode, first.error.message)
      }
      if (expectRole !== undefined && expectRole !== role.id) {
        return errorResponse(
          c,
          'role_mismatch',
          '这份凭据不属于这个会话的角色，请换回这个角色自己的凭据文件',
        )
      }
      if (roleRouteDecision(c) === null) {
        return errorResponse(c, 'forbidden', '角色凭据不能调用这个接口')
      }
      c.set('actor', bound.actor)
      c.set('auth', first.data)
      c.set('roleRecheck', recheck)
      await next()
      return
    }
    // 接入密钥（add-observations-and-triage D4）：同样保留身份头、预期角色头与唯一模板判定，都在读请求体之前。
    if (!isUser && bound?.source) {
      if (declared !== '' && declared !== bound.actor) {
        return errorResponse(
          c,
          'actor_mismatch',
          `这份接入密钥的身份是 ${bound.actor}，不能声明为 ${declared}`,
        )
      }
      if (expectRole !== undefined) {
        return errorResponse(c, 'role_mismatch', '只有角色凭据能带预期角色；这份凭据是接入密钥')
      }
      if (!keyRouteAllowed(c, bound.source)) {
        return errorResponse(c, 'forbidden', '接入密钥只能往自己的数据源写数据')
      }
      c.set('actor', bound.actor)
      c.set('auth', { kind: 'key', token_id: bound.id, source: bound.source })
      await next()
      return
    }
    if (expectRole !== undefined) {
      return errorResponse(c, 'role_mismatch', '只有角色凭据能带预期角色；这份凭据不是角色凭据')
    }
    let actor: string
    if (isUser) {
      if (declared !== '' && !isHttpDeclarableActor(declared)) {
        return errorResponse(
          c,
          'reserved_actor',
          `不能声明保留身份 ${declared}（user 之外的保留身份、node:*、role:* 与 supervisor 由中枢设置）`,
        )
      }
      actor = declared === '' ? USER_ACTOR : declared
      c.set('auth', { kind: 'user' })
    } else if (bound) {
      // supervisor 只能由唤醒绑定 token 认定；即使旧文件中有这样的记录也不接受。
      // 身份为 role:* 的普通记录在加载登记表时就按文件损坏拒绝启动（D3），走不到这里。
      if (isHubIssuedActor(bound.actor)) {
        return errorResponse(c, 'reserved_actor', `绑定 token 不能代表 ${bound.actor}`)
      }
      if (declared !== '' && declared !== bound.actor) {
        return errorResponse(
          c,
          'actor_mismatch',
          `该 token 绑定的身份为 ${bound.actor}，不能声明为 ${declared}`,
        )
      }
      actor = bound.actor
      c.set('auth', { kind: 'bound', token_id: bound.id })
    } else if (wake) {
      if (declared !== '' && declared !== wake.actor) {
        return errorResponse(
          c,
          'actor_mismatch',
          `该 token 绑定的身份为 ${wake.actor}，不能声明为 ${declared}`,
        )
      }
      actor = wake.actor
      c.set('auth', { kind: 'wake', wake })
    } else if (task) {
      if (declared !== '' && declared !== task.actor) {
        return errorResponse(c, 'actor_mismatch', `该 token 绑定的身份为 ${task.actor}`)
      }
      actor = task.actor
      c.set('auth', { kind: 'task', task })
    } else return errorResponse(c, 'unauthorized', '未授权')
    c.set('actor', actor)
    if (c.get('auth').kind === 'task') {
      // 身份与 scope 来自凭证，任何自报 task id 或 actor 都不能扩权。默认拒绝未来新增接口。
      const target = taskShow(c) ?? taskReport(c)
      // 事件范围由路由读取事件后按凭证的任务与 workspace 校验。
      // 知识读取的可见范围由路由按凭证绑定的 workspace 过滤。
      if (
        eventGet(c) ||
        kbReads.some((m) => m(c)) ||
        (c.req.method === 'GET' && c.req.path === '/v1/binding')
      ) {
        await next()
        return
      }
      if (target && !target.ok) return errorResponse(c, 'invalid_arguments', '任务路径编码不合法')
      const decoded = target?.ok ? target.params.id : undefined
      if (!decoded || decoded !== task?.task_id) {
        return errorResponse(c, 'forbidden', '派工凭证只能读取与上报当前任务')
      }
      await next()
      return
    }
    if (policyCheck(c) && actor !== USER_ACTOR && !isNodeActor(actor)) {
      return errorResponse(c, 'scope_denied', '策略检查只允许 user 或持有活动租约的节点调用')
    }
    if (isNodeActor(actor)) {
      const denied = await checkNodeScope(c, actor, leaseHolders)
      if (denied) return denied
    }
    // 节点协议的写接口（注册、领取、续约、完成、ack-reply）只允许 user（本机节点用 user token）与 node:*。
    // 其他身份（user token 降级的 AI、绑定 AI token、唤醒绑定 token）一律拒绝：领取租约会拿到任务合同、
    // 唤醒绑定 token 与租约令牌（add-m1-supervisor D6）。
    if (actor !== USER_ACTOR && !isNodeActor(actor) && nodeMatchers.some((m) => m.match(c))) {
      return errorResponse(c, 'scope_denied', `身份 ${actor} 不能访问节点协议接口`)
    }
    await next()
  }
}

/**
 * 只有用户能做的操作（hub-daemon "只有用户能做的操作"）：身份不是 user 时返回 403 `user_only`，
 * 在读取请求体和调用服务之前拒绝，因此不会产生任何事件。
 */
export function userOnly(what: string): MiddlewareHandler {
  return asMiddleware(async (c, next) => {
    const who = c.get('actor')
    if (who !== USER_ACTOR) {
      return errorResponse(c, 'user_only', `只有用户本人可以${what}，当前身份为 ${who}`)
    }
    await next()
  })
}
