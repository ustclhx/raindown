import {
  CUT_ON_LABEL,
  CUT_REASON_WORDS,
  countWords,
  dateWords,
  INSUFFICIENT_NEXT_TEXT,
  MISSED_NEXT_TEXT,
  type OutcomeSummaryView,
  type OutcomesShowData,
  REPORT_OUTCOMES_HEADING,
  type ReportOutcomeRow,
  STOPPED_DAY_TEXT,
  totalsLabel,
  VERDICT_LABEL,
  withoutDate,
} from '@raindown/core'
import {
  Badge,
  ButtonLink,
  Disclosure,
  ItemRow,
  ItemRows,
  KeyValue,
  MetaLine,
  PageBody,
  PageHeader,
  Section,
  type Status,
  StatusBadge,
  sectionCrumb,
  TextLink,
} from '@raindown/ui'
import type { FC, ReactNode } from 'react'
import type { DecisionLine, DecisionPresence } from '../outcomes/preview.ts'
import { outcomePagePath, projectPagePath } from '../reports/outcomes.ts'
import { kbEntryHref, Time } from './page.tsx'
import { SitePage } from './shell.tsx'
import { MissingPage, Quiet } from './source-parts.tsx'
import { SUGGESTION_STATE_TEXT } from './suggestion-views.tsx'
import { webWording } from './wording.tsx'

/**
 * 决策成效的网页（add-decision-outcomes D8；task-board-web"项目页顶部的度量""成效页""从故障一路点到成效"）。
 *
 * 说法与数字全部来自 `hub/src/outcomes/present.ts`（`summaryOf`、`detailOf`）与 `core/src/outcomes/words.ts`，
 * 这里只排版、加链接；`webWording` 把命令行的叫法（"中枢"）换成网页的。结论三种除了颜色还各有文字小标，
 * "证据不足"用琥珀色，不和"未达标"的红色混。没记下的天不显示数字（占位的 0 不是实测）。
 */

/** 说明文档（第 8 节写）：怎么给决策写成效目标。 */
export const OUTCOMES_DOC = 'https://github.com/ustclhx/raindown/blob/main/docs/outcomes.md'

const taskHref = (id: string) => `/ui/tasks/${encodeURIComponent(id)}`
const suggestionHref = (id: string) => `/ui/suggestions/${encodeURIComponent(id)}`

/** 结论小标：达标、未达标、证据不足、观察中，各有文字，颜色只是辅助。 */
const VerdictTag: FC<{ o: Pick<OutcomeSummaryView, 'verdict' | 'late'> }> = ({ o }) => (
  <>
    <span className="verdict" data-verdict={o.verdict ?? 'pending'}>
      {o.verdict === undefined ? '观察中' : VERDICT_LABEL[o.verdict]}
    </span>
    {o.late ? (
      <span className="verdict" data-verdict="late">
        补判
      </span>
    ) : null}
  </>
)

const VERDICT: Record<NonNullable<OutcomeSummaryView['verdict']> | 'pending', Status> = {
  pending: 'observing',
  met: 'met',
  missed: 'missed',
  insufficient: 'insufficient',
}

/** 结论的角标；机器停过、晚了几天才判的另标"补判"。 */
const Verdict: FC<{ o: Pick<OutcomeSummaryView, 'verdict' | 'late'> }> = ({ o }) => (
  <>
    <span data-verdict={o.verdict ?? 'pending'}>
      <StatusBadge status={VERDICT[o.verdict ?? 'pending']} />
    </span>
    {o.late ? (
      <span data-verdict="late">
        <Badge>补判</Badge>
      </span>
    ) : null}
  </>
)

/** 列表里标题已经单独写了，成效目标那句去掉开头的"标题："。 */
const withoutTitle = (o: Pick<OutcomeSummaryView, 'title' | 'measure'>): string =>
  o.measure.startsWith(`${o.title}：`) ? o.measure.slice(o.title.length + 1) : o.measure

