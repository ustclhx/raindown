import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  getEntry,
  initRaindownHome,
  KB_SIMILAR_NOTE,
  ok,
  type Principal,
  queryIndex,
  searchIndex,
} from '@raindown/core'
import { internalHeaderOf, tempHome, writeKbFile, writeText } from '../../core/test/helpers.ts'
import { createHubApp } from '../src/app.ts'
import { createKbRoutes } from '../src/kb/index.ts'
import type { HubTokenStore } from '../src/server/tokens.ts'
import { roleSecret } from './roles-fixtures.ts'

interface Doc {
  ok: boolean
  data: { results: { id: string }[]; body: string } & Record<string, unknown>
  error: { code: string; message: string }
}

/**
 * 任务绑定的 kb 读取路由（add-worker-credential-isolation 2.1、D3）：令牌种类、workspace 可见范围、
 * 参数校验。鉴权中间件的各类令牌用替身，路由本身用真实的 core 实现与临时 home。
 */

const USER = 'user-fixture'
const TASK = 'fls_fixture-task'
const TASK_XUANXUE = 'fls_fixture-other-ws'
const BOUND = 'fht_fixture'
const NODE = 'fht_fixture-node'

let home: string
let app: ReturnType<typeof createHubApp>

const taskCaller = (workspace: string) => ({
  actor: 'dev',
  task_id: 't1',
  workspace,
  lease_id: 'l1',
  attempt: 1,
})

const repo = (title: string, summary: string, workspace: string): Record<string, unknown> =>
  internalHeaderOf('resource', { resource_kind: 'repo', title, summary, workspace })

beforeAll(async () => {
  home = tempHome('raindown-kb-routes-')
  const r = await initRaindownHome(home)
  if (!r.ok) throw new Error(r.error.message)
  writeKbFile(home, 'internal/ganzhi.md', {
    type: 'note',
    title: '干支日 概念',
    summary: '全局概念',
  })
  writeKbFile(
    home,
    'internal/repos/res.md',
    repo('干支日 仓库甲', '本 workspace 的仓库', 'ws/product-res'),
  )
  writeKbFile(
    home,
    'internal/repos/xuanxue.md',
    repo('干支日 仓库乙', '别的 workspace 的仓库', 'ws/xuanxue-saas'),
  )
  // 格式不合法的条目一律不可见（归属是数组、对象、空、含换行，资源缺 workspace）。
  writeKbFile(home, 'internal/mixed.md', {
    ...repo('干支日 产品', '归属不一致的条目按不可见处理', 'ws/product-res'),
    workspace: ['ws/product-res', 'ws/xuanxue-saas'],
  })
  writeKbFile(home, 'internal/bad-owner.md', {
    type: 'note',
    title: '干支日 坏归属',
    summary: '归属不是字符串',
    workspace: { nested: true },
  })
  const { workspace: _drop, ...ownerless } = repo('无归属 仓库', '资源类型缺少 workspace', 'ws/x')
  writeKbFile(home, 'internal/repos/ownerless.md', ownerless)
  writeKbFile(home, 'internal/null-owner.md', {
    type: 'note',
    title: '无归属 空 workspace',
    summary: 'workspace 为 null',
    workspace: null,
  })
  writeKbFile(home, 'internal/newline-owner.md', {
    type: 'note',
    title: '无归属 换行 workspace',
    summary: 'workspace 含换行',
    workspace: 'ws/xuanxue-saas\nws/product-res',
  })
  // 旧格式与外部调研：不出现在任何读取里。
  writeKbFile(home, 'concepts/legacy.md', {
    type: 'concept',
    title: '干支日 旧格式',
    summary: '旧',
  })
  writeKbFile(home, 'research/product-res/r-0123456789ab.md', {
    type: 'note',
    title: '干支日 外部调研',
    summary: '调研',
    workspace: 'ws/product-res',
  })
  writeText(
    join(home, 'brain', 'journal', '2026-11-01.md'),
    [
      '# 2026-11-01',
      '',
      '## 09:00:00 · codex · ws/product-res',
      '',
      '本 workspace 记录：干支日 进展',
      '',
      '## 10:00:00 · codex · ws/xuanxue-saas',
      '',
      '别的 workspace 记录：机密排期',
      '',
      '## 11:00:00 · user',
      '',
      '未标 workspace 的记录',
      '',
    ].join('\n'),
  )
  writeText(
    join(home, 'brain', 'journal', '2026-11-02.md'),
    '# 2026-11-02\n\n## 09:00:00 · codex · ws/xuanxue-saas\n\n只属于别的 workspace：干支日 秘密\n',
  )
  app = createHubApp({
    token: USER,
    tokens: {
      authenticate: (t: string) =>
        t === BOUND
          ? { id: 'tok_a', actor: 'codex' }
          : t === NODE
            ? { id: 'tok_b', actor: 'node:n1' }
            : null,
    } as unknown as HubTokenStore,
    taskTokens: {
      authenticate: (t) =>
        t === TASK
          ? taskCaller('ws/product-res')
          : t === TASK_XUANXUE
            ? taskCaller('ws/xuanxue-saas')
            : null,
    },
    mount: [{ path: '/', app: createKbRoutes({ home }) }],
  })
})

