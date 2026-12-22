import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { ENDPOINTS, PENDING_ENDPOINTS, raindownPaths } from '@raindown/core'
import { Hono } from 'hono'
import {
  credentialFilePath,
  credentialsDir,
  hubTokensPath,
  openTokenStore,
  type RunningHub,
  runHub,
  sha256Hex,
} from '../src/index.ts'
import { createPrincipalService } from '../src/principals/service.ts'
import { endpointIndex, keyRouteAllowed } from '../src/server/auth.ts'
import { claimIdOf, createDelivery, must, tempLedger, WS } from './ledger-helpers.ts'
import { cleanRoots, roleHome, roleRecord, writeRegistry } from './roles-fixtures.ts'

/**
 * 接入密钥（add-observations-and-triage D4；tasks 1B.4）：登记表的第三种记录、身份前缀与种类双向一致、
 * 认证分支只放行写自己数据源的数据。签发接口在第 2 节，这里用测试夹具写登记表记录与明文文件。
 * 明文都在运行时拼出；断言先算布尔值再比，失败时不打印明文。
 */

const roots: string[] = []
let hub: RunningHub | null = null
afterEach(async () => {
  await hub?.stop()
  hub = null
  cleanRoots(roots)
})

const SOURCE = { id: 'site', workspace: 'ws/demo', origin: 'internal' } as const
const keyId = (n: number) => `tok_00000000ab${n.toString(16).padStart(2, '0')}`
const keySecret = (n: number) => `${'fh'}k_${String.fromCharCode(97 + n).repeat(42)}${n}`
function keyRecord(n: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: keyId(n),
    actor: `key:${keyId(n)}`,
    sha256: sha256Hex(keySecret(n)),
    issued_at: '2026-12-01T00:00:00.000Z',
    last_used_at: null,
    revoked_at: null,
    source: { ...SOURCE },
    ...extra,
  }
}
function writeKeyFile(home: string, n: number): string {
  mkdirSync(credentialsDir(home), { recursive: true, mode: 0o700 })
  const path = credentialFilePath(home, keyId(n))
  writeFileSync(path, `${keySecret(n)}\n`, { mode: 0o600 })
  return path
}

const start = async (home: string) => {
  const started = await runHub({
    home,
    port: 0,
    logger: { info() {}, warn() {} },
    secrets: { watch: false },
    inbox: { watch: false },
  })
  if (!started.ok) throw new Error(started.error.message)
  hub = started.data
  return started.data
}
const call = (h: RunningHub, path: string, secret: string, headers: Record<string, string> = {}) =>
  fetch(`${h.url}${path}`, { headers: { Authorization: `Bearer ${secret}`, ...headers } }).then(
    async (r) => ({
      status: r.status,
      code: ((await r.json()) as { error?: { code?: string } }).error?.code,
    }),
  )

describe('登记表的三种记录', () => {
  test('普通令牌冒用接入密钥身份：中枢拒绝启动，说明指出编号与"身份前缀与种类不一致"', async () => {
    const cases: [string, Record<string, unknown>][] = [
      ['普通记录身份是 key:abc', { ...keyRecord(1), actor: 'key:abc', source: undefined }],
      ['接入密钥的身份不是自己的编号', keyRecord(1, { actor: 'key:tok_000000000000' })],
      ['接入密钥的身份是普通身份', keyRecord(1, { actor: 'codex' })],
      [
        '同时是角色凭据和接入密钥',
        keyRecord(1, {
          actor: 'role:bot',
          role: { id: 'bot', kind: 'automated', delegate: false },
        }),
      ],
    ]
    for (const [name, record] of cases) {
      const home = await roleHome(roots)
      const clean = Object.fromEntries(Object.entries(record).filter(([, v]) => v !== undefined))
      writeRegistry(home, [clean])
      const before = readFileSync(hubTokensPath(home), 'utf8')
      const started = await runHub({
        home,
        port: 0,
        logger: { info() {}, warn() {} },
        secrets: { watch: false },
      })
      if (started.ok) {
        hub = started.data
        throw new Error(`${name} 不应能启动`)
      }
      const message = started.error.message
      expect([name, started.error.code]).toEqual([name, 'invalid_hub_tokens'])
      expect([name, message.includes(keyId(1)), message.includes('身份前缀与种类不一致')]).toEqual([
        name,
        true,
        // 身份是 role:bot 的角色凭据另有自己的说法（身份与所属角色不一致之前先报互斥）。
        true,
      ])
      expect([name, readFileSync(hubTokensPath(home), 'utf8') === before]).toEqual([name, true])
    }
  })

  test('重启后密钥仍有效：认证出 key:<编号>，明文文件仍在；撤销后删文件、立即 401', async () => {
    const home = await roleHome(roots)
    writeRegistry(home, [roleRecord(1, 'bot', 'automated'), keyRecord(1)])
    const file = writeKeyFile(home, 1)
    // 不在登记表里的同格式文件是孤儿，启动时清掉；接入密钥自己的文件留下。
    mkdirSync(credentialsDir(home), { recursive: true })
    const orphan = credentialFilePath(home, keyId(9))
    writeFileSync(orphan, 'x\n')
    for (let round = 0; round < 2; round++) {
      const h = await start(home)
      // 已认证（不是 401）：写数据的接口还没开放，其他接口一律 403 forbidden，账本不变。
      const seq = (await (await fetch(`${h.url}/v1/health`)).json()) as {
        data: { ledger_seq: number }
      }
      expect(await call(h, '/v1/tasks', keySecret(1))).toEqual({ status: 403, code: 'forbidden' })
      expect(await call(h, '/v1/hub/status', keySecret(1))).toEqual({
        status: 403,
        code: 'forbidden',
      })
      const after = (await (await fetch(`${h.url}/v1/health`)).json()) as {
        data: { ledger_seq: number }
      }
      expect(after.data.ledger_seq).toBe(seq.data.ledger_seq)
      await h.stop()
      hub = null
      expect(existsSync(file)).toBe(true)
      expect(existsSync(orphan)).toBe(false)
    }
    const store = await openTokenStore(home)
    if (!store.ok) throw new Error(store.error.message)
    const identity = store.data.authenticate(keySecret(1))
    expect(identity).toEqual({ id: keyId(1), actor: `key:${keyId(1)}`, source: { ...SOURCE } })
    expect(store.data.list().find((t) => t.id === keyId(1))?.source).toEqual({ ...SOURCE })
    const revoked = await store.data.revoke(keyId(1))
    expect(revoked.ok && revoked.data.credential_file).toEqual({ path: file, removed: true })
    expect(existsSync(file)).toBe(false)
    expect(store.data.authenticate(keySecret(1))).toBeNull()
    await store.data.close()
    // 角色记录的外读证据：缺字段按否。
    const again = await openTokenStore(home)
    if (!again.ok) throw new Error(again.error.message)
    expect(again.data.issuedEvidence('bot')).toEqual({ kind: 'automated', reads_external: false })
    await again.data.close()
  })

  test('接入密钥保留身份头与预期角色头的判定', async () => {
    const home = await roleHome(roots)
    writeRegistry(home, [keyRecord(1)])
    const h = await start(home)
    expect(await call(h, '/v1/tasks', keySecret(1), { 'X-Raindown-Actor': 'user' })).toEqual({
      status: 403,
      code: 'actor_mismatch',
    })
    expect(
      await call(h, '/v1/tasks', keySecret(1), { 'X-Raindown-Actor': `key:${keyId(1)}` }),
    ).toEqual({ status: 403, code: 'forbidden' })
    expect(await call(h, '/v1/tasks', keySecret(1), { 'X-Raindown-Expect-Role': 'bot' })).toEqual({
      status: 403,
      code: 'role_mismatch',
    })
    // 本人不能把身份降级成 key:*。
    const userToken = readFileSync(raindownPaths(home).hubToken, 'utf8').trim()
    expect(
      await call(h, '/v1/tasks', userToken, { 'X-Raindown-Actor': `key:${keyId(1)}` }),
    ).toEqual({ status: 403, code: 'reserved_actor' })
  })
})

