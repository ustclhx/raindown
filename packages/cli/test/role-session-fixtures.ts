import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { initRaindownHome, raindownPaths } from '@raindown/core'
import { writeEntry } from '../../core/test/helpers.ts'

/**
 * MCP 角色会话测试共用的夹具（第 8 节写在 `mcp-role.test.ts` 里，第 12 节端到端复用，抽到这里）：
 * 请求计数器、会话的数据目录、真实的 `raindown mcp --role` 子进程会话、六个基础工具的调用清单。
 * 调用方传入自己的临时目录登记与关闭登记，测试结束时统一清理。
 */

export const main = fileURLToPath(new URL('../src/main.ts', import.meta.url))
export const STUB = fileURLToPath(new URL('./fixtures/kb-local-forbidden.ts', import.meta.url))

/** 调用方的清理登记：临时目录与关闭函数。 */
export interface Track {
  roots: string[]
  closers: (() => Promise<unknown> | unknown)[]
}

export const tempDirIn = (track: Track, prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  track.roots.push(dir)
  return dir
}

export interface Seen {
  method: string
  path: string
  headers: Record<string, string>
}

export interface Counter {
  /** 计数器看到的请求。 */
  seen: Seen[]
  port: number
  /** 改写某个请求的响应（拿到中枢的原响应）。 */
  setOverride(fn: ((path: string, body: string) => string | undefined) | undefined): void
  stop(): void
}

/** 请求计数器：记下每个请求的方法、路径与请求头，再原样转给 `target()` 指向的中枢。 */
export function startCounter(track: Track, target: () => string): Counter {
  const seen: Seen[] = []
  let override: ((path: string, body: string) => string | undefined) | undefined
  const counter = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url)
      seen.push({
        method: req.method,
        path: url.pathname,
        headers: Object.fromEntries(req.headers.entries()),
      })
      const forwarded = await fetch(`${target()}${url.pathname}${url.search}`, {
        method: req.method,
        headers: req.headers,
        ...(req.method === 'POST' ? { body: await req.text() } : {}),
      })
      const text = await forwarded.text()
      return new Response(override?.(url.pathname, text) ?? text, {
        status: forwarded.status,
        headers: { 'Content-Type': 'application/json' },
      })
    },
  })
  let stopped = false
  const stop = () => {
    if (stopped) return
    stopped = true
    counter.stop(true)
  }
  track.closers.push(stop)
  return {
    seen,
    port: counter.port as number,
    setOverride: (fn) => {
      override = fn
    },
    stop,
  }
}

/** 会话的数据目录：只有 config/hub.yaml 指到计数器，和一份有效的使用者令牌。 */
export async function counterHome(
  track: Track,
  counterPort: number,
  userToken: string,
  o: { brain?: boolean } = {},
): Promise<string> {
  const home = join(tempDirIn(track, 'raindown-mcp-role-session-'), 'home')
  if (o.brain) {
    const init = await initRaindownHome(home)
    if (!init.ok) throw new Error(init.error.message)
    // 本机知识库放与中枢不同的内容：返回里出现它就说明读了本地。
    writeEntry(home, 'concepts/local-only', {
      type: 'concept',
      title: '发布清单 本机专有',
      summary: '只在会话本机的条目',
      scope: 'work',
    })
  }
  mkdirSync(join(home, 'config'), { recursive: true })
  mkdirSync(join(home, 'state'), { recursive: true })
  writeFileSync(join(home, 'config', 'hub.yaml'), `port: ${counterPort}\n`)
  writeFileSync(raindownPaths(home).hubToken, `${userToken}\n`)
  return home
}

/** 测试进程自己的环境，去掉 RAINDOWN_*、FLOW_* 后再按用例加。 */
export const baseEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      (e): e is [string, string] => e[1] !== undefined && !/^(RAINDOWN|FLOW)_/.test(e[0]),
    ),
  )

/** 工具返回的 JSON 文档；形状随工具而变，测试里逐层读取并断言。 */
// biome-ignore lint/suspicious/noExplicitAny: 工具返回的形状随工具而变
export type Doc = { ok: boolean; data?: any; error?: any }

