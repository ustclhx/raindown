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
import type { FC } from 'react'
import type { DecisionLine, DecisionPresence } from '../outcomes/preview.ts'
import { outcomePagePath, projectPagePath } from '../reports/outcomes.ts'
import { Crumbs, kbEntryHref, Shell, Time } from './page.tsx'
import { SUGGESTION_STATE_TEXT } from './suggestion-views.tsx'
import { TopBar } from './task-shared.tsx'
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

/** 列表里标题已经单独写了，成效目标那句去掉开头的"标题："。 */
const withoutTitle = (o: Pick<OutcomeSummaryView, 'title' | 'measure'>): string =>
  o.measure.startsWith(`${o.title}：`) ? o.measure.slice(o.title.length + 1) : o.measure

/** 结论那句话放在小标旁边时，去掉句首重复的"达标："。 */
const afterTag = (o: Pick<OutcomeSummaryView, 'verdict' | 'summary'>): string => {
  const s = webWording(o.summary)
  const head = o.verdict === undefined ? '' : `${VERDICT_LABEL[o.verdict]}：`
  return head && s.startsWith(head) ? s.slice(head.length) : s
}

// ---------- 项目页顶部 ----------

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

/** 观察中的一行：[观察中] 决策标题（链到成效页），下面是目标那句（不加链接）。 */
const PendingHead: FC<{ v: OutcomeSummaryView }> = ({ v }) => (
  <>
    <VerdictTag o={v} /> <a href={outcomePagePath(v.id)}>{v.title}</a>
  </>
)

