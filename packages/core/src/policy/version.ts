import { createHash } from 'node:crypto'
import { z } from 'zod'
import { canonicalJson } from '../deliverables/version.ts'
import type { IndexedPolicyRule } from './config.ts'

export const policyVersionSchema = z.string().regex(/^[0-9a-f]{12}$/)
export const policyRuleHashSchema = z.string().regex(/^[0-9a-f]{64}$/)

/** 单条规则的内容摘要，不包含原始数组索引。 */
export const policyRuleHash = (rule: IndexedPolicyRule): string =>
  createHash('sha256').update(canonicalJson(rule.rule)).digest('hex')

/** 有效规则数组的版本，规则顺序参与计算。 */
export const policyVersion = (rules: readonly IndexedPolicyRule[]): string =>
  createHash('sha256')
    .update(canonicalJson(rules.map((rule) => rule.rule)))
    .digest('hex')
    .slice(0, 12)
