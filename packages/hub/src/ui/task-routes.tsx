import {
  BRIEF_OBSERVATIONS_MAX,
  blocksWithoutAnswer,
  checkAssignee,
  DECISION_TEXT_MAX,
  EVIDENCE_ACK_TEXT,
  type EvidenceAck,
  evidenceOutcomeText,
  fail,
  fixedRoleOnly,
  HANDOFF_MODES,
  HANDOFF_NOTE_MAX,
  type HandoffMode,
  hideSecrets,
  isQueueEvent,
  isTerminalStatus,
  type KnowledgeSnapshot,
  knowledgeEntryIds,
  knowledgeSnapshots,
  listPrincipals,
  localDate,
  MISCONFIGURED_TEXT,
  quotedCapability,
  type RegisteredSecrets,
  type Result,
  raindownPaths,
  readSource,
  readTrustedEntry,
  type SheetProblem,
  type SubmissionView,
  sanitizeExternal,
  signOffReason,
  subjectLabel,
  type TaskView,
  type TrustedEntry,
  taskAssignee,
  taskStageNote,
  visibilityOfTask,
  WHOLE_SOURCE_KEY,
  wakePlanOf,
} from '@raindown/core'
import { DRAFTS_FIELD } from '@raindown/ui'
import type { Context, Hono } from 'hono'
import type { ReactNode } from 'react'
import { hasReviewRule } from '../automation/review.ts'
import {
  type ApprovalService,
  actsOf,
  type NoteService,
  submittedVerdict,
} from '../delivery/approval.ts'
import { awaitAdvice } from '../delivery/claim-again.ts'
import type { EvidenceService } from '../delivery/evidence.ts'
import { talkOf } from '../delivery/notes.ts'
import {
  type DeliveryService,
  deliveryDetail,
  permitRoleOf,
  permitTaskFrom,
  type RejectionLog,
} from '../delivery/service.ts'
import type { FlowService } from '../flows/types.ts'
import { shownOf } from '../ledger/norm-reviews.ts'
import { knowledgeIn } from '../ledger/page-reads.ts'
import { statusOf } from '../ledger/routes.ts'
import type { LedgerStore } from '../ledger/store.ts'
import { autoAcceptedMark, settlingOf, stageFromEvents } from '../ledger/task-stage.ts'
import type { PlatformSignOffReader, TaskService } from '../ledger/tasks.ts'
import { USER_CALLER } from '../principals/caller.ts'
import type { PrincipalService } from '../principals/service.ts'
import { redactDeep } from '../secrets/redactor.ts'
import { boardHref } from './board-cards.tsx'
import type { TaskDetail } from './board-pane.tsx'
import type { Board } from './board-routes.tsx'
import { foldTask } from './chat-shown.ts'
import { friendlyMessage, issueReason } from './error-text.ts'
import { runHref, runOfTask } from './flow-words.ts'
import {
  type CarriedDraft,
  carriedDrafts,
  FIELD_PREFIX,
  type FormValues,
  formLines,
  formValue,
  keepable,
  newFormKey,
  readLimitedForm,
  SMALL_FORM_MAX_BYTES,
  SUBMIT_FORM_MAX_BYTES,
  sheetRequestFromForm,
  TOO_LARGE,
} from './forms.ts'
import { brokenPlaybooks, entryTitle, playbookOk, playbooksFor } from './knowledge-pages.ts'
import { entryWorkspace, readKbSnapshot } from './knowledge-read.ts'
import {
  GENERAL,
  type NewTaskModel,
  NewTaskPage,
  playbookIn,
  playbookValue,
  type RunChoice,
  seenIn,
} from './new-task-views.tsx'
import { normLinks } from './norm-links.ts'
import type { OutcomePages } from './outcome-routes.tsx'
import { confirmField, stepOrder, stepWho } from './playbook-steps.ts'
import { previewLacks, usableIn } from './playbook-use.ts'
import type { ProgressReader } from './progress-board.ts'
import type { TaskProgress } from './progress-views.tsx'
import { GLOBAL_REF, loadProjectNames } from './project-names.ts'
import { EXTERNAL_SUGGESTION, suggestionName } from './suggestion-names.ts'
import { type TaskKnowledgeView, taskKnowledgeView } from './task-knowledge.ts'
import { nameOf as personName, seenAt } from './task-parts.tsx'
import { NO_PROGRESS, roleNames, signOffOfTask } from './task-reads.ts'
import { MessagePage, type PageError, type RoleNames, taskHref } from './task-shared.tsx'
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
  TaskPage,
  type TaskPageModel,
  type TaskTalk,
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
export interface TaskPagesDeps {
  ledger: LedgerStore
  tasks: TaskService
  delivery: DeliveryService
  home: string
  /** 已登记密钥值的替换函数，与账本写入用的名单相同。 */
  registeredSecrets: RegisteredSecrets
  /** 写入成功后等收件箱反应器处理完，使随后打开的页面看到最新状态。 */
  settle?: () => Promise<void>
  /** 点头和补话（add-conversation D11、D13）；没接上时没有这两个提交地址。 */
  approvals?: ApprovalService
  notes?: NoteService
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
  /** 工作流里的一步链接到那次运行（add-flows D12）；没接上时不给链接。 */
  flows?: Pick<FlowService, 'stepOf' | 'waitingRuns' | 'waitingForYou' | 'preview'>
  /** 等本人签收的任务，平台那边到哪一步了（add-platform-signoff D5）；没接上或没启用时不显示。 */
  signOffStatus?: PlatformSignOffReader
  /** 看板：从清单里签收、退回后回到清单（redesign-web-ui D5）。 */
  board?: Pick<Board, 'show' | 'afterDecision'>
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
  '_seen',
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
/** 开成一次运行时带不进去的几样，在页面上叫什么。 */
const RUN_CANNOT: Record<string, string> = {
  assignee: '指给谁',
  skills: '另外要参考的技能',
  context: '参考资料',
  parent: '上级任务',
  owner_sign_off: '我要亲自看',
}
/** 换手表单认得的项。 */
const HANDOFF_FORM_FIELDS = new Set([
  'mode',
  'to',
  'seen_claim_id',
  'seen_submission_id',
  'stop_confirmed',
  'note',
  DRAFTS_FIELD,
])

/** `/ui` 应用提供的会话与来源检查。 */
export interface UiGate {
  authed(c: Context): boolean
  sameOrigin(c: Context): boolean
  /** 没有有效会话时的页面（提示运行 `raindown ui`，不含任何任务内容）。 */
  login(c: Context): Response | Promise<Response>
  /**
   * 出一整页：外壳要的数据（等你的数量、项目名单）由它统一取，页面不用管。
   * 这一页自己已经读了全部项目的看板时，用 `waiting` 带上等你的数量，不再读一遍。
   */
  page(c: Context, node: ReactNode, status?: number, waiting?: number): Promise<Response>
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

/** 返回任务全文的取数，给看板清单的右边那一栏用。 */
export function mountTaskPages(
  app: Hono,
  deps: TaskPagesDeps,
  gate: UiGate,
): (task: TaskView) => Promise<TaskDetail> {
  const { ledger } = deps
  const knowledge = knowledgeSnapshots(raindownPaths(deps.home).brain)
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
    const friendly = friendlyMessage(error)
    return {
      code: error.code,
      message: hide(webWording(friendly ?? leadOf(error.message, problems))),
      // 接口按字段核对的问题已经写进说明里，不再列一遍。
      problems:
        friendly && error.code === 'invalid_arguments'
          ? []
          : problems.map((p) => hide(webWording(p))),
    }
  }

