import { z } from 'zod'
import { pinnedDeliverable } from '../deliverables/schema.ts'
import { actor, timestamp } from '../ledger/common.ts'
import { eventPayloads } from '../ledger/events.ts'
import type { TaskEventOut } from '../ledger/protocol.ts'
import { deliveryContractShape, replyId, replyKind } from '../ledger/task.ts'

/**
 * 角色看到的事件（add-role-claims D6）：任务说明的历史与 `section=history` 共用。
 * 按白名单逐类型挑字段，账本载荷以后加了字段也不会顺带漏给角色；
 * 名单之外的事件（收件箱、主管、策略、托管执行、试单观察与结束）一律不出现。
 */

/** 角色能看到的事件类型（D6），顺序无意义。 */
export const ROLE_VISIBLE_EVENT_TYPES = [
  'task.created',
  'task.claimed',
  'task.submitted',
  'task.checked',
  'task.accepted',
  'task.returned',
  'task.blocked',
  'task.replied',
  'task.unblocked',
  'task.failed',
  'task.cancelled',
  'task.requeued',
  'task.handed_off',
  'task.claim_expired',
] as const
export type RoleVisibleEventType = (typeof ROLE_VISIBLE_EVENT_TYPES)[number]

const blocked = eventPayloads['task.blocked'].shape

/** 每类事件留给角色的载荷。 */
const roleEventPayloads = {
  // 只留合同目标、上下文与约定副本：不含负责人、父任务、幂等键、指派、试单标记和授权依据。
  'task.created': z.strictObject({
    contract: z.strictObject({
      goal: deliveryContractShape.goal,
      context: deliveryContractShape.context,
    }),
    deliverable: pinnedDeliverable.optional(),
  }),
  'task.claimed': eventPayloads['task.claimed'],
  // 不含提交键与内容摘要。
  'task.submitted': eventPayloads['task.submitted'].omit({ submit_key: true, digest: true }),
  'task.checked': eventPayloads['task.checked'],
  'task.accepted': eventPayloads['task.accepted'],
  'task.returned': eventPayloads['task.returned'],
  'task.blocked': z.strictObject({
    reason: blocked.reason,
    message: blocked.message,
    question: blocked.question,
    missing: blocked.missing,
    tried: blocked.tried,
  }),
  // 不含代回复的理由、策略版本与命中的规则。
  'task.replied': z.strictObject({
    reply_id: replyId,
    kind: replyKind,
    text: z.string().optional(),
  }),
  'task.unblocked': eventPayloads['task.unblocked'].pick({ note: true, reply_id: true }),
  'task.failed': z.strictObject({ message: z.string().optional() }),
  'task.cancelled': z.strictObject({ reason: z.string().optional() }),
  'task.requeued': eventPayloads['task.requeued'].pick({
    reason: true,
    requested_by: true,
    retry_reason: true,
    note: true,
  }),
  'task.handed_off': eventPayloads['task.handed_off'],
  'task.claim_expired': eventPayloads['task.claim_expired'],
} satisfies Record<RoleVisibleEventType, z.ZodType>

type RolePayload<T extends RoleVisibleEventType> = z.infer<(typeof roleEventPayloads)[T]>

/** 角色看到的一条事件：账本序号、时间、类型、写入者与净化后的载荷。 */
export type RoleEventView = {
  [T in RoleVisibleEventType]: {
    seq: number
    ts: string
    type: T
    actor: string
    payload: RolePayload<T>
  }
}[RoleVisibleEventType]

const roleEventVariants = ROLE_VISIBLE_EVENT_TYPES.map((type) =>
  z.strictObject({
    seq: z.number().int().min(1),
    ts: timestamp,
    type: z.literal(type),
    actor,
    payload: roleEventPayloads[type],
  }),
)

/** 角色看到的事件的模式（历史页、任务说明的响应模式引用它）。 */
export const roleEventViewSchema = z
  .discriminatedUnion(
    'type',
    roleEventVariants as unknown as [
      (typeof roleEventVariants)[number],
      ...(typeof roleEventVariants)[number][],
    ],
  )
  .meta({
    title: 'Role event view',
    description: '角色看到的事件：只含交付任务的领取、提交、检查、签收等记录，载荷经过净化',
  }) as unknown as z.ZodType<RoleEventView, RoleEventView>

export const isRoleVisibleEventType = (type: string): type is RoleVisibleEventType =>
  (ROLE_VISIBLE_EVENT_TYPES as readonly string[]).includes(type)

const defined = <T extends Record<string, unknown>>(value: T): T =>
  Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T

function payloadFor(event: TaskEventOut): RoleEventView['payload'] | null {
  switch (event.type) {
    case 'task.created': {
      const { contract, deliverable } = event.payload
      if (contract.kind !== 'delivery') return null
      return defined({
        contract: defined({ goal: contract.goal, context: contract.context }),
        deliverable,
      })
    }
    case 'task.claimed': {
      const { claim_id, claimant, credential, due_at } = event.payload
      return { claim_id, claimant, credential, due_at }
    }
    case 'task.submitted': {
      const p = event.payload
      return {
        submission_id: p.submission_id,
        claim_id: p.claim_id,
        credential: p.credential,
        on_behalf_of: p.on_behalf_of,
        summary: p.summary,
        fields: p.fields,
        deliverable_version: p.deliverable_version,
      }
    }
    case 'task.checked':
      return { submission_id: event.payload.submission_id, results: event.payload.results }
    case 'task.accepted': {
      const { submission_id, self_confirmed, note } = event.payload
      return defined({ submission_id, self_confirmed, note })
    }
    case 'task.returned':
      return { submission_id: event.payload.submission_id, reason: event.payload.reason }
    case 'task.blocked': {
      const { reason, message, question, missing, tried } = event.payload
      return defined({ reason, message, question, missing, tried })
    }
    case 'task.replied': {
      const { reply_id, kind, text } = event.payload
      return defined({ reply_id, kind, text })
    }
    case 'task.unblocked': {
      const { note, reply_id } = event.payload
      return defined({ note, reply_id })
    }
    case 'task.failed':
      // 节点结果只有托管任务才有；交付任务写的是说明。两者都没有时载荷为空。
      return defined({ message: event.payload.message ?? event.payload.result?.summary })
    case 'task.cancelled':
      return defined({ reason: event.payload.reason })
    case 'task.requeued': {
      const { reason, requested_by, retry_reason, note } = event.payload
      return defined({ reason, requested_by, retry_reason, note })
    }
    case 'task.handed_off': {
      const p = event.payload
      return defined({
        mode: p.mode,
        from_claim_id: p.from_claim_id,
        previous_claim_id: p.previous_claim_id,
        previous_claimant: p.previous_claimant,
        stop_confirmed_claim_id: p.stop_confirmed_claim_id,
        voided_submission_id: p.voided_submission_id,
        to_claim: p.to_claim,
        note: p.note,
      })
    }
    case 'task.claim_expired':
      return { claim_id: event.payload.claim_id, due_at: event.payload.due_at }
    default:
      return null
  }
}

/**
 * 把一条账本事件转成角色看到的样子；不在白名单里的返回 `null`。
 * 只做净化，不判断角色能不能看这张任务（那是 `visibility.ts` 的事，第 4 节）。
 */
export function roleEventView(event: TaskEventOut): RoleEventView | null {
  const payload = payloadFor(event)
  if (payload === null) return null
  return {
    seq: event.seq,
    ts: event.ts,
    type: event.type,
    actor: event.actor,
    payload,
  } as RoleEventView
}
