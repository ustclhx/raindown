import { createHash } from 'node:crypto'
import { z } from 'zod'
import {
  DELIVERABLE_CHECKS_MAX,
  deliverableVersionSchema,
  pinnedDeliverable,
} from '../deliverables/schema.ts'
import {
  channelId,
  channelMessageKind,
  channelRef,
  INBOX_BODY_MAX,
  INBOX_NOTE_MAX,
  INBOX_PUSH_REASON_MAX,
  INBOX_TITLE_MAX,
  inboxAction,
  inboxCloseReason,
  inboxItemId,
  inboxLevel,
  inboxOptions,
  inboxSource,
  inboxVia,
} from '../inbox/schema.ts'
import { taskKnowledgeSchema } from '../kb/knowledge.ts'
import { policyDecisionSchema } from '../policy/decide.ts'
import { policyRuleHashSchema, policyVersionSchema } from '../policy/version.ts'
import { PICKUP_MINUTES_MAX, PICKUP_MINUTES_MIN, principalId } from '../principals/types.ts'
import type { WakePlan } from '../principals/wake.ts'
import { fail, ok, type Result } from '../result.ts'
import { workspaceRef } from '../schema/common.ts'
import { adapterCapabilities, NO_ADAPTER_CAPABILITIES, readAdapterCapabilities } from './adapter.ts'
import { actor, capability, executorType, leaseId, nodeId, taskId, timestamp } from './common.ts'
import {
  checkResult,
  claimId,
  credential,
  DECISION_TEXT_MAX,
  HANDOFF_MODES,
  HANDOFF_NOTE_MAX,
  normalizedField,
  onBehalfOf,
  platformAnswer,
  SUBMISSION_SUMMARY_MAX,
  submissionId,
  submissionKnowledge,
  TRIAL_FINISH_REASONS,
  TRIAL_STEPS,
} from './delivery.ts'
import { isolationProbeReport } from './isolation-probe.ts'
import {
  isKnowledgeEventType,
  KNOWLEDGE_EVENT_PAYLOADS,
  KNOWLEDGE_EVENT_SCOPES,
} from './knowledge-events.ts'
import {
  OBSERVATION_EVENT_PAYLOADS,
  OBSERVATION_EVENT_SCOPES,
  type ObservationEventType,
  PROVENANCE_EXTENSION,
  TASK_ACCEPTED_EXTENSION,
  TASK_CREATED_EXTENSION,
} from './observation-events.ts'
import {
  isOutcomeEventType,
  OUTCOME_EVENT_PAYLOADS,
  OUTCOME_EVENT_SCOPES,
} from './outcome-events.ts'
import { prEventPayload, prSubscriptionRole, prUnsubscribeReason } from './pr-subscription.ts'
import { PROTOCOL_MESSAGE_MAX } from './redact.ts'
import {
  approvalFingerprint,
  blockedReason,
  blockedReportShape,
  canTransition,
  outOfBandSignal,
  prUrl,
  replyId,
  replyKind,
  repoSnapshot,
  type TaskStatus,
  TRIAL_PARTS,
  TRIAL_RUN_ID_RE,
  taskAttemptEndReason,
  taskBranch,
  taskContract,
  taskMandate,
  taskResult,
  taskWorktree,
} from './task.ts'
import { workerReportRequest } from './worker-report.ts'

/**
 * 账本事件（design D2：事件类型集中定义在这里，导出到 `schemas/events/`）。
 *
 * 公共信封：`seq`（中枢分配，单调递增）、`ts`、`type`、`workspace?`、`task_id?`、`actor`、`payload`。
 * 与任务相关的事件（task.*、lease.granted）必须带 `task_id` 与 `workspace`。
 *
 * **不入账本的高频信号**（只更新投影中的"软状态"列，不产生事件）：
 * - 续约（lease renew）：每个租约每 TTL/3 左右一次。只刷新 `leases.expires_at`。
 *   中枢重启后按表中到期时间恢复（D2）；投影重建时活动租约的到期时间重置为
 *   "重建时刻 + lease_ttl_s"，与睡眠恢复（D5）一样宁可多等一个 TTL，也不误判掉线。
 * - 活动（activity）：输出片段量大且价值短暂。中枢只在内存/投影中保留每个任务最近 N 条
 *   与 `last_activity_at`；需要持久化的末尾输出随 `task.blocked` 的 `tail` 写入账本。
 * - 节点心跳（node seen）：每次注册、领取、续约都刷新 `nodes.last_seen_at`。
 * 因此 `lease.renewed`、`task.activity`、`node.seen` 不是事件类型。
 * 代价：重建后 `last_activity_at`、`last_seen_at` 与活动缓存为空，直到下一次续约；
 * 任务的状态、尝试次数与事件时间戳不受影响（task-ledger "投影可重建"）。
 */

// ---------------------------------------------------------------------------
// 载荷
// ---------------------------------------------------------------------------

/** 渠道 chat id 的摘要（sha256 十六进制前 16 位），账本里不记明文 chat id。 */
export const chatDigestSchema = z.string().regex(/^[0-9a-f]{16}$/)
export const chatDigest = (channel: string, chatId: number): string =>
  createHash('sha256').update(`${channel}-chat:${chatId}`).digest('hex').slice(0, 16)

export const executorInfo = z
  .object({
    type: executorType,
    mode: z
      .enum(['interactive', 'headless'])
      .optional()
      .meta({ description: '交互式（如 codex-orca）或无头（如 claude-sdk）；由变更 ② 使用' }),
    adapter_capabilities: adapterCapabilities.default({ ...NO_ADAPTER_CAPABILITIES }),
    task_inputs: z.boolean().optional().meta({
      description:
        '执行器会把派工的 inputs 放进输入并由节点确认（PR 直通，harness-neutral 8.4）；旧节点没有该字段时中枢不随派工下发输入',
    }),
  })
  .meta({ title: 'Executor info' })
export type ExecutorInfo = z.infer<typeof executorInfo>

/** 注册输入仍校验已知字段的类型；读取与重放使用可逐字段降级的能力 schema。 */
export const readExecutorInfo = executorInfo.extend({
  mode: executorInfo.shape.mode.catch(undefined),
  adapter_capabilities: readAdapterCapabilities,
  task_inputs: z.boolean().optional().catch(undefined),
})

const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/, '应为 64 位小写十六进制 SHA-256')

/**
 * 交结果的提交键（D5）：带幂等键时 `k:` + sha256(幂等键)，不带时 `d:` + 内容摘要。
 * 两类分开编码，存的都是摘要，不存原始键。
 */
