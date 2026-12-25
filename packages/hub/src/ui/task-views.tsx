import {
  AUTO_ACCEPTED_TEXT,
  AWAITING_EVIDENCE_TEXT,
  agreedOnPlatform,
  autoProgressText,
  BOARD_COLUMN_LABELS,
  BOARD_COLUMNS,
  type BoardColumn,
  CHECKERS,
  type CheckResult,
  type ClaimEndReason,
  type ClaimView,
  DECISION_TEXT_MAX,
  type DeliverableFieldSpec,
  type DeliverableSpec,
  type EvidenceKind,
  expectsOwner,
  HANDOFF_NOTE_MAX,
  type HandoffMode,
  isTerminalStatus,
  NO_SIGN_OFF_TEXT,
  type NormalizedField,
  OBSERVATION_MEASURE_HINT,
  observationWords,
  PLATFORM_SIGN_OFF_TEXT,
  type PlatformSignOffStatus,
  type ProgressEntry,
  passedCheckLabels,
  platformSignOffProblem,
  type ReportQuestion,
  resumedText,
  SELF_CLOSING_TEXT,
  SKILLS_PER_TASK_MAX,
  type SubmissionView,
  showsLastRead,
  signOffReason,
  signOffText,
  submissionStateText,
  TASK_STAGE_LABELS,
  TASK_STATUS_LABEL,
  type TaskAttempt,
  type TaskDeliveryDetail,
  type TaskStage,
  type TaskView,
  taskAssignee,
  USER_ACTOR,
  WITHDRAW_LIMITS_TEXT,
} from '@raindown/core'
import { type FC, Fragment, type ReactNode } from 'react'
import { deliverableLabels } from './deliverable-label.ts'
import { BOARD_LAYOUTS, type BoardLayout, FIELD_PREFIX } from './forms.ts'
import {
  OUTCOMES_DOC,
  type TaskOutcomeLine,
  TaskOutcomes,
  type TaskSuggestionLine,
  TaskSuggestions,
} from './outcome-views.tsx'
import {
  AbsoluteTime,
  kbEntryHref,
  REASON_LABEL,
  Shell,
  SiteNav,
  type SiteSection,
  Snippet,
  Time,
} from './page.tsx'
import {
  type BoardProgress,
  interleave,
  type LinkedProgress,
  PROGRESS_COLUMN,
  progressIncomplete,
} from './progress-board.ts'
import {
  LinkedProgressLines,
  ProgressCard,
  ProgressNotices,
  type TaskProgress,
  TaskProgressSection,
} from './progress-views.tsx'
import type { ProjectNames } from './project-names.ts'
import { textareaValue } from './render.ts'
import {
  READONLY_HELP,
  SIGN_OFF_HELP,
  type SuggestionCard,
  SuggestionCardView,
} from './suggestion-views.tsx'
import type { ManagedResult, StoryEntry } from './task-story.ts'

/**
 * 看板、新建任务页与任务页的最小可用模板（add-delivery-tasks 第 7B 节，D14）。
 *
 * 只用 React 的默认转义输出动态文字，不使用 raw；不写内联脚本和内联样式。传进来的模型里
 * 所有文字已在路由中用登记值名单和 `redactSecrets` 遮蔽过。排版与样式留给第 7A 节：这里只保证
 * 结构正确、能用，并用 `data-*` 标出测试和样式要定位的元素。
 */

// ---------- 公共部分 ----------

export const STATUS_LABEL = TASK_STATUS_LABEL

/** 看板与任务页上的状态：自动完成与本人签收分开写；不用你看、只在等检查结果的不写"等验收"。 */
const stateText = (t: {
  status: TaskView['status']
  stage: TaskStage | null
  auto_accepted: boolean
}): string => autoProgressText(t) ?? (t.stage ? TASK_STAGE_LABELS[t.stage] : STATUS_LABEL[t.status])
const KIND_LABEL = { delivery: '交付任务', managed: '托管任务' } as const

export const taskHref = (id: string) => `/ui/tasks/${encodeURIComponent(id)}`

/** 页面出错时的提示：错误码、说明与逐条问题。 */
export interface PageError {
  code: string
  message: string
  problems: string[]
}

export const ErrorBanner: FC<{ error: PageError | null | undefined }> = ({ error }) =>
  error ? (
    <div className="page-error" role="alert" data-error-code={error.code}>
      <p>{error.message}</p>
      {error.problems.length > 0 ? (
        <ul>
          {error.problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      ) : null}
    </div>
  ) : null

/** 角色标识 → 显示名；角色文件不在了的没有这一项，显示标识。 */
export type RoleNames = ReadonlyMap<string, string>

/**
 * 页面上显示的人（add-role-claims 9A 的人读规矩，与命令行一致）：本人写"你本人"，角色写"角色 <名字>"
 * （角色文件不在了写标识），其他身份原样。
 */
export const personLabel = (actor: string, names?: RoleNames): string => {
  if (actor === USER_ACTOR) return '你本人'
  // 中枢自己写的记录（自动开出的任务等）：网页上写产品名。
  if (actor === 'hub') return 'Raindown'
  if (actor.startsWith('role:')) {
    const id = actor.slice('role:'.length)
    const name = names?.get(id)
    return name && name !== id ? `角色 ${name}（${id}）` : `角色 ${id}`
  }
  return actor
}

/** 这份结果单是谁、用哪份凭据交的（D12）：本人，或"角色 X，凭据 <编号>，代你交 / 角色自己交"。 */
export const submitterLabel = (
  s: Pick<SubmissionView, 'submitted_by' | 'credential' | 'on_behalf_of'>,
  names?: RoleNames,
): string =>
  s.credential.kind === 'user'
    ? '你本人'
    : `${personLabel(s.submitted_by, names)}，凭据 ${s.credential.id}，${s.on_behalf_of === 'user' ? '代你交' : '角色自己交'}`

/** 本人确认只认中枢给的 `self_confirmed`；助手代交的写明，免得被读成"自己交自己签"。 */
const confirmationLabel = (self: boolean | undefined, delegated: boolean) =>
  self ? (delegated ? '（本人确认，由助手代交）' : '（本人确认）') : ''

/** 证据线索的种类，只改显示，表单里的写法不变。 */
const EVIDENCE_KIND_LABEL: Record<EvidenceKind, string> = {
  url: '网页地址',
  path: '文件路径',
  commit: '提交记录',
}

export const TopBar: FC<{ current?: SiteSection | undefined }> = ({ current }) => (
  <header className="top">
    <a className="brand" href="/ui/board">
      <span className="logo" aria-hidden="true" />
      <span className="brand-name">Raindown</span>
    </a>
    <SiteNav current={current} />
    <div className="tools">
      <form method="post" action="/ui/logout">
        <button type="submit" className="btn ghost small">
          退出
        </button>
      </form>
    </div>
  </header>
)

// ---------- 看板 ----------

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

/** 最后读到几点；从没读到过时照实写。 */
const LastRead: FC<{ status: PlatformSignOffStatus }> = ({ status: s }) =>
  s.last_read_at === null ? (
    <>还没从 {s.platform} 读到过</>
  ) : (
    <>
      最后一次读到是 <AbsoluteTime iso={s.last_read_at} />
    </>
  )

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
    <Shell title={waiting > 0 ? `(${waiting}) 看板 · Raindown` : '看板 · Raindown'}>
      <body className="wide">
        <TopBar current="board" />
        <div className="board-tools">
          <a
            className="btn primary small"
            href={
              model.workspace
                ? `/ui/tasks/new?workspace=${encodeURIComponent(model.workspace)}`
                : '/ui/tasks/new'
            }
            data-action="new-task"
          >
            新建任务
          </a>
          <nav className="layout-switch" aria-label="排列">
            {BOARD_LAYOUTS.map((l) => (
              <a
                key={l}
                href={boardHref({ layout: l, workspace: model.workspace })}
                data-layout={l}
                aria-current={l === layout ? 'true' : undefined}
              >
                {LAYOUT_LABEL[l]}
              </a>
            ))}
          </nav>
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
        <main className={`board-tasks layout-${layout}`} data-layout={layout}>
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
        </main>
      </body>
    </Shell>
  )
}

// ---------- 新建任务 ----------

export interface NewTaskModel {
  projects: ProjectNames
  /** 合法的约定：名字、标题与版本；里面有没有人工确认（有就总要你看）。 */
  deliverables: { name: string; title: string; version: string; human_confirm: boolean }[]
  values: {
    workspace: string
    goal: string
    deliverable: string
    context: string
    parent: string
    /** 指给谁：角色标识；不指定为空。 */
    assignee: string
    /** 只读任务（D14）。 */
    readonly: boolean
    /** 我要亲自看（add-auto-accept D2）。 */
    sign_off: boolean
    /** 选的技能名（add-reviewed-knowledge D10）。 */
    skills: string[]
  }
  /** 知识库当前提交里可选的技能；读不到知识库为 null。 */
  skills: { name: string; version: string | null; description: string }[] | null
  /**
   * "指给谁"的候选：按项目列出能进这个项目的角色，登记了叫醒方式的标“已设为收通知”，能读外部内容的标出来
   * （它只能接只读任务）。
   */
  assignees: {
    workspace: string
    roles: { id: string; name: string; notified: boolean; external: boolean }[]
  }[]
  /** 每次渲染新生成的幂等键：重复提交同一张表单只建一张任务。 */
  key: string
  error?: PageError | null
  /** 是提交被拒后的重渲染：原来选的项目或约定不在列表里时提示它现在不可用。 */
  submitted?: boolean
}

/**
 * 项目与约定的下拉框：原来的选择不在可选项里时，放一个选中、禁用的占位项，
 * 浏览器不会默认改选第一项，必须重新选择；禁用的项不会被提交，服务端按缺字段拒绝。
 */
const Choice: FC<{
  id: string
  name: string
  what: string
  options: { value: string; label: string }[]
  selected: string
  /** 选过的那一项不在列表里时怎么称呼它；缺省写它的值。 */
  selectedLabel?: string
  submitted: boolean
}> = ({ id, name, what, options, selected, selectedLabel, submitted }) => {
  const known = options.some((o) => o.value === selected)
  return (
    <>
      <select id={id} name={name} defaultValue={known ? selected : ''} required>
        {known ? null : (
          <option value="" disabled>
            {submitted ? '请重新选择' : '请选择'}
            {what}
          </option>
        )}
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
      {!known && submitted && selected ? (
        <p className="field-problems" role="alert" data-unavailable={name}>
          原来选的{what}「{selectedLabel ?? selected}」现在不可用，请重新选择
        </p>
      ) : null}
    </>
  )
}

/**
 * 指给谁（可不选）：按项目分组列出能进那个项目的角色，登记了叫醒方式的标"已设为收通知"。
 * 选了不在所选项目里的角色时，由建任务服务拒绝并说明原因。脚本在场时只显示所选项目的那一组。
 */
