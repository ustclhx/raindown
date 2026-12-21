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

/** 本机方式（`raindown mcp --role` 子进程）支持的工具。 */
export const AGENT_TOOLS = ['claude', 'codex', 'agy'] as const
export type AgentTool = (typeof AGENT_TOOLS)[number]
/** 网络方式（中枢的 `/v1/mcp` 入口）支持的工具：多一项给没有专门支持的 bot 看的通用说明（add-bot-access D16）。 */
export const NETWORK_AGENT_TOOLS = [...AGENT_TOOLS, 'generic'] as const
export type NetworkAgentTool = (typeof NETWORK_AGENT_TOOLS)[number]
/** 连法：本机连接或网络入口。 */
export const AGENT_CONNECTS = ['local', 'network'] as const
export type AgentConnect = (typeof AGENT_CONNECTS)[number]
/** 网络入口的路径（add-bot-access D1）：地址是 `http://127.0.0.1:<端口>/v1/mcp`。 */
export const NETWORK_ENTRY_PATH = '/v1/mcp'
/** 网络方式里客户端从中读凭据的环境变量；只属于客户端工具，Raindown 自己任何模式下都不读它。 */
export const ROLE_TOKEN_ENV = 'RAINDOWN_ROLE_TOKEN'

/** 服务名：小写字母开头，只有小写字母、数字和下划线，不超过 16 个字符。 */
export const AGENT_SERVICE_RE = /^[a-z][a-z0-9_]{0,15}$/
export const DEFAULT_AGENT_SERVICE = 'raindown'

const TOOL_NAME_RE = /^[a-z][a-z0-9_]{0,31}$/

/** 试用命令里给工具的提示词。 */
const TRY_PROMPT = '用 task_list 列出你能看到的任务'

