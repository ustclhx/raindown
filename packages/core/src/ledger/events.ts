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
import { pinnedPageShape, taskKnowledgeSchema } from '../kb/knowledge.ts'
import { policyRuleHashSchema, policyVersionSchema } from '../policy/version.ts'
import { CLAIM_MINUTES_MAX, principalId } from '../principals/types.ts'
import type { WakePlan } from '../principals/wake.ts'
import { fail, ok, type Result } from '../result.ts'
import { workspaceRef } from '../schema/common.ts'
import {
  APPROVALS_OPEN_MAX,
  approvalDecision,
  approvalId,
  approvalRequest,
  didList,
  noteId,
  noteText,
} from './approval-notes.ts'
import { actedBasis, flowInputs, flowMissing, flowRound, taskBasis } from './basis.ts'
import { CHAT_EVENT_PAYLOADS, CHAT_EVENT_SCOPES, isChatEventType } from './chat-events.ts'
import { actor, arrivedAt, taskId, timestamp } from './common.ts'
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
  roleCredentialSnapshot,
  SUBMISSION_SUMMARY_MAX,
  submissionId,
  submissionKnowledge,
  submissionModel,
  TRIAL_FINISH_REASONS,
  TRIAL_STEPS,
} from './delivery.ts'
import { reportKeySchema, sha256Hex, wakePlanSchema } from './event-parts.ts'
import { FLOW_EVENT_PAYLOADS, FLOW_EVENT_SCOPES, isFlowEventType } from './flow-events.ts'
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
import { PROTOCOL_MESSAGE_MAX } from './redact.ts'
import {
  blockedReason,
  blockedReportShape,
  canTransition,
  replyId,
  replyKind,
  type TaskStatus,
  TRIAL_PARTS,
  TRIAL_RUN_ID_RE,
  taskContract,
  taskMandate,
} from './task.ts'

/**
 * 账本事件（design D2：事件类型集中定义在这里，导出到 `schemas/events/`）。
 *
 * 公共信封：`seq`（中枢分配，单调递增）、`ts`、`type`、`workspace?`、`task_id?`、`actor`、`payload`。
 * 与任务相关的事件（task.*）必须带 `task_id` 与 `workspace`。
 */

export { type ReportKey, reportKeySchema, wakePlanSchema } from './event-parts.ts'

// ---------------------------------------------------------------------------
// 载荷
// ---------------------------------------------------------------------------

/** 渠道 chat id 的摘要（sha256 十六进制前 16 位），账本里不记明文 chat id。 */
export const chatDigestSchema = z.string().regex(/^[0-9a-f]{16}$/)
export const chatDigest = (channel: string, chatId: number): string =>
  createHash('sha256').update(`${channel}-chat:${chatId}`).digest('hex').slice(0, 16)

/**
 * 交结果的提交键（D5）：带幂等键时 `k:` + sha256(幂等键)，不带时 `d:` + 内容摘要。
 * 两类分开编码，存的都是摘要，不存原始键。
 */
export const SUBMIT_KEY_RE = /^[kd]:[0-9a-f]{64}$/
export const submitKeySchema = z
  .string()
  .regex(SUBMIT_KEY_RE, '提交键应为 k: 或 d: 加 64 位小写十六进制')
  .meta({ description: '提交键：k: 幂等键摘要，d: 内容摘要' })

const wakePlanField = wakePlanSchema.optional()

/**
 * 等角色来取（add-bot-connect D12）：本人回答、退回、转给角色之后，由中枢在写入时计算，请求里不能带。
 * 旧事件没有这个字段，照旧规则重放。
 */
export const awaitPickupSchema = z
  .strictObject({
    role: principalId.meta({ description: '有效领取的持有角色' }),
    minutes: z.number().int().min(1).max(CLAIM_MINUTES_MAX).meta({
      description:
        '多久没来取就提醒使用者（分钟）：收通知的角色取 pickup_minutes，自己来的取领取时长',
    }),
  })
  .meta({
    title: 'Await pickup',
    description: '本人做完了、等这个角色来取；中枢计算，调用方不能提供，旧事件没有这个字段',
  })
export type AwaitPickup = z.infer<typeof awaitPickupSchema>
const awaitPickupField = awaitPickupSchema.optional()

const reportKeyField = reportKeySchema.optional()

/** 重新排队的原因。从已完成出发的是 `owner_return`、`flow_rework`，从失败出发的是另两种（`checkTaskEvent` 核对）。 */
export const REQUEUE_REASONS = ['manual', 'owner_return', 'flow_rework', 'flow_backup'] as const

