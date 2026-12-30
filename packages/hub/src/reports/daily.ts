import {
  type BotAlert,
  type BotArchive,
  buildDailyReport,
  clipText,
  type DailyReport,
  exitInboxItem,
  expectedIntervalMs,
  type HeadSnapshot,
  hasProgressSources,
  headCommitOf,
  hideSecrets,
  INBOX_TITLE_MAX,
  type InboxItemView,
  isWaitingHumanStage,
  listPrincipals,
  listSources,
  NO_REGISTERED_SECRETS,
  type PatrolIssue,
  type ProgressAlert,
  type ProgressView,
  parseFrontmatter,
  patrolSnapshot,
  questionsWithoutAnswer,
  REPORT_AUTO_APPLIED_MAX,
  REPORT_OUTCOMES_HEADING,
  type RegisteredSecrets,
  type ReportAutomationEvent,
  type ReportKnowledgeAuto,
  type ReportKnowledgeChange,
  type ReportOutcomeRow,
  type ReportSample,
  type ReportSourceInput,
  type ReportTaskQuestion,
  readHeadSnapshot,
  renderDailyReport,
  reportBotsNotice,
  reportItemId,
  reportProgressNotice,
  shownLine,
  snapshotOf,
  TASK_BASIS_KINDS,
} from '@raindown/core'
import { Cron } from 'croner'
import { probeFacts } from '../data/facts.ts'
import type { ObservationsStore } from '../data/observations.ts'
import type { FlowRuntime } from '../flows/service.ts'
import type { FlowService } from '../flows/types.ts'
import { localDate, startOfLocalDay } from '../inbox/cadence.ts'
import { inboxItemCreated } from '../inbox/item.ts'
import { ownerOnlyInboxItem } from '../inbox/reactor.ts'
import type { EventInput, LedgerStore } from '../ledger/store.ts'
import { readTaskStage } from '../ledger/task-stage.ts'
import { basisKindsOf, itemBasisKinds } from '../ledger/unbound.ts'
import { probeCron } from '../probe/service.ts'
import type { HubClock } from '../server/clock.ts'
import type { HubLogger } from '../server/maintenance.ts'
import { suggestionItemId } from '../suggestions/service.ts'
import {
  clipWhole,
  composeOutcomes,
  prepareOutcomes,
  REPORT_REMINDER_LIMIT,
  reportItemOutcomes,
} from './outcomes.ts'

/**
 * 日报（add-observations-and-triage D16；tasks 8.2、8.3；知识一节见 add-reviewed-knowledge D12）：`report:daily` 在摘要时间触发，取代原来的
 * `inbox:digest`。这里把中枢的材料读好交给 core 的纯函数 `buildDailyReport`，再写账本：
 *
 * - 日报日期是**计划触发时刻**本地日期的前一天（停机后补算也按计划时刻）；同一日期只记一次，重启、补跑、
 *   重复触发都只有一份（先查投影，账本写入收口再拦一次）。
 * - 只有要看一眼（`attention`）时，才在同一个写批次里写 `report.daily`、生成 `rpt.<日报日期>` 条目，
 *   并关闭之前的日报条目（`superseded`）；其他条目都不关。全部正常的一天只记 `report.daily`，不进收件箱、不推送。
 * - 条目正文只有计数、编号、时间段和对象摘要；附带列出的其他条目标题与正文都经出口函数
 *   （`exitInboxItem`），带外部标记的换成固定提示，所以日报条目自己不带外部内容。
 * - `today()` 现算今天到此刻（`raindown report show --today`），不记账本。
 */

/** 日报里附的那一问最多写几个字；全文在任务页。 */
const QUESTION_TEXT_MAX = 200

