import { z } from 'zod'
import { principalId } from '../principals/types.ts'
import { arrivedAt, taskId } from './common.ts'
import { submissionId } from './delivery.ts'

/**
 * 任务的来源（add-task-sharing-rules D1）：这张任务依据什么建的。只由中枢写，任何请求都不接受它；
 * 没有来源的是本人直接建的、规则开的、旧任务，照原来的规矩。
 *
 * 谁看得到、换人后看不看得到前一个人的、要不要必带重发号、旧领取号能不能接着用、在哪里处理，
 * 都从 `basisRules` 取，别处不自己按种类判断（`core/test/task-basis-guard.test.ts` 检查）。
 */

// ---------- 标识 ----------

const HEX16 = '[0-9a-f]{16}'
/** 对话标识：`h-` 加 16 位十六进制，和领取编号同一种写法。 */
export const CHAT_ID_RE = new RegExp(`^h-${HEX16}$`)
export const chatId = z
  .string()
  .regex(CHAT_ID_RE, '对话标识应为 h- 加 16 位小写十六进制')
  .meta({ description: '对话标识，由中枢分配' })

/** 一次工作流运行的标识：`r-` 加 16 位十六进制。 */
export const FLOW_RUN_ID_RE = new RegExp(`^r-${HEX16}$`)
export const flowRunId = z
  .string()
  .regex(FLOW_RUN_ID_RE, '运行标识应为 r- 加 16 位小写十六进制')
  .meta({ description: '一次工作流运行的标识，由中枢分配' })

/** 工作流和步骤的标识。 */
export const FLOW_KEY_RE = /^[a-z][a-z0-9-]{0,19}$/
export const flowKey = z
  .string()
  .regex(FLOW_KEY_RE, '标识要小写字母开头，只能有小写字母、数字和 -，最多 20 个字符')
  .meta({ description: '工作流或步骤的标识' })

/** 一步里最多几个位置，也是一步的上游合计最多几个位置。 */
export const FLOW_SEATS_MAX = 8
export const flowSeat = z
  .number()
  .int()
  .min(1)
  .max(FLOW_SEATS_MAX)
  .meta({ description: '这一步的第几个位置，从 1 数' })

export const flowRound = z
  .number()
  .int()
  .min(1)
  .meta({ description: '这个位置的第几轮：第一次是 1，重做和重开各加一' })

/** 一句话在它那个对话里的编号，从 1 递增。 */
export const messageNo = z
  .number()
  .int()
  .min(1)
  .meta({ description: '话在这个对话里的编号，从 1 递增' })
/** 一次最多依据几句话，也是一轮最多几句。 */
export const CHAT_MSGS_MAX = 20

// ---------- 来源 ----------

/** 依据哪个对话里的哪几句。总入口停任务、补进任务时写的依据也用它。 */
export const chatMsgsShape = {
  chat_id: chatId,
  msgs: z
    .array(messageNo)
    .min(1)
    .max(CHAT_MSGS_MAX)
    .refine((msgs) => new Set(msgs).size === msgs.length, '同一句只能写一次')
    .meta({ description: '依据的是哪几句' }),
}

/** 总入口补进、停掉时写的依据：另带那次上报到达的时刻，和这一轮的结束写同一个。 */
export const actedBasis = z.strictObject({ ...chatMsgsShape, arrived_at: arrivedAt })

export const flowInput = z.strictObject({
  step: flowKey,
  seat: flowSeat,
  task_id: taskId,
  submission_id: submissionId,
})
export type FlowInput = z.infer<typeof flowInput>

/** 缺席原因的长度上限（字符）：会原样写进下一步的说明，说明整包有字节上限。 */
export const FLOW_MISSING_WHY_MAX = 200
export const flowMissingItem = z.strictObject({
  step: flowKey,
  seat: flowSeat,
  why: z
    .string()
    .min(1)
    .refine((s) => [...s].length <= FLOW_MISSING_WHY_MAX, {
      message: `缺席原因不能超过 ${FLOW_MISSING_WHY_MAX} 个字`,
    })
    .meta({ description: '为什么缺这一份', maxLength: FLOW_MISSING_WHY_MAX }),
})
export type FlowMissing = z.infer<typeof flowMissingItem>

/** 上游各位置的结果，重做时再加提意见的那一份。 */
export const flowInputs = z
  .array(flowInput)
  .max(FLOW_SEATS_MAX + 1)
  .meta({ description: '这一轮看的是上游哪几份结果；重做时含提意见的那一份' })
