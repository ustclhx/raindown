import { HUB_PROBE_CHECKER_ID } from '../deliverables/checkers.ts'
import { loadDeliverable } from '../deliverables/load.ts'
import { NO_REGISTERED_SECRETS, type RegisteredSecrets } from '../deliverables/secrets.ts'
import type { PinnedDeliverable } from '../deliverables/types.ts'
import { type MisconfiguredCode, ruleOwnerProblem } from '../principals/permits.ts'
import { type Capability, type PrincipalKind, quotedCapability } from '../principals/types.ts'
import type { Result } from '../result.ts'
import { readSourceSync, type SourceRead, sourceFilePath } from '../sources/load.ts'
import { brokenFileText } from '../workspaces.ts'
import { type AutomationRule, impossibleConditionProblem, ruleDeliverable } from './schema.ts'

/**
 * 一条规则此刻配得对不对（add-observations-and-triage D9、P8）：写入时（官方入口）、`raindown doctor` 和
 * 触发时（中枢现查）共用这一个判断。写入时不对就 `invalid_role`，触发时不对就不开任务、记 `misconfigured`
 * （问题码写进 `automation.fired.detail_code`）。
 *
 * 只看规则引用的文件：数据源、交付约定、主人能进的项目与能力。能不能读外部内容与首次签发的证据是否一致、
 * 有没有有效凭据由中枢另核（它们要读登记表）。
 */

export interface RuleOwner {
  id: string
  kind: PrincipalKind
  workspaces: readonly string[]
  can: readonly (Capability | string)[]
  reads_external: boolean
}

/** 一条规则用到的文件：数据规则的数据源、规则用的交付约定。 */
export interface RuleFiles {
  /** 数据规则引用的数据源；别的规则为 null。 */
  source: SourceRead | null
  deliverable: Result<PinnedDeliverable>
}

export interface RuleProblem {
  /** 角色文件里的字段路径，例如 `automation.0.when.source`。 */
  path: string
  message: string
  code: MisconfiguredCode
  /** 规则本身没写错，是它引用的这些文件写坏了（相对数据目录的路径）。 */
  blocked_by?: string[]
}

/** 问题码给人看的一句话（收件箱条目与 doctor 用）。 */
export const MISCONFIGURED_TEXT: Readonly<Record<MisconfiguredCode, string>> = {
  role_invalid: '角色文件有问题，这个角色现在不能用',
  act_capability: `角色开了${quotedCapability('task_create')}，写了自动化规则的角色不能开它`,
  external_reader_required: '这条规则要开的任务含外部内容，但这个角色不能读外部内容',
  source_missing: '规则引用的数据源不存在',
  source_not_in_scope: '规则引用的数据源不在这个角色能进的项目里',
  source_invalid: '规则引用的数据源文件有问题',
  workspace_not_allowed: '定时规则写的项目不在这个角色能进的项目里',
  deliverable_missing: '规则用的交付约定没有了，或者文件写坏了',
  deliverable_has_hub_probe: '审查规则用的交付约定里有自动检查，审查任务不能用这种约定',
  deliverable_probe_invalid:
    '规则用的交付约定里的自动检查指向的数据源不能用：要和任务在同一个项目、是内部的、并且设了探测',
  impossible_condition: '规则的条件永远凑不齐',
  reads_external_mismatch: '角色文件里“能不能读外部内容”和第一次签发凭据时不一样',
  no_credential: '这个角色还没有有效的凭据，开了任务它也领不了',
}

const hasHubProbe = (d: PinnedDeliverable) =>
  d.spec.checks.some((c) => c.checker === HUB_PROBE_CHECKER_ID)

/** 第 `i` 条规则的问题；没问题为空。 */
export function ruleConfigProblems(
  rule: AutomationRule,
  i: number,
  owner: RuleOwner,
  files: RuleFiles,
): RuleProblem[] {
  const at = (path: string) => `automation.${i}${path ? `.${path}` : ''}`
  const out: RuleProblem[] = []
  const push = (path: string, code: MisconfiguredCode, message: string, blocked_by?: string[]) =>
    out.push({ path: at(path), code, message, ...(blocked_by ? { blocked_by } : {}) })
  let opensExternal = false
  if (rule.when.on === 'data') {
    const id = rule.when.source
    const read = files.source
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
      `写了自动化规则的角色不能开${quotedCapability('task_create')}：自动化开的任务都是只读的`,
    )
  } else if (owned === 'external_reader_required') {
    push(
      'when.source',
      'external_reader_required',
      '这条规则看的是外部数据源，开出的任务含外部内容：规则的主人必须能读外部内容',
    )
  }
  if (!files.deliverable.ok) {
    const name = ruleDeliverable(rule)
    const file = `config/deliverables/${name}.yaml`
    // `init` 只补缺的文件，不会覆盖已有的坏文件：写坏了只能改好它。
    if (files.deliverable.error.code === 'invalid_deliverable') {
      push('then.deliverable', 'deliverable_missing', brokenFileText(`交付约定 ${name} `, file), [
        file,
      ])
    } else {
      push(
        'then.deliverable',
        'deliverable_missing',
        `没有交付约定 ${name}：在 ${file} 写一份，或换成已有的；Raindown 自带的几份运行 raindown init 会补上`,
      )
    }
  } else if (rule.then.open === 'review' && hasHubProbe(files.deliverable.data)) {
    push(
      'then.deliverable',
      'deliverable_has_hub_probe',
      `交付约定 ${ruleDeliverable(rule)} 里有自动检查，审查任务不能用它，请换一份交付约定。`,
    )
  }
  return out
}

/** 同步读出一条规则用到的文件（触发时现读）。 */
export function ruleFilesSync(
  home: string,
  rule: AutomationRule,
  workspaces: readonly string[],
  registeredSecrets: RegisteredSecrets = NO_REGISTERED_SECRETS,
): RuleFiles {
  return {
    source: rule.when.on === 'data' ? readSourceSync(home, rule.when.source, workspaces) : null,
    deliverable: loadDeliverable(home, ruleDeliverable(rule), { registeredSecrets }),
  }
}

/** 一个角色全部规则的问题（写入时与 doctor 用）。 */
export function rulesConfigProblems(
  home: string,
  owner: RuleOwner,
  rules: readonly AutomationRule[],
  workspaces: readonly string[],
): RuleProblem[] {
  return rules.flatMap((rule, i) =>
    ruleConfigProblems(rule, i, owner, ruleFilesSync(home, rule, workspaces)),
  )
}
