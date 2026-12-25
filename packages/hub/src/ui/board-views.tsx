import {
  BOARD_COLUMN_LABELS,
  BOARD_COLUMNS,
  type BoardColumn,
  PLATFORM_SIGN_OFF_TEXT,
  type PlatformSignOffStatus,
  type ProgressEntry,
  platformSignOffProblem,
  showsLastRead,
  type TaskStage,
  type TaskView,
} from '@raindown/core'
import { ButtonLink, ReportIcon, Segmented, sectionCrumb } from '@raindown/ui'
import type { FC } from 'react'
import { BOARD_LAYOUTS, type BoardLayout } from './forms.ts'
import { Time } from './page.tsx'
import {
  type BoardProgress,
  interleave,
  type LinkedProgress,
  PROGRESS_COLUMN,
  progressIncomplete,
} from './progress-board.ts'
import { LinkedProgressLines, ProgressCard, ProgressNotices } from './progress-views.tsx'
import type { ProjectNames } from './project-names.ts'
import { SitePage } from './shell.tsx'
import { suggestionHref } from './suggestion-views.tsx'
import { KIND_LABEL, LastRead, stateText, taskHref } from './task-shared.tsx'

/** 看板（`/ui/board`）的三种排列；用 `data-*` 标出测试要定位的元素。 */

/** 看板上的一张卡片：目标、项目、种类、阶段、谁在做、更新时间。 */
export interface BoardCard extends LinkedProgress {
  id: string
  goal: string
  workspace: string
  /** 项目名称。 */
  project: string
  kind: 'delivery' | 'managed'
  status: TaskView['status']
  stage: TaskStage | null
  /** 阶段的补充说明（待领且通知后没人来领时有）；没有为 null。 */
  note: string | null
  column: BoardColumn
  /** 交付任务为领取人；托管任务为节点与执行器；没有时为 null。 */
  who: string | null
  /** 还没人领、但指给了角色的交付任务指给谁；其余为 null。 */
  assignee: string | null
  /** 这张任务带外部内容（add-observations-and-triage D12）：卡片上标一下。 */
  external: boolean
  /** 只读任务（D14）：卡片上标一下。 */
  readonly: boolean
  /** 最近一次中枢取证没通过（D22）：卡片上标一下。 */
  evidence_failed: boolean
  /** 检查都通过后自动完成的，没有经过你确认。 */
  auto_accepted: boolean
  /** 等你签收时 bot 的平台那边到哪一步了（add-platform-signoff D5）；没启用为 null。 */
  sign_off: PlatformSignOffStatus | null
  /** 当前这一版是你在 bot 的平台上签收或退回的；在 Raindown 里做的为 null。 */
  platform_decision: { kind: 'accepted' | 'returned'; platform: string; at: string } | null
  updated_at: string
}

export interface BoardModel {
  layout: BoardLayout
  /** 当前的项目筛选；不筛选时为 null。 */
  workspace: string | null
  /** 可以筛选的项目。 */
  projects: ProjectNames
  /** 未结束的任务全部、完成的取最近 50 张；同一份数据给三种排列用。 */
  cards: BoardCard[]
  /** 待批的建议（D18）：放在"等你"一组，三种排列都有，项目筛选同样生效。 */
  suggestions: SuggestionCard[]
  /** bot 平台上的事（add-platform-progress D6）；没有配置时没有。 */
  progress?: BoardProgress | null
  /** 未关闭的提醒条数（"等你"一组页头的"全部提醒（n）"，没有时也显示）。 */
  reminders: number
  now: number
}

const LAYOUT_LABEL: Record<BoardLayout, string> = {
  list: '清单',
  columns: '四列',
  projects: '按项目',
}

/** 清单排列的分组顺序：要使用者处理的置顶，其余按 进行中、待领、完成。 */
const LIST_ORDER: readonly BoardColumn[] = ['waiting_you', 'doing', 'todo', 'done']

const boardHref = (params: { layout?: BoardLayout; workspace?: string | null }) => {
  const q = new URLSearchParams()
  if (params.layout) q.set('layout', params.layout)
  if (params.workspace) q.set('workspace', params.workspace)
  const s = q.toString()
  return s ? `/ui/board?${s}` : '/ui/board'
}

/** 看板卡片上的一句：平台那边到哪一步了。 */
const SignOffLine: FC<{ status: PlatformSignOffStatus }> = ({ status: s }) => {
  const problem = platformSignOffProblem(s)
  return (
    <div className="progress-line" data-platform-sign-off={s.state}>
      <p>{PLATFORM_SIGN_OFF_TEXT[s.state].short(s.platform)}</p>
      {showsLastRead(s) ? (
        <p>
          <LastRead status={s} />
        </p>
      ) : null}
      {problem === null ? null : <p data-platform-problem>{problem}</p>}
    </div>
  )
}

