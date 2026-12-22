import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js'
import {
  operations as allOperations,
  fail,
  HubClient,
  invokeOperation,
  isDeclarableActor,
  isValidActor,
  LEASE_TOKEN_FILE_ENV,
  type NetworkChannel,
  normalizeBindingWorkspace,
  type OpBinding,
  type Operation,
  principalId,
  type RaindownError,
  readRaindownEnv,
  resolveRaindownHome,
  roleActor,
  roleSessionToolDescriptions,
  roleToolInput,
  taskBindingAllows,
  taskId,
  toJsonDocument,
  USER_ACTOR,
  VERSION,
  type WorkspaceBinding,
} from '@raindown/core'
import { z } from 'zod'

/**
 * `raindown mcp` 的 MCP 适配层（design D1）：遍历 core 的 `operations`，每个操作生成一个工具。
 * 只给本人的操作（`userOnly`）不生成工具；其余按 core 的绑定策略筛选；输入校验、执行与 JSON 渲染都交给 core 的共享函数，
 * 与 CLI `--json` 的输出逐字节一致。
 */

export interface RaindownMcpServerOptions {
  /** 操作者标识，写入提交记录并用于 AI 写入边界判断；不允许为 `user`（design D8）。 */
  actor: string
  /** raindown-home 路径；省略时每次调用按 `RAINDOWN_HOME` / `~/raindown-home` 解析。 */
  home?: string
  /**
   * 会话绑定（add-m1-supervisor D6；tasks 4.1）：`--workspace`、`--task`、`--reply-only`。
   * 写类操作只能作用于该 workspace；`task_create_managed` 自动以绑定的任务为 parent。
   */
  binding?: McpBindingOptions
  /** 暴露的操作列表，默认是 core 的全部 `operations`（测试可传入 fixture）。 */
  operations?: readonly Operation<never, unknown>[]
}

/** MCP 启动参数错误；CLI 据此以用法错误（退出码 2）退出。 */
export class RaindownMcpConfigError extends Error {
  constructor(readonly error: RaindownError) {
    super(error.message)
    this.name = 'RaindownMcpConfigError'
  }
}

/** 校验 MCP 的 actor：必须提供、格式合法，且不能是 `user`（MCP 调用方一定是 AI harness）。 */
export function checkMcpActor(actor: string | undefined): RaindownError | null {
  if (actor === undefined || actor === '') {
    return {
      kind: 'usage',
      code: 'actor_required',
      message:
        'raindown mcp 需要 --actor <name>（例如 claude、codex、pi）；要以角色身份接入，请改用 --role <标识>',
    }
  }
  if (!isValidActor(actor)) {
    return {
      kind: 'usage',
      code: 'invalid_actor',
      message: `不合法的 actor：${JSON.stringify(actor)}（只能包含字母、数字与 . _ : @ -，最长 64 个字符）`,
    }
  }
  if (/^role:/i.test(actor)) {
    return {
      kind: 'usage',
      code: 'invalid_actor',
      message: `--actor 不能写角色身份 ${actor}：要以角色身份接入，请改用 raindown mcp --role <标识>`,
    }
  }
  if (actor !== USER_ACTOR && !isDeclarableActor(actor)) {
    return {
      kind: 'usage',
      code: 'invalid_actor',
      message: `raindown mcp 的 actor 不能是保留身份 ${actor}（hub、scheduler、policy、unknown、node:*，不区分大小写）`,
    }
  }
  if (actor === USER_ACTOR) {
    return {
      kind: 'usage',
      code: 'invalid_actor',
      message: 'raindown mcp 的 actor 不能是 user：MCP 调用方是 AI harness，须遵守 AI 写入边界',
    }
  }
  return null
}

/** `raindown mcp` 的绑定参数（未规范化）。 */
export interface McpBindingOptions {
  kind?: 'task' | 'wake' | undefined
  workspace?: string | undefined
  task?: string | undefined
  replyOnly?: boolean | undefined
}

/**
 * 校验并规范化绑定参数：workspace 写成 `ws/<id>` 或 `<id>`；`--task`、`--reply-only` 必须与
 * `--workspace` 同时给出。都没给时返回 undefined（不绑定）。
 */
export function resolveMcpBinding(
  o: McpBindingOptions | undefined,
): { ok: true; binding: WorkspaceBinding | undefined } | { ok: false; error: RaindownError } {
  const usage = (message: string) =>
    ({ ok: false, error: { kind: 'usage', code: 'invalid_binding', message } }) as const
  const given = (v: string | undefined) => v !== undefined && v !== ''
  if (!o || (!given(o.workspace) && !given(o.task) && !o.replyOnly)) {
    return { ok: true, binding: undefined }
  }
  if (!given(o.workspace)) return usage('--task 与 --reply-only 需要同时给出 --workspace <ws>')
  const workspace = normalizeBindingWorkspace(o.workspace as string)
  if (!workspace)
    return usage(`不合法的 --workspace：${JSON.stringify(o.workspace)}（应为 ws/<id>）`)
  if (given(o.task) && !taskId.safeParse(o.task).success) {
    return usage(`不合法的 --task：${JSON.stringify(o.task)}`)
  }
  return {
    ok: true,
    binding: {
      workspace,
      ...(o.kind ? { kind: o.kind } : {}),
      ...(given(o.task) ? { task: o.task as string } : {}),
      ...(o.replyOnly ? { replyOnly: true } : {}),
    },
  }
}

