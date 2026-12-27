import { isDeepStrictEqual } from 'node:util'
import {
  FLOW_HOURS_MAX,
  FLOW_NOTE_MAX,
  type FlowProblem,
  type FlowTemplate,
  flowDecision,
  hideSecrets,
  parseFlow,
  type RegisteredSecrets,
  type Result,
  sameModel,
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
  freshForm,
  noProblems,
  pickProblems,
  placeProblems,
  problemCount,
  readFlowForm,
  seatField,
} from './flow-form.ts'
import {
  BrokenFlowPage,
  ChooseTemplatePage,
  type FlowFormModel,
  FlowGonePage,
  FlowPage,
  NewFlowPage,
  type ProjectRef,
  type StartValues,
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
 * - 填模型只给此刻缺它的那几个人写，写进角色文件时那一项还得是空的；填好就记在那个角色上。
 */

export interface FlowPagesDeps {
  flows: FlowService
  /** 给没填过的角色填上模型（`PrincipalService.fillModel`）：已经有了的不覆盖，返回 `model_taken`。 */
  fillModel: (role: string, model: string) => Promise<Result<unknown>>
  home: string
  registeredSecrets: RegisteredSecrets
  settle?: () => Promise<void>
  now: () => number
}

type Failure = Extract<Result<unknown>, { ok: false }>['error']

/** 工作流页上列最近几次运行，和往前找多少次。 */
const RUNS_SHOWN = 5
const RUNS_LOOKED = 50
/** 选人表单最多多少项：20 个位置，加上候补、开关、当场填的模型，和每一项原来是什么。 */
const FLOW_FORM_PARTS_MAX = 256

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
    f: FlowForm,
    people: FlowPeople,
    labels: Record<string, string>,
    problems: FlowFormProblems = noProblems(),
    models: FlowFormModel['models'] = { typed: new Map(), errors: new Map() },
  ): FlowFormModel => ({
    def: hideAll(f.def),
    stored: f.stored,
    added: f.added,
    dropped: f.dropped,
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

  const wrongIn = (error: Failure): string => {
    const [first] =
      (error.details as { problems?: { message: string }[] } | undefined)?.problems ?? []
    return hide(first?.message ?? friendlyMessage(error) ?? error.message)
  }
  const taken = (model: string) =>
    hide(
      `没有用你写的：别处刚填过，现在登记的是“${model}”。就用它，把这一格清空再存；要改，去“bot 和角色”里它那一页改。`,
    )

  /**
   * 当场填的模型：只写给表单里选了、此刻正缺它的人，写不进去的说明为什么。还没写进去的留在 `typed`，
   * 用不上的（换掉了这个人、不要求不同模型了）不写也不留。
   */
  const fillModels = async (workspace: string, f: FlowForm, unpicked: boolean) => {
    const typed = new Map(f.models)
    const errors = new Map<string, string>()
    if (typed.size === 0) return { typed, errors }
    const checked = unpicked ? null : await flows.check(workspace, f.def)
    const lack = new Set(
      (checked?.ok ? checked.data.problems : []).flatMap((p) =>
        p.code === 'model_missing' ? (p.who ?? []) : [],
      ),
    )
    const people = await flows.people(workspace)
    const chosen = new Set(
      Object.values(f.def.places).flatMap((p) => [...p.who, ...(p.backup ?? [])]),
    )
    for (const [id, model] of f.models) {
      const person = people.ok ? people.data.people.find((p) => p.id === id) : undefined
      if (person === undefined || !chosen.has(id)) typed.delete(id)
      else if (person.model !== null) {
        if (sameModel(person.model, model)) typed.delete(id)
        else errors.set(id, taken(person.model))
      } else if (unpicked) continue
      else if (!lack.has(id)) typed.delete(id)
      else {
        const r = await deps.fillModel(id, model)
        if (r.ok) typed.delete(id)
        else if (r.error.code === 'model_taken')
          errors.set(id, taken((r.error.details as { model: string }).model))
        else errors.set(id, wrongIn(r.error))
      }
    }
    return { typed, errors }
  }

  /**
   * 交上来的选人表单：先填当场写的模型，再核。加减人、加减一步只重出表单，不核。
   * 都没有问题时 `ready` 为真，调用方去存。
   */
  const handle = async (workspace: string, f: FlowForm, action: string) => {
    const picks = pickProblems(f.def)
    const unpicked = problemCount(picks) > 0
    const models =
      action === DO.save
        ? await fillModels(workspace, f, unpicked)
        : { typed: f.models, errors: new Map<string, string>() }
    /** 填了还没存的，输入框留着，再加一份也不丢。 */
    const keepAsking = (p: FlowFormProblems) => {
      for (const id of models.typed.keys())
        for (const [place, { who, backup = [] }] of Object.entries(f.def.places))
          for (const [kind, list] of [
            ['who', who],
            ['backup', backup],
          ] as const) {
            const at = list.indexOf(id)
            if (at >= 0 && !p.askModel.has(id)) p.askModel.set(id, seatField(kind, place, at + 1))
          }
      return p
    }
    if (action !== DO.save)
      return { ready: false, problems: keepAsking(noProblems()), models } as const
    if (unpicked) return { ready: false, problems: keepAsking(picks), models } as const
    const checked = await flows.check(workspace, f.def)
    if (!checked.ok) return { ready: false, problems: keepAsking(picks), models } as const
    const found = keepAsking(placeProblems(f.def, checked.data.problems))
    return { ready: problemCount(found) === 0, problems: found, models } as const
  }

  // ---------- 加一个 ----------

  /** 模板里的位置是空的：照至少几个人摆好空位。 */
  const blankOf = (t: FlowTemplate, name: string, id: string) => ({
    ...t.definition,
    id,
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
  /** 还没用过的文件名：使用者看不到，第一次给他看表单时就定下，之后一路带着，同一张交几次都只有一个。 */
  const freeId = async (workspace: string, t: FlowTemplate) => {
    const listed = await flows.list(workspace)
    return numbered(new Set(listed.ok ? listed.data.map((f) => f.id) : []), t.id, '-')
  }

  app.get('/projects/:id/new-flow', async (c) => {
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
    const id = await freeId(project.ref, template)
    const def = blankOf(template, numbered(names, template.name, ' '), id)
    return gate.page(
      c,
      <NewFlowPage
        model={{
          project,
          template,
          form: formModel(freshForm(def), people.data, labelsOf(template)),
          error: null,
          existing: null,
        }}
      />,
    )
  })

  write('/projects/:id/new-flow', async (c, form) => {
    const project = await projectOf(c)
    if (project === null) return noProject(c)
    const template = flows.templates().find((t) => t.id === c.req.query('template'))
    if (template === undefined) return c.redirect(c.req.path, 303)
    const action = formValue(form, 'do') ?? DO.save
    const id = formValue(form, 'id') || (await freeId(project.ref, template))
    const f = readFlowForm(blankOf(template, template.name, id), form)
    const done = await handle(project.ref, f, action)
    let { problems } = done
    let error: PageError | null = null
    let existing: string | null = null
    if (done.ready) {
      const saved = await flows.save(project.ref, f.def, null)
      const got = saved.ok ? null : await flows.get(project.ref, id)
      const twice = got?.ok && sameFlow(got.data.definition, f.def)
      if (saved.ok || twice) {
        await deps.settle?.()
        return c.redirect(`${flowHref(project.ref, id)}?saved=1`, 303)
      }
      error = pageError(saved.error)
      if (saved.error.code === 'invalid_flow')
        problems = placeProblems(f.def, problemsIn(saved.error))
      if (saved.error.code === 'flow_changed') {
        // 这张表单已经存成过一个，或者名额刚被别处用掉：不覆盖它，换一个标识，由他决定要不要再建一个。
        existing = flowHref(project.ref, id)
        error = null
        f.def.id = await freeId(project.ref, template)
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
          existing,
        }}
      />,
      existing ? 409 : action === DO.save ? 422 : 200,
    )
  })

  // ---------- 一个工作流 ----------

  interface FlowExtra {
    status?: number
    error?: PageError | null
    start?: StartValues
    /** 改了一半的表单。 */
    edit?: { form: FlowForm; problems: FlowFormProblems; models: FlowFormModel['models'] }
    saved?: boolean
  }

  const flowPage = async (c: Context, project: ProjectRef, view: FlowView, x: FlowExtra = {}) => {
    const status = x.status ?? 200
    if (view.definition === null)
      return gate.page(
        c,
        <BrokenFlowPage
          project={project}
          flow={hideAll(view)}
          error={x.error ?? null}
          ask={hide(x.start?.ask ?? '')}
        />,
        status,
      )
    const people = await flows.people(project.ref)
    if (!people.ok) return unread(c, people.error)
    const definition = view.definition
    const templates = flows.templates()
    const template = templates.find((t) => t.id === view.id) ?? templates[0]
    const shown = x.edit?.form ?? freshForm(definition)
    const problems = x.edit?.problems ?? placeProblems(definition, view.problems)
    return gate.page(
      c,
      <FlowPage
        model={{
          project,
          flow: { ...hideAll(view), definition: hideAll(definition) },
          note: template?.note ?? '',
          start: {
            ...x.start,
            ask: hide(x.start?.ask ?? ''),
            key: x.start?.key ?? newFormKey(),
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

  /** 地址里的工作流；没有时出对应的页面。 */
  const opened = async (c: Context) => {
    const project = await projectOf(c)
    if (project === null) return { page: await noProject(c) }
    const got = await flows.get(project.ref, c.req.param('flow') ?? '')
    if (got.ok) return { project, view: got.data }
    if (got.error.code !== 'flow_not_found') return { page: await unread(c, got.error) }
    return { page: await gate.page(c, <FlowGonePage project={project} />, 404) }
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
    if (view.definition === null)
      return flowPage(c, project, view, { status: 409, error: brokenNow('没有保存') })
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
    const got = error === CHANGED && !changed ? await flows.get(project.ref, view.id) : null
    if (got?.ok === false) return gate.page(c, <FlowGonePage project={project} />, 404)
    const now = got?.data ?? view
    if (now.definition === null)
      return flowPage(c, project, now, { status: 409, error: brokenNow('没有保存') })
    const count = problemCount(problems)
    const saving = action === DO.save
    return flowPage(c, project, now, {
      status: error ? 409 : saving ? 422 : 200,
      error: error ?? (saving && count > 0 ? notSaved(count) : null),
      edit: {
        form: got === null ? f : readFlowForm(now.definition, form),
        problems,
        models: done.models,
      },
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
    const project = await projectOf(c)
    if (project === null) return noProject(c)
    const flow = c.req.param('flow') ?? ''
    const key = formValue(form, '_key') ?? ''
    const r = await flows.start({
      workspace: project.ref,
      flow,
      version: formValue(form, 'version') ?? '',
      ask,
      key,
    })
    if (r.ok) {
      await deps.settle?.()
      return c.redirect(runHref(r.data.run_id), 303)
    }
    const fresh = await flows.get(project.ref, flow)
    if (!fresh.ok) return gate.page(c, <FlowGonePage project={project} ask={hide(ask)} />, 404)
    if (fresh.data.definition === null)
      return flowPage(c, project, fresh.data, {
        status: 409,
        start: { ask, key },
        error: brokenNow('没有开跑'),
      })
    // 返回去改了要求再点的：上一次已经开跑了。换一个重发号，他再点一次就是新的一次。
    if (r.error.code === 'idempotency_conflict')
      return flowPage(c, project, fresh.data, {
        status: 409,
        start: {
          ask,
          key: newFormKey(),
          earlier: runHref((r.error.details as { run_id: string }).run_id),
        },
      })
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

/** 两份定义是不是一样：都照文件的写法读一遍再比。 */
const sameFlow = (a: unknown, b: unknown): boolean => {
  const [x, y] = [parseFlow(a), parseFlow(b)]
  return x.ok && y.ok && isDeepStrictEqual(x.definition, y.definition)
}

const originDenied: Failure = { kind: 'failure', code: 'origin_denied', message: '' }

const CHANGED: PageError = {
  code: 'flow_changed',
  message:
    '没有保存：这个工作流刚刚在别处改过。“怎么做”里是别处改过的样子。下面两边的都在：别处新改的已经带上，你改过的照你的。看一遍，没问题就再点一次“保存改动”。',
  problems: [],
}
/** 文件写坏了，为什么、怎么办那一页自己写着。 */
const brokenNow = (what: string): PageError => ({
  code: 'invalid_flow',
  message: `${what}：这个工作流的文件写坏了，现在不能用`,
  problems: [],
})
const notSaved = (n: number): PageError => ({
  code: 'invalid_flow',
  message: `还没有保存，有 ${n} 处要改，已经在下面标出来了。`,
  problems: [],
})
