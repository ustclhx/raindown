import { fail, ok, type Result } from '../result.ts'
import { ONLY_RAINDOWN_TOOLS } from './trial.ts'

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

/** "先试一单"命令的提示词：试单主任务会出现在角色自己的 `task_list` 里，不用再填任务编号。 */
const TRY_PROMPT = `用 task_list（mine=true）找到指给你的试单任务，用 task_claim 领取它，再用 task_show 查看它，然后照任务说明里的四步做完。没有试单任务就告诉我。${ONLY_RAINDOWN_TOOLS}`
/** "平时干活"命令的提示词：一次领一张，做完交结果单。 */
const WORK_PROMPT =
  '用 task_list（mine=true）看有没有你能领的任务。有就领一张，用 task_show 看完整的任务说明，在当前项目里做完，再用 raindown_report 交结果单；做不下去就用 raindown_report 报卡住，写明缺什么。没有任务，或者看不到 Raindown 的工具，就停下来告诉我。'

/** Claude Code 干活时另外放行的：读、改当前文件夹里的文件（`Edit` 规则同时管新建文件）。 */
const CLAUDE_FILE_RULES = ['Read(./**)', 'Edit(./**)'] as const

const tryNote = (role: string) =>
  `先在网页的角色页点“跑试单”，或运行 \`raindown role trial start ${role}\`，再用“先试一单”那条命令。没看到工具就先检查中枢是否在运行、凭据文件是否选对，再重试。试单通过后，平时让它领任务就用“平时干活”那条。只在信任的项目里运行。角色权限只管 Raindown 里的操作，同一电脑上用你账号运行的程序可能读到项目外的凭据文件。`

/** 配置文件里有本机路径时的提醒；`file` 是相对项目根目录的路径。 */
const ignoreNote = (file: string) =>
  `\`${file}\` 里写着这台电脑上的路径和凭据文件的位置，不要提交到 Git。在项目的 \`.gitignore\` 里加这一行：\`/${file}\`。这个文件以前提交过的话，加了这一行也不起作用，提交时请自己留意。`

/** 网络方式的配置文件里没有凭据和本机路径，只有本机地址。 */
const networkIgnoreNote = (file: string) =>
  `\`${file}\` 里写的是这台电脑上的入口地址，别人拿去用不了，建议不要提交到 Git。在项目的 \`.gitignore\` 里加这一行：\`/${file}\`。`

const CLAUDE_WORK_NOTE =
  '“平时干活”多放行 `Read(./**)` 和 `Edit(./**)`，可以读、改和新建当前文件夹里的文件。两条命令都保留你已有的权限设置，默认允许的查看操作也能用。这里没有额外放行运行命令。要跑测试，先确认项目的测试脚本可信，再在 `--allowedTools` 的引号末尾加 `,Bash(npm test)`。脚本可能改动项目外的文件。不要只写 `Bash`，那会放行全部命令。'
const CODEX_WORK_NOTE =
  '试单默认只能读文件，也能运行只读命令。“平时干活”多了 `--sandbox workspace-write`，能改当前文件夹和系统临时文件夹里的普通文件，也能运行命令，默认不能联网。Git 的 `.git` 目录通常只读，暂存或提交可能失败。遇到这种情况，请检查改动后自己提交。'

