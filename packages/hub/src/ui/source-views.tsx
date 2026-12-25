import {
  LOCAL_REASON_CODES,
  LOCAL_REASON_TEXT,
  type LocalReasonCode,
  MAX_SAMPLES_DEFAULT,
  MAX_SAMPLES_MAX,
  MAX_SAMPLES_MIN,
  PRINCIPAL_CAPABILITY_TEXT,
  PROBE_INTERVALS,
  probeCodeText,
  RETENTION_DAYS_DEFAULT,
  RETENTION_DAYS_MAX,
  RETENTION_DAYS_MIN,
  subjectKey,
  WORKSPACE_NAME_MAX,
} from '@raindown/core'
import type { FC } from 'react'
import { ProjectOutcomes, type ProjectOutcomesModel } from './outcome-views.tsx'
import { AbsoluteTime, Crumbs, Shell, Time } from './page.tsx'
import { GLOBAL_REF, projectId } from './project-names.ts'
import { textareaValue } from './render.ts'
import { ErrorBanner, type PageError, TopBar } from './task-shared.tsx'

/**
 * 项目列表、项目页、数据源页（add-observations-and-triage D18；task-board-web "顶层导航""项目页与数据源页"）。
 *
 * 只用 React 的默认转义输出动态文字；不写内联脚本和样式。数据原文（对象名、字段、原文）一律折叠，
 * 外部数据源的折叠区标"外部内容"；对象名只取自有效的采样（过期或身份不一致的读不到）。
 */

/** 日报页里项目一节的锚点（`ws/demo` → `project-demo`）。 */
export const reportAnchor = (ref: string) => `project-${projectId(ref)}`

/** 探测间隔：一小时以上写成小时。 */
export const intervalText = (minutes: number) =>
  minutes < 60
    ? `${minutes} 分钟`
    : minutes === 1440
      ? '24 小时（每天一次）'
      : `${minutes / 60} 小时`

export const projectHref = (ref: string) => `/ui/projects/${encodeURIComponent(projectId(ref))}`
export const NEW_PROJECT_HREF = '/ui/projects/new'
/** 除了自带的 ws/global，有没有自己建的项目。 */
export const hasOwnProject = (refs: readonly string[]) => refs.some((ref) => ref !== GLOBAL_REF)
export const sourceHref = (id: string) => `/ui/sources/${encodeURIComponent(id)}`

// ---------- 状态 ----------

/** 监测状态（接口视图，时间为 ISO）。 */
export type SourceStateView =
  | { state: 'no_data' }
  | { state: 'interrupted'; since: string; reason?: LocalReasonCode; last_received_at: string }
  | { state: 'failing'; failing_subjects: string[]; last_received_at: string }
  | { state: 'ok'; last_received_at: string }

/** 状态名与命令行一致（`raindown source list`）。 */
export const STATE_TEXT: Record<SourceStateView['state'], string> = {
  no_data: '暂无数据',
  interrupted: '监测中断',
  failing: '失败中',
  ok: '正常',
}

const lastAt = (s: SourceStateView): string | null =>
  s.state === 'no_data' ? null : s.last_received_at

/** 没写对象的那一组（探测类、推送时没写 subject）。 */
const WHOLE_SOURCE = subjectKey(undefined)

/**
 * 列表里一行的状态（放在最前面）：中断写"自 <时间> 起没收到新数据"（自带本机原因时加"没测成：…"），
 * 不再写最近一次；失败中只在有具体对象时写个数。
 */
const StateShort: FC<{ status: SourceStateView | null }> = ({ status }) => {
  if (status === null) return <span className="state">—</span>
  const named =
    status.state === 'failing'
      ? status.failing_subjects.filter((k) => k !== WHOLE_SOURCE).length
      : 0
  return (
    <span className="state" data-state={status.state}>
      {STATE_TEXT[status.state]}
      {status.state === 'interrupted' ? (
        <>
          （自 <AbsoluteTime iso={status.since} /> 起没收到新数据
          {status.reason ? `；没测成：${LOCAL_REASON_TEXT[status.reason]}` : ''}）
        </>
      ) : null}
      {named > 0 ? `（${named} 个对象）` : null}
    </span>
  )
}

/** 状态之后的"最近一次"（中断时不写，免得和"自 <时间> 起"打架）。 */
const LastAt: FC<{ status: SourceStateView | null; now: number }> = ({ status, now }) =>
  status && status.state !== 'interrupted' && lastAt(status) ? (
    <>
      {' · '}最近一次 <Time iso={lastAt(status) as string} now={now} />
    </>
  ) : null

// ---------- 项目列表 ----------

export interface ProjectRow {
  ref: string
  name: string
  sources: number
  failing: number
  interrupted: number
  suggestions: number
}

export interface ProjectsModel {
  notice: Notice | null
  projects: ProjectRow[]
  /** 文件有问题、读不出项目的数据源。 */
  broken: string[]
  /** 最近一份日报的日期；还没有日报时为 null。 */
  latestReport: string | null
  /** 每天算日报的钟点 `HH:MM`。 */
  reportTime: string
  /** 是否接上了日报（没接上时不显示日报入口）。 */
  reports: boolean
}

