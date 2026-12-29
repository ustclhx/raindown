import {
  FLOW_HOURS_MAX,
  FLOW_NOTE_MAX,
  flowDecision,
  hideSecrets,
  type RegisteredSecrets,
  type Result,
} from '@raindown/core'
import type { Context, Hono } from 'hono'
import type { FlowService } from '../flows/types.ts'
import { statusOf } from '../ledger/routes.ts'
import { redactDeep } from '../secrets/redactor.ts'
import { friendlyMessage } from './error-text.ts'
import { runHref } from './flow-words.ts'
import {
  type FormValues,
  formValue,
  readLimitedForm,
  SMALL_FORM_MAX_BYTES,
  TOO_LARGE,
} from './forms.ts'
import { loadProjectNames, projectHref } from './project-names.ts'
import type { RunFacts } from './run-facts.ts'
import { RunPage, type TriedDecision } from './run-views.tsx'
import { MissingPage } from './source-parts.tsx'
import type { UiGate } from './task-routes.tsx'
import { MessagePage, type PageError } from './task-shared.tsx'

/**
 * 一次运行的网页入口（add-flows D12）。
 *
 * - 每个路由自己查会话；每个 `POST` 先查同源，再查会话，最后读表单；
 * - 能不能点全部问 `FlowService`；没成时重出整页，写过、选过的都留着。
 */

export interface FlowPagesDeps {
  flows: Pick<FlowService, 'run' | 'decide'>
  facts: RunFacts
  home: string
  registeredSecrets: RegisteredSecrets
  settle?: () => Promise<void>
  now: () => number
}

type Failure = Extract<Result<unknown>, { ok: false }>['error']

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
      const form = await readLimitedForm(c, SMALL_FORM_MAX_BYTES)
      if (form.ok) return handler(c, form.data)
      const long = (form.error.details as { reason?: string } | undefined)?.reason === TOO_LARGE
      return refused(long ? 413 : 400, '没有处理', pageError(form.error))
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
    const [names, pages] = [await loadProjectNames(deps.home, hide), await deps.facts.pages()]
    // 等着读名称时可能又有进展：最后才取运行和修改，中间不等别的，页面上的序号和内容是同一刻的。
    const run = flows.run(id)
    if (!run.ok) return noRun(c)
    const edits = run.data.legacy ? [] : deps.facts.edits(id)
    return gate.page(
      c,
      <RunPage
        model={{
          run: hideAll(run.data),
          pages,
          edits: await deps.facts.show(edits, names),
          showPages: c.req.query('pages') !== 'off',
          project: names.of(run.data.workspace),
          now: deps.now(),
          error: x.error ?? null,
          tried: x.tried ? hideAll(x.tried) : null,
        }}
      />,
      x.status,
    )
  }

  /** 工作流单独存的时候的两种地址，收藏过的还会打开。 */
  const moved = async (c: Context) => {
    if (!gate.authed(c)) return gate.login(c)
    const names = await loadProjectNames(deps.home, hide)
    const ref = `ws/${c.req.param('id')}`
    const known = names.refs.includes(ref)
    return gate.page(
      c,
      <MissingPage
        current="projects"
        title="这个地址不用了"
        code="flow_moved"
        what="几步做完的活现在写成一页做法，在项目页的“做法”里"
        href={known ? `${projectHref(ref)}#playbooks` : '/ui/projects'}
        go={known ? `去“${names.of(ref)}”的做法` : '看现在有哪些项目'}
      />,
      404,
    )
  }
  app.get('/projects/:id/new-flow', moved)
  app.get('/projects/:id/flows/:flow', moved)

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