export const eventPayloads = {
  'task.created': z.strictObject({
    contract: taskContract,
    mandate: taskMandate.optional(),
    deliverable: pinnedDeliverable.optional().meta({
      description: '交付任务建任务时由中枢固定的约定副本（add-delivery-tasks D2）；调用方不能提供',
    }),
    wake_plan: wakePlanField,
    basis: taskBasis.optional(),
    // 监测与分诊（add-observations-and-triage D14）：都由中枢计算，写入者约束在账本的写入收口核对。
    ...TASK_CREATED_EXTENSION,
    knowledge: taskKnowledgeSchema.optional().meta({
      description:
        '建交付任务时中枢固定的规范与技能（add-reviewed-knowledge D8、D15）；调用方不能提供，试单与升级前的旧任务没有',
    }),
  }),
  // ---- 领取与结果单（add-delivery-tasks D4、D5、D8） ----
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
  // 同一个角色换了会话接着做（add-bot-connect D11）：旧编号作废，任务仍在进行中。
  'task.reclaimed': z.strictObject({
    from_claim_id: claimId.meta({ description: '被接手的领取，必须是当前有效领取' }),
    claim_id: claimId.meta({ description: '接手得到的新领取编号' }),
    claimant: actor.meta({ description: '与原领取人相同，也是这条事件的写入者' }),
    credential: roleCredentialSnapshot.meta({ description: '接手用的角色凭据快照' }),
    due_at: timestamp
      .nullable()
      .meta({ description: '截止时间：从接手时按角色当时的时长重算；试单为空' }),
    arrived_at: arrivedAt,
  }),
  // 当前领取的角色读到了一页固定的做法或必读页（add-playbook-pages P5）；同一次领取同一页只记一条。
  'task.page_read': z.strictObject({
    claim_id: claimId.meta({ description: '请求开始时的有效领取，写入时仍有效' }),
    ...pinnedPageShape,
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
    did: didList.optional(),
    seen_note: noteId.optional().meta({
      description: '交的时候带回的补话编号：到这一条为止都算看过，只认它；补过话才有，进内容摘要',
    }),
    model: submissionModel.optional(),
    arrived_at: arrivedAt,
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
    await_pickup: awaitPickupField,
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
    await_pickup: awaitPickupField.meta({ description: '只在转给角色（reassign）时可能有' }),
  }),
  'task.claim_expired': z.strictObject({
    claim_id: claimId.meta({ description: '到期的领取，必须是当前有效领取' }),
    due_at: timestamp.meta({ description: '截止时间，必须等于投影里的值' }),
  }),
  // ---- 没人来领（add-bot-access D13）；带 claim_id 的是等它来取却没来（add-bot-connect D16） ----
  'task.pickup_overdue': z.strictObject({
    queued_seq: z.number().int().min(1).meta({
      description:
        '这次计时所依据的事件：没人来领时是最近一次入队事件（带叫醒计划）；没来取时是带 await_pickup 的那条事件',
    }),
    role: principalId.meta({
      description: '没来领或没来取的角色，等于那条事件的叫醒计划或 await_pickup 里的角色',
    }),
    claim_id: claimId
      .optional()
      .meta({ description: '没来取时才有：任务当时的有效领取；没有就是没人来领' }),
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
  'task.failed': z.strictObject({
    message: z.string().min(1).meta({ description: '放弃时的说明' }),
    arrived_at: arrivedAt,
    report: reportKeyField,
    ...PROVENANCE_EXTENSION,
  }),
  'task.blocked': z.strictObject({
    reason: blockedReason,
    message: z.string().min(1),
    lease_held: z.literal(false).optional().meta({
      description: '只在旧事件里有，一律为 false；现在不再写',
    }),
    ...blockedReportShape,
    arrived_at: arrivedAt,
    approval: approvalRequest.optional().meta({
      description: 'reason 为 approval 时必有：这一次要做的是哪一件',
    }),
    report: reportKeyField,
    ...PROVENANCE_EXTENSION,
  }),
  'task.unblocked': z.strictObject({
    note: z.string().optional().meta({ description: '解除卡住的说明，例如用户的答复摘要' }),
    reply_id: replyId
      .optional()
      .meta({ description: '因这条回复而解除卡住；没有时是持有人自己接着做了' }),
    resumed: z.literal(true).optional().meta({
      description: '交付任务的持有人没等到回答就接着做了：与它这次上报同批写入，不算使用者回答过',
    }),
    approval: approvalDecision.optional().meta({
      description: '使用者对等点头的那一件的决定；等点头的任务只能这样解除',
    }),
    await_pickup: awaitPickupField,
  }),
  // 补话与点头（add-conversation D11、D13）。
  'task.noted': z.strictObject({
    note_id: noteId,
    text: noteText,
    basis: actedBasis
      .optional()
      .meta({ description: '总入口补进来的：依据哪个对话里的哪几句；使用者在卡片上写的没有' }),
  }),
  'task.approval_closed': z.strictObject({
    approval_ids: z
      .array(approvalId)
      .min(1)
      .max(APPROVALS_OPEN_MAX)
      .refine((ids) => new Set(ids).size === ids.length, '同一件只能写一次')
      .meta({
        description:
          'bot 的凭据断开时关闭的那几件：在等的，和同意了还没用的；关闭后不能再点，也不能再用',
      }),
  }),
  'task.replied': z.strictObject({
    reply_id: replyId,
    kind: replyKind,
    via: inboxVia.optional(),
    text: z.string().min(1).max(16_384).meta({ description: '回复文字' }),
  }),
  'task.requeued': z.strictObject({
    reason: z.enum(REQUEUE_REASONS).meta({
      description:
        'manual：本人重新排队；owner_return：使用者退回了自动完成的、或撤回了在平台上签收的交付任务；flow_rework：工作流让这一步重做；flow_backup：工作流里这一份没成，换别的角色做。后两种只由中枢写',
    }),
    requested_by: z.literal('user').optional(),
    retry_reason: z.string().trim().min(1).max(PROTOCOL_MESSAGE_MAX).optional(),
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
        '重新指给的角色。owner_return 时只能是交这一版的角色，空表示不指给任何人；flow_rework、flow_backup 时必填',
    }),
    round: flowRound.optional().meta({ description: 'reason 为 flow_rework 时：新的轮次' }),
    inputs: flowInputs
      .optional()
      .meta({ description: 'reason 为 flow_rework 时：这一轮看上游哪几份' }),
    missing: flowMissing.optional().meta({ description: 'reason 为 flow_rework 时：上游缺哪几份' }),
  }),
  'task.cancelled': z.strictObject({
    reason: z.string().optional(),
    basis: actedBasis
      .optional()
      .meta({ description: '总入口停掉的：依据哪个对话里的哪几句；其他取消没有' }),
  }),
  'hub.started': z.strictObject({
    version: z.string().min(1),
    policy_version: policyVersionSchema
      .optional()
      .meta({ description: '只在旧事件里有，现在不再写' }),
    policy_rules: z
      .array(policyRuleHashSchema)
      .optional()
      .meta({ description: '只在旧事件里有，现在不再写' }),
    pid: z.number().int().positive(),
    runtime: z.enum(['bun', 'node']),
    port: z.number().int().min(1).max(65535),
  }),
  'hub.resumed': z.strictObject({
    slept_ms: z.number().int().min(0).meta({ description: '墙钟比单调时钟多走的毫秒数' }),
    extended_leases: z
      .number()
      .int()
      .min(0)
      .optional()
      .meta({ description: '只在旧事件里有，现在不再写' }),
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
  // 监测与分诊的 11 种新事件（add-observations-and-triage D17）：载荷定义在 observation-events.ts。
  ...OBSERVATION_EVENT_PAYLOADS,
  // 决策成效的 3 种事件（add-decision-outcomes D7）：载荷定义在 outcome-events.ts。
  ...OUTCOME_EVENT_PAYLOADS,
  // 知识演进的 6 种事件（add-knowledge-evolution D8）：载荷定义在 knowledge-events.ts。
  ...KNOWLEDGE_EVENT_PAYLOADS,
  ...CHAT_EVENT_PAYLOADS,
  ...FLOW_EVENT_PAYLOADS,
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
  'task.created': 'task',
  'task.claimed': 'task',
  'task.reclaimed': 'task',
  'task.page_read': 'task',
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
  'task.failed': 'task',
  'task.blocked': 'task',
  'task.unblocked': 'task',
  'task.noted': 'task',
  'task.approval_closed': 'task',
  'task.replied': 'task',
  'task.requeued': 'task',
  'task.cancelled': 'task',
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
  ...OBSERVATION_EVENT_SCOPES,
  ...OUTCOME_EVENT_SCOPES,
  ...KNOWLEDGE_EVENT_SCOPES,
  ...CHAT_EVENT_SCOPES,
  ...FLOW_EVENT_SCOPES,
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
/** 信封按作用域严格收紧、重放时也严格解析的事件：监测与分诊、决策成效、知识演进、对话、工作流运行。 */
export const isStrictScopeType = (type: EventType) =>
  isObservationEventType(type) ||
  isOutcomeEventType(type) ||
  isKnowledgeEventType(type) ||
  isChatEventType(type) ||
  isFlowEventType(type)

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

/** `unchanged`：事件合法但不改变状态（例如 task.checked）。 */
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
      | `hub.${string}`
      | `inbox.${string}`
      | `channel.${string}`
      | `observation.${string}`
      | `automation.${string}`
      | `suggestion.${string}`
      | `report.${string}`
      | `outcome.${string}`
      | `kb.${string}`
      | `knowledge.${string}`
      | `chat.${string}`
      | `flow.${string}`
    >,
    TransitionRule
  >
> = {
  'task.created': { from: [null], to: 'queued' },
  // 交付任务（D9）：领取、交结果、检查、签收、退回；verifying → running 只能由 task.returned 触发。
  'task.claimed': { from: ['queued'], to: 'running' },
  // 接手（add-bot-connect D11）：只换领取编号，状态不变。卡住时只有等点头的能换，由账本核（add-conversation D11）。
  'task.reclaimed': { from: ['running', 'blocked'], to: 'unchanged' },
  // 卡住了、交上去等验收时，领取仍有效，读到也记。
  'task.page_read': { from: ['running', 'blocked', 'verifying'], to: 'unchanged' },
  'task.submitted': { from: ['running'], to: 'verifying' },
  'task.checked': { from: ['verifying'], to: 'unchanged' },
  'task.accepted': { from: ['verifying'], to: 'done' },
  'task.returned': { from: ['verifying'], to: 'running' },
  'task.auto_accepted': { from: ['verifying'], to: 'done' },
  // 换手与试单结束的去向由载荷算出（见 `nextStatusOf`）；这里的 to 只是占位。
  'task.handed_off': { from: ['queued', 'running', 'blocked', 'verifying'], to: 'running' },
  'task.claim_expired': { from: ['running'], to: 'blocked' },
  // 没人来领、没来取：只记一笔，不改状态；哪一种只能出现在哪个状态见 `checkTaskEvent`。
  'task.pickup_overdue': { from: ['queued', 'running'], to: 'unchanged' },
  'task.trial_observed': { from: ['running', 'blocked', 'verifying'], to: 'unchanged' },
  'task.trial_finished': { from: ['queued', 'running', 'blocked', 'verifying'], to: 'cancelled' },
  'task.failed': { from: ['running', 'verifying', 'blocked'], to: 'failed' },
  'task.blocked': { from: ['running'], to: 'blocked' },
  'task.unblocked': { from: ['blocked'], to: 'running' },
  // 补话：没交、没结束的都能补。断开时关闭点头：手上在等的，和同意了还没用的。
  'task.noted': { from: ['queued', 'running', 'blocked'], to: 'unchanged' },
  // 交上来以后，同意了还没用的那几件仍可能在：断开时一样要关。
  'task.approval_closed': { from: ['running', 'blocked', 'verifying'], to: 'unchanged' },
  'task.replied': { from: ['blocked'], to: 'unchanged' },
  'task.requeued': { from: ['failed', 'done'], to: 'queued' },
  'task.cancelled': { from: ['queued', 'running', 'verifying', 'blocked'], to: 'cancelled' },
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

/**
 * 检查一个事件能否作用于处于 `current` 状态的任务（`null` 表示任务不存在），
 * 返回事件之后的状态。不合法时返回 `invalid_transition`，此时不得写入事件。
 * 非任务事件（hub.*、inbox.* 等）原样返回 `current`。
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
  if (event.type === 'task.pickup_overdue') {
    // 带 claim_id 的是没来取，只在进行中；不带的是没人来领，只在待领（add-bot-connect D16）。
    const waiting = (event.payload as EventPayload<'task.pickup_overdue'>).claim_id !== undefined
    if ((current === 'running') !== waiting) {
      return reject(waiting ? '没来取只能记在进行中的任务上' : '没人来领只能记在待领的任务上')
    }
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
    // 领取到期只由 task.claim_expired 产生。
    const p = event.payload as EventPayload<'task.blocked'>
    if (p.reason === 'claim_expired') {
      return reject('卡住原因 claim_expired 只能由领取到期产生')
    }
    // 等点头要写明是哪一件，并带重发号：同一个重发号是同一次请求（add-conversation D11）。
    if ((p.reason === 'approval') !== (p.approval !== undefined)) {
      return reject('卡住原因 approval 和要点头的那一件要一起写')
    }
    if (p.approval !== undefined && p.report === undefined) return reject('申请点头必须带重发号')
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
  if (event.type === 'task.requeued' && current !== null) {
    const reason = (event.payload as EventPayload<'task.requeued'>).reason
    // 工作流的两种只由中枢写，单独核对：本人用的两种报错时不提它们。
    if (reason === 'flow_rework' || reason === 'flow_backup') {
      if ((reason === 'flow_rework') !== (current === 'done'))
        return reject(`${reason} 只能用在${reason === 'flow_rework' ? '已完成' : '已失败'}的任务上`)
    } else {
      // done 只能因使用者退回自动完成、撤回平台签收（owner_return）；failed 只能手动重试。
      const expected = current === 'done' ? 'owner_return' : 'manual'
      if (reason !== expected) return reject(`task.requeued 的 reason 应为 ${expected}`)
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
