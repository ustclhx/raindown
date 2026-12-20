/** @jsxImportSource hono/jsx */
import { randomBytes } from 'node:crypto'
import { resolve } from 'node:path'
import {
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
  type Principal,
  policyVersion,
  type RegisteredSecrets,
  type Result,
  raindownLaunch,
  readPrincipal,
  renderAgentConfig,
  roleSessionToolDescriptions,
  roleSessionToolNames,
  trialPrompt,
} from '@raindown/core'
import type { Context, Hono } from 'hono'
import { html } from 'hono/html'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { statusOf } from '../ledger/routes.ts'
import { type LedgerStore, openLedger } from '../ledger/store.ts'
import { roleBriefOf } from '../ledger/tasks.ts'
import type { PrincipalService } from '../principals/service.ts'
import type { TrialService } from '../principals/trial.ts'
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
  type PreviewModel,
  RemovedPage,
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
const FIELD_KEYS = ['id', 'name', 'kind', 'workspaces', 'can', 'claim_minutes'] as const
const ROLE_FORM_FIELDS = new Set<string>(FIELD_KEYS)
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
  | { kind: 'trial'; role: string; run: string; prompt: string }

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
  const write = (path: string, handler: (c: Context, form: FormValues) => Promise<Response>) =>
    app.post(path, async (c) => {
      if (!gate.sameOrigin(c)) {
        return messagePage(c, 403, '这次操作没有生效', {
          code: 'origin_denied',
          message: friendlyMessage({ code: 'origin_denied', message: '' }) ?? '',
          problems: [],
        })
      }
      if (!gate.authed(c)) return gate.login(c)
      const form = await readLimitedForm(c, SMALL_FORM_MAX_BYTES)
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
        add(key, key === 'claim_minutes' ? CLAIM_MINUTES_HINT : message)
      }
    }
    return map
  }

  const unknownFields = (form: FormValues, allowed: Set<string>) =>
    [...form.keys()].filter((k) => !allowed.has(k))

  const badForm = (): PageError => ({
    code: 'invalid_arguments',
    message: '表单内容不合法，没有保存。请刷新页面后重新填写。',
    problems: [],
  })

  // ---------- 角色列表 ----------

  const trialSummary = (id: string): TrialSummary | null => {
    const run = deps.ledger.roleLatestTrialRun(id)
    if (run === null) return null
    const shown = deps.trials.show(id, run)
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
      ? listed.data.roles.map((r) => ({
          id: r.id,
          name: r.role?.name ?? null,
          kind: r.role?.kind ?? null,
          workspaces: r.role?.workspaces ?? [],
          problems: r.problems.map((p) => p.message),
          active_credentials: r.active_credentials,
          trial: r.role ? trialSummary(r.id) : null,
        }))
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

  write('/roles', async (c, form) => {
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
  })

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
    const chosen = active.find((a) => a.id === c.req.query('credential')) ?? active.at(-1) ?? null
    const base = {
      tool,
      service,
      credential: chosen?.id ?? null,
      credentials: active.map((a) => a.id),
    }
    if (!role || !chosen?.file) return { ...base, result: null, error: null }
    const rendered = renderAgentConfig({
      tool,
      role: role.id,
      tools: roleSessionToolNames(role.can),
      service,
      home: resolve(deps.home),
      credentialFile: chosen.file,
      launch: raindownLaunch(),
    })
    return rendered.ok
      ? { ...base, result: rendered.data, error: null }
      : {
          ...base,
          result: null,
          error: '服务名只能用小写字母、数字和下划线，以字母开头，不超过 16 个字符；没有生成配置。',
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
    } = {},
  ) => {
    const shown = await deps.principals.show(id)
    if (!shown.ok) return roleNotFound(c)
    const { role: summary, credentials } = shown.data
    const role = summary.role
    const latestRun = role ? deps.ledger.roleLatestTrialRun(id) : null
    const latest = latestRun ? deps.trials.show(id, latestRun) : null
    const trial = latest?.ok ? latest.data : null
    const stored = recall(c.req.query('result'), id)
    const values: RoleFormValues = extra.values ?? {
      id,
      name: role?.name ?? '',
      kind: role?.kind ?? '',
      workspaces: role?.workspaces ?? [],
      can: role?.can ?? [],
      claim_minutes: role ? String(role.claim_minutes) : '',
    }
    const active = credentials.filter((cr) => cr.revoked_at === null)
    const model: RoleDetailModel = {
      ...hideAll({
        id,
        name: role?.name ?? null,
        kind: role?.kind ?? null,
        problems: summary.problems.map((p) => p.message),
        values,
        workspaces: await workspaceRefs(),
        credentials,
        preview: role ? await preview(role) : null,
        config: configModel(c, role, active),
        trial: {
          latest: trial,
          prompt:
            trial && !trial.finished && !isTerminalStatus(trial.status)
              ? stored?.kind === 'trial' && stored.run === trial.run_id
                ? stored.prompt
                : trialPrompt(trial.main_task_id)
              : null,
        },
        result: extra.result ?? (stored?.kind === 'result' ? stored.result : null),
      }),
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

  write('/roles/:id', async (c, form) => {
    const id = c.req.param('id') ?? ''
    const values = { ...formOf(form), id }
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
  })

  // ---------- 删除 ----------

  write('/roles/:id/remove', async (c) => {
    const id = c.req.param('id') ?? ''
    const r = await deps.principals.remove(id)
    if (!r.ok) {
      if (r.error.code === 'role_not_found') return roleNotFound(c)
      const files = (r.error.details as { files_not_removed?: unknown } | undefined)
        ?.files_not_removed
      return detail(c, id, statusOf(r.error.code, r.error.kind), {
        error: {
          ...pageError(r.error),
          problems: Array.isArray(files)
            ? files.filter((f) => typeof f === 'string').map(hide)
            : [],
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
          message: '这张签发表单已经过期，没有签发。请在下面重新点"签发一份凭据"。',
          problems: [],
        },
      })
    }
    if (once.state !== 'fresh') {
      const issued = once.state === 'done' ? once : null
      return c.html(
        page(
          <IssuedPage
            id={hide(id)}
            credential={issued ? hide(issued.credential) : '（正在签发）'}
            file={issued?.file ? hide(issued.file) : null}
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
      const files = (r.error.details as { files_not_removed?: unknown } | undefined)
        ?.files_not_removed
      return detail(c, id, statusOf(r.error.code, r.error.kind), {
        error: {
          ...pageError(r.error),
          problems: Array.isArray(files)
            ? files.filter((f) => typeof f === 'string').map(hide)
            : [],
        },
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

  write('/roles/:id/credentials/:cid/revoke', async (c) => {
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
    if (!r.ok)
      return detail(c, id, statusOf(r.error.code, r.error.kind), { error: pageError(r.error) })
    await deps.settle?.()
    const ticket = keep({
      kind: 'result',
      role: id,
      result: {
        kind: 'revoked',
        credential: r.data.credential.id,
        file: r.data.credential_file,
        affected: r.data.affected,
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
    const ticket = keep({ kind: 'trial', role: id, run: r.data.run_id, prompt: r.data.prompt })
    return c.redirect(
      `/ui/roles/${encodeURIComponent(id)}/trials/${encodeURIComponent(r.data.run_id)}?result=${ticket}`,
      303,
    )
  })

  app.get('/roles/:id/trials/:run', (c) => {
    if (!gate.authed(c)) return gate.login(c)
    const id = c.req.param('id') ?? ''
    const run = c.req.param('run') ?? ''
    const shown = deps.trials.show(id, run)
    if (!shown.ok) {
      return messagePage(c, 404, '找不到这一轮试单', {
        code: 'not_found',
        message: '试单编号可能有误，或者它不属于这个角色。请回到角色页重新打开。',
        problems: [],
      })
    }
    const trial = shown.data
    const stored = recall(c.req.query('result'), id)
    const open = !trial.finished && !isTerminalStatus(trial.status)
    const prompt = open
      ? stored?.kind === 'trial' && stored.run === trial.run_id
        ? stored.prompt
        : trialPrompt(trial.main_task_id)
      : null
    return c.html(
      page(
        <TrialPage
          id={hide(id)}
          trial={hideAll(trial)}
          prompt={prompt === null ? null : hide(prompt)}
          now={deps.now()}
        />,
      ),
    )
  })
}
