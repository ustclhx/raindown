import {
  type DailyReport,
  type DailyReportSource,
  type OutcomeSummaryView,
  REPORT_BOTS_PAGE_TEXT,
  REPORT_DIRECTORY_UNAVAILABLE_TEXT,
  REPORT_KNOWLEDGE_PATROL_TEXT,
  type ReportTaskQuestion,
  reportAllClear,
  reportAutoAccepted,
  reportBotLines,
  reportBotsHeadline,
  reportBotWho,
  reportHeadline,
  reportInvalidSourceText,
  reportKnowledgeLine,
  reportQuestionText,
  reportSourceNotes,
  reportSourceSummary,
  reportTailLines,
  reportUnansweredNote,
} from '@raindown/core'
import { EmptyState, PageBody, sectionCrumb } from '@raindown/ui'
import type { FC } from 'react'
import { BOTS_ANCHOR, botHref } from './bot-views.tsx'
import { ReportOutcomes } from './outcome-views.tsx'
import { KB_PATROL } from './page.tsx'
import { ReportProgressLines } from './progress-views.tsx'
import type { ProjectNames } from './project-names.ts'
import { SitePage } from './shell.tsx'
import { reportAnchor, sourceHref } from './source-views.tsx'
import { external, taskHref } from './task-shared.tsx'

/**
 * 日报页 `/ui/reports/<日期>`（add-observations-and-triage D16、D18）：按项目分节显示程序算出的日报。
 *
 * 文字全部取自核心的日报函数（`reportHeadline`、`reportSourceSummary` 等），与收件箱条目、
 * `raindown report show` 同一套说法；页面只负责分节和链接。日报里没有外部原文（只有计数、编号、时间段和对象摘要）。
 */

export interface ReportPageModel {
  date: string
  /** 今天：现算到此刻，不入账。 */
  today: boolean
  report: DailyReport | null
  prev: string | null
  /** 后一天；已经是今天时为 null。 */
  next: string | null
  /** 这一天没有日报时，最近的一份在哪天。 */
  latest: string | null
  /** 每天算日报的钟点 `HH:MM`。 */
  reportTime: string
  projects: ProjectNames
  /** 数据源现在的名字（按标识）；已删或设置读不出的不在里面，页面只写标识。 */
  names: ReadonlyMap<string, string>
  /** 自动完成的任务标题（按编号）；取不到的只写编号。 */
  titles: ReadonlyMap<string, string>
  /** 没等到回答就自动完成的任务的那一问。 */
  questions: ReadonlyMap<string, ReportTaskQuestion>
  /** 这份日报成效一节里每一份的成效记录（按编号；找不到的只写日报里的标题与结论）。 */
  outcomes: ReadonlyMap<string, OutcomeSummaryView>
}

const KIND_TEXT = { probe: '探测', push: '推送' } as const

/** 这一行有失败次数（计划、手动或收到的失败）：用和项目页一样的失败颜色。 */
const hasFailures = (s: DailyReportSource) =>
  s.kind === 'probe' ? s.planned.fail + s.manual.fail > 0 : s.pushed.fail > 0

/** 按项目分组；同一数据源当天换过采集方式时有两行，个数按标识算。 */
function byProject(sources: readonly DailyReportSource[]): [string, DailyReportSource[]][] {
  const groups = new Map<string, DailyReportSource[]>()
  for (const s of sources) groups.set(s.workspace, [...(groups.get(s.workspace) ?? []), s])
  return [...groups].sort(([a], [b]) => a.localeCompare(b))
}

/** 数据源写现在的名字，后面小字带标识；已删或读不出（没有名字）时只写标识。 */
const SourceLabel: FC<{ id: string; names: ReadonlyMap<string, string> }> = ({ id, names }) => {
  const name = names.get(id)
  return name === undefined ? (
    <a href={sourceHref(id)}>{id}</a>
  ) : (
    <>
      <a href={sourceHref(id)}>{name}</a> <span className="sid">标识 {id}</span>
    </>
  )
}

