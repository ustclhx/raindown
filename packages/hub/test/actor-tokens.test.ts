import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { initRaindownHome, raindownPaths } from '@raindown/core'
import {
  BOUND_TOKEN_PREFIX,
  hubTokensPath,
  openTokenStore,
  type RunningHub,
  runHub,
  sha256Hex,
} from '../src/index.ts'
import { askedSeq } from './asked-seq.ts'
import { boundRecord, boundSecret, writeRegistry } from './roles-fixtures.ts'

const roots: string[] = []
let hub: RunningHub | undefined
afterEach(async () => {
  await hub?.stop()
  hub = undefined
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})

async function setupHome(): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), 'raindown-hub-tokens-'))
  roots.push(root)
  const home = join(root, 'home')
  const init = await initRaindownHome(home)
  if (!init.ok) throw new Error(init.error.message)
  mkdirSync(join(home, 'config', 'workspaces'), { recursive: true })
  writeFileSync(
    join(home, 'config', 'workspaces', 'demo.yaml'),
    'id: demo\nkind: product\nname: Demo\ndescription: 测试\nrepos: []\n',
  )
  // 预置今天（及明天，防跨午夜）的备份文件：启动时不补做备份，hub.backup_done 不会打乱"不产生事件"的计数。
  const backups = raindownPaths(home).backups
  mkdirSync(backups, { recursive: true })
  for (const offset of [0, 1]) {
    const d = new Date(Date.now() + offset * 86_400_000)
    const p2 = (n: number) => String(n).padStart(2, '0')
    const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}`
    writeFileSync(join(backups, `raindown-${stamp}-000000.db`), '')
  }
  return home
}

interface Reply {
  status: number
  body: { ok: boolean; data?: Record<string, unknown>; error?: { code: string } }
}

async function start(o: { registry?: readonly Record<string, unknown>[] } = {}) {
  const home = await setupHome()
  if (o.registry) writeRegistry(home, o.registry)
  const started = await runHub({
    home,
    port: 0,
    logger: { info() {}, warn() {} },
    secrets: { watch: false },
  })
  if (!started.ok) throw new Error(started.error.message)
  hub = started.data
  const userToken = readFileSync(raindownPaths(home).hubToken, 'utf8').trim()
  const url = hub.url
  const call = async (
    path: string,
    o: { token?: string | null; actor?: string; body?: unknown } = {},
  ): Promise<Reply> => {
    const token = o.token === undefined ? userToken : o.token
    const res = await fetch(`${url}${path}`, {
      method: o.body === undefined ? 'GET' : 'POST',
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(o.actor === undefined ? {} : { 'X-Raindown-Actor': o.actor }),
        'Content-Type': 'application/json',
      },
      ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }),
    })
    return { status: res.status, body: (await res.json()) as Reply['body'] }
  }
  const seq = async () =>
    ((await call('/v1/health', { token: null })).body.data as { ledger_seq: number }).ledger_seq
  const issue = async (actor: string, o: { note?: string } = {}) => {
    const r = await call('/v1/hub/tokens', { body: { actor, ...o } })
    expect(r.status).toBe(201)
    return r.body.data as { token: { id: string; actor: string }; secret: string }
  }
  /** 以本机节点（user token、不声明身份）的方式建立一个 blocked 或持有租约的任务。 */
  const leased = async (nodeId = 'n1', o: { token?: string; actor?: string } = {}) => {
    const created = await call('/v1/tasks', {
      body: { ...contract, idempotency_key: `k-${Math.random()}` },
    })
    const taskId = (created.body.data as { task: { id: string } }).task.id
    const reg = await call('/v1/nodes', {
      ...o,
      body: { node_id: nodeId, hostname: 'h', version: '0', capabilities: ['executor:fake'] },
    })
    expect(reg.status).toBe(200)
    const lease = (
      await call('/v1/leases', {
        ...o,
        body: { node_id: nodeId, capabilities: ['executor:fake'], wait_s: 0 },
      })
    ).body.data as { lease: { lease_id: string; lease_token: string; task_id: string } }
    expect(lease.lease.task_id).toBe(taskId)
    return { taskId, lease: lease.lease }
  }
  return { home, call, seq, issue, leased, userToken }
}

const contract = { goal: '测试', workspace: 'ws/demo', role: 'dev', executor: 'fake' }

describe('Token 认证（hub-daemon 增量）', () => {
  test('缺少 token：401 unauthorized', async () => {
    const { call } = await start()
    const r = await call('/v1/tasks', { token: null })
    expect(r).toMatchObject({ status: 401, body: { error: { code: 'unauthorized' } } })
  })

  test('user token：不声明为 user，可降级声明 AI 身份', async () => {
    const { call, home } = await start()
    writeFileSync(
      join(home, 'config', 'roles', 'helper.yaml'),
      'name: helper\nexecutor: fake\nprompt: 测试\ncreatable_by: ["codex"]\n',
    )
    const a = await call('/v1/tasks', { body: contract })
    expect(a.body.data).toMatchObject({ task: { created_by: 'user' } })
    const b = await call('/v1/tasks', {
      actor: 'codex',
      body: { ...contract, role: 'helper', idempotency_key: 'k2' },
    })
    expect(b.body.data).toMatchObject({ task: { created_by: 'codex' } })
  })

  test('user token 不能声明保留身份（不区分大小写）或 node:*，不产生事件', async () => {
    const { call, seq } = await start()
    const before = await seq()
    for (const actor of ['hub', 'Scheduler', 'POLICY', 'unknown', 'USER', 'node:n1', 'Node:n1']) {
      const r = await call('/v1/tasks', { actor, body: contract })
      expect(r).toMatchObject({ status: 403, body: { error: { code: 'reserved_actor' } } })
    }
    expect(await seq()).toBe(before)
  })

  test('角色身份 role:* 不能声明（不区分大小写）：有键无键都在写入前 403 reserved_actor，不产生事件', async () => {
    const { call, seq } = await start()
    const before = await seq()
    for (const actor of ['role:writer', 'ROLE:writer', 'Role:reviewer']) {
      for (const key of [undefined, 'plain-key']) {
        const r = await call('/v1/tasks', {
          actor,
          body: { ...contract, role: 'reviewer', ...(key ? { idempotency_key: key } : {}) },
        })
        expect([actor, key, r.status, r.body.error?.code]).toEqual([
          actor,
          key,
          403,
          'reserved_actor',
        ])
      }
    }
    expect(await seq()).toBe(before)
  })

  test('历史里绑定到 role:* 的普通 token（含已撤销、本机、远程）：登记表按损坏处理，中枢拒绝启动，写明怎么改；账本与使用者令牌不变（add-role-claims D3）', async () => {
    // 带 remote 的两条（add-bot-access D5 起）按"已不再支持的远程令牌记录"说明：备份后整条删掉。
    const samples: [string, Record<string, unknown>, string][] = [
      ['有效', { revoked_at: null }, '删掉这些记录'],
      ['已撤销', { revoked_at: '2026-10-25T00:00:00.000Z' }, '删掉这些记录'],
      ['历史普通本机绑定（remote: false）', { revoked_at: null, remote: false }, '整条删掉'],
      ['远程', { revoked_at: null, remote: true }, '整条删掉'],
    ]
    for (const [name, extra, hint] of samples) {
      const home = await setupHome()
      // 先正常启动、停下一次：已有账本和使用者令牌。
      const first = await runHub({
        home,
        port: 0,
        logger: { info() {}, warn() {} },
        secrets: { watch: false },
      })
      if (!first.ok) throw new Error(first.error.message)
      await first.data.stop()
      const paths = raindownPaths(home)
      const ledgerBefore = readFileSync(paths.ledgerDb)
      const userToken = readFileSync(paths.hubToken, 'utf8')
      const secret = `${BOUND_TOKEN_PREFIX}${'r'.repeat(43)}`
      const registry = JSON.stringify({
        version: 1,
        tokens: [
          {
            id: `tok_${'0'.repeat(11)}1`,
            actor: 'role:writer',
            sha256: sha256Hex(secret),
            issued_at: '2026-10-24T00:00:00.000Z',
            last_used_at: null,
            ...extra,
          },
        ],
      })
      writeFileSync(hubTokensPath(home), registry)
      const started = await runHub({
        home,
        port: 0,
        logger: { info() {}, warn() {} },
        secrets: { watch: false },
      })
      if (started.ok) {
        hub = started.data
        throw new Error(`带 role:* 普通记录（${name}）的登记表不应能启动`)
      }
      expect([name, started.error.code]).toEqual([name, 'invalid_hub_tokens'])
      expect([name, started.error.message.includes(hint)]).toEqual([name, true])
      // 拒绝启动不改动登记表、账本和使用者令牌。
      // 只比较布尔值，失败时不把登记表和使用者令牌的原文打进日志。
      expect([name, readFileSync(hubTokensPath(home), 'utf8') === registry]).toEqual([name, true])
      expect([name, readFileSync(paths.ledgerDb).equals(ledgerBefore)]).toEqual([name, true])
      expect([name, readFileSync(paths.hubToken, 'utf8') === userToken]).toEqual([name, true])
    }
  })

  test('普通签发不能产生 role:* 身份（不区分大小写）', async () => {
    const { call, seq } = await start()
    const before = await seq()
    for (const actor of ['role:writer', 'ROLE:writer']) {
      const r = await call('/v1/hub/tokens', { body: { actor } })
      expect(r).toMatchObject({ status: 400, body: { error: { code: 'invalid_arguments' } } })
    }
    const list = await call('/v1/hub/tokens')
    expect(JSON.stringify(list.body.data)).not.toContain('role:')
    expect(await seq()).toBe(before)
  })

  test('绑定 token 冒充用户：403 actor_mismatch，不产生任何事件', async () => {
    // 普通本机绑定是登记表里的历史记录（现行签发已不能生成，add-bot-access D5）。
    const { call, seq, issue } = await start({ registry: [boundRecord(1, 'grok')] })
    const secret = boundSecret(1)
    expect(secret.startsWith(BOUND_TOKEN_PREFIX)).toBe(true)
    const node = (await issue('node:n9')).secret
    // 正向对照：两份令牌不声明身份时都能认证（绑定的读任务列表 200，节点的被限在节点协议 403 scope_denied）。
    expect((await call('/v1/tasks', { token: secret })).status).toBe(200)
    expect(await call('/v1/tasks', { token: node })).toMatchObject({
      status: 403,
      body: { error: { code: 'scope_denied' } },
    })
    const before = await seq()
    for (const [token, actor] of [
      [secret, 'user'],
      [secret, 'codex'],
      [node, 'user'],
      [node, 'node:n8'],
    ] as const) {
      const r = await call('/v1/tasks', { token, actor, body: contract })
      expect(r).toMatchObject({ status: 403, body: { error: { code: 'actor_mismatch' } } })
    }
    expect(await seq()).toBe(before)
  })

  test('撤销后立即失效：401 unauthorized；list 显示撤销与最近使用时间', async () => {
    const { call, issue } = await start()
    const { secret, token } = await issue('node:n2')
    // 已认证但不在节点权限范围内：403 scope_denied（不是 401）。
    expect((await call('/v1/tasks', { token: secret })).status).toBe(403)
    const revoked = await call(`/v1/hub/tokens/${token.id}/revoke`, { body: {} })
    expect(revoked.status).toBe(200)
    const r = await call('/v1/tasks', { token: secret })
    expect(r).toMatchObject({ status: 401, body: { error: { code: 'unauthorized' } } })
    const listed = (await call('/v1/hub/tokens')).body.data as {
      tokens: Array<{ id: string; revoked_at: string | null; last_used_at: string | null }>
    }
    expect(listed.tokens).toHaveLength(1)
    expect(listed.tokens[0]?.revoked_at).not.toBeNull()
    expect(listed.tokens[0]?.last_used_at).not.toBeNull()
    expect(JSON.stringify(listed).includes(secret)).toBe(false)
  })

  test('token 文件：0600，只存摘要；重启后仍有效，撤销仍生效', async () => {
    const { home, issue, call } = await start()
    const a = await issue('node:remote-1', { note: '备注' })
    const b = await issue('node:remote-2')
    await call(`/v1/hub/tokens/${b.token.id}/revoke`, { body: {} })
    const path = hubTokensPath(home)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    const text = readFileSync(path, 'utf8')
    expect([a, b].map((t) => text.includes(t.secret))).toEqual([false, false])
    expect(text.includes(sha256Hex(a.secret))).toBe(true)
    const file = JSON.parse(text) as { tokens: Array<Record<string, unknown>> }
    expect(Object.keys(file.tokens[0] ?? {}).sort()).toEqual(
      ['actor', 'id', 'issued_at', 'last_used_at', 'note', 'revoked_at', 'sha256'].sort(),
    )
    expect(file.tokens.some((t) => 'remote' in t)).toBe(false)
    expect(file.tokens.map((t) => Object.keys(t).length > 0)).toEqual([true, true])
    await hub?.stop()
    hub = undefined
    const again = await runHub({
      home,
      port: 0,
      logger: { info() {}, warn() {} },
      secrets: { watch: false },
    })
    if (!again.ok) throw new Error(again.error.message)
    hub = again.data
    const acquire = (token: string) =>
      fetch(`${again.data.url}/v1/leases`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ node_id: 'remote-1', capabilities: [], wait_s: 0 }),
      })
    // 认证通过、在节点权限范围内（节点尚未注册，所以是 409）。
    expect((await acquire(a.secret)).status).toBe(409)
    expect((await acquire(b.secret)).status).toBe(401)
  })

  test('签发范围：只能是 node:<id>；不再接受 remote；保留身份及其大小写变体被拒绝', async () => {
    const { home, call } = await start()
    const bad = [
      { actor: 'grok' },
      { actor: 'codex' },
      { actor: 'user' },
      { actor: 'User' },
      { actor: 'HUB' },
      { actor: 'policy' },
      { actor: 'Node:n1' },
      { actor: 'node:' },
      { actor: 'bad actor' },
      // 不再有远程令牌（add-bot-access D5）：带 remote 的请求不论值都被拒。
      { actor: 'grok', remote: true },
      { actor: 'node:n2', remote: true },
      { actor: 'node:n2', remote: false },
    ]
    for (const body of bad) {
      const r = await call('/v1/hub/tokens', { body })
      expect([body, r.status, r.body.error?.code]).toEqual([body, 400, 'invalid_arguments'])
    }
    expect(existsSync(hubTokensPath(home))).toBe(false)
    expect((await call('/v1/hub/tokens', { body: { actor: 'node:n1' } })).status).toBe(201)
    const saved = JSON.parse(readFileSync(hubTokensPath(home), 'utf8')) as {
      tokens: Record<string, unknown>[]
    }
    expect([saved.tokens.length, saved.tokens.some((t) => 'remote' in t)]).toEqual([1, false])
  })

  /**
   * 不再有远程令牌（add-bot-access D5；hub-daemon "登记表里有远程令牌""照说明恢复后旧凭据仍无效"）。
   * 断言一律先算布尔值或只比较合法编号，失败时不把凭据、摘要、备注和登记表原文打进日志。
   */
  const remoteSecret = `${BOUND_TOKEN_PREFIX}${'r'.repeat(43)}`
  const remoteId = 'tok_00000000aaaa'
  /** 每次运行不同的备注，用来确认诊断不回显记录里的自由文本。 */
  const remoteNote = `备注-${randomBytes(6).toString('hex')}`
  const remoteRecord = (extra: Record<string, unknown>): Record<string, unknown> => ({
    id: remoteId,
    actor: 'grok',
    sha256: sha256Hex(remoteSecret),
    issued_at: '2026-10-24T00:00:00.000Z',
    note: remoteNote,
    last_used_at: null,
    revoked_at: null,
    ...extra,
  })
  const nodeSecret = `${BOUND_TOKEN_PREFIX}${'n'.repeat(43)}`
  const nodeId = 'tok_00000000cccc'
  const nodeRecord = {
    id: nodeId,
    actor: 'node:n-ok',
    sha256: sha256Hex(nodeSecret),
    issued_at: '2026-10-24T00:00:00.000Z',
    last_used_at: null,
    revoked_at: null,
  }
  const oddId = `<不是编号-${randomBytes(4).toString('hex')}>`
  /** 整份错误（说明与 details）里不该出现的东西，各自是否出现。全为 false 才对。 */
  const leaks = (error: unknown) => {
    const text = JSON.stringify(error)
    return [
      remoteSecret,
      nodeSecret,
      sha256Hex(remoteSecret),
      sha256Hex(nodeSecret),
      remoteNote,
      oddId,
    ].map((v) => text.includes(v))
  }
  const NO_LEAKS = [false, false, false, false, false, false]
  const quiet = { info() {}, warn() {} }
  /** 已有账本和使用者令牌的数据目录（先正常启动、停下一次）。 */
  const usedHome = async () => {
    const home = await setupHome()
    const first = await runHub({ home, port: 0, logger: quiet, secrets: { watch: false } })
    if (!first.ok) throw new Error(first.error.message)
    await first.data.stop()
    return home
  }
  /** 数据目录下的全部文件（相对路径，排好序）。 */
  const fileList = (dir: string): string[] =>
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((d) => d.isFile())
      .map((d) => relative(dir, join(d.parentPath, d.name)))
      .sort()
  const GROUPS: [string, Record<string, unknown>][] = [
    ['remote: true', { remote: true }],
    ['remote: false', { remote: false }],
    ['已撤销且带 remote', { remote: true, revoked_at: '2026-10-25T00:00:00.000Z' }],
  ]

  test('登记表里有远程令牌：remote 为 true、false、已撤销带 remote 三组都拒绝启动，说明列出编号、要求备份后整条删掉，登记表逐字节不变', async () => {
    for (const [name, extra] of GROUPS) {
      const home = await usedHome()
      const paths = raindownPaths(home)
      writeRegistry(home, [nodeRecord, remoteRecord(extra)])
      const registry = readFileSync(hubTokensPath(home))
      const ledgerBefore = readFileSync(paths.ledgerDb)
      const userToken = readFileSync(paths.hubToken)
      const files = fileList(home)
      const started = await runHub({ home, port: 0, logger: quiet, secrets: { watch: false } })
      if (started.ok) {
        hub = started.data
        throw new Error(`带 ${name} 的登记表不应能启动`)
      }
      const { code, message, details } = started.error
      expect([name, code]).toEqual([name, 'invalid_hub_tokens'])
      // details 只有合法编号（先比成布尔值，不把 details 原样送进断言）。
      expect([name, JSON.stringify(details) === JSON.stringify({ records: [remoteId] })]).toEqual([
        name,
        true,
      ])
      // 说明：列出这条记录的编号，不列无关的节点令牌；先备份、再整条删掉；不出现"只删字段"的说法。
      expect([
        name,
        message.includes(remoteId),
        message.includes(nodeId),
        message.includes('备份'),
        message.includes('整条删掉'),
        message.includes('重新签发'),
        /字段|标注/.test(message),
      ]).toEqual([name, true, false, true, true, true, false])
      expect([name, ...leaks(started.error)]).toEqual([name, ...NO_LEAKS])
      // 拒绝启动：登记表、账本、使用者令牌都逐字节不变，没有新文件。
      expect([
        name,
        readFileSync(hubTokensPath(home)).equals(registry),
        readFileSync(paths.ledgerDb).equals(ledgerBefore),
        readFileSync(paths.hubToken).equals(userToken),
        JSON.stringify(fileList(home)) === JSON.stringify(files),
      ]).toEqual([name, true, true, true, true])
    }
  })

  test('从没启动过、只放了登记表的数据目录：三组远程令牌记录都在拿锁之前拒绝启动，不留下锁文件和使用者令牌，登记表内容与权限不变', async () => {
    for (const [name, extra] of GROUPS) {
      const home = await setupHome()
      const paths = raindownPaths(home)
      writeRegistry(home, [nodeRecord, remoteRecord(extra)])
      chmodSync(hubTokensPath(home), 0o644)
      const registry = readFileSync(hubTokensPath(home))
      const files = fileList(home)
      // 先验前提：确实还没有使用者令牌和锁文件。
      expect([name, existsSync(paths.hubToken), files.includes('state/hub.lock')]).toEqual([
        name,
        false,
        false,
      ])
      const started = await runHub({ home, port: 0, logger: quiet, secrets: { watch: false } })
      if (started.ok) {
        hub = started.data
        throw new Error(`带 ${name} 的登记表不应能启动`)
      }
      expect([name, started.error.code, ...leaks(started.error)]).toEqual([
        name,
        'invalid_hub_tokens',
        ...NO_LEAKS,
      ])
      expect([
        name,
        JSON.stringify(fileList(home)) === JSON.stringify(files),
        readFileSync(hubTokensPath(home)).equals(registry),
        existsSync(paths.hubToken),
        statSync(hubTokensPath(home)).mode & 0o777,
      ]).toEqual([name, true, true, false, 0o644])
    }
    // 正向对照：同样的目录放一份合规的登记表，启动成功并照常生成使用者令牌、收紧登记表权限。
    const home = await setupHome()
    writeRegistry(home, [nodeRecord])
    chmodSync(hubTokensPath(home), 0o644)
    const started = await runHub({ home, port: 0, logger: quiet, secrets: { watch: false } })
    if (!started.ok) throw new Error(started.error.code)
    hub = started.data
    expect([
      existsSync(raindownPaths(home).hubToken),
      statSync(hubTokensPath(home)).mode & 0o777,
    ]).toEqual([true, 0o600])
  })

  test('编号不合法的远程令牌记录：说明按序号指出，整份错误不回显记录里的原文', async () => {
    const home = await setupHome()
    writeRegistry(home, [nodeRecord, { ...remoteRecord({ remote: true }), id: oddId }])
    const r = await runHub({ home, port: 0, logger: quiet, secrets: { watch: false } })
    if (r.ok) {
      hub = r.data
      throw new Error('不应能启动')
    }
    expect([r.error.code, r.error.message.includes('第 2 条'), ...leaks(r.error)]).toEqual([
      'invalid_hub_tokens',
      true,
      ...NO_LEAKS,
    ])
  })

  test('照说明恢复后旧凭据仍无效：备份并整条删掉远程令牌记录后启动成功，原来的值 401，无关的节点令牌照常可用', async () => {
    const home = await usedHome()
    writeRegistry(home, [remoteRecord({ remote: true }), nodeRecord])
    const original = readFileSync(hubTokensPath(home))
    const refused = await runHub({ home, port: 0, logger: quiet, secrets: { watch: false } })
    if (refused.ok) {
      hub = refused.data
      throw new Error('不应能启动')
    }
    const listed = (refused.error.details as { records: string[] }).records
    expect(JSON.stringify(listed) === JSON.stringify([remoteId])).toBe(true)
    // 使用者照说明：先备份，再把说明里列出的记录整条删掉。
    const backup = `${hubTokensPath(home)}.bak`
    copyFileSync(hubTokensPath(home), backup)
    const parsed = JSON.parse(original.toString('utf8')) as {
      version: number
      tokens: { id: string }[]
    }
    writeFileSync(
      hubTokensPath(home),
      JSON.stringify({ ...parsed, tokens: parsed.tokens.filter((t) => !listed.includes(t.id)) }),
    )
    const started = await runHub({ home, port: 0, logger: quiet, secrets: { watch: false } })
    if (!started.ok) throw new Error(started.error.code)
    hub = started.data
    expect(readFileSync(backup).equals(original)).toBe(true)
    const send = (token: string, path: string, body?: unknown) =>
      fetch(`${started.data.url}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
    const codeOf = async (res: Response) => {
      const doc = (await res.json()) as { error?: { code: string } }
      return [res.status, doc.error?.code ?? null] as const
    }
    // 原来因 remote 被拒的值：仍是 401。
    expect(await codeOf(await send(remoteSecret, '/v1/tasks'))).toEqual([401, 'unauthorized'])
    // 无关的节点令牌：在它本来允许的节点接口上照常成功（不是 scope_denied）。
    const registered = await send(nodeSecret, '/v1/nodes', {
      node_id: 'n-ok',
      hostname: 'h',
      version: '0',
      capabilities: ['executor:fake'],
    })
    expect(await codeOf(registered)).toEqual([200, null])
  })

  test('恢复指引：启动说明和文档都要求先备份、整条移除，都不出现只删字段或只去掉标注的做法', async () => {
    const home = await setupHome()
    writeRegistry(home, [remoteRecord({ remote: true })])
    const r = await runHub({ home, port: 0, logger: quiet, secrets: { watch: false } })
    if (r.ok) {
      hub = r.data
      throw new Error('不应能启动')
    }
    const doc = readFileSync(join(import.meta.dir, '..', '..', '..', 'docs', 'hub-auth.md'), 'utf8')
    const start = doc.indexOf('**远程令牌已移除**')
    expect(start).toBeGreaterThan(0)
    const section = doc.slice(start, doc.indexOf('\n- ', start + 1))
    const fieldOnly = /(删掉|删除|去掉|移除)(这个|该|那个)?(字段|标注)(后|再|即可|就)/
    expect([
      r.error.message.includes('备份'),
      r.error.message.includes('整条删掉'),
      fieldOnly.test(r.error.message),
      section.includes('备份'),
      section.includes('整条移除'),
      fieldOnly.test(section),
    ]).toEqual([true, true, false, true, true, false])
  })

  test('失败的断言不把凭据带进输出：故意失败的子进程夹具确实失败，两路输出里没有标记、明文和摘要', () => {
    const marker = `probe${randomBytes(8).toString('hex')}`
    const secret = `${BOUND_TOKEN_PREFIX}${marker}${'x'.repeat(43 - marker.length)}`
    const fixture = join(import.meta.dir, 'fixtures', 'token-leak-probe.ts')
    const r = spawnSync(process.execPath, [fixture], {
      env: { ...process.env, RAINDOWN_LEAK_PROBE_MARKER: marker },
      encoding: 'utf8',
      timeout: 60_000,
    })
    const out = `${r.stdout ?? ''}${r.stderr ?? ''}`
    expect([
      r.status !== 0,
      out.includes('Expected'),
      out.includes(marker),
      out.includes(secret),
      out.includes(sha256Hex(secret)),
    ]).toEqual([true, true, false, false, false])
  })

  test('token 文件损坏时中枢拒绝启动', async () => {
    const home = await setupHome()
    mkdirSync(raindownPaths(home).state, { recursive: true })
    writeFileSync(hubTokensPath(home), '{"version":1,"tokens":[{"id":"x"}]}')
    const r = await runHub({ home, port: 0, logger: { info() {}, warn() {} } })
    expect(r).toMatchObject({ ok: false, error: { code: 'invalid_hub_tokens' } })
  })

  test('最近使用时间在停止时落盘', async () => {
    const home = await setupHome()
    const opened = await openTokenStore(home, { flushMs: 60_000 })
    if (!opened.ok) throw new Error(opened.error.message)
    const issued = await opened.data.issue({ actor: 'node:n1' })
    if (!issued.ok) throw new Error(issued.error.message)
    expect(opened.data.authenticate(issued.data.secret)).toEqual({
      id: issued.data.token.id,
      actor: 'node:n1',
    })
    expect(opened.data.authenticate(`${issued.data.secret}x`)).toBeNull()
    await opened.data.close()
    const reopened = await openTokenStore(home)
    if (!reopened.ok) throw new Error(reopened.error.message)
    expect(reopened.data.list()[0]?.last_used_at).not.toBeNull()
    await reopened.data.close()
  })

  test('签发写盘失败：只撤下自己这条，并发签发不会把失败的记录复活', async () => {
    const home = await setupHome()
    const opened = await openTokenStore(home)
    if (!opened.ok) throw new Error(opened.error.message)
    const store = opened.data
    const kept = await store.issue({ actor: 'node:kept' })
    if (!kept.ok) throw new Error(kept.error.message)
    const state = raindownPaths(home).state
    chmodSync(state, 0o500)
    try {
      const [x, y] = await Promise.all([
        store.issue({ actor: 'node:x' }),
        store.issue({ actor: 'node:y' }),
      ])
      expect(x).toMatchObject({ ok: false, error: { code: 'hub_tokens_write_failed' } })
      expect(y).toMatchObject({ ok: false, error: { code: 'hub_tokens_write_failed' } })
      expect(store.list().map((t) => t.actor)).toEqual(['node:kept'])
      // 写盘失败的撤销仍在内存中生效。
      const revoked = await store.revoke(kept.data.token.id)
      expect(revoked).toMatchObject({ ok: false, error: { code: 'hub_tokens_write_failed' } })
      expect(store.authenticate(kept.data.secret)).toBeNull()
    } finally {
      chmodSync(state, 0o700)
      await store.close()
    }
  })
})