export interface Session {
  client: Client
  /** 调用工具：解析成 JSON 文档，同时保留工具返回的原始文字（逐字比较用）。 */
  call(
    name: string,
    args?: Record<string, unknown>,
  ): Promise<{ isError: boolean; doc: Doc; text: string }>
  tools(): Promise<{ name: string; description?: string | undefined; inputSchema: unknown }[]>
  /** 本地知识库替身被调用的记录（没加载替身时为空）。 */
  localKbCalls(): string
}

/**
 * 起一个真实的角色会话子进程：`bun packages/cli/src/main.ts mcp --role <标识>`，经 stdio 连接。
 * `args` 给出时整段替换启动参数（第 12 节按生成的配置原样启动）。
 */
export async function roleSession(
  track: Track,
  home: string,
  o: { role?: string; env?: Record<string, string>; stub?: boolean; args?: string[] } = {},
): Promise<Session> {
  const mark = join(tempDirIn(track, 'raindown-mcp-role-mark-'), 'kb-local.log')
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      ...(o.stub ? ['--preload', STUB] : []),
      ...(o.args ?? [main, 'mcp', '--role', o.role ?? 'helper']),
    ],
    env: { ...baseEnv(), RAINDOWN_HOME: home, KB_LOCAL_MARK: mark, ...o.env },
    stderr: 'pipe',
  })
  const client = new Client({ name: 'raindown-role-test', version: '0.0.0' })
  await client.connect(transport)
  track.closers.push(() => client.close())
  return {
    client,
    call: async (name, args = {}) => {
      const res = await client.callTool({ name, arguments: args })
      const content = res.content as { type: string; text: string }[]
      const text = content[0]?.text ?? ''
      return { isError: res.isError === true, doc: JSON.parse(text), text }
    },
    tools: async () => (await client.listTools()).tools,
    localKbCalls: () => (existsSync(mark) ? readFileSync(mark, 'utf8') : ''),
  }
}

export const errorCode = (r: { doc: { error?: { code?: string } } }) => r.doc.error?.code

/** 角色会话调用六个工具各一次时用的参数。 */
export const SIX_CALLS: [string, Record<string, unknown>][] = [
  ['task_list', {}],
  ['task_claim', { id: 't-whatever' }],
  ['task_show', { id: 't-whatever' }],
  [
    'raindown_report',
    { id: 't-whatever', claim_id: `c-${'0'.repeat(16)}`, status: 'progress', summary: '在做' },
  ],
  ['kb_search', { query: '发布清单' }],
  ['kb_get', { id: 'concepts/release' }],
]

/** 角色会话的六个基础工具：由本文件的调用清单独立固定，不从生产常量反算。 */
export const SIX: string[] = SIX_CALLS.map(([name]) => name)

/** 直接请求中枢的调用（本人令牌或指定令牌）。 */
export type HubCall = (
  path: string,
  o?: { token?: string; method?: string; body?: unknown; headers?: Record<string, string> },
) => Promise<{ status: number; body: Record<string, unknown> & { ok: boolean } }>

/** 真实的派工令牌（托管任务派给节点时发给 worker 的那份）。 */
export async function dispatchToken(call: HubCall, workspace = 'ws/demo'): Promise<string> {
  const created = await call('/v1/tasks', {
    body: { goal: '查资料', workspace, role: 'dev', executor: 'fake' },
  })
  if (created.status !== 201) throw new Error(`没建成托管任务：${JSON.stringify(created.body)}`)
  const registered = await call('/v1/nodes', {
    body: { node_id: 'n-role', hostname: 'test', version: '1', capabilities: ['executor:fake'] },
  })
  if (registered.status !== 200) throw new Error(`没登记节点：${JSON.stringify(registered.body)}`)
  const acquired = await call('/v1/leases', {
    body: { node_id: 'n-role', capabilities: ['executor:fake'], wait_s: 0 },
  })
  const token = (acquired.body.data as { lease?: { dispatch_token?: string } }).lease
    ?.dispatch_token
  if (!token) throw new Error(`没拿到派工令牌：${JSON.stringify(acquired.body)}`)
  return token
}
