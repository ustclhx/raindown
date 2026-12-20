/** @jsxImportSource hono/jsx */
import {
  boardColumn,
  CHECKERS,
  DECISION_TEXT_MAX,
  foldTaskAttempts,
  hideSecrets,
  listDeliverables,
  loadWorkspaces,
  type RegisteredSecrets,
  type Result,
  type SheetProblem,
  type TaskView,
} from '@raindown/core'
import type { Context, Hono } from 'hono'
import { getCookie, setCookie } from 'hono/cookie'
import { html } from 'hono/html'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import type { DeliveryService } from '../delivery/service.ts'
import { statusOf } from '../ledger/routes.ts'
import type { LedgerStore } from '../ledger/store.ts'
import { readTaskStage, stageFromEvents } from '../ledger/task-stage.ts'
import type { TaskService } from '../ledger/tasks.ts'
import { USER_CALLER } from '../principals/caller.ts'
import { redactDeep } from '../secrets/redactor.ts'
import { friendlyMessage } from './error-text.ts'
import {
  BOARD_LAYOUT_COOKIE,
  FIELD_PREFIX,
  type FormValues,
  formLines,
  formValue,
  newFormKey,
  readLimitedForm,
  resolveBoardLayout,
  SMALL_FORM_MAX_BYTES,
  SUBMIT_FORM_MAX_BYTES,
  sheetRequestFromForm,
  TOO_LARGE,
} from './forms.ts'
import {
  type BlockedInfo,
  type BoardCard,
  BoardPage,
  type DecisionDraft,
  MessagePage,
  type NewTaskModel,
  NewTaskPage,
  type PageError,
  personLabel,
  type SubmitFormModel,
  TaskPage,
  type TaskPageModel,
} from './task-views.tsx'

/**
 * 看板、新建任务页、任务页与它们的写入口（add-delivery-tasks 第 7B 节，D14）。
 *
 * - 每个路由自己检查会话；每个 `POST` 先查同源 Origin，再查会话，通过后才读表单（`/ui` 的全局中间件
 *   只管 Host 与安全头，不能依赖）；
 * - 身份固定为使用者本人 `user`、渠道 `web`，不读任何请求头里的身份；
 * - 写入一律调用交付服务与任务服务（与接口、命令行同一份校验、查重和权限判断），不另写一套；
 * - 页面上的动态文字先用登记值名单与 `redactSecrets` 遮蔽，再交给 JSX 转义输出；
 *   交结果失败重渲染时，被判为疑似密钥的字段清空，不写回页面、隐藏字段或错误详情。
 */

/** 网页上的操作者：固定为本人。 */
const WEB_ACTOR = 'user'
/** 完成列最多显示几张（D11）。 */
export const BOARD_DONE_LIMIT = 50
/** 排列偏好 cookie 的有效期：一年。 */
const LAYOUT_COOKIE_MAX_AGE = 365 * 24 * 60 * 60

export interface TaskPagesDeps {
  ledger: LedgerStore
  tasks: TaskService
  delivery: DeliveryService
  home: string
  /** 已登记密钥值的替换函数，与账本写入用的名单相同。 */
  registeredSecrets: RegisteredSecrets
  /** 写入成功后等收件箱反应器处理完，使随后打开的页面看到最新状态。 */
  settle?: () => Promise<void>
  now: () => number
}

/** `/ui` 应用提供的会话与来源检查。 */
export interface UiGate {
  authed(c: Context): boolean
  sameOrigin(c: Context): boolean
  /** 没有有效会话时的页面（提示运行 `raindown ui`，不含任何任务内容）。 */
  login(c: Context): Response | Promise<Response>
}

const page = (node: unknown) => html`<!doctype html>${node}`

type Failure = Extract<Result<unknown>, { ok: false }>['error']

