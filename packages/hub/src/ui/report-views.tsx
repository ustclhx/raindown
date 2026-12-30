import {
  type DailyReport,
  type DailyReportSource,
  type OutcomeSummaryView,
  REPORT_AUTO_PAGE_TEXT,
  REPORT_BOTS_PAGE_TEXT,
  REPORT_DIRECTORY_UNAVAILABLE_TEXT,
  REPORT_KNOWLEDGE_PATROL_TEXT,
  type ReportKnowledgeChange,
  type ReportTaskQuestion,
  reportAllClear,
  reportAutoAccepted,
  reportAutoApplied,
  reportAutoLines,
  reportBotLines,
  reportBotsHeadline,
  reportBotWho,
  reportEveryLines,
  reportHeadline,
  reportInvalidSourceText,
  reportKnowledgeLine,
  reportPatrolOf,
  reportQuestionText,
  reportSourceNotes,
  reportSourceSummary,
  reportTailLines,
  reportUnansweredNote,
} from '@raindown/core'
import {
  Alert,
  ButtonLink,
  EmptyState,
  ItemRow,
  ItemRows,
  MetaLine,
  PageBody,
  PageHeader,
  Section,
  sectionCrumb,
  TextLink,
} from '@raindown/ui'
import type { FC, ReactNode } from 'react'
import { BOTS_ANCHOR, botHref } from './bot-views.tsx'
import { proposedBy } from './knowledge-views.tsx'
import { ReportOutcomes } from './outcome-views.tsx'
import { KB_AUTO, KB_PATROL } from './page.tsx'
import { ReportProgressLines } from './progress-views.tsx'
import type { ProjectNames } from './project-names.ts'
import { SitePage } from './shell.tsx'
import { MissingPage, Quiet } from './source-parts.tsx'
import { reportAnchor, sourceHref } from './source-views.tsx'
import { suggestionHref } from './suggestion-views.tsx'
import { external, taskHref } from './task-shared.tsx'

/**
 * 日报页 `/ui/reports/<日期>`（add-observations-and-triage D16、D18）：先是总的一句，再是自动完成的和成效，
 * 然后是任务、知识和 bot，最后按项目列数据源。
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
  /** 自己开始的做法的标题，按页的文件名；取不到的写文件名。 */
  pages: ReadonlyMap<string, string>
  /** 没等到回答就自动完成的任务的那一问。 */
  questions: ReadonlyMap<string, ReportTaskQuestion>
  /** 自动生效的知识修改的标题与谁提的（按编号）。 */
  changes: ReadonlyMap<string, ReportKnowledgeChange>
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

/** 一个数据源这一天的情况：写现在的名字；已删或读不出（没有名字）时只写标识。 */
const SourceDay: FC<{ s: DailyReportSource; date: string; name: string | undefined }> = ({
  s,
  date,
  name,
}) => {
  const failed = hasFailures(s)
  const summary = reportSourceSummary(s)
  const notes = reportSourceNotes(s, date)
  return (
    <ItemRow
      data-source={s.id}
      data-kind={s.kind}
      data-state={failed ? 'failing' : undefined}
      href={sourceHref(s.id)}
      title={name ?? s.id}
      problem={failed ? summary : undefined}
      meta={<MetaLine more={[KIND_TEXT[s.kind]]} />}
    >
      {failed && notes.length === 0 ? null : (
        <>
          {failed ? null : <p>{summary}</p>}
          {notes.map((line) => (
            <p key={line}>{line}</p>
          ))}
        </>
      )}
    </ItemRow>
  )
}