export const SUBMIT_KEY_RE = /^[kd]:[0-9a-f]{64}$/
export const submitKeySchema = z
  .string()
  .regex(SUBMIT_KEY_RE, '提交键应为 k: 或 d: 加 64 位小写十六进制')
  .meta({ description: '提交键：k: 幂等键摘要，d: 内容摘要' })

/**
 * 入队事件上的叫醒计划（add-bot-access D8）：叫醒谁、等多久。由中枢在写入时按当时的角色文件计算，
 * 调用方不能提供（三个外部请求模式都不含它）。账本只核对可重放的历史事实，见 store 的校验。
 */
export const wakePlanSchema = z
  .strictObject({
    role: principalId.meta({ description: '叫醒的角色：合同指派（放回待领时是原合同指派）' }),
    pickup_minutes: z
      .number()
      .int()
      .min(PICKUP_MINUTES_MIN)
      .max(PICKUP_MINUTES_MAX)
      .meta({ description: `通知后多久没来领就转给使用者（分钟），取入队时角色文件里的值` }),
  })
  .meta({
    title: 'Wake plan',
    description: '中枢在入队时计算的叫醒计划；调用方不能提供，旧事件没有这个字段',
  }) satisfies z.ZodType<WakePlan>

const wakePlanField = wakePlanSchema.optional()