export interface DailyReportsOptions {
  ledger: LedgerStore
  clock: Pick<HubClock, 'now'>
  /** 数据目录：从 `config/sources/` 读数据源；不给时日报没有数据源一节。 */
  home?: string
  /** 采样数据文件；没打开为 null（有数据源时写资料不足）。 */
  observations?: () => ObservationsStore | null
  /** bot 的存档（add-bot-archive D7）；不给或没有登记 bot 的文件夹时日报没有这一节。 */
  bots?: Pick<BotArchive, 'list' | 'alerts'>
  /** 平台进度（add-platform-progress D3）：[from, to) 里有过的、或此刻还没好的，连续半小时以上没读成。 */
  progress?: {
    alerts(o: { from: number; to: number; now: number }): Promise<ProgressAlert[]>
    /** 只用来看有没有登记：平台上的事不进日报。 */
    view(): Promise<Pick<ProgressView, 'bots' | 'registrations_unreadable'>>
  }
  /** 工作流：在等本人的，一次运行算一件；不给时没有这一项。 */
  flows?: Pick<FlowService, 'waitingRuns'>
  /** 自己开始的做法里没开成的、没按预期走完的；不给时没有这一项。 */
  every?: Pick<FlowRuntime, 'everyTrouble' | 'titles'>
  /** 已登记密钥值的替换函数：标题和提问从账本现取，按现在的名单再遮一遍。缺省只用进程里注册的名单。 */
  registeredSecrets?: RegisteredSecrets
  /** 自动写入还没试完的知识修改：条目与待批条数都先不算（add-knowledge-evolution D6）。 */
  held?: (itemId: string) => boolean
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
  /** 日报里自动完成的任务的标题，按编号现取，不写进日报（add-auto-accept D6）；网页与接口共用。 */
  taskTitles(report: DailyReport | null): Record<string, string>
  /** 日报里没等到回答就自动完成的任务：最后一问与一共几问，同样现取。 */
  taskQuestions(report: DailyReport | null): Record<string, ReportTaskQuestion>
  /** 日报里自动生效的知识修改：标题与谁提的，同样现取（add-knowledge-evolution D9）。 */
  knowledgeChanges(report: DailyReport | null): Promise<Record<string, ReportKnowledgeChange>>
  /** 日报里自己开始的做法的标题，按页的文件名，同样现取；读不到的不写。 */
  playbookTitles(report: DailyReport | null): Promise<Record<string, string>>
  /** 关账本前等已触发的日报完成。 */
  drain(): Promise<void>
}

