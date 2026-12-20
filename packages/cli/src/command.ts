import type { RaindownError, Result } from '@raindown/core'

export interface OptionSpec {
  type: 'string' | 'boolean'
  short?: string
  multiple?: boolean
  description?: string
}

export interface CommandContext {
  /** 命令名之后的位置参数。 */
  args: string[]
  /** 已解析的选项（不含全局选项）。 */
  options: Record<string, string | boolean | string[] | undefined>
  /** 操作者标识；CLI 默认是 `user`（design D8）。 */
  actor: string
  /** 是否显式给出了 `--actor`（`raindown mcp` 要求必须显式指定）。 */
  actorGiven?: boolean
  /**
   * 角色会话的角色标识（`raindown mcp --role <标识>`，add-role-claims D7）。给出时 `actor` 是
   * `role:<标识>`，没有经过身份解析：继承来的身份变量不起作用。
   */
  role?: string
}

export interface Command<T = unknown> {
  /** 以空格分隔的命令路径，例如 `kb search`。 */
  name: string
  summary: string
  usage?: string
  options?: Record<string, OptionSpec>
  /**
   * 接受 `--role <标识>` 启动角色会话（只有 `raindown mcp`）：带 `--role` 时在解析身份之前分出，
   * 与命令行上显式写的 `--actor`、`--workspace`、`--task`、`--reply-only` 冲突（用法错误）。
   */
  roleSession?: true
  run(ctx: CommandContext): Promise<Result<T>>
  /** 人类可读输出；省略时以缩进 JSON 输出 data。 */
  human?(data: T): string
  /** 失败时的补充输出，例如批量操作已经完成的仓库报告。 */
  humanError?(error: RaindownError): string
}

export const defineCommand = <T>(command: Command<T>): Command<T> => command
