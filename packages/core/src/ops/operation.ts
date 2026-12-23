import type { z } from 'zod'
import { fail, ok, type Result } from '../result.ts'

/**
 * 知识访问操作的唯一定义处（design D1）。CLI 子命令与 MCP 工具都由这里的定义自动生成，
 * 输入 schema、权限规则与输出因此天然一致（knowledge-access "两种接口等价"）。
 */

export interface OpContext {
  home: string
  /** 操作者标识；CLI 默认 `user`，MCP 由 `--actor` 指定（design D8）。 */
  actor: string
  /** 调用入口，用于记录来源，例如随手记的 `source`。 */
  via: 'cli' | 'mcp'
  /**
   * MCP 会话绑定（add-m1-supervisor D6；tasks 4.1）：`raindown mcp --workspace <ws> --task <id>`。
   * 只是本地预检，经中枢的写操作最终以中枢的唤醒绑定 token 为准；见 `applyBinding`。
   */
  binding?: OpBinding
}

/**
 * 会话绑定：派工、唤醒会话绑定 workspace（`WorkspaceBinding`）；`raindown mcp --role <标识>`
 * 是角色会话（`RoleBinding`，add-role-claims D7）。没有绑定的是未绑定会话。
 */
export type OpBinding = WorkspaceBinding | RoleBinding

/**
 * 角色会话：只代表这一个角色。本机会话经中枢的请求只用 `RAINDOWN_HUB_TOKEN_FILE` 里的角色凭据，
 * 缺了不退回别的凭据；网络入口的会话带 `channel`，只用通道里的凭据（见 `HubClient`）。
 * 可用的工具见 `ROLE_SESSION_TOOLS`。
 */
export interface RoleBinding {
  kind: 'role'
  /** 角色标识（不带 `role:` 前缀）。 */
  role: string
  /**
   * 网络入口的通道（add-bot-access D2）：有它时 `HubClient` 在任何读取之前先用它——凭据取 `bearer`，
   * 请求经 `fetch`（中枢进程内的 `app.fetch`）发出，不读凭据文件、环境变量和 `config/hub.yaml`。
   */
  channel?: NetworkChannel
}

/** 网络入口为一次外层请求建的通道：这次请求的角色凭据与进程内的请求函数，不在请求之间共享。 */
export interface NetworkChannel {
  kind: 'network'
  bearer: string
  fetch: (request: Request) => Promise<Response>
}

/** MCP 会话绑定的 workspace 与任务。 */
export interface WorkspaceBinding {
  /** task 为 worker 的受限派工绑定；缺省沿用 supervisor 的 workspace 绑定。 */
  kind?: 'task' | 'wake'
  /** 绑定的 workspace，完整引用 `ws/<id>`。 */
  workspace: string
  /** 绑定的任务（supervisor 唤醒任务）；`task_create_managed` 未写 parent 时以它为 parent。 */
  task?: string
  /** reply 唤醒（origin reply）：本地只放行只读操作与 `replyAllowed` 的操作（D15）。 */
  replyOnly?: boolean
}

