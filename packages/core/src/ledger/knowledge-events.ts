import { createHash } from 'node:crypto'
import { z } from 'zod'
import { principalId } from '../principals/types.ts'
import { dateString, workspaceRef } from '../schema/common.ts'
import {
  suggestionAutoApprovedPayload,
  suggestionId,
  suggestionJudgedPayload,
  suggestionRestoredPayload,
  suggestionRevertedPayload,
} from '../suggestions/schema.ts'
import { LEDGER_ID_RE } from './common.ts'
import { KNOWLEDGE_PROBLEMS_MAX } from './delivery.ts'

/**
 * 知识演进的六种事件（add-knowledge-evolution D8），以及自动建单与日报里多出来的两处可选字段。
 *
 * 载荷只看自身是否自洽；与账本里其他事件的关系在 `hub/src/ledger/knowledge-checks.ts` 核对。
 * 建议的四种后续事件与 `suggestion.created` 的 `lane` 定义在 `suggestions/schema.ts`。
 */

const codePoints = (s: string) => [...s].length
const count = z.number().int().min(0)

// ---------- 搜不到（D2） ----------

/** `kb.missed` 里的查询最多几个字；写入时先脱敏再截。 */
export const KB_MISSED_QUERY_MAX = 200

/** 谁搜的：角色 `role:<标识>`，或派工会话绑定的任务 `task:<任务编号>`。 */
export const kbMissedReader = z
  .string()
  .refine(
    (r) =>
      r.startsWith('role:')
        ? principalId.safeParse(r.slice(5)).success
        : r.startsWith('task:') && LEDGER_ID_RE.test(r.slice(5)),
    { message: '应为 role:<角色标识> 或 task:<任务编号>' },
  )
  .meta({ description: '谁搜的：role:<角色标识>，或派工会话的 task:<任务编号>' })

export const kbMissedPayload = z
  .strictObject({
    reader: kbMissedReader,
    workspace: workspaceRef,
    query: z
      .string()
      .refine((q) => q.trim().length > 0 && codePoints(q) <= KB_MISSED_QUERY_MAX, {
        message: `查询要 1–${KB_MISSED_QUERY_MAX} 个字`,
      })
      .meta({ minLength: 1, maxLength: KB_MISSED_QUERY_MAX, description: '查询的文字（已脱敏）' }),
    day: dateString.meta({ description: '中枢本地日期：写入时定下，重放不重算' }),
  })
  .meta({ description: '检索没有任何知识命中；同一读者同一查询一天一次' })

// ---------- 自动生效的开关（D5） ----------

export const AUTO_APPLY_REASON_MAX = 500

const autoApplyReason = z.string().min(1).max(AUTO_APPLY_REASON_MAX)

export const knowledgeAutoApplyPayload = z
  .discriminatedUnion('by', [
    z.strictObject({
      state: z.enum(['on', 'off']),
      by: z.literal('user'),
      reason: autoApplyReason.optional().meta({ description: '本人附的原因；可以不写' }),
    }),
    z.strictObject({
      state: z.literal('off'),
      by: z.literal('hub'),
      reason: autoApplyReason.meta({ description: '停用的原因' }),
    }),
  ])
  .meta({ description: '自动生效的开启与停用；只有本人能开启，没有这种事件时是试判' })

/** 停用按最近几天算、至少错几条、错的要超过百分之几（D5）。 */
export const AUTO_APPLY_WINDOW_DAYS = 30
export const AUTO_APPLY_WRONG_MIN = 2
export const AUTO_APPLY_WRONG_PERCENT = 10

/** 判满几条才能开启、其中最多错几条（D5）。 */
export const AUTO_APPLY_TRIAL_SAMPLES = 50
export const AUTO_APPLY_TRIAL_WRONG_MAX = 1

/** 判满了、错的也不多：可以由本人开启。 */
export const autoApplyReady = (n: { missing: number; wrong: number }): boolean =>
  n.missing === 0 && n.wrong <= AUTO_APPLY_TRIAL_WRONG_MAX

/** 这一段自动生效的里面，"内容有误"的是不是多到要停用。 */
export const autoApplyTripped = (n: { applied: number; wrong: number }): boolean =>
  n.wrong >= AUTO_APPLY_WRONG_MIN && n.wrong * 100 > n.applied * AUTO_APPLY_WRONG_PERCENT

// ---------- 线索标识（D2） ----------

/** 线索的种类，顺序就是派进任务的次序。 */
export const KNOWLEDGE_SIGNAL_KINDS = [
  'reported',
  'returned',
  'outcome_missed',
  'source_changed',
  'missed',
  'patrol',
] as const
export type KnowledgeSignalKind = (typeof KNOWLEDGE_SIGNAL_KINDS)[number]

