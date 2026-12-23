import {
  buildDailyReport,
  clipText,
  type DailyReport,
  exitInboxItem,
  expectedIntervalMs,
  formatUsd,
  type HeadSnapshot,
  headCommitOf,
  INBOX_BODY_MAX,
  INBOX_TITLE_MAX,
  type InboxItemView,
  type LedgerEvent,
  listSources,
  type PatrolIssue,
  patrolSnapshot,
  REPORT_OUTCOMES_HEADING,
  type ReportAutomationEvent,
  type ReportOutcomeRow,
  type ReportSample,
  type ReportSourceInput,
  readHeadSnapshot,
  renderDailyReport,
  reportItemId,
  roundUsd,
  SUPERVISOR_ACTOR,
  snapshotOf,
} from '@raindown/core'
import { Cron } from 'croner'
import { probeFacts } from '../data/facts.ts'
import type { ObservationsStore } from '../data/observations.ts'
import { localDate, startOfLocalDay } from '../inbox/cadence.ts'
import type { EventInput, LedgerStore } from '../ledger/store.ts'
import { probeCron } from '../probe/service.ts'
import type { HubClock } from '../server/clock.ts'
import type { HubLogger } from '../server/maintenance.ts'
import { costLine, wakeCosts } from '../supervisor/cost.ts'
import { isPatrolItem } from '../supervisor-tools/patrol.ts'
import { composeOutcomes, prepareOutcomes, reportItemOutcomes } from './outcomes.ts'

/**
 * 日报（add-observations-and-triage D16；tasks 8.2、8.3；知识一节见 add-reviewed-knowledge D12）：`report:daily` 在摘要时间触发，取代原来的
 * `inbox:digest`。这里把中枢的材料读好交给 core 的纯函数 `buildDailyReport`，再写账本：
 *
 * - 日报日期是**计划触发时刻**本地日期的前一天（停机后补算也按计划时刻）；同一日期只记一次，重启、补跑、
 *   重复触发都只有一份（先查投影，账本写入收口再拦一次）。
 * - 只有要看一眼（`attention`）时，才在同一个写批次里写 `report.daily`、生成 `rpt.<日报日期>` 条目，
 *   并照旧关闭原摘要会关闭的那几类条目（策略记录、巡检、重试，原因 `digested`）和之前的日报条目
 *   （`superseded`）；仍卡住的任务的条目不关。全部正常的一天只记 `report.daily`，不进收件箱、不推送。
 * - 条目正文只有计数、编号、时间段和对象摘要；附带列出的其他条目标题与正文都经出口函数
 *   （`exitInboxItem`），带外部标记的换成固定提示，所以日报条目自己不带外部内容。
 * - `today()` 现算今天到此刻（`raindown report show --today`），不记账本。
 */

export interface DailyReportsOptions {
  ledger: LedgerStore
  clock: Pick<HubClock, 'now'>
  /** 数据目录：从 `config/sources/` 读数据源；不给时日报没有数据源一节。 */
  home?: string
  /** 采样数据文件；没打开为 null（有数据源时写资料不足）。 */
  observations?: () => ObservationsStore | null
  logger?: Pick<HubLogger, 'warn'>
  actor?: string
}

export interface DailyReports {
  /**
   * 计划时刻 `planned` 的日报（日期是它的前一天）：已有就不动；否则算好并入账，要看一眼时同批生成条目。
   * 返回这次是否写了。
   */
  fire(planned: number): Promise<boolean>
  /** 现算今天到此刻（不入账）。 */
  today(): Promise<DailyReport>
  /** 已入账的某一天；没有为 null。 */
  stored(date: string): DailyReport | null
  /** 已入账的最近一天；没有为 null。 */
  latest(): DailyReport | null
  /** 关账本前等已触发的日报完成。 */
  drain(): Promise<void>
}

const DAY_MS = 24 * 60 * 60 * 1000
const SHOW_MAX = 10
/** 条目正文里每条代回复最多展示的字符数（回答原文与理由）。 */
const REPLY_SNIPPET_MAX = 300
/** 条目正文里每份巡检日报最多展示的字符数（全文在 journal 里）。 */
const PATROL_SNIPPET_MAX = 600

const REPLY_LABEL = { approve: '批准', deny: '拒绝', text: '回答' } as const
const REPLY_STATE_LABEL: Record<string, string> = {
  pending: '待送达',
  delivered: '已送达',
  requeued: '已随任务重新排队',
  dropped: '被节点拒收',
}

