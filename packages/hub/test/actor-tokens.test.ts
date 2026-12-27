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
import { hubTokensPath, openTokenStore, type RunningHub, runHub, sha256Hex } from '../src/index.ts'
import { askedSeq } from './asked-seq.ts'
import { boundId, boundRecord, boundSecret, writeRegistry } from './roles-fixtures.ts'

/** 以前给节点签发的令牌（以及更早的普通绑定）的前缀；现在不再签发，登记记录照读。 */
const BOUND_TOKEN_PREFIX = 'fht_'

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
  /** 建一张交付任务并由本人领下、停在提问。 */
  const asked = async () => {
    const created = await call('/v1/delivery-tasks', { body: contract })
    const taskId = (created.body.data as { task: { id: string } }).task.id
    const claim = (await call(`/v1/tasks/${taskId}/claim`, { body: {} })).body.data as {
      claim: { claim_id: string }
    }
    const r = await call(`/v1/tasks/${taskId}/report`, {
      body: {
        claim_id: claim.claim.claim_id,
        status: 'question',
        summary: '要定分支',
        question: '用哪个分支？',
        options: [
          { label: '主分支', description: '直接用' },
          { label: '新分支', description: '另开' },
        ],
        recommended: '主分支',
      },
    })
    expect(r.body).toMatchObject({ ok: true })
    return taskId
  }
  return { home, call, seq, asked, userToken }
}

const contract = { goal: '测试', workspace: 'ws/demo' }

