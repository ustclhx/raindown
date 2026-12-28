import { randomBytes } from 'node:crypto'
import { resolve } from 'node:path'
import {
  type AffectedTasksView,
  AGENT_SERVICE_RE,
  AGENT_TOOLS,
  type AgentConnect,
  boardColumn,
  CHECKERS,
  DEFAULT_AGENT_SERVICE,
  type EditRoleRequest,
  hideSecrets,
  isNumericLoopbackHost,
  isTerminalStatus,
  isWakeSecretUrl,
  jsonBytes,
  LOCAL_COMMAND_ARGS_MAX,
  listDeliverables,
  loadDeliverable,
  localDate,
  MAX_ACTIVE_DEFAULT,
  MAX_ACTIVE_MAX,
  MAX_ACTIVE_MIN,
  MISCONFIGURED_TEXT,
  NETWORK_AGENT_TOOLS,
  NETWORK_ENTRY_PATH,
  type NetworkAgentTool,
  operations,
  PICKUP_MINUTES_MAX,
  PICKUP_MINUTES_MIN,
  PRINCIPAL_WORKSPACES_MAX,
  type Principal,
  parseWakeUrl,
  policyVersion,
  READS_EXTERNAL_ACT_MESSAGE,
  type RegisteredSecrets,
  type Result,
  type RoleSummaryView,
  type RoleWakeView,
  RULE_FIXED_LIMITS,
  raindownLaunch,
  readPrincipal,
  renderAgentConfig,
  roleSessionToolDescriptions,
  roleSessionToolNames,
  ruleConfigProblems,
  ruleFilesSync,
  ruleIfText,
  ruleThenText,
  ruleWhenText,
  type SecretsOptions,
  type ShowRoleTrialData,
  trialPrompt,
  UNAVAILABLE_KNOWLEDGE,
  UNRECORDED_CHECK,
  WAKE_BODY_DEFAULT,
  WAKE_HEADERS_MAX,
  type WakeConfig,
  type WakeSecretsStatusData,
  wakeAddressProblem,
  wakeSecretPath,
  wakeSecretRefs,
  wakeTestHint,
  withWakeSecrets,
} from '@raindown/core'
import type { Context, Hono } from 'hono'
import type { WakeTestResult } from '../app.ts'
import type { ConnectService } from '../connect/types.ts'
import { statusOf } from '../ledger/routes.ts'
import { type LedgerStore, openLedger } from '../ledger/store.ts'
import { readTaskStage } from '../ledger/task-stage.ts'
import { roleBriefOf, roleExperienceOf } from '../ledger/tasks.ts'
import type { PrincipalService } from '../principals/service.ts'
import type { TrialContinuation, TrialService } from '../principals/trial.ts'
import { redactDeep } from '../secrets/redactor.ts'
import type { BotsSectionModel } from './bot-views.tsx'
import { clientName, connectHref, HEADER_NOTE, pendingItems } from './connect-parts.tsx'
import { deliverableLabels } from './deliverable-label.ts'
import { friendlyMessage } from './error-text.ts'
import {
  type FormValues,
  formValue,
  issueOnce,
  readLimitedForm,
  SMALL_FORM_MAX_BYTES,
  TOO_LARGE,
} from './forms.ts'
import { loadProjectNames, type ProjectNames } from './project-names.ts'
import {
  type AutomationModel,
  type ConfigModel,
  type FieldProblems,
  HELD_STATUSES,
  type HeaderTrial,
  type HeldTask,
  IssuedPage,
  IssuingPage,
  type LoginRow,
  type PreviewModel,
  READS_EXTERNAL_BOTH_REJECTED,
  RemovedPage,
  type RevokeRetry,
  type RoleDetailModel,
  RoleDetailPage,
  type RoleFormValues,
  type RoleListItem,
  type RoleResult,
  RolesPage,
  roleHref,
  type ShownWake,
  TrialPage,
  type TrialSummary,
  trialEnded,
  trialHref,
  type WakeFormValues,
  type WakeModel,
  type WakeSecretState,
  WizardPage,
  type WizardStep,
} from './role-views.tsx'
import type { UiGate } from './task-routes.tsx'
import { MessagePage, type PageError } from './task-shared.tsx'
import { webWording } from './wording.tsx'

/**
 * 角色页、接入向导、签发、撤销、删除与试单的网页入口（add-role-claims 第 10A 节，D14、D15）。
 *
 * - 每个路由自己查会话；每个 `POST` 先查同源，再查会话，最后读表单（有硬上限）；
 * - 网页不自己做业务裁决：建改删、签发、撤销、试单一律调角色服务与试单服务（与接口、命令行同一份）；
 * - 成功 303 回到页面；只有签发是例外：直接返回一次性结果页（不缓存），明文不进任何跳转地址。
 *   签发表单带一次性随机值，同一个值再提交（刷新、后退重发）不再签发、也不再显示明文；
 * - 删除、撤销、缩小范围的结果（受影响的任务、没删掉的凭据文件）由服务返回，存成一次性的结果编号，
 *   303 回页面时按编号取出显示，不放进地址；
 * - 预览不改任何状态：样例任务说明在一个只在内存里的临时账本上生成，用完即关。
 */

export interface RolePagesDeps {
  principals: PrincipalService
  trials: TrialService
  ledger: Pick<
    LedgerStore,
    | 'roleLatestTrialRun'
    | 'credentialLatestTrialRun'
    | 'credentialPassedTrial'
    | 'automationDay'
    | 'roleExperienceRows'
    | 'taskSubmissions'
    | 'roleHeldTasks'
    | 'taskEvents'
    | 'taskObservation'
  >
  home: string
  registeredSecrets: RegisteredSecrets
  now: () => number
  settle?: () => Promise<void>
  /** 中枢实际监听的端口：网络入口地址按它给出；还没监听时为 undefined。 */
  port: () => number | undefined
  /**
   * 试一次叫醒（add-bot-access D12）：与 `/v1/roles/:id/wake-test` 同一个发送入口，与自动发送共用占位。
   * 不提供时按钮的提交返回"没有接上叫醒发送"。
   */
  wakeTest?: (role: string) => Promise<WakeTestResult>
  /** 叫醒引用的密钥诊断（本人视图 `wake_secrets` 的同一个计算）；不提供时不显示缺少密钥的提示。 */
  wakeSecrets?: (refs: readonly { role: string; path: string }[]) => WakeSecretsStatusData
  /** 角色页下方"bot 的存档"一节（add-bot-archive D10）；不提供时不显示。 */
  botsSection?: () => Promise<BotsSectionModel>
  /** 工作流接上了：角色页多“用的模型”一项（add-flows D12），它只给工作流用。 */
  flows?: boolean
  /** 登录接入（add-bot-connect）：申请的入口、登录的连接、断开全部；不提供时不显示。 */
  connect?: ConnectService
  /** 密钥库的注入点（测试用）：网页上填的地址和密钥由 `withWakeSecrets` 存进去（add-bot-connect D15）。 */
  secretsOptions?: SecretsOptions
  /** 密钥库里这个位置现在的值，只用来取通知地址的主机名；不提供或取不到时只写“已设置”。 */
  secret?: (path: string) => string | null | undefined
}

type Failure = Extract<Result<unknown>, { ok: false }>['error']
type ShowRoleWake = RoleWakeView | null
/** 编辑请求里的叫醒选项（操作输入的字段名，由服务里的 applyWakeEdit 组装）。 */
type WakeInput = Pick<
  EditRoleRequest,
  | 'wake_url'
  | 'wake_auth'
  | 'wake_no_auth'
  | 'wake_command'
  | 'wake_arg'
  | 'wake_self'
  | 'wake_headers'
  | 'wake_body'
  | 'pickup_minutes'
>

/** 一次性结果最多留多少条、留多久。 */
const RESULTS_MAX = 64
const RESULT_TTL_MS = 30 * 60_000

/** 表单项 → 页面上的叫法（问题路径不原样显示英文字段名）。 */
const KIND_MISMATCH_LIST_TEXT = '文件里的类别与已锁定的类别不一致，请打开角色页查看。'
const KIND_ISSUE_TEXT = '这次没有签发凭据。请先把角色类别恢复为原来的类别。'
const KIND_CHOICE_HINT = '请在两种类别里选一种。'
const FIELD_KEYS = [
  'id',
  'name',
  'kind',
  'workspaces',
  'can',
  'claim_minutes',
  'reads_external',
  'max_active',
  'model',
] as const
/** 修改表单认得的项：没有 reads_external（建好后不能改，D11）。 */
const ROLE_FORM_FIELDS = new Set<string>(FIELD_KEYS.filter((k) => k !== 'reads_external'))
/** 新建表单另认"能读外部内容"；同时几张和用的模型建好以后再填。 */
const ROLE_CREATE_FORM_FIELDS = new Set<string>(
  FIELD_KEYS.filter((k) => k !== 'max_active' && k !== 'model'),
)
/** 角色表单每个选中的项目单占一项：项目上限再留出标识、名字、类别、能力、领取时长、同时几张和模型。 */
const ROLE_FORM_PARTS_MAX = PRINCIPAL_WORKSPACES_MAX + 7
const CLAIM_MINUTES_HINT = '领取时长要在 5 分钟到 7 天（10080 分钟）之间，填整数分钟'
const MAX_ACTIVE_HINT = `同时几张要在 ${MAX_ACTIVE_MIN} 到 ${MAX_ACTIVE_MAX} 之间，填整数`

/**
 * 修改表单里改叫醒方式的部件（D7）：方式、地址、鉴权（选不带或带引用）、引用、程序、等待时长 6 个固定部件，
 * 加 15 个参数，再加 8 行请求头（名字和值）和正文样板。旧页面的表单没有这些项时，叫醒方式保持不变。
 */
const WAKE_FORM_FIELDS = [
  'wake_mode',
  'wake_url',
  'wake_auth_kind',
  'wake_auth',
  'wake_command',
  'wake_arg',
  'wake_header_name',
  'wake_header_value',
  'wake_body',
  'pickup_minutes',
] as const
const WAKE_MODES = ['keep', 'self', 'url', 'command', 'minutes'] as const
type WakeMode = (typeof WAKE_MODES)[number]
/** 修改表单的项数上限：角色表单再加叫醒的部件（7 个固定部件、15 个参数、每行请求头两格）。 */
const ROLE_EDIT_FORM_PARTS_MAX =
  ROLE_FORM_PARTS_MAX + 7 + LOCAL_COMMAND_ARGS_MAX + 2 * WAKE_HEADERS_MAX
