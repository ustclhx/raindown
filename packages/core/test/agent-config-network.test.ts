import { describe, expect, test } from 'bun:test'
import {
  type AgentConfig,
  agentConfigText,
  type NetworkAgentConfigInput,
  ROLE_SESSION_TOOLS,
  renderAgentConfig,
  roleSessionToolNames,
} from '../src/index.ts'

/** 配置里引用凭据变量的写法 `${RAINDOWN_ROLE_TOKEN}`（拼出来，免得被当成写错的模板字符串）。 */
const TOKEN_REF = ['$', '{RAINDOWN_ROLE_TOKEN}'].join('')
/**
 * 网络方式的配置生成（add-bot-access 5.1；D16；role-onboarding "生成网络方式的配置""通用说明"）。
 * 纯函数：逐项断言四种输出的结构；试用命令真的在 zsh、bash 里跑由 `agent-config-shell.test.ts` 验。
 */

const URL_ = 'http://127.0.0.1:47100/v1/mcp'
const CRED = '/tmp/rd demo/it\'s "q".token'
const SIX = [...ROLE_SESSION_TOOLS]

const input = (over: Partial<NetworkAgentConfigInput> = {}): NetworkAgentConfigInput => ({
  connect: 'network',
  tool: 'claude',
  role: 'aa',
  tools: roleSessionToolNames([]),
  url: URL_,
  credentialFile: CRED,
  ...over,
})

const ok = (i: NetworkAgentConfigInput): AgentConfig => {
  const r = renderAgentConfig(i)
  if (!r.ok) throw new Error(r.error.message)
  return r.data
}

/** 读凭据的固定写法（D16）逐字：子 shell 第一条关追踪，读进变量、确认非空后单独 export。 */
const fixedHead = (quotedCred: string) => [
  '(',
  '  set +x',
  '  set -eu',
  `  CRED=${quotedCred}`,
  `  test -r "$CRED" && test -s "$CRED" || { echo '凭据文件不可读或为空' >&2; exit 1; }`,
  '  RAINDOWN_ROLE_TOKEN="$(cat "$CRED")"',
  '  test -n "$RAINDOWN_ROLE_TOKEN" || exit 1',
  '  export RAINDOWN_ROLE_TOKEN',
]
const QUOTED_CRED = `'/tmp/rd demo/it'\\''s "q".token'`

