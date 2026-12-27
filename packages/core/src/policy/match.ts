import { z } from 'zod'
import { type IndexedPolicyRule, type PolicyLevel, policyRuleSchema } from './config.ts'
import { policyRuleHash, policyRuleHashSchema } from './version.ts'

/** 命中的规则，建任务时写进任务的授权依据（mandate）；`rule_hash` 是规则内容的摘要。 */
export const indexedPolicyRuleSchema = z.strictObject({
  rule_index: z.number().int().min(0),
  rule: policyRuleSchema,
  rule_hash: policyRuleHashSchema.optional(),
})

export interface PolicyRequest {
  workspace: string
  /** 建任务的人：`user` 或角色标识。 */
  role: string
  action: string
}

/** 同时命中几条时，管得最严的排在前面。 */
const CONSERVATISM: Record<PolicyLevel, number> = {
  auto: 0,
  'auto-report': 1,
  'draft-approve': 2,
  notify: 4,
}

/** 动作模式只支持 `*`，其余字符按字面匹配。 */
function actionMatches(pattern: string, action: string): boolean {
  const source = pattern
    .split('*')
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*')
  return new RegExp(`^${source}$`).test(action)
}

function scopeRank(scope: string, request: PolicyRequest): number {
  if (scope === request.workspace && scope.startsWith('ws/')) return 2
  if (scope === request.role && scope !== '*') return 1
  return scope === '*' ? 0 : -1
}

/** `when` 里的条件说的都是命令行和文件路径，建任务没有这些，写了条件的规则对它不成立。 */
const hasCondition = (rule: IndexedPolicyRule['rule']) =>
  Object.values(rule.when ?? {}).some((value) => value !== undefined)

/**
 * 这个动作命中的策略规则：先比范围（项目 > 角色 > 全部），再比动作（写全的 > 含 `*` 的）。
 * 只用来记进任务的授权依据，不拦操作：谁能建任务由身份和角色能力决定。
 */
export function matchPolicyRules(
  rules: readonly IndexedPolicyRule[],
  request: PolicyRequest,
): IndexedPolicyRule[] {
  const candidates = rules.filter(
    ({ rule }) =>
      scopeRank(rule.scope, request) >= 0 &&
      actionMatches(rule.action, request.action) &&
      !hasCondition(rule),
  )
  const bestScope = Math.max(-1, ...candidates.map(({ rule }) => scopeRank(rule.scope, request)))
  const scoped = candidates.filter(({ rule }) => scopeRank(rule.scope, request) === bestScope)
  const exact = scoped.filter(({ rule }) => !rule.action.includes('*'))
  return (exact.length > 0 ? exact : scoped)
    .sort(
      (a, b) =>
        CONSERVATISM[b.rule.level] - CONSERVATISM[a.rule.level] || a.rule_index - b.rule_index,
    )
    .map((rule) => ({ ...rule, rule_hash: policyRuleHash(rule) }))
}
