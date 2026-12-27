import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { raindownPaths } from '@raindown/core'
import { type LedgerStore, openLedger, type RunningHub, runHub } from '@raindown/hub'
import { initTempHome } from '../../mcp/test/helpers.ts'
import { commands } from '../src/commands/index.ts'
import { runCli } from '../src/run.ts'
import { useIsolatedEnv } from './isolated-env.ts'

useIsolatedEnv()

/**
 * 试单的命令（add-role-claims 第 6 节）：`raindown role trial start|show` 经真实中枢跑通；
 * 普通的 `raindown task new` 不接受试单标记。
 */

const WS = 'ws/product-app'

let home: string
let hub: RunningHub | undefined
let ledger: LedgerStore | undefined
let savedHome: string | undefined

beforeEach(async () => {
  home = await initTempHome('raindown-trial-cli-')
  const dir = join(raindownPaths(home).config, 'principals')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'bot.yaml'),
    `name: 自动评审\nkind: automated\nowner: user\nworkspaces: [${WS}]\ncan: []\n`,
  )
  savedHome = process.env.RAINDOWN_HOME
  process.env.RAINDOWN_HOME = home
  const started = await runHub({
    home,
    port: 0,
    logger: { info() {}, warn() {}, error() {} } as never,
  })
  if (!started.ok) throw new Error(started.error.message)
  hub = started.data
  await writeFile(raindownPaths(home).hubConfig, `port: ${hub.port}\n`)
  ledger = await openLedger(raindownPaths(home).ledgerDb)
})
afterEach(async () => {
  ledger?.close()
  ledger = undefined
  await hub?.stop()
  hub = undefined
  if (savedHome === undefined) delete process.env.RAINDOWN_HOME
  else process.env.RAINDOWN_HOME = savedHome
  rmSync(join(home, '..'), { recursive: true, force: true })
})

const lastSeq = () => (ledger as LedgerStore).latestEvent()?.seq ?? 0

describe('raindown role trial', () => {
  test('start 建好一对试单并给出提示词；show 列出四步与"试一试没覆盖"', async () => {
    const started = await runCli(['role', 'trial', 'start', 'bot', '--json'], commands)
    expect(started.exitCode).toBe(0)
    const data = JSON.parse(started.stdout).data
    expect(data.run_id).toMatch(/^tr-[0-9a-f]{12}$/)
    expect(data.prompt).toContain(data.main_task_id)
    const human = await runCli(['role', 'trial', 'start', 'bot'], commands)
    expect(human.exitCode).toBe(0)
    expect(human.stdout).toContain('把下面这段话原样复制给接入的工具')
    // 第二次跑把第一轮取代了。
    expect(human.stdout).toContain(data.main_task_id)
    const shown = await runCli(['role', 'trial', 'show', 'bot', data.run_id], commands)
    expect(shown.exitCode).toBe(0)
    expect(shown.stdout).toContain('已被新的一轮或删除角色取代')
    expect(shown.stdout).toContain('1. 领取：没通过')
    expect(shown.stdout).toContain('看不到别的项目：试一试没覆盖')
    const json = await runCli(['role', 'trial', 'show', 'bot', data.run_id, '--json'], commands)
    expect(JSON.parse(json.stdout).data).toMatchObject({
      run_id: data.run_id,
      status: 'cancelled',
      finished: { reason: 'superseded', passed: false },
    })
  }, 30_000)

  test('task new 带试单标记：用法错误，不建任务', async () => {
    const before = lastSeq()
    const out = await runCli(
      ['task', 'new', '整理', '--workspace', WS, '--trial', 'main', '--json'],
      commands,
    )
    expect(out.exitCode).toBe(2)
    expect(JSON.parse(out.stdout)).toMatchObject({ ok: false, error: { kind: 'usage' } })
    expect(lastSeq()).toBe(before)
  }, 30_000)
})
