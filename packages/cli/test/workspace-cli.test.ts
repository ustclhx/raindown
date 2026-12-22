import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { initTempHome, internalHeaderOf, writeKbFile } from '../../core/test/helpers.ts'
import { commands } from '../src/commands/index.ts'
import { runCli } from '../src/run.ts'

setDefaultTimeout(20_000)

describe('workspace 自动生成的 CLI', () => {
  let home: string
  let previous: string | undefined
  beforeEach(async () => {
    home = await initTempHome('raindown-proposals-cli-')
    previous = process.env.RAINDOWN_HOME
    process.env.RAINDOWN_HOME = home
  })
  afterEach(() => {
    if (previous === undefined) delete process.env.RAINDOWN_HOME
    else process.env.RAINDOWN_HOME = previous
    rmSync(join(home, '..'), { recursive: true, force: true })
  })

  test('ws resources 与 transfer 的 JSON 契约；改归属只给本人，AI 调用退出码为 1 且不改文件', async () => {
    writeKbFile(
      home,
      'internal/domains/ganjiday-com.md',
      internalHeaderOf('resource', { title: 'ganjiday.com', summary: '测试域名' }),
    )
    const resources = await runCli(
      ['ws', 'resources', 'xuanxue-saas', '--type', 'domain', '--json'],
      commands,
    )
    expect(resources.exitCode).toBe(0)
    expect(JSON.parse(resources.stdout).data.resources[0]).toMatchObject({
      id: 'internal/domains/ganjiday-com',
      type: 'domain',
      title: 'ganjiday.com',
    })
    const file = join(home, 'brain/internal/domains/ganjiday-com.md')
    const before = readFileSync(file, 'utf8')
    const denied = await runCli(
      [
        'resource',
        'transfer',
        'internal/domains/ganjiday-com',
        'product-res',
        '--actor',
        'codex',
        '--json',
      ],
      commands,
    )
    expect(denied.exitCode).toBe(1)
    expect(JSON.parse(denied.stdout).error.code).toBe('user_only')
    expect(readFileSync(file, 'utf8')).toBe(before)
    const transferred = await runCli(
      ['resource', 'transfer', 'internal/domains/ganjiday-com', 'product-res', '--json'],
      commands,
    )
    expect(transferred.exitCode).toBe(0)
    expect(JSON.parse(transferred.stdout).data).toMatchObject({
      previous_workspace: 'ws/xuanxue-saas',
      workspace: 'ws/product-res',
    })
  })

  test('ws list 与 brief --budget 的输出；human 直接打印 Markdown', async () => {
    const listed = await runCli(['ws', 'list', '--json'], commands)
    expect(JSON.parse(listed.stdout).data.workspaces).toHaveLength(3)
    const brief = await runCli(
      ['ws', 'brief', 'xuanxue-saas', '--budget', '64', '--json'],
      commands,
    )
    expect(brief.exitCode).toBe(0)
    const result = JSON.parse(brief.stdout).data
    expect(result.workspace).toBe('ws/xuanxue-saas')
    expect(result.text.length).toBeLessThanOrEqual(64)
    const human = await runCli(['ws', 'brief', 'xuanxue-saas', '--budget', '64'], commands)
    expect(human.stdout.trim()).toBe(result.text.trim())
  })
})
