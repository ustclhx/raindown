import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { agentConfigText, renderAgentConfig, roleSessionToolNames } from '@raindown/core'
import { useIsolatedEnv } from './isolated-env.ts'
import {
  type NetworkEnv,
  parseJson,
  quoted,
  runConfig,
  setupNetworkEnv,
} from './role-config-network-helpers.ts'

/** 配置里引用凭据变量的写法 `${RAINDOWN_ROLE_TOKEN}`（拼出来，免得被当成写错的模板字符串）。 */
const TOKEN_REF = ['$', '{RAINDOWN_ROLE_TOKEN}'].join('')
/**
 * `raindown role config <标识> --tool … --network --credential-file …`（add-bot-access 5.2；D16；
 * role-onboarding "生成 Claude Code 的网络配置""本机方式不变""通用说明写明 bot 在别处时怎么放凭据"）：
 * 真实中枢（随机端口）、临时 RAINDOWN_HOME，凭据文件里放真实格式的角色凭据。
 * 输出里有凭据路径和整段命令：`runConfig` 先确认四路输出里没有凭据再解析，之后的比较也都先算成布尔值，
 * 失败时日志里只有布尔值和工具名。
 */

useIsolatedEnv({ home: true })
const envs: NetworkEnv[] = []
afterEach(async () => {
  for (const e of envs.splice(0)) await e.stop()
})
const setup = async () => {
  const e = await setupNetworkEnv()
  envs.push(e)
  return e
}