const AssigneeChoice: FC<{ model: NewTaskModel }> = ({ model }) => {
  const chosen = model.values.assignee
  const listed = model.assignees.some((g) => g.roles.some((r) => r.id === chosen))
  return (
    <>
      <label htmlFor="nt-assignee">指给谁（可不选）</label>
      <select id="nt-assignee" name="assignee" defaultValue={chosen} data-assignee>
        <option value="">不指定：由符合条件的角色领取，不通知谁</option>
        {chosen !== '' && !listed ? (
          <option value={chosen}>角色 {chosen}（现在不可用）</option>
        ) : null}
        {model.assignees.map((g) => (
          <optgroup
            key={g.workspace}
            label={`项目“${model.projects.of(g.workspace)}”里的角色`}
            data-workspace={g.workspace}
          >
            {g.roles.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name && r.name !== r.id ? `${r.name}（${r.id}）` : r.id}
                {r.notified ? ' · 已设为收通知' : ''}
                {r.external ? ' · 能读外部内容，只接只读任务' : ''}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
      <p className="help">
        指给一个角色后，只有它和你本人能领。标“已设为收通知”的，建好后 Raindown
        会尝试通知它；其余的（自己来）要它自己来查。
      </p>
    </>
  )
}

/** 新建任务选技能（add-reviewed-knowledge D10）：最多 3 个，建任务时固定当时的版本。 */
const SkillChoice: FC<{ model: NewTaskModel }> = ({ model }) => (
  <fieldset className="skill-choice" data-field="skills">
    <legend>要用的技能（可不选，最多 {SKILLS_PER_TASK_MAX} 个）</legend>
    {model.skills === null ? (
      <p className="help" data-skills-unavailable>
        现在读不到知识库，列不出技能。可以先不选技能建任务。
      </p>
    ) : model.skills.length === 0 ? (
      <p className="help">知识库里还没有技能。</p>
    ) : (
      <>
        {model.skills.map((sk) => (
          <label key={sk.name} className="check">
            <input
              type="checkbox"
              name="skills"
              value={sk.name}
              defaultChecked={model.values.skills.includes(sk.name)}
            />
            {sk.name}
            {sk.version ? `（版本 ${sk.version}）` : ''}
            {sk.description ? <span className="help"> · {sk.description}</span> : null}
          </label>
        ))}
        <p className="help">
          选中的技能会随任务交给角色参考，Raindown
          不会自动执行；建任务时会按当时的版本固定，之后改技能不影响这张任务。
        </p>
      </>
    )}
  </fieldset>
)

export const NewTaskPage: FC<{ model: NewTaskModel }> = ({ model }) => {
  const v = model.values
  const deliverableTitles = deliverableLabels(model.deliverables)
  const confirmed = model.deliverables.flatMap((d) =>
    d.human_confirm ? [deliverableTitles.get(d.name) ?? d.title] : [],
  )
  return (
    <Shell title="新建任务 · Raindown">
      <body>
        <TopBar current="new" />
        <main className="task-page">
          <ErrorBanner error={model.error} />
          <form
            method="post"
            action="/ui/tasks"
            encType="multipart/form-data"
            className="task-form"
            data-form="create"
          >
            <input type="hidden" name="_key" value={model.key} />
            <label htmlFor="nt-workspace">项目（必填）</label>
            <Choice
              id="nt-workspace"
              name="workspace"
              what="项目"
              options={model.projects.refs.map((ws) => ({
                value: ws,
                label: model.projects.of(ws),
              }))}
              selected={v.workspace}
              selectedLabel={model.projects.of(v.workspace)}
              submitted={model.submitted === true}
            />
            <label htmlFor="nt-goal">目标（必填）</label>
            <textarea
              id="nt-goal"
              name="goal"
              rows={4}
              maxLength={4000}
              required
              placeholder="写清楚要做成什么"
              defaultValue={textareaValue(v.goal)}
            />
            <label htmlFor="nt-deliverable">交付约定（必填）</label>
            <Choice
              id="nt-deliverable"
              name="deliverable"
              what="交付约定"
              options={model.deliverables.map((d) => ({
                value: d.name,
                label: deliverableTitles.get(d.name) ?? d.title,
              }))}
              selected={v.deliverable}
              submitted={model.submitted === true}
            />
            <AssigneeChoice model={model} />
            <label className="check" htmlFor="nt-readonly" data-field="readonly">
              <input
                type="checkbox"
                id="nt-readonly"
                name="readonly"
                value="yes"
                defaultChecked={v.readonly}
              />
              只读
            </label>
            <p className="help">{READONLY_HELP}</p>
            <label className="check" htmlFor="nt-sign-off" data-field="sign_off">
              <input
                type="checkbox"
                id="nt-sign-off"
                name="sign_off"
                value="yes"
                defaultChecked={v.sign_off}
              />
              我要亲自看
            </label>
            <p className="help" data-sign-off-help>
              {SIGN_OFF_HELP}
              {confirmed.length > 0
                ? `${confirmed.map((c) => `“${c}”`).join('、')}里有人工确认，不勾也会等你签收。`
                : null}
            </p>
            <SkillChoice model={model} />
            <label htmlFor="nt-context">参考资料（一行一条，可不填）</label>
            <textarea
              id="nt-context"
              name="context"
              rows={3}
              placeholder="例如网页地址、文件路径或笔记编号"
              defaultValue={textareaValue(v.context)}
            />
            <label htmlFor="nt-parent">上级任务（可不填）</label>
            <input id="nt-parent" name="parent" defaultValue={v.parent} placeholder="填任务编号" />
            <button type="submit" className="btn primary">
              创建任务
            </button>
          </form>
        </main>
        {/* 同源外部脚本：按所选项目过滤"指给谁"。前半段的收件箱刷新在这一页找不到看板，直接退出。 */}
        <script src="/ui/static/app.js" defer />
      </body>
    </Shell>
  )
}

// ---------- 任务页 ----------

/** 交结果表单：保留的输入与逐字段的问题；疑似密钥的值已清空。 */
export interface SubmitFormModel {
  claim_id: string
  key: string
  summary: string
  /**
   * 按字段名保留的输入（证据为一行一条的文字）。按字段名查的表一律用 Map：约定字段可以叫
   * constructor 这类名字，普通对象会读到继承的属性。
   */
  values: Map<string, string>
  problems: { summary: string[]; fields: Map<string, string[]>; other: string[] }
}

/** 签收、退回没通过时回填的文字与框旁的提示；只针对当时待验收的那份结果单。 */
export interface DecisionDraft {
  kind: 'accept' | 'return'
  submission_id: string
  text: string
  problem: string | null
}

export interface BlockedInfo {
  /** 现在这一问（或这次卡住）在账本里的序号：回答和重试都带上它，问题变了就不算数。 */
  seq: number
  reason: string
  message: string
  question: ReportQuestion | null
  missing: string | null
  tried: string | null
  /** 托管任务卡住前的最后几行终端输出。 */
  tail: readonly string[]
}

/** 换手区（D11）：只给本人；试单、托管任务、已结束的任务没有。 */
export interface HandoffModel {
  /** 能做的动作：待领只能转给，进行中、卡住、等验收三种都能做。 */
  modes: HandoffMode[]
  /** 页面看到的最近一次领取（含已结束的）；从没被领过为 null。作隐藏字段回传。 */
  latest_claim_id: string | null
  /** 等验收时页面看到的待验收结果单；作隐藏字段回传。 */
  pending_submission_id: string | null
  /** 中枢给的"要不要停手确认"，页面不再自己推。 */
  stop_required: boolean
  /** 能进这个项目的角色（转给的目标）。 */
  roles: { id: string; name: string }[]
  /** 最近一次领取的领取人；是角色时带它各凭据最近使用时间里最晚的那个。 */
  previous: {
    label: string
    role: boolean
    /** 上一位角色的标识（角色还在时才有），用来做直达角色页的链接和下拉框里的标注。 */
    role_id: string | null
    last_used_at: string | null
  } | null
  /** 换手或到期后旧领取被拒的次数（只在内存里，重启清零）。 */
  rejected: TaskDeliveryDetail['rejected']
  /** 换手失败后回填的留言与所选角色（勾选框一律不回填）。 */
  note: string
  to: string
}

/** 任务页上的中枢取证：说法由路由用 core 的同一份文字算好，页面不另起说法。 */
export interface EvidenceModel {
  submission_id: string
  attempt: number
  /** 页面所见的状态：签收确认原样带回（pending 正在查、pass、fail、unknown）。 */
  outcome: 'pending' | 'pass' | 'fail' | 'unknown'
  /** "没通过""没测成（Raindown 检查中途停了）"这样的说法（不带第几次）。 */
  text: string
}

export interface TaskPageModel {
  task: TaskView
  /** 项目名称。 */
  project: string
  stage: TaskStage | null
  /** 阶段的补充说明（core 的 taskStageNote）；没有为 null。 */
  stage_note: string | null
  /** 这一轮通知后没人来领（D13）：入队时记下的角色、起算时间和等待时长；不是这种情况为 null。 */
  overdue: {
    role: string
    queued_at: string
    pickup_minutes: number
    /** 角色此刻还在（角色页打得开）。 */
    role_exists: boolean
  } | null
  /** 这一轮由角色建单、仍在首轮待领时，建单的角色标识（D8）；其余为 null。 */
  role_created: string | null
  /** 你退回了自动完成的结果、还没人重新领：原因，现在指给谁（没指给谁为 null），上一版是不是你自己交的。 */
  returned: {
    reason: string
    assignee: string | null
    by_self: boolean
    /** 撤回的是在哪个平台上的签收；退回自动完成的为 null。 */
    platform: string | null
  } | null
  claims: ClaimView[]
  submissions: SubmissionView[]
  /** 谁处理、谁交的、谁签收（中枢给的三行事实）；托管任务为 null。 */
  record: TaskDeliveryDetail['record'] | null
  /** 换手时作废的结果单编号。 */
  voided_by_handoff: string[]
  /** 刚换手作废的那份结果单（换手成功后的结果页写明）。 */
  voided_now: string | null
  handoff: HandoffModel | null
  /** 领取结束后旧的一方又来写、被拒收的次数（中枢内存计数，只给本人看）。有换手区时显示在换手区，任务已结束时显示在领取记录里。 */
  rejected: TaskDeliveryDetail['rejected']
  /** 角色标识 → 显示名。 */
  names: RoleNames
  /** 这张任务带外部内容（D12）：角色写来的文字折叠起来、标明来自外部。 */
  external: boolean
  /** 现在的持有人（领取人，或待领时指给的角色）按领取规则已不能继续时的角色标识（D11）；其余为 null。 */
  holder_ineligible: string | null
  blocked: BlockedInfo | null
  /** 没等到你回答就接着做了的最后一问（或卡住说明）和一共几次；没有为 null。 */
  resumed: { text: string; actor: string; count: number } | null
  /** 托管任务卡住、在等你时能做什么：批准或驳回，或者重试；回复总能写。其余情况为 null。 */
  managed: { approval: boolean; retry: boolean } | null
  /** 回答没发出去时写着的文字；没有为空。 */
  reply_draft: string
  /** 托管任务每次执行的明细（排查用）；交付任务为空。 */
  attempts: TaskAttempt[]
  /** 托管任务的结果：没结束，或没有可写的为 null；交付任务看结果单。 */
  result: ManagedResult | null
  /** 没有做得到读写限制的电脑而没开始时，中枢写下的原始说明（排查用）；其余为 null。 */
  run_note: string | null
  /** 托管任务的经过，最近的在最前；交付任务为空。 */
  story: StoryEntry[]
  /** 本人领着、正在做或提问后没等到回答时的交结果表单。 */
  submit: SubmitFormModel | null
  /** 当前待验收的结果单（签收、退回针对它）。 */
  pending: string | null
  /** 自动完成、还能退回的结果单；其余为 null。 */
  auto_accepted: string | null
  /** 在平台上签收、还能撤回的结果单（add-platform-signoff D8）；其余为 null。 */
  withdrawable: string | null
  /** 等你签收时平台那边到哪一步了；没启用、不在等你签收时为 null。 */
  sign_off: PlatformSignOffStatus | null
  /** 在平台上签收过、后来由你撤回的：结果单编号 → 当时的签收。 */
  withdrawn: ReadonlyMap<string, { platform: string; at: string }>
  /** 签收或退回失败后回填的文字（同一份待验收单才有）。 */
  decision: DecisionDraft | null
  /** 中枢取证（add-observations-and-triage D22）：当前结果单的状态；约定里没有中枢取证时为 null。 */
  evidence: EvidenceModel | null
  /** 签收时确认过的取证：结果单编号 → "没通过（已确认）· 第 1 次"这样的说法。 */
  evidence_acks: ReadonlyMap<string, string>
  /**
   * 这张任务的结果单被自动审查的情况（add-observations-and-triage D15），按结果单列出；不参与审查的任务为 null。
   */
  reviews: ReviewSection[] | null
  /** 这张任务本身是自动化开的审查任务时：审的是哪张任务的哪一份结果单、怎么结束的；其余为 null。 */
  review_task: ReviewTaskInfo | null
  /** 只读任务（D14）：领它的只能读和记录。 */
  readonly: boolean
  /** 自动化开的任务（D14）：哪个角色的哪条规则开的；其余为 null。 */
  automation: { role: string; rule: string } | null
  /** 由建议批出的任务（D13）：建议编号；其余为 null。 */
  from_suggestion: string | null
  /** 参考资料：数据源、建议、任务的标识换成名称和链接，查不到的照旧显示标识。 */
  context: ContextRef[]
  /** 监测记录里的数据源标识 → 名称；查不到的没有这一项。 */
  source_names: ReadonlyMap<string, string>
  /** 监测记到这张任务上的越线与恢复（D14 的"观察"），新的在前；对象只写摘要。 */
  observations: {
    seq: number
    at: string
    kind: 'crossed' | 'recovered'
    source: string
    /** 没写对象名（数据源整体）为 null。 */
    subject: string | null
  }[]
  /** 建单时固定的规范与技能（add-reviewed-knowledge D9、D10）；托管任务与试单为 null。 */
  knowledge: TaskKnowledgeView | null
  /** 这张任务提出的建议、出处里写了这张任务的决策的度量（add-decision-outcomes D8）；没接上时为 null。 */
  links: { suggestions: TaskSuggestionLine[]; outcomes: TaskOutcomeLine[] } | null
  /** 关联的平台事项（add-platform-progress D6）；没有时没有。 */
  progress?: TaskProgress | null
  error?: PageError | null
  now: number
}

/** 参考资料里的一条：能认出是什么的带种类、名称和链接，其余原样显示。 */
export type ContextRef = { text: string } | { kind: string; name: string; href: string }

/** 固定的一条规范，加上它在知识库当前提交里的情况。 */
export interface PinnedNormView {
  id: string
  /** 知识库里现在的标题；已删除或读不到时为 null。 */
  title: string | null
  version: number
  effective_on: string
  text: string
  /** 由程序检查时的检查名；需要人核对为 null。 */
  checked_by: string | null
  /** 当前提交里：`same` 还是这一版，`newer` 已有新版，`gone` 已不在，`unknown` 现在读不到知识库。 */
  now: 'same' | 'newer' | 'gone' | 'unknown'
}

export interface PinnedSkillView {
  id: string
  version: string | null
  description: string
  now: 'same' | 'newer' | 'gone' | 'unknown'
}

/**
 * 任务页"规范与技能"一节的三种来路（add-reviewed-knowledge D15）：建单事件里没有 `knowledge`（知识库启用前的旧任务）、
 * 建单时读不到知识库、正常固定（其中可能有放不下没带的规范）。三种说法不同，不能把"不知道"写成"没有"。
 */
export type TaskKnowledgeView =
  | { state: 'missing' }
  | { state: 'unavailable' }
  | {
      state: 'ok'
      norms: PinnedNormView[]
      omitted: number
      skills: PinnedSkillView[]
    }

/** 一份结果单的一条审查记录（D15）：没开、已开待交、受限没开、被取代、失败、已完成。 */
export type ReviewLine =
  | { kind: 'waiting'; actor: string | null; task: string }
  | { kind: 'failed' | 'superseded' | 'cancelled'; task: string }
  | {
      kind: 'done'
      task: string
      /** 审查任务交的结果单（交了就结束的那一份）与它的约定副本，原样按字段显示，不按字段名做任何判断。 */
      opinion: { sub: SubmissionView; spec: DeliverableSpec } | null
      external: boolean
    }
  | { kind: 'limit'; role: string; rule: string }
  | { kind: 'misconfigured'; role: string; rule: string; reason: string }

export interface ReviewSection {
  submission_id: string
  /** 第几份结果单（从 1 数）。 */
  nth: number
  lines: ReviewLine[]
}

export interface ReviewTaskInfo {
  task: string
  submission_id: string
  closed: 'review_submitted' | 'superseded' | null
}

/** 约定副本里由必填检查要求的字段名。 */
export function requiredFieldNames(spec: DeliverableSpec): Set<string> {
  const names = new Set<string>()
  for (const check of spec.checks) {
    if (check.checker !== 'required_fields') continue
    const fields = (check.params as { fields?: unknown }).fields
    if (Array.isArray(fields)) for (const f of fields) if (typeof f === 'string') names.add(f)
  }
  return names
}

/** 检查项的叫法；Raindown 自己去查的那一项在网页上统一叫"自动检查"。 */
const checkerLabel = (id: string) =>
  id === 'hub_probe'
    ? '自动检查'
    : Object.hasOwn(CHECKERS, id)
      ? CHECKERS[id as keyof typeof CHECKERS].label
      : id

const FieldValue: FC<{ field: NormalizedField }> = ({ field }) => {
  switch (field.type) {
    case 'text':
      return <pre className="field-text">{field.text}</pre>
    case 'choice':
      return <span>{field.choice}</span>
    case 'number':
      return <span>{String(field.number)}</span>
    case 'evidence':
      return (
        <ul className="evidence">
          {field.refs.map((r) => (
            <li key={`${r.kind}:${r.ref}`}>
              {EVIDENCE_KIND_LABEL[r.kind]}：{r.ref}
            </li>
          ))}
        </ul>
      )
  }
}

const CheckLine: FC<{ result: CheckResult }> = ({ result }) => (
  <li data-check={result.checker} data-outcome={result.outcome}>
    {result.outcome === 'needs_human' ? (
      `要本人确认：${result.prompt}`
    ) : (
      <>
        {checkerLabel(result.checker)}：
        {result.outcome === 'pass'
          ? '通过'
          : result.outcome === 'pending'
            ? '提交时已安排检查'
            : `不通过（${result.problems.map((p) => p.message).join('；')}）`}
      </>
    )}
  </li>
)

/** 角色写来、可能来自外部的文字（D12）：折叠起来并标明，点开才看。不带外部内容时原样显示。 */
export const external = (on: boolean, body: ReactNode): ReactNode =>
  on ? (
    <details className="external" data-external="true">
      <summary>来自外部的内容，点开查看</summary>
      {body}
    </details>
  ) : (
    body
  )

/** 签收人、退回人后面补一句：哪个时候、在哪个平台上作的决定。 */
const OnPlatform: FC<{ platform: string; at: string }> = ({ platform, at }) => (
  <span data-on-platform>
    （<AbsoluteTime iso={at} /> 在 {platform} 上）
  </span>
)

const Submission: FC<{
  sub: SubmissionView
  spec: DeliverableSpec
  now: number
  nth: number
  names: RoleNames
  /** 换手时作废的（不是取消时作废的）。 */
  handedOff: boolean
  /** 页面里 `#actions` 的落点：看板"去处理"先带人看到最新一份结果单。 */
  anchor?: boolean
  /** 这份结果单的中枢取证（只有当前那份有）。 */
  evidence?: EvidenceModel | undefined
  /** 签收时确认过的取证说法。 */
  ack?: string | undefined
  /** 在平台上签收过、后来撤回的，当时在哪签的。 */
  withdrawn?: { platform: string; at: string } | undefined
  external: boolean
  /** 任务此刻的状态与阶段：只在等自动检查时，当前这份不写"待验收"。 */
  task: { status: TaskView['status']; stage: TaskStage | null }
  /** 交了就自动结束的任务（试单、自动开的审查）：没有人要签收，不列"要本人确认"。 */
  selfClosing: boolean
}> = ({
  sub,
  spec,
  now,
  nth,
  names,
  handedOff,
  anchor,
  evidence,
  ack,
  withdrawn,
  external: isExternal,
  task,
  selfClosing,
}) => {
  const labels = new Map(spec.fields.map((f) => [f.name, f.label]))
  const state =
    sub.state === 'void'
      ? handedOff
        ? '已作废（换手）'
        : '已作废（任务取消）'
      : submissionStateText(sub.state, task)
  const platform = sub.decision?.platform_answer
  return (
    <article
      className="submission"
      id={anchor ? 'actions' : undefined}
      data-submission-id={sub.submission_id}
      data-state={sub.state}
    >
      <h3>
        第 {nth} 份结果单 · {state}
        <small className="sid">
          <code>{sub.submission_id}</code>
        </small>
      </h3>
      <p className="submitted-by" data-submitted-by={sub.submission_id}>
        谁交的：{submitterLabel(sub, names)}
        <span className="when">
          {' '}
          · <Time iso={sub.submitted_at} now={now} />
        </span>
      </p>
      {external(
        isExternal,
        <dl className="fields">
          <dt>结论</dt>
          <dd>{sub.summary}</dd>
          {sub.fields.map((f) => (
            <Fragment key={f.name}>
              <dt>{labels.get(f.name) ?? f.name}</dt>
              <dd>
                <FieldValue field={f} />
              </dd>
            </Fragment>
          ))}
        </dl>,
      )}
      {sub.checks ? (
        <ul className="checks">
          {sub.checks
            .filter((r) => !selfClosing || r.outcome !== 'needs_human')
            // 自动检查已有最新状态（下面单独一行）时，不再写"提交时已安排检查"。
            .filter((r) => !evidence || r.outcome !== 'pending')
            .map((r, i) => (
              <CheckLine key={i} result={r} />
            ))}
        </ul>
      ) : null}
      {evidence ? (
        <p
          className="evidence"
          data-evidence={evidence.outcome}
          data-evidence-attempt={evidence.attempt}
        >
          自动检查：{evidence.text}（第 {evidence.attempt} 次）
        </p>
      ) : null}
      {sub.decision && sub.state === 'accepted' ? (
        <p className="decision" data-decision="accepted">
          签收人 <span className="who">{personLabel(sub.decision.by, names)}</span>
          {confirmationLabel(sub.decision.self_confirmed, sub.on_behalf_of === 'user')}
          {platform ? <OnPlatform platform={platform.platform} at={platform.answered_at} /> : null}
          {sub.decision.text ? `：${sub.decision.text}` : ''}
        </p>
      ) : null}
      {ack && sub.state === 'accepted' ? (
        <p className="decision" data-evidence-ack>
          签收时自动检查：{ack}
        </p>
      ) : null}
      {sub.decision && sub.state === 'returned' ? (
        <p className="decision" data-decision="returned">
          {withdrawn ? (
            <>
              你 <AbsoluteTime iso={withdrawn.at} /> 在 {withdrawn.platform} 上签收过，后来撤回了
            </>
          ) : (
            <>
              由 <span className="who">{personLabel(sub.decision.by, names)}</span>
              {platform ? (
                <OnPlatform platform={platform.platform} at={platform.answered_at} />
              ) : null}{' '}
              退回
            </>
          )}
          ，原因：
          {sub.decision.text ?? ''}
        </p>
      ) : null}
    </article>
  )
}

/** 约定里一条检查在页面上的整句说明：什么时候查、查什么。 */
const checkSentence = (ch: DeliverableSpec['checks'][number]): string => {
  const when = Object.hasOwn(CHECKERS, ch.checker)
    ? CHECKERS[ch.checker as keyof typeof CHECKERS].phase
    : 'intake'
  const prompt = typeof ch.params.prompt === 'string' ? ch.params.prompt : ''
  if (ch.checker === 'hub_probe') return `提交后：自动检查数据源 ${ch.params.source} 登记的地址`
  if (ch.checker === 'required_fields') return '交的时候：必填项要填齐'
  if (ch.checker === 'human_confirm') return `验收时：要本人${prompt}`
  return `${when === 'review' ? '验收时' : '交的时候'}：${checkerLabel(ch.checker)}`
}

const Deliverable: FC<{ task: TaskView; selfClosing: boolean }> = ({ task, selfClosing }) => {
  const d = task.deliverable
  if (!d) return null
  const required = requiredFieldNames(d.spec)
  return (
    <section className="deliverable" data-section="deliverable">
      <h2>交付约定</h2>
      <p>{d.spec.title}</p>
      {d.spec.description ? <p>{d.spec.description}</p> : null}
      <ul className="spec-fields">
        {d.spec.fields.map((f) => (
          <li key={f.name} data-spec-field={f.name}>
            {f.label}
            {required.has(f.name) ? ' · 必填' : ''}
            {f.help ? ` · ${f.help}` : ''}
          </li>
        ))}
      </ul>
      <ul className="spec-checks">
        {d.spec.checks
          .filter((ch) => !selfClosing || ch.checker !== 'human_confirm')
          .map((ch, i) => (
            <li key={i}>{checkSentence(ch)}</li>
          ))}
      </ul>
      {d.spec.observation ? (
        <p className="observation" data-observation={String(d.spec.observation.days)}>
          {observationWords(d.spec.observation.days).slice(0, -OBSERVATION_MEASURE_HINT.length)}
          <a href={OUTCOMES_DOC}>{OBSERVATION_MEASURE_HINT}</a>
        </p>
      ) : null}
    </section>
  )
}

const Problems: FC<{ list: string[] | undefined }> = ({ list }) =>
  list && list.length > 0 ? (
    <ul className="field-problems" role="alert">
      {list.map((p) => (
        <li key={p}>{p}</li>
      ))}
    </ul>
  ) : null

/** 一个结果单字段的输入：短文本为文本框（限长）、选项为单选、数值为数字框、证据为多行文本框。 */
const FieldInput: FC<{
  field: DeliverableFieldSpec
  value: string
  required: boolean
  problems: string[] | undefined
}> = ({ field, value, required, problems }) => {
  const name = `${FIELD_PREFIX}${field.name}`
  const id = `f-${field.name}`
  const invalid = problems && problems.length > 0 ? 'true' : undefined
  return (
    <div
      className={`form-field${invalid ? ' has-problem' : ''}`}
      data-field={field.name}
      data-required={required ? 'true' : undefined}
    >
      <label htmlFor={id}>
        {field.label}
        {required ? <span className="required">（必填）</span> : null}
      </label>
      {field.help ? <p className="help">{field.help}</p> : null}
      {field.type === 'text' ? (
        <textarea
          id={id}
          name={name}
          rows={3}
          maxLength={field.max_length}
          aria-required={required ? 'true' : undefined}
          aria-invalid={invalid}
          defaultValue={textareaValue(value)}
        />
      ) : field.type === 'choice' ? (
        <fieldset id={id} aria-invalid={invalid}>
          {field.options.map((o, i) => (
            <label key={o} htmlFor={`${id}-${i}`}>
              <input
                type="radio"
                id={`${id}-${i}`}
                name={name}
                value={o}
                defaultChecked={o === value}
              />
              {o}
            </label>
          ))}
        </fieldset>
      ) : field.type === 'number' ? (
        <input
          id={id}
          name={name}
          type="number"
          step={field.integer ? '1' : 'any'}
          min={field.min === undefined ? undefined : String(field.min)}
          max={field.max === undefined ? undefined : String(field.max)}
          defaultValue={value}
          aria-required={required ? 'true' : undefined}
          aria-invalid={invalid}
        />
      ) : (
        <textarea
          id={id}
          name={name}
          rows={Math.min(field.max_items, 5)}
          aria-required={required ? 'true' : undefined}
          aria-invalid={invalid}
          defaultValue={textareaValue(value)}
        />
      )}
      <Problems list={problems} />
    </div>
  )
}

const SubmitForm: FC<{ task: TaskView; form: SubmitFormModel }> = ({ task, form }) => {
  const spec = task.deliverable?.spec
  if (!spec) return null
  const required = requiredFieldNames(spec)
  return (
    <form
      method="post"
      action={`${taskHref(task.id)}/submit`}
      encType="multipart/form-data"
      className="task-form"
      data-form="submit"
    >
      <input type="hidden" name="_claim" value={form.claim_id} />
      <input type="hidden" name="_key" value={form.key} />
      {task.status === 'blocked' ? <h3>或者不等回答，直接交结果</h3> : null}
      <Problems list={form.problems.other} />
      <div
        className={`form-field${form.problems.summary.length > 0 ? ' has-problem' : ''}`}
        data-field="_summary"
        data-required="true"
      >
        <label htmlFor="f-_summary">
          结论<span className="required">（必填）</span>
        </label>
        <textarea
          id="f-_summary"
          name="_summary"
          rows={3}
          maxLength={2000}
          aria-required="true"
          aria-invalid={form.problems.summary.length > 0 ? 'true' : undefined}
          defaultValue={textareaValue(form.summary)}
        />
        <Problems list={form.problems.summary} />
      </div>
      {spec.fields.map((f) => (
        <FieldInput
          key={f.name}
          field={f}
          value={form.values.get(f.name) ?? ''}
          required={required.has(f.name)}
          problems={form.problems.fields.get(f.name)}
        />
      ))}
      <button
        type="submit"
        className={`btn ${task.status === 'blocked' ? 'secondary' : 'primary'}`}
      >
        交结果
      </button>
    </form>
  )
}

const ActionButton: FC<{
  task: TaskView
  action: string
  label: string
  tone?: string
  blockSeq?: number
}> = ({ task, action, label, blockSeq, tone = 'secondary' }) => (
  <form
    method="post"
    action={`${taskHref(task.id)}/${action}`}
    encType="multipart/form-data"
    data-form={action}
  >
    {blockSeq !== undefined ? <input type="hidden" name="_block" value={blockSeq} /> : null}
    <button type="submit" className={`btn ${tone}`}>
      {label}
    </button>
  </form>
)

const isTrialTask = (task: TaskView) =>
  task.contract.kind === 'delivery' && task.contract.trial !== undefined

/** 交了就自动结束的：试单，或自动开的审查（按建单标记，见 `reviewTaskInfo`）。 */
const selfClosing = (model: TaskPageModel) => isTrialTask(model.task) || model.review_task !== null

/** 因领取到期而卡住（D10）：不接受回答，只能换手或取消。 */
const expiredBlock = (model: TaskPageModel) => model.blocked?.reason === 'claim_expired'

/** 操作区的标题：直接说当前这一步。 */
function actionsTitle(model: TaskPageModel): string | null {
  const { task } = model
  if (expiredBlock(model) || model.overdue) return '安排这张任务'
  if (task.status === 'queued') return '领取'
  if (task.status === 'blocked') return '回答问题'
  if (model.pending) return model.stage === 'working' ? AWAITING_EVIDENCE_TEXT : '验收'
  if (model.submit) return '交结果'
  return null
}

/** 换手的保证与不保证（D11）：只在需要停手确认时显示。 */
const HandoffPromise: FC = () => (
  <div className="handoff-promise" data-handoff-promise>
    <p>
      <strong>换手能保证的：</strong>
    </p>
    <ul>
      <li>旧的领取不能再往 Raindown 写任何东西；你确认它停下之后，新接手的人才能写。</li>
    </ul>
    <p>
      <strong>换手不能保证的：</strong>
    </p>
    <ul>
      <li>
        旧工具在本机上已经在跑的程序、改过的文件、推过的提交、发出的消息，Raindown
        看不见，也拦不住。
      </li>
      <li>"已停下"是否属实，Raindown 没法核实。</li>
      <li>旧角色如果还能进这个项目，照样能读这张任务。</li>
      <li>同一个角色的另一份凭据，仍有这个角色的权限。</li>
      <li>不同任务之间不互相拦：别的任务也在改同一份内容时，Raindown 不会拦着两边同时改。</li>
    </ul>
  </div>
)

/** 旧领取又来写、被拒收的一行：换手区和领取记录共用同一句。 */
const RejectedLine: FC<{ r: TaskDeliveryDetail['rejected'][number]; now: number }> = ({
  r,
  now,
}) => (
  <p className="rejected" data-rejected={r.claim_id}>
    {r.reason === 'expired' ? '到期后' : '换手后'}，旧的一方又来写了 {r.count}{' '}
    次，都被拒收（最近一次 <Time iso={r.last_at} now={now} />
    ）。它可能还在运行，请检查并关掉它。
  </p>
)

const HandoffArea: FC<{ task: TaskView; h: HandoffModel; now: number }> = ({ task, h, now }) => {
  const queued = task.status === 'queued'
  const assigned = taskAssignee(task) !== null
  const canReassign = h.modes.includes('reassign')
  return (
    <div className="handoff" id="handoff" data-section="handoff">
      <h3>{queued ? (assigned ? '转给某个角色' : '指给某个角色') : '换手'}</h3>
      {h.previous?.role ? (
        <p className="previous" data-previous-call>
          上一位是{h.previous.label}。
          {h.previous.last_used_at ? (
            <>
              它最近一次联系 Raindown：
              <Time iso={h.previous.last_used_at} now={now} />。
            </>
          ) : (
            '还没有它联系 Raindown 的记录。'
          )}
        </p>
      ) : null}
      {h.rejected.map((r) => (
        <RejectedLine key={r.claim_id} r={r} now={now} />
      ))}
      {h.stop_required ? (
        <>
          <p className="stop-hint">
            <strong>换手不会自动停掉正在运行的工具。</strong>
            请先关掉它的会话。
            {h.previous?.role_id ? (
              <>
                不确定它停没停，可以先到
                <a href={`/ui/roles/${encodeURIComponent(h.previous.role_id)}`}>角色页</a>
                撤销它的凭据。
              </>
            ) : null}
          </p>
          <HandoffPromise />
        </>
      ) : null}
      {h.pending_submission_id ? <p className="void-hint">换手会作废当前结果单。</p> : null}
      <form
        method="post"
        action={`${taskHref(task.id)}/handoff`}
        encType="multipart/form-data"
        className="task-form"
        data-form="handoff"
      >
        <input type="hidden" name="seen_claim_id" value={h.latest_claim_id ?? ''} />
        {h.pending_submission_id ? (
          <input type="hidden" name="seen_submission_id" value={h.pending_submission_id} />
        ) : null}
        {h.stop_required ? (
          <label htmlFor="f-stop" className="check">
            <input type="checkbox" id="f-stop" name="stop_confirmed" value="yes" />
            我已确认它停下了
          </label>
        ) : null}
        <label htmlFor="f-handoff-note">
          留言（可不填，最多 {HANDOFF_NOTE_MAX} 字，接手的一方能看到）
        </label>
        <textarea
          id="f-handoff-note"
          name="note"
          rows={2}
          maxLength={HANDOFF_NOTE_MAX}
          defaultValue={textareaValue(h.note)}
        />
        {canReassign ? (
          h.roles.length > 0 ? (
            <>
              <label htmlFor="f-handoff-to">
                {queued ? (assigned ? '转给哪个角色' : '指给哪个角色') : '转给哪个角色'}
              </label>
              <select
                id="f-handoff-to"
                name="to"
                defaultValue={h.roles.some((r) => r.id === h.to) ? h.to : ''}
              >
                <option value="">请选择角色</option>
                {h.roles.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name && r.name !== r.id ? `${r.name}（${r.id}）` : r.id}
                    {r.id === h.previous?.role_id ? '（上一位）' : ''}
                  </option>
                ))}
              </select>
            </>
          ) : (
            <p className="empty-note">
              还没有能进这个项目的角色，可以先在角色页给某个角色加上这个项目。
            </p>
          )
        ) : null}
        <div className="handoff-buttons">
          {h.modes.includes('takeover') ? (
            <button type="submit" name="mode" value="takeover" className="btn primary">
              我来接管
            </button>
          ) : null}
          {canReassign && h.roles.length > 0 ? (
            <button type="submit" name="mode" value="reassign" className="btn secondary">
              {queued ? (assigned ? '转给所选角色' : '指给所选角色') : '转给所选角色'}
            </button>
          ) : null}
          {h.modes.includes('release') ? (
            <button type="submit" name="mode" value="release" className="btn secondary">
              放回待领
            </button>
          ) : null}
        </div>
      </form>
      <p className="fine">
        同一个角色的几份凭据共用这个角色的领取：要把两个工具隔开，请给它们各建一个角色。
      </p>
    </div>
  )
}