/** 由操作的 zod schema 生成 MCP 工具的 inputSchema；字段的 `.describe()` 成为参数说明。 */
export function toolInputSchema(op: Pick<Operation<never, unknown>, 'input'>): Tool['inputSchema'] {
  const { $schema: _s, ...schema } = z.toJSONSchema(op.input, { io: 'input' }) as Record<
    string,
    unknown
  >
  return { ...schema, type: 'object' } as Tool['inputSchema']
}

/** 由操作生成工具清单项：名称 = `op.name`，描述 = `op.summary`。 */
export function toolFromOperation(op: Operation<never, unknown>): Tool {
  return { name: op.name, description: op.summary, inputSchema: toolInputSchema(op) }
}

const textResult = (doc: unknown, isError: boolean): CallToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(doc) }],
  ...(isError ? { isError: true } : {}),
})

/** 创建 MCP 服务（尚未连接传输）。actor 不合法时抛出 `RaindownMcpConfigError`。 */
export function createRaindownMcpServer(opts: RaindownMcpServerOptions): Server {
  const bad = checkMcpActor(opts.actor)
  if (bad) throw new RaindownMcpConfigError(bad)
  const bound = resolveMcpBinding(opts.binding)
  if (!bound.ok) throw new RaindownMcpConfigError(bound.error)
  const binding = bound.binding
  // 只给本人的操作（D12）在任何会话里都先去掉，再按绑定筛选：不列出，按名调用也是 unknown_tool。
  const ops = (opts.operations ?? allOperations)
    .filter((op) => !op.userOnly)
    .filter((op) =>
      binding?.kind === 'task'
        ? taskBindingAllows(op)
        : op.name !== 'raindown_report' && (op.name !== 'event_get' || binding?.task !== undefined),
    )
  return buildServer(ops, ops.map(toolFromOperation), opts.home, opts.actor, binding)
}

/** 按名调用名单外的工具时的固定说明。 */
export const UNKNOWN_TOOL_MESSAGE = '没有这个工具'

/** 由操作与工具清单建低层 MCP 服务：名单外按名调用是 `unknown_tool`。 */
function buildServer(
  ops: readonly Operation<never, unknown>[],
  tools: readonly Tool[],
  home: string | undefined,
  actor: string,
  binding: OpBinding | undefined,
): Server {
  const byName = new Map(ops.map((op) => [op.name, op]))
  if (byName.size !== ops.length) {
    throw new Error('operations 中存在重名的操作')
  }
  // 这里需要直接给出由 zod 生成的 JSON Schema，因此使用低层 Server 而不是 McpServer。
  const server = new Server(
    { name: 'raindown', version: VERSION },
    { capabilities: { tools: { listChanged: false } } },
  )
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [...tools] }))
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const op = byName.get(req.params.name)
    const result = op
      ? await invokeOperation(op, req.params.arguments ?? {}, {
          home: home ?? resolveRaindownHome(process.env),
          actor,
          via: 'mcp',
          ...(binding ? { binding } : {}),
        })
      : // 固定文字，不回显工具名（add-bot-access D4；本机会话与网络入口相同）。
        fail('usage', 'unknown_tool', UNKNOWN_TOOL_MESSAGE)
    return textResult(toJsonDocument(result), !result.ok)
  })
  return server
}

/** 角色会话（`raindown mcp --role <标识>`，add-role-claims D7）的参数。 */
export interface RoleMcpServerOptions {
  /** 角色标识（不带 `role:` 前缀）。 */
  role: string
  /** 角色的能力（启动时从中枢取一次）；决定是否多列出能力对应的工具。 */
  can?: readonly string[]
  /** raindown-home 路径；省略时每次调用按 `RAINDOWN_HOME` / `~/raindown-home` 解析。 */
  home?: string
  /**
   * 网络入口的通道（add-bot-access D2）：有它时每次工具调用都经它重走 `/v1`，不读本地凭据与配置；
   * 本机会话不传。
   */
  channel?: NetworkChannel
  /** 测试可传入 fixture；默认 core 的全部 `operations`。 */
  operations?: readonly Operation<never, unknown>[]
}

