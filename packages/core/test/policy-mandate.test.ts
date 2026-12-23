import { afterEach, describe, expect, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  checkTaskMandateForResume,
  eventPayloads,
  type IndexedPolicyRule,
  loadPoliciesConfig,
  policyRuleHash,
  policyVersion,
  taskMandate,
} from '../src/index.ts'
import { tempHome, writeText } from './helpers.ts'

const rule: IndexedPolicyRule = {
  rule_index: 0,
  rule: { scope: 'dev', action: 'task.create', level: 'auto' },
}
const mandate = taskMandate.parse({
  created_by: 'user',
  origin: 'user',
  policy_version: policyVersion([rule]),
  matched_rules: [rule],
})

describe('策略版本与规则摘要', () => {
  const homes: string[] = []
  afterEach(() => {
    for (const home of homes.splice(0)) rmSync(dirname(home), { recursive: true, force: true })
  })

  test('注释、空白、键顺序与无效规则不影响版本；旧管理动作归一后相同', async () => {
    const home = tempHome('raindown-policy-version-')
    homes.push(home)
    const path = join(home, 'config/policies.yaml')
    writeText(path, '- scope: dev\n  action: flow.admin\n  level: auto\n')
    const before = await loadPoliciesConfig(home)
    writeText(
      path,
      '# 注释\n- scope: dev\n  action: task.create\n  level: auto\n  when: {}\n  unknown: 1\n\n- level: auto\n  action: raindown.admin\n  scope: dev\n',
    )
    const after = await loadPoliciesConfig(home)
    if (!before.ok || !after.ok) throw new Error('加载失败')
    expect(after.data.errors).toHaveLength(1)
    expect(after.data.rules[0]?.rule_index).toBe(1)
    expect(after.data.version).toBe(before.data.version)
    expect(after.data.version).toMatch(/^[0-9a-f]{12}$/)
    writeText(path, '- scope: dev\n  action: tool:mcp__flow__task_create\n  level: notify\n')
    const legacy = await loadPoliciesConfig(home)
    writeText(path, '- scope: dev\n  action: tool:mcp__raindown__task_create\n  level: notify\n')
    const modern = await loadPoliciesConfig(home)
    if (!legacy.ok || !modern.ok) throw new Error('加载失败')
    expect(legacy.data.rules[0]?.rule).toEqual(modern.data.rules[0]?.rule)
    expect(legacy.data.version).not.toBe(modern.data.version)
  })

  test('规则顺序和旧工具来源改变版本，原始索引和缓存摘要不参与', () => {
    const second: IndexedPolicyRule = { ...rule, rule: { ...rule.rule, level: 'notify' } }
    const reordered: IndexedPolicyRule = {
      rule_index: 5,
      rule_hash: 'a'.repeat(64),
      rule: { level: 'auto', action: 'task.create', scope: 'dev' },
    }
    expect(policyVersion([reordered])).toBe(policyVersion([rule]))
    expect(policyRuleHash(reordered)).toBe(policyRuleHash(rule))
    expect(policyRuleHash(rule)).toMatch(/^[0-9a-f]{64}$/)
    expect(policyVersion([rule])).not.toBe(policyVersion([second]))
    expect(policyVersion([rule, second])).not.toBe(policyVersion([second, rule]))
    expect(policyVersion([{ ...rule, legacy_tool_action: true }])).not.toBe(policyVersion([rule]))
  })
})

describe('授权依据', () => {
  test('恢复前只核对执行配置还在：读不到时拒绝', () => {
    expect(checkTaskMandateForResume(null)).toMatchObject({
      ok: false,
      error: { code: 'role_missing' },
    })
    expect(checkTaskMandateForResume({ name: 'dev' }).ok).toBe(true)
  })

  test('建任务事件保存授权依据，也可以没有', () => {
    const contract = {
      kind: 'managed',
      goal: 'g',
      workspace: 'ws/product',
      role: 'dev',
      executor: 'fake',
    }
    expect(eventPayloads['task.created'].parse({ contract, mandate })).toMatchObject({ mandate })
    expect(eventPayloads['task.created'].safeParse({ contract }).success).toBe(true)
    expect(taskMandate.safeParse({ ...mandate, created_by: '' }).success).toBe(false)
  })
})
