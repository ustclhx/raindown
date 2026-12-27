import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { defineOperation, fail, ok, operations, writeEntry } from '@raindown/core'
import { z } from 'zod'
import { createRaindownMcpServer, RaindownMcpConfigError, toolInputSchema } from '../src/index.ts'
import { callJson, connect, initTempHome } from './helpers.ts'

const decision = {
  type: 'decision',
  title: '东方站加日语',
  summary: '是否为东方站上线日语版',
  workspace: 'ws/xuanxue-saas',
  sources: ['task:t-jp'],
  verified_on: null,
  status: 'approved',
  expected_outcome: '日本流量提升',
  decided_on: '2026-12-01',
}

/** fixture：以调用方身份写入一个决策条目，用来触发 AI 写入边界。 */
const writeDecisionOp = defineOperation({
  name: 'test_write_decision',
  cli: 'test write-decision',
  summary: '测试用：写入决策条目',
  input: z.object({ id: z.string().describe('条目标识') }),
  run: async (input: { id: string }, ctx) => {
    const r = await writeEntry(ctx.home, { id: input.id, frontmatter: decision }, ctx)
    return r.ok ? ok({ id: r.data.id }) : r
  },
})

/** fixture：回显上下文、返回可重试错误、抛出异常。 */
const echoOp = defineOperation({
  name: 'test_echo',
  cli: 'test echo',
  summary: '测试用：回显',
  input: z.object({
    mode: z.enum(['echo', 'retry', 'throw']).describe('行为'),
    limit: z.number().int().optional().describe('上限'),
  }),
  run: async (input: { mode: string; limit?: number | undefined }, ctx) => {
    if (input.mode === 'retry') return fail('retryable', 'lock_timeout', '写锁超时')
    if (input.mode === 'throw') throw new Error('boom')
    return ok({ input, actor: ctx.actor, via: ctx.via, home: ctx.home })
  },
})

const fixtures = [writeDecisionOp, echoOp] as never[]

describe('actor 规则', () => {
  test('缺少、格式非法或为 user 时启动即失败', () => {
    const codeOf = (actor: string) => {
      try {
        createRaindownMcpServer({ actor })
      } catch (err) {
        expect(err).toBeInstanceOf(RaindownMcpConfigError)
        return (err as RaindownMcpConfigError).error
      }
      throw new Error('应当抛出')
    }
    expect(codeOf('')).toMatchObject({ kind: 'usage', code: 'actor_required' })
    expect(codeOf('has space')).toMatchObject({ kind: 'usage', code: 'invalid_actor' })
    expect(codeOf('user')).toMatchObject({ kind: 'usage', code: 'invalid_actor' })
    // 保留身份（不区分大小写）与 node:* 也不能作为 MCP 的 actor（add-m1-inbox D9）。
    for (const reserved of ['User', 'hub', 'POLICY', 'scheduler', 'unknown', 'node:n1']) {
      expect(codeOf(reserved)).toMatchObject({ kind: 'usage', code: 'invalid_actor' })
    }
    expect(codeOf('user').message).toContain('不能是 user')
    expect(() => createRaindownMcpServer({ actor: 'claude' })).not.toThrow()
  })
})

describe('工具清单', () => {
  test('知识工具的参数带着与中枢相同的上限，超限在本地就以用法错误拒绝', async () => {
    const client = await connect({ actor: 'claude', home: await initTempHome('raindown-mcp-') })
    const { tools } = await client.listTools()
    const schemaOf = (name: string) =>
      tools.find((t) => t.name === name)?.inputSchema.properties as Record<
        string,
        Record<string, unknown>
      >
    expect(schemaOf('kb_search').limit?.maximum).toBe(100)
    expect(schemaOf('kb_search').query?.maxLength).toBe(500)
    expect(schemaOf('kb_query').filters?.maxItems).toBe(20)
    expect(schemaOf('kb_get').id?.maxLength).toBe(512)
    expect((await callJson(client, 'kb_search', { query: '发布', limit: 101 })).doc).toMatchObject({
      ok: false,
      error: { kind: 'usage' },
    })
  })

  test('每个操作一个工具：名称、描述与 inputSchema 来自操作定义', async () => {
    const client = await connect({ actor: 'claude' })
    const { tools } = await client.listTools()
    // 只给本人的操作不生成工具（D12）。
    const visible = operations.filter(
      // task_propose、kb_propose、kb_research 只属于开了能力的角色会话（add-observations-and-triage 6.1、add-reviewed-knowledge 6.2、7.2）。
      (op) =>
        !op.userOnly &&
        !['raindown_report', 'event_get', 'task_propose', 'kb_propose', 'kb_research'].includes(
          op.name,
        ),
    )
    expect(tools.map((t) => t.name)).toEqual(visible.map((o) => o.name))
    expect(tools.map((t) => t.name)).not.toContain('kb_proposals_accept')
    for (const op of visible) {
      const tool = tools.find((t) => t.name === op.name)
      expect(tool?.description).toBe(op.summary)
      expect(tool?.inputSchema).toEqual(toolInputSchema(op) as never)
      expect(tool?.inputSchema.type).toBe('object')
    }
  })

  test('只给本人的操作、只属于角色的工具、上报与原始事件：普通会话和绑定了项目的会话按名调用都是 unknown_tool', async () => {
    const hidden = operations.filter(
      (op) =>
        op.userOnly ||
        ['raindown_report', 'event_get', 'task_propose', 'kb_propose', 'kb_research'].includes(
          op.name,
        ),
    )
    expect(hidden.map((op) => op.name)).toContain('task_reply')
    for (const binding of [undefined, { workspace: 'ws/product-res' }]) {
      const client = await connect({ actor: 'claude', ...(binding ? { binding } : {}) })
      for (const op of hidden) {
        const { isError, doc } = await callJson(client, op.name, {})
        expect([op.name, isError, (doc.error as { code: string }).code]).toEqual([
          op.name,
          true,
          'unknown_tool',
        ])
      }
    }
  })

  test('kb_journal 的 inputSchema 带字段说明与必填项', async () => {
    const client = await connect({ actor: 'claude' })
    const { tools } = await client.listTools()
    expect(tools.find((t) => t.name === 'kb_journal')?.inputSchema).toEqual({
      type: 'object',
      properties: {
        text: { type: 'string', description: '日志正文' },
        workspace: { type: 'string', description: '关联的 workspace，例如 ws/product-res' },
      },
      required: ['text'],
    })
  })
})

