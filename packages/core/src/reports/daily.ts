import { createHash } from 'node:crypto'
import type { z } from 'zod'
import { subjectLabel, WHOLE_SOURCE_KEY } from '../automation/checks.ts'
import type { BotAlert } from '../bot-archive/types.ts'
import {
  buildReportProgress,
  REPORT_PLATFORM_WAITING,
  REPORT_PROGRESS_HEADING,
  reportProgressLines,
} from '../bot-progress/report.ts'
import type { ProgressAlert } from '../bot-progress/view.ts'
import { PATROL_KINDS, type PatrolIssue, type PatrolKind } from '../kb/patrol.ts'
import {
  AUTO_APPLY_TRIAL_SAMPLES,
  autoApplyReady,
  type ReportKnowledgeAuto,
} from '../ledger/knowledge-events.ts'
import type {
  AutomationFired,
  observationCrossedPayload,
  observationRecoveredPayload,
  REPORT_ATTENTION_REASONS,
  ReportEvery,
  reportBotAlert,
  reportBots,
  reportCounts,
  reportDailyPayload,
  reportOther,
  reportSource,
  reportTasks,
  reportWaiting,
} from '../ledger/observation-events.ts'
import {
  KNOWLEDGE_ALERT_KINDS,
  REPORT_BOTS_NEW_MAX,
  REPORT_EVERY_ROWS_MAX,
  REPORT_EVERY_STATES,
  REPORT_EVERY_TIMES_MAX,
  REPORT_GAPS_MAX,
  REPORT_KNOWLEDGE_KEYS_MAX,
  REPORT_KNOWLEDGE_NEW_MAX,
  type ReportKnowledge,
  reportPatrolOf,
} from '../ledger/observation-events.ts'
import type { reportKnowledgeChange, reportTaskQuestion } from '../ledger/observation-protocol.ts'
import type { ReportOutcomeRow } from '../ledger/outcome-events.ts'
import { CUT_REASON_WORDS, spanWords, VERDICT_LABEL } from '../outcomes/words.ts'
import { LOCAL_REASON_CODES, LOCAL_REASON_TEXT, type LocalReasonCode } from '../sources/samples.ts'
import { INTERRUPT_FACTOR } from '../sources/status.ts'
import { autoRecentText, autoTrialText } from '../write/auto-apply.ts'

/**
 * 日报（add-observations-and-triage D16）：由程序算出的一天，不调用模型。
 *
 * 本文件只有纯函数：`buildDailyReport` 把中枢读好的材料（每个数据源这一天的采样、前一天最后一条与
 * 之后第一条、自动化事件、任务与收件箱的计数）算成 `report.daily` 的载荷；`renderDailyReport` 把载荷写成
 * 给人看的文字（收件箱条目正文、`raindown report show`）。日期、零点都由调用方按中枢本地时间算好传进来，
 * 这里不碰时区，夏令时长短日由 `day_start`、`day_end` 自然体现。
 *
 * 不写证明不了的数字：
 * - 应有次数只在那天所有计划采样记录的间隔相同、且有前一天最后一条采样时写，次数取调度器在这一天
 *   真正会触发的计划时刻数（调用方用同一个定时库算），实有计划次数比它还多时也不写；
 * - 空档只陈述"几点到几点没有数据"，不说原因；只有没测成的采样自带的本机原因才写出来；
 * - 没有采样、采样文件建于这天零点之后、晚补时这天的采样已可能过了保留期：资料不足。
 */

export type DailyReport = z.infer<typeof reportDailyPayload>
export type DailyReportSource = z.infer<typeof reportSource>
export type ReportCounts = z.infer<typeof reportCounts>
export type ReportBots = z.infer<typeof reportBots>
export type ReportBotsRead = Extract<ReportBots, { read: true }>
export type ReportBotAlert = z.infer<typeof reportBotAlert>
export type ReportAttentionReason = (typeof REPORT_ATTENTION_REASONS)[number]

/** 日报的收件箱条目编号（新前缀，不与旧每日摘要的 `dig.<生成日>` 重号）。 */
export const reportItemId = (date: string) => `rpt.${date}`

/** 算日报用的一条采样（时间都是毫秒）。 */
export interface ReportSample {
  row: number
  received_at: number
  /** 探测按结果码分类；推送的采样可以没写状态（null，按没有失败计）。 */
  status: 'ok' | 'fail' | 'unknown' | null
  /** 探测结果码；推送的采样没有。 */
  code: string | null
  /** 计划探测写的采样；本人"再探一次"与其他写入者都不是。 */
  planned: boolean
  /** 探测写进采样的间隔（分钟），手动探测也有；推送为 null。 */
  every_minutes: number | null
}

export interface ReportSourceInput {
  id: string
  workspace: string
  kind: 'probe' | 'push'
  /** 判断空档用的预期间隔（毫秒）：探测取间隔，推送取 `expect_every_minutes`，都没有为 null（不算空档）。 */
  interval_ms: number | null
  /** 保留天数换成毫秒：晚补超过它就是资料不足。 */
  retention_ms: number
  /** 统计时段内的采样（按收到时间、行号升序）。 */
  samples: readonly ReportSample[]
  /** 统计日零点之前最后一条采样（还在有效期内的）。 */
  previous: ReportSample | null
  /** 统计时段结束（含）之后第一条采样。 */
  next: ReportSample | null
  /** 跨零点的一串没测成要看两端真正测到的采样，空档仍用紧邻采样。 */
  previous_measured?: ReportSample | null
  next_measured?: ReportSample | null
}

/** 参与日报的自动化事件（调用方已按事件里的 `day` 选出这一天的）。 */
export type ReportAutomationEvent =
  | { type: 'automation.fired'; payload: AutomationFired }
  | { type: 'observation.crossed'; payload: z.infer<typeof observationCrossedPayload> }
  | { type: 'observation.recovered'; payload: z.infer<typeof observationRecoveredPayload> }