export interface Operation<I = Record<string, unknown>, O = unknown> {
  /** MCP 工具名，snake_case，例如 `kb_journal`。 */
  name: string
  /** CLI 命令路径，例如 `kb journal`。 */
  cli: string
  /** CLI 的等价入口，由相同操作生成命令。 */
  cliAliases?: readonly string[]
  summary: string
  /** 输入 schema，必须是 z.object；字段名即 MCP 参数名，CLI 选项名为其 kebab-case。 */
  input: z.ZodObject
  /**
   * CLI 位置参数依次映射到的字段。最后一个字段若为数组则吸收全部剩余参数；
   * 若为字符串则把剩余参数以空格连接（便于 `raindown capture 一句话不用加引号`）。
   */
  positional?: readonly string[]
  /**
   * CLI 选项名改写：字段名 → 选项名（缺省是字段名的 kebab-case）。数组字段用单数名时一次写一个、可重复，
   * 例如 `skills` → `--skill <名>`（可写多次）。只影响命令行，MCP 参数名不变。
   */
  cliFlags?: Readonly<Record<string, string>>
  /**
   * 输入没通过校验时，按原始输入补一句怎么改（例如旧的托管载荷发给 `task_create` 时提示改用新名字）。
   * 两个入口都在解析错误处调用，不放在 `run` 里。
   */
  inputHint?(raw: unknown): string | undefined
  /**
   * 本地校验失败时不回显输入里的键（交付相关操作，add-delivery-tasks D10）：说明与详情都按
   * core 的 `invalidArgumentsFailure` 处理（与中枢交付服务同一份逻辑），未知键只报个数并附可填字段名，
   * 结果单 `fields` 下使用者自定的字段名写成"第 N 个字段"，不把原始 issues 放进详情。
   */
  opaqueInput?: true
  /** CLI 可从 --file 读取完整 JSON 输入；不改变 MCP 输入合同。 */
  fileInput?: boolean
  /**
   * 读写类别（tasks 4.1）：`read` 不受 MCP 绑定的写限制；缺省视为写类。
   * 绑定为 reply 唤醒时，写类操作一律 `reply_only_wake`（`replyAllowed` 的除外）。
   */
  access?: 'read' | 'write'
  /** reply 唤醒也可调用的写类操作（例如以后的 `task_respond`）。 */
  replyAllowed?: boolean
  /**
   * 只给使用者本人（add-delivery-tasks D12）：MCP 不列出、不能按名调用；命令行在 `run` 开头
   * 调用 `requireUser(ctx)`；有中枢路由的由接口定义上的 `userOnly: true` 再拦一次。
   * 新增只给本人的操作，在定义里加 `userOnly: true`。
   */
  userOnly?: true
  /**
   * 只给角色（add-reviewed-knowledge D15，例如 `kb_propose`）：命令行不生成命令（`cli/src/commands/index.ts` 跳过），
   * 只在开了对应能力的角色会话里出现（`ROLE_CAPABILITY_TOOLS`）。
   */
  roleOnly?: true
  /**
   * 只有使用者本人能填的输入字段（add-observations-and-triage D11，例如 `task_create` 的 `readonly`）：
   * 角色会话的工具输入模式由操作模式去掉这些字段生成（`roleToolInput`）；直接调接口带它们由中枢拒绝。
   */
  userOnlyFields?: readonly string[]
  /**
   * 会话绑定 workspace 时对输入的本地检查与改写（输入已通过 schema 校验）：
   * 例如写别的 workspace 返回 `workspace_mismatch`、`task_create_managed` 自动填 parent。
   * 没有它的写类操作在本地不做 workspace 检查，由中枢按 token 裁决。
   */
  bind?(input: I, binding: WorkspaceBinding): Result<I>
  run(input: I, ctx: OpContext): Promise<Result<O>>
  /** CLI 人类可读输出；省略时输出缩进 JSON。 */
  human?(output: O): string
}

export const defineOperation = <I, O>(op: Operation<I, O>): Operation<I, O> => op

/** 角色会话里这个工具的输入模式：操作模式去掉只有本人能填的字段（D11）。没有这类字段时就是操作模式本身。 */
export function roleToolInput(
  op: Pick<Operation<never, unknown>, 'input' | 'userOnlyFields'>,
): z.ZodObject {
  const omit = op.userOnlyFields ?? []
  if (omit.length === 0) return op.input
  return op.input.omit(Object.fromEntries(omit.map((k) => [k, true])) as Record<string, true>)
}

/**
 * 只给使用者本人的操作在 `run` 开头调用：只有本人经命令行（`via === 'cli'` 且 `actor === 'user'`）
 * 可以继续，否则返回 `user_only`。
 */
export function requireUser(ctx: Pick<OpContext, 'actor' | 'via'>): Result<void> {
  if (ctx.via === 'cli' && ctx.actor === 'user') return ok(undefined)
  return fail(
    'failure',
    'user_only',
    `这个操作只能由使用者本人执行，当前为 ${ctx.actor}（${ctx.via}）`,
    { actor: ctx.actor, via: ctx.via },
  )
}
