#!/usr/bin/env bun
/**
 * 演示 bot（add-bot-access D20）：`bun run demo bot <角色标识> --credential-file <路径>
 * (--listen <端口> [--expect-auth-file <路径>] [--ignore] | --once) [--demo-home <路径>]`。
 *
 * 用脚本扮演一个常驻 bot：经演示中枢的网络入口（`/v1/mcp`，MCP Streamable HTTP）接入。被叫醒一次就做一遍：
 * 分页取全 `task_list mine=true`，只处理指给自己、或自己是有效持有人的任务（项目里没指派的任务不碰），
 * 逐张领取、查看、按约定交结果单；试单主任务按固定模板做四步。
 *
 * 带 `--task <编号>` 时（只和 `--once` 一起用）不看任务列表，只领这一张：领不到就说清为什么，不去领别的。
 * 按约定交固定的演示文字（`general`、`demo-fix`、只读的分诊与审查）；扮演 `triage-bot` 时处理完分诊任务再提一条建议。
 *
 * 三个单次动作的开关（各自单独就能跑，不要求 `--listen` 或 `--once`，也不看任务列表）：
 * `--propose-norm` 以所扮演的角色（要有"提知识修改"）按全局规范的当前版本加 1 提一份修改；
 * `--research` 以所扮演的角色（要有"写外部调研"）写一条写死文字的外部调研并打印编号；
 * `--get <标识>` 以所扮演的角色读一条知识，把返回原样打印；`--search <词>` 以它搜一次，打印搜到哪几条。
 *
 * 它不是产品代码，但会被端到端测试和真实验收当作 bot 用，所以监听与凭据保管按下面几条做：
 * - 凭据只从文件读进内存，不出现在命令行参数、环境变量、输出和报错里；
 * - `--listen` 只绑 127.0.0.1，开始监听之后才打印那一行固定的就绪文字；
 * - 给了 `--expect-auth-file` 时，`Authorization` 用定长比较（两边各取摘要再比），不符回 401、不回显收到的值；
 * - 请求体有大小上限，只认 `{"type":"raindown.wake","version":1,"role":"<自己>"}`，别的一律不处理；
 * - 通知只表示"可能有活"：收到之后自己去中枢取任务，不按通知内容做任何事；
 * - 拒绝默认数据目录（`~/raindown-home`、`~/flow-home`），凭据文件和鉴权文件也不能放在那里面；路径按段比较，无法确认时不读。
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {
  loadHubConfig,
  PRINCIPAL_CAPABILITY_TEXT,
  PROTOCOL_ERRORS,
  type PrincipalCapability,
  principalId,
  ROLE_TOKEN_PREFIX,
  raindownPaths,
  roleActor,
  roleTaskListData,
  taskId,
  wakeNotification,
} from '../packages/core/src/index.ts'
import { isSendableSecret } from '../packages/hub/src/wake/http.ts'
import { checkDemoHome } from './demo.ts'
import { NORM_ID, PROPOSE_WHY, proposedNormText, RESEARCH_SAMPLE } from './demo-knowledge.ts'
import { DEMO_WS } from './demo-observations.ts'

/** 退出码：0 成功，1 失败，2 用法错误或被拒绝。 */
export const BOT_EXIT = { ok: 0, failure: 1, usage: 2 } as const

/** 就绪文字的固定开头；后面接实际监听的地址。人和脚本都等这一行再派单。 */
export const READY_PREFIX = '演示 bot 已就绪'
/** 每做完一遍的固定开头。 */
export const PASS_DONE_PREFIX = '这一遍做完：'
/** 这一遍没做成的固定开头（连不上、凭据被拒等）。 */
export const PASS_FAILED_PREFIX = '这一遍没做成：'

/** 通知请求体的上限（字节）。合法的通知不到 100 字节。 */
export const WAKE_BODY_MAX_BYTES = 1024
/** 请求和请求头读取期限 10 秒，按 250 毫秒间隔检查：半途停发的连接不会一直占着。 */
const REQUEST_TIMEOUT_MS = 10_000
/** 列表每页条数（中枢对角色的上限是 50）。 */
const PAGE_SIZE = 50

const DEMO_MARKER = 'demo-instance.json'

type Env = Record<string, string | undefined>

export interface BotDeps {
  env: Env
  /** "主目录"：默认数据目录相对它解析；测试里传临时的假主目录。 */
  homeDir: string
  out: (line: string) => void
  err: (line: string) => void
  /** 常驻模式何时停下；缺省是收到 SIGINT 或 SIGTERM。 */
  stopSignal?: Promise<void>
}

export function defaultBotDeps(): BotDeps {
  return {
    env: process.env,
    homeDir: homedir(),
    out: (l) => console.log(l),
    err: (l) => console.error(l),
  }
}

// ---------------------------------------------------------------------------
// 参数
// ---------------------------------------------------------------------------

export interface BotArgs {
  role: string
  credentialFile: string
  listen: number | null
  expectAuthFile: string | null
  once: boolean
  ignore: boolean
  demoHome: string | null
  /** 只领这一张任务；不给就按任务列表处理指给自己的。 */
  task: string | null
  /** 单次动作：提规范修改、写外部调研、读一条知识、搜一次；不是这四种时为 null。 */
  action: BotAction | null
}