describe('raindown role config --network', () => {
  test('Claude Code：.mcp.json 是 http、地址是本机中枢的 /v1/mcp、请求头引用凭据变量；试用命令里凭据路径带引号；输出里没有凭据明文', async () => {
    const { cred, url } = await setup()
    const r = await runConfig(
      'role',
      'config',
      'aa',
      '--tool',
      'claude',
      '--network',
      '--credential-file',
      cred,
    )
    expect([r.code, r.humanCode, r.leaked]).toEqual([0, 0, false])
    const mcp = (parseJson(r.doc.data.blocks[0].text) as { mcpServers: { raindown: unknown } })
      .mcpServers.raindown
    expect(
      isDeepStrictEqual(mcp, {
        type: 'http',
        url,
        headers: { Authorization: `Bearer ${TOKEN_REF}` },
      }),
    ).toBe(true)
    expect(url.endsWith('/v1/mcp')).toBe(true)
    const trial = r.doc.data.blocks[2].text as string
    const head = isDeepStrictEqual(trial.split('\n').slice(0, 4), [
      '(',
      '  set +x',
      '  set -eu',
      `  CRED=${quoted(cred)}`,
    ])
    expect([head, trial.includes('--strict-mcp-config')]).toEqual([true, true])
    expect(r.human === `${agentConfigText(r.doc.data)}\n`).toBe(true)
    expect(r.humanErr.length === 0).toBe(true)
  }, 30_000)

  test('四种工具都能生成，地址相同，输出里都没有凭据明文；相对路径按当前目录补全', async () => {
    const { cred, url } = await setup()
    for (const tool of ['claude', 'codex', 'agy', 'generic']) {
      const r = await runConfig(
        'role',
        'config',
        'aa',
        '--tool',
        tool,
        '--network',
        '--credential-file',
        cred,
      )
      const fine =
        r.code === 0 &&
        r.humanCode === 0 &&
        !r.leaked &&
        r.doc.data.tool === tool &&
        r.doc.data.role === 'aa' &&
        r.all.includes(url) &&
        isDeepStrictEqual(r.doc.data.tools, roleSessionToolNames([]))
      expect([tool, fine]).toEqual([tool, true])
    }
    const relative = await runConfig(
      'role',
      'config',
      'aa',
      '--tool',
      'codex',
      '--network',
      '--credential-file=-a b.token',
    )
    expect(relative.code).toBe(0)
    expect(
      (relative.doc.data.blocks[0].text as string).includes(
        `CRED=${quoted(join(process.cwd(), '-a b.token'))}`,
      ),
    ).toBe(true)
  }, 30_000)

  test('通用说明：地址、请求头、不要带 Origin、自检示例和"bot 不在这台电脑上时"一段都在', async () => {
    const { cred, url } = await setup()
    const r = await runConfig(
      'role',
      'config',
      'aa',
      '--tool',
      'generic',
      '--network',
      '--credential-file',
      cred,
    )
    expect(r.code).toBe(0)
    for (const [index, item] of [
      `地址：\`${url}\``,
      '不要带 `Origin`',
      `if test -f ${quoted(cred)} && LC_ALL=C grep -q '[^[:space:]]' ${quoted(cred)}; then`,
      "curl -sS --fail-with-body -w '\\nHTTP %{http_code}\\n' -H @- \\",
      'bot 不在这台电脑上时：',
      '撤销这份凭据后要签发新的',
    ].entries()) {
      // 期望片段里有凭据文件的路径：只把第几项和是否出现送进断言。
      expect([index, r.human.includes(item)]).toEqual([index, true])
    }
  }, 30_000)

  test('本机方式不变：--tool generic 不带 --network 是用法错误（退出码 2）；不带 --network 的 Claude Code 仍是本机配置', async () => {
    const { home, cred } = await setup()
    const generic = await runConfig(
      'role',
      'config',
      'aa',
      '--tool',
      'generic',
      '--credential-file',
      cred,
    )
    expect([generic.code, generic.humanCode, generic.doc.error?.code]).toEqual([
      2,
      2,
      'invalid_arguments',
    ])
    expect((generic.doc.error.message as string).includes('--network')).toBe(true)
    const local = await runConfig(
      'role',
      'config',
      'aa',
      '--tool',
      'claude',
      '--credential-file',
      cred,
    )
    expect(local.code).toBe(0)
    const mcp = parseJson(local.doc.data.blocks[0].text) as {
      mcpServers: { raindown: { type: string; args: string[] } }
    }
    const expected = renderAgentConfig({
      tool: 'claude',
      role: 'aa',
      tools: roleSessionToolNames([]),
      home,
      credentialFile: cred,
      launch: { command: process.execPath, args: [mcp.mcpServers.raindown.args[0] ?? ''] },
    })
    expect(expected.ok).toBe(true)
    if (expected.ok) {
      const same =
        isDeepStrictEqual(local.doc.data, expected.data) &&
        local.human === `${agentConfigText(expected.data)}\n`
      expect(same).toBe(true)
      // 本机方式的输出不带网络方式才有的分步说明字段。
      expect(Object.keys(local.doc.data).sort()).toEqual([
        'blocks',
        'notes',
        'role',
        'service',
        'tool',
        'tools',
      ])
    }
    expect(mcp.mcpServers.raindown.type === 'stdio').toBe(true)
  }, 30_000)

  test('解析失败只抛固定文字，不带输入', () => {
    const marker = `probe${randomBytes(8).toString('hex')}`
    let message = ''
    try {
      parseJson(`not json ${marker}`)
    } catch (err) {
      message = (err as Error).message
    }
    expect([message === '命令输出不是 JSON', message.includes(marker)]).toEqual([true, false])
  })

  test('故意失败的子进程夹具：路径里带运行时标记，比较失败，四路输出和异常栈里都没有标记', () => {
    const marker = `probe${randomBytes(8).toString('hex')}`
    const fixture = join(import.meta.dir, 'fixtures', 'role-config-leak-probe.ts')
    const r = spawnSync(process.execPath, [fixture], {
      env: { ...process.env, RAINDOWN_LEAK_PROBE_MARKER: marker },
      encoding: 'utf8',
      timeout: 60_000,
    })
    const out = `${r.stdout ?? ''}${r.stderr ?? ''}`
    // 夹具确实走到了比较并失败（输出里有断言失败的字样），且全部输出里没有标记。
    expect([r.status !== 0, out.includes('Expected'), out.includes(marker)]).toEqual([
      true,
      true,
      false,
    ])
  }, 60_000)
})
