import { claimTaskData, createTaskData, decideTaskData, ENDPOINTS } from '@raindown/core'
import { Hono } from 'hono'
import { endpointGuard, jsonBody, respond } from '../ledger/routes.ts'
import type { DeliveryService } from './service.ts'

/**
 * 交付任务的路由（add-delivery-tasks D13）：建任务、领取、签收、退回。交结果单、提问、卡住与失败
 * 走共用的上报路由（`worker-report/routes.ts` 按可信的任务种类分流到交付服务）。
 * 认证由主应用负责；`ENDPOINTS` 上带 `userOnly` 的接口在读取请求体之前统一按身份拒绝。
 */

export function createDeliveryRoutes(delivery: DeliveryService): Hono {
  const app = new Hono()

  app.post(
    ENDPOINTS['delivery-tasks-create'].path,
    endpointGuard('delivery-tasks-create'),
    async (c) => {
      const body = await jsonBody(c, false)
      if (!body.ok) return respond(c, body, createTaskData)
      const auth = c.get('auth')
      const r = await delivery.createTask(body.data, {
        actor: c.get('actor') ?? 'unknown',
        ...(auth?.kind === 'wake' ? { wake: { task_id: auth.wake.task_id } } : {}),
      })
      return respond(c, r, createTaskData, r.ok && r.data.created ? 201 : 200)
    },
  )

  app.post(ENDPOINTS['tasks-claim'].path, endpointGuard('tasks-claim'), async (c) => {
    const body = await jsonBody(c, true)
    if (!body.ok) return respond(c, body, claimTaskData)
    return respond(
      c,
      delivery.claimTask(c.req.param('id'), body.data, { actor: c.get('actor') ?? 'unknown' }),
      claimTaskData,
    )
  })

  app.post(ENDPOINTS['tasks-accept'].path, endpointGuard('tasks-accept'), async (c) => {
    const body = await jsonBody(c, false)
    if (!body.ok) return respond(c, body, decideTaskData)
    return respond(
      c,
      delivery.acceptTask(c.req.param('id'), body.data, { actor: c.get('actor') ?? 'unknown' }),
      decideTaskData,
    )
  })

  app.post(ENDPOINTS['tasks-return'].path, endpointGuard('tasks-return'), async (c) => {
    const body = await jsonBody(c, false)
    if (!body.ok) return respond(c, body, decideTaskData)
    return respond(
      c,
      delivery.returnTask(c.req.param('id'), body.data, { actor: c.get('actor') ?? 'unknown' }),
      decideTaskData,
    )
  })

  return app
}