describe('节点身份的权限范围', () => {
  test('node: 绑定 token 只能访问节点协议接口与自己持有租约的任务', async () => {
    const { call, issue, leased, seq } = await start()
    const { secret } = await issue('node:n1')
    const as = { token: secret }
    // 只能代表自己注册与领取。
    const other = await call('/v1/nodes', {
      ...as,
      body: { node_id: 'n2', hostname: 'h', version: '0', capabilities: ['executor:fake'] },
    })
    expect(other).toMatchObject({ status: 403, body: { error: { code: 'scope_denied' } } })
    const mine = await leased('n1', as)
    const theirs = await leased('n3')
    // 只读自己持有租约的任务详情。
    expect((await call(`/v1/tasks/${mine.taskId}`, as)).status).toBe(200)
    const peek = await call(`/v1/tasks/${theirs.taskId}`, as)
    expect(peek).toMatchObject({ status: 403, body: { error: { code: 'scope_denied' } } })
    const before = await seq()
    for (const [path, body] of [
      ['/v1/tasks', undefined],
      ['/v1/tasks', contract],
      ['/v1/tasks', { ...contract, role: 'reviewer' }],
      [`/v1/tasks/${theirs.taskId}/cancel`, {}],
      [`/v1/tasks/${mine.taskId}/reply`, { block_seq: 1, kind: 'approve' }],
      ['/v1/hub/rebuild', {}],
      ['/v1/nodes', undefined],
      ['/v1/events', undefined],
      ['/v1/hub/tokens', undefined],
    ] as const) {
      const r = await call(path, { ...as, ...(body ? { body } : {}) })
      expect(r).toMatchObject({ status: 403, body: { error: { code: 'scope_denied' } } })
    }
    expect(await seq()).toBe(before)
    // 节点协议接口照常：续约自己的租约。
    const renewed = await call(`/v1/leases/${mine.lease.lease_id}/renew`, {
      ...as,
      body: { lease_token: mine.lease.lease_token },
    })
    expect(renewed.status).toBe(200)
  })

  test('隔离事实上报（mds 重置，4.5）：只能以自己的节点 id、只给自己领取过租约的任务', async () => {
    const { call, issue, leased } = await start()
    const { secret } = await issue('node:n1')
    const as = { token: secret }
    const mine = await leased('n1', as)
    const theirs = await leased('n3')
    const body = (taskId: string, id: string) => ({
      task_id: taskId,
      signal: { id, kind: 'mds_reset', files: ['mdsDirectory.db'] },
    })
    // 路径中的节点不是本身份：拒绝。
    const wrongPath = await call('/v1/nodes/n3/isolation-notices', {
      ...as,
      body: body(theirs.taskId, 'x-1'),
    })
    expect(wrongPath).toMatchObject({ status: 403, body: { error: { code: 'scope_denied' } } })
    // 本节点没有领取过的任务：拒绝。
    const notMine = await call('/v1/nodes/n1/isolation-notices', {
      ...as,
      body: body(theirs.taskId, 'x-2'),
    })
    expect(notMine.body).toMatchObject({ error: { code: 'scope_denied' } })
    // 自己领取过租约的任务：记录一次，同一 id 重复上报不重复记录。
    const first = await call('/v1/nodes/n1/isolation-notices', {
      ...as,
      body: body(mine.taskId, 'x-3'),
    })
    expect(first).toMatchObject({ status: 200, body: { data: { recorded: true } } })
    const again = await call('/v1/nodes/n1/isolation-notices', {
      ...as,
      body: body(mine.taskId, 'x-3'),
    })
    expect(again).toMatchObject({ status: 200, body: { data: { recorded: false } } })
    const events = (await call(`/v1/tasks/${mine.taskId}`, as)).body.data as {
      events: Array<{ type: string; actor: string; payload: { kind?: string } }>
    }
    expect(events.events.filter((e) => e.type === 'task.out_of_band')).toMatchObject([
      { actor: 'node:n1', payload: { kind: 'mds_reset' } },
    ])
    // 不合法的百分号编码：拒绝而不是 500（审查第二轮）。
    for (const path of ['/v1/nodes/%E0%A4%A/isolation-notices', '/v1/tasks/%E0%A4%A']) {
      const bad = await call(path, {
        ...as,
        ...(path.endsWith('notices') ? { body: body(mine.taskId, 'x-bad') } : {}),
      })
      expect({ path, status: bad.status }).toMatchObject({ path })
      expect(bad.status === 400 || bad.status === 403).toBe(true)
    }
    // 每个任务最多 50 条（审查第二轮）：已记 1 条，再记 49 条后拒绝。
    for (let i = 0; i < 49; i++) {
      const r = await call('/v1/nodes/n1/isolation-notices', {
        ...as,
        body: body(mine.taskId, `cap-${i}`),
      })
      expect(r.status).toBe(200)
    }
    const over = await call('/v1/nodes/n1/isolation-notices', {
      ...as,
      body: body(mine.taskId, 'cap-over'),
    })
    expect(over.body).toMatchObject({ error: { code: 'isolation_notice_limit' } })
  })

  test('本机节点：user token 不声明身份，注册与租约事件记为 node:<id>', async () => {
    const { leased, call } = await start()
    const { taskId } = await leased('local-1')
    const events = (await call(`/v1/tasks/${taskId}`)).body.data as {
      events: Array<{ type: string; actor: string }>
    }
    expect(events.events.find((e) => e.type === 'lease.granted')?.actor).toBe('node:local-1')
  })
})