const PICKUP_MINUTES_HINT = `等待时长要在 ${PICKUP_MINUTES_MIN} 到 ${PICKUP_MINUTES_MAX} 分钟之间，填整数分钟`
const emptyWakeForm = (): WakeFormValues => ({
  mode: 'keep',
  url: '',
  auth_kind: '',
  auth: '',
  command: '',
  args: [],
  headers: null,
  body: null,
  pickup_minutes: '',
})

/**
 * 叫醒的问题说明换成表单上的叫法：服务与编辑函数的说明写的是文件字段名或命令行选项名。
 * 只替换叫法，说明本身不回显写进来的值。
 */
const wakeWords = (text: string) =>
  webWording(text)
    .replace(/\bauthorization\b/g, '密钥')
    .replace(/\burl\b/g, '地址')
    .replace(/\bcommand\b/g, '命令')

/** 填的值没存进密钥库：角色文件还没动。 */
const STORE_FAILED_TEXT: Record<string, string> = {
  secrets_not_initialized:
    '填的内容没有存下来：密钥库还没有建立。请在终端运行 raindown secrets init，再回来保存。',
  invalid_arguments: '密钥和请求头的值只能用英文字母、数字和符号，不能换行。请改好后再保存。',
}
const STORE_FAILED_OTHER =
  '填的内容没有存下来，原来的设置没有变。请在终端运行 raindown doctor 查看原因，再回来保存。'

/** 存进密钥库的地址，发送时只认 https 或本机数字地址。 */
const STORED_URL_TEXT =
  '地址要以 https:// 开头；接收的程序就在这台电脑上时，可以用 http://127.0.0.1 开头的地址。'

/** 规则问题的路径（`automation.0.when.source`）→ 页面上的哪一项。 */
const RULE_ITEM_TEXT = new Map([
  ['when', '什么时候'],
  ['if', '满足什么'],
  ['then', '做什么'],
  ['per_day', '每天最多'],
])
const ruleItemText = (path: string): string =>
  RULE_ITEM_TEXT.get(path.split('.')[2] ?? '') ?? '整条规则'

/** 预览里的样例任务目标。 */
const SAMPLE_GOAL =
  '（样例）把上周收到的用户反馈整理成一页摘要，列出最常见的三个问题和建议的处理办法'

type Stored =
  | {
      kind: 'removed'
      role: string
      revoked: string[]
      files: string[]
      affected: AffectedTasksView
    }
  | { kind: 'result'; role: string; result: RoleResult }

