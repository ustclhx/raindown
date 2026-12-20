import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { HUB_TOKEN_ENV, HubClient, type Result, raindownPaths } from '@raindown/core'
import { type RunningHub, runHub } from '@raindown/hub'
import { initTempHome } from '../../mcp/test/helpers.ts'
import { commands } from '../src/commands/index.ts'
import { runCli } from '../src/run.ts'

/**
 * `raindown hub token issue|list|revoke`（add-m1-inbox 1.3，design D9）：真实中枢（随机端口）、临时 RAINDOWN_HOME。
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
  test('不能再签远程令牌：issue 带 --remote 是用法错误、退出码 2，登记表逐字节不变（add-bot-access D5）', async () => {
    const registry = join(raindownPaths(home).state, 'hub-tokens.json')
    // 先签一份节点令牌，让登记表文件存在、有内容可比。
    const first = await cli('hub', 'token', 'issue', 'node:mac1')
    expect(first.code).toBe(0)
    const before = await readFile(registry)
    expect(before.length).toBeGreaterThan(0)
    for (const argv of [
      ['node:mac2', '--remote'],
      ['grok', '--note', 'Grok Bot', '--remote'],
    ]) {
      const r = await cli('hub', 'token', 'issue', ...argv)
      expect([argv.join(' '), r.code, r.doc.ok, r.doc.error?.kind]).toEqual([
        argv.join(' '),
        2,
        false,
        'usage',
      ])
    }
    expect((await readFile(registry)).equals(before)).toBe(true)
    // 正向对照：同样的节点身份不带 --remote 照常签发，登记表随之改变。
    const ok = await cli('hub', 'token', 'issue', 'node:mac2')
    expect(ok.code).toBe(0)
    expect((await readFile(registry)).equals(before)).toBe(false)
    for (const id of [first.doc.data.token.id, ok.doc.data.token.id]) {
      expect((await cli('hub', 'token', 'revoke', id)).code).toBe(0)
    }
  })

  test('issue 只输出一次明文；list 不含明文；revoke 立即生效', async () => {
    // 只能签发 node:<id>。
    const plain = await cli('hub', 'token', 'issue', 'grok')
    expect(plain.doc).toMatchObject({ ok: false, error: { code: 'invalid_arguments' } })
    const before = (await cli('hub', 'token', 'list')).doc.data.tokens.length as number

    const nodeIssued = await cli('hub', 'token', 'issue', 'node:remote-1')
    expect(nodeIssued.code).toBe(0)
    const { token, secret } = nodeIssued.doc.data as {
      token: { id: string; actor: string }
      secret: string
    }
    // 带绑定 token 的进程（RAINDOWN_HUB_TOKEN）身份固定为 node:remote-1，且限于节点协议接口。
    process.env[HUB_TOKEN_ENV] = secret
    try {
      const mismatch = await new HubClient({ home, actor: 'user' }).listTasks()
      expect(mismatch).toMatchObject({ ok: false, error: { code: 'actor_mismatch' } })
      const scoped = await new HubClient({ home, actor: 'node:remote-1' }).listTasks()
      expect(scoped).toMatchObject({ ok: false, error: { code: 'scope_denied' } })
    } finally {
      delete process.env[HUB_TOKEN_ENV]
    }

    const listed = await cli('hub', 'token', 'list')
    expect(listed.code).toBe(0)
    expect(JSON.stringify(listed.doc).includes(secret)).toBe(false)
    expect(listed.doc.data.tokens).toHaveLength(before + 1)

    const revoked = await cli('hub', 'token', 'revoke', token.id)
    expect(revoked.code).toBe(0)
    const after = await new HubClient({ home, actor: 'node:remote-1', token: secret }).listTasks()
    expect(after).toMatchObject({ ok: false, error: { code: 'unauthorized' } })
  })

  test('三个命令都只允许 user：--actor 或 RAINDOWN_ACTOR 声明非 user 时返回 user_only', async () => {
    const r1 = await cli('hub', 'token', 'issue', 'x1', '--actor', 'codex')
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
    for (const actor of ['user', 'User']) {
      const r = await cli('hub', 'token', 'issue', actor)
      expect(r.doc).toMatchObject({ ok: false, error: { code: 'invalid_arguments' } })
    }
  })

  test('RAINDOWN_ACTOR 对所有走 HubClient 的命令统一生效，--actor user 不能覆盖', async () => {
    process.env.RAINDOWN_ACTOR = 'claude'
    try {
      const created = await cli(
        'task',
        'create',
        '--goal',
        '经 RAINDOWN_ACTOR',
        '--workspace',
        'ws/product-res',
        '--role',
        'dev',
        '--executor',
        'fake',
        '--actor',
        'user',
      )
      expect(created.doc).toMatchObject({
        ok: false,
        error: { code: 'role_not_allowed', details: { role: 'dev', actor: 'claude' } },
      })
      // 角色显式允许 claude 时可以创建，记录的创建者仍是 RAINDOWN_ACTOR 声明的身份。
      await writeFile(
        join(home, 'config/roles/helper.yaml'),
        'name: helper\nexecutor: fake\nprompt: 测试\ncreatable_by: ["claude"]\n',
      )
      const allowed = await cli(
        'task',
        'create',
        '--goal',
        '经 RAINDOWN_ACTOR',
        '--workspace',
        'ws/product-res',
        '--role',
        'helper',
        '--executor',
        'fake',
        '--actor',
        'user',
      )
      expect(allowed.doc).toMatchObject({ ok: true, data: { task: { created_by: 'claude' } } })
      const rebuilt = await cli('hub', 'rebuild', '--actor', 'user')
      expect(rebuilt.doc).toMatchObject({ ok: false, error: { code: 'user_only' } })
    } finally {
      delete process.env.RAINDOWN_ACTOR
    }
    expect((await cli('hub', 'rebuild')).doc).toMatchObject({ ok: true })
  })

  test('task create：合同含高置信度疑似密钥时拒绝（secret_suspected，退出码 2）', async () => {
    const leaked = `ghp_${'Zz9'.repeat(12)}`
    const r = await cli(
      'task',
      'create',
      '--goal',
      `推送 ${leaked}`,
      '--workspace',
      'ws/product-res',
      '--role',
      'dev',
      '--executor',
      'fake',
    )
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
