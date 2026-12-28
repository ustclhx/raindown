import { z } from 'zod'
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
   * MCP 会话绑定（add-m1-supervisor D6；tasks 4.1）：`raindown mcp --workspace <ws>`。
   * 只是本地预检，经中枢的写操作最终以中枢的判定为准；见 `applyBinding`。
   */
  binding?: OpBinding
}

/**
 * 会话绑定：`--workspace` 会话绑定 workspace（`WorkspaceBinding`）；`raindown mcp --role <标识>`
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

/** MCP 会话绑定的 workspace。 */
export interface WorkspaceBinding {
  kind?: undefined
  /** 绑定的 workspace，完整引用 `ws/<id>`。 */
  workspace: string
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
   * 输入没通过校验时，按原始输入补一句怎么改。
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
   */
  access?: 'read' | 'write'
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
   * 角色会话工具清单里的输入模式：只列中枢对角色接受的参数和取值，省略时与 `input` 相同。
   * 一律从 `input` 或中枢用的请求模式派生，不另写一份；直接带清单外的参数仍由中枢拒绝并说明。
   * 只给角色用的参数和取值只写在这里：调用时照收（`roleCallInput`），命令行和别的会话里没有。
   * `hub/test/role-tool-params.test.ts` 用真实中枢核对清单里的每个参数都被接受。
   */
  roleInput?: z.ZodObject
  /**
   * 角色会话工具清单里的参数说明（slim-agent-text D2）：参数名 → 给模型看的短说明，空串表示不写（从名字和结构就看得出）。
   * 没列出的参数沿用模式里的说明；命令行 `--help` 不看这里。
   */
  roleParams?: Readonly<Record<string, string>>
  /**
   * 会话绑定 workspace 时对输入的本地检查与改写（输入已通过 schema 校验）：
   * 例如写别的 workspace 返回 `workspace_mismatch`。
   * 没有它的写类操作在本地不做 workspace 检查，由中枢按 token 裁决。
   */
  bind?(input: I, binding: WorkspaceBinding): Result<I>
  run(input: I, ctx: OpContext): Promise<Result<O>>
  /** CLI 人类可读输出；省略时输出缩进 JSON。 */
  human?(output: O): string
}

export const defineOperation = <I, O>(op: Operation<I, O>): Operation<I, O> => op

/** 角色会话里这个工具的输入模式（参数说明另见 `roleParams`）。 */
export const roleToolInput = (
  op: Pick<Operation<never, unknown>, 'input' | 'roleInput'>,
): z.ZodObject => op.roleInput ?? op.input

/**
 * 角色调用时按它核：通用的输入，加上只有角色清单里有的参数。通用的已经有的，仍按通用的写法核；
 * 同一项两边都是固定可选值的，两边的都收，对不对得上由中枢说。
 * 清单里没有、通用的带缺省值的（建任务的 `owner`、`deliverable`），没给就不补：补了等于替角色写了它不能写的项。
 */
export function roleCallInput(
  op: Pick<Operation<never, unknown>, 'input' | 'roleInput'>,
): z.ZodObject {
  const more = Object.entries(op.roleInput?.shape ?? {}).flatMap(([key, field]) => {
    const own = op.input.shape[key]
    if (own === undefined) return [[key, field] as const]
    if (!(own instanceof z.ZodEnum && field instanceof z.ZodEnum)) return []
    const both = new Set([...own.options, ...field.options].map(String))
    return [[key, z.enum([...both])] as const]
  })
  const listed = op.roleInput?.shape
  const unset = Object.entries(op.input.shape).flatMap(([key, field]) =>
    listed && !(key in listed) && field instanceof z.ZodDefault
      ? [[key, (field.unwrap() as z.ZodType).optional()] as const]
      : [],
  )
  const changed = [...more, ...unset]
  return changed.length === 0 ? op.input : op.input.extend(Object.fromEntries(changed))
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
