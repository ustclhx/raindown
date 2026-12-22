import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadPrincipal, type Result, raindownPaths } from '@raindown/core'
import { type RunningHub, runHub } from '@raindown/hub'
import { principalPath } from '../../hub/test/roles-fixtures.ts'
import { initTempHome } from '../../mcp/test/helpers.ts'
import { commands } from '../src/commands/index.ts'
import { runCli } from '../src/run.ts'
import { useIsolatedEnv } from './isolated-env.ts'

/**
 * `raindown role add|edit --automation-file / --automation-clear`（add-observations-and-triage 4.1；
 * role-identity"新字段写进角色文件"）：真实中枢、临时 RAINDOWN_HOME。
 */

useIsolatedEnv({ home: true })
let hub: RunningHub | undefined
const homes: string[] = []
afterEach(async () => {
  await hub?.stop()
  hub = undefined
  for (const h of homes.splice(0)) rmSync(join(h, '..'), { recursive: true, force: true })
})

function data<T>(r: Result<T>): T {
  if (!r.ok) throw new Error(JSON.stringify(r.error))
  return r.data
}
const cli = async (...argv: string[]) => {
  const r = await runCli([...argv, '--json'], commands)
  return { code: r.exitCode, doc: JSON.parse(r.stdout || r.stderr) }
}
const WS = 'ws/product-res'
const RULES = [
  {
    id: 'site-down',
    when: { on: 'data', source: 'demo-site' },
    if: { check: 'consecutive_failures', n: 3 },
    // biome-ignore lint/suspicious/noThenProperty: then 是规则里定死的字段名
    then: { open: 'triage', goal: '看一下 {source}' },
  },
]

async function setup() {
  const home = await initTempHome('raindown-role-auto-')
  homes.push(home)
  mkdirSync(join(raindownPaths(home).config, 'sources'), { recursive: true })
  writeFileSync(
    join(raindownPaths(home).config, 'sources', 'demo-site.yaml'),
    JSON.stringify({
      name: '官网',
      workspace: WS,
      origin: 'internal',
      probe: { url: 'https://example.com/health', every_minutes: 5 },
    }),
  )
  process.env.RAINDOWN_HOME = home
  hub = data(
    await runHub({ home, port: 0, logger: { info() {}, warn() {} }, secrets: { watch: false } }),
  )
  writeFileSync(raindownPaths(home).hubConfig, `port: ${hub.port}\n`)
  const rulesFile = join(home, '..', 'rules.yaml')
  writeFileSync(rulesFile, JSON.stringify(RULES))
  return { home, rulesFile }
}

const commits = (home: string) =>
  Bun.spawnSync(['git', '-C', raindownPaths(home).config, 'rev-list', '--count', 'HEAD'])
    .stdout.toString()
    .trim()

test('role add --automation-file：规则写进角色文件、读回逐项相同、多一个提交；role show 用三句话列出', async () => {
  const { home, rulesFile } = await setup()
  const before = Number(commits(home))
  const added = await cli(
    'role',
    'add',
    'triage-bot',
    '--name',
    '分诊',
    '--kind',
    'automated',
    '--workspace',
    WS,
    '--can',
    'data_query',
    '--automation-file',
    rulesFile,
  )
  expect(added.code).toBe(0)
  expect(Number(commits(home))).toBe(before + 1)
  const loaded = await loadPrincipal(home, 'triage-bot')
  if (!loaded.ok) throw new Error(loaded.error.code)
  expect([loaded.data.can, loaded.data.workspaces]).toEqual([['data_query'], [WS]])
  expect(loaded.data.automation as unknown).toEqual([{ ...RULES[0], per_day: 3 }])

  const shown = await runCli(['role', 'show', 'triage-bot'], commands)
  expect(shown.exitCode).toBe(0)
  expect(shown.stdout.includes('site-down')).toBe(true)
  expect(shown.stdout.includes('demo-site')).toBe(true)
  expect(shown.stdout.includes('同一件事没处理完不会重复开')).toBe(true)

  // 写成 automation: 下面一组也认；--automation-clear 清掉；两个一起用是用法错误。
  const wrapped = join(home, '..', 'wrapped.yaml')
  writeFileSync(wrapped, JSON.stringify({ automation: RULES }))
  expect((await cli('role', 'edit', 'triage-bot', '--automation-file', wrapped)).code).toBe(0)
  const both = await cli(
    'role',
    'edit',
    'triage-bot',
    '--automation-file',
    wrapped,
    '--automation-clear',
  )
  expect(both.code).toBe(2)
  const cleared = await cli('role', 'edit', 'triage-bot', '--automation-clear')
  expect(cleared.code).toBe(0)
  expect(readFileSync(principalPath(home, 'triage-bot'), 'utf8').includes('automation')).toBe(false)
}, 30_000)

test('规则文件不是一组规则：用法错误，不发请求、不改文件；写了规则的角色加"建任务"是 invalid_role', async () => {
  const { home, rulesFile } = await setup()
  const bad = join(home, '..', 'bad.yaml')
  writeFileSync(bad, JSON.stringify({ id: 'site-down' }))
  const r = await cli(
    'role',
    'add',
    'triage-bot',
    '--name',
    '分诊',
    '--kind',
    'automated',
    '--workspace',
    WS,
    '--automation-file',
    bad,
  )
  expect(r.code).toBe(2)
  expect(Bun.file(principalPath(home, 'triage-bot')).size).toBe(0)
  expect(
    (
      await cli(
        'role',
        'add',
        'triage-bot',
        '--name',
        '分诊',
        '--kind',
        'automated',
        '--workspace',
        WS,
        '--automation-file',
        rulesFile,
      )
    ).code,
  ).toBe(0)
  const text = readFileSync(principalPath(home, 'triage-bot'), 'utf8')
  const act = await cli('role', 'edit', 'triage-bot', '--can', 'task_create')
  expect([act.code, act.doc.error?.code]).toEqual([1, 'invalid_role'])
  expect(readFileSync(principalPath(home, 'triage-bot'), 'utf8')).toBe(text)
}, 30_000)