describe('调用', () => {
  test('kb_journal 写入当天 journal，返回与 CLI --json 相同形态的文档', async () => {
    const home = await initTempHome()
    const client = await connect({ actor: 'codex', home })
    const { isError, doc } = await callJson(client, 'kb_journal', {
      text: '部署完成',
      workspace: 'ws/product-res',
    })
    expect(isError).toBe(false)
    expect(doc.ok).toBe(true)
    const data = doc.data as { file: string; sha: string }
    expect(Object.keys(data).sort()).toEqual(['date', 'file', 'sha', 'time'])
    const text = readFileSync(join(home, data.file), 'utf8')
    expect(text).toContain('部署完成')
    expect(text).toContain('codex')
    expect(text).toContain('ws/product-res')
  })

  test('capture 写入 raw/inbox/，source 为 mcp:<actor>，brain 不变', async () => {
    const home = await initTempHome()
    const brainBefore = readdirSync(join(home, 'brain')).sort()
    const client = await connect({ actor: 'claude', home })
    const { isError, doc } = await callJson(client, 'capture', { text: '考虑给东方站加日语' })
    expect(isError).toBe(false)
    const { file } = doc.data as { file: string }
    expect(file.startsWith('raw/inbox/')).toBe(true)
    const text = readFileSync(join(home, file), 'utf8')
    expect(text).toContain('考虑给东方站加日语')
    expect(text).toContain('source: mcp:claude')
    expect(readdirSync(join(home, 'brain')).sort()).toEqual(brainBefore)
    expect(existsSync(join(home, 'brain', 'journal'))).toBe(false)
  })

  test('输入不符合 schema：usage 错误 invalid_arguments，isError', async () => {
    const home = await initTempHome()
    const client = await connect({ actor: 'claude', home })
    const { isError, doc } = await callJson(client, 'kb_journal', { text: 42 })
    expect(isError).toBe(true)
    expect(doc).toMatchObject({
      ok: false,
      error: { kind: 'usage', code: 'invalid_arguments', retryable: false },
    })
    expect((doc.error as { message: string }).message).toContain('text')
    const missing = await callJson(client, 'kb_journal', {})
    expect(missing.isError).toBe(true)
    expect((missing.doc.error as { code: string }).code).toBe('invalid_arguments')
  })

  test('未知工具：usage 错误 unknown_tool', async () => {
    const client = await connect({ actor: 'claude' })
    const { isError, doc } = await callJson(client, 'no_such_tool', {})
    expect(isError).toBe(true)
    expect((doc.error as { code: string }).code).toBe('unknown_tool')
    // 固定文字，不回显调用方给的工具名（网络入口与本机会话同一句）
    const message = (doc.error as { message: string }).message
    expect(message === '没有这个工具' && !message.includes('no_such_tool')).toBe(true)
  })

  test('AI 写入边界错误码原样透传：写决策被拒绝', async () => {
    const home = await initTempHome()
    const client = await connect({ actor: 'codex', home, operations: fixtures })
    const { isError, doc } = await callJson(client, 'test_write_decision', {
      id: 'internal/decisions/jp',
    })
    expect(isError).toBe(true)
    expect(doc).toMatchObject({
      ok: false,
      error: { kind: 'failure', code: 'ai_forbidden_file', retryable: false },
    })
    expect((doc.error as { message: string }).message).toContain('只有使用者本人能直接改')
    expect(existsSync(join(home, 'brain', 'internal', 'decisions', 'jp.md'))).toBe(false)
  })

  test('上下文为 via=mcp 与给定 actor；可重试错误带 retryable；异常转 internal_error', async () => {
    const home = await initTempHome()
    const client = await connect({ actor: 'pi', home, operations: fixtures })
    const echo = await callJson(client, 'test_echo', { mode: 'echo', limit: 3 })
    expect(echo.doc).toEqual({
      ok: true,
      data: { input: { mode: 'echo', limit: 3 }, actor: 'pi', via: 'mcp', home },
    })
    const retry = await callJson(client, 'test_echo', { mode: 'retry' })
    expect(retry.isError).toBe(true)
    expect(retry.doc).toMatchObject({
      ok: false,
      error: { kind: 'retryable', code: 'lock_timeout', retryable: true },
    })
    const thrown = await callJson(client, 'test_echo', { mode: 'throw' })
    expect(thrown.isError).toBe(true)
    expect(thrown.doc).toMatchObject({ ok: false, error: { code: 'internal_error' } })
  })

  test('未给 home 时按 RAINDOWN_HOME 解析', async () => {
    const home = await initTempHome()
    const prev = process.env.RAINDOWN_HOME
    process.env.RAINDOWN_HOME = home
    try {
      const client = await connect({ actor: 'pi', operations: fixtures })
      const echo = await callJson(client, 'test_echo', { mode: 'echo' })
      expect((echo.doc.data as { home: string }).home).toBe(home)
    } finally {
      if (prev === undefined) delete process.env.RAINDOWN_HOME
      else process.env.RAINDOWN_HOME = prev
    }
  })
})
