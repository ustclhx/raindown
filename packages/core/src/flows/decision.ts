import { z } from 'zod'
import { flowKey, flowSeat } from '../ledger/basis.ts'
import { claimId } from '../ledger/delivery.ts'
import { principalId } from '../principals/types.ts'
import { FLOW_HOURS_MAX, flowNote } from './schema.ts'

/**
 * 运行停下的原因和使用者能做的决定（add-flows D11）。账本事件和运行页用同一份。
 */

export const FLOW_PAUSE_REASONS = [
  'not_enough',
  'back_exhausted',
  'deadline',
  'person_unfit',
] as const
export type FlowPauseReason = (typeof FLOW_PAUSE_REASONS)[number]

/** 停在哪里：份数不够和退回用完写步骤，没有合适的人写到位置，到时限的不写。 */
export const flowPauseShapes = {
  not_enough: {
    reason: z.literal('not_enough').meta({ description: '还可能到的份数少于要的' }),
    step: flowKey.meta({ description: '凑不够的是哪一步的上游：写要汇合的那一步' }),
  },
  back_exhausted: {
    reason: z.literal('back_exhausted').meta({ description: '退回的次数用完了' }),
    step: flowKey.meta({ description: '说要改的那一步' }),
  },
  deadline: { reason: z.literal('deadline').meta({ description: '到时限了' }) },
  person_unfit: {
    reason: z.literal('person_unfit').meta({ description: '这个位置没有合适的人' }),
    step: flowKey,
    seat: flowSeat,
    lost_page: z
      .string()
      .min(1)
      .optional()
      .meta({ description: '开始时固定的这一页在知识库历史里已经没有，谁都做不了' }),
  },
} as const satisfies Record<FlowPauseReason, z.ZodRawShape>

export const flowPause = z.discriminatedUnion('reason', [
  z.strictObject(flowPauseShapes.not_enough),
  z.strictObject(flowPauseShapes.back_exhausted),
  z.strictObject(flowPauseShapes.deadline),
  z.strictObject(flowPauseShapes.person_unfit),
])
export type FlowPause = z.infer<typeof flowPause>

/** 是不是同一处同一个原因。 */
export const samePause = (a: FlowPause, b: FlowPause): boolean =>
  a.reason === b.reason &&
  ('step' in a ? a.step : null) === ('step' in b ? b.step : null) &&
  ('seat' in a ? a.seat : null) === ('seat' in b ? b.seat : null) &&
  ('lost_page' in a ? a.lost_page : undefined) === ('lost_page' in b ? b.lost_page : undefined)

const at = { step: flowKey, seat: flowSeat }

/** 八种决定，各要带什么。 */
export const flowDecisionShapes = {
  seen: {
    op: z.literal('seen').meta({ description: '使用者看过了，往下走' }),
    step: flowKey.meta({ description: '使用者来看的那一步' }),
  },
  rework: {
    op: z.literal('rework').meta({ description: '退回一份已交的' }),
    ...at,
    note: flowNote,
  },
  swap: {
    op: z.literal('swap').meta({ description: '换一个人' }),
    ...at,
    to: principalId.meta({ description: '换成谁' }),
    stopped_claim: claimId.optional().meta({
      description: '使用者确认已经停手的那条领取；没人领过、或已经报失败的不带',
    }),
  },
  drop: { op: z.literal('drop').meta({ description: '不要这一份' }), ...at },
  once_more: {
    op: z.literal('once_more').meta({ description: '退回用完以后，再改一次' }),
    step: flowKey.meta({ description: '说要改的那一步' }),
  },
  use_as_is: {
    op: z.literal('use_as_is').meta({ description: '退回用完以后，就用这一版' }),
    step: flowKey.meta({ description: '说要改的那一步' }),
  },
  more_time: {
    op: z.literal('more_time').meta({ description: '延长时限' }),
    hours: z
      .number()
      .int()
      .min(1)
      .max(FLOW_HOURS_MAX)
      .meta({ description: '从点的那一刻起再给几小时' }),
  },
  stop: { op: z.literal('stop').meta({ description: '停掉整次运行' }) },
} as const satisfies Record<string, z.ZodRawShape>
export type FlowOp = keyof typeof flowDecisionShapes

const { seen, rework, swap, drop, once_more, use_as_is, more_time, stop } = flowDecisionShapes
/** 每种决定另加几项共用的，拼成按 `op` 分的格式。 */
export const flowDecisionWith = <S extends z.ZodRawShape>(shared: S) =>
  z.discriminatedUnion('op', [
    z.strictObject({ ...shared, ...seen }),
    z.strictObject({ ...shared, ...rework }),
    z.strictObject({ ...shared, ...swap }),
    z.strictObject({ ...shared, ...drop }),
    z.strictObject({ ...shared, ...once_more }),
    z.strictObject({ ...shared, ...use_as_is }),
    z.strictObject({ ...shared, ...more_time }),
    z.strictObject({ ...shared, ...stop }),
  ])

export const flowDecision = flowDecisionWith({})
export type FlowDecision = z.infer<typeof flowDecision>
