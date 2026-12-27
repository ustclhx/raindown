import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { dirname } from 'node:path'
import { initRaindownHome, kbGetOp, kbQueryOp, kbSearchOp } from '@raindown/core'
import { internalHeaderOf, tempHome, writeKbFile } from '../../core/test/helpers.ts'
import { commands } from '../src/commands/index.ts'
import { runCli } from '../src/run.ts'

describe('检索操作的 CLI 等价性', () => {
  let home: string
  let previousHome: string | undefined
  const context = () => ({ home, actor: 'user', via: 'cli' as const })
  beforeEach(async () => {
    home = tempHome('raindown-search-cli-')
    previousHome = process.env.RAINDOWN_HOME
    process.env.RAINDOWN_HOME = home
    const initialized = await initRaindownHome(home)
    if (!initialized.ok) throw new Error(initialized.error.message)
    writeKbFile(
      home,
      'internal/east.md',
      internalHeaderOf('project', { title: '干支日', summary: '东方站' }),
      '干支日 域名',
    )
  })
  afterEach(() => {
    if (previousHome === undefined) delete process.env.RAINDOWN_HOME
    else process.env.RAINDOWN_HOME = previousHome
    rmSync(dirname(home), { recursive: true, force: true })
  })

  test('search：末尾多词合并、默认值、选项和短查询的 data 与直接调用完全相同', async () => {
    for (const [args, input] of [
      [['干支日'], { query: '干支日' }],
      [['域名'], { query: '域名' }],
      [
        ['干支日', '域名', '--limit', '1', '--type', 'project', '--no-include-journal'],
        { query: '干支日 域名', limit: 1, type: 'project', includeJournal: false },
      ],
    ] as const) {
      const direct = await kbSearchOp.run(input, context())
      const cli = await runCli(['kb', 'search', ...args, '--json'], commands)
      expect(cli.exitCode).toBe(0)
      expect(direct.ok).toBe(true)
      expect(JSON.parse(cli.stdout).data).toEqual(direct.ok ? direct.data : undefined)
    }
  })

  test('get 与 query：CLI data 与直接调用完全相同', async () => {
    const get = await kbGetOp.run({ id: 'internal/east' }, context())
    const query = await kbQueryOp.run(
      { filters: ['type=project', 'workspace=ws/xuanxue-saas'] },
      context(),
    )
    const cliGet = await runCli(['kb', 'get', 'internal/east', '--json'], commands)
    const cliQuery = await runCli(
      ['kb', 'query', 'type=project', 'workspace=ws/xuanxue-saas', '--json'],
      commands,
    )
    expect(cliGet.exitCode).toBe(0)
    expect(cliQuery.exitCode).toBe(0)
    expect(get.ok).toBe(true)
    expect(query.ok).toBe(true)
    expect(JSON.parse(cliGet.stdout).data).toEqual(get.ok ? get.data : undefined)
    expect(JSON.parse(cliQuery.stdout).data).toEqual(query.ok ? query.data : undefined)
    // 本机 agent 经 MCP 读到的是公开视图：没有原始头部、文件路径和摘要值。
    const agentGet = await kbGetOp.run(
      { id: 'internal/east' },
      { home, actor: 'codex', via: 'mcp' as const },
    )
    const agentHasRaw = agentGet.ok && 'raw_header' in agentGet.data
    expect(agentGet.ok).toBe(true)
    expect(agentHasRaw).toBe(false)
  })

  test('不写词就列出目录；帮助里写明词可以不写', async () => {
    const r = await runCli(['kb', 'search'], commands)
    expect(r.exitCode).toBe(0)
    expect(r.stdout).toContain('internal/east 干支日')
    const json = await runCli(['kb', 'search', '--json'], commands)
    expect(JSON.parse(json.stdout).data.catalogue.omitted).toBe(0)
    const help = await runCli(['kb', 'search', '--help'], commands)
    expect(help.stdout).toContain('kb search [query]')
    const missing = await runCli(['kb', 'search', '火星基地'], commands)
    expect(missing.stdout).toContain('上面几条只是意思相近')
    expect(missing.stdout).toContain('就如实说没有找到')
  })

  test('缺失条目退出 1，非法过滤条件和输入退出 2', async () => {
    const missing = await runCli(['kb', 'get', 'missing', '--json'], commands)
    expect(missing.exitCode).toBe(1)
    expect(JSON.parse(missing.stdout).error.code).toBe('not_found')
    const invalid = await runCli(['kb', 'query', 'type', '--json'], commands)
    expect(invalid.exitCode).toBe(2)
    expect(JSON.parse(invalid.stdout).error.code).toBe('invalid_filter')
    for (const args of [
      ['干支日', '--limit', '0'],
      ['干支日', '--limit', 'bad'],
    ]) {
      expect((await runCli(['kb', 'search', ...args, '--json'], commands)).exitCode).toBe(2)
    }
  })
})
