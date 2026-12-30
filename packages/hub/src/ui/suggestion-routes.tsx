import {
  AUTO_HELD_TEXT,
  type AutoHeld,
  CHECKERS,
  checkAssignee,
  externalExit,
  findKbMark,
  hideSecrets,
  LANE_REASON_TEXT,
  type LaneReason,
  listDeliverables,
  listPrincipals,
  loadDeliverable,
  loadPrincipal,
  measureDigest,
  measureSchema,
  type Principal,
  parseFrontmatter,
  quotedCapability,
  REJECT_VERDICTS,
  type RegisteredSecrets,
  type Result,
  readKbFacts,
  renderKbDiff,
  signOffReason,
  signOffText,
  type suggestionsShowData,
  suggestionsShowRequest,
} from '@raindown/core'
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { localDate } from '../inbox/cadence.ts'
import { statusOf } from '../ledger/routes.ts'
import type { LedgerStore, SuggestionRecord } from '../ledger/store.ts'
import { nextBatchAt } from '../outcomes/preview.ts'
import { redactDeep } from '../secrets/redactor.ts'
import { recordOf } from '../suggestions/kb-diff.ts'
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
import { impactReason, kbErrorText } from './kb-error-text.ts'
import { diffRows, type KbReviewModel, KbReviewPage, visibleControls } from './kb-review-views.tsx'
import { headerMeasureWords, internalSources } from './measure-form.ts'
import { normLinks } from './norm-links.ts'
import { GLOBAL_REF, loadProjectNames } from './project-names.ts'
import { knowledgeChange } from './suggestion-names.ts'
import { SuggestionPage, type SuggestionPageModel, suggestionHref } from './suggestion-views.tsx'
import { roleOptionLabel } from './task-parts.tsx'
import type { UiGate } from './task-routes.tsx'
import { MessagePage, type PageError, taskHref } from './task-shared.tsx'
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
  reportTime?: () => string
  suggestions: SuggestionService
  ledger: Pick<
    LedgerStore,
    | 'getSuggestion'
    | 'listSuggestions'
    | 'outcomesByWorkspace'
    | 'dailyReport'
    | 'autoApplyStoppedByRevert'
  >
  home: string
  registeredSecrets: RegisteredSecrets
  now: () => number
  settle?: () => Promise<void>
}

type Failure = Extract<Result<unknown>, { ok: false }>['error']

/** 知识的三级在审阅页上的叫法。 */
const KB_TIER_TEXT = { norm: '规范', internal: '内部知识', skill: '技能' } as const

/** 批准和驳回在同一张表单里，两边都带着这些项；`_note` 是驳回理由，批准时不用。 */
const TASK_FIELDS = new Set([
  'assignee',
  'deliverable',
  'readonly',
  'sign_off',
  'approval',
  '_note',
  '_preview',
])
const KB_FIELDS = new Set(['fingerprint', 'impact', 'verdict', '_note'])
const REVERT_FIELDS = new Set(['verdict', '_note', 'resume', 'impact'])

/** 所选角色或约定此刻不成立时的说明：发生了什么、怎么办。 */
const CANDIDATE_TEXT: Record<string, string> = {
  role_not_authorized:
    '所选角色现在不能进这个项目（可能已删除、不可用，或未勾选此项目）。请在下方换一个角色或选“不指定”，也可以到角色页的“能进哪些项目”里勾上它后回来刷新。',
  unknown_deliverable:
    '这条建议写着已经没有的交付约定，批准不了。请驳回；还要做，就把要求写成一页做法，再用它建任务。',
  invalid_deliverable: '所选的交付约定写得有问题，暂时不能用。请在下方换一个，或先改好对应文件。',
}

/** 待批的知识修改为什么要本人批：可以自动生效却没写的说原因，其余列出判定的原因。 */
function heldText(held: AutoHeld | undefined, record: SuggestionRecord | null): string | null {
  if (held !== undefined) return webWording(`${AUTO_HELD_TEXT[held]}。`)
  const lane = record?.payload.kind === 'kb_diff' ? record.payload.lane : undefined
  if (lane === undefined || lane.auto) return null
  const why = lane.reasons.flatMap((r) =>
    Object.hasOwn(LANE_REASON_TEXT, r) ? [LANE_REASON_TEXT[r as LaneReason]] : [],
  )
  return why.length === 0 ? null : webWording(`这份要你批：${why.join('；')}。`)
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
  owner_sign_off: z.boolean(),
})
type Seen = z.infer<typeof preview>

