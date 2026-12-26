import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  commitWrite,
  createPrincipal,
  ENDPOINTS,
  getEntry,
  initRaindownHome,
  loadPrincipal,
  loadSyncTargets,
  openDatabase,
  operations,
  PROTOCOL_ERRORS,
  queryIndex,
  RESEARCH_DATA_HINT,
  raindownPaths,
  renderManagedBlock,
  searchIndex,
  writeEntry,
  writeResearch,
  wsBriefOp,
} from '@raindown/core'
import { stringify } from 'yaml'
import { commands } from '../../cli/src/commands/index.ts'
import { runCli } from '../../cli/src/run.ts'
import {
  internalHeaderOf,
  normHeaderOf,
  snapshot,
  tempHome,
  writeKbFile,
  writeText,
  writeWorkspace,
} from '../../core/test/helpers.ts'
import { callJson, connect } from '../../mcp/test/helpers.ts'
import { runHub } from '../src/index.ts'

/**
 * 中间版本的断言（add-reviewed-knowledge tasks"中间版本"1B 段）。之后各节只追加、不放宽；
 * 第 6 节已反转 `kb_propose` 一段（它现在是只给角色的操作），第 7 节已反转 `kb_research` 一段（能力开放，
 * 只受 P10 约束；写外部调研的接口挂上）。
 */

const roots: string[] = []
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true })
})

async function freshHome(prefix: string): Promise<string> {
  const home = tempHome(prefix)
  roots.push(dirname(home))
  const r = await initRaindownHome(home)
  if (!r.ok) throw new Error(r.error.message)
  return home
}

/** 两份库共用的可信内容：一条全局规范、一条项目说明、两条笔记、一条资源。 */
function seedTrusted(home: string): void {
  writeWorkspace(home, 'xuanxue-saas', {
    id: 'xuanxue-saas',
    kind: 'product',
    name: 'Xuanxue',
    description: '东西方双站',
    repos: ['/tmp/repo-xuanxue'],
  })
  writeKbFile(home, 'norms/commit.md', normHeaderOf({ title: '干支日 提交规范' }))
  writeKbFile(
    home,
    'internal/xuanxue.md',
    internalHeaderOf('project', { title: '干支日 项目', summary: '项目说明' }),
  )
  writeKbFile(home, 'internal/a.md', { type: 'note', title: '干支日 笔记甲', summary: '甲' })
  writeKbFile(home, 'internal/b.md', { type: 'note', title: '干支日 笔记乙', summary: '乙' })
  writeKbFile(
    home,
    'internal/domains/ganjiday-com.md',
    internalHeaderOf('resource', { title: '干支日 域名', summary: '域名' }),
  )
}

/** 一条外部调研和一条坏的外部调研：都含查询词，坏的那条头部不是合法 YAML。 */
function seedResearch(home: string): void {
  writeText(
    join(home, 'brain/research/xuanxue-saas/r-0123456789ab.md'),
    `---\n${stringify({ type: 'note', title: '干支日 外部调研', summary: '调研', workspace: 'ws/xuanxue-saas' })}---\n干支日 正文\n`,
  )
  writeText(
    join(home, 'brain/research/xuanxue-saas/r-ba9876543210.md'),
    '---\n坏: [\n---\n干支日\n',
  )
}

describe('1B 起：没有知识提案流程', () => {
  test('操作表里没有 kb_proposals_*；kb_propose 只给角色（第 6 节反转）；正向对照：读取操作都在', () => {
    const names = operations.map((o) => o.name)
    const old = names.filter((n) => n.startsWith('kb_proposals'))
    expect(old).toEqual([])
    // 第 6 节：kb_propose 是只给角色的操作（不生成命令行命令、本人会话不列出）。
    const propose = operations.find((o) => o.name === 'kb_propose')
    expect([propose?.roleOnly, propose?.userOnly]).toEqual([true, undefined])
    const reads = ['kb_search', 'kb_get', 'kb_query'].every((n) => names.includes(n))
    expect(reads).toBe(true)
  })

  test('raindown kb proposals …、raindown kb propose 是未知命令（退出码 2）；正向对照：kb search 照常', async () => {
    const home = await freshHome('raindown-not-enabled-cli-')
    const previous = process.env.RAINDOWN_HOME
    process.env.RAINDOWN_HOME = home
    try {
      for (const argv of [
        ['kb', 'proposals', 'list'],
        ['kb', 'proposals', 'accept', '--all'],
        ['kb', 'propose', 'internal/a', '--content', 'x', '--reason', 'r'],
      ]) {
        const r = await runCli([...argv, '--json'], commands)
        expect([argv.join(' '), r.exitCode]).toEqual([argv.join(' '), 2])
      }
      const search = await runCli(['kb', 'search', '干支日', '--json'], commands)
      expect(search.exitCode).toBe(0)
    } finally {
      if (previous === undefined) delete process.env.RAINDOWN_HOME
      else process.env.RAINDOWN_HOME = previous
    }
  })

  test('MCP 按旧名调用返回 unknown_tool；正向对照：kb_search 照常', async () => {
    const home = await freshHome('raindown-not-enabled-mcp-')
    const client = await connect({ actor: 'codex', home })
    for (const name of [
      'kb_propose',
      'kb_proposals_list',
      'kb_proposals_diff',
      'kb_proposals_accept',
      'kb_proposals_reject',
    ]) {
      const r = await callJson(client, name, {})
      expect([name, (r.doc.error as { code: string } | undefined)?.code]).toEqual([
        name,
        'unknown_tool',
      ])
    }
    const ok = await callJson(client, 'kb_search', { query: '干支日' })
    expect(ok.isError).toBe(false)
  })
})

