import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BLOCKED_REASONS,
  defaultInboxLevel,
  INBOX_SOURCES,
  jsonSchemas,
  loadInboxConfig,
  parseInboxConfig,
  resolveInboxLevel,
} from '../src/index.ts'

/** config/inbox.yaml 的分级覆盖（add-m1-inbox 3.1；inbox spec "默认分级"）。 */

const must = <T>(r: { ok: true; data: T } | { ok: false; error: { message: string } }): T => {
  if (!r.ok) throw new Error(r.error.message)
  return r.data
}

describe('默认分级', () => {
  test('卡住原因、提案、摘要', () => {
    const expected: Record<string, string> = {
      question: 'interrupt',
      claim_expired: 'interrupt',
      approval: 'interrupt',
      other: 'decide',
    }
    for (const reason of BLOCKED_REASONS) {
      expect(defaultInboxLevel({ source: 'task', reason })).toBe(expected[reason] as never)
    }
    expect(defaultInboxLevel({ source: 'proposal' })).toBe('decide')
    expect(defaultInboxLevel({ source: 'digest' })).toBe('digest')
  })
})

describe('分级覆盖', () => {
  test('来源允许自身原因、无来源的全局原因规则和无原因的来源规则', () => {
    const levels = [
      ...BLOCKED_REASONS.map((reason) => ({ source: 'task', reason, level: 'digest' })),
      ...BLOCKED_REASONS.map((reason) => ({ reason, level: 'digest' })),
      ...INBOX_SOURCES.map((source) => ({ source, level: 'interrupt' })),
    ]
    const c = must(parseInboxConfig({ levels }))
    expect(c.errors).toEqual([])
    expect(c.levels).toHaveLength(levels.length)
  })

  test('来源与原因不兼容时只排除该规则，并报告原始索引的 reason 字段', () => {
    const c = must(
      parseInboxConfig({
        levels: [
          { source: 'task', reason: 'user', level: 'digest' },
          { source: 'proposal', reason: 'question', level: 'digest' },
          { source: 'task', reason: 'question', level: 'decide' },
        ],
      }),
    )
    expect(c.levels.map((r) => r.rule_index)).toEqual([2])
    expect(
      c.errors.map(({ file, field, rule_index, code }) => ({ file, field, rule_index, code })),
    ).toEqual(
      [0, 1].map((rule_index) => ({
        file: 'config/inbox.yaml',
        field: `levels.${rule_index}.reason`,
        rule_index,
        code: 'invalid_field',
      })),
    )
    expect(c.errors[1]?.message).toContain('proposal 不支持 reason 条件')
    expect(resolveInboxLevel(c, { source: 'task', reason: 'question' })).toBe('decide')
  })

  test('来源、原因和 workspace 多级覆盖，严格拒绝拼写错误', () => {
    const c = must(
      parseInboxConfig({
        levels: [
          { source: 'task', level: 'decide' },
          { source: 'task', reason: 'question', level: 'interrupt' },
          { source: 'task', reason: 'question', workspace: 'ws/a', level: 'digest' },
          { source: 'task', reason: 'question', workspace: 'ws/a', level: 'decide' },
          { source: 'tsk', level: 'interrupt' },
          { source: 'task', reason: 'quest', level: 'interrupt' },
        ],
      }),
    )
    expect(c.levels.map((r) => r.rule_index)).toEqual([0, 1, 2, 3])
    expect(c.errors.map((e) => e.field)).toEqual(['levels.4.source', 'levels.5.reason'])
    expect(resolveInboxLevel(c, { source: 'task', reason: 'question' })).toBe('interrupt')
    expect(resolveInboxLevel(c, { source: 'task', reason: 'question', workspace: 'ws/a' })).toBe(
      'decide',
    )
    expect(resolveInboxLevel(c, { source: 'task' })).toBe('decide')
  })

  test('以前给托管任务用的来源与原因：只排除那几条并说明，其他规则照常生效', () => {
    const c = must(
      parseInboxConfig({
        levels: [
          { source: 'task_retry', level: 'digest' },
          { source: 'policy', level: 'digest' },
          { reason: 'crashed', level: 'digest' },
          { reason: 'claim_expired', level: 'digest' },
        ],
      }),
    )
    expect(c.levels.map((r) => r.rule_index)).toEqual([3])
    expect(c.errors.map((e) => e.field)).toEqual([
      'levels.0.source',
      'levels.1.source',
      'levels.2.reason',
    ])
  })

  test('把 claim_expired 设为 Digest（首字母大写也可）', () => {
    const c = must(parseInboxConfig({ levels: [{ reason: 'claim_expired', level: 'Digest' }] }))
    expect(c.errors).toEqual([])
    expect(
      resolveInboxLevel(c, { source: 'task', reason: 'claim_expired', workspace: 'ws/a' }),
    ).toBe('digest')
    expect(resolveInboxLevel(c, { source: 'task', reason: 'question' })).toBe('interrupt')
  })

  test('条件更多的规则优先；条件数相同时后面的规则覆盖前面的', () => {
    const c = must(
      parseInboxConfig({
        levels: [
          { source: 'task', workspace: 'ws/a', reason: 'question', level: 'digest' },
          { reason: 'question', level: 'decide' },
          { source: 'task', level: 'digest' },
          { source: 'proposal', level: 'interrupt' },
          { source: 'proposal', workspace: '*', level: 'digest' },
        ],
      }),
    )
    expect(resolveInboxLevel(c, { source: 'task', workspace: 'ws/a', reason: 'question' })).toBe(
      'digest',
    )
    // reason 与 source 各一个条件，同分取后者
    expect(resolveInboxLevel(c, { source: 'task', workspace: 'ws/b', reason: 'question' })).toBe(
      'digest',
    )
    // workspace: '*' 等同不写
    expect(resolveInboxLevel(c, { source: 'proposal' })).toBe('digest')
  })

  test('一条规则写错：只排除该条，报告规则序号与字段，其他规则照常生效', () => {
    const c = must(
      parseInboxConfig({
        levels: [
          { reason: 'claim_expird', level: 'digest' },
          { reason: 'claim_expired', level: 'urgent' },
          { reason: 'claim_expired', levl: 'digest' },
          { reason: 'question', level: 'decide' },
        ],
        quiet: true,
      }),
    )
    expect(c.levels.map((r) => r.rule_index)).toEqual([3])
    expect(c.errors.filter((e) => e.rule_index !== undefined).map((e) => e.rule_index)).toEqual([
      0, 1, 2, 2,
    ])
    expect(c.errors.find((e) => e.field === 'quiet')?.code).toBe('unknown_field')
    expect(c.errors.find((e) => e.rule_index === 2 && e.field === 'levels.2.levl')).toBeDefined()
    expect(resolveInboxLevel(c, { source: 'task', reason: 'question' })).toBe('decide')
    expect(resolveInboxLevel(c, { source: 'task', reason: 'claim_expired' })).toBe('interrupt')
  })

  test('文件级错误返回失败；文件不存在等同空配置', async () => {
    const home = mkdtempSync(join(tmpdir(), 'raindown-inbox-config-'))
    expect(must(await loadInboxConfig(home))).toEqual({ levels: [], errors: [] })
    mkdirSync(join(home, 'config'))
    writeFileSync(join(home, 'config', 'inbox.yaml'), 'levels: [\n')
    const bad = await loadInboxConfig(home)
    expect(bad.ok ? null : bad.error.code).toBe('invalid_config')
    writeFileSync(join(home, 'config', 'inbox.yaml'), '- level: digest\n')
    const arr = await loadInboxConfig(home)
    expect(arr.ok ? null : arr.error.code).toBe('invalid_config')
    writeFileSync(
      join(home, 'config', 'inbox.yaml'),
      'levels:\n  - source: task\n    level: decide\n',
    )
    expect(must(await loadInboxConfig(home)).levels).toEqual([
      { rule_index: 0, source: 'task', level: 'decide' },
    ])
  })

  test('导出 JSON Schema', () => {
    const all = jsonSchemas()
    const schema = all['config/inbox.schema.json'] as { properties: Record<string, unknown> }
    expect(Object.keys(schema.properties)).toEqual(['levels', 'quiet_hours', 'decide', 'digest'])
    expect(all['inbox/item.schema.json']).toBeDefined()
    expect(all['events/inbox.item_created.schema.json']).toBeDefined()
    expect(all['events/inbox.pushed.schema.json']).toBeDefined()
  })
})