export function mountRolePages(
  app: Hono,
  deps: RolePagesDeps,
  gate: UiGate,
): {
  /** 给登录接入的连接重跑试一试：表单提交到角色页的试单入口时带的随机值。 */
  trialOnce(role: string, credential: string): string
} {
  // 页面上的动态文字：登记值名单与疑似密钥都换成标记，再交给 JSX 转义（与任务页同一套）。
  const hide = (text: string) => hideSecrets(text, deps.registeredSecrets)
  const hideAll = <T,>(value: T): T => redactDeep(value, hide)
  const shownSecretRef = (ref: string): string => {
    const path = wakeSecretPath(ref)
    return path === null ? hide(ref) : `secret://${hide(path)}`
  }

  /**
   * 叫醒方式给页面看的样子：网址本身可能就能叫醒 bot，路径和参数不进页面，只给域名，存在密钥库里的也一样。
   * "secret://<路径>" 整串会被疑似密钥的规则当成赋值换掉，所以按路径单独过一遍。
   */
  const urlHost = (url: string): string => {
    const path = wakeSecretPath(url)
    const value = path === null ? url : (deps.secret?.(path) ?? '')
    return URL.canParse(value) ? hide(new URL(value).hostname) : ''
  }
  const shownWake = (wake: ShowRoleWake): ShownWake | null => {
    if (wake === null) return null
    if (!('url' in wake)) return hideAll(wake)
    // 正文里有像密钥的内容会被遮住：遮过的不能放进输入框，存回去就坏了。
    const body = wake.body === undefined ? null : hide(wake.body)
    return {
      headers: Object.entries(wake.headers ?? {}).map(([name, value]) => ({
        name: hide(name),
        ...(wakeSecretPath(value) === null
          ? { value: hide(value) }
          : { place: shownSecretRef(value) }),
      })),
      body,
      body_masked: body !== null && body !== wake.body,
      host: urlHost(wake.url),
      authorization: wake.authorization === undefined ? null : shownSecretRef(wake.authorization),
      pickup_minutes: wake.pickup_minutes,
    }
  }

  // ---------- 一次性结果与签发随机值（只在内存里，重启清空） ----------

  const results = new Map<string, { at: number; value: Stored }>()
  const keep = (value: Stored): string => {
    const now = deps.now()
    for (const [k, v] of results) if (now - v.at > RESULT_TTL_MS) results.delete(k)
    while (results.size >= RESULTS_MAX) {
      const oldest = results.keys().next().value
      if (oldest === undefined) break
      results.delete(oldest)
    }
    const ticket = randomBytes(16).toString('hex')
    results.set(ticket, { at: now, value })
    return ticket
  }
  const recall = (ticket: string | undefined, role: string): Stored | null => {
    if (!ticket) return null
    const hit = results.get(ticket)
    if (!hit || hit.value.role !== role || deps.now() - hit.at > RESULT_TTL_MS) return null
    return hit.value
  }

  /** 签发表单的一次性随机值：fresh 还没用；pending 正在签发；done 已签发（记下凭据编号与文件）。 */
  type Once =
    | { role: string; state: 'fresh' | 'pending' | 'failed' }
    | { role: string; state: 'done'; credential: string; file: string | null }
  const onces = new Map<string, Once>()

  /**
   * 试单表单的一次性随机值：同一张表单不管交几次（双击、刷新、后退重发）都只开一轮，后来的等第一次的结果。
   * `seen` 是打开页面时最近的那一轮：之后又开了别的一轮时不能悄悄结束它。
   */
  type TrialOnce = {
    role: string
    seen: string | null
    /** 登录或填请求头接入的：这一轮只给它做（D17）；四步手动填写的为 null。 */
    credential: string | null
    started: ReturnType<TrialService['start']> | null
  }
  const trialOnces = new Map<string, TrialOnce>()
  /** 接入页隔几秒重新打开一次：没用过、情况也没变的沿用原来那个。 */
  const trialOnce = (role: string, credential: string): string => {
    const seen = deps.ledger.roleLatestTrialRun(role)
    for (const [value, o] of trialOnces)
      if (o.role === role && o.credential === credential && o.seen === seen && o.started === null)
        return value
    return issueOnce(trialOnces, { role, seen, credential, started: null })
  }

  // ---------- 公共部分 ----------

  /** 只在确定没写进去时用：打开页面，或写之前就被拒了。 */
  const messagePage = (c: Context, status: number, title: string, error: PageError) =>
    gate.page(
      c,
      <MessagePage current="roles" title={title} error={error} data="unchanged" />,
      status,
    )

  const roleNotFound = (c: Context) =>
    messagePage(c, 404, '找不到这个角色', {
      code: 'role_not_found',
      message: '这个角色不存在，可能已经被删除了。请到“bot 和角色”看看现在有哪些。',
      problems: [],
    })

  /** 有没有能用的凭据：没有就领不了任务，也跑不了试单。 */
  const hasCredential = (credentials: readonly { revoked_at: string | null }[]) =>
    credentials.some((cr) => cr.revoked_at === null)

  /** 列表与详情共用：类别按已锁定的显示；文件里的类别与锁定的不一致时标出冲突。 */
  const kindDisplay = (summary: RoleSummaryView) => {
    const lockedKind = deps.principals.kindEvidence(summary.id)
    const mismatch = !!summary.role && lockedKind !== null && summary.role.kind !== lockedKind
    return { lockedKind, mismatch, kind: lockedKind ?? summary.role?.kind ?? null }
  }

  /** 失败结果转成页面提示：按错误码换成中文说明；查不到时沿用服务的说明（遮蔽后）。 */
  const pageError = (error: Failure): PageError => ({
    code: error.code,
    message: hide(friendlyMessage(error) ?? error.message.split('\n')[0] ?? ''),
    problems: [],
  })

  const projectNames = () => loadProjectNames(deps.home, hide)

  /** 写入口：先查同源，再查会话，通过后才读表单。 */
  const write = (
    path: string,
    handler: (c: Context, form: FormValues) => Promise<Response>,
    maxParts?: number,
  ) =>
    app.post(path, async (c) => {
      if (!gate.sameOrigin(c)) {
        return messagePage(c, 403, '这次操作没有生效', {
          code: 'origin_denied',
          message: friendlyMessage({ code: 'origin_denied', message: '' }) ?? '',
          problems: [],
        })
      }
      if (!gate.authed(c)) return gate.login(c)
      const form = await readLimitedForm(c, SMALL_FORM_MAX_BYTES, maxParts)
      if (!form.ok) {
        const tooLarge =
          (form.error.details as { reason?: string } | undefined)?.reason === TOO_LARGE
        return messagePage(c, tooLarge ? 413 : 400, '没有处理', pageError(form.error))
      }
      return handler(c, form.data)
    })

  /** 地址里带的向导第几步：第 1–5 步在角色页的地址上，第 6 步是试单结果页。没带或写错的按整张角色页出。 */
  const stepOf = (c: Context): WizardStep | null => {
    const step = c.req.query('step') ?? ''
    return /^[1-5]$/.test(step) ? (Number(step) as WizardStep) : null
  }
  /** 成功之后回到哪：在向导里回到那一步，不在就回角色页的那一节；带上一次性结果的编号。 */
  const backTo = (id: string, ticket: string, step: WizardStep | null, anchor = '') => {
    const base = roleHref(id, step)
    return `${base}${step === null ? '?' : '&'}result=${ticket}${step === null ? anchor : ''}`
  }

  /** 手里没结束的任务：状态用看板的分法，受阻的单独标成卡住；要你管的在前。 */
  const heldTasks = (id: string): HeldTask[] =>
    deps.ledger
      .roleHeldTasks(id)
      .map(({ task, due_at }): HeldTask => {
        const stage = readTaskStage(deps.ledger, task)
        const column = boardColumn(task, stage)
        return {
          id: task.id,
          goal: task.contract.goal,
          status: column === 'waiting_you' ? 'waiting' : column === 'todo' ? 'todo' : 'doing',
          workspace: task.workspace,
          due_at,
        }
      })
      .sort((a, b) => HELD_STATUSES.indexOf(a.status) - HELD_STATUSES.indexOf(b.status))

  // ---------- 表单 ↔ 服务 ----------

  const formOf = (form: FormValues): RoleFormValues => ({
    id: (formValue(form, 'id') ?? '').trim(),
    name: formValue(form, 'name') ?? '',
    kind: formValue(form, 'kind') ?? '',
    workspaces: form.get('workspaces') ?? [],
    can: form.get('can') ?? [],
    claim_minutes: (formValue(form, 'claim_minutes') ?? '').trim(),
    reads_external: formValue(form, 'reads_external') === 'yes',
    max_active: (formValue(form, 'max_active') ?? '').trim(),
    model: (formValue(form, 'model') ?? '').trim(),
  })

  /** 表单里的领取时长：空的不填（新建时缺省 120），整数分钟才交给服务；其余在页面上直接提示。 */
  const minutesOf = (text: string): { ok: true; value: number | undefined } | { ok: false } =>
    text === ''
      ? { ok: true, value: undefined }
      : /^\d{1,6}$/.test(text)
        ? { ok: true, value: Number(text) }
        : { ok: false }

  /** 服务报的逐项问题按表单项归位（`workspaces.0` 归到项目），说明已是中文；领取时长统一说清范围。 */
  const fieldProblems = (error: Failure): FieldProblems => {
    const map: FieldProblems = new Map()
    const add = (key: string, text: string) => map.set(key, [...(map.get(key) ?? []), hide(text)])
    if (error.code === 'role_exists') add('id', '已经有一个同样标识的角色了，请换一个标识')
    const problems = (error.details as { problems?: unknown } | undefined)?.problems
    if (Array.isArray(problems)) {
      for (const p of problems) {
        if (p === null || typeof p !== 'object') continue
        const { path, message } = p as { path?: unknown; message?: unknown }
        if (typeof message !== 'string') continue
        const head = typeof path === 'string' ? (path.split(/[.[]/)[0] ?? '') : ''
        // 叫醒方式的问题另放在叫醒表单旁（wakeProblems）。
        if (head === 'wake') continue
        const key = (FIELD_KEYS as readonly string[]).includes(head) ? head : ''
        add(
          key,
          key === 'claim_minutes'
            ? CLAIM_MINUTES_HINT
            : key === 'kind'
              ? KIND_CHOICE_HINT
              : key === 'max_active'
                ? MAX_ACTIVE_HINT
                : message,
        )
      }
    }
    return map
  }

  const stringList = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []

  const unknownFields = (form: FormValues, allowed: Set<string>) =>
    [...form.keys()].filter((k) => !allowed.has(k))

  const badForm = (): PageError => ({
    code: 'invalid_arguments',
    message: '提交的内容格式不对，这次没有保存。请刷新页面后再试。',
    problems: [],
  })

  // ---------- 角色列表 ----------

  const trialSummary = async (id: string): Promise<TrialSummary | 'unreadable' | null> => {
    const run = deps.ledger.roleLatestTrialRun(id)
    if (run === null) return null
    const shown = await deps.trials.show(id, run)
    if (!shown.ok) return 'unreadable'
    const t = shown.data
    return {
      run_id: t.run_id,
      state: t.passed ? 'passed' : isTerminalStatus(t.status) ? 'not_passed' : 'running',
      at: t.finished?.at ?? t.created_at,
    }
  }

  app.get('/roles', async (c) => {
    if (!gate.authed(c)) return gate.login(c)
    const listed = await deps.principals.list()
    const projects = await projectNames()
    const roles: RoleListItem[] | null = listed.ok
      ? await Promise.all(
          listed.data.roles.map(async (r) => {
            const shown = kindDisplay(r)
            const problems = r.problems.map((p) => projects.inText(p.message))
            if (shown.mismatch) problems.push(KIND_MISMATCH_LIST_TEXT)
            const full = await deps.principals.show(r.id)
            return {
              address_problem: full.ok ? wakeAddressProblem(full.data.recent_wakes) : null,
              id: r.id,
              name: r.role?.name ?? null,
              workspaces: r.role?.workspaces ?? [],
              problems,
              active_credentials: r.active_credentials,
              last_used_at: r.last_used_at,
              held: heldTasks(r.id),
              // 试单进度只看账本，角色文件有问题时也照实显示。
              trial: await trialSummary(r.id),
            }
          }),
        )
      : null
    // 最近来过的在前，从没来过的在最后。
    roles?.sort((a, b) => (b.last_used_at ?? '').localeCompare(a.last_used_at ?? ''))
    const bots = (await deps.botsSection?.()) ?? null
    return gate.page(
      c,
      <RolesPage
        roles={hideAll(roles)}
        pending={
          deps.connect
            ? pendingItems(
                deps.connect.pending(),
                new Map(roles?.map((r) => [r.id, hide(r.name ?? r.id)])),
                hide,
              )
            : []
        }
        projects={projects}
        bots={bots}
        now={deps.now()}
      />,
    )
  })

  // ---------- 向导第 ① 步与新建 ----------

  const emptyForm = (): RoleFormValues => ({
    id: '',
    name: '',
    kind: 'automated',
    workspaces: [],
    can: [],
    claim_minutes: '120',
    reads_external: false,
    max_active: '',
  })

  const wizard = async (
    c: Context,
    status: number,
    values: RoleFormValues,
    error: PageError | null,
    problems: FieldProblems,
  ) =>
    gate.page(
      c,
      <WizardPage
        model={{
          values: hideAll(values),
          projects: await projectNames(),
          error,
          problems,
        }}
      />,
      status,
    )

  // 向导入口不用 `/roles/new`：`new` 是合法的角色标识，它的详情页就在 `/roles/new`（D15）。
  app.get('/roles/new/start', async (c) => {
    if (!gate.authed(c)) return gate.login(c)
    return wizard(c, 200, emptyForm(), null, new Map())
  })

  write(
    '/roles',
    async (c, form) => {
      const values = formOf(form)
      if (unknownFields(form, ROLE_CREATE_FORM_FIELDS).length > 0) {
        return wizard(c, 400, values, badForm(), new Map())
      }
      const minutes = minutesOf(values.claim_minutes)
      if (!minutes.ok) {
        return wizard(
          c,
          422,
          values,
          { code: 'invalid_role', message: '有一项没填对，角色还没有建。', problems: [] },
          new Map([['claim_minutes', [CLAIM_MINUTES_HINT]]]),
        )
      }
      const r = await deps.principals.add({
        id: values.id,
        name: values.name,
        kind: values.kind,
        workspaces: values.workspaces,
        can: values.can,
        ...(minutes.value === undefined ? {} : { claim_minutes: minutes.value }),
        // 只在新建时定下（D11）；不勾就是不读外部内容。能力组合由服务核对，被拒不写文件。
        ...(values.reads_external ? { reads_external: true } : {}),
      })
      if (r.ok) return c.redirect(roleHref(r.data.role.id, 2), 303)
      const problems = fieldProblems(r.error)
      // 新建表单上两项都勾着被拒：按勾选框的说法写怎么改（命令行与修改页用核心那一句）。
      const can = problems.get('can')
      if (can) {
        problems.set(
          'can',
          can.map((m) => (m === READS_EXTERNAL_ACT_MESSAGE ? READS_EXTERNAL_BOTH_REJECTED : m)),
        )
      }
      return wizard(c, 422, values, pageError(r.error), problems)
    },
    ROLE_FORM_PARTS_MAX,
  )

  // ---------- 角色详情 ----------

  /** 样例任务说明（D14）：在只在内存里的临时账本上建一张指给它的样例任务，用读任务详情的同一个函数生成。 */
  const sampleBrief = async (role: Principal): Promise<{ text: string; bytes: number } | null> => {
    const pinned = loadDeliverable(deps.home, 'general', {
      registry: CHECKERS,
      registeredSecrets: deps.registeredSecrets,
    })
    if (!pinned.ok) return null
    const scratch = await openLedger(':memory:', { now: deps.now })
    try {
      const id = 't-000000000000'
      const workspace = role.workspaces[0] as string
      const written = scratch.append(
        {
          type: 'task.created',
          task_id: id,
          workspace,
          payload: {
            contract: {
              kind: 'delivery',
              workspace,
              goal: SAMPLE_GOAL,
              deliverable: 'general',
              owner: 'user',
              assignee: role.id,
            },
            mandate: {
              created_by: 'user',
              origin: 'user',
              policy_version: policyVersion([]),
              matched_rules: [],
            },
            deliverable: pinned.data,
            // 样例只看说明的样子，不固定规范与技能（"规范与技能"一节由第 8B 节接）。
            knowledge: UNAVAILABLE_KNOWLEDGE,
          },
        },
        { actor: 'user' },
      )
      const task = written.ok ? scratch.getTask(id) : null
      if (!task) return null
      const brief = await roleBriefOf(scratch, role, task)
      if (!brief.ok) return null
      return { text: JSON.stringify(brief.data, null, 2), bytes: jsonBytes(brief.data) }
    } finally {
      scratch.close()
    }
  }

  const preview = async (role: Principal): Promise<PreviewModel> => {
    const sample = await sampleBrief(role)
    return {
      tools: roleSessionToolDescriptions(
        operations.filter((op) => !op.userOnly),
        role.can,
      ).map(({ name, description }) => ({ name, description })),
      brief: sample?.text ?? null,
      bytes: sample?.bytes ?? null,
      workspaces: role.workspaces,
      can: role.can,
      claim_minutes: role.claim_minutes,
    }
  }

  /**
   * 三种工具的配置（D14）：生成的是要原样复制的文字，不再整段遮蔽（按赋值语句的遮蔽会把
   * `RAINDOWN_HUB_TOKEN_FILE` 后面的路径换成标记，复制过去工具就找不到凭据文件）。改为生成之前逐个检查
   * 动态输入——数据目录、凭据文件路径、启动命令及参数、服务名、角色标识——有任何一项会被遮蔽改变，
   * 就不生成，只提示无法安全生成；生成结果只经 JSX 转义。
   * 凭据：地址里带了编号就只用那一份（找不到有效记录时请使用者重选，绝不换成别的凭据）；没带才取最新一份。
   */
  const configModel = (
    c: Context,
    role: Principal | null,
    active: { id: string; file: string | null }[],
  ): ConfigModel => {
    // 连法（D16）：地址里写了 connect=network 就是网络入口，其余都按本机连接；通用说明只有网络入口有。
    const connect: AgentConnect = c.req.query('connect') === 'network' ? 'network' : 'local'
    const port = deps.port()
    const url = port === undefined ? null : `http://127.0.0.1:${port}${NETWORK_ENTRY_PATH}`
    const asked = c.req.query('tool')
    const tools: readonly string[] = connect === 'network' ? NETWORK_AGENT_TOOLS : AGENT_TOOLS
    const tool = (tools.includes(asked ?? '') ? asked : 'claude') as NetworkAgentTool
    const service = c.req.query('service') ?? DEFAULT_AGENT_SERVICE
    const serviceOk = AGENT_SERVICE_RE.test(service)
    const askedCredential = c.req.query('credential')
    // 只有地址里完全没有这一项时才取最新一份；带了空值（重选时没选）也要请人选，不替人挑。
    const named = askedCredential !== undefined
    const chosen = named
      ? (active.find((a) => a.id === askedCredential) ?? null)
      : (active.at(-1) ?? null)
    // 服务名只遮蔽一次：回填和切换工具的链接都用同一个结果，会被遮蔽改变的原值不进链接。
    const safeService = hide(service)
    const base = {
      connect,
      url,
      tool,
      service: safeService,
      opened: ['connect', 'tool', 'credential', 'service'].some(
        (k) => c.req.query(k) !== undefined,
      ),
      link_service:
        serviceOk && safeService === service && service !== DEFAULT_AGENT_SERVICE ? service : null,
      credential: chosen ? hide(chosen.id) : null,
      // 切换工具时带上地址里的那份（即使它已经失效，也不换成别的）。
      link_credential: named ? hide(askedCredential) : chosen ? hide(chosen.id) : null,
      asked: named,
      credentials: active.map((a) => hide(a.id)),
      result: null,
    }
    if (named && !chosen && active.length > 0) {
      return {
        ...base,
        error:
          askedCredential === ''
            ? '还没有选凭据，没有生成配置。请在上面选一份凭据，再点“更新下面的配置”。'
            : '所选的这份凭据已经撤销或不存在，没有生成配置。请在上面重新选一份有效的凭据，再点“更新下面的配置”。',
      }
    }
    if (!role || !chosen?.file) return { ...base, error: null }
    if (!serviceOk) {
      return {
        ...base,
        error: '服务名只能用小写字母、数字和下划线，以字母开头，不超过 16 个字符；没有生成配置。',
      }
    }
    if (connect === 'network') {
      if (url === null) {
        return { ...base, error: 'Raindown 还没启动好，暂时给不出网络入口地址。请稍后刷新。' }
      }
      const inputs = [url, chosen.file, service, role.id]
      if (inputs.some((text) => hide(text) !== text)) {
        return {
          ...base,
          error:
            '网络入口地址、凭据文件路径、服务名或角色标识里有看起来像密钥的内容，为防止泄露，没有生成配置。请把这些内容改掉后再试。',
        }
      }
      // 网络方式与本机方式同一份工具清单（D6）。
      const rendered = renderAgentConfig({
        connect: 'network',
        tool,
        role: role.id,
        tools: roleSessionToolNames(role.can),
        service,
        url,
        credentialFile: chosen.file,
      })
      return rendered.ok
        ? { ...base, result: rendered.data, error: null }
        : { ...base, error: '没能生成配置，请刷新后再试。' }
    }
    const launch = raindownLaunch()
    const home = resolve(deps.home)
    const inputs = [home, chosen.file, launch.command, ...launch.args, service, role.id]
    if (inputs.some((text) => hide(text) !== text)) {
      return {
        ...base,
        error:
          '数据文件夹、凭据文件路径、启动命令、服务名或角色标识里有看起来像密钥的内容，为防止泄露，没有生成配置。请把这些内容改掉后再试。',
      }
    }
    const rendered = renderAgentConfig({
      tool: tool as (typeof AGENT_TOOLS)[number],
      role: role.id,
      tools: roleSessionToolNames(role.can),
      service,
      home,
      credentialFile: chosen.file,
      launch,
    })
    return rendered.ok
      ? { ...base, result: rendered.data, error: null }
      : { ...base, error: '没能生成配置，请刷新后再试。' }
  }

  /** 试单接不下去的说明；在角色页里"重跑试单"就在下面，在试单页上要先回角色页。 */
  const stoppedText = (
    reason: Exclude<TrialContinuation, { continuable: true }>['reason'],
    place: 'role' | 'trial',
  ): string | null => {
    const rerun = place === 'role' ? '点下面的“重跑一次”' : '回到角色页点“重跑一次”'
    switch (reason) {
      case 'finished':
        return null
      case 'credential_revoked':
        return `这一轮领取时用的那份凭据已经撤销，这一轮接不下去了（从头到尾要用同一份凭据）。请给工具配好一份有效的凭据，再${rerun}开新的一轮。`
      case 'workspace_removed':
        return `这一轮练习任务所在的项目已经不在它的范围里，暂时接不下去。请先在角色页“能进哪些项目”里把它重新勾上，再刷新查看能否继续；不打算恢复的话，${rerun}开新的一轮。`
      case 'role_unavailable':
        return '角色文件现在有问题（读不出来，或类别和已签发的凭据对不上），暂时接不下去。请先修好角色文件，再刷新查看能否继续。'
    }
  }

  /**
   * 试单提示词与"接不下去"的说明（角色页与试单页共用试单服务给的状态）：还能接着做时给出固定模板的提示词
   * （按主任务编号现生成，原样显示，生成前检查编号不会被遮蔽改变）；接不下去时不给提示词，只说原因。
   */
  const trialGuide = async (
    roleId: string,
    trial: ShowRoleTrialData,
    place: 'role' | 'trial',
    ready: boolean,
  ): Promise<{ prompt: string | null; stopped: string | null; mustRerun: boolean }> => {
    const none = { prompt: null, stopped: null, mustRerun: false }
    const cont = await deps.trials.continuation(roleId, trial.run_id)
    if (!cont.ok) return none
    if (!cont.data.continuable) {
      // 领取用的凭据已撤销：这一轮不可能再接上，只能回角色页重跑。
      return {
        prompt: null,
        stopped: stoppedText(cont.data.reason, place),
        mustRerun: cont.data.reason === 'credential_revoked',
      }
    }
    // 没有能用的凭据时发给工具也做不了，页面上请人先去签发。
    if (!ready || hide(trial.main_task_id) !== trial.main_task_id) return none
    return { prompt: trialPrompt(trial.main_task_id), stopped: null, mustRerun: false }
  }

  /** 这个角色引用的网址与密钥此刻取不取得到：读本人视图 `wake_secrets` 的同一个计算，逐条引用各报各的。 */
  const wakeSecretStates = (id: string, wake: ShowRoleWake): WakeSecretState[] => {
    const refs = wakeSecretRefs(wake)
    if (refs.length === 0 || !deps.wakeSecrets) return []
    const status = deps.wakeSecrets(refs.map(({ path }) => ({ role: id, path })))
    return refs.flatMap(({ field, path }): WakeSecretState[] => {
      const shown = { field, path: hide(path) }
      if (status.missing.some((m) => m.role === id && m.path === path)) {
        return [
          {
            state: status.library === 'not_initialized' ? 'not_initialized' : 'missing',
            ...shown,
          },
        ]
      }
      return status.last_load === 'failed' ? [{ state: 'load_failed', ...shown }] : []
    })
  }

  /**
   * 自动化区（D9、D18）：每条规则的三句话与每天上限；今天开了几张、今天没开成的原因取账本的当天计数；
   * 此刻的配置问题与写入、触发时同一个判断，写明是哪一条哪一项。不是自动化类别的角色没有这一区。
   */
  const automationModel = async (
    role: Principal,
    projects: ProjectNames,
  ): Promise<AutomationModel | null> => {
    if (role.kind !== 'automated') return null
    const rules = role.automation ?? []
    const at = deps.now()
    const day = localDate(new Date(at))
    // 只为走索引：当天之前足够早的时刻（与求值处同一个下界）。
    const since = new Date(at - 3 * 86_400_000).toISOString()
    // 交付约定在网页上只写标题（同名时带名字）；读不到的照写名字。
    const titles = deliverableLabels(
      listDeliverables(deps.home, {
        registry: CHECKERS,
        registeredSecrets: deps.registeredSecrets,
      }).entries.flatMap((e) => (e.ok ? [{ name: e.name, title: e.title }] : [])),
    )
    const titleOf = (name: string) => titles.get(name) ?? name
    return {
      limits: RULE_FIXED_LIMITS,
      rules: rules.map((rule, i) => {
        const counts = deps.ledger.automationDay(role.id, rule.id, day, since)
        const notes: string[] = []
        // 一到上限就写（不等下一次被拦）；受阻的不会补开：数据规则等下一批，定时规则错过的不补（D1）。
        if (counts.opened >= rule.per_day) {
          notes.push(`今天已开满 ${counts.opened} 张：今天再满足条件也不开，明天也不会补开。`)
        }
        const why: string[] = []
        if (
          counts.opened < rule.per_day &&
          (counts.outcomes.includes('skipped_limit') || counts.outcomes.includes('limit_reached'))
        ) {
          why.push('当时已到每天的上限')
        }
        if (counts.outcomes.includes('misconfigured')) {
          why.push(
            counts.detail !== undefined && Object.hasOwn(MISCONFIGURED_TEXT, counts.detail)
              ? MISCONFIGURED_TEXT[counts.detail]
              : '规则当时不能执行',
          )
        }
        if (counts.outcomes.includes('observation_limit')) {
          why.push('今天来回变化太频繁，已暂停记录')
        }
        if (why.length > 0) {
          notes.push(`今天有满足条件却没开成的：${why.join('；')}。跳过的不会补开。`)
        }
        const problems = ruleConfigProblems(
          rule,
          i,
          role,
          ruleFilesSync(deps.home, rule, projects.refs, deps.registeredSecrets),
        ).map((p) => ({ item: ruleItemText(p.path), message: projects.inText(p.message) }))
        return {
          id: rule.id,
          when_text: projects.inText(ruleWhenText(rule)),
          if_text: ruleIfText(rule, titleOf),
          then_text: ruleThenText(rule, titleOf),
          per_day: rule.per_day,
          today: counts.opened,
          today_notes: notes,
          problems,
        }
      }),
    }
  }

  /** 登录接入的几个连接，各看各的试一试结果（D17）。 */
  const loginRows = async (id: string): Promise<LoginRow[]> => {
    if (!deps.connect) return []
    return Promise.all(
      deps.connect.logins(id).map(async (l) => {
        const shown = l.trial_run_id ? await deps.trials.show(id, l.trial_run_id) : null
        return {
          credential_id: l.credential_id,
          client: clientName(l.client_name, hide),
          href: connectHref(l.code),
          connected_at: l.connected_at,
          last_used_at: l.last_used_at,
          ended: l.ended,
          trial: !shown?.ok
            ? null
            : shown.data.passed
              ? ('passed' as const)
              : trialEnded(shown.data)
                ? ('not_passed' as const)
                : ('running' as const),
        }
      }),
    )
  }

  /**
   * 填请求头接入、还没做通试一试的凭据，以及角色页的"试一试"一节该给谁开（D17）：最近一轮是给哪一份的就还给它，
   * 不然给最新的一份。之后又手动签发过普通凭据的，那一节照旧谁都能做，这几份从自己那一行重跑。
   */
  const headerTrials = async (
    id: string,
    latestRun: string | null,
    active: { id: string; note?: string | undefined }[],
  ) => {
    const rows = active.flatMap((k, at) => {
      const run = deps.ledger.credentialLatestTrialRun(k.id)
      return (run !== null || k.note === HEADER_NOTE) && !deps.ledger.credentialPassedTrial(k.id)
        ? [{ id: k.id, at, run }]
        : []
    })
    const newestPlain = active.findLastIndex(
      (k) => k.note !== HEADER_NOTE && deps.ledger.credentialLatestTrialRun(k.id) === null,
    )
    const target =
      rows.find((r) => r.run !== null && r.run === latestRun && r.at > newestPlain) ??
      rows.findLast((r) => r.at > newestPlain)
    return {
      target: target?.id ?? null,
      rows: await Promise.all(
        rows.map(async (r): Promise<HeaderTrial> => {
          const shown = r.run === null ? null : await deps.trials.show(id, r.run)
          return {
            credential_id: r.id,
            state:
              shown === null
                ? 'none'
                : shown.ok && trialEnded(shown.data)
                  ? 'not_passed'
                  : 'running',
            once: r === target ? null : trialOnce(id, r.id),
          }
        }),
      ),
    }
  }

  const detail = async (
    c: Context,
    id: string,
    status: number,
    extra: {
      error?: PageError | null
      values?: RoleFormValues
      problems?: FieldProblems
      result?: RoleResult | null
      /** 签发失败时回填的备注（遮蔽后显示，明文从不回写）。 */
      note?: string
      /** 撤销没保存进登记表时，这一份的重试入口。 */
      revokeRetry?: RevokeRetry
      /** 改叫醒方式没成功时回填的内容（只回填合法的 secret:// 位置）与表单旁的问题。 */
      wakeForm?: WakeFormValues
      wakeProblems?: string[]
    } = {},
  ) => {
    const shown = await deps.principals.show(id)
    if (!shown.ok) return roleNotFound(c)
    const { role: summary, credentials, wake: currentWake, recent_wakes, entry_of } = shown.data
    const role = summary.role
    const latestRun = deps.ledger.roleLatestTrialRun(id)
    const latest = latestRun ? await deps.trials.show(id, latestRun) : null
    const trial = latest?.ok ? latest.data : null
    const stored = recall(c.req.query('result'), id)
    // 已经签发过凭据或用凭据做过任务：类别不能再改，页面上把类别标成不可改。
    const { lockedKind, mismatch, kind: shownKind } = kindDisplay(summary)
    const typed: RoleFormValues = extra.values ?? {
      id,
      name: role?.name ?? '',
      kind: role?.kind ?? '',
      workspaces: role?.workspaces ?? [],
      can: role?.can ?? [],
      claim_minutes: role ? String(role.claim_minutes) : '',
      reads_external: role?.reads_external ?? false,
      max_active: String(role?.max_active ?? MAX_ACTIVE_DEFAULT),
      model: role?.model ?? '',
    }
    // 类别锁定时，表单显示的就是实际会保存的那一个（提交端也按它补）。
    const values: RoleFormValues = lockedKind === null ? typed : { ...typed, kind: lockedKind }
    const projects = await projectNames()
    const problems = summary.problems.map((p) => projects.inText(p.message))
    if (mismatch) {
      problems.push(
        '文件里的类别与已锁定的类别不一致，凭据暂时不能用。保存会恢复为下方选中的类别。',
      )
    }
    // 登录接入的用不着配置，另列在"连接"里。
    const byLogin = new Set(deps.connect?.logins(id).map((l) => l.credential_id))
    const active = credentials.filter((cr) => cr.revoked_at === null && !byLogin.has(cr.id))
    const byHeader = await headerTrials(id, latestRun, active)
    // 角色文件有问题时向导走不下去：出整张角色页，那里写着怎么改。
    const step = problems.length > 0 ? null : stepOf(c)
    const guide = trial
      ? await trialGuide(id, trial, 'role', hasCredential(credentials))
      : { prompt: null, stopped: null, mustRerun: false }
    // 叫醒方式（D7、D12）：只在这个本人看的页面上显示设置和最近记录；角色文件有问题时不显示这一步。
    const secrets = wakeSecretStates(id, currentWake)
    const wake: WakeModel | null =
      role && summary.problems.length === 0
        ? {
            current: shownWake(currentWake),
            recent: hideAll(recent_wakes),
            address_problem: wakeAddressProblem(recent_wakes),
            secrets,
            secretsOk:
              secrets.length === 0 && !!deps.wakeSecrets && wakeSecretRefs(currentWake).length > 0,
            form: extra.wakeForm ?? emptyWakeForm(),
            problems: extra.wakeProblems ?? [],
          }
        : null
    // 别的角色填过的模型：照着写一样的，工作流才认得出是不是同一个。
    const others = deps.flows ? await deps.principals.list() : null
    const models =
      others === null
        ? null
        : others.ok
          ? [
              ...new Set(
                others.data.roles.flatMap((r) =>
                  r.id !== id && r.role?.model ? [r.role.model] : [],
                ),
              ),
            ].sort()
          : []
    const model: RoleDetailModel = {
      ...hideAll({
        id,
        name: role?.name ?? null,
        kind: shownKind,
        problems,
        values,
        kindLocked: lockedKind !== null,
        step,
        last_used_at: summary.last_used_at,
        entryOf: role ? { projects: entry_of, can: role.can.includes('task_create') } : null,
        held: heldTasks(id),
        projects,
        models,
        credentials,
        preview: role ? await preview(role) : null,
        result: extra.result ?? (stored?.kind === 'result' ? stored.result : null),
        automation: role ? await automationModel(role, projects) : null,
        // 经验（add-reviewed-knowledge D11）：与任务说明同一个函数，按项目列出它此刻会带进任务说明的条目。
        experience: role
          ? role.workspaces.map((ws) => {
              const { items, omitted } = roleExperienceOf(
                deps.ledger,
                { id, workspaces: role.workspaces },
                ws,
              ).section
              return {
                workspace: ws,
                omitted,
                items: items.map((it) => {
                  const answer = deps.ledger.taskSubmissions(it.task).at(-1)
                    ?.decision?.platform_answer
                  return answer
                    ? { ...it, platform: { name: answer.platform, at: answer.answered_at } }
                    : it
                }),
              }
            })
          : [],
      }),
      // 配置与试单提示词是要原样复制的文字：不整段遮蔽，生成前已逐项检查过输入。
      config: configModel(c, role, active),
      connect: deps.connect ? { logins: await loginRows(id) } : null,
      wake,
      trial: { latest: hideAll(trial), unreadable: latest !== null && !latest.ok, ...guide },
      issueNote: hide(extra.note ?? ''),
      revokeRetry: extra.revokeRetry ?? null,
      error: extra.error ?? null,
      editProblems: extra.problems ?? new Map(),
      once: issueOnce(onces, { role: id, state: 'fresh' }),
      trialOnce: issueOnce(trialOnces, {
        role: id,
        seen: latestRun,
        credential: byHeader.target,
        started: null,
      }),
      headerTrials: byHeader.rows,
      now: deps.now(),
    }
    return gate.page(c, <RoleDetailPage model={model} />, status)
  }

  app.get('/roles/:id', async (c) => {
    if (!gate.authed(c)) return gate.login(c)
    const id = c.req.param('id') ?? ''
    const stored = recall(c.req.query('result'), id)
    // 删除之后：角色文件已经没了，结果页只按服务当时返回的内容显示。
    if (stored?.kind === 'removed' && (await readPrincipal(deps.home, id)).state === 'absent') {
      return gate.page(
        c,
        <RemovedPage
          id={hide(id)}
          revoked={hideAll(stored.revoked)}
          files={hideAll(stored.files)}
          affected={hideAll(stored.affected)}
        />,
      )
    }
    return detail(c, id, 200)
  })

  // ---------- 修改 ----------

  /** 请求头每行两格，名字和值按次序对上；旧页面没有这几格时为 null。 */
  const headerRows = (form: FormValues): WakeFormValues['headers'] => {
    const names = form.get('wake_header_name')
    const values = form.get('wake_header_value') ?? []
    return names?.map((name, i) => ({ name: name.trim(), value: (values[i] ?? '').trim() })) ?? null
  }

  /** 表单里改叫醒方式的部分：选了哪种方式、各输入框原样的内容（只用于失败时回填）。 */
  const wakeFormOf = (form: FormValues): WakeFormValues | null => {
    const mode = formValue(form, 'wake_mode') ?? 'keep'
    if (!(WAKE_MODES as readonly string[]).includes(mode)) return null
    return {
      mode,
      url: formValue(form, 'wake_url') ?? '',
      auth_kind: formValue(form, 'wake_auth_kind') ?? '',
      auth: formValue(form, 'wake_auth') ?? '',
      command: formValue(form, 'wake_command') ?? '',
      args: form.get('wake_arg') ?? [],
      headers: headerRows(form),
      body: formValue(form, 'wake_body') ?? null,
      pickup_minutes: (formValue(form, 'pickup_minutes') ?? '').trim(),
    }
  }

  /**
   * 按所选方式取出要交给编辑函数的叫醒选项（D7）：只带所选方式明确填写的内容，没选（旧页面没有这些项）
   * 或选"保持不变"时一项都不带，叫醒方式保持原值。组装与规则都在 `applyWakeEdit`，这里只把表单换成选项；
   * 必填的输入框空着时直接在页面上提示。要存进密钥库的值列在 `values`，存好以后按次序把位置交给 `input`
   * （add-bot-connect D15）。
   */
  const wakeInputOf = (
    w: WakeFormValues,
    now: WakeConfig | undefined,
  ):
    | {
        ok: true
        values: string[]
        input: (refs: readonly string[]) => WakeInput
        dropped: string[]
      }
    | { ok: false; problem: string } => {
    const plain = (input: WakeInput) => ({
      ok: true as const,
      values: [],
      input: () => input,
      dropped: [],
    })
    const mode = w.mode as WakeMode
    const minutesText = w.pickup_minutes
    const minutes =
      minutesText === '' ? undefined : /^\d{1,6}$/.test(minutesText) ? Number(minutesText) : null
    if (minutes === null && mode !== 'keep' && mode !== 'self') {
      return { ok: false, problem: PICKUP_MINUTES_HINT }
    }
    const pickup = minutes === undefined || minutes === null ? {} : { pickup_minutes: minutes }
    switch (mode) {
      case 'keep':
        return plain({})
      case 'self':
        return plain({ wake_self: true })
      case 'url': {
        const typed = w.url.trim()
        // 页面不带出原来的地址：留空就是不变，密钥也没选时一起不变。
        const kept = typed === '' && now && 'url' in now ? now : null
        if (typed === '' && kept === null) return { ok: false, problem: '请填要调用的地址。' }
        // 存进密钥库以后，保存角色时看不到网址本身，写法要在这里先查（发送时同一套要求）。
        if (typed !== '' && !isWakeSecretUrl(typed)) {
          if (!/^[\x21-\x7e]+$/.test(typed))
            return { ok: false, problem: '地址：只能用英文字母、数字和符号，中间不能有空格。' }
          const parsed = parseWakeUrl(typed)
          if (!parsed.ok) return { ok: false, problem: `地址：${wakeWords(parsed.message)}` }
          if (parsed.url.protocol !== 'https:' && !isNumericLoopbackHost(parsed.url))
            return { ok: false, problem: STORED_URL_TEXT }
        }
        const values: string[] = []
        /** 存好之后的位置要等存完才有；已经是位置的、没填的原样交给编辑函数。 */
        type Later = (refs: readonly string[]) => string
        const stored = (value: string): Later => {
          if (value === '' || isWakeSecretUrl(value)) return () => value
          const at = values.push(value) - 1
          return (refs) => refs[at] as string
        }
        const url = kept ? () => kept.url : stored(typed)
        const typedAuth = w.auth_kind === 'secret' ? stored(w.auth.trim()) : null
        const auth =
          w.auth_kind === 'none'
            ? { wake_no_auth: true }
            : typedAuth !== null || kept === null
              ? {}
              : kept.authorization !== undefined
                ? { wake_auth: kept.authorization }
                : wakeSecretPath(kept.url) === null
                  ? { wake_no_auth: true }
                  : {}
        const headers: [string, Later][] = []
        const dropped: string[] = []
        for (const [i, row] of (w.headers ?? []).entries()) {
          if (row.name === '' && row.value === '') continue
          const nth = `第 ${i + 1} 个请求头`
          if (row.name === '') return { ok: false, problem: `${nth}没有写名字。` }
          if (headers.some(([name]) => name === row.name))
            return { ok: false, problem: `${nth}和前面的重名。` }
          if (row.value !== '') {
            // 分不出哪个值是密钥，网页上填的都存（add-bot-connect D15）。
            headers.push([row.name, stored(row.value)])
            continue
          }
          const old = now && 'url' in now ? now.headers?.[row.name] : undefined
          if (old === undefined) return { ok: false, problem: `${nth}没有填值。` }
          // 换了地址，旧的值不带过去，免得把密钥发给新地址。
          if (kept) headers.push([row.name, () => old])
          else dropped.push(row.name)
        }
        const oldBody = now && 'url' in now ? now.body : undefined
        const masked = oldBody !== undefined && hide(oldBody) !== oldBody
        const same = (a: string, b: string) => a.replace(/\r\n?/g, '\n').trim() === b.trim()
        // 换了地址、正文还是页面带出来的那份：当作没给，带不带过去由 `applyWakeEdit` 定。
        const untouched = !kept && w.body !== null && oldBody !== undefined && same(oldBody, w.body)
        const body =
          w.body === null ||
          untouched ||
          (w.body.trim() === '' && (masked || oldBody === undefined))
            ? kept?.body
            : w.body.trim() === ''
              ? ''
              : w.body
        return {
          ok: true,
          values,
          dropped,
          input: (refs) => ({
            wake_url: url(refs),
            ...auth,
            ...(typedAuth ? { wake_auth: typedAuth(refs) } : {}),
            ...(w.headers === null
              ? kept?.headers
                ? { wake_headers: kept.headers }
                : {}
              : headers.length > 0 || kept
                ? { wake_headers: Object.fromEntries(headers.map(([n, at]) => [n, at(refs)])) }
                : {}),
            ...(body === undefined ? {} : { wake_body: body }),
            ...pickup,
          }),
        }
      }
      case 'command': {
        if (w.command.trim() === '') {
          return { ok: false, problem: '请填要运行的程序（以 / 开头的完整路径）。' }
        }
        // 参数原样交给编辑函数（不去空白）；没填的格子不算参数。
        const args = w.args.filter((a) => a !== '')
        return plain({
          wake_command: w.command.trim(),
          ...(args.length > 0 ? { wake_arg: [...args] } : {}),
          ...pickup,
        })
      }
      case 'minutes':
        return minutes === undefined
          ? { ok: false, problem: '请填写等待时长（分钟）。' }
          : plain({ pickup_minutes: minutes as number })
    }
  }

  /** 服务按字段报的叫醒问题，换成表单上的叫法放在叫醒表单旁。 */
  const wakeProblemsOf = (error: Failure, { headers }: WakeFormValues): string[] => {
    // 说明里的第几个只数填了的，换成页面上的第几行。
    const rows = (headers ?? []).flatMap((r, i) => (r.name === '' ? [] : [i + 1]))
    if (error.code === 'wake_secret_not_loaded') return [`${wakeWords(error.message)}。`]
    if (error.code === 'wake_not_configured') {
      return [
        '这个角色现在是“自己来”，没有原来的通知目标，不能只改等待时长。请选“收通知：调用一个地址”或“收通知：在这台电脑上运行一条命令”。',
      ]
    }
    const problems = (error.details as { problems?: unknown } | undefined)?.problems
    if (!Array.isArray(problems)) return []
    const out: string[] = []
    for (const p of problems) {
      if (p === null || typeof p !== 'object') continue
      const { path, message } = p as { path?: unknown; message?: unknown }
      if (typeof path !== 'string' || typeof message !== 'string') continue
      const parts = path.split('.')
      if (parts[0] !== 'wake') continue
      const text = wakeWords(message).replace(
        /第 (\d+) 个请求头/g,
        (_, n: string) => `第 ${rows[Number(n) - 1] ?? n} 个请求头`,
      )
      if (parts[1] === 'pickup_minutes') out.push(PICKUP_MINUTES_HINT)
      else if (parts[1] === 'url') out.push(`地址：${text}`)
      else if (parts[1] === 'authorization') out.push(`密钥：${text}`)
      else if (parts[1] === 'command' && parts[2] === '0') out.push(`程序：${text}`)
      else if (parts[1] === 'command' && parts[2] !== undefined)
        out.push(`第 ${parts[2]} 个参数：${text}`)
      else out.push(text)
    }
    return out.map(hide)
  }

  /**
   * 失败时回填：地址和密钥位置只回填校验通过的 `secret://` 引用；明文网址、写坏的引用、程序和参数都可能就是
   * 钥匙，程序认不出来，一律清空，不写回页面。
   */
  const safeWakeForm = (w: WakeFormValues): WakeFormValues => {
    const ref = (v: string) => {
      const path = wakeSecretPath(v)
      return path !== null && hide(path) === path ? v : ''
    }
    return {
      ...w,
      pickup_minutes: /^\d{1,6}$/.test(w.pickup_minutes) ? w.pickup_minutes : '',
      url: ref(w.url),
      auth: ref(w.auth),
      command: '',
      args: [],
      // 名字也可能是填错位置的密钥：重新显示时按已保存的来。
      headers: null,
      body: null,
    }
  }

  /** 试完一次的结果；与接口同一句排查提示，网页上把"中枢"写成 Raindown。 */
  const testedOf = (
    o: Extract<WakeTestResult, { method: unknown }>,
  ): Extract<RoleResult, { kind: 'wake_test' }> => ({
    kind: 'wake_test',
    method: o.method,
    result: o.result,
    duration_ms: o.duration_ms,
    hint: webWording(wakeTestHint(o.method, o.result, o)),
  })

  write(
    '/roles/:id',
    async (c, form) => {
      const id = c.req.param('id') ?? ''
      // 修改表单没有"能读外部内容"：显示用现有文件里的值，提交时不带给服务（保持原值）。
      const current = await readPrincipal(deps.home, id)
      const values = {
        ...formOf(form),
        id,
        reads_external: current.state === 'ok' && current.principal.reads_external,
      }
      // 类别已锁定时页面上的单选框是禁用的（禁用的不会随表单提交）：整个字段没带才沿用原来的类别。
      const locked = deps.principals.kindEvidence(id)
      if (locked !== null && !form.has('kind')) values.kind = locked
      // "用的模型"等工作流接上才有（add-flows D14）：没接上时和不认识的项一样拒绝。
      const allowed = new Set(
        [...ROLE_FORM_FIELDS, ...WAKE_FORM_FIELDS].filter(
          (k) => k !== 'id' && (k !== 'model' || deps.flows),
        ),
      )
      const wakeForm = wakeFormOf(form)
      if (unknownFields(form, allowed).length > 0 || wakeForm === null) {
        return detail(c, id, 400, { error: badForm(), values })
      }
      const step = stepOf(c)
      // "叫醒方式"是单独一张表单，只交它自己的几项：角色的其他设置一样都不改。
      const wakeOnly =
        form.has('wake_mode') &&
        [...form.keys()].every((k) => (WAKE_FORM_FIELDS as readonly string[]).includes(k))
      // 向导第 4 步选"保持不变"：什么都不用存，角色文件碰都不碰，直接到下一步。
      if (step === 4 && wakeOnly && wakeForm.mode === 'keep')
        return c.redirect(roleHref(id, 5), 303)
      const minutes = minutesOf(values.claim_minutes)
      if (!wakeOnly && (!minutes.ok || minutes.value === undefined)) {
        return detail(c, id, 422, {
          error: { code: 'invalid_role', message: '有一项没填对，还没有保存。', problems: [] },
          values,
          problems: new Map([['claim_minutes', [CLAIM_MINUTES_HINT]]]),
          wakeForm: safeWakeForm(wakeForm),
        })
      }
      // 旧页面没有这一项：不带就不改。和现在一样的也不写进文件。
      const active = /^\d{1,3}$/.test(values.max_active) ? Number(values.max_active) : null
      if (form.has('max_active') && active === null) {
        return detail(c, id, 422, {
          error: { code: 'invalid_role', message: '有一项没填对，还没有保存。', problems: [] },
          values,
          problems: new Map([['max_active', [MAX_ACTIVE_HINT]]]),
        })
      }
      const nowModel = current.state === 'ok' ? (current.principal.model ?? '') : ''
      const nowActive = current.state === 'ok' ? current.principal.max_active : undefined
      // 填过的普通地址不写回页面。留空又表示不变，不说清就会以为改成了，其实还是原来的。
      const oldWake = current.state === 'ok' ? current.principal.wake : undefined
      const lostUrl =
        wakeForm.mode === 'url' && wakeForm.url.trim() !== '' && safeWakeForm(wakeForm).url === ''
          ? [
              `刚才填的地址不会显示在页面上，请重新填一遍。${oldWake && 'url' in oldWake ? '留空的话，还是原来的地址。' : ''}`,
            ]
          : []
      const storedHeaders = oldWake && 'url' in oldWake ? Object.keys(oldWake.headers ?? {}) : []
      const storedBody = oldWake && 'url' in oldWake ? (oldWake.body ?? '') : ''
      if (
        wakeForm.mode === 'url' &&
        ((wakeForm.auth.trim() !== '' && safeWakeForm(wakeForm).auth === '') ||
          wakeForm.headers?.some(
            (h) => h.value !== '' || (h.name !== '' && !storedHeaders.includes(h.name)),
          ) ||
          (wakeForm.body !== null &&
            wakeForm.body !== storedBody &&
            wakeForm.body !== WAKE_BODY_DEFAULT))
      )
        lostUrl.push('刚才填的密钥、请求头和正文也不会显示在页面上，请重新填一遍。')
      const wakeRejected = (problem: string) =>
        detail(c, id, 422, {
          error: {
            code: 'invalid_role',
            message: '通知方式有一项没填对，还没有保存。',
            problems: [],
          },
          ...(wakeOnly ? {} : { values }),
          wakeForm: safeWakeForm(wakeForm),
          wakeProblems: [problem, ...lostUrl],
        })
      const wake = wakeInputOf(wakeForm, oldWake)
      if (!wake.ok) return wakeRejected(wake.problem)
      // 先存新值，再保存角色：没保存成时用的还是旧位置旧值（D15）。保存与命令行、接口同一个修改入口，
      // 由它重新加载并核对新值读得出来；叫醒选项由服务里的 applyWakeEdit 组装（D7）。
      let stored = false
      const r = await withWakeSecrets(
        deps.home,
        id,
        wake.values,
        (refs) => {
          stored = true
          return deps.principals.edit(id, {
            ...(wakeOnly || !minutes.ok || minutes.value === undefined
              ? {}
              : {
                  name: values.name,
                  kind: values.kind,
                  workspaces: values.workspaces,
                  can: values.can,
                  claim_minutes: minutes.value,
                  ...(active === null || active === (nowActive ?? MAX_ACTIVE_DEFAULT)
                    ? {}
                    : { max_active: active }),
                  // 旧页面没有这一项：不带就不改。空的就是清除。
                  ...(form.has('model') && values.model !== nowModel
                    ? { model: values.model ?? '' }
                    : {}),
                }),
            ...wake.input(refs),
          })
        },
        deps.secretsOptions,
      )
      if (!r.ok && !stored)
        return wakeRejected(STORE_FAILED_TEXT[r.error.code] ?? STORE_FAILED_OTHER)
      if (!r.ok) {
        if (r.error.code === 'role_not_found') return roleNotFound(c)
        const wakeProblems = wakeProblemsOf(r.error, wakeForm)
        return detail(c, id, 422, {
          error:
            wakeProblems.length > 0 && r.error.code !== 'invalid_role'
              ? { code: r.error.code, message: '通知方式有一项没填对，还没有保存。', problems: [] }
              : pageError(r.error),
          ...(wakeOnly ? {} : { values, problems: fieldProblems(r.error) }),
          wakeForm: safeWakeForm(wakeForm),
          wakeProblems: wakeProblems.length > 0 ? [...wakeProblems, ...lostUrl] : [],
        })
      }
      await deps.settle?.()
      const wakeChanged = wakeForm.mode !== 'keep'
      // 改了通知地址就马上发一次测试通知（add-bot-connect"接好之后"）；向导里有单独的按钮。
      const outcome =
        wakeForm.mode === 'url' && step === null && deps.wakeTest ? await deps.wakeTest(id) : null
      const cleared = {
        headers: r.data.wake_cleared?.headers ?? wake.dropped,
        body: r.data.wake_cleared?.body ?? false,
      }
      const ticket = keep({
        kind: 'result',
        role: id,
        result: {
          kind: 'edited',
          affected: r.data.affected,
          wakeChanged,
          tested: outcome?.status === 'done' ? testedOf(outcome) : null,
          cleared:
            wakeForm.mode === 'url' && (cleared.headers.length > 0 || cleared.body)
              ? cleared
              : null,
        },
      })
      // 向导第 1 步改完接着看预览，第 4 步保存完接着跑试单；其余留在原来那一步。
      const next = step === 1 ? 2 : step === 4 && wakeOnly ? 5 : step
      return c.redirect(backTo(id, ticket, next, wakeChanged ? '#wake' : ''), 303)
    },
    ROLE_EDIT_FORM_PARTS_MAX,
  )

  // ---------- 试一次叫醒 ----------

  /**
   * 试一次叫醒（D12）：与 `/v1/roles/:id/wake-test` 同一个发送入口，经同一个 `write`（同源、会话）。
   * 完成诊断（含对方失败）存成一次性结果 303 回角色页；忙、没登记 409，Raindown 正在停止 503。
   * 页面只显示方式、结果码、用时和排查提示，不显示命令输出和对方的响应。
   */
  write('/roles/:id/wake-test', async (c, form) => {
    if (form.size) return messagePage(c, 400, '没有处理', badForm())
    const id = c.req.param('id') ?? ''
    const read = await readPrincipal(deps.home, id)
    if (read.state === 'absent') return roleNotFound(c)
    const fail = (status: number, code: string, message: string) =>
      detail(c, id, status, { error: { code, message, problems: [] } })
    const notConfigured = () =>
      fail(
        409,
        'wake_not_configured',
        '这个角色现在是“自己来”，还没有收通知的设置，所以没有试。请先在“通知方式”里选“收通知：调用一个地址”或“收通知：在这台电脑上运行一条命令”并保存，再试一次。',
      )
    if (read.state === 'invalid') {
      return fail(
        statusOf('invalid_role', 'failure'),
        'invalid_role',
        '角色文件有问题，这次没有试。请先按页面上的提示改好角色文件。',
      )
    }
    if (read.principal.wake === undefined) return notConfigured()
    if (!deps.wakeTest) {
      return fail(
        500,
        'internal_error',
        'Raindown 现在发不了通知，这次没有试。请重启 Raindown 后再试。',
      )
    }
    const outcome = await deps.wakeTest(id)
    if (outcome.status === 'busy') {
      return fail(
        409,
        'wake_busy',
        '正在通知这个角色（有活时的通知，或者上一次“试一次通知”还没结束），这次没有再发。请等一会儿再点“试一次通知”。',
      )
    }
    if (outcome.status === 'not_configured') return notConfigured()
    if (outcome.status === 'stopped') {
      return fail(
        503,
        'hub_busy',
        'Raindown 正在停止，没能确认这次“试一次通知”的结果：对方可能已经收到，也可能没收到。请到接收通知的一方，或者你登记的那条命令那边确认。',
      )
    }
    const ticket = keep({
      kind: 'result',
      role: id,
      result: testedOf(outcome),
    })
    return c.redirect(backTo(id, ticket, stepOf(c), '#wake'), 303)
  })

  // ---------- 删除 ----------

  write('/roles/:id/remove', async (c) => {
    const id = c.req.param('id') ?? ''
    const r = await deps.principals.remove(id)
    if (!r.ok) {
      if (r.error.code === 'role_not_found') return roleNotFound(c)
      const files = stringList(
        (r.error.details as { files_not_removed?: unknown } | undefined)?.files_not_removed,
      ).map(hide)
      const status = statusOf(r.error.code, r.error.kind)
      // 只成功了一部分：凭据已撤销、角色文件已删，但删除没提交到配置仓库。角色已经不在，不能再去渲染
      // 详情页（会变成"找不到这个角色"），直接说清现状，没删掉的凭据文件照列。
      if ((await readPrincipal(deps.home, id)).state === 'absent') {
        await deps.settle?.()
        return gate.page(
          c,
          <RemovedPage
            id={hide(id)}
            revoked={[]}
            files={[]}
            affected={hideAll(deps.principals.affectedWithoutCredentials(id))}
            error={{
              code: r.error.code,
              message: `凭据已全部撤销，角色也已经删除，这个角色不能再用了，只是这次删除没能记进 Raindown 的历史。${UNRECORDED_CHECK}。`,
              problems: files.map((f) => `这份凭据文件没能删掉，请手动删除：${f}`),
            }}
          />,
          status,
        )
      }
      return detail(c, id, status, {
        error: {
          ...pageError(r.error),
          ...(r.error.code === 'hub_tokens_write_failed'
            ? {
                message:
                  '没有删除：这个角色的凭据已经暂时停用，但停用还没有保存下来，Raindown 重启后它们可能又能用；角色还在。请再点一次“确认删除这个角色”重试。',
              }
            : {}),
          problems: files.map((f) => `这份凭据文件没能删掉，请手动删除：${f}`),
        },
      })
    }
    await deps.settle?.()
    const ticket = keep({
      kind: 'removed',
      role: id,
      revoked: r.data.revoked,
      files: r.data.files_not_removed,
      affected: r.data.affected,
    })
    return c.redirect(backTo(id, ticket, null), 303)
  })

  // ---------- 签发 ----------

  /** 签发结果页的返回处写角色的名字；读不到时写标识。 */
  const nameOf = async (id: string): Promise<string> => {
    const shown = await deps.principals.show(id)
    return hide((shown.ok ? shown.data.role.role?.name : null) ?? id)
  }

  /**
   * 签发（D3、D15）：先认表单里的一次性随机值，同步标成"正在签发"后才调服务，同一个值再来（刷新、后退重发、
   * 并发的第二次）不再签发。成功时直接返回结果页（不缓存），明文只出现在这一次的折叠区里。
   */
  write('/roles/:id/credentials', async (c, form) => {
    const id = c.req.param('id') ?? ''
    c.header('Cache-Control', 'no-store')
    const value = formValue(form, '_once') ?? ''
    const once = onces.get(value)
    if (!once || once.role !== id || once.state === 'failed') {
      return detail(c, id, 409, {
        error: {
          code: 'form_expired',
          message:
            '这张签发表单已经过期，这次没有签发。请刷新角色页，先确认已有凭据和角色设置，再按需签发。',
          problems: [],
        },
      })
    }
    // 同一张表单的第一次还没结束：结果还不确定，不能说已签发，也不给配置入口。
    if (once.state === 'pending') {
      return gate.page(
        c,
        <IssuingPage id={hide(id)} name={await nameOf(id)} step={stepOf(c)} />,
        202,
      )
    }
    if (once.state === 'done') {
      return gate.page(
        c,
        <IssuedPage
          id={hide(id)}
          name={await nameOf(id)}
          credential={hide(once.credential)}
          file={once.file ? hide(once.file) : null}
          secret={null}
          step={stepOf(c)}
        />,
      )
    }
    onces.set(value, { role: id, state: 'pending' })
    const note = formValue(form, 'note') ?? ''
    const r = await deps.principals.issueCredential(id, note.trim() ? { note } : {})
    if (!r.ok) {
      onces.set(value, { role: id, state: 'failed' })
      if (r.error.code === 'role_not_found') return roleNotFound(c)
      const files = stringList(
        (r.error.details as { files_not_removed?: unknown } | undefined)?.files_not_removed,
      )
      return detail(c, id, statusOf(r.error.code, r.error.kind), {
        error: {
          ...pageError(r.error),
          ...(r.error.code === 'role_kind_immutable' ? { message: hide(KIND_ISSUE_TEXT) } : {}),
          problems: files.map(hide),
        },
        note,
      })
    }
    const { credential, secret } = r.data
    onces.set(value, { role: id, state: 'done', credential: credential.id, file: credential.file })
    // 明文原样显示（遮蔽会把它换成标记）；其余文字照常遮蔽。
    return gate.page(
      c,
      <IssuedPage
        id={hide(id)}
        name={await nameOf(id)}
        credential={hide(credential.id)}
        file={credential.file ? hide(credential.file) : null}
        secret={secret}
        step={stepOf(c)}
      />,
    )
  })

  // ---------- 撤销 ----------

  write('/roles/:id/credentials/:cid/revoke', async (c, form) => {
    const id = c.req.param('id') ?? ''
    const cid = c.req.param('cid') ?? ''
    const shown = await deps.principals.show(id)
    if (!shown.ok) return roleNotFound(c)
    // 只撤这个角色自己的凭据；编号对不上与不存在同样处理。
    if (!shown.data.credentials.some((cr) => cr.id === cid)) {
      return detail(c, id, 404, {
        error: {
          code: 'not_found',
          message: '这份凭据不属于这个角色，或者已经不存在了。请看下面最新的凭据列表。',
          problems: [],
        },
      })
    }
    const login = deps.connect?.logins(id).find((l) => l.credential_id === cid)
    const r = await deps.principals.revokeCredential(cid)
    if (!r.ok) {
      // 已在本次运行中失效、但没写进登记表：给出这一份的凭据文件与"重试保存撤销"（同一个撤销入口）。
      const file = (
        r.error.details as { credential_file?: { path?: unknown; removed?: unknown } } | undefined
      )?.credential_file
      return detail(c, id, statusOf(r.error.code, r.error.kind), {
        error: pageError(r.error),
        ...(r.error.code === 'hub_tokens_write_failed'
          ? {
              revokeRetry: {
                credential: hide(cid),
                file:
                  typeof file?.path === 'string' && file.removed !== true ? hide(file.path) : null,
                // 已在内存里撤销：它若已没有有效凭据，手里的任务这次就要列出来。
                affected: hideAll(deps.principals.affectedWithoutCredentials(id)),
              },
            }
          : {}),
      })
    }
    await deps.settle?.()
    // "重试保存撤销"再来时凭据早已是撤销状态，服务按约定给空分组；这个标志只决定展示方式：
    // 现查这个角色已没有有效凭据时手里的任务（不从表单收任务编号或分组）。
    const retried = formValue(form, 'retry') === '1'
    const ticket = keep({
      kind: 'result',
      role: id,
      result: {
        kind: 'revoked',
        credential: r.data.credential.id,
        login: login ? (login.ended === null ? 'cut' : 'removed') : null,
        file: r.data.credential_file,
        affected: retried ? deps.principals.affectedWithoutCredentials(id) : r.data.affected,
      },
    })
    return c.redirect(backTo(id, ticket, stepOf(c)), 303)
  })

  // ---------- 断开全部连接 ----------

  const { connect } = deps
  if (connect)
    write('/roles/:id/disconnect', async (c) => {
      const id = c.req.param('id') ?? ''
      const r = await connect.disconnectAll(id)
      if (!r.ok) {
        if (r.error.code === 'role_not_found') return roleNotFound(c)
        return detail(c, id, statusOf(r.error.code, r.error.kind), { error: pageError(r.error) })
      }
      await deps.settle?.()
      const ticket = keep({
        kind: 'result',
        role: id,
        result: {
          kind: 'disconnected',
          count: r.data.revoked.length,
          files: r.data.files_not_removed,
          affected: r.data.affected,
        },
      })
      return c.redirect(backTo(id, ticket, null), 303)
    })

  // ---------- 试单 ----------

  write('/roles/:id/trials', async (c, form) => {
    const id = c.req.param('id') ?? ''
    const once = trialOnces.get(formValue(form, '_once') ?? '')
    const refuse = (code: string, message: string) =>
      detail(c, id, 409, { error: { code, message, problems: [] } })
    if (!once || once.role !== id) {
      return refuse(
        'form_expired',
        '这一页已经过期，这次没有开新的一轮。请先看最近一次的结果，再决定要不要重跑。',
      )
    }
    if (once.started === null) {
      const latest = deps.ledger.roleLatestTrialRun(id)
      if (latest !== null && latest !== once.seen) {
        const shown = await deps.trials.show(id, latest)
        if (!shown.ok || !trialEnded(shown.data)) {
          return refuse(
            'form_expired',
            '打开页面之后，又开了一轮试一试，还没做完，所以这次没有重跑。请先看最近一次的结果，再决定要不要重跑。',
          )
        }
      }
    }
    // 上面等过，另一次提交可能已经开始了：这里再看一眼，中间不再等。
    once.started ??=
      once.credential === null ? deps.trials.start(id) : deps.trials.start(id, once.credential)
    const r = await once.started.catch((e: unknown) => {
      // 抛了异常也是没开成：别让它一直留在这张表单上。
      once.started = null
      throw e
    })
    if (!r.ok) {
      // 没开成：这张表单还能再交。
      once.started = null
      if (r.error.code === 'role_not_found') return roleNotFound(c)
      return detail(c, id, statusOf(r.error.code, r.error.kind), { error: pageError(r.error) })
    }
    await deps.settle?.()
    // 登录接入的回到它自己的接入页，那里看四步的结果。
    const login = deps.connect?.logins(id).find((l) => l.credential_id === once.credential)
    if (login) return c.redirect(connectHref(login.code), 303)
    // 提示词按主任务编号现生成（与服务返回的同一个模板），不用另存。
    return c.redirect(trialHref(id, r.data.run_id, stepOf(c)), 303)
  })

  app.get('/roles/:id/trials/:run', async (c) => {
    if (!gate.authed(c)) return gate.login(c)
    const id = c.req.param('id') ?? ''
    const run = c.req.param('run') ?? ''
    const shown = await deps.trials.show(id, run)
    if (!shown.ok) {
      return messagePage(c, 404, '找不到这一轮试一试', {
        code: 'not_found',
        message: '编号可能有误，或者它不属于这个角色。请回到角色页重新打开。',
        problems: [],
      })
    }
    const trial = shown.data
    const shownRole = await deps.principals.show(id)
    const ready = shownRole.ok && hasCredential(shownRole.data.credentials)
    const guide = await trialGuide(id, trial, 'trial', ready)
    const roleName = shownRole.ok ? (shownRole.data.role.role?.name ?? null) : null
    return gate.page(
      c,
      <TrialPage
        id={hide(id)}
        name={roleName === null ? null : hide(roleName)}
        roleFound={shownRole.ok}
        ready={ready}
        trial={hideAll(trial)}
        prompt={guide.prompt}
        stopped={guide.stopped}
        mustRerun={guide.mustRerun}
        step={stepOf(c)}
        now={deps.now()}
      />,
    )
  })

  return { trialOnce }
}