/** 回答卡住的任务：有选项时先列选项，也可以自己写。 */
const ReplyForm: FC<{ model: TaskPageModel; second?: boolean }> = ({ model, second = false }) => {
  const { task } = model
  const options = model.blocked?.question?.options ?? []
  // 等批准时，文字回复等于不批准。
  const approval = model.managed?.approval ?? false
  return (
    <form
      method="post"
      action={`${taskHref(task.id)}/reply`}
      encType="multipart/form-data"
      className="task-form"
      data-form="reply"
    >
      <input type="hidden" name="_block" value={model.blocked?.seq} />
      {model.blocked?.question
        ? external(
            model.external,
            model.blocked.question.options.map((o, i) => (
              <button
                key={o.label}
                type="submit"
                name="_option"
                value={model.external ? String(i + 1) : o.label}
                className="btn secondary"
              >
                {o.label}：{o.description}
                {o.label === model.blocked?.question?.recommended ? '（推荐）' : ''}
              </button>
            )),
          )
        : null}
      <label htmlFor="f-reply">
        {approval
          ? '或者不批准，告诉它该怎么做'
          : options.length > 0
            ? '或者写别的回答'
            : second
              ? '或者写几句，让它带着你的话接着做'
              : '回复内容'}
      </label>
      <textarea
        id="f-reply"
        name="_text"
        rows={3}
        maxLength={16384}
        defaultValue={textareaValue(model.reply_draft)}
      />
      <button type="submit" className={`btn ${approval || second ? 'secondary' : 'primary'}`}>
        {approval ? '不批准并发送' : '发送回复'}
      </button>
    </form>
  )
}