/** 结论那句话放在小标旁边时，去掉句首重复的"达标："。 */
const afterTag = (o: Pick<OutcomeSummaryView, 'verdict' | 'summary'>): string => {
  const s = webWording(o.summary)
  const head = o.verdict === undefined ? '' : `${VERDICT_LABEL[o.verdict]}：`
  return head && s.startsWith(head) ? s.slice(head.length) : s
}

// ---------- 项目页 ----------

/** 观察中的进度两半：前半"已统计 1/3 天"，后半有不完整的天时"已有 1 天数据不全，到期会判证据不足"（琥珀色）。 */
export interface OutcomeProgress {
  head: string
  warn: string | null
}

export interface ProjectOutcomeLine {
  view: OutcomeSummaryView
  /** "下次判定：12 月 23 日 08:30" */
  next: string
  progress: OutcomeProgress
}

const Progress: FC<{ p: OutcomeProgress; tail?: string }> = ({ p, tail }) => (
  <>
    {p.head}
    {tail ?? ''}
    {p.warn ? (
      <>
        ；
        <span className="outcome-warn" data-warn>
          {p.warn}
        </span>
      </>
    ) : null}
  </>
)

/** 进度：数据不全那半句用"要你注意"的颜色。 */
const ProgressText: FC<{ p: OutcomeProgress }> = ({ p }) => (
  <span data-progress="">
    {p.head}
    {p.warn ? (
      <>
        ；
        <span className="text-waiting-text" data-warn="">
          {p.warn}
        </span>
      </>
    ) : null}
  </span>
)

export interface ProjectOutcomesModel {
  /** 观察中的，判定日最近的在前（同一天按决策标识）。 */
  pending: ProjectOutcomeLine[]
  /** 最近 5 条已判的，新判的在前。 */
  judged: OutcomeSummaryView[]
  /** 按当前决策现算；读不到知识库或数据源目录时为 null。 */
  unfixable: DecisionLine[] | null
  toFix: DecisionLine[] | null
  /** "12 月 24 日 08:30 生效，最早第二天开始观察"。 */
  fixWhen: string
  /** 项目页的空状态。 */
  emptyText: string
}

/** 成效里的一组：小标题加列表。 */
const Group: FC<{ title: string; list: string; children: ReactNode }> = ({
  title,
  list,
  children,
}) => (
  <div className="flex flex-col gap-2 pt-1">
    <h3 className="text-body font-medium text-muted-foreground">{title}</h3>
    <ItemRows data-list={list}>{children}</ItemRows>
  </div>
)

export const ProjectOutcomes: FC<{ model: ProjectOutcomesModel }> = ({ model }) => {
  const unreadable = model.unfixable === null
  const unfixable = model.unfixable ?? []
  const toFix = model.toFix ?? []
  const empty =
    !unreadable &&
    model.pending.length + model.judged.length + unfixable.length + toFix.length === 0
  return (
    <Section title="成效" data-section="outcomes">
      {empty ? (
        <Quiet data-empty="outcomes">
          {model.emptyText}{' '}
          <TextLink href={OUTCOMES_DOC} external>
            怎么写成效目标
          </TextLink>
        </Quiet>
      ) : null}
      {model.pending.length > 0 ? (
        <ItemRows data-list="pending">
          {model.pending.map((l) => (
            <ItemRow
              key={l.view.id}
              data-outcome={l.view.id}
              href={outcomePagePath(l.view.id)}
              title={l.view.title}
              status={<Verdict o={l.view} />}
              meta={
                <MetaLine
                  more={[
                    <span key="next" data-next-judge="">
                      {l.next}
                    </span>,
                    <ProgressText key="progress" p={l.progress} />,
                  ]}
                />
              }
            >
              {webWording(withoutTitle(l.view))}
            </ItemRow>
          ))}
        </ItemRows>
      ) : null}
      {unreadable ? (
        <Quiet data-unfixable="unknown">
          暂时读不到知识库或数据源设置，无法检查有哪些成效目标未生效或待生效。稍后刷新再看。
        </Quiet>
      ) : null}
      {unfixable.length > 0 ? (
        <Group title="没能生效" list="unfixable">
          {unfixable.map((l) => (
            <ItemRow
              key={l.decision}
              data-decision={l.decision}
              href={kbEntryHref(l.decision)}
              title={l.title}
              problem={webWording(l.words ?? '')}
            />
          ))}
        </Group>
      ) : null}
      {toFix.length > 0 ? (
        <Group title="已批准，等待生效" list="to-fix">
          {toFix.map((l) => (
            <ItemRow
              key={l.decision}
              data-decision={l.decision}
              href={kbEntryHref(l.decision)}
              title={l.title}
              meta={<MetaLine more={[model.fixWhen]} />}
            />
          ))}
        </Group>
      ) : null}
      {model.judged.length > 0 ? (
        <Group title="最近判定的" list="judged">
          {model.judged.map((o) => (
            <ItemRow
              key={o.id}
              data-outcome={o.id}
              href={outcomePagePath(o.id)}
              title={o.title}
              status={<Verdict o={o} />}
              meta={<MetaLine more={[webWording(withoutTitle(o))]} />}
            >
              {afterTag(o)}
            </ItemRow>
          ))}
        </Group>
      ) : null}
    </Section>
  )
}

