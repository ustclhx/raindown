import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { raindownPaths } from '@raindown/core'
import { runHub } from '@raindown/hub'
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

/**
 * `raindown role config --network` 测试与它的故意失败夹具共用的准备和运行（add-bot-access 5.2）。
 * 命令输出里有凭据文件路径和整段命令：凡是送进断言的都先算成布尔值或计数；解析失败只抛固定文字。
 */

export interface NetworkEnv {
  home: string
  cred: string
  url: string
  stop: () => Promise<void>
}

/**
 * 角色 aa（automated）；起中枢并让命令行连上它；凭据文件放在带空格的目录里，内容是角色凭据。
 * `dirName` 用来让路径里带上调用方给的标记（故意失败的夹具用它证明路径不会漏进日志）。
 */
export async function setupNetworkEnv(dirName = 'rd demo'): Promise<NetworkEnv> {
  const home = await initTempHome('raindown-role-config-net-')
  writePrincipal(home, 'aa', { kind: 'automated', workspaces: ['ws/product-res'] })
  commitPrincipals(home)
  writeRegistry(home, [roleRecord(1, 'aa', 'automated')])
  process.env.RAINDOWN_HOME = home
  const started = await runHub({
    home,
    port: 0,
    logger: { info() {}, warn() {} },
    secrets: { watch: false },
  })
  if (!started.ok) throw new Error('测试中枢没有起来')
  const hub = started.data
  writeFileSync(raindownPaths(home).hubConfig, `port: ${hub.port}\n`)
  const tmp = mkdtempSync(join(tmpdir(), 'rd-cfg-'))
  mkdirSync(join(tmp, dirName))
  const cred = join(tmp, dirName, 'aa.token')
  writeFileSync(cred, `${roleSecret(1)}\n`, { mode: 0o600 })
  return {
    home,
    cred,
    url: `http://127.0.0.1:${hub.port}/v1/mcp`,
    stop: async () => {
      await hub.stop()
      rmSync(join(home, '..'), { recursive: true, force: true })
      rmSync(tmp, { recursive: true, force: true })
    },
  }
}

/** 解析命令输出；失败时只抛固定文字，不带输入。 */
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    throw new Error('命令输出不是 JSON')
  }
}

export interface ConfigRun {
  code: number
  humanCode: number
  /** 两次运行的四路输出拼在一起里有没有测试凭据（先于解析算好）。 */
  leaked: boolean
  // biome-ignore lint/suspicious/noExplicitAny: 测试里按已知结构取值，断言前都先算成布尔值
  doc: any
  /** 两次运行的四路输出拼在一起，只用于算布尔值。 */
  all: string
  human: string
  humanErr: string
}

/** 同一组参数各跑一次 `--json` 与人读输出。先拼四路输出确认没有测试凭据，再解析。 */
export async function runConfig(...argv: string[]): Promise<ConfigRun> {
  const json = await runCli([...argv, '--json'], commands)
  const human = await runCli(argv, commands)
  const all = `${json.stdout}${json.stderr}${human.stdout}${human.stderr}`
  const leaked = all.includes(roleSecret(1))
  // 先查凭据再解析：有凭据就直接以固定文字失败，不往下走到会打印输出的地方。
  if (leaked) throw new Error('命令输出里出现了测试凭据')
  return {
    code: json.exitCode,
    humanCode: human.exitCode,
    leaked,
    doc: parseJson(json.stdout || json.stderr),
    all,
    human: human.stdout,
    humanErr: human.stderr,
  }
}

export const quoted = (path: string) => `'${path.replaceAll("'", `'\\''`)}'`
