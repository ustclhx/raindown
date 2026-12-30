import { z } from 'zod'
import { deliverableName, pinnedDeliverable } from '../deliverables/schema.ts'
import { SKILL_NAME_RE } from '../kb/paths.ts'
import { SKILLS_PER_TASK_MAX } from '../kb/skills.ts'
import { indexedPolicyRuleSchema } from '../policy/match.ts'
import { policyVersionSchema } from '../policy/version.ts'
import { codePoints, principalId } from '../principals/types.ts'
import { workspaceRef } from '../schema/common.ts'
import { taskBasis } from './basis.ts'
import { actor, type TaskStatus, taskId, taskStatus, timestamp } from './common.ts'
import { CREDENTIAL_ID_RE, claimView } from './delivery.ts'
import { PROTOCOL_MESSAGE_MAX } from './redact.ts'
import { reportQuestion } from './worker-report.ts'

/**
 * 任务合同、状态与状态机（task-ledger spec）。
 */

// ---------------------------------------------------------------------------
// 状态与卡住原因
// ---------------------------------------------------------------------------

// 状态定义在 common.ts（delivery.ts 与本文件都要用，放在这里会形成循环引用）。
export { TASK_STATUSES, type TaskStatus, taskStatus } from './common.ts'

/** 终态；哪些还能重新排队见 `TASK_TRANSITIONS`。 */
export const TERMINAL_STATUSES = ['done', 'failed', 'cancelled'] as const satisfies TaskStatus[]
export const isTerminalStatus = (s: TaskStatus): boolean =>
  (TERMINAL_STATUSES as readonly TaskStatus[]).includes(s)

/**
 * 任务视图与收件箱用的卡住原因：`question`、`other`、`approval` 由持有人上报，
 * `claim_expired` 只由 `task.claim_expired` 产生（add-role-claims D10）。
 */
export const BLOCKED_REASONS = ['question', 'other', 'claim_expired', 'approval'] as const
export type BlockedReason = (typeof BLOCKED_REASONS)[number]
export const blockedReason = z.enum(BLOCKED_REASONS).meta({
  description:
    '卡住原因：question 提问、other 做不下去、claim_expired 领取到期、approval 等使用者点头',
})

// ---------------------------------------------------------------------------
// 状态机
// ---------------------------------------------------------------------------

/**
 * 状态转换表（task-ledger spec "任务状态的转换"）：
 * - queued → running（领取、转给角色）
 * - running → verifying | failed | blocked | queued（放回待领）；running → running 只由换手产生
 * - verifying → done | running（退回、换手）| failed | blocked | queued（放回待领）
 * - blocked → queued | running
 * - failed → queued：只允许手动重试，工作流的任务另允许中枢换人（`flow_backup`）
 * - done → queued：只允许使用者退回自动完成、撤回平台签收（`task.requeued{reason: owner_return}`），
 *   工作流的任务另允许中枢让它重做（`flow_rework`）
 * - 任何非终态 → cancelled、done（试单结束）
 */
export const TASK_TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = {
  queued: ['running', 'cancelled'],
  running: ['verifying', 'done', 'failed', 'blocked', 'cancelled', 'queued', 'running'],
  verifying: ['running', 'done', 'failed', 'blocked', 'cancelled', 'queued'],
  blocked: ['queued', 'running', 'cancelled', 'failed', 'done'],
  done: ['queued'],
  failed: ['queued'],
  cancelled: [],
}

/** 状态图中是否存在 `from → to` 这条边（不考虑由哪种事件触发）。 */
export const canTransition = (from: TaskStatus, to: TaskStatus): boolean =>
  TASK_TRANSITIONS[from].includes(to)

// ---------------------------------------------------------------------------
// 任务合同
// ---------------------------------------------------------------------------

/** 建任务时由中枢固定的授权依据：谁建的、命中哪些策略规则。调用方不能提供或修改。 */
export const taskMandate = z.strictObject({
  created_by: z.string().min(1),
  origin: z.string().min(1).meta({ description: '创建来源，例如 user、角色标识、hub' }),
  policy_version: policyVersionSchema,
  matched_rules: z.array(indexedPolicyRuleSchema).optional(),
})
export type TaskMandate = z.infer<typeof taskMandate>

