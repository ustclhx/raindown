import {
  autoApplySetData,
  autoApplyShowData,
  ENDPOINTS,
  fail,
  isSuggestCapability,
  ok,
  quotedCapability,
  type Result,
  suggestionsApproveData,
  suggestionsCreateData,
  suggestionsListData,
  suggestionsRejectData,
  suggestionsRevertData,
  suggestionsShowData,
} from '@raindown/core'
import { type Context, Hono } from 'hono'
import { endpointGuard, jsonBody, respond } from '../ledger/routes.ts'
import { callerFrom, confirmRoleRead, currentCaller } from '../principals/caller.ts'
import type { SuggestionReader, SuggestionService } from './service.ts'

/**
 * 建议的六个接口（add-observations-and-triage D13、D17，第 6 节），与自动生效的开关（同一个服务、同一把写锁）：
 * - `POST /v1/suggestions`：只给开了建议类能力（`task_propose`、`kb_propose`）的角色，按 kind 判对应能力
 *   （本人与其他身份 403 `forbidden`）；
 * - `GET /v1/suggestions`、`GET /v1/suggestions/:id`：本人看全部（详情带指纹），角色只看自己提的；
 * - `POST /v1/suggestions/:id/approve|reject|revert`：只给本人（`userOnly`）。
 */

const forbidden = (what: string): Result<never> =>
  fail('failure', 'forbidden', `这个身份不能${what}`)

/** 列、看建议的读者：本人或角色；其他身份为 null（403）。 */
function readerOf(c: Context): SuggestionReader | null {
  const auth = c.get('auth')
  if (!auth) return null
  if (auth.kind === 'role') return { kind: 'role', principal: auth.principal }
  return callerFrom(auth, c.get('actor') ?? 'unknown').kind === 'user' ? { kind: 'user' } : null
}

export function createSuggestionRoutes(service: SuggestionService): Hono {
  const app = new Hono()

  app.post(ENDPOINTS['suggestions-create'].path, endpointGuard('suggestions-create'), async (c) => {
    const auth = c.get('auth')
    const caller = auth ? callerFrom(auth, c.get('actor') ?? 'unknown') : null
    // 读请求体之前先判身份与能力：不是角色、或一项建议类能力都没开的角色一律 403；
    // 解析出 kind 之后再由服务按 kind 判对应的能力（task 要"提建议"，kb_diff 要"提知识修改"）。
    if (caller?.kind !== 'role') {
      return respond(
        c,
        forbidden(
          `提建议：只有开了${quotedCapability('task_propose')}或${quotedCapability('kb_propose')}能力的角色能提`,
        ),
        suggestionsCreateData,
      )
    }
    if (!caller.principal.can.some(isSuggestCapability)) {
      return respond(
        c,
        fail(
          'failure',
          'forbidden',
          `只有开了${quotedCapability('task_propose')}或${quotedCapability('kb_propose')}能力的角色能提建议`,
        ),
        suggestionsCreateData,
      )
    }
    const body = await jsonBody(c, false)
    if (!body.ok) return respond(c, body, suggestionsCreateData)
    return respond(
      c,
      await service.create(caller, body.data, () => currentCaller(c)),
      suggestionsCreateData,
      201,
    )
  })

  app.get(ENDPOINTS['suggestions-list'].path, endpointGuard('suggestions-list'), (c) => {
    const reader = readerOf(c)
    if (!reader) return respond(c, forbidden('看建议'), suggestionsListData)
    return respond(c, service.list(reader, c.req.query()), suggestionsListData)
  })

  app.get(ENDPOINTS['suggestions-show'].path, endpointGuard('suggestions-show'), async (c) => {
    const reader = readerOf(c)
    if (!reader) return respond(c, forbidden('看建议'), suggestionsShowData)
    const shown = await service.show(reader, c.req.param('id'), c.req.query())
    // 知识修改里引用的条目看不看得到是现读的，读完再核一次权限：按旧权限取到的不给出。
    if (shown.ok && reader.kind === 'role') {
      const current = await confirmRoleRead(c, reader.principal)
      if (!current.ok) return respond(c, current, suggestionsShowData)
    }
    return respond(c, shown, suggestionsShowData)
  })

  app.post(
    ENDPOINTS['suggestions-approve'].path,
    endpointGuard('suggestions-approve'),
    async (c) => {
      const body = await jsonBody(c, false)
      if (!body.ok) return respond(c, body, suggestionsApproveData)
      return respond(c, await service.approve(c.req.param('id'), body.data), suggestionsApproveData)
    },
  )

  app.post(ENDPOINTS['suggestions-reject'].path, endpointGuard('suggestions-reject'), async (c) => {
    const body = await jsonBody(c, true)
    if (!body.ok) return respond(c, body, suggestionsRejectData)
    return respond(c, await service.reject(c.req.param('id'), body.data), suggestionsRejectData)
  })

  // 退回已生效的知识修改，或接着恢复（add-knowledge-evolution D7）。
  app.post(ENDPOINTS['suggestions-revert'].path, endpointGuard('suggestions-revert'), async (c) => {
    const body = await jsonBody(c, false)
    if (!body.ok) return respond(c, body, suggestionsRevertData)
    return respond(c, await service.revert(c.req.param('id'), body.data), suggestionsRevertData)
  })

  // 自动生效的开关（add-knowledge-evolution D5）：看和改都只给本人。
  app.get(ENDPOINTS['auto-apply-show'].path, endpointGuard('auto-apply-show'), (c) =>
    respond(c, ok({ auto_apply: service.autoApply() }), autoApplyShowData),
  )
  app.post(ENDPOINTS['auto-apply-set'].path, endpointGuard('auto-apply-set'), async (c) => {
    const body = await jsonBody(c, false)
    if (!body.ok) return respond(c, body, autoApplySetData)
    return respond(c, await service.setAutoApply(body.data), autoApplySetData)
  })

  return app
}
