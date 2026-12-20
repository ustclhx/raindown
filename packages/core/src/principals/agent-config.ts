import { fail, ok, type Result } from '../result.ts'

/**
 * 给本机 agent 工具生成接入某个角色的配置（add-role-claims D14）。纯函数：不读文件、不写文件，只输出文字。
 * 网页、命令行 `raindown role config` 与文档守卫共用；工具清单由调用方先加载并校验角色文件后算好传入
 * （`ROLE_SESSION_TOOLS` 加上角色开了的能力对应的工具）。
 *
 * 片段的写法照 `docs/agent-access.md` 的实测：Claude Code 的 `.mcp.json` 与逐个工具的放行、
 * Codex 的 `[mcp_servers.<服务名>]` 与每个工具一行 `approval_mode`、Antigravity 工作区的
 * `.agents/mcp_config.json`。凭据只写文件路径，明文不进配置。
 */

export const AGENT_TOOLS = ['claude', 'codex', 'agy'] as const
export type AgentTool = (typeof AGENT_TOOLS)[number]

/** 服务名：小写字母开头，只有小写字母、数字和下划线，不超过 16 个字符。 */
export const AGENT_SERVICE_RE = /^[a-z][a-z0-9_]{0,15}$/
export const DEFAULT_AGENT_SERVICE = 'raindown'

const TOOL_NAME_RE = /^[a-z][a-z0-9_]{0,31}$/

/** 试用命令里给工具的提示词。 */
const TRY_PROMPT = '用 task_list 列出你能看到的任务'

export interface AgentConfigInput {
  tool: AgentTool
  /** 角色标识（不带 `role:` 前缀）。 */
  role: string
  /** 这个角色会话实际会列出的工具（调用方按角色文件算好）。 */
  tools: readonly string[]
  /** 服务名，缺省 `raindown`。 */
  service?: string
  /** 数据目录（`RAINDOWN_HOME`），绝对路径。 */
  home: string
  /** 凭据文件（`RAINDOWN_HUB_TOKEN_FILE`），绝对路径。 */
  credentialFile: string
  /** 启动 Raindown 命令行的命令：`bun` 与 `packages/cli/src/main.ts` 的绝对路径。 */
  launch: { command: string; args: readonly string[] }
}

export interface AgentConfigBlock {
  /** 这一段放在哪里、做什么用。 */
  title: string
  language: 'json' | 'toml' | 'sh'
  text: string
}

export interface AgentConfig {
  tool: AgentTool
  service: string
  role: string
  tools: string[]
  blocks: AgentConfigBlock[]
  notes: string[]
}

