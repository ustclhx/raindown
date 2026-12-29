import {
  type DeliveryContract,
  deriveProvenance,
  type EventPayload,
  type PinnedDeliverable,
  type Provenance,
  type ProvenanceInput,
  reviewGroup,
  scheduleGroup,
  type TaskBasis,
  type TaskKnowledge,
  triageGroup,
  USER_ACTOR,
} from '@raindown/core'
import type { EventInput } from '../ledger/store.ts'

/**
 * 中枢建的交付任务：都由中枢写入（写入者 `hub`），只读、负责人是使用者本人、指给一个角色。分两种：
 * - 按规则开的 `hubTaskCreated`（add-observations-and-triage D14）：分诊、定时、审查，指给规则主人，必带自动化来源；
 *   外部数据源引出的带来源标记，审查任务带 `review_of`。
 * - 按来源开的 `basisTaskCreated`（add-task-sharing-rules D1）：工作流的步骤、规范复核，带 `basis`。
 *
 * 只生成事件，不写账本：调用方用 `ledger.append(draft, { actor: 'hub' })` 写入，写入收口照常核对分组、
 * 指派、审查对象等约束（`hub/src/ledger/observation-checks.ts`）。
 */
export interface HubTaskInput {
  workspace: string
  /** 规则写的目标（占位已填好；对象只写摘要）。 */
  goal: string
  context?: string[]
  deliverable: PinnedDeliverable
  /** 规则主人：任务指给它。 */
  role: string
  rule: string
  open: 'triage' | 'task' | 'review'
  /** 条件摘要（D10）。 */
  cond: string
  review_of?: { task: string; submission_id: string }
  /** 来源标记的推导输入（D12）：分诊按数据源、审查按原任务与结果单、定时不带。 */
  mark: Extract<ProvenanceInput, { target: 'triage_task' | 'review_task' | 'schedule_task' }>
  policyVersion: string
  /** 开单前取好的知识库快照构造的规范（add-reviewed-knowledge D8）；中枢开的任务不指定技能。 */
  knowledge: TaskKnowledge
  /**
   * 叫醒计划（add-observations-and-triage D14、role-wake）：规则主人登记了叫醒方式时由中枢算出，
   * `{ role: 主人, pickup_minutes: 主人此刻的值 }`；没登记不带。
   */
  wakePlan?: { role: string; pickup_minutes: number }
  /** 约定含中枢取证时中枢固定的数据源快照（D14、D22）；不含不带。 */
  /** 写进上下文的知识线索（add-knowledge-evolution D2）：随建单入账，同一条规则不再派。 */
  signals?: string[]
  probeSnapshot?: { id: string; workspace: string; origin: 'internal'; criteria: string }
}

/** 自动化分组：分诊按（主人、规则、条件），定时按（主人、规则、项目），审查按（主人、规则、原任务、结果单）。 */
export function automationGroupOf(i: HubTaskInput): string {
  switch (i.open) {
    case 'triage':
      return triageGroup(i.role, i.rule, i.cond)
    case 'task':
      return scheduleGroup(i.role, i.rule, i.workspace)
    case 'review':
      if (i.review_of === undefined) throw new Error('审查任务要带 review_of')
      return reviewGroup(i.role, i.rule, i.review_of.task, i.review_of.submission_id)
  }
}

/** 两种开法共有的一半：写入者是中枢、负责人是使用者、只读、指给一个角色。 */
type CommonInput = Pick<
  HubTaskInput,
  | 'workspace'
  | 'goal'
  | 'context'
  | 'deliverable'
  | 'role'
  | 'policyVersion'
  | 'knowledge'
  | 'wakePlan'
>

function created(
  id: string,
  i: CommonInput & Pick<BasisTaskInput, 'playbook'>,
  own: Pick<
    EventPayload<'task.created'>,
    'automation' | 'basis' | 'review_of' | 'provenance' | 'probe_snapshot'
  >,
): EventInput {
  const contract: DeliveryContract = {
    kind: 'delivery',
    goal: i.goal,
    workspace: i.workspace,
    owner: USER_ACTOR,
    deliverable: i.deliverable.name,
    ...(i.playbook === undefined ? {} : { playbook: i.playbook }),
    assignee: i.role,
    // 中枢开的任务不要求本人亲自看（add-auto-accept D3）：约定里有人工确认的仍然要。
    owner_sign_off: false,
    ...(i.context === undefined ? {} : { context: [...i.context] }),
  }
  return {
    type: 'task.created',
    task_id: id,
    workspace: i.workspace,
    payload: {
      contract,
      mandate: { created_by: 'hub', origin: 'hub', policy_version: i.policyVersion },
      deliverable: i.deliverable,
      knowledge: i.knowledge,
      readonly: true,
      ...own,
      ...(i.wakePlan === undefined ? {} : { wake_plan: i.wakePlan }),
    },
  } as EventInput
}

/** 按规则开的任务：分诊、定时、审查，必带自动化来源。 */
export function hubTaskCreated(id: string, i: HubTaskInput): EventInput {
  const provenance = deriveProvenance(i.mark)
  return created(id, i, {
    automation: {
      role: i.role,
      rule: i.rule,
      open: i.open,
      group: automationGroupOf(i),
      cond: i.cond,
      ...(i.signals === undefined ? {} : { signals: i.signals }),
    },
    ...(i.review_of === undefined ? {} : { review_of: i.review_of }),
    ...(provenance === undefined ? {} : { provenance }),
    ...(i.probeSnapshot === undefined ? {} : { probe_snapshot: i.probeSnapshot }),
  })
}

/**
 * 按来源开的任务（add-task-sharing-rules D1）：中枢为工作流的步骤和规范复核这样开，指给位置上的人、复核的角色，
 * 不带自动化来源。上游或被核的带外部标记的，调用方把推出来的标记一起给。
 */
export interface BasisTaskInput extends CommonInput {
  /** 按哪一页做法做的（工作流的步骤）。 */
  playbook?: string
  basis: Extract<TaskBasis, { kind: 'flow' | 'norm_review' }>
  provenance?: Provenance
}

export const basisTaskCreated = (id: string, i: BasisTaskInput): EventInput =>
  created(id, i, {
    basis: i.basis,
    ...(i.provenance === undefined ? {} : { provenance: i.provenance }),
  })
