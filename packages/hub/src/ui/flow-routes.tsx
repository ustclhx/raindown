import {
  FLOW_HOURS_MAX,
  FLOW_NOTE_MAX,
  type FlowProblem,
  type FlowTemplate,
  flowDecision,
  hideSecrets,
  type RegisteredSecrets,
  type Result,
} from '@raindown/core'
import type { Context, Hono } from 'hono'
import type { FlowPeople, FlowService, FlowView } from '../flows/types.ts'
import { statusOf } from '../ledger/routes.ts'
import { redactDeep } from '../secrets/redactor.ts'
import { friendlyMessage } from './error-text.ts'
import {
  DO,
  type FlowForm,
  type FlowFormProblems,
  noProblems,
  pickProblems,
  placeProblems,
  problemCount,
  readFlowForm,
} from './flow-form.ts'
import {
  BrokenFlowPage,
  ChooseTemplatePage,
  type FlowFormModel,
  FlowGonePage,
  FlowPage,
  NewFlowPage,
  type ProjectRef,
} from './flow-form-views.tsx'
import { flowHref, runHref } from './flow-words.ts'
import {
  type FormValues,
  formValue,
  newFormKey,
  readLimitedForm,
  SMALL_FORM_MAX_BYTES,
  TOO_LARGE,
} from './forms.ts'
import { loadProjectNames } from './project-names.ts'
import { RunPage, type TriedDecision } from './run-views.tsx'
import { MissingPage } from './source-parts.tsx'
import { ProjectNotFoundPage } from './source-views.tsx'
import type { UiGate } from './task-routes.tsx'
import { MessagePage, type PageError } from './task-shared.tsx'

/**
 * 工作流的网页入口（add-flows D12）：选模板、选人、一个工作流、一次运行。
 *
 * - 每个路由自己查会话；每个 `POST` 先查同源，再查会话，最后读表单；
 * - 对不对、能不能开跑、能不能点全部问 `FlowService`；没成时重出整页，写过、选过的都留着；
 * - 填模型走改角色的那个入口，填好就记在那个角色上，工作流存没存成都留着。
 */

export interface FlowPagesDeps {
  flows: FlowService
  /** 改角色的入口（`PrincipalService.edit` 的 `model`）。 */
  setModel: (role: string, model: string) => Promise<Result<unknown>>
  home: string
  registeredSecrets: RegisteredSecrets
  settle?: () => Promise<void>
  now: () => number
}

type Failure = Extract<Result<unknown>, { ok: false }>['error']

/** 工作流页上列最近几次运行，和往前找多少次。 */
const RUNS_SHOWN = 5
const RUNS_LOOKED = 50
/** 选人表单最多多少项：20 个位置，加上候补、开关和当场填的模型。 */
const FLOW_FORM_PARTS_MAX = 128