const TaskCard: FC<{ card: BoardCard; now: number }> = ({ card, now }) => (
  <article
    className={`task-card col-${card.column} kind-${card.kind}`}
    data-task-id={card.id}
    data-column={card.column}
    data-workspace={card.workspace}
  >
    <h3 className="title">
      <a href={taskHref(card.id)}>{card.goal}</a>
    </h3>
    <div className="meta">
      <span className="ws">{card.project}</span>
      <span className="tag">{KIND_LABEL[card.kind]}</span>
      {card.readonly ? (
        <span className="tag" data-badge="readonly">
          只读
        </span>
      ) : null}
      {card.external ? (
        <span className="tag external" data-external="true" data-badge="external">
          含外部内容
        </span>
      ) : null}
      {card.evidence_failed ? (
        <span className="tag warn" data-badge="evidence-failed">
          自动检查没通过
        </span>
      ) : null}
      <span className="stage">
        {stateText(card)}
        {card.note ? `（${card.note}）` : ''}
      </span>
      {card.assignee ? <span className="who">指给 {card.assignee}</span> : null}
      {card.who ? (
        <span className="who">
          {card.kind === 'delivery' ? '领取人 ' : ''}
          {card.who}
        </span>
      ) : null}
      <Time iso={card.updated_at} now={now} />
    </div>
    {card.platform_decision ? (
      <div className="progress-line" data-platform-decision={card.platform_decision.kind}>
        <p>
          你 <Time iso={card.platform_decision.at} now={now} /> 在 {card.platform_decision.platform}{' '}
          上{card.platform_decision.kind === 'accepted' ? '签收了' : '退回了'}
        </p>
      </div>
    ) : null}
    {card.progress ? <LinkedProgressLines entries={card.progress} /> : null}
    {card.column === 'waiting_you' && !card.asked_on_platform ? (
      <a className="btn primary small" href={`${taskHref(card.id)}#actions`}>
        去处理
      </a>
    ) : null}
    {card.sign_off ? <SignOffLine status={card.sign_off} /> : null}
  </article>
)

/** "完成"一组先列这么多，其余收起来：平台上做完的事一多，会把整页拉得很长。 */
const DONE_OPEN = 10

/** 任务与平台上的事按时间排在一起。 */
const Rows: FC<{ rows: ReturnType<typeof interleave<BoardCard>>; now: number }> = ({
  rows,
  now,
}) => (
  <>
    {rows.map((row) =>
      'card' in row ? (
        <TaskCard key={row.card.id} card={row.card} now={now} />
      ) : (
        <ProgressCard key={row.entry.id} entry={row.entry} now={now} />
      ),
    )}
  </>
)

const Group: FC<{
  column: BoardColumn
  cards: BoardCard[]
  suggestions?: SuggestionCard[]
  progress?: ProgressEntry[]
  /** "等你"一组页头的"全部提醒（n）"。 */
  reminders?: number
  /** 有平台没读到：空着时只说已读到的里面没有。 */
  incomplete: boolean
  now: number
}> = ({ column, cards, suggestions = [], progress = [], reminders, incomplete, now }) => {
  const rows = interleave(cards, progress)
  const open = column === 'done' ? DONE_OPEN : rows.length
  return (
    <section className={`board-group col-${column}`} data-group={column}>
      <h2>
        {BOARD_COLUMN_LABELS[column]}
        <span className="count">{cards.length + suggestions.length + progress.length}</span>
        {column === 'waiting_you' && reminders !== undefined ? (
          <a className="group-link" href="/ui/inbox" data-inbox-link>
            全部提醒（{reminders}）
          </a>
        ) : null}
      </h2>
      {cards.length + suggestions.length + progress.length === 0 ? (
        <p className="empty-note">
          {incomplete ? '已读到的内容里' : ''}
          {column === 'waiting_you' ? '没有待处理事项' : '没有任务'}
        </p>
      ) : null}
      {suggestions.map((card) => (
        <SuggestionCardView key={card.id} card={card} now={now} />
      ))}
      <Rows rows={rows.slice(0, open)} now={now} />
      {rows.length > open ? (
        <details className="more-done">
          <summary>再看 {rows.length - open} 件</summary>
          <Rows rows={rows.slice(open)} now={now} />
        </details>
      ) : null}
    </section>
  )
}

/** 只有"等你"一组带建议卡片。 */
const suggestionsFor = (column: BoardColumn, list: SuggestionCard[]) =>
  column === 'waiting_you' ? list : []

const byColumn = (cards: BoardCard[], column: BoardColumn) =>
  cards.filter((c) => c.column === column)

const progressFor = (column: BoardColumn, list: ProgressEntry[]) =>
  list.filter((e) => PROGRESS_COLUMN[e.state] === column)

