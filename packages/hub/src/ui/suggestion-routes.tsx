/** @jsxImportSource hono/jsx */
import {
  CHECKERS,
  hideSecrets,
  listDeliverables,
  listPrincipals,
  loadDeliverable,
  loadPrincipal,
  type Principal,
  type RegisteredSecrets,
  type Result,
} from '@raindown/core'
import type { Context, Hono } from 'hono'
import { html } from 'hono/html'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { statusOf } from '../ledger/routes.ts'
import type { LedgerStore } from '../ledger/store.ts'
import { redactDeep } from '../secrets/redactor.ts'
import {
  assigneeOfChoice,
  choiceOfAssignee,
  type SuggestionService,
  TOUCH_TEXT,
} from '../suggestions/service.ts'
import { friendlyMessage } from './error-text.ts'
import { type FormValues, formValue, readLimitedForm, SMALL_FORM_MAX_BYTES } from './forms.ts'
import { SuggestionPage, type SuggestionPageModel, suggestionHref } from './suggestion-views.tsx'
import type { UiGate } from './task-routes.tsx'
import { MessagePage, type PageError, personLabel, taskHref } from './task-views.tsx'

/**
 * 建议页与它的批准、驳回入口（add-observations-and-triage D13、D18，第 9B 节）。
 *
 * - 读和写都调建议服务（与 `/v1/suggestions` 同一份）：展示内容、指纹、批准时的再核对都由服务裁决，
 *   网页不另写一套；身份固定为本人。
 * - 每个 `POST` 先查同源，再查会话，最后读表单。
 * - 批准被拒说"内容变了"时，按页面所见的执行人与约定（隐藏字段 `seen`，只用来说明，不参与裁决）
 *   与此刻的文件比，逐条写明是什么变了，再给出最新内容。
 */

export interface SuggestionPagesDeps {
  suggestions: SuggestionService
  ledger: Pick<LedgerStore, 'getSuggestion' | 'getTask'>
  home: string
  registeredSecrets: RegisteredSecrets
  now: () => number
  settle?: () => Promise<void>
}

type Failure = Extract<Result<unknown>, { ok: false }>['error']

const page = (node: unknown) => html`<!doctype html>${node}`

/** 批准表单认得的项。 */
const APPROVE_FIELDS = new Set(['assignee', 'deliverable', 'readonly', 'fingerprint', 'seen'])

/** 执行人或约定此刻不成立时的说明：发生了什么、怎么办。 */
const CANDIDATE_TEXT: Record<string, string> = {
  role_not_authorized:
    '指给的角色不能进这个项目（可能已被删除、暂时不能用，或项目被移出了它的范围）。请在下面换一个执行人或选“不指定”；也可以先到角色页把这个项目加回它的范围，再回来刷新。',
  unknown_deliverable: '选的交付约定现在不能用了。请在下面换一个交付约定再看。',
  invalid_deliverable: '选的交付约定写得有问题，暂时不能用。请在下面换一个，或先改好约定文件。',
}

/** 页面所见的执行人与约定（批准被拒时用来说清是什么变了）。 */
interface Seen {
  assignee: {
    id: string
    kind: string
    workspaces: string[]
    can: string[]
    reads_external: boolean
  } | null
  deliverable: { name: string; version: string }
}

const sameList = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && [...a].sort().join('\n') === [...b].sort().join('\n')