/** 本机方式的输入（`connect` 缺省就是本机）。 */
export interface AgentConfigInput {
  connect?: 'local'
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

/** 网络方式的输入：只引用凭据文件的路径，明文从不经过这里。 */
export interface NetworkAgentConfigInput {
  connect: 'network'
  tool: NetworkAgentTool
  /** 角色标识（不带 `role:` 前缀）。 */
  role: string
  /** 这个角色经网络入口实际会列出的工具（与本机方式同一份清单）。 */
  tools: readonly string[]
  /** 服务名，缺省 `raindown`。 */
  service?: string
  /** 网络入口地址：`http://127.0.0.1:<端口>/v1/mcp`。 */
  url: string
  /** 凭据文件路径，客户端运行时才从这里读出凭据。 */
  credentialFile: string
}

export interface AgentConfigBlock {
  /** 这一段放在哪里、做什么用。 */
  title: string
  language: 'json' | 'toml' | 'sh'
  text: string
}

/** 分步说明（通用说明里"bot 不在这台电脑上时"一段）。 */
export interface AgentConfigSteps {
  title: string
  steps: string[]
}

export interface AgentConfig {
  tool: NetworkAgentTool
  service: string
  role: string
  tools: string[]
  blocks: AgentConfigBlock[]
  notes: string[]
  /** 只有网络方式的通用说明有；本机方式不带这一项，输出与原来逐字相同。 */
  steps?: AgentConfigSteps[]
}

/** 单引号包起来给 shell 用；值里的单引号写成 `'\''`。 */
const shellQuote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`
/** TOML 的基本字符串与 JSON 字符串的转义规则一致。 */
const tomlString = (s: string) => JSON.stringify(s)
const tomlArray = (xs: readonly string[]) => `[${xs.map(tomlString).join(', ')}]`
const tomlInline = (entries: readonly [string, string][]) =>
  `{ ${entries.map(([k, v]) => `${k} = ${tomlString(v)}`).join(', ')} }`

export function renderAgentConfig(
  input: AgentConfigInput | NetworkAgentConfigInput,
): Result<AgentConfig> {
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
  return input.connect === 'network'
    ? renderNetwork(input, service, [...input.tools])
    : renderLocal(input, service, [...input.tools])
}

function renderLocal(
  input: AgentConfigInput,
  service: string,
  tools: string[],
): Result<AgentConfig> {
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

/**
 * 读凭据的固定写法（D16），逐字照规划：整段包在子 shell 里，失败只退出子 shell、不关掉使用者的终端。
 * - `set +x` 必须是第一条：放在读文件之后，开着追踪的 bash 和 zsh 会把读进来的值打到标准错误；
 * - 先确认文件可读且非空，读进变量、确认非空后**单独** `export`：`export X="$(cat …)"` 会用 export
 *   自己的 0 掩盖读取失败；不 export 的话干净的 zsh 里子进程看不到变量。
 * 客户端命令每行缩进两格放在最后。
 */
function withRoleToken(credentialFile: string, client: readonly string[]): string {
  return [
    '(',
    '  set +x',
    '  set -eu',
    `  CRED=${shellQuote(credentialFile)}`,
    `  test -r "$CRED" && test -s "$CRED" || { echo '凭据文件不可读或为空' >&2; exit 1; }`,
    `  ${ROLE_TOKEN_ENV}="$(cat "$CRED")"`,
    `  test -n "$${ROLE_TOKEN_ENV}" || exit 1`,
    `  export ${ROLE_TOKEN_ENV}`,
    ...client.map((line) => `  ${line}`),
    ')',
  ].join('\n')
}

/** 自检用的 `initialize` 请求：协议版本取入口认识的一个固定版本。 */
const INITIALIZE_REQUEST = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'raindown-check', version: '1' },
  },
})

/** 网络方式下 Claude Code 与 Codex 共有的说明。 */
const NETWORK_SHARED_NOTES = [
  '试用命令整段放在一对括号里：凭据文件不可读或为空时，它打印一句说明后停下，不会启动工具，也不会关掉你的终端。',
  `凭据只在运行时从凭据文件读进环境变量 \`${ROLE_TOKEN_ENV}\`，不写进配置文件和命令参数；但同一个系统用户下的其他工具、子进程和诊断输出都能读到环境变量。不要打开调试追踪（\`set -x\`），命令第一行的 \`set +x\` 会关掉从外面带进来的追踪。`,
  '网络入口只监听本机。用之前先确认中枢在运行；bot 在别的电脑上时，看 `--tool generic` 的通用说明。',
]

/** 第 2 节预探时 Claude Code 第一次连接先收到一条 400、随后自己退回并连上；告诉读者这不是故障。 */
const FIRST_400_NOTE =
  '有的工具第一次连接时会先收到一条 400 的回应，随后自己换一种方式重新连上。看到这条 400 不是故障，不用处理。'