function listLines<T>(items: readonly T[], line: (x: T) => string): string[] {
  const shown = items.slice(0, SHOW_MAX).map(line)
  if (items.length > SHOW_MAX) shown.push(`- ……另有 ${items.length - SHOW_MAX} 项`)
  return shown
}

const iso = (ms: number) => new Date(ms).toISOString()

/** 某个间隔的计划探测在 [from, to) 里会触发几次：和调度器用同一个定时库、同一个表达式。 */
export function plannedRuns(everyMinutes: number, from: number, to: number): number {
  const cron = new Cron(probeCron(everyMinutes), { paused: true })
  let n = 0
  let at = cron.nextRun(new Date(from - 1))
  while (at && at.getTime() < to) {
    if (at.getTime() >= from) n++
    at = cron.nextRun(at)
  }
  cron.stop()
  return n
}

interface Window {
  date: string
  planned_at: string
  day_start: number
  day_end: number
  now: number
}

export function createDailyReports(o: DailyReportsOptions): DailyReports {
  const { ledger, clock } = o
  const actor = o.actor ?? 'hub'
  let chain: Promise<unknown> = Promise.resolve()

  /** 读得出的数据源与它们的采样；读不出来的只留标识（文件名不是合法标识的本来就不是数据源，不列）。 */
  type Listing = Awaited<ReturnType<typeof listSources>> | null
  async function listing(): Promise<Listing> {
    if (!o.home) return null
    return listSources(o.home).catch((err: unknown) => {
      if (!(err instanceof Error && 'code' in err)) throw err
      return null
    })
  }

  async function sourceInputs(
    w: Window,
    listed: Listing,
  ): Promise<{ sources: ReportSourceInput[]; invalid: string[]; unavailable: boolean }> {
    if (!o.home) return { sources: [], invalid: [], unavailable: false }
    if (!listed || listed.dir.state === 'unsafe')
      return { sources: [], invalid: [], unavailable: true }
    const { entries } = listed
    const store = o.observations?.() ?? null
    const end = Math.min(w.day_end, w.now)
    const out: ReportSourceInput[] = []
    const invalid: string[] = []
    for (const e of entries) {
      if (!e.ok) {
        if (e.id !== null) invalid.push(e.id)
        continue
      }
      const s = e.source
      let raw: ReturnType<ObservationsStore['statusRows']> = []
      if (store) {
        try {
          raw = store.statusRows(snapshotOf(s))
        } catch {
          // 空数组让日报将这个来源列为资料不足，成效另按 measureRows 的读取结果处理。
          o.logger?.warn('日报读不到这个数据源的采样', { source: s.id })
        }
      }
      const rows: ReportSample[] = raw
        .map((r) => {
          const facts = probeFacts(r.probe)
          const every = r.probe?.every_minutes
          const planned = facts !== null && !facts.manual
          return {
            row: r.row,
            received_at: r.received_at,
            status: facts?.outcome ?? r.status,
            code: facts?.code ?? null,
            planned,
            every_minutes: facts !== null && typeof every === 'number' ? every : null,
          }
        })
        .sort((a, b) => a.received_at - b.received_at || a.row - b.row)
      let previous: ReportSample | null = null
      let next: ReportSample | null = null
      let previous_measured: ReportSample | null = null
      let next_measured: ReportSample | null = null
      const samples: ReportSample[] = []
      for (const r of rows) {
        if (r.received_at > w.now) break
        if (r.received_at < w.day_start) {
          previous = r
          if (r.status !== 'unknown') previous_measured = r
        } else if (r.received_at < end) samples.push(r)
        else {
          next ??= r
          if (r.status !== 'unknown') {
            next_measured = r
            break
          }
        }
      }
      out.push({
        id: s.id,
        workspace: s.workspace,
        kind: s.probe ? 'probe' : 'push',
        interval_ms: expectedIntervalMs(s),
        retention_ms: s.retention_days * DAY_MS,
        samples,
        previous,
        previous_measured,
        next_measured,
        next,
      })
      if (rows.length) await new Promise<void>((resolve) => setImmediate(resolve))
    }
    return { sources: out, invalid, unavailable: false }
  }

  /** 按事件里写入时定下的 `day` 选出这一天的自动化事件（重放不重算）。 */
  function automationEvents(w: Window): ReportAutomationEvent[] {
    const from = iso(w.day_start - DAY_MS)
    const to = iso(Math.max(w.now, w.day_end) + DAY_MS)
    const out: ReportAutomationEvent[] = []
    for (const type of [
      'observation.crossed',
      'observation.recovered',
      'automation.fired',
    ] as const) {
      for (const e of ledger.eventsBetween(type, from, to, 1_000_000)) {
        if ((e.payload as { day?: string }).day === w.date) out.push(e as ReportAutomationEvent)
      }
    }
    return out
  }

  /**
   * `brain` 当前提交的快照（巡检与决策成效共用，add-decision-outcomes D3）：按提交号缓存，同一个提交不重读整棵树。
   * 读不到（没有目录、不是仓库、还没有提交、读失败）时为 null，日志只写原因代码。
   */
  let cached: HeadSnapshot | null = null
  async function headSnapshot(): Promise<HeadSnapshot | null> {
    if (!o.home) return null
    try {
      const head = await headCommitOf(o.home)
      if (!head.ok) {
        o.logger?.warn('知识库读不到，这份日报没有知识一节', { reason: head.reason })
        return null
      }
      if (cached?.commit === head.commit) return cached
      const read = await readHeadSnapshot(o.home, head.commit)
      if (!read.ok) {
        o.logger?.warn('知识库读不到，这份日报没有知识一节', { reason: read.reason })
        return null
      }
      cached = read.snapshot
      return cached
    } catch {
      o.logger?.warn('知识库巡检出错，这份日报没有知识一节')
      return null
    }
  }

  /**
   * 对 `brain` 当前提交跑巡检（add-reviewed-knowledge D12）。读不到时为 undefined：日报照常生成，只是没有知识一节。
   */
  async function knowledgeIssues(
    w: Window,
    snap: HeadSnapshot | null,
  ): Promise<PatrolIssue[] | undefined> {
    if (!o.home || snap === null) return undefined
    try {
      const issues = await patrolSnapshot(o.home, snap, { today: localDate(w.now) })
      if (issues !== null) return issues
      o.logger?.warn('知识库读不到，这份日报没有知识一节', { reason: 'unreadable' })
    } catch {
      o.logger?.warn('知识库巡检出错，这份日报没有知识一节')
    }
    return undefined
  }

  async function prepare(w: Window) {
    const listedRaw = await listing()
    const listed = await sourceInputs(w, listedRaw)
    const snapshot = await headSnapshot()
    const issues = await knowledgeIssues(w, snapshot)
    return { listed, issues, listedRaw, snapshot }
  }
  // 从取上一份知识统计到入账不再让出执行权。
  function compose(
    w: Window,
    { listed, issues }: Awaited<ReturnType<typeof prepare>>,
    outcomes: readonly ReportOutcomeRow[] = [],
  ) {
    const end = Math.min(w.day_end, w.now)
    const store = o.observations?.() ?? null
    const open = ledger.listInboxItems({ state: 'open', limit: 100_000 })
    const policy = open.filter((i) => i.source === 'policy')
    const retries = open.filter((i) => i.source === 'task_retry' && i.level === 'digest')
    const quietTasks = open.filter((i) => i.source === 'task' && i.level === 'digest')
    const quietPicks = open.filter((i) => i.source === 'pick' && i.level === 'digest')
    const decisions = open.filter((i) => i.source === 'decision')
    const patrols = open.filter(isPatrolItem)
    const replied = ledger
      .eventsBetween('task.replied', iso(w.day_start), iso(end), 1_000_000)
      .filter(
        (e) =>
          e.type === 'task.replied' &&
          e.actor === SUPERVISOR_ACTOR &&
          e.payload.via === 'supervisor',
      )
    const costs = wakeCosts(ledger, { from: w.day_start, to: end })
    const report = buildDailyReport({
      date: w.date,
      planned_at: w.planned_at,
      previous_day_start: startOfLocalDay(w.day_start, -1),
      day_start: w.day_start,
      day_end: w.day_end,
      now: w.now,
      library_created_at: store?.createdAt ?? null,
      expected_runs: (every) => plannedRuns(every, w.day_start, end),
      runs_between: plannedRuns,
      sources: listed.sources,
      invalid_sources: listed.invalid,
      source_directory_unavailable: listed.unavailable,
      earlier_reports: ledger.latestDailyReport() !== null,
      automation: automationEvents(w),
      tasks: ledger.dailyTaskCounts(iso(w.day_start), iso(end)),
      waiting: {
        verifying: ledger.countTasks({ status: 'verifying', trial: 'exclude' }),
        questions: ledger.countTasks({ status: 'blocked', trial: 'exclude' }),
        suggestions: ledger.listSuggestions({ state: 'pending' }).length,
        unclaimed: open.filter((i) => i.source === 'pick').length,
      },
      other: {
        policy: policy.length,
        retries: retries.length,
        quiet_blocked: quietTasks.length,
        quiet_pickups: quietPicks.length,
        decision_reviews: decisions.length,
        supervisor_replies: replied.length,
        ...(costs.length > 0
          ? { supervisor_cost_usd: roundUsd(costs.reduce((n, c) => n + c.usd, 0)) }
          : {}),
        decide_items: open.filter((i) => i.level === 'decide').length,
        patrol_reports: patrols.length,
      },
      // 只进摘要的条目；日报与旧摘要自己的条目不算理由。
      digest_items: open.filter((i) => i.level === 'digest' && i.source !== 'digest').length,
      // 新出现的知识问题与这一天之前最近一份有知识统计的日报比（中间缺几天也一样）。
      ...(issues === undefined
        ? {}
        : {
            knowledge: {
              issues,
              previous: ledger.latestKnowledgeReport(w.date)?.knowledge ?? null,
            },
          }),
      outcomes,
    })
    return {
      report,
      open,
      policy,
      retries,
      quietTasks,
      quietPicks,
      decisions,
      patrols,
      replied,
      costs,
    }
  }

  /** 条目正文：日报本身，再附上原摘要列出的那几段（标题与正文都经出口函数）。 */
  function itemBody(c: ReturnType<typeof compose>): string {
    // 成效只在所有原有段落之后追加一次，避免挤掉任务、策略和巡检内容。
    const { outcomes: _outcomes, ...r } = c.report
    const exit = (i: InboxItemView) =>
      exitInboxItem({ kind: 'other' }, i, ledger.inboxItemProvenance(i.id))
    const lines = [
      `详细内容：raindown report show --date ${r.date}，或网页日报页 /ui/reports/${r.date}`,
      '',
      renderDailyReport(r),
    ]
    const section = (title: string, items: readonly InboxItemView[], withBody = false) => {
      if (items.length === 0) return
      lines.push('', title)
      lines.push(
        ...listLines(items.map(exit), (i) =>
          withBody ? `- ${i.title}\n${i.body}` : `- ${i.title}`,
        ),
      )
    }
    section(`通知后没人来领、只进日报的任务 ${c.quietPicks.length} 个：`, c.quietPicks)
    section(`只进日报的卡住任务 ${c.quietTasks.length} 个：`, c.quietTasks)
    section(`策略自动放行记录 ${c.policy.length} 条：`, c.policy)
    section(`任务重试派工 ${c.retries.length} 条：`, c.retries, true)
    section(`到期待回看的决策 ${c.decisions.length} 条：`, c.decisions)
    // supervisor 代回复（add-m1-supervisor D15）：回答原文只进用户可见的日报条目与任务历史，不进简报。
    if (c.replied.length > 0) {
      lines.push('', `supervisor 代回复 ${c.replied.length} 次：`)
      lines.push(...listLines(c.replied, replyLine))
    }
    // supervisor 花费（D13）：这一天结束的唤醒（含 reply 唤醒）按项目汇总，每个唤醒恰好计入一份日报。
    if (c.costs.length > 0) {
      const total = roundUsd(c.costs.reduce((n, x) => n + x.usd, 0))
      lines.push('', `supervisor 花费（估算）${formatUsd(total)}：`)
      lines.push(...listLines(c.costs, costLine))
    }
    // 巡检日报放在最后：正文超出上限被截断时，只截掉它们的展示（全文在 journal 里）。
    if (c.patrols.length > 0) {
      lines.push('', `supervisor 巡检日报 ${c.patrols.length} 份：`)
      for (const p of c.patrols.slice(0, SHOW_MAX).map(exit)) {
        lines.push(
          `- ${p.title}`,
          ...clipText(p.body, PATROL_SNIPPET_MAX)
            .split('\n')
            .map((l) => `  ${l}`),
        )
      }
      if (c.patrols.length > SHOW_MAX) lines.push(`- ……另有 ${c.patrols.length - SHOW_MAX} 份`)
    }
    return clipText(lines.join('\n'), INBOX_BODY_MAX)
  }

  function replyLine(e: LedgerEvent): string {
    if (e.type !== 'task.replied') return ''
    const p = e.payload
    const state = ledger.getReply(p.reply_id)?.state
    const status = `【${(state && REPLY_STATE_LABEL[state]) ?? '状态未知'}】`
    const text = p.text ? `：${clipText(p.text.replace(/\s+/g, ' '), REPLY_SNIPPET_MAX)}` : ''
    const reason = p.reason
      ? `（理由：${clipText(p.reason.replace(/\s+/g, ' '), REPLY_SNIPPET_MAX)}）`
      : ''
    return `- [${e.workspace ?? ''}] ${REPLY_LABEL[p.kind]} ${e.task_id ?? ''}${status}${text}${reason}`
  }

  async function fireOnce(planned: number): Promise<boolean> {
    // 决策成效的"今天"与时区（add-decision-outcomes D3）：整批开始时取一次实际时间，不从日报日期倒推。
    const batchNow = clock.now()
    const today = localDate(batchNow)
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone
    const dayStart = startOfLocalDay(planned, -1)
    const w: Window = {
      date: localDate(dayStart),
      planned_at: iso(planned),
      day_start: dayStart,
      day_end: startOfLocalDay(planned),
      // 计划时刻总在统计日结束之后：按它统计到当天结束（直接调用时时钟可能还没走到计划时刻）。
      now: Math.max(batchNow, planned),
    }
    if (ledger.dailyReport(w.date)) return false
    const inputs = await prepare(w)
    const prepared = await prepareOutcomes({
      ledger,
      now: batchNow,
      today,
      timezone,
      planned,
      snapshot: inputs.snapshot,
      listed: inputs.listedRaw,
      store: o.observations?.() ?? null,
      runsBetween: plannedRuns,
      logger: o.logger,
    })
    // 准备期间让出过执行权：之后到入账不再等待，成效按此刻的账本重新核对（composeOutcomes）。
    if (ledger.dailyReport(w.date)) return false
    const outcomes = composeOutcomes(ledger, prepared, o.logger)
    const c = compose(w, inputs, outcomes.rows)
    const { report } = c
    // 次序（D6）：补记 → 到期判定 → 截断 → 定下，再写日报，条目都在日报之后。
    const drafts: EventInput[] = [...outcomes.events, { type: 'report.daily', payload: report }]
    if (report.attention) {
      drafts.push({
        type: 'inbox.item_created',
        payload: {
          item_id: reportItemId(w.date),
          level: 'digest',
          source: 'digest',
          source_ref: w.date,
          title: clipText(
            `日报 ${w.date}：有 ${report.attention_reasons.length} 件事要看一眼`,
            INBOX_TITLE_MAX,
          ),
          body: reportItemOutcomes(itemBody(c), REPORT_OUTCOMES_HEADING, outcomes.judged, w.date),
        },
      })
      // 之前的日报条目（含升级前的旧摘要）被这一份取代；策略记录、巡检、重试写进日报后关闭。
      for (const prev of c.open.filter(
        (i) => i.source === 'digest' && (!i.id.startsWith('rpt.') || i.id < reportItemId(w.date)),
      )) {
        drafts.push({
          type: 'inbox.item_closed',
          payload: { item_id: prev.id, reason: 'superseded' },
        })
      }
      for (const p of [...c.policy, ...c.patrols, ...c.retries]) {
        drafts.push({
          type: 'inbox.item_closed',
          ...(p.task_id ? { task_id: p.task_id } : {}),
          ...(p.workspace ? { workspace: p.workspace } : {}),
          payload: { item_id: p.id, reason: 'digested', note: `已写入日报 ${w.date}` },
        })
      }
    }
    drafts.push(...outcomes.items)
    const r = ledger.appendMany(drafts, {
      actor,
      outcomes: { today: prepared.today, timezone: prepared.timezone },
    })
    if (!r.ok) {
      o.logger?.warn('日报写入失败', r.error)
      return false
    }
    return true
  }

  return {
    fire(planned) {
      // 串行：重复触发、补跑与定时同时到达时，后一次看到前一次已入账就不再写。
      const run = chain.then(() => fireOnce(planned))
      chain = run.catch(() => {})
      return run
    },
    async today() {
      const now = clock.now()
      const w: Window = {
        date: localDate(now),
        planned_at: iso(now),
        day_start: startOfLocalDay(now),
        day_end: startOfLocalDay(now, 1),
        now,
      }
      return compose(w, await prepare(w)).report
    },
    stored: (date) => ledger.dailyReport(date),
    latest: () => ledger.latestDailyReport(),
    drain: async () => {
      await chain
    },
  }
}
