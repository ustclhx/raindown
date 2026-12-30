import { randomBytes } from 'node:crypto'
import {
  type BriefKnowledgeInput,
  type BriefListItem,
  briefHistoryPage,
  briefListItem,
  briefPlaybook,
  type Caller,
  type CancelTaskData,
  canUnboundSeeTask,
  chatsWaitingText,
  checkAssignee,
  chosenOptionText,
  EXPERIENCE_MAX_ITEMS,
  type ExitReader,
  type ExperiencePack,
  exitSubmission,
  exitTaskView,
  fail,
  fixedRoleOnly,
  formatZodIssues,
  historyCursorFromQuery,
  type InboxVia,
  isKnownEventType,
  isTerminalStatus,
  isWaitingHumanStage,
  jsonBytes,
  knowledgeEntryIds,
  type LedgerEvent,
  type ListTasksData,
  layoutTaskBrief,
  listTasksQuery,
  loadWorkspaces,
  mustRead,
  ok,
  type PlatformSignOffStatus,
  PROTOCOL_ERRORS,
  type Principal,
  packExperience,
  parseRoleActor,
  pinnedRefs,
  planWake,
  type ReplyTaskData,
  type ReplyTaskRequest,
  type Result,
  type RetryTaskData,
  ROLE_TASK_SECTIONS,
  type RolePastFacts,
  type RoleTaskListData,
  type RoleTaskShowData,
  readablePageIds,
  readPrincipalSync,
  redactSecrets,
  replyTaskRequest,
  retryTaskRequest,
  roleActor,
  roleContractOf,
  roleListTasksRequest,
  rolePast,
  roleShowTaskQuery,
  rulesOf,
  type ShowTaskData,
  type ShowTaskQuery,
  selectExperience,
  shownLine,
  showTaskQuery,
  type TaskBrief,
  type TaskEventOut,
  type TaskKnowledge,
  type TaskShowResponse,
  type TaskView,
  taskAssignee,
  toEventsOut,
  USER_ACTOR,
  visibilityOfTask,
  type Workspace,
  workspaceRefsSync,
} from '@raindown/core'
import { awaitPickupFallback, awaitPickupOf } from '../delivery/await-pickup.ts'
import type { DeliveryHooks } from '../delivery/hooks.ts'
import { dropReviews } from '../delivery/norm-review.ts'
import { runPageOnly } from '../delivery/run-page.ts'
import {
  actorPolicy,
  assigneeFailure,
  deliveryDetail,
  permitRoleOf,
  permitTaskFrom,
  type RejectionLog,
} from '../delivery/service.ts'
import { flowBasisOf } from '../flows/basis.ts'
import type { FlowRuntime } from '../flows/service.ts'
import { redactDeep } from '../secrets/redactor.ts'
import type { CatalogueReader } from './catalogue-brief.ts'
import { shownOf } from './norm-reviews.ts'
import { observationBriefInput, type SampleAccess } from './observation-brief.ts'
import { knowledgeIn } from './page-reads.ts'
import type { LedgerStore, TaskListFilter } from './store.ts'
import { isTerminal } from './task-rules.ts'
import {
  autoAcceptedMark,
  readTaskStage,
  reviewersMark,
  stageEvidence,
  stageFromEvents,
} from './task-stage.ts'
import { hiddenFromUnbound, unboundEvent, withoutHiddenParent } from './unbound.ts'

/**
 * 任务服务（tasks.md 2.3；task-ledger spec "建任务的合同""幂等创建"）。
 * HTTP 路由与以后的反应器都经由它操作任务，不直接拼事件。
 */

/** workspace 是否存在。中枢里用 `workspaceCheckFromHome`，测试可注入任意函数。 */
export type WorkspaceCheck = (ref: string) => boolean | Promise<boolean>

/** 基于 raindown-home 的 `config/workspaces/` 检查（每次调用都重新读取，配置改动无需重启）。 */
export function workspaceCheckFromHome(home: string): WorkspaceCheck {
  return async (ref) => {
    const loaded = await loadWorkspaces(home)
    return loaded.ok && loaded.data.workspaces.some((w) => w.ref === ref)
  }
}

/** 同步现读角色文件；没有或不合法为 null（每次调用都重新读取）。 */
export const principalNowFrom =
  (home: string) =>
  (id: string): Principal | null => {
    const read = readPrincipalSync(home, id, workspaceRefsSync(home))
    return read.state === 'ok' ? read.principal : null
  }

/** 项目信息：登记仓库。 */
export type WorkspaceInfo = Pick<Workspace, 'ref' | 'repos'>

/** 按 ref 查 workspace：未定义时为 null。 */
export type WorkspaceLookup = (ref: string) => Promise<WorkspaceInfo | null>

/** 基于 raindown-home 的 `config/workspaces/`（每次调用都重新读取）。 */
export function workspaceLookupFromHome(home: string): WorkspaceLookup {
  return async (ref) => {
    const loaded = await loadWorkspaces(home)
    return loaded.ok ? (loaded.data.workspaces.find((w) => w.ref === ref) ?? null) : null
  }
}