/** 单引号包起来给 shell 用；值里的单引号写成 `'\''`。 */
const shellQuote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`
/** TOML 的基本字符串与 JSON 字符串的转义规则一致。 */
const tomlString = (s: string) => JSON.stringify(s)
const tomlArray = (xs: readonly string[]) => `[${xs.map(tomlString).join(', ')}]`
const tomlInline = (entries: readonly [string, string][]) =>
  `{ ${entries.map(([k, v]) => `${k} = ${tomlString(v)}`).join(', ')} }`

export function renderAgentConfig(input: AgentConfigInput): Result<AgentConfig> {
  const service = input.service ?? DEFAULT_AGENT_SERVICE
  if (!AGENT_SERVICE_RE.test(service)) {
    return fail(
      'usage',
      'invalid_arguments',
      '服务名只能用小写字母、数字和下划线，以字母开头，不超过 16 个字符',
    )
  }
  if (input.tools.length === 0 || input.tools.some((t) => !TOOL_NAME_RE.test(t))) {
    return fail('usage', 'invalid_arguments', '工具清单不合法')
  }
  const tools = [...input.tools]
  const args = [...input.launch.args, 'mcp', '--role', input.role]
  const baseEnv: [string, string][] = [
    ['RAINDOWN_HOME', input.home],
    ['RAINDOWN_HUB_TOKEN_FILE', input.credentialFile],
  ]
  // 两个派工变量写成空串：挡住从外层继承来的派工凭据（只写新名不够，会退到旧名）。
  const blankedEnv: [string, string][] = [
    ...baseEnv,
    ['RAINDOWN_LEASE_TOKEN_FILE', ''],
    ['FLOW_LEASE_TOKEN_FILE', ''],
  ]
  const json = (v: unknown) => JSON.stringify(v, null, 2)
  const base = { tool: input.tool, service, role: input.role, tools }

  switch (input.tool) {
    case 'claude': {
      const allowed = tools.map((t) => `mcp__${service}__${t}`)
      return ok({
        ...base,
        blocks: [
          {
            title: '项目根目录的 `.mcp.json`',
            language: 'json',
            text: json({
              mcpServers: {
                [service]: {
                  type: 'stdio',
                  command: input.launch.command,
                  args,
                  env: Object.fromEntries(blankedEnv),
                },
              },
            }),
          },
          {
            title: '项目的 `.claude/settings.json`：逐个放行这个角色的工具',
            language: 'json',
            text: json({ permissions: { allow: allowed } }),
          },
          {
            title: '在放有 `.mcp.json` 的项目里试用，无需改全局配置',
            language: 'sh',
            text: [
              'claude -p --mcp-config .mcp.json --strict-mcp-config \\',
              `  --allowedTools ${shellQuote(allowed.join(','))} \\`,
              `  -- ${shellQuote(TRY_PROMPT)}`,
            ].join('\n'),
          },
        ],
        notes: [
          '试用命令带 `-p`，只跑这一次提示词。项目还没被信任时，这条命令不会弹出信任提示，也不会把项目记成已信任。此时 Claude Code 会忽略 `.claude/settings.json` 里的放行，请保留命令里的 `--allowedTools`。',
          '不带 `-p` 第一次在未信任的文件夹里打开交互模式时，Claude Code 会先问是否信任这个文件夹。选择信任会记进 Claude Code 的配置，并加载项目里的 `.mcp.json` 和 `.claude/settings.json`。',
          `只放行上面列出的 ${allowed.length} 个工具，不要只写 \`mcp__${service}\`（那等于放行整个服务）。`,
          '`--allowedTools` 后面可以跟多个值，所以提示词前面的 `--` 不能省。',
          '`env` 里两个写成空串的变量用来挡住从外层继承来的派工凭据，请保留。',
        ],
      })
    }
    case 'codex': {
      const prefix = `mcp_servers.${service}`
      return ok({
        ...base,
        blocks: [
          {
            title: '用临时参数试用，忽略使用者配置',
            language: 'sh',
            text: [
              'codex exec --ephemeral --ignore-user-config \\',
              `  -c ${shellQuote(`${prefix}.command=${tomlString(input.launch.command)}`)} \\`,
              `  -c ${shellQuote(`${prefix}.args=${tomlArray(args)}`)} \\`,
              `  -c ${shellQuote(`${prefix}.env={${baseEnv.map(([k, v]) => `${k}=${tomlString(v)}`).join(',')}}`)} \\`,
              ...tools.map(
                (t) => `  -c ${shellQuote(`${prefix}.tools.${t}.approval_mode="approve"`)} \\`,
              ),
              `  -- ${shellQuote(TRY_PROMPT)}`,
            ].join('\n'),
          },
          {
            title: `项目的 \`.codex/config.toml\` 片段（\`[mcp_servers.${service}]\`）`,
            language: 'toml',
            text: [
              `[mcp_servers.${service}]`,
              `command = ${tomlString(input.launch.command)}`,
              `args = ${tomlArray(args)}`,
              `env = ${tomlInline(baseEnv)}`,
              ...tools.map((t) => `tools.${t}.approval_mode = "approve"`),
            ].join('\n'),
          },
        ],
        notes: [
          '先用试用命令确认能用。要长期用，把片段写进项目的 `.codex/config.toml`：Codex 只在这个项目被信任之后才读它。不要写进 `~/.codex/config.toml`。',
          '每个工具单独一行 `approval_mode`；不要用 `default_tools_approval_mode`，它会放行这个服务下的全部工具，包括以后新增的。',
          'Codex 不继承外层环境，不需要写空串的派工变量。',
        ],
      })
    }
    case 'agy':
      return ok({
        ...base,
        blocks: [
          {
            title:
              '工作区的 `.agents/mcp_config.json`（放在你要让 Antigravity 打开的那个项目目录下）',
            language: 'json',
            text: json({
              mcpServers: {
                [service]: {
                  command: input.launch.command,
                  args,
                  env: Object.fromEntries(blankedEnv),
                },
              },
            }),
          },
        ],
        notes: [
          `第一次调用时 Antigravity 会逐个问是否允许，只允许这 ${tools.length} 个工具：${tools.join('、')}。`,
          '`agy -p` 受账号资格限制用不了时，可以改用 ACP（`agy acp`），做法见 `docs/agent-access.md` 的 Antigravity 一节。',
          '只写工作区的文件，不要写进 `~/.gemini` 下的全局配置。`env` 里两个写成空串的变量用来挡住继承来的派工凭据，请保留。',
        ],
      })
  }
}

/** 把生成的配置排成可直接阅读、复制的文字（命令行输出与文档片段共用）。 */
export function agentConfigText(config: AgentConfig): string {
  return [
    ...config.blocks.map((b) => `${b.title}：\n\n\`\`\`${b.language}\n${b.text}\n\`\`\``),
    config.notes.map((n) => `- ${n}`).join('\n'),
  ].join('\n\n')
}