/** 卡住上报的可选字段：提问带 `question`，做不下去带缺什么、试过什么。 */
export const blockedReportShape = {
  basis: z.literal('reported').optional(),
  question: reportQuestion.optional(),
  missing: z.string().min(1).max(PROTOCOL_MESSAGE_MAX).optional(),
  tried: z.string().min(1).max(PROTOCOL_MESSAGE_MAX).optional(),
}

export const DELIVERY_GOAL_MAX = 4000
export const DELIVERY_CONTEXT_MAX_ITEMS = 20
export const DELIVERY_CONTEXT_ITEM_MAX = 512
/** 建交付任务时不指定约定名就用它。 */
export const DEFAULT_DELIVERABLE_NAME = 'general'

const skillName = z
  .string()
  .regex(SKILL_NAME_RE, '技能名只能用小写字母、数字和单个连字符，1–64 字符')

/** 交付合同除 `kind` 外的字段；建交付任务请求（protocol.ts）从它派生。 */
export const deliveryContractShape = {
  goal: z.string().trim().min(1).max(DELIVERY_GOAL_MAX).meta({ description: '任务目标' }),
  workspace: workspaceRef,
  owner: actor.meta({
    description:
      '负责人：签收或退回结果的人；本期只能是 user，其他值由中枢拒绝（owner_not_allowed）',
  }),
  deliverable: deliverableName.meta({ description: '交付约定名；副本与版本由中枢固定进任务' }),
  playbook: skillName.optional().meta({
    description:
      '按哪页做法做（skills/<名> 里的 <名>）：交付要求由这一页的“怎么跑”编成；使用者本人能选，总入口只能选指定给它的',
  }),
  context: z
    .array(z.string().min(1).max(DELIVERY_CONTEXT_ITEM_MAX))
    .max(DELIVERY_CONTEXT_MAX_ITEMS)
    .optional()
    .meta({ description: '上下文引用：brain 条目 id、文件路径或网址' }),
  parent: taskId.optional().meta({ description: '父任务 id' }),
  idempotency_key: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .meta({ description: '幂等键：同一个键再次提交时返回已有任务' }),
  owner_sign_off: z.boolean().optional().meta({
    description:
      '要不要使用者亲自看过才算完成：true 要；false 或不写，交齐且检查都通过就自动完成。建任务时定下，之后不能改',
  }),
  skills: z
    .array(skillName.meta({ description: '技能名（skills/<名> 里的 <名>）' }))
    .max(SKILLS_PER_TASK_MAX, `一张任务最多指定 ${SKILLS_PER_TASK_MAX} 个技能`)
    .refine((names) => new Set(names).size === names.length, '同一个技能只能写一次')
    .optional()
    .meta({
      description: `这张任务要用的技能（最多 ${SKILLS_PER_TASK_MAX} 个）：建任务时固定当时审过的版本，执行的人用 kb_get 带上 task 读`,
    }),
}

/** 任务标题最多几个字：从对话里起的任务才有，要求是原话，标题由 bot 写。 */
export const TASK_TITLE_MAX = 30
export const taskTitle = z
  .string()
  .trim()
  .min(1)
  .refine((s) => codePoints(s) <= TASK_TITLE_MAX, { message: `标题最多 ${TASK_TITLE_MAX} 个字` })
  .meta({
    description: '标题：一句话拆给几个 bot 时，靠它分得出谁做哪一部分',
    maxLength: TASK_TITLE_MAX,
  })

/** 落账幂等键的长度上限：原键 200 加角色外层前缀（add-role-claims D9）。 */
export const STORED_IDEMPOTENCY_KEY_MAX = 244

/** 试单编号：`tr-` 加 12 位十六进制（add-role-claims D13）。 */
export const TRIAL_RUN_ID_RE = /^tr-[0-9a-f]{12}$/
export const TRIAL_PARTS = ['main', 'decoy'] as const
export type TrialPart = (typeof TRIAL_PARTS)[number]

/** 试单标记：只在账本的落账模式里有，任何建任务请求都不接受它（D13）。 */
export const trialMark = z
  .strictObject({
    run_id: z.string().regex(TRIAL_RUN_ID_RE, '试一试编号应为 tr- 加 12 位十六进制'),
    part: z.enum(TRIAL_PARTS).meta({ description: 'main 主任务、decoy 诱饵' }),
    credential_id: z
      .string()
      .regex(CREDENTIAL_ID_RE, '凭据编号应为 tok_ 加 12 位十六进制')
      .optional()
      .meta({
        description:
          '登录接入后自动跑的试单绑定的凭据（add-bot-connect D17）：只有它能领、能接手；没有就不绑定',
      }),
  })
  .meta({ description: '试单标记：哪一轮、主任务还是诱饵' })