export interface DailyReportInput {
  date: string
  /** 计划触发时刻（ISO）；`--today` 现算时是此刻。 */
  planned_at: string
  /** 前一天、统计日、次日的本地零点（毫秒）。 */
  previous_day_start: number
  day_start: number
  day_end: number
  /** 算的时刻（毫秒）：统计到 `min(day_end, now)` 为止，晚补是否超过保留期也按它算。 */
  now: number
  /** 当前采样文件的建库时刻（毫秒）；采样文件没打开为 null（资料不足）。 */
  library_created_at: number | null
  /** 某个间隔的计划探测在这一天（到统计结束为止）会触发几次；算不出为 null。 */
  expected_runs: (everyMinutes: number) => number | null
  /**
   * 某个间隔的计划探测在 [from, to) 里会触发几次。探测类的空档还要求这段里计划触发不少于 3 次：
   * 夏令时结束那晚定时库跳过重复的一小时，相邻两次探测隔 65 分钟却没有漏掉计划，不算空档。
   */
  runs_between: (everyMinutes: number, from: number, to: number) => number
  sources: readonly ReportSourceInput[]
  /** `config/sources/` 里读不出来的数据源标识（算日报时的文件状态）。 */
  invalid_sources: readonly string[]
  source_directory_unavailable?: boolean
  /** 账本里已经有过日报：装好后的第一份日报单凭资料不足不算要看一眼。 */
  earlier_reports: boolean
  automation: readonly ReportAutomationEvent[]
  tasks: z.infer<typeof reportTasks>
  /** 算进来的任务和提醒有哪几种来源；没有就不记这一项。 */
  basis_kinds?: DailyReport['basis_kinds']
  waiting: z.infer<typeof reportWaiting>
  other: z.infer<typeof reportOther>
  /** 上一份日报之后新出现、还开着的只进日报的条目数（日报自己的和成效的不算）。 */
  digest_items: number
  /**
   * 知识一节的材料（add-reviewed-knowledge D12）：`brain` 当前提交的巡检结果，和这一天之前最近一份有知识统计的日报的
   * 知识一节（从来没有这一节为 null）。知识库读不到时不给，日报就没有知识一节。
   */
  knowledge?: { issues: readonly PatrolIssue[]; previous: ReportKnowledge | null }
  /** 自动生效的情况（add-knowledge-evolution D9）：来自账本，知识库读不到时照写；从没用到过时不给。 */
  knowledge_auto?: ReportKnowledgeAuto
  /**
   * bot 的存档一节的材料（add-bot-archive D7）：要留意的异常（读不出为 null），和这一天之前最近一份
   * 读到了存档的日报的这一节（从来没有为 null）。没有登记 bot 时不给，日报与以前逐字节相同。
   */
  bots?: { alerts: readonly BotAlert[] | null; previous: ReportBotsRead | null }
  /**
   * 平台进度连续半小时以上没读成的（add-platform-progress D3），和此前最近一份有这一节的日报里的 key。
   * 不增加要看一眼的理由。
   */
  progress?: { alerts: readonly ProgressAlert[]; previous: readonly string[] }
  /** 自己开始的做法里不正常的几次（add-playbook-flows F5、F6）：来自账本。收件箱各有一条，不增加要看一眼的理由。 */
  every?: readonly ReportEveryEntry[]
  /** 登记了平台进度，或登记目录读不了（`hasProgressSources`）：结论限定为 Raindown 里的。 */
  platform_progress?: boolean
  /**
   * 成效一段（add-decision-outcomes D8）：算这份日报的那一批里判出的每份成效一行（达标、截断也列）。
   * 没有判定时不给或给空，载荷里就没有这个键（与以前的日报逐字节相同）。不增加要看一眼的理由。
   */
  outcomes?: readonly ReportOutcomeRow[]
}

const zero = (): ReportCounts => ({ ok: 0, fail: 0, unknown: 0 })

function tally(c: ReportCounts, s: ReportSample) {
  if (s.status === 'fail') c.fail++
  else if (s.status === 'unknown') c.unknown++
  else c.ok++
}

const isLocalReason = (code: string | null): code is LocalReasonCode =>
  code !== null && (LOCAL_REASON_CODES as readonly string[]).includes(code)

interface SourceFacts {
  report: DailyReportSource
  /** 有连续没测成超过 2.5 倍间隔的一段。 */
  consecutiveUnknown: boolean
}

// 同一标识可以改采集方式。保留完整时间线判空档，跨方式的两点不能证明中间漏测。
const modeOf = (s: ReportSample) => (s.code === null ? 'push' : 'probe')

function sourceFacts(src: ReportSourceInput, input: DailyReportInput): SourceFacts[] {
  const end = Math.min(input.day_end, input.now)
  const day = src.samples.filter((s) => s.received_at >= input.day_start && s.received_at < end)
  const kinds = new Set(day.map(modeOf))
  if (!kinds.size) kinds.add(src.kind)
  return [...kinds].map((kind) => factsForKind(src, input, day, end, kind, kinds.size > 1))
}

function factsForKind(
  src: ReportSourceInput,
  input: DailyReportInput,
  day: ReportSample[],
  end: number,
  kind: ReportSourceInput['kind'],
  mixed: boolean,
): SourceFacts {
  const planned = zero()
  const manual = zero()
  const reasons = new Map<LocalReasonCode, number>()
  for (const s of day) {
    if (modeOf(s) !== kind) continue
    tally(s.planned ? planned : manual, s)
    if (s.status === 'unknown' && isLocalReason(s.code)) {
      reasons.set(s.code, (reasons.get(s.code) ?? 0) + 1)
    }
  }

  // 资料不足：没有样本；采样文件建于这天零点之后（换库当天又收到数据也算）；晚补时这天开头的采样已可能过期。
  const insufficient =
    day.length === 0 ||
    input.library_created_at === null ||
    input.library_created_at > input.day_start ||
    input.now >= input.day_start + src.retention_ms

  // 空档：相邻采样（含前一天最后一条，到之后第一条或此刻为止）超过 2.5 倍间隔；显示时按这一天裁剪。
  const gaps: { from: number; to: number }[] = []
  let consecutiveUnknown = false
  {
    // 用采样当时的间隔，不把今天的计划套到昨天。跨变更的两端取较长间隔，避免凭空报中断。
    const fallback = src.kind === kind && src.interval_ms !== null ? src.interval_ms / 60_000 : null
    const exceeds = (a: ReportSample, after: ReportSample | null) => {
      if (modeOf(a) !== kind || (after ? modeOf(after) : src.kind) !== kind) return false
      const b = after?.received_at ?? input.now
      const every =
        kind === 'probe'
          ? Math.max(
              a.every_minutes ?? after?.every_minutes ?? fallback ?? 0,
              after?.every_minutes ?? 0,
            )
          : fallback
      return (
        every !== null &&
        every > 0 &&
        b - a.received_at > INTERRUPT_FACTOR * every * 60_000 &&
        (kind !== 'probe' || input.runs_between(every, a.received_at, b) > INTERRUPT_FACTOR)
      )
    }
    const points = [...(src.previous ? [src.previous] : []), ...day]
    for (const [i, a] of points.entries()) {
      const after = points[i + 1] ?? src.next
      if (!exceeds(a, after)) continue
      const from = Math.max(a.received_at, input.day_start)
      const to = Math.min(after?.received_at ?? input.now, end)
      if (to > from) gaps.push({ from, to })
    }
    // 连续没测成：一串没测成的采样，从它之前最后一次真正测到到之后第一次测到（或此刻）超过 2.5 倍。
    const real = (s: ReportSample | null) => s !== null && s.status !== 'unknown'
    for (let i = 0; i < day.length; i++) {
      if (day[i]?.status !== 'unknown' || modeOf(day[i] as ReportSample) !== kind) continue
      let j = i
      while (
        j + 1 < day.length &&
        day[j + 1]?.status === 'unknown' &&
        modeOf(day[j + 1] as ReportSample) === kind
      )
        j++
      const before = i > 0 ? day[i - 1] : real(src.previous) ? src.previous : src.previous_measured
      const start = before ?? (day[i] as ReportSample)
      const after = day[j + 1] ?? src.next
      // 单次没测成两旁若有缺采样，空档已单列，不能再当作连续多次没测成。
      const repeated =
        j > i ||
        (i === 0 && src.previous?.status === 'unknown' && modeOf(src.previous) === kind) ||
        (after?.status === 'unknown' && modeOf(after) === kind)
      if (
        repeated &&
        exceeds(start, after?.status === 'unknown' ? (src.next_measured ?? null) : after)
      )
        consecutiveUnknown = true
      i = j
    }
  }
  // 最多 5 段：留最长的 5 段，按时间排。
  const shown = gaps
    .slice()
    .sort((x, y) => y.to - y.from - (x.to - x.from) || x.from - y.from)
    .slice(0, REPORT_GAPS_MAX)
    .sort((x, y) => x.from - y.from)
    .map((g) => ({ from: new Date(g.from).toISOString(), to: new Date(g.to).toISOString() }))

  // 应有次数：只在能证明时写。
  let expected: number | undefined
  if (
    kind === 'probe' &&
    !mixed &&
    src.previous !== null &&
    modeOf(src.previous) === kind &&
    src.previous.received_at >= input.previous_day_start &&
    !insufficient
  ) {
    const intervals = new Set(day.filter((s) => s.planned).map((s) => s.every_minutes))
    const only = [...intervals][0]
    if (intervals.size === 1 && typeof only === 'number') {
      const runs = input.expected_runs(only)
      const actual = planned.ok + planned.fail + planned.unknown
      if (runs !== null && runs >= actual) expected = runs
    }
  }

  const base = {
    id: src.id,
    workspace: src.workspace,
    gaps: shown,
    ...(expected === undefined ? {} : { expected }),
    unknown_reasons: [...reasons].map(([code, count]) => ({ code, count })),
    insufficient,
  }
  const report: DailyReportSource =
    kind === 'probe'
      ? { ...base, kind: 'probe', planned, manual }
      : { ...base, kind: 'push', pushed: manual }
  return { report, consecutiveUnknown }
}

