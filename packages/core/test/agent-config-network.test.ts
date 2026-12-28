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
const TRY =
  '用 task_list（mine=true）找到指给你的练习任务，用 task_claim 领取它，再用 task_show 查看它，然后照任务说明里的四步做完。没有练习任务就告诉我。只用 Raindown 的工具；看不到这些工具就停下来告诉我，不要改用终端命令。'
const WORK =
  '调用 task_claim 取下一件，不传参数。取到任务，就照返回的说明在当前项目里做完，再用 raindown_report 交结果单；做不下去就用 raindown_report 报卡住，写明缺什么。取到对话，就用 raindown_report 回我。什么都没取到，或者看不到 Raindown 的工具，就停下来告诉我。'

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
const FIRST_400 =
  '有的工具第一次连接会先收到一条 400。如果它随后自己重新连上并列出了工具，这条 400 可以忽略。'
const envNote = (where: string) =>
  `凭据只在运行时从凭据文件读进环境变量 \`RAINDOWN_ROLE_TOKEN\`，不写进配置文件和命令参数。启动的工具和继承这个变量的子进程能读到它，同一个用户下的其他程序和诊断记录也可能看到。只在你信任的项目里使用，先确认${where}指向的是你自己的中枢。命令开头的 \`set +x\` 关掉外壳的命令追踪，不要再打开它。`
const QUOTED_CRED = `'/tmp/rd demo/it'\\''s "q".token'`

