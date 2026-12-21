import {
  addRoleData,
  addRoleRequest,
  ENDPOINTS,
  editRoleData,
  editRoleRequest,
  fail,
  hubTokenId,
  issueRoleCredentialData,
  issueRoleCredentialRequest,
  listRolesData,
  removeRoleData,
  revokeRoleCredentialData,
  showRoleData,
  showRoleTrialData,
  startRoleTrialData,
} from '@raindown/core'
import { type Context, Hono } from 'hono'
import type { z } from 'zod'
import { jsonBody, respond } from '../ledger/routes.ts'
import { fieldIssues } from '../ledger/tasks.ts'
import { userOnly } from '../server/auth.ts'
import type { PrincipalService } from './service.ts'
import type { TrialService } from './trial.ts'

/**
 * 角色管理的接口（add-role-claims D16）：`roles-list/show/add/edit/remove`、`role-credentials-issue`、
 * `role-credentials-revoke`
 * 与试单的 `role-trials-create/show`，都只给使用者本人（非本人 403 `user_only`，角色凭据先被默认拒绝挡下，
 * 返回 `forbidden`）。
 */
export function createPrincipalRoutes(service: PrincipalService, trials: TrialService): Hono {
  const app = new Hono()
  // userOnly() 返回的中间件已按处理器身份登记，挂载守卫与角色鉴权据此去掉它。
  const guard = userOnly('管理角色和角色凭据')

  /** 读请求体并按请求模式校验；字段说明不回显请求里的值。 */
  async function parse<S extends z.ZodType>(c: Context, schema: S) {
    const body = await jsonBody(c, false)
    if (!body.ok) return body
    const parsed = schema.safeParse(body.data)
    if (parsed.success) return { ok: true as const, data: parsed.data as z.infer<S> }
    const fields = fieldIssues(parsed.error.issues, body.data)
    return fail(
      'usage',
      'invalid_arguments',
      `请求体不合法：${fields.map((f) => f.message).join('；')}`,
      fields,
    )
  }

  app.get(ENDPOINTS['roles-list'].path, guard, async (c) =>
    respond(c, await service.list(), listRolesData),
  )
  app.get(ENDPOINTS['roles-show'].path, guard, async (c) =>
    respond(c, await service.show(c.req.param('id')), showRoleData),
  )
  app.post(ENDPOINTS['roles-add'].path, guard, async (c) => {
    const req = await parse(c, addRoleRequest)
    if (!req.ok) return respond(c, req, addRoleData)
    return respond(c, await service.add(req.data), addRoleData, 201)
  })
  app.post(ENDPOINTS['roles-edit'].path, guard, async (c) => {
    const req = await parse(c, editRoleRequest)
    if (!req.ok) return respond(c, req, editRoleData)
    return respond(c, await service.edit(c.req.param('id'), req.data), editRoleData)
  })
  app.post(ENDPOINTS['roles-remove'].path, guard, async (c) =>
    respond(c, await service.remove(c.req.param('id')), removeRoleData),
  )
  // 签发（D3）：只有这一次响应带明文；请求只能写备注，类别由中枢决定。
  app.post(ENDPOINTS['role-credentials-issue'].path, guard, async (c) => {
    const req = await parse(c, issueRoleCredentialRequest)
    if (!req.ok) return respond(c, req, issueRoleCredentialData)
    c.header('Cache-Control', 'no-store')
    return respond(
      c,
      await service.issueCredential(c.req.param('id'), req.data),
      issueRoleCredentialData,
      201,
    )
  })
  app.post(ENDPOINTS['role-credentials-revoke'].path, guard, async (c) => {
    const id = c.req.param('id')
    if (!hubTokenId.safeParse(id).success) {
      return respond(
        c,
        fail('usage', 'invalid_arguments', '凭据编号格式不合法'),
        revokeRoleCredentialData,
      )
    }
    return respond(c, await service.revokeCredential(id), revokeRoleCredentialData)
  })
  // 试单（D13）：只经这里成对创建；结果只给本人看。
  app.post(ENDPOINTS['role-trials-create'].path, guard, async (c) =>
    respond(c, await trials.start(c.req.param('id')), startRoleTrialData, 201),
  )
  app.get(ENDPOINTS['role-trials-show'].path, guard, async (c) =>
    respond(c, await trials.show(c.req.param('id'), c.req.param('run')), showRoleTrialData),
  )
  return app
}