/** Antigravity 目前接起来的情况：只写实测到的。 */
const AGY_STATUS_NOTES = [
  '建议先接 Claude Code 或 Codex：Antigravity 的命令行接法目前不稳定。要接的话，先登录 Antigravity。',
  '实测时 `agy -p` 报当前账号在所在地区不可用。改用 `agy acp` 时，它没有读项目里的 `.agents/mcp_config.json`，要由连接它的程序在建会话时把配置传进去；这样做第一次仍没看到工具，在提示词里写明只用 Raindown 的工具后才通过。',
]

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
  /** 分步之前的一段话。 */
  intro?: string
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
      const run = (rules: readonly string[], prompt: string) => [
        'claude -p --mcp-config .mcp.json --strict-mcp-config \\',
        `  --allowedTools ${shellQuote(rules.join(','))} \\`,
        `  -- ${shellQuote(prompt)}`,
      ]
      const tryLines = run(allowed, TRY_PROMPT)
      const workLines = run([...allowed, ...CLAUDE_FILE_RULES], WORK_PROMPT)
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
            title: '先试一单：在放有 `.mcp.json` 的项目里运行，只额外放行 Raindown 的工具',
            language: 'sh',
            text: tryLines.join('\n'),
          },
          {
            title: '平时干活：在同一个项目里运行，另外放行读、改这个项目里的文件',
            language: 'sh',
            text: workLines.join('\n'),
          },
        ],
        notes: [
          tryNote(input.role),
          CLAUDE_WORK_NOTE,
          ignoreNote('.mcp.json'),
          '两条命令都带 `-p`，只跑这一次提示词。项目还没被信任时，它们不会弹出信任提示，也不会把项目记成已信任。此时 Claude Code 会忽略 `.claude/settings.json` 里的放行，请保留命令里的 `--allowedTools`。',
          '不带 `-p` 第一次在未信任的文件夹里打开交互模式时，Claude Code 会先问是否信任这个文件夹。选择信任会记进 Claude Code 的配置，并加载项目里的 `.mcp.json` 和 `.claude/settings.json`。',
          `Raindown 的工具只放行上面列出的 ${allowed.length} 个，不要只写 \`mcp__${service}\`（那等于放行整个服务）。`,
          '`--allowedTools` 后面可以跟多个值，所以提示词前面的 `--` 不能省。',
          '`env` 里两个写成空串的变量用来挡住从外层继承来的派工凭据，请保留。',
        ],
      })
    }
    case 'codex': {
      const connection = [
        `command=${tomlString(input.launch.command)}`,
        `args=${tomlArray(args)}`,
        `env={${baseEnv.map(([k, v]) => `${k}=${tomlString(v)}`).join(',')}}`,
      ]
      const prefix = `mcp_servers.${service}`
      const run = (flags: string, prompt: string) => [
        `codex exec ${flags}--ephemeral --ignore-user-config \\`,
        ...connection.map((c) => `  -c ${shellQuote(`${prefix}.${c}`)} \\`),
        ...tools.map(
          (t) => `  -c ${shellQuote(`${prefix}.tools.${t}.approval_mode="approve"`)} \\`,
        ),
        `  -- ${shellQuote(prompt)}`,
      ]
      const tryLines = run('', TRY_PROMPT)
      const workLines = run('--sandbox workspace-write ', WORK_PROMPT)
      return ok({
        ...base,
        blocks: [
          {
            title: '先试一单：配置全写在命令里，跳过个人配置文件',
            language: 'sh',
            text: tryLines.join('\n'),
          },
          {
            title: '平时干活：在你的项目里运行，能改这个项目里的文件',
            language: 'sh',
            text: workLines.join('\n'),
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
          tryNote(input.role),
          CODEX_WORK_NOTE,
          ignoreNote('.codex/config.toml'),
          '两条命令都不需要配置文件。平时直接打开 Codex 用，才把片段写进项目的 `.codex/config.toml`：Codex 只在这个项目被信任之后才读它。不要写进 `~/.codex/config.toml`。',
          '每个工具单独一行 `approval_mode`；不要用 `default_tools_approval_mode`，它会放行这个服务下的全部工具，包括以后新增的。',
          '这条配置没有把派工凭据传给 Raindown。',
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
          ...AGY_STATUS_NOTES,
          ignoreNote('.agents/mcp_config.json'),
          `第一次调用时 Antigravity 会逐个问是否允许，只允许这 ${tools.length} 个工具：${tools.join('、')}。`,
          'ACP（`agy acp`）的做法见 `docs/agent-access.md` 的 Antigravity 一节。',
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

/** 环境变量谁能读到：如实写范围，`set +x` 只管外壳自己的命令追踪。 */
const ENV_VISIBILITY =
  '启动的工具和继承这个变量的子进程能读到它，同一个用户下的其他程序和诊断记录也可能看到。'

/** 网络方式下 Claude Code 与 Codex 共有的说明；`where` 是该工具里写着入口地址的地方。 */
const networkSharedNotes = (where: string) => [
  '两条命令都整段放在一对括号里：凭据文件不可读或为空时，它打印一句说明后停下，不会启动工具，也不会关掉你的终端。',
  `凭据只在运行时从凭据文件读进环境变量 \`${ROLE_TOKEN_ENV}\`，不写进配置文件和命令参数。${ENV_VISIBILITY}只在你信任的项目里使用，先确认${where}指向的是你自己的中枢。命令开头的 \`set +x\` 关掉外壳的命令追踪，不要再打开它。`,
  '网络入口只监听本机。用之前先确认中枢在运行；bot 在别的电脑上时，看 `--tool generic` 的通用说明。',
]

/** 第 2 节预探时 Claude Code 第一次连接先收到一条 400、随后自己重新连上。 */
const FIRST_400_NOTE =
  '有的工具第一次连接会先收到一条 400。如果它随后自己重新连上并列出了工具，这条 400 可以忽略。'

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
      const run = (rules: readonly string[], prompt: string) => [
        'claude -p --mcp-config .mcp.json --strict-mcp-config \\',
        `  --allowedTools ${shellQuote(rules.join(','))} \\`,
        `  -- ${shellQuote(prompt)}`,
      ]
      const tryLines = run(allowed, TRY_PROMPT)
      const workLines = run([...allowed, ...CLAUDE_FILE_RULES], WORK_PROMPT)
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
            title:
              '先试一单：在放有 `.mcp.json` 的项目里运行，先从凭据文件读出凭据，只额外放行 Raindown 的工具',
            language: 'sh',
            text: withRoleToken(input.credentialFile, tryLines),
          },
          {
            title: '平时干活：在同一个项目里运行，另外放行读、改这个项目里的文件',
            language: 'sh',
            text: withRoleToken(input.credentialFile, workLines),
          },
        ],
        notes: [
          tryNote(input.role),
          CLAUDE_WORK_NOTE,
          networkIgnoreNote('.mcp.json'),
          `\`.mcp.json\` 里的 \`\${${ROLE_TOKEN_ENV}}\` 由 Claude Code 在启动时换成环境变量的值，文件里没有凭据。`,
          '两条命令都带 `-p`，只跑这一次提示词，不会弹出信任提示。项目还没被信任时 Claude Code 会忽略 `.claude/settings.json` 里的放行，请保留命令里的 `--allowedTools`。',
          `Raindown 的工具只放行上面列出的 ${allowed.length} 个，不要只写 \`mcp__${service}\`（那等于放行整个服务）。`,
          '`--allowedTools` 后面可以跟多个值，所以提示词前面的 `--` 不能省。',
          ...networkSharedNotes(' `.mcp.json` '),
          FIRST_400_NOTE,
        ],
      })
    }
    case 'codex': {
      const connection = [
        `url=${tomlString(input.url)}`,
        `bearer_token_env_var=${tomlString(ROLE_TOKEN_ENV)}`,
      ]
      const prefix = `mcp_servers.${service}`
      const run = (flags: string, prompt: string) => [
        `codex exec ${flags}--ephemeral --ignore-user-config \\`,
        ...connection.map((c) => `  -c ${shellQuote(`${prefix}.${c}`)} \\`),
        ...tools.map(
          (t) => `  -c ${shellQuote(`${prefix}.tools.${t}.approval_mode="approve"`)} \\`,
        ),
        `  -- ${shellQuote(prompt)}`,
      ]
      const tryLines = run('', TRY_PROMPT)
      const workLines = run('--sandbox workspace-write ', WORK_PROMPT)
      return ok({
        ...base,
        blocks: [
          {
            title: '先试一单：先从凭据文件读出凭据，配置全写在命令里，跳过个人配置文件',
            language: 'sh',
            text: withRoleToken(input.credentialFile, tryLines),
          },
          {
            title: '平时干活：在你的项目里运行，能改这个项目里的文件',
            language: 'sh',
            text: withRoleToken(input.credentialFile, workLines),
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
          tryNote(input.role),
          CODEX_WORK_NOTE,
          networkIgnoreNote('.codex/config.toml'),
          `Codex 连接时从环境变量 \`${ROLE_TOKEN_ENV}\` 取凭据。用片段时，也要像上面两条命令开头那样先从凭据文件读出凭据，再在同一个窗口里启动 Codex。`,
          '两条命令都不需要配置文件。平时直接打开 Codex 用，才把片段写进项目的 `.codex/config.toml`：Codex 只在这个项目被信任之后才读它。不要写进 `~/.codex/config.toml`。',
          '每个工具单独一行 `approval_mode`；不要用 `default_tools_approval_mode`，它会放行这个服务下的全部工具，包括以后新增的。',
          '请在已经是 Git 仓库的项目目录里运行。',
          ...networkSharedNotes('配置里的地址'),
          FIRST_400_NOTE,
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
              '工作区的 `.agents/mcp_config.json`（放在你要让 Antigravity 打开的那个项目目录下；网络方式未实测）',
            language: 'json',
            text: json({
              mcpServers: {
                [service]: { serverUrl: input.url, headers: { Authorization: placeholder } },
              },
            }),
          },
          {
            title: '经 ACP 连接时，`session/new` 里的服务写法',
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
          ...AGY_STATUS_NOTES,
          `Antigravity 官方只给了在文件里直接写请求头的办法。\`<在这里填凭据>\` 换成真值后，这个文件就含有凭据：不推荐这样做；真要填，绝不要把这个文件提交或发给别人，先在项目的 \`.gitignore\` 里加这一行：\`/.agents/mcp_config.json\`。凭据文件是 ${cred}。`,
          '经 ACP 连接时，由你的程序在运行时从凭据文件读出凭据填进 `headers`，不要写进任何文件。',
          `默认情况下，还没配置过的工具在运行前会请求批准。请逐个确认，只允许下面这 ${tools.length} 个工具：${tools.join('、')}。`,
          '只写工作区的文件，不要写进 `~/.gemini` 下的全局配置。',
          '网络入口只监听本机。用之前先确认中枢在运行。',
          FIRST_400_NOTE,
        ],
      })
    }
    case 'generic':
      return ok({
        ...base,
        blocks: [
          {
            title:
              '先在这台电脑上自检：确认凭据文件是普通文件且有内容，再直接从文件生成请求头，发一次连接请求',
            language: 'sh',
            // 用 if 而不用 exit：这段会直接粘进使用者的终端，失败时只返回 1，不关掉终端。
            // 管道的结果取最后的 curl：--fail-with-body 让 HTTP 错误也非零退出，-w 打出状态码。
            text: [
              `if test -f ${cred} && LC_ALL=C grep -q '[^[:space:]]' ${cred}; then`,
              `  sed 's/^/Authorization: Bearer /' ${cred} | \\`,
              `  curl -sS --fail-with-body -w '\\nHTTP %{http_code}\\n' -H @- \\`,
              "    -H 'Content-Type: application/json' \\",
              "    -H 'Accept: application/json, text/event-stream' \\",
              `    --data ${shellQuote(INITIALIZE_REQUEST)} \\`,
              `    ${shellQuote(input.url)}`,
              'else',
              "  echo '凭据文件不是普通文件、不可读或没有内容' >&2",
              '  false',
              'fi',
            ].join('\n'),
          },
        ],
        notes: [
          `地址：\`${input.url}\`。这是 Raindown 中枢的网络入口，只在这台电脑上能连，用之前先确认中枢在运行。`,
          `凭据：\`raindown role credential issue ${input.role}\` 写出的凭据文件，就是 ${cred}。bot 在这台电脑上时，每次启动都从这个文件读，不要把内容复制到别处；bot 在别的电脑上时，按最后一段的步骤做。`,
          '每次请求都用 POST，带三个请求头：`Authorization: Bearer <凭据>`、`Accept: application/json, text/event-stream`、`Content-Type: application/json`。不要带 `Origin` 请求头，带了会被拒绝。',
          '连接方式是 MCP 的 Streamable HTTP：每次用 POST 发送一条消息，不建会话，不推送。需要答复时只回一段 JSON；通知发送成功只回 202，没有正文。带着有效的角色凭据用 GET 访问会得到 405。',
          `自检连上时会回一段带 \`"result"\` 的 JSON，最后一行是 \`HTTP 200\`；凭据不对会显示 \`HTTP 401\`，命令以非零退出。之后让 bot 拉一次工具清单，应该看到这 ${tools.length} 个工具：${tools.join('、')}。`,
          FIRST_400_NOTE,
          '上面的自检只请求一次：收到 400，或者回应里看不到 result，请检查凭据文件和地址。',
          '这段自检需要 curl 7.76.0 或更新的版本（用 `curl --version` 查看）；更旧的版本会在发请求之前报不认识的选项。',
          `自检命令里凭据不出现在命令参数里。凭据放进环境变量时，${ENV_VISIBILITY}不要打开调试追踪（\`set -x\`）。`,
        ],
        steps: [
          {
            title: 'bot 不在这台电脑上时',
            intro:
              '这个入口只在本机监听。要让别处的 bot 连进来，需要你自己先架一条只在私有网络里可达的加密转发，只让指定的设备访问，最好只转发 /v1/mcp 这一个路径并保持路径不变——把整个端口转出去，能连到它的人还能看到网页登录页和别的接口。bot 平台和替你解密请求的转发方都能接触到这份角色凭据，先确认它们可信。收到 401 只说明那头有服务在回应；把凭据发过去之前，先确认这个地址确实指向你自己的中枢。',
            steps: [
              '把地址里的 `127.0.0.1` 换成你自己转发好的私有网络地址。不要把它发布到公网。',
              '在 bot 所在的机器上确认能连到这个地址：不带凭据用 POST 访问一次，回 401 说明那头有服务在回应；再按上面说的确认它是你自己的中枢。',
              '把凭据文件的内容存进 bot 平台带保密功能的密钥栏。',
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
      (s) =>
        `${s.title}：\n\n${s.intro ? `${s.intro}\n\n` : ''}${s.steps.map((step, i) => `${i + 1}. ${step}`).join('\n')}`,
    ),
  ].join('\n\n')
}
