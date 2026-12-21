/**
 * MCP 网络入口的出错映射与超时（add-bot-access 2.9、D4），由 `mcp-entry-errors.test.ts` 在子进程里运行：
 * 父进程捕获这个进程的全部输出（含中枢日志和异常栈），只比较"是否含标记、凭据、摘要"的布尔值。
 * 这里把每一类请求的结果写成 JSON 交给父进程（写进 `RAINDOWN_ENTRY_PROBE_OUT` 指的文件，不打印），
 * 结果里只有状态码、机器码、布尔值、计数和耗时，不带响应原文。不是测试文件，不会被 bun test 收集。
 */
import { writeFileSync } from 'node:fs'
import {
  createRoleMcpServer,
  handleRoleMcpHttp,
  ListToolsRequestSchema,
  serveMcpHttp,
} from '@raindown/mcp'
import { Hono } from 'hono'
import { WebStandardStreamableHTTPServerTransport } from '../../../mcp/test/helpers.ts'
import { sha256Hex } from '../../src/index.ts'
import { asMiddleware } from '../../src/server/auth.ts'
import {
  AA,
  callMsg,
  type EntryHub,
  keepAliveClient,
  type RpcDoc,
  roleSecret,
  startEntryHub,
} from '../mcp-entry-fixtures.ts'
import { cleanRoots } from '../roles-fixtures.ts'

const marker = process.env.RAINDOWN_ENTRY_PROBE_MARKER ?? ''
const out = process.env.RAINDOWN_ENTRY_PROBE_OUT ?? ''
if (marker === '' || out === '') throw new Error('缺少标记或结果文件')
const secret = roleSecret(AA)
const digest = sha256Hex(secret)

let unhandled = 0
process.on('unhandledRejection', (err) => {
  unhandled++
  // 原样打印：父进程检查输出里有没有标记和凭据。
  console.error('unhandledRejection', err)
})