const ReportBody: FC<{ model: ReportPageModel; report: DailyReport }> = ({ model, report: r }) => {
  const head = reportHeadline(r, { undated: true })
  const directoryUnavailable = r.insufficient && !r.sources.some((s) => s.insufficient)
  const clear = reportAllClear(r)
  return (
    <>
      <div data-section="summary" data-all-clear={clear ? 'true' : undefined}>
        <Alert variant={clear ? 'done' : r.attention ? 'waiting' : 'info'} title={head.text}>
          {head.reasons.length > 0 || directoryUnavailable ? (
            <>
              {head.reasons.length > 0 ? (
                <ul data-reasons="" className="flex list-disc flex-col gap-1 pt-1 pl-4">
                  {head.reasons.map((x) => (
                    <li key={x}>{x}</li>
                  ))}
                </ul>
              ) : null}
              {directoryUnavailable ? (
                <p data-directory-unavailable="">{REPORT_DIRECTORY_UNAVAILABLE_TEXT}</p>
              ) : null}
            </>
          ) : null}
        </Alert>
      </div>

      <EveryTrouble report={r} projects={model.projects} pages={model.pages} />
      <AutoAccepted report={r} titles={model.titles} questions={model.questions} />
      <AutoApplied report={r} changes={model.changes} />
      <ReportOutcomes rows={r.outcomes ?? []} views={model.outcomes} />

      <Section title="任务、知识和 bot" data-section="tail">
        <div className="flex flex-col gap-3 text-body wrap-anywhere">
          {reportTailLines(r, null).map((line) => (
            <p key={line}>{line}</p>
          ))}
          <KnowledgeLine report={r} />
          <AutoLines report={r} />
          <BotsLines report={r} />
          <ReportProgressLines report={r} />
        </div>
      </Section>

      {r.invalid_sources.length > 0 ? (
        <Section title="设置读不出来的数据源" data-section="invalid-sources">
          <ItemRows>
            {r.invalid_sources.map((id) => (
              <ItemRow
                key={id}
                data-invalid-source={id}
                href={sourceHref(id)}
                title={model.names.get(id) ?? id}
                problem={reportInvalidSourceText({ today: model.today })}
              />
            ))}
          </ItemRows>
        </Section>
      ) : null}

      {byProject(r.sources).map(([ref, rows]) => (
        <Section
          key={ref}
          id={reportAnchor(ref)}
          data-project={ref}
          title={model.projects.of(ref)}
          action={
            <span className="text-note text-muted-foreground">
              {new Set(rows.map((s) => s.id)).size} 个数据源
            </span>
          }
        >
          <ItemRows>
            {rows.map((s) => (
              <SourceDay
                key={`${s.id}/${s.kind}`}
                s={s}
                date={r.date}
                name={model.names.get(s.id)}
              />
            ))}
          </ItemRows>
        </Section>
      ))}
    </>
  )
}

/** 到点自己开始的做法里没开成的、没按预期走完的（add-playbook-flows F5、F6）；都正常时不写。 */
const EveryTrouble: FC<{
  report: DailyReport
  projects: ProjectNames
  pages: ReportPageModel['pages']
}> = ({ report, projects, pages }) => {
  const lines = reportEveryLines(report, { project: (ref) => projects.of(ref), pages })
  if (lines.length === 0) return null
  return (
    <Section title="到点自己开始的做法" data-section="every">
      <div className="flex flex-col gap-3 text-body wrap-anywhere">
        {lines.map((line) => (
          <p key={line}>{line}</p>
        ))}
      </div>
    </Section>
  )
}

/** 自动完成的任务（add-auto-accept D6）：几张，逐张列标题和入口，在任务页退回；一张都没有时不写。 */
const AutoAccepted: FC<{
  report: DailyReport
  titles: ReadonlyMap<string, string>
  questions: ReadonlyMap<string, ReportTaskQuestion>
}> = ({ report, titles, questions }) => {
  const auto = reportAutoAccepted(report)
  if (auto === null) return null
  return (
    <Section title={`自动完成 ${auto.count} 张`} data-report-auto={String(auto.count)}>
      <Quiet>没有经过你确认。发现不对，打开任务看现在的状态，能退回的写明原因退回。</Quiet>
      <ItemRows>
        {auto.tasks.map((id) => (
          <ItemRow key={id} href={taskHref(id)} title={titles.get(id) || id}>
            <Unanswered note={reportUnansweredNote(report, id)} id={id} q={questions.get(id)} />
          </ItemRow>
        ))}
      </ItemRows>
      {auto.more > 0 ? <Quiet>还有 {auto.more} 张没列出。</Quiet> : null}
    </Section>
  )
}

/** 自动生效的知识修改（add-knowledge-evolution D9）：逐条列标题、谁提的和入口，点进去看改了什么、能退回。 */
const AutoApplied: FC<{
  report: DailyReport
  changes: ReadonlyMap<string, ReportKnowledgeChange>
}> = ({ report, changes }) => {
  const auto = reportAutoApplied(report)
  if (auto === null) return null
  return (
    <Section title={`自动生效的知识修改 ${auto.count} 条`} data-report-applied={auto.count}>
      <Quiet>没有经过你确认。点进去看改了什么，不对就退回。</Quiet>
      <ItemRows>
        {auto.suggestions.map((id) => {
          const c = changes.get(id)
          return (
            <ItemRow
              key={id}
              href={suggestionHref(id)}
              title={c?.title ?? id}
              meta={c ? <MetaLine who={proposedBy(c.by)} /> : undefined}
            />
          )
        })}
      </ItemRows>
      {auto.more > 0 ? <Quiet>还有 {auto.more} 条没列出。</Quiet> : null}
    </Section>
  )
}