export function mountSuggestionPages(app: Hono, deps: SuggestionPagesDeps, gate: UiGate): void {
  const hide = (text: string) => hideSecrets(text, deps.registeredSecrets)
  const hideAll = <T,>(value: T): T => redactDeep(value, hide)

  const messagePage = (c: Context, status: number, title: string, error: PageError) =>
    c.html(page(<MessagePage title={title} error={error} />), status as ContentfulStatusCode)

  const notFound = (c: Context) =>
    messagePage(c, 404, '找不到这条建议', {
      code: 'not_found',
      message: '建议编号可能有误。请回到看板或“需要我的”看看现在有哪些建议。',
      problems: [],
    })

  const pageError = (error: Failure): PageError => ({
    code: error.code,
    message: hide(friendlyMessage(error) ?? error.message.split('\n')[0] ?? ''),
    problems: [],
  })

  const roles = async (): Promise<Principal[]> => {
    const { entries } = await listPrincipals(deps.home)
    return entries.flatMap((e) => (e.ok ? [e.principal] : []))
  }

  /** 页面所见的执行人与约定：按选择现读角色文件与约定副本。读不到的按"不成立"记，说明时照实比。 */
  const seenOf = async (choice: string, deliverable: string): Promise<Seen | null> => {
    const id = assigneeOfChoice(choice)
    const pinned = loadDeliverable(deps.home, deliverable, {
      registry: CHECKERS,
      registeredSecrets: deps.registeredSecrets,
    })
    if (!pinned.ok) return null
    let assignee: Seen['assignee'] = null
    if (id !== null) {
      const p = await loadPrincipal(deps.home, id)
      if (!p.ok) return null
      assignee = {
        id: p.data.id,
        kind: p.data.kind,
        workspaces: [...p.data.workspaces],
        can: [...p.data.can],
        reads_external: p.data.reads_external,
      }
    }
    return { assignee, deliverable: { name: pinned.data.name, version: pinned.data.version } }
  }

  const parseSeen = (raw: string | undefined): Seen | null => {
    if (!raw) return null
    try {
      const v = JSON.parse(raw) as Seen
      return v && typeof v === 'object' && v.deliverable ? v : null
    } catch {
      return null
    }
  }

  /** 页面所见与此刻的文件比，逐条写明变了什么（只写事实，不回显名字以外的内容）。 */
  const changes = async (
    seen: Seen | null,
    workspace: string,
    choice: string,
    deliverable: string,
  ): Promise<string[]> => {
    if (seen === null) return []
    const out: string[] = []
    const id = assigneeOfChoice(choice)
    if (id !== null && seen.assignee !== null) {
      const now = await loadPrincipal(deps.home, id)
      const who = `指给的角色 ${id} `
      if (!now.ok) out.push(`${who}现在不能用了（已删除，或角色文件有问题）`)
      else {
        const p = now.data
        if (!p.workspaces.includes(workspace)) out.push(`${who}已不能进项目 ${workspace}`)
        else if (!sameList(p.workspaces, seen.assignee.workspaces)) out.push(`${who}能进的项目变了`)
        if (!sameList(p.can, seen.assignee.can)) out.push(`${who}另外能做的事变了`)
        if (p.kind !== seen.assignee.kind) out.push(`${who}的类别变了`)
        if (p.reads_external !== seen.assignee.reads_external)
          out.push(`${who}能不能读外部内容变了`)
      }
    }
    const pinned = loadDeliverable(deps.home, deliverable, {
      registry: CHECKERS,
      registeredSecrets: deps.registeredSecrets,
    })
    if (!pinned.ok) out.push(`交付约定 ${deliverable} 现在不能用了`)
    else if (pinned.data.version !== seen.deliverable.version)
      out.push(`交付约定 ${deliverable} 改过了，现在是新的版本`)
    return out
  }

  /** 读取并渲染建议页。`choice` 是要看的组合（地址里的查询参数，或批准表单带回的）。 */
  const render = async (
    c: Context,
    id: string,
    query: Record<string, string>,
    status: number,
    extra: { error?: PageError | null; changed?: SuggestionPageModel['changed'] } = {},
  ) => {
    const record = deps.ledger.getSuggestion(id)
    if (!record) return notFound(c)
    const all = await roles()
    const names = new Map(all.map((r) => [r.id, r.name] as const))
    // 本人看详情：先按这一组合取；组合不成立时再按缺省取一次，照常显示全文。
    let shown = await deps.suggestions.show({ kind: 'user' }, id, query)
    let problem: string | null = null
    if (!shown.ok && shown.error.code !== 'not_found') {
      problem = CANDIDATE_TEXT[shown.error.code] ?? pageError(shown.error).message
      shown = await deps.suggestions.show({ kind: 'user' }, id, {})
    }
    if (!shown.ok) {
      if (shown.error.code === 'not_found') return notFound(c)
      return messagePage(c, statusOf(shown.error.code, shown.error.kind), '没有打开这条建议', {
        ...pageError(shown.error),
      })
    }
    const d = shown.data
    const content = d.content
    // 本人选的组合不成立时，退回去取的是缺省组合：它的指纹不能当成这一组合的给出去。
    const cand = problem === null ? d.candidate : undefined
    const pending = d.suggestion.state === 'pending'
    // 缺省组合也不成立时服务不给指纹：再问一次拿到原因。
    if (pending && !cand && problem === null) {
      const again = await deps.suggestions.show({ kind: 'user' }, id, {
        assignee: choiceOfAssignee(content.task.assignee),
      })
      problem = again.ok
        ? '这一组合现在不能批。请在下面换一个执行人或交付约定再看。'
        : (CANDIDATE_TEXT[again.error.code] ?? pageError(again.error).message)
    }
    const listed = listDeliverables(deps.home, {
      registry: CHECKERS,
      registeredSecrets: deps.registeredSecrets,
    })
    const deliverables = listed.entries.flatMap((e) =>
      e.ok ? [{ value: e.name, label: `${e.title}（${e.name} · 版本 ${e.version}）` }] : [],
    )
    const choice = pending
      ? {
          assignee: query.assignee ?? cand?.assignee ?? choiceOfAssignee(content.task.assignee),
          deliverable:
            query.deliverable ?? cand?.deliverable.name ?? content.task.deliverable ?? 'general',
          readonly: query.readonly !== undefined ? query.readonly === 'true' : false,
        }
      : null
    const candidate = cand
      ? {
          choice: cand.assignee,
          assignee:
            assigneeOfChoice(cand.assignee) === null
              ? null
              : `${personLabel(`role:${assigneeOfChoice(cand.assignee)}`, names)}${
                  all.find((r) => r.id === assigneeOfChoice(cand.assignee))?.reads_external
                    ? '（能读外部内容，只能接只读任务）'
                    : ''
                }`,
          deliverable: {
            name: cand.deliverable.name,
            version: cand.deliverable.version,
            label:
              deliverables.find((x) => x.value === cand.deliverable.name)?.label ??
              `${cand.deliverable.name}（版本 ${cand.deliverable.version}）`,
          },
          readonly: cand.readonly,
          fingerprint: cand.fingerprint,
          seen: JSON.stringify(await seenOf(cand.assignee, cand.deliverable.name)),
        }
      : null
    const assignees = [
      { value: 'none', label: '不指定：能进这个项目的角色都能领' },
      ...all
        .filter((r) => r.workspaces.includes(record.workspace))
        .map((r) => ({
          value: choiceOfAssignee(r.id),
          label: `${r.name && r.name !== r.id ? `${r.name}（${r.id}）` : r.id}${
            r.reads_external ? ' · 能读外部内容，只接只读任务' : ''
          }`,
        })),
    ]
    const model: SuggestionPageModel = hideAll({
      id: d.suggestion.id,
      state: d.suggestion.state,
      workspace: d.suggestion.workspace,
      by: personLabel(`role:${d.suggestion.by}`, names),
      by_in_scope: d.by_in_scope,
      created_at: d.suggestion.created_at,
      external: d.suggestion.external,
      goal: d.candidate?.goal ?? content.task.goal,
      why: content.why,
      touches: content.touches.map((t) => TOUCH_TEXT[t] ?? t).join('、'),
      target: content.target ?? null,
      from_task: content.from_task ?? null,
      replaces: content.replaces ?? null,
      effect: d.effect ? { task: d.effect.task, readonly: d.effect.readonly } : null,
      superseded_by: record.superseded_by,
      choice,
      candidate,
      problem: pending && !cand ? problem : null,
      assignees,
      deliverables,
      changed: extra.changed ?? null,
      error: extra.error ?? null,
      now: deps.now(),
    })
    return c.html(page(<SuggestionPage model={model} />), status as ContentfulStatusCode)
  }

  app.get('/suggestions/:id', async (c) => {
    if (!gate.authed(c)) return gate.login(c)
    const q = c.req.query()
    // 只认这三个查询参数；其余（例如旧链接里的东西）不带给服务，免得整页报参数不认识。
    const query: Record<string, string> = {}
    if (q.assignee) query.assignee = q.assignee
    if (q.deliverable) query.deliverable = q.deliverable
    // 复选框不勾时不随表单提交：从"换一种建法"表单来的（带了执行人）就按不勾算。
    if (q.readonly === 'true') query.readonly = 'true'
    else if (q.assignee !== undefined) query.readonly = 'false'
    return render(c, c.req.param('id'), query, 200)
  })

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
      if (!form.ok) return messagePage(c, 400, '没有处理', pageError(form.error))
      return handler(c, form.data)
    })

  write('/suggestions/:id/approve', async (c, form) => {
    const id = c.req.param('id') ?? ''
    if (!deps.ledger.getSuggestion(id)) return notFound(c)
    const assignee = formValue(form, 'assignee') ?? 'none'
    const deliverable = formValue(form, 'deliverable') ?? ''
    const readonly = formValue(form, 'readonly') === 'true'
    const fingerprint = formValue(form, 'fingerprint') ?? ''
    const query = {
      assignee,
      ...(deliverable ? { deliverable } : {}),
      readonly: readonly ? 'true' : 'false',
    }
    if ([...form.keys()].some((k) => !APPROVE_FIELDS.has(k))) {
      return render(c, id, query, 400, {
        error: {
          code: 'invalid_arguments',
          message: '表单内容不合法，这次没有批准。请刷新页面后重新操作。',
          problems: [],
        },
      })
    }
    // 没有指纹（页面上这一组合本来就不能批）：按这一组合再看一次，原因照实说。
    if (!fingerprint) {
      return render(c, id, query, 409, {
        error: {
          code: 'suggestion_changed',
          message: '这一组合现在不能批，这次没有批准。请看下面的说明换一个执行人或交付约定。',
          problems: [],
        },
      })
    }
    const r = await deps.suggestions.approve(id, {
      fingerprint,
      assignee,
      ...(deliverable ? { deliverable } : {}),
      readonly,
    })
    if (r.ok) {
      await deps.settle?.()
      return c.redirect(taskHref(r.data.effect.task), 303)
    }
    const code = r.error.code
    // 页面所见的组合已经不成立，或指纹对不上：都是"打开页面之后变了"（D13）。
    if (code === 'suggestion_changed' || Object.hasOwn(CANDIDATE_TEXT, code)) {
      const reasons = await changes(
        parseSeen(formValue(form, 'seen')),
        deps.ledger.getSuggestion(id)?.workspace ?? '',
        assignee,
        deliverable || 'general',
      )
      return render(c, id, query, 409, {
        changed: {
          reasons: reasons.map(hide),
          next: Object.hasOwn(CANDIDATE_TEXT, code)
            ? '下面是最新内容。这一组合现在不能批，请按下面的说明换一个执行人或交付约定再看。'
            : '下面是最新内容和批准后会建的任务，看过后再点批准。',
        },
      })
    }
    if (code === 'external_reader_limit') {
      return render(c, id, query, statusOf(code, r.error.kind), {
        error: {
          code,
          message:
            '这次没有批准：指给的角色能读外部内容，只能接只读任务。请在下面勾上“只读”或换一个执行人，按这个重新看后再批。',
          problems: [],
        },
      })
    }
    if (code === 'not_found') return notFound(c)
    return render(c, id, query, statusOf(code, r.error.kind), { error: pageError(r.error) })
  })

  write('/suggestions/:id/reject', async (c, form) => {
    const id = c.req.param('id') ?? ''
    if (!deps.ledger.getSuggestion(id)) return notFound(c)
    if ([...form.keys()].some((k) => k !== 'reason')) {
      return render(c, id, {}, 400, {
        error: {
          code: 'invalid_arguments',
          message: '表单内容不合法，这次没有驳回。请刷新页面后重新操作。',
          problems: [],
        },
      })
    }
    const reason = (formValue(form, 'reason') ?? '').trim()
    const r = deps.suggestions.reject(id, reason ? { reason } : {})
    if (r.ok) {
      await deps.settle?.()
      return c.redirect(suggestionHref(id), 303)
    }
    if (r.error.code === 'not_found') return notFound(c)
    return render(c, id, {}, statusOf(r.error.code, r.error.kind), {
      error: pageError(r.error),
    })
  })
}
