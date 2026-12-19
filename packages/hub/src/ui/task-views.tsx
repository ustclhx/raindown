/** @jsxImportSource hono/jsx */
import {
  BOARD_COLUMN_LABELS,
  BOARD_COLUMNS,
  type BoardColumn,
  CHECKERS,
  type CheckResult,
  type ClaimView,
  DECISION_TEXT_MAX,
  type DeliverableFieldSpec,
  type DeliverableSpec,
  type EvidenceKind,
  type NormalizedField,
  type ReportQuestion,
  type SubmissionView,
  TASK_STAGE_LABELS,
  type TaskAttempt,
  type TaskStage,
  type TaskView,
  USER_ACTOR,
} from '@raindown/core'
import type { FC } from 'hono/jsx'
import { BOARD_LAYOUTS, type BoardLayout, FIELD_PREFIX } from './forms.ts'
import { Shell, SiteNav, type SiteSection, Time } from './page.tsx'

/**
 * 看板、新建任务页与任务页的最小可用模板（add-delivery-tasks 第 7B 节，D14）。
 *
 * 只用 Hono JSX 的默认转义输出动态文字，不使用 raw；不写内联脚本和内联样式。传进来的模型里
 * 所有文字已在路由中用登记值名单和 `redactSecrets` 遮蔽过。排版与样式留给第 7A 节：这里只保证
 * 结构正确、能用，并用 `data-*` 标出测试和样式要定位的元素。
 */

// ---------- 公共部分 ----------

const STATUS_LABEL: Record<TaskView['status'], string> = {
  queued: '排队中',
  running: '进行中',
  blocked: '卡住了',
  verifying: '等验收',
  done: '已完成',
  failed: '失败',
  cancelled: '已取消',
}
const KIND_LABEL = { delivery: '交付任务', managed: '托管任务' } as const

const taskHref = (id: string) => `/ui/tasks/${encodeURIComponent(id)}`

/** 页面出错时的提示：错误码、说明与逐条问题。 */
export interface PageError {
  code: string
  message: string
  problems: string[]
}

const ErrorBanner: FC<{ error: PageError | null | undefined }> = ({ error }) =>
  error ? (
    <div class="page-error" role="alert" data-error-code={error.code}>
      <p>{error.message}</p>
      {error.problems.length > 0 ? (
        <ul>
          {error.problems.map((p) => (
            <li>{p}</li>
          ))}
        </ul>
      ) : null}
    </div>
  ) : null

/** 页面上显示的人：本人显示为"本人"，其他身份原样。 */
export const personLabel = (actor: string): string => (actor === USER_ACTOR ? '本人' : actor)

/** 证据线索的种类，只改显示，表单里的写法不变。 */
const EVIDENCE_KIND_LABEL: Record<EvidenceKind, string> = {
  url: '网页地址',
  path: '文件路径',
  commit: '提交记录',
}

const TopBar: FC<{ current?: SiteSection | undefined }> = ({ current }) => (
  <header class="top">
    <a class="brand" href="/ui/board">
      <span class="logo" aria-hidden="true" />
      <span class="brand-name">Raindown</span>
    </a>
    <SiteNav current={current} />
    <div class="tools">
      <form method="post" action="/ui/logout">
        <button type="submit" class="btn ghost small">
          退出
        </button>
      </form>
    </div>
  </header>
)

// ---------- 看板 ----------

/** 看板上的一张卡片：目标、项目、种类、阶段、谁在做、更新时间。 */
export interface BoardCard {
  id: string
  goal: string
  workspace: string
  kind: 'delivery' | 'managed'
  status: TaskView['status']
  stage: TaskStage | null
  column: BoardColumn
  /** 交付任务为领取人；托管任务为节点与执行器；没有时为 null。 */
  who: string | null
  updated_at: string
}