function renderNetwork(
  input: NetworkAgentConfigInput,
  service: string,
  tools: string[],
): Result<AgentConfig> {
  // `cat "$CRED"` 不带 `--`（固定写法逐字照规划），以连字符开头的路径会被当成选项；命令行已把路径补成绝对路径。
  if (input.credentialFile.length === 0 || input.credentialFile.startsWith('-')) {
    return fail(
      'usage',
      'invalid_arguments',
      '凭据文件路径不能为空，也不能以连字符开头；请写成绝对路径',
    )
  }
  const json = (v: unknown) => JSON.stringify(v, null, 2)
  const base = { tool: input.tool, service, role: input.role, tools }
  const cred = shellQuote(input.credentialFile)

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
                  type: 'http',
                  url: input.url,
                  headers: { Authorization: `Bearer \${${ROLE_TOKEN_ENV}}` },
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
            title: '在放有 `.mcp.json` 的项目里试用：先从凭据文件读出凭据，再启动 Claude Code',
            language: 'sh',
            text: withRoleToken(input.credentialFile, [
              'claude -p --mcp-config .mcp.json --strict-mcp-config \\',
              `  --allowedTools ${shellQuote(allowed.join(','))} \\`,
              `  -- ${shellQuote(TRY_PROMPT)}`,
            ]),
          },
        ],
        notes: [
          `\`.mcp.json\` 里的 \`\${${ROLE_TOKEN_ENV}}\` 由 Claude Code 在启动时换成环境变量的值，文件里没有凭据，可以放心留在项目里。`,
          '试用命令带 `-p`，只跑这一次提示词，不会弹出信任提示。项目还没被信任时 Claude Code 会忽略 `.claude/settings.json` 里的放行，请保留命令里的 `--allowedTools`。',
          `只放行上面列出的 ${allowed.length} 个工具，不要只写 \`mcp__${service}\`（那等于放行整个服务）。`,
          '`--allowedTools` 后面可以跟多个值，所以提示词前面的 `--` 不能省。',
          ...NETWORK_SHARED_NOTES,
          FIRST_400_NOTE,
        ],
      })
    }
    case 'codex': {
      const prefix = `mcp_servers.${service}`
      return ok({
        ...base,
        blocks: [
          {
            title: '用临时参数试用，忽略使用者配置：先从凭据文件读出凭据，再启动 Codex',
            language: 'sh',
            text: withRoleToken(input.credentialFile, [
              'codex exec --ephemeral --ignore-user-config \\',
              `  -c ${shellQuote(`${prefix}.url=${tomlString(input.url)}`)} \\`,
              `  -c ${shellQuote(`${prefix}.bearer_token_env_var=${tomlString(ROLE_TOKEN_ENV)}`)} \\`,
              ...tools.map(
                (t) => `  -c ${shellQuote(`${prefix}.tools.${t}.approval_mode="approve"`)} \\`,
              ),
              `  -- ${shellQuote(TRY_PROMPT)}`,
            ]),
          },
          {
            title: `项目的 \`.codex/config.toml\` 片段（\`[mcp_servers.${service}]\`）`,
            language: 'toml',
            text: [
              `[mcp_servers.${service}]`,
              `url = ${tomlString(input.url)}`,
              `bearer_token_env_var = ${tomlString(ROLE_TOKEN_ENV)}`,
              ...tools.map((t) => `tools.${t}.approval_mode = "approve"`),
            ].join('\n'),
          },
        ],
        notes: [
          `Codex 连接时从环境变量 \`${ROLE_TOKEN_ENV}\` 取凭据。长期用片段时，也要像试用命令开头那样先从凭据文件读出凭据，再在同一个窗口里启动 Codex。`,
          '要长期用，把片段写进项目的 `.codex/config.toml`：Codex 只在这个项目被信任之后才读它。不要写进 `~/.codex/config.toml`。',
          '每个工具单独一行 `approval_mode`；不要用 `default_tools_approval_mode`，它会放行这个服务下的全部工具，包括以后新增的。',
          ...NETWORK_SHARED_NOTES,
        ],
      })
    }
    case 'agy': {
      const placeholder = 'Bearer <在这里填凭据>'
      return ok({
        ...base,
        blocks: [
          {
            title:
              '工作区的 `.agents/mcp_config.json`（放在你要让 Antigravity 打开的那个项目目录下）',
            language: 'json',
            text: json({
              mcpServers: {
                [service]: { serverUrl: input.url, headers: { Authorization: placeholder } },
              },
            }),
          },
          {
            title: '经 ACP 连接时，`session/new` 里的服务写法（网络方式未实测）',
            language: 'json',
            text: json({
              type: 'http',
              name: service,
              url: input.url,
              headers: [{ name: 'Authorization', value: placeholder }],
            }),
          },
        ],
        notes: [
          `Antigravity 官方只给了在文件里直接写请求头的办法。\`<在这里填凭据>\` 换成真值后，这个文件就含有凭据：不推荐这样做；真要填，绝不要把这个文件提交或发给别人。凭据文件是 ${cred}。`,
          '经 ACP 连接时，由你的程序在运行时从凭据文件读出凭据填进 `headers`，不要写进任何文件。这种写法还没有实测过。',
          `第一次调用时 Antigravity 会逐个问是否允许，只允许这 ${tools.length} 个工具：${tools.join('、')}。`,
          '只写工作区的文件，不要写进 `~/.gemini` 下的全局配置。',
          '网络入口只监听本机。用之前先确认中枢在运行。',
        ],
      })
    }
    case 'generic':
      return ok({
        ...base,
        blocks: [
          {
            title:
              '先在这台电脑上自检：确认凭据文件可读且不为空，再直接从文件生成请求头，发一次连接请求',
            language: 'sh',
            text: [
              `test -r ${cred} && test -s ${cred} && \\`,
              `  sed 's/^/Authorization: Bearer /' ${cred} | \\`,
              '  curl -sS -H @- \\',
              "    -H 'Content-Type: application/json' \\",
              "    -H 'Accept: application/json, text/event-stream' \\",
              `    --data ${shellQuote(INITIALIZE_REQUEST)} \\`,
              `    ${shellQuote(input.url)}`,
            ].join('\n'),
          },
        ],
        notes: [
          `地址：\`${input.url}\`。这是 Raindown 中枢的网络入口，只在这台电脑上能连，用之前先确认中枢在运行。`,
          `凭据：\`raindown role credential issue ${input.role}\` 写出的凭据文件，就是 ${cred}。每次启动 bot 时从这个文件读，不要把内容复制到别处。`,
          '每次请求都用 POST，带三个请求头：`Authorization: Bearer <凭据>`、`Accept: application/json, text/event-stream`、`Content-Type: application/json`。不要带 `Origin` 请求头，带了会被拒绝。',
          '连接方式是 MCP 的 Streamable HTTP：不建会话，每次只回一段 JSON，不推送消息；用 GET 访问会得到 405。',
          `自检连上时会回一段带 \`"result"\` 的 JSON；凭据不对会回 401。之后让 bot 拉一次工具清单，应该看到这 ${tools.length} 个工具：${tools.join('、')}。`,
          FIRST_400_NOTE,
          '自检命令里凭据不出现在命令参数里。凭据放进环境变量时，同一个系统用户下的其他工具、子进程和诊断输出都能读到它；不要打开调试追踪（`set -x`）。',
        ],
        steps: [
          {
            title: 'bot 不在这台电脑上时',
            steps: [
              '把地址里的 `127.0.0.1` 换成你自己转发好的私有网络地址。网络入口只监听本机，不要把它发布到公网。',
              '在 bot 所在的机器上确认能连到这个地址：不带凭据用 POST 访问一次，回 401 就说明网络是通的。',
              '把凭据文件的内容存进 bot 平台保管密钥的地方，例如连接器的请求头设置或平台的密钥变量。',
              '在请求头里引用那个密钥变量，写成 `Authorization: Bearer <那个变量>`，不要直接贴凭据。',
              '让 bot 拉一次工具清单，看到上面列出的工具就说明接好了。',
              '撤销这份凭据后要签发新的，并把平台里存的值换掉。',
              '平台没有保管密钥的地方时，不要把凭据粘贴进去；任何时候都不要把凭据写进提示词、聊天或任务内容。',
            ],
          },
        ],
      })
  }
}

/** 把生成的配置排成可直接阅读、复制的文字（命令行输出与文档片段共用）。 */
export function agentConfigText(config: AgentConfig): string {
  return [
    ...config.blocks.map((b) => `${b.title}：\n\n\`\`\`${b.language}\n${b.text}\n\`\`\``),
    config.notes.map((n) => `- ${n}`).join('\n'),
    ...(config.steps ?? []).map(
      (s) => `${s.title}：\n\n${s.steps.map((step, i) => `${i + 1}. ${step}`).join('\n')}`,
    ),
  ].join('\n\n')
}