const DAY_MS = 24 * 60 * 60 * 1000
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
  const hide = (text: string) => hideSecrets(text, o.registeredSecrets ?? NO_REGISTERED_SECRETS)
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

  /**
   * 从 `from` 起 bot 存档里要留意的异常。没有登记 bot 的文件夹时为 undefined（日报没有这一节）；读不出为 null，
   * 日报照常生成，写明没读到。
   */
  async function botAlerts(w: Window, from: number): Promise<BotAlert[] | null | undefined> {
    if (!o.bots) return undefined
    try {
      const listed = await o.bots.list()
      // 只看平台进度的没有存档。写坏了、看不出有没有文件夹的照旧算，由下面报读不出。
      if (
        listed.ok &&
        listed.data.bots.every((b) => b.bot.root === undefined) &&
        listed.data.invalid.every((b) => b.progress === 'only')
      )
        return undefined
      const alerts = listed.ok
        ? await o.bots.alerts({ from, to: Math.min(w.day_end, w.now), now: w.now })
        : listed
      if (alerts.ok) return alerts.data
      o.logger?.warn('日报没读到 bot 的存档', { code: alerts.error.code })
    } catch {
      o.logger?.warn('日报读 bot 的存档出错')
    }
    return null
  }

  /**
   * 入账的日报接着上一份读到了存档的日报往后算：中间缺了几天、或上一次没读到时，那几天存下的版本也看到。
   * 从来没读到过时，从最早那份没读到的日报那天算起。
   */
  function botsSince(w: Window): number {
    const dayOf = (date: string, days: number) =>
      startOfLocalDay(Date.parse(`${date}T12:00:00`), days)
    const previous = ledger.latestBotsReport(w.date)
    if (previous !== null) return Math.min(w.day_start, dayOf(previous.date, 1))
    const unread = ledger.firstUnreadBotsReport(w.date)
    return unread === null ? w.day_start : dayOf(unread, 0)
  }

  /** 接着上一份日报的日期往后算：中间缺了几天时，那几天的故障也提到。 */
  function progressSince(w: Window): number {
    const last = ledger.latestDailyReport()?.date
    return last === undefined || last >= w.date
      ? w.day_start
      : Math.min(w.day_start, startOfLocalDay(Date.parse(`${last}T12:00:00`), 1))
  }

  async function prepare(w: Window, botsFrom: number, progressFrom: number) {
    const listedRaw = await listing()
    const listed = await sourceInputs(w, listedRaw)
    const snapshot = await headSnapshot()
    const issues = await knowledgeIssues(w, snapshot)
    const bots = await botAlerts(w, botsFrom)
    const progress = await o.progress?.alerts({
      from: progressFrom,
      to: Math.min(w.day_end, w.now),
      now: w.now,
    })
    const platforms = o.progress !== undefined && hasProgressSources(await o.progress.view())
    return { listed, issues, listedRaw, snapshot, bots, progress, platforms }
  }
  /**
   * 自动生效一段（add-knowledge-evolution D9）：只读账本。生效与退回几条按这一天算；开没开、攒到哪了是此刻的，
   * 上一份日报之后停用的都写。达标每一轮只提醒一次。从没用到过时没有这一段。
   */
  function knowledgeAuto(w: Window, lastReport: number): ReportKnowledgeAuto | undefined {
    const [from, to] = [iso(w.day_start), iso(Math.min(w.day_end, w.now))]
    const applied = ledger
      .eventsBetween('suggestion.auto_approved', from, to, 1_000_000)
      .map((e) => (e.payload as { id: string }).id)
      .reverse()
    const s = ledger.autoApplyStatus(new Date(w.now))
    const stopped = ledger.autoApplyStoppedSince(lastReport)
    const base = {
      applied: { count: applied.length, suggestions: applied.slice(0, REPORT_AUTO_APPLIED_MAX) },
      reverted: ledger.eventsBetween('suggestion.reverted', from, to, 1_000_000).length,
      ...(stopped.length === 0 ? {} : { stopped }),
    }
    if (s.state === 'on') return { ...base, state: 'on', recent: s.recent }
    if (s.judged === 0 && s.last_off === null && applied.length + base.reverted === 0)
      return undefined
    return {
      ...base,
      state: 'trial',
      judged: s.judged,
      wrong: s.wrong,
      missing: s.missing,
      ...(s.ready && !ledger.autoApplyReadyTold() ? { ready: true as const } : {}),
    }
  }

  // 从取上一份知识统计到入账不再让出执行权。
  function compose(
    w: Window,
    { listed, issues, bots, progress, platforms }: Awaited<ReturnType<typeof prepare>>,
    outcomes: readonly ReportOutcomeRow[] = [],
  ) {
    const end = Math.min(w.day_end, w.now)
    const store = o.observations?.() ?? null
    const open = ledger
      .listInboxItems({ state: 'open', limit: 100_000 })
      .filter((i) => !o.held?.(i.id))
    // 上一份日报之后才建的条目算新出现：只有它们让日报要看一眼，列出时也排在前面，不会被条数上限挤掉。
    const lastReport = ledger.latestEvent(undefined, 'report.daily')?.seq ?? 0
    const auto = knowledgeAuto(w, lastReport)
    const isNew = (i: InboxItemView) => Number.parseInt(i.short_id, 36) > lastReport
    // 只进日报的条目。日报自己的不算；成效的只给本人，另写在成效一段里（reportItemOutcomes）；
    // 对话的也只给本人，留在收件箱里；工作流的照写。
    const digest = open
      .filter(
        (i) =>
          i.level === 'digest' &&
          i.source !== 'digest' &&
          (i.source === 'flow' || !ownerOnlyInboxItem(i)),
      )
      .sort((a, b) => Number(isNew(b)) - Number(isNew(a)))
    const quietTasks = digest.filter((i) => i.source === 'task')
    const quietPicks = digest.filter((i) => i.source === 'pick')
    const sectioned = new Set([...quietTasks, ...quietPicks])
    const quietOthers = digest.filter((i) => !sectioned.has(i))
    const { basis_kinds, ...tasks } = ledger.dailyTaskCounts(iso(w.day_start), iso(end))
    const runs = o.flows?.waitingRuns(null) ?? []
    // 已经算在那次运行里的，不再单独算。
    const inRun = new Set(runs.flatMap((r) => r.tasks))
    // 不用本人看、只在等中枢查完的不算（add-auto-accept D6）。
    const verifying = ledger
      .listTasks({ status: 'verifying', trial: 'exclude', limit: -1 })
      .filter((task) => isWaitingHumanStage(readTaskStage(ledger, task)))
    const questions = ledger
      .listTasks({ status: 'blocked', trial: 'exclude', limit: -1 })
      .filter((task) => !inRun.has(task.id))
    const unclaimed = open.filter((i) => i.source === 'pick' && !inRun.has(i.task_id ?? ''))
    const decideItems = open.filter((i) => i.level === 'decide')
    const every =
      o.every?.everyTrouble({ date: w.date, from: w.day_start, to: w.day_end, now: w.now }) ?? []
    // 下面写进日报的每一条、每一个数，是从哪几种来源的任务和提醒来的（add-flows D11）。
    const counted = new Set([
      ...basis_kinds,
      ...(runs.length + every.length > 0 ? (['flow'] as const) : []),
      ...[...verifying, ...questions].flatMap(basisKindsOf),
      ...[...digest, ...unclaimed, ...decideItems].flatMap((i) => itemBasisKinds(ledger, i)),
    ])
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
      tasks,
      basis_kinds: TASK_BASIS_KINDS.filter((kind) => counted.has(kind)),
      waiting: {
        verifying: verifying.length,
        questions: questions.length,
        suggestions: ledger
          .listSuggestions({ state: 'pending' })
          .filter((s) => !o.held?.(suggestionItemId(s.id))).length,
        unclaimed: unclaimed.length,
        ...(runs.length > 0 ? { runs: runs.length } : {}),
      },
      other: {
        quiet_blocked: quietTasks.length,
        quiet_pickups: quietPicks.length,
        ...(quietOthers.length > 0 ? { quiet_others: quietOthers.length } : {}),
        decide_items: decideItems.length,
      },
      digest_items: digest.filter(isNew).length,
      // 新出现的知识问题与这一天之前最近一份有知识统计的日报比（中间缺几天也一样）。
      ...(issues === undefined
        ? {}
        : {
            knowledge: {
              issues,
              previous: ledger.latestKnowledgeReport(w.date)?.knowledge ?? null,
            },
          }),
      ...(auto === undefined ? {} : { knowledge_auto: auto }),
      ...(bots === undefined
        ? {}
        : { bots: { alerts: bots, previous: ledger.latestBotsReport(w.date)?.bots ?? null } }),
      ...(progress === undefined
        ? {}
        : { progress: { alerts: progress, previous: ledger.latestProgressKeys(w.date) } }),
      platform_progress: platforms,
      every,
      outcomes,
    })
    return {
      report,
      open,
      quietTasks,
      quietPicks,
      quietOthers,
    }
  }

  /** 条目正文：日报本身，再附上原摘要列出的那几段（标题与正文都经出口函数）。 */
  function itemBody(
    c: ReturnType<typeof compose>,
    pages: ReadonlyMap<string, string>,
    max: number,
  ): string {
    // 成效只在所有原有段落之后追加一次，避免挤掉任务和巡检内容。bot 的存档只写有几个要看一眼（会推送出去），
    // 放在日报前面：正文太长时从后面截。
    const { outcomes: _outcomes, bots: _bots, progress: _progress, ...r } = c.report
    const notices = [reportBotsNotice(c.report), reportProgressNotice(c.report.progress)].filter(
      (n) => n !== null,
    )
    const exit = (i: InboxItemView) =>
      exitInboxItem({ kind: 'other' }, i, ledger.inboxItemProvenance(i.id))
    const sections: { title: string; rows: string[]; total: number; shown: number }[] = []
    const section = (title: string, items: readonly InboxItemView[]) => {
      if (!items.length) return
      const rows = items
        .slice(0, REPORT_REMINDER_LIMIT)
        .map(exit)
        .map((i) => `- ${i.title}`)
      sections.push({ title, rows, total: items.length, shown: 0 })
    }
    section(`没人来领或没来取、只进日报的任务 ${c.quietPicks.length} 个：`, c.quietPicks)
    section(`只进日报的卡住任务 ${c.quietTasks.length} 个：`, c.quietTasks)
    section(`只进日报的其他提醒 ${c.quietOthers.length} 条：`, c.quietOthers)
    // 先为每类的条数和省略提示留位置，再轮流放标题，避免前一类挤掉后面的整段。
    const more = (n: number) => (n ? `\n- ……另有 ${n} 项` : '')
    const reserve = sections.reduce((n, s) => n + 2 + s.title.length + more(s.total).length, 0)
    const link = `详细内容：raindown report show --date ${r.date}，或网页日报页 /ui/reports/${r.date}`
    const header = [link, ...notices, renderDailyReport(r, { pages })].join('\n\n')
    const limit = max - reserve
    const base =
      header.length <= limit ? header : `${header.slice(0, header.lastIndexOf('\n', limit - 2))}\n…`
    let left = limit - base.length
    for (let i = 0; i < REPORT_REMINDER_LIMIT; i++) {
      for (const s of sections) {
        const row = s.rows[i]
        if (!row || s.shown !== i) continue
        const remaining = s.total - i
        const room = left + more(remaining).length - more(remaining - 1).length - 1
        // 重试正文很长时至少保留标题。
        if (row.length > room && (!row.includes('\n') || row.indexOf('\n') + 2 > room)) continue
        const shown = clipWhole(row, room)
        s.rows[i] = shown
        left = room - shown.length
        s.shown++
      }
    }
    return [
      base,
      ...sections.map(
        (s) => [s.title, ...s.rows.slice(0, s.shown)].join('\n') + more(s.total - s.shown),
      ),
    ].join('\n\n')
  }

  /** 只进日报的成效提醒的标题：已经开着的（这一批要关的除外）加这一批新开的"没能生效"；这一批判出的另有整行。 */
  function quietOutcomeTitles(open: readonly InboxItemView[], batch: readonly EventInput[]) {
    const closing = new Set(
      batch.flatMap((d) => (d.type === 'inbox.item_closed' ? [d.payload.item_id] : [])),
    )
    return [
      ...batch.flatMap((d) =>
        d.type === 'inbox.item_created' &&
        d.payload.level === 'digest' &&
        d.payload.item_id.startsWith('ocx.')
          ? [d.payload.title]
          : [],
      ),
      ...open
        .filter((i) => i.source === 'outcome' && i.level === 'digest' && !closing.has(i.id))
        .map((i) => i.title),
    ]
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
    const inputs = await prepare(w, botsSince(w), progressSince(w))
    const titleOf = await o.every?.titles.fresh()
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
      drafts.push(
        inboxItemCreated(ledger, {
          payload: {
            item_id: reportItemId(w.date),
            source: 'digest',
            source_ref: w.date,
            title: clipText(
              `日报 ${w.date}：有 ${report.attention_reasons.length} 件事要看一眼`,
              INBOX_TITLE_MAX,
            ),
            body: reportItemOutcomes(
              (max) => itemBody(c, new Map(titlesIn(report, titleOf)), max),
              REPORT_OUTCOMES_HEADING,
              outcomes.judged,
              w.date,
              quietOutcomeTitles(c.open, outcomes.items),
            ),
          },
        }),
      )
      // 之前的日报条目（含升级前的旧摘要）被这一份取代。
      for (const prev of c.open.filter(
        (i) => i.source === 'digest' && (!i.id.startsWith('rpt.') || i.id < reportItemId(w.date)),
      )) {
        drafts.push({
          type: 'inbox.item_closed',
          payload: { item_id: prev.id, reason: 'superseded' },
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

  /** 日报里写到的几页各叫什么；读不到的不在里面。 */
  const titlesIn = (
    report: DailyReport | null,
    titleOf: ((page: string) => string | undefined) | undefined,
  ): [string, string][] =>
    [...new Set((report?.every?.rows ?? []).map((e) => e.page))].flatMap((page) => {
      const title = titleOf?.(page)
      return title === undefined
        ? []
        : [[page, shownLine(title, Number.POSITIVE_INFINITY, hide)] as [string, string]]
    })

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
      return compose(w, await prepare(w, w.day_start, w.day_start)).report
    },
    stored: (date) => ledger.dailyReport(date),
    latest: () => ledger.latestDailyReport(),
    taskTitles: (report) =>
      Object.fromEntries(
        (report?.tasks.auto_accepted?.tasks ?? []).flatMap((id) => {
          const task = ledger.getTask(id)
          const title = task?.contract.goal.trim().split('\n', 1)[0] ?? ''
          return task ? [[id, shownLine(title, Number.POSITIVE_INFINITY, hide)]] : []
        }),
      ),
    taskQuestions: (report) =>
      Object.fromEntries(
        (report?.tasks.auto_accepted?.unanswered ?? []).flatMap(({ task, seq }) => {
          const events = ledger.taskEvents(task)
          const end = events.find((e) => e.seq > seq && e.type === 'task.auto_accepted')?.seq
          const asked = questionsWithoutAnswer(events, end)
          const last = asked.at(-1)
          if (last === undefined) return []
          const external = last.payload.provenance !== undefined
          const text = last.payload.question?.text ?? last.payload.message
          return [
            [
              task,
              {
                text: shownLine(text, QUESTION_TEXT_MAX, hide),
                count: asked.length,
                external,
              },
            ],
          ]
        }),
      ),
    async playbookTitles(report) {
      if (report?.every === undefined) return {}
      return Object.fromEntries(titlesIn(report, await o.every?.titles.fresh()))
    },
    async knowledgeChanges(report) {
      const ids = report?.knowledge?.auto?.applied.suggestions ?? []
      if (ids.length === 0) return {}
      const roles = o.home ? (await listPrincipals(o.home)).entries : []
      const names = new Map(
        roles.flatMap((e) => (e.ok ? [[e.principal.id, e.principal.name]] : [])),
      )
      const line = (text: string) => shownLine(text, Number.POSITIVE_INFINITY, hide)
      return Object.fromEntries(
        ids.flatMap((id) => {
          const s = ledger.getSuggestion(id)
          if (s?.payload.kind !== 'kb_diff') return []
          const header = parseFrontmatter(s.payload.kb_diff.after)
          const title = header.ok ? header.data.data.title : undefined
          return [
            [
              id,
              {
                title: line(typeof title === 'string' ? title : s.payload.kb_diff.path),
                by: line(names.get(s.by) ?? s.by),
              },
            ],
          ]
        }),
      )
    },
    drain: async () => {
      await chain
    },
  }
}
