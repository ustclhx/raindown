import { expect, test } from 'bun:test'
import { z } from 'zod'
import type { JsonEndpoint, JsonEndpointOf } from '../src/daemon/client.ts'
import { endpointSchemaEntries } from '../src/ledger/index.ts'
import {
  ENDPOINTS,
  type EndpointDef,
  type EndpointName,
  MCP_SPEC_URL,
  mcpEnvelope,
} from '../src/ledger/protocol.ts'
import { jsonSchemas } from '../src/schema/index.ts'

/**
 * `envelope: 'mcp'` 的接口（add-bot-access D17；hub-daemon "网络入口不在 JSON 接口类型里"）。
 * 夹具接口与真实的 `mcp`、`mcp-stream`（第 2 节挂上）都验：类型上不进 `HubClient` 的 JSON 接口，模式导出只有一条指向规范的说明。
 * 类型断言由 `bun run typecheck` 检查。
 */

const FIXTURE = {
  'tasks-list': ENDPOINTS['tasks-list'],
  'tasks-report': ENDPOINTS['tasks-report'],
  events: ENDPOINTS.events,
  mcp: {
    method: 'POST',
    path: '/v1/mcp',
    auth: true,
    role: 'scoped',
    envelope: 'mcp',
    response: mcpEnvelope,
  },
  'mcp-stream': {
    method: 'GET',
    path: '/v1/mcp',
    auth: true,
    role: 'scoped',
    envelope: 'mcp',
    response: mcpEnvelope,
  },
} as const satisfies Record<string, EndpointDef>

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false

type FixtureJson = JsonEndpointOf<typeof FIXTURE>
// 夹具里的 JSON 接口恰好是这两个：事件流和两个 MCP 入口都被排除。
export const fixtureExact: Equal<FixtureJson, 'tasks-list' | 'tasks-report'> = true
export const plain: FixtureJson = 'tasks-list'
// @ts-expect-error MCP 网络入口不在 JSON 接口类型里
export const mcpPost: FixtureJson = 'mcp'
// @ts-expect-error MCP 网络入口不在 JSON 接口类型里
export const mcpGet: FixtureJson = 'mcp-stream'
// @ts-expect-error 事件流不在 JSON 接口类型里
export const stream: FixtureJson = 'events'
// 真实接口表：排除规则没有多排除或少排除任何现有接口（事件流、两个 MCP 入口与两个专用地址）。
export const realExact: Equal<
  JsonEndpoint,
  Exclude<EndpointName, 'events' | 'mcp' | 'mcp-stream' | 'mcp-connect' | 'mcp-connect-stream'>
> = true
// @ts-expect-error 真实的 MCP 网络入口不在 JSON 接口类型里
export const realMcp: JsonEndpoint = 'mcp'
// @ts-expect-error 真实的 MCP 网络入口不在 JSON 接口类型里
export const realMcpStream: JsonEndpoint = 'mcp-stream'

test('夹具 MCP 接口只导出一条指向规范的说明，不导出请求与响应；其他接口照旧', () => {
  const entries = endpointSchemaEntries(FIXTURE)
  const files = Object.keys(entries).sort()
  expect(files.filter((f) => f.includes('/mcp'))).toEqual([
    'protocol/mcp-stream.schema.json',
    'protocol/mcp.schema.json',
  ])
  // 正向对照：普通接口照旧有请求与响应，事件流只有响应。
  expect(files).toContain('protocol/tasks-report.request.schema.json')
  expect(files).toContain('protocol/tasks-report.response.schema.json')
  expect(files).toContain('protocol/events.response.schema.json')
  for (const file of ['protocol/mcp.schema.json', 'protocol/mcp-stream.schema.json']) {
    const json = z.toJSONSchema((entries[file] as { schema: z.ZodType }).schema) as Record<
      string,
      unknown
    >
    expect(typeof json.description).toBe('string')
    expect(String(json.description).includes(MCP_SPEC_URL)).toBe(true)
    // 只是说明：没有描述消息内容的类型、属性或必填项。
    expect(['type', 'properties', 'required'].filter((k) => k in json)).toEqual([])
  }
})

test('真实导出：envelope 为 mcp 的接口只有指向规范的说明，其余接口都有响应模式', () => {
  const files = new Set(Object.keys(jsonSchemas()))
  const defs = Object.entries(ENDPOINTS as Record<string, EndpointDef>)
  expect(defs.length).toBeGreaterThan(0)
  // 真实接口表里恰好这四个是 MCP 信封。
  expect(defs.filter(([, d]) => d.envelope === 'mcp').map(([n]) => n)).toEqual([
    'mcp',
    'mcp-stream',
    'mcp-connect',
    'mcp-connect-stream',
  ])
  for (const [name, def] of defs) {
    const shape = [
      files.has(`protocol/${name}.schema.json`),
      files.has(`protocol/${name}.request.schema.json`),
      files.has(`protocol/${name}.response.schema.json`),
    ]
    expect([name, ...shape]).toEqual(
      def.envelope === 'mcp'
        ? [name, true, false, false]
        : [name, false, def.request !== undefined, true],
    )
  }
})
