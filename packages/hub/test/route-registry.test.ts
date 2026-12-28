import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ENDPOINTS,
  type EndpointDef,
  initRaindownHome,
  PENDING_ENDPOINTS,
  routeKey,
} from '@raindown/core'
import { Hono } from 'hono'
import { type RunningHub, runHub } from '../src/index.ts'
import { endpointGuard } from '../src/ledger/routes.ts'
import {
  asMiddleware,
  type MountedRoute,
  mountedRoutes,
  staticRouteKeys,
  userOnly,
} from '../src/server/auth.ts'
import {
  GUARD_TABLE,
  PENDING_GUARD_TABLE,
  pendingMountedProblem,
  pendingTableProblems,
} from './guard-table.ts'

/**
 * 挂载守卫（add-role-claims D4、tasks 0A.7）：取生产组合（`runHub`）实际挂载后的全部方法与路径，
 * 去掉按处理器身份登记的中间件、统一路径参数名，与 `ENDPOINTS` 加"公开与网页路由表"双向比较。
 * 这只是静态归类，不代替第 2 节请求到达时按实际匹配的路由判定。
 */

/**
 * 公开与网页路由表：不在 `ENDPOINTS` 里的路由逐条登记。健康检查已在 `ENDPOINTS`（唯一不认证的接口）。
 * 网页靠网页会话、同源和一次性登录码，角色凭据建立不了网页会话；不用 `/ui/*` 兜住未知新路由。
 */