const RETRY_FIRST: ReadonlySet<string> = new Set(['crashed', 'node_lost', 'workdir_missing'])

/** 托管任务卡住时的操作：看板"去处理"的落点。回复、批准或驳回、重试；其他状态没有操作。 */
const ManagedActions: FC<{ model: TaskPageModel }> = ({ model }) => {
  const m = model.managed
  const blockSeq = model.blocked?.seq
  if (!m || blockSeq === undefined) return null
  // 工具已经不在了：先给重试，回复放后面，免得以为非得写点什么才能继续。
  const retryFirst = m.retry && RETRY_FIRST.has(model.blocked?.reason ?? '')
  const retry = m.retry ? (
    <ActionButton
      blockSeq={blockSeq}
      task={model.task}
      action="retry"
      label="重试（重新做一次）"
      tone={retryFirst ? 'primary' : 'secondary'}
    />
  ) : null
  return (
    <section className="actions" id="actions" data-section="actions">
      <h2>
        {m.approval
          ? '批准或驳回'
          : model.blocked?.question
            ? '回答问题'
            : retryFirst
              ? '重试或回复'
              : m.retry
                ? '回复或重试'
                : '回复'}
      </h2>
      {m.approval ? (
        <>
          <ReplyKindButton
            blockSeq={blockSeq}
            task={model.task}
            kind="approve"
            label="批准"
            tone="primary"
          />
          <ReplyKindButton
            blockSeq={blockSeq}
            task={model.task}
            kind="deny"
            label="驳回"
            tone="danger"
          />
        </>
      ) : null}
      {retryFirst ? retry : null}
      <ReplyForm model={model} second={retryFirst} />
      {retryFirst ? null : retry}
    </section>
  )
}

