import {
  type AffectedGroup,
  type AffectedTasksView,
  AGENT_TOOLS,
  type AgentConfig,
  type AgentConnect,
  type ExperienceItem,
  LOCAL_COMMAND_ARGS_MAX,
  NETWORK_AGENT_TOOLS,
  type NetworkAgentTool,
  PICKUP_MINUTES_DEFAULT,
  PICKUP_MINUTES_MAX,
  PICKUP_MINUTES_MIN,
  PRINCIPAL_CAPABILITIES,
  PRINCIPAL_CAPABILITY_TEXT,
  type PrincipalCapability,
  type PrincipalKind,
  quotedCapability,
  type RoleCredentialView,
  type RoleWakeView,
  type ShowRoleTrialData,
  type TrialCapability,
  type TrialWakeView,
  WAKE_SECRETS_OK_TEXT,
  type WakeRecentRecord,
  wakeResultPhrase,
  wakeSecretPath,
} from '@raindown/core'
import { type FC, Fragment } from 'react'
import { BotsSection, type BotsSectionModel } from './bot-views.tsx'
import { AbsoluteTime, Shell, Time } from './page.tsx'
import type { ProjectNames } from './project-names.ts'
import { hasOwnProject, NEW_PROJECT_HREF } from './source-views.tsx'
import { ErrorBanner, type PageError, STATUS_LABEL, TopBar, taskHref } from './task-shared.tsx'
import { WebText } from './wording.tsx'

/**
 * 角色页、接入向导、签发结果页与试单页的模板（add-role-claims 第 10A 节，D14、D15）。
 *
 * 只用 React 的默认转义输出动态文字，不写内联脚本和内联样式；模型里的文字已在路由中遮蔽过。
 * 排版沿用现有样式，细排版留给第 10B 节。这里的"角色"只指能领任务的身份（D1）。
 */

// ---------- 公共部分 ----------

const roleHref = (id: string) => `/ui/roles/${encodeURIComponent(id)}`

export const KIND_TEXT: Record<PrincipalKind, string> = {
  human: '人带着的 AI 工具（代你交结果）',
  automated: '自动化的 AI 工具（自己交结果）',
}
/** 能力名取自核心的同一张表；这里只补页面上的半句说明。 */
const CAPABILITY_HINT: Partial<Record<PrincipalCapability, string>> = {
  task_propose: '（由你批准后才建任务）',
  kb_propose: '（只能提修改，由你批准后才生效）',
  kb_research: '（记下从外面查来的未核实资料，不改内部知识）',
}
const CAPABILITY_TEXT = (c: PrincipalCapability) =>
  `${PRINCIPAL_CAPABILITY_TEXT[c]}${CAPABILITY_HINT[c] ?? ''}`

const TOOL_TEXT: Record<NetworkAgentTool, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  agy: 'Antigravity',
  generic: '其他 bot（通用说明）',
}

/** 同一系统用户的说明（D14，PRD §11.2）：向导与角色详情页都写。 */
const SameUserNotice: FC = () => (
  <section className="notice" data-section="same-user">
    <h2>使用边界</h2>
    <p>
      同一台电脑、同一个系统用户下，本机上的程序读得到 Raindown
      的令牌文件和数据库。角色凭据能防误操作，也能防被外部内容带偏的 AI
      工具；防不了存心作恶的本机程序。敏感的任务请放进托管隔离。
    </p>
  </section>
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
}

/** 字段旁的问题：键是表单项（id、name、kind、workspaces、can、claim_minutes），其余放在表单顶部。 */
export type FieldProblems = Map<string, string[]>

const Problems: FC<{ list: string[] | undefined }> = ({ list }) =>
  list && list.length > 0 ? (
    <ul className="field-problems" role="alert">
      {list.map((p) => (
        <li key={p}>{p}</li>
      ))}
    </ul>
  ) : null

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

const RoleFields: FC<{
  values: RoleFormValues
  projects: ProjectNames
  problems: FieldProblems
  withId: boolean
  /** 已经签发过凭据或用凭据做过任务：类别不能再改。 */
  kindLocked?: boolean
}> = ({ values, projects, problems, withId, kindLocked = false }) => {
  const known = new Set(projects.refs)
  // 角色文件里有、但现在没登记的项目也列出来（选中），免得保存时悄悄丢掉。
  const all = [...projects.refs, ...values.workspaces.filter((w) => !known.has(w))]
  return (
    <>
      <Problems list={problems.get('')} />
      {withId ? (
        <div className="form-field" data-field="id">
          <label htmlFor="r-id">标识（建好后不能改）</label>
          <p className="help">
            2–24 个小写字母、数字或连字符，以字母开头，例如 writer 或 review-bot。
          </p>
          <input id="r-id" name="id" defaultValue={values.id} required maxLength={24} />
          <Problems list={problems.get('id')} />
        </div>
      ) : null}
      <div className="form-field" data-field="name">
        <label htmlFor="r-name">名字（最多 40 个字）</label>
        <input id="r-name" name="name" defaultValue={values.name} required />
        <Problems list={problems.get('name')} />
      </div>
      <fieldset className="form-field" data-field="kind">
        <legend>类别</legend>
        {(['human', 'automated'] as const).map((k) => (
          <label key={k} htmlFor={`r-kind-${k}`}>
            <input
              type="radio"
              id={`r-kind-${k}`}
              name="kind"
              value={k}
              defaultChecked={values.kind === k}
              disabled={kindLocked}
            />
            {KIND_TEXT[k]}
          </label>
        ))}
        <p className="help">
          {kindLocked
            ? '这个角色已经签发过凭据或用凭据做过任务，类别不能再改。要换类别，请另建一个角色。'
            : '签发过凭据或用凭据做过任务之后，类别就不能再改。'}
        </p>
        <Problems list={problems.get('kind')} />
      </fieldset>
      <fieldset className="form-field" data-field="workspaces">
        <legend>能进哪些项目</legend>
        {hasOwnProject(all) ? null : (
          <p className="empty-note" data-empty="projects">
            你还没有建过项目。请先<a href={NEW_PROJECT_HREF}>新建项目</a>，再回来建角色。
          </p>
        )}
        {all.map((ws, i) => (
          <label key={ws} htmlFor={`r-ws-${i}`}>
            <input
              type="checkbox"
              id={`r-ws-${i}`}
              name="workspaces"
              value={ws}
              defaultChecked={values.workspaces.includes(ws)}
            />
            {projects.of(ws)}
          </label>
        ))}
        <Problems list={problems.get('workspaces')} />
      </fieldset>
      {withId ? (
        <fieldset className="form-field" data-field="reads_external">
          <legend>能不能读外部内容</legend>
          <label htmlFor="r-reads-external">
            <input
              type="checkbox"
              id="r-reads-external"
              name="reads_external"
              value="yes"
              defaultChecked={values.reads_external}
            />
            能读外部内容
          </label>
          <p className="help">{READS_EXTERNAL_HELP}</p>
          <Problems list={problems.get('reads_external')} />
        </fieldset>
      ) : (
        <fieldset className="form-field" data-field="reads_external">
          <legend>能不能读外部内容</legend>
          <p data-reads-external={values.reads_external ? 'yes' : 'no'}>
            {values.reads_external ? '能读外部内容' : '不读外部内容'}
            （建好后不能改，要换请新建角色）
          </p>
        </fieldset>
      )}
      <fieldset className="form-field" data-field="can">
        <legend>另外能做什么</legend>
        {PRINCIPAL_CAPABILITIES.map((cap) => {
          // 能读外部内容的角色不能开"建任务"（P1）：变灰并写明原因。只在没勾上时禁用——禁用的勾选框不随表单提交，
          // 勾着的要留给人自己取消，免得悄悄去掉；勾着保存会被服务拒绝并说明。
          // 新建时"能读外部内容"还能改，变灰和原因随它走，由样式表按勾选状态处理（页面不用脚本）；
          // 修改时它已定下，这里直接画好。
          // "写外部调研"反过来（P10）：不能读外部内容时变灰；新建时同样交给样式表按勾选状态处理。
          const act = cap === 'task_create'
          const research = cap === 'kb_research'
          const muted =
            (act && values.reads_external && !withId) ||
            (research && !values.reads_external && !withId)
          const checked = values.can.includes(cap)
          return (
            <label
              key={cap}
              htmlFor={`r-can-${cap}`}
              className={muted ? 'muted' : undefined}
              data-can={cap}
            >
              <input
                type="checkbox"
                id={`r-can-${cap}`}
                name="can"
                value={cap}
                defaultChecked={checked}
                disabled={muted && !checked}
              />
              {CAPABILITY_TEXT(cap)}
            </label>
          )
        })}
        <p className="help" data-reads-external-note hidden={!withId && !values.reads_external}>
          {READS_EXTERNAL_ACT_NOTE}
        </p>
        <p className="help" data-research-note hidden={withId && values.reads_external}>
          {RESEARCH_NEEDS_EXTERNAL_NOTE}
        </p>
        {/* 提交后已被拒、下面有红字时不再重复这句。 */}
        {withId && !problems.get('can')?.length ? (
          <p className="help warn" data-reads-external-both>
            {READS_EXTERNAL_BOTH_NOTE}
          </p>
        ) : null}
        {withId ? null : <p className="help">{PERMISSION_NOTE}</p>}
        <Problems list={problems.get('can')} />
      </fieldset>
      <div className="form-field" data-field="claim_minutes">
        <label htmlFor="r-minutes">领取时长（分钟）</label>
        <p className="help">
          领取后要在这个时间内交结果，等你回答的时间不算；到期后这张任务会等你安排，工具不会自动停止。可填
          5 分钟到 7 天（10080 分钟）。
        </p>
        <input
          id="r-minutes"
          name="claim_minutes"
          type="number"
          min="5"
          max="10080"
          step="1"
          defaultValue={values.claim_minutes}
        />
        <Problems list={problems.get('claim_minutes')} />
      </div>
    </>
  )
}

