import { z } from 'zod'
import { COND_DIGEST_RE, SAMPLE_ROWS_IN_EVENT_MAX, SUBJECT_KEY_RE } from '../automation/checks.ts'
import { RULE_N_MAX, RULE_N_MIN, RULE_OPENS, ruleId } from '../automation/schema.ts'
import { reportProgress } from '../bot-progress/report.ts'
import { PATROL_KINDS, type PatrolKind } from '../kb/patrol.ts'
import { MISCONFIGURED_CODES } from '../principals/permits.ts'
import { principalId } from '../principals/types.ts'
import { provenanceSchema } from '../provenance/types.ts'
import { dateString, workspaceRef } from '../schema/common.ts'
import {
  EVIDENCE_INTERRUPTED,
  evidenceCode,
  evidenceOutcomeOf,
  LOCAL_REASON_CODES,
  libraryId,
  sampleRow,
} from '../sources/samples.ts'
import { probeCriteriaDigestSchema, sourceId } from '../sources/schema.ts'
import {
  suggestionApprovedPayload,
  suggestionCreatedPayload,
  suggestionId,
  suggestionRejectedPayload,
  suggestionSupersededPayload,
} from '../suggestions/schema.ts'
import { TASK_BASIS_KINDS } from './basis.ts'
import { taskId, timestamp } from './common.ts'
import { submissionId } from './delivery.ts'
import { FLOW_MISSED_DETAIL_MAX, flowPageName, flowPlanned } from './flow-events.ts'
import { autoApplyReady, dispatchedSignals, reportKnowledgeAuto } from './knowledge-events.ts'
import { reportOutcomes } from './outcome-events.ts'
import { REPORT_GAPS_MAX } from './report-limits.ts'

/**
 * 监测与分诊的新事件载荷（add-observations-and-triage D17）与已有事件的扩展字段（D12、D14、D22）。
 *
 * 1A 只定形状：这里的模式还没有并进 `eventPayloads`，账本不接受这些事件，也没有写入方。
 * 1B 把 `OBSERVATION_EVENT_PAYLOADS` 并进 `eventPayloads`、把各扩展字段并进对应的已有事件，
 * 再按 `OBSERVATION_EVENT_SCOPES` 与 `OBSERVATION_EVENT_WRITERS` 接写入收口。合法与反例夹具在
 * `core/test/fixtures/observation-events.ts`，1B 直接复用。
 */

// ---------- 共用片段 ----------

/** 状态键（D10）：（主人，规则标识，条件摘要，对象摘要）。 */
export const observationKey = z.strictObject({
  role: principalId,
  rule: ruleId,
  cond: z.string().regex(COND_DIGEST_RE),
  subject_key: z.string().regex(SUBJECT_KEY_RE),
})

/** 参与判定的采样：同一个库里最近至多 10 个行号，`total` 是实际参与的总数。 */
export const flipSamples = z
  .strictObject({
    lib: libraryId,
    rows: z.array(sampleRow).min(1).max(SAMPLE_ROWS_IN_EVENT_MAX),
    total: z.number().int().min(RULE_N_MIN).max(RULE_N_MAX),
  })
  .refine(
    (s) =>
      s.rows.length === Math.min(s.total, SAMPLE_ROWS_IN_EVENT_MAX) &&
      new Set(s.rows).size === s.rows.length,
    { message: '要列出最近至多 10 条参与判定的采样，行号不能重复' },
  )

/** 这次翻转的边界：（收到时间，库标识，行号）。下一次判定只看它之后收到的采样。 */
export const flipBound = z.strictObject({ received_at: timestamp, lib: libraryId, row: sampleRow })

/** 参与当日计数的本地日期：写入时定下，重放不重算。 */
export const countedDay = dateString.meta({ description: '参与当日计数的本地日期' })

const ruleN = z.number().int().min(RULE_N_MIN).max(RULE_N_MAX)
const count = z.number().int().min(0)

// ---------- 观察 ----------

const matchesBound = (p: {
  samples: z.infer<typeof flipSamples>
  bound: z.infer<typeof flipBound>
}) => p.samples.lib === p.bound.lib && p.samples.rows.at(-1) === p.bound.row
const boundError = { message: '翻转边界应指向最后一条参与判定的采样', path: ['bound'] }

