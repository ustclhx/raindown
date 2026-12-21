/** @jsxImportSource hono/jsx */
import { randomBytes } from 'node:crypto'
import { resolve } from 'node:path'
import {
  AGENT_SERVICE_RE,
  AGENT_TOOLS,
  type AgentTool,
  CHECKERS,
  DEFAULT_AGENT_SERVICE,
  hideSecrets,
  isTerminalStatus,
  jsonBytes,
  loadDeliverable,
  loadWorkspaces,
  operations,
  PRINCIPAL_WORKSPACES_MAX,
  type Principal,
  policyVersion,
  type RegisteredSecrets,
  type Result,
  type RoleSummaryView,
  raindownLaunch,
  readPrincipal,
  renderAgentConfig,
  roleSessionToolDescriptions,
  roleSessionToolNames,
  type ShowRoleTrialData,
  trialPrompt,
} from '@raindown/core'
import type { Context, Hono } from 'hono'
import { html } from 'hono/html'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { statusOf } from '../ledger/routes.ts'
import { type LedgerStore, openLedger } from '../ledger/store.ts'
import { roleBriefOf } from '../ledger/tasks.ts'
import type { PrincipalService } from '../principals/service.ts'
import type { TrialContinuation, TrialService } from '../principals/trial.ts'
import { redactDeep } from '../secrets/redactor.ts'
import { friendlyMessage } from './error-text.ts'
import {
  type FormValues,
  formValue,
  readLimitedForm,
  SMALL_FORM_MAX_BYTES,
  TOO_LARGE,
} from './forms.ts'
import {
  type ConfigModel,
  type FieldProblems,
  IssuedPage,
  IssuingPage,
  type PreviewModel,
  RemovedPage,
  type RevokeRetry,
  type RoleDetailModel,
  RoleDetailPage,
  type RoleFormValues,
  type RoleListItem,
  type RoleResult,
  RolesPage,
  TrialPage,
  type TrialSummary,
  WizardPage,
} from './role-views.tsx'
import type { UiGate } from './task-routes.tsx'
import { MessagePage, type PageError } from './task-views.tsx'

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
  ledger: Pick<LedgerStore, 'roleLatestTrialRun'>
  home: string
  registeredSecrets: RegisteredSecrets
  now: () => number
  settle?: () => Promise<void>
}

const page = (node: unknown) => html`<!doctype html>${node}`

type Failure = Extract<Result<unknown>, { ok: false }>['error']

/** 一次性结果与签发随机值各自最多留多少条、留多久。 */
const RESULTS_MAX = 64
const RESULT_TTL_MS = 30 * 60_000
const ONCE_MAX = 256

/** 表单项 → 页面上的叫法（问题路径不原样显示英文字段名）。 */
const KIND_MISMATCH_LIST_TEXT = '文件里的类别与已锁定的类别不一致，请打开角色页查看。'
const KIND_ISSUE_TEXT = '这次没有签发凭据。请先把角色类别恢复为原来的类别。'
const KIND_CHOICE_HINT = '请在两种类别里选一种。'
const FIELD_KEYS = ['id', 'name', 'kind', 'workspaces', 'can', 'claim_minutes'] as const
const ROLE_FORM_FIELDS = new Set<string>(FIELD_KEYS)
/** 角色表单每个选中的项目单占一项：项目上限再留出标识、名字、类别、能力和领取时长。 */
const ROLE_FORM_PARTS_MAX = PRINCIPAL_WORKSPACES_MAX + 5
const CLAIM_MINUTES_HINT = '领取时长要在 5 分钟到 7 天（10080 分钟）之间，填整数分钟'

/** 预览里的样例任务目标。 */
const SAMPLE_GOAL =
  '（样例）把上周收到的用户反馈整理成一页摘要，列出最常见的三个问题和建议的处理办法'

type Stored =
  | {
      kind: 'removed'
      role: string
      revoked: string[]
      files: string[]
      affected: RoleResult['affected']
    }
  | { kind: 'result'; role: string; result: RoleResult }