// ---------- 成效页 ----------

export interface OutcomePageModel {
  detail: OutcomesShowData
  /** 项目名称。 */
  project: string
  /** 决策条目还在不在知识库里。 */
  decision: DecisionPresence
  /** 观察中的才有："下次判定：12 月 23 日 08:30" */
  next: string | null
  progress: OutcomeProgress | null
  /** 关联的任务，按决策出处里的顺序；任务已不在的 goal 为 null。 */
  tasks: { id: string; goal: string | null }[]
}

/** 每天统计的一行，日期打头；没统计的天不显示数字（占位的 0 不是实测）。`stopped` 是中途停止的记录。 */
const DayLine: FC<{ d: OutcomesShowData['days'][number]; stopped: boolean }> = ({ d, stopped }) => {
  const head = `${dateWords(d.date)}：`
  if (!d.recorded) {
    return (
      <li data-day={d.date} data-recorded="false" className="text-muted-foreground">
        {head}
        {stopped ? STOPPED_DAY_TEXT : d.note ? webWording(withoutDate(d.note, d.date)) : '尚未统计'}
      </li>
    )
  }
  return (
    <li data-day={d.date} data-complete={String(d.complete)}>
      {head}
      {d.complete ? null : (
        <>
          <span className="text-waiting-text">数据不全</span>，
          {webWording(withoutDate(d.note ?? '', d.date))}；
        </>
      )}
      {countWords(d)}
    </li>
  )
}

/** 每天统计先列这么多天，更长的收起来。 */
const DAYS_OPEN = 14

/** 结论下面接着说的一句：到期证据不足说明意味着什么、怎么重来；未达标说明接下来可以怎么选；中途停止说明接下来去哪看。 */
const VerdictNext: FC<{ o: OutcomesShowData }> = ({ o }) => {
  if (o.cut === 'measure_changed') {
    const text = CUT_REASON_WORDS.measure_changed.fix
    const link = '项目页的“成效”'
    const at = text.indexOf(link)
    return (
      <Quiet data-verdict-next="">
        {text.slice(0, at)}
        <TextLink href={projectPagePath(o.workspace)}>{link}</TextLink>
        {text.slice(at + link.length)}
      </Quiet>
    )
  }
  if (o.cut !== undefined) {
    return <Quiet data-verdict-next="">{CUT_REASON_WORDS[o.cut].fix}</Quiet>
  }
  if (o.verdict === 'insufficient' || o.verdict === 'missed') {
    return (
      <Quiet data-verdict-next="">
        {o.verdict === 'missed' ? MISSED_NEXT_TEXT : INSUFFICIENT_NEXT_TEXT}
      </Quiet>
    )
  }
  return null
}