export const observationCrossedPayload = z
  .strictObject({
    key: observationKey,
    source: sourceId,
    workspace: workspaceRef,
    outcome: z.enum(['opened', 'attached']).meta({
      description: 'opened 同批新建了任务；attached 加到同一分组里没结束的任务上',
    }),
    task: taskId,
    n: ruleN,
    samples: flipSamples,
    bound: flipBound,
    observed_at: timestamp,
    day: countedDay,
  })
  .refine(matchesBound, boundError)
  .refine((p) => p.samples.total === p.n, {
    message: '参与判定的采样总数应等于 n',
    path: ['samples', 'total'],
  })

export const observationRecoveredPayload = z
  .strictObject({
    key: observationKey,
    crossed_seq: z.number().int().min(1).meta({ description: '对应那次越线事件的序号' }),
    samples: flipSamples,
    bound: flipBound,
    observed_at: timestamp,
    day: countedDay,
    task: taskId
      .optional()
      .meta({ description: '同一分组里还没结束的任务；有它时同批后跟 task.observed' }),
  })
  .refine(matchesBound, boundError)

export const taskObservedPayload = z.strictObject({
  task: taskId,
  kind: z.enum(['crossed', 'recovered']),
  ref_seq: z.number().int().min(1).meta({ description: '同批的越线或恢复事件的序号' }),
})

// ---------- automation.fired（三种触发，各自限定字段与结果） ----------

const firedBase = { role: principalId, rule: ruleId, day: countedDay }
const detailCode = z.enum(MISCONFIGURED_CODES).meta({ description: '规则配错的固定原因码' })
const dataTarget = z.strictObject({ source: sourceId })
const deliveredTarget = z.strictObject({ task: taskId, submission_id: submissionId })
const scheduleTarget = z.strictObject({ workspace: workspaceRef })

const firedData = z.discriminatedUnion('outcome', [
  z.strictObject({
    ...firedBase,
    trigger: z.literal('data'),
    target: dataTarget,
    outcome: z.enum(['limit_reached', 'observation_limit']),
  }),
  z.strictObject({
    ...firedBase,
    trigger: z.literal('data'),
    target: dataTarget,
    outcome: z.literal('misconfigured'),
    detail_code: detailCode.optional(),
  }),
])

const firedDelivered = z.discriminatedUnion('outcome', [
  z.strictObject({
    ...firedBase,
    trigger: z.literal('delivered'),
    target: deliveredTarget,
    outcome: z.literal('opened'),
    task: taskId,
  }),
  z.strictObject({
    ...firedBase,
    trigger: z.literal('delivered'),
    target: deliveredTarget,
    outcome: z.literal('skipped_limit'),
  }),
  z.strictObject({
    ...firedBase,
    trigger: z.literal('delivered'),
    target: deliveredTarget,
    outcome: z.literal('misconfigured'),
    detail_code: detailCode.optional(),
  }),
])

const firedSchedule = z.discriminatedUnion('outcome', [
  z.strictObject({
    ...firedBase,
    trigger: z.literal('schedule'),
    target: scheduleTarget,
    planned_at: timestamp,
    outcome: z.literal('opened'),
    task: taskId,
  }),
  z.strictObject({
    ...firedBase,
    trigger: z.literal('schedule'),
    target: scheduleTarget,
    planned_at: timestamp,
    outcome: z.literal('limit_reached'),
  }),
  z.strictObject({
    ...firedBase,
    trigger: z.literal('schedule'),
    target: scheduleTarget,
    planned_at: timestamp,
    outcome: z.literal('misconfigured'),
    detail_code: detailCode.optional(),
  }),
])

export const automationFiredPayload = z.discriminatedUnion('trigger', [
  firedData,
  firedDelivered,
  firedSchedule,
])
export type AutomationFired = z.infer<typeof automationFiredPayload>

// ---------- 日报（D16） ----------

export const reportCounts = z.strictObject({ ok: count, fail: count, unknown: count })

/** 一段没有数据的区间（最多 5 段，不说原因）。 */
export const reportGap = z.strictObject({ from: timestamp, to: timestamp })
export { REPORT_GAPS_MAX }