/** 一张任务最多带几条线索（几句话）；同一份结果单的几个问题算一条，标识仍逐个记。 */
export const KNOWLEDGE_SIGNALS_MAX = 10

export const knowledgeSignalId = z
  .string()
  .regex(
    new RegExp(`^(?:${KNOWLEDGE_SIGNAL_KINDS.join('|')}):[0-9a-f]{16}$`),
    '线索标识应为 <种类>:<16 位小写十六进制>',
  )
  .meta({ description: '线索的稳定标识' })

/**
 * 线索标识：种类加"从哪来"那几项的摘要。只留摘要，长度固定，断链的目标、提交号等也不会随任务给别人看到。
 */
export const knowledgeSignalIdOf = (
  kind: KnowledgeSignalKind,
  parts: readonly (string | number)[],
): string =>
  `${kind}:${createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16)}`

/** `task.created.automation.signals`：这张任务的合同里实际写进去的线索。 */
export const dispatchedSignals = z
  .array(knowledgeSignalId)
  .min(1)
  .max(KNOWLEDGE_SIGNALS_MAX * KNOWLEDGE_PROBLEMS_MAX)
  .refine((ids) => new Set(ids).size === ids.length, { message: '线索标识不能重复' })
  .meta({ description: '这张任务带着的知识线索；没写进合同的不列' })

// ---------- 日报知识一节的 `auto`（D9） ----------

/** 日报最多列几条自动生效的。 */
export const REPORT_AUTO_APPLIED_MAX = 10

const autoCounts = z
  .strictObject({ applied: count, wrong: count })
  .refine((n) => n.wrong <= n.applied, { message: '内容有误的不能多于自动生效的' })

const reportAutoBase = {
  applied: z
    .strictObject({
      count,
      suggestions: z.array(suggestionId).max(REPORT_AUTO_APPLIED_MAX),
    })
    .refine(
      (a) =>
        a.suggestions.length === Math.min(a.count, REPORT_AUTO_APPLIED_MAX) &&
        new Set(a.suggestions).size === a.suggestions.length,
      { message: '要列出最近至多 10 条，不能重复' },
    )
    .meta({ description: '这一天自动生效的条数与建议编号；标题在显示时按编号取' }),
  reverted: count.meta({ description: '这一天被退回几条' }),
  stopped: z.array(autoCounts).min(1).optional().meta({
    description:
      '上一份日报之后被中枢停用过时，每次一项，先停的在前：那次停用前最近 30 天自动生效几条、内容有误几条',
  }),
}

export const reportKnowledgeAuto = z
  .discriminatedUnion('state', [
    z.strictObject({
      ...reportAutoBase,
      state: z.literal('trial'),
      judged: count.meta({ description: '判了几条' }),
      wrong: count.meta({ description: '其中内容有误几条' }),
      missing: count.meta({ description: '还差几条判满' }),
      ready: z.literal(true).optional().meta({ description: '这一轮刚达标，可以开启了' }),
    }),
    z.strictObject({
      ...reportAutoBase,
      state: z.literal('on'),
      recent: autoCounts.meta({ description: '最近 30 天自动生效几条、内容有误几条' }),
    }),
  ])
  .meta({ description: '自动生效的知识修改：来自账本，知识库巡检失败时照写' })
export type ReportKnowledgeAuto = z.infer<typeof reportKnowledgeAuto>

// ---------- 登记 ----------

export const KNOWLEDGE_EVENT_PAYLOADS = {
  'kb.missed': kbMissedPayload,
  'suggestion.auto_approved': suggestionAutoApprovedPayload,
  'suggestion.judged': suggestionJudgedPayload,
  'suggestion.reverted': suggestionRevertedPayload,
  'suggestion.restored': suggestionRestoredPayload,
  'knowledge.auto_apply': knowledgeAutoApplyPayload,
} as const
export type KnowledgeEventType = keyof typeof KNOWLEDGE_EVENT_PAYLOADS
export const isKnowledgeEventType = (type: string): type is KnowledgeEventType =>
  Object.hasOwn(KNOWLEDGE_EVENT_PAYLOADS, type)

/** 作用域：开关管全部项目，其余属于建议或检索所在的项目。 */
export const KNOWLEDGE_EVENT_SCOPES = {
  'kb.missed': 'workspace',
  'suggestion.auto_approved': 'workspace',
  'suggestion.judged': 'workspace',
  'suggestion.reverted': 'workspace',
  'suggestion.restored': 'workspace',
  'knowledge.auto_apply': 'none',
} as const satisfies Record<KnowledgeEventType, 'workspace' | 'none'>