describe('网络方式的配置生成', () => {
  test('Claude Code：.mcp.json 是 http、地址以 /v1/mcp 结尾、请求头引用凭据变量；试用命令以固定写法开头、带 --strict-mcp-config', () => {
    const c = ok(input())
    expect(c.blocks).toHaveLength(4)
    const [mcp, settings, run, work] = c.blocks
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
        `    -- '${TRY}'`,
        ')',
      ].join('\n'),
    )
    expect(work?.text).toBe(
      run?.text
        .replace(`'${allowed}'`, `'${allowed},Read(./**),Edit(./**)'`)
        .replace(`-- '${TRY}'`, `-- '${WORK}'`),
    )
    // 本机方式的命令与环境变量都不出现：不起子进程、不带数据目录。
    const text = agentConfigText(c)
    for (const local of ['stdio', 'RAINDOWN_HUB_TOKEN_FILE', 'RAINDOWN_HOME', '--role']) {
      expect(text.includes(local)).toBe(false)
    }
    expect(c.notes.includes(FIRST_400)).toBe(true)
    expect(c.notes.includes(envNote(' `.mcp.json` '))).toBe(true)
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
        `    -- '${TRY}'`,
        ')',
      ].join('\n'),
    )
    expect(c.blocks.filter((b) => b.language === 'sh')[1]?.text).toBe(
      run
        .replace('codex exec ', 'codex exec --sandbox workspace-write ')
        .replace(`-- '${TRY}'`, `-- '${WORK}'`),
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
    expect(c.notes.join('\n')).toContain('暂存或提交可能失败')
    expect(c.notes.join('\n')).toContain('项目外的凭据文件')
    expect(c.notes.join('\n')).toContain('不要写进 `~/.codex/config.toml`')
    expect(c.notes.includes('请在已经是 Git 仓库的项目目录里运行。')).toBe(true)
    expect(c.notes.includes(FIRST_400)).toBe(true)
    expect(c.notes.includes(envNote('配置里的地址'))).toBe(true)
  })

  test('Antigravity：工作区文件只给请求头占位并写明不要提交；另给 ACP session/new 的 HTTP 服务对象；只有工作区文件的写法标网络方式未实测', () => {
    const c = ok(input({ tool: 'agy' }))
    expect(c.blocks).toHaveLength(2)
    const [file, acp] = c.blocks
    expect(file?.title).toContain('.agents/mcp_config.json')
    expect(file?.title).toContain('网络方式未实测')
    expect(JSON.parse(file?.text ?? '')).toEqual({
      mcpServers: {
        raindown: { serverUrl: URL_, headers: { Authorization: 'Bearer <在这里填凭据>' } },
      },
    })
    expect(acp?.title).toContain('session/new')
    // ACP 写法已用真实工具跑通试单，不再标未实测。
    expect(acp?.title).not.toContain('未实测')
    expect(c.notes.some((n) => n.includes('先登录 Antigravity'))).toBe(true)
    expect(JSON.parse(acp?.text ?? '')).toEqual({
      type: 'http',
      name: 'raindown',
      url: URL_,
      headers: [{ name: 'Authorization', value: 'Bearer <在这里填凭据>' }],
    })
    const notes = c.notes.join('\n')
    expect(notes).toContain('不要把这个文件提交')
    expect(notes).toContain('不推荐')
    expect(
      c.notes.includes(
        `默认情况下，还没配置过的工具在运行前会请求批准。请逐个确认，只允许下面这 6 个工具：${SIX.join('、')}。`,
      ),
    ).toBe(true)
    expect(notes.includes('逐个问')).toBe(false)
    expect(c.notes.includes(FIRST_400)).toBe(true)
  })

  test('通用说明：地址、只用 POST、Streamable HTTP 无会话只回 JSON、GET 405、三个请求头、不带 Origin、每次从凭据文件读、自检示例与"bot 不在这台电脑上时"的分步', () => {
    const c = ok(input({ tool: 'generic' }))
    const text = agentConfigText(c)
    for (const item of [
      URL_,
      'POST',
      'Streamable HTTP',
      '每次用 POST 发送一条消息，不建会话，不推送。需要答复时只回一段 JSON；通知发送成功只回 202，没有正文。带着有效的角色凭据用 GET 访问会得到 405。',
      '`HTTP 200`',
      '`HTTP 401`',
      '`Authorization: Bearer <凭据>`',
      '`Accept: application/json, text/event-stream`',
      '`Content-Type: application/json`',
      '不要带 `Origin`',
      'bot 在这台电脑上时，每次启动都从这个文件读，不要把内容复制到别处；bot 在别的电脑上时，按最后一段的步骤做。',
      'raindown role credential issue aa',
      '不要打开调试追踪',
      '启动的工具和继承这个变量的子进程能读到它，同一个用户下的其他程序和诊断记录也可能看到。',
      FIRST_400,
      '上面的自检只请求一次：收到 400，或者回应里看不到 result，请检查凭据文件和地址。',
    ]) {
      expect([item, text.includes(item)]).toEqual([item, true])
    }
    // 旧说法不再出现。
    for (const old of ['每次只回一段 JSON', '不是故障', '都能读到', '回 401 就说明网络是通的']) {
      expect([old, text.includes(old)]).toEqual([old, false])
    }
    // 自检逐字：先确认是普通文件且有非空白内容，再直接从文件构造请求头输入（不经 printf、凭据不进参数）；
    // curl 遇到 HTTP 错误非零退出并显示状态码；读不到时只返回 1，不用 exit（不关掉终端）。
    const check = c.blocks[0]?.text ?? ''
    expect(c.blocks).toHaveLength(1)
    expect(check).toBe(
      [
        `if test -f ${QUOTED_CRED} && LC_ALL=C grep -q '[^[:space:]]' ${QUOTED_CRED}; then`,
        `  sed 's/^/Authorization: Bearer /' ${QUOTED_CRED} | \\`,
        "  curl -sS --fail-with-body -w '\\nHTTP %{http_code}\\n' -H @- \\",
        "    -H 'Content-Type: application/json' \\",
        "    -H 'Accept: application/json, text/event-stream' \\",
        `    --data '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"raindown-check","version":"1"}}}' \\`,
        `    '${URL_}'`,
        'else',
        "  echo '凭据文件不是普通文件、不可读或没有内容' >&2",
        '  false',
        'fi',
      ].join('\n'),
    )
    // "bot 不在这台电脑上时"分步写。
    const steps = c.steps?.[0]
    expect(steps?.title).toBe('bot 不在这台电脑上时')
    expect(steps?.intro).toBe(
      '这个入口只在本机监听。要让别处的 bot 连进来，需要你自己先架一条只在私有网络里可达的加密转发，只让指定的设备访问，最好只转发 /v1/mcp 这一个路径并保持路径不变——把整个端口转出去，能连到它的人还能看到网页登录页和别的接口。bot 平台和替你解密请求的转发方都能接触到这份角色凭据，先确认它们可信。收到 401 只说明那头有服务在回应；把凭据发过去之前，先确认这个地址确实指向你自己的中枢。',
    )
    const joined = steps?.steps.join('\n') ?? ''
    for (const item of [
      '私有网络地址',
      '能连到',
      '带保密功能的密钥栏',
      '引用那个密钥变量',
      '拉一次工具清单',
      '撤销',
      '不要把凭据粘贴',
      '提示词、聊天或任务内容',
    ]) {
      expect(joined.includes(item)).toBe(true)
    }
    expect(text.includes(`bot 不在这台电脑上时：\n\n${steps?.intro}\n\n1. `)).toBe(true)
    // 不出现"中枢已经支持公网接入"的意思。
    expect(/公网接入|支持公网|发布到公网即可/.test(text)).toBe(false)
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
    expect(c.blocks[2]?.text.startsWith('[mcp_servers.rd_aa]\n')).toBe(true)
    const seven = ok(input({ tools: roleSessionToolNames(['task_create']) }))
    expect(JSON.parse(seven.blocks[1]?.text ?? '').permissions.allow).toHaveLength(7)
  })
})
