import { createHash } from 'node:crypto'
import { z } from 'zod'
import { canonicalJson } from '../deliverables/version.ts'
import { flowDecisionWith, flowPauseShapes } from '../flows/decision.ts'
import { legacyFlowDefinition } from '../flows/legacy.ts'
import { flowAsk, flowDefinition } from '../flows/schema.ts'
import { SKILL_NAME_RE } from '../kb/paths.ts'
import { runPinnedSchema } from '../kb/pinned-run.ts'
import { principalId } from '../principals/types.ts'
import { flowKey, flowRunId } from './basis.ts'
import { STORED_IDEMPOTENCY_KEY_MAX } from './task.ts'

/**
 * 工作流运行的事件（add-flows）。载荷和作用域都登记在这里，`events.ts` 已经接好，加事件不用再改它。
 * 都带项目、不带任务编号，信封和重放按严格的写法。账本按历史事实核
 * （`hub/src/ledger/flow-checks.ts`），投影在 `hub/src/ledger/flow.ts`。
 */

const digest = z.string().regex(/^[0-9a-f]{16}$/, '应为 16 位小写十六进制')
/** 定义的编号：规范 JSON 的 SHA-256 前 16 位；升级前的是定义文件原文的。 */
export const flowVersion = digest.meta({ description: '固定的定义的 SHA-256 前 16 位' })
export const flowVersionOf = (definition: unknown): string =>
  createHash('sha256').update(canonicalJson(definition)).digest('hex').slice(0, 16)
/** 开始的人看到的是哪一版：各页版本、岗位名单和适用规范的摘要。 */
export const flowSeen = digest.meta({
  description: '你看到的是哪一版（做法、必读页、适用的规范和用到的岗位）；和此刻的不一样就不开',
})

/** 自己开始的号都用这个开头；本人的号不能用它。 */
export const EVERY_KEY_PREFIX = 'every:'
/** 计划时刻：这台电脑的本地时间，到分钟。 */
export const flowPlanned = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/, '计划时刻应为 YYYY-MM-DDTHH:MM')
  .meta({ description: '计划时刻，这台电脑的本地时间' })
/** 日历上真有这一天、钟点在一天之内；夏令时跳过的钟点也算，它要记成没开成。 */
export const plannedExists = (planned: string): boolean => {
  const at = Date.parse(`${planned}:00Z`)
  return !Number.isNaN(at) && new Date(at).toISOString().startsWith(planned)
}
/** 同一页在一个计划时刻的号；开始和没开成合计只有一条。 */
export const everyKey = (page: string, planned: string): string =>
  `${EVERY_KEY_PREFIX}${page}:${planned}`

export const flowPageName = z
  .string()
  .max(64)
  .regex(SKILL_NAME_RE, '写做法页的技能名')
  .meta({ description: '做法页的技能名，不带 skills/' })
const flowEventKey = z.string().min(1).max(STORED_IDEMPOTENCY_KEY_MAX)

/** 谁开始的。 */
export const flowStartedBy = z
  .discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('user') }),
    z.strictObject({ kind: z.literal('entry'), role: principalId }),
    z.strictObject({ kind: z.literal('every'), planned: flowPlanned }),
  ])
  .meta({ description: '谁开始的：本人、哪个总管，或哪个计划时刻' })
export type FlowStartedBy = z.infer<typeof flowStartedBy>

/** 该自己开始而没开成的原因。 */
export const FLOW_MISSED_REASONS = [
  'still_running',
  'not_on_time',
  'kb_unavailable',
  'page_or_post',
  'limit',
] as const
export type FlowMissedReason = (typeof FLOW_MISSED_REASONS)[number]
export const FLOW_MISSED_DETAIL_MAX = 500

const started = {
  version: flowVersion,
  ask: flowAsk,
  key: flowEventKey.meta({ description: '重发号：同一个项目里同号的只开一次' }),
}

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
  'flow.started': z.union([
    z
      .strictObject({
        run_id: flowRunId,
        flow_id: flowPageName,
        ...started,
        definition: flowDefinition.meta({
          description: '开始那一刻的定义全文；之后改做法页、岗位都不影响这次',
        }),
        pinned: runPinnedSchema,
        by: flowStartedBy,
        seen: flowSeen,
      })
      .refine((p) => p.flow_id === p.definition.id, {
        path: ['flow_id'],
        message: '和定义里写的标识不一样',
      })
      .refine((p) => p.pinned.playbook.id === `skills/${p.flow_id}`, {
        path: ['pinned', 'playbook'],
        message: '固定的不是这一页做法',
      }),
    z
      .strictObject({
        run_id: flowRunId,
        flow_id: flowKey,
        ...started,
        definition: legacyFlowDefinition,
      })
      .meta({ description: '升级前开始的运行：没有 pinned，只读，不再写' }),
  ]),
  'flow.missed': z.strictObject({
    page: flowPageName,
    planned: flowPlanned,
    key: flowEventKey.meta({ description: 'every:<页>:<计划时刻>；和 flow.started 的号同一套' }),
    reason: z.enum(FLOW_MISSED_REASONS).meta({
      description:
        'still_running 上一次还没走完；not_on_time 那个时刻没赶上；kb_unavailable 读不到知识库；page_or_post 页面或岗位有问题；limit 到了上限',
    }),
    detail: z
      .string()
      .min(1)
      .max(FLOW_MISSED_DETAIL_MAX)
      .optional()
      .meta({ description: '具体是哪里有问题，给使用者看' }),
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
  'flow.missed': 'workspace',
  'flow.decided': 'workspace',
  'flow.paused': 'workspace',
  'flow.pause_cleared': 'workspace',
  'flow.ended': 'workspace',
}

/** 除了开始，谁写的是定死的：使用者点的以他的身份写，其余由中枢写。 */
export const FLOW_EVENT_WRITERS: Readonly<
  Record<Exclude<FlowEventType, 'flow.started'>, 'user' | 'hub'>
> = {
  'flow.missed': 'hub',
  'flow.decided': 'user',
  'flow.paused': 'hub',
  'flow.pause_cleared': 'hub',
  'flow.ended': 'hub',
}

export const isFlowEventType = (type: string): type is FlowEventType =>
  Object.hasOwn(FLOW_EVENT_PAYLOADS, type)