/** 生效与判定的日期：按期判的只写判定日；补判写原定和实际；中途停止写哪天停（原来的判定日不再作数）。 */
const datesOf = (o: OutcomesShowData) => [
  { label: '生效日', value: dateWords(o.fixed_on) },
  ...(o.cut && o.judged_on
    ? [{ label: CUT_ON_LABEL, value: dateWords(o.judged_on) }]
    : o.late && o.judged_on
      ? [
          { label: '原定判定日', value: dateWords(o.judge_on) },
          { label: '实际判定', value: `${dateWords(o.judged_on)}（补判）` },
        ]
      : [{ label: '判定日', value: dateWords(o.judge_on) }]),
]

const DaysSection: FC<{ o: OutcomesShowData }> = ({ o }) => {
  const list = (days: OutcomesShowData['days']) => (
    <ul className="flex flex-col gap-1.5 text-body wrap-anywhere">
      {days.map((d) => (
        <DayLine key={d.date} d={d} stopped={o.cut !== undefined} />
      ))}
    </ul>
  )
  return (
    <Section title="每天统计" data-section="days">
      {o.days.length > DAYS_OPEN ? (
        <Disclosure summary={`共 ${o.days.length} 天，点开看每天的次数`}>{list(o.days)}</Disclosure>
      ) : (
        list(o.days)
      )}
    </Section>
  )
}

export const OutcomePage: FC<{ model: OutcomePageModel }> = ({ model }) => {
  const o = model.detail
  return (
    <SitePage
      current="projects"
      title="成效"
      tabTitle={`${o.title} · 成效`}
      crumbs={[
        sectionCrumb('projects'),
        { label: model.project, href: projectPagePath(o.workspace) },
      ]}
      project={o.workspace}
    >
      <PageBody>
        <div data-outcome={o.id} data-state={o.state} className="flex flex-col gap-2">
          <PageHeader
            title={o.title}
            status={<Verdict o={o} />}
            actions={
              model.decision === 'absent' ? null : (
                <ButtonLink
                  href={kbEntryHref(o.decision)}
                  size="sm"
                  data-decision-link={model.decision}
                >
                  看这条决策
                </ButtonLink>
              )
            }
          />
          {model.decision === 'absent' ? (
            <Quiet data-decision-link="absent">
              这条决策已不在知识库里（可能已删除、改名或移到别的项目），下面是它生效时留下的记录。
            </Quiet>
          ) : model.decision === 'unknown' ? (
            <Quiet>现在读不到知识库，打开后可能看不到内容。</Quiet>
          ) : null}
        </div>

        <Section title={o.state === 'pending' ? '进度' : '结论'} data-section="verdict">
          <p className="text-body font-medium wrap-anywhere">
            {model.progress ? <ProgressText p={model.progress} /> : afterTag(o)}
          </p>
          <VerdictNext o={o} />
          {model.next ? (
            <p className="text-body" data-next-judge="">
              {model.next}
            </p>
          ) : null}
          {o.days.some((d) => d.recorded) ? (
            <div data-totals="" className="flex flex-col gap-3 pt-1">
              <h3 data-totals-label="" className="text-body font-medium text-muted-foreground">
                {totalsLabel(o)}
              </h3>
              <KeyValue
                items={[
                  { label: '有效次数', value: `${o.counted} 次` },
                  { label: '异常次数', value: `${o.bad} 次` },
                  { label: '没测成', value: o.unknown > 0 ? `${o.unknown} 次` : null },
                  { label: '实测比例', value: o.ratio },
                ]}
              />
            </div>
          ) : null}
        </Section>

        <Section title="目标" data-section="measure">
          <p className="text-body wrap-anywhere">{webWording(withoutTitle(o))}</p>
          <KeyValue items={datesOf(o)} />
        </Section>

        <DaysSection o={o} />

        <Section title="相关的任务" data-section="tasks">
          {model.tasks.length === 0 ? (
            <Quiet data-empty="tasks">
              这份目标生效时，决策的出处里没有写任务。下次在生效之前把 <code>task:任务编号</code>{' '}
              写进决策的出处，就能在这里和任务页之间互相点到。
            </Quiet>
          ) : (
            <ItemRows>
              {model.tasks.map((t) =>
                t.goal !== null ? (
                  <ItemRow key={t.id} data-task={t.id} href={taskHref(t.id)} title={t.goal} />
                ) : (
                  <ItemRow
                    key={t.id}
                    data-task={t.id}
                    title="这张任务已不在了"
                    meta={<MetaLine more={[`编号 ${t.id}`]} />}
                  />
                ),
              )}
            </ItemRows>
          )}
          {o.tasks_truncated ? <Quiet>只列了前 20 张。</Quiet> : null}
        </Section>

        <Disclosure summary="详情">
          <KeyValue
            items={[
              { label: '记录编号', value: <code className="font-mono">{o.id}</code> },
              { label: '决策', value: <code className="font-mono">{o.decision}</code> },
            ]}
          />
        </Disclosure>
      </PageBody>
    </SitePage>
  )
}

