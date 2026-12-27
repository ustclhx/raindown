import {
  ENDPOINTS,
  fail,
  hubTokenId,
  listTokensData,
  ok,
  type Result,
  type RevokeTokenData,
  revokeTokenData,
} from '@raindown/core'
import { Hono } from 'hono'
import { respond } from '../ledger/routes.ts'
import { userOnly } from './auth.ts'
import type { HubTokenStore } from './tokens.ts'

/**
 * `raindown hub token list|revoke` 对应的路由；都只允许 user（design D9）。签发只有角色凭据与接入密钥各自的入口。
 * `revoke` 缺省直接撤销记录；中枢接上角色服务后传入它的撤销（角色凭据另带受影响的任务，add-role-claims D3）。
 */
export function createTokenRoutes(
  store: HubTokenStore,
  revoke: (id: string) => Promise<Result<RevokeTokenData>> = (id) => store.revoke(id),
): Hono {
  const app = new Hono()
  // userOnly() 返回的中间件已按处理器身份登记，挂载守卫与角色鉴权据此去掉它。
  const guard = userOnly('管理中枢 token')
  app.use('/v1/hub/tokens', guard)
  app.use('/v1/hub/tokens/*', guard)

  app.get(ENDPOINTS['hub-tokens-list'].path, (c) =>
    respond(c, ok({ tokens: store.list() }), listTokensData),
  )

  app.post(ENDPOINTS['hub-tokens-revoke'].path, async (c) => {
    const id = c.req.param('id')
    if (!hubTokenId.safeParse(id).success) {
      return respond(c, fail('usage', 'invalid_arguments', 'token id 格式不合法'), revokeTokenData)
    }
    return respond(c, await revoke(id), revokeTokenData)
  })

  return app
}