export const eventPayloads = {
  'policy.changed': z.strictObject({
    from: policyVersionSchema.nullable(),
    to: policyVersionSchema,
    added: z.array(policyRuleHashSchema),
    removed: z.array(policyRuleHashSchema),
  }),
  'policy.decided': policyDecisionSchema.extend({
    task_id: taskId,
    policy_version: policyVersionSchema.optional(),
    request: z.strictObject({
      tool: z.string().min(1).max(128),
      actions: z.array(z.string().min(1)),
      command: z.string().max(2000).optional(),
      paths: z.array(z.string().max(2000)).max(200).optional(),
      push_env_ok: z
        .boolean()
        .optional()
        .meta({ description: '节点上报的推送环境检查结果（D15）；缺失视为不满足' }),
      gh_env_ok: z
        .boolean()
        .optional()
        .meta({ description: '节点上报的 gh 仓库解析检查结果（D15）；缺失视为不满足' }),
      command_cwd: taskWorktree
        .optional()
        .meta({ description: '节点上报的命令实际执行目录（realpath，D15）' }),
    }),
  }),
  'task.created': z.strictObject({
    contract: taskContract,
    mandate: taskMandate.optional(),
    deliverable: pinnedDeliverable.optional().meta({
      description:
        '交付任务建任务时由中枢固定的约定副本（add-delivery-tasks D2）；调用方不能提供，托管任务没有',
    }),
    wake_plan: wakePlanField,
    // 监测与分诊（add-observations-and-triage D14）：都由中枢计算，写入者约束在账本的写入收口核对。
    ...TASK_CREATED_EXTENSION,
    knowledge: taskKnowledgeSchema.optional().meta({
      description:
        '建交付任务时中枢固定的规范与技能（add-reviewed-knowledge D8、D15）；调用方不能提供，试单、托管任务与升级前的旧任务没有',
    }),
  }),
  'task.policy_changed': z.strictObject({
    policy_seq: z.number().int().min(1),
    rules: z.array(policyRuleHashSchema),
    note: z.string().max(2000).optional(),
  }),
  'task.started': z.strictObject({
    node_id: nodeId,
    lease_id: leaseId,
    attempt: z.number().int().min(1).meta({ description: '第几次尝试，从 1 开始' }),
    unisolated: z.string().min(1).max(4000).optional().meta({
      description:
        '执行配置 isolation: preferred 而这次派到的节点未施加隔离时，中枢记下的“未隔离”说明（缺什么）；已隔离或 off 时没有',
    }),
  }),
  'task.attempt_ended': z.strictObject({
    attempt: z.number().int().min(1),
    reason: taskAttemptEndReason,
    last_report: z.string().max(16_384).optional().meta({ description: '派工最后一次上报的摘要' }),
  }),
  // ---- 交付任务专用（add-delivery-tasks D4、D5、D8） ----
  'task.claimed': z.strictObject({
    claim_id: claimId,
    claimant: actor.meta({ description: '领取人身份；事件的 actor 必须与之相同' }),
    credential: credential.meta({
      description: '领取用的凭据：本人凭据或角色凭据快照（不能为空，D9）',
    }),
    due_at: timestamp
      .nullable()
      .meta({ description: '截止时间：角色领取必填（试单为空），本人领取为空' }),
  }),
  'task.submitted': z.strictObject({
    submission_id: submissionId,
    claim_id: claimId,
    submit_key: submitKeySchema,
    credential: credential.meta({ description: '这一次交结果用的凭据（D12）' }),
    on_behalf_of: onBehalfOf,
    digest: sha256Hex.meta({ description: '规范 JSON {summary, fields} 的 SHA-256（脱敏前计算）' }),
    summary: z.string().min(1).max(SUBMISSION_SUMMARY_MAX).meta({ description: '结论' }),
    fields: z
      .array(normalizedField)
      .meta({ description: '按固定副本字段顺序规范化的结果单字段，没填的不出现' }),
    deliverable_version: deliverableVersionSchema,
    knowledge: submissionKnowledge.optional(),
    ...PROVENANCE_EXTENSION,
  }),
  'task.checked': z.strictObject({
    submission_id: submissionId,
    results: z
      .array(checkResult)
      .min(1)
      .max(DELIVERABLE_CHECKS_MAX)
      .meta({ description: '全部检查的结果，与固定副本的检查逐条对应' }),
  }),
  'task.accepted': z.strictObject({
    submission_id: submissionId,
    self_confirmed: z
      .boolean()
      .meta({ description: '是否本人确认：提交人或代交对象是签收人时为真（中枢推导）' }),
    note: z.string().min(1).max(DECISION_TEXT_MAX).optional().meta({ description: '签收备注' }),
    ...TASK_ACCEPTED_EXTENSION,
    platform_answer: platformAnswer.optional(),
  }),
  'task.returned': z.strictObject({
    submission_id: submissionId,
    reason: z.string().min(1).max(DECISION_TEXT_MAX).meta({ description: '退回原因' }),
    platform_answer: platformAnswer.optional(),
  }),
  // 查过就完成（add-auto-accept D1、D5）：只引用结果单与取证的第几次，不重复存检查结果。
  'task.auto_accepted': z.strictObject({
    submission_id: submissionId,
    evidence_attempt: z.number().int().min(1).optional().meta({
      description: '约定有中枢取证时：依据的是这份结果单第几次取证的"通过"',
    }),
  }),
  // ---- 角色领取（add-role-claims D10、D11、D13） ----
  'task.handed_off': z.strictObject({
    mode: z.enum(HANDOFF_MODES).meta({
      description: 'takeover 本人接管、reassign 转给角色、release 放回待领',
    }),
    from_claim_id: claimId
      .nullable()
      .meta({ description: '写入前实际的有效领取；没有有效领取时为空' }),
    previous_claim_id: claimId
      .nullable()
      .meta({ description: '写入前最近一次领取（含已结束的）；从没被领过时为空' }),
    previous_claimant: actor.nullable().meta({ description: '最近一次领取的领取人' }),
    stop_confirmed_claim_id: claimId
      .nullable()
      .meta({ description: '使用者确认已停手的那条领取；不需要确认时为空' }),
    voided_submission_id: submissionId
      .optional()
      .meta({ description: '任务在等验收时作废的那份结果单' }),
    to_claim: z
      .strictObject({
        claim_id: claimId,
        claimant: actor,
        due_at: timestamp.nullable(),
      })
      .nullable()
      .meta({
        description: '换手后的新领取；放回待领时为空。凭据与指派人不写进载荷，按 mode 推导',
      }),
    note: z
      .string()
      .min(1)
      .refine((s) => [...s].length <= HANDOFF_NOTE_MAX, {
        message: `留言不能超过 ${HANDOFF_NOTE_MAX} 个字`,
      })
      .optional()
      .meta({ description: '换手留言', maxLength: HANDOFF_NOTE_MAX }),
    wake_plan: wakePlanField.meta({ description: '只在放回待领（release）时可能有' }),
  }),
  'task.claim_expired': z.strictObject({
    claim_id: claimId.meta({ description: '到期的领取，必须是当前有效领取' }),
    due_at: timestamp.meta({ description: '截止时间，必须等于投影里的值' }),
  }),
  // ---- 没人来领（add-bot-access D13） ----
  'task.pickup_overdue': z.strictObject({
    queued_seq: z.number().int().min(1).meta({
      description: '这次计时所依据的入队事件：本条之前最近一次入队事件的序号，且带叫醒计划',
    }),
    role: principalId.meta({ description: '被叫醒却没来领的角色，等于那条入队事件的叫醒计划' }),
  }),
  'task.trial_observed': z.strictObject({
    run_id: z.string().regex(TRIAL_RUN_ID_RE),
    step: z.enum(TRIAL_STEPS).meta({
      description: 'read_allowed 读了主任务；read_denied 读诱饵被拒（两者不分先后）',
    }),
    claim_id: claimId.meta({ description: '当时主任务上的有效领取；凭据由它推出' }),
  }),
  'task.trial_finished': z.strictObject({
    run_id: z.string().regex(TRIAL_RUN_ID_RE),
    part: z.enum(TRIAL_PARTS),
    passed: z.boolean(),
    reason: z.enum(TRIAL_FINISH_REASONS).meta({
      description: 'submitted 角色交了结果单；superseded 重跑或删除角色时被取代',
    }),
  }),
  'task.verifying': z.strictObject({ node_id: nodeId }),
  'task.done': z.strictObject({ result: taskResult }),
  'task.failed': z
    .strictObject({
      result: taskResult.optional().meta({ description: '节点提交失败时的结果' }),
      message: z.string().min(1).optional().meta({ description: '放弃时的说明' }),
      ...PROVENANCE_EXTENSION,
    })
    .refine((p) => p.result !== undefined || p.message !== undefined, {
      message: 'task.failed 至少需要 result 或 message',
    }),
  'task.reported': workerReportRequest.safeExtend({
    attempt: z.number().int().positive(),
    lease_id: leaseId,
  }),
  'task.report_consumed': z.strictObject({
    attempt: z.number().int().positive(),
    lease_id: leaseId,
    report_seq: z.number().int().positive(),
  }),
  'task.report_conflict': z.strictObject({
    attempt: z.number().int().positive(),
    lease_id: leaseId,
    report_seq: z.number().int().positive(),
    observed: z.enum(['idle', 'busy', 'no_progress']),
  }),
  'task.blocked': z.strictObject({
    request_id: z.string().min(1).max(512).optional(),
    approval_fingerprint: approvalFingerprint.optional(),
    reason: blockedReason,
    message: z.string().min(1),
    tail: z
      .array(z.string())
      .max(200)
      .optional()
      .meta({ description: '卡住时终端或输出的末尾若干行' }),
    node_id: nodeId.optional(),
    lease_held: z.boolean().default(false).meta({
      description:
        'true：交互式执行器的 worker 还活着，节点继续持有并续约租约（D7a）；false：这一轮执行已结束，租约随之释放',
    }),
    session: z
      .string()
      .min(1)
      .max(512)
      .optional()
      .meta({ description: '执行器的会话 id；带回复重新排队时附到下一次执行（D6）' }),
    prior_reason: blockedReason.optional().meta({
      description:
        'node_lost 时节点掉线之前的卡住原因，例如 awaiting_approval（仍可 approve / deny）',
    }),
    ...blockedReportShape,
    ...PROVENANCE_EXTENSION,
  }),
  'task.reply_dropped': z.strictObject({
    reply_id: replyId,
    reason: z.literal('round_closed'),
    message: z.string().min(1).max(2000),
  }),
  'task.out_of_band': outOfBandSignal,
  'task.unblocked': z.strictObject({
    note: z.string().optional().meta({ description: '解除卡住的说明，例如用户的答复摘要' }),
    reply_id: replyId
      .optional()
      .meta({ description: '因送达这条回复而解除卡住（ack-reply）；没有时为执行器自行恢复' }),
    dropped_reply_ids: z.array(replyId).optional().meta({
      description: 'worker 自行恢复时尚未送达、因此被丢弃的回复（供收件箱通知回复者）',
    }),
    resumed: z.literal(true).optional().meta({
      description: '交付任务的持有人没等到回答就接着做了：与它这次上报同批写入，不算使用者回答过',
    }),
  }),
  'task.reply_fetched': z.strictObject({ reply_id: replyId, lease_id: leaseId }),
  'task.replied': z
    .strictObject({
      reply_id: replyId,
      kind: replyKind,
      via: inboxVia.optional(),
      text: z.string().min(1).max(16_384).optional().meta({ description: '回复文字或拒绝理由' }),
    })
    .refine((p) => p.kind !== 'text' || p.text !== undefined, {
      message: '文字回复必须带 text',
      path: ['text'],
    }),
  'task.requeued_with_reply': z.strictObject({
    reply_id: replyId,
    session: z
      .string()
      .min(1)
      .max(512)
      .optional()
      .meta({ description: '上一轮卡住时上报的会话 id，下一次执行据此恢复' }),
  }),
  'task.requeued': z.strictObject({
    reason: z.enum(['lease_expired', 'manual', 'input', 'owner_return']).meta({
      description:
        'lease_expired：允许重试的任务租约过期；manual：本人重新排队；input：已结束任务因名单内用户的 PR 评论恢复（harness-neutral 8.5，只由中枢写入）；owner_return：使用者退回了自动完成的、或撤回了在平台上签收的交付任务',
    }),
    pr_event_seq: z
      .number()
      .int()
      .positive()
      .optional()
      .meta({ description: 'reason 为 input 时：恢复所依据的 pr.event' }),
    requested_by: z.literal('user').optional(),
    retry_reason: z.string().trim().min(1).max(PROTOCOL_MESSAGE_MAX).optional(),
    policy_version: policyVersionSchema.optional(),
    note: z.string().optional(),
    wake_plan: wakePlanField,
    submission_id: submissionId.optional().meta({
      description: 'reason 为 owner_return 时：退回的是哪份结果单（自动完成的，或在平台上签收的）',
    }),
    return_reason: z
      .string()
      .min(1)
      .max(DECISION_TEXT_MAX)
      .optional()
      .meta({ description: 'reason 为 owner_return 时：退回原因' }),
    assignee: principalId.nullable().optional().meta({
      description:
        'reason 为 owner_return 时：重新指给的角色（只能是交这一版的角色）；空表示不指给任何人',
    }),
  }),
  'task.cancel_requested': z.strictObject({ reason: z.string().optional() }),
  'task.cancelled': z.strictObject({
    reason: z.string().optional(),
    result: taskResult.optional().meta({ description: '取消时已执行的验收命令结果' }),
    node_id: nodeId.optional().meta({ description: '由持有租约的节点确认取消时填写' }),
  }),
  'task.lease_expired': z.strictObject({
    lease_id: leaseId,
    node_id: nodeId,
    expired_at: timestamp,
    attempt: z.number().int().min(1),
  }),
  /**
   * 执行器创建的任务分支（D15，写类适配器启动前上报）：只接受持有该任务活动租约的节点写入，
   * 每个任务只写一次、不可更改。`when.push_to: task_branch` 以它为准。
   */
  'task.branch_reported': z.strictObject({
    branch: taskBranch,
    worktree: taskWorktree.optional().meta({
      description:
        '任务 worktree（节点 realpath 后的绝对路径）；push_to / gh_scope 要求命令在其中执行，缺失即不满足',
    }),
    repo_snapshot: repoSnapshot.optional().meta({
      description: '租约开始、worker 启动前节点对登记仓库的快照；push_to 的默认分支只取这里的值',
    }),
  }),
  'lease.granted': z.strictObject({
    lease_id: leaseId,
    node_id: nodeId,
    token_sha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .meta({ description: '租约令牌的 SHA-256；令牌明文不入账本' }),
    ttl_s: z.number().int().positive(),
    expires_at: timestamp,
  }),
  'node.registered': z.strictObject({
    node_id: nodeId,
    hostname: z.string().min(1),
    version: z.string().min(1),
    capabilities: z.array(capability),
    executors: z.array(executorInfo).default([]),
    concurrency: z.number().int().min(1),
    isolation_probe: isolationProbeReport.optional(),
  }),
  'hub.started': z.strictObject({
    version: z.string().min(1),
    policy_version: policyVersionSchema.optional(),
    policy_rules: z.array(policyRuleHashSchema).optional(),
    pid: z.number().int().positive(),
    runtime: z.enum(['bun', 'node']),
    port: z.number().int().min(1).max(65535),
  }),
  'hub.resumed': z.strictObject({
    slept_ms: z.number().int().min(0).meta({ description: '墙钟比单调时钟多走的毫秒数' }),
    extended_leases: z.number().int().min(0),
  }),
  'hub.backup_done': z.strictObject({
    path: z.string().min(1).meta({ description: '备份文件路径（相对 raindown-home）' }),
    size_bytes: z.number().int().min(0),
    duration_ms: z.number().int().min(0),
    removed: z.array(z.string()).default([]).meta({ description: '按保留份数删除的旧备份' }),
  }),
  'hub.rebuilt': z.strictObject({
    events_replayed: z.number().int().min(0),
    duration_ms: z.number().int().min(0),
  }),
  // 收件箱（add-m1-inbox design D1）：由中枢的反应器与提案监听写入，折叠成 inbox_items 投影。
  'inbox.item_created': z.strictObject({
    item_id: inboxItemId,
    level: inboxLevel,
    source: inboxSource,
    source_ref: z
      .string()
      .min(1)
      .max(256)
      .meta({ description: '关联对象：任务 id、提案 id 或源事件 seq' }),
    reason: z
      .string()
      .min(1)
      .max(64)
      .optional()
      .meta({ description: '来源内的原因，例如卡住原因 question' }),
    title: z.string().min(1).max(INBOX_TITLE_MAX),
    body: z.string().max(INBOX_BODY_MAX).default(''),
    actions: z.array(inboxAction).default([]).meta({
      description: '可用的操作；收起提醒（dismiss）总是可用，不写在这里',
    }),
    options: inboxOptions.optional().meta({
      description: '提问的候选答复；渠道上显示为按钮，点选即以该选项答复',
    }),
    source_seq: z.number().int().min(1).optional().meta({
      description: '触发该条目的账本事件 seq（反应器的幂等键）；提案等账本外的来源没有',
    }),
    deferred_until: timestamp
      .optional()
      .meta({ description: '静默时段内生成时，顺延推送到此时（3.3）' }),
    ...PROVENANCE_EXTENSION,
  }),
  'inbox.item_updated': z
    .strictObject({
      item_id: inboxItemId,
      level: inboxLevel.optional(),
      title: z.string().min(1).max(INBOX_TITLE_MAX).optional(),
      body: z.string().max(INBOX_BODY_MAX).optional(),
      actions: z.array(inboxAction).optional(),
      deferred_until: timestamp.nullable().optional().meta({ description: 'null 表示取消顺延' }),
    })
    .refine((p) => Object.keys(p).length > 1, { message: 'inbox.item_updated 至少要改一个字段' }),
  'inbox.item_closed': z.strictObject({
    item_id: inboxItemId,
    reason: inboxCloseReason,
    note: z.string().max(INBOX_NOTE_MAX).optional(),
    cause_seq: z.number().int().min(1).optional().meta({
      description: '导致关闭的账本事件 seq（例如 task.unblocked），反应器据此续跑',
    }),
    cause_actor: actor.optional().meta({
      description: '导致关闭的操作者，例如答复任务的 user（渠道据此显示"已处理（来自 CLI）"）',
    }),
    via: inboxVia.optional().meta({ description: '操作发起的渠道；缺省表示命令行或自动关闭' }),
  }),
  /**
   * 渠道推送记录（add-m1-inbox 3.3 / 4.1）：
   * - `op: send`：消息已发出，`item_ids` 是消息里的条目（Decide 合并消息有多个）；
   * - `op: update`：条目关闭后消息已改为"已处理"，`item_ids` 是这次同步了关闭状态的条目；
   * - `op: failed`：放弃推送（消息级失败连续 5 次、永久错误或超时 3 次），`reason` 说明原因。
   *   没有 `ref` 时是发送失败（这些条目不再推送到该渠道）；有 `ref` 时是该消息的"已处理"同步失败。
   *   投影把它视为已处理，条目视图与 `raindown hub status` 中标出"推送失败"。
   * 投影维护 `pushed_at`、`channels`（channel_refs_json）与 `channel_messages`，可重建。
   * 条目关闭后仍可写入（推送与关闭可能交错）。
   */
  'inbox.pushed': z
    .strictObject({
      channel: channelId,
      ref: channelRef.optional(),
      op: z.enum(['send', 'update', 'failed']).default('send'),
      kind: channelMessageKind.default('item'),
      item_ids: z.array(inboxItemId).min(1).max(500),
      reason: z
        .string()
        .min(1)
        .max(INBOX_PUSH_REASON_MAX)
        .optional()
        .meta({ description: 'op=failed 时放弃推送的原因' }),
    })
    .refine((p) => p.op === 'failed' || p.ref !== undefined, {
      message: 'send / update 必须带 ref',
      path: ['ref'],
    })
    .refine((p) => (p.op === 'failed') === (p.reason !== undefined), {
      message: '只有 op=failed 带 reason，且必须带',
      path: ['reason'],
    }),
  /**
   * 渠道改绑（add-m1-inbox 5.1 审查）：已绑定的 Telegram 被新的绑定码改绑到另一个 chat。
   * 只记 chat id 的摘要（`chatDigest`），不记明文 id；改绑前已通知原 chat。
   */
  'channel.rebound': z.strictObject({
    channel: channelId,
    from_chat: chatDigestSchema.meta({ description: '原 chat id 的摘要' }),
    to_chat: chatDigestSchema.meta({ description: '新 chat id 的摘要' }),
    via: inboxVia,
  }),
  /** 渠道解除绑定（`raindown telegram unlink`）。 */
  'channel.unlinked': z.strictObject({
    channel: channelId,
    chat: chatDigestSchema.meta({ description: '解除绑定的 chat id 的摘要' }),
    via: inboxVia,
  }),
  /**
   * 任务订阅 PR（D11；pr-subscription "订阅 PR"）：开发任务在任务分支上开出的 PR（author）、
   * 审查任务审查的 PR（reviewer）。只由中枢写入；同一任务对同一 PR 同时只有一条有效订阅。
   */
  'pr.subscribed': z.strictObject({
    pr: prUrl.meta({ description: '规范化的 PR 链接' }),
    role: prSubscriptionRole,
  }),
  /** 结束订阅：用户取消（actor user）或中枢判定（PR 关闭满保留期、不是任务分支开出、仓库未登记）。 */
  'pr.unsubscribed': z.strictObject({
    pr: prUrl,
    reason: prUnsubscribeReason,
  }),
  /**
   * 给任务的新输入（harness-neutral 8.4）：订阅的 PR 上的事件。运行中的任务经续约下发（与回复同一通道，
   * 但不解除 blocked）；执行器不能中途注入时排队到下一次派工输入。只由中枢写入。
   */
  'task.input_added': z.strictObject({
    source: z.literal('pr'),
    pr_event_seq: z.number().int().positive().meta({ description: '对应的 pr.event 的 seq' }),
  }),
  /** 节点确认已把输入送进运行中的 worker（续约的 inputs_delivered）。 */
  'task.input_delivered': z.strictObject({
    input_seqs: z.array(z.number().int().positive()).min(1).max(200),
    lease_id: leaseId,
    via: z.enum(['running', 'dispatch']).optional().meta({
      description:
        'running 送进运行中的 worker；dispatch 随派工输入交给执行器（节点确认后才记为送达）',
    }),
  }),
  /** 直通已处理这条 PR 事件（持久化检查点：中枢重启后从它之后继续，不按时间窗口重放）。 */
  'pr.dispatched': z.strictObject({ pr_event_seq: z.number().int().positive() }),
  /**
   * 中枢 pr-watcher 读到的一条 PR 事件（D11）。只由中枢写入；`allowed` 由中枢按 `github.allowed_users`
   * 计算，不取自任何评论内容。重启后按 `cursor` 续读，已入账的不再送达。
   */
  'pr.event': prEventPayload,
  // 监测与分诊的 11 种新事件（add-observations-and-triage D17）：载荷定义在 observation-events.ts。
  ...OBSERVATION_EVENT_PAYLOADS,
  // 决策成效的 3 种事件（add-decision-outcomes D7）：载荷定义在 outcome-events.ts。
  ...OUTCOME_EVENT_PAYLOADS,
  // 知识演进的 6 种事件（add-knowledge-evolution D8）：载荷定义在 knowledge-events.ts。
  ...KNOWLEDGE_EVENT_PAYLOADS,
} as const