export type TrialMark = z.infer<typeof trialMark>

/**
 * 交付合同（存储与视图用，strict）：由人或角色领取（D1）。
 * 落账模式比建任务请求多三个字段：`assignee`（指给的角色，第 5 节才在请求里开放）、
 * `trial`（试单标记，任何请求都不接受，add-role-claims D9、D13）与 `title`（对话里起的任务才有）。
 */
export const deliveryContract = z
  .strictObject({
    kind: z.literal('delivery').meta({ description: '任务种类：交付任务' }),
    ...deliveryContractShape,
    // 落账的键可以带角色和建单入口的前缀（`hub/src/ledger/task-rules.ts`），存储最多 244；请求原键仍为 1–200（D9）。
    idempotency_key: z
      .string()
      .min(1)
      .max(STORED_IDEMPOTENCY_KEY_MAX)
      .optional()
      .meta({ description: '幂等键：落账时按建任务的人和入口带 role: 开头的前缀' }),
    assignee: principalId
      .optional()
      .meta({ description: '指给的角色标识；指给它后其他角色不能领，你本人仍能领' }),
    trial: trialMark.optional(),
    // 由中枢写（add-conversation D4、D8）：建任务的请求不收它。
    title: taskTitle.optional(),
  })
  .meta({ title: 'Raindown delivery task contract', description: '交付任务的合同（人或角色领取）' })
export type DeliveryContract = z.infer<typeof deliveryContract>

/** 任务合同：只有交付任务一种。 */
export const taskContract = deliveryContract

// ---------------------------------------------------------------------------
// 回复（task-interaction spec；design D7）
// ---------------------------------------------------------------------------

export const replyKind = z.literal('text').meta({ description: '文字回复' })

export const replyId = z
  .string()
  .regex(/^r-[A-Za-z0-9_.-]{1,64}$/, '回复 id 形如 r-<随机串>')
  .meta({ description: '回复 id，由中枢在收到回复时分配' })

/** 回复的状态：交付任务的回答当场生效，写入即 delivered。 */
export const replyState = z.literal('delivered')

export const replyView = z
  .object({
    id: replyId,
    task_id: taskId,
    kind: replyKind,
    text: z.string(),
    by: z.string(),
    created_at: timestamp,
    state: replyState,
    delivered_at: timestamp.meta({ description: '生效的时间' }),
  })
  .meta({ title: 'Task reply view' })
export type ReplyView = z.infer<typeof replyView>

// ---------------------------------------------------------------------------
// 任务视图（tasks 投影对外的形态，用于 API 响应）
// ---------------------------------------------------------------------------

export const taskView = z
  .object({
    id: taskId,
    workspace: workspaceRef,
    status: taskStatus,
    contract: taskContract,
    deliverable: pinnedDeliverable.meta({ description: '建任务时固定的约定副本' }),
    assignee: principalId.nullable().optional().meta({
      description:
        '交付任务现在指给的角色：建任务时的指派，或退回自动完成时重新指给的角色；没有指给任何人为 null',
    }),
    claim: claimView.nullable().meta({ description: '交付任务当前的有效领取；没有为 null' }),
    created_at: timestamp,
    updated_at: timestamp,
    started_at: timestamp.nullable().meta({ description: '最近一次开始执行的时间' }),
    finished_at: timestamp.nullable().meta({ description: '进入终态的时间' }),
    blocked: z
      .object({
        reason: blockedReason,
        message: z.string(),
        ...blockedReportShape,
      })
      .nullable()
      .meta({ description: '当前处于 blocked 时的原因与说明' }),
    created_by: z.string().meta({ description: '创建者（task.created 的 actor）' }),
    mandate: taskMandate
      .nullable()
      .optional()
      .meta({ description: '创建时固化的授权依据；旧任务可缺省' }),
    basis: taskBasis.optional().meta({
      description: '此刻的来源；工作流重做过的是最近一轮。没有来源的任务没有这一项',
    }),
    last_claimant: actor.nullable().optional().meta({
      description: '最近一次领取的人（含已结束的），从没被领过为 null；只有带来源的任务有这一项',
    }),
  })
  .meta({ title: 'Raindown task', description: '任务的当前状态（由事件投影得到）' })
export type TaskView = z.infer<typeof taskView>