/**
 * 任务 id：`t-<UTC yyyymmdd>-<UTC hhmmss>-<6 位十六进制随机数>`，例如 `t-20261024-083015-3fa9c2`。
 * - 满足 `LEDGER_ID_RE`（字母数字开头，只含 `-`）；
 * - 按字典序大致等于创建时间顺序，人读起来也能看出创建时刻；
 * - 同一秒内靠 24 位随机数区分，碰撞时（极少）重新生成。
 */
export function generateTaskId(nowMs: number, random: () => string = defaultRandom): string {
  const s = new Date(nowMs).toISOString() // 2026-10-24T08:30:15.123Z
  return `t-${s.slice(0, 10).replaceAll('-', '')}-${s.slice(11, 19).replaceAll(':', '')}-${random()}`
}
const defaultRandom = () => randomBytes(3).toString('hex')

/** 回复 id：`r-<16 位十六进制>`。 */
export const generateReplyId = () => `r-${randomBytes(8).toString('hex')}`

/** 一张等本人签收的任务，平台那边此刻怎么样；没启用、不归平台签收管的为 null。 */
export type PlatformSignOffReader = (taskId: string) => PlatformSignOffStatus | null

export interface TaskServiceOptions {
  ledger: LedgerStore
  /** 数据目录：任务固定的页，角色读不读得到要看它们现在所属的项目。 */
  home: string
  /** 任务说明"观察"一节读采样与判查询权（数据区接好后由中枢传入；没有时观察一节不列采样）。 */
  samples?: SampleAccess
  /** 任务说明"知识目录"一节的条目；中枢里用 `catalogueReaderFromHome`，不提供时没有这一节。 */
  catalogue?: CatalogueReader
  /** 这几条知识里角色此刻看得到哪些：历史一节按它给结果单的 `knowledge`（add-knowledge-evolution D1），不提供时不带。 */
  readableEntries?: (principal: Principal, ids: readonly string[]) => Promise<Set<string>>
  /** 对话和工作流的接入点（add-task-sharing-rules D8），与交付服务同一份：重试时问能不能再指给原来那位，重读说明时加一段。 */
  hooks?: DeliveryHooks
  /** 工作流的任务按页读长文（add-flows D8）；没接上时读到这里直接报错。 */
  readDoc?: FlowRuntime['readDoc']
  /** 生成回复 id，默认 `generateReplyId`。 */
  newReplyId?: () => string
  /** 换手或到期后旧领取被拒的计数（与交付服务共用一份），只在本人读的详情里出现。 */
  rejections?: RejectionLog
  /** 等本人签收的任务，平台那边到哪一步了（add-platform-signoff D5）；只在本人读的详情里出现。 */
  signOffStatus?: PlatformSignOffReader
  /**
   * 读角色文件（`config/principals/<标识>.yaml`）：本人重试交付任务时按原合同指派算叫醒计划
   * （add-bot-access D8）。中枢注入现读文件的实现；不提供时重试不写计划。
   */
  principals?: (id: string) => Promise<Result<Principal>>
  /**
   * 同步现读角色文件，没有或不合法为 null：本人回答时算"等它来取"的时长（add-bot-connect D12）。
   * 回答在一段同步代码里核对并写入，所以不用上面那个。不提供时按旧规则当场恢复计时。
   */
  principalNow?: (id: string) => Principal | null
}

export interface CancelTaskOptions {
  actor: string
  /**
   * 只认真正的本人（add-role-claims D5）：路由用 `callerFrom` 推导，网页会话用 `USER_CALLER`。
   * 不传时按非本人处理（失败即拒绝）。
   */
  caller?: Caller
  reason?: string
}

export interface RetryTaskOptions {
  actor: string
  /** 同 `CancelTaskOptions.caller`：重试只认真正的本人。 */
  caller?: Caller
  reason?: string
}

export interface ReplyTaskOptions {
  actor: string
  via?: InboxVia
}

export interface GetTaskOptions {
  /**
   * 谁在读（add-observations-and-triage D12）：只有使用者本人读到结果单的提交键与摘要（add-role-claims D6）；
   * 带外部标记的文字按它过出口。只由路由按 `callerFrom` 的结果填入；缺省按非本人。
   */
  reader?: ExitReader
}

