import {
  type AffectedGroup,
  type AffectedTasksView,
  AGENT_TOOLS,
  type AgentConfig,
  type AgentConnect,
  type ExperienceItem,
  isChatTrigger,
  isRunTrigger,
  LOCAL_COMMAND_ARGS_MAX,
  MAX_ACTIVE_MAX,
  MAX_ACTIVE_MIN,
  NETWORK_AGENT_TOOLS,
  type NetworkAgentTool,
  PICKUP_MINUTES_DEFAULT,
  PICKUP_MINUTES_MAX,
  PICKUP_MINUTES_MIN,
  PRINCIPAL_CAPABILITIES,
  PRINCIPAL_CAPABILITY_TEXT,
  PRINCIPAL_MODEL_MAX,
  type PrincipalCapability,
  type PrincipalKind,
  quotedCapability,
  type RoleCredentialView,
  type RoleWakeView,
  type ShowRoleTrialData,
  type TrialCapability,
  type TrialWakeView,
  UNUSED_TASK_CREATE,
  WAKE_BODY_DEFAULT,
  WAKE_HEADERS_MAX,
  WAKE_SECRETS_OK_TEXT,
  type WakeRecentRecord,
  wakeResultPhrase,
} from '@raindown/core'
import {
  Alert,
  AlertDialog,
  Button,
  ButtonLink,
  Card,
  CardContent,
  Checkbox,
  CopyBlock,
  cn,
  Disclosure,
  EmptyState,
  Field,
  Input,
  ItemRow,
  ItemRows,
  KeyValue,
  LogoutButton,
  type Mark,
  MetaLine,
  PageBody,
  PageHeader,
  PlusIcon,
  RadioGroup,
  Section,
  Segmented,
  Select,
  type Status,
  StatusBadge,
  sectionCrumb,
  Textarea,
  TextLink,
} from '@raindown/ui'
import { type FC, Fragment, type ReactNode } from 'react'
import { BotsSection, type BotsSectionModel } from './bot-views.tsx'
import {
  CONNECT_HREF,
  CreateForm,
  ENDED_TEXT,
  headerHref,
  type PendingItem,
  PendingRequests,
} from './connect-parts.tsx'
import { runHref } from './flow-words.ts'
import { AbsoluteTime, Time } from './page.tsx'
import { sampleHref } from './playbook-samples.ts'
import type { ProjectNames } from './project-names.ts'
import { SitePage } from './shell.tsx'
import { hasOwnProject, NEW_PROJECT_HREF } from './source-views.tsx'
import { ErrorBanner, type PageError, STATUS_LABEL, taskHref } from './task-shared.tsx'
import { WebText } from './wording.tsx'

/**
 * 角色页、接入向导、签发结果页与试单页的模板（add-role-claims 第 10A 节，D14、D15）。
 *
 * 只用 React 的默认转义输出动态文字，不写内联脚本和内联样式；模型里的文字已在路由中遮蔽过。
 * 这里的"角色"只指能领任务的身份（D1）。向导第 2 步起和角色页是同一个地址，地址里多一个 `step`，一屏只出那一步。
 */

// ---------- 公共部分 ----------

/** 角色页；给了 `step` 就是向导里的那一步。 */
export const roleHref = (id: string, step: WizardStep | null = null) =>
  `/ui/roles/${encodeURIComponent(id)}${step === null ? '' : `?step=${step}`}`
/** 表单交到哪：在向导里时带上第几步，没填对时留在那一步。 */
const actionHref = (id: string, path: string, step: WizardStep | null) =>
  `/ui/roles/${encodeURIComponent(id)}${path}${step === null ? '' : `?step=${step}`}`

const note = cn('text-note text-muted-foreground')
const list = cn('flex list-disc flex-col gap-1 pl-4 wrap-anywhere')

/** 角色页上的一大块；里面的几节用 `Section`，标题小一号。 */
const Group: FC<{
  title: string
  id?: string
  children: ReactNode
  [data: `data-${string}`]: string
}> = ({ title, children, ...rest }) => (
  <section className="flex min-w-0 flex-col gap-4" {...rest}>
    <h2 className="text-group font-semibold text-foreground">{title}</h2>
    {children}
  </section>
)

/** 操作结果的提示：读屏会念一遍，但不打断。 */
const Told: FC<{ children: ReactNode; [data: `data-${string}`]: string | boolean }> = ({
  children,
  ...data
}) => (
  <div role="status" {...data}>
    {children}
  </div>
)

export const KIND_TEXT: Record<PrincipalKind, string> = {
  human: '人带着的 AI 工具（代你交结果）',
  automated: '自动化的 AI 工具（自己交结果）',
}
/** 能力名取自核心的同一张表；这里只补页面上的半句说明。 */
const CAPABILITY_HINT: Partial<Record<PrincipalCapability, string>> = {
  task_propose: '（由你批准后才建任务）',
  kb_propose: '（只能提修改，由你批准；开启自动生效后，一部分新笔记和补充不用批）',
  kb_research: '（记下从外面查来的未核实资料，不改内部知识）',
}
const CAPABILITY_TEXT = (c: PrincipalCapability) =>
  `${PRINCIPAL_CAPABILITY_TEXT[c]}${CAPABILITY_HINT[c] ?? ''}`

const TOOL_TEXT: Record<NetworkAgentTool, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  agy: 'Antigravity',
  generic: '其他',
}

/** 同一系统用户的说明（D14，PRD §11.2）：向导与角色详情页都写。 */
const SameUserNotice: FC = () => (
  <div data-section="same-user">
    <Alert title="使用边界">
      角色凭据能限制 AI
      工具能做什么，防止误操作，也防它被外部内容带偏。它挡不住这台电脑上的其他程序：用你的账号运行的程序，读得到
      Raindown 的凭据和数据。涉及敏感数据的任务，请谨慎安排。
    </Alert>
  </div>
)

/** 新建与修改角色共用的表单内容。 */
export interface RoleFormValues {
  id: string
  name: string
  kind: string
  workspaces: string[]
  can: string[]
  claim_minutes: string
  /** 能不能读外部内容（D11）：只在新建时选，之后只读显示。 */
  reads_external: boolean
  /** 同时最多做几张：只在修改时填。 */
  max_active: string
  /** 用的模型：只在修改时填，没填是空的。 */
  model?: string
}

/** 字段旁的问题：键是表单项（id、name、kind、workspaces、can、claim_minutes），其余放在表单顶部。 */
export type FieldProblems = Map<string, string[]>

const errorOf = (problems: string[] | undefined) =>
  problems && problems.length > 0 ? problems.join('；') : undefined

/** 几个勾选框为一组；错误写在这一组下面。 */
const Choices: FC<{
  field: string
  legend: string
  error: string | undefined
  children: ReactNode
}> = ({ field, legend, error, children }) => (
  <fieldset data-field={field} className="flex min-w-0 flex-col gap-2 touch:gap-0">
    <legend className="mb-1.5 text-body font-medium">{legend}</legend>
    {children}
    {error ? (
      <p role="alert" className="text-note text-destructive">
        {error}
      </p>
    ) : null}
  </fieldset>
)

/** 新建角色时"能读外部内容"的说明（D11）。 */
const READS_EXTERNAL_HELP = `能读外部数据源和外部写来的内容，但只能接只读任务、不能开${quotedCapability('task_create')}。建好后不能改；以后要改只能新建角色。`
/** 能读外部内容时"建任务"变灰的原因。 */
export const READS_EXTERNAL_ACT_NOTE = `能读外部内容的角色不能开${quotedCapability('task_create')}`
/** 新建时两项都勾着：标出来，说清怎么改（样式表按勾选状态显示，不用脚本）。 */
export const READS_EXTERNAL_BOTH_NOTE = `这两项不能同时勾：请先取消勾选${quotedCapability('task_create')}，或取消勾选“能读外部内容”。`
/** 新建时两项都勾着保存被拒：网页上的说法（命令行另有一句）。 */
export const READS_EXTERNAL_BOTH_REJECTED = `能读外部内容的角色不能开${quotedCapability('task_create')}，它只能查看、记录和提建议。请取消勾选${quotedCapability('task_create')}，或取消勾选“能读外部内容”。`

/**
 * 不能读外部内容时"写外部调研"变灰的原因（add-reviewed-knowledge P10）：新建与修改两页都写。
 * 外部调研记的是外面看来的内容，只有能读外部内容的角色才看得到这些内容。
 */
export const RESEARCH_NEEDS_EXTERNAL_NOTE = `不能读外部内容的角色不能开${quotedCapability('kb_research')}：外部调研记的是外来资料，只有能读外部内容的角色才能接触。`

/** 改了权限之后的提醒：保存成功的提示条和表单里的说明共用。 */
const PERMISSION_NOTE = '权限立即生效。已经接好的工具要关掉重开，才会看到新增或去掉的功能。'

/** 新建时跟着变的两项：能读外部内容时开不了建任务，不能读时开不了写外部调研。 */
const CAPABILITY_MARK: Partial<Record<PrincipalCapability, Mark>> = {
  task_create: 'task-create',
  kb_research: 'research',
}
/** 没勾上又开不了的收起，由下面的原因说明；已经勾上的留着，让人自己取消，免得悄悄去掉。 */
const CAPABILITY_HIDDEN: Partial<Record<PrincipalCapability, string>> = {
  task_create: cn('with-external:without-task-create:hidden'),
  kb_research: cn('without-external:without-research:hidden'),
}

/** 能进哪些项目：新建、修改角色和批准接入共用。 */
export const ProjectChoices: FC<{
  values: string[]
  projects: ProjectNames
  problem: string | undefined
}> = ({ values, projects, problem }) => {
  const known = new Set(projects.refs)
  // 角色文件里有、但现在没登记的项目也列出来（选中），免得保存时悄悄丢掉。
  const all = [...projects.refs, ...values.filter((w) => !known.has(w))]
  return (
    <Choices field="workspaces" legend="能进哪些项目" error={problem}>
      {hasOwnProject(all) ? null : (
        <p className={note} data-empty="projects">
          你还没有建过项目。请先
          <TextLink href={NEW_PROJECT_HREF}>新建项目</TextLink>
          ，再回来选。
        </p>
      )}
      {all.map((ws, i) => (
        <Checkbox
          key={ws}
          id={`r-ws-${i}`}
          name="workspaces"
          value={ws}
          defaultChecked={values.includes(ws)}
          label={projects.of(ws)}
        />
      ))}
    </Choices>
  )
}

/** 能不能读外部内容：只在新建时定。 */
export const ReadsExternalChoice: FC<{ checked: boolean; problem: string | undefined }> = ({
  checked,
  problem,
}) => (
  <Choices field="reads_external" legend="能不能读外部内容" error={problem}>
    <Checkbox
      id="r-reads-external"
      name="reads_external"
      value="yes"
      mark="external"
      defaultChecked={checked}
      label="能读外部内容"
      help={READS_EXTERNAL_HELP}
    />
  </Choices>
)

/** 另外能做什么。`creating`：还没建，"能读外部内容"还能改，选项跟着它收起或显示。 */
export const CapabilityChoices: FC<{
  can: string[]
  readsExternal: boolean
  creating: boolean
  problem: string | undefined
}> = ({ can, readsExternal, creating, problem }) => (
  <Choices field="can" legend="另外能做什么" error={problem}>
    {PRINCIPAL_CAPABILITIES.map((cap) => {
      // 能读外部内容的角色不能开"建任务"（P1），不能读的不能开"写外部调研"（P10）。
      // 新建时"能读外部内容"还能改，跟着它收起或显示；修改时已经定下，直接禁用。
      // 勾着的不禁用：禁用的不随表单提交，会悄悄去掉；勾着保存由服务拒绝并说明。
      const checked = can.includes(cap)
      const barred =
        !creating &&
        ((cap === 'task_create' && readsExternal) || (cap === 'kb_research' && !readsExternal))
      return (
        <Checkbox
          key={cap}
          id={`r-can-${cap}`}
          name="can"
          value={cap}
          data-can={cap}
          defaultChecked={checked}
          label={CAPABILITY_TEXT(cap)}
          {...(barred && !checked ? { disabled: true } : {})}
          {...(creating ? { mark: CAPABILITY_MARK[cap] } : {})}
          {...(creating && CAPABILITY_HIDDEN[cap] ? { className: CAPABILITY_HIDDEN[cap] } : {})}
        />
      )
    })}
    {creating || readsExternal ? (
      <p
        className={cn(note, creating && 'without-external:hidden with-task-create:hidden')}
        data-reads-external-note
      >
        {READS_EXTERNAL_ACT_NOTE}
      </p>
    ) : null}
    {creating || !readsExternal ? (
      <p className={cn(note, creating && 'with-external:hidden')} data-research-note>
        {RESEARCH_NEEDS_EXTERNAL_NOTE}
      </p>
    ) : null}
    {/* 提交后已被拒、下面有红字时不再重复这句。 */}
    {creating && !problem ? (
      <p
        className="text-note text-destructive without-external:hidden without-task-create:hidden"
        data-reads-external-both
      >
        {READS_EXTERNAL_BOTH_NOTE}
      </p>
    ) : null}
    {creating ? null : <p className={note}>{PERMISSION_NOTE}</p>}
  </Choices>
)