const ReplyKindButton: FC<{
  blockSeq: number
  task: TaskView
  kind: 'approve' | 'deny'
  label: string
  tone: string
}> = ({ task, kind, label, tone, blockSeq }) => (
  <form
    method="post"
    action={`${taskHref(task.id)}/reply`}
    encType="multipart/form-data"
    data-form={kind}
  >
    <input type="hidden" name="_block" value={blockSeq} />
    <button type="submit" name="_kind" value={kind} className={`btn ${tone}`}>
      {label}
    </button>
  </form>
)

const ReturnForm: FC<{
  model: TaskPageModel
  submissionId: string
  /** 撤回平台上的签收：走同一个入口，只是说法不同。 */
  withdraw?: boolean
}> = ({ model, submissionId, withdraw = false }) => {
  const ret = model.decision?.kind === 'return' ? model.decision : null
  return (
    <form
      method="post"
      action={`${taskHref(model.task.id)}/return`}
      encType="multipart/form-data"
      className="task-form"
      data-form="return"
    >
      <input type="hidden" name="_submission" value={submissionId} />
      <label htmlFor="f-reason">
        {withdraw ? '撤回' : '退回'}原因（必填，最多 {DECISION_TEXT_MAX} 字）
      </label>
      <textarea
        id="f-reason"
        name="_reason"
        rows={3}
        maxLength={DECISION_TEXT_MAX}
        defaultValue={textareaValue(ret?.text ?? '')}
      />
      <Problems list={ret?.problem ? [ret.problem] : undefined} />
      <button type="submit" className="btn danger">
        {withdraw ? '撤回签收' : '退回'}
      </button>
    </form>
  )
}

/** 等你验收时写明为什么要你看；不用你看、只在等检查结果的写明不用管（add-auto-accept D1、D3）。 */
const WhyYou: FC<{ model: TaskPageModel; evidence: EvidenceModel | null }> = ({
  model,
  evidence,
}) => {
  const reason = signOffReason(model.task.contract, model.task.deliverable)
  // 已经在平台上同意了的，不再叫人核对后签收：下面一句写明到哪一步了。
  const answered = model.sign_off !== null && agreedOnPlatform(model.sign_off)
  if (reason !== null && answered) {
    return (
      <p className="help" data-why={reason}>
        {signOffText(reason)}。
      </p>
    )
  }
  return (
    <p className="help" data-why={reason ?? (model.stage === 'working' ? 'waiting' : 'check')}>
      {reason !== null
        ? `${signOffText(reason)}。请核对结果后签收，不对就退回。`
        : model.stage === 'working'
          ? '现在不用操作：检查通过就自动完成，没通过或没测成再找你。'
          : `自动检查${evidence?.text ?? '没有全部通过'}，所以没有自动完成。请核对结果后签收，不对就退回。`}
    </p>
  )
}

/** 平台那边到哪一步了：只是说明，和"为什么要你看"同一种小字。 */
const SignOffStatus: FC<{ status: PlatformSignOffStatus }> = ({ status: s }) => {
  const problem = platformSignOffProblem(s)
  return (
    <p className="help" data-platform-sign-off={s.state}>
      {PLATFORM_SIGN_OFF_TEXT[s.state].full(s.platform)}
      {showsLastRead(s) ? (
        <>
          <LastRead status={s} />。
        </>
      ) : null}
      {problem === null ? null : <span data-platform-problem>{problem}。之后会自动再读。</span>}
    </p>
  )
}

/** 在平台上签收的任务（add-platform-signoff D8）：在哪、什么时候签的；不是本人的意思可以撤回。 */
const PlatformAccepted: FC<{ model: TaskPageModel; anchor: boolean }> = ({ model, anchor }) => {
  const sub = model.submissions.find((s) => s.submission_id === model.withdrawable)
  const answer = sub?.decision?.platform_answer
  if (!sub || !answer) return null
  return (
    <section className="actions" id={anchor ? 'actions' : undefined} data-section="actions">
      <h2>已在 {answer.platform} 上签收</h2>
      <p data-platform-accepted>
        <AbsoluteTime iso={answer.answered_at} />
        ，你在 {answer.platform} 上同意了，任务已经完成，不用再做什么。
      </p>
      <p data-withdraw-note>
        如果不是你的意思，可以撤回。撤回后任务回到待领，
        {sub.submitted_by === USER_ACTOR
          ? '由你接着做或转给某个角色'
          : '原角色还能接就指给它，否则由你重新安排'}
        。{WITHDRAW_LIMITS_TEXT}
      </p>
      <ReturnForm model={model} submissionId={sub.submission_id} withdraw />
    </section>
  )
}

/** 自动完成的任务（add-auto-accept D4、D5）：通过了哪几项；不对就写原因退回。 */
const AutoAccepted: FC<{ model: TaskPageModel; anchor: boolean }> = ({ model, anchor }) => {
  const sub = model.submissions.find((s) => s.submission_id === model.auto_accepted)
  if (!sub) return null
  // 同一段里不能只写"自动检查"：读的人分不出它和必填项有什么不同。
  const probe = CHECKERS.hub_probe.label
  const passed = passedCheckLabels(sub.checks).map((l) => (l === probe ? '数据源地址检查' : l))
  const unchecked =
    model.knowledge?.state === 'ok'
      ? model.knowledge.norms.filter((n) => n.checked_by === null).length
      : 0
  return (
    <section className="actions" id={anchor ? 'actions' : undefined} data-section="actions">
      <h2>自动完成</h2>
      <p data-auto-accepted>没有经过你确认。通过的检查：{passed.join('、')}。</p>
      {unchecked > 0 ? (
        <p data-norms-unchecked>
          任务带的规范里有 {unchecked}{' '}
          条要人核对，自动完成时没有人核对过，具体见上面的“规范与技能”。
        </p>
      ) : null}
      <p data-return-note>
        发现不对可以退回，任务会回到待领，
        {sub.submitted_by === USER_ACTOR
          ? '由你接着做或转给某个角色'
          : '原角色还能接就指给它，否则由你重新安排'}
        。已经写进知识库的内容不会撤回，接着做的其他任务也不会停，需要你另外处理。
      </p>
      <ReturnForm model={model} submissionId={sub.submission_id} />
    </section>
  )
}

/** 你退回了自动完成的结果、还没人重新领时：原因，和接下来由谁做。 */
const ReturnedNotice: FC<{ model: TaskPageModel }> = ({ model }) => {
  const r = model.returned
  if (!r) return null
  return (
    <p className="page-notice" role="status" data-returned>
      {r.platform === null ? '你退回了自动完成的结果' : `你撤回了在 ${r.platform} 上的签收`}
      ，原因：“{r.reason}”。
      {r.assignee !== null
        ? `已经指给${personLabel(`role:${r.assignee}`, model.names)}，等它重新领取。`
        : r.by_self
          ? '上一版是你自己交的，没有指给任何角色：你可以自己接着做，也可以转给某个角色。'
          : '上次交的角色现在接不了这张任务，没有指给任何角色：请转给别的角色，或自己接手。'}
    </p>
  )
}