const PUBLIC_AND_WEB_ROUTES: readonly string[] = [
  // 根地址：浏览器打开时转到 `/ui`
  'GET /',
  // 登录接入（add-bot-connect D2）：在认证之前，靠本机 Host、授权码和 PKCE；六个就是全部
  'GET /.well-known/oauth-protected-resource/v1/mcp/:code',
  'GET /.well-known/oauth-authorization-server',
  'POST /oauth/register',
  'GET /oauth/authorize',
  'POST /oauth/device_authorization',
  'POST /oauth/token',
  // 静态资源（公开）
  'GET /ui/static/app.css',
  'GET /ui/static/app.js',
  'GET /ui/static/icon.svg',
  // 网页
  'GET /ui/login',
  'POST /ui/logout',
  // `/ui` 转到看板（redesign-web-ui D4）
  'GET /ui',
  // 末尾多一个斜杠：转到 `/ui`
  'GET /ui/',
  'GET /ui/inbox',
  'GET /ui/items',
  'POST /ui/items/:id/act',
  'GET /ui/board',
  'GET /ui/tasks/new',
  'GET /ui/tasks/:id',
  'POST /ui/tasks',
  'POST /ui/tasks/:id/claim',
  'POST /ui/tasks/:id/submit',
  'POST /ui/tasks/:id/reply',
  // 点头和补话（add-conversation D11、D13）：只在网页上点。
  'POST /ui/tasks/:id/approval',
  'POST /ui/tasks/:id/notes',
  'POST /ui/tasks/:id/accept',
  'POST /ui/tasks/:id/evidence',
  'POST /ui/tasks/:id/return',
  'POST /ui/tasks/:id/cancel',
  // 角色领取（add-role-claims 第 10A 节，D15）
  'POST /ui/tasks/:id/retry',
  'POST /ui/tasks/:id/handoff',
  'GET /ui/roles',
  'GET /ui/roles/new/start',
  'POST /ui/roles',
  'GET /ui/roles/:id',
  'POST /ui/roles/:id',
  'POST /ui/roles/:id/remove',
  'POST /ui/roles/:id/credentials',
  'POST /ui/roles/:id/credentials/:cid/revoke',
  'POST /ui/roles/:id/trials',
  'POST /ui/roles/:id/wake-test',
  'GET /ui/roles/:id/trials/:run',
  'POST /ui/roles/:id/disconnect',
  // 登录接入的网页（add-bot-connect 第 6 块）；`problem` 那页不查会话，没登录也能看
  'GET /ui/connect',
  'POST /ui/connect',
  'GET /ui/connect/code',
  'POST /ui/connect/code',
  'GET /ui/connect/header',
  'POST /ui/connect/header',
  'GET /ui/connect/:code',
  'GET /ui/connect/requests/:id',
  'POST /ui/connect/requests/:id/approve',
  'POST /ui/connect/requests/:id/deny',
  'GET /ui/connect/problem/:reason',
  // bot 的存档（add-bot-archive D10）
  'GET /ui/bots/:id',
  'GET /ui/bots/:id/versions/:commit',
  'GET /ui/bots/:id/versions/:commit/restore',
  'POST /ui/bots/:id/versions/:commit/restore',
  'POST /ui/bots/:id/sync',
  'POST /ui/bots/:id/accept-empty',
  'GET /ui/projects',
  // 对话和总入口（add-conversation D14、D15）：只给登录的使用者。
  'GET /ui/chats',
  'GET /ui/chats/:id',
  'GET /ui/chats/:id/forward',
  'GET /ui/chats/:id/live',
  'GET /ui/chats/:id/task',
  'POST /ui/chats',
  'POST /ui/chats/:id/cards/:task/accept',
  'POST /ui/chats/:id/cards/:task/approval',
  'POST /ui/chats/:id/cards/:task/cancel',
  'POST /ui/chats/:id/cards/:task/handoff',
  'POST /ui/chats/:id/cards/:task/notes',
  'POST /ui/chats/:id/cards/:task/reply',
  'POST /ui/chats/:id/cards/:task/return',
  'POST /ui/chats/:id/forward',
  'POST /ui/chats/:id/messages',
  'POST /ui/chats/:id/remove',
  'POST /ui/chats/:id/task',
  'POST /ui/chats/:id/turns/:turn/again',
  'POST /ui/chats/:id/turns/:turn/move',
  'POST /ui/chats/:id/turns/:turn/stop',
  'POST /ui/projects/:id/entry',
  'POST /ui/projects/:id/entry/remove',
  // 新建项目（add-workspace-create）
  'GET /ui/projects/new',
  'POST /ui/projects',
  'GET /ui/projects/:id',
  'GET /ui/projects/:id/sources/new',
  // 工作流的几页（add-flows D12）
  'GET /ui/projects/:id/new-flow',
  'POST /ui/projects/:id/new-flow',
  'GET /ui/projects/:id/flows/:flow',
  'POST /ui/projects/:id/flows/:flow',
  'POST /ui/projects/:id/flows/:flow/remove',
  'POST /ui/projects/:id/flows/:flow/start',
  'GET /ui/runs/:run',
  'POST /ui/runs/:run/decide',
  'GET /ui/reports',
  'GET /ui/reports/:date',
  'POST /ui/projects/:id/sources',
  'GET /ui/sources/:id',
  'POST /ui/sources/:id',
  'POST /ui/sources/:id/probe',
  'POST /ui/sources/:id/upload',
  'POST /ui/sources/:id/keys',
  'POST /ui/sources/:id/keys/:key/revoke',
  'POST /ui/sources/:id/remove',
  // 建议页（add-observations-and-triage 第 9B 节）
  'GET /ui/suggestions/:id',
  'POST /ui/suggestions/:id/approve',
  'POST /ui/suggestions/:id/reject',
  'POST /ui/suggestions/:id/revert',
  // 知识页（add-reviewed-knowledge 第 8B 节）：条目标识带斜杠，条目页与编辑用通配
  'GET /ui/knowledge',
  'GET /ui/knowledge/patrol',
  'POST /ui/knowledge/auto-apply',
  'GET /ui/knowledge/new',
  'POST /ui/knowledge/new',
  'GET /ui/knowledge/entry/*',
  'POST /ui/knowledge/entry/*',
  'GET /ui/knowledge/:tier',
  // 决策成效（add-decision-outcomes 第 7 节）
  'GET /ui/outcomes/:id',
]

/**
 * 预期表守卫用的夹具行：正式的预期表在第 8 节挂上日报后为空，下一个变更再往里加。
 * 守卫的双向判定用这一行验证，不依赖正式表里还剩哪个接口。
 */
const PENDING = { 'fixture-later': { method: 'GET', path: '/v1/fixture-later' } } as const
const PENDING_GUARDS = { 'fixture-later': GUARD_TABLE['reports-daily'] }

const unclassified = (route: string) =>
  `新路由 ${route} 没有归类：中枢接口登记进 ENDPOINTS 并声明 role，网页路由登记进公开与网页路由表`