describe('角色创建权限（config/roles 的 creatable_by）', () => {
  const writeRole = (home: string, name: string, extra = '') =>
    writeFileSync(
      join(home, 'config', 'roles', `${name}.yaml`),
      `name: ${name}\nexecutor: fake\nprompt: 测试\n${extra}`,
    )
  const denied = (actor: string, role: string) => ({
    status: 403,
    body: {
      error: {
        code: 'role_not_allowed',
        message: expect.stringContaining(`身份 ${actor} 不能创建执行配置 ${role} 的任务`),
        details: { role, actor },
      },
    },
  })
  let n = 0
  const body = (role: string) => ({ ...contract, role, idempotency_key: `k-role-${++n}` })

  test('默认模板：user 可以创建 dev；本机 AI 身份（如 reviewer 执行器）不能创建 dev，但能创建 reviewer 与 triage', async () => {
    const { call, seq } = await start()
    const user = await call('/v1/tasks', { body: body('dev') })
    expect(user).toMatchObject({ status: 201, body: { data: { task: { created_by: 'user' } } } })
    const before = await seq()
    for (const actor of ['reviewer', 'triage', 'remote:grok']) {
      expect(await call('/v1/tasks', { actor, body: body('dev') })).toMatchObject(
        denied(actor, 'dev'),
      )
    }
    expect(await seq()).toBe(before)
    // claude-sdk 执行器经 `raindown mcp --actor reviewer` 访问中枢，身份就是 reviewer。
    for (const role of ['reviewer', 'triage']) {
      const r = await call('/v1/tasks', { actor: 'reviewer', body: body(role) })
      expect(r).toMatchObject({
        status: 201,
        body: { data: { task: { created_by: 'reviewer', contract: { role } } } },
      })
    }
  })

  test('节点 token 仍然不能创建任务（scope_denied）', async () => {
    const { call, issue, seq } = await start()
    const node = (await issue('node:n1')).secret
    const before = await seq()
    for (const role of ['dev', 'reviewer']) {
      expect(await call('/v1/tasks', { token: node, body: body(role) })).toMatchObject({
        status: 403,
        body: { error: { code: 'scope_denied' } },
      })
    }
    expect(await seq()).toBe(before)
  })

  test('* 通配、精确匹配、前缀通配与字段缺省', async () => {
    const { home, call } = await start()
    writeRole(home, 'open', 'creatable_by: ["*"]\n')
    writeRole(home, 'exact', 'creatable_by: ["reviewer", "agent:claude"]\n')
    writeRole(home, 'remotes', 'creatable_by: ["remote:*"]\n')
    writeRole(home, 'nodes', 'creatable_by: ["node:*"]\n')
    writeRole(home, 'plain')
    for (const actor of ['codex', 'remote:grok', 'reviewer']) {
      expect((await call('/v1/tasks', { actor, body: body('open') })).status).toBe(201)
    }
    for (const actor of ['reviewer', 'agent:claude']) {
      expect((await call('/v1/tasks', { actor, body: body('exact') })).status).toBe(201)
    }
    for (const actor of ['Reviewer', 'agent:codex', 'triage']) {
      expect(await call('/v1/tasks', { actor, body: body('exact') })).toMatchObject(
        denied(actor, 'exact'),
      )
    }
    expect((await call('/v1/tasks', { actor: 'remote:grok', body: body('remotes') })).status).toBe(
      201,
    )
    expect(await call('/v1/tasks', { actor: 'codex', body: body('remotes') })).toMatchObject(
      denied('codex', 'remotes'),
    )
    // node:* 不匹配本机 AI 身份。
    expect(await call('/v1/tasks', { actor: 'reviewer', body: body('nodes') })).toMatchObject(
      denied('reviewer', 'nodes'),
    )
    // 字段缺省：只有 user。
    expect(await call('/v1/tasks', { actor: 'codex', body: body('plain') })).toMatchObject(
      denied('codex', 'plain'),
    )
    expect((await call('/v1/tasks', { body: body('plain') })).status).toBe(201)
  })

  test('未知角色：非 user 返回 422 unknown_role；user 沿用中枢不校验角色的原有行为', async () => {
    const { home, call, seq } = await start()
    writeRole(home, 'broken', 'creatable_by: "*"\n')
    const before = await seq()
    for (const role of ['designer', 'broken']) {
      expect(await call('/v1/tasks', { actor: 'codex', body: body(role) })).toMatchObject({
        status: 422,
        body: {
          error: {
            code: 'unknown_role',
            message: `执行配置 ${role} 未定义或加载失败，运行 raindown doctor 查看`,
            details: { role },
          },
        },
      })
    }
    expect(await seq()).toBe(before)
    expect((await call('/v1/tasks', { body: body('designer') })).status).toBe(201)
  })

  test('角色目录读取失败：返回 422 unknown_role，拒绝时不产生事件', async () => {
    const { home, call, seq } = await start()
    const roles = join(home, 'config/roles')
    rmSync(roles, { recursive: true })
    writeFileSync(roles, '用普通文件模拟无法读取目录')
    const before = await seq()
    expect(await call('/v1/tasks', { actor: 'reviewer', body: body('dev') })).toMatchObject({
      status: 422,
      body: {
        error: {
          code: 'unknown_role',
          message: '执行配置 dev 未定义或加载失败，运行 raindown doctor 查看',
        },
      },
    })
    expect(await seq()).toBe(before)
  })

  test('相对 cwd 在合同校验时返回 invalid_arguments，不产生事件', async () => {
    const { call, seq } = await start()
    const before = await seq()
    expect(await call('/v1/tasks', { body: { ...body('dev'), cwd: './repo' } })).toMatchObject({
      status: 400,
      body: {
        error: { code: 'invalid_arguments', details: [{ field: 'cwd', code: 'invalid_field' }] },
      },
    })
    expect(await seq()).toBe(before)
  })

  test('修改角色文件后下一次请求即生效，无需重启中枢', async () => {
    const { home, call } = await start()
    writeRole(home, 'later')
    expect(await call('/v1/tasks', { actor: 'codex', body: body('later') })).toMatchObject(
      denied('codex', 'later'),
    )
    writeRole(home, 'later', 'creatable_by: ["codex"]\n')
    expect((await call('/v1/tasks', { actor: 'codex', body: body('later') })).status).toBe(201)
  })

  test('幂等键：被拒绝的身份拿不到已有任务', async () => {
    const { call } = await start()
    const dev = { ...contract, role: 'dev', idempotency_key: 'k-shared' }
    expect((await call('/v1/tasks', { body: dev })).status).toBe(201)
    expect(await call('/v1/tasks', { actor: 'reviewer', body: dev })).toMatchObject(
      denied('reviewer', 'dev'),
    )
  })
})

