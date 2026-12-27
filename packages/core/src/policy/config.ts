import { readFileSync } from 'node:fs'
import { parse } from 'yaml'
import { z } from 'zod'
import { raindownPaths } from '../home.ts'
import { workspaceRef } from '../schema/common.ts'
import { policyVersion } from './version.ts'

export const policyLevelSchema = z.enum(['notify', 'draft-approve', 'auto-report', 'auto'])
export type PolicyLevel = z.infer<typeof policyLevelSchema>

export const policyRuleSchema = z.strictObject({
  scope: z.union([
    z.literal('*'),
    workspaceRef,
    z.string().regex(/^[^\s/*]+$/, '应为角色标识、ws/<id> 或 *'),
  ]),
  action: z.string().regex(/^[^\s]+$/, '应为动作 id 或含 * 的动作模式'),
  level: policyLevelSchema,
  when: z
    .strictObject({
      command_prefix: z.string().trim().min(1).optional(),
      paths: z.array(z.string().min(1)).min(1).optional(),
      push_to: z.literal('task_branch').optional(),
      gh_scope: z.literal('workspace_repo').optional(),
    })
    .optional()
    .meta({ description: '命令行与文件路径条件；写了条件的规则对建任务不成立' }),
})

export type PolicyRule = z.infer<typeof policyRuleSchema>
export interface IndexedPolicyRule {
  /** YAML 数组中的原始索引，从 0 开始；跳过坏规则后也不重新编号。 */
  rule_index: number
  rule: PolicyRule
  /** 入账脱敏前的规则内容摘要。 */
  rule_hash?: string | undefined
}
export interface PolicyConfig {
  version: string
  rules: IndexedPolicyRule[]
}

/**
 * 建任务时用的策略：现读 `config/policies.yaml`。没有这个文件、整个文件读不懂都等于没有规则，看不懂的那条跳过：
 * 策略只记进任务的授权依据，不拦建任务。
 */
export function policiesAtCreate(home: string): PolicyConfig {
  let input: unknown = []
  try {
    input = parse(readFileSync(raindownPaths(home).policiesConfig, 'utf8')) ?? []
  } catch {
    // 按没有规则处理。
  }
  const rules = (Array.isArray(input) ? input : []).flatMap(
    (raw, rule_index): IndexedPolicyRule[] => {
      const parsed = policyRuleSchema.safeParse(raw)
      return parsed.success ? [{ rule_index, rule: parsed.data }] : []
    },
  )
  return { version: policyVersion(rules), rules }
}
