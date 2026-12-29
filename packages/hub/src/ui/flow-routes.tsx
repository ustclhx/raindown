import { isDeepStrictEqual } from 'node:util'
import {
  FLOW_HOURS_MAX,
  FLOW_NOTE_MAX,
  type FlowProblem,
  type FlowTemplate,
  fail,
  flowDecision,
  hideSecrets,
  parseFlow,
  type RegisteredSecrets,
  type Result,
  sameModel,
} from '@raindown/core'
import type { Context, Hono } from 'hono'
import type { FlowPeople, FlowService, FlowView } from '../flows/types.ts'
import { localDate } from '../inbox/cadence.ts'
import { statusOf } from '../ledger/routes.ts'
import type { ModelsRefused } from '../principals/service.ts'
import { redactDeep } from '../secrets/redactor.ts'
import { friendlyMessage } from './error-text.ts'
import {
  DO,
  type FlowForm,
  type FlowFormProblems,
  freshForm,
  isWhole,
  noProblems,
  pickProblems,
  placeProblems,
  problemCount,
  readFlowForm,
  SEEN_DEF,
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
import { normLinks } from './norm-links.ts'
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
 * - 当场填的模型最后才写：版本、标识、人选、模型都核过能存了，才写进角色文件，再存工作流。没成的提交什么都不写。
 */

export interface FlowPagesDeps {
  flows: FlowService
  /** 给几个没填过的角色填上模型（`PrincipalService.fillModels`）：有一个填不了就一个都不写，返回 `models_refused`。 */
  fillModels: (models: Readonly<Record<string, string>>) => Promise<Result<unknown>>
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
    base: hideAll(f.base),
    spare: f.spare,
    gaps: f.gaps,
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

  const taken = (model: string) =>
    hide(
      `没有用你写的：别处刚填过，现在登记的是“${model}”。就用它，把这一格清空再存；要改，去“bot 和角色”里它那一页改。`,
    )
  /** 交上来的不是这一页完整的一张：整张不收，请他重新打开。 */
  const notWhole = (c: Context) =>
    gate.page(
      c,
      <MessagePage current="projects" title="没有保存" error={NOT_WHOLE} data="unchanged" />,
      400,
    )

  /** 填了还没存的，输入框留着，再加一份、别处改过也不丢。 */
  const keepAsking = (
    def: FlowForm['def'],
    typed: ReadonlyMap<string, string>,
    p: FlowFormProblems,
  ): FlowFormProblems => {
    for (const [place, { who, backup = [] }] of Object.entries(def.places))
      for (const [kind, list] of [
        ['who', who],
        ['backup', backup],
      ] as const)
        list.forEach((id, i) => {
          if (typed.has(id) && !p.askModel.has(id))
            p.askModel.set(id, seatField(kind, place, i + 1))
        })
    return p
  }

  /**
   * 核交上来的选人表单，什么都不写。加减人、加减一步只重出表单，不核。都没有问题时 `ready` 是要写进角色文件的模型，
   * 调用方去存（`store`）；不然是 null。模型只收表单里选了、此刻正缺它的人的；填不了的说明为什么，字都留着。
   */
  const handle = async (workspace: string, f: FlowForm, action: string) => {
    const typed = new Map(f.models)
    const errors = new Map<string, string>()
    const models = { typed, errors }
    const out = (p: FlowFormProblems, ready: Record<string, string> | null = null) => ({
      problems: keepAsking(f.def, typed, p),
      models,
      ready,
    })
    if (action !== DO.save) return out(noProblems())
    const people = await flows.people(workspace)
    const now = new Map(people.ok ? people.data.people.map((p) => [p.id, p.model]) : [])
    const chosen = new Set(
      Object.values(f.def.places).flatMap((p) => [...p.who, ...(p.backup ?? [])]),
    )
    for (const [id, model] of f.models) {
      const has = now.get(id)
      if (has === undefined || !chosen.has(id)) typed.delete(id)
      else if (has !== null) {
        if (sameModel(has, model)) typed.delete(id)
        else errors.set(id, taken(has))
      }
    }
    const picks = pickProblems(f.def)
    if (problemCount(picks) > 0) return out(picks)
    const bare = await flows.check(workspace, f.def)
    if (!bare.ok) return out({ ...noProblems(), rest: [pageError(bare.error).message] })
    const lack = new Set(
      bare.data.problems.flatMap((p) => (p.code === 'model_missing' ? (p.who ?? []) : [])),
    )
    // 不要求不同模型了的，用不上，不写也不留。
    for (const id of typed.keys()) if (!errors.has(id) && !lack.has(id)) typed.delete(id)
    const fill = Object.fromEntries([...typed].filter(([id]) => !errors.has(id)))
    const checked = await flows.check(workspace, f.def, fill)
    if (!checked.ok) return out({ ...noProblems(), rest: [pageError(checked.error).message] })
    const found = placeProblems(f.def, checked.data.problems)
    return problemCount(found) > 0 || errors.size > 0 ? out(found) : out(noProblems(), fill)
  }
  type Handled = Awaited<ReturnType<typeof handle>>

  /**
   * 都核过了才走到这里：再看一眼版本，写模型，存。模型填不了的记到 `done` 上，和没核过一样重出表单，返回 null。
   */
  const store = async (
    workspace: string,
    def: FlowForm['def'],
    seen: string | null,
    done: Handled,
  ): Promise<Result<FlowView> | null> => {
    const { typed, errors } = done.models
    const latest = await flows.get(workspace, def.id)
    if (!latest.ok && latest.error.code !== 'flow_not_found') return latest
    if ((latest.ok ? latest.data.version : null) !== seen)
      return fail('failure', 'flow_changed', CHANGED.message)
    const fill = done.ready ?? {}
    if (Object.keys(fill).length > 0) {
      const filled = await deps.fillModels(fill)
      if (!filled.ok && filled.error.code !== 'models_refused') return filled
      if (!filled.ok) {
        for (const [id, { now, message }] of Object.entries(filled.error.details as ModelsRefused))
          errors.set(id, now === undefined ? hide(message) : taken(now))
        return null
      }
      typed.clear()
      done.problems.askModel.clear()
    }
    return flows.save(workspace, def, seen)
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
    const id = formValue(form, 'id') ?? ''
    const blank = blankOf(template, template.name, id)
    if (id === '' || !isWhole(blank, form)) return notWhole(c)
    const f = readFlowForm(blank, form)
    let error: PageError | null = null
    let existing: string | null = null
    // 这张表单已经存成过一个，或者这个标识刚被别处用掉：一样的就回到那个；不一样的什么都不写，换一个标识，由他决定
    // 要不要再建一个。
    const twice = async () => {
      const got = await flows.get(project.ref, id)
      if (!got.ok) return null
      if (sameFlow(got.data.definition, f.def))
        return c.redirect(`${flowHref(project.ref, id)}?saved=1`, 303)
      existing = flowHref(project.ref, id)
      f.def.id = await freeId(project.ref, template)
      return null
    }
    const before = action === DO.save ? await twice() : null
    if (before !== null) return before
    const done = await handle(project.ref, f, existing === null ? action : DO.addReview)
    let { problems } = done
    if (done.ready !== null) {
      const saved = await store(project.ref, f.def, null, done)
      if (saved?.ok) {
        await deps.settle?.()
        return c.redirect(`${flowHref(project.ref, id)}?saved=1`, 303)
      }
      if (saved?.error.code === 'flow_changed') {
        const again = await twice()
        if (again !== null) return again
      } else if (saved !== null) {
        error = pageError(saved.error)
        if (saved.error.code === 'invalid_flow')
          problems = placeProblems(f.def, problemsIn(saved.error))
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
    const seen = formValue(form, 'version') ?? ''
    // 打开以后别处改过：两边的合在一起重出一张，照最新的版本摆，再点一次就照那张存。
    const changed = seen !== view.version
    const was = changed ? seenDef(form) : view.definition
    if (was === null || !isWhole(was, form)) return notWhole(c)
    const merged = (now: FlowView, definition: FlowForm['def']) => {
      const f = readFlowForm(definition, form, was)
      return flowPage(c, project, now, {
        status: 409,
        error: CHANGED,
        edit: {
          form: f,
          problems: keepAsking(f.def, f.models, pickProblems(f.def)),
          models: { typed: f.models, errors: new Map() },
        },
      })
    }
    if (changed) return merged(view, view.definition)
    const f = readFlowForm(view.definition, form)
    const done = await handle(project.ref, f, action)
    let { problems } = done
    let error: PageError | null = null
    if (done.ready !== null) {
      const saved = await store(project.ref, f.def, seen, done)
      if (saved?.ok) {
        await deps.settle?.()
        return c.redirect(`${flowHref(project.ref, view.id)}?saved=1`, 303)
      }
      if (saved?.error.code === 'flow_changed') {
        const now = await flows.get(project.ref, view.id)
        if (!now.ok) return gate.page(c, <FlowGonePage project={project} />, 404)
        return now.data.definition === null
          ? flowPage(c, project, now.data, { status: 409, error: brokenNow('没有保存') })
          : merged(now.data, now.data.definition)
      }
      if (saved !== null) {
        error = pageError(saved.error)
        if (saved.error.code === 'invalid_flow')
          problems = placeProblems(f.def, problemsIn(saved.error))
      }
    }
    const count = problemCount(problems)
    const saving = action === DO.save
    return flowPage(c, project, view, {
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
      words ??
      tooLong ??
      (['invalid_arguments', 'secret_detected'].includes(r.error.code)
        ? r.error.message
        : undefined)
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
                message: `没有开跑：${
                  r.error.code === 'norms_unclear'
                    ? '有规范要先改好。'
                    : hide(friendlyMessage(r.error) ?? r.error.message)
                }`,
                ...(await normLinks(
                  { home: deps.home, today: localDate(deps.now()), hide },
                  r.error,
                )),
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

/** 表单里带着的、他当时看到的那一版；读不出来是 null。 */
const seenDef = (form: FormValues): FlowForm['def'] | null => {
  try {
    const got = parseFlow(JSON.parse(formValue(form, SEEN_DEF) ?? ''))
    return got.ok ? got.definition : null
  } catch {
    return null
  }
}

/** 两份定义是不是一样：都照文件的写法读一遍再比。 */
const sameFlow = (a: unknown, b: unknown): boolean => {
  const [x, y] = [parseFlow(a), parseFlow(b)]
  return x.ok && y.ok && isDeepStrictEqual(x.definition, y.definition)
}

const NOT_WHOLE: PageError = {
  code: 'invalid_arguments',
  message: '没有保存：交上来的不是完整的一页，请重新打开这个工作流再改',
  problems: [],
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
