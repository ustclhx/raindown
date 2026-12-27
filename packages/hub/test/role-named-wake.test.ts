import { afterEach, expect, test } from 'bun:test'
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import {
  listPrincipals,
  loadPrincipal,
  PRINCIPAL_RESERVED_IDS,
  ROLE_TOKEN_PREFIX,
  raindownPaths,
} from '@raindown/core'
import { hubTokensPath, type RunningHub, runHub } from '../src/index.ts'
import { cleanRoots, commitPrincipals, roleHome } from './roles-fixtures.ts'
import { FakeClock } from './server-fixtures.ts'

/**
 * `wake` 不是保留名（add-bot-access 1B.4，D7；role-identity "已有叫 wake 的角色"中与命令无关的部分）。
 * 夹具 `fixtures/role-named-wake/` 是上一版代码真实建出的数据（见那里的 README）：角色 `wake`、
 * 一份签发的凭据、两张指给它的任务（一张已领、一张待领）。新代码启动、读取、重建，角色和凭据照常可用。
 * `raindown role wake wake` 的命令部分在 3B-1 补。
 */

const roots: string[] = []
const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
  cleanRoots(roots)
})

const FIXTURE = join(import.meta.dir, 'fixtures', 'role-named-wake')

test('升级前已有角色 wake：启动成功，角色、登记表和任务照常可用，重建前后投影相同', async () => {
  expect((PRINCIPAL_RESERVED_IDS as readonly string[]).includes('wake')).toBe(false)
  const ids = JSON.parse(readFileSync(join(FIXTURE, 'tasks.json'), 'utf8')) as {
    claimed: string
    queued: string
    credential_id: string
  }
  const credential = `${ROLE_TOKEN_PREFIX}${readFileSync(join(FIXTURE, 'credential-body.txt'), 'utf8').trim()}`

  const home = await roleHome(roots, 'raindown-role-wake-')
  const paths = raindownPaths(home)
  mkdirSync(join(paths.config, 'principals'), { recursive: true })
  copyFileSync(join(FIXTURE, 'wake.yaml'), join(paths.config, 'principals', 'wake.yaml'))
  copyFileSync(join(FIXTURE, 'demo.yaml'), join(paths.config, 'workspaces', 'demo.yaml'))
  commitPrincipals(home)
  mkdirSync(paths.state, { recursive: true })
  copyFileSync(join(FIXTURE, 'hub-tokens.json'), hubTokensPath(home))
  copyFileSync(join(FIXTURE, 'ledger-v2.db'), paths.ledgerDb)

  // 读取：新代码按现在的模式读上一版写出的角色文件。
  const loaded = await loadPrincipal(home, 'wake')
  expect(loaded.ok).toBe(true)
  expect(loaded.ok && loaded.data.id).toBe('wake')
  expect(loaded.ok && 'wake' in loaded.data).toBe(false)
  const listed = await listPrincipals(home)
  expect(listed.entries.map((e) => [e.id, e.ok])).toEqual([['wake', true]])

  const started = await runHub({
    home,
    port: 0,
    // 固定在夹具生成之后不久：已领那张的领取期限还没到，旧领取者仍是 role:wake。
    clock: new FakeClock(Date.parse('2026-12-20T21:46:00Z')),
    logger: { info() {}, warn() {} },
    secrets: { watch: false },
    inbox: { watch: false },
  })
  expect(started.ok).toBe(true)
  if (!started.ok) return
  const hub: RunningHub = started.data
  cleanups.push(() => hub.stop())
  const userToken = readFileSync(paths.hubToken, 'utf8').trim()
  const call = async (path: string, token: string, body?: unknown) => {
    const res = await fetch(`${hub.url}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await res.text()
    // biome-ignore lint/suspicious/noExplicitAny: 测试里读任意响应
    return { status: res.status, body: JSON.parse(text) as any }
  }

  // 角色与登记表。
  const shown = await call('/v1/roles/wake', userToken)
  expect(shown.status).toBe(200)
  expect(shown.body.data.role.id).toBe('wake')
  const tokens = await call('/v1/hub/tokens', userToken)
  const record = tokens.body.data.tokens.find((t: { id: string }) => t.id === ids.credential_id)
  expect(record?.actor).toBe('role:wake')
  expect(record?.revoked_at).toBeNull()

  // 凭据照常可用：角色看得到两张任务，领得到待领的那张。
  const binding = await call('/v1/binding', credential)
  expect(binding.status).toBe(200)
  expect(binding.body.data.kind).toBe('role')
  expect(binding.body.data.role.id).toBe('wake')
  const list = await call('/v1/tasks', credential)
  expect(list.status).toBe(200)
  const seen = list.body.data.tasks.map((t: { id: string }) => t.id).sort()
  expect(seen).toEqual([ids.claimed, ids.queued].sort())
  // 以前的角色文件没写同时做几张，按一张算：手上那张交之前不给新的；写成 2 张就领得到。
  const full = await call(`/v1/tasks/${ids.queued}/claim`, credential, {})
  expect([full.status, full.body.error.code]).toEqual([409, 'claim_limit'])
  expect((await call('/v1/roles/wake', userToken, { max_active: 2 })).status).toBe(200)
  const claimed = await call(`/v1/tasks/${ids.queued}/claim`, credential, {})
  expect([claimed.status, claimed.body.data.claim?.mine]).toEqual([200, true])

  // 上一版写下的领取在任务里照常可读。
  const old = await call(`/v1/tasks/${ids.claimed}`, userToken)
  expect(old.status).toBe(200)
  expect(old.body.data.task.contract.assignee).toBe('wake')

  // 重建前后投影相同。
  const snapshot = async () => ({
    a: (await call(`/v1/tasks/${ids.claimed}`, userToken)).body.data,
    b: (await call(`/v1/tasks/${ids.queued}`, userToken)).body.data,
    list: (await call('/v1/tasks', userToken)).body.data,
  })
  const before = await snapshot()
  expect(before.a.task.claim?.claimant).toBe('role:wake')
  expect(before.b.task.claim.claimant).toBe('role:wake')
  const rebuilt = await call('/v1/hub/rebuild', userToken, {})
  expect(rebuilt.status).toBe(200)
  expect(rebuilt.body.data.events_replayed).toBeGreaterThan(0)
  // 响应里含角色凭据相关的记录，只断言布尔值，失败时不打印内容。
  expect(isDeepStrictEqual(await snapshot(), before)).toBe(true)
})
