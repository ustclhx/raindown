/**
 * 类型测试（add-role-claims 0A.5）：只由 `bun run typecheck` 检查，不运行。
 * 接口定义漏填 `role` 或填了别的值，都过不了类型检查；读出事件的推导类型与落账类型分开。
 */
import { z } from 'zod'
import type { EventOf, LedgerEvent } from '../src/ledger/events.ts'
import { type EndpointDef, type TaskEventOut, taskEventOut } from '../src/ledger/protocol.ts'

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

// 读出模式（add-role-claims D6）：从模式推导出的类型允许缺提交键和摘要，落账类型仍然要求。
declare const submittedEvent: EventOf<'task.submitted'>
const { submit_key: _submitKey, digest: _digest, ...strippedPayload } = submittedEvent.payload
const stripped = { ...submittedEvent, payload: strippedPayload }
export const read: z.infer<typeof taskEventOut> = stripped
export const parsed: TaskEventOut = taskEventOut.parse(stripped)
export const readList: z.infer<typeof taskEventOut>[] = [stripped, submittedEvent]
// @ts-expect-error 落账仍须有提交键和摘要
export const write: LedgerEvent = stripped
