/**
 * 故意失败的夹具（add-bot-access 1A，由 actor-tokens.test.ts 在子进程里运行）：用运行时拼出的凭据
 * 真实走一遍"登记表里有远程令牌"的拒绝启动，再按令牌测试的写法（先算布尔值再断言）故意写错期望。
 * 父进程断言它确实失败，且两路输出里没有标记、明文和摘要。不是测试文件，不会被 bun test 收集。
 */
import { expect } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initRaindownHome } from '@raindown/core'
import { BOUND_TOKEN_PREFIX, hubTokensPath, runHub, sha256Hex } from '../../src/index.ts'
import { writeRegistry } from '../roles-fixtures.ts'

const marker = process.env.RAINDOWN_LEAK_PROBE_MARKER ?? ''
if (marker === '') throw new Error('缺少标记')
const secret = `${BOUND_TOKEN_PREFIX}${marker}${'x'.repeat(43 - marker.length)}`
const root = mkdtempSync(join(tmpdir(), 'raindown-leak-probe-'))
try {
  const home = join(root, 'home')
  const init = await initRaindownHome(home)
  if (!init.ok) throw new Error(init.error.code)
  writeRegistry(home, [
    {
      id: 'tok_00000000aaaa',
      actor: 'grok',
      sha256: sha256Hex(secret),
      issued_at: '2026-10-24T00:00:00.000Z',
      note: marker,
      last_used_at: null,
      revoked_at: null,
      remote: true,
    },
  ])
  const r = await runHub({ home, port: 0, logger: { info() {}, warn() {} } })
  const text = readFileSync(hubTokensPath(home), 'utf8')
  // 故意写错：登记表里确实有摘要和备注、拒绝启动确实失败，这几处断言都会失败。
  expect([r.ok, text.includes(sha256Hex(secret)), text.includes(marker)]).toEqual([
    true,
    false,
    false,
  ])
} finally {
  rmSync(root, { recursive: true, force: true })
}
