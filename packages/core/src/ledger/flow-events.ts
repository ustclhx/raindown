import { z } from 'zod'
import { flowDecisionWith, flowPauseShapes } from '../flows/decision.ts'
import { flowAsk, flowDefinition } from '../flows/schema.ts'
import { flowKey, flowRunId } from './basis.ts'
import { SUBMISSION_IDEMPOTENCY_KEY_MAX } from './delivery.ts'

/**
 * 工作流运行的事件（add-flows）。载荷和作用域都登记在这里，`events.ts` 已经接好，加事件不用再改它。
 * 都带项目、不带任务编号，信封和重放按严格的写法。账本按历史事实核
 * （`hub/src/ledger/flow-checks.ts`），投影在 `hub/src/ledger/flow.ts`。
 */

/** 工作流一版的编号：定义文件原文的 SHA-256 前 16 位。 */
export const flowVersion = z
  .string()
  .regex(/^[0-9a-f]{16}$/, '版本应为 16 位小写十六进制')
  .meta({ description: '工作流的哪一版：文件原文的 SHA-256 前 16 位' })

const run = { run_id: flowRunId }
const pause = flowPauseShapes
/** 停下和停因消失写同样的几项，对得上是同一处。 */
const pauseEvent = () =>
  z.discriminatedUnion('reason', [
    z.strictObject({ ...run, ...pause.not_enough }),
    z.strictObject({ ...run, ...pause.back_exhausted }),
    z.strictObject({ ...run, ...pause.deadline }),
    z.strictObject({ ...run, ...pause.person_unfit }),
  ])

export const FLOW_EVENT_PAYLOADS = {
  'flow.started': z
    .strictObject({
      ...run,
      flow_id: flowKey,
      version: flowVersion,
      definition: flowDefinition.meta({
        description: '开跑那一刻的定义全文；之后改文件不影响这次',
      }),
      ask: flowAsk,
      key: z
        .string()
        .min(1)
        .max(SUBMISSION_IDEMPOTENCY_KEY_MAX)
        .meta({ description: '重发号：同一个项目里同号的只开一次' }),
    })
    .refine((p) => p.flow_id === p.definition.id, {
      path: ['flow_id'],
      message: '和定义里写的标识不一样',
    }),
  'flow.decided': flowDecisionWith({
    ...run,
    seen: z.number().int().min(1).meta({
      description: '使用者看到的、这次运行最新一条事件的序号（含它的任务的事件），对不上就不收',
    }),
  }),
  'flow.paused': pauseEvent().meta({ description: '出现一处停因：记过、还没清掉的不再记' }),
  'flow.pause_cleared': pauseEvent().meta({
    description: '这处停因没有了，字段和当初记下的那条一样；运行结束时停因随之作废，不另写',
  }),
  'flow.ended': z.strictObject({
    ...run,
    how: z.enum(['done', 'stopped']).meta({ description: 'done 全部走完；stopped 使用者停掉' }),
  }),
} as const satisfies Record<`flow.${string}`, z.ZodType>
export type FlowEventType = keyof typeof FLOW_EVENT_PAYLOADS

export const FLOW_EVENT_SCOPES: Readonly<Record<FlowEventType, 'workspace'>> = {
  'flow.started': 'workspace',
  'flow.decided': 'workspace',
  'flow.paused': 'workspace',
  'flow.pause_cleared': 'workspace',
  'flow.ended': 'workspace',
}

/** 谁写的：使用者点的以他的身份写，其余由中枢写。 */
export const FLOW_EVENT_WRITERS: Readonly<Record<FlowEventType, 'user' | 'hub'>> = {
  'flow.started': 'user',
  'flow.decided': 'user',
  'flow.paused': 'hub',
  'flow.pause_cleared': 'hub',
  'flow.ended': 'hub',
}

export const isFlowEventType = (type: string): type is FlowEventType =>
  Object.hasOwn(FLOW_EVENT_PAYLOADS, type)