/** 守卫的判定，返回发现的问题（空数组表示通过）。单独成函数，以便反向验证。 */
function registryProblems(
  routes: readonly MountedRoute[],
  endpoints: Readonly<Record<string, Pick<EndpointDef, 'method' | 'path'>>>,
  web: readonly string[],
  pending: Readonly<Record<string, Pick<EndpointDef, 'method' | 'path'>>> = PENDING_ENDPOINTS,
): string[] {
  const problems: string[] = []
  // 报错时写原始模板：同一模板分层注册的处理器只报一次。
  const shown = new Map<string, string>()
  for (const r of routes) {
    if (!r.middleware) {
      const key = routeKey(r.method, r.path)
      if (!shown.has(key)) shown.set(key, `${r.method} ${r.path}`)
    }
  }
  const mounted = new Set(staticRouteKeys(routes))
  const listed = new Map<string, string>()
  for (const [name, def] of Object.entries(endpoints)) {
    listed.set(routeKey(def.method, def.path), `接口 ${name}（${def.method} ${def.path}）`)
  }
  for (const entry of web) {
    const [method = '', path = ''] = entry.split(' ')
    listed.set(routeKey(method, path), `网页路由 ${entry} `)
  }
  // 预期表（PENDING_ENDPOINTS）里的接口还没到挂载的时候：挂上了就报，并写明要挪到哪。
  const waiting = new Map<string, string>()
  for (const [name, def] of Object.entries(pending)) {
    if (!Object.hasOwn(endpoints, name)) {
      waiting.set(routeKey(def.method, def.path), pendingMountedProblem(name, def))
    }
  }
  for (const key of mounted) {
    const early = waiting.get(key)
    if (early) problems.push(early)
    else if (!listed.has(key)) problems.push(unclassified(shown.get(key) ?? key))
  }
  for (const [key, what] of listed) {
    if (!mounted.has(key)) problems.push(`${what}登记了但没有挂载：删掉这条登记，或把路由挂上`)
  }
  return problems
}

let hub: RunningHub | undefined
let root: string | undefined
afterEach(async () => {
  await hub?.stop()
  hub = undefined
  if (root) rmSync(root, { recursive: true, force: true })
  root = undefined
})

/** 按生产组合启动中枢（可额外挂子应用），返回实际挂载后全部路由的只读快照。 */
async function startedRoutes(
  mount: { path: string; app: Hono }[] = [],
): Promise<readonly MountedRoute[]> {
  root = mkdtempSync(join(tmpdir(), 'raindown-route-registry-'))
  const home = join(root, 'home')
  const init = await initRaindownHome(home)
  if (!init.ok) throw new Error(init.error.message)
  const started = await runHub({
    home,
    port: 0,
    logger: { info() {}, warn() {} },
    secrets: { watch: false },
    inbox: { watch: false },
    mount,
  })
  if (!started.ok) throw new Error(started.error.message)
  hub = started.data
  return hub.routes
}