afterAll(() => rmSync(dirname(home), { recursive: true, force: true }))

async function call(path: string, body: unknown, token = TASK, actor?: string) {
  const res = await app.request(path, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(actor ? { 'X-Raindown-Actor': actor } : {}),
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
  return { status: res.status, doc: (await res.json()) as Doc }
}

const ids = (doc: Doc) => doc.data.results.map((r) => r.id)

describe('令牌种类', () => {
  test.each([
    ['user 令牌', USER, undefined],
    ['user 令牌降级为 AI', USER, 'dev'],
    ['绑定令牌', BOUND, undefined],
    ['节点令牌', NODE, undefined],
  ])('%s 被拒绝', async (_name, token, actor) => {
    for (const path of ['/v1/kb/search', '/v1/kb/get', '/v1/kb/query']) {
      const body =
        path === '/v1/kb/search'
          ? { query: '干支日' }
          : path === '/v1/kb/get'
            ? { id: 'internal/ganzhi' }
            : { filters: ['type=note'] }
      const { status, doc } = await call(path, body, token, actor)
      expect(status).toBe(403)
      expect(doc).toMatchObject({ ok: false, error: { code: 'scope_denied' } })
    }
  })

  test('不认识或已失效的令牌 401', async () => {
    const { status, doc } = await call('/v1/kb/search', { query: '干支日' }, 'fls_unknown')
    expect(status).toBe(401)
    expect(doc.error.code).toBe('unauthorized')
  })

  test('任务令牌不能声明别的身份', async () => {
    const { status, doc } = await call('/v1/kb/search', { query: '干支日' }, TASK, 'user')
    expect(status).toBe(403)
    expect(doc.error.code).toBe('actor_mismatch')
  })
})

/** `ws/product-res` 看得到的知识（全局的一条、它自己的一条）。 */
const VISIBLE = ['internal/ganzhi', 'internal/repos/res']

const noScore = (results: readonly object[]) => results.map((r) => ({ ...r, score: undefined }))

describe('可见范围', () => {
  test('search：只返回本 workspace 与 global；结果与不过滤的同一实现在可见条目上一致', async () => {
    const { status, doc } = await call('/v1/kb/search', { query: '干支日' })
    expect(status).toBe(200)
    expect(ids(doc).sort()).toEqual(
      ['internal/ganzhi', 'journal/2026-11-01', 'internal/repos/res'].sort(),
    )
    const full = await searchIndex(home, { query: '干支日' })
    if (!full.ok) throw new Error(full.error.message)
    // 没有被过滤的条目与 CLI（同一实现、不带可见范围）相同，顺序也相同；分数只按各自看得到的内容算，不比。
    const visible = new Set(['internal/ganzhi', 'internal/repos/res'])
    expect(noScore(doc.data.results.filter((r) => visible.has(r.id)))).toEqual(
      noScore(full.data.results.filter((r) => visible.has(r.id))),
    )
    // 别的 workspace 的令牌看到另一半。
    const other = await call('/v1/kb/search', { query: '干支日' }, TASK_XUANXUE)
    expect(ids(other.doc).sort()).toEqual(
      ['internal/ganzhi', 'journal/2026-11-02', 'internal/repos/xuanxue'].sort(),
    )
  })

  test('search：journal 中别的 workspace 的记录不参与匹配，也不出现在片段中', async () => {
    // 长短两种写法都一样：没有对上的，列出来的只是看得到的知识里意思相近的，没有那天的日志。
    for (const query of ['机密排期', '机密']) {
      const secret = await call('/v1/kb/search', { query })
      expect(ids(secret.doc).sort()).toEqual(VISIBLE)
      expect(secret.doc.data.note).toBe(KB_SIMILAR_NOTE)
      expect(JSON.stringify(secret.doc)).not.toContain('机密')
    }
    const own = await call('/v1/kb/search', { query: '进展' })
    expect(ids(own.doc).filter((id) => id.startsWith('journal/'))).toEqual(['journal/2026-11-01'])
    expect(JSON.stringify(own.doc)).not.toContain('机密')
  })

  test('search：过滤后仍能取满 limit', async () => {
    const { doc } = await call('/v1/kb/search', { query: '干支日', limit: 2 })
    expect(doc.data.results).toHaveLength(2)
  })

  test('query：别的 workspace 的条目不返回', async () => {
    const all = await call('/v1/kb/query', { filters: ['type=resource'] })
    expect(ids(all.doc)).toEqual(['internal/repos/res'])
    const other = await call('/v1/kb/query', { filters: ['workspace=ws/xuanxue-saas'] })
    expect(ids(other.doc)).toEqual([])
    const local = await queryIndex(home, ['type=resource', 'workspace=ws/product-res'])
    const viaHub = await call('/v1/kb/query', {
      filters: ['type=resource', 'workspace=ws/product-res'],
    })
    expect(viaHub.doc.data as unknown).toEqual(local.ok ? local.data : undefined)
  })

  test('get：别的 workspace 的条目与不存在的条目返回同样的 not_found', async () => {
    const own = await call('/v1/kb/get', { id: 'internal/repos/res' })
    const local = await getEntry(home, 'internal/repos/res')
    expect(own.doc.data as unknown).toEqual(local.ok ? local.data : undefined)
    // 非本人拿公开视图：没有原始头部、文件路径和摘要值；本人读到完整记录。
    const ownerOnly = ['raw_header', 'file', 'digest'].filter((k) => k in (own.doc.data as object))
    expect(ownerOnly).toEqual([])
    const owner = await getEntry(home, 'internal/repos/res', { kind: 'user' })
    const ownerHasRaw = owner.ok && 'raw_header' in owner.data
    expect(ownerHasRaw).toBe(true)
    for (const id of ['internal/repos/xuanxue', 'internal/mixed', 'internal/bad-owner']) {
      const hidden = await call('/v1/kb/get', { id })
      expect(hidden.status).toBe(404)
      expect(hidden.doc.error).toMatchObject({ code: 'not_found', message: `未找到条目：${id}` })
      const missing = await call('/v1/kb/get', { id: `${id}-missing` })
      expect(missing.status).toBe(404)
      expect(missing.doc.error.message).toBe(`未找到条目：${id}-missing`)
    }
  })

  test('get：journal 只保留可见记录', async () => {
    const { doc } = await call('/v1/kb/get', { id: 'journal/2026-11-01' })
    expect(doc.data.body).toContain('本 workspace 记录')
    expect(doc.data.body).toContain('未标 workspace 的记录')
    expect(doc.data.body).not.toContain('机密排期')
  })

  test('get：没有可见记录的 journal 与不存在的日期一样返回 not_found（M1）', async () => {
    const hidden = await call('/v1/kb/get', { id: 'journal/2026-11-02' })
    expect(hidden.status).toBe(404)
    expect(hidden.doc.error.message).toBe('未找到条目：journal/2026-11-02')
    const missing = await call('/v1/kb/get', { id: 'journal/2026-11-03' })
    expect(missing.status).toBe(404)
    expect(missing.doc.error.message).toBe('未找到条目：journal/2026-11-03')
  })

  test('L1：缺少 owner 的资源条目与 owner 为空的条目不可见', async () => {
    for (const id of [
      'internal/repos/ownerless',
      'internal/null-owner',
      'internal/newline-owner',
    ]) {
      expect((await call('/v1/kb/get', { id })).status).toBe(404)
    }
    const { doc } = await call('/v1/kb/search', { query: '无归属' })
    expect(ids(doc).sort()).toEqual(VISIBLE)
    expect(doc.data.note).toBe(KB_SIMILAR_NOTE)
    expect(JSON.stringify(doc)).not.toContain('无归属')
  })
})

describe('检索在大量别的 workspace 条目时（M2）', () => {
  /** 有 300 条别人的条目和 9 天别人的日志；`alone` 里只有看得到的那 30 条。 */
  let bulk: string
  let alone: string
  const fill = async (others: boolean) => {
    const bulk = tempHome('raindown-kb-bulk-')
    const r = await initRaindownHome(bulk)
    if (!r.ok) throw new Error(r.error.message)
    for (let i = 0; others && i < 300; i++) {
      writeKbFile(
        bulk,
        `internal/repos/other-${String(i).padStart(3, '0')}.md`,
        repo(`批量词 别的仓库 ${i}`, '别的 workspace', 'ws/xuanxue-saas'),
      )
    }
    for (let i = 0; i < 30; i++) {
      writeKbFile(bulk, `internal/own-${String(i).padStart(2, '0')}.md`, {
        type: 'note',
        title: `批量词 笔记 ${i}`,
        summary: '全局',
      })
    }
    for (let d = 1; others && d <= 9; d++) {
      writeText(
        join(bulk, 'brain', 'journal', `2026-10-0${d}.md`),
        `# 2026-10-0${d}\n\n## 09:00:00 · codex · ws/xuanxue-saas\n\n批量词 别人的日志\n`,
      )
    }
    return bulk
  }
  beforeAll(async () => {
    ;[bulk, alone] = await Promise.all([fill(true), fill(false)])
  })
  afterAll(() => {
    for (const h of [bulk, alone]) rmSync(dirname(h), { recursive: true, force: true })
  })
  const searchIn = async (h: string, body: object) => {
    const res = await createHubApp({
      taskTokens: {
        authenticate: (t: string) => (t === TASK ? taskCaller('ws/product-res') : null),
      },
      mount: [{ path: '/', app: createKbRoutes({ home: h }) }],
    }).request('/v1/kb/search', {
      method: 'POST',
      headers: { Authorization: `Bearer ${TASK}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    return res.text()
  }

  test('取满 limit；返回与库里根本没有别人的条目时逐字节相同', async () => {
    for (const query of ['批量词', '批量']) {
      const text = await searchIn(bulk, { query, limit: 25 })
      expect((JSON.parse(text) as Doc).data.results).toHaveLength(25)
      expect(text).toBe(await searchIn(alone, { query, limit: 25 }))
    }
  })

  test('只剩别人的 journal 时不返回，也不泄露内容', async () => {
    const text = await searchIn(bulk, { query: '别人的日志' })
    expect(ids(JSON.parse(text) as Doc).filter((id) => !id.startsWith('internal/own-'))).toEqual([])
    expect(text).not.toContain('别人的日志')
    expect(text).toBe(await searchIn(alone, { query: '别人的日志' }))
  })
})

describe('参数校验', () => {
  test.each([
    ['/v1/kb/search', { query: 'x'.repeat(501) }],
    ['/v1/kb/search', { query: '干支日', limit: 101 }],
    ['/v1/kb/search', { query: '   ' }],
    ['/v1/kb/search', '不是 JSON'],
    ['/v1/kb/get', { id: '../config/hub' }],
    ['/v1/kb/get', { id: '/etc/passwd' }],
    ['/v1/kb/get', { id: 'notes/../../state/hub' }],
    ['/v1/kb/get', { id: 'notes\\x' }],
    ['/v1/kb/get', { id: '.hidden/x' }],
    ['/v1/kb/get', { id: 'x'.repeat(513) }],
    ['/v1/kb/query', { filters: Array.from({ length: 21 }, () => 'type=resource') }],
  ])('%s %j → 400', async (path, body) => {
    const { status, doc } = await call(path, body)
    expect(status).toBe(400)
    expect(doc.error.code).toBe('invalid_arguments')
  })

  test('L3：空条件与本地一致，返回 invalid_filter', async () => {
    const local = await queryIndex(home, [])
    expect(local.ok ? undefined : local.error.code).toBe('invalid_filter')
    for (const filters of [[], ['type']]) {
      const { status, doc } = await call('/v1/kb/query', { filters })
      expect(status).toBe(400)
      expect(doc.error.code).toBe('invalid_filter')
    }
  })

  test('L4：过大的请求体被拒绝（Content-Length 声明超限、或实际字节超限）', async () => {
    const { status } = await call('/v1/kb/search', { query: '干支日', pad: 'x'.repeat(40_000) })
    expect(status).toBe(400)
    // Content-Length 声明很小，但实际是超限的流式请求体：边读边计数仍然拒绝。
    const big = new TextEncoder().encode(
      JSON.stringify({ query: '干支日', pad: '字'.repeat(20_000) }),
    )
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < big.length; i += 4096) controller.enqueue(big.slice(i, i + 4096))
        controller.close()
      },
    })
    const res = await app.request(
      new Request('http://localhost/v1/kb/search', {
        method: 'POST',
        headers: { Authorization: `Bearer ${TASK}`, 'Content-Type': 'application/json' },
        body: stream,
        // 流式请求体需要 duplex: half
        duplex: 'half',
      }),
    )
    expect(res.status).toBe(400)
    for (const length of ['abc', String(64 * 1024)]) {
      const r = await app.request('/v1/kb/search', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${TASK}`,
          'Content-Type': 'application/json',
          'Content-Length': length,
        },
        body: JSON.stringify({ query: '干支日' }),
      })
      expect(r.status).toBe(400)
    }
  })
})