export const ProjectsPage: FC<{ model: ProjectsModel }> = ({ model }) => (
  <Shell title="项目 · Raindown">
    <body>
      <TopBar current="projects" />
      <main className="task-page projects-page">
        <h1>项目</h1>
        <NoticeBox notice={model.notice} />
        <p className="lead-actions">
          <a className="btn primary" href={NEW_PROJECT_HREF} data-action="new-project">
            新建项目
          </a>
          {model.reports && model.latestReport ? (
            <a className="btn secondary" href={`/ui/reports/${model.latestReport}`}>
              日报
            </a>
          ) : null}
        </p>
        {model.reports && !model.latestReport ? (
          <p className="empty-note">
            日报：还没有日报。每天 {model.reportTime} 会算出前一天的一份。
          </p>
        ) : null}
        {hasOwnProject(model.projects.map((p) => p.ref)) ? null : (
          <p className="empty-note" data-empty="projects">
            你还没有建过项目。<a href={NEW_PROJECT_HREF}>新建第一个项目</a>
            ，写上名称和代码仓库的位置，就能在里面建任务、角色和数据源。
          </p>
        )}
        {model.projects.length === 0 ? null : (
          <ul className="role-list project-list">
            {model.projects.map((p) => (
              <li key={p.ref} data-project={p.ref}>
                <a href={projectHref(p.ref)}>{p.name}</a>{' '}
                <span className="sid">标识 {projectId(p.ref)}</span>
                <span className="meta">
                  数据源 <b data-count="sources">{p.sources}</b> 个
                  {p.failing > 0 ? (
                    <>
                      {' · '}
                      <span className="state" data-state="failing">
                        失败中 <b data-count="failing">{p.failing}</b> 个
                      </span>
                    </>
                  ) : null}
                  {p.interrupted > 0 ? (
                    <>
                      {' · '}
                      <span className="state" data-state="interrupted">
                        监测中断 <b data-count="interrupted">{p.interrupted}</b> 个
                      </span>
                    </>
                  ) : null}
                  {p.suggestions > 0 ? (
                    <>
                      {' · '}待批建议 <b data-count="suggestions">{p.suggestions}</b> 条
                    </>
                  ) : null}
                </span>
              </li>
            ))}
          </ul>
        )}
        {model.broken.length > 0 ? (
          <div className="page-error" data-broken-sources>
            <p>这些数据源的配置文件有问题，修好之前不收数据也不探测（点进去看哪里错了）：</p>
            <ul>
              {model.broken.map((id) => (
                <li key={id}>
                  <a href={sourceHref(id)}>{id}</a>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </main>
    </body>
  </Shell>
)

// ---------- 新建项目 ----------

export interface ProjectFormValues {
  id: string
  name: string
  description: string
  /** 每行一个。 */
  repos: string
  kind: string
}

export const emptyProjectForm = (): ProjectFormValues => ({
  id: '',
  name: '',
  description: '',
  repos: '',
  kind: 'product',
})

export interface NewProjectModel {
  values: ProjectFormValues
  problems: SourceProblems
  error: PageError | null
}

export const NewProjectPage: FC<{ model: NewProjectModel }> = ({
  model: { values: v, problems, error },
}) => (
  <Shell title="新建项目 · Raindown">
    <body>
      <TopBar current="projects" />
      <main className="task-page">
        <Crumbs trail={[{ label: '项目', href: '/ui/projects' }, { label: '新建项目' }]} />
        <ErrorBanner error={error} />
        <h1>新建项目</h1>
        <form
          method="post"
          action="/ui/projects"
          encType="multipart/form-data"
          className="task-form"
          data-form="project-create"
        >
          <Problems list={problems.get('')} />
          <div className="form-field" data-field="name">
            <label htmlFor="p-name">名称（最多 {WORKSPACE_NAME_MAX} 个字）</label>
            <input id="p-name" name="name" defaultValue={v.name} />
            <Problems list={problems.get('name')} />
          </div>
          <div className="form-field" data-field="id">
            <label htmlFor="p-id">标识（建好后不能改）</label>
            <p className="help">
              给系统识别用，会出现在网址和命令里。用小写字母、数字或连字符，以字母或数字开头，最多
              40 个，例如 my-shop。
            </p>
            <input id="p-id" name="id" defaultValue={v.id} />
            <Problems list={problems.get('id')} />
          </div>
          <div className="form-field" data-field="description">
            <label htmlFor="p-description">一句话说明</label>
            <input id="p-description" name="description" defaultValue={v.description} />
            <Problems list={problems.get('description')} />
          </div>
          <fieldset className="form-field" data-field="kind">
            <legend>种类</legend>
            <label htmlFor="p-kind-product">
              <input
                type="radio"
                id="p-kind-product"
                name="kind"
                value="product"
                defaultChecked={v.kind !== 'function'}
              />
              产品：有自己的代码仓库，域名、账号等资源可以记在它名下
            </label>
            <label htmlFor="p-kind-function">
              <input
                type="radio"
                id="p-kind-function"
                name="kind"
                value="function"
                defaultChecked={v.kind === 'function'}
              />
              职能：跨产品的工作，例如运营、财务，可以没有仓库
            </label>
            <Problems list={problems.get('kind')} />
          </fieldset>
          <div className="form-field" data-field="repos">
            <label htmlFor="p-repos">仓库路径（每行一个）</label>
            <p className="help">
              代码仓库在这台电脑上的文件夹，从 / 开始写全，例如 /Users/me/work/shop。
            </p>
            <textarea id="p-repos" name="repos" rows={3} defaultValue={textareaValue(v.repos)} />
            <Problems list={problems.get('repos')} />
          </div>
          <button type="submit" className="btn primary">
            新建项目
          </button>
        </form>
      </main>
    </body>
  </Shell>
)

// ---------- 项目页 ----------

export interface SourceRow {
  id: string
  name: string
  origin: 'internal' | 'external'
  kind: 'probe' | 'push'
  status: SourceStateView | null
}

export interface SuggestionRow {
  id: string
  /** 要做的事；含外部内容时为 null（在建议页看全文）。 */
  goal: string | null
  by: string
  at: string
}

/** 一次性结果（303 回到页面时按编号取出显示一次）。 */
export interface Notice {
  title: string
  lines: string[]
  /** 要请他自己删掉的文件。 */
  files?: string[]
}

export interface ProjectModel {
  ref: string
  name: string
  sources: SourceRow[]
  suggestions: SuggestionRow[]
  /** 决策成效（add-decision-outcomes 第 7 节）：放在页面最上面；没接上时为 null。 */
  outcomes: ProjectOutcomesModel | null
  /** 最近 7 天里有日报的日期（新的在前）；没接上日报时为 null。 */
  reports: string[] | null
  /** 每天算日报的钟点 `HH:MM`。 */
  reportTime: string
  notice: Notice | null
  now: number
}

const ORIGIN_TEXT = { internal: '内部', external: '外部' } as const
const KIND_TEXT = { probe: '探测', push: '推送' } as const

const NoticeBox: FC<{ notice: Notice | null }> = ({ notice }) =>
  notice ? (
    <div className="page-notice" role="status" data-notice>
      <p>
        <b>{notice.title}</b>
      </p>
      {notice.lines.map((l) => (
        <p key={l}>{l}</p>
      ))}
      {notice.files && notice.files.length > 0 ? (
        <ul data-files-left>
          {notice.files.map((f) => (
            <li key={f}>
              <code className="wrap">{f}</code>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  ) : null

export const ProjectPage: FC<{ model: ProjectModel }> = ({ model }) => (
  <Shell title={`${model.name} · 项目 · Raindown`}>
    <body>
      <TopBar current="projects" />
      <main className="task-page project-page" data-project={model.ref}>
        <Crumbs trail={[{ label: '项目', href: '/ui/projects' }, { label: model.name }]} />
        <NoticeBox notice={model.notice} />
        <h1>{model.name}</h1>
        <p className="lead-actions">
          <a
            className="btn primary"
            href={`/ui/tasks/new?workspace=${encodeURIComponent(model.ref)}`}
            data-action="new-task"
          >
            新建任务
          </a>
        </p>

        {model.outcomes ? <ProjectOutcomes model={model.outcomes} /> : null}

        <section data-section="sources">
          <h2>数据源</h2>
          {model.sources.length === 0 ? (
            <p className="empty-note" data-empty="sources">
              还没有数据源。点下面的“新建数据源”，让 Raindown
              定时探测一个网址，或接收别的系统送来的数据。
            </p>
          ) : (
            <ul className="role-list source-list">
              {model.sources.map((s) => (
                <li key={s.id} data-source={s.id}>
                  <a href={sourceHref(s.id)}>{s.name}</a>
                  <span className="meta">
                    <StateShort status={s.status} /> · {ORIGIN_TEXT[s.origin]} · {KIND_TEXT[s.kind]}
                    <LastAt status={s.status} now={model.now} />
                  </span>
                </li>
              ))}
            </ul>
          )}
          <p className="section-actions">
            <a
              className="btn secondary"
              href={`${projectHref(model.ref)}/sources/new`}
              data-action="new-source"
            >
              新建数据源
            </a>
          </p>
        </section>

        <section data-section="suggestions">
          <h2>待批建议</h2>
          {model.suggestions.length === 0 ? (
            <p className="empty-note" data-empty="suggestions">
              没有等你批的建议。角色提了建议会出现在这里，也会出现在看板“等你”的“全部提醒”里。
            </p>
          ) : (
            <ul className="role-list">
              {model.suggestions.map((s) => (
                <li key={s.id} data-suggestion={s.id}>
                  <a href={`/ui/suggestions/${encodeURIComponent(s.id)}`}>
                    {s.goal ?? `含外部内容的建议（${s.id}），点开看全文再决定`}
                  </a>
                  <span className="meta">
                    角色 {s.by} 提的 · <Time iso={s.at} now={model.now} />
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>

        {model.reports === null ? null : (
          <section data-section="reports">
            <h2>最近 7 天日报</h2>
            {model.reports.length === 0 ? (
              <p className="empty-note" data-empty="reports">
                最近 7 天还没有日报。每天 {model.reportTime} 会算出前一天的一份。
              </p>
            ) : (
              <ul className="report-days">
                {model.reports.map((d) => (
                  <li key={d}>
                    <a href={`/ui/reports/${d}#${reportAnchor(model.ref)}`}>{d}</a>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}
      </main>
    </body>
  </Shell>
)

export const ProjectNotFoundPage: FC = () => (
  <Shell title="找不到这个项目 · Raindown">
    <body>
      <TopBar current="projects" />
      <main className="task-page">
        <Crumbs trail={[{ label: '项目', href: '/ui/projects' }, { label: '找不到' }]} />
        <div className="page-error" role="alert" data-error-code="unknown_workspace">
          <p>没有这个项目，可能已经移除了。请回到项目列表看看现在有哪些项目。</p>
        </div>
        <p>
          <a href="/ui/projects">回到项目列表</a>
        </p>
      </main>
    </body>
  </Shell>
)

// ---------- 数据源表单 ----------

export interface SourceFormValues {
  id: string
  name: string
  origin: string
  kind: 'probe' | 'push'
  retention_days: string
  max_samples: string
  writers: string[]
  expect_every_minutes: string
  url: string
  every_minutes: string
  authorization: string
  expect_status: string
  expect_text: string
}

export const emptySourceForm = (): SourceFormValues => ({
  id: '',
  name: '',
  // 来源不预选：建好后不能改，要他自己选一次。
  origin: '',
  kind: 'probe',
  retention_days: String(RETENTION_DAYS_DEFAULT),
  max_samples: String(MAX_SAMPLES_DEFAULT),
  writers: [],
  expect_every_minutes: '',
  url: '',
  every_minutes: '5',
  authorization: '',
  expect_status: '',
  expect_text: '',
})

/** 表单项 → 问题列表；键 '' 是整张表单的问题。 */
export type SourceProblems = Map<string, string[]>

const Problems: FC<{ list: string[] | undefined }> = ({ list }) =>
  list && list.length > 0 ? (
    <ul className="field-problems">
      {list.map((p) => (
        <li key={p}>{p}</li>
      ))}
    </ul>
  ) : null

/** 能选进写入名单的角色：开了 data_put 能力、能进这个项目。 */
export interface WriterChoice {
  id: string
  name: string
}

/** 一组里有没有问题（有的话折叠区默认展开）。 */
const anyProblem = (problems: SourceProblems, keys: readonly string[]) =>
  keys.some((k) => (problems.get(k)?.length ?? 0) > 0)

/**
 * 新建与修改共用的字段。按"数据怎么来"只显示对应的一组（`app.css` 用 `:has()` 联动，不支持时全显示）；
 * 藏起来的那组不带 `required` 和取值范围，服务端只按所选方式取值，另一组填过的格子忽略。
 * 取值范围一律由服务裁决（折叠里、藏起来的格子被浏览器拦住时他看不见原因）。
 */
const SourceFields: FC<{
  values: SourceFormValues
  problems: SourceProblems
  writers: WriterChoice[]
  /** 新建时可以填标识、选来源；修改时这两项只读显示。 */
  creating: boolean
}> = ({ values: v, problems, writers, creating }) => {
  const known = new Set(writers.map((w) => w.id))
  // 文件里有、但现在不在可选名单里的写入者也列出来（选中），免得保存时悄悄丢掉。
  const all = [
    ...writers,
    ...v.writers.filter((w) => !known.has(w)).map((id) => ({ id, name: id })),
  ]
  const moreProbe = anyProblem(problems, ['authorization', 'expect_status', 'expect_text'])
  const limits = anyProblem(problems, ['retention_days', 'max_samples'])
  return (
    <>
      <Problems list={problems.get('')} />
      <div className="form-field" data-field="name">
        <label htmlFor="s-name">名字（最多 40 个字）</label>
        <input id="s-name" name="name" defaultValue={v.name} required />
        <Problems list={problems.get('name')} />
      </div>
      {creating ? (
        <div className="form-field" data-field="id">
          <label htmlFor="s-id">标识（建好后不能改）</label>
          <p className="help">
            给系统识别用，会出现在网址和配置里。填 2–32 个小写字母、数字或连字符，以字母开头，例如
            site-health。
          </p>
          <input id="s-id" name="id" defaultValue={v.id} required maxLength={32} />
          <Problems list={problems.get('id')} />
        </div>
      ) : null}
      {creating ? (
        <fieldset className="form-field" data-field="origin">
          <legend>来源（建好后不能改）</legend>
          <label htmlFor="s-origin-internal">
            <input
              type="radio"
              id="s-origin-internal"
              name="origin"
              value="internal"
              required
              defaultChecked={v.origin === 'internal'}
            />
            内部：你自己的系统产生的数据，或 Raindown
            定时探测的结果（只记通不通和用时，不存网页内容）
          </label>
          <label htmlFor="s-origin-external">
            <input
              type="radio"
              id="s-origin-external"
              name="origin"
              value="external"
              required
              defaultChecked={v.origin === 'external'}
            />
            外部：别人写的内容（网页、新闻、邮件、评论、订阅等），只有能读外部内容的角色能看。拿不准就选“外部”，建好后不能改。
          </label>
          <Problems list={problems.get('origin')} />
        </fieldset>
      ) : null}
      <fieldset className="form-field" data-field="kind">
        <legend>数据怎么来</legend>
        <label htmlFor="s-kind-probe">
          <input
            type="radio"
            id="s-kind-probe"
            name="kind"
            value="probe"
            defaultChecked={v.kind === 'probe'}
          />
          探测：Raindown 定时去访问一个网址（仅限内部数据源）
        </label>
        <label htmlFor="s-kind-push">
          <input
            type="radio"
            id="s-kind-push"
            name="kind"
            value="push"
            defaultChecked={v.kind === 'push'}
          />
          推送：别的系统、角色或你本人把数据送进来
        </label>
        <Problems list={problems.get('kind')} />
      </fieldset>

      <fieldset className="form-field" data-fields="probe">
        <legend>探测</legend>
        <label htmlFor="s-url">要探测的网址</label>
        <input
          id="s-url"
          name="url"
          defaultValue={v.url}
          placeholder="https://example.com/healthz"
        />
        <Problems list={problems.get('url')} />
        <label htmlFor="s-every">探测间隔</label>
        <select id="s-every" name="every_minutes" defaultValue={v.every_minutes}>
          {PROBE_INTERVALS.map((m) => (
            <option key={m} value={String(m)}>
              {intervalText(m)}
            </option>
          ))}
        </select>
        <Problems list={problems.get('every_minutes')} />
        <details className="sample" open={moreProbe ? true : undefined}>
          <summary>更多探测条件（可不填）</summary>
          <label htmlFor="s-auth">访问密钥存放位置（可不填）</label>
          <p className="help">
            这个网址需要凭密钥才能访问时，先在终端用 raindown secrets set 存好，这里填 secret://
            开头的存放位置。
          </p>
          <input id="s-auth" name="authorization" defaultValue={v.authorization} />
          <Problems list={problems.get('authorization')} />
          <label htmlFor="s-status">算正常的网页返回码（状态码，可不填）</label>
          <p className="help">
            默认 200–299 都算正常，一般不用填；需要指定时写三位数字，用空格分开，例如 200 204。
          </p>
          <input
            id="s-status"
            name="expect_status"
            defaultValue={v.expect_status}
            placeholder="200 204"
          />
          <Problems list={problems.get('expect_status')} />
          <label htmlFor="s-text">页面里必须包含的文字（可不填）</label>
          <p className="help">不填时不检查内容；填了以后，返回内容里没出现这段字就算失败。</p>
          <textarea
            id="s-text"
            name="expect_text"
            rows={2}
            defaultValue={textareaValue(v.expect_text)}
          />
          <Problems list={problems.get('expect_text')} />
        </details>
      </fieldset>

      <fieldset className="form-field" data-fields="push">
        <legend>推送</legend>
        <p className="help">你本人和接入密钥都能往这里送数据；如果还要让角色写，勾选下面：</p>
        {all.length === 0 ? (
          <p className="empty-note">
            这个项目里还没有能写数据的角色。要先在角色页给它勾选“
            {PRINCIPAL_CAPABILITY_TEXT.data_put}
            ”。
          </p>
        ) : null}
        {all.map((w, i) => (
          <label key={w.id} htmlFor={`s-writer-${i}`}>
            <input
              type="checkbox"
              id={`s-writer-${i}`}
              name="writers"
              value={w.id}
              defaultChecked={v.writers.includes(w.id)}
            />
            {w.name === w.id ? `角色 ${w.id}` : `角色 ${w.name}（${w.id}）`}
          </label>
        ))}
        <Problems list={problems.get('writers')} />
        <label htmlFor="s-expect">预期多久收到一次（分钟，可不填）</label>
        <p className="help">
          填了以后，超过这个时间的 2.5
          倍还没收到新数据，会标成“监测中断”（提醒没收到数据，不代表对方坏了）。
        </p>
        <input
          id="s-expect"
          name="expect_every_minutes"
          inputMode="numeric"
          defaultValue={v.expect_every_minutes}
        />
        <Problems list={problems.get('expect_every_minutes')} />
      </fieldset>

      <details className="sample form-limits" open={limits ? true : undefined}>
        <summary>
          保存时间与条数上限（默认保留 {RETENTION_DAYS_DEFAULT} 天、最多 {MAX_SAMPLES_DEFAULT} 条）
        </summary>
        <div className="form-field" data-field="retention_days">
          <label htmlFor="s-days">
            数据保留几天（{RETENTION_DAYS_MIN}–{RETENTION_DAYS_MAX} 天）
          </label>
          <input
            id="s-days"
            name="retention_days"
            inputMode="numeric"
            defaultValue={v.retention_days}
          />
          <Problems list={problems.get('retention_days')} />
        </div>
        <div className="form-field" data-field="max_samples">
          <label htmlFor="s-max">
            最多存多少条数据（{MAX_SAMPLES_MIN}–{MAX_SAMPLES_MAX} 条）
          </label>
          <input id="s-max" name="max_samples" inputMode="numeric" defaultValue={v.max_samples} />
          <Problems list={problems.get('max_samples')} />
        </div>
      </details>
    </>
  )
}

export interface NewSourceModel {
  ref: string
  /** 项目名称。 */
  project: string
  values: SourceFormValues
  writers: WriterChoice[]
  problems: SourceProblems
  error: PageError | null
}

export const NewSourcePage: FC<{ model: NewSourceModel }> = ({ model }) => (
  <Shell title={`新建数据源 · ${model.project} · Raindown`}>
    <body>
      <TopBar current="projects" />
      <main className="task-page">
        <Crumbs
          trail={[
            { label: '项目', href: '/ui/projects' },
            { label: model.project, href: projectHref(model.ref) },
            { label: '新建数据源' },
          ]}
        />
        <ErrorBanner error={model.error} />
        <h1>新建数据源</h1>
        <form
          method="post"
          action={`${projectHref(model.ref)}/sources`}
          encType="multipart/form-data"
          className="task-form"
          data-form="source-add"
        >
          <SourceFields
            values={model.values}
            problems={model.problems}
            writers={model.writers}
            creating={true}
          />
          <button type="submit" className="btn primary">
            新建数据源
          </button>
        </form>
      </main>
    </body>
  </Shell>
)

// ---------- 数据源页 ----------

export interface SampleRow {
  row: number
  at: string
  /** 谁写的：计划探测、手动再探、你本人、角色、接入密钥。 */
  by: 'planned' | 'manual' | 'user' | 'role' | 'key' | 'hub'
  status: 'ok' | 'fail' | 'unknown' | null
  /** 探测结果的说法；推送的采样为 null。 */
  probe: string | null
  subject: string | null
  value: number | null
  fields: string | null
  text: string | null
}

export interface KeyRow {
  id: string
  note: string | null
  issued_at: string
  last_used_at: string | null
  revoked_at: string | null
}

export interface SourcePageModel {
  id: string
  /** 文件读不出时为 null。 */
  name: string | null
  workspace: string | null
  /** 项目名称；文件读不出时为 null。 */
  project: string | null
  origin: 'internal' | 'external' | null
  kind: 'probe' | 'push' | null
  retention_days: number | null
  /** 探测地址与间隔（探测类）。 */
  probe: { url: string; every_minutes: number } | null
  /** 文件有问题时的问题（已换成网页说法）。 */
  fileProblems: string[]
  status: SourceStateView | null
  /** 失败中的对象名，取自有效的采样；整体（没写对象）为 null。 */
  failing: (string | null)[]
  samples: SampleRow[]
  keys: KeyRow[]
  draft?: SourceFormValues
  usedBy: { role: string; rule: string }[]
  values: SourceFormValues
  writers: WriterChoice[]
  problems: SourceProblems
  /** 上传框的内容（被拒时保留）。 */
  upload: string
  once: { probe: string; upload: string; issue: string }
  issueNote: string
  notice: Notice | null
  error: PageError | null
  now: number
}

const BY_TEXT: Record<SampleRow['by'], string> = {
  planned: '计划探测',
  manual: '手动再探',
  user: '你本人',
  role: '角色',
  key: '接入密钥',
  hub: 'Raindown',
}
const SAMPLE_STATUS_TEXT = { ok: '正常', fail: '失败', unknown: '没测成' } as const

/** 状态一节：三种情况分清——对方出错（失败中）、我们这边没测成（本机原因）、很久没有数据。 */
const StatusSection: FC<{ model: SourcePageModel }> = ({ model }) => {
  const s = model.status
  const external = model.origin === 'external'
  return (
    <section data-section="status">
      <h2>状态</h2>
      {s === null ? (
        <p className="empty-note">数据源文件有问题，算不出状态。</p>
      ) : (
        <>
          <p className="state-line" data-state={s.state}>
            <b>{STATE_TEXT[s.state]}</b>
            {s.state === 'interrupted' ? (
              <>
                ：自 <AbsoluteTime iso={s.since} /> 起没收到新数据
              </>
            ) : null}
            {s.state === 'ok' ? (
              <>
                ：最近一次在 <AbsoluteTime iso={s.last_received_at} />
              </>
            ) : null}
          </p>
          {s.state === 'interrupted' && s.reason ? (
            <p data-local-reason={s.reason}>
              最近一次没测成：{LOCAL_REASON_TEXT[s.reason]}
              。这是这台电脑这边的原因，不代表对方出了问题。
              {s.reason === 'secret_missing'
                ? '请在终端用 raindown secrets set 存好密钥，再点“再探一次”。'
                : '请检查这台电脑的网络，再点“再探一次”。'}
            </p>
          ) : null}
          {s.state === 'interrupted' && !s.reason ? (
            <>
              <p>现在不知道好坏：不代表对方坏了，也不能当成正常。</p>
              <p>
                {model.kind === 'probe'
                  ? '点“再探一次”马上查一下。'
                  : '请检查送数据的系统是否还在运行；新数据送到后会自动恢复。'}
              </p>
            </>
          ) : null}
          {s.state === 'failing' && !model.failing.some((n) => n !== null) ? (
            <p data-failing>
              {model.kind === 'probe'
                ? '最近一次探测没通过，详情见下面的数据。'
                : '未指定对象的数据最近一次结果是失败。'}
            </p>
          ) : null}
          {s.state === 'failing' && model.failing.some((n) => n !== null) ? (
            <>
              <p>这些对象最近一次是失败：</p>
              <ul data-failing>
                {model.failing.map((name) =>
                  name === null ? (
                    <li key="unnamed">未指定对象的数据</li>
                  ) : external ? (
                    <li key={name}>
                      <details className="external">
                        <summary>外部内容：对象名</summary>
                        <code className="wrap">{name}</code>
                      </details>
                    </li>
                  ) : (
                    <li key={name}>
                      <code className="wrap">{name}</code>
                    </li>
                  ),
                )}
              </ul>
            </>
          ) : null}
          {s.state === 'no_data' ? (
            <p data-empty="data">
              {model.kind === 'probe'
                ? '到了下一次探测时间会自动查；也可以点“再探一次”马上查。'
                : '可以在下面上传一批，或者签发一把接入密钥交给送数据的系统。'}
            </p>
          ) : null}
        </>
      )}
      {model.kind === 'probe' ? <ProbeForm model={model} /> : null}
    </section>
  )
}

/** 再探一次（在状态卡片里）。 */
const ProbeForm: FC<{ model: SourcePageModel }> = ({ model }) => (
  <div className="probe-action" data-section="probe">
    <form
      method="post"
      action={`${sourceHref(model.id)}/probe`}
      encType="multipart/form-data"
      data-form="probe"
    >
      <input type="hidden" name="_once" value={model.once.probe} />
      <button type="submit" className="btn primary">
        再探一次
      </button>
    </form>
    <p className="help">马上查一次（最多等 10 秒），结果会记在下面。</p>
  </div>
)

const SampleList: FC<{ model: SourcePageModel }> = ({ model }) => {
  const external = model.origin === 'external'
  return (
    <section data-section="samples">
      <h2>{model.samples.length >= 50 ? '最近的数据（最多显示 50 条）' : '最近的数据'}</h2>
      {model.samples.length === 0 ? (
        <p className="empty-note">还没有数据。</p>
      ) : (
        <ul className="samples">
          {model.samples.map((s) => {
            const raw = s.subject !== null || s.fields !== null || s.text !== null
            return (
              <li key={s.row} data-sample={String(s.row)} data-status={s.status ?? 'none'}>
                <span className="meta">
                  <AbsoluteTime iso={s.at} seconds={true} /> · {BY_TEXT[s.by]}
                  {s.status && s.probe === null ? ` · ${SAMPLE_STATUS_TEXT[s.status]}` : ''}
                  {s.probe ? ` · ${s.probe}` : ''}
                  {s.value !== null && s.probe === null ? ` · 数值 ${s.value}` : ''}
                </span>
                {raw ? (
                  external ? (
                    <details className="external" data-external>
                      <summary>外部内容：原文</summary>
                      <SampleRaw sample={s} />
                    </details>
                  ) : (
                    <details className="sample">
                      <summary>查看详情</summary>
                      <SampleRaw sample={s} />
                    </details>
                  )
                ) : null}
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}

const SampleRaw: FC<{ sample: SampleRow }> = ({ sample: s }) => (
  <dl>
    {s.subject !== null ? (
      <>
        <dt>对象</dt>
        <dd>
          <code className="wrap">{s.subject}</code>
        </dd>
      </>
    ) : null}
    {s.fields !== null ? (
      <>
        <dt>附加项</dt>
        <dd>
          <pre className="cmd">{s.fields}</pre>
        </dd>
      </>
    ) : null}
    {s.text !== null ? (
      <>
        <dt>文字</dt>
        <dd>
          <pre className="cmd">{s.text}</pre>
        </dd>
      </>
    ) : null}
  </dl>
)

const KeySection: FC<{ model: SourcePageModel }> = ({ model }) => (
  <section className="credentials-section" data-section="keys">
    <h2>接入密钥</h2>
    <p>
      别的系统拿接入密钥只能往这一个数据源送数据，不能做别的事。签发后网页上只显示一次密钥明文，同时会存成一份本机密钥文件。
    </p>
    {model.keys.length === 0 ? <p className="empty-note">还没有签发过接入密钥。</p> : null}
    <ul className="credentials">
      {model.keys.map((k) => (
        <li key={k.id} data-key={k.id} data-state={k.revoked_at ? 'revoked' : 'active'}>
          <span className="cred-head">
            <code>{k.id}</code>
            {k.note ? ` ${k.note}` : ''}
          </span>
          <span className="meta">
            签发于 <AbsoluteTime iso={k.issued_at} /> ·{' '}
            {k.last_used_at ? (
              <>
                最近使用 <Time iso={k.last_used_at} now={model.now} />
              </>
            ) : (
              '还没用过'
            )}{' '}
            ·{' '}
            {k.revoked_at ? (
              <>
                已撤销（
                <AbsoluteTime iso={k.revoked_at} />）
              </>
            ) : (
              <span className="cred-state">
                {model.kind === 'push' ? '未撤销' : '未撤销，当前不能送数据'}
              </span>
            )}
          </span>
          {k.revoked_at ? null : (
            <details className="cancel-task" data-section="revoke-key">
              <summary>撤销这把密钥</summary>
              <p>撤销后，拿着它的系统马上不能再送数据；不会删掉已经收下的数据。</p>
              <form
                method="post"
                action={`${sourceHref(model.id)}/keys/${encodeURIComponent(k.id)}/revoke`}
                encType="multipart/form-data"
                data-form="revoke-key"
              >
                <button type="submit" className="btn danger">
                  确认撤销这把密钥
                </button>
              </form>
            </details>
          )}
        </li>
      ))}
    </ul>
    {model.kind === 'push' ? (
      <form
        method="post"
        action={`${sourceHref(model.id)}/keys`}
        encType="multipart/form-data"
        className="task-form"
        data-form="issue-key"
      >
        <input type="hidden" name="_once" value={model.once.issue} />
        <label htmlFor="key-note">备注（可不填，例如给哪个系统用）</label>
        <input id="key-note" name="note" maxLength={200} defaultValue={model.issueNote} />
        <button type="submit" className="btn primary">
          签发一把接入密钥
        </button>
      </form>
    ) : null}
  </section>
)

export const SourcePage: FC<{ model: SourcePageModel }> = ({ model }) => {
  const title = model.name ?? model.id
  const broken = model.name === null
  return (
    <Shell title={`${title} · 数据源 · Raindown`}>
      <body>
        <TopBar current="projects" />
        <main className="task-page source-page" data-source={model.id}>
          <Crumbs
            trail={[
              { label: '项目', href: '/ui/projects' },
              ...(model.workspace
                ? [{ label: model.project ?? '', href: projectHref(model.workspace) }]
                : []),
              { label: model.id },
            ]}
          />
          <NoticeBox notice={model.notice} />
          <ErrorBanner error={model.error} />
          <h1>{title}</h1>
          {broken ? (
            <div className="page-error" data-file-problems>
              <p>
                这个数据源的配置文件有问题，修好之前不收数据也不探测。文件位置：数据目录下的
                config/sources/{model.id}.yaml：
              </p>
              <ul>
                {model.fileProblems.map((p) => (
                  <li key={p}>{p}</li>
                ))}
              </ul>
            </div>
          ) : (
            <p className="meta source-facts">
              {ORIGIN_TEXT[model.origin ?? 'internal']} ·{' '}
              {model.kind === 'probe' && model.probe ? (
                <>
                  每 {intervalText(model.probe.every_minutes)}探测{' '}
                  <code className="wrap">{model.probe.url}</code>
                </>
              ) : (
                '推送'
              )}{' '}
              · 标识 {model.id}
            </p>
          )}

          {broken ? null : <StatusSection model={model} />}

          {model.kind === 'push' ? (
            <section data-section="upload">
              <details
                className={model.origin === 'external' ? 'external' : 'sample'}
                open={model.origin !== 'external' && model.upload !== '' ? true : undefined}
              >
                <summary>
                  手动上传一批数据{model.origin === 'external' ? '（外部内容）' : ''}
                </summary>
                <form
                  method="post"
                  action={`${sourceHref(model.id)}/upload`}
                  encType="multipart/form-data"
                  className="task-form"
                  data-form="upload"
                >
                  <input type="hidden" name="_once" value={model.once.upload} />
                  <label htmlFor="up-lines">每行填一条数据（一次最多 100 条）</label>
                  <p className="help">
                    每行一条 JSON，例如{' '}
                    <code>{'{"subject":"home","status":"ok","value":120}'}</code>
                    。整批要么全收下，要么都不收。
                  </p>
                  <p className="help">
                    可写项：<code>status</code>（状态，写 "ok" 正常或 "fail" 失败）、
                    <code>value</code>（数值）、<code>text</code>（文字）、<code>fields</code>
                    （附加项）、<code>subject</code>（具体对象，可不填）、<code>observed_at</code>
                    （时间，可不填）；前四项至少填一个。
                  </p>
                  <textarea
                    id="up-lines"
                    name="lines"
                    rows={6}
                    required
                    defaultValue={textareaValue(model.upload)}
                  />
                  <button type="submit" className="btn primary">
                    上传这批数据
                  </button>
                </form>
              </details>
            </section>
          ) : null}

          {broken ? null : <SampleList model={model} />}

          {model.kind === 'push' || model.keys.length > 0 ? <KeySection model={model} /> : null}

          <section data-section="used-by">
            <h2>用到它的自动化规则</h2>
            {model.usedBy.length === 0 ? (
              <p className="empty-note">没有角色的自动化规则用到这个数据源。</p>
            ) : (
              <ul>
                {model.usedBy.map((u) => (
                  <li key={`${u.role}/${u.rule}`}>
                    角色 <a href={`/ui/roles/${encodeURIComponent(u.role)}`}>{u.role}</a> 的规则{' '}
                    {u.rule}
                  </li>
                ))}
              </ul>
            )}
          </section>

          {broken ? null : (
            <section data-section="settings">
              <h2>设置</h2>
              <p data-settings-summary>
                保留 {model.values.retention_days} 天，最多存 {model.values.max_samples} 条
                {model.kind === 'push'
                  ? `；能写数据的角色：${model.values.writers.length > 0 ? model.values.writers.join('、') : '无'}`
                  : ''}
                {model.kind === 'push' && model.values.expect_every_minutes
                  ? `；应每 ${model.values.expect_every_minutes} 分钟收到一次`
                  : ''}
                。
              </p>
              <details className="sample" open={model.problems.size > 0 ? true : undefined}>
                <summary>修改设置</summary>
                <form
                  method="post"
                  action={sourceHref(model.id)}
                  encType="multipart/form-data"
                  className="task-form"
                  data-form="source-edit"
                >
                  <p className="help">项目和来源建好后不能改，要换请新建一个数据源。</p>
                  <SourceFields
                    values={model.draft ?? model.values}
                    problems={model.problems}
                    writers={model.writers}
                    creating={false}
                  />
                  <p className="help" data-overwrite-note>
                    注意：点“保存设置”会用这里填的内容整份替换当前设置；打开本页后如果在命令行或别的页面改过，那些改动会被覆盖。
                  </p>
                  <button type="submit" className="btn primary">
                    保存设置
                  </button>
                </form>
              </details>
            </section>
          )}

          <details className="cancel-task" data-section="remove">
            <summary>删除这个数据源</summary>
            <p>
              {model.kind === 'push' || model.keys.length > 0
                ? '删除会同时撤销它的全部接入密钥。'
                : ''}
              {retentionText(model.retention_days)}
            </p>
            <form
              method="post"
              action={`${sourceHref(model.id)}/remove`}
              encType="multipart/form-data"
              data-form="remove-source"
            >
              <button type="submit" className="btn danger">
                确认删除这个数据源
              </button>
            </form>
          </details>
        </main>
      </body>
    </Shell>
  )
}

export const SourceNotFoundPage: FC = () => (
  <Shell title="找不到这个数据源 · Raindown">
    <body>
      <TopBar current="projects" />
      <main className="task-page">
        <Crumbs trail={[{ label: '项目', href: '/ui/projects' }, { label: '找不到' }]} />
        <div className="page-error" role="alert" data-error-code="not_found">
          <p>没有这个数据源，可能已经删除了。请回到项目列表，从对应项目里查看现有数据源。</p>
        </div>
        <p>
          <a href="/ui/projects">回到项目列表</a>
        </p>
      </main>
    </body>
  </Shell>
)

// ---------- 一次性结果页 ----------

/** 接入密钥签发成功（只这一次带明文）或同一张表单再提交（不再带明文）。 */
export const KeyIssuedPage: FC<{
  source: string
  keyId: string
  file: string
  secret: string | null
}> = ({ source, keyId, file, secret }) => (
  <Shell title={secret ? '接入密钥已签发 · Raindown' : '接入密钥已签发过 · Raindown'}>
    <body>
      <TopBar current="projects" />
      <main className="task-page" data-issued-key={keyId}>
        <h1>{secret ? '接入密钥已签发' : '这把接入密钥已签发，明文不再显示'}</h1>
        <p>
          密钥编号 <code>{keyId}</code>，只能往数据源 {source} 送数据。
        </p>
        <p>
          密钥文件：<code className="wrap">{file}</code>
        </p>
        {secret ? (
          <>
            <p>
              密钥已经存成上面那个文件，这台电脑上的程序可以直接读它。网页上只显示这一次，要配到别的机器上，现在就点开下面复制。没来得及也不要紧，回数据源页撤销它，再签发一把新的。
            </p>
            <details className="secret" data-secret>
              <summary>显示密钥明文（只显示这一次）</summary>
              <pre className="cmd">{secret}</pre>
            </details>
            <p>
              往 Raindown 地址下的 /v1/data/{source} 送数据，请求头带上 Authorization: Bearer
              &lt;密钥&gt;（把 &lt;密钥&gt; 换成上面看到的内容）。
            </p>
          </>
        ) : (
          <p>
            刷新或重新提交不会再签发一把。如果刚才没来得及复制密钥，请回到数据源页撤销这把密钥，再签发一把新的；如果本机程序直接读密钥文件，可以回到数据源页确认它仍然有效。
          </p>
        )}
        <p>
          <a className="btn secondary" href={sourceHref(source)}>
            回到数据源页
          </a>
        </p>
      </main>
    </body>
  </Shell>
)

/** 同一张表单的上一次提交还没结束（202）：结果还不确定，不说已经做成。 */
export const PendingPage: FC<{ source: string; what: string }> = ({ source, what }) => (
  <Shell title={`正在${what} · Raindown`}>
    <body>
      <TopBar current="projects" />
      <main className="task-page" data-pending>
        <h1>正在{what}，结果还没确定</h1>
        <p>刚才那次{what}还在处理，请不要重复点。稍等一会儿，回到数据源页看结果。</p>
        <p>
          <a href={sourceHref(source)}>回到数据源页</a>
        </p>
      </main>
    </body>
  </Shell>
)

/**
 * 探测结果的说法（与命令行 `raindown source probe` 同一张表）。对方出错的前面加"失败："，
 * 和"正常""没测成：…"三种一眼分开。
 */
export const probeResultText = (code: string, httpStatus: number | null, ms: number) => {
  const text = probeCodeText(code, httpStatus ?? undefined)
  const failed = code !== 'ok' && !(LOCAL_REASON_CODES as readonly string[]).includes(code)
  return `${failed ? `失败：${text}` : text}，用时 ${ms} 毫秒`
}

/** 删数据源时已存数据怎么清（每条收到满保留天数后清掉）。 */
export const retentionText = (days: number | null) =>
  days
    ? `已经存下的数据不会马上删除，每条在收到满 ${days} 天后自动清掉。`
    : '已经存下的数据不会马上删除，每条在收到满保留天数后自动清掉。'
