import { writtenDeliverable } from '../deliverables/builtin.ts'
import { type MisconfiguredCode, ruleOwnerProblem } from '../principals/permits.ts'
import { type Capability, type PrincipalKind, quotedCapability } from '../principals/types.ts'
import { readSourceSync, type SourceRead, sourceFilePath } from '../sources/load.ts'
import { type RuleFacts, rulePageProblem } from './page.ts'
import {
  type AutomationRule,
  impossibleConditionProblem,
  RULE_DEFAULT_DELIVERABLE,
} from './schema.ts'

/**
 * 一条规则此刻配得对不对（add-observations-and-triage D9、P8）：写入时（官方入口）、`raindown doctor` 和
 * 触发时（中枢现查）共用这一个判断。写入时不对就 `invalid_role`，触发时不对就不建任务、记 `misconfigured`
 * （问题码写进 `automation.fired.detail_code`）。
 *
 * 只看规则引用的文件：数据源、做法页、主人能进的项目与能力。能不能读外部内容与首次签发的证据是否一致、
 * 有没有有效凭据由中枢另核（它们要读登记表）。
 */

export interface RuleOwner {
  id: string
  kind: PrincipalKind
  workspaces: readonly string[]
  can: readonly (Capability | string)[]
  reads_external: boolean
}

export interface RuleProblem {
  /** 角色文件里的字段路径，例如 `automation.0.when.source`。 */
  path: string
  message: string
  /** `always_retired` 只在保存和体检时有：这种规则不登记，触发不到。 */
  code: MisconfiguredCode | 'always_retired'
  /** 规则本身没写错，是它引用的这些文件写坏了（相对数据目录的路径）。 */
  blocked_by?: string[]
}

/** 问题码给人看的一句话（收件箱条目与 doctor 用）。 */
export const MISCONFIGURED_TEXT: Readonly<Record<MisconfiguredCode, string>> = {
  role_invalid: '角色文件有问题，这个角色现在不能用',
  act_capability: `角色开了${quotedCapability('task_create')}，写了自动化规则的角色不能开它`,
  external_reader_required: '这条规则要建的任务含外部内容，但这个角色不能读外部内容',
  source_missing: '规则引用的数据源不存在',
  source_not_in_scope: '规则引用的数据源不在这个角色能进的项目里',
  source_invalid: '规则引用的数据源文件有问题',
  workspace_not_allowed: '定时规则写的项目不在这个角色能进的项目里',
  deliverable_missing: '规则写的交付约定没有了，请改选一页做法',
  playbook_unusable: '规则选的做法现在不能用',
  deliverable_has_hub_probe: '审查规则用的交付约定里有自动检查，审查任务不能用这种约定',
  deliverable_probe_invalid:
    '规则选的做法要取证的数据源不能用：要和任务在同一个项目、是内部的、并且设了探测',
  impossible_condition: '规则的条件永远凑不齐',
  reads_external_mismatch: '角色文件里“能不能读外部内容”和第一次签发凭据时不一样',
  no_credential: '这个角色还没有有效的凭据，建了任务它也领不了',
}

export const ALWAYS_RETIRED_TEXT =
  '到点就开的不再写在规则里，这条没有在执行：照“每天检查”那份样例写成做法，用 every 写几点开始，再到项目里打开'

/** 规则会在哪几个项目建任务：审查跟着交的那张任务走，是主人能进的每一个；数据源读不出为空。 */
export const ruleOpensIn = (
  rule: AutomationRule,
  source: SourceRead | null,
  owner: Pick<RuleOwner, 'workspaces'>,
): readonly string[] =>
  rule.when.on === 'schedule'
    ? [rule.when.workspace]
    : rule.when.on === 'delivered'
      ? owner.workspaces
      : source?.state === 'ok'
        ? [source.source.workspace]
        : []

