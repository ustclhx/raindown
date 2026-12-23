/** @jsxImportSource hono/jsx */
import {
  CUT_ON_LABEL,
  CUT_REASON_WORDS,
  dateWords,
  type OutcomeSummaryView,
  type OutcomesShowData,
  REPORT_OUTCOMES_HEADING,
  type ReportOutcomeRow,
  VERDICT_LABEL,
} from '@raindown/core'
import type { FC } from 'hono/jsx'
import type { DecisionLine, DecisionPresence } from '../outcomes/preview.ts'
import { outcomePagePath, projectPagePath } from '../reports/outcomes.ts'
import { Crumbs, kbEntryHref, Shell, Time } from './page.tsx'
import { SUGGESTION_STATE_TEXT } from './suggestion-views.tsx'
import { TopBar } from './task-views.tsx'
import { webWording } from './wording.tsx'

/**
 * 决策成效的网页（add-decision-outcomes D8；task-board-web"项目页顶部的度量""成效页""从故障一路点到成效"）。
 *
 * 说法与数字全部来自 `hub/src/outcomes/present.ts`（`summaryOf`、`detailOf`）与 `core/src/outcomes/words.ts`，
 * 这里只排版、加链接；`webWording` 把命令行的叫法（"中枢"）换成网页的。结论三种除了颜色还各有文字小标，
 * "证据不足"用琥珀色，不和"未达标"的红色混。没记下的天不显示数字（占位的 0 不是实测）。
 */

/** 说明文档（第 8 节写）：怎么给决策写度量。 */
export const OUTCOMES_DOC = 'https://github.com/ustclhx/raindown/blob/main/docs/outcomes.md'

const taskHref = (id: string) => `/ui/tasks/${encodeURIComponent(id)}`
const suggestionHref = (id: string) => `/ui/suggestions/${encodeURIComponent(id)}`

/** 结论小标：达标、未达标、证据不足、在测，各有文字，颜色只是辅助。 */
const VerdictTag: FC<{ o: Pick<OutcomeSummaryView, 'verdict' | 'late'> }> = ({ o }) => (
  <>
    <span class="verdict" data-verdict={o.verdict ?? 'pending'}>
      {o.verdict === undefined ? '在测' : VERDICT_LABEL[o.verdict]}
    </span>
    {o.late ? (
      <span class="verdict" data-verdict="late">
        补判
      </span>
    ) : null}
  </>
)

/** 结论那句话放在小标旁边时，去掉句首重复的"达标："。 */
/** 列表里标题已经单独写了，度量那句去掉开头的"标题："。 */
const withoutTitle = (o: Pick<OutcomeSummaryView, 'title' | 'measure'>): string =>
  o.measure.startsWith(`${o.title}：`) ? o.measure.slice(o.title.length + 1) : o.measure

const afterTag = (o: Pick<OutcomeSummaryView, 'verdict' | 'summary'>): string => {
  const s = webWording(o.summary)
  const head = o.verdict === undefined ? '' : `${VERDICT_LABEL[o.verdict]}：`
  return head && s.startsWith(head) ? s.slice(head.length) : s
}

// ---------- 项目页顶部 ----------

export interface ProjectOutcomeLine {
  view: OutcomeSummaryView
  /** 在测的才有："下次判定：12 月 23 日 08:30。" */
  next: string | null
}