export interface ProjectOutcomesModel {
  /** 观察中的，判定日最近的在前（同一天按决策标识）。第一项是"当前关注"。 */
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

const DecisionTitle: FC<{ line: DecisionLine }> = ({ line }) => (
  <a href={kbEntryHref(line.decision)}>{line.title}</a>
)

export const ProjectOutcomes: FC<{ model: ProjectOutcomesModel }> = ({ model }) => {
  const [focus, ...rest] = model.pending
  const unreadable = model.unfixable === null
  const empty =
    !unreadable &&
    model.pending.length === 0 &&
    model.judged.length === 0 &&
    (model.unfixable ?? []).length === 0 &&
    (model.toFix ?? []).length === 0
  return (
    <section data-section="outcomes" className="outcomes">
      <h2>成效</h2>
      {focus ? (
        <div className="outcome-focus" data-focus={focus.view.id}>
          <p>
            <PendingHead v={focus.view} />
          </p>
          <p>{webWording(withoutTitle(focus.view))}</p>
          <p className="outcome-next" data-next-judge>
            <b>{focus.next}</b>
          </p>
          <p className="meta" data-progress>
            <Progress p={focus.progress} />
          </p>
        </div>
      ) : null}
      {empty ? (
        <p className="empty-note" data-empty="outcomes">
          {model.emptyText} <a href={OUTCOMES_DOC}>怎么写成效目标</a>
        </p>
      ) : null}
      {rest.length > 0 ? (
        <>
          <h3>其余观察中</h3>
          <ul className="samples" data-list="pending">
            {rest.map((l) => (
              <li key={l.view.id} data-outcome={l.view.id}>
                <PendingHead v={l.view} />
                <span className="outcome-goal">{webWording(withoutTitle(l.view))}</span>
                <span className="meta" data-progress>
                  {l.next} · <Progress p={l.progress} />
                </span>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {unreadable ? (
        <p className="help" data-unfixable="unknown">
          暂时读不到知识库或数据源设置，无法检查有哪些成效目标未生效或待生效。稍后刷新再看。
        </p>
      ) : null}
      {(model.unfixable ?? []).length > 0 ? (
        <>
          <h3>没能生效</h3>
          <ul className="samples" data-list="unfixable">
            {(model.unfixable ?? []).map((l) => (
              <li key={l.decision} data-decision={l.decision}>
                <DecisionTitle line={l} />
                <span className="meta">{webWording(l.words ?? '')}</span>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {(model.toFix ?? []).length > 0 ? (
        <>
          <h3>已批准，等待生效</h3>
          <ul className="samples" data-list="to-fix">
            {(model.toFix ?? []).map((l) => (
              <li key={l.decision} data-decision={l.decision}>
                <DecisionTitle line={l} />
                <span className="meta">{model.fixWhen}</span>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {model.judged.length > 0 ? (
        <>
          <h3>最近判定的</h3>
          <ul className="samples" data-list="judged">
            {model.judged.map((o) => (
              <li key={o.id} data-outcome={o.id} data-verdict={o.verdict}>
                <VerdictTag o={o} /> <a href={outcomePagePath(o.id)}>{o.title}</a>
                <span className="meta">{afterTag(o)}</span>
                <span className="meta">{webWording(withoutTitle(o))}</span>
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </section>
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
      <li data-day={d.date} data-recorded="false">
        {head}
        {stopped ? STOPPED_DAY_TEXT : d.note ? webWording(withoutDate(d.note, d.date)) : '尚未统计'}
      </li>
    )
  }
  return d.complete ? (
    <li data-day={d.date} data-complete="true">
      {head}
      {countWords(d)}
    </li>
  ) : (
    <li data-day={d.date} data-complete="false">
      {head}
      <span className="state" data-state="interrupted">
        数据不全
      </span>{' '}
      {webWording(withoutDate(d.note ?? '', d.date))}；{countWords(d)}
    </li>
  )
}

/** 结论下面接着说的一句：到期证据不足说明意味着什么、怎么重来；未达标说明接下来可以怎么选；中途停止说明接下来去哪看。 */
const VerdictNext: FC<{ o: OutcomesShowData }> = ({ o }) => {
  if (o.cut === 'measure_changed') {
    const text = CUT_REASON_WORDS.measure_changed.fix
    const link = '项目页的“成效”'
    const at = text.indexOf(link)
    return (
      <p className="meta" data-verdict-next>
        {text.slice(0, at)}
        <a href={projectPagePath(o.workspace)}>{link}</a>
        {text.slice(at + link.length)}
      </p>
    )
  }
  if (o.cut !== undefined) {
    return (
      <p className="meta" data-verdict-next>
        {CUT_REASON_WORDS[o.cut].fix}
      </p>
    )
  }
  if (o.verdict === 'insufficient' || o.verdict === 'missed') {
    return (
      <p className="meta" data-verdict-next>
        {o.verdict === 'missed' ? MISSED_NEXT_TEXT : INSUFFICIENT_NEXT_TEXT}
      </p>
    )
  }
  return null
}

/** 生效与判定的日期：按期判的只写判定日；补判写原定和实际；中途停止写哪天停（原来的判定日不再作数）。 */
const Dates: FC<{ o: OutcomesShowData }> = ({ o }) => (
  <dl>
    <dt>生效日</dt>
    <dd>{dateWords(o.fixed_on)}</dd>
    {o.cut && o.judged_on ? (
      <>
        <dt>{CUT_ON_LABEL}</dt>
        <dd>{dateWords(o.judged_on)}</dd>
      </>
    ) : o.late && o.judged_on ? (
      <>
        <dt>原定判定日</dt>
        <dd>{dateWords(o.judge_on)}</dd>
        <dt>实际判定</dt>
        <dd>{dateWords(o.judged_on)}（补判）</dd>
      </>
    ) : (
      <>
        <dt>判定日</dt>
        <dd>{dateWords(o.judge_on)}</dd>
      </>
    )}
  </dl>
)

export const OutcomePage: FC<{ model: OutcomePageModel }> = ({ model }) => {
  const o = model.detail
  const pending = o.state === 'pending'
  return (
    <Shell title={`${o.title} · 成效 · Raindown`}>
      <body>
        <TopBar current="projects" />
        <main className="task-page outcome-page" data-outcome={o.id} data-state={o.state}>
          <Crumbs
            trail={[
              { label: '项目', href: '/ui/projects' },
              { label: model.project, href: projectPagePath(o.workspace) },
              { label: '成效' },
            ]}
          />
          <h1 className="goal">{o.title}</h1>
          <p className="sid">
            <code>{o.id}</code>
          </p>
          <p data-decision-link={model.decision}>
            {model.decision === 'absent' ? (
              '这条决策已不在知识库里（可能已删除、改名或移到别的项目），下面是它生效时留下的记录。'
            ) : (
              <>
                <a href={kbEntryHref(o.decision)}>看这条决策</a>
                {model.decision === 'unknown' ? '（现在读不到知识库，打开后可能看不到内容）' : ''}
              </>
            )}
          </p>

          <section data-section="verdict">
            <h2>{pending ? '进度' : '结论'}</h2>
            <p>
              <VerdictTag o={o} /> {model.progress ? <Progress p={model.progress} /> : afterTag(o)}
            </p>
            <VerdictNext o={o} />
            {model.next ? (
              <p className="outcome-next" data-next-judge>
                <b>{model.next}</b>
              </p>
            ) : null}
          </section>

          <section data-section="measure">
            <h2>目标</h2>
            <p>{webWording(withoutTitle(o))}</p>
            <Dates o={o} />
          </section>

          <section data-section="days">
            <h2>每天统计</h2>
            <ul className="samples">
              {o.days.map((d) => (
                <DayLine key={d.date} d={d} stopped={o.cut !== undefined} />
              ))}
            </ul>
            {o.days.some((d) => d.recorded) ? (
              <>
                <h3 data-totals-label>{totalsLabel(o)}</h3>
                <dl data-totals>
                  <dt>有效次数</dt>
                  <dd>{o.counted} 次</dd>
                  <dt>异常次数</dt>
                  <dd>{o.bad} 次</dd>
                  {o.unknown > 0 ? (
                    <>
                      <dt>没测成</dt>
                      <dd>{o.unknown} 次</dd>
                    </>
                  ) : null}
                  {o.ratio === null ? null : (
                    <>
                      <dt>实测比例</dt>
                      <dd>{o.ratio}</dd>
                    </>
                  )}
                </dl>
              </>
            ) : null}
          </section>

          <section data-section="tasks">
            <h2>相关的任务</h2>
            {model.tasks.length === 0 ? (
              <p className="empty-note" data-empty="tasks">
                这份目标生效时，决策的出处里没有写任务。下次在生效之前把 <code>task:任务编号</code>{' '}
                写进决策的出处，就能在这里和任务页之间互相点到。
              </p>
            ) : (
              <ul>
                {model.tasks.map((t) => (
                  <li key={t.id} data-task={t.id}>
                    {t.goal !== null ? (
                      <>
                        <a href={taskHref(t.id)}>{t.goal}</a> <code>{t.id}</code>
                      </>
                    ) : (
                      <>
                        <code>{t.id}</code>（这张任务已不在了）
                      </>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {o.tasks_truncated ? <p className="help">只列了前 20 张。</p> : null}
          </section>
        </main>
      </body>
    </Shell>
  )
}

export const OutcomeNotFoundPage: FC = () => (
  <Shell title="找不到这份成效 · Raindown">
    <body>
      <TopBar current="projects" />
      <main className="task-page">
        <Crumbs trail={[{ label: '项目', href: '/ui/projects' }, { label: '成效' }]} />
        <div className="page-error" role="alert" data-error-code="not_found">
          <p>没有这份成效记录。请从项目页的“成效”一节点进来。</p>
        </div>
        <p>
          <a href="/ui/projects">回到项目列表</a>
        </p>
      </main>
    </body>
  </Shell>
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
    <section data-section="outcomes">
      <h2>{REPORT_OUTCOMES_HEADING.replace(/：$/, '')}</h2>
      <ul className="samples">
        {rows.map((r) => {
          const v = views.get(r.record)
          return (
            <li key={r.record} data-outcome={r.record} data-verdict={r.verdict}>
              <VerdictTag o={{ verdict: r.verdict, late: v?.late ?? false }} />{' '}
              <a href={outcomePagePath(r.record)}>{r.title}</a>
              {r.cut === undefined || v ? '' : `（${CUT_REASON_WORDS[r.cut].what}）`}
              {v ? <span className="meta">{afterTag(v)}</span> : null}
            </li>
          )
        })}
      </ul>
    </section>
  )
