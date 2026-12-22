import { ENDPOINTS, fail, ok, sourceProbeData, sourceProbeRequest } from '@raindown/core'
import { Hono } from 'hono'
import { endpointGuard, jsonBody, respond } from '../ledger/routes.ts'
import type { ProbeService } from './service.ts'

/**
 * "再探一次"（add-observations-and-triage D6；address-probe"再探一次"）：`POST /v1/sources/:id/probe`，
 * 本人专用（角色与其他身份在读请求体之前由 `endpointGuard` 拒绝）。地址只取自数据源文件，请求体是空对象。
 * 返回结果码、用时和这条手动采样的位置，不返回响应内容。
 */
export function createProbeRoutes(probes: Pick<ProbeService, 'probe'>): Hono {
  const app = new Hono()
  app.post(ENDPOINTS['sources-probe'].path, endpointGuard('sources-probe'), async (c) => {
    const body = await jsonBody(c, true)
    if (!body.ok) return respond(c, body, sourceProbeData)
    if (!sourceProbeRequest.safeParse(body.data ?? {}).success) {
      return respond(
        c,
        fail('usage', 'invalid_arguments', '再探一次不需要请求内容：地址只取自数据源文件'),
        sourceProbeData,
      )
    }
    const r = await probes.probe(c.req.param('id'), 'manual')
    if (!r.ok) return respond(c, r, sourceProbeData)
    const { reading, ref } = r.data
    return respond(
      c,
      ok({
        outcome: reading.outcome,
        code: reading.code,
        duration_ms: reading.duration_ms,
        ...(reading.http_status === null ? {} : { http_status: reading.http_status }),
        ref,
      }),
      sourceProbeData,
    )
  })
  return app
}
