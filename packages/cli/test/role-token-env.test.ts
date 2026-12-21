import { afterEach, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { raindownPaths } from '@raindown/core'
import { type RunningHub, runHub } from '../../hub/src/index.ts'
import {
  cleanRoots,
  roleHome,
  roleRecord,
  roleSecret,
  writePrincipal,
  writeRegistry,
} from '../../hub/test/roles-fixtures.ts'
import {
  counterHome,
  errorCode,
  roleSession,
  startCounter,
  type Track,
  tempDirIn,
} from './role-session-fixtures.ts'

/**
 * Raindown 不读客户端的变量（add-bot-access 2.2；role-onboarding "中枢不读客户端变量"）：网络方式的配置里
 * `RAINDOWN_ROLE_TOKEN` 只给客户端工具用。本机角色会话只认 `RAINDOWN_HUB_TOKEN_FILE`：只设了前者时本地
 * `credential_missing`、中枢一个请求也没收到；设了正确的凭据文件再调一次成功（正向对照）。
 * 网络入口与网络通道的读取计数见 hub/test/mcp-entry-reads.test.ts。
 */

const roots: string[] = []
const closers: (() => Promise<unknown> | unknown)[] = []
const track: Track = { roots, closers }
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close()
  cleanRoots(roots)
})

test('只设 RAINDOWN_ROLE_TOKEN：本机会话 credential_missing、中枢没收到请求；设了凭据文件后成功', async () => {
  const hubHome = await roleHome(roots, 'raindown-role-token-env-')
  writePrincipal(hubHome, 'aa', { name: '甲', kind: 'automated', workspaces: ['ws/demo'] })
  writeRegistry(hubHome, [roleRecord(2, 'aa', 'automated')])
  const started = await runHub({
    home: hubHome,
    port: 0,
    logger: { info() {}, warn() {} },
    secrets: { watch: false },
    inbox: { watch: false, channels: [] },
  })
  if (!started.ok) throw new Error(started.error.message)
  const hub: RunningHub = started.data
  closers.push(() => hub.stop())
  const counter = startCounter(track, () => hub.url)
  const userToken = readFileSync(raindownPaths(hubHome).hubToken, 'utf8').trim()
  const home = await counterHome(track, counter.port, userToken)

  const bare = await roleSession(track, home, {
    role: 'aa',
    env: { RAINDOWN_ROLE_TOKEN: roleSecret(2) },
  })
  const missing = await bare.call('task_list', {})
  expect([missing.isError, errorCode(missing), counter.seen.length]).toEqual([
    true,
    'credential_missing',
    0,
  ])

  const credFile = join(tempDirIn(track, 'raindown-role-token-env-cred-'), 'aa.token')
  writeFileSync(credFile, `${roleSecret(2)}\n`, { mode: 0o600 })
  const withFile = await roleSession(track, home, {
    role: 'aa',
    env: { RAINDOWN_ROLE_TOKEN: roleSecret(2), RAINDOWN_HUB_TOKEN_FILE: credFile },
  })
  const listed = await withFile.call('task_list', {})
  expect([listed.isError, counter.seen.some((s) => s.path === '/v1/tasks')]).toEqual([false, true])
}, 30_000)
