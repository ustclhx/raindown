import { readFile } from 'node:fs/promises'
import { parse } from 'yaml'
import { z } from 'zod'
import { raindownPaths } from '../home.ts'
import { redactSecrets } from '../ledger/redact.ts'
import { fail, ok, type Result } from '../result.ts'
import { workspaceRef } from '../schema/common.ts'
import { formatZodIssues, type ValidationIssue } from '../validation-issue.ts'
import { hasLegacyPolicyAction, normalizePolicyAction } from './actions.ts'
import { policyVersion } from './version.ts'

/** `supervisor`：委托给本 workspace 的 supervisor 判断（D15）；节点对它不放行，按卡住上报。 */
export const policyLevelSchema = z.enum([
  'notify',
  'draft-approve',
  'supervisor',
  'auto-report',
  'auto',
])
export type PolicyLevel = z.infer<typeof policyLevelSchema>

export const policyRuleSchema = z
  .strictObject({
    scope: z.union([
      z.literal('*'),
      workspaceRef,
      z.string().regex(/^[^\s/*]+$/, '应为执行配置名、ws/<id> 或 *'),
    ]),
    action: z.string().regex(/^[^\s]+$/, '应为动作 id 或含 * 的动作模式'),
    level: policyLevelSchema,
    when: z
      .strictObject({
        command_prefix: z.string().trim().min(1).optional().meta({
          description:
            '按原始命令词严格匹配前缀（不消去环境变量赋值、包装命令或执行文件路径，只接受空格与可见 ASCII）；串联请求的每段命令都必须满足',
        }),
        paths: z.array(z.string().min(1)).min(1).optional().meta({
          description: '每个请求路径都须匹配至少一个模式；支持 *、**、?，路径使用 /',
        }),
        push_to: z.literal('task_branch').optional().meta({
          description:
            '只用于 git.push：单段 git push 推到执行器上报的任务分支（非默认分支），节点上报 push_env_ok，命令在任务 worktree 中执行；任何不确定都不满足',
        }),
        gh_scope: z.literal('workspace_repo').optional().meta({
          description:
            '用于 gh pr create|view|diff：不带 -R/--repo 与 --body-file、无环境变量前缀、--head 只能是任务分支、节点上报 gh_env_ok，命令在任务 worktree 中执行',
        }),
      })
      .optional(),
  })
  .refine((rule) => rule.when?.push_to === undefined || rule.action === 'git.push', {
    path: ['when', 'push_to'],
    message: 'push_to 只能用于 action: git.push',
  })

export const policiesConfigSchema = z
  .array(policyRuleSchema)
  .meta({ title: 'Raindown policies config', description: 'config/policies.yaml：策略规则数组' })

export type PolicyRule = z.infer<typeof policyRuleSchema>
export interface IndexedPolicyRule {
  /** YAML 数组中的原始索引，从 0 开始；跳过坏规则后也不重新编号。 */
  rule_index: number
  rule: PolicyRule
  /** 仅由加载器标记：从旧 MCP 工具名规范化而来的规则。 */
  legacy_tool_action?: true | undefined
  /** 入账脱敏前的规则内容摘要；用于追踪跨版本授权依赖。 */
  rule_hash?: string | undefined
}
export interface PolicyConfig {
  version: string
  rules: IndexedPolicyRule[]
  errors: (ValidationIssue & { rule_index: number })[]
  warnings: (ValidationIssue & { rule_index: number })[]
}

/** 只有 level 没写或不认识时，这条规则按它生效：跳过会让请求落到更宽的自动放行规则上。 */
const UNKNOWN_LEVEL_AS: PolicyLevel = 'draft-approve'

// 只回显短文本。列表或对象可能通过 YAML 别名指向自身，不能直接序列化。
function displayPolicyText(value: string): string {
  if (value.length > 64) return '（内容过长，已隐藏）'
  return redactSecrets(value)
}

function displayLevel(value: unknown): string {
  if (Array.isArray(value)) return '列表'
  if (typeof value === 'object') return '对象'
  return JSON.stringify(typeof value === 'string' ? displayPolicyText(value) : value)
}

function unknownLevelMessage(rule: PolicyRule, written: unknown): string {
  const problem =
    written === undefined || written === null
      ? '没有写处理方式（level）'
      : `处理方式（level）写的是 ${displayLevel(written)}，系统不认识`
  return `（范围 ${displayPolicyText(rule.scope)}，动作 ${displayPolicyText(rule.action)}）${problem}。可用的值：${policyLevelSchema.options.join('、')}。改正之前，这条规则按要你本人批准（${UNKNOWN_LEVEL_AS}）处理，不会自动放行`
}

/**
 * 文件级错误返回失败；单条规则错误集中在 `errors` 里报告。
 * 只有 level 写错的规则按要本人批生效；其他字段写错的规则看不出想管什么，排除该条。
 */
export async function loadPoliciesConfig(home: string): Promise<Result<PolicyConfig>> {
  const file = 'config/policies.yaml'
  let text: string
  try {
    text = await readFile(raindownPaths(home).policiesConfig, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT')
      return ok({ version: policyVersion([]), rules: [], errors: [], warnings: [] })
    return fail('failure', 'read_failed', `无法读取 ${file}：${String(err)}`)
  }
  let input: unknown
  try {
    input = parse(text) ?? []
  } catch (err) {
    return fail('failure', 'invalid_config', `${file} 不是合法的 YAML：${String(err)}`)
  }
  const list = z.array(z.unknown()).safeParse(input)
  if (!list.success) return fail('failure', 'invalid_config', `${file} 必须是规则数组`)
  const rules: IndexedPolicyRule[] = []
  const errors: PolicyConfig['errors'] = []
  const warnings: PolicyConfig['warnings'] = []
  list.data.forEach((raw, rule_index) => {
    const parsed = policyRuleSchema.safeParse(raw)
    // 换上合法的 level 重新校验整条规则：通过了，才说明其余字段（含跨字段限制）都没有写错。
    const effective =
      parsed.success || raw === null || typeof raw !== 'object' || Array.isArray(raw)
        ? parsed
        : policyRuleSchema.safeParse({ ...raw, level: UNKNOWN_LEVEL_AS })
    if (effective.success) {
      const originalAction = effective.data.action
      const action = normalizePolicyAction(originalAction)
      rules.push({
        rule_index,
        rule: { ...effective.data, action },
        ...(originalAction.startsWith('tool:mcp__flow__')
          ? { legacy_tool_action: true as const }
          : {}),
      })
      if (action !== originalAction || hasLegacyPolicyAction(originalAction)) {
        warnings.push({
          file,
          rule_index,
          field: 'action',
          code: 'legacy_policy_action',
          message:
            action !== originalAction
              ? `第 ${rule_index + 1} 条规则：旧动作 ${originalAction} 已按 ${action} 匹配，请更新配置`
              : `第 ${rule_index + 1} 条规则：旧命名模式 ${originalAction} 无法安全规范化，已保留原规则，请手动更新配置`,
        })
      }
      if (!parsed.success) {
        const written = (raw as { level?: unknown }).level
        errors.push({
          file,
          rule_index,
          field: 'level',
          code: written === undefined ? 'missing_field' : 'invalid_field',
          message: `第 ${rule_index + 1} 条规则${unknownLevelMessage(effective.data, written)}`,
        })
      }
    } else if (!parsed.success) {
      // level 写错时 zod 不再做跨字段检查，补上换档位后才查出的问题，一次报全。
      const found =
        effective === parsed
          ? parsed.error.issues
          : [
              ...parsed.error.issues.filter((issue) => issue.path[0] === 'level'),
              ...effective.error.issues,
            ]
      // strictObject 的未知键 issue 位于父对象，展开后才能精确报告拼错的字段。
      const issues = found.flatMap<z.core.$ZodIssue>((issue) =>
        issue.code === 'unrecognized_keys'
          ? issue.keys.map((key) => ({ ...issue, path: [...issue.path, key] }))
          : [issue],
      )
      errors.push(
        ...formatZodIssues(issues, raw, { file }).map((issue) => ({
          ...issue,
          field: issue.field ?? '$',
          rule_index,
          message: `第 ${rule_index + 1} 条规则：${issue.message}。改正之前，这条规则不起作用，原本要你批准的操作可能按别的规则自动放行`,
        })),
      )
    }
  })
  return ok({ version: policyVersion(rules), rules, errors, warnings })
}