describe('1B 起：角色文件的能力白名单', () => {
  async function roleHome(): Promise<string> {
    const home = await freshHome('raindown-not-enabled-role-')
    mkdirSync(join(home, 'config', 'principals'), { recursive: true })
    writeFileSync(
      join(home, 'config', 'workspaces', 'demo.yaml'),
      stringify({ id: 'demo', kind: 'product', name: 'demo', description: '测试', repos: [] }),
    )
    return home
  }

  test('kb_propose 第 6 节起、kb_research 第 7 节起可开（反转）：kb_research 只受 P10 约束（不能读外部内容的角色开它 invalid_role）；正向对照：已开放的能力保存成功', async () => {
    const home = await roleHome()
    const got: Record<string, string> = {}
    for (const [id, can, reads_external] of [
      ['kbp', ['kb_propose'], false],
      ['kbr', ['kb_research'], true],
      ['kbr-plain', ['kb_research'], false],
      ['okay', ['task_propose'], false],
    ] as const) {
      const r = await createPrincipal(
        home,
        id,
        { name: id, kind: 'automated', workspaces: ['ws/demo'], can: [...can], reads_external },
        () => null,
      )
      got[id] = r.ok ? 'ok' : r.error.code
    }
    expect(got).toEqual({
      kbp: 'ok',
      kbr: 'ok',
      'kbr-plain': 'invalid_role',
      okay: 'ok',
    })
  })

  test('手写的角色文件带 kb_propose（第 6 节起）、带 kb_research 且能读外部内容（第 7 节起）读得出；带 kb_research 不能读外部内容按 P10 读不出；正向对照：同一文件去掉它读得出', async () => {
    const home = await roleHome()
    const file = (id: string) => join(home, 'config', 'principals', `${id}.yaml`)
    const base = { name: '手写', kind: 'automated', owner: 'user', workspaces: ['ws/demo'] }
    writeFileSync(file('hp'), stringify({ ...base, can: ['kb_propose'] }))
    writeFileSync(file('hr'), stringify({ ...base, can: ['kb_research'], reads_external: true }))
    writeFileSync(file('hx'), stringify({ ...base, can: ['kb_research'] }))
    writeFileSync(file('hk'), stringify({ ...base, can: [] }))
    const codes = await Promise.all(
      ['hp', 'hr', 'hx', 'hk'].map(async (id) => {
        const r = await loadPrincipal(home, id)
        return r.ok ? 'ok' : r.error.code
      }),
    )
    expect(codes).toEqual(['ok', 'ok', 'invalid_role', 'ok'])
  })
})