export const flowMissing = z
  .array(flowMissingItem)
  .max(FLOW_SEATS_MAX)
  .meta({ description: '上游缺哪几份、为什么' })

export const taskBasis = z
  .discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('chat'),
      ...chatMsgsShape,
      via: z.enum(['self', 'entry', 'owner']).meta({
        description:
          'self：bot 自己起的；entry：总入口派的，也可以派给它自己；owner：本人点"转成任务"',
      }),
    }),
    z.strictObject({
      kind: z.literal('relayed'),
      entry: principalId.meta({ description: '说本人在别处交代了的那个总入口；中枢核实不了' }),
      by_page: z
        .literal(true)
        .optional()
        .meta({ description: '它填的是做法，由谁做是岗位定的；没有就是它指给人的' }),
    }),
    z.strictObject({
      kind: z.literal('flow'),
      run_id: flowRunId,
      step: flowKey,
      seat: flowSeat,
      round: flowRound,
      inputs: flowInputs,
      missing: flowMissing,
    }),
    z.strictObject({
      kind: z.literal('norm_review'),
      task: taskId.meta({ description: '核的是哪张任务' }),
      submission_id: submissionId,
    }),
  ])
  .meta({ description: '这张任务依据什么建的；只由中枢写，请求里不能带' })
export type TaskBasis = z.infer<typeof taskBasis>
export type TaskBasisKind = TaskBasis['kind']
export const TASK_BASIS_KINDS = [
  'chat',
  'relayed',
  'flow',
  'norm_review',
] as const satisfies TaskBasisKind[]

/**
 * 此刻的来源：建单时写的，工作流重做过的换成最近一次 `flow_rework` 的轮次和上游。
 * 换人（`flow_backup`、换手）不改来源。
 */
export function currentBasis(
  created: TaskBasis,
  rework: { round?: number; inputs?: FlowInput[]; missing?: FlowMissing[] } | null,
): TaskBasis {
  if (created.kind !== 'flow' || rework === null) return created
  return {
    ...created,
    round: rework.round ?? created.round,
    inputs: rework.inputs ?? created.inputs,
    missing: rework.missing ?? created.missing,
  }
}

// ---------- 按来源定的规矩 ----------

export interface BasisRules {
  /** 谁看得到：同项目的角色，还是只有现在经手的。 */
  audience: 'project' | 'holder'
  /** 换人之后，看不看得到前一个人交的和说的。 */
  past: 'all' | 'own'
  /** 每次上报要不要必带重发号。 */
  resend_key: 'optional' | 'required'
  /** 等它来取时，旧领取号能不能接着用。 */
  old_claim_continues: boolean
  /** 本人直接领、取消、重试、换手、接管、放回、签收、退回在哪里办：任务页，还是只在运行页。 */
  managed_by: 'task' | 'run'
  /** 只能由建单时指给的角色做：不能换手，本人也不代做。 */
  fixed_role: boolean
}

const PLAIN: BasisRules = {
  audience: 'project',
  past: 'all',
  resend_key: 'optional',
  old_claim_continues: true,
  managed_by: 'task',
  fixed_role: false,
}
const RULES: Readonly<Record<TaskBasisKind, BasisRules>> = {
  relayed: PLAIN,
  chat: { ...PLAIN, audience: 'holder' },
  flow: {
    audience: 'holder',
    past: 'own',
    resend_key: 'required',
    old_claim_continues: false,
    managed_by: 'run',
    fixed_role: false,
  },
  norm_review: { ...PLAIN, audience: 'holder', fixed_role: true },
}

/** 这种来源的任务照什么规矩；没有来源传 null，就是原来的规矩。 */
export const basisRules = (kind: TaskBasisKind | null): BasisRules =>
  kind === null ? PLAIN : RULES[kind]

// ---------- 版本 ----------

/** 重新排队的原因里算新一版的：手动重试、换人时要求没变，不算。 */
export const NEW_REV_REQUEUES = ['owner_return', 'flow_rework'] as const

/** 任务是第几版（D3）：1 加上退回和重做的次数。`events` 是这一张任务的事件。 */
export const taskRev = (events: readonly { type: string; payload: unknown }[]): number =>
  1 +
  events.filter(
    (e) =>
      e.type === 'task.returned' ||
      (e.type === 'task.requeued' &&
        (NEW_REV_REQUEUES as readonly unknown[]).includes(
          (e.payload as { reason?: unknown }).reason,
        )),
  ).length