const reportSourceBase = {
  id: sourceId,
  workspace: workspaceRef,
  gaps: z.array(reportGap).max(REPORT_GAPS_MAX),
  expected: count.optional().meta({ description: '应有次数；只在能证明的范围内写' }),
  unknown_reasons: z
    .array(z.strictObject({ code: z.enum(LOCAL_REASON_CODES), count: z.number().int().min(1) }))
    .max(LOCAL_REASON_CODES.length)
    .meta({ description: '没测成采样自带的本机原因' }),
  insufficient: z
    .boolean()
    .meta({ description: '资料不足：没有样本、库建于当天之后或晚补超过保留期' }),
}

export const reportSource = z.discriminatedUnion('kind', [
  z.strictObject({
    ...reportSourceBase,
    kind: z.literal('probe'),
    planned: reportCounts,
    manual: reportCounts,
  }),
  z.strictObject({ ...reportSourceBase, kind: z.literal('push'), pushed: reportCounts }),
])

const ruleCount = z.strictObject({
  role: principalId,
  rule: ruleId,
  count: z.number().int().min(1),
})

export const reportAutomation = z.strictObject({
  opened: z.array(
    z.strictObject({
      role: principalId,
      rule: ruleId,
      task: taskId,
      subject_key: observationKey.shape.subject_key
        .optional()
        .meta({ description: '数据规则建任务时的对象摘要，日报只展示前六位' }),
    }),
  ),
  observations: count.meta({ description: '加到已有任务上的观察条数' }),
  limit_reached: z.array(ruleCount),
  misconfigured: z.array(ruleCount),
  observation_limit: z.array(ruleCount),
})

/** 日报里自动完成的任务最多列几张（add-auto-accept D6）。 */
export const REPORT_AUTO_ACCEPTED_MAX = 10

export const reportTasks = z.strictObject({
  created: count,
  done: count,
  auto_accepted: z
    .strictObject({
      count: count.meta({ description: '昨天自动完成了几张（同一张只计一次，已算进完成数）' }),
      tasks: z
        .array(taskId)
        .max(REPORT_AUTO_ACCEPTED_MAX)
        .meta({ description: '其中最近的几张任务编号；标题在显示时按编号取，不写进日报' }),
      unanswered: z
        .array(z.strictObject({ task: taskId, seq: z.number().int().min(1) }))
        .max(REPORT_AUTO_ACCEPTED_MAX)
        .optional()
        .meta({
          description:
            '上面几张里 bot 提过问、没在 Raindown 等到回答就交了的：任务编号与最后一问的序号；问题在显示时现取',
        }),
    })
    .optional()
    .meta({ description: '自动完成的任务；旧日报没有这一项' }),
  failed: z.array(taskId).meta({ description: '昨天失败的任务（不含试单）' }),
})

export const reportWaiting = z.strictObject({
  verifying: count.meta({ description: '等验收（只在等中枢查的不算）' }),
  questions: count.meta({ description: '等回答' }),
  suggestions: count.meta({ description: '待批建议' }),
  unclaimed: count.meta({ description: '没人来领' }),
  runs: count.optional().meta({
    description: '在等使用者的工作流，一次运行算一件，里面的任务不再算进前面几项；没有时不写',
  }),
})

/** 原日报的其他各段，只留计数。 */
export const reportOther = z.strictObject({
  policy: count.optional().meta({ description: '策略自动放行的记录；只有旧日报才有' }),
  retries: count.optional().meta({ description: '重新派工的任务；只有旧日报才有' }),
  quiet_blocked: count,
  quiet_pickups: count,
  quiet_others: count.optional().meta({
    description: '其他来源只进日报、还开着的提醒；没有时不写。成效的提醒只给本人，不算在内',
  }),
  decide_items: count,
})

export const REPORT_ATTENTION_REASONS = [
  'gap',
  'consecutive_unknown',
  'limit_reached',
  'misconfigured',
  'observation_limit',
  'task_failed',
  'insufficient',
  'invalid_source',
  'digest_items',
  'knowledge_new',
  'bots_new',
  'auto_ready',
  'auto_stopped',
] as const

/**
 * 日报的知识一节（add-reviewed-knowledge D12）：对 `brain` 当前提交跑一遍巡检，只留计数与问题摘要
 * （`key`），不带标题、正文、出处与错误原文；外部调研只出现在 `research_expired` 计数里。
 */