describe('只有用户能做的操作', () => {
  test('AI 批准自己的审批请求：403 user_only，任务仍为 blocked(awaiting_approval)，不产生事件', async () => {
    const { call, seq, leased } = await start()
    const { taskId, lease } = await leased()
    const renewed = await call(`/v1/leases/${lease.lease_id}/renew`, {
      body: {
        lease_token: lease.lease_token,
        blocked: { reason: 'awaiting_approval', message: '要执行 git push' },
      },
    })
    expect(renewed.status).toBe(200)
    const before = await seq()
    const asked = askedSeq((await call(`/v1/tasks/${taskId}`)).body.data?.events as never)
    const r = await call(`/v1/tasks/${taskId}/reply`, {
      actor: 'codex',
      body: { block_seq: asked, kind: 'approve' },
    })
    expect(r).toMatchObject({ status: 403, body: { error: { code: 'user_only' } } })
    expect(await seq()).toBe(before)
    const shown = (await call(`/v1/tasks/${taskId}`)).body.data as {
      task: { status: string; blocked: { reason: string } }
    }
    expect(shown.task).toMatchObject({
      status: 'blocked',
      blocked: { reason: 'awaiting_approval' },
    })
    const byUser = await call(`/v1/tasks/${taskId}/reply`, {
      body: { block_seq: asked, kind: 'approve' },
    })
    expect(byUser.status).toBe(200)
  })

  test('托管任务不收卡住原因 claim_expired：建任务、续约、完成都 400，序号与租约不变', async () => {
    const { call, seq, leased } = await start()
    const before = await seq()
    const fake = { outcome: 'blocked', blocked_reason: 'claim_expired', message: 'test' }
    for (const inputs of [{ fake }, { fake: { outcome: 'done', resume: fake } }]) {
      const r = await call('/v1/tasks', { body: { ...contract, inputs } })
      expect(r).toMatchObject({ status: 400, body: { error: { code: 'invalid_arguments' } } })
    }
    expect(await seq()).toBe(before)
    const { taskId, lease } = await leased()
    const mid = await seq()
    const renewed = await call(`/v1/leases/${lease.lease_id}/renew`, {
      body: {
        lease_token: lease.lease_token,
        blocked: { reason: 'claim_expired', message: '冒充到期' },
      },
    })
    expect(renewed).toMatchObject({ status: 400, body: { error: { code: 'invalid_arguments' } } })
    const completed = await call(`/v1/leases/${lease.lease_id}/complete`, {
      body: {
        lease_token: lease.lease_token,
        outcome: 'blocked',
        blocked_reason: 'claim_expired',
        message: '冒充到期',
      },
    })
    expect(completed).toMatchObject({ status: 400, body: { error: { code: 'invalid_arguments' } } })
    expect(await seq()).toBe(mid)
    const shown = (await call(`/v1/tasks/${taskId}`)).body.data as { task: { status: string } }
    expect(shown.task.status).toBe('running')
    // 租约仍有效：普通原因照常成功。
    const ok = await call(`/v1/leases/${lease.lease_id}/complete`, {
      body: {
        lease_token: lease.lease_token,
        outcome: 'blocked',
        blocked_reason: 'question',
        message: '要问一句',
      },
    })
    expect(ok.status).toBe(200)
    const after = (await call(`/v1/tasks/${taskId}`)).body.data as {
      task: { status: string; blocked: { reason: string } }
    }
    expect(after.task).toMatchObject({ status: 'blocked', blocked: { reason: 'question' } })
  })

  test('重建投影与 token 管理：AI 身份返回 user_only', async () => {
    const { call, seq } = await start()
    const before = await seq()
    const attempts = [
      { path: '/v1/hub/rebuild', body: {} },
      { path: '/v1/hub/tokens', body: { actor: 'node:x1' } },
      { path: '/v1/hub/tokens' },
      { path: '/v1/hub/tokens/tok_000000000000/revoke', body: {} },
    ]
    for (const { path, ...o } of attempts) {
      const r = await call(path, { actor: 'codex', ...o })
      expect(r).toMatchObject({ status: 403, body: { error: { code: 'user_only' } } })
    }
    expect(await seq()).toBe(before)
    expect(((await call('/v1/hub/tokens')).body.data as { tokens: unknown[] }).tokens).toEqual([])
    expect((await call('/v1/hub/rebuild', { body: {} })).status).toBe(200)
  })
})