type RuleCount = { role: string; rule: string; count: number }

function countByRule(list: { role: string; rule: string }[]): RuleCount[] {
  const out = new Map<string, RuleCount>()
  for (const { role, rule } of list) {
    const k = `${role}\u0000${rule}`
    const hit = out.get(k)
    if (hit) hit.count++
    else out.set(k, { role, rule, count: 1 })
  }
  return [...out.values()].sort(
    (a, b) => a.role.localeCompare(b.role) || a.rule.localeCompare(b.rule),
  )
}

function automationOf(events: readonly ReportAutomationEvent[]): DailyReport['automation'] {
  const opened: DailyReport['automation']['opened'] = []
  let observations = 0
  const limit: { role: string; rule: string }[] = []
  const misconfigured: { role: string; rule: string }[] = []
  const observationLimit: { role: string; rule: string }[] = []
  for (const e of events) {
    if (e.type === 'observation.crossed') {
      const { key } = e.payload
      if (e.payload.outcome === 'opened') {
        opened.push({
          role: key.role,
          rule: key.rule,
          task: e.payload.task,
          subject_key: key.subject_key,
        })
      } else observations++
      continue
    }
    if (e.type === 'observation.recovered') {
      if (e.payload.task !== undefined) observations++
      continue
    }
    const p = e.payload
    const who = { role: p.role, rule: p.rule }
    switch (p.outcome) {
      case 'opened':
        opened.push({ ...who, task: p.task })
        break
      // 交付后审查到了上限（skipped_limit）与数据、定时的到上限一起算"到上限"。
      case 'limit_reached':
      case 'skipped_limit':
        limit.push(who)
        break
      case 'misconfigured':
        misconfigured.push(who)
        break
      case 'observation_limit':
        observationLimit.push(who)
        break
    }
  }
  return {
    opened,
    observations,
    limit_reached: countByRule(limit),
    misconfigured: countByRule(misconfigured),
    observation_limit: countByRule(observationLimit),
  }
}

const ALERT = new Set<PatrolKind>(KNOWLEDGE_ALERT_KINDS)

/**
 * 知识一节（D12）：计数每一类都算；`keys` 只列要提醒的几类，按巡检的稳定顺序，最多 500 个；`new` 是这次有、
 * 上一份没有的 key（最多 50 个）。两份里任何一份没列全时不判断新增；从来没有这一节时全部算已知。
 * 同一问题修好后又出现，上一份里没有它，算新出现。
 */
export function buildReportKnowledge(
  issues: readonly PatrolIssue[],
  previous: ReportKnowledge | null,
): ReportKnowledge {
  const counts = Object.fromEntries(PATROL_KINDS.map((k) => [k, 0])) as Record<PatrolKind, number>
  for (const i of issues) counts[i.kind]++
  const alerts = issues.filter((i) => ALERT.has(i.kind)).map((i) => i.key)
  const truncated = alerts.length > REPORT_KNOWLEDGE_KEYS_MAX
  const keys = alerts.slice(0, REPORT_KNOWLEDGE_KEYS_MAX)
  let fresh: string[] = []
  if (previous !== null && !previous.truncated && !truncated) {
    const known = new Set(previous.keys)
    fresh = keys.filter((k) => !known.has(k)).slice(0, REPORT_KNOWLEDGE_NEW_MAX)
  }
  return { counts, keys, truncated, new: fresh }
}

/** 文件名来自 bot 的文件夹：看不见的控制与排版字符写成码点，不能在日报里另起一行或改变显示顺序。 */
const oneLine = (text: string) =>
  text.replace(
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
    (ch) => `\\u{${(ch.codePointAt(0) ?? 0).toString(16)}}`,
  )

/**
 * bot 的存档一节（add-bot-archive D7）：上一份里没有的算新出现；从来没有这一节时全部算新出现（登记当天就有的
 * 疑似密钥也要提一次）。恢复后又出现的，上一份里没有它，算新出现。
 */
export function buildReportBots(
  alerts: readonly BotAlert[],
  previous: ReportBotsRead | null,
): ReportBotsRead {
  const current = new Map<string, BotAlert>()
  for (const a of alerts) {
    const key = createHash('sha256').update(a.key).digest('hex').slice(0, 12)
    if (!current.has(key)) current.set(key, a)
  }
  const known = new Set(previous?.keys)
  const fresh = [...current].filter(([key]) => !known.has(key))
  const isFresh = new Set(fresh.map(([key]) => key))
  const rest = [...current.keys()].filter((key) => !isFresh.has(key))
  return {
    read: true,
    keys: [...isFresh, ...rest],
    new: fresh.slice(0, REPORT_BOTS_NEW_MAX).map(([key, a]) => ({
      key,
      bot: a.bot,
      name: oneLine(a.name),
      kind: a.kind,
      ...(a.path === undefined ? {} : { path: oneLine(a.path) }),
      ...(a.deleted_lines === undefined ? {} : { deleted_lines: a.deleted_lines }),
      ...(a.deleted_files === undefined ? {} : { deleted_files: a.deleted_files }),
      ...(a.list === undefined ? {} : { list: oneLine(a.list) }),
      ...(a.last_success_at === undefined ? {} : { last_success_at: a.last_success_at }),
    })),
    new_total: fresh.length,
    new_bots: new Set(fresh.map(([, a]) => a.bot)).size,
  }
}

