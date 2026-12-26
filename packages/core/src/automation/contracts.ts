import type { DeliveryContract } from '../ledger/task.ts'
import { type AutomationRule, expandGoal, ruleDeliverable } from './schema.ts'

/**
 * 自动化开的任务的合同形状（add-observations-and-triage D14）：目标 = 规则目标填好占位；负责人是使用者本人；
 * 指给规则主人；项目与上下文按 D9 表——分诊在数据源的项目、上下文 `source:<标识>`；审查在原任务的项目、
 * 上下文 `task:<编号>`；定时在规则写明的项目、上下文为空，
 * 条件是知识线索时是那几条线索。
 *
 * 只是构造函数，第 1A 节不建单。建单时中枢照现有合同模式（字符串长度等）再验一遍。
 */

export type AutomationContract = Omit<DeliveryContract, 'idempotency_key' | 'parent' | 'trial'>

type RuleOf<On extends AutomationRule['when']['on']> = AutomationRule & {
  when: Extract<AutomationRule['when'], { on: On }>
}

const base = (rule: AutomationRule, owner: string, goal: string, workspace: string) => ({
  kind: 'delivery' as const,
  goal,
  workspace,
  owner: 'user',
  deliverable: ruleDeliverable(rule),
  assignee: owner,
})

/** 分诊任务：数据源的项目，上下文是这个数据源。 */
export function triageContract(
  owner: string,
  rule: RuleOf<'data'>,
  source: { id: string; workspace: string },
): AutomationContract {
  return {
    ...base(rule, owner, expandGoal(rule.then.goal, { source: source.id }), source.workspace),
    context: [`source:${source.id}`],
  }
}

/** 审查任务：原任务的项目，上下文是原任务。 */
export function reviewContract(
  owner: string,
  rule: RuleOf<'delivered'>,
  reviewed: { task: string; workspace: string },
): AutomationContract {
  return {
    ...base(rule, owner, expandGoal(rule.then.goal, { task: reviewed.task }), reviewed.workspace),
    context: [`task:${reviewed.task}`],
  }
}

/** 定时任务：规则写明的项目，上下文是知识线索；没有线索这个条件的为空。 */
export function scheduleContract(
  owner: string,
  rule: RuleOf<'schedule'>,
  signals: readonly string[] = [],
): AutomationContract {
  return { ...base(rule, owner, rule.then.goal, rule.when.workspace), context: [...signals] }
}
