import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  agentConfigText,
  type Result,
  raindownPaths,
  renderAgentConfig,
  roleSessionToolNames,
} from '@raindown/core'
import { type RunningHub, runHub } from '@raindown/hub'
import {
  commitPrincipals,
  roleRecord,
  roleSecret,
  writePrincipal,
  writeRegistry,
} from '../../hub/test/roles-fixtures.ts'
import { initTempHome } from '../../mcp/test/helpers.ts'
import { commands } from '../src/commands/index.ts'
import { runCli } from '../src/run.ts'
import { useIsolatedEnv } from './isolated-env.ts'

/** 配置里引用凭据变量的写法 `${RAINDOWN_ROLE_TOKEN}`（拼出来，免得被当成写错的模板字符串）。 */
const TOKEN_REF = ['$', '{RAINDOWN_ROLE_TOKEN}'].join('')
/**
 * `raindown role config <标识> --tool … --network --credential-file …`（add-bot-access 5.2；D16；
 * role-onboarding "生成 Claude Code 的网络配置""本机方式不变""通用说明写明 bot 在别处时怎么放凭据"）：
 * 真实中枢（随机端口）、临时 RAINDOWN_HOME。凭据文件里放真实格式的角色凭据，断言输出里没有它时只比较布尔值。
 */

useIsolatedEnv({ home: true })
let hub: RunningHub | undefined
const dirs: string[] = []
afterEach(async () => {
  await hub?.stop()
  hub = undefined
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function data<T>(r: Result<T>): T {
  if (!r.ok) throw new Error(JSON.stringify(r.error))
  return r.data
}

/** 角色 aa（automated）；起中枢并让命令行连上它；凭据文件放在带空格的目录里。 */
async function setup() {
  const home = await initTempHome('raindown-role-config-net-')
  dirs.push(join(home, '..'))
  writePrincipal(home, 'aa', { kind: 'automated', workspaces: ['ws/product-res'] })
  commitPrincipals(home)
  writeRegistry(home, [roleRecord(1, 'aa', 'automated')])
  process.env.RAINDOWN_HOME = home
  hub = data(
    await runHub({ home, port: 0, logger: { info() {}, warn() {} }, secrets: { watch: false } }),
  )
  writeFileSync(raindownPaths(home).hubConfig, `port: ${hub.port}\n`)
  const tmp = mkdtempSync(join(tmpdir(), 'rd-cfg-'))
  dirs.push(tmp)
  mkdirSync(join(tmp, 'rd demo'))
  const cred = join(tmp, 'rd demo', 'aa.token')
  writeFileSync(cred, `${roleSecret(1)}\n`, { mode: 0o600 })
  return { home, cred, url: `http://127.0.0.1:${hub.port}/v1/mcp` }
}

const run = async (...argv: string[]) => {
  const json = await runCli([...argv, '--json'], commands)
  const human = await runCli(argv, commands)
  return {
    code: json.exitCode,
    humanCode: human.exitCode,
    doc: JSON.parse(json.stdout || json.stderr),
    all: `${json.stdout}${json.stderr}${human.stdout}${human.stderr}`,
    human: human.stdout,
  }
}

const quoted = (path: string) => `'${path.replaceAll("'", `'\\''`)}'`

describe('raindown role config --network', () => {
  test('Claude Code：.mcp.json 是 http、地址是本机中枢的 /v1/mcp、请求头引用凭据变量；试用命令里凭据路径带引号；输出里没有凭据明文', async () => {
    const { cred, url } = await setup()
    const r = await run(
      'role',
      'config',
      'aa',
      '--tool',
      'claude',
      '--network',
      '--credential-file',
      cred,
    )
    expect([r.code, r.humanCode]).toEqual([0, 0])
    const mcp = JSON.parse(r.doc.data.blocks[0].text).mcpServers.raindown
    expect(mcp).toEqual({
      type: 'http',
      url,
      headers: { Authorization: `Bearer ${TOKEN_REF}` },
    })
    expect(mcp.url.endsWith('/v1/mcp')).toBe(true)
    const trial = r.doc.data.blocks[2].text as string
    expect(trial.split('\n').slice(0, 4)).toEqual([
      '(',
      '  set +x',
      '  set -eu',
      `  CRED=${quoted(cred)}`,
    ])
    expect(trial).toContain('--strict-mcp-config')
    expect(r.human).toBe(`${agentConfigText(r.doc.data)}\n`)
    expect(r.all.includes(roleSecret(1))).toBe(false)
  }, 30_000)

  test('四种工具都能生成，地址相同，输出里都没有凭据明文；相对路径按当前目录补全', async () => {
    const { cred, url } = await setup()
    for (const tool of ['claude', 'codex', 'agy', 'generic']) {
      const r = await run(
        'role',
        'config',
        'aa',
        '--tool',
        tool,
        '--network',
        '--credential-file',
        cred,
      )
      expect([tool, r.code, r.humanCode]).toEqual([tool, 0, 0])
      expect([tool, r.doc.data.tool, r.doc.data.role]).toEqual([tool, tool, 'aa'])
      expect([tool, r.all.includes(url)]).toEqual([tool, true])
      expect([tool, r.all.includes(roleSecret(1))]).toEqual([tool, false])
      expect([tool, r.doc.data.tools]).toEqual([tool, roleSessionToolNames([])])
    }
    const relative = await run(
      'role',
      'config',
      'aa',
      '--tool',
      'codex',
      '--network',
      '--credential-file=-a b.token',
    )
    expect(relative.code).toBe(0)
    expect(relative.doc.data.blocks[0].text).toContain(
      `CRED=${quoted(join(process.cwd(), '-a b.token'))}`,
    )
  }, 30_000)

  test('通用说明：地址、请求头、不要带 Origin、自检示例和"bot 不在这台电脑上时"一段都在', async () => {
    const { cred, url } = await setup()
    const r = await run(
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
    for (const item of [
      `地址：\`${url}\``,
      '不要带 `Origin`',
      `test -r ${quoted(cred)} && test -s ${quoted(cred)}`,
      'bot 不在这台电脑上时：',
      '撤销这份凭据后要签发新的',
    ]) {
      expect([item, r.human.includes(item)]).toEqual([item, true])
    }
  }, 30_000)

  test('本机方式不变：--tool generic 不带 --network 是用法错误（退出码 2）；不带 --network 的 Claude Code 仍是本机配置', async () => {
    const { home, cred } = await setup()
    const generic = await run(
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
    expect(generic.doc.error.message).toContain('--network')
    const local = await run('role', 'config', 'aa', '--tool', 'claude', '--credential-file', cred)
    expect(local.code).toBe(0)
    const expected = renderAgentConfig({
      tool: 'claude',
      role: 'aa',
      tools: roleSessionToolNames([]),
      home,
      credentialFile: cred,
      launch: {
        command: process.execPath,
        args: [JSON.parse(local.doc.data.blocks[0].text).mcpServers.raindown.args[0]],
      },
    })
    expect(expected.ok).toBe(true)
    if (expected.ok) {
      expect(local.doc.data).toEqual(expected.data)
      expect(local.human).toBe(`${agentConfigText(expected.data)}\n`)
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
    expect(JSON.parse(local.doc.data.blocks[0].text).mcpServers.raindown.type).toBe('stdio')
  }, 30_000)
})