const RoleFields: FC<{
  values: RoleFormValues
  projects: ProjectNames
  problems: FieldProblems
  withId: boolean
  /** 已经签发过凭据或用凭据做过任务：类别不能再改。 */
  kindLocked?: boolean
  /** 别的角色填过的模型；工作流没接上时没有，也不出“用的模型”这一项。 */
  models?: readonly string[] | null
}> = ({ values, projects, problems, withId, kindLocked = false, models = null }) => {
  const problem = (field: string) => errorOf(problems.get(field))
  const general = problem('')
  return (
    <>
      {general ? <Alert variant="danger" title={general} /> : null}
      <div data-field="name">
        <Field id="r-name" label="名称" help="最多 40 个字" error={problem('name')} required>
          <Input name="name" defaultValue={values.name} />
        </Field>
      </div>
      {withId ? (
        <div data-field="id">
          <Field
            id="r-id"
            label="标识"
            help="在终端里和工具的配置里用它，建好后不能改。2–24 个小写字母、数字或短横线（-），以字母开头，例如 writer 或 review-bot。"
            error={problem('id')}
            required
          >
            <Input name="id" defaultValue={values.id} maxLength={24} autoComplete="off" mono />
          </Field>
        </div>
      ) : null}
      <div data-field="kind" className="flex flex-col gap-1.5">
        <RadioGroup
          name="kind"
          legend="类别"
          options={(['human', 'automated'] as const).map((k) => ({
            value: k,
            label: KIND_TEXT[k],
            id: `r-kind-${k}`,
            disabled: kindLocked,
          }))}
          defaultValue={values.kind}
          error={problem('kind')}
        />
        <p className={note}>
          {kindLocked
            ? '这个角色已经签发过凭据或用凭据做过任务，类别不能再改。要换类别，请另建一个角色。'
            : '签发过凭据或用凭据做过任务之后，类别就不能再改。'}
        </p>
      </div>
      <ProjectChoices
        values={values.workspaces}
        projects={projects}
        problem={problem('workspaces')}
      />
      {withId ? (
        <ReadsExternalChoice checked={values.reads_external} problem={problem('reads_external')} />
      ) : null}
      <CapabilityChoices
        can={values.can}
        readsExternal={values.reads_external}
        creating={withId}
        problem={problem('can')}
      />
      <div data-field="claim_minutes">
        <Field
          id="r-minutes"
          label="领取时长（分钟）"
          help="领取后要在这个时间内交结果，等你回答的时间不算；到期后这张任务会等你安排，工具不会自动停止。可填 5 分钟到 7 天（10080 分钟）。"
          error={problem('claim_minutes')}
        >
          <Input
            name="claim_minutes"
            type="number"
            min="5"
            max="10080"
            step="1"
            defaultValue={values.claim_minutes}
          />
        </Field>
      </div>
      {withId ? null : (
        <div data-field="max_active">
          <Field
            id="r-max-active"
            label="同时做几张"
            help={`手里有这么多张时，它领不到新的。可填 ${MAX_ACTIVE_MIN} 到 ${MAX_ACTIVE_MAX}。`}
            error={problem('max_active')}
          >
            <Input
              name="max_active"
              type="number"
              min={String(MAX_ACTIVE_MIN)}
              max={String(MAX_ACTIVE_MAX)}
              step="1"
              defaultValue={values.max_active}
            />
          </Field>
        </div>
      )}
      {models === null ? null : (
        <div data-field="model">
          <Field
            id="r-model"
            label="用的模型"
            limit={PRINCIPAL_MODEL_MAX}
            help={`可以不填。做法里要求几个 bot 用不同的模型时，按这里写的名字来分，Raindown 不核实。${
              models.length > 0
                ? `同一个模型，名字要写得一样，别的角色写过：${models.join('、')}。`
                : ''
            }`}
            error={problem('model')}
          >
            <Input name="model" defaultValue={values.model} autoComplete="off" />
          </Field>
        </div>
      )}
    </>
  )
}

// ---------- 受影响的任务 ----------

const GROUP_TEXT: Record<AffectedGroup, string> = {
  running: '进行中',
  blocked: '卡住了（等回答或其他原因）',
  verifying: '已交结果，正在检查或等你签收',
  expired: '已到期，等你安排',
  assigned: '已指给它、还没人领的',
}