export interface BoardModel {
  layout: BoardLayout
  /** 当前的项目筛选；不筛选时为 null。 */
  workspace: string | null
  /** 可以筛选的项目。 */
  workspaces: string[]
  /** 未结束的任务全部、完成的取最近 50 张；同一份数据给三种排列用。 */
  cards: BoardCard[]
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

const TaskCard: FC<{ card: BoardCard; now: number }> = ({ card, now }) => (
  <article
    class={`task-card col-${card.column} kind-${card.kind}`}
    data-task-id={card.id}
    data-column={card.column}
    data-workspace={card.workspace}
  >
    <h3 class="title">
      <a href={taskHref(card.id)}>{card.goal}</a>
    </h3>
    <div class="meta">
      <span class="ws">{card.workspace}</span>
      <span class="tag">{KIND_LABEL[card.kind]}</span>
      <span class="stage">
        {card.stage ? TASK_STAGE_LABELS[card.stage] : STATUS_LABEL[card.status]}
      </span>
      {card.who ? (
        <span class="who">
          {card.kind === 'delivery' ? '领取人 ' : ''}
          {card.who}
        </span>
      ) : null}
      <Time iso={card.updated_at} now={now} />
    </div>
    {card.column === 'waiting_you' ? (
      <a class="btn primary small" href={`${taskHref(card.id)}#actions`}>
        去处理
      </a>
    ) : null}
  </article>
)

const Group: FC<{ column: BoardColumn; cards: BoardCard[]; now: number }> = ({
  column,
  cards,
  now,
}) => (
  <section class={`board-group col-${column}`} data-group={column}>
    <h2>
      {BOARD_COLUMN_LABELS[column]}
      <span class="count">{cards.length}</span>
    </h2>
    {cards.length === 0 ? <p class="empty-note">没有任务</p> : null}
    {cards.map((card) => (
      <TaskCard card={card} now={now} />
    ))}
  </section>
)

const byColumn = (cards: BoardCard[], column: BoardColumn) =>
  cards.filter((c) => c.column === column)

export const BoardPage: FC<{ model: BoardModel }> = ({ model }) => {
  const { cards, now, layout } = model
  const waiting = byColumn(cards, 'waiting_you').length
  const projects = [...new Set(cards.map((c) => c.workspace))].sort()
  return (
    <Shell title={waiting > 0 ? `(${waiting}) 看板 · Raindown` : '看板 · Raindown'}>
      <body class="wide">
        <TopBar current="board" />
        <div class="board-tools">
          <nav class="layout-switch" aria-label="排列">
            {BOARD_LAYOUTS.map((l) => (
              <a
                href={boardHref({ layout: l, workspace: model.workspace })}
                data-layout={l}
                aria-current={l === layout ? 'true' : undefined}
              >
                {LAYOUT_LABEL[l]}
              </a>
            ))}
          </nav>
          <nav class="board-filter" aria-label="按项目筛选">
            <a href={boardHref({})} aria-current={model.workspace === null ? 'true' : undefined}>
              全部项目
            </a>
            {model.workspaces.map((ws) => (
              <a
                href={boardHref({ workspace: ws })}
                aria-current={ws === model.workspace ? 'true' : undefined}
              >
                {ws}
              </a>
            ))}
          </nav>
        </div>
        <main class={`board-tasks layout-${layout}`} data-layout={layout}>
          {cards.length === 0 ? (
            <p class="empty-note board-empty">
              {model.workspace === null ? '还没有任务' : '这个项目下还没有任务'}
            </p>
          ) : null}
          {layout === 'projects'
            ? projects.map((ws) => {
                const row = cards.filter((c) => c.workspace === ws)
                return (
                  <section class="project-row" data-project={ws}>
                    <h2 class="project-name">{ws}</h2>
                    <div class="project-groups">
                      {BOARD_COLUMNS.map((col) => (
                        <Group column={col} cards={byColumn(row, col)} now={now} />
                      ))}
                    </div>
                  </section>
                )
              })
            : (layout === 'list' ? LIST_ORDER : BOARD_COLUMNS).map((col) => (
                <Group column={col} cards={byColumn(cards, col)} now={now} />
              ))}
        </main>
      </body>
    </Shell>
  )
}

// ---------- 新建任务 ----------

export interface NewTaskModel {
  workspaces: string[]
  /** 合法的约定：名字、标题与版本。 */
  deliverables: { name: string; title: string; version: string }[]
  values: { workspace: string; goal: string; deliverable: string; context: string; parent: string }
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
  submitted: boolean
}> = ({ id, name, what, options, selected, submitted }) => {
  const known = options.some((o) => o.value === selected)
  return (
    <>
      <select id={id} name={name} required>
        {known ? null : (
          <option value="" selected disabled>
            {submitted ? '请重新选择' : '请选择'}
            {what}
          </option>
        )}
        {options.map((o) => (
          <option value={o.value} selected={known && o.value === selected}>
            {o.label}
          </option>
        ))}
      </select>
      {!known && submitted && selected ? (
        <p class="field-problems" role="alert" data-unavailable={name}>
          原来选的{what}「{selected}」现在不可用，请重新选择
        </p>
      ) : null}
    </>
  )
}

export const NewTaskPage: FC<{ model: NewTaskModel }> = ({ model }) => {
  const v = model.values
  return (
    <Shell title="新建任务 · Raindown">
      <body>
        <TopBar current="new" />
        <main class="task-page">
          <ErrorBanner error={model.error} />
          <form
            method="post"
            action="/ui/tasks"
            enctype="multipart/form-data"
            class="task-form"
            data-form="create"
          >
            <input type="hidden" name="_key" value={model.key} />
            <label for="nt-workspace">项目（必填）</label>
            <Choice
              id="nt-workspace"
              name="workspace"
              what="项目"
              options={model.workspaces.map((ws) => ({ value: ws, label: ws }))}
              selected={v.workspace}
              submitted={model.submitted === true}
            />
            <label for="nt-goal">目标（必填）</label>
            <textarea
              id="nt-goal"
              name="goal"
              rows={4}
              maxlength={4000}
              required
              placeholder="写清楚要做成什么"
            >
              {v.goal}
            </textarea>
            <label for="nt-deliverable">交付约定（必填）</label>
            <Choice
              id="nt-deliverable"
              name="deliverable"
              what="交付约定"
              options={model.deliverables.map((d) => ({
                value: d.name,
                label: `${d.title}（${d.name} · 版本 ${d.version}）`,
              }))}
              selected={v.deliverable}
              submitted={model.submitted === true}
            />
            <label for="nt-context">参考资料（一行一条，可不填）</label>
            <textarea
              id="nt-context"
              name="context"
              rows={3}
              placeholder="例如网页地址、文件路径或笔记编号"
            >
              {v.context}
            </textarea>
            <label for="nt-parent">上级任务（可不填）</label>
            <input id="nt-parent" name="parent" value={v.parent} placeholder="填任务编号" />
            <button type="submit" class="btn primary">
              创建任务
            </button>
          </form>
        </main>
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
  reason: string
  message: string
  question: ReportQuestion | null
  missing: string | null
  tried: string | null
}

export interface TaskPageModel {
  task: TaskView
  stage: TaskStage | null
  claims: ClaimView[]
  submissions: SubmissionView[]
  blocked: BlockedInfo | null
  /** 托管任务的派工；交付任务为空。 */
  attempts: TaskAttempt[]
  /** 进行中且有本人的有效领取时的交结果表单。 */
  submit: SubmitFormModel | null
  /** 当前待验收的结果单（签收、退回针对它）。 */
  pending: string | null
  /** 签收或退回失败后回填的文字（同一份待验收单才有）。 */
  decision: DecisionDraft | null
  error?: PageError | null
  now: number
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

const checkerLabel = (id: string) =>
  Object.hasOwn(CHECKERS, id) ? CHECKERS[id as keyof typeof CHECKERS].label : id

const FieldValue: FC<{ field: NormalizedField }> = ({ field }) => {
  switch (field.type) {
    case 'text':
      return <pre class="field-text">{field.text}</pre>
    case 'choice':
      return <span>{field.choice}</span>
    case 'number':
      return <span>{String(field.number)}</span>
    case 'evidence':
      return (
        <ul class="evidence">
          {field.refs.map((r) => (
            <li>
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
          : `不通过（${result.problems.map((p) => p.message).join('；')}）`}
      </>
    )}
  </li>
)

const SUBMISSION_STATE_LABEL: Record<SubmissionView['state'], string> = {
  pending: '待验收',
  accepted: '已签收',
  returned: '已退回',
  void: '已作废',
  trial_closed: '试单自动结束，不需要验收',
}

const Submission: FC<{
  sub: SubmissionView
  spec: DeliverableSpec
  now: number
  nth: number
  /** 页面里 `#actions` 的落点：看板"去处理"先带人看到最新一份结果单。 */
  anchor?: boolean
}> = ({ sub, spec, now, nth, anchor }) => {
  const labels = new Map(spec.fields.map((f) => [f.name, f.label]))
  return (
    <article
      class="submission"
      id={anchor ? 'actions' : undefined}
      data-submission-id={sub.submission_id}
      data-state={sub.state}
    >
      <h3>
        第 {nth} 份结果单 · {SUBMISSION_STATE_LABEL[sub.state]}
        <small class="sid">
          <code>{sub.submission_id}</code>
        </small>
      </h3>
      <p class="meta">
        交付人 <span class="who">{personLabel(sub.submitted_by)}</span> ·{' '}
        <Time iso={sub.submitted_at} now={now} />
      </p>
      <dl class="fields">
        <dt>结论</dt>
        <dd>{sub.summary}</dd>
        {sub.fields.map((f) => (
          <>
            <dt>{labels.get(f.name) ?? f.name}</dt>
            <dd>
              <FieldValue field={f} />
            </dd>
          </>
        ))}
      </dl>
      {sub.checks ? (
        <ul class="checks">
          {sub.checks.map((r) => (
            <CheckLine result={r} />
          ))}
        </ul>
      ) : null}
      {sub.decision && sub.state === 'accepted' ? (
        <p class="decision" data-decision="accepted">
          签收人 <span class="who">{personLabel(sub.decision.by)}</span>
          {sub.decision.self_confirmed ? '（本人确认）' : ''}
          {sub.decision.text ? `：${sub.decision.text}` : ''}
        </p>
      ) : null}
      {sub.decision && sub.state === 'returned' ? (
        <p class="decision" data-decision="returned">
          由 <span class="who">{personLabel(sub.decision.by)}</span> 退回，原因：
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
  if (ch.checker === 'required_fields') return '交的时候：必填项要填齐'
  if (ch.checker === 'human_confirm') return `验收时：要本人${prompt}`
  return `${when === 'review' ? '验收时' : '交的时候'}：${checkerLabel(ch.checker)}`
}

const Deliverable: FC<{ task: TaskView }> = ({ task }) => {
  const d = task.deliverable
  if (!d) return null
  const required = requiredFieldNames(d.spec)
  return (
    <section class="deliverable" data-section="deliverable">
      <h2>交付约定</h2>
      <p>
        {d.spec.title}（<code>{d.name}</code> · 版本 <code>{d.version}</code>）
      </p>
      {d.spec.description ? <p>{d.spec.description}</p> : null}
      <ul class="spec-fields">
        {d.spec.fields.map((f) => (
          <li data-spec-field={f.name}>
            {f.label}
            {required.has(f.name) ? ' · 必填' : ''}
            {f.help ? ` · ${f.help}` : ''}
          </li>
        ))}
      </ul>
      <ul class="spec-checks">
        {d.spec.checks.map((ch) => (
          <li>{checkSentence(ch)}</li>
        ))}
      </ul>
      {d.spec.observation ? (
        <p class="observation" data-observation={String(d.spec.observation.days)}>
          观察期 {d.spec.observation.days} 天（现在还不生效，签收后任务直接完成）
        </p>
      ) : null}
    </section>
  )
}

const Problems: FC<{ list: string[] | undefined }> = ({ list }) =>
  list && list.length > 0 ? (
    <ul class="field-problems" role="alert">
      {list.map((p) => (
        <li>{p}</li>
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
      class={`form-field${invalid ? ' has-problem' : ''}`}
      data-field={field.name}
      data-required={required ? 'true' : undefined}
    >
      <label for={id}>
        {field.label}
        {required ? <span class="required">（必填）</span> : null}
      </label>
      {field.help ? <p class="help">{field.help}</p> : null}
      {field.type === 'text' ? (
        <textarea
          id={id}
          name={name}
          rows={3}
          maxlength={field.max_length}
          aria-required={required ? 'true' : undefined}
          aria-invalid={invalid}
        >
          {value}
        </textarea>
      ) : field.type === 'choice' ? (
        <fieldset id={id} aria-invalid={invalid}>
          {field.options.map((o, i) => (
            <label for={`${id}-${i}`}>
              <input type="radio" id={`${id}-${i}`} name={name} value={o} checked={o === value} />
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
          value={value}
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
        >
          {value}
        </textarea>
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
      enctype="multipart/form-data"
      class="task-form"
      data-form="submit"
    >
      <input type="hidden" name="_claim" value={form.claim_id} />
      <input type="hidden" name="_key" value={form.key} />
      <Problems list={form.problems.other} />
      <div
        class={`form-field${form.problems.summary.length > 0 ? ' has-problem' : ''}`}
        data-field="_summary"
        data-required="true"
      >
        <label for="f-_summary">
          结论<span class="required">（必填）</span>
        </label>
        <textarea
          id="f-_summary"
          name="_summary"
          rows={3}
          maxlength={2000}
          aria-required="true"
          aria-invalid={form.problems.summary.length > 0 ? 'true' : undefined}
        >
          {form.summary}
        </textarea>
        <Problems list={form.problems.summary} />
      </div>
      {spec.fields.map((f) => (
        <FieldInput
          field={f}
          value={form.values.get(f.name) ?? ''}
          required={required.has(f.name)}
          problems={form.problems.fields.get(f.name)}
        />
      ))}
      <button type="submit" class="btn primary">
        交结果
      </button>
    </form>
  )
}

const ActionButton: FC<{ task: TaskView; action: string; label: string; tone?: string }> = ({
  task,
  action,
  label,
  tone = 'secondary',
}) => (
  <form
    method="post"
    action={`${taskHref(task.id)}/${action}`}
    enctype="multipart/form-data"
    data-form={action}
  >
    <button type="submit" class={`btn ${tone}`}>
      {label}
    </button>
  </form>
)

/** 操作区的标题：直接说当前这一步。 */
function actionsTitle(model: TaskPageModel): string | null {
  const { task } = model
  if (task.status === 'queued') return '领取'
  if (task.status === 'blocked') return '回答问题'
  if (model.pending) return '验收'
  if (model.submit) return '交结果'
  return null
}

const Actions: FC<{ model: TaskPageModel; anchor: boolean }> = ({ model, anchor }) => {
  const { task } = model
  if (task.contract.kind !== 'delivery') return null
  const terminal = task.status === 'done' || task.status === 'failed' || task.status === 'cancelled'
  if (terminal) return null
  const accept = model.decision?.kind === 'accept' ? model.decision : null
  const ret = model.decision?.kind === 'return' ? model.decision : null
  const title = actionsTitle(model)
  const options = model.blocked?.question?.options ?? []
  return (
    <section class="actions" id={anchor ? 'actions' : undefined} data-section="actions">
      {title ? <h2>{title}</h2> : null}
      {task.status === 'queued' ? (
        <ActionButton task={task} action="claim" label="领取" tone="primary" />
      ) : null}
      {model.submit ? <SubmitForm task={task} form={model.submit} /> : null}
      {task.status === 'blocked' ? (
        <form
          method="post"
          action={`${taskHref(task.id)}/reply`}
          enctype="multipart/form-data"
          class="task-form"
          data-form="reply"
        >
          {model.blocked?.question
            ? model.blocked.question.options.map((o) => (
                <button type="submit" name="_option" value={o.label} class="btn secondary">
                  {o.label}：{o.description}
                  {o.label === model.blocked?.question?.recommended ? '（推荐）' : ''}
                </button>
              ))
            : null}
          <label for="f-reply">{options.length > 0 ? '或者写别的回答' : '回复内容'}</label>
          <textarea id="f-reply" name="_text" rows={3} maxlength={16384} />
          <button type="submit" class="btn primary">
            发送回复
          </button>
        </form>
      ) : null}
      {model.pending ? (
        <>
          <form
            method="post"
            action={`${taskHref(task.id)}/accept`}
            enctype="multipart/form-data"
            class="task-form"
            data-form="accept"
          >
            <input type="hidden" name="_submission" value={model.pending} />
            <label for="f-note">签收备注（可不填，最多 {DECISION_TEXT_MAX} 字）</label>
            <textarea
              id="f-note"
              name="_note"
              rows={1}
              maxlength={DECISION_TEXT_MAX}
              placeholder="可以不写，直接签收"
            >
              {accept?.text ?? ''}
            </textarea>
            <Problems list={accept?.problem ? [accept.problem] : undefined} />
            <button type="submit" class="btn primary">
              签收
            </button>
          </form>
          <form
            method="post"
            action={`${taskHref(task.id)}/return`}
            enctype="multipart/form-data"
            class="task-form"
            data-form="return"
          >
            <input type="hidden" name="_submission" value={model.pending} />
            <label for="f-reason">退回原因（必填，最多 {DECISION_TEXT_MAX} 字）</label>
            <textarea id="f-reason" name="_reason" rows={3} maxlength={DECISION_TEXT_MAX}>
              {ret?.text ?? ''}
            </textarea>
            <Problems list={ret?.problem ? [ret.problem] : undefined} />
            <button type="submit" class="btn danger">
              退回
            </button>
          </form>
        </>
      ) : null}
      <details class="cancel-task">
        <summary>取消任务</summary>
        <p>取消后任务就结束了，不能恢复。</p>
        <ActionButton task={task} action="cancel" label="确认取消" tone="danger" />
      </details>
    </section>
  )
}

const Contract: FC<{ model: TaskPageModel }> = ({ model }) => {
  const { task } = model
  const c = task.contract
  return (
    <section class="contract" data-section="contract">
      <h2>基本信息</h2>
      <dl>
        <dt>项目</dt>
        <dd>{task.workspace}</dd>
        <dt>类型</dt>
        <dd>{KIND_LABEL[c.kind]}</dd>
        <dt>状态</dt>
        <dd data-status={task.status}>
          {model.stage ? TASK_STAGE_LABELS[model.stage] : STATUS_LABEL[task.status]}
        </dd>
        {c.kind === 'delivery' ? (
          <>
            <dt>负责人</dt>
            <dd>{personLabel(c.owner)}</dd>
          </>
        ) : (
          <>
            <dt>角色与执行器</dt>
            <dd>
              {c.role} · {c.executor}
            </dd>
          </>
        )}
        {c.context && c.context.length > 0 ? (
          <>
            <dt>参考资料</dt>
            <dd>
              <ul>
                {c.context.map((ref) => (
                  <li>{ref}</li>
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
          {personLabel(task.created_by)} · <Time iso={task.created_at} now={model.now} />
        </dd>
      </dl>
    </section>
  )
}

const Blocked: FC<{ info: BlockedInfo | null }> = ({ info }) =>
  info ? (
    <section class="blocked" data-section="blocked">
      <h2>{info.question ? '等你回答' : '卡住了'}</h2>
      <p>{info.question ? info.question.text : info.message}</p>
      {info.question ? <p class="summary">{info.message}</p> : null}
      {info.missing ? <p>缺什么：{info.missing}</p> : null}
      {info.tried ? <p>试过什么：{info.tried}</p> : null}
    </section>
  ) : null

const Claims: FC<{ model: TaskPageModel }> = ({ model }) => (
  <section class="claims" data-section="claims">
    <h2>领取记录</h2>
    {model.claims.length === 0 ? <p class="empty-note">还没有人领取</p> : null}
    <ul>
      {model.claims.map((cl) => (
        <li data-claim-id={cl.claim_id} data-state={cl.state}>
          领取人 <span class="who">{personLabel(cl.claimant)}</span> ·{' '}
          <Time iso={cl.claimed_at} now={model.now} /> ·{' '}
          {cl.state === 'active'
            ? '进行中'
            : cl.end_reason === 'done'
              ? '已完成'
              : cl.end_reason === 'failed'
                ? '任务失败'
                : '任务取消'}
        </li>
      ))}
    </ul>
  </section>
)

const Submissions: FC<{ model: TaskPageModel; anchor: boolean }> = ({ model, anchor }) => {
  const spec = model.task.deliverable?.spec
  const last = model.submissions.length - 1
  return (
    <section class="submissions" data-section="submissions">
      <h2>结果单</h2>
      {model.submissions.length === 0 ? <p class="empty-note">还没有交结果</p> : null}
      {spec
        ? model.submissions.map((sub, i) => (
            <Submission
              sub={sub}
              spec={spec}
              now={model.now}
              nth={i + 1}
              anchor={anchor && i === last}
            />
          ))
        : null}
    </section>
  )
}

export const TaskPage: FC<{ model: TaskPageModel }> = ({ model }) => {
  const { task, now } = model
  const goal = task.contract.goal
  const short = [...goal].length > 40 ? `${[...goal].slice(0, 40).join('')}…` : goal
  const delivery = task.contract.kind === 'delivery'
  // 等验收，或退回后正在补交：先让人看到交了什么（含退回原因），再看到签收、退回或交结果的表单；
  // 约定和领取记录只是参考，放在操作区下面。看板"去处理"的定位落在最新一份结果单的开头。
  const reviewFirst =
    delivery &&
    model.submissions.length > 0 &&
    (model.pending !== null || (task.status === 'running' && model.submit !== null))
  return (
    <Shell title={`${short} · Raindown`}>
      <body>
        <TopBar />
        <main class="task-page" data-task-id={task.id} data-kind={task.contract.kind}>
          <ErrorBanner error={model.error} />
          <h1 class="goal">{goal}</h1>
          <p class="sid">
            <code>{task.id}</code>
          </p>
          <Contract model={model} />
          <Blocked info={model.blocked} />
          {delivery ? (
            reviewFirst ? (
              <>
                <Submissions model={model} anchor />
                <Actions model={model} anchor={false} />
                <Deliverable task={task} />
                <Claims model={model} />
              </>
            ) : (
              <>
                <Actions model={model} anchor />
                <Deliverable task={task} />
                <Claims model={model} />
                <Submissions model={model} anchor={false} />
              </>
            )
          ) : (
            <section class="attempts" data-section="attempts">
              <h2>派工</h2>
              {model.attempts.length === 0 ? <p class="empty-note">还没有派工</p> : null}
              <ul>
                {model.attempts.map((a) => (
                  <li>
                    第 {a.attempt} 次 · 节点 {a.node_id} · {a.executor} ·{' '}
                    <Time iso={a.started_at} now={now} />
                    {a.ended_at ? ' · 已结束' : ' · 进行中'}
                  </li>
                ))}
              </ul>
            </section>
          )}
        </main>
      </body>
    </Shell>
  )
}

/** 没有页面内容可显示时的提示页（例如任务不存在、请求来源不被允许）。 */
export const MessagePage: FC<{ title: string; error: PageError }> = ({ title, error }) => (
  <Shell title={`${title} · Raindown`}>
    <body class="center">
      <main class="login">
        <h1>{title}</h1>
        <ErrorBanner error={error} />
        <p>
          <a href="/ui/board">回到看板</a>
        </p>
      </main>
    </body>
  </Shell>
)