describe('角色凭据（add-role-claims 4.5）', () => {
  const ROLE_TOKEN = roleSecret(2)
  let roleApp: ReturnType<typeof createHubApp>
  const principal = (workspaces: string[]): Principal => ({
    id: 'bot',
    name: '自动评审',
    kind: 'automated',
    owner: 'user',
    workspaces,
    can: [],
    reads_external: false,
    claim_minutes: 120,
  })
  let workspaces = ['ws/product-res', 'ws/global']
  const roleIdentity = {
    id: 'tok_000000000002',
    actor: 'role:bot',
    role: { id: 'bot', kind: 'automated' as const, delegate: false },
  }
  beforeAll(() => {
    roleApp = createHubApp({
      token: USER,
      tokens: {
        authenticate: (t: string) => (t === ROLE_TOKEN ? roleIdentity : null),
        active: (id: string) => (id === roleIdentity.id ? roleIdentity : null),
      } as unknown as HubTokenStore,
      principals: async () => ok(principal(workspaces)),
      taskTokens: {
        authenticate: (t: string) => (t === TASK ? taskCaller('ws/product-res') : null),
      },
      mount: [{ path: '/', app: createKbRoutes({ home }) }],
    })
  })
  const roleCall = async (path: string, body: unknown, token = ROLE_TOKEN) => {
    const res = await roleApp.request(path, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    return {
      status: res.status,
      text: await res.text(),
      headers: Object.fromEntries(
        ['content-type', 'content-length'].map((h) => [h, res.headers.get(h) ?? '']),
      ),
    }
  }

  test('检索按角色的项目过滤、不命中日志；请求里带 source 被忽略', async () => {
    workspaces = ['ws/product-res', 'ws/global']
    for (const body of [
      { query: '干支日' },
      { query: '干支日', source: 'task' },
      { query: '干支日', source: 'task', workspaces: ['ws/xuanxue-saas'] },
    ]) {
      const r = await roleCall('/v1/kb/search', body)
      expect(r.status).toBe(200)
      const doc = JSON.parse(r.text) as Doc
      expect(ids(doc).sort()).toEqual(['internal/ganzhi', 'internal/repos/res'])
    }
    // 同一组项目的派工令牌照旧命中日志。
    const task = await roleCall('/v1/kb/search', { query: '干支日' }, TASK)
    expect(ids(JSON.parse(task.text) as Doc)).toContain('journal/2026-11-01')
    // 日志专有的内容：角色一条也搜不到。
    const progress = await roleCall('/v1/kb/search', { query: '进展' })
    expect(ids(JSON.parse(progress.text) as Doc).sort()).toEqual(VISIBLE)
    expect(progress.text).not.toContain('进展')
  })

  test('直接读：同一个编号在写入前（不存在）与写入后（看不到）各读一次，状态、正文、响应头相同', async () => {
    workspaces = ['ws/product-res', 'ws/global']
    // 看得到的条目照常读到，内容与本地实现相同。
    const own = await roleCall('/v1/kb/get', { id: 'internal/repos/res' })
    expect(own.status).toBe(200)
    const local = await getEntry(home, 'internal/repos/res')
    expect(JSON.parse(own.text).data).toEqual(local.ok ? local.data : undefined)
    const cases: [string, () => void][] = [
      [
        'internal/repos/later-other',
        () =>
          writeKbFile(
            home,
            'internal/repos/later-other.md',
            repo('后写 别的项目仓库', '别的项目', 'ws/xuanxue-saas'),
          ),
      ],
      [
        'internal/later-bad-owner',
        () =>
          writeKbFile(home, 'internal/later-bad-owner.md', {
            type: 'note',
            title: '后写 坏归属',
            summary: '归属无法判定',
            workspace: null,
          }),
      ],
      [
        'journal/2026-11-05',
        () =>
          writeText(
            join(home, 'brain', 'journal', '2026-11-05.md'),
            '# 2026-11-05\n\n## 09:00:00 · codex · ws/product-res\n\n本项目的日志也读不到\n',
          ),
      ],
      [
        'journal/2026-11-06',
        () =>
          writeText(
            join(home, 'brain', 'journal', '2026-11-06.md'),
            '# 2026-11-06\n\n## 09:00:00 · codex · ws/xuanxue-saas\n\n别的项目的日志\n',
          ),
      ],
    ]
    for (const [id, write] of cases) {
      const before = await roleCall('/v1/kb/get', { id })
      expect([id, before.status]).toEqual([id, 404])
      write()
      // 写入确实生效：文件已在磁盘上。
      expect([id, existsSync(join(home, 'brain', `${id}.md`))]).toEqual([id, true])
      const after = await roleCall('/v1/kb/get', { id })
      expect([id, after.status, after.text, after.headers]).toEqual([
        id,
        before.status,
        before.text,
        before.headers,
      ])
    }
    // 派工令牌读本项目的日志照旧。
    expect((await roleCall('/v1/kb/get', { id: 'journal/2026-11-05' }, TASK)).status).toBe(200)
  })

  test('角色没有 ws/global：global 条目看不到；按当前角色文件现读', async () => {
    workspaces = ['ws/product-res']
    const r = await roleCall('/v1/kb/search', { query: '干支日' })
    expect(ids(JSON.parse(r.text) as Doc)).toEqual(['internal/repos/res'])
    expect((await roleCall('/v1/kb/get', { id: 'internal/ganzhi' })).status).toBe(404)
    workspaces = ['ws/xuanxue-saas', 'ws/global']
    const other = await roleCall('/v1/kb/search', { query: '干支日' })
    // 对上词的两条在前；后面可以有这个项目里意思相近的，不会有原来那个项目的。
    const found = ids(JSON.parse(other.text) as Doc)
    expect(found.slice(0, 2).sort()).toEqual(['internal/ganzhi', 'internal/repos/xuanxue'])
    expect(found).not.toContain('internal/repos/res')
  })
})
