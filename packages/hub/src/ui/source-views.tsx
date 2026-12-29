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
import {
  Alert,
  AlertDialog,
  Button,
  ButtonLink,
  Checkbox,
  CopyBlock,
  Disclosure,
  Field,
  Input,
  ItemRow,
  ItemRows,
  KeyValue,
  MetaLine,
  PageBody,
  PageHeader,
  RadioGroup,
  ReportIcon,
  Section,
  Select,
  type Status,
  StatusBadge,
  sectionCrumb,
  statusLabel,
  TaskRow,
  TaskRows,
  Textarea,
  TextLink,
} from '@raindown/ui'
import type { FC, ReactNode } from 'react'
import { type ChatWaitingCard, type RunCard, WaitingRow } from './board-cards.tsx'
import { type EntryModel, EntrySection } from './entry-views.tsx'
import { ProjectOutcomes, type ProjectOutcomesModel } from './outcome-views.tsx'
import { AbsoluteTime, Time } from './page.tsx'
import { GLOBAL_REF, projectHref, projectId } from './project-names.ts'
import { PlaybooksSection } from './project-playbook-views.tsx'
import type { ProjectPlaybooksModel } from './project-playbooks.ts'
import { textareaValue } from './render.ts'
import { SitePage } from './shell.tsx'
import { errorOf, FirstFew, MissingPage, Quiet, Raw } from './source-parts.tsx'
import { ErrorBanner, type PageError, taskHref } from './task-shared.tsx'
import { SUGGESTION_ASK, type WaitingAsk } from './waiting-ask.ts'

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
const STATE: Record<SourceStateView['state'], Status> = {
  no_data: 'no_data',
  interrupted: 'interrupted',
  failing: 'failing',
  ok: 'healthy',
}

const lastAt = (s: SourceStateView): string | null =>
  s.state === 'no_data' ? null : s.last_received_at

/** 没写对象的那一组（探测类、推送时没写 subject）。 */
const WHOLE_SOURCE = subjectKey(undefined)

/** 失败中只在有具体对象时写个数。 */
const SourceStatus: FC<{ status: SourceStateView }> = ({ status }) => {
  const named =
    status.state === 'failing'
      ? status.failing_subjects.filter((k) => k !== WHOLE_SOURCE).length
      : 0
  return (
    <StatusBadge
      status={STATE[status.state]}
      {...(named > 0 ? { detail: `${named} 个对象` } : {})}
    />
  )
}

// ---------- 项目列表 ----------

export interface ProjectRow {
  ref: string
  name: string
  /** 没读到数据源时为 null。 */
  sources: number | null
  failing: number
  interrupted: number
  suggestions: number
  /** 等你的（含待批建议）、进行中的件数；没接上任务时为 null。 */
  waiting: number | null
  doing: number | null
}

export interface ProjectsModel {
  notice: Notice | null
  projects: ProjectRow[]
  /** 文件有问题、读不出项目的数据源。 */
  broken: string[]
  /** 数据源目录没读到。 */
  unread: boolean
  /** 是否接上了日报（没接上时不显示日报入口）。 */
  reports: boolean
}

const NewProjectLink: FC<{ children: string }> = ({ children }) => (
  <ButtonLink href={NEW_PROJECT_HREF} variant="primary" data-action="new-project">
    {children}
  </ButtonLink>
)

const ProjectItem: FC<{ p: ProjectRow }> = ({ p }) => (
  <ItemRow
    href={projectHref(p.ref)}
    title={p.name}
    data-project={p.ref}
    status={
      p.failing + p.interrupted + (p.waiting ?? 0) > 0 ? (
        <>
          {p.waiting ? (
            <StatusBadge status="waiting" detail={<Count of="waiting" n={p.waiting} unit="件" />} />
          ) : null}
          {p.failing > 0 ? (
            <StatusBadge
              status="failing"
              detail={<Count of="failing" n={p.failing} unit="个数据源" />}
            />
          ) : null}
          {p.interrupted > 0 ? (
            <StatusBadge
              status="interrupted"
              detail={<Count of="interrupted" n={p.interrupted} unit="个数据源" />}
            />
          ) : null}
        </>
      ) : null
    }
    meta={
      <MetaLine
        more={[
          p.doing ? (
            <>
              进行中 <Count of="doing" n={p.doing} unit="件" />
            </>
          ) : null,
          p.suggestions > 0 ? (
            <>
              待批建议 <Count of="suggestions" n={p.suggestions} unit="条" />
            </>
          ) : null,
          p.sources ? (
            <>
              数据源 <Count of="sources" n={p.sources} unit="个" />
            </>
          ) : null,
        ]}
      />
    }
  />
)

/** 数据源目录没读到：说清不是没有，和去哪看原因。 */
const SourcesUnread: FC = () => (
  <div data-unread="sources">
    <Alert variant="danger" title="这次没读到数据源">
      不代表没有数据源。请在终端运行 raindown doctor 看原因，修好后刷新这一页。
    </Alert>
  </div>
)

/** 设置写错的数据源：读不出属于哪个项目，项目列表和每个项目页都列出来。 */
const BrokenSources: FC<{ ids: string[] }> = ({ ids }) =>
  ids.length === 0 ? null : (
    <div data-broken-sources="">
      <Alert variant="danger" title="有数据源的设置暂时读不出来，修好前不会收数据，也不会探测">
        <ul className="flex flex-col gap-1 pt-1">
          {ids.map((id) => (
            <li key={id}>
              <TextLink href={sourceHref(id)}>{id}</TextLink>
            </li>
          ))}
        </ul>
      </Alert>
    </div>
  )

/** 一个数，`data-count` 标明数的是什么。 */
const Count: FC<{ of: string; n: number; unit: string }> = ({ of, n, unit }) => (
  <>
    <span data-count={of}>{n}</span> {unit}
  </>
)