/** 中枢内部处理 `GET /v1/tasks` 的测试开关：抛错、挂住等响应、挂住读响应体。 */
type Mode = 'pass' | 'throw' | 'hang-response' | 'hang-body' | 'slow-then-hang-body'
let mode: Mode = 'pass'
let tasksHits = 0
/** 每一路挂起的内部处理真正结束的次数（放行后等这三个信号，不按固定时长等）。 */
const hangDone: Record<string, number> = {}
const doneWaiters: (() => void)[] = []
const markDone = (which: Mode) => {
  hangDone[which] = (hangDone[which] ?? 0) + 1
  for (const w of doneWaiters.splice(0)) w()
}
let release: () => void = () => {}
let gate = Promise.resolve()
const arm = () => {
  gate = new Promise<void>((r) => {
    release = r
  })
}
const extra = new Hono()
extra.use(
  '/v1/tasks',
  asMiddleware(async (c, next) => {
    if (c.req.method !== 'GET') return next()
    tasksHits++
    const current = mode
    if (current === 'throw') {
      // 异常文字里带标记和凭据：中枢 onError 会把它（遮蔽后）放进 500 的说明，网络通道不能转交。
      throw new Error(`内部炸了 ${marker} ${c.req.header('authorization') ?? ''}`)
    }
    if (current === 'hang-response') await gate
    // 先慢 3 秒才给响应头，再挂住响应体：读响应体只能用剩下的 2 秒。
    if (current === 'slow-then-hang-body') await Bun.sleep(3000)
    await next()
    if (current === 'hang-response') markDone(current)
    if (current === 'hang-body' || current === 'slow-then-hang-body') {
      const text = await c.res.text()
      const head = new TextEncoder().encode(text.slice(0, 5))
      const rest = new TextEncoder().encode(text.slice(5))
      c.res = new Response(
        new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(head)
            await gate
            controller.enqueue(rest)
            controller.close()
            markDone(current)
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }
  }),
)

// 正向对照：输出确实被父进程捕获（父进程能在输出里找到这一行）。
console.error(`entry-probe-canary-${marker.length}`)

const roots: string[] = []
const results: Record<string, unknown> = {}
let h: EntryHub | undefined
try {
  h = await startEntryHub(roots, {
    hub: {
      mount: [{ path: '/', app: extra }],
      // 中枢日志照常打印，父进程检查。
      logger: { info: (m: unknown) => console.log(m), warn: (m: unknown) => console.warn(m) },
    },
  })
  const hub = h
  const leak = (text: string) => ({
    marker: text.includes(marker),
    secret: text.includes(secret),
    digest: text.includes(digest),
  })
  /** 说明是哪一句固定文字（在这里比较，只把比较结果交给父进程，不交原文）。 */
  const FIXED: Record<string, string> = {
    internal: '中枢内部出错',
    unavailable: '中枢这次没有及时处理，请先查任务状态再决定是否重做',
    unknownTool: '没有这个工具',
  }
  const fixedKind = (message: unknown) =>
    typeof message !== 'string'
      ? null
      : (Object.entries(FIXED).find(([, text]) => text === message)?.[0] ?? 'other')
  const record = (name: string, r: { status: number; text: string }, extraFields = {}) => {
    let doc: RpcDoc = {}
    try {
      doc = JSON.parse(r.text)
    } catch {
      doc = {}
    }
    const toolText = doc.result?.content?.[0]?.text
    const tool = typeof toolText === 'string' ? JSON.parse(toolText) : undefined
    results[name] = {
      status: r.status,
      v1: typeof doc.error?.code === 'string' ? doc.error.code : null,
      v1Message: fixedKind(doc.error?.message),
      hasData: doc.error !== undefined && 'data' in doc.error,
      rpc: typeof doc.error?.code === 'number' ? doc.error.code : null,
      id: doc.id ?? null,
      tool: tool?.error?.code ?? null,
      toolMessage: fixedKind(tool?.error?.message),
      isError: String(doc.result?.isError),
      leak: leak(r.text),
      ...extraFields,
    }
  }
  const rpc = (body: unknown, o?: Parameters<EntryHub['rpc']>[1]) => hub.rpc(body, o)

  // 信封层（/v1 信封）。
  record('bad-json', await rpc(null, { raw: `{"method":"${marker}"` }))
  record(
    'params-array',
    await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: [marker] }),
  )
  record(
    'version-header',
    await rpc(
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { headers: { 'MCP-Protocol-Version': `9-${marker}` } },
    ),
  )
  // JSON-RPC 层。
  record('unknown-method', await rpc({ jsonrpc: '2.0', id: 'req-1', method: `m/${marker}` }))
  record(
    'cursor-number',
    await rpc({
      jsonrpc: '2.0',
      id: 'req-1',
      method: 'tools/list',
      params: { cursor: 1, [marker]: 1 },
    }),
  )
  // 工具层：未知工具、操作参数错误。
  record('unknown-tool', await rpc(callMsg(`tool_${marker}`, { [marker]: marker }, 'req-1')))
  record('bad-args', await rpc(callMsg('task_claim', { id: 7, [marker]: marker }, 'req-1')))
  // ② 中枢内部处理抛错（内部请求回 500）。
  mode = 'throw'
  const hitsBefore = tasksHits
  // 正向对照：内部那次 500 的原文里确实带着标记（中枢 onError 转交了异常文字），网络通道要把它挡住。
  let inner = { status: 0, marker: false }
  hub.setInternal(async (request, next) => {
    const res = await next(request)
    const text = await res.clone().text()
    inner = { status: res.status, marker: text.includes(marker) }
    return res
  })
  record('internal-500', await rpc(callMsg('task_list', {}, 'req-1')), {
    hits: tasksHits - hitsBefore,
  })
  hub.setInternal(undefined)
  results.inner500 = inner
  mode = 'pass'
  // ③ 传输的 handleRequest 本身抛错。
  hub.setHandle(async (request, opts) => {
    const original = WebStandardStreamableHTTPServerTransport.prototype.handleRequest
    WebStandardStreamableHTTPServerTransport.prototype.handleRequest = async () => {
      throw new Error(`传输炸了 ${marker} ${secret}`)
    }
    try {
      return await handleRoleMcpHttp(request, opts)
    } finally {
      WebStandardStreamableHTTPServerTransport.prototype.handleRequest = original
    }
  })
  record('transport-throw', await rpc({ jsonrpc: '2.0', id: 'req-1', method: 'tools/list' }))
  // ④ 角色服务里 tools/list 的处理器抛错（开发包会接住它，回一个 200 的 JSON-RPC 错误）。
  hub.setHandle(async (request, opts) => {
    const { parsedBody, ...rest } = opts
    const server = createRoleMcpServer(rest)
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      throw Object.assign(new Error(`处理器炸了 ${marker} ${secret}`), { data: { marker } })
    })
    return serveMcpHttp(server, request, parsedBody)
  })
  record('handler-throw', await rpc({ jsonrpc: '2.0', id: 'req-1', method: 'tools/list' }))
  hub.setHandle(undefined)
  // 正向对照：同样的请求照常成功。
  record('control-list', await rpc({ jsonrpc: '2.0', id: 'req-1', method: 'tools/list' }))
  record('control-call', await rpc(callMsg('task_list', {}, 'req-1')))

  // ① 受控挂起：等响应、读响应体两种同时跑，各用一条 keep-alive 连接；10 秒后放行。
  arm()
  const started = Date.now()
  const hang = async (which: Mode) => {
    const client = keepAliveClient(hub.hub.port)
    mode = which
    const before = tasksHits
    const sentAt = Date.now()
    const sent = client.send(secret, callMsg('task_list', {}, 'req-1'))
    // 等这一次的内部请求到达，再换下一种（两种同时挂着）。
    while (tasksHits === before) await Bun.sleep(5)
    return { client, sent, before, sentAt }
  }
  const a = await hang('hang-response')
  const b = await hang('hang-body')
  const s = await hang('slow-then-hang-body')
  mode = 'pass'
  const [ra, rb, rs] = await Promise.all([a.sent, b.sent, s.sent])
  const hitsAtTimeout = tasksHits
  await Bun.sleep(Math.max(0, started + 10_000 - Date.now()))
  release()
  // 放行之后等三路内部处理各自结束的信号（最多 5 秒），再看外层连接上有没有多出字节、内部请求有没有重发。
  const allDone = () =>
    ['hang-response', 'hang-body', 'slow-then-hang-body'].every((m) => (hangDone[m] ?? 0) >= 1)
  const deadline = Date.now() + 5000
  while (!allDone() && Date.now() < deadline) {
    await new Promise<void>((r) => {
      doneWaiters.push(r)
      setTimeout(r, 100)
    })
  }
  // 内部处理结束后让事件循环把可能的后续写出处理完（若有第二个响应，会在这里落到连接上）。
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r))
  results.hangDone = { ...hangDone }
  for (const [name, r, c, sentAt] of [
    ['hang-response', ra, a.client, a.sentAt],
    ['hang-body', rb, b.client, b.sentAt],
    ['slow-then-hang-body', rs, s.client, s.sentAt],
  ] as const) {
    record(name, r, {
      elapsed: r.at - sentAt,
      extraBytes: c.pending(),
      open: !c.socket.destroyed,
    })
    c.socket.destroy()
  }
  results.hangHits = { atTimeout: hitsAtTimeout - a.before, afterRelease: tasksHits - a.before }
  results.unhandled = unhandled
} catch (err) {
  // 失败时也只把出错的类型交给父进程，原文照常打印到输出里（父进程会检查输出里没有标记）。
  console.error(err)
  results.crashed = String((err as Error)?.name ?? 'Error')
} finally {
  await h?.hub.stop()
  cleanRoots(roots)
  writeFileSync(out, JSON.stringify(results))
}
