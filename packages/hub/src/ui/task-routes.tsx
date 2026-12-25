import {
  BRIEF_OBSERVATIONS_MAX,
  blocksWithoutAnswer,
  boardColumn,
  CHECKERS,
  checkAssignee,
  DECISION_TEXT_MAX,
  EVIDENCE_ACK_TEXT,
  type EvidenceAck,
  evidenceOutcomeText,
  foldTaskAttempts,
  HANDOFF_MODES,
  HANDOFF_NOTE_MAX,
  type HandoffMode,
  hideSecrets,
  isIsolationUnavailable,
  isQueueEvent,
  isTerminalStatus,
  isWaitingHumanStage,
  listDeliverables,
  listPrincipals,
  localDate,
  type ManagedTaskView,
  MISCONFIGURED_TEXT,
  type PlatformSignOffStatus,
  type ProgressView,
  quotedCapability,
  RETRYABLE_BLOCKED_REASONS,
  type RegisteredSecrets,
  type ReplyTaskRequest,
  type Result,
  readSource,
  type SheetProblem,
  type SubmissionView,
  sanitizeExternal,
  signOffReason,
  skillVersionOf,
  subjectLabel,
  type TaskView,
  taskAssignee,
  taskStageNote,
  WHOLE_SOURCE_KEY,
  wakePlanOf,
} from '@raindown/core'
import type { Context, Hono } from 'hono'
import { getCookie, setCookie } from 'hono/cookie'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { hasReviewRule } from '../automation/review.ts'
import type { EvidenceService } from '../delivery/evidence.ts'
import {
  type DeliveryService,
  deliveryDetail,
  permitRoleOf,
  permitTaskFrom,
  type RejectionLog,
} from '../delivery/service.ts'
import { blockedMessage } from '../inbox/blocked.ts'
import { statusOf } from '../ledger/routes.ts'
import type { LedgerStore } from '../ledger/store.ts'
import {
  autoAcceptedMark,
  readTaskStage,
  stageEvidence,
  stageFromEvents,
} from '../ledger/task-stage.ts'
import {
  acceptedReplyKinds,
  type PlatformSignOffReader,
  type TaskService,
} from '../ledger/tasks.ts'
import { USER_CALLER } from '../principals/caller.ts'
import type { PrincipalService } from '../principals/service.ts'
import { redactDeep } from '../secrets/redactor.ts'
import { type BoardCard, BoardPage } from './board-views.tsx'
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
import { readKbSnapshot, taskKnowledgeView } from './knowledge-read.ts'
import { type NewTaskModel, NewTaskPage } from './new-task-views.tsx'
import { type OutcomePages, suggestionGoal } from './outcome-routes.tsx'
import { mergeProgress, type ProgressReader } from './progress-board.ts'
import type { TaskProgress } from './progress-views.tsx'
import { GLOBAL_REF, loadProjectNames, type ProjectNames } from './project-names.ts'
import { page } from './render.ts'
import {
  MessagePage,
  type PageError,
  personLabel,
  type RoleNames,
  taskHref,
} from './task-shared.tsx'
import { managedResult, taskStory } from './task-story.ts'
import {
  type BlockedInfo,
  type ContextRef,
  type DecisionDraft,
  type EvidenceModel,
  type HandoffModel,
  type ReviewLine,
  type ReviewSection,
  type ReviewTaskInfo,
  type SubmitFormModel,
  type TaskKnowledgeView,
  TaskPage,
  type TaskPageModel,
} from './task-views.tsx'
import { webWording } from './wording.tsx'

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

/** 名称只取第一行，太长截短。 */
const firstLine = (text: string): string => {
  const chars = [...(text.split('\n')[0] ?? '')]
  return chars.length > 80 ? `${chars.slice(0, 80).join('')}…` : chars.join('')
}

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
  /** 角色管理服务：换手区的上一位最近调用时间（add-role-claims D11）。没有时不显示这一行。 */
  principals?: Pick<PrincipalService, 'lastUsedAt' | 'evidence'>
  /** 换手或到期后旧领取被拒的计数（与交付服务同一份）。 */
  rejections?: RejectionLog
  /** 中枢取证的"再查一次"（add-observations-and-triage D22）：与接口同一个服务。没有时不显示按钮。 */
  evidence?: Pick<EvidenceService, 'recheck'>
  /** 决策成效（add-decision-outcomes 第 7 节）：任务页"这张任务提出的建议"与"成效"两节。没接上时不显示。 */
  outcomes?: Pick<OutcomePages, 'task'>
  /** bot 平台上的进度（add-platform-progress D6）；没接上或没有登记时看板与任务页不变。 */
  progress?: ProgressReader
  /** 等本人签收的任务，平台那边到哪一步了（add-platform-signoff D5）；没接上或没启用时不显示。 */
  signOffStatus?: PlatformSignOffReader
}

/** 签收表单里页面所见的取证编号与状态（隐藏字段）；不合法时按页面所见不明处理，交给汇合点拒绝。 */
function evidenceAckOf(form: FormValues): EvidenceAck {
  const attempt = Number(formValue(form, '_evidence_attempt') ?? '')
  const raw = formValue(form, '_evidence_outcome')
  if (raw !== 'pending' && raw !== 'fail' && raw !== 'unknown')
    return { attempt: 0, outcome: 'unknown' }
  const outcome = raw
  return { attempt: Number.isInteger(attempt) && attempt >= 1 ? attempt : 0, outcome }
}

/** 网页建任务表单认得的项（D6：带 `trial` 或其他不认识的项一律按未知字段拒绝，不建任务）。 */
const CREATE_FORM_FIELDS = new Set([
  '_key',
  'workspace',
  'goal',
  'deliverable',
  'context',
  'parent',
  'assignee',
  'readonly',
  'sign_off',
  'skills',
])
/** 换手表单认得的项。 */
const HANDOFF_FORM_FIELDS = new Set([
  'mode',
  'to',
  'seen_claim_id',
  'seen_submission_id',
  'stop_confirmed',
  'note',
])