  /** 只在确定没写进去时用：打开页面，或写之前就被拒了。 */
  const messagePage = (c: Context, status: number, title: string, error: PageError) =>
    gate.page(
      c,
      <MessagePage current="board" title={title} error={error} data="unchanged" />,
      status,
    )

  const notFound = (c: Context) =>
    messagePage(c, 404, '找不到这张任务', {
      code: 'not_found',
      message: '任务编号可能有误。',
      problems: [],
    })

  const failureStatus = (error: Failure) => statusOf(error.code, error.kind)

  const projectNames = () => loadProjectNames(deps.home, hide)
  const namesOf = (roles: readonly { id: string; name: string }[]) => roleNames(roles, hide)
  const signOffOf = (task: TaskView) => signOffOfTask(deps.signOffStatus, task)

  // ---------- 新建任务 ----------

  /** 知识库里现在的条目。 */
  const entriesNow = async (): Promise<ReadonlyMap<string, TrustedEntry>> => {
    const snap = await readKbSnapshot(deps.home, localDate(new Date(deps.now())))
    return new Map(snap.ok ? snap.entries.map((e) => [e.id, e] as const) : [])
  }
  /** 一条知识现在叫什么；查不到为 null。 */
  const entryTitleOf = async (know: KnowledgeSnapshot): Promise<(id: string) => string | null> => {
    const entries = await entriesNow()
    return (id) => {
      const e = entries.get(id)
      return e === undefined ? null : entryTitle(e, know)
    }
  }

  /** 几页叫什么、各在哪个项目：“周报”（项目甲）、“术语表”（全局）。 */
  const pagesWithProject = async (ids: readonly string[]): Promise<string> => {
    const [entries, know, projects] = [
      await entriesNow(),
      await knowledge.take(),
      await projectNames(),
    ]
    return ids
      .map((id) => {
        const e = entries.get(id)
        return e === undefined
          ? `“${id}”`
          : `“${hide(entryTitle(e, know))}”（${projects.of(entryWorkspace(e) ?? GLOBAL_REF)}）`
      })
      .join('、')
  }

  /**
   * 会开成一次运行的做法，和它在每个能用的项目里的样子；写坏的另外列。选着的那一个组合，步骤、人和版本都取自同一份预览。
   */
  const runChoices = async (
    know: KnowledgeSnapshot,
    refs: readonly string[],
    names: ReadonlyMap<string, string>,
    picked: string,
  ): Promise<RunChoice[]> => {
    const { flows } = deps
    if (know.state !== 'ok' || flows === undefined) return []
    const all = [...know.skills.values()].map(async (skill): Promise<RunChoice[]> => {
      const listed = playbookOk(know, skill.name) ? skill.run?.graph : null
      if (listed == null) return []
      const at = await Promise.all(
        usableIn(know, skill.name, refs).map(async (workspace) => ({
          workspace,
          preview: await flows.preview(workspace, skill.name),
        })),
      )
      const now = at.find((x) => x.workspace === picked)?.preview
      const graph = now?.ok ? now.data.graph : listed
      const steps = stepOrder(graph)
      return [
        {
          name: skill.name,
          description: skill.pin?.description ?? skill.name,
          steps: steps.map((s) => ({ id: s.id, title: s.goal, who: stepWho(s) })),
          copies: steps.reduce((n, s) => n + s.copies, 0),
          confirm: confirmField(graph),
          at: at.map(({ workspace, preview }) => ({
            workspace,
            posts: preview.ok
              ? preview.data.posts.map(({ post, who }) => ({
                  post,
                  who: who.map((id) => names.get(id) || id),
                }))
              : [],
            missing: previewLacks(preview),
            seen: preview.ok ? preview.data.seen : null,
          })),
        },
      ]
    })
    return (await Promise.all(all)).flat()
  }

  const newTaskModel = async (
    values: NewTaskModel['values'],
    error: PageError | null = null,
    submitted = false,
  ): Promise<NewTaskModel> => {
    const projects = await projectNames()
    const { roles, unread } = await roleContext()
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
    // 做法和可选的技能取自知识库的当前提交，和建任务时固定的来源相同；读不到时没有做法，技能那一项写明。
    const know = await knowledge.take()
    const titleOf = know.state === 'ok' ? await entryTitleOf(know) : () => null
    const skills =
      know.state === 'ok'
        ? [...know.skills.values()].flatMap(({ name, pin, run }) =>
            pin && run === null
              ? [{ name, version: pin.version, description: pin.description }]
              : [],
          )
        : null
    return {
      projects,
      playbooks: hideDeep(
        playbooksFor(know, {
          workspaces: projects.refs,
          today: localDate(new Date(deps.now())),
          titleOf,
        }),
      ),
      runs: hideDeep(await runChoices(know, projects.refs, namesOf(roles), values.workspace)),
      playbooks_broken: hideDeep(brokenPlaybooks(know)),
      role_names: namesOf(roles),
      skills: hideDeep(skills),
      assignees: hideDeep(assignees),
      roles_unread: unread,
      values: hideDeep(values),
      key: newFormKey(),
      error,
      submitted,
    }
  }

  // 必须在 `/tasks/:id` 之前登记。
  app.get('/tasks/new', async (c) => {
    if (!gate.authed(c)) return gate.login(c)
    const playbook = c.req.query('playbook')
    const model = await newTaskModel({
      // 没指定项目时预选第一个，和浏览器原本的默认一致；从做法页来的预选那一页，否则预选 general。
      workspace: c.req.query('workspace') ?? GLOBAL_REF,
      goal: '',
      deliverable: playbook ? playbookValue(playbook) : GENERAL,
      context: '',
      parent: c.req.query('parent') ?? '',
      assignee: '',
      readonly: false,
      sign_off: false,
      skills: [],
    })
    return gate.page(c, <NewTaskPage model={model} />)
  })