export const OutcomeNotFoundPage: FC = () => (
  <MissingPage
    current="projects"
    title="找不到这份成效"
    code="not_found"
    what="没有这份成效记录"
    href="/ui/projects"
    go="从项目里找"
  />
)

// ---------- 任务页 ----------

export interface TaskSuggestionLine {
  id: string
  /** 要做的事；含外部内容时为 null（在建议页看全文）。 */
  goal: string | null
  state: keyof typeof SUGGESTION_STATE_TEXT
  at: string
}

/** 任务页"这张任务提出的建议"（按建议的 `from_task`）。没有就不显示。 */
export const TaskSuggestions: FC<{ list: TaskSuggestionLine[]; now: number }> = ({ list, now }) =>
  list.length === 0 ? null : (
    <section data-section="task-suggestions">
      <h2>这张任务提出的建议</h2>
      <ul className="samples">
        {list.map((s) => (
          <li key={s.id} data-suggestion={s.id}>
            <a href={suggestionHref(s.id)}>{s.goal ?? `含外部内容的建议（${s.id}），点开看全文`}</a>
            <span className="meta">
              {s.state === 'pending' ? '等你批准' : SUGGESTION_STATE_TEXT[s.state]} ·{' '}
              <Time iso={s.at} now={now} />
            </span>
          </li>
        ))}
      </ul>
    </section>
  )

/** 任务页的一份成效：观察中的另带进度（写判定日）。 */
export interface TaskOutcomeLine {
  view: OutcomeSummaryView
  progress: OutcomeProgress | null
}

/** 任务页"相关决策的成效"：出处里写了这张任务的决策的成效。没有就不显示。 */
export const TaskOutcomes: FC<{ list: TaskOutcomeLine[] }> = ({ list }) =>
  list.length === 0 ? null : (
    <section data-section="task-outcomes">
      <h2>相关决策的成效</h2>
      <ul className="samples">
        {list.map(({ view: o, progress }) => (
          <li key={o.id} data-outcome={o.id}>
            <VerdictTag o={o} /> <a href={outcomePagePath(o.id)}>{o.title}</a>
            <span className="meta">
              {progress ? (
                <Progress p={progress} tail={` · ${dateWords(o.judge_on)}判定`} />
              ) : (
                afterTag(o)
              )}
            </span>
          </li>
        ))}
      </ul>
    </section>
  )

// ---------- 日报页 ----------

/** 日报页"成效"一小节（D8）：这一批判出的每一份，链到成效页。结论那句话取自成效记录。 */
export const ReportOutcomes: FC<{
  rows: readonly ReportOutcomeRow[]
  views: ReadonlyMap<string, OutcomeSummaryView>
}> = ({ rows, views }) =>
  rows.length === 0 ? null : (
    <Section title={REPORT_OUTCOMES_HEADING.replace(/：$/, '')} data-section="outcomes">
      <ItemRows>
        {rows.map((r) => {
          const v = views.get(r.record)
          return (
            <ItemRow
              key={r.record}
              data-outcome={r.record}
              href={outcomePagePath(r.record)}
              title={r.title}
              status={<Verdict o={{ verdict: r.verdict, late: v?.late ?? false }} />}
            >
              {v ? afterTag(v) : r.cut === undefined ? null : CUT_REASON_WORDS[r.cut].what}
            </ItemRow>
          )
        })}
      </ItemRows>
    </Section>
  )