export interface TaskService {
  /**
   * 任务列表（本人与非角色身份）。缺省不含试单，带 `trial` 只列试单；`mine` 只给角色。
   * 不是本人的，只给经手人看的在分页之前排除（add-task-sharing-rules D4）。
   */
  listTasks(filter?: unknown, opts?: GetTaskOptions): Result<ListTasksData>
  /**
   * 角色的任务列表（D6、D8）：只列看得到的交付任务，筛选全在排序、计数、截页之前，返回精简列表项。
   * `waiting` 答有几轮对话领得到（`ChatService.waiting`），请求里写明收得懂才问。
   */
  roleListTasks(
    principal: Principal,
    filter: unknown,
    waiting: () => number,
  ): Result<RoleTaskListData>
  /**
   * 角色读一张**已判为可见**的任务（D6、D8）：不带 section 是任务说明，`history` 是净化后的历史分页，
   * `contract` 是目标、上下文与约定副本。调用方先按编号判可见，看不到与不存在走同一个出口。
   */
  /** 调用方已判定这张任务看得到（D6）；这里先校验查询参数，再读一次完整任务。 */
  /** `onExtra`：说明里真的加了只给某次领取看的一段时调用，路由返回前据此再核一次。 */
  roleShowTask(
    principal: Principal,
    id: string,
    query: unknown,
    onExtra?: (claimId: string) => void,
  ): Promise<Result<RoleTaskShowData>>
  getTask(id: string): Result<ShowTaskData>
  getTask(id: string, query: ShowTaskQuery, opts?: GetTaskOptions): Result<TaskShowResponse>
  cancelTask(id: string, opts: CancelTaskOptions): Result<CancelTaskData>
  retryTask(id: string, opts: RetryTaskOptions): Promise<Result<RetryTaskData>>
  /** `body` 仍按协议校验；类型写明是为了让漏带 `block_seq` 的调用编译不过。 */
  replyTask(id: string, body: ReplyTaskRequest, opts: ReplyTaskOptions): Result<ReplyTaskData>
}

/** 取消与重试按 `Caller` 判定；没传时按非本人（D5）。 */
const deliveryCaller = (opts: { actor: string; caller?: Caller }): Caller =>
  opts.caller ?? { kind: 'other', actor: opts.actor }

/** 角色作为出口读者（D12）：调用方已判定这张任务对它可见，所以对这个对象有读权。 */
const roleReader = (principal: Principal): ExitReader => ({
  kind: 'role',
  id: principal.id,
  reads_external: principal.reads_external,
  can_read_object: true,
})

/**
 * 角色看到的这张任务的事件（D6、D8）：只取这一张任务的事件，去掉提交键与摘要、遮蔽疑似密钥，
 * 带外部标记的文字过出口（add-observations-and-triage D12），再交给净化。调用方已判定这张任务对角色可见。
 * 工作流的任务换人后，前一个角色写的不给（add-task-sharing-rules D4）；`facts` 在去掉之前算好，跟着传给说明和历史。
 * `entries` 是角色此刻看得到的知识条目，只有历史一节传：结果单的 `knowledge` 按它给（add-knowledge-evolution D1）。
 */
function roleEventsOf(
  principal: Principal,
  events: readonly LedgerEvent[],
  entries?: ReadonlySet<string>,
): { events: TaskEventOut[]; facts: RolePastFacts } {
  const past = rolePast(events, principal.id)
  return {
    events: toEventsOut(
      past.events.map(
        (event) => ({ ...event, payload: redactDeep(event.payload, redactSecrets) }) as LedgerEvent,
      ),
      roleReader(principal),
      entries,
    ),
    facts: past.facts,
  }
}

/**
 * 角色读到的任务说明（D8）：按最新快照现算阶段与历史；记到任务上的观察进"观察"一节（D14）。
 * 规范与技能取建单事件里固定的那份（add-reviewed-knowledge D9、D10），经验按角色标识与此刻可见的任务现算（D11），
 * 知识目录按角色此刻看得到的条目现算（add-knowledge-finding D4）。
 * 读任务详情与领取成功后共用；调用方已判定这张任务对角色可见。
 */
export async function roleBriefOf(
  ledger: Pick<
    LedgerStore,
    | 'taskEvents'
    | 'pendingSubmission'
    | 'submissionSettlement'
    | 'taskObservation'
    | 'taskObservations'
    | 'taskObservationCount'
    | 'roleExperienceRows'
  >,
  principal: Principal,
  task: TaskView,
  read: {
    /** 数据目录：固定的页读不读得到要看它们现在所属的项目。 */
    home: string
    samples?: SampleAccess | undefined
    catalogue?: CatalogueReader | undefined
    briefExtra?: DeliveryHooks['briefExtra'] | undefined
    /** 真的加了一段时告诉调用方是给哪次领取的：之后又等待过的，返回前核它还是不是这一次。 */
    onExtra?: ((claimId: string) => void) | undefined
  },
): Promise<Result<TaskBrief>> {
  const all = ledger.taskEvents(task.id)
  const { events, facts } = roleEventsOf(principal, all)
  const stage = isTerminalStatus(task.status)
    ? null
    : stageFromEvents(task, all, stageEvidence(ledger, task))
  const observation = await observationBriefInput(ledger, task.id, principal, read.samples)
  const catalogue = hasBriefKnowledge(task) ? await read.catalogue?.(principal, task.workspace) : []
  // 另加的一段只给手上领着它的人。
  const { claim } = task
  const { briefExtra } = read
  const mine = claim?.claimant === roleActor(principal.id)
  const knowledge = hasBriefKnowledge(task) ? knowledgeIn(all) : undefined
  const readable = readablePageIds(read.home, pinnedRefs(knowledge), principal.workspaces)
  const pages = mustRead(knowledge)
  const shown = pages.filter((p) => readable.has(p.id))
  // 没在做它的只看读得到的几页，不告诉它还有读不到的。
  const lost = mine && shown.length < pages.length
  const book = shown.length === 0 && !lost ? {} : { playbook: briefPlaybook(shown, lost) }
  const briefed = { ...task, stage, ...reviewersMark(ledger, task) }
  return layoutTaskBrief(briefed, events, principal, {
    facts,
    external: ledger.taskObservation(task.id)?.external != null,
    ...(observation === undefined ? {} : { observation }),
    extra: (room: number) => {
      // 做法一节并进去时去掉一对花括号、加一个逗号，所以少 1 个字节。
      const left = 'playbook' in book ? room - (jsonBytes(book) - 1) : room
      const more = mine && briefExtra !== undefined ? briefExtra(task, claim, left) : null
      if (more !== null) read.onExtra?.(claim?.claim_id as string)
      return more === null && !('playbook' in book) ? null : { ...book, ...more }
    },
    knowledge: {
      ...briefKnowledgeOf(ledger, principal, task, knowledge, readable),
      catalogue: catalogue ?? [],
    },
  })
}

