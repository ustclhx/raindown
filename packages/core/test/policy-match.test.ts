import { expect, test } from 'bun:test'
import { join } from 'node:path'
import {
  type IndexedPolicyRule,
  matchPolicyRules,
  type PolicyRule,
  policiesAtCreate,
  policyRuleHash,
  policyVersion,
} from '../src/policy/index.ts'
import { tempHome, writeText } from './helpers.ts'

/** 策略只剩一个用处：建任务时记下命中了哪些规则，不拦建任务（remove-managed-dispatch D3）。 */

const rules = (...list: PolicyRule[]): IndexedPolicyRule[] =>
  list.map((rule, rule_index) => ({ rule_index, rule }))
const request = { workspace: 'ws/demo', role: 'helper', action: 'delivery.create' }
const hits = (list: IndexedPolicyRule[], over: Partial<typeof request> = {}) =>
  matchPolicyRules(list, { ...request, ...over }).map((r) => r.rule_index)

test('先比范围：项目 > 角色 > 全部', () => {
  const list = rules(
    { scope: '*', action: 'delivery.create', level: 'notify' },
    { scope: 'helper', action: 'delivery.create', level: 'auto' },
    { scope: 'ws/demo', action: 'delivery.create', level: 'auto' },
  )
  expect(hits(list)).toEqual([2])
  expect(hits(list, { workspace: 'ws/other' })).toEqual([1])
  expect(hits(list, { workspace: 'ws/other', role: 'user' })).toEqual([0])
})

test('同一范围再比动作：写全的优先于含 * 的；其余字符按字面匹配', () => {
  const list = rules(
    { scope: '*', action: 'delivery.*', level: 'notify' },
    { scope: '*', action: 'delivery.create', level: 'auto' },
    { scope: '*', action: 'deliveryXcreate', level: 'auto' },
  )
  expect(hits(list)).toEqual([1])
  expect(hits(list, { action: 'delivery.accept' })).toEqual([0])
  expect(hits(list, { action: 'kb.write' })).toEqual([])
})

test('同时命中几条：管得最严的在前，同档按文件里的次序，每条带内容摘要', () => {
  const list = rules(
    { scope: '*', action: 'delivery.create', level: 'auto' },
    { scope: '*', action: 'delivery.create', level: 'draft-approve' },
    { scope: '*', action: 'delivery.create', level: 'auto' },
  )
  expect(hits(list)).toEqual([1, 0, 2])
  for (const hit of matchPolicyRules(list, request)) expect(hit.rule_hash).toBe(policyRuleHash(hit))
})

test('写了命令行或路径条件的规则对建任务不成立', () => {
  const list = rules(
    { scope: '*', action: '*', level: 'auto', when: { command_prefix: 'git push' } },
    { scope: '*', action: '*', level: 'notify', when: {} },
  )
  expect(hits(list)).toEqual([1])
})

test('版本由规则内容与次序决定', () => {
  const a: PolicyRule = { scope: '*', action: 'a', level: 'auto' }
  const b: PolicyRule = { scope: '*', action: 'b', level: 'auto' }
  expect(policyVersion(rules(a, b))).toMatch(/^[0-9a-f]{12}$/)
  expect(policyVersion(rules(a, b))).toBe(policyVersion(rules({ ...a }, { ...b })))
  expect(policyVersion(rules(a, b))).not.toBe(policyVersion(rules(b, a)))
})

test('没有策略文件、整个文件读不懂都等于没有规则；坏的那条跳过，次序编号不变', () => {
  const home = tempHome('raindown-policy-')
  const none = { version: policyVersion([]), rules: [] }
  expect(policiesAtCreate(home)).toEqual(none)
  const file = join(home, 'config/policies.yaml')
  for (const text of ['- scope: [\n', 'scope: "*"\n', '']) {
    writeText(file, text)
    expect(policiesAtCreate(home)).toEqual(none)
  }
  writeText(
    file,
    '- { scope: "*", action: a, level: always }\n- { scope: "*", action: delivery.create, level: auto }\n',
  )
  expect(policiesAtCreate(home).rules.map((r) => r.rule_index)).toEqual([1])
})