const Actions: FC<{ model: TaskPageModel; anchor: boolean }> = ({ model, anchor }) => {
  const { task } = model
  if (task.contract.kind !== 'delivery') return null
  const trial = isTrialTask(task)
  if (task.status === 'failed' && !trial) {
    return (
      <section className="actions" id={anchor ? 'actions' : undefined} data-section="actions">
        <h2>重试</h2>
        <p className="retry-note" data-retry-note>
          它自己报了失败，通常表示它已经停下；但它如果其实还在运行，重试后可能和新的处理方同时改同一份内容。
        </p>
        <ActionButton task={task} action="retry" label="重试（放回待领）" tone="primary" />
      </section>
    )
  }
  if (model.auto_accepted !== null) return <AutoAccepted model={model} anchor={anchor} />
  if (model.withdrawable !== null) return <PlatformAccepted model={model} anchor={anchor} />
  if (isTerminalStatus(task.status) || trial) return null
  const accept = model.decision?.kind === 'accept' ? model.decision : null
  // 中枢取证只针对当前待验收的那份；不是"通过"时签收要另外勾选确认（D22）。
  const evidence =
    model.evidence && model.evidence.submission_id === model.pending ? model.evidence : null
  const unverified = evidence && evidence.outcome !== 'pass' ? evidence : null
  const title = actionsTitle(model)
  const expired = expiredBlock(model)
  return (
    <section className="actions" id={anchor ? 'actions' : undefined} data-section="actions">
      {title ? <h2>{title}</h2> : null}
      {task.status === 'queued' ? (
        <ActionButton
          task={task}
          action="claim"
          label="由我本人领取"
          tone={taskAssignee(task) !== null ? 'secondary' : 'primary'}
        />
      ) : null}
      {task.status === 'blocked' && !expired ? <ReplyForm model={model} /> : null}
      {model.submit ? <SubmitForm task={task} form={model.submit} /> : null}
      {model.pending ? (
        <>
          <WhyYou model={model} evidence={evidence} />
          {/* 已经同意了的先说，免得又点一次；还没答的写在签收按钮下面，不把按钮往下推。 */}
          {model.sign_off && agreedOnPlatform(model.sign_off) ? (
            <SignOffStatus status={model.sign_off} />
          ) : null}
          <form
            method="post"
            action={`${taskHref(task.id)}/accept`}
            encType="multipart/form-data"
            className="task-form"
            data-form="accept"
          >
            <input type="hidden" name="_submission" value={model.pending} />
            <HumanChecks k={model.knowledge} />
            {model.reviews
              ?.find((r) => r.submission_id === model.pending)
              ?.lines.some((l) => l.kind === 'waiting') ? (
              <p className="review-note" data-review-pending>
                审查还没交，你可以现在签收
              </p>
            ) : null}
            <label htmlFor="f-note">签收备注（可不填，最多 {DECISION_TEXT_MAX} 字）</label>
            <textarea
              id="f-note"
              name="_note"
              rows={1}
              maxLength={DECISION_TEXT_MAX}
              placeholder="可以不写，直接签收"
              defaultValue={textareaValue(accept?.text ?? '')}
            />
            <Problems list={accept?.problem ? [accept.problem] : undefined} />
            {unverified ? (
              <>
                <input type="hidden" name="_evidence_attempt" value={String(unverified.attempt)} />
                <input type="hidden" name="_evidence_outcome" value={unverified.outcome} />
                <label className="check" data-evidence-ack-box>
                  <input type="checkbox" name="_evidence_ack" value="yes" />
                  自动检查结果是{unverified.text}
                  ，我仍然签收。签收后任务就会完成，之后即使没通过也不会自动重开。
                </label>
              </>
            ) : null}
            <button type="submit" className="btn primary">
              签收
            </button>
          </form>
          {model.sign_off && !agreedOnPlatform(model.sign_off) ? (
            <SignOffStatus status={model.sign_off} />
          ) : null}
          {evidence ? (
            <form
              method="post"
              action={`${taskHref(task.id)}/evidence`}
              encType="multipart/form-data"
              className="task-form"
              data-form="evidence"
            >
              <p className="evidence-note">
                自动检查：{evidence.text}（第 {evidence.attempt} 次）
              </p>
              <button type="submit" className="btn secondary">
                再查一次
              </button>
            </form>
          ) : null}
          <ReturnForm model={model} submissionId={model.pending} />
        </>
      ) : null}
      {model.handoff ? <HandoffArea task={task} h={model.handoff} now={model.now} /> : null}
      <details className="cancel-task">
        <summary>取消任务</summary>
        <p>取消后任务就结束了，不能恢复。</p>
        <p className="cancel-scope" data-cancel-scope>
          取消后这张任务不能再被更新，但 Raindown
          不会停掉正在运行的工具。停手确认只管这一张任务。之后如果另建任务去改同一份内容，Raindown
          不会拦着两边同时改。
        </p>
        <ActionButton task={task} action="cancel" label="确认取消" tone="danger" />
      </details>
    </section>
  )
}