export function mountFlowPages(app: Hono, deps: FlowPagesDeps, gate: UiGate): void {
  const { flows } = deps
  const hide = (text: string) => hideSecrets(text, deps.registeredSecrets)
  const hideAll = <T,>(value: T): T => redactDeep(value, hide)

  const pageError = (error: Failure): PageError => ({
    code: error.code,
    message: hide(friendlyMessage(error) ?? error.message),
    problems: [],
  })

  const write = (path: string, handler: (c: Context, form: FormValues) => Promise<Response>) =>
    app.post(path, async (c) => {
      const refused = (status: number, title: string, error: PageError) =>
        gate.page(
          c,
          <MessagePage current="projects" title={title} error={error} data="unchanged" />,
          status,
        )
      if (!gate.sameOrigin(c)) return refused(403, '这次操作没有生效', pageError(originDenied))
      if (!gate.authed(c)) return gate.login(c)
      const form = await readLimitedForm(c, SMALL_FORM_MAX_BYTES, FLOW_FORM_PARTS_MAX)
      if (form.ok) return handler(c, form.data)
      const long = (form.error.details as { reason?: string } | undefined)?.reason === TOO_LARGE
      return refused(long ? 413 : 400, '没有处理', pageError(form.error))
    })

  // ---------- 项目、人 ----------

  /** 地址里的项目；没有时出"找不到"。 */
  const projectOf = async (c: Context): Promise<ProjectRef | null> => {
    const ref = `ws/${c.req.param('id') ?? ''}`
    const names = await loadProjectNames(deps.home, hide)
    return names.refs.includes(ref) ? { ref, name: names.of(ref) } : null
  }
  const noProject = (c: Context) => gate.page(c, <ProjectNotFoundPage />, 404)
  /** 服务读不到时整页说明。 */
  const unread = (c: Context, error: Failure) =>
    gate.page(
      c,
      <MessagePage current="projects" title="没有打开" error={pageError(error)} data="unchanged" />,
      statusOf(error.code, error.kind),
    )

  // ---------- 选人表单 ----------

  const formModel = (
    f: Pick<FlowForm, 'def' | 'added'>,
    people: FlowPeople,
    labels: Record<string, string>,
    problems: FlowFormProblems = noProblems(),
    models: FlowFormModel['models'] = { typed: new Map(), errors: new Map() },
  ): FlowFormModel => ({
    def: hideAll(f.def),
    added: f.added,
    people: hideAll(people),
    problems: {
      seats: new Map([...problems.seats].map(([k, v]) => [k, v.map(hide)])),
      askModel: problems.askModel,
      rest: problems.rest.map(hide),
    },
    labels,
    // 像密钥的不写回页面。
    models: {
      typed: new Map([...models.typed].filter(([, text]) => hide(text) === text)),
      errors: models.errors,
    },
  })
  const problemsIn = (error: Failure): FlowProblem[] =>
    (error.details as { problems?: FlowProblem[] } | undefined)?.problems ?? []

  /**
   * 交上来的选人表单：先存当场填的模型，再核。加减人、加一步只重出表单，不核。
   * 都没有问题时 `ready` 为真，调用方去存。
   */
  const handle = async (workspace: string, f: FlowForm, action: string) => {
    const errors = new Map<string, string>()
    const typed = new Map<string, string>()
    if (action === DO.save)
      for (const [id, model] of f.models) {
        const r = await deps.setModel(id, model)
        if (r.ok) continue
        typed.set(id, model)
        const [why] = (r.error.details as { problems?: { message: string }[] } | undefined)
          ?.problems ?? [{ message: friendlyMessage(r.error) ?? r.error.message }]
        errors.set(id, hide(why?.message ?? r.error.message))
      }
    else for (const [id, model] of f.models) typed.set(id, model)
    const models = { typed, errors }
    /** 填了还没存的，输入框留着，再加一份也不丢。 */
    const keepAsking = (p: FlowFormProblems) => {
      for (const id of typed.keys()) {
        if (p.askModel.has(id)) continue
        for (const [place, { who }] of Object.entries(f.def.places)) {
          const at = who.indexOf(id)
          if (at >= 0 && !p.askModel.has(id)) p.askModel.set(id, `who.${place}.${at + 1}`)
        }
      }
      return p
    }
    if (action !== DO.save)
      return { ready: false, problems: keepAsking(noProblems()), models } as const
    const picks = pickProblems(f.def)
    if (problemCount(picks) > 0)
      return { ready: false, problems: keepAsking(picks), models } as const
    const checked = await flows.check(workspace, f.def)
    if (!checked.ok) return { ready: false, problems: keepAsking(picks), models } as const
    const found = keepAsking(placeProblems(f.def, checked.data.problems))
    return { ready: problemCount(found) === 0, problems: found, models } as const
  }

  // ---------- 加一个 ----------

  /** 模板里的位置是空的：照至少几个人摆好空位。 */
  const blankOf = (t: FlowTemplate, name: string) => ({
    ...t.definition,
    name,
    places: Object.fromEntries(
      Object.entries(t.definition.places).map(([key, place]) => [
        key,
        { ...place, who: Array.from({ length: t.places[key]?.need ?? 1 }, () => '') },
      ]),
    ),
  })
  const labelsOf = (t: FlowTemplate) =>
    Object.fromEntries(Object.entries(t.places).map(([key, p]) => [key, p.label]))
  const numbered = (taken: ReadonlySet<string>, base: string, join: string) => {
    if (!taken.has(base)) return base
    for (let n = 2; ; n++) if (!taken.has(`${base}${join}${n}`)) return `${base}${join}${n}`
  }

  app.get('/projects/:id/flows/new', async (c) => {
    if (!gate.authed(c)) return gate.login(c)
    const project = await projectOf(c)
    if (project === null) return noProject(c)
    const templates = flows.templates()
    const template = templates.find((t) => t.id === c.req.query('template'))
    if (template === undefined)
      return gate.page(c, <ChooseTemplatePage project={project} templates={templates} />)
    const [people, listed] = await Promise.all([flows.people(project.ref), flows.list(project.ref)])
    if (!people.ok) return unread(c, people.error)
    const names = new Set(listed.ok ? listed.data.map((f) => f.name) : [])
    const def = blankOf(template, numbered(names, template.name, ' '))
    return gate.page(
      c,
      <NewFlowPage
        model={{
          project,
          template,
          form: formModel(
            { def, added: { review: false, read: false } },
            people.data,
            labelsOf(template),
          ),
          error: null,
        }}
      />,
    )
  })

  write('/projects/:id/flows/new', async (c, form) => {
    const project = await projectOf(c)
    if (project === null) return noProject(c)
    const template = flows.templates().find((t) => t.id === c.req.query('template'))
    if (template === undefined) return c.redirect(c.req.path, 303)
    const action = formValue(form, 'do') ?? DO.save
    const f = readFlowForm(blankOf(template, template.name), form)
    const done = await handle(project.ref, f, action)
    let { problems } = done
    let error: PageError | null = null
    if (done.ready) {
      // 文件名使用者看不到，重名就往后数一个；刚好被别处占了再数一次。
      for (let again = 0; again < 3; again++) {
        const listed = await flows.list(project.ref)
        const ids = new Set(listed.ok ? listed.data.map((x) => x.id) : [])
        const id = numbered(ids, template.id, '-')
        const saved = await flows.save(project.ref, { ...f.def, id }, null)
        if (saved.ok) {
          await deps.settle?.()
          return c.redirect(`${flowHref(project.ref, id)}?saved=1`, 303)
        }
        error = pageError(saved.error)
        if (saved.error.code === 'invalid_flow')
          problems = placeProblems(f.def, problemsIn(saved.error))
        if (saved.error.code !== 'flow_changed') break
      }
    }
    const people = await flows.people(project.ref)
    if (!people.ok) return unread(c, people.error)
    const count = problemCount(problems)
    return gate.page(
      c,
      <NewFlowPage
        model={{
          project,
          template,
          form: formModel(f, people.data, labelsOf(template), problems, done.models),
          error: error ?? (action === DO.save && count > 0 ? notSaved(count) : null),
        }}
      />,
      action === DO.save ? 422 : 200,
    )
  })

  // ---------- 一个工作流 ----------

  interface FlowExtra {
    status?: number
    error?: PageError | null
    start?: { ask: string; key: string; error?: string }
    /** 改了一半的表单。 */
    edit?: { form: FlowForm; problems: FlowFormProblems; models: FlowFormModel['models'] }
    saved?: boolean
  }

  const flowPage = async (c: Context, project: ProjectRef, view: FlowView, x: FlowExtra = {}) => {
    const status = x.status ?? 200
    if (view.definition === null)
      return gate.page(
        c,
        <BrokenFlowPage project={project} flow={hideAll(view)} error={x.error ?? null} />,
        status,
      )
    const people = await flows.people(project.ref)
    if (!people.ok) return unread(c, people.error)
    const definition = view.definition
    const templates = flows.templates()
    const template = templates.find((t) => t.id === view.id) ?? templates[0]
    const shown: Pick<FlowForm, 'def' | 'added'> = x.edit?.form ?? {
      def: definition,
      added: { review: false, read: false },
    }
    const problems = x.edit?.problems ?? placeProblems(definition, view.problems)
    return gate.page(
      c,
      <FlowPage
        model={{
          project,
          flow: { ...hideAll(view), definition: hideAll(definition) },
          note: template?.note ?? '',
          start: {
            ask: hide(x.start?.ask ?? ''),
            key: x.start?.key ?? newFormKey(),
            error: x.start?.error,
          },
          form: formModel(shown, people.data, {}, problems, x.edit?.models),
          editing: x.edit !== undefined || view.problems.length > 0,
          runs: hideAll(
            flows
              .runs(project.ref, RUNS_LOOKED)
              .filter((r) => r.flow_id === view.id)
              .slice(0, RUNS_SHOWN),
          ),
          saved: x.saved ?? false,
          error: x.error ?? null,
          now: deps.now(),
        }}
      />,
      status,
    )
  }

  /** 地址里的工作流；没有时出对应的页面，`ask` 是正要开跑时写的话。 */
  const opened = async (c: Context, ask?: string) => {
    const project = await projectOf(c)
    if (project === null) return { page: await noProject(c) }
    const got = await flows.get(project.ref, c.req.param('flow') ?? '')
    if (got.ok) return { project, view: got.data }
    if (got.error.code !== 'flow_not_found') return { page: await unread(c, got.error) }
    const gone = <FlowGonePage project={project} {...(ask ? { ask: hide(ask) } : {})} />
    return { page: await gate.page(c, gone, 404) }
  }

  app.get('/projects/:id/flows/:flow', async (c) => {
    if (!gate.authed(c)) return gate.login(c)
    const at = await opened(c)
    if ('page' in at) return at.page
    return flowPage(c, at.project, at.view, { saved: c.req.query('saved') === '1' })
  })

  write('/projects/:id/flows/:flow', async (c, form) => {
    const at = await opened(c)
    if ('page' in at) return at.page
    const { project, view } = at
    if (view.definition === null) return flowPage(c, project, view, { status: 409 })
    const action = formValue(form, 'do') ?? DO.save
    const f = readFlowForm(view.definition, form)
    const seen = formValue(form, 'version') ?? ''
    // 打开以后别处改过：选好的留着，写明现在存着的已经变了，再点一次才存。
    const changed = seen !== view.version
    const done = await handle(project.ref, f, changed ? DO.addReview : action)
    let { problems } = done
    let error: PageError | null = changed ? CHANGED : null
    if (done.ready) {
      const saved = await flows.save(project.ref, f.def, seen)
      if (saved.ok) {
        await deps.settle?.()
        return c.redirect(`${flowHref(project.ref, view.id)}?saved=1`, 303)
      }
      if (saved.error.code === 'invalid_flow')
        problems = placeProblems(f.def, problemsIn(saved.error))
      error = saved.error.code === 'flow_changed' ? CHANGED : pageError(saved.error)
    }
    // 存的时候才发现变了的，按最新的那一版重出。
    const fresh = error === CHANGED ? await flows.get(project.ref, view.id) : null
    const count = problemCount(problems)
    const saving = action === DO.save
    return flowPage(c, project, fresh?.ok ? fresh.data : view, {
      status: error ? 409 : saving ? 422 : 200,
      error: error ?? (saving && count > 0 ? notSaved(count) : null),
      edit: { form: f, problems, models: done.models },
    })
  })

  write('/projects/:id/flows/:flow/remove', async (c, form) => {
    const at = await opened(c)
    if ('page' in at) return at.page
    const { project, view } = at
    const r = await flows.remove(project.ref, view.id, formValue(form, 'version') ?? '')
    if (!r.ok) {
      const fresh = await flows.get(project.ref, view.id)
      if (!fresh.ok) return gate.page(c, <FlowGonePage project={project} />, 404)
      return flowPage(c, project, fresh.data, {
        status: statusOf(r.error.code, r.error.kind),
        error:
          r.error.code === 'flow_changed'
            ? { ...CHANGED, message: '没有删：这个工作流刚刚在别处改过。看过现在的样子再删。' }
            : pageError(r.error),
      })
    }
    await deps.settle?.()
    return c.redirect(`/ui/projects/${encodeURIComponent(c.req.param('id') ?? '')}`, 303)
  })

  write('/projects/:id/flows/:flow/start', async (c, form) => {
    const ask = formValue(form, 'ask') ?? ''
    const at = await opened(c, ask)
    if ('page' in at) return at.page
    const { project, view } = at
    const key = formValue(form, '_key') ?? ''
    const r = await flows.start({
      workspace: project.ref,
      flow: view.id,
      version: formValue(form, 'version') ?? '',
      ask,
      key,
    })
    if (r.ok) {
      await deps.settle?.()
      return c.redirect(runHref(r.data.run_id), 303)
    }
    const fresh = await flows.get(project.ref, view.id)
    if (!fresh.ok) return gate.page(c, <FlowGonePage project={project} ask={hide(ask)} />, 404)
    // 重发号坏了的（旧页面、改过的表单）换一个，不然怎么点都不行。
    const words = ask.trim() === '' ? '还没写要它们做什么' : null
    const tooLong = problemsIn(r.error).find((p) => p.at === 'ask')?.message
    const wrong =
      words ?? tooLong ?? (r.error.code === 'invalid_arguments' ? r.error.message : undefined)
    return flowPage(c, project, fresh.data, {
      status: statusOf(r.error.code, r.error.kind),
      start: {
        ask,
        key: r.error.code === 'invalid_arguments' ? newFormKey() : key,
        ...(wrong === undefined ? {} : { error: hide(wrong) }),
      },
      error:
        wrong !== undefined
          ? { code: r.error.code, message: '没有开跑，有一处要改。', problems: [] }
          : r.error.code === 'flow_changed'
            ? {
                code: r.error.code,
                message:
                  '没有开跑：这个工作流刚刚在别处改过。你写的话还在，先看一眼下面“怎么做”，没问题再点“开跑”。',
                problems: [],
              }
            : {
                code: r.error.code,
                message: `没有开跑：${hide(friendlyMessage(r.error) ?? r.error.message)}`,
                problems: problemsIn(r.error).map((p) => hide(p.message)),
              },
    })
  })

  // ---------- 一次运行 ----------

  const noRun = (c: Context) =>
    gate.page(
      c,
      <MissingPage
        current="projects"
        title="找不到这次运行"
        code="flow_run_not_found"
        what="没有这次运行"
        href="/ui/projects"
        go="看现在有哪些项目"
      />,
      404,
    )
  const runPage = async (
    c: Context,
    id: string,
    x: { status?: number; error?: PageError; tried?: TriedDecision } = {},
  ) => {
    const names = await loadProjectNames(deps.home, hide)
    // 等着读项目名称时可能又有进展：最后才取运行，页面上的序号和内容是同一刻的。
    const run = flows.run(id)
    if (!run.ok) return noRun(c)
    return gate.page(
      c,
      <RunPage
        model={{
          run: hideAll(run.data),
          project: names.of(run.data.workspace),
          now: deps.now(),
          error: x.error ?? null,
          tried: x.tried ? hideAll(x.tried) : null,
        }}
      />,
      x.status,
    )
  }

  app.get('/runs/:run', (c) => (gate.authed(c) ? runPage(c, c.req.param('run')) : gate.login(c)))

  write('/runs/:run/decide', async (c, form) => {
    const id = c.req.param('run') ?? ''
    const seat = Number(c.req.query('seat') ?? '')
    const note = (formValue(form, '_note') ?? '').trim()
    const tried: TriedDecision = {
      op: c.req.query('op') ?? '',
      step: c.req.query('step') ?? '',
      seat: Number.isInteger(seat) && seat > 0 ? seat : null,
      note,
      to: formValue(form, 'to') ?? '',
      hours: (formValue(form, 'hours') ?? '').trim(),
    }
    const said = (status: number, code: string, message: string, noteError?: string) =>
      runPage(c, id, {
        status,
        error: { code, message, problems: [] },
        tried: { ...tried, noteError },
      })
    const { op, step } = tried
    const spot = { step, seat }
    const stopped = formValue(form, 'stopped_claim')
    const raw: Record<string, unknown> = {
      op,
      ...(op === 'seen' || op === 'once_more' || op === 'use_as_is' ? { step } : {}),
      ...(op === 'rework' ? { ...spot, note } : {}),
      ...(op === 'swap'
        ? { ...spot, to: tried.to, ...(stopped ? { stopped_claim: stopped } : {}) }
        : {}),
      ...(op === 'drop' ? spot : {}),
      ...(op === 'more_time' ? { hours: Number(tried.hours) } : {}),
    }
    const parsed = flowDecision.safeParse(raw)
    if (!parsed.success) {
      const wrong = 'invalid_arguments'
      if (op === 'swap' && tried.to === '') return said(422, wrong, '没有换人：还没选换成谁。')
      if (op === 'rework') {
        if (note === '')
          return said(422, wrong, '没有退回：写一句哪里要改，它才知道怎么改。', '写一句哪里要改')
        if ([...note].length > FLOW_NOTE_MAX)
          return said(422, wrong, '没有退回：写的话太长了。', `最多 ${FLOW_NOTE_MAX} 个字`)
      }
      if (op === 'more_time')
        return said(422, wrong, '没有延长：时间没填对。', `填 1 到 ${FLOW_HOURS_MAX} 之间的整数`)
      return said(400, wrong, '这次没有生效，请刷新页面后再点。')
    }
    const seen = Number(formValue(form, 'seen') ?? '')
    const r = await flows.decide(id, parsed.data, seen)
    if (r.ok) {
      await deps.settle?.()
      return c.redirect(runHref(id), 303)
    }
    if (r.error.code === 'flow_run_not_found') return noRun(c)
    return said(
      statusOf(r.error.code, r.error.kind),
      r.error.code,
      r.error.code === 'flow_run_changed'
        ? '刚才点的没有生效：你打开这一页以后又有了新的进展。先看看现在的情况，再点一次。'
        : r.error.code === 'stop_unconfirmed'
          ? '没有换人：要先确认原来那位已经停手，勾上再点一次。'
          : `没有生效：${hide(r.error.message)}`,
    )
  })
}

const originDenied: Failure = { kind: 'failure', code: 'origin_denied', message: '' }

const CHANGED: PageError = {
  code: 'flow_changed',
  message:
    '没有保存：这个工作流刚刚在别处改过。“怎么做”里是别处改过的样子，你选的还留着；要照你选的来，再点一次“保存改动”。',
  problems: [],
}
const notSaved = (n: number): PageError => ({
  code: 'invalid_flow',
  message: `还没有保存，有 ${n} 处要改，已经在下面标出来了。`,
  problems: [],
})