export const REPORT_KNOWLEDGE_KEYS_MAX = 500
export const REPORT_KNOWLEDGE_NEW_MAX = 50
/** 新出现时要提醒的几类；`legacy`、`orphan`、`research_expired` 只计数。 */
export const KNOWLEDGE_ALERT_KINDS = [
  'invalid',
  'norm_too_long',
  'playbook_broken',
  'broken_link',
  'no_source',
  'stale',
] as const satisfies readonly PatrolKind[]

const patrolIssueKey = z
  .string()
  .regex(/^[0-9a-f]{12}$/, '应为 12 位小写十六进制')
  .meta({ description: '巡检问题的摘要（类、标识、目标的 sha256 前 12 位）' })

const reportPatrol = z.strictObject({
  counts: z
    .strictObject(
      // 升级前的日报没有 playbook_broken。
      Object.fromEntries(
        PATROL_KINDS.map((k) => [k, k === 'playbook_broken' ? count.optional() : count]),
      ) as Record<Exclude<PatrolKind, 'playbook_broken'>, typeof count> & {
        playbook_broken: z.ZodOptional<typeof count>
      },
    )
    .meta({ description: '每类问题的条数' }),
  keys: z
    .array(patrolIssueKey)
    .max(REPORT_KNOWLEDGE_KEYS_MAX)
    .meta({ description: '要提醒的几类按巡检的稳定顺序排的 key，最多 500 个' }),
  truncated: z.boolean().meta({ description: '要提醒的问题超过 500 个，keys 没列全' }),
  new: z.array(patrolIssueKey).max(REPORT_KNOWLEDGE_NEW_MAX).meta({
    description:
      '这次有、此前最近一份有知识统计的日报没有的 key（最多 50 个）；两份里任一份没列全时为空',
  }),
  auto: reportKnowledgeAuto.optional(),
})

/** 知识一节：巡检计数，可带自动生效的情况；巡检失败时只有后者（add-knowledge-evolution D9）。 */
export const reportKnowledge = z.union([
  reportPatrol,
  z.strictObject({ auto: reportKnowledgeAuto }),
])
/** 有巡检计数的知识一节。 */
export type ReportKnowledge = z.infer<typeof reportPatrol>

/** 这份日报的巡检计数；没有知识一节，或巡检失败、只有自动生效的情况时为 null。 */
export function reportPatrolOf(r: {
  knowledge?: z.infer<typeof reportKnowledge> | undefined
}): ReportKnowledge | null {
  return r.knowledge !== undefined && 'counts' in r.knowledge ? r.knowledge : null
}

/**
 * 日报的"bot 的存档"一节（add-bot-archive D7）：`keys` 是要留意的全部异常，用来和下一份比，
 * 不截断（少存一个，下一份就分不清它是新是旧）；`new` 是上一份读到了
 * 存档的日报里没有的，写明哪个 bot、哪个文件，不带文件内容。这次没读到时只记 `read: false`，下一份跳过它、
 * 和更早那份比。没有登记 bot 时没有这一节。
 */
export const REPORT_BOTS_NEW_MAX = 20

const botAlertKey = z
  .string()
  .regex(/^[0-9a-f]{12}$/, '应为 12 位小写十六进制')
  .meta({ description: '异常的摘要（sha256 前 12 位）' })

export const reportBotAlert = z.strictObject({
  key: botAlertKey,
  bot: z.string().min(1),
  name: z.string().min(1),
  kind: z.enum(['large_deletion', 'new_script', 'secret', 'stale', 'list_stale']),
  path: z.string().optional(),
  deleted_lines: count.optional(),
  deleted_files: count.optional(),
  list: z.string().optional(),
  last_success_at: timestamp.nullable().optional(),
})

const reportBotsRead = z.strictObject({
  read: z.literal(true),
  keys: z.array(botAlertKey).meta({ description: '要留意的全部异常的 key，新出现的在前' }),
  new: z.array(reportBotAlert).max(REPORT_BOTS_NEW_MAX).meta({
    description: '新出现的异常（最多 20 处）',
  }),
  new_total: count.meta({ description: '新出现的异常一共几处' }),
  new_bots: count.meta({ description: '新出现的异常涉及几个 bot' }),
})