export type EventType = keyof typeof eventPayloads
export const EVENT_TYPES = Object.keys(eventPayloads) as EventType[]
export const isKnownEventType = (type: unknown): type is EventType =>
  typeof type === 'string' && Object.hasOwn(eventPayloads, type)

/** 客户端只跳过未知类型；损坏的信封和已知事件仍交给协议 schema 严格校验。 */
export function filterUnknownEventTypes(events: unknown): unknown {
  return Array.isArray(events)
    ? events.filter(
        (event) =>
          typeof event !== 'object' ||
          event === null ||
          !('type' in event) ||
          typeof event.type !== 'string' ||
          isKnownEventType(event.type),
      )
    : events
}
export type EventPayload<T extends EventType> = z.infer<(typeof eventPayloads)[T]>

/** 信封中 task_id / workspace 的要求。 */
type Scope = 'task' | 'workspace' | 'none'
export const EVENT_SCOPES: Record<EventType, Scope> = {
  'policy.changed': 'none',
  'policy.decided': 'task',
  'task.created': 'task',
  'task.policy_changed': 'task',
  'task.started': 'task',
  'task.attempt_ended': 'task',
  'task.claimed': 'task',
  'task.submitted': 'task',
  'task.checked': 'task',
  'task.accepted': 'task',
  'task.returned': 'task',
  'task.auto_accepted': 'task',
  'task.handed_off': 'task',
  'task.claim_expired': 'task',
  'task.pickup_overdue': 'task',
  'task.trial_observed': 'task',
  'task.trial_finished': 'task',
  'task.verifying': 'task',
  'task.done': 'task',
  'task.failed': 'task',
  'task.reported': 'task',
  'task.report_consumed': 'task',
  'task.report_conflict': 'task',
  'task.blocked': 'task',
  'task.reply_dropped': 'task',
  'task.out_of_band': 'task',
  'task.unblocked': 'task',
  'task.replied': 'task',
  'task.reply_fetched': 'task',
  'task.requeued_with_reply': 'task',
  'task.requeued': 'task',
  'task.cancel_requested': 'task',
  'task.cancelled': 'task',
  'task.lease_expired': 'task',
  'task.branch_reported': 'task',
  'lease.granted': 'task',
  'node.registered': 'none',
  'hub.started': 'none',
  'hub.resumed': 'none',
  'hub.backup_done': 'none',
  'hub.rebuilt': 'none',
  // 任务来源的条目带 task_id 与 workspace；提案等全局来源都可省略。
  'inbox.item_created': 'none',
  'inbox.item_updated': 'none',
  'inbox.item_closed': 'none',
  'inbox.pushed': 'none',
  'channel.rebound': 'none',
  'channel.unlinked': 'none',
  'pr.subscribed': 'task',
  'pr.unsubscribed': 'task',
  'pr.event': 'workspace',
  'task.input_added': 'task',
  'task.input_delivered': 'task',
  'pr.dispatched': 'workspace',
  ...OBSERVATION_EVENT_SCOPES,
  ...OUTCOME_EVENT_SCOPES,
  ...KNOWLEDGE_EVENT_SCOPES,
}