describe('1B 起：默认读取完全跳过 research/', () => {
  test('检索（总数、排序、分页）、字段查询、简报、受管区块、index.md：有外部调研与没有逐字节相同', async () => {
    const withResearch = await freshHome('raindown-not-enabled-with-')
    const without = await freshHome('raindown-not-enabled-without-')
    for (const home of [withResearch, without]) seedTrusted(home)
    seedResearch(withResearch)
    const now = new Date('2026-12-20T10:00:00+08:00')
    const outputs = async (home: string) => {
      // 同一个本人写入：index.md 由它重新生成。
      const write = await commitWrite(
        home,
        {
          repo: 'brain',
          op: 'write',
          summary: '新增笔记',
          files: [
            {
              op: 'create',
              path: 'internal/c.md',
              content: `---\n${stringify({ type: 'note', title: '干支日 笔记丙', summary: '丙' })}---\n正文\n`,
            },
          ],
        },
        { actor: 'user', now },
      )
      if (!write.ok) throw new Error(write.error.message)
      const blocks = await loadSyncTargets(home)
      if (!blocks.ok) throw new Error(blocks.error.message)
      const brief = await wsBriefOp.run(
        { workspace: 'ws/xuanxue-saas' },
        { home, actor: 'user', via: 'cli' },
      )
      return {
        search: await searchIndex(home, { query: '干支日', limit: 20 }),
        searchOwner: await searchIndex(home, { query: '干支日' }, { kind: 'user' }),
        page1: await searchIndex(home, { query: '干支日', limit: 1 }),
        page2: await searchIndex(home, { query: '干支日', limit: 2 }),
        short: await searchIndex(home, { query: '干' }),
        empty: await searchIndex(home, { query: '火星基地' }),
        catalogue: await searchIndex(home, {}),
        query: await queryIndex(home, ['type=note']),
        queryTask: await queryIndex(home, ['workspace=ws/xuanxue-saas'], {
          kind: 'task',
          workspace: 'ws/xuanxue-saas',
        }),
        brief,
        blocks: blocks.data.map((t) => renderManagedBlock(t.input)).join('\n'),
        index: readFileSync(join(home, 'brain', 'index.md'), 'utf8'),
      }
    }
    const a = await outputs(withResearch)
    const b = await outputs(without)
    // 先断言非空、再断言其中一边等于期望，最后两份逐字节比较。
    const nonEmpty = Object.values(b).every((v) => JSON.stringify(v).length > 20)
    expect(nonEmpty).toBe(true)
    const searchIds = b.search.ok ? b.search.data.results.map((r) => r.id).sort() : []
    expect(searchIds).toEqual([
      'internal/a',
      'internal/b',
      'internal/c',
      'internal/domains/ganjiday-com',
      'internal/xuanxue',
      'norms/commit',
    ])
    const page = b.page2.ok ? b.page2.data.results.length : 0
    expect(page).toBe(2)
    expect(b.index.includes('research')).toBe(false)
    for (const key of Object.keys(b) as (keyof typeof b)[]) {
      expect([key, JSON.stringify(a[key])]).toEqual([key, JSON.stringify(b[key])])
    }
    // 外部调研确实在磁盘上（不是没写进去）。
    const researchFile = readFileSync(
      join(withResearch, 'brain/research/xuanxue-saas/r-0123456789ab.md'),
      'utf8',
    )
    expect(researchFile.includes('干支日')).toBe(true)
  })
})

describe('1B 起：可信条目对非本人只给公开视图', () => {
  test('派工、角色、本机读到标题、摘要和正文，没有原始头部、文件路径和摘要值；本人读到完整记录', async () => {
    const home = await freshHome('raindown-not-enabled-view-')
    seedTrusted(home)
    const fields = async (reader: Parameters<typeof getEntry>[2]) => {
      const r = await getEntry(home, 'internal/domains/ganjiday-com', reader)
      if (!r.ok) throw new Error(r.error.message)
      return ['raw_header', 'file', 'digest'].filter((k) => k in r.data)
    }
    expect(await fields({ kind: 'user' })).toEqual(['raw_header', 'file', 'digest'])
    expect(await fields({ kind: 'task', workspace: 'ws/xuanxue-saas' })).toEqual([])
    expect(
      await fields({
        kind: 'role',
        principal: { id: 'aa', workspaces: ['ws/xuanxue-saas'], reads_external: false, can: [] },
      }),
    ).toEqual([])
    expect(await fields({ kind: 'local' })).toEqual([])
  })
})

