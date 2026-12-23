import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { raindownPaths } from '@raindown/core'
import { FAIL_RATE, fixedOf, tallied } from '../../core/test/fixtures/outcome-events.ts'
import { internalHeaderOf, writeKbFile } from '../../core/test/helpers.ts'
import { openLedger, runHub } from '../../hub/src/index.ts'
import { seedOutcome } from '../../hub/test/outcome-seed.ts'
import {
  cleanRoots,
  roleHome,
  roleRecord,
  roleSecret,
  writePrincipal,
  writeRegistry,
} from '../../hub/test/roles-fixtures.ts'
import { counterHome, roleSession, SIX, startCounter, type Track } from './role-session-fixtures.ts'

/**
 * 另一个工具上的角色会话读决策（add-decision-outcomes 第 6 节 6.4；`knowledge-access`"换了工具的会话读决策"）：
 * 真实中枢与真实角色会话子进程（`raindown mcp --role`），成效在启动前写进账本。
 * 角色的工具仍是原来的六个，没有成效相关的工具。
 */

const roots: string[] = []
const closers: (() => Promise<unknown> | unknown)[] = []
const track: Track = { roots, closers }
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close()
  cleanRoots(roots)
})

test('角色会话 kb_get 读决策：带成效与那一句人话；六个工具不变；本机知识库没被读', async () => {
  const hubHome = await roleHome(roots, 'raindown-outcomes-role-hub-')
  writePrincipal(hubHome, 'helper', { name: '写作助手' })
  writeRegistry(hubHome, [roleRecord(1, 'helper', 'human')])
  writeKbFile(
    hubHome,
    'internal/decisions/faster-home.md',
    internalHeaderOf('decision', {
      title: '首页加缓存',
      workspace: 'ws/demo',
      decided_on: '2026-12-20',
      judge_on: '2026-12-23',
      measure: FAIL_RATE,
    }),
  )
  const seeded = await openLedger(raindownPaths(hubHome).ledgerDb)
  seedOutcome(seeded, {
    fixed: fixedOf(),
    tallies: [tallied({ date: '2026-12-22', counted: 100, bad: 3 })],
    judged: { record: 'oc-0123456789ab', verdict: 'missed', judged_on: '2026-12-23' },
  })
  seeded.close()

  const started = await runHub({
    home: hubHome,
    port: 0,
    logger: { info() {}, warn() {} },
    secrets: { watch: false },
    inbox: { watch: false, channels: [] },
  })
  if (!started.ok) throw new Error(started.error.message)
  const hub = started.data
  closers.push(() => hub.stop())
  const userToken = (await Bun.file(raindownPaths(hubHome).hubToken).text()).trim()
  const counter = startCounter(track, () => hub.url)
  const home = await counterHome(track, counter.port, userToken, { brain: true })
  const credDir = mkdtempSync(join(tmpdir(), 'raindown-outcomes-cred-'))
  roots.push(credDir)
  const cred = join(credDir, 'cred.token')
  writeFileSync(cred, `${roleSecret(1)}\n`, { mode: 0o600 })
  const s = await roleSession(track, home, {
    role: 'helper',
    stub: true,
    env: { RAINDOWN_HUB_TOKEN_FILE: cred },
  })

  const got = await s.call('kb_get', { id: 'internal/decisions/faster-home' })
  expect(got.isError).toBe(false)
  expect(got.doc.data.outcomes).toEqual([
    {
      id: 'oc-0123456789ab',
      state: 'judged',
      verdict: 'missed',
      judge_on: '2026-12-23',
      late: false,
      sentence: '未达标：坏的比例 3.0%（100 次里 3 次），目标不超过 2%。',
    },
  ])
  expect(got.text).not.toContain('"commit"')
  expect(s.localKbCalls()).toBe('')
  // 工具仍是原来的六个，没有成效相关的工具。
  const names = (await s.tools()).map((t) => t.name)
  expect(names).toEqual(SIX)
  expect(names.some((n) => n.startsWith('outcome'))).toBe(false)
  rmSync(credDir, { recursive: true, force: true })
}, 30_000)