const sameList = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && [...a].sort().join('\n') === [...b].sort().join('\n')

export function mountSuggestionPages(app: Hono, deps: SuggestionPagesDeps, gate: UiGate): void {
  const hide = (text: string) => hideSecrets(text, deps.registeredSecrets)
  const hideAll = <T,>(value: T): T => redactDeep(value, hide)

  /** 只在确定没写进去时用：打开页面，或写之前就被拒了。 */
  const messagePage = (c: Context, status: number, title: string, error: PageError) =>
    gate.page(
      c,
      <MessagePage current="board" title={title} error={error} data="unchanged" />,
      status,
    )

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

  const projectNames = () => loadProjectNames(deps.home, hide)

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
      const who = names.get(id) ?? id
      if (!now.ok) out.push(`${who}现在不能用了（已删除，或角色文件有问题）`)
      else {
        const p = now.data
        if (!p.workspaces.includes(workspace))
          out.push(`${who}已不能进项目“${(await projectNames()).of(workspace)}”`)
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
    if (!pinned.ok) out.push(`做法“${title}”现在不能用了`)
    else if (pinned.data.version !== seen.deliverable.version) out.push(`做法“${title}”已更新`)
    return out
  }

  /** 角色名字表与做法的显示名（只写标题，同名时带名字）。 */
  const lookups = async () => {
    const all = await roles()
    const listed = listDeliverables(deps.home, {
      registry: CHECKERS,
      registeredSecrets: deps.registeredSecrets,
    })
    const valid = listed.entries.flatMap((e) =>
      e.ok ? [{ name: e.name, title: e.title, version: e.version, spec: e.spec }] : [],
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
  const kbNotice = (
    op: 'approve' | 'reject' | 'revert' | 'resume',
    error: Failure,
    seen?: string,
  ): PageError => ({
    code: error.code,
    message: kbErrorText(
      op,
      error.code,
      error.code === 'impact_changed'
        ? impactReason(seen, error.details)
        : (error.details as { reason?: string } | undefined)?.reason,
    ),
    problems: [],
  })

  /**
   * 审决策的修改时的成效目标（add-decision-outcomes D8）：新旧各写一句；这条决策有正在观察的一份、
   * 而改后不再是同一份（目标或判定日变了、不再是已批准、不再是决策）时提醒批准后它会停止。
   * 角色提交的那份文字是外来的，句子经出口函数再显示。
   */
  const measureChangeOf = async (o: {
    path: string
    workspace: string
    ready: boolean
    current: Record<string, unknown> | null
    after: string
    out: (text: string) => string
  }): Promise<KbReviewModel['measure']> => {
    const parsed = parseFrontmatter(o.after)
    const next = parsed.ok ? parsed.data.data : null
    const isDecision = (h: Record<string, unknown> | null) => h?.type === 'decision'
    if (!isDecision(o.current) && !isDecision(next)) return null
    const sources = await internalSources(deps.home)
    const words = (h: Record<string, unknown> | null) => {
      if (!isDecision(h)) return null
      const w = headerMeasureWords(h, sources)
      return w === 'invalid' ? '写得不对，到期不会检查' : w
    }
    const before = words(o.current)
    const after = words(next)
    const watching = deps.ledger
      .outcomesByWorkspace(o.workspace, { state: 'pending' })
      .find((r) => r.decision === o.path)
    const m = next && isDecision(next) ? measureSchema.safeParse(next.measure) : null
    const same =
      watching !== undefined &&
      next?.status === 'approved' &&
      next?.workspace === o.workspace &&
      m?.success === true &&
      typeof next.judge_on === 'string' &&
      measureDigest(m.data, next.judge_on) === watching.digest
    const warn =
      o.ready &&
      watching !== undefined &&
      !same &&
      localDate(nextBatchAt(deps.now(), deps.reportTime?.() ?? '08:30', deps.ledger)) <
        watching.judge_on
    // 只改正文时目标没变，不列两句一样的话。
    if (before === after && !warn) return null
    return {
      before: before === null ? null : hide(before),
      after: after === null ? null : o.out(after),
      warn,
    }
  }

  /** 同一个项目里待批的知识修改，按提交时间从早到晚。 */
  const pendingKb = (workspace: string) =>
    deps.ledger
      .listSuggestions({ workspace, state: 'pending' })
      .filter((s) => s.payload.kind === 'kb_diff')
      .reverse()

  /**
   * 批准或驳回一份知识修改之后去哪一页：同项目里排在它后面的那条，后面没有了从最早的接着；都批完了留在它自己。
   * 刚处理的编号写在地址里，结果到那一页再从账本里读，刷新不会重复提交。
   */
  const afterKb = (record: SuggestionRecord) => {
    const rest = pendingKb(record.workspace)
    const next = rest.find((s) => s.created_seq > record.created_seq) ?? rest[0] ?? record
    return `${suggestionHref(next.id)}?done=${record.id}`
  }

  /** 地址里写着刚处理的那条时，页面上怎么说；对不上（别的项目的、还没处理的、不是本人处理的）就不说。 */
  const doneOf = async (
    id: string | undefined,
    current: SuggestionRecord,
  ): Promise<KbReviewModel['done']> => {
    const s = id === undefined ? null : deps.ledger.getSuggestion(id)
    if (
      s?.payload.kind !== 'kb_diff' ||
      s.workspace !== current.workspace ||
      (s.state !== 'approved' && s.state !== 'rejected') ||
      s.decided_by === 'hub' ||
      s.reverted !== null
    )
      return null
    const change = await knowledgeChange(
      deps.home,
      { workspace: s.workspace, payload: s.payload },
      await projectNames(),
    )
    return {
      id: s.id,
      state: s.state,
      title: hide(change.title),
      left: pendingKb(s.workspace).length,
      all_projects: s.workspace === GLOBAL_REF,
    }
  }

  /** 知识修改的审阅页（D5、D16）：按此刻的状态构造；外部内容经出口函数（本人有资格）与遮蔽。 */
  const renderKb = async (
    c: Context,
    id: string,
    d: z.infer<typeof suggestionsShowData>,
    status: number,
    extra: {
      error: PageError | null
      notice: PageError | null
      note: string
      verdict: string | undefined
      done: string | undefined
    },
  ) => {
    if (d.content.kind !== 'kb_diff') return notFound(c)
    const record = deps.ledger.getSuggestion(id)
    const content = d.content
    const provenance = 'provenance' in content ? content.provenance : undefined
    const out = (text: string) =>
      hide(externalExit({ kind: 'user' }, { text, object: id, provenance }))
    const review = d.kb_review
    const shownDiff = review ? out(review.diff) : ''
    const tierKind = content.kb_diff.tier
    // 这条知识现在在不在、叫什么：已有的规范与内部知识用知识库里现在的标题（本人确认过的内容，不是外来文字）。
    const facts = review ? null : await readKbFacts(deps.home, content.kb_diff.path, null)
    const currentText = review ? review.current : facts?.ok ? facts.data.current : null
    const currentHeader = currentText === null ? null : parseFrontmatter(currentText)
    const research = review
      ? review.research
      : (provenance?.via ?? []).flatMap((v) => (v.startsWith('kb:') ? [v.slice(3)] : []))
    // 适用哪些项目按交上来的那份写，和条目页同一种写法；那份读不出时写建议归在哪个项目。
    const projects = await projectNames()
    const change =
      record?.payload.kind === 'kb_diff'
        ? await knowledgeChange(
            deps.home,
            { workspace: record.workspace, payload: record.payload },
            projects,
          )
        : null
    // 已生效的按当时那次提交和它之前的那一版写差异：之后又改过的不混进来（add-knowledge-evolution D9）。
    const mark =
      record?.state === 'approved' && record.payload.kind === 'kb_diff'
        ? await findKbMark(deps.home, recordOf(record.payload, record.decided_by === 'hub'))
        : null
    const applied = mark?.ok && mark.data.state === 'found' ? mark.data : null
    const off = d.revert ? deps.ledger.autoApplyStoppedByRevert(id) : null
    const model: KbReviewModel = {
      id,
      state: d.suggestion.state,
      project: change?.project ?? projects.of(d.suggestion.workspace),
      by: hide((await lookups()).names.get(d.suggestion.by) ?? d.suggestion.by),
      by_in_scope: d.by_in_scope,
      created_at: d.suggestion.created_at,
      external: d.suggestion.external,
      tier: KB_TIER_TEXT[tierKind],
      tier_kind: tierKind,
      path: content.kb_diff.path,
      title: change === null || change.title === content.kb_diff.path ? null : hide(change.title),
      exists: currentText !== null,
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
      after: out(content.kb_diff.after ?? '')
        .split('\n')
        .map(visibleControls)
        .join('\n'),
      measure:
        tierKind === 'internal' && review && review.state !== 'unavailable'
          ? await measureChangeOf({
              ready: review.state === 'ready',
              path: content.kb_diff.path,
              workspace: d.suggestion.workspace,
              current: currentHeader?.ok ? currentHeader.data.data : null,
              after: content.kb_diff.after ?? '',
              out,
            })
          : null,
      done: record === null ? null : await doneOf(extra.done, record),
      notice: extra.notice,
      error: extra.error,
      note: extra.note,
      impact: review?.impact ? { shown: redactDeep(review.impact, out), projects } : null,
      revert_impact: d.revert_impact ? { shown: redactDeep(d.revert_impact, out), projects } : null,
      held: review ? heldText(review.auto, record) : null,
      auto: d.suggestion.auto === true,
      change: applied
        ? {
            created: applied.before === null,
            rows: diffRows(
              out(renderKbDiff(content.kb_diff.path, applied.before, content.kb_diff.after ?? '')),
            ),
          }
        : null,
      revert: d.revert
        ? {
            kind: d.revert.kind,
            file: d.revert.file,
            ...(d.revert.note === undefined ? {} : { note: hide(d.revert.note) }),
            ...(d.revert.reason === undefined ? {} : { reason: hide(webWording(d.revert.reason)) }),
            auto_off:
              off === null
                ? null
                : { reason: webWording(off), on_now: deps.suggestions.autoApply().state === 'on' },
          }
        : null,
      needs_verdict: record?.lane === 'auto',
      verdict: extra.verdict,
      now: deps.now(),
    }
    return gate.page(c, <KbReviewPage model={model} />, status)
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
      /** 没处理成时填回去的驳回理由。 */
      note?: string | undefined
      verdict?: string | undefined
      /** 知识修改：刚处理完、从它跳过来的那条。 */
      done?: string | undefined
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
        note: extra.note ?? '',
        verdict: extra.verdict,
        done: extra.done,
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
        fingerprintOf(record, role, pinned, cand.readonly, cand.owner_sign_off) !==
          cand.fingerprint ||
        hide(cand.goal) !== cand.goal
      ) {
        problem = '预览和要建的任务不一致，无法批准。请刷新页面，核对目标、角色和做法。'
        cand = undefined
      } else {
        const conflict =
          role &&
          checkAssignee(role, {
            workspace: record.workspace,
            readonly: cand.readonly,
            external: false,
            pages: [],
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
            owner_sign_off: cand.owner_sign_off,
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
        ? '按现在的建法没法建任务，请在下方换一个角色或做法再看。'
        : (CANDIDATE_TEXT[again.error.code] ?? pageError(again.error).message)
    }
    // 批准时发现变了：顶部横幅已逐条写明，批准区不再重复原因。
    if (problem !== null && extra.changed) problem = CHANGED_PROBLEM
    const deliverables = valid
      .filter((e) => e.name === 'general')
      .map((e) => ({ value: e.name, label: titles.get(e.name) ?? e.title }))
    const choice = pending
      ? {
          assignee: query.assignee ?? cand?.assignee ?? choiceOfAssignee(content.task.assignee),
          deliverable:
            query.deliverable ?? cand?.deliverable.name ?? content.task.deliverable ?? 'general',
          readonly:
            query.readonly !== undefined ? query.readonly === 'true' : cand?.readonly === true,
          sign_off: query.owner_sign_off === 'true' || content.task.owner_sign_off === true,
          sign_off_fixed: content.task.owner_sign_off === true,
        }
      : null
    // 只写名字；角色已删除、读不到名字时写标识。
    const nameOf = (role: string) => names.get(role) ?? role
    const candidate = cand
      ? {
          assignee:
            assigneeOfChoice(cand.assignee) === null
              ? null
              : `${nameOf(assigneeOfChoice(cand.assignee) ?? '')}${
                  all.find((r) => r.id === assigneeOfChoice(cand.assignee))?.reads_external
                    ? '（能读外部内容，只能接只读任务）'
                    : ''
                }`,
          deliverable: titles.get(cand.deliverable.name) ?? cand.deliverable.name,
          readonly: cand.readonly,
          sign_off: !cand.owner_sign_off
            ? webWording(
                signOffText(
                  signOffReason(
                    { owner_sign_off: false },
                    valid.find((v) => v.name === cand?.deliverable.name),
                  ),
                ),
              )
            : content.task.owner_sign_off === true
              ? '要你签收（提议里要求你亲自看）'
              : '要你签收（你勾了“我要亲自看”）',
          approval: JSON.stringify(seen),
        }
      : null
    const assignees = [
      { value: 'none', label: '不指定：由符合条件的角色领取' },
      ...all
        .filter((r) => r.workspaces.includes(record.workspace))
        .map((r) => ({
          value: choiceOfAssignee(r.id),
          label: `${roleOptionLabel(r, all)}${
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
      project: (await projectNames()).of(d.suggestion.workspace),
      by: nameOf(d.suggestion.by),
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
      note: extra.note ?? '',
      now: deps.now(),
    })
    return gate.page(c, <SuggestionPage model={model} />, status)
  }

  app.get('/suggestions/:id', async (c) => {
    if (!gate.authed(c)) return gate.login(c)
    const q = c.req.query()
    // 只认这几个查询参数；其余（例如旧链接里的东西）不带给服务，免得整页报参数不认识。
    const query: Record<string, string> = {}
    if (q.assignee) query.assignee = q.assignee
    if (q.deliverable) query.deliverable = q.deliverable
    // 复选框不勾时不随表单提交：从"换一种建法"表单来的（带了执行人）就按不勾算。
    if (q.readonly === 'true') query.readonly = 'true'
    else if (q.assignee !== undefined) query.readonly = 'false'
    if (q.sign_off === 'true') query.owner_sign_off = 'true'
    return render(c, c.req.param('id'), query, 200, { done: q.done })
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
    const note = formValue(form, '_note')
    if (record.payload.kind === 'kb_diff') {
      // 只带页面所见那一份的指纹：批下去的就是看到的那一份（D5）。
      if ([...form.keys()].some((k) => !KB_FIELDS.has(k))) {
        return render(c, id, {}, 400, {
          notice: {
            code: 'invalid_arguments',
            message: kbErrorText('approve', 'invalid_arguments'),
            problems: [],
          },
          note,
        })
      }
      const r = await deps.suggestions.approve(id, {
        fingerprint: formValue(form, 'fingerprint') ?? '',
        ...(form.has('impact') ? { impact: formValue(form, 'impact') } : {}),
      })
      if (r.ok) {
        await deps.settle?.()
        return c.redirect(afterKb(record), 303)
      }
      if (r.error.code === 'not_found') return notFound(c)
      return render(c, id, {}, statusOf(r.error.code, r.error.kind), {
        notice: kbNotice('approve', r.error, formValue(form, 'impact')),
        note,
      })
    }
    const assignee = formValue(form, 'assignee') ?? 'none'
    const deliverable = formValue(form, 'deliverable') ?? ''
    const readonly = formValue(form, 'readonly') === 'true'
    const signOff =
      formValue(form, 'sign_off') === 'true' || record.payload.task.owner_sign_off === true
    const seen = parseSeen(formValue(form, 'approval'))
    const query = {
      assignee,
      ...(deliverable ? { deliverable } : {}),
      readonly: readonly ? 'true' : 'false',
      ...(signOff ? { owner_sign_off: 'true' } : {}),
    }
    if ([...form.keys()].some((k) => !TASK_FIELDS.has(k))) {
      return render(c, id, query, 400, {
        note,
        error: {
          code: 'invalid_arguments',
          message: '提交的内容格式不对，这次没有批准。请刷新页面后再试。',
          problems: [],
        },
      })
    }
    // 点的是"更新预览"：回到带着这组选择的地址，不批准。
    if (formValue(form, '_preview') !== undefined) {
      const to = new URLSearchParams({
        assignee,
        ...(deliverable ? { deliverable } : {}),
        ...(readonly ? { readonly: 'true' } : {}),
        ...(formValue(form, 'sign_off') === 'true' ? { sign_off: 'true' } : {}),
      })
      return c.redirect(`${suggestionHref(id)}?${to}#decide`, 303)
    }
    // 没有指纹（页面上这一组合本来就不能批）：按这一组合再看一次，原因照实说。
    if (!seen) {
      return render(c, id, query, 409, {
        note,
        error: {
          code: 'suggestion_changed',
          message: '按现在的建法没法建任务，这次没有批准。请在下方换一个角色或做法。',
          problems: [],
        },
      })
    }
    if (
      (seen.assignee?.id ?? null) !== assigneeOfChoice(assignee) ||
      seen.deliverable.name !== deliverable ||
      seen.readonly !== readonly ||
      seen.owner_sign_off !== signOff
    ) {
      return render(c, id, query, 409, {
        note,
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
      ...(signOff ? { owner_sign_off: true } : {}),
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
        note,
        changed: {
          reasons: (reasons.length > 0 ? reasons : ['所选角色或做法与打开页面时不一致']).map(hide),
          next: Object.hasOwn(CANDIDATE_TEXT, code)
            ? '按现在的建法没法建任务，请在“换一种建法”里另选角色或做法，点“更新预览”后再批准。'
            : '下面已经换成最新的设置，核对后再批准。',
        },
      })
    }
    if (code === 'external_reader_limit') {
      return render(c, id, query, statusOf(code, r.error.kind), {
        note,
        error: {
          code,
          message:
            '这次没有批准：所选角色能读外部内容，只能接只读任务。请在下方勾上“只读”或换一个角色，点“更新预览”后再批准。',
          problems: [],
        },
      })
    }
    if (code === 'not_found') return notFound(c)
    return render(c, id, query, statusOf(code, r.error.kind), {
      error: {
        ...pageError(r.error),
        ...(await normLinks({ home: deps.home, today: localDate(deps.now()), hide }, r.error)),
      },
      note,
    })
  })

  write('/suggestions/:id/reject', async (c, form) => {
    const id = c.req.param('id') ?? ''
    const record = deps.ledger.getSuggestion(id)
    if (!record) return notFound(c)
    const kb = record.payload.kind === 'kb_diff'
    const note = formValue(form, '_note') ?? ''
    const allowed = kb ? KB_FIELDS : TASK_FIELDS
    if ([...form.keys()].some((k) => !allowed.has(k))) {
      const code = 'invalid_arguments'
      const message = kb
        ? kbErrorText('reject', code)
        : '提交的内容格式不对，这次没有驳回。请刷新页面后再试。'
      return render(c, id, {}, 400, {
        [kb ? 'notice' : 'error']: { code, message, problems: [] },
        note,
      })
    }
    const reason = note.trim()
    // 按规则可以自动生效的要选原因（add-knowledge-evolution D5）；没选就停在这里说清楚。
    const verdict = formValue(form, 'verdict') || undefined
    if (
      record.state === 'pending' &&
      record.lane === 'auto' &&
      !REJECT_VERDICTS.some((v) => v === verdict)
    ) {
      return render(c, id, {}, 400, {
        notice: {
          code: 'invalid_arguments',
          message: kbErrorText('reject', 'invalid_arguments', 'verdict'),
          problems: [],
        },
        note,
      })
    }
    const r = await deps.suggestions.reject(id, {
      ...(reason ? { reason } : {}),
      ...(verdict ? { verdict } : {}),
    })
    if (r.ok) {
      await deps.settle?.()
      return c.redirect(kb ? afterKb(record) : suggestionHref(id), 303)
    }
    if (r.error.code === 'not_found') return notFound(c)
    return render(c, id, {}, statusOf(r.error.code, r.error.kind), {
      ...(kb ? { notice: kbNotice('reject', r.error) } : { error: pageError(r.error) }),
      note,
      ...(verdict ? { verdict } : {}),
    })
  })

  // 退回一份已生效的知识修改，或接着恢复（add-knowledge-evolution D7、D9）。
  write('/suggestions/:id/revert', async (c, form) => {
    const id = c.req.param('id') ?? ''
    const record = deps.ledger.getSuggestion(id)
    if (record?.payload.kind !== 'kb_diff') return notFound(c)
    const resume = formValue(form, 'resume') === 'true'
    const op = resume ? 'resume' : 'revert'
    const note = formValue(form, '_note') ?? ''
    const verdict = REJECT_VERDICTS.find((v) => v === formValue(form, 'verdict'))
    const impact = formValue(form, 'impact')
    const bad = (reason?: string) =>
      render(c, id, {}, 400, {
        notice: {
          code: 'invalid_arguments',
          message: kbErrorText(op, 'invalid_arguments', reason),
          problems: [],
        },
        note,
        verdict,
      })
    if ([...form.keys()].some((k) => !REVERT_FIELDS.has(k))) return bad()
    if (!resume && record.reverted === null && verdict === undefined) return bad('verdict')
    const r = await deps.suggestions.revert(id, {
      ...(resume ? { resume: true } : { kind: verdict }),
      ...(!resume && note.trim() ? { note: note.trim() } : {}),
      ...(impact === undefined ? {} : { impact }),
    })
    if (r.ok) {
      await deps.settle?.()
      return c.redirect(suggestionHref(id), 303)
    }
    if (r.error.code === 'not_found') return notFound(c)
    return render(c, id, {}, statusOf(r.error.code, r.error.kind), {
      notice: kbNotice(op, r.error, impact),
      note,
      verdict,
    })
  })
}