describe('接入密钥的放行判定', () => {
  test('只放行唯一命中的写数据接口，而且路径里的数据源等于签发时那个', async () => {
    // 写数据接口第 2 节才挂载：这里用包含它的接口表判定，生产接口表里没有它时一律拒绝。
    const withPut = { ...ENDPOINTS, 'data-put': PENDING_ENDPOINTS['data-put'] }
    const index = endpointIndex(withPut)
    const paths = Object.fromEntries(Object.entries(withPut).map(([n, d]) => [n, d.path]))
    const app = new Hono()
    const decide = (c: Parameters<typeof keyRouteAllowed>[0]) =>
      c.json({
        mounted: keyRouteAllowed(c, SOURCE, index, paths),
        production: keyRouteAllowed(c, SOURCE),
      })
    app.post('/v1/data/:source', decide)
    app.get('/v1/tasks', decide)
    const ask = async (method: string, path: string) =>
      (await (await app.request(path, { method })).json()) as Record<string, boolean>
    expect(await ask('POST', '/v1/data/site')).toEqual({ mounted: true, production: false })
    expect(await ask('POST', '/v1/data/other')).toEqual({ mounted: false, production: false })
    expect(await ask('GET', '/v1/tasks')).toEqual({ mounted: false, production: false })
  })
})

test('外读证据取首次签发，含已撤销记录；没有登记时用最早的账本依据', async () => {
  const home = await roleHome(roots)
  const registered = roleRecord(1, 'bot', 'automated', { revoked: true })
  const newer = roleRecord(2, 'bot', 'automated')
  newer.role = { id: 'bot', kind: 'automated', delegate: false, reads_external: true }
  writeRegistry(home, [registered, newer])
  const tokens = await openTokenStore(home)
  if (!tokens.ok) throw new Error('无法读取临时登记表')
  const t = await tempLedger()
  try {
    const service = createPrincipalService({ tokens: tokens.data, ledger: t.store, home })
    let n = 0
    for (const role of ['bot', 'unlisted', 'firstfalse']) {
      for (const reads_external of [role !== 'firstfalse', role === 'firstfalse']) {
        const id = `t-history${++n}`
        createDelivery(t.store, id)
        const actor = `role:${role}`
        must(
          t.store.append(
            {
              type: 'task.claimed',
              workspace: WS,
              task_id: id,
              payload: {
                claim_id: claimIdOf(n),
                claimant: actor,
                credential: {
                  role_id: role,
                  id: `tok_${n.toString().padStart(12, '0')}`,
                  kind: 'automated',
                  delegate: false,
                  reads_external,
                },
                due_at: '2026-10-25T00:00:00.000Z',
              },
            },
            { actor },
          ),
        )
      }
      expect(t.store.roleCredentialEvidence(role)?.reads_external).toBe(role !== 'firstfalse')
    }
    expect(service.evidence('bot')?.reads_external).toBe(false)
    expect(service.evidence('unlisted')?.reads_external).toBe(true)
    expect(service.evidence('absent')).toBeNull()
  } finally {
    t.cleanup()
    await tokens.data.close()
  }
})
