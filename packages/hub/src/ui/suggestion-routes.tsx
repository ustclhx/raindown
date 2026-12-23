/** @jsxImportSource hono/jsx */
import {
  CHECKERS,
  checkAssignee,
  externalExit,
  hideSecrets,
  listDeliverables,
  listPrincipals,
  loadDeliverable,
  loadPrincipal,
  type Principal,
  quotedCapability,
  type RegisteredSecrets,
  type Result,
  renderKbDiff,
  type suggestionsShowData,
  suggestionsShowRequest,
} from '@raindown/core'
import type { Context, Hono } from 'hono'
import { html } from 'hono/html'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { z } from 'zod'
import { statusOf } from '../ledger/routes.ts'
import type { LedgerStore } from '../ledger/store.ts'
import { redactDeep } from '../secrets/redactor.ts'
import {
  assigneeOfChoice,
  choiceOfAssignee,
  fingerprintOf,
  isTaskSuggestion,
  type SuggestionService,
  TOUCH_TEXT,
} from '../suggestions/service.ts'
import { deliverableLabels } from './deliverable-label.ts'
import { friendlyMessage } from './error-text.ts'
import { type FormValues, formValue, readLimitedForm, SMALL_FORM_MAX_BYTES } from './forms.ts'
import { diffRows, type KbReviewModel, KbReviewPage } from './kb-review-views.tsx'
import { SuggestionPage, type SuggestionPageModel, suggestionHref } from './suggestion-views.tsx'
import type { UiGate } from './task-routes.tsx'
import { MessagePage, type PageError, personLabel, taskHref } from './task-views.tsx'
import { webWording } from './wording.tsx'

/**
 * 建议页与它的批准、驳回入口（add-observations-and-triage D13、D18，第 9B 节）。
 *
 * - 读和写都调建议服务（与 `/v1/suggestions` 同一份）：展示内容、指纹、批准时的再核对都由服务裁决，
 *   网页不另写一套；身份固定为本人。
 * - 每个 `POST` 先查同源，再查会话，最后读表单。
 * - 批准被拒说"内容变了"时，按页面所见的执行人与约定（批准按钮中的快照，只用来说明，不参与裁决）
 *   与此刻的文件比，逐条写明是什么变了，再给出最新内容。
 */

export interface SuggestionPagesDeps {
  suggestions: SuggestionService
  ledger: Pick<LedgerStore, 'getSuggestion'>
  home: string
  registeredSecrets: RegisteredSecrets
  now: () => number
  settle?: () => Promise<void>
}

type Failure = Extract<Result<unknown>, { ok: false }>['error']

const page = (node: unknown) => html`<!doctype html>${node}`

/** 知识的三级在审阅页上的叫法。 */
const KB_TIER_TEXT = { norm: '规范', internal: '内部知识', skill: '技能' } as const

/** 批准表单认得的项。 */
const APPROVE_FIELDS = new Set(['assignee', 'deliverable', 'readonly', 'approval'])

/** 所选角色或约定此刻不成立时的说明：发生了什么、怎么办。 */
const CANDIDATE_TEXT: Record<string, string> = {
  role_not_authorized:
    '所选角色现在不能进这个项目（可能已删除、不可用，或未勾选此项目）。请在下方换一个角色或选“不指定”，也可以到角色页的“能进哪些项目”里勾上它后回来刷新。',
  unknown_deliverable: '所选的交付约定现在不能用了，请在下方换一个再看。',
  invalid_deliverable: '所选的交付约定写得有问题，暂时不能用。请在下方换一个，或先改好对应文件。',
}

/** 批准时发现变了：顶部已写明原因，批准区只留一句怎么办。 */
const CHANGED_PROBLEM = '按现在的建法没法建任务，请在下方重新选择。'

