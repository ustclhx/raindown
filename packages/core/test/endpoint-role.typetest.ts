/**
 * 类型测试（add-role-claims 0A.5）：只由 `bun run typecheck` 检查，不运行。
 * 接口定义漏填 `role` 或填了别的值，都过不了类型检查。
 */
import { z } from 'zod'
import type { EndpointDef } from '../src/ledger/protocol.ts'

const response = z.object({})

export const declared: EndpointDef = {
  method: 'GET',
  path: '/v1/example',
  auth: true,
  role: 'deny',
  response,
}

// @ts-expect-error 漏填 role
export const missing: EndpointDef = { method: 'GET', path: '/v1/example', auth: true, response }

export const unknownValue: EndpointDef = {
  method: 'GET',
  path: '/v1/example',
  auth: true,
  // @ts-expect-error role 只能是 deny 或 scoped
  role: 'allow',
  response,
}

// 与 ENDPOINTS 相同的写法：表里任何一项漏填 role，satisfies 都会报错。
export const table = {
  // @ts-expect-error 漏填 role
  example: { method: 'GET', path: '/v1/example', auth: true, response },
} as const satisfies Record<string, EndpointDef>