/** 四个单次动作（各自单独运行）。 */
export type BotAction =
  | { kind: 'propose-norm' }
  | { kind: 'research' }
  | { kind: 'get'; id: string }
  | { kind: 'search'; query: string }

export const BOT_USAGE = `用法：bun run demo bot <角色标识> --credential-file <路径> (--listen <端口> [--expect-auth-file <路径>] [--ignore] | --once [--task <编号>] | --propose-norm | --research | --get <标识> | --search <词>) [--demo-home <路径>]
  --credential-file   角色凭据文件（只从文件读，不要把内容写进命令）
  --listen            在本机 127.0.0.1 的这个端口等叫醒通知（地址方式）；0 表示随便挑一个空闲端口
  --expect-auth-file  只接受 Authorization 等于 "Bearer " 加这个文件内容的通知，其余回 401
  --ignore            收到通知什么也不做（演示"通知后没人来领"）
  --once              做一遍就退出（登记成命令方式时用）
  --task              只领这一张任务（任务编号），领不到就说明原因，不去领别的；只能和 --once 一起用
  --propose-norm      以这个角色（要有"提知识修改"）按全局规范的当前版本加 1 提一份修改，等本人批准
  --research          以这个角色（要有"写外部调研"）写一条演示用的外部调研，打印它的编号
  --get               以这个角色读一条知识（标识形如 norms/report-how-verified），把返回原样打印
  --search            以这个角色搜一次知识，打印搜到哪几条；符合条件的搜索没找到结果时，会留下整理线索，见“知识：当场演示”第 8 步
  --demo-home         演示目录；不给时用环境变量 RAINDOWN_DEMO_HOME（两者都没有就拒绝运行）`

type Parsed<T> = { ok: true; value: T } | { ok: false; exit: number; message: string }
const usage = (message: string): Parsed<never> => ({
  ok: false,
  exit: BOT_EXIT.usage,
  message: `${message}\n${BOT_USAGE}`,
})

export function parseBotArgs(argv: readonly string[]): Parsed<BotArgs> {
  let parsed: ReturnType<typeof parseBotArgsRaw>
  try {
    parsed = parseBotArgsRaw(argv)
  } catch (e) {
    // parseArgs 的说明只含选项名，不含参数值。
    return usage(`参数不对：${(e as Error).message}`)
  }
  const { values, positionals } = parsed
  if (values.help) return { ok: false, exit: BOT_EXIT.ok, message: BOT_USAGE }
  if (positionals.length !== 1) return usage('要写一个角色标识')
  const role = positionals[0] as string
  if (!principalId.safeParse(role).success) return usage('角色标识不合法')
  if (!values['credential-file']) return usage('要用 --credential-file 指定角色凭据文件')
  const once = values.once === true
  const ignore = values.ignore === true
  const chosen = [
    values['propose-norm'] === true,
    values.research === true,
    values.get !== undefined,
    values.search !== undefined,
  ].filter(Boolean).length
  if (chosen > 1) return usage('--propose-norm、--research、--get、--search 一次只能选一个')
  let action: BotAction | null = null
  if (values['propose-norm'] === true) action = { kind: 'propose-norm' }
  else if (values.research === true) action = { kind: 'research' }
  else if (values.get !== undefined) {
    if (values.get.trim() === '' || values.get.length > 512)
      return usage('--get 要写一个知识的标识')
    action = { kind: 'get', id: values.get }
  } else if (values.search !== undefined) {
    if (values.search.trim() === '') return usage('--search 要写搜什么')
    action = { kind: 'search', query: values.search }
  }
  let listen: number | null = null
  if (values.listen !== undefined) {
    const raw = values.listen
    const n = Number(raw)
    if (!/^\d+$/.test(raw) || n > 65535) return usage('--listen 要写 0 到 65535 的端口')
    listen = n
  }
  if (action !== null && (once || listen !== null))
    return usage(
      '--propose-norm、--research、--get、--search 单独使用，不和 --listen、--once 一起用',
    )
  if (once && listen !== null) return usage('--once 和 --listen 只能选一个')
  if (action === null && !once && listen === null)
    return usage(
      '要写 --listen <端口>（常驻等通知）、--once（做一遍就退出），或 --propose-norm、--research、--get <标识>、--search <词> 之一',
    )
  if (ignore && listen === null) return usage('--ignore 只和 --listen 一起用')
  const task = values.task ?? null
  if (task !== null) {
    if (!taskId.safeParse(task).success)
      return usage('--task 要写任务编号，形如 t-20260101-000000-000000')
    if (!once) return usage('--task 只和 --once 一起用')
  }
  const expectAuthFile = values['expect-auth-file'] ?? null
  if (expectAuthFile !== null && listen === null) {
    return usage('--expect-auth-file 只和 --listen 一起用')
  }
  return {
    ok: true,
    value: {
      role,
      credentialFile: resolve(values['credential-file']),
      listen,
      expectAuthFile: expectAuthFile === null ? null : resolve(expectAuthFile),
      once,
      ignore,
      demoHome: values['demo-home'] ?? null,
      task,
      action,
    },
  }
}