const scopeShape = (scope: Scope) =>
  scope === 'task'
    ? { workspace: workspaceRef, task_id: taskId }
    : scope === 'workspace'
      ? { workspace: workspaceRef, task_id: taskId.optional() }
      : { workspace: workspaceRef.optional(), task_id: taskId.optional() }

/**
 * 新事件（add-observations-and-triage D17；add-decision-outcomes D7；add-knowledge-evolution D8）的信封按作用域收紧：项目作用域不带任务编号，全局不带任何标识。
 * 旧事件的写法（项目作用域可带任务编号、全局可带两种标识）不变。
 */
const strictScopeShape = (scope: Scope) =>
  scope === 'task'
    ? { workspace: workspaceRef, task_id: taskId }
    : scope === 'workspace'
      ? { workspace: workspaceRef }
      : {}

const isObservationEventType = (type: EventType): type is ObservationEventType =>
  Object.hasOwn(OBSERVATION_EVENT_SCOPES, type)
/** 信封按作用域严格收紧、重放时也严格解析的事件：监测与分诊、决策成效、知识演进三批新事件。 */
export const isStrictScopeType = (type: EventType) =>
  isObservationEventType(type) || isOutcomeEventType(type) || isKnowledgeEventType(type)

const seq = z.number().int().min(1).meta({ description: '账本序号，单调递增' })

