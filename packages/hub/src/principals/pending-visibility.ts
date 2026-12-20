import { ENDPOINTS, type EndpointDef, type EndpointName } from '@raindown/core'
import { Hono } from 'hono'
import { errorResponse } from '../app.ts'
import { asMiddleware } from '../server/auth.ts'

/**
 * 可见范围接通之前的闸门（add-role-claims 第 2 节；第 4 节接通可见范围时删除）。
 *
 * 第 2 节让角色凭据能通过认证，但读任务和知识的路由还没有按角色的项目范围过滤（D6 在第 4 节）。
 * 在那之前，`scoped` 的接口里除了会话绑定，其余对角色凭据一律 403 `forbidden`，不读请求体、不查账本，
 * 所以角色凭据读不到任何任务或知识，也问不出某个编号存不存在。
 *
 * 名单由"全部 scoped 去掉会话绑定"算出，以后新加的 scoped 接口不用改这里也默认拦住。
 * 只看路径、不看方法：HEAD 按 GET 的处理器执行，按方法比较会让 `HEAD /v1/tasks` 漏过去。
 *
 * 闸门按处理器身份登记为中间件：请求到达时的角色鉴权（`roleRouteDecision`）照常按实际命中的接口模板判定，
 * 不受它影响；它只在鉴权放行之后再拦一次。
 */
export const ROLE_DATA_ENDPOINTS: readonly EndpointName[] = (
  Object.entries(ENDPOINTS) as [EndpointName, EndpointDef][]
)
  .filter(([name, def]) => def.role === 'scoped' && name !== 'session-binding')
  .map(([name]) => name)

export function createRoleDataGate(): Hono {
  const app = new Hono()
  const gate = asMiddleware(async (c, next) => {
    if (c.get('auth')?.kind === 'role') {
      return errorResponse(c, 'forbidden', '角色凭据现在还不能读任务和知识')
    }
    await next()
  })
  for (const path of new Set(ROLE_DATA_ENDPOINTS.map((name) => ENDPOINTS[name].path))) {
    app.use(path, gate)
  }
  return app
}
