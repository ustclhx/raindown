import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ENDPOINTS, type EndpointDef, initRaindownHome, routeKey } from '@raindown/core'
import { Hono } from 'hono'
import { type RunningHub, runHub } from '../src/index.ts'
import { asMiddleware, isMiddleware, routeTemplates } from '../src/server/auth.ts'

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
]

const unclassified = (route: string) =>
  `新路由 ${route} 没有归类：中枢接口登记进 ENDPOINTS 并声明 role，网页路由登记进公开与网页路由表`

type Route = { method: string; path: string; handler: unknown }

/** 守卫的判定，返回发现的问题（空数组表示通过）。单独成函数，以便反向验证。 */
function registryProblems(
  routes: readonly Route[],
  endpoints: Readonly<Record<string, Pick<EndpointDef, 'method' | 'path'>>>,
  web: readonly string[],
): string[] {
  const problems: string[] = []
  // 报错时写原始模板：同一模板分层注册的处理器只报一次。
  const shown = new Map<string, string>()
  for (const r of routes) {
    if (!isMiddleware(r.handler)) {
      const key = routeKey(r.method, r.path)
      if (!shown.has(key)) shown.set(key, `${r.method} ${r.path}`)
    }
  }
  const mounted = new Set(routeTemplates(routes))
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

/** 按生产组合启动中枢（可额外挂子应用），返回实际挂载后的全部路由。 */
async function mountedRoutes(mount: { path: string; app: Hono }[] = []): Promise<Route[]> {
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
  return hub.app.routes
}

describe('挂载守卫', () => {
  test('实际挂载的路由与 ENDPOINTS 加公开与网页路由表一一对应', async () => {
    const routes = await mountedRoutes()
    expect(registryProblems(routes, ENDPOINTS, PUBLIC_AND_WEB_ROUTES)).toEqual([])
    // 实际挂载里确有 ALL 注册的中间件（认证、令牌管理守卫、网页守卫），都按处理器身份去掉，不按 ALL 整类忽略。
    const middleware = routes.filter((r) => isMiddleware(r.handler))
    expect(middleware.map((r) => `${r.method} ${r.path}`).sort()).toEqual(
      ['ALL /v1/*', 'ALL /v1/hub/tokens', 'ALL /v1/hub/tokens/*', 'ALL /ui/*'].sort(),
    )
    // 同一模板分层注册（路由级的 userOnly）只算一次。
    const replies = routes.filter((r) => r.method === 'POST' && r.path === '/v1/tasks/:id/reply')
    expect(replies.length).toBeGreaterThan(1)
    expect(routeTemplates(replies)).toEqual(['POST /v1/tasks/:/reply'])
  }, 30_000)

  test('临时挂一个不在任何表里的路由（含新的网页路由、与详情重叠的固定路径、没登记的 use），守卫失败并写明怎么改', async () => {
    const extra = new Hono()
    extra.use('/v1/extra/*', async (_c, next) => {
      await next()
    })
    extra.get('/v1/nope', (c) => c.text('nope'))
    extra.get('/v1/tasks/export', (c) => c.text('export'))
    extra.get('/ui/extra-page', (c) => c.text('extra'))
    const routes = await mountedRoutes([{ path: '/', app: extra }])
    expect(registryProblems(routes, ENDPOINTS, PUBLIC_AND_WEB_ROUTES)).toEqual([
      unclassified('ALL /v1/extra/*'),
      unclassified('GET /v1/nope'),
      unclassified('GET /v1/tasks/export'),
      unclassified('GET /ui/extra-page'),
    ])
  }, 30_000)

  test('临时从 ENDPOINTS 删一项，守卫失败；表里登记了却没挂载的，同样失败', async () => {
    const routes = await mountedRoutes()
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

  test('只认按处理器身份登记的中间件：同样的处理器没登记时作为路由出现', () => {
    const mw = async (_c: unknown, next: () => Promise<void>) => {
      await next()
    }
    const route = { method: 'ALL', path: '/v1/*', handler: mw }
    expect(routeTemplates([route])).toEqual(['ALL /v1/*'])
    asMiddleware(mw)
    expect(routeTemplates([route])).toEqual([])
    // 参数名统一：同方法、同结构的模板算同一个。
    const a = { method: 'GET', path: '/v1/x/:id', handler: () => null }
    const b = { method: 'GET', path: '/v1/x/:name', handler: () => null }
    expect(routeTemplates([a, b])).toEqual(['GET /v1/x/:'])
  })
})
