import { taskId } from '../ledger/common.ts'
import { OUTCOME_TASKS_MAX, type OutcomeFixed } from '../ledger/outcome-events.ts'
import { type DataSource, probeCriteriaDigest, snapshotOf } from '../sources/schema.ts'
import { earliestJudgeOn, type Measure, measureDigest, observeWindow } from './measure.ts'
import { measureSourceProblem } from './source-check.ts'

/**
 * 能不能定下口径（add-decision-outcomes design D3）：纯函数。第 5 节在日报那一批里对每条已批准、带度量的决策调用，
 * 读文件、算计划次数都由调用方做好传进来。条件按 D3 表的顺序查，第一个不满足的就是原因。
 */

export type SourceRead =
  | { kind: 'ok'; source: DataSource }
  | { kind: 'missing' }
  | { kind: 'invalid' }

export const UNFIXABLE_REASONS = [
  'source_missing',
  'source_invalid',
  'source_other_workspace',
  'source_external',
  'no_interval',
  'field_unsupported',
  'samples_unreachable',
  'window_started',
  'too_many',
] as const
export type UnfixableReason = (typeof UNFIXABLE_REASONS)[number]

/** 在测（已定下、未判）的度量最多几项，全部项目合计。 */
export const PENDING_OUTCOMES_MAX = 20

/** 当前提交里一条已批准、头部合法、带度量的决策：生成定下快照所需的全部内容。 */
export interface DecisionWithMeasure {
  /** 决策的条目标识（`internal/...`）。 */
  id: string
  /** `ws/<项目>`。 */
  workspace: string
  title: string
  /** 读到它的 `brain` 提交号。 */
  commit: string
  measure: Measure
  judge_on: string
  /** 决策头部的 `sources` 原样（含 `task:<编号>`）。 */
  sources: readonly string[]
}

export interface FixContext {
  /** 这一批的实际日期（整批开始时取一次）。 */
  today: string
  /** 下一次算日报的日期：`window_started` 时推荐的最早判定日按它算。 */
  nextBatchDate: string
  /** 中枢时区名。 */
  timezone: string
  /** 此刻在测的项数（全部项目合计，含本批已定下的）。 */
  pendingTotal: number
  /** 这个决策已有在测的一份。 */
  decisionHasPending: boolean
  /** 这个决策有过到期判定（不含中途截断）的度量摘要。 */
  judgedDigests: ReadonlySet<string>
  /** 探测类：观察期逐天计划探测次数之和，第 5 节算好传入；推送类为 null。 */
  maxPlannedRuns: number | null
}

export type Fixability =
  | { kind: 'fix'; fixed: Omit<OutcomeFixed, 'record'> }
  /** 已有在测，或同一写法有过到期判定。 */
  | { kind: 'skip' }
  | { kind: 'unfixable'; reason: UnfixableReason; earliest_judge_on?: string; max_runs?: number }

const TASK_PREFIX = 'task:'

/** 决策 `sources` 里的任务引用：只取格式合法的任务编号，按出现顺序去重。 */
export function decisionTasks(sources: readonly string[]): { tasks: string[]; truncated: boolean } {
  const all = [
    ...new Set(
      sources
        .filter((s) => s.startsWith(TASK_PREFIX))
        .map((s) => s.slice(TASK_PREFIX.length))
        .filter((id) => taskId.safeParse(id).success),
    ),
  ]
  return { tasks: all.slice(0, OUTCOME_TASKS_MAX), truncated: all.length > OUTCOME_TASKS_MAX }
}

export function fixability(
  decision: DecisionWithMeasure,
  read: SourceRead,
  ctx: FixContext,
): Fixability {
  const { measure } = decision
  const digest = measureDigest(measure, decision.judge_on)
  if (ctx.decisionHasPending || ctx.judgedDigests.has(digest)) return { kind: 'skip' }

  const unfixable = (
    reason: UnfixableReason,
    extra: { earliest_judge_on?: string; max_runs?: number } = {},
  ): Fixability => ({ kind: 'unfixable', reason, ...extra })

  if (read.kind === 'missing') return unfixable('source_missing')
  if (read.kind === 'invalid') return unfixable('source_invalid')
  const source = read.source
  if (source.id !== measure.source) return unfixable('source_missing')
  const problem = measureSourceProblem(decision.workspace, source)
  if (problem !== null) return unfixable(problem)

  const probe = source.probe
  if (probe === undefined && source.expect_every_minutes === undefined) {
    return unfixable('no_interval')
  }
  if (
    probe !== undefined &&
    (measure.subject !== undefined ||
      (measure.threshold !== undefined && measure.threshold.field !== 'value'))
  ) {
    return unfixable('field_unsupported')
  }
  if (probe !== undefined) {
    // 算不出时按 0 次处理：宁可不定下，也不定下一份注定证据不足的。
    const maxRuns = ctx.maxPlannedRuns ?? 0
    if (maxRuns < measure.min_samples)
      return unfixable('samples_unreachable', { max_runs: maxRuns })
  }
  const window = observeWindow(decision.judge_on, measure.observe_days)
  if (!(window.first > ctx.today)) {
    return unfixable('window_started', {
      earliest_judge_on: earliestJudgeOn(ctx.nextBatchDate, measure.observe_days),
    })
  }
  if (ctx.pendingTotal >= PENDING_OUTCOMES_MAX) return unfixable('too_many')

  const { tasks, truncated } = decisionTasks(decision.sources)
  return {
    kind: 'fix',
    fixed: {
      workspace: decision.workspace,
      decision: decision.id,
      title: decision.title,
      commit: decision.commit,
      measure: structuredClone(measure),
      judge_on: decision.judge_on,
      digest,
      first_day: window.first,
      last_day: window.last,
      fixed_on: ctx.today,
      timezone: ctx.timezone,
      source: snapshotOf(source),
      collect:
        probe !== undefined
          ? { kind: 'probe', criteria: probeCriteriaDigest(probe) }
          : { kind: 'push', every_minutes: source.expect_every_minutes as number },
      tasks,
      ...(truncated ? { tasks_truncated: true as const } : {}),
    },
  }
}