/** 数据规则引用的数据源；别的规则为 null。 */
export const ruleSourceSync = (
  { home, workspaces }: Pick<RuleFacts, 'home' | 'workspaces'>,
  { when }: AutomationRule,
): SourceRead | null => (when.on === 'data' ? readSourceSync(home, when.source, workspaces) : null)

/** 第 `i` 条规则的问题；没问题为空。 */
export function ruleConfigProblems(
  rule: AutomationRule,
  i: number,
  owner: RuleOwner,
  facts: RuleFacts,
): RuleProblem[] {
  const source = ruleSourceSync(facts, rule)
  const at = (path: string) => `automation.${i}${path ? `.${path}` : ''}`
  const out: RuleProblem[] = []
  const push = (path: string, code: RuleProblem['code'], message: string, blocked_by?: string[]) =>
    out.push({ path: at(path), code, message, ...(blocked_by ? { blocked_by } : {}) })
  let opensExternal = false
  if (rule.when.on === 'data') {
    const id = rule.when.source
    const read = source
    if (read === null || read.state === 'absent') {
      push(
        'when.source',
        'source_missing',
        `数据源 ${id} 不存在，请换成已有的数据源，或用 raindown source add 新建`,
      )
    } else if (read.state === 'invalid') {
      const by = read.blocked_by ?? [sourceFilePath(id)]
      const why = `数据源 ${id} 现在用不了，不用改这条规则：先改好 ${by.join('、')}`
      push('when.source', 'source_invalid', why, by)
    } else {
      const src = read.source
      opensExternal = src.origin === 'external'
      if (!owner.workspaces.includes(src.workspace)) {
        push(
          'when.source',
          'source_not_in_scope',
          `数据源 ${id} 属于项目 ${src.workspace}，这个角色现在不能进。请先把 ${src.workspace} 加进它能进的项目。`,
        )
      }
      const impossible = impossibleConditionProblem(rule, src)
      if (impossible) push('if.n', 'impossible_condition', impossible)
    }
  }
  if (rule.when.on === 'schedule' && !owner.workspaces.includes(rule.when.workspace)) {
    push(
      'when.workspace',
      'workspace_not_allowed',
      `定时规则写的项目 ${rule.when.workspace}，这个角色现在不能进。请先把 ${rule.when.workspace} 加进它能进的项目。`,
    )
  }
  const owned = ruleOwnerProblem(owner, opensExternal)
  if (owned === 'act_capability') {
    push(
      '',
      'act_capability',
      `写了自动化规则的角色不能开${quotedCapability('task_create')}：自动化建的任务都是只读的`,
    )
  } else if (owned === 'external_reader_required') {
    push(
      'when.source',
      'external_reader_required',
      '这条规则看的是外部数据源，建出的任务含外部内容：规则的主人必须能读外部内容',
    )
  }
  if (rule.if.check === 'always') push('if.check', 'always_retired', ALWAYS_RETIRED_TEXT)
  const { open, playbook, deliverable } = rule.then
  if (playbook !== undefined && deliverable !== undefined) {
    const both = '同时写了 deliverable 和 playbook，不知道按哪个做：只留 playbook'
    push('then.deliverable', 'playbook_unusable', both)
  } else if (playbook === undefined) {
    const written = writtenDeliverable(deliverable, RULE_DEFAULT_DELIVERABLE[open])
    if (!written.ok) push('then.deliverable', 'deliverable_missing', written.error.message)
  } else if (rule.when.on !== 'data' || source?.state === 'ok') {
    const [first, ...more] = ruleOpensIn(rule, source, owner)
    const where = more.length === 0 ? (first ?? null) : null
    const why = rulePageProblem(facts, playbook, open, owner, where)
    if (why !== null) push('then.playbook', why.code, why.message)
  }
  return out
}

/** 一个角色全部规则的问题（写入时与 doctor 用）。 */
export const rulesConfigProblems = (
  owner: RuleOwner,
  rules: readonly AutomationRule[],
  facts: RuleFacts,
): RuleProblem[] => rules.flatMap((rule, i) => ruleConfigProblems(rule, i, owner, facts))