// ---------- 受影响的任务 ----------

const GROUP_TEXT: Record<AffectedGroup, string> = {
  running: '进行中',
  blocked: '卡住了（等回答或其他原因）',
  verifying: '已交结果，正在检查或等你验收',
  expired: '已到期，等你安排',
  assigned: '已指给它、还没人领的',
}

/** 删除、撤销最后一份凭据、缩小范围之后，它手里的普通任务按组列出（空组服务已去掉）。 */
export const AffectedGroups: FC<{ affected: AffectedTasksView }> = ({ affected }) =>
  affected.length === 0 ? (
    <p className="empty-note" data-affected="none">
      这次操作完成时，没有需要另行安排的任务。
    </p>
  ) : (
    <section className="affected" data-section="affected">
      <h2>操作当时需要安排的任务</h2>
      <p>
        Raindown
        不会自动放回这些任务，也不会自动转给别的角色。这份清单不会随刷新更新。请到任务页查看当前状态，再决定是否换手。
      </p>
      {affected.map((g) => (
        <div key={g.group} className="affected-group" data-group={g.group}>
          <h3>
            {GROUP_TEXT[g.group]}
            <span className="count">{g.tasks.length}</span>
          </h3>
          <ul>
            {g.tasks.map((t) => (
              <li key={t.id} data-affected-task={t.id}>
                <a href={taskHref(t.id)}>{t.goal}</a>
                <span className="meta">
                  {' '}
                  · 任务编号 <code>{t.id}</code> · {STATUS_LABEL[t.status]}
                  {t.due_at ? (
                    <>
                      {' '}
                      · 截止时间 <AbsoluteTime iso={t.due_at} />
                    </>
                  ) : null}
                </span>
                {g.actions.includes('change_assignee') ? (
                  <a className="btn small secondary" href={`${taskHref(t.id)}#handoff`}>
                    去任务页转给别的角色
                  </a>
                ) : g.actions.length > 0 ? (
                  <a className="btn small secondary" href={`${taskHref(t.id)}#handoff`}>
                    去任务页接管或转给
                  </a>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </section>
  )

/** 没删掉的凭据文件：登记表里已撤销，请使用者手动删除。 */
const LeftFiles: FC<{ files: string[] }> = ({ files }) =>
  files.length === 0 ? null : (
    <div className="page-error" role="alert" data-files-not-removed>
      <p>凭据已经全部失效。操作时，下面这些凭据文件没能删掉，请确认它们还在的话手动删除：</p>
      <ul>
        {files.map((f) => (
          <li key={f}>
            <code>{f}</code>
          </li>
        ))}
      </ul>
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
  kind: PrincipalKind | null
  workspaces: string[]
  problems: string[]
  active_credentials: number
  trial: TrialSummary | null
}

const TRIAL_STATE_TEXT: Record<TrialSummary['state'], string> = {
  passed: '通过',
  not_passed: '没通过',
  running: '还没做完',
}

export const RolesPage: FC<{
  roles: RoleListItem[]
  projects: ProjectNames
  /** 下方"bot 的存档"一节；没接上时不显示。 */
  bots: BotsSectionModel | null
  now: number
}> = ({ roles, projects, bots, now }) => (
  <Shell title="角色 · Raindown">
    <body>
      <TopBar current="roles" />
      <main className="task-page roles-page">
        <h1>角色</h1>
        <p>
          角色是能领交付任务的身份。新建一个角色、接到本机的 AI
          工具上，它就能以这个身份领任务、交结果单。
        </p>
        <p className="lead-actions">
          <a className="btn primary" href="/ui/roles/new/start" data-action="wizard">
            新建角色
          </a>
        </p>
        {roles.length === 0 ? (
          <p className="empty-note">还没有角色。点上面的“新建角色”，接好第一个工具。</p>
        ) : null}
        <ul className="role-list">
          {roles.map((r) => (
            <li key={r.id} data-role-id={r.id}>
              <a href={roleHref(r.id)}>{r.name ?? r.id}</a>
              <span className="meta">
                {[
                  r.kind ? KIND_TEXT[r.kind] : null,
                  r.workspaces.length > 0 ? `项目 ${projects.list(r.workspaces)}` : null,
                  r.problems.length > 0
                    ? `未撤销凭据 ${r.active_credentials} 份`
                    : `有效凭据 ${r.active_credentials} 份`,
                ]
                  .filter((x) => x !== null)
                  .join(' · ')}
                {' · '}最近一次试单：
                {r.trial ? (
                  <>
                    {TRIAL_STATE_TEXT[r.trial.state]}（<Time iso={r.trial.at} now={now} />）
                  </>
                ) : (
                  '还没跑过'
                )}
                {' · '}标识 {r.id}
              </span>
              {r.problems.length > 0 ? (
                <p className="field-problems" data-role-problems>
                  角色文件有问题，暂时不能用：{r.problems.join('；')}
                </p>
              ) : null}
            </li>
          ))}
        </ul>
        {bots ? <BotsSection model={bots} now={now} /> : null}
      </main>
    </body>
  </Shell>
)

// ---------- 向导第 ① 步 ----------

export interface WizardModel {
  values: RoleFormValues
  projects: ProjectNames
  error: PageError | null
  problems: FieldProblems
}

const STEPS = ['基本设置', '预览', '凭据与连法', '叫醒方式', '跑试单', '看结果'] as const

const Steps: FC<{ current: number }> = ({ current }) => (
  <ol className="wizard-steps" data-wizard-step={String(current)}>
    {STEPS.map((s, i) => (
      <li key={s} aria-current={i + 1 === current ? 'step' : undefined}>
        {s}
      </li>
    ))}
  </ol>
)

export const WizardPage: FC<{ model: WizardModel }> = ({ model }) => (
  <Shell title="新建角色 · Raindown">
    <body>
      <TopBar current="roles" />
      <main className="task-page wizard-page">
        <ErrorBanner error={model.error} />
        <h1>新建角色</h1>
        <Steps current={1} />
        <SameUserNotice />
        <form
          method="post"
          action="/ui/roles"
          encType="multipart/form-data"
          className="task-form"
          data-form="role-create"
        >
          <RoleFields
            values={model.values}
            projects={model.projects}
            problems={model.problems}
            withId
          />
          <button type="submit" className="btn primary">
            建角色，下一步预览
          </button>
        </form>
      </main>
    </body>
  </Shell>
)

// ---------- 角色详情 ----------

/** 刚完成的操作的结果（成功后 303 回详情页时显示一次）。 */
export type RoleResult =
  | {
      kind: 'edited'
      affected: AffectedTasksView
      /** 这次提交改了叫醒方式（选了"保持不变"以外的一项）。 */
      wakeChanged: boolean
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
      file: { path: string; removed: boolean }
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

export interface RoleDetailModel {
  id: string
  name: string | null
  kind: PrincipalKind | null
  /** 角色文件有问题时逐条列出；没问题为空。 */
  problems: string[]
  values: RoleFormValues
  /** 已经签发过凭据或用凭据做过任务：类别不能再改。 */
  kindLocked: boolean
  projects: ProjectNames
  error: PageError | null
  editProblems: FieldProblems
  credentials: RoleCredentialView[]
  /** 签发表单的一次性随机值。 */
  once: string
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
  field: 'url' | 'authorization'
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
  pickup_minutes: string
}

export interface WakeModel {
  /** 现在的叫醒设置（只读展示）；自己来为 null。 */
  current: RoleWakeView | null
  secrets: WakeSecretState[]
  /** 引用了密钥库、每个位置都有值，且上次读取没出错。 */
  secretsOk: boolean
  /** 最近的叫醒记录（按时间先后，最多 20 条）。 */
  recent: WakeRecentRecord[]
  form: WakeFormValues
  /** 表单旁的问题（服务按字段报的，已换成表单上的叫法）。 */
  problems: string[]
}

const CredentialList: FC<{ model: RoleDetailModel }> = ({ model }) => (
  <ul className="credentials">
    {model.credentials.map((c) => (
      <li
        key={c.id}
        data-credential-id={c.id}
        data-state={c.revoked_at === null ? 'active' : 'revoked'}
      >
        <p className="cred-head">
          <code>{c.id}</code>{' '}
          {c.revoked_at === null ? (
            <strong className="cred-state">
              {model.problems.length > 0 ? '未撤销，暂时不能用' : '有效'}
            </strong>
          ) : (
            <strong className="cred-state">
              已撤销（
              <Time iso={c.revoked_at} now={model.now} />）
            </strong>
          )}
        </p>
        <span className="meta">
          {c.delegate ? '代交凭据' : '角色凭据'} · 签发于 <Time iso={c.issued_at} now={model.now} />
          {c.note ? ` · 备注：${c.note}` : ''} · 最近使用：
          {c.last_used_at ? <Time iso={c.last_used_at} now={model.now} /> : '还没用过'}
        </span>
        {c.file ? (
          <p className="path">
            凭据文件：<code>{c.file}</code>
          </p>
        ) : null}
        {c.revoked_at === null ? (
          <details className="cancel-task" data-section="revoke-credential">
            <summary>撤销这份凭据</summary>
            <p>
              撤销后，用这份凭据的工具下一次调用就会被拒绝，不能恢复；要再接上，需要重新签发并重新配置。
            </p>
            <form
              method="post"
              action={`${roleHref(model.id)}/credentials/${encodeURIComponent(c.id)}/revoke`}
              encType="multipart/form-data"
              data-form="revoke"
            >
              <button type="submit" className="btn small danger">
                确认撤销这份凭据
              </button>
            </form>
          </details>
        ) : null}
      </li>
    ))}
  </ul>
)

const STEP_TEXT: Record<keyof ShowRoleTrialData['steps'], string> = {
  claimed: '领取任务',
  read_allowed: '读到一条允许它看的任务',
  read_denied: '被拒绝读一条没开放给它的任务',
  submitted: '交结果单',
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
  not_covered: '这次试单没测到',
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
    <div className="trial-result" data-trial-run={trial.run_id}>
      <p>
        这一轮的主任务 <code>{trial.main_task_id}</code> ·{' '}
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
      <ol className="trial-steps">
        {(Object.keys(STEP_TEXT) as (keyof ShowRoleTrialData['steps'])[]).map((k) => {
          const step = trial.steps[k]
          return (
            <li
              key={k}
              data-step={k}
              data-passed={step.passed ? 'true' : 'false'}
              data-waiting={step.passed || ended ? undefined : 'true'}
            >
              {STEP_TEXT[k]}：
              {step.passed && step.at ? (
                <>
                  通过（
                  <Time iso={step.at} now={now} />）
                </>
              ) : ended ? (
                '没通过'
              ) : (
                '还没做到'
              )}
            </li>
          )
        })}
      </ol>
      {trial.credential_id ? (
        <p>
          所用凭据：<code>{trial.credential_id}</code>
        </p>
      ) : null}
      {trial.service_ms !== null ? (
        <p data-service-ms={String(trial.service_ms)}>
          从建试单到交结果，用了 {minutesText(trial.service_ms)}。
        </p>
      ) : null}
      <ul className="capabilities">
        {trial.capabilities.map((c) => (
          <li key={c.name} data-capability={c.name} data-state={c.state}>
            {CAPABILITY_LABEL[c.name]}：
            {c.state === 'not_passed' && !ended ? '等待验证' : CAPABILITY_STATE[c.state]}
          </li>
        ))}
      </ul>
      <TrialWake wake={trial.wake} trialAt={trial.created_at} roleLink={roleLink} />
      {ended ? null : (
        <p className="fine">以上是打开页面这一刻的情况，不会自动更新。要看最新的，请刷新。</p>
      )}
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
  const rolePage = roleLink ? <a href={`${roleLink}#wake`}>角色页</a> : '角色页'
  const body = (() => {
    switch (wake.state) {
      case 'not_applicable':
        return <p>不适用：这个角色是自己来的，Raindown 不通知它。</p>
      case 'not_woken':
        return (
          <p>
            这次试单没有叫醒：试单开始时这个角色还是“自己来”。你现在已经改成收通知（
            {TRIAL_WAKE_METHOD[wake.method]}），下一轮试单才会通知它。
          </p>
        )
      case 'no_record':
        return (
          <p>
            没有这次的叫醒记录（之后又叫醒过很多次、改过叫醒设置，或者 Raindown
            重启过）。想看叫醒能不能用，请在{rolePage}点“试一次叫醒”，或者重跑试单。
          </p>
        )
      case 'in_progress':
        return (
          <p>
            叫醒还在进行（{TRIAL_WAKE_METHOD[wake.method]}，开始发送于{' '}
            <AbsoluteTime iso={wake.started_at} />
            ）。
          </p>
        )
      case 'failed':
        return (
          <p>
            叫醒没成功：{wakeResultPhrase(wake.result)}（{TRIAL_WAKE_METHOD[wake.method]}，
            {NOT_SENT.has(wake.result) ? '开始尝试于' : '开始发送于'}{' '}
            <AbsoluteTime iso={wake.started_at} />
            ，用时 {durationText(wake.duration_ms)}）。到{rolePage}点“试一次叫醒”可以看到排查提示。
          </p>
        )
      case 'succeeded': {
        const returned = Date.parse(wake.started_at) + wake.duration_ms
        // 四个时刻按先后排：试单开始、开始发送叫醒、叫醒的结果返回、它来领取（还没领就没有这一项）。
        const order = [
          { at: Date.parse(trialAt), text: '试单开始' },
          { at: Date.parse(wake.started_at), text: '开始发送叫醒' },
          { at: returned, text: '叫醒的结果返回' },
          ...(wake.claimed_at ? [{ at: Date.parse(wake.claimed_at), text: '它来领取' }] : []),
        ]
          .map((x, i) => ({ ...x, i }))
          .sort((a, b) => a.at - b.at || a.i - b.i)
        return (
          <>
            <p>
              叫醒成功（{TRIAL_WAKE_METHOD[wake.method]}，开始发送于{' '}
              <AbsoluteTime iso={wake.started_at} seconds />
              ，用时 {durationText(wake.duration_ms)}）。
            </p>
            <p data-wake-lit={wake.lit ? 'true' : 'false'}>
              叫醒成功，领取晚于开始发送：
              {wake.lit ? (
                <>
                  是（领取于 <AbsoluteTime iso={wake.claimed_at ?? ''} seconds />）
                </>
              ) : wake.claimed_at === null ? (
                '还没有领取'
              ) : (
                <>
                  否（领取于 <AbsoluteTime iso={wake.claimed_at} seconds />
                  ，不晚于开始发送的时间）
                </>
              )}
            </p>
            {wake.claimed_at ? (
              <p className="help" data-wake-order>
                先后：{order.map((x) => x.text).join(' → ')}
              </p>
            ) : null}
            <p className="fine">
              这一项只比较开始发送叫醒的时间和领取的时间：不说明对方已经读到通知，也不证明领取是通知引起的。
            </p>
          </>
        )
      }
    }
  })()
  return (
    <div className="trial-wake" data-trial-wake={wake.state}>
      <h3>叫醒情况</h3>
      {body}
    </div>
  )
}

const configHref = (
  id: string,
  connect: AgentConnect,
  tool: NetworkAgentTool,
  credential: string | null,
  service: string | null,
) =>
  `${roleHref(id)}?${connect === 'network' ? 'connect=network&' : ''}tool=${tool}${credential !== null ? `&credential=${encodeURIComponent(credential)}` : ''}${service ? `&service=${encodeURIComponent(service)}` : ''}#config`

/** 私有网络转发的说明（D5）：网络入口只监听本机，别处的 bot 要连，按它自己架转发。 */
export const PRIVATE_NETWORK_DOC =
  'https://github.com/ustclhx/raindown/blob/main/docs/private-network.md'

const CONNECT_TEXT: Record<AgentConnect, string> = {
  local: '本机连接',
  network: '网络入口',
}

/** 选了网络入口时的使用边界（D16，PRD §11.2）。 */
const NetworkNotice: FC<{ url: string | null }> = ({ url }) => (
  <div className="notice" data-section="network-notice">
    <p>
      网络入口地址：
      {url ? <code className="wrap">{url}</code> : '（Raindown 还没启动好，暂时给不出地址）'}
    </p>
    <ul>
      <li>凭据会放在 bot 所在的机器上，那台机器上的程序都能读到它。</li>
      <li>撤销凭据立即生效；但那台机器上已经开始的运行，Raindown 停不下来。</li>
      <li>
        这个入口只能从这台电脑访问。别的机器上的 bot 要连进来，请按
        <a href={PRIVATE_NETWORK_DOC}>私有网络说明</a>
        自己搭一条只在私有网络里能访问的连接；不要把它开放到公网。
      </li>
    </ul>
  </div>
)

const ConfigSection: FC<{ model: RoleDetailModel }> = ({ model }) => {
  const cfg = model.config
  const tools: readonly NetworkAgentTool[] =
    cfg.connect === 'network' ? NETWORK_AGENT_TOOLS : AGENT_TOOLS
  return (
    <section className="config" id="config" data-section="config" data-connect={cfg.connect}>
      <h2>③ 连法：复制工具的配置</h2>
      <p>先选它怎么连进来，再选工具。</p>
      <nav className="layout-switch" aria-label="选连法">
        {(['local', 'network'] as const).map((k) => (
          <a
            key={k}
            href={configHref(
              model.id,
              k,
              k === 'local' && cfg.tool === 'generic' ? 'claude' : cfg.tool,
              cfg.link_credential,
              cfg.link_service,
            )}
            data-connect={k}
            aria-current={k === cfg.connect ? 'true' : undefined}
          >
            {CONNECT_TEXT[k]}
          </a>
        ))}
      </nav>
      <p className="help">
        {cfg.connect === 'local'
          ? '本机连接：工具和 Raindown 在同一台电脑上，工具自己启动一个本机程序连进来。'
          : '网络入口：工具按地址连进来，适合聊天软件里的机器人这类不能自己启动本机程序的工具。'}
      </p>
      {cfg.connect === 'network' ? <NetworkNotice url={cfg.url} /> : null}
      <nav className="layout-switch" aria-label="选工具">
        {tools.map((t) => (
          <a
            key={t}
            href={configHref(model.id, cfg.connect, t, cfg.link_credential, cfg.link_service)}
            data-tool={t}
            aria-current={t === cfg.tool ? 'true' : undefined}
          >
            {TOOL_TEXT[t]}
          </a>
        ))}
      </nav>
      {cfg.credentials.length === 0 ? (
        <p className="empty-note">先在上面签发一份凭据，这里才能生成配置。</p>
      ) : (
        <>
          <form method="get" action={roleHref(model.id)} className="task-form" data-form="config">
            {cfg.connect === 'network' ? (
              <input type="hidden" name="connect" value="network" />
            ) : null}
            <input type="hidden" name="tool" value={cfg.tool} />
            <label htmlFor="cfg-credential">用哪份凭据</label>
            <select
              id="cfg-credential"
              name="credential"
              defaultValue={cfg.credential ?? ''}
              required
            >
              {cfg.credential === null ? <option value="">请选一份凭据</option> : null}
              {cfg.credentials.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
            {cfg.tool === 'generic' ? (
              // 通用说明不用服务名：不显示输入框，值照常带着，切回别的工具不丢。
              <input type="hidden" name="service" value={cfg.service} />
            ) : (
              <>
                <label htmlFor="cfg-service">服务名（同一个工具里接多个角色时换一个）</label>
                <input id="cfg-service" name="service" defaultValue={cfg.service} maxLength={16} />
              </>
            )}
            <button type="submit" className="btn small secondary">
              更新下面的配置
            </button>
          </form>
          {cfg.error ? (
            <p className="field-problems" role="alert" data-config-error>
              {cfg.error}
            </p>
          ) : null}
          {cfg.result ? (
            <div className="config-blocks" data-config-tool={cfg.result.tool}>
              {cfg.result.blocks.map((b) => (
                <div key={b.title} className="config-block">
                  <h3>
                    <WebText text={b.title} />
                  </h3>
                  <pre className="cmd">{b.text}</pre>
                </div>
              ))}
              <ul className="config-notes">
                {cfg.result.notes.map((n) => (
                  <li key={n}>
                    <WebText text={n} />
                  </li>
                ))}
              </ul>
              {(cfg.result.steps ?? []).map((st) => (
                <div key={st.title} className="config-steps" data-config-steps>
                  <h3>
                    <WebText text={st.title} />
                  </h3>
                  {st.intro ? (
                    <p>
                      <WebText text={st.intro} />
                    </p>
                  ) : null}
                  <ol>
                    {st.steps.map((x) => (
                      <li key={x}>
                        <WebText text={x} />
                      </li>
                    ))}
                  </ol>
                </div>
              ))}
              <p className="fine">
                这里只是生成文字，Raindown 不会改任何工具的配置文件，请自己复制过去。
              </p>
            </div>
          ) : null}
        </>
      )}
    </section>
  )
}

// ---------- 叫醒方式（add-bot-access D7、D12） ----------

const WAKE_METHOD_TEXT = { url: '调用地址', command: '运行本机命令' } as const

/** 用时：不到 1 秒写毫秒，否则写到 0.1 秒。 */
export const durationText = (ms: number) =>
  ms < 1000 ? `${ms} 毫秒` : `${(ms / 1000).toFixed(1)} 秒`

/** 等待时长的说法统一为"从任务进入待领时起"。 */
const pickupText = (minutes: number) =>
  `从任务进入待领时起，${minutes} 分钟没人来领，就转给你安排。`

/** 现在的叫醒设置（只读）。地址、命令、鉴权引用只在这个本人看的页面上出现，密钥值从不出现。 */
const WakeCurrent: FC<{ wake: RoleWakeView | null }> = ({ wake }) =>
  wake === null ? (
    <p data-wake-current="self">
      现在是<strong>自己来</strong>：有活时 Raindown 不通知它，由它自己来查、来领。
    </p>
  ) : 'url' in wake ? (
    <dl data-wake-current="url">
      <dt>方式</dt>
      <dd>收通知：有活时 Raindown 调用这个地址</dd>
      <dt>地址</dt>
      <dd>
        {wakeSecretPath(wake.url) === null ? (
          <code className="wrap">{wake.url}</code>
        ) : (
          <>
            <code className="wrap">{wake.url}</code> 里存的网址
          </>
        )}
      </dd>
      <dt>密钥</dt>
      <dd>
        {wake.authorization ? (
          <>
            带密钥（取 <code className="wrap">{wake.authorization}</code> 里存的值）
          </>
        ) : (
          '不带密钥'
        )}
      </dd>
      <dt>没人来领</dt>
      <dd>{pickupText(wake.pickup_minutes)}</dd>
    </dl>
  ) : (
    <dl data-wake-current="command">
      <dt>方式</dt>
      <dd>收通知：有活时 Raindown 在这台电脑上以你的身份运行这条命令</dd>
      <dt>程序</dt>
      <dd>
        <code className="wrap">{wake.command[0]}</code>
      </dd>
      {wake.command.length > 1 ? (
        <>
          <dt>参数</dt>
          <dd>
            <ol className="wake-args">
              {wake.command.slice(1).map((a, i) => (
                <li key={i}>
                  <code className="wrap">{a}</code>
                </li>
              ))}
            </ol>
          </dd>
        </>
      ) : null}
      <dt>没人来领</dt>
      <dd>{pickupText(wake.pickup_minutes)}</dd>
    </dl>
  )

const WAKE_SECRET_PLACE = { url: '网址存放的位置', authorization: '密钥位置' } as const

/** 密钥此刻取不到时的提示（只说存放位置，不说值）。 */
const WakeSecretWarning: FC<{ secret: WakeSecretState }> = ({ secret }) => (
  <div
    className="page-error"
    role="alert"
    data-wake-secret={secret.state}
    data-wake-secret-field={secret.field}
  >
    {secret.state === 'load_failed' ? (
      <p>
        密钥库上次没能读出来。{WAKE_SECRET_PLACE[secret.field]}{' '}
        <code className="wrap">secret://{secret.path}</code>{' '}
        现在用的是上一次成功读出的值；请在终端运行 <code>raindown doctor</code> 查看原因。
      </p>
    ) : (
      <p>
        {WAKE_SECRET_PLACE[secret.field]} <code className="wrap">secret://{secret.path}</code>{' '}
        现在取不到值
        {secret.state === 'not_initialized' ? '（密钥库还没有建立）' : ''}
        ：有活时 Raindown 不会发出通知，它收不到。请在终端运行{' '}
        <code className="wrap">raindown secrets set {secret.path}</code> 存好。
      </p>
    )}
  </div>
)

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
const WakeRecent: FC<{ recent: WakeRecentRecord[]; now: number }> = ({ recent, now }) => (
  <>
    <h3>最近的叫醒</h3>
    {recent.length === 0 ? (
      <p className="empty-note">还没有叫醒记录。</p>
    ) : (
      <ul className="wake-recent">
        {[...recent].reverse().map((r) => (
          <li
            key={r.started_at}
            data-wake-record
            data-trigger={r.trigger}
            data-result={r.result ?? 'running'}
          >
            <Time iso={r.started_at} now={now} /> ·{' '}
            {r.trigger === 'test' ? '试一次' : '有活时自动通知'} · {WAKE_METHOD_TEXT[r.method]} ·{' '}
            {resultText(r.result)}
            {r.duration_ms === null ? '' : ` · 用时 ${durationText(r.duration_ms)}`}
            {r.triggers.length > 0 ? (
              <>
                {' '}
                · 任务{' '}
                {r.triggers.map((t, i) => (
                  <Fragment key={t.task_id}>
                    {i > 0 ? '、' : ''}
                    <a href={taskHref(t.task_id)}>{t.task_id}</a>
                  </Fragment>
                ))}
                {r.more_triggers > 0 ? ` 等另外 ${r.more_triggers} 张` : ''}
              </>
            ) : null}
          </li>
        ))}
      </ul>
    )}
    <p className="fine">只保留最近 20 次，Raindown 重启后清空。</p>
  </>
)

/** 试一次叫醒的结果（操作当时的结果，刷新不会再试）。不能只凭"请求成功"写成对方已收到。 */
const WakeTestResultNotice: FC<{ r: Extract<RoleResult, { kind: 'wake_test' }> }> = ({ r }) => {
  const method = WAKE_METHOD_TEXT[r.method]
  if (r.result === 'ok') {
    const what = r.method === 'url' ? '对方的地址回了成功' : '命令正常结束'
    return (
      <div className="page-notice" role="status" data-wake-test="ok" data-result="ok">
        <p>
          试了一次叫醒（{method}）：{what}，用时 {durationText(r.duration_ms)}。
        </p>
        <p>这只说明{what}，不说明 bot 已经读到通知、会来领任务。要确认它真的会来，请跑一次试单。</p>
      </div>
    )
  }
  return (
    <div className="page-error" role="alert" data-wake-test={r.result} data-result={r.result}>
      <p>
        {NOT_SENT.has(r.result)
          ? `试了一次叫醒（${method}）：没有发出${r.result === 'skipped' ? '，已无需通知' : ''}。`
          : `试了一次叫醒（${method}）：没成功，${wakeResultPhrase(r.result)}，用时 ${durationText(r.duration_ms)}。`}
      </p>
      <p>{r.hint}。</p>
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

/** 改叫醒方式的表单：经 `form` 属性并进第 ① 步的角色修改表单，一起提交到同一个修改入口。 */
const WakeForm: FC<{ form: WakeFormValues; problems: string[]; selfNow: boolean }> = ({
  form,
  problems,
  selfNow,
}) => {
  const f = 'role-edit'
  const args = Array.from({ length: LOCAL_COMMAND_ARGS_MAX }, (_, i) => form.args[i] ?? '')
  const argInput = (a: string, i: number) => (
    <input
      key={i}
      name="wake_arg"
      form={f}
      defaultValue={a}
      aria-label={`第 ${i + 1} 个参数`}
      placeholder={`第 ${i + 1} 个参数`}
    />
  )
  // 现在是自己来时没有原来的目标，不给"只改等待时长"（直接提交照常被服务拒绝）。
  const modes = WAKE_MODES.filter(([value]) => !(selfNow && value === 'minutes'))
  return (
    <div className="task-form wake-form" data-form="wake">
      <Problems list={problems} />
      <fieldset className="form-field" data-field="wake_mode">
        <legend>改成</legend>
        {modes.map(([value, text]) => (
          <label key={value} htmlFor={`w-mode-${value}`}>
            <input
              type="radio"
              id={`w-mode-${value}`}
              name="wake_mode"
              value={value}
              form={f}
              defaultChecked={form.mode === value}
            />
            {text}
          </label>
        ))}
      </fieldset>
      <div className="wake-fields" data-wake-fields="url">
        <label htmlFor="w-url">地址</label>
        <input id="w-url" name="wake_url" form={f} defaultValue={form.url} placeholder="https://" />
        <p className="help">
          有的平台给 bot 一条专用网址，谁拿到都能叫醒它。这种网址不要直接填：先在终端运行{' '}
          <code>raindown secrets set bots/demo</code>（名字换成你的）粘贴保存，这里填{' '}
          <code>secret://bots/demo</code>，下面的密钥不用选。第一次用密钥库，要先运行{' '}
          <code>raindown secrets init</code>，并把生成的私钥离线备份。
        </p>
        <fieldset className="form-field" data-field="wake_auth">
          <legend>密钥（地址以 http 开头时必选一项）</legend>
          <label htmlFor="w-auth-none">
            <input
              type="radio"
              id="w-auth-none"
              name="wake_auth_kind"
              value="none"
              form={f}
              defaultChecked={form.auth_kind === 'none'}
            />
            不带密钥
          </label>
          <label htmlFor="w-auth-secret">
            <input
              type="radio"
              id="w-auth-secret"
              name="wake_auth_kind"
              value="secret"
              form={f}
              defaultChecked={form.auth_kind === 'secret'}
            />
            带密钥
          </label>
        </fieldset>
        <div className="wake-secret-field" data-wake-secret-field>
          <label htmlFor="w-auth">密钥存放的位置</label>
          <input
            id="w-auth"
            name="wake_auth"
            form={f}
            defaultValue={form.auth}
            placeholder="secret://bots/hook"
          />
          <p className="help">
            这里只填密钥存放的位置（secret:// 开头，例如
            secret://bots/hook），不填密钥本身：先在终端运行{' '}
            <code>raindown secrets set bots/hook</code>（换成你的位置，不带 secret://）把值存好。
          </p>
          <p className="help">
            带密钥时，地址必须是 https:// 开头；如果用 http://，必须是 127.0.0.1
            这样的本机数字地址（localhost 不行）。
          </p>
        </div>
      </div>
      <div className="wake-fields danger-zone" data-wake-fields="command">
        <p className="danger-note">
          只登记你信任的程序：它会以你的身份在这台电脑上运行，你能做的它都能做。能改角色文件的程序，也能让
          Raindown 替你运行任意命令，所以不要让 AI 工具能写 Raindown 的数据目录。
        </p>
        <label htmlFor="w-command">程序（以 / 开头的完整路径）</label>
        <input
          id="w-command"
          name="wake_command"
          form={f}
          defaultValue={form.command}
          placeholder="/usr/local/bin/notify-bot"
        />
        <fieldset className="form-field" data-field="wake_arg">
          <legend>参数（可不填，每格一个，最多 {LOCAL_COMMAND_ARGS_MAX} 个，原样交给程序）</legend>
          <div className="wake-arg-list">
            {args.slice(0, WAKE_ARGS_SHOWN).map((a, i) => argInput(a, i))}
          </div>
          <details
            className="sample wake-more-args"
            open={args.slice(WAKE_ARGS_SHOWN).some((a) => a !== '') ? true : undefined}
          >
            <summary>
              更多参数（第 {WAKE_ARGS_SHOWN + 1}–{LOCAL_COMMAND_ARGS_MAX} 个）
            </summary>
            <div className="wake-arg-list">
              {args.slice(WAKE_ARGS_SHOWN).map((a, i) => argInput(a, i + WAKE_ARGS_SHOWN))}
            </div>
          </details>
        </fieldset>
        <p className="help">不要把密钥写进程序路径或参数，让程序自己从安全的位置读取。</p>
      </div>
      <div className="wake-fields" data-wake-fields="minutes">
        <label htmlFor="w-minutes">等多久转给你（分钟）</label>
        <input
          id="w-minutes"
          name="pickup_minutes"
          form={f}
          type="text"
          inputMode="numeric"
          defaultValue={form.pickup_minutes}
        />
        <p className="help">
          从任务进入待领时起，这么久没人来领，就转给你安排（任务仍在待领，它之后来领照样能领）。填{' '}
          {PICKUP_MINUTES_MIN} 到 {PICKUP_MINUTES_MAX}{' '}
          的整数；选“只改等待时长”时必填，改地址或命令时不填就沿用原来的，原来没有就是{' '}
          {PICKUP_MINUTES_DEFAULT} 分钟。
        </p>
      </div>
      <button type="submit" className="btn primary" form={f}>
        保存叫醒方式
      </button>
    </div>
  )
}

const WakeSection: FC<{ model: RoleDetailModel; wake: WakeModel }> = ({ model, wake }) => {
  const tested = model.result?.kind === 'wake_test' ? model.result : null
  const saved = model.result?.kind === 'edited' && model.result.wakeChanged
  return (
    <section className="wake" id="wake" data-section="wake">
      <h2>④ 叫醒方式</h2>
      <p>
        有活时要不要通知它。bot
        不在这台电脑上，或者不会自己来查任务，就选“收通知”；会自己来查的，选“自己来”。你本人把任务指给它（新建、重试或放回）时，才会通知它并开始计时；角色建的任务，在你本人重试或放回之前不通知，到时间没人领也不会转给你。你把任务转给它、回答它的提问或退回它的结果单时，也会通知它。
      </p>
      {saved ? (
        <p className="page-notice" role="status" data-wake-saved>
          叫醒方式已保存。之后发通知时使用新设置，已在等待的任务不重新计时。
        </p>
      ) : null}
      {tested ? <WakeTestResultNotice r={tested} /> : null}
      <h3>现在的设置</h3>
      <WakeCurrent wake={wake.current} />
      {wake.secrets.map((s) => (
        <WakeSecretWarning key={s.field} secret={s} />
      ))}
      {wake.secretsOk ? (
        <p className="help" data-wake-secrets-ok>
          {WAKE_SECRETS_OK_TEXT}。
        </p>
      ) : null}
      {wake.current ? (
        <form
          method="post"
          action={`${roleHref(model.id)}/wake-test`}
          encType="multipart/form-data"
          className="task-form"
          data-form="wake-test"
        >
          <p className="help">
            按现在的设置马上通知它一次，完成后告诉你结果和用时。不会建任务；不显示命令的输出，也不显示对方返回的内容。
          </p>
          <button type="submit" className="btn secondary">
            试一次叫醒
          </button>
        </form>
      ) : null}
      <WakeRecent recent={wake.recent} now={model.now} />
      <h3>修改叫醒方式</h3>
      <p className="help">
        选“调用一个地址”或“运行一条命令”时，输入框不会带出原来的内容，请把这次要保存的填全；等待时长不填就沿用原来的。新的等待时长只对之后进入待领的任务生效，已经在等的任务按原来的时长计时。
      </p>
      <WakeForm form={wake.form} problems={wake.problems} selfNow={wake.current === null} />
    </section>
  )
}

/**
 * 向导高亮的一步，按这个顺序取第一个成立的：
 * 已有结束的试单结果→6（即使地址里指定了配置，也以它为准）；地址里带了凭据参数、即指定了要看哪份配置→3
 * （手选旧编号、无效编号、空串都算，不表示刚签发过）；有还没结束的试单→5；至少有一份未撤销的凭据→4
 * （选叫醒方式；自己来的角色可以跳过）；否则→3。
 */
const currentStep = (model: RoleDetailModel): number => {
  const latest = model.trial.latest
  if (latest && trialEnded(latest)) return 6
  if (model.config.asked) return 3
  if (latest) return 5
  return model.credentials.some((c) => !c.revoked_at) ? 4 : 3
}

/** 自动化区（D18）：只显示，不在网页上改；改规则用命令行。 */
const AutomationSection: FC<{ id: string; automation: AutomationModel }> = ({ id, automation }) => (
  <section className="automation" id="automation" data-section="automation">
    <h2>自动化</h2>
    {automation.rules.length === 0 ? (
      <p className="empty-note">
        还没有自动化规则。网页上只能查看，要添加请在终端运行{' '}
        <code>raindown role edit {id} --automation-file 规则文件</code>。
      </p>
    ) : (
      <>
        <p className="help">
          网页上只能看，要改请在终端运行{' '}
          <code>raindown role edit {id} --automation-file 规则文件</code>。
        </p>
        <ol className="rules">
          {automation.rules.map((r) => (
            <li key={r.id} data-rule={r.id}>
              <h3>
                规则 <code>{r.id}</code>
              </h3>
              <dl>
                <dt>什么时候</dt>
                <dd>{r.when_text}</dd>
                <dt>满足什么</dt>
                <dd>{r.if_text}</dd>
                <dt>做什么</dt>
                <dd>{r.then_text}</dd>
                <dt>今天已开</dt>
                <dd data-rule-today={String(r.today)}>
                  {r.today} / {r.per_day} 张
                </dd>
              </dl>
              {r.today_notes.length > 0 ? (
                <ul className="rule-notes" data-rule-today-notes>
                  {r.today_notes.map((n) => (
                    <li key={n}>{n}</li>
                  ))}
                </ul>
              ) : null}
              {r.problems.length > 0 ? (
                <div className="page-error" role="alert" data-rule-problems>
                  <p>这条规则的配置有问题，满足条件也不会开任务。请按下面改好：</p>
                  <ul>
                    {r.problems.map((p) => (
                      <li key={`${p.item}：${p.message}`}>
                        {p.item}：{p.message}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </li>
          ))}
        </ol>
        <p className="help" data-rule-limits>
          {automation.limits}
        </p>
      </>
    )}
  </section>
)

/**
 * 角色页"经验"（add-reviewed-knowledge D11）：它在每个项目里领任务时，任务说明会带上的那几条（它自己交、你签收过的）。
 * 带外部内容的条目只写任务和签收时间，目标与结论不在这里显示。
 */
const ExperienceSection: FC<{ model: RoleDetailModel }> = ({ model }) =>
  model.experience.length === 0 ? null : (
    <section className="experience" data-section="experience">
      <h2>经验</h2>
      <p className="help">
        它在对应项目领任务时，会自动带上这里列出的过往记录（它自己交、你签收过的最近几张任务）。这些是自动更新的，这里只能查看，不能修改。
      </p>
      {model.experience.map((g) => (
        <div key={g.workspace} className="experience-group" data-workspace={g.workspace}>
          <h3>{model.projects.of(g.workspace)}</h3>
          {g.items.length === 0 ? (
            <p className="empty-note">还没有（它在这个项目还没有你签收过的任务）。</p>
          ) : (
            <ul>
              {g.items.map((it) => (
                <li key={it.task} data-experience-task={it.task}>
                  <a href={`/ui/tasks/${encodeURIComponent(it.task)}`}>
                    <code>{it.task}</code>
                  </a>{' '}
                  · 签收于 <Time iso={it.platform?.at ?? it.decided_at} now={model.now} />
                  {it.platform ? `，在 ${it.platform.name} 上` : ''}
                  {it.goal === undefined ? (
                    <p className="help" data-experience-external>
                      这一条含外部内容，目标和结论不在这里显示，点上面的任务编号打开查看。
                    </p>
                  ) : (
                    <>
                      <p>目标：{it.goal}</p>
                      <p>结论：{it.result}</p>
                    </>
                  )}
                </li>
              ))}
            </ul>
          )}
          {g.omitted > 0 ? (
            <p className="help">
              另有 {g.omitted} 条更早的记录因放不下没有列出，领任务时也不会带上。
            </p>
          ) : null}
        </div>
      ))}
    </section>
  )

export const RoleDetailPage: FC<{ model: RoleDetailModel }> = ({ model }) => {
  const title = model.name ?? model.id
  const latest = model.trial.latest
  return (
    <Shell title={`${title} · 角色 · Raindown`}>
      <body>
        <TopBar current="roles" />
        <main className="task-page role-page" data-role-id={model.id}>
          {model.error && !model.revokeRetry && (model.wake?.problems.length ?? 0) > 0 ? (
            // 叫醒表单被拒：页顶只说去哪儿看，具体的红字在"④ 叫醒方式"里。
            <div className="page-error" role="alert" data-error-code={model.error.code}>
              <p>
                叫醒方式有一项没填对，还没有保存。请到<a href="#wake">“④ 叫醒方式”</a>
                看红字提示。
              </p>
            </div>
          ) : (
            <ErrorBanner error={model.revokeRetry ? null : model.error} />
          )}
          {model.revokeRetry ? (
            <div
              className="page-error"
              role="alert"
              data-revoke-retry={model.revokeRetry.credential}
            >
              <p>
                凭据 <code>{model.revokeRetry.credential}</code>{' '}
                现在已经不能用了，但撤销还没有保存成功：Raindown
                重启后它可能又能用。请点下面的按钮重试保存。
              </p>
              {model.revokeRetry.file ? (
                <p>
                  这份凭据文件也没能删掉，请手动删除：<code>{model.revokeRetry.file}</code>
                </p>
              ) : null}
              <form
                method="post"
                action={`${roleHref(model.id)}/credentials/${encodeURIComponent(model.revokeRetry.credential)}/revoke`}
                encType="multipart/form-data"
                data-form="revoke-retry"
              >
                <input type="hidden" name="retry" value="1" />
                <button type="submit" className="btn danger">
                  重试保存撤销
                </button>
              </form>
            </div>
          ) : null}
          {model.revokeRetry && model.revokeRetry.affected.length > 0 ? (
            <AffectedGroups affected={model.revokeRetry.affected} />
          ) : null}
          {model.result?.kind === 'revoked' ? (
            model.result.file.removed ? (
              <p className="page-notice" role="status" data-revoked={model.result.credential}>
                凭据 {model.result.credential} 已撤销，用它的工具下一次调用就会被拒绝。
              </p>
            ) : (
              <div className="page-error" role="alert" data-revoked={model.result.credential}>
                <p>
                  凭据 {model.result.credential}{' '}
                  已失效，用它的工具下一次调用就会被拒绝；撤销时凭据文件没能删掉，请确认它还在的话手动删除：
                  <code>{model.result.file.path}</code>
                </p>
              </div>
            )
          ) : null}
          {model.result?.kind === 'edited' ? (
            <p className="page-notice" role="status" data-edited>
              已保存。{PERMISSION_NOTE}
            </p>
          ) : null}
          {model.result && model.result.kind !== 'wake_test' ? (
            <AffectedGroups affected={model.result.affected} />
          ) : null}
          {model.result?.kind === 'wake_test' ? (
            <p className="page-notice" role="status" data-wake-tested>
              试了一次叫醒，<a href="#wake">结果在“④ 叫醒方式”里</a>。
            </p>
          ) : null}
          <h1>{title}</h1>
          <p className="sid">
            角色标识 <code>{model.id}</code>
            {model.kind ? ` · ${KIND_TEXT[model.kind]}` : ''}
          </p>
          {model.problems.length > 0 ? (
            <div className="page-error" role="alert" data-role-problems>
              <p>角色文件有问题，这个角色暂时不能用。请按下面改好：</p>
              <ul>
                {model.problems.map((p) => (
                  <li key={p}>{p}</li>
                ))}
              </ul>
            </div>
          ) : null}
          <Steps current={currentStep(model)} />

          <section className="scope" data-section="scope">
            <h2>① 基本设置</h2>
            <form
              method="post"
              action={roleHref(model.id)}
              encType="multipart/form-data"
              className="task-form"
              id="role-edit"
              data-form="role-edit"
            >
              <RoleFields
                values={model.values}
                projects={model.projects}
                problems={model.editProblems}
                withId={false}
                kindLocked={model.kindLocked}
              />
              <button type="submit" className="btn primary">
                保存
              </button>
            </form>
          </section>

          {model.automation ? (
            <AutomationSection id={model.id} automation={model.automation} />
          ) : null}

          {model.preview ? (
            <section className="preview" data-section="preview">
              <h2>② 预览：它实际会看到什么</h2>
              <h3>能看到的范围</h3>
              <ul data-preview-scope>
                <li>项目：{model.projects.list(model.preview.workspaces)}</li>
                <li>
                  另外能做什么：
                  {model.preview.can.length > 0
                    ? model.preview.can
                        .map((c) =>
                          (PRINCIPAL_CAPABILITIES as readonly string[]).includes(c)
                            ? CAPABILITY_TEXT(c as PrincipalCapability)
                            : c,
                        )
                        .join('、')
                    : '没有'}
                </li>
                <li>领取时长：{model.preview.claim_minutes} 分钟</li>
                <li>看不到别的项目的任务和知识，也看不到工作日志。</li>
              </ul>
              <h3>接好后，AI 工具里会看到这些功能</h3>
              <ul className="preview-tools">
                {model.preview.tools.map((t) => (
                  <li key={t.name} data-tool-name={t.name}>
                    <code>{t.name}</code>
                    <p className="tool-description">{t.description}</p>
                  </li>
                ))}
              </ul>
              {model.preview.brief !== null ? (
                <>
                  <p data-brief-bytes={String(model.preview.bytes)}>
                    它读一张任务时拿到的说明就是下面这个样子（样例 {model.preview.bytes} 字节，上限
                    8192 字节）。样例只在这里显示，没有建任何任务。
                  </p>
                  <details className="sample">
                    <summary>展开查看样例任务说明</summary>
                    <pre className="cmd" data-sample-brief>
                      {model.preview.brief}
                    </pre>
                  </details>
                </>
              ) : (
                <p className="empty-note">样例生成不出来（这个项目里还没有可用的交付约定）。</p>
              )}
            </section>
          ) : null}

          <section className="credentials-section" data-section="credentials">
            <h2>③ 凭据</h2>
            <p>
              工具靠凭据文件证明自己是这个角色。明文只在签发成功后显示一次，配置里只写文件的路径。同一个角色的几份凭据共用这个角色的权限和领取。
            </p>
            {model.credentials.length === 0 ? <p className="empty-note">还没有签发过凭据</p> : null}
            <CredentialList model={model} />
            {model.problems.length === 0 ? (
              <form
                method="post"
                action={`${roleHref(model.id)}/credentials`}
                encType="multipart/form-data"
                className="task-form"
                data-form="issue"
              >
                <input type="hidden" name="_once" value={model.once} />
                <label htmlFor="cred-note">备注（可不填，例如给哪个工具用）</label>
                <input id="cred-note" name="note" maxLength={200} defaultValue={model.issueNote} />
                <button type="submit" className="btn primary">
                  签发一份凭据
                </button>
              </form>
            ) : null}
          </section>

          {model.problems.length === 0 ? <ConfigSection model={model} /> : null}

          {model.wake ? <WakeSection model={model} wake={model.wake} /> : null}

          <section className="trials" data-section="trials">
            <h2>⑤ 跑试单、⑥ 看结果</h2>
            <p>
              试单会建两张任务：一张指给它，一张故意不让它看。看它能不能领取、查看、被拒绝、交结果；领取和交结果要用同一份凭据。只有实测通过的能力，才会写“实测通过”。
            </p>
            {latest ? (
              <>
                {model.trial.stopped ? (
                  <p className="page-notice" role="status" data-trial-stopped>
                    {model.trial.stopped}
                  </p>
                ) : null}
                {model.trial.prompt ? (
                  <>
                    <p>把下面这段话原样发给工具，等它做完再回来刷新：</p>
                    <pre className="cmd" data-trial-prompt>
                      {model.trial.prompt}
                    </pre>
                  </>
                ) : null}
                <TrialResult trial={latest} now={model.now} />
                <p>
                  <a href={`${roleHref(model.id)}/trials/${encodeURIComponent(latest.run_id)}`}>
                    {trialEnded(latest) ? '单独打开这一轮的结果页' : '打开试单页，查看进度'}
                  </a>
                </p>
              </>
            ) : (
              <p className="empty-note">还没跑过试单。</p>
            )}
            {model.problems.length === 0 ? (
              <form
                method="post"
                action={`${roleHref(model.id)}/trials`}
                encType="multipart/form-data"
                data-form="trial"
              >
                <button type="submit" className="btn primary">
                  {latest ? '重跑试单' : '跑试单'}
                </button>
              </form>
            ) : null}
          </section>

          <ExperienceSection model={model} />

          <SameUserNotice />

          <details className="cancel-task" data-section="remove">
            <summary>删除这个角色</summary>
            <p>
              删除会撤销它的全部凭据；它手里的任务不会自动放回，删除后会列出来请你安排。它没做完的试单会一并结束。
            </p>
            <form
              method="post"
              action={`${roleHref(model.id)}/remove`}
              encType="multipart/form-data"
              data-form="remove"
            >
              <button type="submit" className="btn danger">
                确认删除这个角色
              </button>
            </form>
          </details>
        </main>
      </body>
    </Shell>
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
  <Shell title={error ? '角色已删除，但删除记录没保存好 · Raindown' : '角色已删除 · Raindown'}>
    <body>
      <TopBar current="roles" />
      <main className="task-page" data-removed-role={id}>
        <ErrorBanner error={error} />
        <h1>{error ? `角色 ${id} 已删除，但删除记录没保存好` : `角色 ${id} 已删除`}</h1>
        {error ? null : (
          <p>
            {revoked.length > 0 ? `它的 ${revoked.length} 份凭据都已失效。` : '它没有有效的凭据。'}
            它没做完的试单已经结束。
          </p>
        )}
        <LeftFiles files={files} />
        <AffectedGroups affected={affected} />
        <p>
          <a href="/ui/roles">回到角色列表</a>
        </p>
      </main>
    </body>
  </Shell>
)

/**
 * 签发结果页（D15）：唯一不跳转的成功响应。`secret` 只在真正签发的那一次给出，默认折叠；
 * 同一张表单再次提交时为 null，只写明"这份凭据已签发，明文不再显示"。
 */
export const IssuedPage: FC<{
  id: string
  credential: string
  file: string | null
  secret: string | null
}> = ({ id, credential, file, secret }) => (
  <Shell title={secret ? '凭据已签发 · Raindown' : '凭据已签发过 · Raindown'}>
    <body>
      <TopBar current="roles" />
      <main className="task-page" data-issued={credential}>
        <h1>{secret ? '凭据已签发' : '这份凭据已签发，明文不再显示'}</h1>
        <p>
          凭据编号 <code>{credential}</code>
        </p>
        {file ? (
          <p>
            凭据文件：<code>{file}</code>
          </p>
        ) : null}
        {secret ? (
          <>
            <p>凭据已经存成上面那个文件。配置里只写文件的路径，不用抄明文。</p>
            <p>明文只显示这一次，离开这一页就再也看不到了。</p>
            <details className="secret" data-secret>
              <summary>显示凭据明文（只显示这一次）</summary>
              <pre className="cmd">{secret}</pre>
            </details>
          </>
        ) : (
          <p>
            刷新或重新提交不会再签发一份。签发时已把凭据存成文件。请先回角色页确认这份凭据仍然有效、文件还在，再复制配置。
          </p>
        )}
        <p>
          <a
            className="btn primary"
            href={`${roleHref(id)}?credential=${encodeURIComponent(credential)}#config`}
          >
            {secret ? '下一步：复制工具的配置' : '回角色页查看凭据和配置'}
          </a>
        </p>
      </main>
    </body>
  </Shell>
)

/** 同一张签发表单的第一次还没结束时（202）：结果未定，不显示凭据编号、不说已签发、不给配置入口。 */
export const IssuingPage: FC<{ id: string }> = ({ id }) => (
  <Shell title="正在签发 · Raindown">
    <body>
      <TopBar current="roles" />
      <main className="task-page" data-issuing>
        <h1>正在签发，结果还没确定</h1>
        <p>
          这张表单上一次提交的签发还在处理，请不要重复提交。稍等一会儿，回到角色页看凭据列表里有没有新的一份。
        </p>
        <p>
          <a href={roleHref(id)}>回到角色页</a>
        </p>
      </main>
    </body>
  </Shell>
)

/** 试单结果页（不自动刷新：进行中给"刷新查看进度"，结束后引导回角色页）。 */
export const TrialPage: FC<{
  id: string
  /** 角色的显示名；读不到时只写标识。 */
  name: string | null
  /** 角色详情页还在吗；删除之后旧试单页仍能看，但"回去"要指向角色列表。 */
  roleFound: boolean
  trial: ShowRoleTrialData
  prompt: string | null
  stopped: string | null
  /** 这一轮已经不可能接上（领取用的凭据撤销了）：主操作是回角色页重跑。 */
  mustRerun: boolean
  now: number
}> = ({ id, name, roleFound, trial, prompt, stopped, mustRerun, now }) => {
  const ended = trialEnded(trial)
  const home = roleFound ? roleHref(id) : '/ui/roles'
  const homeText = roleFound ? '回到角色页' : '回到角色列表'
  const refresh = `${roleHref(id)}/trials/${encodeURIComponent(trial.run_id)}`
  return (
    <Shell title="试单 · Raindown">
      <body>
        <TopBar current="roles" />
        <main className="task-page" data-trial-page={trial.run_id}>
          <h1>{name && name !== id ? `${name}（${id}）的试单` : `角色 ${id} 的试单`}</h1>
          {stopped ? (
            <p className="page-notice" role="status" data-trial-stopped>
              {stopped}
            </p>
          ) : null}
          {prompt ? (
            <>
              <p>把下面这段话原样发给工具，等它做完再回来刷新：</p>
              <pre className="cmd" data-trial-prompt>
                {prompt}
              </pre>
            </>
          ) : null}
          <TrialResult trial={trial} now={now} roleLink={roleFound ? roleHref(id) : null} />
          <p>
            {ended || mustRerun ? (
              <>
                <a className="btn primary" href={home}>
                  {homeText}
                </a>
                {mustRerun && !ended ? (
                  <>
                    {' '}
                    <a href={refresh}>刷新查看进度</a>
                  </>
                ) : null}
              </>
            ) : (
              <>
                <a className="btn primary" href={refresh}>
                  刷新查看进度
                </a>{' '}
                <a href={home}>{homeText}</a>
              </>
            )}
          </p>
        </main>
      </body>
    </Shell>
  )
}
