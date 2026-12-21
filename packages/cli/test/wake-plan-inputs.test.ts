import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { operations, raindownPaths } from '@raindown/core'
import { type LedgerStore, openLedger, type RunningHub, runHub } from '@raindown/hub'
import { initTempHome } from '../../mcp/test/helpers.ts'
import { commands } from '../src/commands/index.ts'
import { runCli } from '../src/run.ts'
import { useIsolatedEnv } from './isolated-env.ts'

useIsolatedEnv()

/**
 * 叫醒计划只能由中枢盖上（add-bot-access D8）：建任务、重试、换手三个操作的输入（命令行与 MCP 工具
 * 都由它生成）不认 `wake_plan`，命令行也没有这个选项。接口与网页的部分在 `hub/test/wake-plan-requests.test.ts`。
 */

const WS = 'ws/product-res'
const PLAN = { role: 'bot', pickup_minutes: 5 }

describe('操作输入', () => {
  const op = (name: string) => {
    const found = operations.find((o) => o.name === name)
    if (!found) throw new Error(`没有操作 ${name}`)
    return found
  }
  const valid: Record<string, Record<string, unknown>> = {
    task_create: { goal: '整理反馈', workspace: WS, assignee: 'bot' },
    task_retry: { id: 't-20261221-020000-abcdef' },
    task_handoff: { id: 't-20261221-020000-abcdef', mode: 'release', seen_claim: 'none' },
  }
  for (const [name, input] of Object.entries(valid)) {
    test(`${name}：带 wake_plan 不通过输入校验；去掉后通过`, () => {
      expect(op(name).input.safeParse(input).success).toBe(true)
      expect(op(name).input.safeParse({ ...input, wake_plan: PLAN }).success).toBe(false)
    })
  }
})

describe('命令行', () => {
  let home: string
  let hub: RunningHub | undefined
  let ledger: LedgerStore | undefined
  let savedHome: string | undefined

  beforeEach(async () => {
    home = await initTempHome('raindown-wake-plan-cli-')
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

  test('task new、task retry、task handoff 带 --wake-plan 都是用法错误、账本不变；正向对照照常建单', async () => {
    const plan = JSON.stringify(PLAN)
    const before = lastSeq()
    for (const argv of [
      ['task', 'new', '整理', '--workspace', WS, '--assignee', 'bot', '--wake-plan', plan],
      ['task', 'retry', 't-20261221-020000-abcdef', '--wake-plan', plan],
      [
        'task',
        'handoff',
        't-20261221-020000-abcdef',
        '--mode',
        'release',
        '--seen-claim',
        'none',
        '--wake-plan',
        plan,
      ],
    ]) {
      const out = await runCli([...argv, '--json'], commands)
      expect([argv[1], out.exitCode]).toEqual([argv[1], 2])
      expect(JSON.parse(out.stdout)).toMatchObject({ ok: false, error: { kind: 'usage' } })
    }
    expect(lastSeq()).toBe(before)

    const made = await runCli(
      ['task', 'new', '整理', '--workspace', WS, '--assignee', 'bot', '--json'],
      commands,
    )
    expect(made.exitCode).toBe(0)
    expect(lastSeq()).toBeGreaterThan(before)
    const created = (ledger as LedgerStore).latestEvent(undefined, 'task.created')
    expect(created !== null && 'wake_plan' in (created.payload as object)).toBe(false)
  }, 30_000)
})
