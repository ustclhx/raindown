import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ENDPOINTS, type EndpointDef, initRaindownHome, routeKey } from '@raindown/core'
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
  // 静态资源（公开）
  'GET /ui/static/app.css',
  'GET /ui/static/app.js',
  'GET /ui/static/icon.svg',
  // 网页
  'GET /ui/login',
  'POST /ui/logout',
  'GET /ui',
  'GET /ui/items',
  'POST /ui/items/:id/act',
  'GET /ui/board',
  'GET /ui/tasks/new',
  'GET /ui/tasks/:id',
  'POST /ui/tasks',
  'POST /ui/tasks/:id/claim',
  'POST /ui/tasks/:id/submit',
  'POST /ui/tasks/:id/reply',
  'POST /ui/tasks/:id/accept',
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
]

const unclassified = (route: string) =>
  `新路由 ${route} 没有归类：中枢接口登记进 ENDPOINTS 并声明 role，网页路由登记进公开与网页路由表`

/** 守卫的判定，返回发现的问题（空数组表示通过）。单独成函数，以便反向验证。 */
function registryProblems(
  routes: readonly MountedRoute[],
  endpoints: Readonly<Record<string, Pick<EndpointDef, 'method' | 'path'>>>,
  web: readonly string[],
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
  for (const key of mounted) {
    if (!listed.has(key)) problems.push(unclassified(shown.get(key) ?? key))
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
    // 实际挂载里的 ALL 注册恰好是五条中间件（网络入口的来源检查、认证、令牌管理守卫两条、网页守卫），
    // 按处理器身份去掉，不按 ALL 整类忽略。来源检查在认证之前（add-bot-access D4）。
    // 第 2 节拦住角色读数据的七条已在第 4 节随真实过滤一起删掉（add-role-claims 4.1）。
    const all = routes.filter((r) => r.method === 'ALL')
    expect(all.map((r) => `${r.method} ${r.path}`).sort()).toEqual(
      [
        'ALL /v1/mcp',
        'ALL /v1/*',
        'ALL /v1/hub/tokens',
        'ALL /v1/hub/tokens/*',
        'ALL /ui/*',
      ].sort(),
    )
    expect(all.slice(0, 2).map((r) => r.path)).toEqual(['/v1/mcp', '/v1/*'])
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