export const ProjectsPage: FC<{ model: ProjectsModel }> = ({ model }) => {
  const own = hasOwnProject(model.projects.map((p) => p.ref))
  // 自带的"全局"排在自己建的后面。
  const projects = [...model.projects].sort(
    (a, b) => Number(a.ref === GLOBAL_REF) - Number(b.ref === GLOBAL_REF),
  )
  return (
    <SitePage
      current="projects"
      title="项目"
      actions={
        <>
          {/* 手机底部栏没有日报，从这里进。 */}
          {model.reports ? (
            <ButtonLink
              href={sectionCrumb('reports').href}
              variant="ghost"
              iconLabel="日报"
              className="md:hidden"
            >
              <ReportIcon className="text-icon" />
            </ButtonLink>
          ) : null}
          <NewProjectLink>新建项目</NewProjectLink>
        </>
      }
    >
      <PageBody>
        <NoticeBox notice={model.notice} />
        {model.unread ? <SourcesUnread /> : null}
        <BrokenSources ids={model.broken} />
        {own ? null : (
          <Quiet data-empty="projects">
            你还没有建过项目。建好一个，就能在里面建任务、角色和数据源。
          </Quiet>
        )}
        {projects.length === 0 ? null : (
          <ItemRows>
            {projects.map((p) => (
              <ProjectItem key={p.ref} p={p} />
            ))}
          </ItemRows>
        )}
      </PageBody>
    </SitePage>
  )
}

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
  <SitePage current="projects" title="新建项目" crumbs={[sectionCrumb('projects')]}>
    <PageBody width="form">
      <PageHeader title="新建项目" />
      <ErrorBanner error={error} />
      <form
        method="post"
        action="/ui/projects"
        encType="multipart/form-data"
        className="flex flex-col gap-6"
        data-form="project-create"
      >
        <FormProblems list={problems.get('')} />
        <Field
          id="p-name"
          label="名称"
          limit={WORKSPACE_NAME_MAX}
          error={errorOf(problems.get('name'))}
        >
          <Input name="name" defaultValue={v.name} />
        </Field>
        <Field
          id="p-id"
          label="标识"
          help="会出现在网址和命令里，建好后不能改。用小写字母、数字或短横线（-），以字母或数字开头，最多 40 个，例如 my-shop。"
          error={errorOf(problems.get('id'))}
        >
          <Input name="id" defaultValue={v.id} mono />
        </Field>
        <Field id="p-description" label="一句话说明" error={errorOf(problems.get('description'))}>
          <Input name="description" defaultValue={v.description} />
        </Field>
        <RadioGroup
          name="kind"
          legend="种类"
          defaultValue={v.kind === 'function' ? 'function' : 'product'}
          error={errorOf(problems.get('kind'))}
          options={[
            {
              value: 'product',
              id: 'p-kind-product',
              label: '产品',
              help: '有自己的代码仓库，域名、账号等资源可以记在它名下',
            },
            {
              value: 'function',
              id: 'p-kind-function',
              label: '职能',
              help: '跨产品的工作，例如运营、财务，可以没有仓库',
            },
          ]}
        />
        <Field
          id="p-repos"
          label="仓库路径"
          help="代码仓库在这台电脑上的文件夹，每行一个，从 / 开始写全，例如 /Users/me/work/shop。"
          error={errorOf(problems.get('repos'))}
        >
          <Textarea name="repos" rows={3} mono defaultValue={textareaValue(v.repos)} />
        </Field>
        <Button variant="primary" className="w-fit">
          新建项目
        </Button>
      </form>
    </PageBody>
  </SitePage>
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
  /** 提建议的角色叫什么；角色已删时是标识。 */
  by: string
  at: string
}

/** 一次性结果（303 回到页面时按编号取出显示一次）。 */
export interface Notice {
  title: string
  lines: string[]
  /** 要请他自己删掉的文件。 */
  files?: string[]
  links?: { text: string; href: string }[]
}

/** 等你的一张任务。 */
export interface WaitingTask {
  id: string
  goal: string
  who: string | null
  at: string
  ask: WaitingAsk
  /** 只是平台上在问你：去任务页开头看，不去操作区。 */
  asked_on_platform: boolean
  /** 自动检查没通过。 */
  evidence_failed: boolean
}

/** 进行中的一张任务。 */
export interface DoingTask {
  id: string
  goal: string
  who: string | null
  at: string
  evidence_failed: boolean
}