const ReportBody: FC<{ model: ReportPageModel; report: DailyReport }> = ({ model, report: r }) => {
  const head = reportHeadline(r, { today: model.today })
  const directoryUnavailable = r.insufficient && !r.sources.some((s) => s.insufficient)
  return (
    <>
      <section data-section="summary" data-all-clear={reportAllClear(r) ? 'true' : undefined}>
        <p className="report-headline">{head.text}</p>
        {head.reasons.length > 0 ? (
          <ul data-reasons>
            {head.reasons.map((x) => (
              <li key={x}>{x}</li>
            ))}
          </ul>
        ) : null}
        {directoryUnavailable ? (
          <p data-directory-unavailable>{REPORT_DIRECTORY_UNAVAILABLE_TEXT}</p>
        ) : null}
      </section>

      {byProject(r.sources).map(([ref, rows]) => (
        <section key={ref} id={reportAnchor(ref)} data-project={ref}>
          <h2>{model.projects.of(ref)}</h2>
          <p className="meta">{new Set(rows.map((s) => s.id)).size} 个数据源</p>
          <ul className="samples">
            {rows.map((s) => (
              <li key={s.id} data-source={s.id} data-kind={s.kind}>
                <SourceLabel id={s.id} names={model.names} />
                <span
                  className={hasFailures(s) ? 'meta state' : 'meta'}
                  data-state={hasFailures(s) ? 'failing' : undefined}
                >
                  {KIND_TEXT[s.kind]} · {reportSourceSummary(s)}
                </span>
                {reportSourceNotes(s, r.date).map((line) => (
                  <span key={line} className="meta report-note">
                    {line}
                  </span>
                ))}
              </li>
            ))}
          </ul>
        </section>
      ))}

      {r.invalid_sources.length > 0 ? (
        <section data-section="invalid-sources">
          <h2>设置读不出来的数据源</h2>
          <ul>
            {r.invalid_sources.map((id) => (
              <li key={id} data-invalid-source={id}>
                <SourceLabel id={id} names={model.names} />：
                {reportInvalidSourceText({ today: model.today })}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section data-section="tail">
        <h2>自动化、任务和等你的事</h2>
        {reportTailLines(r, null).map((line) => (
          <p key={line}>{line}</p>
        ))}
        <AutoAccepted report={r} titles={model.titles} questions={model.questions} />
        <KnowledgeLine report={r} />
        <BotsLines report={r} />
        <ReportProgressLines report={r} />
      </section>

      <ReportOutcomes rows={r.outcomes ?? []} views={model.outcomes} />
    </>
  )
}

/** 自动完成的任务（add-auto-accept D6）：几张，逐张列标题和入口；一张都没有时不写。 */
const AutoAccepted: FC<{
  report: DailyReport
  titles: ReadonlyMap<string, string>
  questions: ReadonlyMap<string, ReportTaskQuestion>
}> = ({ report, titles, questions }) => {
  const auto = reportAutoAccepted(report)
  if (auto === null) return null
  return (
    <div data-report-auto={String(auto.count)}>
      <p>
        自动完成 {auto.count}{' '}
        张，没有经过你确认。发现不对，打开任务查看当前状态，可退回时请写明原因。
      </p>
      <ul>
        {auto.tasks.map((id) => {
          const note = reportUnansweredNote(report, id)
          const q = questions.get(id)
          return (
            <li key={id}>
              <a href={taskHref(id)}>{titles.get(id) || id}</a>
              {note === null ? null : (
                <div data-report-unanswered={id}>
                  {note}
                  {q === undefined ? null : q.external ? (
                    external(true, <p>{reportQuestionText(q)}</p>)
                  ) : (
                    <>：{reportQuestionText(q)}</>
                  )}
                </div>
              )}
            </li>
          )
        })}
      </ul>
      {auto.more > 0 ? <p>还有 {auto.more} 张没列出。</p> : null}
    </div>
  )
}

/**
 * 日报的"知识"一行（add-reviewed-knowledge D12）：各类问题的条数，链到知识页"需要整理"。说法取自核心同一个函数，
 * 只把末尾"到网页知识页看"那半句换成链接。这份日报没有知识统计时写"不知道"，不写成没有问题。
 */
export const KnowledgeLine: FC<{ report: DailyReport }> = ({ report }) => {
  const line = reportKnowledgeLine(report)
  if (line === null) {
    return (
      <p data-report-knowledge="unknown">
        知识库：这份日报没有统计知识库（当时读不到，或还没启用），不知道当时有没有问题。
        <a href={KB_PATROL}>查看现在需要整理的内容</a>。
      </p>
    )
  }
  const listed = line.endsWith(REPORT_KNOWLEDGE_PATROL_TEXT)
  const truncated = report.knowledge?.truncated === true
  // 末句换成链接（日报正文里那半句是给命令行看的）。
  const tail = truncated ? TRUNCATED_TAIL : listed ? REPORT_KNOWLEDGE_PATROL_TEXT : ''
  return (
    <p data-report-knowledge={truncated ? 'truncated' : listed ? 'listed' : 'clear'}>
      {tail && line.endsWith(tail) ? line.slice(0, -tail.length) : line}
      {truncated ? (
        <>
          <a href={KB_PATROL}>请到知识页“需要整理”查看</a>。
        </>
      ) : listed ? (
        <a href={KB_PATROL}>具体是哪些，到知识页“需要整理”看</a>
      ) : null}
    </p>
  )
}

/** 日报的"bot 的存档"一节（add-bot-archive D7）：说法取自核心，末句换成链接；没有这一节时不显示。 */
const BotsLines: FC<{ report: DailyReport }> = ({ report }) => {
  const head = reportBotsHeadline(report)
  if (head === null) return null
  const linked = head.endsWith(REPORT_BOTS_PAGE_TEXT)
  const lines = reportBotLines(report)
  return (
    <div data-report-bots={report.bots?.read ? 'read' : 'unread'}>
      <p>
        {linked ? head.slice(0, -REPORT_BOTS_PAGE_TEXT.length) : head}
        {linked ? <a href={BOTS_ANCHOR}>去“bot 的存档”看</a> : null}
      </p>
      {lines.length > 0 ? (
        <ul>
          {lines.map((line, i) => {
            const alert = report.bots?.read ? report.bots.new[i] : undefined
            const who = alert ? reportBotWho(alert) : ''
            return (
              <li key={line}>
                {alert ? <a href={botHref(alert.bot)}>{who}</a> : null}
                {line.slice(who.length)}
              </li>
            )
          })}
        </ul>
      ) : null}
    </div>
  )
}

/** 没列全时日报正文末尾的半句（网页换成链接）。 */
const TRUNCATED_TAIL = '请到知识页看。'

export const ReportPage: FC<{ model: ReportPageModel }> = ({ model }) => (
  <SitePage
    current="reports"
    title={model.date}
    tabTitle={`${model.date} 日报`}
    crumbs={[sectionCrumb('reports')]}
  >
    <div data-legacy="" className="task-page report-page" data-report={model.date}>
      <h1>
        {model.date} 日报{model.today ? '（今天到现在）' : ''}
      </h1>
      <p className="lead-actions report-days" data-report-days>
        {model.prev ? (
          <a className="btn secondary small" href={`/ui/reports/${model.prev}`} data-day="prev">
            前一天 {model.prev}
          </a>
        ) : null}
        {model.next ? (
          <a className="btn secondary small" href={`/ui/reports/${model.next}`} data-day="next">
            后一天 {model.next}
          </a>
        ) : null}
      </p>
      {model.report ? (
        <ReportBody model={model} report={model.report} />
      ) : (
        <section data-section="summary">
          <p className="empty-note" data-empty="report">
            这一天没有日报。每天 {model.reportTime}{' '}
            会算出前一天的一份；装好之前的日子，或者这一天的日报还没算出来时，就没有。
          </p>
          {model.latest ? (
            <p>
              <a href={`/ui/reports/${model.latest}`}>看最近的一份（{model.latest}）</a>
            </p>
          ) : null}
        </section>
      )}
    </div>
  </SitePage>
)

/** 一份日报都还没有时的日报页。 */
export const NoReportPage: FC<{ reportTime: string }> = ({ reportTime }) => (
  <SitePage current="reports" title="日报">
    <PageBody width="full">
      <EmptyState kind="empty" title="还没有日报">
        每天 {reportTime} 生成前一天的日报。
      </EmptyState>
    </PageBody>
  </SitePage>
)

export const ReportNotFoundPage: FC = () => (
  <SitePage
    current="reports"
    title="找不到"
    tabTitle="找不到这份日报"
    crumbs={[sectionCrumb('reports')]}
  >
    <div data-legacy="" className="task-page">
      <h1>找不到这份日报</h1>
      <div className="page-error" role="alert" data-error-code="invalid_arguments">
        <p>
          地址里的日期不对，要写成 2026-12-22 这样。请从日报页打开最近的一份，再翻到要看的那天。
        </p>
      </div>
      <p>
        <a href="/ui/reports">打开最近的日报</a>
      </p>
    </div>
  </SitePage>
)
