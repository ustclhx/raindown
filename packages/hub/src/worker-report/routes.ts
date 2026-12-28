import {
  CHAT_REPORT_STATUSES,
  canSeeTask,
  chatReportData,
  ENDPOINTS,
  fail,
  isTurnId,
  openDeliveryReportData,
  reportStatusProblem,
  taskNotFound,
} from '@raindown/core'
import { type Context, Hono } from 'hono'
import type { ChatService } from '../chat/types.ts'
import { actorPolicy, type DeliveryService, REPORT_SCOPE_CHANGED } from '../delivery/service.ts'
import { respond } from '../ledger/routes.ts'
import type { LedgerStore } from '../ledger/store.ts'
import { callerFrom, confirmRoleRead, currentCaller } from '../principals/caller.ts'
import { readLimitedJson } from '../server/body.ts'

/**
 * 交付上报请求体在解析前的硬上限（D5）。结果单的 128 KiB 整体限额按规范 JSON 字节数另判；
 * 请求体里的转义（例如 \uXXXX）会让同一份内容变长，所以这里留出余量。
 */
const DELIVERY_REPORT_BODY_MAX = 1024 * 1024

const readBody = (c: Context) =>
  readLimitedJson(
    c,
    DELIVERY_REPORT_BODY_MAX,
    `上报请求体不合法或超过 ${DELIVERY_REPORT_BODY_MAX / 1024} KiB`,
  )

export interface WorkerReportRoutesDeps {
  ledger: Pick<LedgerStore, 'roleTaskLookup'>
  delivery: DeliveryService
  /** 对话（add-conversation D3）：编号是一轮对话的交给它。没装时当没有这个编号。 */
  chat?: Pick<ChatService, 'report'>
}

/** 上报任务进展（D6）：先认身份、判可见，再读硬上限内的请求体，交给交付服务。 */
export function createWorkerReportRoutes(deps: WorkerReportRoutesDeps): Hono {
  const { ledger, delivery, chat } = deps
  const app = new Hono()
  app.post(ENDPOINTS['tasks-report'].path, async (c) => {
    const id = c.req.param('id')
    const auth = c.get('auth')
    // 轮次编号在查任务之前分走。
    if (auth?.kind === 'role' && chat !== undefined && isTurnId(id)) {
      const body = await readBody(c)
      if (!body.ok) return respond(c, body, chatReportData)
      const fresh = await currentCaller(c)
      if (!fresh.ok) return respond(c, fresh, chatReportData)
      if (fresh.data.kind !== 'role') return respond(c, taskNotFound(id), chatReportData)
      const r = await chat.report(fresh.data, {
        turn_id: id,
        at: c.get('arrivedAt'),
        body: body.data,
      })
      return respond(c, r, chatReportData)
    }
    // 角色凭据（add-role-claims D6）：看不到的与不存在的走同一个出口，格式错误的请求体也一样。
    if (auth?.kind === 'role') {
      const found = ledger.roleTaskLookup(id)
      if (!found || !canSeeTask(auth.principal, found.task)) {
        return respond(c, taskNotFound(id), openDeliveryReportData)
      }
    }
    // 身份先于请求体（D17 第 1 步）：本人、角色可以上报，其他一律 user_only。
    const actor = c.get('actor') ?? 'unknown'
    const early = auth ? callerFrom(auth, actor) : { kind: 'other' as const, actor }
    const who = actorPolicy(early, '为交付任务上报', { role: 'any' })
    if (!who.ok) return respond(c, who, openDeliveryReportData)
    const body = await readBody(c)
    if (!body.ok) return respond(c, body, openDeliveryReportData)
    // 读完请求体之后才生成写入用的 Caller（角色重新认证，add-role-claims D5），再由交付服务
    // 按它与最新任务再判一次可见与领取（门口的判定不是写入许可）。
    const fresh = await currentCaller(c)
    if (!fresh.ok) return respond(c, fresh, openDeliveryReportData)
    const caller = fresh.data
    // 对话的状态用在了任务上：写明任务能用哪几种（add-conversation D3）。
    const status = (body.data as { status?: unknown } | null)?.status
    if (chat !== undefined && (CHAT_REPORT_STATUSES as readonly unknown[]).includes(status)) {
      const problem = reportStatusProblem(id, status)
      if (problem !== null)
        return respond(c, fail('usage', 'invalid_arguments', problem), openDeliveryReportData)
    }
    return respond(
      c,
      await delivery.report(id, body.data, {
        caller,
        at: c.get('arrivedAt'),
        ...(caller.kind === 'role'
          ? {
              confirm: () => confirmRoleRead(c, caller.principal, REPORT_SCOPE_CHANGED),
            }
          : {}),
      }),
      openDeliveryReportData,
    )
  })
  return app
}