export const BoardPage: FC<{ model: BoardModel }> = ({ model }) => {
  const { cards, now, layout, suggestions } = model
  const entries = model.progress?.entries ?? []
  const incomplete = progressIncomplete(model.progress)
  const waiting =
    byColumn(cards, 'waiting_you').length +
    suggestions.length +
    progressFor('waiting_you', entries).length
  const projects = [
    ...new Set([...cards.map((c) => c.workspace), ...suggestions.map((s) => s.workspace)]),
  ].sort()
  const asked = progressFor('waiting_you', entries).length > 0
  const platformRow =
    layout === 'projects' && entries.length > 0 ? (
      <section className="project-row" data-progress-row>
        <h2 className="project-name">平台上的事</h2>
        <div className="project-groups">
          {BOARD_COLUMNS.map((col) => (
            <Group
              key={col}
              column={col}
              cards={[]}
              progress={progressFor(col, entries)}
              incomplete={incomplete}
              now={now}
            />
          ))}
        </div>
      </section>
    ) : null
  return (
    <SitePage
      current="board"
      title="看板"
      tabTitle={waiting > 0 ? `(${waiting}) 看板` : '看板'}
      views={
        <Segmented
          label="排列"
          items={BOARD_LAYOUTS.map((l) => ({
            href: boardHref({ layout: l, workspace: model.workspace }),
            label: LAYOUT_LABEL[l],
            current: l === layout,
          }))}
        />
      }
      actions={
        <>
          {/* 手机底部栏没有日报，从这里进。 */}
          <ButtonLink
            href={sectionCrumb('reports').href}
            variant="ghost"
            iconLabel="日报"
            className="md:hidden"
          >
            <ReportIcon className="text-icon" />
          </ButtonLink>
          <ButtonLink
            href={
              model.workspace
                ? `/ui/tasks/new?workspace=${encodeURIComponent(model.workspace)}`
                : '/ui/tasks/new'
            }
            variant="primary"
          >
            新建任务
          </ButtonLink>
        </>
      }
    >
      <div data-legacy="">
        <div className="board-tools">
          <nav className="board-filter" aria-label="按项目筛选">
            <a href={boardHref({})} aria-current={model.workspace === null ? 'true' : undefined}>
              全部项目
            </a>
            {model.projects.refs.map((ws) => (
              <a
                key={ws}
                href={boardHref({ workspace: ws })}
                aria-current={ws === model.workspace ? 'true' : undefined}
              >
                {model.projects.of(ws)}
              </a>
            ))}
          </nav>
        </div>
        {model.progress ? <ProgressNotices progress={model.progress} /> : null}
        <div className={`board-tasks layout-${layout}`} data-layout={layout}>
          {cards.length + suggestions.length + entries.length === 0 ? (
            <p className="empty-note board-empty">
              {incomplete ? '已读到的内容里，' : ''}
              {model.workspace === null ? '还没有任务' : '这个项目下还没有任务'}
            </p>
          ) : null}
          {/* 平台上有事在等你时排最前，否则排在项目后面，不把项目里等你的压下去。 */}
          {asked ? platformRow : null}
          {layout === 'projects'
            ? projects.map((ws) => {
                const row = cards.filter((c) => c.workspace === ws)
                return (
                  <section key={ws} className="project-row" data-project={ws}>
                    <h2 className="project-name">{model.projects.of(ws)}</h2>
                    <div className="project-groups">
                      {BOARD_COLUMNS.map((col) => (
                        <Group
                          key={col}
                          column={col}
                          cards={byColumn(row, col)}
                          suggestions={suggestionsFor(
                            col,
                            suggestions.filter((s) => s.workspace === ws),
                          )}
                          reminders={model.reminders}
                          incomplete={incomplete}
                          now={now}
                        />
                      ))}
                    </div>
                  </section>
                )
              })
            : (layout === 'list' ? LIST_ORDER : BOARD_COLUMNS).map((col) => (
                <Group
                  key={col}
                  column={col}
                  cards={byColumn(cards, col)}
                  suggestions={suggestionsFor(col, suggestions)}
                  progress={progressFor(col, entries)}
                  reminders={model.reminders}
                  incomplete={incomplete}
                  now={now}
                />
              ))}
          {asked ? null : platformRow}
        </div>
      </div>
    </SitePage>
  )
}

/** 看板"等你"里的建议卡片（D18）：目标、项目、谁提的，链接到建议页。 */
export interface SuggestionCard {
  id: string
  workspace: string
  /** 项目名称。 */
  project: string
  /** 目标（一行）；带外部内容的为 null，卡片上只写固定说明。 */
  goal: string | null
  by: string
  created_at: string
}

export const SuggestionCardView: FC<{ card: SuggestionCard; now: number }> = ({ card, now }) => (
  <article
    className="task-card col-waiting_you kind-suggestion"
    data-suggestion-id={card.id}
    data-column="waiting_you"
    data-workspace={card.workspace}
  >
    <h3 className="title">
      <a href={suggestionHref(card.id)}>{card.goal ?? '含外部内容的建议，点开看全文'}</a>
    </h3>
    <div className="meta">
      <span className="ws">{card.project}</span>
      <span className="tag">待批的建议</span>
      {card.goal === null ? (
        <span className="tag external" data-external="true" data-badge="external">
          含外部内容
        </span>
      ) : null}
      <span className="who">{card.by} 提的</span>
      <Time iso={card.created_at} now={now} />
    </div>
    <a className="btn primary small" href={suggestionHref(card.id)}>
      去处理
    </a>
  </article>
)