  // ---------- 任务页 ----------

  const emptyProblems = (): SubmitFormModel['problems'] => ({
    summary: [],
    fields: new Map(),
    other: [],
  })

  type TaskExtra = {
    /** 没点成时附的话和当时那张卡，没补上的话和原因（add-conversation D11、D13）。 */
    talk?: Pick<TaskTalk, 'draft' | 'approval_note'>
    /** 没有表单可填回的字。 */
    lost?: string[]
    error?: PageError | null
    submit?: Omit<SubmitFormModel, 'claim_id' | 'key'> | null
    decision?: DecisionDraft | null
    /**
     * 回答没发出去时写着的文字，和当时那一问的序号。直接交的和随别的表单带来的一样：换了一问就不套上去。
     */
    reply?: { block: string; text: string }
    /** 换手失败后回填的留言与所选角色（勾选框不回填），和当时看到的领取与结果（`seenAt`）：换过就不套上去。 */
    handoff?: { seen: string; note: string; to: string } | null
    /** 换手成功后跳回来时，地址里带的刚作废的结果单编号（核对确实已因换手作废才显示）。 */
    voided?: string | null
  }

  /** 页面要现读的角色信息：显示名与换手目标。 */
  const roleContext = async () => {
    const { dir, entries } = await listPrincipals(deps.home)
    return {
      roles: entries.flatMap((e) => (e.ok ? [e.principal] : [])),
      unread: dir.state === 'unsafe' || entries.some((e) => !e.ok),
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

  /** 这张任务是审查任务或规范复核时：看的是哪一份结果单、怎么结束的（D15）。 */
  const reviewTaskInfo = (task: TaskView, names: RoleNames): ReviewTaskInfo | null => {
    const of = ledger.reviewOf(task.id)
    if (!of) return null
    const closed = ledger.latestTaskEvent(task.id, 'task.auto_closed')
    const only = fixedRoleOnly(task, (id) => names.get(id) || id)
    const nth = (id: string) =>
      ledger.taskSubmissions(of.task).findIndex((s) => s.submission_id === id) + 1
    return {
      task: of.task,
      submission_id: of.submission_id,
      norms: only === null ? null : { nth: nth(of.submission_id), only: `${only}。` },
      closed: closed?.type === 'task.auto_closed' ? closed.payload.reason : null,
    }
  }

  /** 任务页"建议"和"成效"两节；没有接成效时为 null。 */
  const linksOf = async (task: TaskView): Promise<TaskPageModel['links']> =>
    deps.outcomes ? deps.outcomes.task(task) : null

  /** 读取任务页模型；`submit` 给出时用它代替空白的交结果表单（失败后保留输入）。 */
  const taskModel = (
    task: TaskView,
    ctx: Awaited<ReturnType<typeof roleContext>>,
    links: TaskPageModel['links'],
    extra: TaskExtra = {},
  ): Omit<TaskPageModel, 'project' | 'context' | 'parent' | 'source_names'> => {
    const events = ledger.taskEvents(task.id)
    // 写了没交、那张表单又已经不在或换了一次的字。
    const lost = [...(extra.lost ?? [])]
    const terminal = ['done', 'failed', 'cancelled'].includes(task.status)
    const names = namesOf(ctx.roles)
    const pendingId =
      task.status === 'verifying'
        ? (ledger.pendingSubmission(task.id)?.submission_id ?? null)
        : null
    const settling = settlingOf(ledger, task, pendingId, knowledgeIn(events))
    const stage = terminal ? null : stageFromEvents(task, events, settling?.outcome ?? null)
    let blocked: BlockedInfo | null = null
    if (task.status === 'blocked') {
      const latest = events.findLast((e) => e.type === 'task.blocked')
      const p = latest?.type === 'task.blocked' ? latest.payload : null
      blocked = {
        seq: latest?.seq ?? 0,
        reason: task.blocked?.reason ?? p?.reason ?? 'other',
        message: task.blocked?.message ?? p?.message ?? '',
        question: p?.question ?? null,
        missing: p?.missing ?? null,
        tried: p?.tried ?? null,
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
    const claim = task.claim
    const canSubmit =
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
    const detail = deliveryDetail(ledger, task, {
      forUser: true,
      ...(deps.rejections ? { rejections: deps.rejections } : {}),
    })
    const latestSubmission = detail.submissions.at(-1)
    const isTrial = task.contract.trial !== undefined
    const modes: HandoffMode[] =
      task.status === 'queued'
        ? ['reassign']
        : ['running', 'blocked', 'verifying'].includes(task.status)
          ? [...HANDOFF_MODES]
          : []
    const latest = detail.claims.at(-1) ?? null
    // 上一位角色最近一次调用中枢的时间：按重新取到的最新领取的领取人现读登记表（含已撤销的凭据），
    // 角色文件已删除也照样有。
    const prevRole = latest?.claimant.startsWith('role:') ? latest.claimant.slice(5) : null
    const lastUsed = prevRole !== null ? (deps.principals?.lastUsedAt(prevRole) ?? null) : null
    const sameHandoff =
      detail.handoff != null &&
      extra.handoff?.seen ===
        seenAt(detail.handoff.latest_claim_id, detail.handoff.pending_submission_id)
    const handoff: HandoffModel | null =
      detail.handoff &&
      !isTrial &&
      fixedRoleOnly(task) === null &&
      !isTerminalStatus(task.status) &&
      modes.length > 0
        ? {
            modes,
            latest_claim_id: detail.handoff.latest_claim_id,
            pending_submission_id: detail.handoff.pending_submission_id,
            stop_required: detail.handoff.stop_required,
            roles: ctx.roles
              .filter((r) => r.workspaces.includes(task.workspace))
              .map((r) => ({ id: r.id, name: r.name })),
            roles_unread: ctx.unread,
            previous: latest
              ? {
                  label: personName(latest.claimant, namesOf(ctx.roles)),
                  role: latest.claimant.startsWith('role:'),
                  role_id:
                    prevRole !== null && ctx.roles.some((r) => r.id === prevRole) ? prevRole : null,
                  last_used_at: lastUsed,
                }
              : null,
            rejected: detail.rejected,
            note: sameHandoff ? (extra.handoff?.note ?? '') : '',
            to: sameHandoff ? (extra.handoff?.to ?? '') : '',
          }
        : null
    // 通知后没人来领（D13、D15）、回答等之后没来取（add-bot-connect D16）：这一轮的提醒事件与它所指的那条事件上
    // 记下的角色、时长和起算时间。
    const reviewers = ledger.taskObservation(task.id)?.reviewers ?? []
    const note = taskStageNote(
      task,
      stage,
      events,
      reviewers.map((id) => names.get(id) || id),
    )
    let overdue: TaskPageModel['overdue'] = null
    if (note !== null && stage === 'waiting-human-reassign') {
      const marked = events.findLast((e) => e.type === 'task.pickup_overdue')
      const queuedSeq = marked?.type === 'task.pickup_overdue' ? marked.payload.queued_seq : null
      const queued = events.find((e) => e.seq === queuedSeq)
      const plan = queued ? wakePlanOf(queued) : null
      const wait =
        queued && 'await_pickup' in queued.payload ? queued.payload.await_pickup : undefined
      const minutes = plan?.pickup_minutes ?? wait?.minutes
      if (marked?.type === 'task.pickup_overdue' && queued && minutes !== undefined) {
        const { role, claim_id } = marked.payload
        overdue = {
          role,
          queued_at: queued.ts,
          pickup_minutes: minutes,
          role_exists: ctx.exists(role),
          advice: claim_id === undefined ? null : awaitAdvice(task, events, claim_id),
        }
      }
    }
    // 角色建的任务（D8）：只看最近一次入队。它是没有来源的角色建单（有来源的照样通知）、任务仍在这一轮待领、
    // 指给了角色时提示：
    // 不会通知对方，也不会到时转给你。本人放回、重试之后最近一次入队就不是建单了，提示随之消失。
    const lastQueue = events.findLast((e) => isQueueEvent(e))
    const creator =
      lastQueue?.type === 'task.created'
        ? (lastQueue.payload.mandate?.created_by ?? lastQueue.actor)
        : null
    const roleCreated =
      task.status === 'queued' &&
      !isTrial &&
      task.basis === undefined &&
      taskAssignee(task) !== null &&
      creator?.startsWith('role:')
        ? creator.slice('role:'.length)
        : null
    // 在平台上签收过、后来退回的（只能是撤回）：退回后结果单上只剩退回的记录，当时的签收从事件取。
    const withdrawn = new Map(
      events.flatMap((e) =>
        e.type === 'task.accepted' &&
        e.payload.platform_answer &&
        detail.submissions.some(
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
              detail.submissions.find((s) => s.submission_id === lastQueue.payload.submission_id)
                ?.submitted_by === WEB_ACTOR,
            platform: withdrawn.get(lastQueue.payload.submission_id ?? '')?.platform ?? null,
          }
        : null
    // 领取规则（add-observations-and-triage D11、D12）：带不带外部内容、现在的持有人还能不能继续。
    // 持有人是此刻的领取人，待领时是指给的角色；按此刻的角色文件判，和领取、上报时同一个判断。
    const permitTask = permitTaskFrom(ledger, deps.home, task)
    const holderId = claim?.claimant.startsWith('role:')
      ? claim.claimant.slice('role:'.length)
      : task.status === 'queued'
        ? taskAssignee(task)
        : null
    const holder = holderId === null ? undefined : ctx.roles.find((r) => r.id === holderId)
    const fixed = holderId ? deps.principals?.evidence(holderId) : null
    const holderIneligible =
      holderId &&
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
    const ev = detail.evidence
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
    const clean = <T,>(value: T): T =>
      permitTask.external ? redactDeep(value, sanitizeExternal) : shownOf(task)(value)
    const reply = extra.reply?.text ?? ''
    const replyOpen =
      !isTrial &&
      blocked !== null &&
      blocked.reason !== 'approval' &&
      blocked.reason !== 'claim_expired' &&
      extra.reply?.block === String(blocked.seq)
    if (!replyOpen) lost.push(reply)
    if (handoff === null || !sameHandoff) lost.push(extra.handoff?.note ?? '')
    const model: Omit<
      TaskPageModel,
      | 'submit'
      | 'undelivered'
      | 'refilled'
      | 'decision'
      | 'names'
      | 'evidence_acks'
      | 'withdrawn'
      | 'knowledge'
      | 'entry_titles'
      | 'project'
      | 'context'
      | 'parent'
      | 'source_names'
    > = hideDeep({
      task,
      stage,
      stage_note: note,
      overdue,
      role_created: roleCreated,
      returned,
      claims: detail.claims,
      submissions: clean(detail.submissions),
      record: detail.record,
      voided_by_handoff: voidedByHandoff,
      voided_now: extra.voided && voidedByHandoff.includes(extra.voided) ? extra.voided : null,
      handoff,
      rejected: detail.rejected,
      external: permitTask.external,
      folded: foldTask(task, { external: permitTask.external, secrets: deps.registeredSecrets }),
      holder_ineligible: holderIneligible,
      blocked: clean(blocked),
      resumed: clean(resumed),
      reply_draft: replyOpen ? reply : '',
      pending: pendingId,
      auto_accepted:
        task.status === 'done' && detail.record.auto_accepted === true
          ? (detail.record.submitted?.submission_id ?? null)
          : null,
      withdrawable:
        task.status === 'done' &&
        latestSubmission?.state === 'accepted' &&
        latestSubmission.decision?.platform_answer
          ? latestSubmission.submission_id
          : null,
      settling,
      why: signOffReason(
        task.contract,
        task.deliverable,
        pendingId === null ? undefined : actsOf(submittedVerdict(events, pendingId)),
      ),
      sign_off: stage === 'waiting-human-review' ? signOffOf(task) : null,
      evidence,
      reviews:
        !isTrial &&
        // 只给经手人看的不会有审查任务，不写"没有审查记录"。
        visibilityOfTask(task).audience !== 'holder' &&
        detail.submissions.length > 0 &&
        !(created?.type === 'task.created' && created.payload.automation)
          ? reviewSections(task.id, detail.submissions, () =>
              hasReviewRule(deps.home, task.workspace, task.deliverable?.name ?? ''),
            )
          : null,
      review_task: reviewTaskInfo(task, names),
      readonly: permitTask.readonly,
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
      links,
      run: runOfTask(deps.flows, task),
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
    // 签收、退回失败时回填的文字只对同一份结果单有效（等你签收的，或已完成、还能退回或撤回的）。
    const draft = extra.decision ?? null
    const decision =
      draft && draft.submission_id === (model.pending ?? model.auto_accepted ?? model.withdrawable)
        ? hideDeep(draft)
        : null
    if (draft && !decision) lost.push(draft.text)
    const said = deps.approvals && deps.notes ? talkOf(task, events) : null
    // 补的话是说给这张任务的，还收得下就填回去；点头附的话只跟着当时那一件。
    const noteOpen = said !== null && !terminal && said.note_refusal === null
    const noteDraft = extra.talk?.draft ?? null
    if (!noteOpen) lost.push(noteDraft?.text ?? '')
    const approvalNote = extra.talk?.approval_note
    const asked = said?.approvals.find((a) => a.state === 'waiting')
    const approvalOpen = asked !== undefined && approvalNote?.approval_id === asked.approval_id
    if (!approvalOpen) lost.push(approvalNote?.text ?? '')
    // 点头和补话没接上时没有这一块。重发号同样在遮蔽之外生成。
    const talk = ({ approvals, concerns, ...rest }: NonNullable<typeof said>): TaskTalk => {
      const entry = events.findLast((e) => e.type === 'task.noted' && e.actor !== WEB_ACTOR)
      return {
        ...hideDeep({
          ...clean(rest),
          approvals: clean(approvals),
          concerns: clean(concerns),
          entry: entry ? personName(entry.actor, namesOf(ctx.roles)) : '总入口',
          draft: noteOpen ? noteDraft : null,
          ...(approvalOpen && approvalNote ? { approval_note: approvalNote } : {}),
        }),
        key: newFormKey(),
      }
    }
    return {
      ...model,
      ...(said ? { talk: talk(said) } : {}),
      undelivered: hideDeep([...new Set(lost.filter((text) => text !== ''))]),
      refilled:
        model.reply_draft !== '' ||
        (handoff?.note ?? '') !== '' ||
        (decision?.text ?? '') !== '' ||
        (noteOpen && (noteDraft?.text ?? '') !== '') ||
        (approvalOpen && (approvalNote?.text ?? '') !== '') ||
        (submit !== null && [submit.summary, ...submit.values.values()].some((v) => v !== '')),
      names: namesOf(ctx.roles),
      submit,
      decision,
      evidence_acks: evidenceAcks,
      withdrawn,
      knowledge: null,
      entry_titles: new Map(),
    }
  }

  /** 按哪几页做（add-playbook-pages P10）：试单没有。 */
  const knowledgeOf = async (task: TaskView): Promise<TaskKnowledgeView | null> => {
    if (task.contract.trial !== undefined) return null
    const know = await knowledge.take()
    const titleOf = await entryTitleOf(know)
    const view = taskKnowledgeView({
      task: ledger.getTask(task.id) ?? task,
      events: ledger.taskEvents(task.id),
      claims: ledger.taskClaims(task.id),
      ledger,
      know,
      titleOf,
      hide,
    })
    const external = ledger.taskObservation(task.id)?.external != null
    return external ? redactDeep(view, (text) => hide(sanitizeExternal(text))) : hideDeep(view)
  }

  /** 结果单里写到的知识条目现在的标题；已经不在、写坏了的查不到。 */
  const entryTitles = async (task: TaskView): Promise<ReadonlyMap<string, string>> => {
    const ids = new Set(
      ledger.taskSubmissions(task.id).flatMap((s) => knowledgeEntryIds(s.knowledge)),
    )
    const found = await Promise.all(
      [...ids].map(async (id) => {
        const read = await readTrustedEntry(raindownPaths(deps.home).brain, id)
        if (!read.ok || read.data.kind !== 'entry') return []
        const { entry } = read.data
        return [
          [
            id,
            hide(entry.tier === 'skill' ? entry.header.description : entry.header.title),
          ] as const,
        ]
      }),
    )
    return new Map(found.flat())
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
      const { goal } = await suggestionName(
        { home: deps.home, ledger, hide },
        s,
        await projectNames(),
      )
      const name = goal ?? EXTERNAL_SUGGESTION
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

  const parentRef = async (id: string): Promise<ContextRef> => {
    const ref = await contextRef(`task:${id}`)
    return 'text' in ref ? { text: hide(id) } : ref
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

  /** 清单右边那一栏要的内容；文字和任务页的一样，都遮蔽过。 */
  const taskDetail = async (task: TaskView, extra: TaskExtra = {}): Promise<TaskDetail> => {
    const ctx = await roleContext()
    const knowledge = await knowledgeOf(task)
    const links = await linksOf(task)
    const entry_titles = await entryTitles(task)
    return {
      ...taskModel(ledger.getTask(task.id) ?? task, ctx, links, extra),
      knowledge,
      entry_titles,
    }
  }

  /** 这次提交一起带来的、别的表单里写了没交的字。 */
  const carried = new WeakMap<Context, CarriedDraft[]>()
  /** 只是选了谁、没写字的不算。 */
  const draftText = ({ fields: f }: CarriedDraft) => f._note ?? f._text ?? f.note ?? f.text ?? ''
  /** 放回各自的表单；这次交的那张以它自己的为准，表单已经不在的由 `taskModel` 留着给复制。 */
  const withCarried = (c: Context, extra: TaskExtra): TaskExtra => {
    const out: TaskExtra = { ...extra }
    for (const draft of carried.get(c) ?? []) {
      const text = draftText(draft)
      if (text === '') continue
      const [kind = '', on = ''] = draft.form.split(' ')
      if (kind === 'reply' && !out.reply?.text) out.reply = { block: on, text }
      else if (kind === 'note' && !out.talk?.draft)
        out.talk = { ...out.talk, draft: { text, error: '' } }
      else if (kind === 'approval' && !out.talk?.approval_note)
        out.talk = { ...out.talk, approval_note: { approval_id: on, text } }
      else if (kind === 'decision' && !out.decision)
        out.decision = { kind: 'return', submission_id: on, text, problem: null }
      else if (kind === 'handoff' && !out.handoff)
        out.handoff = { seen: on, note: text, to: draft.fields.to ?? '' }
      else out.lost = [...(out.lost ?? []), text]
    }
    return out
  }

  const renderTask = async (c: Context, task: TaskView, status = 200, more: TaskExtra = {}) => {
    const extra = withCarried(c, more)
    const ctx = await roleContext()
    const knowledge = await knowledgeOf(task)
    const progress = await progressOf(task.id)
    const links = await linksOf(task)
    const entry_titles = await entryTitles(task)
    // 现读角色之后按最新状态出页面：读角色期间任务可能已经变了。
    const fresh = ledger.getTask(task.id) ?? task
    const context = await Promise.all((fresh.contract.context ?? []).map(contextRef))
    const { parent } = fresh.contract
    const model = taskModel(fresh, ctx, links, extra)
    const sources = [...new Set(model.observations.map((o) => o.source))]
    const sourceNames = new Map<string, string>()
    for (const id of sources) {
      const name = await sourceName(id)
      if (name !== null) sourceNames.set(id, name)
    }
    return gate.page(
      c,
      <TaskPage
        model={{
          ...model,
          context,
          parent: parent ? await parentRef(parent) : null,
          source_names: sourceNames,
          project: (await projectNames()).of(fresh.workspace),
          knowledge,
          entry_titles,
          progress,
        }}
      />,
      status,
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
    maxParts?: number,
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
      const form = await readLimitedForm(c, max, maxParts)
      if (!form.ok) {
        const tooLarge =
          (form.error.details as { reason?: string } | undefined)?.reason === TOO_LARGE
        return messagePage(c, tooLarge ? 413 : 400, '没有处理', pageError(form.error))
      }
      carried.set(c, carriedDrafts(form.data))
      return handler(c, form.data)
    })

  /**
   * 写入成功：等收件箱处理完，303 回任务页。别的表单里还有写了没交的，就直接出这一页，把它们带回来。
   * `voided` 是换手刚作废的那份结果。
   */
  const done = async (c: Context, id: string, voided: string | null = null) => {
    await deps.settle?.()
    const task = ledger.getTask(id)
    if (task && carried.get(c)?.some((d) => draftText(d) !== ''))
      return renderTask(c, task, 200, { voided })
    const query = voided ? `?voided=${encodeURIComponent(voided)}` : ''
    return c.redirect(`/ui/tasks/${encodeURIComponent(id)}${query}`, 303)
  }

  /** 写入失败：重渲染任务页并显示原因；任务已不存在时 404。 */
  const failed = (
    c: Context,
    id: string,
    error: Failure,
    extra: TaskExtra = {},
    render: typeof renderTask = renderTask,
  ) => {
    const task = ledger.getTask(id)
    if (!task) return notFound(c)
    return render(c, task, failureStatus(error), { ...extra, error: pageError(error) })
  }

  /**
   * 签收、退回、再查一次是从哪一页交上来的：任务页，或带着 `_back=list` 的看板清单（只认这个固定值，不收网址）。
   * `render` 出错时用，留在原来的地方；`leave` 做成后用。要在操作之前调用。
   */
  const backTo = async (form: FormValues, task: TaskView) => {
    const { board } = deps
    if (!board || formValue(form, '_back') !== 'list')
      return {
        render: renderTask,
        leave: (c: Context) => done(c, task.id),
        stay: (c: Context) => done(c, task.id),
      }
    const workspace = formValue(form, '_workspace') || null
    const next = await board.afterDecision(workspace, task.id)
    const render: typeof renderTask = (c, fresh, status = 200, extra = {}) =>
      board.show(c, gate, {
        layout: 'list',
        workspace,
        asked: fresh.id,
        detail: (t) => taskDetail(t, extra),
        status,
      })
    return {
      render,
      leave: async (c: Context) => {
        await deps.settle?.()
        return c.redirect(await next(), 303)
      },
      stay: async (c: Context) => {
        await deps.settle?.()
        return c.redirect(boardHref({ layout: 'list', workspace, item: task.id }), 303)
      },
    }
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
    render: typeof renderTask,
  ) => {
    const task = ledger.getTask(id)
    if (!task) return notFound(c)
    if (
      error.code === 'invalid_arguments' &&
      (error.details as { field?: string } | undefined)?.field === 'evidence_ack'
    ) {
      return render(c, task, failureStatus(error), {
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
    return render(c, task, failureStatus(error), {
      error: hint ? { code: error.code, message: hint, problems: [] } : pageError(error),
      decision: { kind, submission_id: submissionId, text, problem: hint },
    })
  }

  const taskOr404 = (
    c: Context,
  ):
    | { task: TaskView; res?: undefined }
    | { task?: undefined; res: Response | Promise<Response> } => {
    const task = ledger.getTask(c.req.param('id') ?? '')
    return task ? { task } : { res: notFound(c) }
  }

  write('/tasks', SMALL_FORM_MAX_BYTES, async (c, form) => {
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
    // 只认表单里的这几项：带试单标记（trial）或其他不认识的项按未知字段拒绝，不建任务（D13）。
    const unknown = [...form.keys()].filter((k) => !CREATE_FORM_FIELDS.has(k))
    if (unknown.length > 0) {
      const model = await newTaskModel(
        values,
        {
          code: 'invalid_arguments',
          message: `表单里有 ${unknown.length} 项不认识的内容，任务没有创建。请刷新页面后重新填写。`,
          problems: [],
        },
        true,
      )
      return gate.page(c, <NewTaskPage model={model} />, 400)
    }
    const context = formLines(values.context)
    const key = formValue(form, '_key')
    // 项目与约定必须由使用者选定：空值按缺字段拒绝，不能落到接口缺省的“通用”上。
    const missing = [
      ...(values.workspace.trim() ? [] : ['请选择项目']),
      ...(values.goal.trim() ? [] : ['请填写目标']),
      ...(values.deliverable.trim() ? [] : ['请选一页做法']),
    ]
    if (missing.length > 0) {
      const model = await newTaskModel(
        values,
        { code: 'invalid_arguments', message: missing.join('；'), problems: [] },
        true,
      )
      return gate.page(c, <NewTaskPage model={model} />, 400)
    }
    const playbook = playbookIn(values.deliverable)
    const seen =
      playbook === null ? undefined : seenIn(formValue(form, '_seen'), values.workspace, playbook)
    const know = await knowledge.take()
    const opensRun =
      playbook !== null &&
      know.state === 'ok' &&
      know.skills.get(playbook)?.run?.opens === 'run' &&
      usableIn(know, playbook, [values.workspace]).length > 0 &&
      playbookOk(know, playbook)
    const isRun = seen !== undefined || opensRun
    // 会开成运行的，要他看过这个项目里此刻由谁做才开；刚换了选的、当时没读到的，先给他看。
    const r =
      opensRun && seen === undefined
        ? fail(
            'failure',
            'flow_changed',
            '还没有开始。先看“按什么做”下面写的由谁做，再点一次“现在开一次”',
          )
        : await deps.delivery.createTask(
            {
              workspace: values.workspace,
              goal: values.goal,
              ...(playbook === null ? {} : { playbook }),
              ...(seen === undefined ? {} : { seen }),
              ...(context.length > 0 ? { context } : {}),
              ...(values.parent ? { parent: values.parent } : {}),
              // 指给谁：不选就是没指定；选了交给建任务服务核对（存在、能进这个项目），网页不另写一套。
              ...(values.assignee ? { assignee: values.assignee } : {}),
              // 只读（D14）：本人手建的只读任务，与命令行 --readonly 同一个字段。
              ...(values.readonly ? { readonly: true } : {}),
              // 要不要你亲自看（add-auto-accept D2）：缺省不用，检查都通过就自动完成。
              ...(values.sign_off ? { owner_sign_off: true } : {}),
              // 技能：建任务时由服务固定当时的版本；个数上限与是否存在由服务核对。
              ...(values.skills.length > 0 ? { skills: values.skills } : {}),
              ...(key ? { idempotency_key: key } : {}),
            },
            { caller: USER_CALLER, ...(seen === undefined ? { only_task: true } : {}) },
          )
    if (r.ok) {
      if ('task' in r.data) return done(c, r.data.task.id)
      await deps.settle?.()
      return c.redirect(runHref(r.data.run_id), 303)
    }
    // 指给谁被拒：按建任务服务给的原因说明（角色进不了所选项目、已删除或暂时不能用；标识写法不对）。
    const details = r.error.details as { pages?: string[] } | { field?: unknown }[] | undefined
    const pages = Array.isArray(details) ? [] : (details?.pages ?? [])
    const ranBefore =
      r.error.code === 'idempotency_conflict'
        ? (r.error.details as { run_id?: string } | undefined)?.run_id
        : undefined
    const permitText: Record<string, string> = {
      pages_unreadable: `任务没有创建：所选角色读不到${await pagesWithProject(pages)}。请换一个角色，或给它加上对应的项目（或全局）。`,
      external_reader_limit:
        '任务没有创建：所选角色能读外部内容，只能接只读任务。请勾上“只读”，或换一个角色。',
      readonly_task: `任务没有创建：所选角色开了${quotedCapability('task_create')}，不能接只读任务。请换一个角色，或取消勾选“只读”。`,
    }
    const cannot = !isRun
      ? []
      : (Array.isArray(details) ? details : []).flatMap((p) => RUN_CANNOT[String(p?.field)] ?? [])
    const assigneeRejected =
      Object.hasOwn(permitText, r.error.code) ||
      r.error.code === 'role_not_authorized' ||
      (r.error.code === 'invalid_arguments' &&
        Array.isArray(details) &&
        details.some((p) => p?.field === 'assignee'))
    const playbookRejected =
      r.error.code === 'invalid_arguments' &&
      Array.isArray(details) &&
      details.some((p) => p?.field === 'playbook')
    const error =
      cannot.length > 0
        ? {
            code: r.error.code,
            message: `没有开始：这页做法带不了${cannot.map((x) => `“${x}”`).join('')}，请去掉再点一次“现在开一次”。`,
            problems: [],
          }
        : assigneeRejected
          ? {
              code: r.error.code,
              message: Object.hasOwn(permitText, r.error.code)
                ? (permitText[r.error.code] as string)
                : r.error.code === 'role_not_authorized'
                  ? '任务没有创建：“指给谁”选的角色进不了所选的项目，或者已经删除、暂时不能用。请另选一个能进这个项目的角色，或者选“不指定”。'
                  : '任务没有创建：“指给谁”选的角色无效。请刷新页面后重新选择。',
              problems: [],
              ...(r.error.code === 'pages_unreadable'
                ? {
                    links: [{ href: '/ui/roles', title: 'bot 和角色', text: '去这里给它加项目' }],
                  }
                : {}),
            }
          : playbookRejected
            ? {
                code: r.error.code,
                message:
                  '任务没有创建：“按什么做”选的做法在这个项目里用不了，或者写坏了、已经不在了。请重新选一个；想看哪里不对，到“知识”里打开那一页。',
                problems: [],
              }
            : r.error.code === 'norms_unclear'
              ? {
                  ...pageError(r.error),
                  message: '任务没有创建：有规范要先改好。',
                  ...(await normLinks(
                    { home: deps.home, today: localDate(new Date(deps.now())), hide },
                    r.error,
                  )),
                }
              : ranBefore !== undefined
                ? {
                    code: r.error.code,
                    message:
                      '这张表单刚才已经开过一次运行，后来又改了，改过的没有开始。要照现在写的另开一次，再点一次提交。',
                    problems: [],
                    links: [
                      { href: runHref(ranBefore), title: '上次那次运行', text: '点开看走到哪了' },
                    ],
                  }
                : pageError(r.error)
    const model = await newTaskModel(values, error, true)
    return gate.page(c, <NewTaskPage model={model} />, failureStatus(r.error))
  })

  write('/tasks/:id/claim', SUBMIT_FORM_MAX_BYTES, async (c) => {
    const { task, res } = taskOr404(c)
    if (!task) return res
    const r = deps.delivery.claimTask(task.id, {}, { caller: USER_CALLER })
    return r.ok ? done(c, task.id) : failed(c, task.id, r.error)
  })

  write('/tasks/:id/submit', SUBMIT_FORM_MAX_BYTES, async (c, form) => {
    const { task, res } = taskOr404(c)
    if (!task) return res
    const spec = task.deliverable?.spec
    if (!spec) return notFound(c)
    const r = await deps.delivery.report(task.id, sheetRequestFromForm(form, spec), {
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
        if (p.field === 'summary') problems.summary.push(issueReason(p.message))
        // 页面带上的编号不是使用者填的，由总说明请人刷新。
        else if (p.field?.startsWith('fields')) problems.other.push(issueReason(p.message))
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

  write('/tasks/:id/reply', SUBMIT_FORM_MAX_BYTES, async (c, form) => {
    const { task, res } = taskOr404(c)
    if (!task) return res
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
    const r = deps.tasks.replyTask(task.id, { block_seq, text }, { actor: WEB_ACTOR, via: 'web' })
    return r.ok
      ? done(c, task.id)
      : failed(c, task.id, r.error, {
          reply: {
            block: formValue(form, '_block') ?? '',
            text: keepable(formValue(form, '_text') ?? ''),
          },
        })
  })

  const { approvals, notes } = deps
  if (approvals)
    write('/tasks/:id/approval', SUBMIT_FORM_MAX_BYTES, async (c, form) => {
      const { task, res } = taskOr404(c)
      if (!task) return res
      const note = formValue(form, '_note') ?? ''
      const r = await approvals.decide(task.id, {
        approval_id: formValue(form, '_approval') ?? '',
        // 没点哪个按钮、带了别的值，都由服务拒绝，不当作同意。
        decision: (formValue(form, '_decision') ?? '') as 'agreed' | 'declined',
        ...(note.trim() ? { note } : {}),
      })
      return r.ok
        ? done(c, task.id)
        : failed(c, task.id, r.error, {
            talk: {
              approval_note: { approval_id: formValue(form, '_approval') ?? '', text: note },
            },
          })
    })
  if (notes)
    write('/tasks/:id/notes', SUBMIT_FORM_MAX_BYTES, async (c, form) => {
      const { task, res } = taskOr404(c)
      if (!task) return res
      const r = await notes.add(task.id, {
        text: formValue(form, '_text') ?? '',
        key: formValue(form, '_key') ?? '',
      })
      return r.ok
        ? done(c, task.id)
        : failed(c, task.id, r.error, {
            talk: { draft: { text: formValue(form, '_text') ?? '', error: r.error.message } },
          })
    })

  write('/tasks/:id/accept', SUBMIT_FORM_MAX_BYTES, async (c, form) => {
    const { task, res } = taskOr404(c)
    if (!task) return res
    const back = await backTo(form, task)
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
      // 任务页和看板详情都把要你看的原因写在这张表单旁边。
      { caller: USER_CALLER, on_page: true },
    )
    if (r.ok) return back.leave(c)
    if (r.error.code === 'evidence_not_passed') {
      const fresh = ledger.getTask(task.id)
      if (!fresh) return notFound(c)
      const details = r.error.details as { outcome?: keyof typeof EVIDENCE_ACK_TEXT } | undefined
      const now = details?.outcome ? EVIDENCE_ACK_TEXT[details.outcome] : '还没查'
      const message =
        formValue(form, '_evidence_ack') === 'yes'
          ? `自动检查结果变了，现在是${now}。这次没有签收，请看清后重新勾选确认。`
          : `自动检查结果${now}，要签收请先勾选确认`
      return back.render(c, fresh, failureStatus(r.error), {
        error: { code: r.error.code, message, problems: [] },
        decision: { kind: 'accept', submission_id: submissionId, text: note, problem: null },
      })
    }
    return decisionFailed(c, task.id, r.error, 'accept', submissionId, note, back.render)
  })

  // 再查一次（D22）：与接口同一个取证服务；查完（最多十来秒）回到任务页看结果。
  write('/tasks/:id/evidence', SUBMIT_FORM_MAX_BYTES, async (c, form) => {
    const { task, res } = taskOr404(c)
    if (!task) return res
    if (!deps.evidence) return notFound(c)
    const back = await backTo(form, task)
    const r = await deps.evidence.recheck(task.id, USER_CALLER)
    return r.ok ? back.stay(c) : failed(c, task.id, r.error, {}, back.render)
  })

  write('/tasks/:id/return', SUBMIT_FORM_MAX_BYTES, async (c, form) => {
    const { task, res } = taskOr404(c)
    if (!task) return res
    const back = await backTo(form, task)
    const submissionId = formValue(form, '_submission') ?? ''
    const reason = formValue(form, '_note') ?? ''
    const r = await deps.delivery.returnTask(
      task.id,
      { submission_id: submissionId, reason },
      { caller: USER_CALLER },
    )
    if (r.ok) return back.leave(c)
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
      ? back.render(c, fresh, failureStatus(r.error), {
          error: { code: r.error.code, message, problems: [] },
          decision: { kind: 'return', submission_id: submissionId, text: reason, problem: null },
        })
      : decisionFailed(c, task.id, r.error, 'return', submissionId, reason, back.render)
  })

  write('/tasks/:id/cancel', SUBMIT_FORM_MAX_BYTES, async (c) => {
    const { task, res } = taskOr404(c)
    if (!task) return res
    const r = deps.tasks.cancelTask(task.id, { actor: WEB_ACTOR, caller: USER_CALLER })
    return r.ok ? done(c, task.id) : failed(c, task.id, r.error)
  })

  // 重试（角色报了失败之后）：调任务服务的同一个重试，失败回到待领；不要求停手确认（D11）。
  write('/tasks/:id/retry', SUBMIT_FORM_MAX_BYTES, async (c) => {
    const { task, res } = taskOr404(c)
    if (!task) return res
    const r = await deps.tasks.retryTask(task.id, {
      actor: WEB_ACTOR,
      caller: USER_CALLER,
    })
    return r.ok ? done(c, task.id) : failed(c, task.id, r.error)
  })

  /**
   * 换手（D11）：接管、转给某个角色、放回待领。页面看到的最近领取编号、等验收时看到的结果单编号作隐藏字段
   * 原样回传，是否需要停手确认、编号是否陈旧都由交付服务按最新状态裁决，页面不另做判断。
   * 被拒时按最新状态重渲染：隐藏字段换成新的编号，勾选框不回填；还是当时那一次领取时，留言与所选角色保留，换过就把留言放到页首给复制。
   */
  write('/tasks/:id/handoff', SUBMIT_FORM_MAX_BYTES, async (c, form) => {
    const { task, res } = taskOr404(c)
    if (!task) return res
    const unknown = [...form.keys()].filter((k) => !HANDOFF_FORM_FIELDS.has(k))
    const mode = formValue(form, 'mode') ?? ''
    const to = formValue(form, 'to') ?? ''
    const note = formValue(form, 'note') ?? ''
    const seenClaim = formValue(form, 'seen_claim_id')
    const seenSubmission = formValue(form, 'seen_submission_id')
    // 没带领取编号的不知道当时看到的是哪一次，不套到现在这一次上。
    const seen = seenClaim === undefined ? '' : seenAt(seenClaim, seenSubmission ?? null)
    const draft = { seen, note, to }
    if (unknown.length > 0 || seenClaim === undefined) {
      return renderTask(c, task, 400, {
        error: {
          code: 'invalid_arguments',
          message: '提交的内容格式不对，没有换手。请刷新页面后再试。',
          problems: [],
        },
        handoff: draft,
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
        handoff: draft,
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
    if (r.ok) return done(c, task.id, r.data.voided_submission_id)
    const invalid = r.error.code === 'invalid_arguments'
    return renderTask(c, task, invalid ? 422 : failureStatus(r.error), {
      error: invalid
        ? {
            code: r.error.code,
            message: `没有换手：请选一个操作（接管、转给或放回待领），转给时选一个角色，留言不超过 ${HANDOFF_NOTE_MAX} 字。`,
            problems: [],
          }
        : pageError(r.error),
      handoff: draft,
    })
  })

  return (task) => taskDetail(task)
}