function variants(withSeq: boolean) {
  return EVENT_TYPES.map((type) =>
    z
      .strictObject({
        ...(withSeq ? { seq, ts: timestamp } : {}),
        type: z.literal(type),
        ...(isStrictScopeType(type)
          ? strictScopeShape(EVENT_SCOPES[type])
          : scopeShape(EVENT_SCOPES[type])),
        actor,
        payload: eventPayloads[type],
      })
      .meta({ title: type }),
  )
}

const eventVariants = variants(true)
const draftVariants = variants(false)

/** 已写入账本的事件（SSE 每条消息的 data 也是它）。 */
export const ledgerEvent = z
  .discriminatedUnion(
    'type',
    eventVariants as unknown as [
      (typeof eventVariants)[number],
      ...(typeof eventVariants)[number][],
    ],
  )
  .meta({ title: 'Raindown ledger event', description: '账本事件；按 type 区分载荷' })

/** 待写入的事件：没有 seq 与 ts，由中枢写入时分配。 */
export const ledgerEventDraft = z
  .discriminatedUnion(
    'type',
    draftVariants as unknown as [
      (typeof draftVariants)[number],
      ...(typeof draftVariants)[number][],
    ],
  )
  .meta({ title: 'Raindown ledger event draft' })

/** 单个类型的事件 schema（含信封），用于导出 `schemas/events/<type>.schema.json`。 */
export const eventSchemas = Object.fromEntries(
  EVENT_TYPES.map((t, i) => [t, eventVariants[i] as z.ZodType]),
) as Record<EventType, z.ZodType>

interface Envelope<T extends EventType> {
  seq: number
  ts: string
  type: T
  workspace?: string
  task_id?: string
  actor: string
  payload: EventPayload<T>
}

/** 账本事件（按 type 收窄载荷）。 */
export type LedgerEvent = { [T in EventType]: Envelope<T> }[EventType]
export type LedgerEventDraft = {
  [T in EventType]: Omit<Envelope<T>, 'seq' | 'ts'>
}[EventType]
export type EventOf<T extends EventType> = Extract<LedgerEvent, { type: T }>

// ---------------------------------------------------------------------------
// 事件触发的状态转换
// ---------------------------------------------------------------------------

/** `unchanged`：事件合法但不改变状态（例如 lease.granted、task.cancel_requested）。 */
export interface TransitionRule {
  /** 允许的当前状态；`null` 表示任务尚不存在。 */
  from: readonly (TaskStatus | null)[]
  to: TaskStatus | 'unchanged'
}

/** 每种任务事件的转换规则；`apply(event)` 与写入前的校验都以此为准。 */
export const TASK_EVENT_RULES: Readonly<
  Record<
    Exclude<
      EventType,
      | `node.${string}`
      | `hub.${string}`
      | `inbox.${string}`
      | `channel.${string}`
      | `pr.${string}`
      | 'policy.changed'
      | `observation.${string}`
      | `automation.${string}`
      | `suggestion.${string}`
      | `report.${string}`
      | `outcome.${string}`
      | `kb.${string}`
      | `knowledge.${string}`
    >,
    TransitionRule
  >