/** 自动生效开没开、攒到哪了、退回几条：说法取自核心，去哪开启那半句换成链接。 */
const AutoLines: FC<{ report: DailyReport }> = ({ report }) =>
  reportAutoLines(report).map((line) => {
    const linked = line.endsWith(REPORT_AUTO_PAGE_TEXT)
    return (
      <p key={line} data-report-auto-apply="">
        {linked ? line.slice(0, -REPORT_AUTO_PAGE_TEXT.length) : line}
        {linked ? <TextLink href={KB_AUTO}>去知识页开启</TextLink> : null}
      </p>
    )
  })

/** bot 提过问、没等到回答就交了的那句注明和那一问。 */
const Unanswered: FC<{ note: string | null; id: string; q: ReportTaskQuestion | undefined }> = ({
  note,
  id,
  q,
}) =>
  note === null ? null : (
    <div data-report-unanswered={id} className="text-waiting-text">
      {note}
      {q === undefined ? null : q.external ? (
        external(true, <p>{reportQuestionText(q)}</p>)
      ) : (
        <>：{reportQuestionText(q)}</>
      )}
    </div>
  )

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
        <TextLink href={KB_PATROL}>查看现在需要整理的内容</TextLink>。
      </p>
    )
  }
  const listed = line.endsWith(REPORT_KNOWLEDGE_PATROL_TEXT)
  const truncated = reportPatrolOf(report)?.truncated === true
  // 末句换成链接（日报正文里那半句是给命令行看的）。
  const tail = truncated ? TRUNCATED_TAIL : listed ? REPORT_KNOWLEDGE_PATROL_TEXT : ''
  return (
    <p data-report-knowledge={truncated ? 'truncated' : listed ? 'listed' : 'clear'}>
      {tail && line.endsWith(tail) ? line.slice(0, -tail.length) : line}
      {truncated ? (
        <>
          <TextLink href={KB_PATROL}>请到知识页“需要整理”查看</TextLink>。
        </>
      ) : listed ? (
        <TextLink href={KB_PATROL}>具体是哪些，到知识页“需要整理”看</TextLink>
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
        {linked ? <TextLink href={BOTS_ANCHOR}>去“bot 的存档”看</TextLink> : null}
      </p>
      {lines.length > 0 ? (
        <ul className="flex list-disc flex-col gap-1 pt-1 pl-4">
          {lines.map((line, i) => {
            const alert = report.bots?.read ? report.bots.new[i] : undefined
            const who = alert ? reportBotWho(alert) : ''
            return (
              <li key={line}>
                {alert ? <TextLink href={botHref(alert.bot)}>{who}</TextLink> : null}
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

const DayLink: FC<{ date: string; day: 'prev' | 'next'; children: ReactNode }> = ({
  date,
  day,
  children,
}) => (
  <ButtonLink href={`/ui/reports/${date}`} data-day={day}>
    {children}
  </ButtonLink>
)

export const ReportPage: FC<{ model: ReportPageModel }> = ({ model }) => (
  <SitePage
    current="reports"
    title={model.date}
    tabTitle={`${model.date} 日报`}
    crumbs={[sectionCrumb('reports')]}
    actions={
      <>
        {model.prev ? (
          <DayLink date={model.prev} day="prev">
            前一天
          </DayLink>
        ) : null}
        {model.next ? (
          <DayLink date={model.next} day="next">
            后一天
          </DayLink>
        ) : null}
      </>
    }
  >
    <PageBody>
      <PageHeader title={`${model.date} 日报${model.today ? '（今天到现在）' : ''}`} />
      {model.report ? (
        <ReportBody model={model} report={model.report} />
      ) : (
        <EmptyState
          kind="empty"
          data-empty="report"
          title="这一天没有日报"
          action={
            model.latest ? (
              <ButtonLink href={`/ui/reports/${model.latest}`}>
                看最近的一份（{model.latest}）
              </ButtonLink>
            ) : null
          }
        >
          每天 {model.reportTime} 生成前一天的日报。
        </EmptyState>
      )}
    </PageBody>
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
  <MissingPage
    current="reports"
    title="找不到这份日报"
    code="invalid_arguments"
    what="网址里的日期不对"
    href="/ui/reports"
    go="打开最近的日报"
  >
    日期要写成 2026-12-22 这样。
  </MissingPage>
)