describe('1B 起：中枢在旧库上照常启动', () => {
  test('旧格式文件、旧提案、旧决策都在：中枢启动、能响应，不建提案条目，旧文件内容与修改时间不变', async () => {
    const home = await freshHome('raindown-not-enabled-legacy-')
    writeText(
      join(home, 'brain/products/east.md'),
      '---\ntype: product\ntitle: 东方站\nscope: work\n---\n',
    )
    writeText(join(home, 'brain/decisions/2026-01-01-old.md'), '---\ntype: decision\n---\n')
    writeText(
      join(home, 'state/proposals/pending/p-legacy.json'),
      JSON.stringify({ id: 'p-legacy', target: 'products/east' }),
    )
    const brainBefore = snapshot(join(home, 'brain'))
    const proposalsBefore = snapshot(join(home, 'state/proposals'))
    const started = await runHub({
      home,
      port: 0,
      logger: { info() {}, warn() {} },
      secrets: { watch: false },
      inbox: { watch: false, channels: [] },
    })
    if (!started.ok) throw new Error(started.error.message)
    const hub = started.data
    try {
      const token = readFileSync(raindownPaths(home).hubToken, 'utf8').trim()
      const res = await fetch(`http://127.0.0.1:${hub.port}/v1/inbox`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      expect(res.status).toBe(200)
      // 旧的提案接口不存在。
      for (const path of ['/v1/kb/proposals', '/v1/kb/propose']) {
        const gone = await fetch(`http://127.0.0.1:${hub.port}${path}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: '{}',
        })
        expect([path, gone.status]).toEqual([path, 404])
      }
    } finally {
      await hub.stop()
    }
    const db = await openDatabase(raindownPaths(home).ledgerDb)
    const created = db
      .prepare("SELECT count(*) AS n FROM events WHERE type = 'inbox.item_created'")
      .get() as { n: number }
    db.close()
    expect(created.n).toBe(0)
    const legacyOf = (m: Map<string, unknown>) =>
      new Map([...m].filter(([p]) => p.startsWith('products/') || p.startsWith('decisions/')))
    expect(legacyOf(brainBefore).size).toBe(2)
    expect(legacyOf(snapshot(join(home, 'brain')))).toEqual(legacyOf(brainBefore))
    expect(snapshot(join(home, 'state/proposals'))).toEqual(proposalsBefore)
  })
})

// ---------- 第 2 节追加 ----------

describe('2 起：外部调研只能由写入函数产生', () => {
  test('本人经普通写入口写 research/ 是 invalid_path，知识库没有新提交；正向对照：写入函数写成功', async () => {
    const home = await freshHome('raindown-not-enabled-research-write-')
    seedTrusted(home)
    const path = 'brain/research/xuanxue-saas/r-0123456789ab.md'
    const header = {
      title: '调研',
      summary: '调研',
      workspace: 'ws/xuanxue-saas',
      sources: ['https://example.com'],
      written_by: 'user',
      written_at: '2026-12-20T10:00:00+08:00',
      expires_on: '2027-01-01',
    }
    const viaCommit = await commitWrite(
      home,
      {
        repo: 'brain',
        op: 'write',
        summary: '手写外部调研',
        files: [
          {
            op: 'create',
            path: path.slice('brain/'.length),
            content: `---\n${stringify(header)}---\n`,
          },
        ],
      },
      { actor: 'user' },
    )
    const viaEntry = await writeEntry(
      home,
      { id: 'research/xuanxue-saas/r-0123456789ab', frontmatter: header },
      { actor: 'user' },
    )
    expect([
      viaCommit.ok ? 'ok' : viaCommit.error.code,
      viaEntry.ok ? 'ok' : viaEntry.error.code,
    ]).toEqual(['invalid_path', 'invalid_path'])
    expect(existsSync(join(home, path))).toBe(false)
    const written = await writeResearch(
      home,
      {
        workspace: 'ws/xuanxue-saas',
        title: '调研',
        summary: '调研',
        body: '正文',
        sources: ['https://example.com'],
      },
      { writer: { kind: 'user' } },
    )
    expect(written.ok).toBe(true)
  })
})

describe('7 起：写外部调研的接口挂上（反转"2 起：写外部调研的接口不存在"）', () => {
  test('POST /v1/kb/research 本人写成功（200，只回编号、项目、到期日）；协议登记了这个接口与 409 research_full', async () => {
    const home = await freshHome('raindown-not-enabled-research-route-')
    const started = await runHub({
      home,
      port: 0,
      logger: { info() {}, warn() {} },
      secrets: { watch: false },
      inbox: { watch: false, channels: [] },
    })
    if (!started.ok) throw new Error(started.error.message)
    const hub = started.data
    try {
      const token = readFileSync(raindownPaths(home).hubToken, 'utf8').trim()
      const post = (path: string, body: unknown) =>
        fetch(`http://127.0.0.1:${hub.port}${path}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
      const research = await post('/v1/kb/research', {
        workspace: 'ws/global',
        title: 't',
        summary: 's',
        body: 'b',
        sources: ['https://example.com'],
      })
      const doc = (await research.json()) as { data: Record<string, unknown> }
      expect([research.status, Object.keys(doc.data).sort()]).toEqual([
        200,
        ['expires_on', 'id', 'workspace'],
      ])
      // 正向对照：知识读取路由照旧只给派工与角色（本人令牌 403 scope_denied）。
      const search = await post('/v1/kb/search', { query: '干支日' })
      expect(search.status).toBe(403)
      const names = Object.values(ENDPOINTS).map((e) => `${e.method} ${e.path}`)
      expect([
        names.includes('POST /v1/kb/research'),
        PROTOCOL_ERRORS.research_full.status,
      ]).toEqual([true, 409])
    } finally {
      await hub.stop()
    }
  })
})

describe('2 起：无资格身份的 research 节固定为空', () => {
  test('本机、派工、只读内部内容的角色带 research: true 得到固定空节；正向对照：本人看得到', async () => {
    const home = await freshHome('raindown-not-enabled-research-search-')
    seedTrusted(home)
    const w = await writeResearch(
      home,
      {
        workspace: 'ws/xuanxue-saas',
        title: '干支日 调研',
        summary: '调研',
        body: '正文',
        sources: ['https://example.com'],
      },
      { writer: { kind: 'user' } },
    )
    if (!w.ok) throw new Error(w.error.code)
    const fixed = JSON.stringify({ hint: RESEARCH_DATA_HINT, items: [] })
    const sections: Record<string, string> = {}
    for (const [name, reader] of [
      ['local', { kind: 'local' }],
      ['task', { kind: 'task', workspace: 'ws/xuanxue-saas' }],
      [
        'role',
        {
          kind: 'role',
          principal: { id: 'aa', workspaces: ['ws/xuanxue-saas'], reads_external: false, can: [] },
        },
      ],
    ] as const) {
      const r = await searchIndex(home, { query: '干支日', research: true }, reader)
      sections[name] = r.ok ? JSON.stringify(r.data.research) : r.error.code
    }
    expect(sections).toEqual({ local: fixed, task: fixed, role: fixed })
    const owner = await searchIndex(home, { query: '干支日', research: true }, { kind: 'user' })
    expect(owner.ok ? owner.data.research?.items.map((i) => i.id) : []).toEqual([w.data.id])
  })
})

describe('2 起：外部调研的读出口已登记', () => {
  test('出口守卫清单里 kb-search 与 kb-get 都声明走出口（不是"不含外部文字"）', () => {
    const text = readFileSync(join(import.meta.dir, 'external-exit-guard.test.ts'), 'utf8')
    const declared = (name: string) =>
      new RegExp(`'${name}': \\{\\s*exit:`).test(text) &&
      !new RegExp(`'${name}': \\{\\s*no_external_text:`).test(text)
    expect([declared('kb-search'), declared('kb-get')]).toEqual([true, true])
    // 正向对照：确实是"不含外部文字"的接口这样判为 false。
    expect(declared('kb-query')).toBe(false)
  })
})

// ---------- 第 5 节反转 ----------

describe('5 起：task.created 带 knowledge', () => {
  test('经真实建单接口建一张：事件里带 knowledge，固定了 brain 当前提交里那条适用的规范', async () => {
    const home = await freshHome('raindown-not-enabled-knowledge-')
    writeWorkspace(home, 'xuanxue-saas', {
      id: 'xuanxue-saas',
      kind: 'product',
      name: 'Xuanxue',
      description: '东西方双站',
      repos: [],
    })
    writeKbFile(home, 'norms/commit.md', normHeaderOf({ title: '干支日 提交规范' }))
    const brain = raindownPaths(home).brain
    for (const args of [
      ['add', '-A'],
      ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'x'],
    ]) {
      const r = Bun.spawnSync(['git', '-C', brain, ...args])
      expect(r.exitCode).toBe(0)
    }
    const started = await runHub({
      home,
      port: 0,
      logger: { info() {}, warn() {} },
      secrets: { watch: false },
      inbox: { watch: false, channels: [] },
    })
    if (!started.ok) throw new Error(started.error.message)
    const hub = started.data
    let taskId = ''
    try {
      const token = readFileSync(raindownPaths(home).hubToken, 'utf8').trim()
      const res = await fetch(`http://127.0.0.1:${hub.port}/v1/delivery-tasks`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ goal: '整理', workspace: 'ws/xuanxue-saas' }),
      })
      expect(res.status).toBe(201)
      taskId = ((await res.json()) as { data: { task: { id: string } } }).data.task.id
    } finally {
      await hub.stop()
    }
    const db = await openDatabase(raindownPaths(home).ledgerDb)
    const row = db
      .prepare("SELECT payload_json FROM events WHERE type = 'task.created' AND task_id = ?")
      .get(taskId) as { payload_json: string }
    db.close()
    const knowledge = JSON.parse(row.payload_json).knowledge
    expect([knowledge?.state, knowledge?.norms.map((n: { id: string }) => n.id)]).toEqual([
      'ok',
      ['norms/commit'],
    ])
  })
})
