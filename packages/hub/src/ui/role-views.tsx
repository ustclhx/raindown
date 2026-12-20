/** @jsxImportSource hono/jsx */
import type {
  AffectedGroup,
  AffectedTasksView,
  AgentConfig,
  AgentTool,
  PrincipalKind,
  RoleCredentialView,
  ShowRoleTrialData,
  TrialCapability,
} from '@raindown/core'
import type { FC } from 'hono/jsx'
import { AbsoluteTime, Shell, Time } from './page.tsx'
import { ErrorBanner, type PageError, STATUS_LABEL, TopBar, taskHref } from './task-views.tsx'

/**
 * 角色页、接入向导、签发结果页与试单页的模板（add-role-claims 第 10A 节，D14、D15）。
 *
 * 只用 Hono JSX 的默认转义输出动态文字，不写内联脚本和内联样式；模型里的文字已在路由中遮蔽过。
 * 排版沿用现有样式，细排版留给第 10B 节。这里的"角色"只指能领任务的身份（D1）。
 */

// ---------- 公共部分 ----------

const roleHref = (id: string) => `/ui/roles/${encodeURIComponent(id)}`

export const KIND_TEXT: Record<PrincipalKind, string> = {
  human: '人带着的 AI 工具（代你交结果）',
  automated: '自动化的 AI 工具（自己交结果）',
}
const CAPABILITY_TEXT: Record<string, string> = { task_create: '建交付任务' }

const TOOL_TEXT: Record<AgentTool, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  agy: 'Antigravity',
}

/** 同一系统用户的说明（D14，PRD §11.2）：向导与角色详情页都写。 */
const SameUserNotice: FC = () => (
  <section class="notice" data-section="same-user">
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
}

/** 字段旁的问题：键是表单项（id、name、kind、workspaces、can、claim_minutes），其余放在表单顶部。 */
export type FieldProblems = Map<string, string[]>

const Problems: FC<{ list: string[] | undefined }> = ({ list }) =>
  list && list.length > 0 ? (
    <ul class="field-problems" role="alert">
      {list.map((p) => (
        <li>{p}</li>
      ))}
    </ul>
  ) : null

/** 改了权限之后的提醒：保存成功的提示条和表单里的说明共用。 */
const PERMISSION_NOTE = '权限立即生效。已经接好的工具要关掉重开，才会看到新增或去掉的功能。'