describe('网络方式的配置生成', () => {
  test('Claude Code：.mcp.json 是 http、地址以 /v1/mcp 结尾、请求头引用凭据变量；试用命令以固定写法开头、带 --strict-mcp-config', () => {
    const c = ok(input())
    expect(c.blocks).toHaveLength(3)
    const [mcp, settings, run] = c.blocks
    expect(JSON.parse(mcp?.text ?? '')).toEqual({
      mcpServers: {
        raindown: {
          type: 'http',
          url: URL_,
          headers: { Authorization: `Bearer ${TOKEN_REF}` },
        },
      },
    })
    expect(JSON.parse(mcp?.text ?? '').mcpServers.raindown.url.endsWith('/v1/mcp')).toBe(true)
    expect(JSON.parse(settings?.text ?? '').permissions.allow).toEqual(
      SIX.map((t) => `mcp__raindown__${t}`),
    )
    const allowed = SIX.map((t) => `mcp__raindown__${t}`).join(',')
    expect(run?.language).toBe('sh')
    expect(run?.text).toBe(
      [
        ...fixedHead(QUOTED_CRED),
        '  claude -p --mcp-config .mcp.json --strict-mcp-config \\',
        `    --allowedTools '${allowed}' \\`,
        "    -- '用 task_list 列出你能看到的任务'",
        ')',
      ].join('\n'),
    )
    // 本机方式的命令与环境变量都不出现：不起子进程、不带数据目录。
    const text = agentConfigText(c)
    for (const local of ['stdio', 'RAINDOWN_HUB_TOKEN_FILE', 'RAINDOWN_HOME', '--role']) {
      expect(text.includes(local)).toBe(false)
    }
    expect(c.notes.some((n) => n.includes('400') && n.includes('不是故障'))).toBe(true)
  })

  test('Codex：命令行临时参数与项目片段都只有 url 与 bearer_token_env_var，每个工具一行 approval_mode；试用命令带 --ephemeral --ignore-user-config', () => {
    const c = ok(input({ tool: 'codex' }))
    const run = c.blocks.find((b) => b.language === 'sh')?.text ?? ''
    expect(run).toBe(
      [
        ...fixedHead(QUOTED_CRED),
        '  codex exec --ephemeral --ignore-user-config \\',
        `    -c 'mcp_servers.raindown.url="${URL_}"' \\`,
        `    -c 'mcp_servers.raindown.bearer_token_env_var="RAINDOWN_ROLE_TOKEN"' \\`,
        ...SIX.map((t) => `    -c 'mcp_servers.raindown.tools.${t}.approval_mode="approve"' \\`),
        "    -- '用 task_list 列出你能看到的任务'",
        ')',
      ].join('\n'),
    )
    const toml = c.blocks.find((b) => b.language === 'toml')?.text ?? ''
    expect(toml.split('\n')).toEqual([
      '[mcp_servers.raindown]',
      `url = "${URL_}"`,
      'bearer_token_env_var = "RAINDOWN_ROLE_TOKEN"',
      ...SIX.map((t) => `tools.${t}.approval_mode = "approve"`),
    ])
    const text = agentConfigText(c)
    expect(text.includes('default_tools_approval_mode = ')).toBe(false)
    expect(text.includes('command = ')).toBe(false)
    expect(c.notes.join('\n')).toContain('不要写进 `~/.codex/config.toml`')
  })

  test('Antigravity：工作区文件只给请求头占位并写明不要提交；另给 ACP session/new 的 HTTP 服务对象，标网络方式未实测', () => {
    const c = ok(input({ tool: 'agy' }))
    expect(c.blocks).toHaveLength(2)
    const [file, acp] = c.blocks
    expect(file?.title).toContain('.agents/mcp_config.json')
    expect(JSON.parse(file?.text ?? '')).toEqual({
      mcpServers: {
        raindown: { serverUrl: URL_, headers: { Authorization: 'Bearer <在这里填凭据>' } },
      },
    })
    expect(acp?.title).toContain('session/new')
    expect(acp?.title).toContain('网络方式未实测')
    expect(JSON.parse(acp?.text ?? '')).toEqual({
      type: 'http',
      name: 'raindown',
      url: URL_,
      headers: [{ name: 'Authorization', value: 'Bearer <在这里填凭据>' }],
    })
    const notes = c.notes.join('\n')
    expect(notes).toContain('不要把这个文件提交')
    expect(notes).toContain('不推荐')
  })

  test('通用说明：地址、只用 POST、Streamable HTTP 无会话只回 JSON、GET 405、三个请求头、不带 Origin、每次从凭据文件读、自检示例与"bot 不在这台电脑上时"的分步', () => {
    const c = ok(input({ tool: 'generic' }))
    const text = agentConfigText(c)
    for (const item of [
      URL_,
      'POST',
      'Streamable HTTP',
      '不建会话',
      '只回一段 JSON',
      '405',
      '`Authorization: Bearer <凭据>`',
      '`Accept: application/json, text/event-stream`',
      '`Content-Type: application/json`',
      '不要带 `Origin`',
      '每次启动 bot 时从这个文件读',
      'raindown role credential issue aa',
      '不要打开调试追踪',
      '子进程',
      '不是故障',
    ]) {
      expect(text.includes(item)).toBe(true)
    }
    // 自检：先确认可读、非空，再直接从文件构造请求头输入（不经 printf、凭据不进参数）。
    const check = c.blocks[0]?.text ?? ''
    expect(c.blocks).toHaveLength(1)
    expect(check.startsWith(`test -r ${QUOTED_CRED} && test -s ${QUOTED_CRED} && \\\n`)).toBe(true)
    expect(check).toContain(`sed 's/^/Authorization: Bearer /' ${QUOTED_CRED} | \\`)
    expect(check).toContain('curl -sS -H @- \\')
    expect(check).toContain('"method":"initialize"')
    expect(check.includes('printf')).toBe(false)
    expect(check.trimEnd().endsWith(`'${URL_}'`)).toBe(true)
    // "bot 不在这台电脑上时"分步写。
    const steps = c.steps?.[0]
    expect(steps?.title).toBe('bot 不在这台电脑上时')
    const joined = steps?.steps.join('\n') ?? ''
    for (const item of [
      '私有网络地址',
      '能连到',
      '保管密钥',
      '引用那个密钥变量',
      '拉一次工具清单',
      '撤销',
      '不要把凭据粘贴',
      '提示词、聊天或任务内容',
    ]) {
      expect(joined.includes(item)).toBe(true)
    }
    expect(text).toContain('bot 不在这台电脑上时：\n\n1. ')
  })

  test('凭据只以路径出现：输入里没有凭据值，四种输出都只引用文件路径或变量名', () => {
    for (const tool of ['claude', 'codex', 'agy', 'generic'] as const) {
      const text = agentConfigText(ok(input({ tool })))
      // 每种输出都指向凭据从哪来（路径或变量），而不是凭据本身。
      const refersToSource = text.includes(QUOTED_CRED) || text.includes(TOKEN_REF)
      expect(refersToSource).toBe(true)
    }
  })

  test('凭据文件路径以连字符开头或为空：用法错误（固定写法里的 cat 会把它当成选项）', () => {
    for (const credentialFile of ['-x.token', '']) {
      const r = renderAgentConfig(input({ credentialFile }))
      expect(r.ok).toBe(false)
      if (!r.ok) expect([r.error.kind, r.error.code]).toEqual(['usage', 'invalid_arguments'])
    }
    // 中间一段以连字符开头的绝对路径照常生成。
    expect(renderAgentConfig(input({ credentialFile: '/tmp/-a b/-c.token' })).ok).toBe(true)
  })

  test('服务名与工具清单的校验与本机方式相同', () => {
    expect(renderAgentConfig(input({ service: 'Bad-Name' }))).toMatchObject({
      ok: false,
      error: { kind: 'usage', code: 'invalid_arguments' },
    })
    const c = ok(input({ tool: 'codex', service: 'rd_aa' }))
    expect(c.blocks[1]?.text.startsWith('[mcp_servers.rd_aa]\n')).toBe(true)
    const seven = ok(input({ tools: roleSessionToolNames(['task_create']) }))
    expect(JSON.parse(seven.blocks[1]?.text ?? '').permissions.allow).toHaveLength(7)
  })
})