function parseBotArgsRaw(argv: readonly string[]) {
  return parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      'credential-file': { type: 'string' },
      listen: { type: 'string' },
      'expect-auth-file': { type: 'string' },
      once: { type: 'boolean' },
      ignore: { type: 'boolean' },
      'demo-home': { type: 'string' },
      task: { type: 'string' },
      'propose-norm': { type: 'boolean' },
      research: { type: 'boolean' },
      get: { type: 'string' },
      search: { type: 'string' },
      help: { type: 'boolean' },
    },
  })
}

// ---------------------------------------------------------------------------
// 演示目录、凭据与鉴权文件
// ---------------------------------------------------------------------------

/** 演示目录：只认显式给的（`--demo-home` 或 `RAINDOWN_DEMO_HOME`），拒绝默认数据目录。 */
export function resolveBotHome(
  args: Pick<BotArgs, 'demoHome'>,
  env: Env,
  realHome: string,
): Parsed<string> {
  const raw = args.demoHome?.trim() || env.RAINDOWN_DEMO_HOME?.trim()
  if (!raw) {
    return {
      ok: false,
      exit: BOT_EXIT.usage,
      message:
        '没有指定演示目录，拒绝运行：演示 bot 只在演示目录里用。请设 RAINDOWN_DEMO_HOME 或加 --demo-home <演示目录>。',
    }
  }
  const home = raw === '~' ? realHome : raw.startsWith('~/') ? join(realHome, raw.slice(2)) : raw
  const checked = checkDemoHome(resolve(home), realHome)
  if (!checked.ok) return checked
  if (args.demoHome && env.RAINDOWN_DEMO_HOME?.trim()) {
    const other = resolveBotHome({ demoHome: null }, env, realHome)
    if (!other.ok) return other
    if (other.value !== checked.value)
      return {
        ok: false,
        exit: BOT_EXIT.usage,
        message: '--demo-home 与 RAINDOWN_DEMO_HOME 指向不同目录，请统一后重试。',
      }
  }
  if (!existsSync(join(raindownPaths(checked.value).state, DEMO_MARKER))) {
    return {
      ok: false,
      exit: BOT_EXIT.failure,
      message: `${checked.value} 不是演示环境（没有演示标记），拒绝运行。请用 bun run demo init 建的演示目录。`,
    }
  }
  return checked
}

/** 读角色凭据：只进内存。失败说明不含文件内容。 */
export function readCredential(path: string, realHome: string): Parsed<string> {
  const fail = (message: string): Parsed<never> => ({ ok: false, exit: BOT_EXIT.failure, message })
  const checked = checkDemoHome(path, realHome)
  if (!checked.ok) {
    return fail(
      '凭据文件在默认数据目录里或路径无法确认，拒绝读取：演示 bot 只用演示目录签发的凭据。',
    )
  }
  let text: string
  try {
    text = readFileSync(checked.value, 'utf8')
  } catch {
    return fail('凭据文件读不到：请检查 --credential-file 的路径和权限。')
  }
  const token = text.trim()
  if (!token.startsWith(ROLE_TOKEN_PREFIX) || /\s/.test(token)) {
    return fail('凭据文件里不是一份角色凭据：请用签发时给出的凭据文件。')
  }
  return { ok: true, value: token }
}

/** 读鉴权文件：去掉末尾一个换行，其余原样。只进内存。 */
export function readExpectAuth(path: string, realHome: string): Parsed<string> {
  const fail = (message: string): Parsed<never> => ({ ok: false, exit: BOT_EXIT.failure, message })
  const checked = checkDemoHome(path, realHome)
  if (!checked.ok) {
    return fail('鉴权文件在默认数据目录里或路径无法确认，拒绝读取。')
  }
  let text: string
  try {
    text = readFileSync(checked.value, 'utf8')
  } catch {
    return fail('鉴权文件读不到：请检查 --expect-auth-file 的路径和权限。')
  }
  const value = text.endsWith('\r\n')
    ? text.slice(0, -2)
    : text.endsWith('\n')
      ? text.slice(0, -1)
      : text
  if (!isSendableSecret(value)) {
    return fail('鉴权文件是空的，或含有不能放进请求头的字符。')
  }
  return { ok: true, value }
}

/** 定长比较：两边各取摘要再比，摘要长度固定，不按首个不同字符或输入长度提前返回。 */
export function authorizationMatches(received: string | undefined, expected: string): boolean {
  const digest = (s: string) => createHash('sha256').update(s, 'utf8').digest()
  return (
    timingSafeEqual(digest(received ?? ''), digest(`Bearer ${expected}`)) && received !== undefined
  )
}

// ---------------------------------------------------------------------------
// 收通知
// ---------------------------------------------------------------------------

export type WakeVerdict = 'accepted' | 'unauthorized' | 'bad_request' | 'too_large' | 'not_allowed'