export const reportBots = z.discriminatedUnion('read', [
  z.strictObject({ read: z.literal(false) }),
  reportBotsRead,
])

/** 自己开始的做法不正常的几种（add-playbook-flows F5、F6）：没开成、和预期不同、写了预期却没有结果。 */
export const REPORT_EVERY_STATES = ['missed', 'differs', 'no_result'] as const
export const REPORT_EVERY_ROWS_MAX = 50
export const REPORT_EVERY_TIMES_MAX = 5
const reportEvery = z.strictObject({
  rows: z
    .array(
      z.strictObject({
        state: z.enum(REPORT_EVERY_STATES),
        workspace: workspaceRef,
        page: flowPageName,
        why: z.string().min(1).max(FLOW_MISSED_DETAIL_MAX).meta({ description: '给人看的一句' }),
        count: count.min(1).meta({ description: '同一页同样的情况有几次' }),
        planned: z
          .array(flowPlanned)
          .min(1)
          .max(REPORT_EVERY_TIMES_MAX)
          .meta({ description: '最近几次的计划时刻，早的在前' }),
      }),
    )
    .min(1)
    .max(REPORT_EVERY_ROWS_MAX),
  more: count.meta({ description: '太多了、没列出来的有几次' }),
})
export type ReportEvery = z.infer<typeof reportEvery>

export const reportDailyPayload = z
  .strictObject({
    date: dateString,
    planned_at: timestamp,
    sources: z.array(reportSource),
    /** `config/sources/` 里算日报时读不出来的数据源（只有标识，不含文件内容）；读不出来不等于这一天没有监测。 */
    invalid_sources: z.array(sourceId),
    automation: reportAutomation,
    tasks: reportTasks,
    waiting: reportWaiting,
    other: reportOther,
    attention: z.boolean(),
    attention_reasons: z
      .array(z.enum(REPORT_ATTENTION_REASONS))
      .max(REPORT_ATTENTION_REASONS.length),
    insufficient: z.boolean(),
    knowledge: reportKnowledge.optional().meta({
      description: '知识一节；知识库读不到（没有目录、不是仓库、还没有提交）时没有巡检计数',
    }),
    bots: reportBots.optional().meta({ description: 'bot 的存档一节；没有登记 bot 时没有' }),
    progress: reportProgress
      .optional()
      .meta({ description: 'bot 平台上的进度一节；没有连续半小时以上没读成的时没有' }),
    platform_progress: z.literal(true).optional().meta({
      description:
        '登记了平台进度，或登记目录读不了：在等本人的事只数了 Raindown 里的；没有登记时没有',
    }),
    /** 成效一段（add-decision-outcomes D8）：写入收口核对它与同批 `outcome.judged` 一一对应。 */
    outcomes: reportOutcomes.optional(),
    every: reportEvery.optional().meta({
      description:
        '到点自己开始的做法里没开成的、和预期不同的、写了预期却没有结果的；都正常时没有，加上它之前写的也没有',
    }),
    basis_kinds: z.array(z.enum(TASK_BASIS_KINDS)).min(1).optional().meta({
      description:
        '统计时算进了哪几种来源的任务和提醒，决定这一份给谁看；都没有来源的、有工作流和对话之前写的没有',
    }),
  })
  .refine((r) => r.attention === r.attention_reasons.length > 0, {
    message: 'attention 为真当且仅当列出了提醒理由',
  })

/**
 * 写入收口（add-reviewed-knowledge D12）：新写入的日报，知识一节要前后一致。中枢账本只在写入时调用
 * （`hub/src/ledger/observation-checks.ts`），重放只验结构。返回问题说明，合法时为 null。
 */
export function reportDailyWriteProblem(draft: { type: string; payload: unknown }): string | null {
  if (draft.type !== 'report.daily') return null
  const r = draft.payload as z.infer<typeof reportDailyPayload>
  return knowledgeProblem(r) ?? autoProblem(r) ?? botsProblem(r)
}

