import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { INTERNAL_TYPES, kbFieldDocs } from '../src/kb/schema.ts'
import { isCalendarDate, jsonSchemas, workspaceSchema } from '../src/schema/index.ts'
import { brainAgentsMd } from '../src/templates.ts'

test('日期：只接受真实存在的 YYYY-MM-DD 字符串', () => {
  expect(isCalendarDate('2026-02-28')).toBe(true)
  expect(isCalendarDate('2026-02-30')).toBe(false)
  expect(isCalendarDate('2026-2-3')).toBe(false)
})

describe('workspace 定义', () => {
  test('product 必须有 repos；function 不需要', () => {
    const ws = { id: 'product-app', name: 'Product Res', description: 'd' }
    expect(workspaceSchema.safeParse({ ...ws, kind: 'product', repos: ['~/w/p'] }).success).toBe(
      true,
    )
    expect(workspaceSchema.safeParse({ ...ws, kind: 'product' }).success).toBe(false)
    expect(workspaceSchema.safeParse({ ...ws, kind: 'function' }).success).toBe(true)
    expect(workspaceSchema.safeParse({ ...ws, kind: 'team' }).success).toBe(false)
  })
})

describe('JSON Schema 导出', () => {
  test('包含总 schema、workspace 与每种类型', () => {
    const files = Object.keys(jsonSchemas()).sort()
    // M1 的 tasks/、events/、protocol/、config/ 由 ledger-protocol.test.ts 覆盖，inbox/ 由 inbox 测试覆盖；
    // role/ 是角色读到的五种响应（add-role-claims 4.4、add-flows D9）、角色建任务与领取的返回（第 5 节）、读任务的请求，
    // 和对话的一页、回话的请求与回执（add-conversation 7.1），在这里逐个列出
    const m0 = files.filter((f) => !/^(tasks|events|protocol|config|inbox|role)\//.test(f))
    expect(m0).toHaveLength(12)
    expect(files.filter((f) => f.startsWith('role/'))).toEqual([
      'role/chat-page.schema.json',
      'role/chat-report.request.schema.json',
      'role/chat-report.response.schema.json',
      'role/doc-page.schema.json',
      'role/history-page.schema.json',
      'role/task-brief.schema.json',
      'role/task-claim.schema.json',
      'role/task-contract.schema.json',
      'role/task-create.schema.json',
      'role/task-list.schema.json',
      'role/task-show.request.schema.json',
    ])
    expect(files).toContain('workspace.schema.json')
    // 旧条目类型与旧提案的模式已删除（add-reviewed-knowledge 1B.1、1B.6）。
    expect(files.some((f) => f === 'entry.schema.json' || f.startsWith('entries/'))).toBe(false)
    expect(files).not.toContain('proposal.schema.json')
    expect(files.filter((f) => f.startsWith('kb/'))).toEqual([
      'kb/internal.schema.json',
      'kb/norm.schema.json',
      'kb/research.schema.json',
      'kb/skill.schema.json',
      'kb/validate-report.schema.json',
    ])
    for (const name of ['kb-search', 'kb-get', 'kb-query']) {
      for (const direction of ['input', 'output']) {
        expect(files).toContain(`operations/${name}.${direction}.schema.json`)
      }
    }
    // 检索词可以不写（返回目录）；默认 5 条。
    const searchInput = jsonSchemas()['operations/kb-search.input.schema.json'] as {
      required?: string[]
      properties: { limit: { default: number } }
    }
    expect([searchInput.required, searchInput.properties.limit.default]).toEqual([undefined, 5])
    const norm = jsonSchemas()['kb/norm.schema.json'] as { required: string[] }
    expect(norm.required).toEqual(
      expect.arrayContaining(['title', 'summary', 'version', 'effective_on', 'owner']),
    )
  })

  test('brain/AGENTS.md 的字段说明由同一份模式生成，并随 schemas:gen 落到 schemas/kb/fields.md', () => {
    const docs = kbFieldDocs()
    expect(brainAgentsMd()).toContain(docs)
    for (const title of ['## 规范', '## 内部知识', '## 技能', '## 外部调研']) {
      expect(docs).toContain(title)
    }
    for (const t of INTERNAL_TYPES) expect(docs).toContain(`### type: ${t}`)
    const committed = readFileSync(
      fileURLToPath(new URL('../../../schemas/kb/fields.md', import.meta.url)),
      'utf8',
    )
    expect(committed).toBe(`${docs}\n`)
  })
})