/** 角色标识不合法时的用法错误（CLI 以退出码 2 结束）。 */
export function checkRoleId(role: string): RaindownError | null {
  if (principalId.safeParse(role).success) return null
  return {
    kind: 'usage',
    code: 'invalid_role',
    message: `不合法的角色标识：${JSON.stringify(role)}（小写字母开头，只能有小写字母、数字和 -，2 到 24 个字符）`,
  }
}

/**
 * 创建角色会话的 MCP 服务（本机会话与网络入口共用这一个构造函数，add-bot-access D2、D6）：只列 `ROLE_SESSION_TOOLS`（角色有能力时多列对应的工具），工具说明取代码常量，
 * 不掺角色数据；不做普通身份校验和派工核定，继承来的身份、派工、唤醒变量都不起作用。
 */
export function createRoleMcpServer(opts: RoleMcpServerOptions): Server {
  const bad = checkRoleId(opts.role)
  if (bad) throw new RaindownMcpConfigError(bad)
  const listed = roleSessionToolDescriptions(
    (opts.operations ?? allOperations).filter((op) => !op.userOnly),
    opts.can ?? [],
  )
  const ops = listed.map((t) => t.op)
  // 工具的输入模式去掉只有本人能填的字段（add-observations-and-triage D11）。
  const tools = listed.map(({ op, description }) => ({
    ...toolFromOperation({ ...op, input: roleToolInput(op) }),
    description,
  }))
  return buildServer(ops, tools, opts.home, roleActor(opts.role), {
    kind: 'role',
    role: opts.role,
    ...(opts.channel ? { channel: opts.channel } : {}),
  })
}

/**
 * 角色会话启动时取一次会话绑定，决定是否列出能力对应的工具。取不到（中枢没开、凭据缺失或无效）时
 * 只列基础工具，服务照常启动，每次调用再把具体原因返回。
 */
export async function roleSessionCapabilities(role: string, home: string): Promise<string[]> {
  const binding = await new HubClient({
    home,
    actor: roleActor(role),
    binding: { kind: 'role', role },
  }).request('session-binding')
  if (!binding.ok || binding.data.kind !== 'role' || binding.data.role.id !== role) return []
  return [...binding.data.role.can]
}

/** 以 stdio 传输启动角色会话。 */
export async function startRoleStdioServer(
  opts: Omit<RoleMcpServerOptions, 'can'>,
): Promise<StdioServerHandle> {
  const bad = checkRoleId(opts.role)
  if (bad) throw new RaindownMcpConfigError(bad)
  const home = opts.home ?? resolveRaindownHome(process.env)
  const can = await roleSessionCapabilities(opts.role, home)
  return connectStdio(createRoleMcpServer({ ...opts, can }))
}

export interface StdioServerHandle {
  server: Server
  /** 客户端断开（stdin 结束）或服务关闭时 resolve。 */
  closed: Promise<void>
}

/**
 * 以 stdio 传输启动服务。stdout 只承载 MCP 协议消息，任何日志都必须写 stderr。
 */
export async function startStdioServer(opts: RaindownMcpServerOptions): Promise<StdioServerHandle> {
  const resolved = await resolveLeaseMcpOptions(opts)
  return connectStdio(createRaindownMcpServer(resolved))
}

async function connectStdio(server: Server): Promise<StdioServerHandle> {
  const transport = new StdioServerTransport()
  const closed = new Promise<void>((resolve) => {
    server.onclose = () => resolve()
  })
  const onEnd = () => {
    void server.close()
  }
  process.stdin.once('end', onEnd)
  process.stdin.once('close', onEnd)
  await server.connect(transport)
  return { server, closed }
}

/** MCP 启动时从中枢核定派工绑定；命令行 task/workspace 只用于核对。 */
export async function resolveLeaseMcpOptions(
  opts: RaindownMcpServerOptions,
): Promise<RaindownMcpServerOptions> {
  if (!readRaindownEnv(LEASE_TOKEN_FILE_ENV)) return opts
  const result = await new HubClient({
    home: opts.home ?? resolveRaindownHome(process.env),
    actor: opts.actor,
  }).request('session-binding')
  if (!result.ok) throw new RaindownMcpConfigError(result.error)
  if (result.data.kind !== 'task') {
    throw new RaindownMcpConfigError({
      kind: 'failure',
      code: 'forbidden',
      message: '派工令牌未绑定 worker 任务',
    })
  }
  const { task } = result.data
  if (
    (opts.binding?.task && opts.binding.task !== task.task_id) ||
    (opts.binding?.workspace &&
      normalizeBindingWorkspace(opts.binding.workspace) !== task.workspace)
  ) {
    throw new RaindownMcpConfigError({
      kind: 'failure',
      code: 'forbidden',
      message: '命令行绑定与派工令牌不一致',
    })
  }
  return {
    ...opts,
    binding: { kind: 'task', workspace: task.workspace, task: task.task_id },
  }
}