type ReportEveryRow = ReportEvery['rows'][number]
/** 一个计划时刻出的一件事。 */
export type ReportEveryEntry = Omit<ReportEveryRow, 'count' | 'planned'> & { planned: string }

/** 同一页同样的情况合成一行，只留最近几个时刻；没有为 undefined。 */
export function buildReportEvery(entries: readonly ReportEveryEntry[]): ReportEvery | undefined {
  const rows = new Map<string, ReportEveryRow>()
  for (const { planned, ...e } of entries.toSorted((a, b) => a.planned.localeCompare(b.planned))) {
    const key = JSON.stringify([e.state, e.workspace, e.page, e.why])
    const row = rows.get(key) ?? { ...e, count: 0, planned: [] }
    row.count++
    row.planned = [...row.planned, planned].slice(-REPORT_EVERY_TIMES_MAX)
    rows.set(key, row)
  }
  if (rows.size === 0) return undefined
  const all = [...rows.values()]
  const sorted = REPORT_EVERY_STATES.flatMap((state) => all.filter((r) => r.state === state))
  return {
    rows: sorted.slice(0, REPORT_EVERY_ROWS_MAX),
    more: sorted.slice(REPORT_EVERY_ROWS_MAX).reduce((n, r) => n + r.count, 0),
  }
}

/** 算一份日报（纯函数，D16）。 */
export function buildDailyReport(input: DailyReportInput): DailyReport {
  const facts = input.sources.flatMap((s) => sourceFacts(s, input))
  const sources = facts.map((f) => f.report)
  const automation = automationOf(input.automation)
  const insufficient =
    input.source_directory_unavailable === true || sources.some((s) => s.insufficient)
  const reasons: ReportAttentionReason[] = []
  if (sources.some((s) => s.gaps.length > 0)) reasons.push('gap')
  if (facts.some((f) => f.consecutiveUnknown)) reasons.push('consecutive_unknown')
  if (automation.limit_reached.length > 0) reasons.push('limit_reached')
  if (automation.misconfigured.length > 0) reasons.push('misconfigured')
  if (automation.observation_limit.length > 0) reasons.push('observation_limit')
  if (input.tasks.failed.length > 0) reasons.push('task_failed')
  if (insufficient && input.earlier_reports) reasons.push('insufficient')
  if (input.invalid_sources.length > 0) reasons.push('invalid_source')
  if (input.digest_items > 0) reasons.push('digest_items')
  const knowledge =
    input.knowledge === undefined
      ? undefined
      : buildReportKnowledge(input.knowledge.issues, input.knowledge.previous)
  if (knowledge !== undefined && knowledge.new.length > 0) reasons.push('knowledge_new')
  const auto = input.knowledge_auto
  if (auto?.state === 'trial' && auto.ready) reasons.push('auto_ready')
  if (auto?.stopped) reasons.push('auto_stopped')
  const bots: ReportBots | undefined =
    input.bots === undefined
      ? undefined
      : input.bots.alerts === null
        ? { read: false }
        : buildReportBots(input.bots.alerts, input.bots.previous)
  if (bots?.read && bots.new.length > 0) reasons.push('bots_new')
  const progress = buildReportProgress(
    (input.progress?.alerts ?? []).map((a) => ({
      ...a,
      name: oneLine(a.name),
      platform: a.platform === null ? null : oneLine(a.platform),
    })),
    input.progress?.previous ?? [],
  )
  const every = buildReportEvery(input.every ?? [])
  return {
    date: input.date,
    planned_at: input.planned_at,
    sources,
    invalid_sources: [...input.invalid_sources],
    automation,
    tasks: input.tasks,
    waiting: input.waiting,
    other: input.other,
    attention: reasons.length > 0,
    attention_reasons: reasons,
    insufficient,
    ...(auto === undefined
      ? knowledge === undefined
        ? {}
        : { knowledge }
      : { knowledge: { ...knowledge, auto } }),
    ...(bots === undefined ? {} : { bots }),
    ...(progress === undefined ? {} : { progress }),
    ...(input.platform_progress ? { platform_progress: true as const } : {}),
    ...(input.outcomes !== undefined && input.outcomes.length > 0
      ? { outcomes: input.outcomes.map((row) => ({ ...row })) }
      : {}),
    ...(every === undefined ? {} : { every }),
    ...(input.basis_kinds?.length ? { basis_kinds: input.basis_kinds } : {}),
  }
}

// ---------- 给人看的文字 ----------

const countsOf = (s: DailyReportSource): ReportCounts[] =>
  s.kind === 'probe' ? [s.planned, s.manual] : [s.pushed]
const sum = (c: ReportCounts) => c.ok + c.fail + c.unknown

/** bot 的存档没读到，或读到了还有要留意的：不提醒时也不能说一切正常。没有登记 bot 时为 false。 */
const botsUnclear = (r: DailyReport) =>
  r.bots !== undefined && (!r.bots.read || r.bots.keys.length > 0)

/**
 * 这一天全部正常（D16"全部正常的文案另判"）：没有失败、没测成、空档、资料不足、开任务、等你的事，
 * 自己开始的做法都开成了、都符合预期，bot 的存档读到了且没有要留意的，平台进度没有还没好的和要提的故障。
 */
export function reportAllClear(r: DailyReport): boolean {
  const w = r.waiting
  return (
    !r.attention &&
    !r.insufficient &&
    !botsUnclear(r) &&
    r.every === undefined &&
    (r.progress === undefined || r.progress.failing + r.progress.new.length === 0) &&
    r.invalid_sources.length === 0 &&
    r.sources.every(
      (s) => s.gaps.length === 0 && countsOf(s).every((c) => c.fail + c.unknown === 0),
    ) &&
    r.automation.opened.length === 0 &&
    r.tasks.created === 0 &&
    r.other.decide_items === 0 &&
    (r.other.quiet_others ?? 0) === 0 &&
    r.tasks.failed.length === 0 &&
    (r.tasks.auto_accepted?.count ?? 0) === 0 &&
    w.verifying + w.questions + w.suggestions + w.unclaimed + (w.runs ?? 0) === 0
  )
}

const pad = (n: number) => String(n).padStart(2, '0')

