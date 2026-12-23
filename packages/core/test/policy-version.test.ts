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
} from '../src/index.ts'
import { tempHome, writeText } from './helpers.ts'

/** 策略版本与规则摘要的算法，以及任务创建时固化的授权依据。 */

const homes: string[] = []
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(dirname(home), { recursive: true, force: true })
})

const rule: IndexedPolicyRule = {
  rule_index: 0,
  rule: { scope: 'dev', action: 'task.create', level: 'auto' },
}

describe('策略版本与规则摘要', () => {
  async function load(yaml: string) {
    const home = tempHome('raindown-policy-version-')
    homes.push(home)
    writeText(join(home, 'config/policies.yaml'), yaml)
    const r = await loadPoliciesConfig(home)
    if (!r.ok) throw new Error(r.error.message)
    return r.data
  }

  test('注释、空白、键的顺序和被跳过的坏规则不影响版本；旧管理动作归一后相同', async () => {
    const before = await load('- scope: dev\n  action: flow.admin\n  level: auto\n')
    const after = await load(
      '# 注释\n- scope: "*bad*"\n  action: task.create\n  level: auto\n\n- level: auto\n  action: raindown.admin\n  scope: dev\n',
    )
    expect(before.errors).toEqual([])
    expect(after.errors).toHaveLength(1)
    // 坏规则跳过后，保留下来的规则仍用原来的序号。
    expect(after.rules.map((r) => r.rule_index)).toEqual([1])
    expect(after.version).toBe(before.version)
    expect(after.version).toMatch(/^[0-9a-f]{12}$/)
  })

  test('旧工具名归一成同一条规则，但版本不同', async () => {
    const yaml = (tool: string) => `- scope: dev\n  action: tool:${tool}\n  level: notify\n`
    const legacy = await load(yaml('mcp__flow__task_create'))
    const modern = await load(yaml('mcp__raindown__task_create'))
    expect(legacy.rules[0]?.rule).toEqual(modern.rules[0]?.rule as never)
    expect(legacy.version).not.toBe(modern.version)
  })

  test('规则内容和顺序改变版本；原始序号与缓存的摘要不参与', () => {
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
  test('恢复任务时执行配置已删除：拒绝；还在：本人和中枢建的任务都可以恢复', () => {
    // 只传执行配置：恢复本人和中枢建的任务，只看它还在不在。
    const missing = { role: null } as Parameters<typeof checkTaskMandateForResume>[1]
    const present = { role: {} } as Parameters<typeof checkTaskMandateForResume>[1]
    for (const created_by of ['user', 'hub']) {
      expect(checkTaskMandateForResume({ created_by }, missing)).toMatchObject({
        ok: false,
        error: { code: 'role_missing' },
      })
      expect(checkTaskMandateForResume({ created_by }, present).ok).toBe(true)
    }
  })

  test('建任务事件带授权依据时原样保存，不带也能重放；版本格式不对被拒', () => {
    const contract = {
      kind: 'managed',
      goal: 'g',
      workspace: 'ws/product',
      role: 'dev',
      executor: 'fake',
    }
    const mandate = {
      created_by: 'user',
      origin: 'user',
      policy_version: policyVersion([rule]),
      matched_rules: [rule],
    }
    const created = eventPayloads['task.created']
    expect(created.parse({ contract, mandate })).toMatchObject({ mandate })
    expect(created.safeParse({ contract }).success).toBe(true)
    expect(
      created.safeParse({ contract, mandate: { ...mandate, policy_version: 'invalid' } }).success,
    ).toBe(false)
  })
})