describe('挂载守卫', () => {
  test('实际挂载的路由与 ENDPOINTS 加公开与网页路由表一一对应', async () => {
    const routes = await startedRoutes()
    expect(registryProblems(routes, ENDPOINTS, PUBLIC_AND_WEB_ROUTES)).toEqual([])
    // 实际挂载里的 ALL 注册恰好是这些中间件（网络入口与专用地址的来源检查、专用地址认不认得、登录接口的来路检查、认证、令牌管理守卫两条、网页守卫、网页的出错页），
    // 按处理器身份去掉，不按 ALL 整类忽略。来源检查在认证之前（add-bot-access D4）。
    // 第 2 节拦住角色读数据的七条已在第 4 节随真实过滤一起删掉（add-role-claims 4.1）。
    const all = routes.filter((r) => r.method === 'ALL')
    expect(all.map((r) => `${r.method} ${r.path}`).sort()).toEqual(
      [
        'ALL /v1/mcp',
        'ALL /v1/mcp/:code',
        'ALL /v1/mcp/:code',
        'ALL /.well-known/oauth-protected-resource/v1/mcp/:code',
        'ALL /.well-known/oauth-authorization-server',
        'ALL /oauth/register',
        'ALL /oauth/authorize',
        'ALL /oauth/device_authorization',
        'ALL /oauth/token',
        'ALL /v1/*',
        'ALL /v1/hub/tokens',
        'ALL /v1/hub/tokens/*',
        'ALL /ui/*',
        'ALL /ui/*',
      ].sort(),
    )
    const v1 = all.filter((r) => r.path.startsWith('/v1/'))
    expect(v1.slice(0, 4).map((r) => r.path)).toEqual([
      '/v1/mcp',
      '/v1/mcp/:code',
      '/v1/mcp/:code',
      '/v1/*',
    ])
    expect(all.every((r) => r.middleware)).toBe(true)
    // 路由级的守卫（userOnly、endpointGuard）也是登记过的中间件，含设了 onError 的任务子应用；每个接口都另有业务处理。
    const replies = routes.filter((r) => r.method === 'POST' && r.path === '/v1/tasks/:id/reply')
    expect(replies.map((r) => r.middleware)).toEqual([true, false])
    const claims = routes.filter((r) => r.method === 'POST' && r.path === '/v1/tasks/:id/claim')
    expect(claims.map((r) => r.middleware)).toEqual([true, false])
    // 快照只读，不含处理器。
    expect(Object.isFrozen(routes)).toBe(true)
    expect(Object.keys(routes[0] ?? {}).sort()).toEqual(['method', 'middleware', 'path'])
  }, 30_000)

  test('临时挂一个不在任何表里的路由（含新的网页路由、与详情重叠的固定路径、没登记的 use），守卫失败并写明怎么改', async () => {
    const extra = new Hono()
    extra.use('/v1/extra/*', async (_c, next) => {
      await next()
    })
    extra.get('/v1/nope', (c) => c.text('nope'))
    extra.get('/v1/tasks/export', (c) => c.text('export'))
    extra.get('/ui/extra-page', (c) => c.text('extra'))
    // 登录接口也不按前缀放过：多挂一个就要登记。
    extra.post('/oauth/revoke', (c) => c.text('extra'))
    const routes = await startedRoutes([{ path: '/', app: extra }])
    const problems = registryProblems(routes, ENDPOINTS, PUBLIC_AND_WEB_ROUTES)
    // 固定整句锁定提示。
    expect(problems[1]).toBe(
      '新路由 GET /v1/nope 没有归类：中枢接口登记进 ENDPOINTS 并声明 role，网页路由登记进公开与网页路由表',
    )
    expect(problems).toEqual([
      unclassified('ALL /v1/extra/*'),
      unclassified('GET /v1/nope'),
      unclassified('GET /v1/tasks/export'),
      unclassified('GET /ui/extra-page'),
      unclassified('POST /oauth/revoke'),
    ])
  }, 30_000)

  test('临时从 ENDPOINTS 删一项，守卫失败；表里登记了却没挂载的，同样失败', async () => {
    const routes = await startedRoutes()
    const { 'tasks-show': _drop, ...rest } = ENDPOINTS
    expect(registryProblems(routes, rest, PUBLIC_AND_WEB_ROUTES)).toEqual([
      unclassified('GET /v1/tasks/:id'),
    ])
    const stale = {
      ...ENDPOINTS,
      'tasks-export': { method: 'GET', path: '/v1/tasks/:id/export' },
    } as const
    expect(registryProblems(routes, stale, PUBLIC_AND_WEB_ROUTES)).toEqual([
      '接口 tasks-export（GET /v1/tasks/:id/export）登记了但没有挂载：删掉这条登记，或把路由挂上',
    ])
    expect(registryProblems(routes, ENDPOINTS, [...PUBLIC_AND_WEB_ROUTES, 'GET /ui/gone'])).toEqual(
      ['网页路由 GET /ui/gone 登记了但没有挂载：删掉这条登记，或把路由挂上'],
    )
  }, 30_000)

  test('预期表里的路由挂上了（含与正式表同名的），守卫失败并写明怎么挪', async () => {
    const early = new Hono()
    early.get('/v1/fixture-later', (c) => c.text('early'))
    const routes = await startedRoutes([{ path: '/', app: early }])
    expect(registryProblems(routes, ENDPOINTS, PUBLIC_AND_WEB_ROUTES, PENDING)).toEqual([
      pendingMountedProblem('fixture-later', PENDING['fixture-later']),
    ])
    // 固定整句锁定提示。
    expect(pendingMountedProblem('fixture-later', PENDING['fixture-later'])).toBe(
      '预期表里的接口 fixture-later（GET /v1/fixture-later）已经挂载：把它从 PENDING_ENDPOINTS 挪进 ENDPOINTS、把 PENDING_GUARD_TABLE 的同名行挪进 GUARD_TABLE，再运行 bun run schemas:gen',
    )
    // 预期表本身不挂载：生产组合里一条都没有（上面的默认用例已核，这里再按预期表逐条确认）。
    const plain = await startedRoutes()
    expect(registryProblems(plain, ENDPOINTS, PUBLIC_AND_WEB_ROUTES, PENDING)).toEqual([])
  }, 30_000)

  test('预期表的数据守卫：与正式表不重名、不同路由，守卫期望一一对应；故意放两处就失败', () => {
    // 正式的预期表在第 8 节挂上日报后为空：它与守卫期望照样一一对应。
    expect(Object.keys(PENDING_ENDPOINTS)).toHaveLength(0)
    expect(
      pendingTableProblems(ENDPOINTS, PENDING_ENDPOINTS, GUARD_TABLE, PENDING_GUARD_TABLE),
    ).toEqual([])
    expect(pendingTableProblems(ENDPOINTS, PENDING, GUARD_TABLE, PENDING_GUARDS)).toEqual([])
    // 一行同时放进 ENDPOINTS 与预期表。
    const both = { ...ENDPOINTS, 'fixture-later': PENDING['fixture-later'] }
    expect(pendingTableProblems(both, PENDING, GUARD_TABLE, PENDING_GUARDS)).toEqual([
      '接口 fixture-later 同时在 ENDPOINTS 和 PENDING_ENDPOINTS：已经挂载的话，把它从 PENDING_ENDPOINTS 挪进 ENDPOINTS、把 PENDING_GUARD_TABLE 的同名行挪进 GUARD_TABLE，再运行 bun run schemas:gen；没挂载就从 ENDPOINTS 删掉',
    ])
    // 守卫期望同时放进两张守卫表。
    const guardBoth = { ...GUARD_TABLE, 'fixture-later': PENDING_GUARDS['fixture-later'] }
    expect(pendingTableProblems(ENDPOINTS, PENDING, guardBoth, PENDING_GUARDS)).toEqual([
      '接口 fixture-later 同时在 GUARD_TABLE 和 PENDING_GUARD_TABLE：只能留一处，把它从 PENDING_ENDPOINTS 挪进 ENDPOINTS、把 PENDING_GUARD_TABLE 的同名行挪进 GUARD_TABLE，再运行 bun run schemas:gen',
    ])
    // 预期表的路由与已有接口相同、预期表少了守卫期望、守卫期望多出一行。
    const { 'fixture-later': _r, ...fewerGuards } = PENDING_GUARDS
    const clash = {
      ...PENDING,
      'tasks-peek': { method: 'GET', path: '/v1/tasks/:x' },
    } as const
    expect(
      pendingTableProblems(ENDPOINTS, clash, GUARD_TABLE, {
        ...fewerGuards,
        'gone-row': PENDING_GUARDS['fixture-later'],
      }),
    ).toEqual([
      '预期表里的接口 fixture-later 没有守卫期望：在 PENDING_GUARD_TABLE 里给六种调用方各写一格',
      '预期表里的接口 tasks-peek（GET /v1/tasks/:x）和已有接口 tasks-show 是同一个路由：换一个路径',
      '预期表里的接口 tasks-peek 没有守卫期望：在 PENDING_GUARD_TABLE 里给六种调用方各写一格',
      'PENDING_GUARD_TABLE 里的 gone-row 不在 PENDING_ENDPOINTS：挂载了就挪进 GUARD_TABLE，否则删掉这一行',
    ])
  })

  test('只挂了守卫、没有业务处理的接口，守卫判为没有挂载', async () => {
    const guardOnly = new Hono()
    guardOnly.post('/v1/guard-only', userOnly('测试'))
    guardOnly.post('/v1/guard-only-2', endpointGuard('tasks-claim'))
    const routes = await startedRoutes([{ path: '/', app: guardOnly }])
    const endpoints = {
      ...ENDPOINTS,
      'guard-only': { method: 'POST', path: '/v1/guard-only' },
      'guard-only-2': { method: 'POST', path: '/v1/guard-only-2' },
    } as const
    expect(registryProblems(routes, endpoints, PUBLIC_AND_WEB_ROUTES)).toEqual([
      '接口 guard-only（POST /v1/guard-only）登记了但没有挂载：删掉这条登记，或把路由挂上',
      '接口 guard-only-2（POST /v1/guard-only-2）登记了但没有挂载：删掉这条登记，或把路由挂上',
    ])
  }, 30_000)

  test('只认按处理器身份登记的中间件：同样的处理器没登记时作为路由出现', () => {
    const mw = async (_c: unknown, next: () => Promise<void>) => {
      await next()
    }
    const app = new Hono()
    app.use('/v1/*', mw)
    expect(staticRouteKeys(mountedRoutes(app.routes))).toEqual(['ALL /v1/*'])
    asMiddleware(mw)
    expect(staticRouteKeys(mountedRoutes(app.routes))).toEqual([])
    // 子应用设了 onError 时 Hono 会包一层处理器，仍按原处理器认出中间件。
    const child = new Hono()
    child.post('/v1/y', userOnly('测试'), (c) => c.text('y'))
    child.onError((_err, c) => c.text('error', 500))
    const parent = new Hono()
    parent.route('/', child)
    expect(mountedRoutes(parent.routes).map((r) => r.middleware)).toEqual([true, false])
    // 静态核对统一参数名：同方法、同结构的模板算同一个（请求时的角色鉴权按原始模板，见第 2 节）。
    const named = new Hono()
    named.get('/v1/x/:id', (c) => c.text('a'))
    named.get('/v1/x/:name', (c) => c.text('b'))
    expect(staticRouteKeys(mountedRoutes(named.routes))).toEqual(['GET /v1/x/:'])
  })
})