describe('Token 认证（hub-daemon 增量）', () => {
  test('缺少 token：401 unauthorized', async () => {
    const { call } = await start()
    const r = await call('/v1/tasks', { token: null })
    expect(r).toMatchObject({ status: 401, body: { error: { code: 'unauthorized' } } })
  })

  test('user token：不声明为 user，可降级声明 AI 身份', async () => {
    const { call } = await start()
    const a = await call('/v1/delivery-tasks', { body: contract })
    expect(a.body.data).toMatchObject({ task: { created_by: 'user' } })
    // 降级成 AI 身份后能读，不能替本人建任务。
    expect((await call('/v1/tasks', { actor: 'codex' })).status).toBe(200)
    const b = await call('/v1/delivery-tasks', { actor: 'codex', body: contract })
    expect(b).toMatchObject({ status: 403, body: { error: { code: 'user_only' } } })
  })

  test('user token 不能声明保留身份（不区分大小写）、node:* 或 key:*，不产生事件', async () => {
    const { call, seq } = await start()
    const before = await seq()
    for (const actor of [
      'hub',
      'HUB',
      'Scheduler',
      'POLICY',
      'unknown',
      'USER',
      'node:n1',
      'Node:n1',
      'Key:dev',
    ]) {
      const r = await call('/v1/delivery-tasks', { actor, body: contract })
      expect(r).toMatchObject({ status: 403, body: { error: { code: 'reserved_actor' } } })
    }
    expect(await seq()).toBe(before)
  })

  test('角色身份 role:* 不能声明（不区分大小写）：有键无键都在写入前 403 reserved_actor，不产生事件', async () => {
    const { call, seq } = await start()
    const before = await seq()
    for (const actor of ['role:writer', 'ROLE:writer', 'Role:reviewer']) {
      for (const key of [undefined, 'plain-key']) {
        const r = await call('/v1/delivery-tasks', {
          actor,
          body: { ...contract, ...(key ? { idempotency_key: key } : {}) },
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

  test('绑定 token 冒充用户：403 actor_mismatch，不产生任何事件', async () => {
    // 普通本机绑定是登记表里的历史记录（现行签发已不能生成，add-bot-access D5）。
    const { call, seq } = await start({ registry: [boundRecord(1, 'grok')] })
    const secret = boundSecret(1)
    // 正向对照：不声明身份时能认证。
    expect((await call('/v1/tasks', { token: secret })).status).toBe(200)
    const before = await seq()
    for (const actor of ['user', 'codex']) {
      const r = await call('/v1/delivery-tasks', { token: secret, actor, body: contract })
      expect(r).toMatchObject({ status: 403, body: { error: { code: 'actor_mismatch' } } })
    }
    expect(await seq()).toBe(before)
  })

  test('以前给节点签发的令牌：能列出、能撤销；撤销前不论声明什么身份、调哪个接口都 403 scope_denied，不产生事件', async () => {
    const { call, seq } = await start({ registry: [boundRecord(2, 'node:n1')] })
    const secret = boundSecret(2)
    const task = await call('/v1/delivery-tasks', { body: contract })
    const taskId = (task.body.data as { task: { id: string } }).task.id
    const before = await seq()
    for (const [path, body] of [
      ['/v1/tasks', undefined],
      ['/v1/delivery-tasks', contract],
      [`/v1/tasks/${taskId}`, undefined],
      [`/v1/tasks/${taskId}/claim`, {}],
      [`/v1/tasks/${taskId}/cancel`, {}],
      ['/v1/inbox', undefined],
      ['/v1/events', undefined],
      ['/v1/hub/rebuild', {}],
      ['/v1/hub/tokens', undefined],
    ] as const) {
      for (const actor of [undefined, 'node:n1', 'user']) {
        const r = await call(path, {
          token: secret,
          ...(actor ? { actor } : {}),
          ...(body ? { body } : {}),
        })
        expect([path, actor, r.status, r.body.error?.code]).toEqual([
          path,
          actor,
          403,
          'scope_denied',
        ])
      }
    }
    expect(await seq()).toBe(before)
    const listed = (await call('/v1/hub/tokens')).body.data
    expect(listed).toMatchObject({ tokens: [{ id: boundId(2), actor: 'node:n1' }] })
    expect((await call(`/v1/hub/tokens/${boundId(2)}/revoke`, { body: {} })).status).toBe(200)
    expect((await call('/v1/tasks', { token: secret })).status).toBe(401)
  })

  test('撤销后立即失效：401 unauthorized；list 显示撤销与最近使用时间', async () => {
    const { call } = await start({ registry: [boundRecord(1, 'grok')] })
    const secret = boundSecret(1)
    expect((await call('/v1/tasks', { token: secret })).status).toBe(200)
    const revoked = await call(`/v1/hub/tokens/${boundId(1)}/revoke`, { body: {} })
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
    const { home, call } = await start({
      registry: [boundRecord(1, 'grok'), boundRecord(3, 'codex')],
    })
    await call(`/v1/hub/tokens/${boundId(3)}/revoke`, { body: {} })
    const path = hubTokensPath(home)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    const text = readFileSync(path, 'utf8')
    expect([1, 3].map((n) => text.includes(boundSecret(n)))).toEqual([false, false])
    expect(text.includes(sha256Hex(boundSecret(1)))).toBe(true)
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
    const list = (n: number) =>
      fetch(`${again.data.url}/v1/tasks`, {
        headers: { Authorization: `Bearer ${boundSecret(n)}` },
      })
    expect((await list(1)).status).toBe(200)
    expect((await list(3)).status).toBe(401)
  })

  test('没有普通签发：POST /v1/hub/tokens 不存在，不写登记表', async () => {
    const { home, call } = await start()
    const r = await call('/v1/hub/tokens', { body: { actor: 'node:n1' } })
    expect(r).toMatchObject({ status: 404, body: { error: { code: 'not_found' } } })
    expect(existsSync(hubTokensPath(home))).toBe(false)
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

  test('照说明恢复后旧凭据仍无效：备份并整条删掉远程令牌记录后启动成功，原来的值 401，无关的节点令牌照样认得出', async () => {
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
    const send = (token: string, path: string) =>
      fetch(`${started.data.url}${path}`, { headers: { Authorization: `Bearer ${token}` } })
    const codeOf = async (res: Response) => {
      const doc = (await res.json()) as { error?: { code: string } }
      return [res.status, doc.error?.code ?? null] as const
    }
    // 原来因 remote 被拒的值：仍是 401。
    expect(await codeOf(await send(remoteSecret, '/v1/tasks'))).toEqual([401, 'unauthorized'])
    // 无关的节点令牌：记录还在、认得出是停用的节点令牌（不是 401）。
    expect(await codeOf(await send(nodeSecret, '/v1/tasks'))).toEqual([403, 'scope_denied'])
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
    writeRegistry(home, [boundRecord(1, 'grok')])
    const opened = await openTokenStore(home, { flushMs: 60_000 })
    if (!opened.ok) throw new Error(opened.error.message)
    expect(opened.data.authenticate(boundSecret(1))).toEqual({ id: boundId(1), actor: 'grok' })
    expect(opened.data.authenticate(`${boundSecret(1)}x`)).toBeNull()
    await opened.data.close()
    const reopened = await openTokenStore(home)
    if (!reopened.ok) throw new Error(reopened.error.message)
    expect(reopened.data.list()[0]?.last_used_at).not.toBeNull()
    await reopened.data.close()
  })

  test('撤销写盘失败：报失败，但在内存中立即生效', async () => {
    const home = await setupHome()
    writeRegistry(home, [boundRecord(1, 'grok')])
    const opened = await openTokenStore(home)
    if (!opened.ok) throw new Error(opened.error.message)
    const store = opened.data
    const state = raindownPaths(home).state
    chmodSync(state, 0o500)
    try {
      const revoked = await store.revoke(boundId(1))
      expect(revoked).toMatchObject({ ok: false, error: { code: 'hub_tokens_write_failed' } })
      expect(store.authenticate(boundSecret(1))).toBeNull()
    } finally {
      chmodSync(state, 0o700)
      await store.close()
    }
  })
})

describe('只有用户能做的操作', () => {
  test('AI 替本人答复提问：403 user_only，任务仍停在提问，不产生事件；本人能答', async () => {
    const { call, seq, asked } = await start()
    const taskId = await asked()
    const before = await seq()
    const block_seq = askedSeq((await call(`/v1/tasks/${taskId}`)).body.data?.events as never)
    const reply = (actor?: string) =>
      call(`/v1/tasks/${taskId}/reply`, {
        ...(actor ? { actor } : {}),
        body: { block_seq, text: '主分支' },
      })
    expect(await reply('codex')).toMatchObject({
      status: 403,
      body: { error: { code: 'user_only' } },
    })
    expect(await seq()).toBe(before)
    expect((await call(`/v1/tasks/${taskId}`)).body.data).toMatchObject({
      task: { status: 'blocked', blocked: { reason: 'question' } },
    })
    expect((await reply()).status).toBe(200)
  })

  test('重建投影与 token 管理：AI 身份返回 user_only', async () => {
    const { call, seq } = await start()
    const before = await seq()
    const attempts = [
      { path: '/v1/hub/rebuild', body: {} },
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