export interface ProjectModel {
  /** 总入口一节；没有对话时为 null。 */
  entry: EntryModel | null
  ref: string
  name: string
  /** 等你的和进行中的任务；没接上任务时为 null。 */
  tasks: {
    runs: RunCard[]
    chats: ChatWaitingCard[]
    waiting: WaitingTask[]
    doing: DoingTask[]
  } | null
  /** 没读到数据源时为 null。 */
  sources: SourceRow[] | null
  /** 设置写错、读不出属于哪个项目的数据源。 */
  broken: string[]
  suggestions: SuggestionRow[]
  /** 做法一节（add-playbook-flows F3）；工作流没接上、项目文件读不了为 null。 */
  playbooks: ProjectPlaybooksModel | null
  /** 决策成效（add-decision-outcomes 第 7 节）；没接上时为 null。 */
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

const NoticeBox: FC<{ notice: Notice | null }> = ({ notice }) => {
  if (!notice) return null
  const { files = [], links = [] } = notice
  return (
    <div role="status" data-notice="">
      <Alert variant={files.length > 0 ? 'waiting' : 'done'} title={notice.title}>
        {notice.lines.length + files.length + links.length > 0 ? (
          <>
            {links.map((l) => (
              <p key={l.href}>
                <TextLink href={l.href}>{l.text}</TextLink>
              </p>
            ))}
            {notice.lines.map((l) => (
              <p key={l}>{l}</p>
            ))}
            {files.length > 0 ? (
              <ul data-files-left="" className="flex flex-col gap-1 pt-1">
                {files.map((f) => (
                  <li key={f}>
                    <code className="font-mono text-note wrap-anywhere text-foreground">{f}</code>
                  </li>
                ))}
              </ul>
            ) : null}
          </>
        ) : null}
      </Alert>
    </div>
  )
}

const EVIDENCE_FAILED = '自动检查没通过'
const TASKS_SHOWN = 10

/** 等你的：工作流和对话在前，再是任务，待批的建议在后；都没有时写一句。 */
const WaitingSection: FC<{ model: ProjectModel }> = ({ model }) => {
  const rows: { key: string; row: ReactNode }[] = [
    ...(model.tasks?.runs ?? []).map((run) => ({
      key: run.id,
      row: <WaitingRow key={run.id} item={{ run }} now={model.now} workspace={model.ref} />,
    })),
    ...(model.tasks?.chats ?? []).map((chat) => ({
      key: chat.id,
      row: <WaitingRow key={chat.id} item={{ chat }} now={model.now} workspace={model.ref} />,
    })),
    ...(model.tasks?.waiting ?? []).map((t) => ({
      key: t.id,
      row: (
        <TaskRow
          key={t.id}
          data-task={t.id}
          href={t.asked_on_platform ? taskHref(t.id) : `${taskHref(t.id)}#actions`}
          title={t.goal}
          {...(t.evidence_failed ? { problem: EVIDENCE_FAILED } : {})}
          meta={<MetaLine who={t.who ?? '没指定'} time={<Time iso={t.at} now={model.now} />} />}
          look={{ kind: 'waiting', ...t.ask }}
        />
      ),
    })),
    ...model.suggestions.map((s) => ({
      key: s.id,
      row: (
        <TaskRow
          key={s.id}
          data-suggestion={s.id}
          href={`/ui/suggestions/${encodeURIComponent(s.id)}`}
          title={s.goal ?? '含外部内容的建议，点开看全文再决定'}
          meta={<MetaLine who={`${s.by} 提的`} time={<Time iso={s.at} now={model.now} />} />}
          look={{ kind: 'waiting', ...SUGGESTION_ASK }}
        />
      ),
    })),
  ]
  return (
    <Section
      title="等你"
      data-section="waiting"
      {...(rows.length > 0 ? { count: rows.length } : {})}
    >
      {rows.length === 0 ? (
        <Quiet data-empty="waiting">没有等你处理的事。</Quiet>
      ) : (
        <FirstFew
          items={rows}
          show={TASKS_SHOWN}
          unit="件"
          list={(part) => <TaskRows kind="waiting">{part.map((r) => r.row)}</TaskRows>}
        />
      )}
    </Section>
  )
}

const DoingSection: FC<{ doing: DoingTask[]; now: number }> = ({ doing, now }) =>
  doing.length === 0 ? null : (
    <Section title="进行中" count={doing.length} data-section="doing">
      <FirstFew
        items={doing}
        show={TASKS_SHOWN}
        unit="件"
        list={(part) => (
          <ItemRows>
            {part.map((t) => (
              <ItemRow
                key={t.id}
                data-task={t.id}
                href={taskHref(t.id)}
                title={t.goal}
                {...(t.evidence_failed ? { problem: EVIDENCE_FAILED } : {})}
                meta={<MetaLine who={t.who ?? '没指定'} time={<Time iso={t.at} now={now} />} />}
              />
            ))}
          </ItemRows>
        )}
      />
    </Section>
  )

/** 数据源的一行：中断写从什么时候起、为什么没测成；其余写最近一次。 */
const SourceItem: FC<{ s: SourceRow; now: number }> = ({ s, now }) => {
  const last = s.status && s.status.state !== 'interrupted' ? lastAt(s.status) : null
  return (
    <ItemRow
      data-source={s.id}
      href={sourceHref(s.id)}
      title={s.name}
      status={s.status ? <SourceStatus status={s.status} /> : null}
      meta={
        <MetaLine
          more={[
            ORIGIN_TEXT[s.origin],
            KIND_TEXT[s.kind],
            last ? (
              <>
                最近一次 <Time iso={last} now={now} />
              </>
            ) : null,
          ]}
        />
      }
    >
      {s.status?.state === 'interrupted' ? (
        <>
          自 <AbsoluteTime iso={s.status.since} /> 起没收到新数据
          {s.status.reason ? `，没测成：${LOCAL_REASON_TEXT[s.status.reason]}` : ''}
        </>
      ) : null}
    </ItemRow>
  )
}

export const ProjectPage: FC<{ model: ProjectModel }> = ({ model }) => {
  const query = `workspace=${encodeURIComponent(model.ref)}`
  return (
    <SitePage
      current="projects"
      title={model.name}
      tabTitle={`${model.name} · 项目`}
      crumbs={[sectionCrumb('projects')]}
      project={model.ref}
      actions={
        <ButtonLink href={`/ui/tasks/new?${query}`} variant="primary" data-action="new-task">
          新建任务
        </ButtonLink>
      }
    >
      <PageBody>
        <NoticeBox notice={model.notice} />
        <PageHeader
          title={model.name}
          actions={
            <>
              <ButtonLink href={`/ui/board?${query}`} size="sm">
                看板
              </ButtonLink>
              <ButtonLink href={`/ui/knowledge/internal?${query}`} size="sm">
                知识
              </ButtonLink>
            </>
          }
        />

        <WaitingSection model={model} />
        <DoingSection doing={model.tasks?.doing ?? []} now={model.now} />
        {model.playbooks ? (
          <PlaybooksSection project={model.ref} model={model.playbooks} now={model.now} />
        ) : null}

        {model.entry ? <EntrySection model={model.entry} /> : null}

        {model.outcomes ? <ProjectOutcomes model={model.outcomes} /> : null}

        <Section
          title="数据源"
          data-section="sources"
          action={
            model.sources === null ? null : (
              <ButtonLink
                href={`${projectHref(model.ref)}/sources/new`}
                size="sm"
                data-action="new-source"
              >
                新建数据源
              </ButtonLink>
            )
          }
        >
          <BrokenSources ids={model.broken} />
          {model.sources === null ? (
            <SourcesUnread />
          ) : model.sources.length === 0 ? (
            model.broken.length > 0 ? null : (
              <Quiet data-empty="sources">
                还没有数据源。建好后，Raindown 会定时探测一个网址，或接收别的系统送来的数据。
              </Quiet>
            )
          ) : (
            <ItemRows>
              {model.sources.map((s) => (
                <SourceItem key={s.id} s={s} now={model.now} />
              ))}
            </ItemRows>
          )}
        </Section>

        {model.reports === null ? null : (
          <Section title="最近 7 天日报" data-section="reports">
            {model.reports.length === 0 ? (
              <Quiet data-empty="reports">
                最近 7 天还没有日报。每天 {model.reportTime} 生成前一天的日报。
              </Quiet>
            ) : (
              <ul className="flex flex-wrap gap-2">
                {model.reports.map((d) => (
                  <li key={d}>
                    <ButtonLink href={`/ui/reports/${d}#${reportAnchor(model.ref)}`} size="sm">
                      {d}
                    </ButtonLink>
                  </li>
                ))}
              </ul>
            )}
          </Section>
        )}

        <Disclosure summary="详情" data-section="details">
          <KeyValue
            items={[
              {
                label: '标识',
                value: <code className="font-mono">{projectId(model.ref)}</code>,
              },
            ]}
          />
        </Disclosure>
      </PageBody>
    </SitePage>
  )
}

export const ProjectNotFoundPage: FC = () => (
  <MissingPage
    current="projects"
    title="找不到这个项目"
    code="unknown_workspace"
    what="没有这个项目，可能已经移除了"
    href="/ui/projects"
    go="看现在有哪些项目"
  />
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

/** 说不清是哪一项的问题，写在整张表单上面。 */
const FormProblems: FC<{ list: string[] | undefined }> = ({ list }) =>
  list && list.length > 0 ? (
    <ul data-form-problems="" className="flex flex-col gap-1 text-body text-destructive">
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
 * 新建与修改共用的字段。按"数据怎么来"只显示对应的一组（选项上的 `mark`，不支持时全显示）；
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
  const error = (key: string) => errorOf(problems.get(key))
  return (
    <>
      <FormProblems list={problems.get('')} />
      <Field id="s-name" label="名称" limit={40} required error={error('name')}>
        <Input name="name" defaultValue={v.name} />
      </Field>
      {creating ? (
        <>
          <Field
            id="s-id"
            label="标识"
            help="会出现在网址和配置里，建好后不能改。填 2–32 个小写字母、数字或短横线（-），以字母开头，例如 site-health。"
            required
            error={error('id')}
          >
            <Input name="id" defaultValue={v.id} maxLength={32} mono />
          </Field>
          <RadioGroup
            name="origin"
            legend="来源（建好后不能改，拿不准就选“外部”）"
            required
            defaultValue={v.origin}
            error={error('origin')}
            options={[
              {
                value: 'internal',
                id: 's-origin-internal',
                label: '内部',
                help: '你自己的系统产生的数据，或 Raindown 定时探测的结果（只记通不通和用时，不存网页内容）',
              },
              {
                value: 'external',
                id: 's-origin-external',
                label: '外部',
                help: '别人写的内容，如网页、新闻、邮件、评论、订阅；只有能读外部内容的角色能看',
              },
            ]}
          />
        </>
      ) : null}
      <RadioGroup
        name="kind"
        legend="数据怎么来"
        defaultValue={v.kind}
        error={error('kind')}
        options={[
          {
            value: 'probe',
            id: 's-kind-probe',
            mark: 'probe',
            label: '探测',
            help: 'Raindown 定时去访问一个网址（仅限内部数据源）',
          },
          {
            value: 'push',
            id: 's-kind-push',
            mark: 'push',
            label: '推送',
            help: '别的系统、角色或你本人把数据送进来',
          },
        ]}
      />

      <div className="flex flex-col gap-6 without-probe:hidden" data-fields="probe">
        <Field id="s-url" label="要探测的网址" error={error('url')}>
          <Input name="url" defaultValue={v.url} placeholder="https://example.com/healthz" mono />
        </Field>
        <Field id="s-every" label="探测间隔" error={error('every_minutes')}>
          <Select
            name="every_minutes"
            defaultValue={v.every_minutes}
            options={PROBE_INTERVALS.map((m) => ({ value: String(m), label: intervalText(m) }))}
          />
        </Field>
        <Disclosure summary="更多探测条件（可不填）" open={moreProbe}>
          <div className="flex flex-col gap-6 pt-2">
            <Field
              id="s-auth"
              label="访问密钥存放位置"
              help="网址需要密钥才能访问时填。先在终端用 raindown secrets set 存好，这里填 secret:// 开头的存放位置。"
              error={error('authorization')}
            >
              <Input name="authorization" defaultValue={v.authorization} mono />
            </Field>
            <Field
              id="s-status"
              label="算正常的网页返回码"
              help="不懂可留空，默认网页能正常打开就行（200–299 都算）。要指定就写三位数字，用空格分开，例如 200 204。"
              error={error('expect_status')}
            >
              <Input
                name="expect_status"
                defaultValue={v.expect_status}
                placeholder="200 204"
                mono
              />
            </Field>
            <Field
              id="s-text"
              label="页面里必须包含的文字"
              help="不填时不检查内容；填了以后，返回内容里没出现这段字就算失败。"
              error={error('expect_text')}
            >
              <Textarea name="expect_text" rows={2} defaultValue={textareaValue(v.expect_text)} />
            </Field>
          </div>
        </Disclosure>
      </div>

      <div className="flex flex-col gap-6 without-push:hidden" data-fields="push">
        <fieldset className="flex min-w-0 flex-col gap-2">
          <legend className="mb-1.5 text-body font-medium">还有哪些角色能送数据</legend>
          <p className="text-note text-muted-foreground">
            {all.length === 0
              ? `你本人和接入密钥都能送数据。这个项目里还没有能送数据的角色，要先在角色页给它勾选“${PRINCIPAL_CAPABILITY_TEXT.data_put}”。`
              : '你本人和接入密钥都能送数据，不用在这里勾。'}
          </p>
          {all.map((w, i) => (
            <Checkbox
              key={w.id}
              id={`s-writer-${i}`}
              name="writers"
              value={w.id}
              defaultChecked={v.writers.includes(w.id)}
              label={w.name === w.id ? w.id : `${w.name}（${w.id}）`}
            />
          ))}
          {error('writers') ? (
            <p id="s-writers-error" role="alert" className="text-note text-destructive">
              {error('writers')}
            </p>
          ) : null}
        </fieldset>
        <Field
          id="s-expect"
          label="正常多久收到一次（分钟，可不填）"
          help={`超过这个时间的 2.5 倍还没收到新数据，会标成“${statusLabel('interrupted')}”。`}
          error={error('expect_every_minutes')}
        >
          <Input
            name="expect_every_minutes"
            inputMode="numeric"
            defaultValue={v.expect_every_minutes}
          />
        </Field>
      </div>

      <Disclosure
        summary={`保存时间与条数上限（默认 ${RETENTION_DAYS_DEFAULT} 天、${MAX_SAMPLES_DEFAULT} 条）`}
        open={limits}
      >
        <div className="flex flex-col gap-6 pt-2">
          <Field
            id="s-days"
            label="数据保留几天"
            help={`${RETENTION_DAYS_MIN}–${RETENTION_DAYS_MAX} 天`}
            error={error('retention_days')}
          >
            <Input name="retention_days" inputMode="numeric" defaultValue={v.retention_days} />
          </Field>
          <Field
            id="s-max"
            label="最多存多少条数据"
            help={`${MAX_SAMPLES_MIN}–${MAX_SAMPLES_MAX} 条`}
            error={error('max_samples')}
          >
            <Input name="max_samples" inputMode="numeric" defaultValue={v.max_samples} />
          </Field>
        </div>
      </Disclosure>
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
  <SitePage
    current="projects"
    title="新建数据源"
    tabTitle={`新建数据源 · ${model.project}`}
    crumbs={[sectionCrumb('projects'), { label: model.project, href: projectHref(model.ref) }]}
    project={model.ref}
  >
    <PageBody width="form">
      <PageHeader title="新建数据源" />
      <ErrorBanner error={model.error} />
      <form
        method="post"
        action={`${projectHref(model.ref)}/sources`}
        encType="multipart/form-data"
        className="flex flex-col gap-6"
        data-form="source-add"
      >
        <SourceFields
          values={model.values}
          problems={model.problems}
          writers={model.writers}
          creating={true}
        />
        <Button variant="primary" className="w-fit">
          新建数据源
        </Button>
      </form>
    </PageBody>
  </SitePage>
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
  /** 用到它的自动化规则；`name` 是角色的名字。 */
  usedBy: { role: string; name: string; rule: string }[]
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
const SAMPLE_STATUS = { ok: 'healthy', fail: 'failed', unknown: 'unchecked' } as const
const SAMPLES_OPEN = 10

/**
 * 状态的名称在标题上面，这里说从什么时候起、意味着什么、怎么办。三种情况分清：对方出错（失败中）、
 * 我们这边没测成（本机原因）、很久没有数据。正常和还没有数据时不用说。
 */
const StatusNote: FC<{ model: SourcePageModel }> = ({ model }) => {
  const s = model.status
  const probe = model.kind === 'probe'
  if (s?.state === 'interrupted') {
    return (
      <Alert
        variant="waiting"
        title={
          <>
            自 <AbsoluteTime iso={s.since} /> 起没收到新数据
          </>
        }
      >
        {s.reason ? (
          <p data-local-reason={s.reason}>
            最近一次没测成：{LOCAL_REASON_TEXT[s.reason]}
            。这是这台电脑这边的原因，不代表对方出了问题。
            {s.reason === 'secret_missing'
              ? '请在终端用 raindown secrets set 存好密钥，再点“再探一次”。'
              : '请检查这台电脑的网络，再点“再探一次”。'}
          </p>
        ) : (
          <p>
            现在不知道好坏：不代表对方坏了，也不能当成正常。
            {probe
              ? '点“再探一次”马上查一下，最多等 10 秒。'
              : '请检查送数据的系统是否还在运行；新数据送到后会自动恢复。'}
          </p>
        )}
      </Alert>
    )
  }
  if (s?.state !== 'failing') return null
  if (!model.failing.some((n) => n !== null)) {
    const latest = model.samples[0]
    return (
      <div data-failing="">
        <Alert variant="danger" title={probe ? '最近一次探测没通过' : '最近一次送来的结果是失败'}>
          {probe && latest?.status === 'fail' && latest.probe ? afterStatus(latest.probe) : null}
        </Alert>
      </div>
    )
  }
  return (
    <Alert variant="danger" title="这些对象最近一次是失败">
      <ul data-failing="" className="flex flex-col gap-1 pt-1">
        {model.failing.map((name) =>
          name === null ? (
            <li key="unnamed">没写对象的数据</li>
          ) : model.origin === 'external' ? (
            <li key={name}>
              <Disclosure summary="外部内容：对象名" data-external="">
                <ObjectName name={name} />
              </Disclosure>
            </li>
          ) : (
            <li key={name}>
              <ObjectName name={name} />
            </li>
          ),
        )}
      </ul>
    </Alert>
  )
}

const ObjectName: FC<{ name: string }> = ({ name }) => (
  <code className="font-mono text-note wrap-anywhere text-foreground">{name}</code>
)

/** 旁边已经有状态角标时，去掉探测结果开头重复的"失败：""没测成：""正常，"。 */
const afterStatus = (text: string) => text.replace(/^(?:失败：|没测成：|正常，)/, '')

/** 再探一次：放在顶部条。 */
const ProbeForm: FC<{ model: SourcePageModel }> = ({ model }) => (
  <form
    method="post"
    action={`${sourceHref(model.id)}/probe`}
    encType="multipart/form-data"
    data-form="probe"
  >
    <input type="hidden" name="_once" value={model.once.probe} />
    <Button variant="primary">再探一次</Button>
  </form>
)

const SampleItem: FC<{ s: SampleRow; external: boolean; by: boolean }> = ({ s, external, by }) => (
  <ItemRow
    data-sample={String(s.row)}
    title={<AbsoluteTime iso={s.at} seconds={true} />}
    status={s.status ? <StatusBadge status={SAMPLE_STATUS[s.status]} /> : null}
    meta={
      <MetaLine
        more={[
          by ? BY_TEXT[s.by] : null,
          s.probe ? afterStatus(s.probe) : null,
          s.value !== null && s.probe === null ? `数值 ${s.value}` : null,
        ]}
      />
    }
  >
    {s.subject !== null || s.fields !== null || s.text !== null ? (
      <Disclosure
        summary={external ? '外部内容：原文' : '看原文'}
        {...(external ? { 'data-external': '' } : {})}
      >
        <KeyValue
          items={[
            { label: '对象', value: s.subject === null ? null : <ObjectName name={s.subject} /> },
            { label: '附加项', value: s.fields === null ? null : <Raw>{s.fields}</Raw> },
            { label: '文字', value: s.text === null ? null : <Raw>{s.text}</Raw> },
          ]}
        />
      </Disclosure>
    ) : null}
  </ItemRow>
)

const SampleSection: FC<{ model: SourcePageModel }> = ({ model }) => {
  // 来路全都一样时只在标题旁写一次，不一样才逐条写。
  const first = model.samples[0]?.by
  const same = model.samples.length > 1 && model.samples.every((s) => s.by === first)
  return (
    <Section
      title={model.samples.length >= 50 ? '最近 50 条数据' : '最近的数据'}
      data-section="samples"
      action={
        same && first ? (
          <span className="text-note text-muted-foreground">都来自{BY_TEXT[first]}</span>
        ) : null
      }
    >
      {model.samples.length === 0 ? (
        <Quiet data-empty="data">
          还没有数据。
          {model.kind === 'probe'
            ? '到了下一次探测时间会自动查；也可以点“再探一次”马上查。'
            : '可以在下面上传一批，或者签发一把接入密钥交给送数据的系统。'}
        </Quiet>
      ) : (
        <FirstFew
          items={model.samples}
          show={SAMPLES_OPEN}
          unit="条"
          list={(part) => (
            <ItemRows>
              {part.map((s) => (
                <SampleItem key={s.row} s={s} external={model.origin === 'external'} by={!same} />
              ))}
            </ItemRows>
          )}
        />
      )}
    </Section>
  )
}

const UploadForm: FC<{ model: SourcePageModel }> = ({ model }) => (
  <Disclosure
    summary={`手动上传一批数据${model.origin === 'external' ? '（外部内容）' : ''}`}
    open={model.origin !== 'external' && model.upload !== ''}
    data-section="upload"
    {...(model.origin === 'external' ? { 'data-external': '' } : {})}
  >
    <form
      method="post"
      action={`${sourceHref(model.id)}/upload`}
      encType="multipart/form-data"
      className="flex max-w-form flex-col items-start gap-4 pt-2"
      data-form="upload"
    >
      <input type="hidden" name="_once" value={model.once.upload} />
      <Field
        id="up-lines"
        label="每行一条数据，一次最多 100 条"
        required
        help={
          <>
            每行一条 JSON，例如 <code>{'{"subject":"home","status":"ok","value":120}'}</code>
            。整批要么全收下，要么都不收。
          </>
        }
      >
        <Textarea name="lines" rows={6} mono defaultValue={textareaValue(model.upload)} />
      </Field>
      <Disclosure summary="每条能写哪些项">
        <KeyValue
          items={[
            {
              label: '至少填一个',
              value: (
                <>
                  <code>status</code> 状态，写 "ok"（正常）或 "fail"（失败）；<code>value</code>{' '}
                  数值；<code>text</code> 文字；<code>fields</code> 附加项
                </>
              ),
            },
            {
              label: '可不填',
              value: (
                <>
                  <code>subject</code> 具体对象；<code>observed_at</code> 时间
                </>
              ),
            },
          ]}
        />
      </Disclosure>
      <Button>上传这批数据</Button>
    </form>
  </Disclosure>
)

const KeyItem: FC<{ k: KeyRow; model: SourcePageModel }> = ({ k, model }) => (
  <ItemRow
    data-key={k.id}
    data-state={k.revoked_at ? 'revoked' : 'active'}
    title={k.note ?? '没写备注'}
    status={
      k.revoked_at ? (
        <StatusBadge status="revoked" />
      ) : model.kind === 'push' ? (
        <StatusBadge status="valid" />
      ) : (
        <StatusBadge status="unusable" detail="这个数据源改成了探测" />
      )
    }
    meta={
      <>
        <MetaLine
          more={[
            <code key="id" className="font-mono">
              {k.id}
            </code>,
            <>
              签发于 <AbsoluteTime iso={k.issued_at} />
            </>,
            k.last_used_at ? (
              <>
                最近使用 <Time iso={k.last_used_at} now={model.now} />
              </>
            ) : (
              '还没用过'
            ),
            k.revoked_at ? (
              <>
                撤销于 <AbsoluteTime iso={k.revoked_at} />
              </>
            ) : null,
          ]}
        />
        {/* 确认说明放在这把密钥的下面，不放右边的操作区：没有脚本时在原地展开，要占满整行。 */}
        {k.revoked_at ? null : (
          <div className="pt-1.5">
            <AlertDialog
              trigger="撤销这把密钥"
              triggerSize="sm"
              title="撤销这把密钥？"
              description="撤销后，拿着它的系统马上不能再送数据，不能恢复；已经收下的数据还在。"
              action={`${sourceHref(model.id)}/keys/${encodeURIComponent(k.id)}/revoke`}
              confirm="撤销这把密钥"
            />
          </div>
        )}
      </>
    }
  />
)

const KeySection: FC<{ model: SourcePageModel }> = ({ model }) => (
  <Section title="接入密钥" data-section="keys">
    <Quiet>
      {model.keys.length === 0 ? '还没有签发过。' : ''}
      别的系统拿接入密钥只能往这一个数据源送数据，不能做别的事。
    </Quiet>
    {model.keys.length === 0 ? null : (
      <ItemRows>
        {model.keys.map((k) => (
          <KeyItem key={k.id} k={k} model={model} />
        ))}
      </ItemRows>
    )}
    {model.kind === 'push' ? (
      <form
        method="post"
        action={`${sourceHref(model.id)}/keys`}
        encType="multipart/form-data"
        className="flex max-w-form flex-col items-start gap-3"
        data-form="issue-key"
      >
        <input type="hidden" name="_once" value={model.once.issue} />
        <Field id="key-note" label="备注（可不填）" help="例如给哪个系统用。" limit={200}>
          <Input name="note" defaultValue={model.issueNote} />
        </Field>
        <Button>签发一把接入密钥</Button>
      </form>
    ) : null}
  </Section>
)

const SettingsSection: FC<{ model: SourcePageModel }> = ({ model }) => {
  const v = model.values
  const names = new Map(model.writers.map((w) => [w.id, w.name]))
  const push = model.kind === 'push'
  return (
    <Section title="设置" data-section="settings">
      <div data-settings-summary="">
        <KeyValue
          items={[
            { label: '标识', value: <code className="font-mono">{model.id}</code> },
            { label: '保留', value: `${v.retention_days} 天，最多 ${v.max_samples} 条` },
            {
              label: '能送数据的角色',
              value: push
                ? v.writers.length > 0
                  ? v.writers.map((w) => names.get(w) ?? w).join('、')
                  : '没有'
                : null,
            },
            {
              label: '正常多久收到一次',
              value: push && v.expect_every_minutes ? `${v.expect_every_minutes} 分钟` : null,
            },
          ]}
        />
      </div>
      <Disclosure summary="修改设置" open={model.problems.size > 0}>
        <form
          method="post"
          action={sourceHref(model.id)}
          encType="multipart/form-data"
          className="flex max-w-form flex-col gap-6 pt-2"
          data-form="source-edit"
        >
          <SourceFields
            values={model.draft ?? v}
            problems={model.problems}
            writers={model.writers}
            creating={false}
          />
          <Quiet data-overwrite-note="">
            保存会用这里填的内容整份替换当前设置；打开本页后如果在终端或别的页面改过，那些改动会被覆盖。项目和来源不能改，要换请新建一个数据源。
          </Quiet>
          <Button className="w-fit">保存设置</Button>
        </form>
      </Disclosure>
    </Section>
  )
}

export const SourcePage: FC<{ model: SourcePageModel }> = ({ model }) => {
  const title = model.name ?? model.id
  const broken = model.name === null
  const s = model.status
  const last = s && s.state !== 'interrupted' ? lastAt(s) : null
  return (
    <SitePage
      current="projects"
      title={model.id}
      tabTitle={`${title} · 数据源`}
      crumbs={[
        sectionCrumb('projects'),
        ...(model.workspace
          ? [{ label: model.project ?? '', href: projectHref(model.workspace) }]
          : []),
      ]}
      {...(model.workspace ? { project: model.workspace } : {})}
      actions={model.kind === 'probe' ? <ProbeForm model={model} /> : null}
    >
      <PageBody>
        <NoticeBox notice={model.notice} />
        <ErrorBanner error={model.error} />
        <PageHeader
          title={title}
          status={
            s ? (
              <span data-state={s.state}>
                <SourceStatus status={s} />
              </span>
            ) : null
          }
          meta={
            broken ? null : (
              <MetaLine
                more={[
                  ORIGIN_TEXT[model.origin ?? 'internal'],
                  model.probe ? (
                    <>
                      每 {intervalText(model.probe.every_minutes)}探测{' '}
                      <code className="font-mono wrap-anywhere">{model.probe.url}</code>
                    </>
                  ) : (
                    '推送'
                  ),
                  last ? (
                    <>
                      最近一次 <AbsoluteTime iso={last} />
                    </>
                  ) : null,
                ]}
              />
            )
          }
        />
        {broken ? (
          <div data-file-problems="">
            <Alert variant="danger" title="设置暂时读不出来，修好前不会收数据，也不会探测">
              <ul className="flex flex-col gap-1">
                {model.fileProblems.map((p) => (
                  <li key={p}>{p}</li>
                ))}
              </ul>
              <p className="pt-1">
                请在电脑的终端里运行 raindown doctor，会写明是哪个文件、怎么改；改好后刷新这一页。
              </p>
            </Alert>
          </div>
        ) : (
          <>
            <StatusNote model={model} />
            <SampleSection model={model} />
          </>
        )}
        {model.kind === 'push' ? <UploadForm model={model} /> : null}
        {model.kind === 'push' || model.keys.length > 0 ? <KeySection model={model} /> : null}
        <Section title="用到它的自动化规则" data-section="used-by">
          {model.usedBy.length === 0 ? (
            <Quiet>还没有。</Quiet>
          ) : (
            <ItemRows>
              {model.usedBy.map((u) => (
                <ItemRow
                  key={`${u.role}/${u.rule}`}
                  href={`/ui/roles/${encodeURIComponent(u.role)}`}
                  title={u.name}
                  meta={<MetaLine more={[`规则 ${u.rule}`]} />}
                />
              ))}
            </ItemRows>
          )}
        </Section>
        {broken ? null : <SettingsSection model={model} />}
        <div data-section="remove">
          <AlertDialog
            trigger="删除这个数据源"
            title={`删除“${title}”？`}
            description={[
              model.usedBy.length > 0 ? '目前还有自动化规则在用它，请先去掉那些规则再删除。' : '',
              '删除后不能恢复，会立刻停止探测和接收新数据。',
              model.kind === 'push' || model.keys.length > 0
                ? '它的全部接入密钥也会一起撤销。'
                : '',
              retentionText(model.retention_days),
            ].join('')}
            action={`${sourceHref(model.id)}/remove`}
            confirm="删除这个数据源"
          />
        </div>
      </PageBody>
    </SitePage>
  )
}

export const SourceNotFoundPage: FC = () => (
  <MissingPage
    current="projects"
    title="找不到这个数据源"
    code="not_found"
    what="没有这个数据源，可能已经删除了"
    href="/ui/projects"
    go="从项目里找"
  />
)

/** 数据源目录没读到：不能说这个数据源没有了。 */
export const SourceUnreadPage: FC = () => (
  <MissingPage
    current="projects"
    title="没读到这个数据源"
    code="sources_unreadable"
    what="这次没读到数据源的设置"
    href="/ui/projects"
    go="回到项目"
  >
    不代表它已经删除。请在终端运行 raindown doctor 看原因，修好后刷新这一页。
  </MissingPage>
)

// ---------- 一次性结果页 ----------

/** 接入密钥签发成功（只这一次带明文）或同一张表单再提交（不再带明文）。 */
export const KeyIssuedPage: FC<{
  source: string
  keyId: string
  file: string
  secret: string | null
}> = ({ source, keyId, file, secret }) => (
  <SitePage
    current="projects"
    title={secret ? '接入密钥已签发' : '接入密钥已签发过'}
    crumbs={[sectionCrumb('projects'), { label: source, href: sourceHref(source) }]}
  >
    <PageBody>
      <PageHeader title={secret ? '接入密钥已签发' : '这把接入密钥已签发，明文不再显示'} />
      {secret ? (
        <>
          <Alert variant="waiting" title="密钥明文只显示这一次">
            这台电脑上的程序直接读下面的密钥文件就行。要配到别的机器上，现在就点开下面的明文复制；没来得及也不要紧，撤销它再签发一把。
          </Alert>
          <Disclosure summary="显示密钥明文" data-secret="">
            <CopyBlock copy="复制密钥">{secret}</CopyBlock>
          </Disclosure>
        </>
      ) : (
        <Quiet>
          刷新或重新提交不会再签发一把。刚才没来得及复制的话，请到数据源页撤销它，再签发一把新的。
        </Quiet>
      )}
      <div data-issued-key={keyId}>
        <KeyValue
          items={[
            { label: '密钥编号', value: <code className="font-mono">{keyId}</code> },
            { label: '能做什么', value: `只能往数据源 ${source} 送数据` },
            { label: '密钥文件', value: <code className="font-mono wrap-anywhere">{file}</code> },
            {
              label: '怎么送数据',
              value: secret ? (
                <>
                  往 Raindown 地址下的{' '}
                  <code className="font-mono wrap-anywhere">/v1/data/{source}</code> 送，请求头带上{' '}
                  <code className="font-mono wrap-anywhere">Authorization: Bearer 密钥</code>
                </>
              ) : null,
            },
          ]}
        />
      </div>
      <ButtonLink href={sourceHref(source)} className="w-fit">
        回到数据源页
      </ButtonLink>
    </PageBody>
  </SitePage>
)

/** 同一张表单的上一次提交还没结束（202）：结果还不确定，不说已经做成。 */
export const PendingPage: FC<{ source: string; what: string }> = ({ source, what }) => (
  <SitePage
    current="projects"
    title={`正在${what}`}
    crumbs={[sectionCrumb('projects'), { label: source, href: sourceHref(source) }]}
  >
    <PageBody>
      <PageHeader title={`正在${what}，结果还没确定`} />
      <Quiet data-pending="">刚才那次{what}还在处理，请不要重复点。稍等一会儿再看结果。</Quiet>
      <ButtonLink href={sourceHref(source)} className="w-fit">
        回到数据源页看结果
      </ButtonLink>
    </PageBody>
  </SitePage>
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