/** 自动生效一段（add-knowledge-evolution D9）：刚达标、被停用时才以它们提醒；说达标时数字要够。 */
function autoProblem(r: z.infer<typeof reportDailyPayload>): string | null {
  const a = r.knowledge?.auto
  const ready = a?.state === 'trial' && a.ready === true
  if (r.attention_reasons.includes('auto_ready') !== ready) return '自动生效刚达标时才以它提醒'
  if (r.attention_reasons.includes('auto_stopped') !== (a?.stopped !== undefined)) {
    return '自动生效被停用时才以它提醒'
  }
  return ready && !autoApplyReady(a) ? '判满而且错的不多才算达标' : null
}

function botsProblem(r: z.infer<typeof reportDailyPayload>): string | null {
  const b = r.bots?.read ? r.bots : null
  if (r.attention_reasons.includes('bots_new') !== (b !== null && b.new.length > 0)) {
    return 'bot 的存档有新情况时才以它提醒'
  }
  if (b === null) return null
  if (new Set(b.keys).size !== b.keys.length) return 'bot 异常的 key 不能重复'
  if (b.new.some((a, i) => a.key !== b.keys[i])) return '新出现的 bot 异常要排在 keys 最前面'
  if (b.new.length !== Math.min(b.new_total, REPORT_BOTS_NEW_MAX) || b.new_total > b.keys.length) {
    return 'new_total 要与新出现的 bot 异常一致'
  }
  return null
}

function knowledgeProblem(r: z.infer<typeof reportDailyPayload>): string | null {
  const k = reportPatrolOf(r)
  const flagged = r.attention_reasons.includes('knowledge_new')
  if (k === null) return flagged ? '没有巡检计数时不能以"知识库有新问题"提醒' : null
  const alerts = KNOWLEDGE_ALERT_KINDS.reduce((n, kind) => n + (k.counts[kind] ?? 0), 0)
  const keys = new Set(k.keys)
  if (keys.size !== k.keys.length || new Set(k.new).size !== k.new.length) return 'key 不能重复'
  if (k.truncated !== alerts > REPORT_KNOWLEDGE_KEYS_MAX) return 'truncated 要与要提醒的问题数一致'
  if (k.keys.length !== Math.min(alerts, REPORT_KNOWLEDGE_KEYS_MAX)) {
    return 'keys 要列出要提醒的全部问题（最多 500 个）'
  }
  if (k.new.some((key) => !keys.has(key))) return '新出现的问题要在这一份的 keys 里'
  if (k.truncated && k.new.length > 0) return '没列全时不判断新增'
  if (flagged !== k.new.length > 0) return '有新出现的问题时才以"知识库有新问题"提醒'
  return null
}

// ---------- 审查自动结束与取证 ----------

export const taskAutoClosedPayload = z.discriminatedUnion('reason', [
  z.strictObject({
    task: taskId,
    reason: z.literal('review_submitted'),
    submission_id: submissionId,
  }),
  z.strictObject({
    task: taskId,
    reason: z.literal('superseded'),
    by_task: taskId,
    by_submission: submissionId,
  }),
])

/** 中枢取证检查器的登记名（D22）。本节不进 `CHECKERS`，约定加载器仍不接受它（第 3 节接）。 */
export const HUB_PROBE_CHECKER = 'hub_probe' as const

/** 建单时固定的数据源快照与判据摘要（D14、D22）：只由中枢计算，请求不能提供。 */
export const probeSnapshot = z.strictObject({
  id: sourceId,
  workspace: workspaceRef,
  origin: z.literal('internal'),
  criteria: probeCriteriaDigestSchema,
})
export type ProbeSnapshot = z.infer<typeof probeSnapshot>

const evidenceBase = { task: taskId, submission_id: submissionId }

/** 取证结论（D22）：通过、没通过、没测成；由结果码的分类推出（探测的 ok 即通过）。 */
export const EVIDENCE_OUTCOMES = ['pass', 'fail', 'unknown'] as const
export type EvidenceOutcome = (typeof EVIDENCE_OUTCOMES)[number]
export function evidenceResultOf(code: string): EvidenceOutcome | null {
  const outcome = evidenceOutcomeOf(code)
  return outcome === 'ok' ? 'pass' : outcome
}