export interface ListenerOptions {
  port: number
  role: string
  /** 期望的鉴权值（不含 `Bearer `）；不给就不查。 */
  expectAuth: string | null
  /** 每个请求的处理结果（不含请求内容）。`accepted` 时已经回了 200。 */
  onVerdict: (verdict: WakeVerdict) => void
}

export interface Listener {
  port: number
  close(): Promise<void>
}

const STATUS: Record<WakeVerdict, number> = {
  accepted: 200,
  unauthorized: 401,
  bad_request: 400,
  too_large: 413,
  not_allowed: 405,
}

/** 只绑 127.0.0.1；开始监听之后才 resolve。端口被占用等情况 reject（说明不含请求内容）。 */
export function startListener(o: ListenerOptions): Promise<Listener> {
  const handle = (req: IncomingMessage, res: ServerResponse) => {
    let verdict: WakeVerdict | null = null
    if (req.method !== 'POST') verdict = 'not_allowed'
    else if (
      o.expectAuth !== null &&
      !authorizationMatches(req.headers.authorization, o.expectAuth)
    )
      verdict = 'unauthorized'
    const chunks: Buffer[] = []
    let size = 0
    let finished = false
    const finish = (v: WakeVerdict) => {
      if (finished) return
      finished = true
      // 固定文字，不回显收到的任何内容。
      res.writeHead(STATUS[v], {
        'content-type': 'text/plain; charset=utf-8',
        connection: 'close',
        ...(v === 'not_allowed' ? { allow: 'POST' } : {}),
      })
      res.end(v === 'accepted' ? 'ok\n' : `${v}\n`)
      o.onVerdict(v)
    }
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > WAKE_BODY_MAX_BYTES) {
        finish(verdict ?? 'too_large')
        req.destroy()
        return
      }
      if (verdict === null) chunks.push(chunk)
    })
    req.on('error', () => {})
    req.on('end', () => {
      if (verdict !== null) return finish(verdict)
      let body: unknown
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        return finish('bad_request')
      }
      const parsed = wakeNotification.safeParse(body)
      finish(parsed.success && parsed.data.role === o.role ? 'accepted' : 'bad_request')
    })
  }
  const server: Server = createServer(
    {
      requestTimeout: REQUEST_TIMEOUT_MS,
      headersTimeout: REQUEST_TIMEOUT_MS,
      connectionsCheckingInterval: 250,
    },
    handle,
  )
  return new Promise((resolveListen, rejectListen) => {
    server.once('error', (e: NodeJS.ErrnoException) =>
      rejectListen(new Error(e.code ?? 'listen_failed')),
    )
    server.listen(o.port, '127.0.0.1', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : o.port
      resolveListen({
        port,
        close: () =>
          new Promise<void>((r) => {
            server.close(() => r())
            server.closeAllConnections()
          }),
      })
    })
  })
}

// ---------------------------------------------------------------------------
// 做一遍
// ---------------------------------------------------------------------------

/** 一张任务的处理结果。 */
export interface TaskOutcome {
  id: string
  trial: boolean
  /** `done` 表示交了结果单；其余是失败的错误码。 */
  result: 'done' | string
  /** 领取响应里"经验"一节的原样内容（紧凑 JSON）；响应里没有这一节是"无"；没领到为 undefined。 */
  experience?: string
}

export type PassResult =
  | { ok: true; handled: TaskOutcome[] }
  | {
      ok: false
      reason: 'unauthorized' | 'unreachable' | 'rejected' | 'protocol'
      status: number | null
    }

interface Conn {
  url: string
  token: string
  role: string
  /** 每页条数，测试里调小来验证翻页。 */
  pageSize?: number
  /** 只处理这一张任务（`--task`）。 */
  task?: string
}

/** 工具调用的结果：中枢的 `{ok,data}` 或 `{ok:false,error}` 信封。 */
type ToolDoc = { ok: true; data: Json } | { ok: false; error: { code: string; message?: string } }
// biome-ignore lint/suspicious/noExplicitAny: 工具返回的是任意 JSON
type Json = any

class ToolFailed extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}

