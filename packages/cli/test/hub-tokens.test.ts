import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { HUB_TOKEN_ENV, HubClient, type Result, raindownPaths } from '@raindown/core'
import { type RunningHub, runHub } from '@raindown/hub'
import { initTempHome } from '../../mcp/test/helpers.ts'
import { commands } from '../src/commands/index.ts'
import { runCli } from '../src/run.ts'

/**
 * `raindown hub token list|revoke`（add-m1-inbox 1.3，design D9；没有普通签发，remove-managed-dispatch）：真实中枢（随机端口）、临时 RAINDOWN_HOME。
 */

let home: string
let hub: RunningHub
const saved: Record<string, string | undefined> = {}
const quiet = { info() {}, warn() {} }

function data<T>(r: Result<T>): T {
  if (!r.ok) throw new Error(JSON.stringify(r.error))
  return r.data
}
const cli = async (...argv: string[]) => {
  const r = await runCli([...argv, '--json'], commands)
  return { code: r.exitCode, doc: JSON.parse(r.stdout || r.stderr) }
}

beforeAll(async () => {
  home = await initTempHome('raindown-hub-tokens-cli-')
  for (const k of ['RAINDOWN_HOME', 'RAINDOWN_ACTOR', HUB_TOKEN_ENV]) saved[k] = process.env[k]
  process.env.RAINDOWN_HOME = home
  delete process.env.RAINDOWN_ACTOR
  delete process.env[HUB_TOKEN_ENV]
  hub = data(await runHub({ home, port: 0, logger: quiet, secrets: { watch: false } }))
  await writeFile(raindownPaths(home).hubConfig, `port: ${hub.port}\n`)
})

afterAll(async () => {
  await hub?.stop()
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  await rm(home, { recursive: true, force: true })
})

describe('raindown hub token', () => {
  test('没有普通签发：hub token issue 是未知命令，登记表不变', async () => {
    const before = (await cli('hub', 'token', 'list')).doc.data.tokens
    for (const argv of [['node:mac1'], ['grok'], ['node:mac2', '--remote']]) {
      const r = await cli('hub', 'token', 'issue', ...argv)
      expect([argv.join(' '), r.code, r.doc.error?.code]).toEqual([
        argv.join(' '),
        2,
        'unknown_command',
      ])
    }
    expect((await cli('hub', 'token', 'list')).doc.data.tokens).toEqual(before)
  })

  test('以前签给节点的令牌：什么接口都用不了，list 看得到、不含明文，revoke 立即生效', async () => {
    const registry = join(raindownPaths(home).state, 'hub-tokens.json')
    const secret = `fht_${'q7'.repeat(20)}`
    await hub.stop()
    await writeFile(
      registry,
      JSON.stringify({
        version: 1,
        tokens: [
          {
            id: 'tok_0123456789ab',
            sha256: createHash('sha256').update(secret).digest('hex'),
            actor: 'node:remote-1',
            issued_at: '2026-12-01T00:00:00.000Z',
            last_used_at: null,
            revoked_at: null,
          },
        ],
      }),
    )
    hub = data(await runHub({ home, port: hub.port, logger: quiet, secrets: { watch: false } }))
    const old = () => new HubClient({ home, actor: 'node:remote-1', token: secret }).listTasks()
    expect(await old()).toMatchObject({ ok: false, error: { code: 'scope_denied' } })
    const listed = await cli('hub', 'token', 'list')
    expect(listed.doc.data.tokens).toMatchObject([
      { id: 'tok_0123456789ab', actor: 'node:remote-1' },
    ])
    expect(JSON.stringify(listed.doc).includes(secret)).toBe(false)
    expect((await cli('hub', 'token', 'revoke', 'tok_0123456789ab')).code).toBe(0)
    expect(await old()).toMatchObject({ ok: false, error: { code: 'unauthorized' } })
  })

  test('两个命令都只允许 user：--actor 或 RAINDOWN_ACTOR 声明非 user 时返回 user_only', async () => {
    const r1 = await cli('hub', 'token', 'list', '--actor', 'codex')
    expect(r1.doc).toMatchObject({ ok: false, error: { code: 'user_only' } })
    process.env.RAINDOWN_ACTOR = 'claude'
    try {
      const r2 = await cli('hub', 'token', 'list', '--actor', 'user')
      expect(r2.doc).toMatchObject({ ok: false, error: { code: 'user_only' } })
      const r3 = await cli('hub', 'token', 'revoke', 'tok_000000000000')
      expect(r3.doc).toMatchObject({ ok: false, error: { code: 'user_only' } })
    } finally {
      delete process.env.RAINDOWN_ACTOR
    }
  })

  test('RAINDOWN_ACTOR 对所有走 HubClient 的命令统一生效，--actor user 不能覆盖', async () => {
    process.env.RAINDOWN_ACTOR = 'claude'
    try {
      const created = await cli(
        'task',
        'new',
        '经 RAINDOWN_ACTOR',
        '--workspace',
        'ws/product-res',
        '--actor',
        'user',
      )
      expect(created.doc).toMatchObject({ ok: false, error: { code: 'user_only' } })
      const rebuilt = await cli('hub', 'rebuild', '--actor', 'user')
      expect(rebuilt.doc).toMatchObject({ ok: false, error: { code: 'user_only' } })
    } finally {
      delete process.env.RAINDOWN_ACTOR
    }
    expect((await cli('hub', 'rebuild')).doc).toMatchObject({ ok: true })
  })

  test('task new：合同含高置信度疑似密钥时拒绝（secret_suspected，退出码 2）', async () => {
    const leaked = `ghp_${'Zz9'.repeat(12)}`
    const r = await cli('task', 'new', `推送 ${leaked}`, '--workspace', 'ws/product-res')
    expect(r.code).toBe(2)
    expect(r.doc).toMatchObject({ ok: false, error: { code: 'secret_suspected' } })
    expect(JSON.stringify(r.doc)).not.toContain(leaked)
  })

  test('hub status 的人类可读输出报告缺少的密钥', async () => {
    const r = await runCli(['hub', 'status'], commands)
    expect(r.exitCode).toBe(0)
    expect(r.stdout).toContain('缺少的密钥')
  })
})