export interface ProjectOutcomesModel {
  /** 在测的，判定日最近的在前（同一天按决策标识）。第一项是"当前关注"。 */
  pending: ProjectOutcomeLine[]
  /** 最近 5 条已判的，新判的在前。 */
  judged: OutcomeSummaryView[]
  /** 按当前决策现算；读不到知识库或数据源目录时为 null。 */
  unfixable: DecisionLine[] | null
  toFix: DecisionLine[] | null
  /** "12 月 24 日 08:30 定下口径"。 */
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
    <section data-section="outcomes" class="outcomes">
      <h2>成效</h2>
      {focus ? (
        <div class="outcome-focus" data-focus={focus.view.id}>
          <p>
            <a href={outcomePagePath(focus.view.id)}>{webWording(focus.view.measure)}</a>
          </p>
          <p class="outcome-next" data-next-judge>
            <b>{focus.next}</b>
          </p>
          <p class="meta" data-progress>
            {webWording(focus.view.summary)}
          </p>
        </div>
      ) : null}
      {empty ? (
        <p class="empty-note" data-empty="outcomes">
          {model.emptyText} <a href={OUTCOMES_DOC}>怎么给决策写度量</a>
        </p>
      ) : null}
      {rest.length > 0 ? (
        <>
          <h3>其余在测的</h3>
          <ul class="samples" data-list="pending">
            {rest.map((l) => (
              <li data-outcome={l.view.id}>
                <a href={outcomePagePath(l.view.id)}>{webWording(l.view.measure)}</a>
                <span class="meta">
                  {l.next} {webWording(l.view.summary)}
                </span>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {unreadable ? (
        <p class="help" data-unfixable="unknown">
          现在读不到知识库或数据源设置，不知道有没有没能生效的度量。稍后刷新再看。
        </p>
      ) : null}
      {(model.unfixable ?? []).length > 0 ? (
        <>
          <h3>没能生效的度量</h3>
          <ul class="samples" data-list="unfixable">
            {(model.unfixable ?? []).map((l) => (
              <li data-decision={l.decision}>
                <DecisionTitle line={l} />
                <span class="meta">{webWording(l.words ?? '')}</span>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {(model.toFix ?? []).length > 0 ? (
        <>
          <h3>已批准，等着定下口径的</h3>
          <ul class="samples" data-list="to-fix">
            {(model.toFix ?? []).map((l) => (
              <li data-decision={l.decision}>
                <DecisionTitle line={l} />
                <span class="meta">{model.fixWhen}</span>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {model.judged.length > 0 ? (
        <>
          <h3>最近判定的</h3>
          <ul class="samples" data-list="judged">
            {model.judged.map((o) => (
              <li data-outcome={o.id} data-verdict={o.verdict}>
                <VerdictTag o={o} /> <a href={outcomePagePath(o.id)}>{o.title}</a>
                <span class="meta">{afterTag(o)}</span>
                <span class="meta">
                  {o.cut ? '原来的度量：' : '度量：'}
                  {webWording(withoutTitle(o))}
                </span>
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
  /** 决策条目还在不在知识库里。 */
  decision: DecisionPresence
  /** 在测的才有："下次判定：12 月 23 日 08:30。" */
  next: string | null
  /** 关联的任务，按决策出处里的顺序；任务已不在的 goal 为 null。 */
  tasks: { id: string; goal: string | null }[]
}

/** 观察期里的一天：有说明（不完整或没统计到）时说明已含日期，不再另写。 */
const DayLine: FC<{ d: OutcomesShowData['days'][number]; pending: boolean }> = ({ d, pending }) => {
  const counts = `算数 ${d.counted} 次，坏 ${d.bad} 次，没测成 ${d.unknown} 次`
  if (!d.recorded) {
    return (
      <li data-day={d.date} data-recorded="false">
        {d.note ? webWording(d.note) : `${dateWords(d.date)}：${pending ? '还没记下' : '没有记录'}`}
      </li>
    )
  }
  return d.complete ? (
    <li data-day={d.date} data-complete="true">
      {dateWords(d.date)}：{counts}
    </li>
  ) : (
    <li data-day={d.date} data-complete="false">
      <span class="state" data-state="interrupted">
        数据不全
      </span>{' '}
      {webWording(d.note ?? '')}；{counts}
    </li>
  )
}

export const OutcomePage: FC<{ model: OutcomePageModel }> = ({ model }) => {
  const o = model.detail
  const pending = o.state === 'pending'
  return (
    <Shell title={`${o.title} · 成效 · Raindown`}>
      <body>
        <TopBar current="projects" />
        <main class="task-page outcome-page" data-outcome={o.id} data-state={o.state}>
          <Crumbs
            trail={[
              { label: '项目', href: '/ui/projects' },
              { label: o.workspace, href: projectPagePath(o.workspace) },
              { label: '成效' },
            ]}
          />
          <h1 class="goal">{o.title}</h1>
          <p class="sid">
            <code>{o.id}</code>
          </p>
          <p data-decision-link={model.decision}>
            {model.decision === 'absent' ? (
              '这条决策已不在知识库里（删掉了、改了名字或移到了别的项目），下面是定下口径时的记录。'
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
              <VerdictTag o={o} /> {afterTag(o)}
            </p>
            {model.next ? (
              <p class="outcome-next" data-next-judge>
                <b>{model.next}</b>
              </p>
            ) : null}
          </section>

          <section data-section="measure">
            <h2>度量</h2>
            <p>{webWording(withoutTitle(o))}</p>
            <dl>
              <dt>定下口径</dt>
              <dd>{dateWords(o.fixed_on)}</dd>
              {o.cut && o.judged_on ? (
                // 中途截断：那天停下了，原来的判定日不再作数，不列。
                <>
                  <dt>{CUT_ON_LABEL}</dt>
                  <dd>{dateWords(o.judged_on)}</dd>
                </>
              ) : (
                <>
                  <dt>判定日</dt>
                  <dd>{dateWords(o.judge_on)}</dd>
                </>
              )}
              {o.judged_on && !o.cut ? (
                <>
                  <dt>判出</dt>
                  <dd>
                    {dateWords(o.judged_on)}
                    {o.late ? '（补判）' : ''}
                  </dd>
                </>
              ) : null}
            </dl>
          </section>

          <section data-section="days">
            <h2>观察期每一天</h2>
            <ul class="samples">
              {o.days.map((d) => (
                <DayLine d={d} pending={pending} />
              ))}
            </ul>
            {o.days.some((d) => d.recorded) ? (
              <dl data-totals>
                <dt>算数</dt>
                <dd>{o.counted} 次</dd>
                <dt>坏的</dt>
                <dd>{o.bad} 次</dd>
                <dt>没测成</dt>
                <dd>{o.unknown} 次</dd>
                {o.ratio === null ? null : (
                  <>
                    <dt>坏的比例</dt>
                    <dd>{o.ratio}</dd>
                  </>
                )}
              </dl>
            ) : null}
          </section>

          <section data-section="tasks">
            <h2>相关的任务</h2>
            {model.tasks.length === 0 ? (
              <p class="empty-note" data-empty="tasks">
                决策的出处里没有写任务。在出处里写上 task:任务编号，就能从任务页点到这里。
              </p>
            ) : (
              <ul>
                {model.tasks.map((t) => (
                  <li data-task={t.id}>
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
            {o.tasks_truncated ? <p class="help">只列了前 20 张。</p> : null}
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
      <main class="task-page">
        <Crumbs trail={[{ label: '项目', href: '/ui/projects' }, { label: '成效' }]} />
        <div class="page-error" role="alert" data-error-code="not_found">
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
      <ul class="samples">
        {list.map((s) => (
          <li data-suggestion={s.id}>
            <a href={suggestionHref(s.id)}>{s.goal ?? `含外部内容的建议（${s.id}），点开看全文`}</a>
            <span class="meta">
              {SUGGESTION_STATE_TEXT[s.state]} · <Time iso={s.at} now={now} />
            </span>
          </li>
        ))}
      </ul>
    </section>
  )

/** 任务页"成效"一节：出处里写了这张任务的决策的度量。没有就不显示。 */
export const TaskOutcomes: FC<{ list: OutcomeSummaryView[] }> = ({ list }) =>
  list.length === 0 ? null : (
    <section data-section="task-outcomes">
      <h2>成效</h2>
      <ul class="samples">
        {list.map((o) => (
          <li data-outcome={o.id}>
            <VerdictTag o={o} /> <a href={outcomePagePath(o.id)}>{o.title}</a>
            <span class="meta">{afterTag(o)}</span>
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
      <ul class="samples">
        {rows.map((r) => {
          const v = views.get(r.record)
          return (
            <li data-outcome={r.record} data-verdict={r.verdict}>
              <VerdictTag o={{ verdict: r.verdict, late: v?.late ?? false }} />{' '}
              <a href={outcomePagePath(r.record)}>{r.title}</a>
              {r.cut === undefined || v ? '' : `（${CUT_REASON_WORDS[r.cut].what}）`}
              {v ? <span class="meta">{afterTag(v)}</span> : null}
            </li>
          )
        })}
      </ul>
    </section>
  )