const RoleFields: FC<{
  values: RoleFormValues
  workspaces: string[]
  problems: FieldProblems
  withId: boolean
  /** 已经签发过凭据或用凭据做过任务：类别不能再改。 */
  kindLocked?: boolean
}> = ({ values, workspaces, problems, withId, kindLocked = false }) => {
  const known = new Set(workspaces)
  // 角色文件里有、但现在没登记的项目也列出来（选中），免得保存时悄悄丢掉。
  const all = [...workspaces, ...values.workspaces.filter((w) => !known.has(w))]
  return (
    <>
      <Problems list={problems.get('')} />
      {withId ? (
        <div class="form-field" data-field="id">
          <label for="r-id">标识（建好后不能改）</label>
          <p class="help">2–24 个小写字母、数字或连字符，以字母开头，例如 writer 或 review-bot。</p>
          <input id="r-id" name="id" value={values.id} required maxlength={24} />
          <Problems list={problems.get('id')} />
        </div>
      ) : null}
      <div class="form-field" data-field="name">
        <label for="r-name">名字（最多 40 个字）</label>
        <input id="r-name" name="name" value={values.name} required />
        <Problems list={problems.get('name')} />
      </div>
      <fieldset class="form-field" data-field="kind">
        <legend>类别</legend>
        {(['human', 'automated'] as const).map((k) => (
          <label for={`r-kind-${k}`}>
            <input
              type="radio"
              id={`r-kind-${k}`}
              name="kind"
              value={k}
              checked={values.kind === k}
              disabled={kindLocked}
            />
            {KIND_TEXT[k]}
          </label>
        ))}
        <p class="help">
          {kindLocked
            ? '这个角色已经签发过凭据或用凭据做过任务，类别不能再改。要换类别，请另建一个角色。'
            : '签发过凭据或用凭据做过任务之后，类别就不能再改。'}
        </p>
        <Problems list={problems.get('kind')} />
      </fieldset>
      <fieldset class="form-field" data-field="workspaces">
        <legend>能进哪些项目</legend>
        {all.length === 0 ? (
          <p class="empty-note">
            还没有项目。网页上不能新建项目，要先在数据目录的 config/workspaces 文件夹里创建。
          </p>
        ) : null}
        {all.map((ws, i) => (
          <label for={`r-ws-${i}`}>
            <input
              type="checkbox"
              id={`r-ws-${i}`}
              name="workspaces"
              value={ws}
              checked={values.workspaces.includes(ws)}
            />
            {ws}
          </label>
        ))}
        <Problems list={problems.get('workspaces')} />
      </fieldset>
      <fieldset class="form-field" data-field="can">
        <legend>另外能做什么</legend>
        <label for="r-can-task_create">
          <input
            type="checkbox"
            id="r-can-task_create"
            name="can"
            value="task_create"
            checked={values.can.includes('task_create')}
          />
          {CAPABILITY_TEXT.task_create}
        </label>
        {withId ? null : <p class="help">{PERMISSION_NOTE}</p>}
        <Problems list={problems.get('can')} />
      </fieldset>
      <div class="form-field" data-field="claim_minutes">
        <label for="r-minutes">领取时长（分钟）</label>
        <p class="help">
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
          value={values.claim_minutes}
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
  verifying: '等验收',
  expired: '已到期，等你安排',
  assigned: '已指给它、还没人领的',
}

/** 删除、撤销最后一份凭据、缩小范围之后，它手里的普通任务按组列出（空组服务已去掉）。 */
export const AffectedGroups: FC<{ affected: AffectedTasksView }> = ({ affected }) =>
  affected.length === 0 ? (
    <p class="empty-note" data-affected="none">
      这次操作完成时，没有需要另行安排的任务。
    </p>
  ) : (
    <section class="affected" data-section="affected">
      <h2>操作当时需要安排的任务</h2>
      <p>
        Raindown
        不会自动放回或改派这些任务。这份清单不会随刷新更新。请到任务页查看当前状态，再决定是否换手。
      </p>
      {affected.map((g) => (
        <div class="affected-group" data-group={g.group}>
          <h3>
            {GROUP_TEXT[g.group]}
            <span class="count">{g.tasks.length}</span>
          </h3>
          <ul>
            {g.tasks.map((t) => (
              <li data-affected-task={t.id}>
                <a href={taskHref(t.id)}>{t.goal}</a>
                <span class="meta">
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
                  <a class="btn small secondary" href={`${taskHref(t.id)}#handoff`}>
                    去任务页改派
                  </a>
                ) : g.actions.length > 0 ? (
                  <a class="btn small secondary" href={`${taskHref(t.id)}#handoff`}>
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
    <div class="page-error" role="alert" data-files-not-removed>
      <p>凭据已经全部失效。操作时，下面这些凭据文件没能删掉，请确认它们还在的话手动删除：</p>
      <ul>
        {files.map((f) => (
          <li>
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

export const RolesPage: FC<{ roles: RoleListItem[]; now: number }> = ({ roles, now }) => (
  <Shell title="角色 · Raindown">
    <body>
      <TopBar current="roles" />
      <main class="task-page roles-page">
        <h1>角色</h1>
        <p>
          角色是能领交付任务的身份。新建一个角色、接到本机的 AI
          工具上，它就能以这个身份领任务、交结果单。
        </p>
        <p>
          <a class="btn primary" href="/ui/roles/new/start" data-action="wizard">
            新建角色
          </a>
        </p>
        {roles.length === 0 ? (
          <p class="empty-note">还没有角色。点上面的“新建角色”，接好第一个工具。</p>
        ) : null}
        <ul class="role-list">
          {roles.map((r) => (
            <li data-role-id={r.id}>
              <a href={roleHref(r.id)}>{r.name ?? r.id}</a>
              <span class="meta">
                {[
                  r.kind ? KIND_TEXT[r.kind] : null,
                  r.workspaces.length > 0 ? `项目 ${r.workspaces.join('、')}` : null,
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
                <p class="field-problems" data-role-problems>
                  角色文件有问题，暂时不能用：{r.problems.join('；')}
                </p>
              ) : null}
            </li>
          ))}
        </ul>
      </main>
    </body>
  </Shell>
)

// ---------- 向导第 ① 步 ----------

export interface WizardModel {
  values: RoleFormValues
  workspaces: string[]
  error: PageError | null
  problems: FieldProblems
}

const STEPS = ['基本设置', '预览', '凭据与配置', '跑试单', '看结果'] as const

const Steps: FC<{ current: number }> = ({ current }) => (
  <ol class="wizard-steps" data-wizard-step={String(current)}>
    {STEPS.map((s, i) => (
      <li aria-current={i + 1 === current ? 'step' : undefined}>{s}</li>
    ))}
  </ol>
)

export const WizardPage: FC<{ model: WizardModel }> = ({ model }) => (
  <Shell title="新建角色 · Raindown">
    <body>
      <TopBar current="roles" />
      <main class="task-page wizard-page">
        <ErrorBanner error={model.error} />
        <h1>新建角色</h1>
        <Steps current={1} />
        <SameUserNotice />
        <form
          method="post"
          action="/ui/roles"
          enctype="multipart/form-data"
          class="task-form"
          data-form="role-create"
        >
          <RoleFields
            values={model.values}
            workspaces={model.workspaces}
            problems={model.problems}
            withId
          />
          <button type="submit" class="btn primary">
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
  | { kind: 'edited'; affected: AffectedTasksView }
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
  tool: AgentTool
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
  workspaces: string[]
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
  trial: TrialModel
  result: RoleResult | null
  now: number
}

const CredentialList: FC<{ model: RoleDetailModel }> = ({ model }) => (
  <ul class="credentials">
    {model.credentials.map((c) => (
      <li data-credential-id={c.id} data-state={c.revoked_at === null ? 'active' : 'revoked'}>
        <p class="cred-head">
          <code>{c.id}</code>{' '}
          {c.revoked_at === null ? (
            <strong class="cred-state">
              {model.problems.length > 0 ? '未撤销，暂时不能用' : '有效'}
            </strong>
          ) : (
            <strong class="cred-state">
              已撤销（
              <Time iso={c.revoked_at} now={model.now} />）
            </strong>
          )}
        </p>
        <span class="meta">
          {c.delegate ? '代交凭据' : '角色凭据'} · 签发于 <Time iso={c.issued_at} now={model.now} />
          {c.note ? ` · 备注：${c.note}` : ''} · 最近使用：
          {c.last_used_at ? <Time iso={c.last_used_at} now={model.now} /> : '还没用过'}
        </span>
        {c.file ? (
          <p class="path">
            凭据文件：<code>{c.file}</code>
          </p>
        ) : null}
        {c.revoked_at === null ? (
          <details class="cancel-task" data-section="revoke-credential">
            <summary>撤销这份凭据</summary>
            <p>
              撤销后，用这份凭据的工具下一次调用就会被拒绝，不能恢复；要再接上，需要重新签发并重新配置。
            </p>
            <form
              method="post"
              action={`${roleHref(model.id)}/credentials/${encodeURIComponent(c.id)}/revoke`}
              enctype="multipart/form-data"
              data-form="revoke"
            >
              <button type="submit" class="btn small danger">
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
  task_create: '建任务',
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
export const TrialResult: FC<{ trial: ShowRoleTrialData; now: number }> = ({ trial, now }) => {
  const ended = trialEnded(trial)
  return (
    <div class="trial-result" data-trial-run={trial.run_id}>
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
      <ol class="trial-steps">
        {(Object.keys(STEP_TEXT) as (keyof ShowRoleTrialData['steps'])[]).map((k) => {
          const step = trial.steps[k]
          return (
            <li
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
      <ul class="capabilities">
        {trial.capabilities.map((c) => (
          <li data-capability={c.name} data-state={c.state}>
            {CAPABILITY_LABEL[c.name]}：
            {c.state === 'not_passed' && !ended ? '等待验证' : CAPABILITY_STATE[c.state]}
          </li>
        ))}
      </ul>
      {ended ? null : (
        <p class="fine">以上是打开页面这一刻的情况，不会自动更新。要看最新的，请刷新。</p>
      )}
    </div>
  )
}

const configHref = (
  id: string,
  tool: AgentTool,
  credential: string | null,
  service: string | null,
) =>
  `${roleHref(id)}?tool=${tool}${credential !== null ? `&credential=${encodeURIComponent(credential)}` : ''}${service ? `&service=${encodeURIComponent(service)}` : ''}#config`

const ConfigSection: FC<{ model: RoleDetailModel }> = ({ model }) => {
  const cfg = model.config
  return (
    <section class="config" id="config" data-section="config">
      <h2>复制工具的配置</h2>
      <nav class="layout-switch" aria-label="选工具">
        {(['claude', 'codex', 'agy'] as const).map((t) => (
          <a
            href={configHref(model.id, t, cfg.link_credential, cfg.link_service)}
            data-tool={t}
            aria-current={t === cfg.tool ? 'true' : undefined}
          >
            {TOOL_TEXT[t]}
          </a>
        ))}
      </nav>
      {cfg.credentials.length === 0 ? (
        <p class="empty-note">先在上面签发一份凭据，这里才能生成配置。</p>
      ) : (
        <>
          <form method="get" action={roleHref(model.id)} class="task-form" data-form="config">
            <input type="hidden" name="tool" value={cfg.tool} />
            <label for="cfg-credential">用哪份凭据</label>
            <select id="cfg-credential" name="credential" required>
              {cfg.credential === null ? (
                <option value="" selected>
                  请选一份凭据
                </option>
              ) : null}
              {cfg.credentials.map((c) => (
                <option value={c} selected={c === cfg.credential}>
                  {c}
                </option>
              ))}
            </select>
            <label for="cfg-service">服务名（同一个工具里接多个角色时换一个）</label>
            <input id="cfg-service" name="service" value={cfg.service} maxlength={16} />
            <button type="submit" class="btn small secondary">
              更新下面的配置
            </button>
          </form>
          {cfg.error ? (
            <p class="field-problems" role="alert" data-config-error>
              {cfg.error}
            </p>
          ) : null}
          {cfg.result ? (
            <div class="config-blocks" data-config-tool={cfg.result.tool}>
              {cfg.result.blocks.map((b) => (
                <div class="config-block">
                  <h3>{b.title}</h3>
                  <pre class="cmd">{b.text}</pre>
                </div>
              ))}
              <ul class="config-notes">
                {cfg.result.notes.map((n) => (
                  <li>{n}</li>
                ))}
              </ul>
              <p class="fine">
                这里只是生成文字，Raindown 不会改任何工具的配置文件，请自己复制过去。
              </p>
            </div>
          ) : null}
        </>
      )}
    </section>
  )
}

/**
 * 向导高亮的一步，按这个顺序取第一个成立的：
 * 已有结束的试单结果→5（即使地址里指定了配置，也以它为准）；地址里带了凭据参数、即指定了要看哪份配置→3
 * （手选旧编号、无效编号、空串都算，不表示刚签发过）；至少有一份未撤销的凭据→4；否则→3。
 */
const currentStep = (model: RoleDetailModel): number => {
  const latest = model.trial.latest
  if (latest && trialEnded(latest)) return 5
  if (model.config.asked) return 3
  return model.credentials.some((c) => !c.revoked_at) ? 4 : 3
}

export const RoleDetailPage: FC<{ model: RoleDetailModel }> = ({ model }) => {
  const title = model.name ?? model.id
  const latest = model.trial.latest
  return (
    <Shell title={`${title} · 角色 · Raindown`}>
      <body>
        <TopBar current="roles" />
        <main class="task-page role-page" data-role-id={model.id}>
          <ErrorBanner error={model.revokeRetry ? null : model.error} />
          {model.revokeRetry ? (
            <div class="page-error" role="alert" data-revoke-retry={model.revokeRetry.credential}>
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
                enctype="multipart/form-data"
                data-form="revoke-retry"
              >
                <input type="hidden" name="retry" value="1" />
                <button type="submit" class="btn danger">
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
              <p class="page-notice" role="status" data-revoked={model.result.credential}>
                凭据 {model.result.credential} 已撤销，用它的工具下一次调用就会被拒绝。
              </p>
            ) : (
              <div class="page-error" role="alert" data-revoked={model.result.credential}>
                <p>
                  凭据 {model.result.credential}{' '}
                  已失效，用它的工具下一次调用就会被拒绝；撤销时凭据文件没能删掉，请确认它还在的话手动删除：
                  <code>{model.result.file.path}</code>
                </p>
              </div>
            )
          ) : null}
          {model.result?.kind === 'edited' ? (
            <p class="page-notice" role="status" data-edited>
              已保存。{PERMISSION_NOTE}
            </p>
          ) : null}
          {model.result ? <AffectedGroups affected={model.result.affected} /> : null}
          <h1>{title}</h1>
          <p class="sid">
            角色标识 <code>{model.id}</code>
            {model.kind ? ` · ${KIND_TEXT[model.kind]}` : ''}
          </p>
          {model.problems.length > 0 ? (
            <div class="page-error" role="alert" data-role-problems>
              <p>角色文件有问题，这个角色暂时不能用。请按下面改好：</p>
              <ul>
                {model.problems.map((p) => (
                  <li>{p}</li>
                ))}
              </ul>
            </div>
          ) : null}
          <Steps current={currentStep(model)} />

          <section class="scope" data-section="scope">
            <h2>① 基本设置</h2>
            <form
              method="post"
              action={roleHref(model.id)}
              enctype="multipart/form-data"
              class="task-form"
              data-form="role-edit"
            >
              <RoleFields
                values={model.values}
                workspaces={model.workspaces}
                problems={model.editProblems}
                withId={false}
                kindLocked={model.kindLocked}
              />
              <button type="submit" class="btn primary">
                保存
              </button>
            </form>
          </section>

          {model.preview ? (
            <section class="preview" data-section="preview">
              <h2>② 预览：它实际会看到什么</h2>
              <h3>能看到的范围</h3>
              <ul data-preview-scope>
                <li>项目：{model.preview.workspaces.join('、')}</li>
                <li>
                  另外能做什么：
                  {model.preview.can.length > 0
                    ? model.preview.can.map((c) => CAPABILITY_TEXT[c] ?? c).join('、')
                    : '没有'}
                </li>
                <li>领取时长：{model.preview.claim_minutes} 分钟</li>
                <li>看不到别的项目的任务和知识，也看不到工作日志。</li>
              </ul>
              <h3>接好后，AI 工具里会看到这些功能</h3>
              <ul class="preview-tools">
                {model.preview.tools.map((t) => (
                  <li data-tool-name={t.name}>
                    <code>{t.name}</code>
                    <p class="tool-description">{t.description}</p>
                  </li>
                ))}
              </ul>
              {model.preview.brief !== null ? (
                <>
                  <p data-brief-bytes={String(model.preview.bytes)}>
                    它读一张任务时拿到的说明就是下面这个样子（样例 {model.preview.bytes} 字节，上限
                    8192 字节）。样例只在这里显示，没有建任何任务。
                  </p>
                  <details class="sample">
                    <summary>展开查看样例任务说明</summary>
                    <pre class="cmd" data-sample-brief>
                      {model.preview.brief}
                    </pre>
                  </details>
                </>
              ) : (
                <p class="empty-note">样例生成不出来（这个项目里还没有可用的交付约定）。</p>
              )}
            </section>
          ) : null}

          <section class="credentials-section" data-section="credentials">
            <h2>③ 凭据</h2>
            <p>
              工具靠凭据文件证明自己是这个角色。明文只在签发成功后显示一次，配置里只写文件的路径。同一个角色的几份凭据共用这个角色的权限和领取。
            </p>
            {model.credentials.length === 0 ? <p class="empty-note">还没有签发过凭据</p> : null}
            <CredentialList model={model} />
            {model.problems.length === 0 ? (
              <form
                method="post"
                action={`${roleHref(model.id)}/credentials`}
                enctype="multipart/form-data"
                class="task-form"
                data-form="issue"
              >
                <input type="hidden" name="_once" value={model.once} />
                <label for="cred-note">备注（可不填，例如给哪个工具用）</label>
                <input id="cred-note" name="note" maxlength={200} value={model.issueNote} />
                <button type="submit" class="btn primary">
                  签发一份凭据
                </button>
              </form>
            ) : null}
          </section>

          {model.problems.length === 0 ? <ConfigSection model={model} /> : null}

          <section class="trials" data-section="trials">
            <h2>④ 跑试单、⑤ 看结果</h2>
            <p>
              试单会建两张任务：一张指给它，一张故意不让它看。看它能不能领取、查看、被拒绝、交结果；领取和交结果要用同一份凭据。只有实测通过的能力，才会写“实测通过”。
            </p>
            {latest ? (
              <>
                {model.trial.stopped ? (
                  <p class="page-notice" role="status" data-trial-stopped>
                    {model.trial.stopped}
                  </p>
                ) : null}
                {model.trial.prompt ? (
                  <>
                    <p>把下面这段话原样发给工具，等它做完再回来刷新：</p>
                    <pre class="cmd" data-trial-prompt>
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
              <p class="empty-note">还没跑过试单。</p>
            )}
            {model.problems.length === 0 ? (
              <form
                method="post"
                action={`${roleHref(model.id)}/trials`}
                enctype="multipart/form-data"
                data-form="trial"
              >
                <button type="submit" class="btn primary">
                  {latest ? '重跑试单' : '跑试单'}
                </button>
              </form>
            ) : null}
          </section>

          <SameUserNotice />

          <details class="cancel-task" data-section="remove">
            <summary>删除这个角色</summary>
            <p>
              删除会撤销它的全部凭据；它手里的任务不会自动放回，删除后会列出来请你安排。它没做完的试单会一并结束。
            </p>
            <form
              method="post"
              action={`${roleHref(model.id)}/remove`}
              enctype="multipart/form-data"
              data-form="remove"
            >
              <button type="submit" class="btn danger">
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
      <main class="task-page" data-removed-role={id}>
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
      <main class="task-page" data-issued={credential}>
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
            <details class="secret" data-secret>
              <summary>显示凭据明文（只显示这一次）</summary>
              <pre class="cmd">{secret}</pre>
            </details>
          </>
        ) : (
          <p>
            刷新或重新提交不会再签发一份。签发时已把凭据存成文件。请先回角色页确认这份凭据仍然有效、文件还在，再复制配置。
          </p>
        )}
        <p>
          <a
            class="btn primary"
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
      <main class="task-page" data-issuing>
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
        <main class="task-page" data-trial-page={trial.run_id}>
          <h1>{name && name !== id ? `${name}（${id}）的试单` : `角色 ${id} 的试单`}</h1>
          {stopped ? (
            <p class="page-notice" role="status" data-trial-stopped>
              {stopped}
            </p>
          ) : null}
          {prompt ? (
            <>
              <p>把下面这段话原样发给工具，等它做完再回来刷新：</p>
              <pre class="cmd" data-trial-prompt>
                {prompt}
              </pre>
            </>
          ) : null}
          <TrialResult trial={trial} now={now} />
          <p>
            {ended || mustRerun ? (
              <>
                <a class="btn primary" href={home}>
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
                <a class="btn primary" href={refresh}>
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