/** 页面所见的执行人与约定（批准被拒时用来说清是什么变了）。 */
const preview = z.strictObject({
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  assignee: z
    .strictObject({
      id: z.string(),
      kind: z.string(),
      workspaces: z.array(z.string()),
      can: z.array(z.string()),
      reads_external: z.boolean(),
    })
    .nullable(),
  deliverable: z.strictObject({ name: z.string(), version: z.string() }),
  readonly: z.boolean(),
})
type Seen = z.infer<typeof preview>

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
      message: '建议编号可能有误。请回到看板的“等你”或“全部提醒”看看现在有哪些建议。',
      problems: [],
    })

  const pageError = (error: Failure): PageError => ({
    code: error.code,
    message: hide(webWording(friendlyMessage(error) ?? error.message.split('\n')[0] ?? '')),
    problems: [],
  })

  const roles = async (): Promise<Principal[]> => {
    const { entries } = await listPrincipals(deps.home)
    return entries.flatMap((e) => (e.ok ? [e.principal] : []))
  }

  const parseSeen = (raw: string | undefined): Seen | null => {
    if (!raw) return null
    try {
      return preview.safeParse(JSON.parse(raw)).data ?? null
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
    names: ReadonlyMap<string, string>,
    titles: ReadonlyMap<string, string>,
  ): Promise<string[]> => {
    if (seen === null) return []
    const out: string[] = []
    const id = assigneeOfChoice(choice)
    if (id !== null && seen.assignee !== null) {
      const now = await loadPrincipal(deps.home, id)
      const who = personLabel(`role:${id}`, names)
      if (!now.ok) out.push(`${who}现在不能用了（已删除，或角色文件有问题）`)
      else {
        const p = now.data
        if (!p.workspaces.includes(workspace)) out.push(`${who}已不能进项目 ${workspace}`)
        else if (!sameList(p.workspaces, seen.assignee.workspaces)) out.push(`${who}能进的项目变了`)
        if (!sameList(p.can, seen.assignee.can)) out.push(`${who}权限变了`)
        if (p.kind !== seen.assignee.kind) out.push(`${who}类别变了`)
        if (p.reads_external !== seen.assignee.reads_external)
          out.push(`${who}能不能读外部内容变了`)
      }
    }
    const pinned = loadDeliverable(deps.home, deliverable, {
      registry: CHECKERS,
      registeredSecrets: deps.registeredSecrets,
    })
    const title = titles.get(deliverable) ?? deliverable
    if (!pinned.ok) out.push(`交付约定 ${title} 现在不能用了`)
    else if (pinned.data.version !== seen.deliverable.version) out.push(`交付约定 ${title} 已更新`)
    return out
  }

  /** 角色名字表与交付约定的显示名（只写标题，同名时带名字）。 */
  const lookups = async () => {
    const all = await roles()
    const listed = listDeliverables(deps.home, {
      registry: CHECKERS,
      registeredSecrets: deps.registeredSecrets,
    })
    const valid = listed.entries.flatMap((e) =>
      e.ok ? [{ name: e.name, title: e.title, version: e.version }] : [],
    )
    return {
      all,
      names: new Map(all.map((r) => [r.id, r.name] as const)),
      valid,
      titles: deliverableLabels(valid),
    }
  }

  /**
   * 批或驳一份知识修改没成：发生了什么、知识库变没变、接下来做什么。页面随后按此刻的状态重画（不是空白页），
   * 内容变了的就显示最新的差异。
   */
  const kbNotice = (op: 'approve' | 'reject', error: Failure): PageError => {
    const what = op === 'approve' ? '批准' : '驳回'
    const reason = (error.details as { reason?: string } | undefined)?.reason
    const text: Record<string, string> = {
      kb_base_changed:
        '你点批准时，这条知识已经被改过了，这次没有批准，知识库没有变。下面换成了现在的样子：这份修改已经不能合入，请驳回，或让角色按新内容重提。',
      suggestion_changed:
        '你点批准时，这份修改涉及的内容已经变了，这次没有批准，知识库没有变。下面是最新的样子，请重新看一遍再决定。',
      suggestion_closed: `这份修改已经处理过了（批准、驳回或被新的一份取代），这次没有${what}。下面是它现在的状态。`,
      conflict:
        reason === 'uncommitted_changes'
          ? `知识库文件夹里有还没提交的改动，这次没有${what}，知识库没有变。请先在知识库文件夹里把这些改动提交或还原，再回来${what}。`
          : reason === 'approval_pending'
            ? '这份修改已经提交进知识库了，不能再驳回。请点下面的“补记批准”把它记下来，补记不会再次改文件。'
            : `知识库的历史和这条批准记录对不上，这次没有${what}。请找懂的人在知识库文件夹里核对历史。`,
      hub_busy: `Raindown 正在停止，这次没有${what}。等它重新启动后再试。`,
      lock_timeout: `知识库正忙（另一次保存或批准还没完成），这次没有${what}。请稍后再点一次。`,
      git_failed:
        '这次没能确认是否已经写进知识库。请稍后重新打开这份修改：显示“补记批准”就点它补上，显示“批准”就再批一次。',
    }
    const message =
      text[error.code] ??
      `这次没有${what}：${hide(webWording(friendlyMessage(error) ?? error.message.split('\n')[0] ?? ''))}`
    return { code: error.code, message, problems: [] }
  }

  /** 知识修改的审阅页（D5、D16）：按此刻的状态构造；外部内容经出口函数（本人有资格）与遮蔽。 */
  const renderKb = async (
    c: Context,
    id: string,
    d: z.infer<typeof suggestionsShowData>,
    status: number,
    extra: { error: PageError | null; notice: PageError | null },
  ) => {
    if (d.content.kind !== 'kb_diff') return notFound(c)
    const record = deps.ledger.getSuggestion(id)
    const content = d.content
    const provenance = 'provenance' in content ? content.provenance : undefined
    const out = (text: string) =>
      hide(externalExit({ kind: 'user' }, { text, object: id, provenance }))
    const review = d.kb_review
    const shownDiff = review ? out(review.diff) : ''
    const research = review
      ? review.research
      : (provenance?.via ?? []).flatMap((v) => (v.startsWith('kb:') ? [v.slice(3)] : []))
    const model: KbReviewModel = {
      id,
      state: d.suggestion.state,
      workspace: d.suggestion.workspace,
      by: hide(personLabel(`role:${d.suggestion.by}`, (await lookups()).names)),
      by_in_scope: d.by_in_scope,
      created_at: d.suggestion.created_at,
      external: d.suggestion.external,
      tier: KB_TIER_TEXT[content.kb_diff.tier],
      path: content.kb_diff.path,
      why: out(content.why),
      from_task: content.from_task ?? null,
      replaces: content.replaces ?? null,
      superseded_by: record?.superseded_by ?? null,
      research,
      review: review
        ? {
            state: review.state,
            rows: diffRows(shownDiff),
            masked: review.state === 'ready' && shownDiff !== review.diff,
            fingerprint: review.fingerprint ?? null,
            created: review.current === null,
          }
        : null,
      after: diffRows(out(renderKbDiff(content.kb_diff.path, null, content.kb_diff.after))),
      commit: d.effect?.kind === 'kb_diff' ? d.effect.commit : null,
      notice: extra.notice,
      error: extra.error,
      now: deps.now(),
    }
    return c.html(page(<KbReviewPage model={model} />), status as ContentfulStatusCode)
  }

  /** 读取并渲染建议页。`choice` 是要看的组合（地址里的查询参数，或批准表单带回的）。 */
  const render = async (
    c: Context,
    id: string,
    query: Record<string, string>,
    status: number,
    extra: {
      error?: PageError | null
      changed?: SuggestionPageModel['changed']
      /** 知识修改：这次操作没成的说明（页面顶部）。 */
      notice?: PageError | null
    } = {},
  ) => {
    if (!suggestionsShowRequest.safeParse(query).success)
      return messagePage(c, 400, '没有打开这条建议', {
        code: 'invalid_arguments',
        message: '选择无效，请回到看板重新打开建议。',
        problems: [],
      })
    const found = deps.ledger.getSuggestion(id)
    if (!found) return notFound(c)
    const record = found
    const { all, names, valid, titles } = await lookups()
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
    // 知识修改（add-reviewed-knowledge D5、D16）：另一张页，只批或驳。
    if (d.content.kind === 'kb_diff' || !isTaskSuggestion(record)) {
      return renderKb(c, id, d, status, {
        error: extra.error ?? null,
        notice: extra.notice ?? null,
      })
    }
    const content = d.content
    // 本人选的组合不成立时，退回去取的是缺省组合：它的指纹不能当成这一组合的给出去。
    let cand = problem === null ? d.candidate : undefined
    let seen: Seen | undefined
    if (cand) {
      const roleId = assigneeOfChoice(cand.assignee)
      const role = all.find((r) => r.id === roleId) ?? null
      const pinned = valid.find((v) => v.name === cand?.deliverable.name)
      // 标签和指纹来自两次读取。只允许批准画面上这一份。
      if (
        !pinned ||
        (roleId !== null && !role) ||
        fingerprintOf(record, role, pinned, cand.readonly) !== cand.fingerprint ||
        hide(cand.goal) !== cand.goal
      ) {
        problem = '预览和要建的任务不一致，无法批准。请刷新页面，核对目标、角色和交付约定。'
        cand = undefined
      } else {
        const conflict =
          role &&
          checkAssignee(role, {
            workspace: record.workspace,
            readonly: cand.readonly,
            external: false,
          })
        if (conflict) {
          problem =
            conflict === 'readonly_task'
              ? `所选角色开了${quotedCapability('task_create')}，不能接只读任务。请取消勾选“只读”或换一个角色，再重新看。`
              : '所选角色能读外部内容，只能接只读任务。请勾上“只读”或换一个角色，再重新看。'
          cand = undefined
        } else {
          seen = {
            fingerprint: cand.fingerprint,
            readonly: cand.readonly,
            deliverable: cand.deliverable,
            assignee: role
              ? {
                  id: role.id,
                  kind: role.kind,
                  workspaces: role.workspaces,
                  can: role.can,
                  reads_external: role.reads_external,
                }
              : null,
          }
        }
      }
    }
    const pending = d.suggestion.state === 'pending'
    // 缺省组合也不成立时服务不给指纹：再问一次拿到原因。
    if (pending && !cand && problem === null) {
      const again = await deps.suggestions.show({ kind: 'user' }, id, {
        assignee: choiceOfAssignee(content.task.assignee),
      })
      problem = again.ok
        ? '按现在的建法没法建任务，请在下方换一个角色或交付约定再看。'
        : (CANDIDATE_TEXT[again.error.code] ?? pageError(again.error).message)
    }
    // 批准时发现变了：顶部横幅已逐条写明，批准区不再重复原因。
    if (problem !== null && extra.changed) problem = CHANGED_PROBLEM
    const deliverables = valid.map((e) => ({ value: e.name, label: titles.get(e.name) ?? e.title }))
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
          assignee:
            assigneeOfChoice(cand.assignee) === null
              ? null
              : `${personLabel(`role:${assigneeOfChoice(cand.assignee)}`, names)}${
                  all.find((r) => r.id === assigneeOfChoice(cand.assignee))?.reads_external
                    ? '（能读外部内容，只能接只读任务）'
                    : ''
                }`,
          deliverable: titles.get(cand.deliverable.name) ?? cand.deliverable.name,
          readonly: cand.readonly,
          approval: JSON.stringify(seen),
        }
      : null
    const assignees = [
      { value: 'none', label: '不指定：由符合条件的角色领取' },
      ...all
        .filter((r) => r.workspaces.includes(record.workspace))
        .map((r) => ({
          value: choiceOfAssignee(r.id),
          label: `${r.name && r.name !== r.id ? `${r.name}（${r.id}）` : r.id}${
            r.reads_external ? ' · 能读外部内容，只接只读任务' : ''
          }`,
        })),
    ]
    // 原选的角色已不在可选之列（不能进这个项目、已删除或文件有问题）：照写它是谁，标明现在不能选。
    if (choice && !assignees.some((a) => a.value === choice.assignee)) {
      const id = choice.assignee.replace(/^role:/, '')
      const name = names.get(id)
      assignees.unshift({
        value: choice.assignee,
        label: `${name && name !== id ? `${name}（${id}）` : id} · 现在不能选`,
      })
    }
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
      effect:
        d.effect?.kind === 'task' ? { task: d.effect.task, readonly: d.effect.readonly } : null,
      superseded_by: record.superseded_by,
      choice,
      // 能批、也没改过选择时"换一种建法"收起；不能批、刚按新选择重新看过或批准时变了，就展开。
      choice_open: !cand || Object.keys(query).length > 0 || extra.changed !== undefined,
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
    const record = deps.ledger.getSuggestion(id)
    if (!record) return notFound(c)
    if (record.payload.kind === 'kb_diff') {
      // 只带页面所见那一份的指纹：批下去的就是看到的那一份（D5）。
      if ([...form.keys()].some((k) => k !== 'fingerprint')) {
        return render(c, id, {}, 400, {
          notice: {
            code: 'invalid_arguments',
            message: '表单内容不合法，这次没有批准。请刷新页面后重新操作。',
            problems: [],
          },
        })
      }
      const r = await deps.suggestions.approve(id, {
        fingerprint: formValue(form, 'fingerprint') ?? '',
      })
      if (r.ok) {
        await deps.settle?.()
        return c.redirect(suggestionHref(id), 303)
      }
      if (r.error.code === 'not_found') return notFound(c)
      return render(c, id, {}, statusOf(r.error.code, r.error.kind), {
        notice: kbNotice('approve', r.error),
      })
    }
    const assignee = formValue(form, 'assignee') ?? 'none'
    const deliverable = formValue(form, 'deliverable') ?? ''
    const readonly = formValue(form, 'readonly') === 'true'
    const seen = parseSeen(formValue(form, 'approval'))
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
    if (!seen) {
      return render(c, id, query, 409, {
        error: {
          code: 'suggestion_changed',
          message: '按现在的建法没法建任务，这次没有批准。请在下方换一个角色或交付约定。',
          problems: [],
        },
      })
    }
    if (
      (seen.assignee?.id ?? null) !== assigneeOfChoice(assignee) ||
      seen.deliverable.name !== deliverable ||
      seen.readonly !== readonly
    ) {
      return render(c, id, query, 409, {
        error: {
          code: 'suggestion_changed',
          message: '选择和刚才的任务预览不同，没有建任务。请核对更新后的预览再批准。',
          problems: [],
        },
      })
    }
    const r = await deps.suggestions.approve(id, {
      fingerprint: seen.fingerprint,
      assignee,
      ...(deliverable ? { deliverable } : {}),
      readonly,
    })
    if (r.ok) {
      await deps.settle?.()
      return c.redirect(
        r.data.effect.kind === 'task' ? taskHref(r.data.effect.task) : suggestionHref(id),
        303,
      )
    }
    const code = r.error.code
    // 页面所见的组合已经不成立，或指纹对不上：都是"打开页面之后变了"（D13）。
    if (code === 'suggestion_changed' || Object.hasOwn(CANDIDATE_TEXT, code)) {
      const { names, titles } = await lookups()
      const reasons = await changes(
        seen,
        deps.ledger.getSuggestion(id)?.workspace ?? '',
        assignee,
        deliverable || 'general',
        names,
        titles,
      )
      return render(c, id, query, 409, {
        changed: {
          reasons: (reasons.length > 0 ? reasons : ['所选角色或交付约定与打开页面时不一致']).map(
            hide,
          ),
          next: Object.hasOwn(CANDIDATE_TEXT, code)
            ? '按现在的建法没法建任务，请在下方“换一种建法”另选角色或交付约定，点“按这个重新看”后再批准。'
            : '下方已更新为最新设置，核对后再点“批准并建任务”。',
        },
      })
    }
    if (code === 'external_reader_limit') {
      return render(c, id, query, statusOf(code, r.error.kind), {
        error: {
          code,
          message:
            '这次没有批准：所选角色能读外部内容，只能接只读任务。请在下方勾上“只读”或换一个角色，点“按这个重新看”后再批准。',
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
    const r = await deps.suggestions.reject(id, reason ? { reason } : {})
    if (r.ok) {
      await deps.settle?.()
      return c.redirect(suggestionHref(id), 303)
    }
    if (r.error.code === 'not_found') return notFound(c)
    if (deps.ledger.getSuggestion(id)?.payload.kind === 'kb_diff') {
      return render(c, id, {}, statusOf(r.error.code, r.error.kind), {
        notice: kbNotice('reject', r.error),
      })
    }
    return render(c, id, {}, statusOf(r.error.code, r.error.kind), {
      error: pageError(r.error),
    })
  })
}