/** 删除、撤销最后一份凭据、缩小范围之后，它手里的普通任务按组列出（空组服务已去掉）。 */
export const AffectedGroups: FC<{ affected: AffectedTasksView }> = ({ affected }) =>
  affected.length === 0 ? (
    <p className={note} data-affected="none">
      这次操作完成时，没有需要另行安排的任务。
    </p>
  ) : (
    <Section title="操作当时需要安排的任务" data-section="affected">
      <p className="text-body text-muted-foreground">
        Raindown
        不会自动放回这些任务，也不会自动转给别的角色。这份清单不会随刷新更新。请到任务页查看当前状态，再决定是否换手。
      </p>
      {affected.map((g) => (
        <Card key={g.group}>
          <div data-group={g.group}>
            <h3 className="px-4 pt-4 text-body font-semibold">
              {GROUP_TEXT[g.group]}{' '}
              <span className="text-note font-normal text-muted-foreground">{g.tasks.length}</span>
            </h3>
            <ul className="divide-y divide-border">
              {g.tasks.map((t) => (
                <li
                  key={t.id}
                  data-affected-task={t.id}
                  className="flex min-w-0 flex-col items-start gap-2 px-4 py-3 sm:flex-row sm:items-center"
                >
                  <div className="min-w-0 flex-1 wrap-anywhere">
                    <TextLink href={taskHref(t.id)}>{t.goal}</TextLink>
                    <p className={note}>
                      任务编号 <code>{t.id}</code> · {STATUS_LABEL[t.status]}
                      {t.due_at ? (
                        <>
                          {' '}
                          · 截止时间 <AbsoluteTime iso={t.due_at} />
                        </>
                      ) : null}
                    </p>
                  </div>
                  {g.actions.length > 0 ? (
                    <ButtonLink size="sm" href={`${taskHref(t.id)}#handoff`}>
                      {g.actions.includes('change_assignee')
                        ? '去任务页转给别的角色'
                        : '去任务页接管或转给'}
                    </ButtonLink>
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
        </Card>
      ))}
    </Section>
  )

/** 没删掉的凭据文件：登记表里已撤销，请使用者手动删除。 */
const LeftFiles: FC<{ files: string[] }> = ({ files }) =>
  files.length === 0 ? null : (
    <div data-files-not-removed="">
      <Alert
        variant="danger"
        title="凭据已经全部失效。操作时，下面这些凭据文件没能删掉，请确认它们还在的话手动删除："
      >
        <ul className={list}>
          {files.map((f) => (
            <li key={f}>
              <code>{f}</code>
            </li>
          ))}
        </ul>
      </Alert>
    </div>
  )

// ---------- 角色列表 ----------

export interface TrialSummary {
  run_id: string
  /** passed 通过；not_passed 没通过；running 还没结束。 */
  state: 'passed' | 'not_passed' | 'running'
  at: string
}

export interface RoleListItem {
  id: string
  name: string | null
  workspaces: string[]
  problems: string[]
  active_credentials: number
  /** 名下凭据最近一次来的时间；从没来过为 null。 */
  last_used_at: string | null
  /** 手里没结束的任务。 */
  held: HeldTask[]
  /** 最近一次试单；没跑过为 null，读不出来时写明，不能当成没跑过。 */
  trial: TrialSummary | 'unreadable' | null
  /** 通知地址有问题时最近一次的结果码；没有问题为 null。 */
  address_problem: string | null
}

/** 角色手里一张没结束的任务（领着的、到期等安排的、指给它待领的），状态和看板同一个判断。 */
export interface HeldTask {
  id: string
  goal: string
  status: HeldStatus
  workspace: string
  due_at: string | null
}
/** 按"要你管的在前"排。 */
export const HELD_STATUSES = ['stuck', 'waiting', 'doing', 'todo'] as const satisfies Status[]
export type HeldStatus = (typeof HELD_STATUSES)[number]

/** 要去处理的事；都正常时一条也没有，列表上就不写。 */
const roleTodo = (r: RoleListItem): string[] => [
  ...(r.active_credentials === 0 ? ['没有有效凭据'] : []),
  ...(r.trial === 'unreadable'
    ? ['最近一次试一试的结果没有读出来']
    : r.trial?.state === 'not_passed'
      ? ['最近一次试一试没通过']
      : []),
  ...(r.address_problem === null ? [] : [r.address_problem]),
]

/** 手里有什么：每种状态几张，没有的不写。 */
const Held: FC<{ held: HeldTask[] }> = ({ held }) =>
  HELD_STATUSES.map((status) => {
    const count = held.filter((t) => t.status === status).length
    return count === 0 ? null : <StatusBadge key={status} status={status} detail={`${count} 张`} />
  })

const LastSeen: FC<{ at: string | null; now: number }> = ({ at, now }) =>
  at === null ? (
    <>还没来过</>
  ) : (
    <>
      最近来过：
      <Time iso={at} now={now} />
    </>
  )

export const RolesPage: FC<{
  /** 读不出来时为 null，不能当成没有角色。 */
  roles: RoleListItem[] | null
  /** 等着处理的接入申请。 */
  pending: PendingItem[]
  projects: ProjectNames
  /** 下方"bot 的存档"一节；没接上时不显示。 */
  bots: BotsSectionModel | null
  now: number
}> = ({ roles, pending, projects, bots, now }) => (
  <SitePage
    current="roles"
    title="bot 和角色"
    actions={
      <ButtonLink variant="primary" href={CONNECT_HREF} data-action="connect">
        <PlusIcon />
        接入 bot
      </ButtonLink>
    }
  >
    <PageBody>
      <PendingRequests items={pending} now={now} />
      {roles === null ? (
        <div data-roles-unreadable="">
          <Alert variant="danger" title="角色列表没有读出来。">
            请刷新再试。还是不行，请在终端运行 raindown doctor 查看原因。
          </Alert>
        </div>
      ) : roles.length === 0 ? (
        <EmptyState kind="empty" title="还没有接入 bot">
          接进来以后，它就能领任务、交结果。
        </EmptyState>
      ) : (
        <ItemRows>
          {roles.map((r) => {
            const todo = roleTodo(r)
            return (
              <ItemRow
                key={r.id}
                data-role-id={r.id}
                href={roleHref(r.id)}
                title={r.name ?? r.id}
                status={r.held.length > 0 ? <Held held={r.held} /> : null}
                problem={
                  r.problems.length > 0 ? (
                    <span data-role-problems="">
                      角色文件有问题，暂时不能用：{r.problems.join('；')}
                    </span>
                  ) : todo.length > 0 ? (
                    <span data-role-todo="">{todo.join('；')}</span>
                  ) : null
                }
                meta={
                  <MetaLine
                    project={r.workspaces.length > 0 ? projects.list(r.workspaces) : null}
                    time={
                      <span data-last-seen={r.last_used_at === null ? 'never' : 'seen'}>
                        <LastSeen at={r.last_used_at} now={now} />
                      </span>
                    }
                  />
                }
              />
            )
          })}
        </ItemRows>
      )}
      {bots ? <BotsSection model={bots} now={now} /> : null}
    </PageBody>
    {/* 手机上没有侧栏，退出放在这一页最下面。 */}
    <LogoutButton className="px-2 pb-6 md:hidden" />
  </SitePage>
)

// ---------- 接入向导 ----------

export interface WizardModel {
  values: RoleFormValues
  projects: ProjectNames
  error: PageError | null
  problems: FieldProblems
}

/** 六步各叫什么，这一步做什么，做完会怎样。 */
const STEPS = [
  {
    name: '基本设置',
    now: '写上名称，选它能进哪些项目、能做哪些事。',
    after: '保存后先预览，还不会连上任何工具。',
  },
  {
    name: '预览',
    now: '看看它接上来以后能看到什么、能用什么。这一步什么都不会改。',
    after: '没问题就去签发凭据；不对就回上一步改。',
  },
  {
    name: '凭据与连法',
    now: '先签发一份凭据，再把下面的配置复制到你的 AI 工具里。',
    after: '工具重新打开后，就能以这个角色连上来。',
  },
  {
    name: '通知方式',
    now: '选有任务时要不要通知它。会自己来查任务的，不用改，直接下一步。',
    after: '接着试一试，看它是不是真的接好了。',
  },
  {
    name: '试一试',
    now: '发一张练习任务，看它能不能领到、看到、交回，不会碰你的真实任务。',
    after: '它做完后，这里会写哪几步通过了。',
  },
  { name: '看结果', now: '看哪几步通过了。', after: '都通过，就可以给它派任务了。' },
] as const
export type WizardStep = 1 | 2 | 3 | 4 | 5 | 6

/** 向导每一屏的开头：第几步、做什么、做完会怎样。手机上只写第几步，宽屏上列出六步。 */
const StepHeader: FC<{ step: WizardStep; title?: string }> = ({ step, title }) => {
  const s = STEPS[step - 1] as (typeof STEPS)[number]
  return (
    <div className="flex flex-col gap-3" data-wizard-step={String(step)}>
      <p className={note}>
        第 {step} 步，共 {STEPS.length} 步
      </p>
      <ol className="hidden flex-wrap gap-x-4 gap-y-1 text-note text-muted-foreground sm:flex">
        {STEPS.map((x, i) => (
          <li
            key={x.name}
            aria-current={i + 1 === step ? 'step' : undefined}
            className={i + 1 === step ? cn('font-medium text-foreground') : undefined}
          >
            {i + 1}. {x.name}
          </li>
        ))}
      </ol>
      <PageHeader
        title={title ?? s.name}
        meta={
          <p className="text-body text-muted-foreground">
            {s.now}
            {s.after}
          </p>
        }
      />
    </div>
  )
}

/** 向导每一屏最下面的去处：上一步在左，下一步在右。 */
const StepNav: FC<{ back?: string; children: ReactNode }> = ({ back, children }) => (
  <nav aria-label="向导" className="flex flex-wrap items-center gap-2 border-t border-border pt-4">
    {back ? <ButtonLink href={back}>上一步</ButtonLink> : null}
    {children}
  </nav>
)

export const WizardPage: FC<{ model: WizardModel }> = ({ model }) => (
  <SitePage
    current="roles"
    title="手动填写"
    tabTitle="手动填写 · 第 1 步"
    crumbs={[sectionCrumb('roles'), { label: '接入 bot', href: CONNECT_HREF }]}
  >
    <PageBody width="form">
      <ErrorBanner error={model.error} />
      <StepHeader step={1} title="手动填写" />
      <form
        method="post"
        action="/ui/roles"
        encType="multipart/form-data"
        className="flex flex-col gap-6"
        data-form="role-create"
      >
        <RoleFields
          values={model.values}
          projects={model.projects}
          problems={model.problems}
          withId
        />
        <SameUserNotice />
        <Button variant="primary" className="w-full sm:w-fit">
          建角色，下一步预览
        </Button>
      </form>
    </PageBody>
  </SitePage>
)

// ---------- 角色详情 ----------

/** 刚完成的操作的结果（成功后 303 回详情页时显示一次）。 */
export type RoleResult =
  | {
      kind: 'edited'
      affected: AffectedTasksView
      /** 这次提交改了叫醒方式（选了"保持不变"以外的一项）。 */
      wakeChanged: boolean
      /** 改了通知地址后马上试的那一次；没试为 null。 */
      tested: Extract<RoleResult, { kind: 'wake_test' }> | null
      /** 换了地址、没有带过去的请求头（只有名字）和正文。 */
      cleared: { headers: string[]; body: boolean } | null
    }
  | {
      kind: 'wake_test'
      method: 'url' | 'command'
      result: string
      duration_ms: number
      /** 一句排查提示（core 的 wakeTestHint，页面上把"中枢"写成 Raindown）。 */
      hint: string
    }
  | {
      kind: 'revoked'
      credential: string
      /** 登录接入的连接：断开了，还是只把已经断开的那条去掉；手动填写的为 null。 */
      login: 'cut' | 'removed' | null
      file: { path: string | null; removed: boolean }
      affected: AffectedTasksView
    }
  | {
      kind: 'disconnected'
      /** 断开了几个连接。 */
      count: number
      /** 没能删掉的凭据文件。 */
      files: string[]
      affected: AffectedTasksView
    }

export interface PreviewModel {
  tools: { name: string; description: string }[]
  /** 样例任务说明（与角色读任务详情得到的格式相同）；生成失败时为 null。 */
  brief: string | null
  bytes: number | null
  workspaces: string[]
  can: string[]
  claim_minutes: number
}

export interface ConfigModel {
  /** 连法：本机连接，或经网络入口。 */
  connect: AgentConnect
  /** 网络入口地址（`http://127.0.0.1:<端口>/v1/mcp`）；端口未知时为 null。 */
  url: string | null
  tool: NetworkAgentTool
  /** 输入框里回填的服务名（遮蔽后）。 */
  service: string
  /** 切换工具时带上的服务名：只带合法且不是缺省的。 */
  link_service: string | null
  /** 地址里选过连法、工具、凭据或服务名：是来看配置的，角色页上把配置展开。 */
  opened: boolean
  /** 用哪份凭据的文件生成配置；没有有效凭据、或地址里那份已失效时为 null。 */
  credential: string | null
  /** 切换工具的链接带的凭据编号（地址里给了就原样带上）。 */
  link_credential: string | null
  /** 地址里明确带了凭据（刚签发完点"下一步"回来，或在配置区选过）。 */
  asked: boolean
  /** 能选的有效凭据。 */
  credentials: string[]
  result: AgentConfig | null
  error: string | null
}

export interface TrialModel {
  latest: ShowRoleTrialData | null
  /** 跑过，但这次没读出来。 */
  unreadable: boolean
  /** 最近一轮的试单提示词（还没结束、还能接着做时给出，可复制给工具）。 */
  prompt: string | null
  /** 这一轮还没结束但已经接不下去时的原因与恢复办法。 */
  stopped: string | null
}

/** 撤销已在本次运行中生效、但没保存进登记表时，这一份的重试入口。 */
export interface RevokeRetry {
  credential: string
  /** 没能删掉的凭据文件；删掉了为 null。 */
  file: string | null
  /** 它已没有有效凭据时手里要你安排的任务（还有有效凭据时为空）。 */
  affected: AffectedTasksView
}

/** 登录接入的一个连接；名字是它自称的，已清洗、遮蔽过。 */
export interface LoginRow {
  credential_id: string
  client: string
  /** 它自己的接入页：看试一试的结果、重跑。 */
  href: string
  connected_at: string
  last_used_at: string | null
  /** 断开的原因；还能用为 null。 */
  ended: keyof typeof ENDED_TEXT | null
  /** 它最近一轮试一试；没有或没读出来为 null。 */
  trial: 'passed' | 'not_passed' | 'running' | null
}

export interface HeaderTrial {
  credential_id: string
  state: 'none' | 'running' | 'not_passed'
  /** 给这一份补开、重跑的表单随机值。 */
  once: string
}

export interface RoleDetailModel {
  id: string
  name: string | null
  kind: PrincipalKind | null
  /** 角色文件有问题时逐条列出；没问题为空。 */
  problems: string[]
  values: RoleFormValues
  /** 已经签发过凭据或用凭据做过任务：类别不能再改。 */
  kindLocked: boolean
  /** 地址里带了 `step`：只出向导的那一步；没带是整张角色页。 */
  step: WizardStep | null
  last_used_at: string | null
  /** 是哪几个项目的总入口、开没开建任务；角色文件读不出来时为 null。 */
  entryOf: { projects: string[]; can: boolean } | null
  /** 手里没结束的任务，按状态排好。 */
  held: HeldTask[]
  projects: ProjectNames
  /** 别的角色填过的模型；工作流没接上时为 null。 */
  models: string[] | null
  error: PageError | null
  editProblems: FieldProblems
  credentials: RoleCredentialView[]
  /** 登录接入的连接；没有登录接入时为 null。 */
  connect: { logins: LoginRow[] } | null
  /** 签发表单的一次性随机值。 */
  once: string
  /** 试单表单的一次性随机值。 */
  trialOnce: string
  /** 填请求头接入、还没做通试一试的凭据，各看各的结果。 */
  headerTrials: HeaderTrial[]
  /** 签发失败后回填的备注。 */
  issueNote: string
  revokeRetry: RevokeRetry | null
  preview: PreviewModel | null
  config: ConfigModel
  /** 叫醒方式；角色文件有问题时为 null（不显示这一步）。 */
  wake: WakeModel | null
  trial: TrialModel
  result: RoleResult | null
  /** 自动化区（D9、D18）：只读显示；不是自动化类别的角色为 null。 */
  automation: AutomationModel | null
  /** 经验（add-reviewed-knowledge D11）：按项目列出此刻会带进任务说明的条目。 */
  experience: {
    workspace: string
    /** `platform`：在哪个平台上签收的，只给本人看，不进任务说明；在 Raindown 里签的没有。 */
    items: (ExperienceItem & { platform?: { name: string; at: string } })[]
    omitted: number
  }[]
  now: number
}

/** 角色页的自动化区：每条规则三句话、每天上限、今天开了几张、配置问题在哪一项。 */
export interface AutomationModel {
  rules: {
    id: string
    /** 升级前写的“到点就开”：不再执行，要改写成做法页。 */
    retired: boolean
    when_text: string
    if_text: string
    then_text: string
    per_day: number
    /** 今天（Raindown 所在地的日期）自动开了几张。 */
    today: number
    /** 今天有没开成的：到了上限，或者当时配置有问题（写明原因）。 */
    today_notes: string[]
    /** 此刻的配置问题：哪一项、什么问题。 */
    problems: { item: string; message: string }[]
  }[]
  /** 写死的限额说明。 */
  limits: string
}

/** 叫醒方式引用的网址或密钥此刻有问题的一条（只看这个角色的引用，读的是本人视图的 wake_secrets）。 */
export interface WakeSecretState {
  state: 'not_initialized' | 'missing' | 'load_failed'
  field: 'url' | 'authorization' | 'headers'
  path: string
}

/** 改叫醒方式的表单：五种选项，输入框一律不预填；提交失败时只回填这次填写、且不像密钥的内容。 */
export interface WakeFormValues {
  mode: string
  url: string
  auth_kind: string
  auth: string
  command: string
  args: string[]
  /** 每行一个请求头；没有交这几格（或不能回填）时为 null，按已保存的显示。 */
  headers: { name: string; value: string }[] | null
  body: string | null
  pickup_minutes: string
}

/** 现在的叫醒设置给页面看的样子：网址只有主机名（读不出为空串），路径和参数不进页面，存在密钥库里的也一样。 */
export type ShownWake =
  | {
      host: string
      authorization: string | null
      headers: ({ name: string } & ({ value: string } | { place: string }))[]
      /** 正文样板；没写为 null。`body_masked`：里面有内容被遮住了，不能拿来修改。 */
      body: string | null
      body_masked: boolean
      pickup_minutes: number
    }
  | Extract<RoleWakeView, { command: string[] }>

export interface WakeModel {
  /** 现在的叫醒设置（只读展示）；自己来为 null。 */
  current: ShownWake | null
  secrets: WakeSecretState[]
  /** 引用了密钥库、每个位置都有值，且上次读取没出错。 */
  secretsOk: boolean
  /** 最近的叫醒记录（按时间先后，最多 20 条）。 */
  recent: WakeRecentRecord[]
  /** 通知地址有问题时最近一次的结果码；没有问题为 null。 */
  address_problem: string | null
  form: WakeFormValues
  /** 表单旁的问题（服务按字段报的，已换成表单上的叫法）。 */
  problems: string[]
}

/** 有没有能用的凭据：没有就领不了任务，也跑不了试单。 */
const hasCredential = (model: RoleDetailModel): boolean => {
  const ended = new Set(
    model.connect?.logins.filter((l) => l.ended !== null).map((l) => l.credential_id),
  )
  return model.credentials.some((c) => c.revoked_at === null && !ended.has(c.id))
}

/** 手动签发的凭据：登录接入的另列在"连接"里。 */
const manualCredentials = (model: RoleDetailModel): RoleCredentialView[] => {
  const logins = new Set(model.connect?.logins.map((l) => l.credential_id))
  return model.credentials.filter((c) => !logins.has(c.id))
}

const HEADER_TRIAL_TEXT = {
  none: '还没有试一试',
  running: '试一试还没做完',
  not_passed: '试一试没有做通',
} as const

const HeaderTrialRow: FC<{ model: RoleDetailModel; trial: HeaderTrial | undefined }> = ({
  model,
  trial,
}) =>
  trial ? (
    <div className="flex flex-col items-start gap-2" data-header-trial={trial.state}>
      <p className={note}>
        {HEADER_TRIAL_TEXT[trial.state]}。做通之前，它自己来领任务时只领得到试一试。
      </p>
      {model.problems.length > 0 ? null : (
        <TrialStart
          role={model.id}
          once={trial.once}
          step={model.step}
          again={trial.state !== 'none'}
          open={openTrial(model)}
        />
      )}
    </div>
  ) : null

const CredentialList: FC<{ model: RoleDetailModel }> = ({ model }) => (
  <ItemRows>
    {manualCredentials(model).map((c) => (
      <ItemRow
        key={c.id}
        data-credential-id={c.id}
        data-state={c.revoked_at === null ? 'active' : 'revoked'}
        title={c.note || (c.delegate ? '代你交结果的凭据' : '角色凭据')}
        status={
          <StatusBadge
            status={
              c.revoked_at !== null ? 'revoked' : model.problems.length > 0 ? 'unusable' : 'valid'
            }
            detail={c.revoked_at === null ? null : <Time iso={c.revoked_at} now={model.now} />}
          />
        }
      >
        <p className={note}>
          最近使用：
          {c.last_used_at ? <Time iso={c.last_used_at} now={model.now} /> : '还没用过'} · 签发于{' '}
          <Time iso={c.issued_at} now={model.now} />
        </p>
        <HeaderTrialRow
          model={model}
          trial={model.headerTrials.find((t) => t.credential_id === c.id)}
        />
        <Disclosure summary="详情">
          <KeyValue
            items={[
              { label: '编号', value: <code>{c.id}</code> },
              { label: '种类', value: c.delegate ? '代你交结果的凭据' : '角色凭据' },
              { label: '凭据文件', value: c.file ? <code>{c.file}</code> : null },
            ]}
          />
        </Disclosure>
        {/* 放在内容下面、占满一行：没有脚本时确认的说明和表单就地展开，要有地方。 */}
        {c.revoked_at === null ? (
          <div className="pt-3" data-form="revoke">
            <AlertDialog
              trigger="撤销这份凭据"
              triggerSize="sm"
              title="撤销这份凭据？"
              description="撤销后不能恢复，用这份凭据的工具马上就用不了了。想再接上，要重新签发并重新配置。"
              action={actionHref(
                model.id,
                `/credentials/${encodeURIComponent(c.id)}/revoke`,
                model.step,
              )}
              confirm="确认撤销这份凭据"
            />
          </div>
        ) : null}
      </ItemRow>
    ))}
  </ItemRows>
)

/** 试一试的四步：接入页和角色页同一套叫法。 */
export const STEP_TEXT: Record<keyof ShowRoleTrialData['steps'], string> = {
  claimed: '领到任务',
  read_allowed: '看到任务内容',
  read_denied: '没开放的看不到',
  submitted: '交回结果',
}

const CAPABILITY_LABEL: Record<TrialCapability, string> = {
  claim: '领取任务',
  read: '查看任务',
  denied_hidden: '看不到没开放给它的任务',
  submit: '交结果',
  task_list: '列出任务',
  kb_search: '检索知识',
  kb_get: '读取知识',
  task_create: PRINCIPAL_CAPABILITY_TEXT.task_create,
  other_workspaces: '看不到别的项目',
}
const CAPABILITY_STATE: Record<ShowRoleTrialData['capabilities'][number]['state'], string> = {
  passed: '实测通过',
  not_passed: '没通过',
  not_covered: '这次没试到',
}

/** 这一轮已经有结论（自动结束，或它报了失败）；没有结论时还没走到的步骤不算"没通过"。 */
export const trialEnded = (trial: ShowRoleTrialData): boolean =>
  trial.finished !== null || trial.status === 'failed'

const minutesText = (ms: number) =>
  ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))} 秒` : `${Math.round(ms / 60_000)} 分钟`

/** 一轮试单的结果：四步、所用凭据、服务用时、只点亮实测通过的能力。 */
export const TrialResult: FC<{
  trial: ShowRoleTrialData
  now: number
  /** 单独打开的试单结果页上、角色还在时的角色页地址；角色页里嵌的结果不给。 */
  roleLink?: string | null
}> = ({ trial, now, roleLink = null }) => {
  const ended = trialEnded(trial)
  return (
    <div
      className="flex flex-col gap-4 rounded-card bg-card p-4 text-body shadow-card"
      data-trial-run={trial.run_id}
    >
      <p className="text-section font-semibold">
        {trial.finished
          ? trial.finished.reason === 'superseded'
            ? '这一轮已结束'
            : trial.passed
              ? '四步全部通过'
              : '交了结果，但没有全部通过'
          : trial.status === 'failed'
            ? '它报了失败'
            : '还没做完'}
      </p>
      <ol className="flex flex-col gap-2">
        {(Object.keys(STEP_TEXT) as (keyof ShowRoleTrialData['steps'])[]).map((k) => {
          const step = trial.steps[k]
          return (
            <li
              key={k}
              data-step={k}
              data-passed={step.passed ? 'true' : 'false'}
              data-waiting={step.passed || ended ? undefined : 'true'}
              className="flex flex-wrap items-center gap-x-3 gap-y-1"
            >
              <StatusBadge
                status={step.passed ? 'passed' : ended ? 'not_passed' : 'pending'}
                detail={step.passed && step.at ? <Time iso={step.at} now={now} /> : null}
              />
              {STEP_TEXT[k]}
            </li>
          )
        })}
      </ol>
      <TrialWake wake={trial.wake} trialAt={trial.created_at} roleLink={roleLink} />
      {ended ? null : (
        <p className={note}>以上是打开页面这一刻的情况，不会自动更新。要看最新的，请刷新。</p>
      )}
      <Disclosure summary="详情">
        <div className="flex flex-col gap-4">
          <KeyValue
            items={[
              { label: '这一轮的主任务', value: <code>{trial.main_task_id}</code> },
              {
                label: '所用凭据',
                value: trial.credential_id ? <code>{trial.credential_id}</code> : null,
              },
              {
                label: '用时',
                value:
                  trial.service_ms === null ? null : (
                    <span data-service-ms={String(trial.service_ms)}>
                      从发出练习任务到交回结果，用了 {minutesText(trial.service_ms)}。
                    </span>
                  ),
              },
            ]}
          />
          <ul className={list}>
            {trial.capabilities.map((c) => (
              <li key={c.name} data-capability={c.name} data-state={c.state}>
                {CAPABILITY_LABEL[c.name]}：
                {c.state === 'not_passed' && !ended ? '等待验证' : CAPABILITY_STATE[c.state]}
              </li>
            ))}
          </ul>
        </div>
      </Disclosure>
    </div>
  )
}

const TRIAL_WAKE_METHOD = { url: '调用地址', command: '运行本机命令' } as const
/** 没有真的对外发出的两种结果：取不到鉴权密钥、补发前核对已无需通知。 */
const NOT_SENT = new Set(['secret_missing', 'skipped'])

/**
 * 试单里的叫醒情况（D16，与命令行 `describeTrialWake` 同一套分支：五步判定、六种显示状态）。
 * 成功时的观察只比较"开始发送叫醒"与"领取"的先后，领取可以早于叫醒的结果返回；它不说明对方已读到通知，
 * 也不证明领取是通知引起的。只有方式、时间和结果码，没有地址、命令和对方的响应。
 */
const TrialWake: FC<{ wake: TrialWakeView; trialAt: string; roleLink: string | null }> = ({
  wake,
  trialAt,
  roleLink,
}) => {
  // 只在单独打开的试单结果页、角色还在时把"角色页"做成链接。
  const rolePage = roleLink ? <TextLink href={`${roleLink}#wake`}>角色页</TextLink> : '角色页'
  const body = (() => {
    switch (wake.state) {
      case 'not_applicable':
        return <p>不适用：这个角色是自己来的，Raindown 不通知它。</p>
      case 'not_woken':
        return (
          <p>
            这次没有通知它：开始试的时候，这个角色还是“自己来”。你现在已经改成收通知（
            {TRIAL_WAKE_METHOD[wake.method]}），再试一次就会通知它。
          </p>
        )
      case 'no_record':
        return (
          <p>
            没有这次的通知记录（之后又通知过很多次、改过通知方式，或者 Raindown
            重启过）。想看通知能不能用，请在{rolePage}点“试一次通知”，或者重跑一次。
          </p>
        )
      case 'in_progress':
        return (
          <p>
            还在通知它（{TRIAL_WAKE_METHOD[wake.method]}，开始发送于{' '}
            <AbsoluteTime iso={wake.started_at} />
            ）。
          </p>
        )
      case 'failed':
        return (
          <p>
            通知没成功：{wakeResultPhrase(wake.result)}（{TRIAL_WAKE_METHOD[wake.method]}，
            {NOT_SENT.has(wake.result) ? '开始尝试于' : '开始发送于'}{' '}
            <AbsoluteTime iso={wake.started_at} />
            ，用时 {durationText(wake.duration_ms)}）。到{rolePage}点“试一次通知”可以看到排查提示。
          </p>
        )
      case 'succeeded': {
        const returned = Date.parse(wake.started_at) + wake.duration_ms
        // 四个时刻按先后排：试单开始、开始发送叫醒、叫醒的结果返回、它来领取（还没领就没有这一项）。
        const order = [
          { at: Date.parse(trialAt), text: '发出练习任务' },
          { at: Date.parse(wake.started_at), text: '开始发送通知' },
          { at: returned, text: '通知的结果返回' },
          ...(wake.claimed_at ? [{ at: Date.parse(wake.claimed_at), text: '它来领取' }] : []),
        ]
          .map((x, i) => ({ ...x, i }))
          .sort((a, b) => a.at - b.at || a.i - b.i)
        return (
          <>
            <p>
              通知成功（{TRIAL_WAKE_METHOD[wake.method]}，开始发送于{' '}
              <AbsoluteTime iso={wake.started_at} seconds />
              ，用时 {durationText(wake.duration_ms)}）。
            </p>
            <p data-wake-lit={wake.lit ? 'true' : 'false'}>
              {wake.claimed_at === null ? (
                '已发出通知，它还没有来领任务。'
              ) : wake.lit ? (
                <>
                  发出通知后，它于 <AbsoluteTime iso={wake.claimed_at} seconds /> 来领了任务。
                </>
              ) : (
                <>
                  开始发通知时它已经领取（
                  <AbsoluteTime iso={wake.claimed_at} seconds />
                  ），这次没测出通知是否起作用。
                </>
              )}
            </p>
            {wake.claimed_at ? (
              <Disclosure summary="详情">
                <p className={note} data-wake-order>
                  先后：{order.map((x) => x.text).join(' → ')}
                </p>
              </Disclosure>
            ) : null}
          </>
        )
      }
    }
  })()
  return (
    <div className="flex flex-col gap-1" data-trial-wake={wake.state}>
      <p className="font-medium">通知情况</p>
      <div className="text-muted-foreground">{body}</div>
    </div>
  )
}

const configHref = (
  id: string,
  connect: AgentConnect,
  tool: NetworkAgentTool,
  credential: string | null,
  service: string | null,
  step: WizardStep | null,
) =>
  `${roleHref(id)}?${step === null ? '' : `step=${step}&`}${connect === 'network' ? 'connect=network&' : ''}tool=${tool}${credential !== null ? `&credential=${encodeURIComponent(credential)}` : ''}${service ? `&service=${encodeURIComponent(service)}` : ''}#config`

/** 私有网络转发的说明（D5）：网络入口只监听本机，别处的 bot 要连，按它自己架转发。 */
export const PRIVATE_NETWORK_DOC =
  'https://github.com/ustclhx/raindown/blob/main/docs/private-network.md'

const CONNECT_TEXT: Record<AgentConnect, string> = {
  local: '本机连接',
  network: '网络入口',
}

/** 选了网络入口时的使用边界（D16，PRD §11.2）。 */
const NetworkNotice: FC<{ url: string | null }> = ({ url }) => (
  <div data-section="network-notice">
    <Alert
      title={
        <>
          网络入口地址：
          {url ? <code>{url}</code> : '（Raindown 还没启动好，暂时给不出地址）'}
        </>
      }
    >
      <ul className={list}>
        <li>凭据会放在 bot 所在的机器上，那台机器上的程序都能读到它。</li>
        <li>撤销凭据立即生效；但那台机器上已经开始的运行，Raindown 停不下来。</li>
        <li>
          这个入口只能从这台电脑访问。别的机器上的 bot 要连进来，请按
          <TextLink href={PRIVATE_NETWORK_DOC} external>
            私有网络说明
          </TextLink>
          自己搭一条只在私有网络里能访问的连接；不要把它开放到公网。
        </li>
      </ul>
    </Alert>
  </div>
)

const CONNECT_HELP: Record<AgentConnect, string> = {
  local: '工具和 Raindown 装在同一台电脑上，选这个。',
  network: '工具按地址连进来，适合聊天软件里的机器人这类不能自己启动本机程序的工具。',
}

const ConfigSection: FC<{ model: RoleDetailModel }> = ({ model }) => {
  const cfg = model.config
  const tools: readonly NetworkAgentTool[] =
    cfg.connect === 'network' ? NETWORK_AGENT_TOOLS : AGENT_TOOLS
  const href = (connect: AgentConnect, tool: NetworkAgentTool) =>
    configHref(model.id, connect, tool, cfg.link_credential, cfg.link_service, model.step)
  const body = (
    <div className="flex flex-col gap-6">
      <div className="flex min-w-0 flex-col gap-1.5">
        <p className="font-medium">怎么连进来</p>
        <Segmented
          label="选连法"
          items={(['local', 'network'] as const).map((k) => ({
            href: href(k, k === 'local' && cfg.tool === 'generic' ? 'claude' : cfg.tool),
            label: CONNECT_TEXT[k],
            current: k === cfg.connect,
          }))}
        />
        <p className={note}>{CONNECT_HELP[cfg.connect]}</p>
      </div>
      {cfg.connect === 'network' ? <NetworkNotice url={cfg.url} /> : null}
      <div className="flex min-w-0 flex-col gap-1.5">
        <p className="font-medium">接哪个工具</p>
        <Segmented
          label="选工具"
          items={tools.map((t) => ({
            href: href(cfg.connect, t),
            label: TOOL_TEXT[t],
            current: t === cfg.tool,
          }))}
        />
      </div>
      <form
        method="get"
        action={roleHref(model.id)}
        className="flex flex-col items-start gap-4"
        data-form="config"
      >
        {model.step === null ? null : (
          <input type="hidden" name="step" value={String(model.step)} />
        )}
        {cfg.connect === 'network' ? <input type="hidden" name="connect" value="network" /> : null}
        <input type="hidden" name="tool" value={cfg.tool} />
        <Field id="cfg-credential" label="用哪份凭据" required>
          <Select
            name="credential"
            defaultValue={cfg.credential ?? ''}
            {...(cfg.credential === null ? { placeholder: '请选一份凭据' } : {})}
            options={cfg.credentials.map((c) => ({
              value: c,
              label: credentialLabel(model.credentials, c),
            }))}
          />
        </Field>
        {cfg.tool === 'generic' ? (
          // 通用说明不用服务名：不显示输入框，值照常带着，切回别的工具不丢。
          <input type="hidden" name="service" value={cfg.service} />
        ) : (
          <Field
            id="cfg-service"
            label="服务名"
            help="Raindown 在这个工具里叫什么。同一个工具里接多个角色时换一个，免得重名。"
          >
            <Input name="service" defaultValue={cfg.service} maxLength={16} mono />
          </Field>
        )}
        <Button size="sm">更新下面的配置</Button>
      </form>
      {cfg.error ? (
        <div data-config-error="">
          <Alert variant="danger" title={cfg.error} />
        </div>
      ) : null}
      {cfg.result ? (
        <div
          className="flex flex-col gap-6 border-t border-border pt-4"
          data-config-tool={cfg.result.tool}
        >
          <div className="flex flex-col gap-6" data-config-blocks="">
            {cfg.result.blocks.map((b) => (
              <CopyBlock key={b.title} title={<WebText text={b.title} />} copy="复制这一段">
                {b.text}
              </CopyBlock>
            ))}
          </div>
          <ul className={cn(list, 'text-muted-foreground')} data-config-notes="">
            {cfg.result.notes.map((n) => (
              <li key={n}>
                <WebText text={n} />
              </li>
            ))}
          </ul>
          {(cfg.result.steps ?? []).map((st) => (
            <div key={st.title} className="flex flex-col gap-2" data-config-steps="">
              <h4 className="font-medium">
                <WebText text={st.title} />
              </h4>
              {st.intro ? (
                <p>
                  <WebText text={st.intro} />
                </p>
              ) : null}
              <ol className="flex list-decimal flex-col gap-1 pl-6 wrap-anywhere">
                {st.steps.map((x) => (
                  <li key={x}>
                    <WebText text={x} />
                  </li>
                ))}
              </ol>
              {cfg.tool === 'generic' ? (
                <p className={note}>别的工具或 bot，照下面的通用说明接。</p>
              ) : null}
            </div>
          ))}
          <p className={note}>请自己复制到工具里。</p>
        </div>
      ) : null}
    </div>
  )
  return (
    <Section
      level={3}
      title="复制工具的配置"
      id="config"
      data-section="config"
      data-connect={cfg.connect}
      data-tool={cfg.tool}
    >
      {cfg.credentials.length === 0 ? (
        <p className={note}>先在上面签发一份凭据，这里才能生成配置。</p>
      ) : (
        <Card>
          <CardContent>
            {/* 角色页上平时用不着，收着；刚选过连法、工具或凭据时展开。向导里就是来复制它的，直接摆出来。 */}
            {model.step === null ? (
              <Disclosure summary="看配置，复制到工具里" open={cfg.opened}>
                {body}
              </Disclosure>
            ) : (
              body
            )}
          </CardContent>
        </Card>
      )}
    </Section>
  )
}

/** 下拉里的一份凭据：有备注的先写备注，再写编号。 */
const credentialLabel = (all: RoleCredentialView[], id: string): string => {
  const text = all.find((c) => c.id === id)?.note
  return text ? `${text}（${id}）` : id
}

// ---------- 叫醒方式（add-bot-access D7、D12） ----------

const WAKE_METHOD_TEXT = { url: '调用地址', command: '运行本机命令' } as const

/** 用时：不到 1 秒写毫秒，否则写到 0.1 秒。 */
export const durationText = (ms: number) =>
  ms < 1000 ? `${ms} 毫秒` : `${(ms / 1000).toFixed(1)} 秒`

/** 等待时长的说法：手上满着的时间不算（add-bot-connect D16）。 */
const pickupText = (minutes: number) =>
  `有活后 ${minutes} 分钟没来领，就转给你安排；手上满着的时间不算。`

/** 现在的叫醒设置（只读）。命令、存放位置只在这个本人看的页面上出现，密钥值和网址的全文从不出现。 */
const WakeCurrent: FC<{ wake: ShownWake | null }> = ({ wake }) =>
  wake === null ? (
    <p data-wake-current="self">
      现在是<strong>自己来</strong>：有活时 Raindown 不通知它，由它自己来查、来领。
    </p>
  ) : !('command' in wake) ? (
    <div data-wake-current="url">
      <KeyValue
        items={[
          { label: '方式', value: '收通知：有活时 Raindown 调用这个地址' },
          {
            label: '地址',
            value: wake.host === '' ? '已设置' : `已设置（${wake.host}）`,
          },
          {
            label: '密钥',
            value: wake.authorization ? (
              <>
                带密钥（取 <code>{wake.authorization}</code> 里存的值）
              </>
            ) : (
              '不带密钥'
            ),
          },
          {
            label: '请求头',
            value:
              wake.headers.length === 0 ? null : (
                <ul className="flex flex-col gap-1 wrap-anywhere" data-wake-headers="">
                  {wake.headers.map((h) => (
                    <li key={h.name}>
                      <code>{h.name}</code>：
                      {'place' in h ? (
                        <>
                          取 <code>{h.place}</code> 里存的值
                        </>
                      ) : (
                        <code>{h.value}</code>
                      )}
                    </li>
                  ))}
                </ul>
              ),
          },
          {
            label: '正文',
            value:
              wake.body === null ? null : (
                <pre className="overflow-x-auto text-note" data-wake-body="">
                  {wake.body}
                </pre>
              ),
          },
          { label: '没人来领', value: pickupText(wake.pickup_minutes) },
        ]}
      />
    </div>
  ) : (
    <div data-wake-current="command">
      <KeyValue
        items={[
          {
            label: '方式',
            value: '收通知：有活时 Raindown 在这台电脑上以你的身份运行这条命令',
          },
          { label: '程序', value: <code>{wake.command[0]}</code> },
          {
            label: '参数',
            value:
              wake.command.length > 1 ? (
                <ol className="flex list-decimal flex-col gap-1 pl-6 wrap-anywhere">
                  {wake.command.slice(1).map((a, i) => (
                    <li key={i}>
                      <code>{a}</code>
                    </li>
                  ))}
                </ol>
              ) : null,
          },
          { label: '没人来领', value: pickupText(wake.pickup_minutes) },
        ]}
      />
    </div>
  )

const WAKE_SECRET_PLACE = {
  url: '网址存放的位置',
  authorization: '密钥位置',
  headers: '请求头的密钥位置',
} as const

/** 密钥此刻取不到时的提示（只说存放位置，不说值）。 */
const WakeSecretWarning: FC<{ secret: WakeSecretState }> = ({ secret }) => {
  const place = (
    <>
      {WAKE_SECRET_PLACE[secret.field]} <code>secret://{secret.path}</code>
    </>
  )
  return (
    <div data-wake-secret={secret.state} data-wake-secret-field={secret.field}>
      {secret.state === 'load_failed' ? (
        <Alert variant="danger" title="密钥库上次没能读出来。">
          {place} 现在用的是上一次成功读出的值；请在终端运行 <code>raindown doctor</code> 查看原因。
        </Alert>
      ) : (
        <Alert
          variant="danger"
          title={
            <>
              {place} 现在取不到值
              {secret.state === 'not_initialized' ? '（密钥库还没有建立）' : ''}
            </>
          }
        >
          有活时 Raindown 不会发出通知，它收不到。请在终端运行{' '}
          <code>raindown secrets set {secret.path}</code> 存好。
        </Alert>
      )}
    </div>
  )
}

/** 最近记录里的结果：结果码本身只放在属性上，可见文字用一句人话。 */
const resultText = (r: string | null) =>
  r === null
    ? '还在进行'
    : r === 'ok'
      ? '成功'
      : NOT_SENT.has(r)
        ? wakeResultPhrase(r)
        : `没成功：${wakeResultPhrase(r)}`

/** 最近的叫醒（最新的在上面）。只有方式、结果码、用时和触发它的任务，没有对方的响应。 */
const WakeRecent: FC<{ recent: WakeRecentRecord[]; now: number }> = ({ recent, now }) =>
  recent.length === 0 ? (
    <p className={note}>还没有通知记录。</p>
  ) : (
    <Disclosure summary={`最近的通知 · ${recent.length} 次`}>
      <ul className="flex flex-col gap-2 text-note">
        {[...recent].reverse().map((r) => (
          <li
            key={r.started_at}
            data-wake-record=""
            data-trigger={r.trigger}
            data-result={r.result ?? 'running'}
            className="wrap-anywhere"
          >
            <Time iso={r.started_at} now={now} /> ·{' '}
            {r.trigger === 'test' ? '试一次' : '有活时自动通知'} · {WAKE_METHOD_TEXT[r.method]} ·{' '}
            {resultText(r.result)}
            {r.duration_ms === null ? '' : ` · 用时 ${durationText(r.duration_ms)}`}
            {r.triggers.length === 0 ? null : r.triggers.some(
                (t) => isChatTrigger(t) || isRunTrigger(t),
              ) ? (
              <>
                {' '}
                ·{' '}
                {r.triggers.map((t, i) => (
                  <Fragment key={t.task_id}>
                    {i > 0 ? '、' : ''}
                    {isChatTrigger(t) ? (
                      '对话里的话'
                    ) : isRunTrigger(t) ? (
                      t.event === 'flow.missed' ? (
                        '一次没开成的工作流'
                      ) : (
                        <>
                          工作流 <TextLink href={runHref(t.task_id)}>{t.task_id}</TextLink>
                        </>
                      )
                    ) : (
                      <>
                        任务 <TextLink href={taskHref(t.task_id)}>{t.task_id}</TextLink>
                      </>
                    )}
                  </Fragment>
                ))}
                {r.more_triggers > 0 ? ` 等另外 ${r.more_triggers} 件` : ''}
              </>
            ) : (
              <>
                {' '}
                · 任务{' '}
                {r.triggers.map((t, i) => (
                  <Fragment key={t.task_id}>
                    {i > 0 ? '、' : ''}
                    <TextLink href={taskHref(t.task_id)}>{t.task_id}</TextLink>
                  </Fragment>
                ))}
                {r.more_triggers > 0 ? ` 等另外 ${r.more_triggers} 张` : ''}
              </>
            )}
          </li>
        ))}
      </ul>
      <p className={cn(note, 'pt-2')}>只保留最近 20 次，Raindown 重启后清空。</p>
    </Disclosure>
  )

/** 试一次叫醒的结果（操作当时的结果，刷新不会再试）。不能只凭"请求成功"写成对方已收到。 */
const WakeTestResultNotice: FC<{ r: Extract<RoleResult, { kind: 'wake_test' }> }> = ({ r }) => {
  const method = WAKE_METHOD_TEXT[r.method]
  if (r.result === 'ok') {
    const what = r.method === 'url' ? '对方的地址有正常回应' : '命令正常结束'
    return (
      <Told data-wake-test="ok" data-result="ok">
        <Alert
          variant="done"
          title={`试了一次通知（${method}）：成功，${what}，用时 ${durationText(r.duration_ms)}。`}
        >
          这只说明{what}，不说明 bot 已经读到通知、会来领任务。要确认它真的会来，再跑一次“试一试”。
        </Alert>
      </Told>
    )
  }
  return (
    <div data-wake-test={r.result} data-result={r.result}>
      <Alert
        variant="danger"
        title={
          NOT_SENT.has(r.result)
            ? `试了一次通知（${method}）：没有发出${r.result === 'skipped' ? '，已无需通知' : ''}。`
            : `试了一次通知（${method}）：没成功，${wakeResultPhrase(r.result)}，用时 ${durationText(r.duration_ms)}。`
        }
      >
        {r.hint}。
      </Alert>
    </div>
  )
}

const WAKE_MODES = [
  ['keep', '保持不变'],
  ['self', '自己来：不通知它，由它自己来查、来领'],
  ['url', '收通知：调用一个地址'],
  ['command', '收通知：在这台电脑上运行一条命令'],
  ['minutes', '只改等待时长'],
] as const

/** 参数默认显示前几格，其余收进"更多参数"。 */
const WAKE_ARGS_SHOWN = 4

/** 选了哪种方式，就显示那种方式要填的。 */
const WAKE_MARK: Partial<Record<(typeof WAKE_MODES)[number][0], Mark[]>> = {
  url: ['wake', 'wake-url'],
  command: ['wake', 'wake-command'],
  minutes: ['wake'],
}

/** 向导里保存的按钮在这一屏最下面，靠这个编号交这张表单。 */
const WAKE_FORM = 'wake-form'

/** 请求头默认显示前几行，其余收起。 */
const WAKE_HEADERS_SHOWN = 2

/** 改叫醒方式的表单：只交叫醒方式这几项，角色的其他设置不动。 */
const WakeForm: FC<{
  action: string
  form: WakeFormValues
  problems: string[]
  now: ShownWake | null
  step: WizardStep | null
}> = ({ action, form, problems, now, step }) => {
  const selfNow = now === null
  const nowUrl = now !== null && !('command' in now) ? now : null
  const urlNow = nowUrl !== null
  const headers = Array.from({ length: WAKE_HEADERS_MAX }, (_, i) => {
    const kept = form.headers?.[i] ?? { name: nowUrl?.headers[i]?.name ?? '', value: '' }
    return { ...kept, stored: nowUrl?.headers.some((h) => h.name === kept.name) ?? false }
  })
  const headerRow = (h: (typeof headers)[number], i: number) => (
    <div key={i} className="grid gap-2 sm:grid-cols-2" data-wake-header="">
      <Input
        name="wake_header_name"
        defaultValue={h.name}
        aria-label={`第 ${i + 1} 个请求头的名字`}
        placeholder="名字"
        autoComplete="off"
        mono
      />
      <Input
        name="wake_header_value"
        defaultValue={h.value}
        aria-label={`第 ${i + 1} 个请求头的值`}
        placeholder={h.stored ? '留空表示不变' : '值'}
        autoComplete="off"
        mono
      />
    </div>
  )
  const body =
    form.body ?? (nowUrl ? (nowUrl.body_masked ? '' : (nowUrl.body ?? '')) : WAKE_BODY_DEFAULT)
  const args = Array.from({ length: LOCAL_COMMAND_ARGS_MAX }, (_, i) => form.args[i] ?? '')
  const argInput = (a: string, i: number) => (
    <Input
      key={i}
      name="wake_arg"
      defaultValue={a}
      aria-label={`第 ${i + 1} 个参数`}
      placeholder={`第 ${i + 1} 个参数`}
      mono
    />
  )
  // 现在是自己来时没有原来的目标，不给"只改等待时长"（直接提交照常被服务拒绝）。
  const modes = WAKE_MODES.filter(([value]) => !(selfNow && value === 'minutes'))
  return (
    <form
      method="post"
      action={action}
      encType="multipart/form-data"
      className="flex flex-col items-start gap-6"
      id={WAKE_FORM}
      data-form="wake"
    >
      {problems.length > 0 ? (
        <div data-wake-problems="" className="w-full">
          <Alert variant="danger" title="通知方式还没有保存">
            <ul className={list}>
              {problems.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          </Alert>
        </div>
      ) : null}
      <div data-field="wake_mode">
        <RadioGroup
          name="wake_mode"
          legend="改成"
          defaultValue={form.mode}
          options={modes.map(([value, text]) => ({
            value,
            label: text,
            id: `w-mode-${value}`,
            mark: WAKE_MARK[value],
          }))}
        />
      </div>
      <div className="flex w-full flex-col gap-4 without-wake-url:hidden" data-wake-fields="url">
        <Field id="w-url" label="地址" help="保存后只显示主机名，不再显示整条地址。">
          <Input
            name="wake_url"
            defaultValue={form.url}
            placeholder={urlNow ? '留空表示不变' : 'https://'}
            mono
          />
        </Field>
        <div data-field="wake_auth">
          <RadioGroup
            name="wake_auth_kind"
            legend={urlNow ? '密钥（地址留空时，不选就不变）' : '密钥'}
            defaultValue={form.auth_kind || (urlNow ? '' : 'none')}
            options={[
              { value: 'none', label: '不带密钥', id: 'w-auth-none' },
              { value: 'secret', label: '带密钥', id: 'w-auth-secret', mark: 'secret' },
            ]}
          />
        </div>
        <div className="without-secret:hidden" data-wake-secret-field="">
          <Field
            id="w-auth"
            label="密钥"
            help="只填密钥本身，发出时会自动加上“Bearer ”。对方要别的写法，就改填下面的请求头。保存后不再显示。"
          >
            <Input name="wake_auth" defaultValue={form.auth} autoComplete="off" mono />
          </Field>
        </div>
        <Disclosure
          summary="请求头和正文"
          open={(nowUrl?.headers.length ?? 0) > 0 || (nowUrl?.body ?? null) !== null}
        >
          <div className="flex flex-col gap-4">
            <Choices
              field="wake_headers"
              legend={`请求头（可不填，最多 ${WAKE_HEADERS_MAX} 个）`}
              error={undefined}
            >
              <div className="flex flex-col gap-2">
                {headers.slice(0, WAKE_HEADERS_SHOWN).map((h, i) => headerRow(h, i))}
                <Disclosure
                  summary="更多请求头"
                  open={headers.slice(WAKE_HEADERS_SHOWN).some((h) => h.name !== '')}
                >
                  <div className="flex flex-col gap-2">
                    {headers
                      .slice(WAKE_HEADERS_SHOWN)
                      .map((h, i) => headerRow(h, i + WAKE_HEADERS_SHOWN))}
                  </div>
                </Disclosure>
              </div>
              <p className={note}>
                值会存进密钥库，保存后不再显示。
                {urlNow ? '名字和值都清空就是去掉。换了地址，原来的值不会带过去，要重新填。' : ''}
              </p>
            </Choices>
            <Field
              id="w-body"
              label="正文"
              help={
                nowUrl?.body_masked
                  ? '原来的正文里有像密钥的内容，没有显示。不换地址时留空表示不变；换了地址或者要改，就整段重填。'
                  : '按对方要求的格式写。{{role}} 会换成它的标识，{{text}} 会换成给它看的那句话。留空就发默认内容。'
              }
            >
              <Textarea name="wake_body" defaultValue={body} rows={4} />
            </Field>
          </div>
        </Disclosure>
      </div>
      <div
        className="flex w-full flex-col gap-4 without-wake-command:hidden"
        data-wake-fields="command"
      >
        <Alert title="这条命令会以你的账号在这台电脑上运行">请只填你信任的程序。</Alert>
        <Field id="w-command" label="程序（以 / 开头的完整路径）">
          <Input
            name="wake_command"
            defaultValue={form.command}
            placeholder="/usr/local/bin/notify-bot"
            mono
          />
        </Field>
        <Choices
          field="wake_arg"
          legend={`参数（可不填，每格一个，最多 ${LOCAL_COMMAND_ARGS_MAX} 个，原样交给程序）`}
          error={undefined}
        >
          <div className="flex flex-col gap-2">
            {args.slice(0, WAKE_ARGS_SHOWN).map((a, i) => argInput(a, i))}
            <Disclosure
              summary={`更多参数（第 ${WAKE_ARGS_SHOWN + 1}–${LOCAL_COMMAND_ARGS_MAX} 个）`}
              open={args.slice(WAKE_ARGS_SHOWN).some((a) => a !== '')}
            >
              <div className="flex flex-col gap-2">
                {args.slice(WAKE_ARGS_SHOWN).map((a, i) => argInput(a, i + WAKE_ARGS_SHOWN))}
              </div>
            </Disclosure>
          </div>
        </Choices>
        <p className={note}>不要把密钥写进程序路径或参数，让程序自己从安全的位置读取。</p>
        {selfNow || urlNow ? null : (
          <p className={note}>输入框不会带出原来的内容，改命令时请把程序和参数都填上。</p>
        )}
      </div>
      <div className="w-full without-wake:hidden" data-wake-fields="minutes">
        <Field
          id="w-minutes"
          label="等多久转给你（分钟）"
          help={`有活后这么久没来领，就转给你安排，手上满着的时间不算（任务仍在待领，它之后来领照样能领）。填 ${PICKUP_MINUTES_MIN} 到 ${PICKUP_MINUTES_MAX} 的整数；选“只改等待时长”时必填，改地址或命令时不填就沿用原来的，原来没有就是 ${PICKUP_MINUTES_DEFAULT} 分钟。新的时长只对之后进入待领的任务生效。`}
        >
          <Input name="pickup_minutes" inputMode="numeric" defaultValue={form.pickup_minutes} />
        </Field>
      </div>
      {step === null ? <Button>保存通知方式</Button> : null}
    </form>
  )
}

/** 换了地址：旧的请求头和正文没有带过去，提醒重填。 */
const ClearedNotice: FC<{ cleared: { headers: string[]; body: boolean } }> = ({ cleared }) => (
  <div data-wake-cleared="">
    <Alert
      variant="waiting"
      title={`换了地址，原来的${[
        ...(cleared.headers.length > 0 ? [`请求头（${cleared.headers.join('、')}）`] : []),
        ...(cleared.body ? ['正文'] : []),
      ].join('和')}没有带过去。`}
    >
      新地址也要用的话，请打开“修改通知方式”里的“请求头和正文”重新填。
    </Alert>
  </div>
)

const WakeSection: FC<{ model: RoleDetailModel; wake: WakeModel }> = ({ model, wake }) => {
  const tested = model.result?.kind === 'wake_test' ? model.result : null
  const edited = model.result?.kind === 'edited' && model.result.wakeChanged ? model.result : null
  return (
    <Section
      level={3}
      title={model.step === null ? '通知方式' : '现在的设置'}
      id="wake"
      data-section="wake"
    >
      {edited ? (
        <Told data-wake-saved="">
          <Alert variant="done" title="通知方式已保存。">
            之后发通知时使用新设置，已在等待的任务不重新计时。
          </Alert>
        </Told>
      ) : null}
      {edited?.cleared ? <ClearedNotice cleared={edited.cleared} /> : null}
      {edited?.tested ? <WakeTestResultNotice r={edited.tested} /> : null}
      {tested ? <WakeTestResultNotice r={tested} /> : null}
      <Card>
        <CardContent className="flex flex-col gap-4">
          {wake.address_problem === null ? null : (
            <div data-address-problem="">
              <Alert variant="danger" title={`${wake.address_problem}。`}>
                有任务时它可能收不到通知。改好地址或密钥，再点“试一次通知”。
              </Alert>
            </div>
          )}
          <WakeCurrent wake={wake.current} />
          {wake.secrets.map((s) => (
            <WakeSecretWarning key={s.field} secret={s} />
          ))}
          {wake.secretsOk ? (
            <p className={note} data-wake-secrets-ok="">
              {WAKE_SECRETS_OK_TEXT}。
            </p>
          ) : null}
          {wake.current ? (
            <form
              method="post"
              action={actionHref(model.id, '/wake-test', model.step)}
              encType="multipart/form-data"
              className="flex flex-col items-start gap-1.5"
              data-form="wake-test"
            >
              <Button size="sm">试一次通知</Button>
              <p className={note}>马上发一次测试通知，不会建任务。</p>
            </form>
          ) : null}
          <WakeRecent recent={wake.recent} now={model.now} />
          <Disclosure summary="修改通知方式" open={model.step !== null || wake.problems.length > 0}>
            <div className="flex flex-col gap-4">
              <p className="text-body text-muted-foreground">
                它不在这台电脑上，或者不会自己来查任务，就选“收通知”；会自己来查的，选“自己来”。这些时候会通知它：你在对话里跟它说话，把任务指给它（新建、重试或放回），把任务转给它，回答它的提问，对重要的事点了同意或不同意，退回它的结果单；总入口替你派给它的也一样。指给它的任务从这时开始计时，到时间没人领就转给你。
              </p>
              <WakeForm
                action={actionHref(model.id, '', model.step)}
                form={wake.form}
                problems={wake.problems}
                now={wake.current}
                step={model.step}
              />
            </div>
          </Disclosure>
        </CardContent>
      </Card>
    </Section>
  )
}

/**
 * 向导高亮的一步，按这个顺序取第一个成立的：
 * 没有能用的凭据→3（没有凭据，跑过试单也接不着做，先去签发）；已有结束的试单结果→6（即使地址里指定了配置，也以它为准）；地址里带了凭据参数、即指定了要看哪份配置→3
 * （手选旧编号、无效编号、空串都算，不表示刚签发过）；有还没结束的试单→5；否则→4
 * （选叫醒方式；自己来的角色可以跳过）。
 */
const currentStep = (model: RoleDetailModel): WizardStep => {
  if (!hasCredential(model)) return 3
  const latest = model.trial.latest
  if (latest && trialEnded(latest)) return 6
  if (model.config.asked) return 3
  return latest ? 5 : 4
}

/** 自动化区（D18）：只显示，不在网页上改；改规则用命令行。 */
const AutomationSection: FC<{ id: string; automation: AutomationModel }> = ({ id, automation }) => {
  const command = <code>raindown role edit {id} --automation-file 规则文件</code>
  return (
    <section
      id="automation"
      data-section="automation"
      className="flex min-w-0 flex-col gap-3 wrap-anywhere"
    >
      <h2 className="text-group font-semibold text-foreground">自动化</h2>
      {automation.rules.length === 0 ? (
        <p className={note}>还没有自动化规则。网页上只能查看，要添加请在终端运行 {command}。</p>
      ) : (
        <>
          <ol className="flex flex-col gap-3">
            {automation.rules.map((r) => (
              <li
                key={r.id}
                data-rule={r.id}
                className="flex flex-col gap-3 rounded-card bg-card p-4 text-body shadow-card"
              >
                <h3 className="font-semibold">
                  规则 <code>{r.id}</code>
                </h3>
                {r.retired ? (
                  <div data-rule-retired="">
                    <Alert variant="waiting" title="这条现在不会执行">
                      到点就开的活改写在做法里了：照
                      <TextLink href={sampleHref('daily')}>“每天检查”样例</TextLink>
                      写一页，再到项目页打开“自己开始”。这条旧规则留着也不会执行，想删就在终端改规则文件。
                    </Alert>
                  </div>
                ) : null}
                {r.problems.length > 0 ? (
                  <div data-rule-problems="">
                    <Alert
                      variant="danger"
                      title="这条规则的配置有问题，满足条件也不会建任务。请按下面改好："
                    >
                      <ul className={list}>
                        {r.problems.map((p) => (
                          <li key={`${p.item}：${p.message}`}>
                            {p.item}：{p.message}
                          </li>
                        ))}
                      </ul>
                    </Alert>
                  </div>
                ) : null}
                <KeyValue
                  items={[
                    { label: '什么时候', value: r.when_text },
                    { label: '满足什么', value: r.if_text },
                    { label: '做什么', value: r.then_text },
                    {
                      label: '今天已建',
                      value: (
                        <span data-rule-today={String(r.today)}>
                          {r.today} / {r.per_day} 张
                        </span>
                      ),
                    },
                  ]}
                />
                {r.today_notes.length > 0 ? (
                  <ul className={cn(list, 'text-waiting-text')} data-rule-today-notes="">
                    {r.today_notes.map((n) => (
                      <li key={n}>{n}</li>
                    ))}
                  </ul>
                ) : null}
              </li>
            ))}
          </ol>
          <p className={note} data-rule-limits="">
            {automation.limits}
          </p>
          <p className={note}>网页上只能看，要改请在终端运行 {command}。</p>
        </>
      )}
    </section>
  )
}

/**
 * 角色页"经验"（add-reviewed-knowledge D11）：它在每个项目里领任务时，任务说明会带上的那几条（它自己交、你签收过的）。
 * 带外部内容的条目只写任务和签收时间，目标与结论不在这里显示。
 */
const ExperienceSection: FC<{ model: RoleDetailModel }> = ({ model }) =>
  model.experience.length === 0 ? null : (
    <Group title="经验" data-section="experience">
      <p className="text-body text-muted-foreground">
        它在对应项目领任务时，会自动带上这里列出的过往记录（它自己交、你签收过的最近几张任务）。
      </p>
      {model.experience.map((g) => (
        <div key={g.workspace} data-workspace={g.workspace} className="text-body wrap-anywhere">
          {g.items.length === 0 ? (
            <p className={note}>
              {model.projects.of(g.workspace)}：还没有（它在这个项目还没有你签收过的任务）。
            </p>
          ) : (
            <Disclosure summary={`${model.projects.of(g.workspace)} · ${g.items.length} 条`}>
              <ul className="flex flex-col divide-y divide-border rounded-card bg-card shadow-card">
                {g.items.map((it) => (
                  <li
                    key={it.task}
                    data-experience-task={it.task}
                    className="flex flex-col gap-1 px-4 py-3"
                  >
                    {it.goal === undefined ? (
                      <p className={note} data-experience-external="">
                        这一条含外部内容，目标和结论不在这里显示，点下面的任务编号打开查看。
                      </p>
                    ) : (
                      <>
                        <p>目标：{it.goal}</p>
                        <p className="text-muted-foreground">结论：{it.result}</p>
                      </>
                    )}
                    <p className={note}>
                      <TextLink href={taskHref(it.task)}>
                        <code>{it.task}</code>
                      </TextLink>{' '}
                      · 签收于 <Time iso={it.platform?.at ?? it.decided_at} now={model.now} />
                      {it.platform ? `，在 ${it.platform.name} 上` : ''}
                    </p>
                  </li>
                ))}
              </ul>
            </Disclosure>
          )}
          {g.omitted > 0 ? (
            <p className={cn(note, 'pt-2')}>
              另有 {g.omitted} 条更早的记录因放不下没有列出，领任务时也不会带上。
            </p>
          ) : null}
        </div>
      ))}
    </Group>
  )

/** 角色能做什么：范围，以及接好后工具里会看到的东西（与会话里逐字相同，默认收起）。向导的预览一步也用它。 */
const ScopeSection: FC<{ model: RoleDetailModel; preview: PreviewModel }> = ({
  model,
  preview,
}) => (
  <Card>
    <CardContent className="flex flex-col gap-4">
      <div data-preview-scope="">
        <KeyValue
          items={[
            { label: '项目', value: model.projects.list(preview.workspaces) },
            {
              label: '另外能做什么',
              value:
                preview.can.length > 0
                  ? preview.can
                      .map((c) =>
                        (PRINCIPAL_CAPABILITIES as readonly string[]).includes(c)
                          ? CAPABILITY_TEXT(c as PrincipalCapability)
                          : c,
                      )
                      .join('、')
                  : '没有，只能领取、查看和交结果',
            },
            {
              label: '外部内容',
              value: (
                <span data-reads-external={model.values.reads_external ? 'yes' : 'no'}>
                  {model.values.reads_external ? '能读外部内容' : '不读外部内容'}
                  （建好后不能改，要换请新建角色）
                </span>
              ),
            },
            { label: '领取时长', value: `${preview.claim_minutes} 分钟` },
            { label: '看不到', value: '别的项目的任务和知识，以及工作日志' },
          ]}
        />
      </div>
      <Disclosure summary={`接好后，AI 工具里会看到的 ${preview.tools.length} 个功能`}>
        <ul className="flex flex-col gap-3">
          {preview.tools.map((t) => (
            <li key={t.name} data-tool-name={t.name}>
              <code>{t.name}</code>
              <p className="text-note wrap-anywhere text-muted-foreground" data-tool-description="">
                {t.description}
              </p>
            </li>
          ))}
        </ul>
      </Disclosure>
      {preview.brief !== null ? (
        <Disclosure summary="样例：它读一张任务时拿到的说明">
          <div className="flex flex-col gap-2">
            <p className={note} data-brief-bytes={String(preview.bytes)}>
              样例仅供查看，不会建任务。
            </p>
            <pre
              className="overflow-x-auto rounded-control bg-muted px-3 py-2 text-note"
              data-sample-brief=""
            >
              {preview.brief}
            </pre>
          </div>
        </Disclosure>
      ) : (
        <p className={note}>样例这次没有生成出来，不影响它领任务。</p>
      )}
    </CardContent>
  </Card>
)

const CredentialsSection: FC<{ model: RoleDetailModel }> = ({ model }) => {
  // 还没有能用的凭据时，签发就是这一步最要紧的事。
  const first = !hasCredential(model)
  return (
    <Section id="credentials" level={3} title="凭据" data-section="credentials">
      <p className="text-body text-muted-foreground">
        工具靠凭据文件证明自己是这个角色。明文只在签发成功后显示一次，配置里只写文件的路径。同一个角色的几份凭据权限一样，领到的任务也共用。
      </p>
      {manualCredentials(model).length === 0 ? (
        <p className={note}>还没有签发过凭据</p>
      ) : (
        <CredentialList model={model} />
      )}
      {model.problems.length === 0 ? (
        <form
          method="post"
          action={actionHref(model.id, '/credentials', model.step)}
          encType="multipart/form-data"
          className="flex flex-col items-start gap-3"
          data-form="issue"
        >
          <input type="hidden" name="_once" value={model.once} />
          <Field id="cred-note" label="备注（可不填）" help="例如给哪个工具用。">
            <Input name="note" maxLength={200} defaultValue={model.issueNote} />
          </Field>
          <Button variant={first && model.step !== null ? 'primary' : 'outline'}>
            签发一份凭据
          </Button>
        </form>
      ) : null}
    </Section>
  )
}

const LOGIN_TRIAL_TEXT = {
  passed: '试一试通过了',
  not_passed: '试一试没有全部通过',
  running: '试一试还没做完',
} as const

/** 登录接入的连接：各看各的试一试，单独断开，或者全部断开。 */
const LoginsSection: FC<{ model: RoleDetailModel; logins: LoginRow[] }> = ({ model, logins }) => {
  const live = logins.filter((l) => l.ended === null)
  return (
    <Section level={3} title="连接" data-section="logins">
      {live.length > 1 ? (
        <div data-old-login="">
          <Alert variant="waiting" title={`现在有 ${live.length} 个连接都能用。`}>
            换到新的 bot 以后，旧的不用了就断开它。
          </Alert>
        </div>
      ) : null}
      {logins.length === 0 ? (
        <p className={note}>现在没有连接。</p>
      ) : (
        <ItemRows>
          {logins.map((l) => (
            <ItemRow
              key={l.credential_id}
              data-login={l.credential_id}
              data-ended={l.ended ?? undefined}
              title={`它自称 ${l.client}`}
              status={l.ended === null ? <StatusBadge status="valid" /> : null}
              problem={l.ended === null ? null : ENDED_TEXT[l.ended]}
            >
              <p className={note}>
                {l.last_used_at ? (
                  <>
                    最近来过：
                    <Time iso={l.last_used_at} now={model.now} />
                  </>
                ) : (
                  '还没来过'
                )}{' '}
                · 接上于 <Time iso={l.connected_at} now={model.now} />
              </p>
              {l.ended === null ? (
                <p className="text-body">
                  <TextLink href={l.href}>
                    {l.trial === null ? '看试一试的结果' : LOGIN_TRIAL_TEXT[l.trial]}
                  </TextLink>
                </p>
              ) : null}
              <div className="pt-3" data-form="revoke">
                <AlertDialog
                  trigger={l.ended === null ? '断开这个连接' : '去掉这一条'}
                  triggerSize="sm"
                  title={l.ended === null ? '断开这个连接？' : '去掉这一条？'}
                  description={
                    l.ended === null
                      ? '断开后这个 bot 马上就领不了任务、交不了结果。任务记录都在。要再用它，得重新接入。'
                      : '它已经断开了，去掉只是不再列在这里。'
                  }
                  action={actionHref(
                    model.id,
                    `/credentials/${encodeURIComponent(l.credential_id)}/revoke`,
                    null,
                  )}
                  confirm={l.ended === null ? '确认断开' : '确认去掉'}
                />
              </div>
            </ItemRow>
          ))}
        </ItemRows>
      )}
      <div className="flex flex-wrap items-start gap-2">
        {hasCredential(model) ? (
          <>
            <CreateForm label="换到别的 bot" role={model.id} />
            <div data-form="disconnect">
              <AlertDialog
                trigger="断开全部"
                title={`断开“${model.name ?? model.id}”的全部连接？`}
                description="断开后它马上就领不了任务、交不了结果，填请求头和手动填写接上的也一起断开。它的设置和任务记录都在，手里没做完的会列出来请你安排。要再用它，得重新接入。"
                action={actionHref(model.id, '/disconnect', null)}
                confirm="确认断开全部"
              />
            </div>
          </>
        ) : null}
      </div>
    </Section>
  )
}

/** 角色页的"接入状态"：登录接入的连接在前；手动填写的那一套，用着的才摊开。 */
const AccessSections: FC<{ model: RoleDetailModel }> = ({ model }) => {
  const manual = (
    <>
      <CredentialsSection model={model} />
      {model.problems.length === 0 ? <ConfigSection model={model} /> : null}
    </>
  )
  if (model.connect === null) return manual
  const used = manualCredentials(model).some((c) => c.revoked_at === null)
  return (
    <>
      <LoginsSection model={model} logins={model.connect.logins} />
      {used ? (
        manual
      ) : (
        <Disclosure summary="手动填写" data-section="manual">
          <div className="flex flex-col gap-6">{manual}</div>
        </Disclosure>
      )}
    </>
  )
}

/** 登录接入的连接各看各的结果；手动填写的、还能用的才在角色页上跑试单。 */
const showTrials = (model: RoleDetailModel): boolean =>
  model.connect === null || manualCredentials(model).some((c) => c.revoked_at === null)

/** 没有能用的凭据时，跑试单的位置换成这一条：先去签发。 */
const NeedCredential: FC<{ id: string }> = ({ id }) => (
  <div data-need-credential="">
    <Alert variant="waiting" title="还没有能用的凭据，它现在领不了练习任务。">
      请先回
      <TextLink href={roleHref(id, 3)}>第 3 步</TextLink>
      签发一份，并把配置复制到工具里。
    </Alert>
  </div>
)

/** 开一轮试单的按钮。给哪一份凭据开记在 `once` 里。`open`：上一轮还没做完，重跑会马上结束它，先确认。 */
export const TrialStart: FC<{
  role: string
  once: string
  step: WizardStep | null
  variant?: 'primary' | 'outline'
  again?: boolean
  open?: 'running' | 'unreadable' | null
}> = ({ role, once, step, variant = 'outline', again = false, open = null }) => {
  const action = actionHref(role, '/trials', step)
  if (open !== null)
    return (
      <div data-form="trial">
        <AlertDialog
          trigger="重跑一次"
          title="重跑一次？"
          description={`${open === 'unreadable' ? '最近一轮没有读出来，可能还没做完。重跑会马上结束它' : '最近一轮还没做完，重跑会马上结束它'}：做到一半的会作废，它在这一轮里问你的问题也会关闭。之后要把新的一段话发给工具。`}
          action={action}
          fields={{ _once: once }}
          confirm="结束这一轮，重新跑"
        />
      </div>
    )
  return (
    <form method="post" action={action} encType="multipart/form-data" data-form="trial">
      <input type="hidden" name="_once" value={once} />
      <Button variant={variant}>{again ? '重跑一次' : '试一试'}</Button>
    </form>
  )
}

const openTrial = ({ trial }: RoleDetailModel) =>
  trial.unreadable ? 'unreadable' : trial.latest && !trialEnded(trial.latest) ? 'running' : null

/** 有没有普通凭据：登录和填请求头接入的各自重跑，不从"试一试"一节开。 */
const hasPlain = (model: RoleDetailModel) =>
  manualCredentials(model).some((c) => c.revoked_at === null && !c.trial_first)

const TrialForm: FC<{ model: RoleDetailModel }> = ({ model }) => {
  if (model.problems.length > 0 || !hasCredential(model)) return null
  if (!hasPlain(model))
    return model.headerTrials.length === 0 ? null : (
      <p className="text-body">
        填请求头接入的，在
        <TextLink href={`${roleHref(model.id)}#credentials`}>它那份凭据</TextLink>
        下面点“试一试”。
      </p>
    )
  return (
    <TrialStart
      role={model.id}
      once={model.trialOnce}
      step={model.step}
      variant={model.step === null ? 'outline' : 'primary'}
      again={model.trial.latest !== null}
      open={openTrial(model)}
    />
  )
}

/** 接不下去的原因，或发给工具的那段话。角色页和试单页共用。 */
const TrialGuide: FC<{ prompt: string | null; stopped: string | null }> = ({ prompt, stopped }) => (
  <>
    {stopped ? (
      <Told data-trial-stopped="">
        <Alert variant="waiting" title={stopped} />
      </Told>
    ) : null}
    {prompt ? (
      <CopyBlock
        title="把下面这段话原样发给工具，等它做完再回来刷新："
        copy="复制这段话"
        data-trial-prompt=""
      >
        {prompt}
      </CopyBlock>
    ) : null}
  </>
)

const TrialsSection: FC<{ model: RoleDetailModel }> = ({ model }) => {
  const latest = model.trial.latest
  return (
    <Section level={3} title="试一试" data-section="trials">
      <p className="text-body text-muted-foreground">
        发一张练习任务，看它能不能领到、看到、交回，不会碰你的真实任务。
      </p>
      {hasCredential(model) || model.problems.length > 0 ? null : <NeedCredential id={model.id} />}
      {latest ? (
        <>
          <TrialGuide prompt={model.trial.prompt} stopped={model.trial.stopped} />
          <TrialResult trial={latest} now={model.now} />
          <p className="text-body">
            <TextLink href={trialHref(model.id, latest.run_id, model.step)}>
              {trialEnded(latest) ? '单独打开这一轮的结果页' : '打开结果页，查看进度'}
            </TextLink>
          </p>
        </>
      ) : (
        <p className={note}>
          {model.trial.unreadable ? '最近一次的结果没有读出来，请刷新再试。' : '还没试过。'}
        </p>
      )}
      <TrialForm model={model} />
    </Section>
  )
}

export const trialHref = (id: string, run: string, step: WizardStep | null) =>
  actionHref(id, `/trials/${encodeURIComponent(run)}`, step)

/** 角色页最多直接列出几张手里的任务，其余收起。 */
const HELD_SHOWN = 8

const HeldSection: FC<{ model: RoleDetailModel }> = ({ model }) => {
  const rows = (tasks: HeldTask[]) => (
    <ItemRows>
      {tasks.map((t) => (
        <ItemRow
          key={t.id}
          href={taskHref(t.id)}
          title={t.goal}
          data-held-task={t.id}
          status={<StatusBadge status={t.status} />}
          meta={
            <MetaLine
              project={model.projects.of(t.workspace)}
              time={
                t.due_at ? (
                  <>
                    截止 <AbsoluteTime iso={t.due_at} />
                  </>
                ) : null
              }
            />
          }
        />
      ))}
    </ItemRows>
  )
  const rest = model.held.slice(HELD_SHOWN)
  return (
    <Group title="现在的任务" data-section="held">
      {model.held.length === 0 ? (
        <p className={note}>手上没有任务。</p>
      ) : (
        rows(model.held.slice(0, HELD_SHOWN))
      )}
      {rest.length > 0 ? (
        <Disclosure summary={`其余 ${rest.length} 张`}>{rows(rest)}</Disclosure>
      ) : null}
    </Group>
  )
}

/** 刚做完的操作的结果、没做成的原因：角色页和向导每一屏的最上面。 */
const Notices: FC<{ model: RoleDetailModel }> = ({ model }) => (
  <>
    {model.error && !model.revokeRetry && (model.wake?.problems.length ?? 0) > 0 ? (
      // 叫醒表单被拒：页顶只说去哪儿看，具体的红字在"叫醒方式"里。
      <div data-error-code={model.error.code}>
        <Alert variant="danger" title="通知方式有一项没填对，还没有保存。">
          请到
          <TextLink href="#wake">“通知方式”</TextLink>
          看红字提示。
        </Alert>
      </div>
    ) : (
      <ErrorBanner error={model.revokeRetry ? null : model.error} />
    )}
    {model.revokeRetry ? (
      <div data-revoke-retry={model.revokeRetry.credential}>
        <Alert
          variant="danger"
          title={
            <>
              凭据 <code>{model.revokeRetry.credential}</code>{' '}
              现在已经不能用了，但撤销还没有保存成功：Raindown
              重启后它可能又能用。请点下面的按钮重试保存。
            </>
          }
        >
          {model.revokeRetry.file ? (
            <p>
              这份凭据文件也没能删掉，请手动删除：<code>{model.revokeRetry.file}</code>
            </p>
          ) : null}
          <form
            method="post"
            action={actionHref(
              model.id,
              `/credentials/${encodeURIComponent(model.revokeRetry.credential)}/revoke`,
              model.step,
            )}
            encType="multipart/form-data"
            className="pt-2"
            data-form="revoke-retry"
          >
            <input type="hidden" name="retry" value="1" />
            <Button variant="danger">重试保存撤销</Button>
          </form>
        </Alert>
      </div>
    ) : null}
    {model.revokeRetry && model.revokeRetry.affected.length > 0 ? (
      <AffectedGroups affected={model.revokeRetry.affected} />
    ) : null}
    {model.result?.kind === 'revoked' ? (
      model.result.file.removed || model.result.file.path === null ? (
        <Told data-revoked={model.result.credential}>
          <Alert
            variant="done"
            title={
              model.result.login === null
                ? `凭据 ${model.result.credential} 已撤销，用它的工具下一次调用就会被拒绝。`
                : model.result.login === 'cut'
                  ? '已断开这个连接，那个 bot 现在不能领任务、交结果了。'
                  : '已去掉这一条。'
            }
          />
        </Told>
      ) : (
        <div data-revoked={model.result.credential}>
          <Alert
            variant="danger"
            title={`凭据 ${model.result.credential} 已失效，用它的工具下一次调用就会被拒绝`}
          >
            撤销时凭据文件没能删掉，请确认它还在的话手动删除：
            <code>{model.result.file.path}</code>
          </Alert>
        </div>
      )
    ) : null}
    {model.result?.kind === 'disconnected' ? (
      <>
        <Told data-disconnected={String(model.result.count)}>
          <Alert
            variant="done"
            title={
              model.result.count > 0
                ? `已断开 ${model.result.count} 个连接，它现在不能领任务、交结果了。`
                : '原本就没有能用的连接，没做完的接入申请已经作废。'
            }
          >
            它的设置和任务记录都在。要再用它，请重新接入。
          </Alert>
        </Told>
        <LeftFiles files={model.result.files} />
      </>
    ) : null}
    {model.result?.kind === 'edited' && model.step === 5 ? (
      <Told data-wake-saved="">
        <Alert variant="done" title="通知方式已保存。">
          想先确认它收得到通知，可以回
          <TextLink href={roleHref(model.id, 4)}>上一步</TextLink>
          点“试一次通知”。
        </Alert>
      </Told>
    ) : model.result?.kind === 'edited' ? (
      <Told data-edited="">
        <Alert variant="done" title="已保存。">
          {PERMISSION_NOTE}
        </Alert>
      </Told>
    ) : null}
    {model.result && model.result.kind !== 'wake_test' && model.step !== 5 ? (
      <AffectedGroups affected={model.result.affected} />
    ) : null}
  </>
)

const EditForm: FC<{ model: RoleDetailModel }> = ({ model }) => (
  <form
    method="post"
    action={actionHref(model.id, '', model.step)}
    encType="multipart/form-data"
    className="flex flex-col gap-6"
    id="role-edit"
    data-form="role-edit"
  >
    <RoleFields
      values={model.values}
      projects={model.projects}
      problems={model.editProblems}
      withId={false}
      kindLocked={model.kindLocked}
      models={model.models}
    />
    <Button variant={model.step === null ? 'outline' : 'primary'} className="w-full sm:w-fit">
      {model.step === null ? '保存角色设置' : '保存，下一步预览'}
    </Button>
  </form>
)

/** 向导第 1–5 步，一屏一步；第 6 步是这一轮试单的结果页（`TrialPage`）。 */
const WizardStepPage: FC<{ model: RoleDetailModel; step: WizardStep }> = ({ model, step }) => {
  const name = model.name ?? model.id
  const at = (n: number) => roleHref(model.id, n as WizardStep)
  const ready = hasCredential(model)
  const latest = model.trial.latest
  const next = (text: string, primary = true) => (
    <ButtonLink variant={primary ? 'primary' : 'outline'} href={at(step + 1)}>
      {text}
    </ButtonLink>
  )
  const body = (() => {
    switch (step) {
      case 1:
        return <EditForm model={model} />
      case 2:
        return (
          <>
            {model.preview ? <ScopeSection model={model} preview={model.preview} /> : null}
            <StepNav back={at(1)}>{next('下一步：签发凭据')}</StepNav>
          </>
        )
      case 3:
        return (
          <>
            <CredentialsSection model={model} />
            {ready ? <ConfigSection model={model} /> : null}
            <StepNav back={at(2)}>
              {next(ready ? '配置好了，下一步' : '先跳过，下一步', ready)}
            </StepNav>
          </>
        )
      case 4:
        return (
          <>
            {model.wake ? <WakeSection model={model} wake={model.wake} /> : null}
            {/* 改过就先保存再到下一步，没改直接到下一步。 */}
            <StepNav back={at(3)}>
              {model.wake ? (
                <Button variant="primary" form={WAKE_FORM}>
                  下一步：试一试
                </Button>
              ) : (
                next('下一步：试一试')
              )}
            </StepNav>
          </>
        )
      default:
        return (
          <>
            {latest || model.trial.unreadable ? (
              <TrialsSection model={model} />
            ) : ready ? (
              <TrialForm model={model} />
            ) : (
              <NeedCredential id={model.id} />
            )}
            <StepNav back={at(4)}>
              <ButtonLink href={roleHref(model.id)}>以后再跑，去角色页</ButtonLink>
            </StepNav>
          </>
        )
    }
  })()
  return (
    <SitePage
      current="roles"
      title={STEPS[step - 1]?.name ?? name}
      tabTitle={`接入 ${name} · 第 ${step} 步`}
      crumbs={[sectionCrumb('roles'), { label: name, href: roleHref(model.id) }]}
    >
      <PageBody width={step === 1 ? 'form' : 'detail'}>
        <Notices model={model} />
        <StepHeader step={step} />
        {body}
      </PageBody>
    </SitePage>
  )
}

/** 还没接好时的一条提示：说清差哪一步，去接着做。 */
const Resume: FC<{ model: RoleDetailModel }> = ({ model }) => {
  const step = currentStep(model)
  const latest = model.trial.latest
  const ready = hasCredential(model)
  if (model.problems.length > 0) return null
  if (model.connect) {
    if (!ready)
      return (
        <div data-resume="connect">
          <Alert
            variant="waiting"
            title="还没连上，它现在领不了任务。"
            action={<CreateForm label="重新接入" role={model.id} />}
          >
            bot 说它不能登录，可以
            <TextLink href={headerHref(model.id)}>填请求头接入</TextLink>；还是不行，再
            <TextLink href={roleHref(model.id, 3)}>手动填写</TextLink>。
          </Alert>
        </div>
      )
    const unfinished = model.connect.logins.find(
      (l) => l.ended === null && l.trial !== null && l.trial !== 'passed',
    )
    if (unfinished)
      return (
        <div data-resume="trial">
          <Alert
            variant="waiting"
            title={
              unfinished.trial === 'running' ? '接上了，试一试还没做完。' : '试一试没有全部通过。'
            }
            action={
              <ButtonLink size="sm" href={unfinished.href}>
                去看看
              </ButtonLink>
            }
          />
        </div>
      )
    if (model.connect.logins.some((l) => l.ended === null)) return null
  }
  if (model.headerTrials.length > 0 && !hasPlain(model))
    return (
      <div data-resume="header">
        <Alert
          variant="waiting"
          title="填请求头接入的，试一试还没做通。"
          action={
            <ButtonLink size="sm" href="#credentials">
              去看看
            </ButtonLink>
          }
        />
      </div>
    )
  // 用过了、也有能用的凭据，就算接好了；没有凭据时不管试单怎样，都先去签发。
  if (ready && (model.last_used_at !== null || step === 6 || model.trial.unreadable)) return null
  const to = step === 5 && latest ? trialHref(model.id, latest.run_id, 5) : roleHref(model.id, step)
  return (
    <div data-resume={String(step)}>
      <Alert
        variant="waiting"
        title={`还没接好：接着做第 ${step} 步“${STEPS[step - 1]?.name}”`}
        action={
          <ButtonLink size="sm" href={to}>
            接着做
          </ButtonLink>
        }
      />
    </div>
  )
}

export const RoleDetailPage: FC<{ model: RoleDetailModel }> = ({ model }) => {
  if (model.step !== null) return <WizardStepPage model={model} step={model.step} />
  const title = model.name ?? model.id
  const automated = model.automation
  const automation = automated ? <AutomationSection id={model.id} automation={automated} /> : null
  return (
    <SitePage
      current="roles"
      title={title}
      tabTitle={`${title} · 角色`}
      crumbs={[sectionCrumb('roles')]}
    >
      <PageBody>
        <div className="flex flex-col gap-8" data-role-id={model.id}>
          <Notices model={model} />
          <PageHeader
            title={title}
            meta={
              <MetaLine
                who={model.kind ? KIND_TEXT[model.kind] : null}
                time={<LastSeen at={model.last_used_at} now={model.now} />}
              />
            }
          />
          {model.problems.length > 0 ? (
            <div data-role-problems="">
              <Alert variant="danger" title="角色文件有问题，这个角色暂时不能用。请按下面改好：">
                <ul className={list}>
                  {model.problems.map((p) => (
                    <li key={p}>{p}</li>
                  ))}
                </ul>
              </Alert>
            </div>
          ) : null}
          <Resume model={model} />
          {model.preview ? (
            <Group title="能做什么" data-section="preview">
              <ScopeSection model={model} preview={model.preview} />
            </Group>
          ) : null}
          <HeldSection model={model} />
          {automated?.rules.length ? automation : null}
          <div
            className="flex min-w-0 flex-col gap-6"
            data-wizard-step={String(currentStep(model))}
          >
            <h2 className="text-group font-semibold text-foreground">接入状态</h2>
            <AccessSections model={model} />
            {model.wake ? <WakeSection model={model} wake={model.wake} /> : null}
            {showTrials(model) ? <TrialsSection model={model} /> : null}
          </div>
          <ExperienceSection model={model} />
          {automated && automated.rules.length === 0 ? automation : null}
          <Group title="设置" data-section="scope">
            <KeyValue
              items={[
                { label: '角色标识', value: <code>{model.id}</code> },
                ...(model.entryOf?.projects.length
                  ? [{ label: '总入口', value: model.projects.list(model.entryOf.projects) }]
                  : []),
              ]}
            />
            {model.entryOf?.can && model.entryOf.projects.length === 0 ? (
              <p className={note} data-task-create-unused="">
                {UNUSED_TASK_CREATE}。
              </p>
            ) : null}
            <Disclosure
              summary={
                model.models === null
                  ? '改名称、项目和能做什么'
                  : '改名称、项目、能做什么和用的模型'
              }
              open={model.problems.length > 0 || model.editProblems.size > 0}
            >
              <Card>
                <CardContent>
                  <EditForm model={model} />
                </CardContent>
              </Card>
            </Disclosure>
            <SameUserNotice />
            <div data-section="remove">
              <AlertDialog
                trigger="删除这个角色"
                title="删除这个角色？"
                description="删除后不能恢复，它的全部凭据会立刻失效，没做完的练习任务也会结束。它手里的任务不会丢，删除后会列出来请你安排。"
                action={actionHref(model.id, '/remove', null)}
                confirm="确认删除这个角色"
              />
            </div>
          </Group>
        </div>
      </PageBody>
    </SitePage>
  )
}

// ---------- 结果页 ----------

/** 删除之后的结果页（303 回来显示一次）。 */
export const RemovedPage: FC<{
  id: string
  revoked: string[]
  files: string[]
  affected: AffectedTasksView
  /** 删除已生效、但删除记录没保存好时的说明（没删掉的文件在它的问题列表里）。 */
  error?: PageError | null
}> = ({ id, revoked, files, affected, error = null }) => (
  <SitePage
    current="roles"
    title={error ? '角色已删除，但删除记录没保存好' : '角色已删除'}
    crumbs={[sectionCrumb('roles')]}
    actions={<ButtonLink href="/ui/roles">回到 bot 和角色</ButtonLink>}
  >
    <PageBody>
      <div className="flex flex-col gap-6" data-removed-role={id}>
        <ErrorBanner error={error} />
        <PageHeader
          title={error ? `角色 ${id} 已删除，但删除记录没保存好` : `角色 ${id} 已删除`}
          meta={
            error ? null : (
              <p className="text-body text-muted-foreground">
                {revoked.length > 0
                  ? `它的 ${revoked.length} 份凭据都已失效。`
                  : '它没有有效的凭据。'}
                它没做完的练习任务已经结束。
              </p>
            )
          }
        />
        <LeftFiles files={files} />
        <AffectedGroups affected={affected} />
      </div>
    </PageBody>
  </SitePage>
)

/**
 * 签发结果页（D15）：唯一不跳转的成功响应。`secret` 只在真正签发的那一次给出，默认折叠；
 * 同一张表单再次提交时为 null，只写明"这份凭据已签发，明文不再显示"。
 */
export const IssuedPage: FC<{
  id: string
  name: string
  credential: string
  file: string | null
  secret: string | null
  step: WizardStep | null
}> = ({ id, name, credential, file, secret, step }) => (
  <SitePage
    current="roles"
    title={secret ? '凭据已签发' : '凭据已签发过'}
    crumbs={[sectionCrumb('roles'), { label: name, href: roleHref(id, step) }]}
  >
    <PageBody>
      <div className="flex flex-col items-start gap-6" data-issued={credential}>
        <PageHeader title={secret ? '凭据已签发' : '这份凭据已签发，明文不再显示'} />
        <p className="text-body text-muted-foreground">
          {secret
            ? '这台电脑上的工具直接读下面的凭据文件就行，不用抄。'
            : '刷新或重新提交不会再签发一份。签发时已把凭据存成文件。请先回角色页确认这份凭据仍然有效、文件还在，再复制配置。'}
        </p>
        <KeyValue
          items={[
            { label: '凭据编号', value: <code>{credential}</code> },
            { label: '凭据文件', value: file ? <code>{file}</code> : null },
          ]}
        />
        {secret ? (
          <Disclosure summary="显示凭据明文" className="w-full" data-secret="">
            <div className="flex flex-col gap-2">
              <p className={note}>
                只有配到别的机器上时才需要复制。没来得及也不要紧，撤销再签发一份就行。
              </p>
              <CopyBlock copy="复制明文">{secret}</CopyBlock>
            </div>
          </Disclosure>
        ) : null}
        <ButtonLink
          variant="primary"
          href={`${roleHref(id)}?${step === null ? '' : `step=${step}&`}credential=${encodeURIComponent(credential)}#config`}
        >
          {secret ? '下一步：复制工具的配置' : '回角色页查看凭据和配置'}
        </ButtonLink>
      </div>
    </PageBody>
  </SitePage>
)

/** 同一张签发表单的第一次还没结束时（202）：结果未定，不显示凭据编号、不说已签发、不给配置入口。 */
export const IssuingPage: FC<{ id: string; name: string; step: WizardStep | null }> = ({
  id,
  name,
  step,
}) => (
  <SitePage
    current="roles"
    title="正在签发"
    crumbs={[sectionCrumb('roles'), { label: name, href: roleHref(id, step) }]}
  >
    <PageBody>
      <div className="flex flex-col items-start gap-6" data-issuing="">
        <PageHeader
          title="正在签发，结果还没确定"
          meta={
            <p className="text-body text-muted-foreground">
              这张表单上一次提交的签发还在处理，请不要重复提交。稍等一会儿，回到角色页看凭据列表里有没有新的一份。
            </p>
          }
        />
        <ButtonLink href={roleHref(id, step)}>回到角色页</ButtonLink>
      </div>
    </PageBody>
  </SitePage>
)

/** 试单结果页（不自动刷新：进行中给"刷新查看进度"，结束后引导回角色页）。向导的第 5、6 步也是它。 */
export const TrialPage: FC<{
  id: string
  /** 角色的显示名；读不到时只写标识。 */
  name: string | null
  /** 角色详情页还在吗；删除之后旧试单页仍能看，但"回去"要指向角色列表。 */
  roleFound: boolean
  /** 有没有能用的凭据；没有时不给提示词，请人先去签发。 */
  ready: boolean
  trial: ShowRoleTrialData
  prompt: string | null
  stopped: string | null
  /** 这一轮已经不可能接上（领取用的凭据撤销了）：主操作是回角色页重跑。 */
  mustRerun: boolean
  /** 从向导来的：写出这是第几步。 */
  step: WizardStep | null
  now: number
}> = ({ id, name, roleFound, ready, trial, prompt, stopped, mustRerun, step, now }) => {
  const ended = trialEnded(trial)
  const home = roleFound ? roleHref(id) : '/ui/roles'
  const homeText = roleFound ? '回到角色页' : '回到 bot 和角色'
  const refresh = trialHref(id, trial.run_id, step)
  const title = `“${name ?? id}”试一试的结果`
  const back = ended || mustRerun
  return (
    <SitePage
      current="roles"
      title="试一试"
      crumbs={[
        sectionCrumb('roles'),
        ...(roleFound ? [{ label: name ?? id, href: roleHref(id) }] : []),
      ]}
      actions={
        <ButtonLink variant="primary" href={back ? home : refresh}>
          {back ? homeText : '刷新查看进度'}
        </ButtonLink>
      }
    >
      <PageBody>
        <div className="flex flex-col gap-6" data-trial-page={trial.run_id}>
          {step === null ? (
            <PageHeader title={title} />
          ) : (
            <StepHeader step={ended ? 6 : 5} title={title} />
          )}
          {ended || !roleFound || ready ? null : <NeedCredential id={id} />}
          <TrialGuide prompt={prompt} stopped={stopped} />
          <TrialResult trial={trial} now={now} roleLink={roleFound ? roleHref(id) : null} />
          {step !== null && !ended ? (
            <StepNav back={roleHref(id, 4)}>
              <ButtonLink href={home}>以后再看，去角色页</ButtonLink>
            </StepNav>
          ) : back && !ended ? (
            <p className="text-body">
              <TextLink href={refresh}>刷新查看进度</TextLink>
            </p>
          ) : null}
        </div>
      </PageBody>
    </SitePage>
  )
}