/** 技能显示名：去掉 `skills/` 前缀，与新建任务页一致。 */
const skillName = (id: string) => id.replace(/^skills\//, '')

const NOW_TEXT: Record<'newer' | 'gone', string> = {
  newer: '已有新版，这张任务仍按建立时的版本',
  gone: '知识库里已经没有这一条，这张任务仍按建立时的版本',
}

const PinNow: FC<{ now: PinnedNormView['now'] }> = ({ now }) =>
  now === 'newer' || now === 'gone' ? (
    <span className="tag" data-pin-now={now}>
      {NOW_TEXT[now]}
    </span>
  ) : null

/** 任务页的"规范与技能"（add-reviewed-knowledge D9、D10、D16）。 */
export const TaskKnowledge: FC<{ k: TaskKnowledgeView }> = ({ k }) => (
  <section className="task-knowledge" data-section="knowledge" data-knowledge-state={k.state}>
    <h2>规范与技能</h2>
    {k.state === 'missing' ? (
      <p className="empty-note" data-knowledge-note="missing">
        这张任务建于知识库启用之前，没有附带规范和技能。
      </p>
    ) : k.state === 'unavailable' ? (
      <p className="empty-note" data-knowledge-note="unavailable">
        建任务时读不到知识库，这张任务没带规范。
      </p>
    ) : (
      <>
        {k.norms.length === 0 && k.omitted === 0 ? (
          <p className="empty-note">建任务时没有适用于它的规范。</p>
        ) : null}
        {k.norms.length > 0 ? (
          <ul className="pinned-norms">
            {k.norms.map((n) => (
              <li key={n.id} data-norm={n.id}>
                <p className="pin-head">
                  {n.now === 'gone' ? (
                    <code>{n.id}</code>
                  ) : n.title ? (
                    <>
                      <a href={kbEntryHref(n.id)}>{n.title}</a>{' '}
                      <code className="pin-id">{n.id}</code>
                    </>
                  ) : (
                    <a href={kbEntryHref(n.id)}>
                      <code>{n.id}</code>
                    </a>
                  )}{' '}
                  · 第 {n.version} 版 · {n.effective_on} 起生效 <PinNow now={n.now} />
                </p>
                <p className="pin-text">{n.text}</p>
                <p className="help" data-norm-check={n.checked_by === null ? 'human' : 'program'}>
                  {n.checked_by === null ? '需要人核对' : `由程序检查：${n.checked_by}`}
                </p>
              </li>
            ))}
          </ul>
        ) : null}
        {k.omitted > 0 ? (
          <p className="page-notice" data-knowledge-note="omitted">
            还有 {k.omitted}{' '}
            条适用的规范因字数超限没带进这张任务，做的人看不到它们（如需精简，可到知识页修改）。
          </p>
        ) : null}
        {k.skills.length > 0 ? (
          <>
            <h3>指定的技能</h3>
            <ul className="pinned-skills">
              {k.skills.map((s) => (
                <li key={s.id} data-skill={s.id}>
                  {s.now === 'gone' ? (
                    <code>{skillName(s.id)}</code>
                  ) : (
                    <a href={kbEntryHref(s.id)}>
                      <code>{skillName(s.id)}</code>
                    </a>
                  )}
                  {s.version ? ` · 版本 ${s.version}` : ''} <PinNow now={s.now} />
                  {s.description ? <p className="help">{s.description}</p> : null}
                </li>
              ))}
            </ul>
          </>
        ) : (
          <p className="empty-note">没有指定技能。</p>
        )}
      </>
    )}
  </section>
)

/** 签收区：程序查不了、要人自己核对的规范。 */
const HumanChecks: FC<{ k: TaskKnowledgeView | null }> = ({ k }) => {
  const list = k?.state === 'ok' ? k.norms.filter((n) => n.checked_by === null) : []
  return list.length > 0 ? (
    <div className="human-checks" data-human-checks>
      <p>签收前请自己核对以下规范（程序无法自动检查）：</p>
      <ul>
        {list.map((n) => (
          <li key={n.id} data-norm={n.id}>
            {n.text}
          </li>
        ))}
      </ul>
    </div>
  ) : null
}

const Contract: FC<{ model: TaskPageModel }> = ({ model }) => {
  const { task } = model
  const c = task.contract
  const due = task.claim?.due_at ?? null
  const assignee = taskAssignee(task)
  return (
    <section className="contract" data-section="contract">
      <h2>基本信息</h2>
      <dl>
        <dt>项目</dt>
        <dd>{model.project}</dd>
        <dt>类型</dt>
        <dd>{KIND_LABEL[c.kind]}</dd>
        <dt>状态</dt>
        <dd data-status={task.status}>
          {stateText({
            status: task.status,
            stage: model.stage,
            auto_accepted: model.auto_accepted !== null,
          })}
          {model.stage_note ? `（${model.stage_note}）` : ''}
        </dd>
        {c.kind === 'delivery' ? (
          <>
            <dt>负责人</dt>
            <dd>{personLabel(c.owner, model.names)}</dd>
            {assignee !== null ? (
              <>
                <dt>指给</dt>
                <dd>{personLabel(`role:${assignee}`, model.names)}</dd>
              </>
            ) : null}
            {!isTerminalStatus(task.status) ? (
              <>
                <dt>交了之后</dt>
                <dd data-sign-off>
                  {selfClosing(model)
                    ? SELF_CLOSING_TEXT
                    : signOffText(signOffReason(c, task.deliverable))}
                </dd>
              </>
            ) : null}
            {due ? (
              <>
                <dt>截止时间</dt>
                <dd data-due-at={due}>
                  <AbsoluteTime iso={due} />
                </dd>
              </>
            ) : null}
          </>
        ) : null}
        {model.context.length > 0 ? (
          <>
            <dt>参考资料</dt>
            <dd>
              <ul>
                {model.context.map((item, i) => (
                  <li key={i}>
                    {'text' in item ? (
                      item.text
                    ) : (
                      <>
                        {item.kind}{' '}
                        <a href={item.href} data-context-link>
                          {item.name}
                        </a>
                      </>
                    )}
                  </li>
                ))}
              </ul>
            </dd>
          </>
        ) : null}
        {c.parent ? (
          <>
            <dt>上级任务</dt>
            <dd>
              <a href={taskHref(c.parent)}>{c.parent}</a>
            </dd>
          </>
        ) : null}
        <dt>创建</dt>
        <dd>
          {model.automation ? (
            <span data-automation-origin>
              由{personLabel(`role:${model.automation.role}`, model.names)}的自动化规则{' '}
              {model.automation.rule} 自动开出
            </span>
          ) : model.from_suggestion ? (
            <span data-from-suggestion={model.from_suggestion}>
              你本人（批准{' '}
              <a href={`/ui/suggestions/${encodeURIComponent(model.from_suggestion)}`}>
                建议 {model.from_suggestion}
              </a>{' '}
              后建的）
            </span>
          ) : (
            personLabel(task.created_by, model.names)
          )}{' '}
          · <Time iso={task.created_at} now={model.now} />
        </dd>
      </dl>
    </section>
  )
}

/** 谁处理、谁交的、谁签收三行（D12）：只按中枢给的事实显示，不在页面里重算。 */
const RecordRows: FC<{ model: TaskPageModel }> = ({ model }) => {
  const r = model.record
  if (!r) return null
  const names = model.names
  const subs = model.submissions
  const platform = subs.findLast((s) => s.state === 'accepted')?.decision?.platform_answer?.platform
  const noSign = subs.some((s) => s.state === 'trial_closed')
    ? '已交试单，自动结束，无需签收'
    : '交过的结果单均已作废，无需签收'
  const handled =
    r.handled_by === null
      ? '还没有人领取'
      : r.handled_active
        ? personLabel(r.handled_by, names)
        : `${personLabel(r.handled_by, names)}（最近一次领取，已经结束）`
  const submitted =
    r.submitted !== null
      ? submitterLabel(r.submitted, names)
      : subs.length === 0
        ? '还没有结果单'
        : noSign
  const signed =
    r.signed !== null
      ? `${personLabel(r.signed.by, names)}${confirmationLabel(
          r.signed.self_confirmed,
          r.submitted?.on_behalf_of === 'user',
        )}${platform === undefined ? '' : `，在 ${platform} 上`}`
      : r.auto_accepted
        ? AUTO_ACCEPTED_TEXT
        : selfClosing(model)
          ? SELF_CLOSING_TEXT
          : r.submitted === null && subs.length > 0
            ? '无需签收'
            : expectsOwner(model.task, model.stage)
              ? '还没有签收'
              : NO_SIGN_OFF_TEXT
  return (
    <section className="record" data-section="record">
      <dl>
        <dt>谁处理</dt>
        <dd data-record="handled">{handled}</dd>
        <dt>谁交的</dt>
        <dd data-record="submitted">{submitted}</dd>
        <dt>谁签收</dt>
        <dd data-record="signed">{signed}</dd>
      </dl>
    </section>
  )
}

const Blocked: FC<{ info: BlockedInfo | null; dueAt: string | null; external: boolean }> = ({
  info,
  dueAt,
  external: isExternal,
}) =>
  info ? (
    info.reason === 'claim_expired' ? (
      <section className="blocked expired" data-section="blocked" data-expired="true">
        <h2>领取已到截止时间，等你安排</h2>
        <p>
          它在截止时间
          {dueAt ? (
            <>
              （<AbsoluteTime iso={dueAt} />）
            </>
          ) : null}
          之前没有交结果。请在下面接管、转给别的角色或放回待领，也可以取消这张任务。
        </p>
      </section>
    ) : (
      <section className="blocked" data-section="blocked">
        <h2>{info.question ? '等你回答' : (REASON_LABEL[info.reason] ?? '卡住了')}</h2>
        {external(
          isExternal,
          <>
            <p>{info.question ? info.question.text : info.message}</p>
            {info.question ? <p className="summary">{info.message}</p> : null}
            {info.missing ? <p>缺什么：{info.missing}</p> : null}
            {info.tried ? <p>试过什么：{info.tried}</p> : null}
            {info.tail.length > 0 ? <Snippet text={info.tail.join('\n')} /> : null}
          </>,
        )}
      </section>
    )
  ) : null

/** 提问或报卡住之后，没等到你回答就接着做了：写明这件事，附上那一问。 */
const ResumedNotice: FC<{ model: TaskPageModel }> = ({ model }) => {
  const r = model.resumed
  if (!r) return null
  return (
    <section className="resumed" data-section="resumed">
      <h2>{resumedText(r.actor)}</h2>
      {external(model.external, <p>{r.text}</p>)}
      {r.count > 1 ? <p className="summary">一共 {r.count} 次，这是最后一次。</p> : null}
    </section>
  )
}

/**
 * 通知后没人来领（D13）：任务仍在待领，指给的角色之后来领照样能领；使用者可以转给别人、自己领或取消。
 * 角色已删除时角色页打不开，不给它的链接。
 */
const PickupOverdue: FC<{ model: TaskPageModel }> = ({ model }) => {
  const o = model.overdue
  if (!o) return null
  const who = personLabel(`role:${o.role}`, model.names)
  return (
    // 看板"去处理"的定位落在这里：先看到为什么等你安排，再看下面的操作。
    <section className="blocked expired" id="actions" data-section="pickup-overdue">
      <h2>通知后没人来领，等你安排</h2>
      {o.role_exists ? (
        <p>
          这张任务指给了{who}，从 <AbsoluteTime iso={o.queued_at} /> 进入待领时起，已经等了至少{' '}
          {o.pickup_minutes} 分钟，一直没人来领。任务仍在待领；{who}
          只要配置正常、凭据有效、还能进这个项目，之后来领照样能领。
        </p>
      ) : (
        <p>
          这张任务原来指给了角色 {o.role}，从 <AbsoluteTime iso={o.queued_at} />{' '}
          进入待领时起，已经等了至少 {o.pickup_minutes}{' '}
          分钟，一直没人来领。这个角色已经删除，不会再来领了，别的角色也领不到。
        </p>
      )}
      <p>
        请在下面把它转给别的角色，或者点“领取”自己接手；不需要了也可以取消。
        {o.role_exists ? (
          <>
            {' '}
            想调整它怎么收通知、等多久，去
            <a href={`/ui/roles/${encodeURIComponent(o.role)}#wake`}>{who}的角色页</a>。
          </>
        ) : null}
      </p>
    </section>
  )
}

const CLAIM_END_LABEL: Record<ClaimEndReason, string> = {
  done: '已完成',
  failed: '任务失败',
  cancelled: '任务取消',
  expired: '已到期',
  handed_off: '已换手',
  trial_finished: '试单结束',
  auto_closed: '审查交了就结束',
  superseded: '被新的结果单取代',
}

const Claims: FC<{ model: TaskPageModel }> = ({ model }) => (
  <section className="claims" data-section="claims">
    <h2>领取记录</h2>
    {model.claims.length === 0 ? <p className="empty-note">还没有人领取</p> : null}
    <ul>
      {model.claims.map((cl) => (
        <li key={cl.claim_id} data-claim-id={cl.claim_id} data-state={cl.state}>
          领取人 <span className="who">{personLabel(cl.claimant, model.names)}</span>
          {cl.assigned_by === 'user' ? '（由你指派）' : ''} ·{' '}
          <Time iso={cl.claimed_at} now={model.now} /> ·{' '}
          {cl.state === 'active'
            ? '进行中'
            : cl.end_reason
              ? CLAIM_END_LABEL[cl.end_reason]
              : '已结束'}
          {cl.due_at ? (
            <>
              {' '}
              · 截止 <AbsoluteTime iso={cl.due_at} />
            </>
          ) : null}
          {/* 有换手区时被拒次数只显示在换手区；任务已结束没有换手区，显示在对应的领取旁边。 */}
          {model.handoff === null
            ? model.rejected
                .filter((r) => r.claim_id === cl.claim_id)
                .map((r) => <RejectedLine key={r.claim_id} r={r} now={model.now} />)
            : null}
        </li>
      ))}
    </ul>
  </section>
)

const ReviewOpinion: FC<{
  opinion: { sub: SubmissionView; spec: DeliverableSpec }
  external: boolean
}> = ({ opinion, external: isExternal }) => {
  const labels = new Map(opinion.spec.fields.map((f) => [f.name, f.label]))
  return (
    <>
      {external(
        isExternal,
        <dl className="fields">
          <dt>结论</dt>
          <dd>{opinion.sub.summary}</dd>
          {opinion.sub.fields.map((f) => (
            <Fragment key={f.name}>
              <dt>{labels.get(f.name) ?? f.name}</dt>
              <dd>
                <FieldValue field={f} />
              </dd>
            </Fragment>
          ))}
        </dl>,
      )}
    </>
  )
}

const ReviewLineView: FC<{ line: ReviewLine; nth: number; names: RoleNames }> = ({
  line,
  nth,
  names,
}) => {
  const who = 'role' in line ? personLabel(`role:${line.role}`, names) : null
  const link =
    'task' in line ? (
      <a href={taskHref(line.task)}>
        审查任务 <code>{line.task}</code>
      </a>
    ) : null
  switch (line.kind) {
    case 'waiting':
      return (
        <li data-review="waiting">
          已开{link}
          {line.actor ? <>，由 {personLabel(line.actor, names)} 来审</> : null}。审查还没交。
        </li>
      )
    case 'done':
      return (
        <li data-review="done">
          <p>
            审查已完成（{link}）。审查意见：
            {line.opinion ? (
              <>由 {personLabel(line.opinion.sub.submitted_by, names)} 给出，</>
            ) : null}
            不是签收。
          </p>
          {line.opinion ? <ReviewOpinion opinion={line.opinion} external={line.external} /> : null}
        </li>
      )
    case 'failed':
      return <li data-review="failed">{link} 失败了，没有给出意见。</li>
    case 'superseded':
      return <li data-review="superseded">{link} 已被新的结果单取代，自动结束，没有给出意见。</li>
    case 'cancelled':
      return <li data-review="cancelled">{link} 已取消，没有给出意见。</li>
    case 'limit':
      return (
        <li data-review="limit">
          {nth > 1 ? '这次重交' : '这份结果单'}没有开审查：今天的审查额度用完了（{who} 的规则{' '}
          {line.rule}）。
        </li>
      )
    case 'misconfigured':
      return (
        <li data-review="misconfigured">
          没有开审查：{who} 的规则 {line.rule} 配置有问题（{line.reason}）。
        </li>
      )
  }
}

/** 被审查的任务的"审查"一节（D15）：按结果单列出审查记录；审查意见只供参考，不是签收。 */
const Reviews: FC<{ model: TaskPageModel }> = ({ model }) =>
  model.reviews ? (
    <section className="reviews" data-section="reviews">
      <h2>审查</h2>
      <p className="review-note">审查意见只供参考，不是签收。</p>
      {model.reviews.map((r) => (
        <article key={r.submission_id} data-review-submission={r.submission_id}>
          <h3>第 {r.nth} 份结果单</h3>
          {r.lines.length === 0 ? (
            <p className="empty-note" data-review="none">
              这份结果单没有审查记录
            </p>
          ) : (
            <ul>
              {r.lines.map((line, i) => (
                <ReviewLineView key={i} line={line} nth={r.nth} names={model.names} />
              ))}
            </ul>
          )}
        </article>
      ))}
    </section>
  ) : null

/** 审查任务自己的说明（D15）：审的是哪一份结果单；交了就由 Raindown 结束，不需要签收。 */
const ReviewTaskNotice: FC<{ info: ReviewTaskInfo }> = ({ info }) => (
  <p className="page-notice" role="status" data-review-task={info.closed ?? 'open'}>
    {info.closed === 'review_submitted'
      ? '审查已交，由 Raindown 自动结束，无需签收。'
      : info.closed === 'superseded'
        ? '被审的任务交了新的结果单，这张审查任务已被取代、自动结束。'
        : '这是一张审查任务：交了结果单就由 Raindown 自动结束，无需签收。'}{' '}
    审查对象：
    <a href={taskHref(info.task)}>
      任务 <code>{info.task}</code>
    </a>{' '}
    的结果单 <code>{info.submission_id}</code>。审查意见只供参考，不是对原任务的签收。
  </p>
)

/** 观察（D14）：监测记到这张任务上的越线与恢复。对象只写摘要，采样原文到数据源页看。 */
const Observations: FC<{ model: TaskPageModel }> = ({ model }) =>
  model.observations.length > 0 ? (
    <section className="observations" data-section="observations">
      <h2>监测记录</h2>
      <p className="help">最近 {model.observations.length} 条监测记录，最新在前。</p>
      <ul>
        {model.observations.map((o) => (
          <li key={o.seq} data-observation={o.kind} data-seq={String(o.seq)}>
            <Time iso={o.at} now={model.now} /> ·{' '}
            <a href={`/ui/sources/${encodeURIComponent(o.source)}`}>
              数据源 {model.source_names.get(o.source) ?? o.source}
            </a>{' '}
            · {o.subject === null ? '' : `${o.subject} · `}
            {o.kind === 'crossed' ? '出现异常' : '恢复正常'}
          </li>
        ))}
      </ul>
    </section>
  ) : null

const Submissions: FC<{ model: TaskPageModel; anchor: boolean }> = ({ model, anchor }) => {
  const spec = model.task.deliverable?.spec
  const last = model.submissions.length - 1
  return (
    <section className="submissions" data-section="submissions">
      <h2>结果单</h2>
      {model.submissions.length === 0 ? <p className="empty-note">还没有交结果</p> : null}
      {spec
        ? model.submissions.map((sub, i) => (
            <Submission
              key={sub.submission_id}
              sub={sub}
              spec={spec}
              now={model.now}
              nth={i + 1}
              names={model.names}
              handedOff={model.voided_by_handoff.includes(sub.submission_id)}
              anchor={anchor && i === last}
              evidence={
                model.evidence?.submission_id === sub.submission_id ? model.evidence : undefined
              }
              ack={model.evidence_acks.get(sub.submission_id)}
              withdrawn={model.withdrawn.get(sub.submission_id)}
              external={model.external}
              task={{ status: model.task.status, stage: model.stage }}
              selfClosing={selfClosing(model)}
            />
          ))
        : null}
    </section>
  )
}

const RESULT_TITLE: Readonly<Record<ManagedResult['status'], string>> = {
  done: '结果',
  failed: '为什么没做成',
  cancelled: '为什么取消',
}
const CHECK_TEXT = { pass: '通过', fail: '没通过', timeout: '超时，没有测完' } as const

/** 托管任务的结果：说明、交出的东西、检查结果；没做成和取消的写原因。 */
const ManagedResultView: FC<{ model: TaskPageModel }> = ({ model }) => {
  const r = model.result
  if (!r) return null
  return (
    <section className="result" data-section="result" data-result={r.status}>
      <h2>
        {r.status === 'cancelled' && r.notes.length === 0 ? '已取消' : RESULT_TITLE[r.status]}
      </h2>
      {r.cancelled_by ? <p>{r.cancelled_by}取消了这张任务。</p> : null}
      {r.notes.length > 0 || r.delivered.length > 0
        ? external(
            model.external,
            <>
              {r.notes.map((n) => (
                <p key={n} className="story-quote">
                  {n}
                </p>
              ))}
              {r.delivered.length > 0 ? (
                <>
                  <h3>交出的东西</h3>
                  <ul data-delivered>
                    {r.delivered.map((d) => (
                      <li key={d.label}>
                        {d.label}：
                        {d.href ? (
                          <a href={d.href} rel="noreferrer noopener" target="_blank">
                            {d.where}
                          </a>
                        ) : (
                          <code>{d.where}</code>
                        )}
                        {d.note ? `（${d.note}）` : ''}
                      </li>
                    ))}
                  </ul>
                </>
              ) : null}
            </>,
          )
        : null}
      {r.checks.length > 0 ? (
        <>
          <h3>检查结果</h3>
          {external(
            model.external,
            <ul className="checks">
              {r.checks.map((c) => (
                <li key={c.cmd} data-outcome={c.state === 'pass' ? 'pass' : 'fail'}>
                  {CHECK_TEXT[c.state]}：<code>{c.cmd}</code>
                  {c.state === 'fail' && c.exit_code !== null ? `（退出码 ${c.exit_code}）` : ''}
                  {c.state !== 'pass' && c.output ? <Snippet text={c.output} /> : null}
                </li>
              ))}
            </ul>,
          )}
        </>
      ) : null}
    </section>
  )
}

/** 经过先显示最近几条，更早的收起来。 */
const STORY_SHOWN = 10
/** 原话超过这么长时先收起来，点开看全文。 */
const QUOTE_SHOWN = 300

const StoryQuote: FC<{ text: string }> = ({ text }) =>
  text.length <= QUOTE_SHOWN && text.split('\n').length <= 8 ? (
    <p className="story-quote">{text}</p>
  ) : (
    <details className="story-more">
      <summary>{`${[...(text.split('\n')[0] ?? '')].slice(0, 80).join('')}…（点开看全文）`}</summary>
      <p className="story-quote">{text}</p>
    </details>
  )

const StoryList: FC<{ entries: StoryEntry[]; model: TaskPageModel }> = ({ entries, model }) => (
  <ul className="story">
    {entries.map((e) => (
      <li key={e.seq} data-story={e.kind} data-seq={String(e.seq)}>
        <Time iso={e.at} now={model.now} /> · {e.text}
        {e.quote === null ? null : external(model.external, <StoryQuote text={e.quote} />)}
      </li>
    ))}
  </ul>
)

/** 托管任务的经过：第几次开始、为什么停下、你怎么回的、怎么结束。 */
const ManagedStory: FC<{ model: TaskPageModel }> = ({ model }) => {
  const older = model.story.slice(STORY_SHOWN)
  return (
    <section className="story" data-section="story">
      <h2>经过</h2>
      {model.story.length === 0 ? <p className="empty-note">还没有开始</p> : null}
      {model.story.length > 1 ? <p className="help">最新的在最前。</p> : null}
      <StoryList entries={model.story.slice(0, STORY_SHOWN)} model={model} />
      {older.length > 0 ? (
        <details className="story-more" data-story-older>
          <summary>更早的 {older.length} 条</summary>
          <StoryList entries={older} model={model} />
        </details>
      ) : null}
    </section>
  )
}

/** 排查问题时才用得上的：执行配置、执行器、每次在哪个节点上跑，以及没开始时的原始说明。 */
const RunDetails: FC<{ model: TaskPageModel }> = ({ model }) => {
  const c = model.task.contract
  if (c.kind !== 'managed') return null
  return (
    <details className="run-details" data-section="run-details">
      <summary>排查用的信息</summary>
      <dl>
        <dt>执行配置与工具</dt>
        <dd>
          {c.role} · {c.executor}
        </dd>
        {model.attempts.map((a) => (
          <Fragment key={a.attempt}>
            <dt>第 {a.attempt} 次</dt>
            <dd>
              节点 {a.node_id} · <AbsoluteTime iso={a.started_at} />
              {a.ended_at ? (
                <>
                  {' '}
                  到 <AbsoluteTime iso={a.ended_at} />
                </>
              ) : (
                ' 起，还没结束'
              )}
            </dd>
          </Fragment>
        ))}
        {model.run_note ? (
          <>
            <dt>没有开始的原因</dt>
            <dd className="story-quote">{model.run_note}</dd>
          </>
        ) : null}
      </dl>
    </details>
  )
}

export const TaskPage: FC<{ model: TaskPageModel }> = ({ model }) => {
  const { task, now } = model
  const goal = task.contract.goal
  const short = [...goal].length > 40 ? `${[...goal].slice(0, 40).join('')}…` : goal
  const delivery = task.contract.kind === 'delivery'
  const review = !delivery && task.status === 'done' ? task.result?.review : undefined
  // 等验收、自动完成或在平台上签收（还能退回、撤回），或退回后正在补交：先让人看到交了什么（含退回原因），再看到签收、退回或交结果的表单；
  // 约定和领取记录只是参考，放在操作区下面。看板"去处理"的定位落在最新一份结果单的开头。
  const reviewFirst =
    delivery &&
    model.submissions.length > 0 &&
    (model.pending !== null ||
      model.auto_accepted !== null ||
      model.withdrawable !== null ||
      (task.status === 'running' && model.submit !== null))
  // 这张任务提出的建议、相关决策的成效：放在交付约定和领取记录这些参考信息之前。
  const links = model.links ? (
    <>
      <TaskSuggestions list={model.links.suggestions} now={now} />
      <TaskOutcomes list={model.links.outcomes} />
    </>
  ) : null
  return (
    <Shell title={`${short} · Raindown`}>
      <body>
        <TopBar />
        <main className="task-page" data-task-id={task.id} data-kind={task.contract.kind}>
          <ErrorBanner error={model.error} />
          {model.voided_now ? (
            <p className="page-notice" role="status" data-voided={model.voided_now}>
              已换手。原结果单 {model.voided_now} 已作废，不能再签收或退回。
            </p>
          ) : null}
          <h1 className="goal">{goal}</h1>
          <p className="sid">
            <code>{task.id}</code>
            {model.readonly ? (
              <span className="tag" data-badge="readonly">
                只读
              </span>
            ) : null}
            {model.external ? (
              <span className="tag external" data-external="true">
                含外部内容
              </span>
            ) : null}
          </p>
          {model.readonly ? (
            <p className="help readonly-note" data-readonly-note>
              只能通过 Raindown 查看、记录和交结果单；管不到工具直接改本机文件。
            </p>
          ) : null}
          <Contract model={model} />
          {model.knowledge ? <TaskKnowledge k={model.knowledge} /> : null}
          <RecordRows model={model} />
          <Blocked
            info={model.blocked}
            dueAt={model.claims.at(-1)?.due_at ?? null}
            external={model.external}
          />
          <ResumedNotice model={model} />
          <ReturnedNotice model={model} />
          {model.progress ? <TaskProgressSection progress={model.progress} now={now} /> : null}
          <PickupOverdue model={model} />
          {model.holder_ineligible ? (
            <p
              className="page-notice"
              role="status"
              data-holder-ineligible={model.holder_ineligible}
            >
              当前角色已不能继续处理这张任务，请在下方接管或转给别的角色。
            </p>
          ) : null}
          <ManagedResultView model={model} />
          {review ? (
            <section data-section="pr-review">
              <h2>{review.verdict === 'approve' ? '审查通过' : '审查要求修改'}</h2>
              <p>
                审查的提交 <code>{review.reviewed_sha}</code>
              </p>
              {review.blocking.length ? (
                <ul>
                  {review.blocking.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              ) : null}
              {review.notes ? <p>{review.notes}</p> : null}
            </section>
          ) : null}
          {model.review_task ? <ReviewTaskNotice info={model.review_task} /> : null}
          {model.role_created ? (
            <p className="page-notice" role="status" data-role-created={model.role_created}>
              这张任务是{personLabel(`role:${model.role_created}`, model.names)}
              建的，不是你本人建的：Raindown 不会通知指给的角色，到时间没人领也不会转给你。
            </p>
          ) : null}
          {delivery ? (
            reviewFirst ? (
              <>
                <Submissions model={model} anchor />
                <Reviews model={model} />
                <Actions model={model} anchor={false} />
                <Observations model={model} />
                {links}
                <Deliverable task={task} selfClosing={selfClosing(model)} />
                <Claims model={model} />
              </>
            ) : (
              <>
                <Actions model={model} anchor={model.overdue === null} />
                <Observations model={model} />
                {links}
                <Deliverable task={task} selfClosing={selfClosing(model)} />
                <Claims model={model} />
                <Submissions model={model} anchor={false} />
                <Reviews model={model} />
              </>
            )
          ) : (
            <>
              <ManagedActions model={model} />
              <ManagedStory model={model} />
            </>
          )}
          {delivery ? null : links}
          {delivery ? null : <RunDetails model={model} />}
        </main>
      </body>
    </Shell>
  )
}

/** 没有页面内容可显示时的提示页（例如任务不存在、请求来源不被允许）。 */
export const MessagePage: FC<{ title: string; error: PageError }> = ({ title, error }) => (
  <Shell title={`${title} · Raindown`}>
    <body className="center">
      <main className="login">
        <h1>{title}</h1>
        <ErrorBanner error={error} />
        <p>
          <a href="/ui/board">回到看板</a>
        </p>
      </main>
    </body>
  </Shell>
)