export const taskEvidenceCheckedPayload = z
  .discriminatedUnion('phase', [
    z.strictObject({
      ...evidenceBase,
      attempt: z
        .number()
        .int()
        .min(2)
        .meta({ description: '第 1 次的开始由 task.checked 的 pending 代表' }),
      phase: z.literal('started'),
      trigger: z.literal('manual'),
      source: probeSnapshot,
    }),
    z.strictObject({
      ...evidenceBase,
      attempt: z.number().int().min(1),
      phase: z.literal('finished'),
      outcome: z.enum(EVIDENCE_OUTCOMES),
      code: evidenceCode,
      http_status: z.number().int().min(100).max(599).optional(),
      duration_ms: z.number().int().min(0).optional(),
    }),
  ])
  .superRefine((p, ctx) => {
    if (p.phase === 'finished' && evidenceResultOf(p.code) !== p.outcome) {
      ctx.addIssue({ code: 'custom', path: ['outcome'], message: '取证结果与结果码的分类不一致' })
    }
  })

/** 停机时作废在途尝试用的结果码（投影规则，不写事件）。 */
export { EVIDENCE_INTERRUPTED }

// ---------- 已有事件的扩展字段（1B 并进 eventPayloads） ----------

/** `task.created.automation`（D14）。 */
export const automationMark = z.strictObject({
  role: principalId,
  rule: ruleId,
  open: z.enum(RULE_OPENS),
  group: z.string().min(1).max(300),
  cond: z.string().regex(COND_DIGEST_RE),
  signals: dispatchedSignals.optional(),
})

export const reviewOf = z.strictObject({ task: taskId, submission_id: submissionId })

export const suggestionMark = z.strictObject({
  id: suggestionId,
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
})

/** `task.created` 新增的字段（D14）：都可省；写入者约束由 1B 在写入收口检查。 */
export const TASK_CREATED_EXTENSION = {
  readonly: z.literal(true).optional().meta({ description: '只读任务：只能诊断和交结果单' }),
  automation: automationMark.optional(),
  review_of: reviewOf.optional(),
  provenance: provenanceSchema.optional(),
  suggestion: suggestionMark.optional(),
  probe_snapshot: probeSnapshot.optional(),
} as const

/** `task.submitted`、`task.blocked`、`task.failed`、`inbox.item_created` 新增的可选来源标记（D12、D17）。 */
export const PROVENANCE_EXTENSION = { provenance: provenanceSchema.optional() } as const

/** 签收时对没通过的取证的确认（D22）：只接受 pending、fail、unknown。 */
export const evidenceAck = z.strictObject({
  attempt: z.number().int().min(1),
  outcome: z.enum(['pending', 'fail', 'unknown']),
})
export type EvidenceAck = z.infer<typeof evidenceAck>

export const TASK_ACCEPTED_EXTENSION = { evidence_ack: evidenceAck.optional() } as const

/** `task.checked.results` 里中枢取证的在途项：只有 hub_probe 可以而且必须是 pending。 */
export const hubProbePendingResult = z.strictObject({
  index: z.number().int().min(0),
  checker: z.literal(HUB_PROBE_CHECKER),
  phase: z.literal('review'),
  outcome: z.literal('pending'),
})

/** 约定里中枢取证检查的写法（D22）：不能写地址，每份约定最多一项。 */
export const hubProbeCheckSpec = z.strictObject({
  checker: z.literal(HUB_PROBE_CHECKER),
  params: z.strictObject({ source: sourceId }),
})

// ---------- 登记 ----------

export const OBSERVATION_EVENT_PAYLOADS = {
  'observation.crossed': observationCrossedPayload,
  'observation.recovered': observationRecoveredPayload,
  'task.observed': taskObservedPayload,
  'automation.fired': automationFiredPayload,
  'suggestion.created': suggestionCreatedPayload,
  'suggestion.approved': suggestionApprovedPayload,
  'suggestion.rejected': suggestionRejectedPayload,
  'suggestion.superseded': suggestionSupersededPayload,
  'report.daily': reportDailyPayload,
  'task.auto_closed': taskAutoClosedPayload,
  'task.evidence_checked': taskEvidenceCheckedPayload,
} as const
export type ObservationEventType = keyof typeof OBSERVATION_EVENT_PAYLOADS
export const OBSERVATION_EVENT_TYPES = Object.keys(
  OBSERVATION_EVENT_PAYLOADS,
) as ObservationEventType[]