/** 本地时刻 HH:MM；正好是统计日之后的零点时写 24:00。 */
function clock(iso: string, date: string): string {
  const d = new Date(iso)
  const local = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
  if (local > date && d.getHours() === 0 && d.getMinutes() === 0) return '24:00'
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 对象只写摘要前 6 位（D12）；数据源整体（没写对象）不写。 */
const subjectText = (key: string | undefined) =>
  key === undefined || key === WHOLE_SOURCE_KEY ? '' : `，${subjectLabel(key)}`

function countsText(label: string, c: ReportCounts): string {
  const parts = [`${c.ok} 次正常`]
  if (c.fail > 0) parts.push(`${c.fail} 次失败`)
  if (c.unknown > 0) parts.push(`${c.unknown} 次没测成`)
  return `${label} ${parts.join('、')}`
}

/** 一个数据源这一天的次数（一行，各部分用"；"连起来）。 */
export function reportSourceSummary(s: DailyReportSource): string {
  const parts: string[] = []
  if (s.kind === 'probe') {
    if (sum(s.planned) > 0) parts.push(countsText('计划探测', s.planned))
    else if (sum(s.manual) > 0) parts.push('没有计划探测的记录')
    else parts.push('没有探测记录，判断不了是否正常')
    if (s.expected !== undefined) parts.push(`按间隔应有 ${s.expected} 次`)
    if (sum(s.manual) > 0) parts.push(countsText('手动探测', s.manual))
  } else {
    const c = s.pushed
    parts.push(
      `收到 ${sum(c)} 条${c.fail > 0 ? `，其中 ${c.fail} 条是失败` : ''}${c.unknown > 0 ? `，${c.unknown} 条没测成` : ''}`,
    )
  }
  return parts.join('；')
}

/** 资料不足（某个数据源）。 */
export const REPORT_SOURCE_INSUFFICIENT_TEXT =
  '资料不足：这一天的数据不全（没有数据、数据文件中途换过，或已经过了保留天数），上面的次数不完整'
/** 资料不足（数据源目录读不出，没有数据源行）。 */
export const REPORT_DIRECTORY_UNAVAILABLE_TEXT = '资料不足：无法读取数据源目录，请检查设置。'

/** 一个数据源次数之外的几行：没测成的原因、没有数据的时段、资料不足。 */
export function reportSourceNotes(s: DailyReportSource, date: string): string[] {
  const lines: string[] = []
  if (s.unknown_reasons.length > 0) {
    lines.push(
      `没测成的原因：${s.unknown_reasons.map((r) => `${LOCAL_REASON_TEXT[r.code]} ${r.count} 次`).join('、')}`,
    )
  }
  const hasData = countsOf(s).some((c) => sum(c) > 0)
  for (const g of s.gaps) {
    lines.push(
      spanWords({
        from: clock(g.from, date),
        to: clock(g.to, date),
        hasData,
        what: '没有数据',
      }),
    )
  }
  if (s.insufficient) lines.push(REPORT_SOURCE_INSUFFICIENT_TEXT)
  return lines
}

function sourceLines(s: DailyReportSource, date: string): string[] {
  return [
    `- ${s.id}（${s.workspace}）：${reportSourceSummary(s)}`,
    ...reportSourceNotes(s, date).map((l) => `  ${l}`),
  ]
}

/** 设置读不出来的数据源（只有标识）。 */
export const reportInvalidSourceText = (o: { today?: boolean } = {}) =>
  `设置有问题，读不出来，没法知道${o.today ? '今天' : '这一天'}监测得怎样；请先改好设置`

const REASON_TEXT: Record<ReportAttentionReason, string> = {
  gap: '有一段时间没有收到数据',
  consecutive_unknown: '连续好几次没测成',
  limit_reached: '有自动化规则到了每天的上限',
  misconfigured: '有自动化规则配置有问题',
  observation_limit: '有自动化规则因为来回变化太频繁，暂停了记录',
  task_failed: '有任务失败了',
  insufficient: '有数据源资料不足，没法确认是否正常',
  invalid_source: '有数据源的设置有问题，读不出来',
  digest_items: '有新的只进日报的提醒',
  knowledge_new: '知识库有新问题',
  bots_new: 'bot 的存档有新情况',
  auto_ready: '知识修改的自动生效可以开启了',
  auto_stopped: '知识修改的自动生效因为错得多停用过',
}

function ruleList(list: readonly RuleCount[]): string {
  return list.map((r) => `${r.role} 的规则 ${r.rule}（${r.count} 次）`).join('、')
}

const EVERY_TEXT: Record<ReportEveryRow['state'], string> = {
  missed: '没开成',
  differs: '和预期不同',
  no_result: '没有结果',
}
const everyCounts = (e: ReportEvery): string => {
  const parts = REPORT_EVERY_STATES.flatMap((state) => {
    const n = e.rows.reduce((sum, r) => sum + (r.state === state ? r.count : 0), 0)
    return n === 0 ? [] : [`${n} 次${EVERY_TEXT[state]}`]
  })
  return [...parts, ...(e.more > 0 ? [`另外 ${e.more} 次也不正常`] : [])].join('、')
}

export const REPORT_EVERY_HEADING = '到点自己开始的做法：'
/** 自己开始的做法里不正常的，一页一种情况一句；没有为空。`project` 是项目的叫法。 */
export function reportEveryLines(
  r: DailyReport,
  o: {
    project?: (workspace: string) => string
    /** 做法页的标题，按文件名；没有的写文件名。 */
    pages?: ReadonlyMap<string, string>
  } = {},
): string[] {
  const project = o.project ?? ((w: string) => w)
  const named = (page: string) => {
    const title = o.pages?.get(page)
    return title === undefined ? ` ${page}` : `“${title}”`
  }
  const at = (planned: string) =>
    planned.startsWith(r.date) ? planned.slice(11) : planned.replace('T', ' ')
  const lines = (r.every?.rows ?? []).map((e) => {
    const times = e.planned.map(at).join('、')
    const when =
      e.count === 1
        ? `${times} 那次`
        : `${e.count} 次（${e.count > e.planned.length ? '最近是 ' : ''}${times}）`
    return `${project(e.workspace)} 的${named(e.page)}：${when}${EVERY_TEXT[e.state]}，${e.why.replace(/。$/, '')}。`
  })
  const more = r.every?.more ?? 0
  return more > 0 ? [...lines, `还有 ${more} 次没列出，到项目页看。`] : lines
}

/** 日报开头：一句总的话，要看一眼时再列出理由。 */
export function reportHeadline(
  r: DailyReport,
  /** `undated`：旁边已经写着是哪一天时（日报页的标题），开头不再写日期。 */
  o: { today?: boolean; undated?: boolean } = {},
): { text: string; reasons: string[] } {
  if (o.undated) {
    const { text, reasons } = headline(r, '')
    return { text: text.trim().replace(/：$/, ''), reasons }
  }
  return headline(r, o.today ? '今天到现在' : `${r.date} 这一天`)
}

function headline(r: DailyReport, when: string): { text: string; reasons: string[] } {
  // 平台上的事不在日报里数：登记了平台进度时，总的结论只说 Raindown 里的。
  const inside = r.platform_progress ? ' Raindown 里' : ''
  const elsewhere = r.platform_progress ? REPORT_PLATFORM_WAITING : ''
  const totalChecks = r.sources.reduce((n, s) => n + countsOf(s).reduce((m, c) => m + sum(c), 0), 0)
  // 成效未达标或到期证据不足不改变日报要不要提醒，只是开头不能再说"一切正常"。
  const outcomeTrouble = (r.outcomes ?? []).filter(
    (o) => o.cut === undefined && o.verdict !== 'met',
  ).length
  if (!r.attention && r.every !== undefined) {
    const also = outcomeTrouble > 0 ? `；另有 ${outcomeTrouble} 条成效未达标或证据不足` : ''
    return {
      text: `${when}到点自己开始的做法有 ${everyCounts(r.every)}${also}，见下面。`,
      reasons: [],
    }
  }
  if (!r.attention && outcomeTrouble > 0) {
    return {
      text: `${when}监测和任务没有要特别处理的事；有 ${outcomeTrouble} 条成效未达标或证据不足，见下面。`,
      reasons: [],
    }
  }
  if (reportAllClear(r)) {
    return {
      text:
        r.sources.length === 0
          ? `${when}${inside}一切正常：没有在监测的数据源；自动化没有建任务；没有在等你的事。${elsewhere}`
          : `${when}${inside}一切正常：监测了 ${new Set(r.sources.map((s) => s.id)).size} 个数据源共 ${totalChecks} 次，都正常；自动化没有建任务；没有在等你的事。${elsewhere}`,
      reasons: [],
    }
  }
  if (r.attention) {
    return {
      text: `${when}有 ${r.attention_reasons.length} 件事要看一眼：`,
      reasons: r.attention_reasons.map((reason) => REASON_TEXT[reason]),
    }
  }
  if (botsUnclear(r)) {
    const what = r.bots?.read
      ? `有 ${r.bots.keys.length} 处以前提过的情况`
      : '这次没读到，不知道有没有新情况'
    return { text: `${when}监测和任务没有要特别处理的事；bot 的存档${what}，见下面。`, reasons: [] }
  }
  return { text: `${when}${inside}没有要特别处理的事，下面是明细。`, reasons: [] }
}

/** 日报里自动完成的任务：几张、列出哪几张、还有几张没列；没有或旧日报为 null。网页与命令行共用。 */
export function reportAutoAccepted(
  r: DailyReport,
): { count: number; tasks: readonly string[]; more: number } | null {
  const a = r.tasks.auto_accepted
  return a === undefined || a.count === 0
    ? null
    : { count: a.count, tasks: a.tasks, more: a.count - a.tasks.length }
}

export type ReportTaskQuestion = z.infer<typeof reportTaskQuestion>

/** 自动完成的任务里，bot 提过问、没等到回答就交了的那句注明；没有时为 null。网页与命令行共用。 */
export function reportUnansweredNote(r: DailyReport, task: string): string | null {
  return r.tasks.auto_accepted?.unanswered?.some((u) => u.task === task)
    ? 'bot 提过问，没在 Raindown 等到回答'
    : null
}
/** 那一问：只有一问时直接写，有几问时写明是最后一问。 */
export const reportQuestionText = (q: ReportTaskQuestion): string =>
  q.count > 1 ? `一共 ${q.count} 问，最后一问：“${q.text}”` : `“${q.text}”`

/** 数据源之后的几行：自动化、任务、在等你的事、其他。 */
export function reportTailLines(
  r: DailyReport,
  /**
   * 自动完成的任务标题（只在本人看日报时按编号取，不写进日报）；没给就只列编号。
   * 网页另外列成链接，传 `null` 不写这一行。
   */
  titles?: ReadonlyMap<string, string> | null,
  /** 没等到回答的那一问，同样只在看日报时按编号取。 */
  questions?: ReadonlyMap<string, ReportTaskQuestion>,
): string[] {
  const lines: string[] = []
  const a = r.automation
  const auto: string[] = []
  if (a.opened.length > 0) {
    auto.push(
      `建了 ${a.opened.length} 张任务：${a.opened.map((o) => `${o.task}（${o.role} 的规则 ${o.rule}${subjectText(o.subject_key)}）`).join('、')}`,
    )
  }
  if (a.observations > 0) auto.push(`往已有任务上加了 ${a.observations} 条监测记录`)
  if (a.limit_reached.length > 0)
    auto.push(`到了每天的上限、没再建任务：${ruleList(a.limit_reached)}`)
  if (a.misconfigured.length > 0) auto.push(`配置有问题、没执行：${ruleList(a.misconfigured)}`)
  if (a.observation_limit.length > 0) {
    auto.push(`来回变化太频繁、暂停了记录：${ruleList(a.observation_limit)}`)
  }
  lines.push(auto.length > 0 ? `自动化：${auto.join('；')}。` : '自动化：没有建任务。')
  const t = r.tasks
  const counts = [
    t.created > 0 ? `新建 ${t.created} 个` : '',
    t.done > 0 ? `完成 ${t.done} 个` : '',
    t.failed.length > 0 ? `失败 ${t.failed.length} 个（${t.failed.join('、')}）` : '',
  ].filter(Boolean)
  lines.push(counts.length > 0 ? `任务：${counts.join('，')}。` : '任务：没有新建、完成或失败的。')
  const auto_accepted = titles === null ? null : reportAutoAccepted(r)
  if (auto_accepted !== null) {
    const names = auto_accepted.tasks.map((id) => {
      const title = titles?.get(id)
      const name = title === undefined ? id : `${title}（${id}）`
      const note = reportUnansweredNote(r, id)
      if (note === null) return name
      const q = questions?.get(id)
      return `${name}（${note}${q === undefined ? '' : `：${reportQuestionText(q)}`}）`
    })
    lines.push(
      `自动完成 ${auto_accepted.count} 张：${names.join('、')}${auto_accepted.more > 0 ? `，还有 ${auto_accepted.more} 张` : ''}。没有经过你确认。发现不对，打开任务查看当前状态，可退回时请写明原因。`,
    )
  }
  const w = r.waiting
  const waiting = [
    w.verifying > 0 ? `等你签收 ${w.verifying} 个` : '',
    w.questions > 0 ? `等你回答 ${w.questions} 个` : '',
    w.suggestions > 0 ? `待批的建议 ${w.suggestions} 条` : '',
    w.unclaimed > 0 ? `没人来领或没来取 ${w.unclaimed} 个` : '',
    w.runs ? `等你处理的工作流 ${w.runs} 次` : '',
  ].filter(Boolean)
  // 前面几项数任务和建议，`decide_items` 数收件箱"等你决定"里开着的提醒：卡住的任务、待批的建议也会在那里各有一条，
  // 所以两个数不相加；只要有一处不为 0，就不能说没有在等你的事。
  const x = r.other
  const decide = x.decide_items
  const inside = r.platform_progress ? ' Raindown 里' : ''
  const line =
    waiting.length > 0
      ? `现在${inside}在等你：${waiting.join('，')}。${decide > 0 ? `等你决定的提醒有 ${decide} 条，可能包括前面这些。` : ''}`
      : decide > 0
        ? `现在${inside}在等你：${decide} 条提醒要你决定。`
        : `现在${inside}没有在等你的事。`
  lines.push(r.platform_progress ? `${line}${REPORT_PLATFORM_WAITING}` : line)
  const other = [
    x.quiet_blocked > 0 ? `只进日报的卡住任务 ${x.quiet_blocked} 个` : '',
    x.quiet_pickups > 0 ? `没人来领或没来取、只进日报的任务 ${x.quiet_pickups} 个` : '',
    (x.quiet_others ?? 0) > 0 ? `只进日报的其他提醒 ${x.quiet_others} 条` : '',
  ].filter(Boolean)
  if (other.length > 0) lines.push(`其他：${other.join('，')}。`)
  return lines
}

/** 知识一节各类的叫法（给人看）。 */
export const KNOWLEDGE_KIND_TEXT: Record<PatrolKind, string> = {
  invalid: '格式错误',
  legacy: '旧格式文件',
  norm_too_long: '规范太长',
  playbook_broken: '做法不能用',
  broken_link: '链接断了',
  no_source: '没写出处',
  stale: '很久没核实',
  orphan: '没有其他知识链接到它',
  research_expired: '外部调研过了保质期',
}

/** 知识一行的末句：去哪看具体条目（网页日报把它换成链接）。 */
export const REPORT_KNOWLEDGE_PATROL_TEXT =
  '具体是哪些，到网页知识页"需要整理"（/ui/knowledge/patrol）看。'

/** 要提醒的问题太多、没列全时的说法。 */
export const REPORT_KNOWLEDGE_TRUNCATED_TEXT = `知识库问题超过 ${REPORT_KNOWLEDGE_KEYS_MAX} 条，没列全，请到知识页看。`

/**
 * 知识一节的一行（D12）；没有巡检计数时为 null。只写各类的条数，不写是哪些条目：具体的到知识页"需要整理"看。
 */
export function reportKnowledgeLine(r: DailyReport): string | null {
  const k = reportPatrolOf(r)
  if (k === null) return null
  const parts = PATROL_KINDS.filter((kind) => (k.counts[kind] ?? 0) > 0).map(
    (kind) => `${KNOWLEDGE_KIND_TEXT[kind]} ${k.counts[kind]} 处`,
  )
  if (parts.length === 0) return '知识库：没有发现要整理的地方。'
  const total = PATROL_KINDS.reduce((n, kind) => n + (k.counts[kind] ?? 0), 0)
  const n = k.new.length
  const fresh =
    n === 0 ? '' : `，其中${n >= REPORT_KNOWLEDGE_NEW_MAX ? '至少' : ''} ${n} 处是新出现的`
  const tail = k.truncated ? REPORT_KNOWLEDGE_TRUNCATED_TEXT : REPORT_KNOWLEDGE_PATROL_TEXT
  return `知识库：有 ${total} 处要整理（${parts.join('、')}）${fresh}。${tail}`
}

/** 自动生效的那几条的标题与谁提的，显示时按编号取。 */
export type ReportKnowledgeChange = z.infer<typeof reportKnowledgeChange>

/** 日报里自动生效的知识修改：几条、列出哪几条、还有几条没列；没有时为 null。网页与命令行共用。 */
export function reportAutoApplied(
  r: DailyReport,
): { count: number; suggestions: readonly string[]; more: number } | null {
  const a = r.knowledge?.auto?.applied
  return a === undefined || a.count === 0
    ? null
    : { count: a.count, suggestions: a.suggestions, more: a.count - a.suggestions.length }
}

/** 自动生效一段里除了逐条列出的：退回几条、停用、攒到哪了或近 30 天对错；没有这一段时为空。 */
export function reportAutoLines(r: DailyReport): string[] {
  const a = r.knowledge?.auto
  if (a === undefined) return []
  const lines = a.reverted > 0 ? [`你退回了 ${a.reverted} 条知识修改。`] : []
  if (a.stopped) {
    const each = a.stopped.map(
      (n, i) => `${(a.stopped?.length ?? 0) > 1 ? `第 ${i + 1} 次` : ''}停用前${autoRecentText(n)}`,
    )
    lines.push(
      `知识修改的自动生效停用过${each.length > 1 ? ` ${each.length} 次` : ''}：${each.join('；')}，错得太多。${a.state === 'on' ? '' : a.judged > 0 ? '现在都等你批。' : `现在都等你批，重新攒够 ${AUTO_APPLY_TRIAL_SAMPLES} 条才能再开启。`}`,
    )
  }
  if (a.state === 'on') lines.push(`知识修改的自动生效现在开着：${autoRecentText(a.recent)}。`)
  else if (!a.stopped || a.judged > 0) {
    lines.push(
      a.missing > 0
        ? `知识修改的自动生效还没开启，先由你批，攒够 ${AUTO_APPLY_TRIAL_SAMPLES} 条看准不准：${autoTrialText(a)}。`
        : `知识修改的自动生效${autoTrialText(a)}。${autoApplyReady(a) ? REPORT_AUTO_PAGE_TEXT : ''}`,
    )
  }
  return lines
}

/** 达标那句的末句：去哪开启（网页把它换成链接）。 */
export const REPORT_AUTO_PAGE_TEXT = '到网页知识页“自动生效”（/ui/knowledge#auto）开启。'

/** 命令行与提醒里的自动生效一段：给了标题就逐条列；提醒会推送出去，不给标题，只写几条。 */
function autoAppliedLine(
  r: DailyReport,
  changes?: ReadonlyMap<string, ReportKnowledgeChange>,
): string[] {
  const auto = reportAutoApplied(r)
  if (auto === null) return []
  const head = `自动生效的知识修改 ${auto.count} 条`
  if (changes === undefined) return [`${head}，没有经过你确认。是哪几条，到网页日报看。`]
  const names = auto.suggestions.map((id) => {
    const c = changes.get(id)
    return c === undefined ? id : `${c.title}（${c.by} 提的，${id}）`
  })
  return [
    `${head}：${names.join('、')}${auto.more > 0 ? `，还有 ${auto.more} 条` : ''}。没有经过你确认。不对就打开那一条退回。`,
  ]
}

/** bot 的存档一节首行的末句：去哪看（网页把它换成链接）。 */
export const REPORT_BOTS_PAGE_TEXT = '到网页“bot 和角色”页下方“bot 的存档”（/ui/roles）看。'

/** 哪个 bot：每处异常那句话都以它开头，网页据此加链接。 */
export const reportBotWho = (a: ReportBotAlert) =>
  a.name === a.bot ? a.bot : `${a.name}（${a.bot}）`

/** 一处异常一句大白话：哪个 bot、哪个文件、要不要管。 */
export function reportBotAlertText(a: ReportBotAlert): string {
  const who = reportBotWho(a)
  const old = '如果不是有意删的，旧版本还在，可以到它的存档页看，再用终端命令取出来。'
  switch (a.kind) {
    case 'large_deletion':
      return a.path === undefined
        ? `${who}一次删掉了 ${a.deleted_files ?? 0} 个文件。${old}`
        : `${who}的 ${a.path} 一次删掉了 ${a.deleted_lines ?? 0} 行。${old}`
    case 'new_script':
      return `${who}的技能里多了一个文件 ${a.path ?? ''}，它不是普通说明，可能是能运行的程序。请确认是你要它装的。`
    case 'secret':
      return `${who}${a.path ? `的 ${a.path} ` : '有文件'}里像是有密钥，当时没有存。如果密钥还在文件里，请删掉，之后会自动存上。`
    case 'stale':
      return a.last_success_at == null
        ? `${who}存档一直没成功，还没存下内容。请打开它的存档页看原因。`
        : `${who}超过一天没有存档成功了，上次成功是 ${localMinute(a.last_success_at)}。请打开它的存档页看原因。`
    case 'list_stale':
      return a.last_success_at == null
        ? `${who}平台上的“${a.list ?? ''}”一直没有读到，还没存下内容。请打开它的存档页看原因。`
        : `${who}平台上的“${a.list ?? ''}”超过一天没有读到了，存着的还是 ${localMinute(a.last_success_at)} 的内容。请打开它的存档页看原因。`
  }
}

const localMinute = (iso: string) => {
  const d = new Date(iso)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** bot 的存档一节的首行；没有这一节时为 null。以前提过的只写个数；异常按一段时间算，不说现在还在。 */
export function reportBotsHeadline(r: DailyReport): string | null {
  const b = r.bots
  if (b === undefined) return null
  if (!b.read) return `bot 的存档：这次没读到，不知道有没有新情况。${REPORT_BOTS_PAGE_TEXT}`
  if (b.keys.length === 0) return 'bot 的存档：没有要留意的地方。'
  const n = b.new_total
  const old = b.keys.length - n
  if (n === 0) {
    return `bot 的存档：没有新情况，以前提过的有 ${old} 处这次又看到了。现在好了没有，${REPORT_BOTS_PAGE_TEXT}`
  }
  const rest = old > 0 ? `，以前提过的有 ${old} 处这次又看到了` : ''
  return `bot 的存档：有 ${n} 处新情况${rest}。${REPORT_BOTS_PAGE_TEXT}`
}

/** 每处新情况一句（最多 20 处，再多写还有几处）。 */
export function reportBotLines(r: DailyReport): string[] {
  if (!r.bots?.read) return []
  const more = r.bots.new_total - r.bots.new.length
  return [
    ...r.bots.new.map(reportBotAlertText),
    ...(more > 0 ? [`还有 ${more} 处没列出，到“bot 和角色”页的“bot 的存档”看。`] : []),
  ]
}

/** 收件箱条目与推送里的一句：只写有几个 bot，不带名字、路径和文件（D7）；没有新情况时为 null。 */
export const reportBotsNotice = (r: DailyReport): string | null =>
  r.bots?.read && r.bots.new_bots > 0
    ? `bot 的存档：有 ${r.bots.new_bots} 个 bot 要看一眼，打开日报看是哪个、出了什么事。`
    : null

/** 日报成效一段的小标题（`raindown report show` 与收件箱条目正文共用）。 */
export const REPORT_OUTCOMES_HEADING = '成效判定：'

/**
 * 日报成效一行（D8）："达标：<决策标题>"；中途截断写原因。比例、补判由计数推出，要看的到成效页
 * （网页 `/ui/outcomes/<编号>`）。
 */
export function reportOutcomeLine(row: ReportOutcomeRow): string {
  const cut = row.cut === undefined ? '' : `（${CUT_REASON_WORDS[row.cut].what}）`
  return `- ${VERDICT_LABEL[row.verdict]}：${row.title}${cut}`
}

/**
 * 正文里有没有成效一段：收件箱日报条目正文带成效行时只给本人（读原始事件与列表的出口都按它判）。
 * 只匹配独立段落，普通句子里提及标题不影响显示。
 */
const sectionStart = (body: string) => body.lastIndexOf(`\n\n${REPORT_OUTCOMES_HEADING}\n`)
export const hasReportOutcomes = (body: string): boolean => sectionStart(body) !== -1

/** 去掉正文里的成效一段（从小标题起到末尾）：成效一段总放在条目正文最后。 */
export function withoutReportOutcomes(body: string): string {
  const at = sectionStart(body)
  return at === -1 ? body : body.slice(0, at).replace(/\n+$/, '')
}

/** 日报给人看的正文：发生了什么、要不要管、去哪看。 */
export function renderDailyReport(
  r: DailyReport,
  o: {
    today?: boolean
    titles?: ReadonlyMap<string, string>
    questions?: ReadonlyMap<string, ReportTaskQuestion>
    changes?: ReadonlyMap<string, ReportKnowledgeChange>
    pages?: ReadonlyMap<string, string>
  } = {},
): string {
  const head = reportHeadline(r, o)
  const lines: string[] = [head.text, ...head.reasons.map((x) => `- ${x}`)]
  if (r.sources.length + r.invalid_sources.length > 0) {
    lines.push('', '数据源：')
    for (const s of r.sources) lines.push(...sourceLines(s, r.date))
    for (const id of r.invalid_sources) lines.push(`- ${id}：${reportInvalidSourceText(o)}`)
  }
  if (r.insufficient && !r.sources.some((s) => s.insufficient))
    lines.push(REPORT_DIRECTORY_UNAVAILABLE_TEXT)
  const every = reportEveryLines(r, o)
  if (every.length > 0) lines.push('', REPORT_EVERY_HEADING, ...every.map((x) => `- ${x}`))
  lines.push('', ...reportTailLines(r, o.titles, o.questions))
  const knowledge = reportKnowledgeLine(r)
  if (knowledge !== null) lines.push(knowledge)
  lines.push(...autoAppliedLine(r, o.changes), ...reportAutoLines(r))
  const bots = reportBotsHeadline(r)
  if (bots !== null) lines.push('', bots, ...reportBotLines(r).map((x) => `- ${x}`))
  const progress = reportProgressLines(r.progress)
  if (progress.length > 0) lines.push('', REPORT_PROGRESS_HEADING, ...progress.map((x) => `- ${x}`))
  if (r.outcomes !== undefined && r.outcomes.length > 0) {
    lines.push('', REPORT_OUTCOMES_HEADING, ...r.outcomes.map(reportOutcomeLine))
  }
  return lines.join('\n')
}