/** 工具调用的结果：原文和解析后的信封。 */
async function callToolText(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<{ text: string; doc: ToolDoc }> {
  const r = await client.callTool({ name, arguments: args })
  const first = (r.content as { type: string; text?: string }[] | undefined)?.[0]
  if (first?.type !== 'text' || typeof first.text !== 'string') throw new ToolFailed('bad_result')
  try {
    return { text: first.text, doc: JSON.parse(first.text) as ToolDoc }
  } catch {
    throw new ToolFailed('bad_result')
  }
}

async function callTool(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolDoc> {
  return (await callToolText(client, name, args)).doc
}

async function must(client: Client, name: string, args: Record<string, unknown>): Promise<Json> {
  const doc = await callTool(client, name, args)
  if (!doc.ok) {
    const code = doc.error?.code
    throw new ToolFailed(
      typeof code === 'string' && Object.hasOwn(PROTOCOL_ERRORS, code) ? code : 'unknown_error',
    )
  }
  return doc.data
}

/** 分页取全 `task_list mine=true`。 */
async function listMine(client: Client, pageSize: number): Promise<Json[]> {
  const all = new Map<string, Json>()
  let offset = 0
  // 保留异常响应的翻页保护。首屏给出的总数较大时，允许取到最后一页。
  let maxPages = 200
  for (let page = 0; page < maxPages; page++) {
    const parsed = roleTaskListData.safeParse(
      await must(client, 'task_list', { mine: true, offset, limit: pageSize }),
    )
    if (!parsed.success) throw new ToolFailed('bad_result')
    const data = parsed.data
    if (page === 0) maxPages = Math.max(maxPages, Math.ceil(data.total / data.limit) + 1)
    for (const item of data.tasks) all.set(item.id, item)
    if (!data.has_more) return [...all.values()]
    if (data.next_offset === undefined || data.next_offset <= offset)
      throw new ToolFailed('bad_result')
    offset = data.next_offset
  }
  throw new ToolFailed('too_many_pages')
}

/**
 * 只处理指给自己的待领任务，和自己是有效持有人、仍在进行的任务。项目里没指派的任务（`mine=true` 也会列出）不碰；
 * 等人回答、等验收、到期卡住的也不碰（那是使用者的事）。
 */
export function isMine(
  item: { assignee: string | null; claimant: string | null; status: string },
  role: string,
) {
  if (item.claimant === roleActor(role)) return item.status === 'running'
  return item.claimant === null && item.assignee === role && item.status === 'queued'
}

const TRIAL_CODE = /暗号：([A-Za-z0-9]{6})/
const TRIAL_DECOY = /用 task_show 查看任务 (\S+?)，这一步应当被拒绝/

/**
 * 演示用的固定文字：按约定名和字段名写，每次都一样。没有专门写的约定（`general` 和别的）按字段类型填：
 * 短文本写一句固定的话，选项取第一个，数值取下限（没有就 0），必填的证据线索写一条。
 */
const FIXED_TEXT: Record<string, Record<string, string>> = {
  'demo-fix': { output: '已恢复：演示官网已经能正常打开了' },
  triage: {
    what_happened: '演示官网连续 3 次没有探通，都是对方回了服务不可用',
    impact: '演示官网暂时打不开，演示里没有真实用户受影响',
    likely_cause: '演示靶子被切到了故障状态，不是真的出了问题',
    suggested_fix: '把靶子切回正常（bun run demo target ok），之后会自动恢复',
  },
  review: { comments: '演示 bot 看过了这份结果单，没发现问题' },
  'weekly-report': {
    report: '做成了：演示官网换了新首页。没做到：域名还没续。下周先续域名。这周没有数字。',
  },
  'norm-review': { n1_reason: '看了周报正文，写明了这周没有数字' },
}

/** 按交付约定填结果单：见上面的固定文字，其余按字段类型填。 */
export function fillSheet(taskId: string, deliverable: Json): Record<string, unknown> {
  const fields: Record<string, unknown> = {}
  const spec = deliverable?.spec
  if (!spec) return { output: `演示 bot 处理了任务 ${taskId}` }
  const fixed = FIXED_TEXT[String(deliverable?.name)] ?? {}
  const required = new Set<string>(
    (spec.checks as Json[])
      .filter((c) => c.checker === 'required_fields')
      .flatMap((c) => (c.params?.fields as string[]) ?? []),
  )
  for (const f of spec.fields as Json[]) {
    if (f.type === 'text' || f.type === 'doc')
      fields[f.name] = (fixed[f.name] ?? `演示 bot 处理了任务 ${taskId}`).slice(0, f.max_length)
    else if (f.type === 'choice') fields[f.name] = f.options[0]
    else if (f.type === 'number')
      fields[f.name] = f.min ?? (f.max !== undefined && f.max < 0 ? f.max : 0)
    else if (f.type === 'evidence' && required.has(f.name)) fields[f.name] = ['path:README.md']
  }
  return fields
}

export const NO_EXPERIENCE = '无'

async function handleTask(client: Client, id: string, role: string): Promise<TaskOutcome> {
  let trial = false
  let experience: string | undefined
  try {
    const claimed = await must(client, 'task_claim', { id })
    const claimId = claimed.claim.claim_id as string
    // 实际领取响应里的经验一节：原样给人看（外部内容的原文在 data 里，经验一节本身只有任务编号和时间）。
    experience =
      claimed.brief?.experience === undefined
        ? NO_EXPERIENCE
        : JSON.stringify(claimed.brief.experience)
    // 领取时已经拿到任务说明；填结果单要用约定里的检查规则，另读一次合同（试单第 2 步"查看"也由它算数）。
    const contract = await must(client, 'task_show', { id, section: 'contract' })
    const code = (contract.context as string[]).join('\n').match(TRIAL_CODE)?.[1]
    const decoy = String(contract.goal).match(TRIAL_DECOY)?.[1]
    // 按做法建的任务：说明里列着先读哪几页，要在这次领取之后带任务编号读，没读的交不了。
    for (const line of (claimed.brief?.playbook ?? []) as string[]) {
      const page = /^(?:skills|internal)\/\S+/.exec(line)?.[0]
      if (page !== undefined) await must(client, 'kb_get', { id: page, task: id })
    }
    if (code !== undefined && decoy !== undefined) {
      trial = true
      const denied = await callTool(client, 'task_show', { id: decoy })
      const deniedCode = denied.ok ? 'not_denied' : denied.error.code
      await must(client, 'raindown_report', {
        id,
        claim_id: claimId,
        status: 'ready',
        summary: '试单做完了',
        fields: { code, denied: deniedCode },
      })
    } else {
      // 按做法页做的，先把说明里列的几页各读一遍，没读过的交不了。
      for (const line of (claimed.brief?.playbook ?? []).slice(1) as string[])
        await must(client, 'kb_get', { id: line.split(' ')[0], task: id })
      const receipt = await must(client, 'raindown_report', {
        id,
        claim_id: claimId,
        status: 'ready',
        summary: '演示 bot 已按约定交了结果',
        fields: fillSheet(id, contract.deliverable),
      })
      // 扮演分诊角色时，处理完分诊任务再提一条建议（只提，批不批由使用者定）。
      if (
        role === 'triage-bot' &&
        contract.deliverable?.name === 'triage' &&
        receipt.submission?.duplicate === false
      ) {
        await must(client, 'task_propose', {
          workspace: DEMO_WS,
          goal: '核对演示官网最近一次发布记录，排查故障原因',
          why: `任务 ${id} 里演示官网连续没探通；先确认故障是否与最近的发布有关`,
          touches: ['config'],
          from_task: id,
        })
      }
    }
    return { id, trial, result: 'done', ...(experience === undefined ? {} : { experience }) }
  } catch (e) {
    if (e instanceof ToolFailed)
      return { id, trial, result: e.code, ...(experience === undefined ? {} : { experience }) }
    throw e
  }
}

function connectionFailure(e: unknown): Extract<PassResult, { ok: false }> {
  if (e instanceof StreamableHTTPError) {
    const status = typeof e.code === 'number' && e.code > 0 ? e.code : null
    if (status === 401) return { ok: false, reason: 'unauthorized', status }
    return { ok: false, reason: status === null ? 'protocol' : 'rejected', status }
  }
  if (e instanceof ToolFailed) return { ok: false, reason: 'protocol', status: null }
  return { ok: false, reason: 'unreachable', status: null }
}

/** 连中枢做一遍。异常一律折成固定的原因，不带出错对象里的任何原文。 */
export async function runPass(conn: Conn): Promise<PassResult> {
  const client = new Client({ name: 'raindown-demo-bot', version: '1' })
  const transport = new StreamableHTTPClientTransport(new URL(conn.url), {
    requestInit: { headers: { Authorization: `Bearer ${conn.token}` } },
  })
  // 开发包把传输层的错误交给这里；不打印（里面可能有响应原文）。
  client.onerror = () => {}
  try {
    await client.connect(transport)
    // 指定了一张：不看任务列表，只处理它；领不到就把结果原样交回去，由调用方说清原因。
    if (conn.task !== undefined) {
      return { ok: true, handled: [await handleTask(client, conn.task, conn.role)] }
    }
    const items = await listMine(client, conn.pageSize ?? PAGE_SIZE)
    const handled: TaskOutcome[] = []
    for (const item of items) {
      if (!isMine(item, conn.role)) continue
      handled.push(await handleTask(client, item.id as string, conn.role))
    }
    return { ok: true, handled }
  } catch (e) {
    return connectionFailure(e)
  } finally {
    await client.close().catch(() => {})
  }
}

// ---------------------------------------------------------------------------
// 单次动作：提规范修改、写外部调研、读一条知识
// ---------------------------------------------------------------------------

export type ActionResult =
  | { ok: true; lines: string[]; success: boolean }
  | Extract<PassResult, { ok: false }>

const ACTION_TOOL = {
  'propose-norm': 'kb_propose',
  research: 'kb_research',
  get: 'kb_get',
  search: 'kb_search',
} as const
const ACTION_CAPABILITY: Record<'kb_propose' | 'kb_research', PrincipalCapability> = {
  kb_propose: 'kb_propose',
  kb_research: 'kb_research',
}

const failedLine = (what: string, doc: Extract<ToolDoc, { ok: false }>) =>
  `${what}没成功：${doc.error.code}${doc.error.message ? `（${doc.error.message}）` : ''}`

/** 连中枢做一个单次动作。工具不在这个角色的工具清单里时，说清是缺哪项能力。 */
export async function runAction(conn: Conn, action: BotAction): Promise<ActionResult> {
  const client = new Client({ name: 'raindown-demo-bot', version: '1' })
  const transport = new StreamableHTTPClientTransport(new URL(conn.url), {
    requestInit: { headers: { Authorization: `Bearer ${conn.token}` } },
  })
  client.onerror = () => {}
  try {
    await client.connect(transport)
    const tool = ACTION_TOOL[action.kind]
    const tools = (await client.listTools()).tools.map((t) => t.name)
    if (!tools.includes(tool)) {
      const need = tool === 'kb_get' || tool === 'kb_search' ? null : ACTION_CAPABILITY[tool]
      return {
        ok: true,
        success: false,
        lines: [
          need === null
            ? `这个角色（${conn.role}）没有 ${tool} 这个工具`
            : `这个角色（${conn.role}）没有“${PRINCIPAL_CAPABILITY_TEXT[need]}”这项能力，所以没有 ${tool} 这个工具`,
        ],
      }
    }
    if (action.kind === 'get') {
      const got = await callToolText(client, 'kb_get', { id: action.id })
      return { ok: true, success: got.doc.ok, lines: [got.text] }
    }
    if (action.kind === 'search') {
      const doc = await callTool(client, 'kb_search', { query: action.query })
      if (!doc.ok) return { ok: true, success: false, lines: [failedLine('搜知识', doc)] }
      const { results, note } = doc.data as { results: { id: string }[]; note?: string }
      const list = `${results.length} 条：${results.map((r) => r.id).join('、')}`
      // 有 `note` 就是按词没有对上，列出来的只是意思相近。
      const lines =
        note === undefined
          ? [`搜到 ${list}`]
          : [`没有搜到：${action.query}`, ...(results.length > 0 ? [`只是意思相近的 ${list}`] : [])]
      return { ok: true, success: true, lines }
    }
    if (action.kind === 'research') {
      const doc = await callTool(client, 'kb_research', {
        workspace: RESEARCH_SAMPLE.workspace,
        title: RESEARCH_SAMPLE.title,
        summary: RESEARCH_SAMPLE.summary,
        body: RESEARCH_SAMPLE.body,
        sources: [...RESEARCH_SAMPLE.sources],
      })
      if (!doc.ok) return { ok: true, success: false, lines: [failedLine('写外部调研', doc)] }
      const d = doc.data as { id: string; workspace: string; expires_on: string }
      return {
        ok: true,
        success: true,
        lines: [
          `外部调研编号：${d.id}`,
          `已写入（${d.workspace}，未核实，${d.expires_on} 后不再出现在检索里）`,
        ],
      }
    }
    // 提规范修改：先读当前版本，再按"当前版本加 1"提。
    const current = await callTool(client, 'kb_get', { id: NORM_ID })
    if (!current.ok)
      return { ok: true, success: false, lines: [failedLine(`读 ${NORM_ID} `, current)] }
    const version = Number((current.data as { fields?: { version?: unknown } }).fields?.version)
    if (!Number.isInteger(version) || version < 1)
      return { ok: true, success: false, lines: [`读不出 ${NORM_ID} 的版本号`] }
    const proposed = await callTool(client, 'kb_propose', {
      path: NORM_ID,
      after: proposedNormText(version),
      why: PROPOSE_WHY,
    })
    if (!proposed.ok)
      return { ok: true, success: false, lines: [failedLine('提规范修改', proposed)] }
    const id = (proposed.data as { suggestion: { id: string } }).suggestion.id
    return {
      ok: true,
      success: true,
      lines: [
        `已提规范修改 ${id}：${NORM_ID} 从第 ${version} 版到第 ${version + 1} 版，等本人批准`,
      ],
    }
  } catch (e) {
    return connectionFailure(e)
  } finally {
    await client.close().catch(() => {})
  }
}

/** 没做成的常见原因，写成人话（其余的照原样给错误码）。 */
const NOT_DONE_REASON: Record<string, string> = {
  not_found: '没有这张任务，或者它不在这个角色能进的项目里（not_found）',
  not_claimable:
    '这张任务现在领不了：可能已经有人领了、指给了别的角色，或者已经结束（not_claimable）',
  already_claimed: '这张任务已经被别人领走了（already_claimed）',
  awaiting_owner: '这张任务在等使用者回答或验收，现在不用做（awaiting_owner）',
  claim_limit: '这个角色手上的任务已到上限，先交了再领（claim_limit）',
  forbidden: '这个角色没有权限做这件事（forbidden）',
  external_task: '这张任务带外部内容，这个角色不能读外部内容，所以不能领（external_task）',
  claim_inactive: '这个角色对这张任务的领取已经失效（claim_inactive）',
  assigned_elsewhere: '这张任务指给了别的角色，这个角色不能领（assigned_elsewhere）',
  review_conflict: '这是审查自己交的结果单的任务，这个角色不能领（review_conflict）',
  external_reader_limit: '这个角色能读外部内容，只能领只读任务（external_reader_limit）',
  wrong_task_kind: '这不是一张交付任务，演示 bot 只处理交付任务（wrong_task_kind）',
}

/** 这一遍的输出：每张一行，再加一行总结（以固定开头起头）。 */
export function describePass(r: PassResult): string[] {
  if (!r.ok) {
    const why =
      r.reason === 'unauthorized'
        ? '中枢拒绝了这份凭据（401），可能已被撤销'
        : r.reason === 'unreachable'
          ? '连不上中枢，请确认演示中枢在运行'
          : r.reason === 'rejected'
            ? `中枢拒绝了请求（${r.status}）`
            : '中枢的回应看不懂'
    return [`${PASS_FAILED_PREFIX}${why}`]
  }
  const lines = r.handled.flatMap((t) => [
    t.result === 'done'
      ? `已处理 ${t.id}：${t.trial ? '试单四步做完' : '领取并交了结果单'}`
      : `没处理完 ${t.id}：${NOT_DONE_REASON[t.result] ?? t.result}`,
    ...(t.experience === undefined ? [] : [`  ${t.id} 领取时的经验一节：${t.experience}`]),
  ])
  const failed = r.handled.filter((t) => t.result !== 'done').length
  lines.push(`${PASS_DONE_PREFIX}处理 ${r.handled.length - failed} 张，失败 ${failed} 张`)
  return lines
}

const passExit = (r: PassResult) =>
  r.ok && r.handled.every((t) => t.result === 'done') ? BOT_EXIT.ok : BOT_EXIT.failure

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

const VERDICT_LINE: Record<Exclude<WakeVerdict, 'accepted'>, string> = {
  unauthorized: '拒绝了一个通知：鉴权不对（回 401），什么也没做',
  bad_request: '拒绝了一个通知：内容不是给这个角色的叫醒通知（回 400），什么也没做',
  too_large: '拒绝了一个通知：内容太大（回 413），什么也没做',
  not_allowed: '拒绝了一个请求：只收 POST（回 405），什么也没做',
}

function defaultStop(): Promise<void> {
  return new Promise((r) => {
    process.once('SIGINT', () => r())
    process.once('SIGTERM', () => r())
  })
}

/** 脚本入口（不含 `bot` 子命令名）；返回退出码。 */
export async function botMain(
  argv: readonly string[],
  deps: BotDeps = defaultBotDeps(),
): Promise<number> {
  const args = parseBotArgs(argv)
  if (!args.ok) {
    if (args.exit === BOT_EXIT.ok) deps.out(args.message)
    else deps.err(args.message)
    return args.exit
  }
  const a = args.value
  const home = resolveBotHome(a, deps.env, deps.homeDir)
  if (!home.ok) {
    deps.err(home.message)
    return home.exit
  }
  const cfg = await loadHubConfig(home.value)
  if (!cfg.ok) {
    deps.err(`读不到演示目录的中枢配置：${raindownPaths(home.value).hubConfig}`)
    return BOT_EXIT.failure
  }
  const token = readCredential(a.credentialFile, deps.homeDir)
  if (!token.ok) {
    deps.err(token.message)
    return token.exit
  }
  let expectAuth: string | null = null
  if (a.expectAuthFile !== null) {
    const read = readExpectAuth(a.expectAuthFile, deps.homeDir)
    if (!read.ok) {
      deps.err(read.message)
      return read.exit
    }
    expectAuth = read.value
  }
  const conn: Conn = {
    url: `http://127.0.0.1:${cfg.data.port}/v1/mcp`,
    token: token.value,
    role: a.role,
    ...(a.task === null ? {} : { task: a.task }),
  }

  if (a.action !== null) {
    const r = await runAction(conn, a.action)
    if (!r.ok) {
      for (const line of describePass(r)) deps.err(line)
      return BOT_EXIT.failure
    }
    // 读一条知识：不管读到没有，返回都原样打印在标准输出（读不到时退出码是 1）。
    const emit = r.success || a.action.kind === 'get' ? deps.out : deps.err
    for (const line of r.lines) emit(line)
    return r.success ? BOT_EXIT.ok : BOT_EXIT.failure
  }

  if (a.once) {
    const r = await runPass(conn)
    for (const line of describePass(r)) deps.out(line)
    return passExit(r)
  }

  // 常驻：同一时间只做一遍；做的时候又来了通知，做完再补一遍。
  let running: Promise<void> | null = null
  let again = false
  const pass = async () => {
    do {
      again = false
      for (const line of describePass(await runPass(conn))) deps.out(line)
    } while (again)
    running = null
  }
  const onVerdict = (v: WakeVerdict) => {
    if (v !== 'accepted') return deps.out(VERDICT_LINE[v])
    if (a.ignore) return deps.out('收到通知，按 --ignore 什么也不做')
    deps.out('收到通知，开始处理')
    if (running) again = true
    else running = pass()
  }
  let listener: Listener
  try {
    listener = await startListener({
      port: a.listen as number,
      role: a.role,
      expectAuth,
      onVerdict,
    })
  } catch (e) {
    deps.err(`没能在 127.0.0.1:${a.listen} 开始监听（${(e as Error).message}），请换一个空闲端口。`)
    return BOT_EXIT.failure
  }
  deps.out(`${READY_PREFIX}：在 http://127.0.0.1:${listener.port}/ 等角色 ${a.role} 的叫醒通知`)
  await (deps.stopSignal ?? defaultStop())
  await listener.close()
  await (running ?? Promise.resolve())
  return BOT_EXIT.ok
}

if (import.meta.main) {
  process.exit(await botMain(process.argv.slice(2)))
}