/** 作用域按事件类型固定（D17）：三个 task.* 用 task，日报全局，其余用 workspace。 */
export const OBSERVATION_EVENT_SCOPES = {
  'observation.crossed': 'workspace',
  'observation.recovered': 'workspace',
  'task.observed': 'task',
  'automation.fired': 'workspace',
  'suggestion.created': 'workspace',
  'suggestion.approved': 'workspace',
  'suggestion.rejected': 'workspace',
  'suggestion.superseded': 'workspace',
  'report.daily': 'none',
  'task.auto_closed': 'task',
  'task.evidence_checked': 'task',
} as const satisfies Record<ObservationEventType, 'task' | 'workspace' | 'none'>

/** 谁能写（D13、D17）：hub 中枢；user 本人；role 提建议的角色本身。 */
export const OBSERVATION_EVENT_WRITERS = {
  'observation.crossed': 'hub',
  'observation.recovered': 'hub',
  'task.observed': 'hub',
  'automation.fired': 'hub',
  'suggestion.created': 'role',
  'suggestion.approved': 'user',
  'suggestion.rejected': 'user',
  'suggestion.superseded': 'role',
  'report.daily': 'hub',
  'task.auto_closed': 'hub',
  'task.evidence_checked': 'hub',
} as const satisfies Record<ObservationEventType, 'hub' | 'user' | 'role'>

/** 参与当日计数、必须带 `day` 的事件。 */
export const DAY_COUNTED_EVENTS = [
  'observation.crossed',
  'observation.recovered',
  'automation.fired',
] as const satisfies readonly ObservationEventType[]

// ---------- 取证状态与签收确认（D22，1B）：网页、接口、命令行与账本共用 ----------

/** 一次取证尝试的事实（按任务历史算，不看投影）。 */
export interface EvidenceAttemptFact {
  submission_id: string
  attempt: number
  /** 开始的序号：第 1 次是带 pending 的 task.checked，之后是 phase: started。 */
  started_seq: number
  /** 完成的结果；没完成时为 null。 */
  finished: { outcome: EvidenceOutcome; code: string } | null
  /** 开始之后、完成之前有过 hub.started：按没测成（interrupted）作废，之后不接受它的完成。 */
  voided: boolean
}

/** 一份结果单当前的取证状态：编号最大的那次尝试；在途为 pending，作废为 unknown。 */
export interface EvidenceStatus {
  attempt: number
  outcome: 'pending' | EvidenceOutcome
  code: string | null
}

/** 某份结果单的取证状态；没有任何尝试时为 null。 */
export function evidenceStatusOf(
  attempts: readonly EvidenceAttemptFact[],
  submissionId: string,
): EvidenceStatus | null {
  let latest: EvidenceAttemptFact | null = null
  for (const a of attempts) {
    if (a.submission_id !== submissionId) continue
    if (latest === null || a.attempt > latest.attempt) latest = a
  }
  if (latest === null) return null
  if (latest.finished) {
    return { attempt: latest.attempt, outcome: latest.finished.outcome, code: latest.finished.code }
  }
  return latest.voided
    ? { attempt: latest.attempt, outcome: 'unknown', code: EVIDENCE_INTERRUPTED }
    : { attempt: latest.attempt, outcome: 'pending', code: null }
}

/**
 * 签收时的取证确认（D22）：签收接口与账本用同一个判断。返回问题种类，没问题时为 null：
 * - `not_allowed`：没有中枢取证，或取证已通过，却带了确认（接口返回 400）；
 * - `required`：取证没通过（在途、没通过、没测成）却没带确认（接口返回 409 `evidence_not_passed`）；
 * - `changed`：带的编号或状态与当前不一致（409 `evidence_not_passed`，"请刷新后再确认"）。
 */
export type EvidenceAckProblem = 'not_allowed' | 'required' | 'changed'
export function evidenceAckProblem(input: {
  hub_probe: boolean
  status: EvidenceStatus | null
  ack: EvidenceAck | undefined
}): EvidenceAckProblem | null {
  const { hub_probe, status, ack } = input
  if (!hub_probe) return ack === undefined ? null : 'not_allowed'
  if (status?.outcome === 'pass') return ack === undefined ? null : 'not_allowed'
  if (ack === undefined) return 'required'
  return status !== null && ack.attempt === status.attempt && ack.outcome === status.outcome
    ? null
    : 'changed'
}
