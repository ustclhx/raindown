import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { operations, raindownPaths } from '@raindown/core'
import { createRaindownMcpServer, RaindownMcpConfigError, resolveMcpBinding } from '../src/index.ts'
import { callJson, connect, initTempHome } from './helpers.ts'

/**
 * `raindown mcp --workspace` 会话绑定（knowledge-access "MCP 会话按项目绑定"）。
 * 经中枢的请求发往一个本地的记录服务器（不是真实中枢），只检查 MCP 发出的请求体。
 */

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

async function home() {
  const h = await initTempHome('raindown-mcp-binding-')
  cleanups.push(() => rmSync(join(h, '..'), { recursive: true, force: true }))
  return h
}

/** 记录请求的假中枢：任何请求都返回一个 403 错误体（MCP 只需要把请求发出去）。 */
async function recordingHub(h: string) {
  const requests: { method: string; url: string; body: unknown; auth?: string }[] = []
  const server: Server = createServer((req, res) => {
    let text = ''
    req.on('data', (c) => {
      text += c
    })
    req.on('end', () => {
      requests.push({
        method: req.method ?? '',
        url: req.url ?? '',
        ...(req.headers.authorization ? { auth: req.headers.authorization } : {}),
        body: text ? JSON.parse(text) : null,
      })
      res.writeHead(403, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({ ok: false, error: { kind: 'failure', code: 'stub', message: 'stub' } }),
      )
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as { port: number }).port
  const paths = raindownPaths(h)
  writeFileSync(paths.hubConfig, `port: ${port}\n`)
  mkdirSync(paths.state, { recursive: true })
  writeFileSync(paths.hubToken, `${'t'.repeat(43)}\n`)
  cleanups.push(() => new Promise<void>((r) => server.close(() => r())))
  return requests
}

const contract = (over: Record<string, unknown> = {}) => ({
  goal: '做点事',
  workspace: 'ws/product-res',
  ...over,
})

describe('绑定参数', () => {
  test('规范化 workspace；不合法的值是用法错误', () => {
    expect(resolveMcpBinding(undefined)).toEqual({ ok: true, binding: undefined })
    expect(resolveMcpBinding({ workspace: 'product-res' })).toEqual({
      ok: true,
      binding: { workspace: 'ws/product-res' },
    })
    for (const bad of [{ workspace: 'ws/A B' }, { workspace: '../x' }]) {
      const r = resolveMcpBinding(bad)
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.error).toMatchObject({ kind: 'usage', code: 'invalid_binding' })
    }
    expect(() =>
      createRaindownMcpServer({ actor: 'codex', binding: { workspace: '../x' } }),
    ).toThrow(RaindownMcpConfigError)
  })
})

describe('按会话种类列工具（add-observations-and-triage 6.1，task-proposal）', () => {
  const names = async (binding?: { workspace: string }) => {
    const client = await connect({
      actor: binding ? 'codex' : 'claude',
      home: await home(),
      ...(binding ? { binding } : {}),
    })
    return (await client.listTools()).tools.map((t) => t.name)
  }

  test('绑定了项目的会话没有 task_propose，也没有数据源、采样与建议工具；按旧名调用是 unknown_tool', async () => {
    const bound = await names({ workspace: 'ws/product-res' })
    for (const hidden of [
      'task_propose',
      'source_list',
      'data_put',
      'data_query',
      'suggestion_list',
      'suggestion_show',
      'suggestion_approve',
    ])
      expect(`${hidden} ${bound.includes(hidden)}`).toBe(`${hidden} false`)
    const h = await home()
    const requests = await recordingHub(h)
    const client = await connect({
      actor: 'codex',
      home: h,
      binding: { workspace: 'ws/product-res' },
    })
    const { isError, doc } = await callJson(client, 'task_propose', {
      draft: contract(),
    })
    expect(isError).toBe(true)
    expect(doc).toMatchObject({ ok: false, error: { code: 'unknown_tool' } })
    expect(requests).toHaveLength(0)
  })

  test('使用者自己的会话照旧列出数据源与采样工具、列出看建议，不列只属于角色的 task_propose', async () => {
    const own = await names()
    for (const listed of [
      'source_list',
      'data_put',
      'data_query',
      'suggestion_list',
      'suggestion_show',
    ])
      expect(`${listed} ${own.includes(listed)}`).toBe(`${listed} true`)
    expect(own.includes('task_propose')).toBe(false)
  })
})

test('绑定项目也不能在旧目录写入随手记和日志', async () => {
  const h = await home()
  writeFileSync(join(h, 'state', 'ledger.db'), '')
  for (const binding of [{}, { binding: { workspace: 'ws/product-res' } }]) {
    const client = await connect({ actor: 'codex', home: h, ...binding })
    try {
      for (const tool of ['capture', 'kb_journal'])
        expect((await callJson(client, tool, { text: '测试' })).doc).toMatchObject({
          ok: false,
          error: { code: 'ledger_incompatible' },
        })
    } finally {
      await client.close()
    }
  }
})

describe('kb_journal（本地执行，只有绑定这一层检查）', () => {
  test('只能写绑定 workspace 的 journal；未写 workspace 时记到绑定的 workspace', async () => {
    const h = await home()
    const client = await connect({
      actor: 'codex',
      home: h,
      binding: { workspace: 'ws/product-res' },
    })
    const other = await callJson(client, 'kb_journal', {
      text: '越界',
      workspace: 'ws/xuanxue-saas',
    })
    expect(other.doc).toMatchObject({ ok: false, error: { code: 'workspace_mismatch' } })

    const plain = await callJson(client, 'kb_journal', { text: '巡检完成' })
    expect(plain.doc.ok).toBe(true)
    const file = (plain.doc as unknown as { data: { file: string } }).data.file
    const text = readFileSync(join(h, file), 'utf8')
    expect(text).toContain('巡检完成')
    expect(text).toContain('ws/product-res')
    expect(text).not.toContain('越界')
  })
})

describe('操作的读写归类', () => {
  test('只读操作清单（其余视为写类）', () => {
    const reads = operations.filter((op) => op.access === 'read').map((op) => op.name)
    expect(reads.sort()).toEqual(
      [
        'bot_diff',
        'bot_history',
        'bot_list',
        'bot_show',
        'event_get',
        'inbox_list',
        'kb_auto_status',
        'kb_get',
        'kb_query',
        'kb_search',
        // 只给本人的三个读操作：MCP 会话里仍然不列出。
        'outcome_list',
        'outcome_show',
        'report_show',
        'role_config',
        'role_list',
        'role_show',
        'role_trial_show',
        'source_list',
        'source_show',
        'data_query',
        'suggestion_list',
        'suggestion_show',
        'task_list',
        'task_show',
        'ws_brief',
        'ws_list',
        'ws_resources',
      ].sort(),
    )
  })
})

describe('RAINDOWN_HUB_TOKEN_FILE（add-m1-supervisor D6）', () => {
  test('优先于 RAINDOWN_HUB_TOKEN 与 state/hub.token；文件不存在时失败，不回退到 user token', async () => {
    const h = await home()
    const requests = await recordingHub(h)
    const file = join(h, '..', 'wake.token')
    writeFileSync(file, `${'f'.repeat(43)}\n`, { mode: 0o600 })
    const saved = {
      file: process.env.RAINDOWN_HUB_TOKEN_FILE,
      token: process.env.RAINDOWN_HUB_TOKEN,
    }
    try {
      process.env.RAINDOWN_HUB_TOKEN_FILE = file
      process.env.RAINDOWN_HUB_TOKEN = 'e'.repeat(43)
      const client = await connect({ actor: 'codex', home: h })
      await callJson(client, 'task_create', contract())
      expect(requests.at(-1)?.auth).toBe(`Bearer ${'f'.repeat(43)}`)
      rmSync(file)
      const { doc } = await callJson(client, 'task_create', contract())
      expect(doc).toMatchObject({ ok: false, error: { code: 'token_file_missing' } })
      expect(requests).toHaveLength(1)
    } finally {
      for (const [k, v] of [
        ['RAINDOWN_HUB_TOKEN_FILE', saved.file],
        ['RAINDOWN_HUB_TOKEN', saved.token],
      ] as const) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  })
})
