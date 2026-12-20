import { describe, expect, test } from 'bun:test'
import {
  type AgentConfigInput,
  agentConfigText,
  ROLE_SESSION_TOOLS,
  renderAgentConfig,
  roleSessionToolNames,
} from '../src/index.ts'

/**
 * 接入配置的生成（add-role-claims 9B.2；D14；role-onboarding "生成三种本机工具的配置"）。
 * 纯函数：逐项断言三种工具的片段；不写文件由命令行用例（`cli/test/roles-cli.test.ts`）在只读目录里验。
 */

const input = (over: Partial<AgentConfigInput> = {}): AgentConfigInput => ({
  tool: 'claude',
  role: 'helper',
  tools: roleSessionToolNames([]),
  home: '/data/raindown home',
  credentialFile: '/data/raindown home/state/credentials/it\'s "q".token',
  launch: { command: '/opt/bun/bin/bun', args: ['/opt/raindown/packages/cli/src/main.ts'] },
  ...over,
})

const ok = (i: AgentConfigInput) => {
  const r = renderAgentConfig(i)
  if (!r.ok) throw new Error(r.error.message)
  return r.data
}
const SIX = [...ROLE_SESSION_TOOLS]

describe('renderAgentConfig', () => {
  test('工具清单直接取角色会话的常量：没开能力六个，开了建任务七个', () => {
    expect(roleSessionToolNames([])).toEqual(SIX)
    expect(roleSessionToolNames(['task_create'])).toEqual([...SIX, 'task_create'])
  })

  test('Claude Code：.mcp.json 以 mcp --role <标识> 启动、env 用字面路径并含两个空串；放行片段恰好六条；试用命令带 --strict-mcp-config、--allowedTools 与 --', () => {
    const c = ok(input())
    const [mcp, settings, run] = c.blocks
    expect(c.blocks).toHaveLength(3)
    expect(mcp?.title).toContain('.mcp.json')
    expect(JSON.parse(mcp?.text ?? '')).toEqual({
      mcpServers: {
        raindown: {
          type: 'stdio',
          command: '/opt/bun/bin/bun',
          args: ['/opt/raindown/packages/cli/src/main.ts', 'mcp', '--role', 'helper'],
          env: {
            RAINDOWN_HOME: '/data/raindown home',
            RAINDOWN_HUB_TOKEN_FILE: '/data/raindown home/state/credentials/it\'s "q".token',
            RAINDOWN_LEASE_TOKEN_FILE: '',
            FLOW_LEASE_TOKEN_FILE: '',
          },
        },
      },
    })
    expect(settings?.title).toContain('.claude/settings.json')
    const allow = JSON.parse(settings?.text ?? '').permissions.allow
    expect(allow).toEqual(SIX.map((t) => `mcp__raindown__${t}`))
    expect(allow).toHaveLength(6)
    expect(run?.text).toBe(
      [
        'claude -p --mcp-config .mcp.json --strict-mcp-config \\',
        `  --allowedTools '${allow.join(',')}' \\`,
        "  -- '用 task_list 列出你能看到的任务'",
      ].join('\n'),
    )
  })

  test('开了建任务能力：放行片段恰好七条，多出的是 task_create', () => {
    const c = ok(input({ tools: roleSessionToolNames(['task_create']) }))
    const allow = JSON.parse(c.blocks[1]?.text ?? '').permissions.allow as string[]
    expect(allow).toHaveLength(7)
    expect(allow.filter((a) => !SIX.some((t) => a === `mcp__raindown__${t}`))).toEqual([
      'mcp__raindown__task_create',
    ])
  })

  test('Codex：[mcp_servers.<服务名>] 的 command、args、env，每个工具一行 approval_mode，没有 default_tools_approval_mode；试用命令只用 -c 临时参数', () => {
    const c = ok(input({ tool: 'codex' }))
    const toml = c.blocks.find((b) => b.language === 'toml')?.text ?? ''
    expect(toml.split('\n')).toEqual([
      '[mcp_servers.raindown]',
      'command = "/opt/bun/bin/bun"',
      'args = ["/opt/raindown/packages/cli/src/main.ts", "mcp", "--role", "helper"]',
      'env = { RAINDOWN_HOME = "/data/raindown home", RAINDOWN_HUB_TOKEN_FILE = "/data/raindown home/state/credentials/it\'s \\"q\\".token" }',
      ...SIX.map((t) => `tools.${t}.approval_mode = "approve"`),
    ])
    expect(toml).not.toContain('default_tools_approval_mode')
    expect(toml).not.toContain('LEASE')
    const run = c.blocks.find((b) => b.language === 'sh')?.text ?? ''
    expect(run.startsWith('codex exec --ephemeral --ignore-user-config \\\n')).toBe(true)
    expect(run).toContain(
      `-c 'mcp_servers.raindown.args=["/opt/raindown/packages/cli/src/main.ts", "mcp", "--role", "helper"]'`,
    )
    // 单引号在 shell 里写成 '\''，TOML 里的双引号转义保留。
    expect(run).toContain(
      `RAINDOWN_HUB_TOKEN_FILE="/data/raindown home/state/credentials/it'\\''s \\"q\\".token"`,
    )
    for (const t of SIX) {
      expect(run).toContain(`-c 'mcp_servers.raindown.tools.${t}.approval_mode="approve"'`)
    }
    expect(run.trimEnd().endsWith("-- '用 task_list 列出你能看到的任务'")).toBe(true)
    // 说明：推荐命令行临时参数或项目级配置，不写全局配置。
    expect(c.notes.join('\n')).toContain('.codex/config.toml')
    expect(c.notes.join('\n')).toContain('不要写进 `~/.codex/config.toml`')
  })

  test('Antigravity：工作区 .agents/mcp_config.json，env 用字面路径并含两个空串；说明逐个允许与 ACP', () => {
    const c = ok(input({ tool: 'agy' }))
    expect(c.blocks).toHaveLength(1)
    expect(c.blocks[0]?.title).toContain('.agents/mcp_config.json')
    expect(c.blocks[0]?.title).toContain('项目目录下')
    expect(JSON.parse(c.blocks[0]?.text ?? '')).toEqual({
      mcpServers: {
        raindown: {
          command: '/opt/bun/bin/bun',
          args: ['/opt/raindown/packages/cli/src/main.ts', 'mcp', '--role', 'helper'],
          env: {
            RAINDOWN_HOME: '/data/raindown home',
            RAINDOWN_HUB_TOKEN_FILE: '/data/raindown home/state/credentials/it\'s "q".token',
            RAINDOWN_LEASE_TOKEN_FILE: '',
            FLOW_LEASE_TOKEN_FILE: '',
          },
        },
      },
    })
    const notes = c.notes.join('\n')
    expect(notes).toContain(`只允许这 6 个工具：${SIX.join('、')}`)
    expect(notes).toContain('ACP')
    expect(notes).toContain('~/.gemini')
  })

  test('服务名：可以改；不合规时不生成配置，说明规则', () => {
    const c = ok(input({ service: 'rd_helper2' }))
    expect(JSON.parse(c.blocks[1]?.text ?? '').permissions.allow[0]).toBe(
      'mcp__rd_helper2__task_list',
    )
    for (const service of ['raindown-helper.v2', 'Raindown', '1abc', 'a'.repeat(17), '']) {
      expect(renderAgentConfig(input({ service }))).toMatchObject({
        ok: false,
        error: {
          kind: 'usage',
          code: 'invalid_arguments',
          message: '服务名只能用小写字母、数字和下划线，以字母开头，不超过 16 个字符',
        },
      })
    }
  })

  test('Claude 试用命令带 -p：真实工具里不带 -p 会先弹出信任文件夹（会记进 Claude Code 自己的配置），没信任时 .claude/settings.json 的放行不生效', () => {
    const c = ok(input())
    expect(
      c.blocks[2]?.text.startsWith('claude -p --mcp-config .mcp.json --strict-mcp-config'),
    ).toBe(true)
    expect(c.notes.some((n) => n.includes('`-p`') && n.includes('`--allowedTools`'))).toBe(true)
    expect(c.notes.some((n) => n.includes('信任这个文件夹'))).toBe(true)
    expect(c.notes.some((n) => n.includes('是否启用项目里的'))).toBe(false)
  })

  test('排成文字：每段是标题加代码块，最后是说明', () => {
    const text = agentConfigText(ok(input()))
    expect(text).toContain('项目根目录的 `.mcp.json`：\n\n```json\n{')
    expect(text).toContain('```sh\nclaude -p --mcp-config')
    expect(text.trimEnd().split('\n').at(-1)?.startsWith('- ')).toBe(true)
  })
})
