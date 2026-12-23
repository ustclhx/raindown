import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { raindownPaths } from '@raindown/core'
import { type LedgerStore, openLedger, type RunningHub, runHub } from '@raindown/hub'
import { FAIL_RATE, fixedOf, tallied } from '../../core/test/fixtures/outcome-events.ts'
import { internalHeaderOf, writeKbFile } from '../../core/test/helpers.ts'
import { seedOutcome } from '../../hub/test/outcome-seed.ts'
import { initTempHome } from '../../mcp/test/helpers.ts'
import { commands } from '../src/commands/index.ts'
import { runCli } from '../src/run.ts'
import { useIsolatedEnv } from './isolated-env.ts'

useIsolatedEnv()

/**
 * 命令行看成效（add-decision-outcomes 第 6 节；`decision-outcomes`"查看成效"、`knowledge-access`"本人命令行"）：
 * 真实中枢（临时数据目录、临时端口）、真实命令行入口。`kb get` 走本地读取，不连中枢。
 */

const DECISION = 'internal/decisions/faster-home'
const OUTCOME_HINT = '成效请用 `raindown outcome list` 或网页查看'

let home: string
let hub: RunningHub | undefined
let ledger: LedgerStore | undefined
let savedHome: string | undefined

beforeEach(async () => {
  home = await initTempHome('raindown-outcomes-cli-')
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

const seedMissed = () =>
  seedOutcome(ledger as LedgerStore, {
    fixed: fixedOf(),
    tallies: [tallied({ date: '2026-12-22', counted: 100, bad: 3 })],
    judged: { record: 'oc-0123456789ab', verdict: 'missed', judged_on: '2026-12-23' },
  })

describe('outcome list / show', () => {
  test('还没有成效：说明为什么空、下一步做什么', async () => {
    const help = await runCli(['outcome', '--help'], commands)
    expect(help.stdout).toContain('达标、未达标和证据不足')
    const out = await runCli(['outcome', 'list'], commands)
    expect(out.exitCode).toBe(0)
    expect(out.stdout).toContain('请给已批准的决策写上度量，下一次算日报时定下')
    expect(out.stdout).toContain('--state')
  })

  test('列出每份度量的状态与结论，show 给结论和逐天计数', async () => {
    seedMissed()
    const list = await runCli(['outcome', 'list'], commands)
    expect(list.exitCode).toBe(0)
    expect(list.stdout).toContain('oc-0123456789ab（ws/demo，未达标）')
    expect(list.stdout).toContain('未达标：坏的比例 3.0%（100 次里 3 次），目标不超过 2%')

    const show = await runCli(['outcome', 'show', 'oc-0123456789ab'], commands)
    expect(show.exitCode).toBe(0)
    expect(show.stdout).toContain('未达标：坏的比例 3.0%（100 次里 3 次），目标不超过 2%')
    expect(show.stdout).toContain('12 月 22 日：算数 100 次，坏 3 次，没测成 0 次')

    const json = await runCli(['outcome', 'show', 'oc-0123456789ab', '--json'], commands)
    expect(JSON.parse(json.stdout).data).toMatchObject({ verdict: 'missed', counted: 100, bad: 3 })
  })

  test('只看一种状态：判过的在 judged 里、不在 pending 里；筛不到时说明', async () => {
    seedMissed()
    const judged = await runCli(['outcome', 'list', '--state', 'judged'], commands)
    expect(judged.stdout).toContain('oc-0123456789ab')
    const pending = await runCli(['outcome', 'list', '--state', 'pending'], commands)
    expect(pending.exitCode).toBe(0)
    expect(pending.stdout).not.toContain('oc-0123456789ab')
    expect(pending.stdout).toContain('去掉筛选再看全部')
    expect(pending.stdout).not.toContain('还没有在测的度量')
  })

  test('不存在的编号退出 1，错误码 not_found', async () => {
    seedMissed()
    const out = await runCli(['outcome', 'show', 'oc-ffffffffffff', '--json'], commands)
    expect(out.exitCode).toBe(1)
    expect(JSON.parse(out.stdout).error.code).toBe('not_found')
    expect(JSON.parse(out.stdout).error.message).toContain('raindown outcome list')
  })
})

describe('kb get 读决策', () => {
  const measured = internalHeaderOf('decision', {
    title: '首页加缓存',
    workspace: 'ws/demo',
    decided_on: '2026-12-20',
    judge_on: '2026-12-23',
    measure: FAIL_RATE,
  })
  beforeEach(() => {
    writeKbFile(home, 'internal/decisions/faster-home.md', measured)
    writeKbFile(
      home,
      'internal/decisions/no-measure.md',
      internalHeaderOf('decision', { title: '没写度量', workspace: 'ws/demo' }),
    )
    writeKbFile(home, 'internal/cache-note.md', {
      type: 'note',
      title: '缓存笔记',
      summary: '笔记',
    })
  })

  test('带度量的决策：人读输出在文件内容下面多一句去哪看成效；--json 不加字段', async () => {
    // 账本里有这条决策的成效，本地读取也不带（不连中枢）。
    seedMissed()
    const human = await runCli(['kb', 'get', DECISION], commands)
    expect(human.exitCode).toBe(0)
    expect(human.stdout.trimEnd().endsWith(OUTCOME_HINT)).toBe(true)
    const json = await runCli(['kb', 'get', DECISION, '--json'], commands)
    const data = JSON.parse(json.stdout).data
    expect(data).not.toHaveProperty('outcomes')
    expect(json.stdout).not.toContain(OUTCOME_HINT)
    // 去掉那一句，剩下的就是原来的人读输出。
    expect(human.stdout).toBe(`${JSON.stringify(data, null, 2)}\n\n${OUTCOME_HINT}\n`)
  })

  test('没有度量的决策与别的条目：人读输出逐字节不变', async () => {
    for (const id of ['internal/decisions/no-measure', 'internal/cache-note']) {
      const human = await runCli(['kb', 'get', id], commands)
      const json = await runCli(['kb', 'get', id, '--json'], commands)
      expect(human.exitCode).toBe(0)
      expect(human.stdout).toBe(`${JSON.stringify(JSON.parse(json.stdout).data, null, 2)}\n`)
      expect(human.stdout).not.toContain('raindown outcome')
    }
  })
})

test('上万份成效经命令行管道交给下一个程序，成功时 JSON 必须完整', async () => {
  const outcomes = Array.from({ length: 10000 }, (_, i) => ({
    id: `oc-${i.toString(16).padStart(12, '0')}`,
    decision: 'internal/bridge',
    workspace: 'ws/demo',
    title: '路况',
    state: 'judged',
    measure: '失败比例不超过 2%',
    judge_on: '2026-11-10',
    first_day: '2026-11-09',
    last_day: '2026-11-09',
    verdict: 'met',
    judged_on: '2026-11-10',
    late: false,
    summary: '达标',
  }))
  const srv = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => Response.json({ ok: true, data: { outcomes } }),
  })
  try {
    await writeFile(raindownPaths(home).hubConfig, `port: ${srv.port}\n`)
    const child = Bun.spawn(
      [process.execPath, join(import.meta.dir, '../src/main.ts'), 'outcome', 'list', '--json'],
      { env: { ...process.env, RAINDOWN_HOME: home }, stdout: 'pipe', stderr: 'ignore' },
    )
    const [code, text] = await Promise.all([child.exited, new Response(child.stdout).text()])
    expect(code).toBe(0)
    expect(JSON.parse(text).data.outcomes).toHaveLength(outcomes.length)
  } finally {
    srv.stop(true)
  }
})