> = {
  'policy.decided': {
    from: ['queued', 'running', 'verifying', 'blocked', 'done', 'failed', 'cancelled'],
    to: 'unchanged',
  },
  'task.created': { from: [null], to: 'queued' },
  'task.policy_changed': { from: ['running', 'verifying', 'blocked'], to: 'unchanged' },
  'task.started': { from: ['queued'], to: 'running' },
  'task.attempt_ended': {
    from: ['queued', 'running', 'verifying', 'blocked', 'done', 'failed', 'cancelled'],
    to: 'unchanged',
  },
  'lease.granted': { from: ['running'], to: 'unchanged' },
  // 交付任务（D9）：领取、交结果、检查、签收、退回；verifying → running 只能由 task.returned 触发。
  'task.claimed': { from: ['queued'], to: 'running' },
  'task.submitted': { from: ['running'], to: 'verifying' },
  'task.checked': { from: ['verifying'], to: 'unchanged' },
  'task.accepted': { from: ['verifying'], to: 'done' },
  'task.returned': { from: ['verifying'], to: 'running' },
  'task.auto_accepted': { from: ['verifying'], to: 'done' },
  // 换手与试单结束的去向由载荷算出（见 `nextStatusOf`）；这里的 to 只是占位。
  'task.handed_off': { from: ['queued', 'running', 'blocked', 'verifying'], to: 'running' },
  'task.claim_expired': { from: ['running'], to: 'blocked' },
  // 没人来领（add-bot-access D13）：任务仍是待领，只记一笔。
  'task.pickup_overdue': { from: ['queued'], to: 'unchanged' },
  'task.trial_observed': { from: ['running', 'blocked', 'verifying'], to: 'unchanged' },
  'task.trial_finished': { from: ['queued', 'running', 'blocked', 'verifying'], to: 'cancelled' },
  'task.verifying': { from: ['running'], to: 'verifying' },
  'task.done': { from: ['running', 'verifying', 'blocked'], to: 'done' },
  'task.failed': { from: ['running', 'verifying', 'blocked'], to: 'failed' },
  // blocked → blocked：只用于"本轮结束"（lease_held=false），例如卡住期间 worker 崩溃、节点掉线（D7a）。
  'task.reported': { from: ['running'], to: 'unchanged' },
  'task.report_consumed': { from: ['running', 'verifying', 'blocked'], to: 'unchanged' },
  'task.report_conflict': { from: ['running', 'verifying', 'blocked'], to: 'unchanged' },
  // queued → blocked：只由中枢写入，`isolation: required` 的任务没有可用的已隔离节点（worker-credential-isolation 6.1），不带租约。
  'task.blocked': { from: ['queued', 'running', 'verifying', 'blocked'], to: 'blocked' },
  'task.out_of_band': {
    from: ['queued', 'running', 'verifying', 'blocked', 'done', 'failed', 'cancelled'],
    to: 'unchanged',
  },
  'task.reply_dropped': {
    from: ['queued', 'running', 'verifying', 'blocked', 'done', 'failed', 'cancelled'],
    to: 'unchanged',
  },
  'task.unblocked': { from: ['blocked'], to: 'running' },
  'task.replied': { from: ['blocked'], to: 'unchanged' },
  'task.reply_fetched': { from: ['blocked'], to: 'unchanged' },
  'task.requeued_with_reply': { from: ['blocked'], to: 'queued' },
  'task.requeued': { from: ['blocked', 'running', 'verifying', 'failed', 'done'], to: 'queued' },
  // blocked：交互式执行器卡住期间仍持有租约（D7a），可以请求取消、租约也可能过期。
  'task.cancel_requested': { from: ['running', 'verifying', 'blocked'], to: 'unchanged' },
  'task.cancelled': { from: ['queued', 'running', 'verifying', 'blocked'], to: 'cancelled' },
  'task.lease_expired': { from: ['running', 'verifying', 'blocked'], to: 'unchanged' },
  // PR 直通的输入（harness-neutral 8.4）：已取消的任务不再接收；已结束的任务只在同一事务紧接着恢复时接收。
  'task.input_added': {
    from: ['queued', 'running', 'verifying', 'blocked', 'done', 'failed'],
    to: 'unchanged',
  },
  'task.input_delivered': { from: ['running', 'verifying', 'blocked'], to: 'unchanged' },
  // codex-orca 开始执行后上报一次（持有活动租约，见 store 的校验）。
  'task.branch_reported': { from: ['running', 'verifying', 'blocked'], to: 'unchanged' },
  // 监测与分诊（add-observations-and-triage D10、D15、D22）。
  // 观察只加在没结束的自动化任务上。
  'task.observed': { from: ['queued', 'running', 'verifying', 'blocked'], to: 'unchanged' },
  // 审查自动结束：去向按原因算（见 `nextStatusOf`）；review_submitted 只从 verifying 出发。
  'task.auto_closed': { from: ['queued', 'running', 'verifying', 'blocked'], to: 'cancelled' },
  // 取证的开始只在待验收时（账本另核）；完成在任何状态都记（晚到的完成只记自己，不改签收）。
  'task.evidence_checked': {
    from: ['queued', 'running', 'verifying', 'blocked', 'done', 'failed', 'cancelled'],
    to: 'unchanged',
  },
}

export const isTaskEventType = (type: EventType): type is keyof typeof TASK_EVENT_RULES =>
  type in TASK_EVENT_RULES

/** 只能作用于交付任务的事件；托管任务遇到它们一律 `wrong_task_kind`（D9；add-role-claims D17）。 */
export const DELIVERY_ONLY_EVENT_TYPES = [
  'task.claimed',
  'task.submitted',
  'task.checked',
  'task.accepted',
  'task.returned',
  'task.auto_accepted',
  'task.handed_off',
  'task.claim_expired',
  'task.pickup_overdue',
  'task.trial_observed',
  'task.trial_finished',
  'task.observed',
  'task.auto_closed',
  'task.evidence_checked',
] as const satisfies readonly EventType[]

/**
 * 已存在的交付任务可以接受的事件（D9）。只含作用域为 task 的事件：store 先核种类再判状态，
 * 作用域为 task、不在名单里的事件对交付任务一律 `wrong_task_kind`；
 * `inbox.item_created / closed` 等作用域为 none 的事件即使带任务编号也不按此名单核对。
 * 名单内共用事件的载荷与身份限制（例如 `task.blocked` 只从 running）由 store 另行校验。
 */
export const DELIVERY_TASK_EVENT_TYPES = [
  ...DELIVERY_ONLY_EVENT_TYPES,
  'task.blocked',
  'task.replied',
  'task.unblocked',
  'task.failed',
  'task.cancelled',
  'task.requeued',
] as const satisfies readonly EventType[]
export type DeliveryTaskEventType = (typeof DELIVERY_TASK_EVENT_TYPES)[number]
export const isDeliveryTaskEventType = (type: EventType): type is DeliveryTaskEventType =>
  (DELIVERY_TASK_EVENT_TYPES as readonly EventType[]).includes(type)

/**
 * 检查一个事件能否作用于处于 `current` 状态的任务（`null` 表示任务不存在），
 * 返回事件之后的状态。不合法时返回 `invalid_transition`，此时不得写入事件。
 * 非任务事件（node.*、hub.*）原样返回 `current`。
 */