/** 试单的说明没有规范、技能、经验、知识目录。 */
const hasBriefKnowledge = (task: TaskView): boolean => task.contract.trial === undefined

/** 任务说明三节的输入：建单时固定的规范与技能，加上这个角色在这个项目的经验。 */
function briefKnowledgeOf(
  ledger: Pick<LedgerStore, 'roleExperienceRows'>,
  principal: Principal,
  task: TaskView,
  knowledge: TaskKnowledge | undefined,
  readable: ReadonlySet<string>,
): BriefKnowledgeInput {
  if (!hasBriefKnowledge(task)) return {}
  return {
    ...(knowledge === undefined
      ? {}
      : {
          norms: { pins: knowledge.norms, omitted: knowledge.norms_omitted },
          skills: knowledge.skills.filter((s) => readable.has(s.id)),
        }),
    experience: roleExperienceOf(ledger, principal, task.workspace),
  }
}

/**
 * 这个角色此刻在这个项目会带进任务说明的经验（add-reviewed-knowledge D11）。任务说明与网页角色页共用这一个函数，
 * 两处的条目一定相同。
 */
export function roleExperienceOf(
  ledger: Pick<LedgerStore, 'roleExperienceRows'>,
  principal: Pick<Principal, 'id' | 'workspaces'>,
  workspace: string,
): ExperiencePack {
  const rows = ledger
    .roleExperienceRows(principal.id, workspace, EXPERIENCE_MAX_ITEMS)
    .map((r) => ({ ...r, visible: principal.workspaces.includes(r.workspace) }))
  return packExperience(selectExperience(rows, { role: principal.id, workspace }))
}

/** zod issues → 逐字段错误（field、code=missing_field|invalid_field、message）。 */
export function fieldIssues(issues: Parameters<typeof formatZodIssues>[0], data: unknown) {
  return formatZodIssues(issues, data, { file: '', schema: null }).map(
    ({ file: _file, ...rest }) => rest,
  )
}

const invalidArguments = (
  what: string,
  issues: Parameters<typeof formatZodIssues>[0],
  data: unknown,
) => {
  const fields = fieldIssues(issues, data)
  return fail(
    'usage',
    'invalid_arguments',
    `${what}不合法：${fields.map((f) => f.message).join('；')}`,
    fields,
  )
}