export function mountRolePages(app: Hono, deps: RolePagesDeps, gate: UiGate): void {
  // 页面上的动态文字：登记值名单与疑似密钥都换成标记，再交给 JSX 转义（与任务页同一套）。
  const hide = (text: string) => hideSecrets(text, deps.registeredSecrets)
  const hideAll = <T,>(value: T): T => redactDeep(value, hide)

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
  const newOnce = (role: string): string => {
    while (onces.size >= ONCE_MAX) {
      const oldest = onces.keys().next().value
      if (oldest === undefined) break
      onces.delete(oldest)
    }
    const value = randomBytes(16).toString('hex')
    onces.set(value, { role, state: 'fresh' })
    return value
  }

  // ---------- 公共部分 ----------

  const messagePage = (c: Context, status: number, title: string, error: PageError) =>
    c.html(page(<MessagePage title={title} error={error} />), status as ContentfulStatusCode)

  const roleNotFound = (c: Context) =>
    messagePage(c, 404, '找不到这个角色', {
      code: 'role_not_found',
      message: '这个角色不存在，可能已经被删除了。请回到角色列表看看现在有哪些角色。',
      problems: [],
    })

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

  const workspaceRefs = async (): Promise<string[]> => {
    const loaded = await loadWorkspaces(deps.home)
    return loaded.ok ? loaded.data.workspaces.map((w) => w.ref) : []
  }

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

  const roleHref = (id: string, ticket?: string) =>
    `/ui/roles/${encodeURIComponent(id)}${ticket ? `?result=${ticket}` : ''}`

  // ---------- 表单 ↔ 服务 ----------

  const formOf = (form: FormValues): RoleFormValues => ({
    id: (formValue(form, 'id') ?? '').trim(),
    name: formValue(form, 'name') ?? '',
    kind: formValue(form, 'kind') ?? '',
    workspaces: form.get('workspaces') ?? [],
    can: form.get('can') ?? [],
    claim_minutes: (formValue(form, 'claim_minutes') ?? '').trim(),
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
        const key = (FIELD_KEYS as readonly string[]).includes(head) ? head : ''
        add(
          key,
          key === 'claim_minutes'
            ? CLAIM_MINUTES_HINT
            : key === 'kind'
              ? KIND_CHOICE_HINT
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
    message: '表单内容不合法，没有保存。请刷新页面后重新填写。',
    problems: [],
  })

  // ---------- 角色列表 ----------

  const trialSummary = async (id: string): Promise<TrialSummary | null> => {
    const run = deps.ledger.roleLatestTrialRun(id)
    if (run === null) return null
    const shown = await deps.trials.show(id, run)
    if (!shown.ok) return null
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
    const roles: RoleListItem[] = listed.ok
      ? await Promise.all(
          listed.data.roles.map(async (r) => {
            const shown = kindDisplay(r)
            const problems = r.problems.map((p) => p.message)
            if (shown.mismatch) problems.push(KIND_MISMATCH_LIST_TEXT)
            return {
              id: r.id,
              name: r.role?.name ?? null,
              kind: shown.kind,
              workspaces: r.role?.workspaces ?? [],
              problems,
              active_credentials: r.active_credentials,
              // 试单进度只看账本，角色文件有问题时也照实显示。
              trial: await trialSummary(r.id),
            }
          }),
        )
      : []
    return c.html(page(<RolesPage roles={hideAll(roles)} now={deps.now()} />))
  })

  // ---------- 向导第 ① 步与新建 ----------

  const emptyForm = (): RoleFormValues => ({
    id: '',
    name: '',
    kind: 'automated',
    workspaces: [],
    can: [],
    claim_minutes: '120',
  })

  const wizard = async (
    c: Context,
    status: number,
    values: RoleFormValues,
    error: PageError | null,
    problems: FieldProblems,
  ) =>
    c.html(
      page(
        <WizardPage
          model={{
            values: hideAll(values),
            workspaces: hideAll(await workspaceRefs()),
            error,
            problems,
          }}
        />,
      ),
      status as ContentfulStatusCode,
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
      if (unknownFields(form, ROLE_FORM_FIELDS).length > 0) {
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
      })
      if (r.ok) return c.redirect(roleHref(r.data.role.id), 303)
      const problems = fieldProblems(r.error)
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
          },
        },
        { actor: 'user' },
      )
      const task = written.ok ? scratch.getTask(id) : null
      if (!task) return null
      const brief = roleBriefOf(scratch, role, task)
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
    const asked = c.req.query('tool')
    const tool: AgentTool = (AGENT_TOOLS as readonly string[]).includes(asked ?? '')
      ? (asked as AgentTool)
      : 'claude'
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
      tool,
      service: safeService,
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
    const launch = raindownLaunch()
    const home = resolve(deps.home)
    const inputs = [home, chosen.file, launch.command, ...launch.args, service, role.id]
    if (inputs.some((text) => hide(text) !== text)) {
      return {
        ...base,
        error:
          '数据目录、凭据文件路径、启动命令、服务名或角色标识里有看起来像密钥的内容，为防止泄露，没有生成配置。请把这些内容改掉后再试。',
      }
    }
    const rendered = renderAgentConfig({
      tool,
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
    const rerun = place === 'role' ? '点下面的“重跑试单”' : '回到角色页点“重跑试单”'
    switch (reason) {
      case 'finished':
        return null
      case 'credential_revoked':
        return `这一轮领取时用的那份凭据已经撤销，这一轮接不下去了（试单要同一份凭据走完全程）。请给工具配好一份有效的凭据，再${rerun}开新的一轮。`
      case 'workspace_removed':
        return `这一轮试单所在的项目已经不在它的范围里，暂时接不下去。请先在角色页“能进哪些项目”里把它重新勾上，再刷新查看能否继续；不打算恢复的话，${rerun}开新的一轮。`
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
    if (hide(trial.main_task_id) !== trial.main_task_id) return none
    return { prompt: trialPrompt(trial.main_task_id), stopped: null, mustRerun: false }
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
    } = {},
  ) => {
    const shown = await deps.principals.show(id)
    if (!shown.ok) return roleNotFound(c)
    const { role: summary, credentials } = shown.data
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
    }
    // 类别锁定时，表单显示的就是实际会保存的那一个（提交端也按它补）。
    const values: RoleFormValues = lockedKind === null ? typed : { ...typed, kind: lockedKind }
    const problems = summary.problems.map((p) => p.message)
    if (mismatch) {
      problems.push(
        '文件里的类别与已锁定的类别不一致，凭据暂时不能用。保存会恢复为下方选中的类别。',
      )
    }
    const active = credentials.filter((cr) => cr.revoked_at === null)
    const guide = trial
      ? await trialGuide(id, trial, 'role')
      : { prompt: null, stopped: null, mustRerun: false }
    const model: RoleDetailModel = {
      ...hideAll({
        id,
        name: role?.name ?? null,
        kind: shownKind,
        problems,
        values,
        kindLocked: lockedKind !== null,
        workspaces: await workspaceRefs(),
        credentials,
        preview: role ? await preview(role) : null,
        result: extra.result ?? (stored?.kind === 'result' ? stored.result : null),
      }),
      // 配置与试单提示词是要原样复制的文字：不整段遮蔽，生成前已逐项检查过输入。
      config: configModel(c, role, active),
      trial: { latest: hideAll(trial), ...guide },
      issueNote: hide(extra.note ?? ''),
      revokeRetry: extra.revokeRetry ?? null,
      error: extra.error ?? null,
      editProblems: extra.problems ?? new Map(),
      once: newOnce(id),
      now: deps.now(),
    }
    return c.html(page(<RoleDetailPage model={model} />), status as ContentfulStatusCode)
  }

  app.get('/roles/:id', async (c) => {
    if (!gate.authed(c)) return gate.login(c)
    const id = c.req.param('id') ?? ''
    const stored = recall(c.req.query('result'), id)
    // 删除之后：角色文件已经没了，结果页只按服务当时返回的内容显示。
    if (stored?.kind === 'removed' && (await readPrincipal(deps.home, id)).state === 'absent') {
      return c.html(
        page(
          <RemovedPage
            id={hide(id)}
            revoked={hideAll(stored.revoked)}
            files={hideAll(stored.files)}
            affected={hideAll(stored.affected)}
          />,
        ),
      )
    }
    return detail(c, id, 200)
  })

  // ---------- 修改 ----------

  write(
    '/roles/:id',
    async (c, form) => {
      const id = c.req.param('id') ?? ''
      const values = { ...formOf(form), id }
      // 类别已锁定时页面上的单选框是禁用的（禁用的不会随表单提交）：整个字段没带才沿用原来的类别。
      const locked = deps.principals.kindEvidence(id)
      if (locked !== null && !form.has('kind')) values.kind = locked
      const allowed = new Set([...ROLE_FORM_FIELDS].filter((k) => k !== 'id'))
      if (unknownFields(form, allowed).length > 0) {
        return detail(c, id, 400, { error: badForm(), values })
      }
      const minutes = minutesOf(values.claim_minutes)
      if (!minutes.ok || minutes.value === undefined) {
        return detail(c, id, 422, {
          error: { code: 'invalid_role', message: '有一项没填对，还没有保存。', problems: [] },
          values,
          problems: new Map([['claim_minutes', [CLAIM_MINUTES_HINT]]]),
        })
      }
      const r = await deps.principals.edit(id, {
        name: values.name,
        kind: values.kind,
        workspaces: values.workspaces,
        can: values.can,
        claim_minutes: minutes.value,
      })
      if (!r.ok) {
        if (r.error.code === 'role_not_found') return roleNotFound(c)
        return detail(c, id, 422, {
          error: pageError(r.error),
          values,
          problems: fieldProblems(r.error),
        })
      }
      await deps.settle?.()
      const ticket = keep({
        kind: 'result',
        role: id,
        result: { kind: 'edited', affected: r.data.affected },
      })
      return c.redirect(roleHref(id, ticket), 303)
    },
    ROLE_FORM_PARTS_MAX,
  )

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
        return c.html(
          page(
            <RemovedPage
              id={hide(id)}
              revoked={[]}
              files={[]}
              affected={hideAll(deps.principals.affectedWithoutCredentials(id))}
              error={{
                code: r.error.code,
                message:
                  '凭据已全部撤销，角色也已经删除，这个角色不能再用了。但删除这件事没有记录进数据目录的变更记录里。请在命令行运行 raindown doctor，检查数据目录的状态。',
                problems: files.map((f) => `这份凭据文件没能删掉，请手动删除：${f}`),
              }}
            />,
          ),
          status as ContentfulStatusCode,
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
    return c.redirect(roleHref(id, ticket), 303)
  })

  // ---------- 签发 ----------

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
      return c.html(page(<IssuingPage id={hide(id)} />), 202)
    }
    if (once.state === 'done') {
      return c.html(
        page(
          <IssuedPage
            id={hide(id)}
            credential={hide(once.credential)}
            file={once.file ? hide(once.file) : null}
            secret={null}
          />,
        ),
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
    return c.html(
      page(
        <IssuedPage
          id={hide(id)}
          credential={hide(credential.id)}
          file={credential.file ? hide(credential.file) : null}
          secret={secret}
        />,
      ),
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
        file: r.data.credential_file,
        affected: retried ? deps.principals.affectedWithoutCredentials(id) : r.data.affected,
      },
    })
    return c.redirect(roleHref(id, ticket), 303)
  })

  // ---------- 试单 ----------

  write('/roles/:id/trials', async (c) => {
    const id = c.req.param('id') ?? ''
    const r = await deps.trials.start(id)
    if (!r.ok) {
      if (r.error.code === 'role_not_found') return roleNotFound(c)
      return detail(c, id, statusOf(r.error.code, r.error.kind), { error: pageError(r.error) })
    }
    await deps.settle?.()
    // 提示词按主任务编号现生成（与服务返回的同一个模板），不用另存。
    return c.redirect(
      `/ui/roles/${encodeURIComponent(id)}/trials/${encodeURIComponent(r.data.run_id)}`,
      303,
    )
  })

  app.get('/roles/:id/trials/:run', async (c) => {
    if (!gate.authed(c)) return gate.login(c)
    const id = c.req.param('id') ?? ''
    const run = c.req.param('run') ?? ''
    const shown = await deps.trials.show(id, run)
    if (!shown.ok) {
      return messagePage(c, 404, '找不到这一轮试单', {
        code: 'not_found',
        message: '试单编号可能有误，或者它不属于这个角色。请回到角色页重新打开。',
        problems: [],
      })
    }
    const trial = shown.data
    const guide = await trialGuide(id, trial, 'trial')
    const shownRole = await deps.principals.show(id)
    const roleName = shownRole.ok ? (shownRole.data.role.role?.name ?? null) : null
    return c.html(
      page(
        <TrialPage
          id={hide(id)}
          name={roleName === null ? null : hide(roleName)}
          roleFound={shownRole.ok}
          trial={hideAll(trial)}
          prompt={guide.prompt}
          stopped={guide.stopped}
          mustRerun={guide.mustRerun}
          now={deps.now()}
        />,
      ),
    )
  })
}