export function checkTaskEvent(
  current: TaskStatus | null,
  event: Pick<LedgerEventDraft, 'type' | 'payload'>,
): Result<TaskStatus | null> {
  if (!isTaskEventType(event.type)) return ok(current)
  const rule = TASK_EVENT_RULES[event.type]
  const reject = (why: string) =>
    fail('failure', 'invalid_transition', `任务状态为 ${current ?? '（不存在）'}，${why}`, {
      from: current,
      type: event.type,
    })
  if (!rule.from.includes(current)) return reject(`不能接受 ${event.type}`)
  const next = nextStatusOf(rule, event)
  if (event.type === 'task.handed_off') {
    const mode = (event.payload as EventPayload<'task.handed_off'>).mode
    // 只有转给角色能从待领出发；接管与放回要求有人在做或在等（D11）。
    if (current === 'queued' && mode !== 'reassign') return reject(`不能 ${mode}`)
  }
  if (event.type === 'task.trial_finished') {
    const part = (event.payload as EventPayload<'task.trial_finished'>).part
    // 诱饵只能从待领结束；主任务从任一非终态结束（不加 failed → cancelled，D13）。
    if (part === 'decoy' && current !== 'queued') return reject('诱饵只能在待领时结束')
  }
  if (event.type === 'task.auto_closed') {
    const reason = (event.payload as EventPayload<'task.auto_closed'>).reason
    // 交了就结束只从等验收出发（同批刚交的那份结果单）；被取代从任一非终态出发。
    if (reason === 'review_submitted' && current !== 'verifying') {
      return reject('审查交了就结束只能在等验收时')
    }
  }
  if (event.type === 'task.blocked') {
    // 当前原因和掉线前的原因都不能是领取到期（只由 task.claim_expired 产生）。
    const p = event.payload as EventPayload<'task.blocked'>
    if (p.reason === 'claim_expired' || p.prior_reason === 'claim_expired') {
      return reject('卡住原因 claim_expired 只能由领取到期产生')
    }
  }
  // 验收中回到运行只有两种原因：负责人退回了结果单，或使用者换手（D9；add-role-claims D17）。
  if (
    current === 'verifying' &&
    next === 'running' &&
    event.type !== 'task.returned' &&
    event.type !== 'task.handed_off'
  ) {
    return reject('只有退回结果单或换手能让验收中的任务回到运行')
  }
  if (event.type === 'task.done' && current === 'blocked') {
    const result = (event.payload as EventPayload<'task.done'>).result
    if (result.completed_via !== 'existing_pr' || !result.prs?.length) {
      return reject('卡住的任务只能依据已存在的 PR 判定完成')
    }
  }
  if (event.type === 'task.blocked' && current === 'blocked') {
    const held = (event.payload as { lease_held?: boolean }).lease_held === true
    if (held) return reject('已卡住的任务只能以 lease_held=false 再次上报 task.blocked（本轮结束）')
    return ok('blocked')
  }
  if (event.type === 'task.requeued' && current !== null) {
    const reason = (event.payload as EventPayload<'task.requeued'>).reason
    // done 只能因名单内用户的 PR 评论恢复（input，托管），或使用者退回自动完成、撤回平台签收（owner_return，交付）；failed 可手动重试或因评论恢复。
    const expected =
      current === 'done'
        ? ['input', 'owner_return']
        : current === 'failed'
          ? ['manual', 'input']
          : current === 'blocked'
            ? ['manual']
            : ['lease_expired']
    if (!expected.includes(reason)) {
      return reject(`task.requeued 的 reason 应为 ${expected.join(' 或 ')}`)
    }
  }
  const to = next === 'unchanged' ? current : next
  if (to !== null && current !== null && to !== current && !canTransition(current, to)) {
    return reject(`不能转换到 ${to}`)
  }
  return ok(to)
}

/**
 * 事件之后的状态：大多数事件是固定去向；换手按 `mode`，试单结束按 `part` 与 `passed`
 * （add-role-claims D17）。投影（hub 的 apply）与写入前的校验用同一个函数。
 */
export function nextStatusOf(
  rule: TransitionRule,
  event: Pick<LedgerEventDraft, 'type' | 'payload'>,
): TaskStatus | 'unchanged' {
  if (event.type === 'task.handed_off') {
    return (event.payload as EventPayload<'task.handed_off'>).mode === 'release'
      ? 'queued'
      : 'running'
  }
  if (event.type === 'task.trial_finished') {
    const p = event.payload as EventPayload<'task.trial_finished'>
    return p.part === 'main' && p.passed ? 'done' : 'cancelled'
  }
  if (event.type === 'task.auto_closed') {
    return (event.payload as EventPayload<'task.auto_closed'>).reason === 'review_submitted'
      ? 'done'
      : 'cancelled'
  }
  return rule.to
}

/**
 * 进入待领的事件（add-bot-access D8、D13）：交付任务新建、重试、放回待领（`release`）。
 * "最近一次入队"按它找；叫醒计划只可能出现在这三种事件上。
 */
export const QUEUE_EVENT_TYPES = ['task.created', 'task.requeued', 'task.handed_off'] as const
export type QueueEvent = Extract<LedgerEvent, { type: (typeof QUEUE_EVENT_TYPES)[number] }>

export function isQueueEvent(event: Pick<LedgerEvent, 'type' | 'payload'>): boolean {
  if (event.type === 'task.created' || event.type === 'task.requeued') return true
  return (
    event.type === 'task.handed_off' &&
    (event.payload as EventPayload<'task.handed_off'>).mode === 'release'
  )
}

/** 入队事件上的叫醒计划；没有或不是入队事件时为 null。 */
export function wakePlanOf(event: Pick<LedgerEvent, 'type' | 'payload'>): WakePlan | null {
  if (!isQueueEvent(event)) return null
  return (event.payload as { wake_plan?: WakePlan }).wake_plan ?? null
}

/** 校验并收窄一个事件；失败时返回 `invalid_event` 与 zod issues。 */
export function parseLedgerEvent(raw: unknown): Result<LedgerEvent> {
  const parsed = ledgerEvent.safeParse(raw)
  return parsed.success
    ? ok(parsed.data as LedgerEvent)
    : fail('failure', 'invalid_event', z.prettifyError(parsed.error), parsed.error.issues)
}

/** 校验并收窄一个待写入事件。 */
export function parseLedgerEventDraft(raw: unknown): Result<LedgerEventDraft> {
  const parsed = ledgerEventDraft.safeParse(raw)
  if (!parsed.success) {
    return fail('failure', 'invalid_event', z.prettifyError(parsed.error), parsed.error.issues)
  }
  return ok(parsed.data as LedgerEventDraft)
}

/** 派工凭证（worker）读本任务事件时看不到的类型：收件箱条目是写给使用者看的。 */
export function hiddenFromWorker(type: string): boolean {
  return type.startsWith('inbox.')
}