export function createTaskService(o: TaskServiceOptions): TaskService {
  const { ledger } = o
  const newReplyId = o.newReplyId ?? generateReplyId

  const notFound = (id: string) => fail('failure', 'not_found', `没有任务 ${id}`)

  function getTask(id: string): Result<ShowTaskData>
  function getTask(
    id: string,
    query: ShowTaskQuery,
    opts?: GetTaskOptions,
  ): Result<TaskShowResponse>
  function getTask(
    id: string,
    query: ShowTaskQuery = {},
    opts: GetTaskOptions = {},
  ): Result<TaskShowResponse> {
    const parsed = showTaskQuery.safeParse(query)
    if (!parsed.success) return invalidArguments('查询参数', parsed.error.issues, query)
    const { section, offset, limit, until_seq, seq, part } = parsed.data
    // history、contract 两段与历史游标只给角色（D8），角色的详情由路由另走 roleTask。
    if (
      (section !== undefined && (ROLE_TASK_SECTIONS as readonly string[]).includes(section)) ||
      until_seq !== undefined ||
      seq !== undefined ||
      part !== undefined
    ) {
      return fail(
        'usage',
        'invalid_arguments',
        'section=history、section=contract 与 until_seq、seq、part 只给角色读任务时用；请改用 section=events 等分段',
      )
    }
    const found = ledger.getTask(id)
    if (!found) return notFound(id)
    const reader: ExitReader = opts.reader ?? { kind: 'other' }
    const keys = reader.kind === 'user'
    // 不是本人的：只给经手人看的任务，各分段都按不存在处理（add-task-sharing-rules D4）。
    if (!keys && !canUnboundSeeTask(visibilityOfTask(found))) return notFound(id)
    const rawTask = keys ? found : withoutHiddenParent(ledger, found)
    // 出口（D12）：任务带外部内容时，无资格读者看到的卡住说明与结果单都换成固定提示。
    const external = ledger.taskObservation(id)?.external ?? null
    const shown = shownOf(found)
    const task = shown(exitTaskView(reader, rawTask, external))
    if (section === 'summary') return ok({ task, section })
    const all = ledger.taskEvents(id)
    // 先过出口再截页：只给本人的事件（收件箱条目……）对别的身份不出现，总数与分页也不算它们。
    const events = shown(
      toEventsOut(
        all.flatMap((event) =>
          isKnownEventType(event.type) ? ((keys ? event : unboundEvent(ledger, event)) ?? []) : [],
        ),
        reader,
      ),
    )
    if (section === undefined) {
      const delivery = deliveryDetail(ledger, task, {
        forUser: keys,
        ...(o.rejections ? { rejections: o.rejections } : {}),
      })
      const signOffStatus =
        keys && delivery.handoff?.pending_submission_id ? o.signOffStatus?.(id) : null
      return ok({
        // 只读一次事件：阶段与详情共用同一份事件。
        task: {
          ...task,
          stage: stageFromEvents(task, all, stageEvidence(ledger, task)),
          ...reviewersMark(ledger, task),
          ...autoAcceptedMark(ledger, task),
        },
        events,
        replies: ledger.taskReplies(id),
        // 换手依据与旧领取被拒的计数只给本人（D11），与提交键同一个判定。
        delivery: {
          ...delivery,
          ...(signOffStatus ? { platform_sign_off: signOffStatus } : {}),
          submissions: delivery.submissions.map((s) => exitSubmission(reader, s, external)),
        },
      })
    }
    const pagination = (total: number) => {
      const has_more = offset + limit < total
      return {
        task,
        offset,
        limit,
        total,
        has_more,
        ...(has_more ? { next_offset: offset + limit } : {}),
      }
    }
    switch (section) {
      case 'events':
        return ok({
          ...pagination(events.length),
          section,
          events: events
            .slice(offset, offset + limit)
            .map(
              (event) =>
                ({ ...event, payload: redactDeep(event.payload, redactSecrets) }) as TaskEventOut,
            ),
        })
      case 'replies': {
        const replies = ledger.taskReplies(id)
        return ok({
          ...pagination(replies.length),
          section,
          replies: replies.slice(offset, offset + limit),
        })
      }
      default:
        // history、contract 已在开头拒绝；其余不认识的分段也是用法错误。
        return fail('usage', 'invalid_arguments', `不认识的 section：${section}`)
    }
  }

  /**
   * 重试（D7）：只限本人，且只能重试失败的任务，写 task.requeued{manual} 回到待领；按原指派读取角色以计算计划。
   */
  async function retryTask(id: string, opts: RetryTaskOptions): Promise<Result<RetryTaskData>> {
    const who = actorPolicy(deliveryCaller(opts), '重试任务')
    if (!who.ok) return who
    const task = ledger.getTask(id)
    if (!task) return notFound(id)
    const input = retryTaskRequest.safeParse({ reason: opts.reason })
    if (!input.success) {
      return fail(
        'usage',
        'invalid_arguments',
        '重试理由 reason 必须为非空且不超过 8192 字符的文字',
        { field: 'reason' },
      )
    }
    const reason = input.data.reason
    const notFailed = (t: TaskView) =>
      fail(
        'failure',
        'invalid_transition',
        `任务状态 ${t.status}${t.blocked ? `(${t.blocked.reason})` : ''} 不允许重试；只有失败的任务可以重试`,
        { from: t.status, type: 'task.requeued' },
      )
    const elsewhere = runPageOnly(task)
    if (elsewhere) return elsewhere
    const fixed = fixedRoleOnly(task)
    if (fixed !== null)
      return fail('failure', 'invalid_transition', fixed, {
        from: task.status,
        type: 'task.requeued',
      })
    if (task.status !== 'failed') return notFailed(task)
    // 叫醒计划（add-bot-access D8"先读后写"）：读文件前记下这次失败的事件序号，本人重试时异步读原合同
    // 指派的角色文件，读完在同一个写事务里重取任务、核对仍是同一次失败再写入。读文件期间被别人重试、
    // 领走又失败（状态又回到失败）时序号已变，按过期拒绝，不替使用者重试新一轮的失败。
    const caller = deliveryCaller(opts)
    const assignee = taskAssignee(task)
    const failureSeq = () =>
      ledger.taskEvents(task.id).findLast((e) => e.type === 'task.failed')?.seq
    const seenFailure = failureSeq()
    const early =
      caller.kind === 'user' && assignee !== null && o.principals
        ? await o.principals(assignee)
        : null
    return ledger.withTaskSnapshot<RetryTaskData>(task.id, (snap, tx) => {
      const current = snap.task
      if (!current) return notFound(task.id)
      if (current.status !== 'failed') return notFailed(current)
      // 读完到这里文件还可能变：写之前再同步读一次（add-task-sharing-rules D8）。
      const role = !early?.ok ? null : o.principalNow ? o.principalNow(early.data.id) : early.data
      if (failureSeq() !== seenFailure) {
        return fail(
          'failure',
          'invalid_transition',
          '这张任务读取期间已进入新一轮并再次失败，请刷新后查看最新的失败原因再决定是否重试',
          { from: current.status, type: 'task.requeued' },
        )
      }
      // 审查任务只审一份结果单（add-observations-and-triage D15）：原任务已经有了更新的结果单，
      // 失败的旧审查不能再试——新的那份由提交后的判定另开审查。
      const review = ledger.reviewOf(task.id)
      if (
        review !== null &&
        ledger.taskSubmissions(review.task).at(-1)?.submission_id !== review.submission_id
      ) {
        return fail(
          'failure',
          'invalid_transition',
          `这张审查任务审的是任务 ${review.task} 的旧结果单，那张任务已经交了新的一份，旧审查不能再试`,
          { from: current.status, type: 'task.requeued' },
        )
      }
      // 自动化开的任务（add-observations-and-triage D10）：同一分组已有没结束的任务时不重试，
      // 在写事务里核对，与中枢开单同一把锁，避免同一个故障同时有两张进行中的任务。
      const group = ledger.taskObservation(task.id)?.automation_group ?? null
      const busy = group === null ? null : ledger.openAutomationTask(group)
      if (busy !== null) {
        return fail(
          'failure',
          'group_busy',
          `这个故障已经有一张进行中的任务 ${busy}，这张不再重试`,
          {
            task: busy,
          },
        )
      }
      // 重试的原指派也按领取规则检查（add-observations-and-triage D11）：原指派的角色领不了这张任务时
      // 当场拒绝，说明怎么改派。角色已不在或不能进项目时照旧重试（不改指派，任务页提示改派）。
      if (role !== null) {
        const target = permitTaskFrom(ledger, o.home, current)
        const code = checkAssignee(permitRoleOf(role), target)
        if (code !== null && code !== 'role_not_authorized') {
          return assigneeFailure(code, permitRoleOf(role), target)
        }
        const refusal = o.hooks?.refuse(current, role, 'assign', undefined) ?? null
        if (refusal !== null) {
          return fail(PROTOCOL_ERRORS[refusal.code].kind, refusal.code, refusal.message)
        }
      }
      const wakePlan = planWake(
        { type: 'task.requeued' },
        caller.kind,
        {
          assignee,
          trial_part: task.contract.trial?.part ?? null,
        },
        role,
      )
      tx.append(
        [
          {
            task_id: task.id,
            workspace: task.workspace,
            type: 'task.requeued',
            payload: {
              reason: 'manual',
              requested_by: USER_ACTOR,
              ...(reason === undefined ? {} : { retry_reason: reason, note: reason }),
              ...(wakePlan ? { wake_plan: wakePlan } : {}),
            },
          },
        ],
        { actor: opts.actor },
      )
      const after = ledger.getTask(task.id)
      return after ? ok({ task: after }) : notFound(task.id)
    })
  }

  return {
    listTasks(filter = {}, opts = {}) {
      const parsed = listTasksQuery.safeParse(filter)
      if (!parsed.success) return invalidArguments('查询参数', parsed.error.issues, filter)
      const { stage, limit, offset = 0, trial, mine, ...query } = parsed.data
      if (mine !== undefined) {
        return fail('usage', 'invalid_arguments', 'mine 只给角色用；本人请按 status 或 stage 筛选')
      }
      // 缺省不含试单，带 trial 只列试单（D6），与其余筛选一样在排序、分页之前。
      const own = opts.reader?.kind === 'user'
      if (!own && query.parent !== undefined && hiddenFromUnbound(ledger, query.parent)) {
        return ok({ tasks: [] })
      }
      const filters: TaskListFilter = {
        ...query,
        trial: trial === true ? 'only' : 'exclude',
        ...(own ? {} : { unbound: true }),
      }
      const shown = <T extends TaskView>(tasks: T[]) =>
        own ? tasks : tasks.map((task) => withoutHiddenParent(ledger, task))
      // 未结束的候选：每个任务只读一次事件派生阶段；终态任务没有阶段，不读事件。
      const open = ledger.listTasks({ ...filters, open_only: true, limit: -1 }).map((task) => ({
        ...task,
        stage: readTaskStage(ledger, task),
        ...reviewersMark(ledger, task),
      }))
      if (stage !== undefined) {
        // 按阶段过滤：offset 作用于过滤后的结果，不能交给 SQL。
        const tasks = open
          .filter((task) =>
            stage === 'waiting-human' ? isWaitingHumanStage(task.stage) : task.stage === stage,
          )
          .slice(offset, offset + limit)
        return ok({ tasks: shown(tasks) })
      }
      // 默认顺序：全部等人的任务（按创建倒序）在前，其余按 SQL 原顺序接在后面，再整体分页；
      // 等人的任务不会因为有更多较新的任务而被挤出第一页，翻页保持确定。
      const waiting = open.filter((task) => isWaitingHumanStage(task.stage))
      const head = waiting.slice(offset, offset + limit)
      const need = limit - head.length
      const stages = new Map(open.map((task) => [task.id, task.stage]))
      const rest =
        need <= 0
          ? []
          : ledger
              .listTasks({
                ...filters,
                exclude_ids: waiting.map((task) => task.id),
                limit: need,
                offset: Math.max(0, offset - waiting.length),
              })
              .map((task) => ({
                ...task,
                stage: stages.has(task.id)
                  ? (stages.get(task.id) ?? null)
                  : readTaskStage(ledger, task),
                ...autoAcceptedMark(ledger, task),
                ...reviewersMark(ledger, task),
              }))
      return ok({ tasks: shown([...head, ...rest]) })
    },

    roleListTasks(principal, filter, chatsWaiting) {
      const parsed = roleListTasksRequest.safeParse(filter)
      if (!parsed.success) return invalidArguments('查询参数', parsed.error.issues, filter)
      const { offset, limit, mine, workspace, status, chats } = parsed.data
      const where: TaskListFilter = {
        role: { id: principal.id, workspaces: principal.workspaces },
        ...(workspace === undefined ? {} : { workspace }),
        ...(status === undefined ? {} : { status }),
        ...(mine === true ? { mine: principal.id } : {}),
      }
      const total = ledger.countTasks(where)
      const items: BriefListItem[] = []
      for (const task of ledger.listTasks({ ...where, limit, offset })) {
        const item = briefListItem({ ...task, stage: readTaskStage(ledger, task) })
        // 某一项生成失败时整份列表失败（validation_failed），不悄悄跳过。
        if (!item.ok) return item
        items.push(item.data)
      }
      const has_more = offset + items.length < total
      const waiting = chats === true ? chatsWaiting() : 0
      return ok({
        tasks: items,
        total,
        offset,
        limit,
        has_more,
        ...(has_more ? { next_offset: offset + items.length } : {}),
        ...(waiting === 0 ? {} : { chats: chatsWaitingText(waiting) }),
      })
    },

    async roleShowTask(principal, id, query, onExtra) {
      const raw = (query ?? {}) as Record<string, unknown>
      const parsed = roleShowTaskQuery.safeParse(raw)
      if (!parsed.success) return invalidArguments('查询参数', parsed.error.issues, raw)
      const { section, doc, claim_id, part } = parsed.data
      if (doc !== undefined && claim_id !== undefined) {
        if (flowBasisOf(ledger.getTask(id)) === null)
          return fail('usage', 'invalid_arguments', 'doc 只用于运行里的任务，请不带它重新读')
        if (o.readDoc === undefined) throw new Error('任务服务没有接上工作流的 readDoc')
        const page = o.readDoc(principal, id, claim_id, doc, part ?? 1)
        if (page.ok) onExtra?.(claim_id)
        return page
      }
      if (section !== undefined && !(ROLE_TASK_SECTIONS as readonly string[]).includes(section)) {
        return fail(
          'usage',
          'invalid_arguments',
          '角色只能读 section=history（全部记录）或 section=contract（目标、上下文与约定），不带 section 是任务说明',
        )
      }
      if ('offset' in raw || 'limit' in raw) {
        return fail(
          'usage',
          'invalid_arguments',
          '角色读历史用 until_seq、seq、part 翻页，不用 offset、limit',
        )
      }
      // 游标只属于 history：其他读法带了任何一项都报错，不悄悄忽略（D8）。
      if (section !== 'history' && ['until_seq', 'seq', 'part'].some((k) => k in raw)) {
        return fail(
          'usage',
          'invalid_arguments',
          'until_seq、seq、part 只用于 section=history 的翻页',
        )
      }
      const cursor = historyCursorFromQuery(parsed.data)
      if (!cursor.ok) return cursor
      // 判为看得到之后才读完整任务，只读一次；合同不读历史。
      const task = ledger.getTask(id)
      if (!task) return notFound(id)
      if (section === 'contract') {
        // 合同不读历史：只取建单那一条事件里固定的规范与技能。
        const created = ledger.latestTaskEvent(task.id, 'task.created')
        const knowledge = created?.type === 'task.created' ? created.payload.knowledge : undefined
        const external = ledger.taskObservation(task.id)?.external != null
        const readable = readablePageIds(o.home, pinnedRefs(knowledge), principal.workspaces)
        return ok(
          roleContractOf(task, knowledge, (id) => readable.has(id), {
            external,
            reads: principal.reads_external,
          }),
        )
      }
      if (section === 'history') {
        const events = ledger.taskEvents(task.id)
        const ids = events.flatMap((e) =>
          e.type === 'task.submitted' ? knowledgeEntryIds(e.payload.knowledge) : [],
        )
        const entries = await o.readableEntries?.(principal, ids)
        const past = roleEventsOf(principal, events, entries)
        return briefHistoryPage(past.events, cursor.data, {
          readsExternal: principal.reads_external,
          facts: past.facts,
        })
      }
      return roleBriefOf(ledger, principal, task, {
        ...o,
        briefExtra: o.hooks?.briefExtra,
        onExtra,
      })
    },

    getTask,
    retryTask,

    cancelTask(id, opts) {
      const task = ledger.getTask(id)
      // 不是本人的一律取消不了；看不到的那些和不存在的回同一句（add-task-sharing-rules D4）。
      const who = actorPolicy(deliveryCaller(opts), '取消任务')
      if (!task || (!who.ok && !canUnboundSeeTask(visibilityOfTask(task)))) return notFound(id)
      const reason = opts.reason === undefined ? {} : { reason: opts.reason }
      const base = { task_id: id, workspace: task.workspace }
      // D7：只认本人；任何未结束的状态都直接取消。
      // 待验收的结果单随之作废、有效领取结束（投影），卡住条目由收件箱按 task.cancelled 关闭。
      if (!who.ok) return who
      const elsewhere = runPageOnly(task)
      if (elsewhere) return elsewhere
      if (isTerminal(task)) {
        return fail(
          'failure',
          'invalid_transition',
          `任务状态为 ${task.status}（终态），不能取消`,
          {
            from: task.status,
            type: 'task.cancelled',
          },
        )
      }
      // 它没结束的规范复核一起收掉（add-playbook-pages P7）。
      const drops = dropReviews(ledger, task)
      const r = ledger.appendMany(
        [{ ...base, type: 'task.cancelled', payload: reason }, ...drops],
        { actor: opts.actor, actors: [opts.actor, ...drops.map(() => 'hub')] },
      )
      if (!r.ok) return r
      const after = ledger.getTask(id)
      return after ? ok({ task: after }) : notFound(id)
    },

    replyTask(id, body, opts) {
      // 防止 AI 自批：只接受 actor=user 的回复（与 task_reply 操作一致）。
      // 身份由鉴权中间件按 token 决定（add-m1-inbox D9），路由层的 userOnly 先拒绝；
      // 这里保留同样的检查作为服务层的第二道防线。
      if (opts.actor !== 'user') {
        return fail(
          'failure',
          'user_only',
          `只有用户本人可以回复卡住的任务，当前为 ${opts.actor}`,
          {
            actor: opts.actor,
          },
        )
      }
      const parsed = replyTaskRequest.safeParse(body)
      if (!parsed.success) return invalidArguments('回复', parsed.error.issues, body)
      const { text, block_seq } = parsed.data
      const task = ledger.getTask(id)
      if (!task) return notFound(id)
      if (task.status !== 'blocked') {
        return fail(
          'failure',
          'not_blocked',
          `任务状态为 ${task.status}，只有 blocked 的任务可以回复`,
          {
            status: task.status,
          },
        )
      }
      const reason = task.blocked?.reason
      // 写"同意"不算（add-conversation D11）：只认卡片上点的那一下。
      if (reason === 'approval') {
        return fail(
          'failure',
          'awaiting_approval',
          '它在等你点头：请到任务页的卡片上点同意或不同意，写在这里不算',
        )
      }
      // 先核对答的是不是现在这一问：题面、选项都可能一样，只认序号。领取到期不是提问，由账本照原样拒绝。
      const asked = ledger.latestTaskEvent(id, 'task.blocked')
      if (reason !== 'claim_expired' && asked?.type === 'task.blocked' && asked.seq !== block_seq) {
        const external = ledger.taskObservation(id)?.external != null
        const now = asked.payload.question?.text ?? asked.payload.message
        return fail(
          'failure',
          'stale_question',
          `它又问了新的问题，这次的回答没有发出去，请看过再答。${
            external ? '现在这一问请到任务页看' : `现在问的是：${shownLine(now, 200)}`
          }`,
          { block_seq: asked.seq },
        )
      }
      const replyId = newReplyId()
      const base = { task_id: id, workspace: task.workspace }
      // 外部问题的选项不是本人写的。只记选中第几项，避免把标签变成可信的本人回复。
      const choice = task.blocked?.question?.options.findIndex((o) => o.label === text) ?? -1
      const answer =
        choice >= 0 && ledger.taskObservation(id)?.external != null
          ? chosenOptionText(choice + 1)
          : text
      // 答完等它来取（add-bot-connect D12）：试单和本人自己领着的不算；角色文件读不出时照旧当场恢复计时。
      const holder =
        task.contract.trial === undefined ? parseRoleActor(task.claim?.claimant ?? '') : null
      const role = holder === null ? null : (o.principalNow?.(holder) ?? null)
      // 回答后要重新领的（工作流），读不出时长也要写下等它来领，用缺省时长；别的照旧当场恢复计时。
      const waits =
        role !== null
          ? awaitPickupOf(role, task)
          : holder !== null && !rulesOf(task).old_claim_continues
            ? awaitPickupFallback(holder, task)
            : null
      // D7：同一批写回复与解除卡住，任务直接回到进行中，领取不变，不重新排队。
      const written = ledger.appendMany(
        [
          {
            ...base,
            type: 'task.replied',
            payload: { reply_id: replyId, kind: 'text', via: opts.via ?? 'cli', text: answer },
          },
          {
            ...base,
            type: 'task.unblocked',
            payload: {
              reply_id: replyId,
              ...(waits === null ? {} : { await_pickup: waits }),
            },
          },
        ],
        { actor: opts.actor },
      )
      if (!written.ok) return written
      const after = ledger.getTask(id)
      const reply = ledger.getReply(replyId)
      return after && reply
        ? ok({ task: after, reply })
        : fail('failure', 'internal_error', '回复写入后不可见')
    },
  }
}