/** `/ui` 应用提供的会话与来源检查。 */
export interface UiGate {
  authed(c: Context): boolean
  sameOrigin(c: Context): boolean
  /** 没有有效会话时的页面（提示运行 `raindown ui`，不含任何任务内容）。 */
  login(c: Context): Response | Promise<Response>
}

const NO_PROGRESS: ProgressView = {
  bots: [],
  registrations_unreadable: false,
  items: [],
  not_shown: { needs_owner: 0, open: 0, closed: 0 },
}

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
function decisionHint(kind: 'accept' | 'return', text: string, withdraw: boolean): string | null {
  const what = kind === 'accept' ? '签收备注' : withdraw ? '撤回原因' : '退回原因'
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
      message: hide(webWording(friendlyMessage(error) ?? leadOf(error.message, problems))),
      problems: problems.map((p) => hide(webWording(p))),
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

  /** 现读的合法角色（换手的目标、显示名）。不合法或已删除的不在里面，页面上显示标识。 */
  const loadRoles = async () => {
    const { entries } = await listPrincipals(deps.home)
    return entries.flatMap((e) => (e.ok ? [e.principal] : []))
  }
  const namesOf = (roles: readonly { id: string; name: string }[]): RoleNames =>
    new Map(roles.map((r) => [r.id, hide(r.name)] as const))

  /** 平台那边到哪一步了：只问在等本人签收的交付任务。 */
  const signOffOf = (task: TaskView): PlatformSignOffStatus | null =>
    task.contract.kind === 'delivery' && task.status === 'verifying'
      ? (deps.signOffStatus?.(task.id) ?? null)
      : null

  /** 当前这一版是不是本人在平台上签收、退回的：退回后交了新版的不再提。 */
  const platformDecision = (task: TaskView): BoardCard['platform_decision'] => {
    if (task.contract.kind !== 'delivery') return null
    if (task.status !== 'done' && task.status !== 'running') return null
    const sub = ledger.taskSubmissions(task.id).at(-1)
    const answer = sub?.decision?.platform_answer
    if (!answer || (sub?.state !== 'accepted' && sub?.state !== 'returned')) return null
    return { kind: sub.state, platform: answer.platform, at: answer.answered_at }
  }

  const card = (task: TaskView, names: RoleNames, projects: ProjectNames): BoardCard => {
    const stage = readTaskStage(ledger, task)
    const marks = ledger.taskObservation(task.id)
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
      project: projects.of(task.workspace),
      kind: c.kind,
      status: task.status,
      stage,
      // 待领且通知后没人来领时，"等你安排"后面补一句说明（add-bot-access D13）。
      note: taskStageNote(task, stage),
      column: boardColumn(task, stage),
      who: who === null ? null : personLabel(who, names),
      // 还没人领、但指给了角色的交付任务：卡片上写指给谁。
      assignee:
        who === null && taskAssignee(task) !== null
          ? personLabel(`role:${taskAssignee(task)}`, names)
          : null,
      auto_accepted: autoAcceptedMark(ledger, task).auto_accepted === true,
      sign_off: stage === 'waiting-human-review' ? signOffOf(task) : null,
      platform_decision: platformDecision(task),
      external: marks?.external != null,
      readonly: marks?.readonly === true,
      evidence_failed: marks?.evidence?.outcome === 'fail',
      updated_at: task.updated_at,
    }
  }

  const projectNames = () => loadProjectNames(deps.home, hide)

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
    const names = namesOf(await loadRoles())
    const projects = await projectNames()
    const view = (await deps.progress?.view()) ?? NO_PROGRESS
    // 合并在筛选和截断之后：只有真的显示出来的卡片才收起平台上的那一行。
    const { cards, progress } = mergeProgress(
      hideDeep([...open, ...done].map((t) => card(t, names, projects))),
      hideDeep(view),
      BOARD_DONE_LIMIT,
    )
    // 待批的建议（D18）：同一个项目筛选；带外部内容的只写固定说明，全文在建议页看。
    const suggestions = hideDeep(
      ledger
        .listSuggestions({ state: 'pending', ...(workspace === null ? {} : { workspace }) })
        .map((s) => ({
          id: s.id,
          workspace: s.workspace,
          project: projects.of(s.workspace),
          goal:
            s.payload.provenance === undefined
              ? s.payload.kind === 'kb_diff'
                ? `知识修改：${s.payload.kb_diff.path}`
                : s.payload.task.goal.replace(/\s+/g, ' ').trim()
              : null,
          by: personLabel(`role:${s.by}`, names),
          created_at: s.created_at,
        })),
    )
    const model = {
      layout,
      workspace: workspace === null ? null : hide(workspace),
      projects,
      cards,
      suggestions,
      progress,
      reminders: ledger.listInboxItems({ state: 'open', limit: -1 }).length,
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
      e.ok
        ? [
            {
              name: e.name,
              title: e.title,
              version: e.version,
              // 没勾"我要亲自看"时，用这份约定的任务也要你看（约定里有人工确认）。
              human_confirm:
                signOffReason({ kind: 'delivery', owner_sign_off: false }, { spec: e.spec }) !==
                null,
            },
          ]
        : [],
    )
    const projects = await projectNames()
    const roles = await loadRoles()
    // 指给谁（add-bot-access D8）：每个项目下能进它的角色；登记了叫醒方式的标“已设为收通知”。
    const assignees = projects.refs
      .map((ws) => ({
        workspace: ws,
        roles: roles
          .filter((r) => r.workspaces.includes(ws))
          .map((r) => ({
            id: r.id,
            name: r.name,
            notified: r.wake !== undefined,
            external: r.reads_external,
          })),
      }))
      .filter((g) => g.roles.length > 0)
    // 可选的技能：知识库当前提交里的合法技能（与建任务时固定的来源相同）；读不到时这一项写明。
    const snap = await readKbSnapshot(deps.home, localDate(new Date(deps.now())))
    const skills = snap.ok
      ? snap.entries.flatMap((e) =>
          e.tier === 'skill'
            ? [
                {
                  name: e.id.slice('skills/'.length),
                  version: skillVersionOf(e.header),
                  description: e.header.description,
                },
              ]
            : [],
        )
      : null
    return {
      projects,
      skills: hideDeep(skills),
      deliverables: hideDeep(deliverables),
      assignees: hideDeep(assignees),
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
      workspace: c.req.query('workspace') ?? GLOBAL_REF,
      goal: '',
      deliverable: 'general',
      context: '',
      parent: c.req.query('parent') ?? '',
      assignee: '',
      readonly: false,
      sign_off: false,
      skills: [],
    })
    return c.html(page(<NewTaskPage model={model} />))
  })

  // ---------- 任务页 ----------

  const emptyProblems = (): SubmitFormModel['problems'] => ({
    summary: [],
    fields: new Map(),
    other: [],
  })

  type TaskExtra = {
    error?: PageError | null
    submit?: Omit<SubmitFormModel, 'claim_id' | 'key'> | null
    decision?: DecisionDraft | null
    /** 回答没发出去时写着的文字。 */
    reply?: string
    /** 换手失败后回填的留言与所选角色（勾选框不回填）。 */
    handoff?: { note: string; to: string } | null
    /** 换手成功后跳回来时，地址里带的刚作废的结果单编号（核对确实已因换手作废才显示）。 */
    voided?: string | null
  }

  /** 页面要现读的角色信息：显示名与换手目标。 */
  const roleContext = async () => {
    const { dir, entries } = await listPrincipals(deps.home)
    return {
      roles: entries.flatMap((e) => (e.ok ? [e.principal] : [])),
      exists: (id: string) => dir.state === 'unsafe' || entries.some((e) => e.id === id),
    }
  }

  /**
   * 被审查的任务的"审查"一节（add-observations-and-triage D15）：按结果单列出审查判定记下的事实——
   * 开了的看审查任务现在的状态，受限没开写明原因。一条记录都没有时，只有现在有审查规则管得到、又有角色交过
   * 结果单才显示"没有审查记录"（不猜原因）；没配过审查的任务不多这一节。只显示，不据此做任何动作。
   */
  const reviewSections = (
    taskId: string,
    submissions: readonly SubmissionView[],
    covered: () => boolean,
  ): ReviewSection[] | null => {
    const records = ledger.reviewRecords(taskId)
    if (!records.length && !(submissions.some((s) => s.submitted_by !== WEB_ACTOR) && covered()))
      return null
    const lineOf = (r: (typeof records)[number]): ReviewLine | null => {
      if (r.outcome === 'skipped_limit') return { kind: 'limit', role: r.role, rule: r.rule }
      if (r.outcome === 'misconfigured') {
        const reason =
          r.detail_code !== null && Object.hasOwn(MISCONFIGURED_TEXT, r.detail_code)
            ? MISCONFIGURED_TEXT[r.detail_code as keyof typeof MISCONFIGURED_TEXT]
            : '规则现在不能执行'
        return { kind: 'misconfigured', role: r.role, rule: r.rule, reason }
      }
      const review = r.task === null ? null : ledger.getTask(r.task)
      if (!review) return null
      const base = { task: review.id }
      switch (review.status) {
        case 'done': {
          const sub = ledger.taskSubmissions(review.id).findLast((x) => x.state === 'auto_closed')
          const external = ledger.taskObservation(review.id)?.external != null
          const spec = review.deliverable?.spec
          const opinion = sub && spec ? { sub, spec } : null
          return {
            kind: 'done',
            ...base,
            opinion: external && opinion ? redactDeep(opinion, sanitizeExternal) : opinion,
            external,
          }
        }
        case 'failed':
          return { kind: 'failed', ...base }
        case 'cancelled': {
          const closed = ledger.latestTaskEvent(review.id, 'task.auto_closed')
          return {
            kind:
              closed?.type === 'task.auto_closed' && closed.payload.reason === 'superseded'
                ? 'superseded'
                : 'cancelled',
            ...base,
          }
        }
        default:
          return {
            kind: 'waiting',
            ...base,
            actor:
              review.claim?.claimant ??
              (review.status === 'queued' && taskAssignee(review) !== null
                ? `role:${taskAssignee(review)}`
                : null),
          }
      }
    }
    return submissions.map((sub, i) => ({
      submission_id: sub.submission_id,
      nth: i + 1,
      lines: records
        .filter((r) => r.submission_id === sub.submission_id)
        .flatMap((r) => {
          const line = lineOf(r)
          return line ? [line] : []
        }),
    }))
  }

  /** 这张任务是审查任务时：审的是哪一份结果单、怎么结束的（D15）。 */
  const reviewTaskInfo = (taskId: string): ReviewTaskInfo | null => {
    const of = ledger.reviewOf(taskId)
    if (!of) return null
    const closed = ledger.latestTaskEvent(taskId, 'task.auto_closed')
    return {
      task: of.task,
      submission_id: of.submission_id,
      closed: closed?.type === 'task.auto_closed' ? closed.payload.reason : null,
    }
  }

  /** 读取任务页模型；`submit` 给出时用它代替空白的交结果表单（失败后保留输入）。 */
  const taskModel = (
    task: TaskView,
    ctx: Awaited<ReturnType<typeof roleContext>>,
    extra: TaskExtra = {},
  ): Omit<TaskPageModel, 'project' | 'context' | 'source_names'> => {
    const events = ledger.taskEvents(task.id)
    const terminal = ['done', 'failed', 'cancelled'].includes(task.status)
    const stage = terminal ? null : stageFromEvents(task, events, stageEvidence(ledger, task))
    let blocked: BlockedInfo | null = null
    if (task.status === 'blocked') {
      const latest = events.findLast((e) => e.type === 'task.blocked')
      const p = latest?.type === 'task.blocked' ? latest.payload : null
      blocked = {
        seq: latest?.seq ?? 0,
        reason: task.blocked?.reason ?? p?.reason ?? 'other',
        message: blockedMessage(task.blocked?.message ?? p?.message ?? ''),
        question: p?.question ?? null,
        missing: p?.missing ?? null,
        tried: p?.tried ?? null,
        tail: task.contract.kind === 'managed' ? (task.blocked?.tail ?? []).slice(-40) : [],
      }
    }
    const skipped = blocksWithoutAnswer(events)
    const lastSkipped = skipped.at(-1)
    const resumed = lastSkipped
      ? {
          text: lastSkipped.payload.question?.text ?? lastSkipped.payload.message,
          actor: lastSkipped.actor,
          count: skipped.length,
        }
      : null
    const delivery = task.contract.kind === 'delivery'
    const claim = task.claim
    const canSubmit =
      delivery &&
      (task.status === 'running' ||
        (task.status === 'blocked' && task.blocked?.reason !== 'claim_expired')) &&
      claim !== null &&
      claim.claimant === WEB_ACTOR
    const submitBase = extra.submit ?? {
      summary: '',
      values: new Map<string, string>(),
      problems: emptyProblems(),
    }
    // 谁处理、谁交的、谁签收与换手依据都取 `task show` 用的同一份交付段（只给本人的那一版）。
    const detail = delivery
      ? deliveryDetail(ledger, task, {
          forUser: true,
          ...(deps.rejections ? { rejections: deps.rejections } : {}),
        })
      : null
    const latestSubmission = detail?.submissions.at(-1)
    const isTrial = task.contract.kind === 'delivery' && task.contract.trial !== undefined
    const modes: HandoffMode[] =
      task.status === 'queued'
        ? ['reassign']
        : ['running', 'blocked', 'verifying'].includes(task.status)
          ? [...HANDOFF_MODES]
          : []
    const latest = detail?.claims.at(-1) ?? null
    // 上一位角色最近一次调用中枢的时间：按重新取到的最新领取的领取人现读登记表（含已撤销的凭据），
    // 角色文件已删除也照样有。
    const prevRole = latest?.claimant.startsWith('role:') ? latest.claimant.slice(5) : null
    const lastUsed = prevRole !== null ? (deps.principals?.lastUsedAt(prevRole) ?? null) : null
    const handoff: HandoffModel | null =
      detail?.handoff && !isTrial && !isTerminalStatus(task.status) && modes.length > 0
        ? {
            modes,
            latest_claim_id: detail.handoff.latest_claim_id,
            pending_submission_id: detail.handoff.pending_submission_id,
            stop_required: detail.handoff.stop_required,
            roles: ctx.roles
              .filter((r) => r.workspaces.includes(task.workspace))
              .map((r) => ({ id: r.id, name: r.name })),
            previous: latest
              ? {
                  label: personLabel(latest.claimant, namesOf(ctx.roles)),
                  role: latest.claimant.startsWith('role:'),
                  role_id:
                    prevRole !== null && ctx.roles.some((r) => r.id === prevRole) ? prevRole : null,
                  last_used_at: lastUsed,
                }
              : null,
            rejected: detail.rejected,
            note: extra.handoff?.note ?? '',
            to: extra.handoff?.to ?? '',
          }
        : null
    // 通知后没人来领（D13、D15）：这一轮的没人来领事件与它所指的入队事件上记下的角色、时长和起算时间。
    const note = taskStageNote(task, stage)
    let overdue: TaskPageModel['overdue'] = null
    if (note !== null) {
      const marked = events.findLast((e) => e.type === 'task.pickup_overdue')
      const queuedSeq = marked?.type === 'task.pickup_overdue' ? marked.payload.queued_seq : null
      const queued = events.find((e) => e.seq === queuedSeq)
      const plan = queued ? wakePlanOf(queued) : null
      if (marked && queued && plan) {
        overdue = {
          role: plan.role,
          queued_at: queued.ts,
          pickup_minutes: plan.pickup_minutes,
          role_exists: ctx.exists(plan.role),
        }
      }
    }
    // 角色建的任务（D8）：只看最近一次入队。它是角色建单、任务仍在这一轮待领、指给了角色时提示：
    // 不会通知对方，也不会到时转给你。本人放回、重试之后最近一次入队就不是建单了，提示随之消失。
    const lastQueue = events.findLast((e) => isQueueEvent(e))
    const creator =
      lastQueue?.type === 'task.created'
        ? (lastQueue.payload.mandate?.created_by ?? lastQueue.actor)
        : null
    const roleCreated =
      task.status === 'queued' &&
      !isTrial &&
      task.contract.kind === 'delivery' &&
      taskAssignee(task) !== null &&
      creator?.startsWith('role:')
        ? creator.slice('role:'.length)
        : null
    // 在平台上签收过、后来退回的（只能是撤回）：退回后结果单上只剩退回的记录，当时的签收从事件取。
    const withdrawn = new Map(
      events.flatMap((e) =>
        e.type === 'task.accepted' &&
        e.payload.platform_answer &&
        detail?.submissions.some(
          (s) => s.submission_id === e.payload.submission_id && s.state === 'returned',
        )
          ? [
              [
                e.payload.submission_id,
                {
                  platform: hide(e.payload.platform_answer.platform),
                  at: e.payload.platform_answer.answered_at,
                },
              ] as const,
            ]
          : [],
      ),
    )
    // 退回自动完成的任务、撤回平台签收之后还没人领（add-auto-accept D4）：写明原因和现在指给谁。
    const returned: TaskPageModel['returned'] =
      task.status === 'queued' &&
      lastQueue?.type === 'task.requeued' &&
      lastQueue.payload.reason === 'owner_return'
        ? {
            reason: lastQueue.payload.return_reason ?? '',
            assignee: taskAssignee(task),
            by_self:
              detail?.submissions.find((s) => s.submission_id === lastQueue.payload.submission_id)
                ?.submitted_by === WEB_ACTOR,
            platform: withdrawn.get(lastQueue.payload.submission_id ?? '')?.platform ?? null,
          }
        : null
    // 领取规则（add-observations-and-triage D11、D12）：带不带外部内容、现在的持有人还能不能继续。
    // 持有人是此刻的领取人，待领时是指给的角色；按此刻的角色文件判，和领取、上报时同一个判断。
    const permitTask = delivery ? permitTaskFrom(ledger, task) : null
    const holderId = claim?.claimant.startsWith('role:')
      ? claim.claimant.slice('role:'.length)
      : task.status === 'queued'
        ? taskAssignee(task)
        : null
    const holder = holderId === null ? undefined : ctx.roles.find((r) => r.id === holderId)
    const fixed = holderId ? deps.principals?.evidence(holderId) : null
    const holderIneligible =
      holderId &&
      permitTask &&
      !terminal &&
      !isTrial &&
      (!holder ||
        (fixed && (fixed.kind !== holder.kind || fixed.reads_external !== holder.reads_external)) ||
        checkAssignee(permitRoleOf(holder), permitTask) !== null)
        ? holderId
        : null
    const voidedByHandoff = events.flatMap((e) =>
      e.type === 'task.handed_off' && e.payload.voided_submission_id !== undefined
        ? [e.payload.voided_submission_id]
        : [],
    )
    // 中枢取证（D22）：状态与说法都取 core 的同一份；签收时确认过的按结果单记下。
    const ev = detail?.evidence ?? null
    const evidence: EvidenceModel | null = ev
      ? (() => {
          const outcome = ev.state === 'running' ? 'pending' : ev.state
          return {
            submission_id: ev.submission_id,
            attempt: ev.attempt,
            outcome,
            text: webWording(evidenceOutcomeText({ outcome, code: ev.code ?? null })),
          }
        })()
      : null
    const evidenceAcks = new Map(
      events.flatMap((e) =>
        e.type === 'task.accepted' && e.payload.evidence_ack
          ? [
              [
                e.payload.submission_id,
                `${EVIDENCE_ACK_TEXT[e.payload.evidence_ack.outcome]}（已确认）· 第 ${e.payload.evidence_ack.attempt} 次`,
              ] as const,
            ]
          : [],
      ),
    )
    // 建单事件（D14）：自动开出的规则、由哪条建议批出。
    const created = events.find((e) => e.type === 'task.created')
    const names = namesOf(ctx.roles)
    const nameOf = (id: string) => names.get(id) ?? null
    const clean = <T,>(value: T): T =>
      permitTask?.external ? redactDeep(value, sanitizeExternal) : value
    const model: Omit<
      TaskPageModel,
      | 'submit'
      | 'decision'
      | 'names'
      | 'evidence_acks'
      | 'withdrawn'
      | 'knowledge'
      | 'project'
      | 'context'
      | 'source_names'
    > = hideDeep({
      task,
      stage,
      stage_note: note,
      overdue,
      role_created: roleCreated,
      returned,
      claims: detail?.claims ?? [],
      submissions: clean(detail?.submissions ?? []),
      record: detail?.record ?? null,
      voided_by_handoff: voidedByHandoff,
      voided_now: extra.voided && voidedByHandoff.includes(extra.voided) ? extra.voided : null,
      handoff,
      rejected: detail?.rejected ?? [],
      external: permitTask?.external ?? ledger.taskObservation(task.id)?.external != null,
      holder_ineligible: holderIneligible,
      blocked: clean(blocked),
      resumed: clean(resumed),
      // 已回复、已请求取消的不再等你，不给操作；重试与中枢的核对一致：仍被节点占着的不能重试。
      managed:
        !delivery && blocked !== null && isWaitingHumanStage(stage)
          ? {
              approval: acceptedReplyKinds(
                task.blocked?.reason,
                task.blocked?.prior_reason,
              ).includes('approve'),
              retry:
                ledger.activeLease(task.id) === null &&
                RETRYABLE_BLOCKED_REASONS.some((r) => r === task.blocked?.reason),
            }
          : null,
      reply_draft: extra.reply ?? '',
      attempts: foldTaskAttempts(task, events),
      result:
        task.contract.kind === 'managed'
          ? clean(managedResult(task as ManagedTaskView, events, nameOf))
          : null,
      story:
        task.contract.kind === 'managed'
          ? clean(taskStory(task as ManagedTaskView, events, (id) => ledger.getReply(id), nameOf))
          : [],
      run_note: isIsolationUnavailable(task.blocked?.message)
        ? (task.blocked?.message ?? null)
        : null,
      pending:
        delivery && task.status === 'verifying'
          ? (ledger.pendingSubmission(task.id)?.submission_id ?? null)
          : null,
      auto_accepted:
        task.status === 'done' && detail?.record.auto_accepted === true
          ? (detail.record.submitted?.submission_id ?? null)
          : null,
      withdrawable:
        task.status === 'done' &&
        latestSubmission?.state === 'accepted' &&
        latestSubmission.decision?.platform_answer
          ? latestSubmission.submission_id
          : null,
      sign_off: stage === 'waiting-human-review' ? signOffOf(task) : null,
      evidence,
      reviews:
        delivery &&
        !isTrial &&
        detail?.submissions.length &&
        !(created?.type === 'task.created' && created.payload.automation)
          ? reviewSections(task.id, detail.submissions, () =>
              hasReviewRule(deps.home, task.workspace, task.deliverable?.name ?? ''),
            )
          : null,
      review_task: reviewTaskInfo(task.id),
      readonly: permitTask?.readonly ?? false,
      automation:
        created?.type === 'task.created' && created.payload.automation
          ? { role: created.payload.automation.role, rule: created.payload.automation.rule }
          : null,
      from_suggestion:
        created?.type === 'task.created' ? (created.payload.suggestion?.id ?? null) : null,
      observations: ledger
        .taskObservations(task.id, BRIEF_OBSERVATIONS_MAX)
        .map(({ seq, at, kind, source, subject_key }) => ({
          seq,
          at,
          kind,
          source,
          subject: subject_key === WHOLE_SOURCE_KEY ? null : subjectLabel(subject_key),
        })),
      links: deps.outcomes ? deps.outcomes.task(task) : null,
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
    // 签收、退回失败时回填的文字只对同一份结果单有效（等你验收的，或已完成、还能退回或撤回的）。
    const draft = extra.decision ?? null
    const decision =
      draft && draft.submission_id === (model.pending ?? model.auto_accepted ?? model.withdrawable)
        ? hideDeep(draft)
        : null
    return {
      ...model,
      names: namesOf(ctx.roles),
      submit,
      decision,
      evidence_acks: evidenceAcks,
      withdrawn,
      knowledge: null,
    }
  }

  /** 建单时固定的规范与技能（add-reviewed-knowledge D9、D10）：交付任务才有，试单没有。 */
  const knowledgeOf = async (task: TaskView): Promise<TaskKnowledgeView | null> => {
    if (task.contract.kind !== 'delivery' || task.contract.trial !== undefined) return null
    const created = ledger.taskEvents(task.id).find((e) => e.type === 'task.created')
    const fixed =
      created?.type === 'task.created' && created.payload.contract.kind === 'delivery'
        ? created.payload.knowledge
        : undefined
    return hideDeep(await taskKnowledgeView(deps.home, localDate(new Date(deps.now())), fixed))
  }

  /** 数据源的名称；文件不在、写坏了的查不到。 */
  const sourceName = async (id: string): Promise<string | null> => {
    const read = await readSource(deps.home, id)
    return read.state === 'ok' ? hide(read.source.name) : null
  }

  /** 参考资料里系统写的标识（数据源、建议、任务）换成名称和链接；查不到的、本人写的文字原样显示。 */
  const contextRef = async (text: string): Promise<ContextRef> => {
    const plain = { text: hide(text) }
    const m = /^(source|suggestion|task):(\S+)$/.exec(text)
    if (!m) return plain
    const id = m[2] as string
    if (m[1] === 'source') {
      const name = await sourceName(id)
      return name === null
        ? plain
        : { kind: '数据源', name, href: `/ui/sources/${encodeURIComponent(id)}` }
    }
    if (m[1] === 'suggestion') {
      const s = ledger.getSuggestion(id)
      if (!s) return plain
      // 含外部内容的建议只写固定说明，与看板、项目页一致。
      const name = suggestionGoal(ledger, s, hide) ?? '含外部内容的建议'
      return {
        kind: '建议',
        name: firstLine(name),
        href: `/ui/suggestions/${encodeURIComponent(id)}`,
      }
    }
    const other = ledger.getTask(id)
    return other
      ? { kind: '任务', name: firstLine(hide(other.contract.goal)), href: taskHref(id) }
      : plain
  }

  /** 关联这张任务的平台事项；没有为 null。 */
  const progressOf = async (task: string): Promise<TaskProgress | null> => {
    const view = hideDeep((await deps.progress?.view({ task })) ?? NO_PROGRESS)
    if (view.items.length === 0) return null
    const sources = new Set(view.items.map((e) => e.bots[0]?.id))
    return {
      entries: view.items,
      unread: view.bots.filter((b) => b.problem !== null && sources.has(b.id)),
      registrations_unreadable: view.registrations_unreadable,
    }
  }

  const renderTask = async (c: Context, task: TaskView, status = 200, extra: TaskExtra = {}) => {
    const ctx = await roleContext()
    const knowledge = await knowledgeOf(task)
    const progress = await progressOf(task.id)
    // 现读角色之后按最新状态出页面：读角色期间任务可能已经变了。
    const fresh = ledger.getTask(task.id) ?? task
    const context = await Promise.all((fresh.contract.context ?? []).map(contextRef))
    const model = taskModel(fresh, ctx, extra)
    const sources = [...new Set(model.observations.map((o) => o.source))]
    const sourceNames = new Map<string, string>()
    for (const id of sources) {
      const name = await sourceName(id)
      if (name !== null) sourceNames.set(id, name)
    }
    return c.html(
      page(
        <TaskPage
          model={{
            ...model,
            context,
            source_names: sourceNames,
            project: (await projectNames()).of(fresh.workspace),
            knowledge,
            progress,
          }}
        />,
      ),
      status as ContentfulStatusCode,
    )
  }

  app.get('/tasks/:id', (c) => {
    if (!gate.authed(c)) return gate.login(c)
    const id = c.req.param('id')
    const task = ledger.getTask(id)
    return task ? renderTask(c, task, 200, { voided: c.req.query('voided') ?? null }) : notFound(c)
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
  const failed = (c: Context, id: string, error: Failure, extra: TaskExtra = {}) => {
    const task = ledger.getTask(id)
    if (!task) return notFound(c)
    return renderTask(c, task, failureStatus(error), { ...extra, error: pageError(error) })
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
    if (
      error.code === 'invalid_arguments' &&
      (error.details as { field?: string } | undefined)?.field === 'evidence_ack'
    ) {
      return renderTask(c, task, failureStatus(error), {
        error: pageError(error),
        decision: { kind, submission_id: submissionId, text, problem: null },
      })
    }
    const textProblem = error.code === 'invalid_arguments'
    const hint = textProblem
      ? decisionHint(
          kind,
          text,
          task.status === 'done' && !autoAcceptedMark(ledger, task).auto_accepted,
        )
      : null
    return renderTask(c, task, failureStatus(error), {
      error: hint ? { code: error.code, message: hint, problems: [] } : pageError(error),
      decision: { kind, submission_id: submissionId, text, problem: hint },
    })
  }

  /** 回复与重试两种任务都能用：能不能做由任务服务按状态核对。 */
  const taskOr404 = (
    c: Context,
  ):
    | { task: TaskView; res?: undefined }
    | { task?: undefined; res: Response | Promise<Response> } => {
    const task = ledger.getTask(c.req.param('id') ?? '')
    return task ? { task } : { res: notFound(c) }
  }

  /** 其他写入口只有交付任务有。 */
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
            message: '这个操作只用于交付任务',
            problems: [],
          },
        }),
      }
    }
    return { task }
  }

  write('/tasks', SMALL_FORM_MAX_BYTES, async (c, form) => {
    // 只认表单里的这几项：带试单标记（trial）或其他不认识的项按未知字段拒绝，不建任务（D13）。
    const unknown = [...form.keys()].filter((k) => !CREATE_FORM_FIELDS.has(k))
    if (unknown.length > 0) {
      const model = await newTaskModel(
        {
          workspace: formValue(form, 'workspace') ?? '',
          goal: formValue(form, 'goal') ?? '',
          deliverable: formValue(form, 'deliverable') ?? '',
          context: formValue(form, 'context') ?? '',
          parent: (formValue(form, 'parent') ?? '').trim(),
          assignee: (formValue(form, 'assignee') ?? '').trim(),
          readonly: formValue(form, 'readonly') === 'yes',
          sign_off: formValue(form, 'sign_off') === 'yes',
          skills: form.get('skills') ?? [],
        },
        {
          code: 'invalid_arguments',
          message: `表单里有 ${unknown.length} 项不认识的内容，任务没有创建。请刷新页面后重新填写。`,
          problems: [],
        },
        true,
      )
      return c.html(page(<NewTaskPage model={model} />), 400)
    }
    const values = {
      workspace: formValue(form, 'workspace') ?? '',
      goal: formValue(form, 'goal') ?? '',
      deliverable: formValue(form, 'deliverable') ?? '',
      context: formValue(form, 'context') ?? '',
      parent: (formValue(form, 'parent') ?? '').trim(),
      assignee: (formValue(form, 'assignee') ?? '').trim(),
      readonly: formValue(form, 'readonly') === 'yes',
      sign_off: formValue(form, 'sign_off') === 'yes',
      skills: form.get('skills') ?? [],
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
        // 指给谁：不选就是没指定；选了交给建任务服务核对（存在、能进这个项目），网页不另写一套。
        ...(values.assignee ? { assignee: values.assignee } : {}),
        // 只读（D14）：本人手建的只读任务，与命令行 --readonly 同一个字段。
        ...(values.readonly ? { readonly: true } : {}),
        // 要不要你亲自看（add-auto-accept D2）：缺省不用，检查都通过就自动完成。
        ...(values.sign_off ? { owner_sign_off: true } : {}),
        // 技能（add-reviewed-knowledge D10）：建任务时由服务固定当时审过的版本；个数上限与是否存在由服务核对。
        ...(values.skills.length > 0 ? { skills: values.skills } : {}),
        ...(key ? { idempotency_key: key } : {}),
      },
      { caller: USER_CALLER },
    )
    if (r.ok) return done(c, r.data.task.id)
    // 指给谁被拒：按建任务服务给的原因说明（角色进不了所选项目、已删除或暂时不能用；标识写法不对）。
    const permitText: Record<string, string> = {
      external_reader_limit:
        '任务没有创建：所选角色能读外部内容，只能接只读任务。请勾上“只读”，或换一个角色。',
      readonly_task: `任务没有创建：所选角色开了${quotedCapability('task_create')}，不能接只读任务。请换一个角色，或取消勾选“只读”。`,
    }
    const assigneeRejected =
      Object.hasOwn(permitText, r.error.code) ||
      r.error.code === 'role_not_authorized' ||
      (r.error.code === 'invalid_arguments' &&
        Array.isArray(r.error.details) &&
        (r.error.details as { field?: unknown }[]).some((p) => p?.field === 'assignee'))
    const error = assigneeRejected
      ? {
          code: r.error.code,
          message: Object.hasOwn(permitText, r.error.code)
            ? (permitText[r.error.code] as string)
            : r.error.code === 'role_not_authorized'
              ? '任务没有创建：“指给谁”选的角色进不了所选的项目，或者已经删除、暂时不能用。请另选一个能进这个项目的角色，或者选“不指定”。'
              : '任务没有创建：“指给谁”选的角色无效。请刷新页面后重新选择。',
          problems: [],
        }
      : pageError(r.error)
    const model = await newTaskModel(values, error, true)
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
    const { task, res } = taskOr404(c)
    if (!task) return res
    if (task.contract.kind === 'managed' && task.status === 'blocked' && task.cancel_requested) {
      return renderTask(c, task, 409, {
        error: {
          code: 'invalid_transition',
          message: '这次请求已经变了，请查看当前内容后重新决定。',
          problems: [],
        },
        reply: formValue(form, '_text') ?? '',
      })
    }
    // 同一任务可以连着问，旧页面上的回答只能用于打开页面时的那一问，由任务服务核对。
    // 没带或带错的当作旧页面：提问之前总有建任务那条，序号不会是 1。
    const block = Number(formValue(form, '_block'))
    const block_seq = Number.isInteger(block) && block > 0 ? block : 1
    const option = formValue(form, '_option')
    // 带标记的问题只提交选项位置，正文里不放未经清洗的标签。
    const label =
      option && ledger.taskObservation(task.id)?.external
        ? task.blocked?.question?.options[Number(option) - 1]?.label
        : option
    const text = label ?? formValue(form, '_text') ?? ''
    // 批准、驳回只有托管任务的授权请求才有；种类对不对由任务服务按卡住原因核对。
    const kind = formValue(form, '_kind')
    const r = deps.tasks.replyTask(
      task.id,
      (kind === undefined
        ? { kind: 'text', block_seq, ...(text.trim() ? { text } : {}) }
        : { kind, block_seq }) as ReplyTaskRequest,
      { actor: WEB_ACTOR, via: 'web' },
    )
    return r.ok
      ? done(c, task.id)
      : failed(c, task.id, r.error, { reply: formValue(form, '_text') ?? '' })
  })

  write('/tasks/:id/accept', SMALL_FORM_MAX_BYTES, async (c, form) => {
    const { task, res } = deliveryTaskOr404(c)
    if (!task) return res
    const submissionId = formValue(form, '_submission') ?? ''
    const note = formValue(form, '_note') ?? ''
    // 取证确认（D22）：只有勾了才带上页面所见的第几次与状态；是否符合由签收汇合点按最新状态裁决。
    const ack = formValue(form, '_evidence_ack') === 'yes' ? evidenceAckOf(form) : undefined
    const r = deps.delivery.acceptTask(
      task.id,
      {
        submission_id: submissionId,
        ...(note.trim() ? { note } : {}),
        ...(ack ? { evidence_ack: ack } : {}),
      },
      { caller: USER_CALLER },
    )
    if (r.ok) return done(c, task.id)
    if (r.error.code === 'evidence_not_passed') {
      const fresh = ledger.getTask(task.id)
      if (!fresh) return notFound(c)
      const details = r.error.details as { outcome?: keyof typeof EVIDENCE_ACK_TEXT } | undefined
      const now = details?.outcome ? EVIDENCE_ACK_TEXT[details.outcome] : '还没查'
      const message =
        formValue(form, '_evidence_ack') === 'yes'
          ? `自动检查结果变了，现在是${now}。这次没有签收，请看清后重新勾选确认。`
          : `自动检查结果${now}，要签收请先勾选确认`
      return renderTask(c, fresh, failureStatus(r.error), {
        error: { code: r.error.code, message, problems: [] },
        decision: { kind: 'accept', submission_id: submissionId, text: note, problem: null },
      })
    }
    return decisionFailed(c, task.id, r.error, 'accept', submissionId, note)
  })

  // 再查一次（D22）：与接口同一个取证服务；查完（最多十来秒）回到任务页看结果。
  write('/tasks/:id/evidence', SMALL_FORM_MAX_BYTES, async (c) => {
    const { task, res } = deliveryTaskOr404(c)
    if (!task) return res
    if (!deps.evidence) return notFound(c)
    const r = await deps.evidence.recheck(task.id, USER_CALLER)
    return r.ok ? done(c, task.id) : failed(c, task.id, r.error)
  })

  write('/tasks/:id/return', SMALL_FORM_MAX_BYTES, async (c, form) => {
    const { task, res } = deliveryTaskOr404(c)
    if (!task) return res
    const submissionId = formValue(form, '_submission') ?? ''
    const reason = formValue(form, '_reason') ?? ''
    const r = await deps.delivery.returnTask(
      task.id,
      { submission_id: submissionId, reason },
      { caller: USER_CALLER },
    )
    if (r.ok) return done(c, task.id)
    // 退回与新开任务共用的两个错误码，在这里说清这次退回没有生效。
    const busy = (r.error.details as { task?: string } | undefined)?.task
    const message =
      r.error.code === 'group_busy'
        ? `这次没有退回：同一个故障已经有一张任务${busy ? ` ${busy} ` : ''}在处理，请到那张任务里接着处理。`
        : r.error.code === 'stale_submission'
          ? '这张任务在你打开页面之后变了，这次没有退回。请看下面的最新状态。'
          : null
    const fresh = ledger.getTask(task.id)
    return message !== null && fresh
      ? renderTask(c, fresh, failureStatus(r.error), {
          error: { code: r.error.code, message, problems: [] },
          decision: { kind: 'return', submission_id: submissionId, text: reason, problem: null },
        })
      : decisionFailed(c, task.id, r.error, 'return', submissionId, reason)
  })

  write('/tasks/:id/cancel', SMALL_FORM_MAX_BYTES, async (c) => {
    const { task, res } = deliveryTaskOr404(c)
    if (!task) return res
    const r = deps.tasks.cancelTask(task.id, { actor: WEB_ACTOR, caller: USER_CALLER })
    return r.ok ? done(c, task.id) : failed(c, task.id, r.error)
  })

  // 重试（角色报了失败之后）：调任务服务的同一个重试，失败回到待领；不要求停手确认（D11）。
  write('/tasks/:id/retry', SMALL_FORM_MAX_BYTES, async (c, form) => {
    const { task, res } = taskOr404(c)
    if (!task) return res
    const r = await deps.tasks.retryTask(task.id, {
      actor: WEB_ACTOR,
      caller: USER_CALLER,
      ...(task.contract.kind === 'managed' ? { blockSeq: Number(formValue(form, '_block')) } : {}),
    })
    return r.ok ? done(c, task.id) : failed(c, task.id, r.error)
  })

  /**
   * 换手（D11）：接管、转给某个角色、放回待领。页面看到的最近领取编号、等验收时看到的结果单编号作隐藏字段
   * 原样回传，是否需要停手确认、编号是否陈旧都由交付服务按最新状态裁决，页面不另做判断。
   * 被拒时按最新状态重渲染：隐藏字段换成新的编号，勾选框不回填，留言与所选角色保留。
   */
  write('/tasks/:id/handoff', SMALL_FORM_MAX_BYTES, async (c, form) => {
    const { task, res } = deliveryTaskOr404(c)
    if (!task) return res
    const unknown = [...form.keys()].filter((k) => !HANDOFF_FORM_FIELDS.has(k))
    const mode = formValue(form, 'mode') ?? ''
    const to = formValue(form, 'to') ?? ''
    const note = formValue(form, 'note') ?? ''
    const seenClaim = formValue(form, 'seen_claim_id')
    const seenSubmission = formValue(form, 'seen_submission_id')
    if (unknown.length > 0 || seenClaim === undefined) {
      return renderTask(c, task, 400, {
        error: {
          code: 'invalid_arguments',
          message: '表单内容不合法，没有换手。请刷新页面后重新操作。',
          problems: [],
        },
        handoff: { note, to },
      })
    }
    if (mode === 'reassign' && to === '') {
      return renderTask(c, task, 422, {
        error: {
          code: 'invalid_arguments',
          message:
            '这次没有换手。转给别人前，请先选好要接手的角色。请查看下方的任务状态和可用操作。',
          problems: [],
        },
        handoff: { note, to },
      })
    }
    const body = {
      mode,
      ...(mode === 'reassign' ? { to } : {}),
      seen_claim_id: seenClaim === '' ? null : seenClaim,
      ...(seenSubmission ? { seen_submission_id: seenSubmission } : {}),
      ...(formValue(form, 'stop_confirmed') === 'yes' ? { stop_confirmed: true } : {}),
      ...(note.trim() ? { note } : {}),
    }
    const r = await deps.delivery.handoff(task.id, body, { caller: USER_CALLER })
    if (r.ok) {
      await deps.settle?.()
      const voided = r.data.voided_submission_id
      return c.redirect(
        `/ui/tasks/${encodeURIComponent(task.id)}${voided ? `?voided=${encodeURIComponent(voided)}` : ''}`,
        303,
      )
    }
    const invalid = r.error.code === 'invalid_arguments'
    return renderTask(c, task, invalid ? 422 : failureStatus(r.error), {
      error: invalid
        ? {
            code: r.error.code,
            message: `没有换手：请选一个操作（接管、转给或放回待领），转给时选一个角色，留言不超过 ${HANDOFF_NOTE_MAX} 字。`,
            problems: [],
          }
        : pageError(r.error),
      handoff: { note, to },
    })
  })
}