/**
 * 有逐项问题时，总说明只留开头那句：服务的说明往往把各项问题再拼一遍（例如
 * "交付约定 x 不合法：checks：……"、多行的"结果单有 N 个问题……"），页面上不重复显示。
 */
function leadOf(message: string, problems: readonly string[]): string {
  if (problems.length === 0) return message
  let lead = message.split('\n')[0] ?? message
  for (const p of problems) {
    const at = lead.indexOf(p)
    if (at > 0) lead = lead.slice(0, at)
  }
  return lead.replace(/[：:；;，,\s]+$/u, '')
}

/** 签收备注与退回原因在框旁的中文提示（与服务的校验一致：去掉首尾空白后 1–2000 字）。 */
function decisionHint(kind: 'accept' | 'return', text: string): string | null {
  const what = kind === 'return' ? '退回原因' : '签收备注'
  const n = text.trim().length
  // 签收备注可以不写（空的不会发给服务），所以空备注不是出错的原因。
  if (n === 0) return kind === 'return' ? `请写明${what}` : null
  if (n > DECISION_TEXT_MAX)
    return `${what}最多 ${DECISION_TEXT_MAX} 字，现在 ${n} 字，请删减后再提交`
  return `${what}没有通过检查，请修改后再提交`
}

export function mountTaskPages(app: Hono, deps: TaskPagesDeps, gate: UiGate): void {
  const { ledger } = deps
  const hide = (text: string) => hideSecrets(text, deps.registeredSecrets)
  const hideDeep = <T,>(value: T): T => redactDeep(value, hide)

  /** 失败结果转成页面上的提示：错误码、说明与逐条问题，全部遮蔽。 */
  const pageError = (error: Failure): PageError => {
    const details = error.details as unknown
    const list = Array.isArray(details)
      ? details
      : details !== null &&
          typeof details === 'object' &&
          Array.isArray((details as { problems?: unknown }).problems)
        ? ((details as { problems: unknown[] }).problems as unknown[])
        : []
    const problems = list.flatMap((p) => {
      if (p === null || typeof p !== 'object') return []
      const o = p as Record<string, unknown>
      const message = typeof o.message === 'string' ? o.message : null
      if (message === null) return []
      return [typeof o.path === 'string' && o.path ? `${o.path}：${message}` : message]
    })
    return {
      code: error.code,
      message: hide(friendlyMessage(error) ?? leadOf(error.message, problems)),
      problems: problems.map(hide),
    }
  }

  const messagePage = (c: Context, status: number, title: string, error: PageError) =>
    c.html(page(<MessagePage title={title} error={error} />), status as ContentfulStatusCode)

  const notFound = (c: Context) =>
    messagePage(c, 404, '找不到这张任务', {
      code: 'not_found',
      message: '任务编号可能有误。',
      problems: [],
    })

  const failureStatus = (error: Failure) => statusOf(error.code, error.kind)

  // ---------- 看板 ----------

  const card = (task: TaskView): BoardCard => {
    const stage = readTaskStage(ledger, task)
    const c = task.contract
    const who =
      c.kind === 'delivery'
        ? (task.claim?.claimant ?? null)
        : task.lease
          ? `${task.lease.node_id} · ${c.executor}`
          : null
    return {
      id: task.id,
      goal: c.goal,
      workspace: task.workspace,
      kind: c.kind,
      status: task.status,
      stage,
      column: boardColumn(task, stage),
      who: who === null ? null : personLabel(who),
      updated_at: task.updated_at,
    }
  }

  const workspaceRefs = async (): Promise<string[]> => {
    const loaded = await loadWorkspaces(deps.home)
    return loaded.ok ? loaded.data.workspaces.map((w) => w.ref) : []
  }

  app.get('/board', async (c) => {
    if (!gate.authed(c)) return gate.login(c)
    const { layout, remember } = resolveBoardLayout(
      c.req.query('layout'),
      getCookie(c, BOARD_LAYOUT_COOKIE),
    )
    if (remember) {
      // 只记排列这一项显示偏好，不进账本、不进配置文件。
      setCookie(c, BOARD_LAYOUT_COOKIE, layout, {
        path: '/ui',
        sameSite: 'Lax',
        httpOnly: true,
        maxAge: LAYOUT_COOKIE_MAX_AGE,
      })
    }
    const workspace = c.req.query('workspace') || null
    // 看板不列试单（add-role-claims D6）：与项目筛选一样在截断之前。
    const filter = { ...(workspace === null ? {} : { workspace }), trial: 'exclude' as const }
    const open = ledger
      .listTasks({ ...filter, open_only: true, limit: -1 })
      .sort((a, b) => (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0))
    // 完成列：项目筛选在截断之前（第 2 节的完成列查询）。
    const done = ledger.recentFinishedTasks({ ...filter, limit: BOARD_DONE_LIMIT })
    const cards = hideDeep([...open, ...done].map(card))
    const model = {
      layout,
      workspace: workspace === null ? null : hide(workspace),
      workspaces: hideDeep(await workspaceRefs()),
      cards,
      now: deps.now(),
    }
    return c.html(page(<BoardPage model={model} />))
  })

  // ---------- 新建任务 ----------

  const newTaskModel = async (
    values: NewTaskModel['values'],
    error: PageError | null = null,
    submitted = false,
  ): Promise<NewTaskModel> => {
    const listed = listDeliverables(deps.home, {
      registry: CHECKERS,
      registeredSecrets: deps.registeredSecrets,
    })
    const deliverables = listed.entries.flatMap((e) =>
      e.ok ? [{ name: e.name, title: e.title, version: e.version }] : [],
    )
    return {
      workspaces: hideDeep(await workspaceRefs()),
      deliverables: hideDeep(deliverables),
      values: hideDeep(values),
      key: newFormKey(),
      error,
      submitted,
    }
  }

  // 必须在 `/tasks/:id` 之前登记。
  app.get('/tasks/new', async (c) => {
    if (!gate.authed(c)) return gate.login(c)
    const model = await newTaskModel({
      // 没指定项目时预选第一个，和浏览器原本的默认一致；约定预选 general。
      workspace: c.req.query('workspace') ?? (await workspaceRefs())[0] ?? '',
      goal: '',
      deliverable: 'general',
      context: '',
      parent: c.req.query('parent') ?? '',
    })
    return c.html(page(<NewTaskPage model={model} />))
  })

  // ---------- 任务页 ----------

  const emptyProblems = (): SubmitFormModel['problems'] => ({
    summary: [],
    fields: new Map(),
    other: [],
  })

  /** 读取任务页模型；`submit` 给出时用它代替空白的交结果表单（失败后保留输入）。 */
  const taskModel = (
    task: TaskView,
    extra: {
      error?: PageError | null
      submit?: Omit<SubmitFormModel, 'claim_id' | 'key'> | null
      decision?: DecisionDraft | null
    } = {},
  ): TaskPageModel => {
    const events = ledger.taskEvents(task.id)
    const terminal = ['done', 'failed', 'cancelled'].includes(task.status)
    const stage = terminal ? null : stageFromEvents(task, events)
    let blocked: BlockedInfo | null = null
    if (task.status === 'blocked') {
      const latest = events.findLast((e) => e.type === 'task.blocked')
      const p = latest?.type === 'task.blocked' ? latest.payload : null
      blocked = {
        reason: task.blocked?.reason ?? p?.reason ?? 'other',
        message: task.blocked?.message ?? p?.message ?? '',
        question: p?.question ?? null,
        missing: p?.missing ?? null,
        tried: p?.tried ?? null,
      }
    }
    const delivery = task.contract.kind === 'delivery'
    const claim = task.claim
    const canSubmit =
      delivery && task.status === 'running' && claim !== null && claim.claimant === WEB_ACTOR
    const submitBase = extra.submit ?? {
      summary: '',
      values: new Map<string, string>(),
      problems: emptyProblems(),
    }
    const model: Omit<TaskPageModel, 'submit' | 'decision'> = hideDeep({
      task,
      stage,
      claims: delivery ? ledger.taskClaims(task.id) : [],
      submissions: delivery ? ledger.taskSubmissions(task.id) : [],
      blocked,
      attempts: foldTaskAttempts(task, events),
      pending:
        delivery && task.status === 'verifying'
          ? (ledger.pendingSubmission(task.id)?.submission_id ?? null)
          : null,
      error: extra.error ?? null,
      now: deps.now(),
    })
    // 按字段名查的两张表用 Map：字段名可以叫 constructor 这类名字，普通对象会读到继承的属性。
    // 深度遮蔽不进 Map，这里逐项遮蔽键和值（键与同样遮蔽过的约定字段名一致）。
    const hiddenMap = <V,>(m: Map<string, V>, f: (v: V) => V) =>
      new Map([...m].map(([k, v]) => [hide(k), f(v)] as const))
    const submit: SubmitFormModel | null =
      canSubmit && claim
        ? {
            claim_id: hide(claim.claim_id),
            // 提交键在遮蔽之外生成：它是随机值，每次渲染都换一个新的。
            key: newFormKey(),
            summary: hide(submitBase.summary),
            values: hiddenMap(submitBase.values, hide),
            problems: {
              summary: submitBase.problems.summary.map(hide),
              fields: hiddenMap(submitBase.problems.fields, (l) => l.map(hide)),
              other: submitBase.problems.other.map(hide),
            },
          }
        : null
    // 签收、退回失败时回填的文字只对同一份待验收单有效。
    const draft = extra.decision ?? null
    const decision = draft && draft.submission_id === model.pending ? hideDeep(draft) : null
    return { ...model, submit, decision }
  }

  const renderTask = (
    c: Context,
    task: TaskView,
    status = 200,
    extra: Parameters<typeof taskModel>[1] = {},
  ) => c.html(page(<TaskPage model={taskModel(task, extra)} />), status as ContentfulStatusCode)

  app.get('/tasks/:id', (c) => {
    if (!gate.authed(c)) return gate.login(c)
    const id = c.req.param('id')
    const task = ledger.getTask(id)
    return task ? renderTask(c, task) : notFound(c)
  })

  // ---------- 写入口 ----------

  /**
   * 写入口的公共部分：先查同源，再查会话，都通过后才读表单（有硬上限）。
   * 处理函数拿到已读好的表单；任务不存在时统一返回 404。
   */
  const write = (
    path: string,
    max: number,
    handler: (c: Context, form: FormValues) => Promise<Response> | Response,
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
      const form = await readLimitedForm(c, max)
      if (!form.ok) {
        const tooLarge =
          (form.error.details as { reason?: string } | undefined)?.reason === TOO_LARGE
        return messagePage(c, tooLarge ? 413 : 400, '没有处理', pageError(form.error))
      }
      return handler(c, form.data)
    })

  /** 写入成功：等收件箱处理完，303 回任务页。 */
  const done = async (c: Context, id: string) => {
    await deps.settle?.()
    return c.redirect(`/ui/tasks/${encodeURIComponent(id)}`, 303)
  }

  /** 写入失败：重渲染任务页并显示原因；任务已不存在时 404。 */
  const failed = (c: Context, id: string, error: Failure) => {
    const task = ledger.getTask(id)
    if (!task) return notFound(c)
    return renderTask(c, task, failureStatus(error), { error: pageError(error) })
  }

  /**
   * 签收、退回失败：文字没通过检查时经遮蔽回填，并在框旁用中文说明怎么改；
   * 针对的结果单已不是当前待验收的那份（例如 stale_submission）时不回填，旧意见不带到新单上。
   */
  const decisionFailed = (
    c: Context,
    id: string,
    error: Failure,
    kind: 'accept' | 'return',
    submissionId: string,
    text: string,
  ) => {
    const task = ledger.getTask(id)
    if (!task) return notFound(c)
    const textProblem = error.code === 'invalid_arguments'
    const hint = textProblem ? decisionHint(kind, text) : null
    return renderTask(c, task, failureStatus(error), {
      error: hint ? { code: error.code, message: hint, problems: [] } : pageError(error),
      decision: { kind, submission_id: submissionId, text, problem: hint },
    })
  }

  /** 只有交付任务有网页上的写入口；托管任务的任务页只读。 */
  const deliveryTaskOr404 = (
    c: Context,
  ):
    | { task: TaskView; res?: undefined }
    | { task?: undefined; res: Response | Promise<Response> } => {
    const id = c.req.param('id') ?? ''
    const task = ledger.getTask(id)
    if (!task) return { res: notFound(c) }
    if (task.contract.kind !== 'delivery') {
      return {
        res: renderTask(c, task, 409, {
          error: {
            code: 'wrong_task_kind',
            message: '托管任务的页面只读，这个操作只用于交付任务',
            problems: [],
          },
        }),
      }
    }
    return { task }
  }

  write('/tasks', SMALL_FORM_MAX_BYTES, async (c, form) => {
    const values = {
      workspace: formValue(form, 'workspace') ?? '',
      goal: formValue(form, 'goal') ?? '',
      deliverable: formValue(form, 'deliverable') ?? '',
      context: formValue(form, 'context') ?? '',
      parent: (formValue(form, 'parent') ?? '').trim(),
    }
    const context = formLines(values.context)
    const key = formValue(form, '_key')
    // 项目与约定必须由使用者选定：空值按缺字段拒绝，不能落到接口的缺省约定 general 上。
    const missing = [
      ...(values.workspace.trim() ? [] : ['请选择项目']),
      ...(values.goal.trim() ? [] : ['请填写目标']),
      ...(values.deliverable.trim() ? [] : ['请选择交付约定']),
    ]
    if (missing.length > 0) {
      const model = await newTaskModel(
        values,
        { code: 'invalid_arguments', message: missing.join('；'), problems: [] },
        true,
      )
      return c.html(page(<NewTaskPage model={model} />), 400)
    }
    const r = await deps.delivery.createTask(
      {
        workspace: values.workspace,
        goal: values.goal,
        deliverable: values.deliverable,
        ...(context.length > 0 ? { context } : {}),
        ...(values.parent ? { parent: values.parent } : {}),
        ...(key ? { idempotency_key: key } : {}),
      },
      { caller: USER_CALLER },
    )
    if (r.ok) return done(c, r.data.task.id)
    const model = await newTaskModel(values, pageError(r.error), true)
    return c.html(
      page(<NewTaskPage model={model} />),
      failureStatus(r.error) as ContentfulStatusCode,
    )
  })

  write('/tasks/:id/claim', SMALL_FORM_MAX_BYTES, async (c) => {
    const { task, res } = deliveryTaskOr404(c)
    if (!task) return res
    const r = deps.delivery.claimTask(task.id, {}, { caller: USER_CALLER })
    return r.ok ? done(c, task.id) : failed(c, task.id, r.error)
  })

  write('/tasks/:id/submit', SUBMIT_FORM_MAX_BYTES, async (c, form) => {
    const { task, res } = deliveryTaskOr404(c)
    if (!task) return res
    const spec = task.deliverable?.spec
    if (!spec) return notFound(c)
    const r = deps.delivery.report(task.id, sheetRequestFromForm(form, spec), {
      caller: USER_CALLER,
    })
    if (r.ok) return done(c, task.id)
    const error = r.error
    const rejected = error.code === 'submission_rejected' || error.code === 'invalid_arguments'
    const problems = emptyProblems()
    const secretFields = new Set<string>()
    if (error.code === 'submission_rejected') {
      for (const p of (error.details as { problems?: SheetProblem[] } | undefined)?.problems ??
        []) {
        const text = p.message
        if (p.target === 'summary') problems.summary.push(text)
        else if (p.target === 'field' && spec.fields.some((f) => f.name === p.field)) {
          problems.fields.set(p.field, [...(problems.fields.get(p.field) ?? []), text])
          if (p.code === 'secret_suspected') secretFields.add(p.field)
        } else problems.other.push(text)
      }
    } else if (error.code === 'invalid_arguments' && Array.isArray(error.details)) {
      for (const p of error.details as { field?: string; message?: string }[]) {
        if (typeof p?.message !== 'string') continue
        if (p.field === 'summary') problems.summary.push(p.message)
        else problems.other.push(p.message)
      }
    }
    // 保留已填内容；被判为疑似密钥的字段清空，不写回页面。其余文字渲染前仍会再遮蔽一遍。
    const values = new Map<string, string>()
    for (const f of spec.fields) {
      const raw = form.get(`${FIELD_PREFIX}${f.name}`)
      if (raw === undefined || secretFields.has(f.name)) continue
      values.set(f.name, raw.join('\n'))
    }
    const status = rejected ? 422 : failureStatus(error)
    const fresh = ledger.getTask(task.id) ?? task
    // 逐项问题已经标在字段旁和表单顶部，错误区只留总说明。
    const banner = pageError(error)
    return renderTask(c, fresh, status, {
      error: {
        ...banner,
        message: hide(
          friendlyMessage(error) ?? (error.message.split('\n')[0] ?? '').replace(/：$/, '。'),
        ),
        problems: [],
      },
      submit: { summary: formValue(form, '_summary') ?? '', values, problems },
    })
  })

  write('/tasks/:id/reply', SMALL_FORM_MAX_BYTES, async (c, form) => {
    const { task, res } = deliveryTaskOr404(c)
    if (!task) return res
    const option = formValue(form, '_option')
    const text = option ?? formValue(form, '_text') ?? ''
    const r = deps.tasks.replyTask(
      task.id,
      { kind: 'text', ...(text.trim() ? { text } : {}) },
      { actor: WEB_ACTOR, via: 'web' },
    )
    return r.ok ? done(c, task.id) : failed(c, task.id, r.error)
  })

  write('/tasks/:id/accept', SMALL_FORM_MAX_BYTES, async (c, form) => {
    const { task, res } = deliveryTaskOr404(c)
    if (!task) return res
    const submissionId = formValue(form, '_submission') ?? ''
    const note = formValue(form, '_note') ?? ''
    const r = deps.delivery.acceptTask(
      task.id,
      { submission_id: submissionId, ...(note.trim() ? { note } : {}) },
      { caller: USER_CALLER },
    )
    return r.ok
      ? done(c, task.id)
      : decisionFailed(c, task.id, r.error, 'accept', submissionId, note)
  })

  write('/tasks/:id/return', SMALL_FORM_MAX_BYTES, async (c, form) => {
    const { task, res } = deliveryTaskOr404(c)
    if (!task) return res
    const submissionId = formValue(form, '_submission') ?? ''
    const reason = formValue(form, '_reason') ?? ''
    const r = deps.delivery.returnTask(
      task.id,
      { submission_id: submissionId, reason },
      { caller: USER_CALLER },
    )
    return r.ok
      ? done(c, task.id)
      : decisionFailed(c, task.id, r.error, 'return', submissionId, reason)
  })

  write('/tasks/:id/cancel', SMALL_FORM_MAX_BYTES, async (c) => {
    const { task, res } = deliveryTaskOr404(c)
    if (!task) return res
    const r = deps.tasks.cancelTask(task.id, { actor: WEB_ACTOR, caller: USER_CALLER })
    return r.ok ? done(c, task.id) : failed(c, task.id, r.error)
  })
}
