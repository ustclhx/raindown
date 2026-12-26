import { randomBytes } from 'node:crypto'
import {
  type BriefKnowledgeInput,
  type BriefListItem,
  briefHistoryPage,
  briefListItem,
  type Caller,
  type CancelTaskData,
  type CreateTaskData,
  canCreateRole,
  checkAssignee,
  checkContractSecrets,
  createTaskRequest,
  decide,
  decideVerifySteps,
  EXPERIENCE_MAX_ITEMS,
  type ExitReader,
  type ExperiencePack,
  exitQualified,
  exitSubmission,
  exitTaskView,
  externalPlaceholder,
  fail,
  foldTaskAttempts,
  formatZodIssues,
  hiddenFromWorker,
  historyCursorFromQuery,
  type InboxVia,
  isKnownEventType,
  isTerminalStatus,
  isWaitingHumanStage,
  knowledgeEntryIds,
  type LedgerEvent,
  type ListTasksData,
  layoutTaskBrief,
  listTasksQuery,
  loadRoles,
  loadWorkspaces,
  type ManagedContract,
  missingWorkspaceText,
  normalizePrUrl,
  ok,
  type PlatformSignOffStatus,
  type PolicyConfig,
  type Principal,
  packExperience,
  planWake,
  policyVersion,
  RETRYABLE_BLOCKED_REASONS,
  type ReplyKind,
  type ReplyTaskData,
  type ReplyTaskRequest,
  type Result,
  type RetryTaskData,
  ROLE_TASK_SECTIONS,
  type Role,
  type RoleTaskListData,
  type RoleTaskShowData,
  redactSecrets,
  replyTaskRequest,
  retryTaskRequest,
  reviewTaskGoal,
  roleContractOf,
  roleListTasksQuery,
  type ShowTaskData,
  type ShowTaskQuery,
  selectExperience,
  shownLine,
  showTaskQuery,
  type TaskBrief,
  type TaskEventOut,
  type TaskShowResponse,
  type TaskView,
  taskAssignee,
  toEventOut,
  type UnsubscribeTaskData,
  USER_ACTOR,
  unsubscribeTaskRequest,
  unusableWorkspaceText,
  type VerifyStep,
  type VerifyVerdict,
  type Workspace,
} from '@raindown/core'
import {
  actorPolicy,
  assigneeFailure,
  deliveryDetail,
  idempotencyHit,
  permitRoleOf,
  permitTaskFrom,
  type RejectionLog,
} from '../delivery/service.ts'
import { auditRules } from '../policy/service.ts'
import { redactDeep } from '../secrets/redactor.ts'
import type { CatalogueReader } from './catalogue-brief.ts'
import { observationBriefInput, type SampleAccess } from './observation-brief.ts'
import type { LedgerStore, TaskListFilter } from './store.ts'
import {
  HUB_ACTOR,
  isReservedIdempotencyKey,
  isReviewTask,
  isTerminal,
  MAX_PARENT_CHAIN,
  parentChainTooLong,
  type RoleForKind,
} from './task-rules.ts'
import { autoAcceptedMark, readTaskStage, stageEvidence, stageFromEvents } from './task-stage.ts'

/**
 * 任务服务（tasks.md 2.3；task-ledger spec "任务合同""幂等创建""取消"）。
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

/** 项目信息：登记仓库；github 缺省视为不关注 PR。 */
export type WorkspaceInfo = Pick<Workspace, 'ref' | 'repos'> & Partial<Pick<Workspace, 'github'>>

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
 * 按名字查角色：不存在（或该角色文件有错、未能加载）时为 null。
 * `executor`、`permissions`、`kind` 用于有效类别（D9）；测试注入的查找可以省略，省略时按合同执行器推断。
 */
export type RoleLookup = (
  name: string,
) => Promise<Result<(Pick<Role, 'name' | 'creatable_by'> & RoleForKind) | null>>

/**
 * 基于 raindown-home 的 `config/roles/`（复用 core 的 loadRoles）：与 workspaceCheckFromHome 一样每次调用都重新读取，
 * 修改 `creatable_by` 后下一次创建请求即生效，无需重启中枢。
 */
export function roleLookupFromHome(home: string): RoleLookup {
  return async (name) => {
    const loaded = await loadRoles(home)
    if (!loaded.ok) {
      return fail(
        'failure',
        'unknown_role',
        `执行配置 ${name} 未定义或加载失败，运行 raindown doctor 查看`,
        {
          field: 'role',
          role: name,
        },
      )
    }
    return ok(loaded.data.roles.find((r) => r.name === name) ?? null)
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

/**
 * 各卡住原因接受的回复类型（task-interaction "审批答复不能用于提问"）：
 * awaiting_approval 接受 approve / deny / 文字，其余原因（question、no_progress、crashed…）只接受文字。
 */
export function acceptedReplyKinds(
  reason: string | undefined,
  priorReason?: string,
): readonly ReplyKind[] {
  // 节点掉线（node_lost）前在等授权：仍然可以 approve / deny（PR #16 复核第 5 条）。
  const effective = reason === 'node_lost' && priorReason ? priorReason : reason
  return effective === 'awaiting_approval' ? ['approve', 'deny', 'text'] : ['text']
}

/**
 * 验收命令的建任务时策略判定（D5）：返回每条命令的判定。中枢里用 `verifyPolicyFromHome`
 * （读取 policies.yaml）；缺省时没有任何规则，非 user 身份带 verify 的建任务一律被拒。
 */
export type VerifyPolicyCheck = (
  scope: { workspace: string; role: string },
  steps: readonly VerifyStep[],
) => Promise<Result<VerifyVerdict[]>>

/** 一张等本人签收的任务，平台那边此刻怎么样；没启用、不归平台签收管的为 null。 */
export type PlatformSignOffReader = (taskId: string) => PlatformSignOffStatus | null

export interface TaskServiceOptions {
  ledger: LedgerStore
  /** 任务说明"观察"一节读采样与判查询权（数据区接好后由中枢传入；没有时观察一节不列采样）。 */
  samples?: SampleAccess
  /** 任务说明"知识目录"一节的条目；中枢里用 `catalogueReaderFromHome`，不提供时没有这一节。 */
  catalogue?: CatalogueReader
  /** 这几条知识里角色此刻看得到哪些：历史一节按它给结果单的 `knowledge`（add-knowledge-evolution D1），不提供时不带。 */
  readableEntries?: (principal: Principal, ids: readonly string[]) => Promise<Set<string>>
  workspaceExists: WorkspaceCheck
  /** 数据目录：项目建不了任务时，给本人说清是没有这个项目还是它的设置文件写坏了。 */
  home?: string
  /** 非 user 身份创建任务时用来校验角色存在与 `creatable_by`；中枢里用 `roleLookupFromHome`。 */
  roles: RoleLookup
  /** 创建与手动重试时固化策略版本；生产环境注入共享策略加载器。 */
  policy?: { load(): Promise<Result<PolicyConfig>>; current?(): PolicyConfig | undefined }
  /** 验收命令的策略判定；缺省为没有规则（全部拒绝）。 */
  verifyPolicy?: VerifyPolicyCheck
  now?: () => number
  /** 生成任务 id，默认 `generateTaskId`。 */
  newTaskId?: (nowMs: number) => string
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
}

export interface CreateTaskOptions {
  actor: string
  /** 幂等键；也可以写在合同的 `idempotency_key` 中（两处都给时必须一致）。 */
  idempotency_key?: string
}

export interface CancelTaskOptions {
  actor: string
  /**
   * 交付任务只认真正的本人（add-role-claims D5）：路由用 `callerFrom` 推导，网页会话用 `USER_CALLER`。
   * 不传时按非本人处理（失败即拒绝）；托管任务不看它。
   */
  caller?: Caller
  reason?: string
}

export interface RetryTaskOptions {
  /** 从任务页重试时，只针对该页显示的卡住事件。 */
  blockSeq?: number
  actor: string
  /** 同 `CancelTaskOptions.caller`：交付任务的重试只认真正的本人。 */
  caller?: Caller
  reason?: string
}

export interface ReplyTaskOptions {
  actor: string
  via?: InboxVia
}

export interface GetTaskOptions {
  /**
   * 调用方是任务绑定（worker 的派工令牌）：事件列表去掉 `hiddenFromWorker` 的类型（D10 observe 判断、
   * 未执行的动作与收件箱条目）。只由路由按鉴权结果填入。
   */
  forWorker?: boolean
  /**
   * 谁在读（add-observations-and-triage D12）：只有使用者本人读到结果单的提交键与摘要（add-role-claims D6）；
   * 带外部标记的文字按它过出口。只由路由按 `callerFrom` 的结果填入；缺省按非本人。
   */
  reader?: ExitReader
}

export interface TaskService {
  createTask(contractInput: unknown, opts: CreateTaskOptions): Promise<Result<CreateTaskData>>
  /** 任务列表（本人与非角色身份）。缺省不含试单，带 `trial` 只列试单；`mine` 只给角色。 */
  listTasks(filter?: unknown): Result<ListTasksData>
  /** 角色的任务列表（D6、D8）：只列看得到的交付任务，筛选全在排序、计数、截页之前，返回精简列表项。 */
  roleListTasks(principal: Principal, filter?: unknown): Result<RoleTaskListData>
  /**
   * 角色读一张**已判为可见**的任务（D6、D8）：不带 section 是任务说明，`history` 是净化后的历史分页，
   * `contract` 是目标、上下文与约定副本。调用方先按编号判可见，看不到与不存在走同一个出口。
   */
  /** 调用方已判定这张任务看得到（D6）；这里先校验查询参数，再读一次完整任务。 */
  roleShowTask(principal: Principal, id: string, query: unknown): Promise<Result<RoleTaskShowData>>
  getTask(id: string): Result<ShowTaskData>
  getTask(id: string, query: ShowTaskQuery, opts?: GetTaskOptions): Result<TaskShowResponse>
  cancelTask(id: string, opts: CancelTaskOptions): Result<CancelTaskData>
  retryTask(id: string, opts: RetryTaskOptions): Promise<Result<RetryTaskData>>
  /** `body` 仍按协议校验；类型写明是为了让漏带 `block_seq` 的调用编译不过。 */
  replyTask(id: string, body: ReplyTaskRequest, opts: ReplyTaskOptions): Result<ReplyTaskData>
  /** 用户取消任务对某个 PR 的订阅（harness-neutral 8.1）。 */
  unsubscribeTask(id: string, body: unknown, opts: { actor: string }): Result<UnsubscribeTaskData>
}

/** 交付任务的取消与重试按 `Caller` 判定；没传时按非本人（D5）。 */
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
 * `entries` 是角色此刻看得到的知识条目，只有历史一节传：结果单的 `knowledge` 按它给（add-knowledge-evolution D1）。
 */
function roleEventsOf(
  principal: Principal,
  events: readonly LedgerEvent[],
  entries?: ReadonlySet<string>,
): TaskEventOut[] {
  return events.map((event) =>
    toEventOut(
      { ...event, payload: redactDeep(event.payload, redactSecrets) } as LedgerEvent,
      roleReader(principal),
      entries,
    ),
  )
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
    | 'taskObservation'
    | 'taskObservations'
    | 'taskObservationCount'
    | 'roleExperienceRows'
  >,
  principal: Principal,
  task: TaskView,
  read: { samples?: SampleAccess | undefined; catalogue?: CatalogueReader | undefined } = {},
): Promise<Result<TaskBrief>> {
  const all = ledger.taskEvents(task.id)
  const events = roleEventsOf(principal, all)
  const stage = isTerminalStatus(task.status)
    ? null
    : stageFromEvents(task, all, stageEvidence(ledger, task))
  const observation = await observationBriefInput(ledger, task.id, principal, read.samples)
  const catalogue = hasBriefKnowledge(task) ? await read.catalogue?.(principal, task.workspace) : []
  return layoutTaskBrief({ ...task, stage }, events, principal, {
    ...(observation === undefined ? {} : { observation }),
    knowledge: { ...briefKnowledgeOf(ledger, principal, task, all), catalogue: catalogue ?? [] },
  })
}

/** 试单与托管任务的说明没有规范、技能、经验、知识目录。 */
const hasBriefKnowledge = (task: TaskView): boolean =>
  task.contract.kind === 'delivery' && task.contract.trial === undefined

/** 任务说明三节的输入：建单时固定的规范与技能，加上这个角色在这个项目的经验。 */
function briefKnowledgeOf(
  ledger: Pick<LedgerStore, 'roleExperienceRows'>,
  principal: Principal,
  task: TaskView,
  all: readonly LedgerEvent[],
): BriefKnowledgeInput {
  if (!hasBriefKnowledge(task)) return {}
  const created = all.find((e) => e.type === 'task.created')
  const knowledge =
    created?.type === 'task.created' && created.payload.contract.kind === 'delivery'
      ? created.payload.knowledge
      : undefined
  return {
    ...(knowledge === undefined
      ? {}
      : {
          norms: { pins: knowledge.norms, omitted: knowledge.norms_omitted },
          skills: knowledge.skills,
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
  const now = o.now ?? Date.now
  const newTaskId = o.newTaskId ?? ((ms: number) => generateTaskId(ms))
  const newReplyId = o.newReplyId ?? generateReplyId

  const notFound = (id: string) => fail('failure', 'not_found', `没有任务 ${id}`)
  const verifyPolicy: VerifyPolicyCheck =
    o.verifyPolicy ?? (async (scope, steps) => ok(decideVerifySteps([], scope, steps)))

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
    const rawTask = ledger.getTask(id)
    if (!rawTask) return notFound(id)
    const reader: ExitReader = opts.reader ?? { kind: 'other' }
    const keys = reader.kind === 'user'
    // 出口（D12）：任务带外部内容时，无资格读者看到的卡住说明、结果摘要、结果单与终端末尾都换成固定提示。
    const external = ledger.taskObservation(id)?.external ?? null
    const storedTask = exitTaskView(reader, rawTask, external)
    // 分段读取不能在 task 副本里再次附上完整终端输出。
    const task =
      section && storedTask.blocked
        ? { ...storedTask, blocked: { ...storedTask.blocked, tail: undefined } }
        : storedTask
    if (section === 'summary') return ok({ task, section })
    const all = ledger.taskEvents(id)
    const events = all.filter(
      (event) =>
        isKnownEventType(event.type) && !(opts.forWorker === true && hiddenFromWorker(event.type)),
    )
    if (section === undefined) {
      const delivery = deliveryDetail(ledger, storedTask, {
        forUser: keys,
        ...(o.rejections ? { rejections: o.rejections } : {}),
      })
      const signOffStatus =
        keys && delivery?.handoff?.pending_submission_id ? o.signOffStatus?.(id) : null
      return ok({
        // 只读一次事件：阶段与详情共用同一份事件。
        task: {
          ...task,
          stage: stageFromEvents(task, all, stageEvidence(ledger, task)),
          ...autoAcceptedMark(ledger, task),
        },
        events: events.map((event) => toEventOut(event, reader)),
        replies: ledger.taskReplies(id),
        attempts: foldTaskAttempts(task, events),
        subscriptions: ledger.prSubscriptions(id),
        // 换手依据与旧领取被拒的计数只给本人（D11），与提交键同一个判定。
        delivery:
          delivery === null
            ? null
            : {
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
            .map((event) =>
              toEventOut(
                { ...event, payload: redactDeep(event.payload, redactSecrets) } as LedgerEvent,
                reader,
              ),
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
      case 'attempts': {
        const attempts = foldTaskAttempts(task, events)
        return ok({
          ...pagination(attempts.length),
          section,
          attempts: attempts.slice(offset, offset + limit),
        })
      }
      case 'tail': {
        // 必须先遮蔽完整片段再分页，避免把跨页密钥拆开后暴露。
        const tail =
          external !== null && !exitQualified(reader)
            ? externalPlaceholder(id)
            : redactSecrets(
                (
                  storedTask.blocked?.tail ??
                  events.findLast((event) => event.type === 'task.blocked')?.payload.tail ??
                  []
                ).join('\n'),
              )
        return ok({ ...pagination(tail.length), section, tail: tail.slice(offset, offset + limit) })
      }
      default:
        // history、contract 已在开头拒绝；其余不认识的分段也是用法错误。
        return fail('usage', 'invalid_arguments', `不认识的 section：${section}`)
    }
  }

  /**
   * 交付任务的重试（D7）：只限本人，且只能重试失败的任务，写 task.requeued{manual} 回到待领；按原指派读取角色以计算计划，不读策略，也不结束派工。
   */
  async function retryDelivery(
    task: TaskView,
    opts: RetryTaskOptions,
  ): Promise<Result<RetryTaskData>> {
    const who = actorPolicy(deliveryCaller(opts), '重试交付任务')
    if (!who.ok) return who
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
        `交付任务状态 ${t.status}${t.blocked ? `(${t.blocked.reason})` : ''} 不允许重试；只有失败的交付任务可以重试`,
        { from: t.status, type: 'task.requeued' },
      )
    if (task.status !== 'failed') return notFailed(task)
    // 叫醒计划（add-bot-access D8"先读后写"）：读文件前记下这次失败的事件序号，本人重试时异步读原合同
    // 指派的角色文件，读完在同一个写事务里重取任务、核对仍是同一次失败再写入。读文件期间被别人重试、
    // 领走又失败（状态又回到失败）时序号已变，按过期拒绝，不替使用者重试新一轮的失败。
    const caller = deliveryCaller(opts)
    const contract = task.contract.kind === 'delivery' ? task.contract : null
    const assignee = taskAssignee(task)
    const failureSeq = () =>
      ledger.taskEvents(task.id).findLast((e) => e.type === 'task.failed')?.seq
    const seenFailure = failureSeq()
    const loaded =
      caller.kind === 'user' && assignee !== null && o.principals
        ? await o.principals(assignee)
        : null
    return ledger.withTaskSnapshot<RetryTaskData>(task.id, (snap, tx) => {
      const current = snap.task
      if (!current) return notFound(task.id)
      if (current.status !== 'failed') return notFailed(current)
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
      if (loaded?.ok && contract) {
        const code = checkAssignee(permitRoleOf(loaded.data), permitTaskFrom(ledger, current))
        if (code !== null && code !== 'role_not_authorized') {
          return assigneeFailure(code, loaded.data.id)
        }
      }
      const wakePlan = planWake(
        { type: 'task.requeued' },
        caller.kind,
        {
          kind: current.contract.kind,
          assignee,
          trial_part: contract?.trial?.part ?? null,
        },
        loaded?.ok ? loaded.data : null,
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
    async createTask(contractInput, opts) {
      const parsed = createTaskRequest.safeParse(contractInput)
      if (!parsed.success) return invalidArguments('任务合同', parsed.error.issues, contractInput)
      // 托管建任务入口：请求不带种类，入账时由中枢补 `kind: 'managed'`（D1）。
      const contract: ManagedContract = { kind: 'managed', ...parsed.data }
      // 合同入账时只做已知值的名单替换，不跑正则；高置信度的疑似密钥在这里直接拒绝。
      const suspected = checkContractSecrets(contract)
      if (!suspected.ok) return suspected
      if (
        opts.idempotency_key !== undefined &&
        contract.idempotency_key !== undefined &&
        opts.idempotency_key !== contract.idempotency_key
      ) {
        return fail('usage', 'invalid_arguments', '幂等键与合同中的 idempotency_key 不一致', [
          { field: 'idempotency_key', code: 'invalid_field', message: '幂等键不一致' },
        ])
      }
      const key = opts.idempotency_key ?? contract.idempotency_key
      if (key !== undefined) contract.idempotency_key = key
      const isHub = opts.actor === HUB_ACTOR
      const isUser = opts.actor === USER_ACTOR

      // `role:` 幂等键前缀只给角色建的任务（add-role-claims D9），托管入口一律拒绝。
      if (key !== undefined && isReservedIdempotencyKey(key)) {
        return fail(
          'failure',
          'reserved_idempotency_key',
          '幂等键前缀 role: 保留给中枢内部，请换一个前缀',
          { field: 'idempotency_key' },
        )
      }
      // 角色创建权限（role-config `creatable_by`）：user 不受限制；hub 显式跳过（D1）；
      // 其他身份必须引用已定义的角色，且匹配 creatable_by，防止 AI 借 dev 等高权限角色提权。
      // 在幂等命中之前检查：被拒绝的身份不能凭幂等键拿到已有任务。
      const found = await o.roles(contract.role)
      let role: RoleForKind | null = null
      if (found.ok) role = found.data
      else if (!isUser) return found
      if (!isUser) {
        if (!role) {
          return fail(
            'failure',
            'unknown_role',
            `执行配置 ${contract.role} 未定义或加载失败，运行 raindown doctor 查看`,
            {
              field: 'role',
              role: contract.role,
            },
          )
        }
        if (!isHub && found.ok && found.data && !canCreateRole(found.data, opts.actor)) {
          return fail(
            'failure',
            'role_not_allowed',
            `身份 ${opts.actor} 不能创建执行配置 ${contract.role} 的任务（config/roles/${contract.role}.yaml 的 creatable_by 不包含该身份）`,
            { field: 'role', role: contract.role, actor: opts.actor },
          )
        }
      }
      // D2：所有身份的 parent 都必须存在且同一 workspace。
      let parent: TaskView | null = null
      if (contract.parent !== undefined) {
        parent = ledger.getTask(contract.parent)
        if (!parent) {
          return fail('failure', 'parent_not_found', `parent 任务 ${contract.parent} 不存在`, {
            field: 'parent',
            parent: contract.parent,
          })
        }
        if (parent.workspace !== contract.workspace) {
          return fail(
            'failure',
            'workspace_mismatch',
            `parent 任务 ${parent.id} 属于 ${parent.workspace}，与新任务的 ${contract.workspace} 不一致`,
            { field: 'parent', parent: parent.id, workspace: parent.workspace },
          )
        }
      }
      const unknownWorkspace = () =>
        fail(
          'failure',
          'unknown_workspace',
          isUser && o.home !== undefined
            ? unusableWorkspaceText(o.home, [contract.workspace])
            : missingWorkspaceText(contract.workspace),
          { field: 'workspace', workspace: contract.workspace },
        )

      // D5 第 5 步：非 user 身份建任务时，每条验收命令在创建时经策略判定，只有 auto / auto-report 放行。
      const verify = contract.verify ?? []
      if (!isUser && verify.length > 0) {
        const verdicts = await verifyPolicy(
          { workspace: contract.workspace, role: contract.role },
          verify,
        )
        if (!verdicts.ok) return verdicts
        const denied = verdicts.data.filter((v) => !v.allowed)
        if (denied.length > 0) {
          return fail(
            'failure',
            'verify_not_allowed',
            `验收命令未获策略自动放行（policies.yaml 中 tool:Verify 的 auto 规则）：${denied
              .map((v) => `#${v.index} ${v.command}（${v.reason ?? v.level}）`)
              .join('；')}`,
            {
              field: 'verify',
              denied: denied.map((v) => ({
                index: v.index,
                command: v.command,
                level: v.level,
                ...(v.reason === undefined ? {} : { reason: v.reason }),
              })),
            },
          )
        }
      }

      // 父任务链上限是同步的账本查询：先查一次尽早拒绝，写入前（最后一个 await 之后）再查一次，
      // 避免并发请求各自通过检查后一起写入。
      const checkLimits = (): Result<null> => {
        // 父任务链的层数：user 与 hub 不受限。
        if (parent && !isUser && !isHub && parentChainTooLong(ledger, parent)) {
          return fail(
            'failure',
            'limit_exceeded',
            `父任务链超过 ${MAX_PARENT_CHAIN} 张，不能再往下建子任务；请把 parent 换成更上层的任务，或去掉 parent`,
            { limit: 'chain_depth', max: MAX_PARENT_CHAIN },
          )
        }
        return ok(null)
      }
      const early = checkLimits()
      if (!early.ok) return early

      // 两个建任务入口共用幂等键（D13）：跨种类或跨项目命中返回 idempotency_conflict，不返回原任务。
      const existing = () =>
        idempotencyHit(key === undefined ? null : ledger.findTaskByIdempotencyKey(key), {
          kind: 'managed',
          workspace: contract.workspace,
        })
      const hit = existing()
      if (!hit.ok) return hit
      if (hit.data) return ok({ task: hit.data, created: false })

      if (!(await o.workspaceExists(contract.workspace))) return unknownWorkspace()

      // 审查任务：丢弃调用方的目标，用中枢模板重写。
      const review = contract.inputs?.review
      if (review !== undefined && isReviewTask(contract, role))
        contract.goal = reviewTaskGoal(review)

      // 授权依据只由中枢计算；与策略检查共用加载与版本比较入口。
      const loadedPolicy = o.policy
        ? await o.policy.load()
        : ok({ rules: [], version: policyVersion([]) })
      // 任务创建权限沿用角色与 verify 校验；策略损坏不能额外阻止原本合法的创建。
      // mandate 只记录最近成功加载的快照或空规则，不能把损坏配置当成已授权的依据。
      const policy = loadedPolicy.ok
        ? loadedPolicy.data
        : (o.policy?.current?.() ?? { rules: [], version: policyVersion([]) })
      const creationDecision = decide(policy.rules, {
        scope: { workspace: contract.workspace, role: opts.actor },
        actions: ['task.create'],
      })
      const mandate = {
        created_by: opts.actor,
        origin: isHub && review !== undefined ? 'pipeline:review' : opts.actor,
        policy_version: policy.version,
        matched_rules: auditRules(creationDecision.matched_rules),
      }

      // 从这里到 append 都是同步代码，不会与其他请求交错：重新检查幂等键与父任务链上限。
      const raced = existing()
      if (!raced.ok) return raced
      if (raced.data) return ok({ task: raced.data, created: false })
      const late = checkLimits()
      if (!late.ok) return late
      let id = newTaskId(now())
      for (let i = 0; ledger.getTask(id) !== null; i++) {
        if (i >= 5) return fail('failure', 'internal_error', '无法生成不重复的任务 id')
        id = newTaskId(now())
      }
      const written = ledger.append(
        {
          type: 'task.created',
          task_id: id,
          workspace: contract.workspace,
          payload: { contract, mandate },
        },
        { actor: opts.actor },
      )
      if (!written.ok) return written
      const task = ledger.getTask(id)
      return task
        ? ok({ task, created: true })
        : fail('failure', 'internal_error', '任务写入后不可见')
    },

    listTasks(filter = {}) {
      const parsed = listTasksQuery.safeParse(filter)
      if (!parsed.success) return invalidArguments('查询参数', parsed.error.issues, filter)
      const { stage, limit, offset = 0, trial, mine, ...query } = parsed.data
      if (mine !== undefined) {
        return fail('usage', 'invalid_arguments', 'mine 只给角色用；本人请按 status 或 stage 筛选')
      }
      // 缺省不含试单，带 trial 只列试单（D6），与其余筛选一样在排序、分页之前。
      const filters: TaskListFilter = { ...query, trial: trial === true ? 'only' : 'exclude' }
      // 未结束的候选：每个任务只读一次事件派生阶段；终态任务没有阶段，不读事件。
      const open = ledger
        .listTasks({ ...filters, open_only: true, limit: -1 })
        .map((task) => ({ ...task, stage: readTaskStage(ledger, task) }))
      if (stage !== undefined) {
        // 按阶段过滤：offset 作用于过滤后的结果，不能交给 SQL。
        const tasks = open
          .filter((task) =>
            stage === 'waiting-human' ? isWaitingHumanStage(task.stage) : task.stage === stage,
          )
          .slice(offset, offset + limit)
        return ok({ tasks })
      }
      // 默认顺序：全部等人的任务（按创建倒序）在前，其余按 SQL 原顺序接在后面，再整体分页；
      // 等人的任务不会因为有更多较新的任务而被挤出第一页，翻页（例如按 PR 的指针分页）保持确定。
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
              }))
      const tasks = [...head, ...rest]
      return ok({ tasks })
    },

    roleListTasks(principal, filter = {}) {
      const parsed = roleListTasksQuery.safeParse(filter)
      if (!parsed.success) return invalidArguments('查询参数', parsed.error.issues, filter)
      const { offset, limit, mine, workspace, status, kind } = parsed.data
      const where: TaskListFilter = {
        role: { id: principal.id, workspaces: principal.workspaces },
        ...(workspace === undefined ? {} : { workspace }),
        ...(status === undefined ? {} : { status }),
        ...(kind === undefined ? {} : { kind }),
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
      return ok({
        tasks: items,
        total,
        offset,
        limit,
        has_more,
        ...(has_more ? { next_offset: offset + items.length } : {}),
      })
    },

    async roleShowTask(principal, id, query) {
      const raw = (query ?? {}) as Record<string, unknown>
      const parsed = showTaskQuery.safeParse(raw)
      if (!parsed.success) return invalidArguments('查询参数', parsed.error.issues, raw)
      const { section } = parsed.data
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
        const knowledge =
          created?.type === 'task.created' && created.payload.contract.kind === 'delivery'
            ? created.payload.knowledge
            : undefined
        return ok(roleContractOf(task, knowledge))
      }
      if (section === 'history') {
        const events = ledger.taskEvents(task.id)
        const ids = events.flatMap((e) =>
          e.type === 'task.submitted' ? knowledgeEntryIds(e.payload.knowledge) : [],
        )
        const entries = await o.readableEntries?.(principal, ids)
        return briefHistoryPage(roleEventsOf(principal, events, entries), cursor.data, {
          readsExternal: principal.reads_external,
        })
      }
      return roleBriefOf(ledger, principal, task, o)
    },

    getTask,

    cancelTask(id, opts) {
      const task = ledger.getTask(id)
      if (!task) return notFound(id)
      const reason = opts.reason === undefined ? {} : { reason: opts.reason }
      const base = { task_id: id, workspace: task.workspace }
      // 交付任务（D7）：只认本人；任何未结束的状态都直接取消，不经节点确认。
      // 待验收的结果单随之作废、有效领取结束（投影），卡住条目由收件箱按 task.cancelled 关闭。
      if (task.contract.kind === 'delivery') {
        const who = actorPolicy(deliveryCaller(opts), '取消交付任务')
        if (!who.ok) return who
        if (isTerminal(task)) {
          return fail(
            'failure',
            'invalid_transition',
            `任务状态为 ${task.status}（终态），不能取消`,
            { from: task.status, type: 'task.cancelled' },
          )
        }
        const r = ledger.append(
          { ...base, type: 'task.cancelled', payload: reason },
          { actor: opts.actor },
        )
        if (!r.ok) return r
        const after = ledger.getTask(id)
        return after ? ok({ task: after }) : notFound(id)
      }
      // blocked 但节点仍持有租约（D7a）：与 running 一样经续约通知节点停止执行器。
      const status =
        task.status === 'blocked' && ledger.activeLease(id) !== null ? 'running' : task.status
      switch (status) {
        case 'queued':
        case 'blocked': {
          const r = ledger.append(
            { ...base, type: 'task.cancelled', payload: reason },
            { actor: opts.actor },
          )
          if (!r.ok) return r
          break
        }
        case 'running':
        case 'verifying': {
          // 已请求过取消时不重复写事件，保持幂等。
          if (task.cancel_requested) return ok({ task })
          const r = ledger.append(
            { ...base, type: 'task.cancel_requested', payload: reason },
            { actor: opts.actor },
          )
          if (!r.ok) return r
          break
        }
        default:
          return fail(
            'failure',
            'invalid_transition',
            `任务状态为 ${task.status}（终态），不能取消`,
            { from: task.status, type: 'task.cancelled' },
          )
      }
      const after = ledger.getTask(id)
      return after ? ok({ task: after }) : notFound(id)
    },

    async retryTask(id, opts) {
      if (opts.actor !== USER_ACTOR) {
        // 交付任务只认本人（D7）：其他身份统一返回 user_only。
        if (ledger.getTask(id)?.contract.kind === 'delivery') {
          return actorPolicy(deliveryCaller(opts), '重试交付任务') as Result<never>
        }
        return fail('failure', 'role_not_allowed', '只有本人可以重试任务')
      }
      // 交付任务（D7）先按种类分开：加载策略只属于托管分支，交付任务的拒绝路径不碰它。
      const target = ledger.getTask(id)
      if (target?.contract.kind === 'delivery') return retryDelivery(target, opts)
      const input = retryTaskRequest.safeParse({ reason: opts.reason })
      if (!input.success) {
        return fail(
          'usage',
          'invalid_arguments',
          '重试理由 reason 必须为非空且不超过 8192 字符的文字',
          {
            field: 'reason',
          },
        )
      }
      const reason = input.data.reason
      if (!target) return notFound(id)
      // 与建任务共用策略快照，加载失败时保留最近成功版本；这里只追溯重试依据，不增加放行门槛。
      const loadedPolicy = o.policy
        ? await o.policy.load()
        : ok({ rules: [], version: policyVersion([]) })
      const policy = loadedPolicy.ok
        ? loadedPolicy.data
        : (o.policy?.current?.() ?? { rules: [], version: policyVersion([]) })
      // 策略加载后重新读状态；此后的校验与写入之间不能 await，避免撤销并发取消或释放新租约。
      const task = ledger.getTask(id)
      if (!task) return notFound(id)
      if (task.cancel_requested) {
        return fail('failure', 'cancel_requested', '任务已请求取消，不能重试')
      }
      if (ledger.activeLease(id) !== null) {
        return fail('failure', 'lease_active', '任务仍持有活动租约，不能重试')
      }
      if (
        opts.blockSeq !== undefined &&
        (task.status !== 'blocked' ||
          ledger.latestTaskEvent(id, 'task.blocked')?.seq !== opts.blockSeq)
      ) {
        return fail('failure', 'invalid_transition', '这次请求已经变了，请查看当前内容后重新决定。')
      }
      const retryable =
        task.status === 'failed' ||
        (task.status === 'blocked' &&
          task.blocked !== null &&
          RETRYABLE_BLOCKED_REASONS.some((reason) => reason === task.blocked?.reason))
      if (!retryable) {
        return fail(
          'failure',
          'invalid_transition',
          `任务状态 ${task.status}${task.blocked ? `(${task.blocked.reason})` : ''} 不允许重试`,
          {
            from: task.status,
            type: 'task.requeued',
          },
        )
      }
      const base = { task_id: id, workspace: task.workspace }
      const written = ledger.appendMany(
        [
          // 从未开始执行（中枢判定隔离不可用而卡住，attempt 为 0）时没有可结束的派工。
          ...(task.attempt > 0 &&
          !ledger
            .taskEvents(id)
            .some(
              (event) =>
                event.type === 'task.attempt_ended' && event.payload.attempt === task.attempt,
            )
            ? [
                {
                  ...base,
                  type: 'task.attempt_ended' as const,
                  payload: { attempt: task.attempt, reason: 'retry' as const },
                },
              ]
            : []),
          {
            ...base,
            type: 'task.requeued',
            payload: {
              reason: 'manual',
              requested_by: opts.actor,
              policy_version: policy.version,
              ...(reason === undefined ? {} : { retry_reason: reason, note: reason }),
            },
          },
        ],
        { actor: opts.actor },
      )
      if (!written.ok) return written
      const after = ledger.getTask(id)
      return after ? ok({ task: after }) : notFound(id)
    },

    unsubscribeTask(id, body, opts) {
      // 取消订阅只限用户本人：worker 不能借此让任务错过 PR 上的请求。
      if (opts.actor !== USER_ACTOR) {
        return fail('failure', 'user_only', `只有用户本人可以取消 PR 订阅，当前为 ${opts.actor}`)
      }
      const parsed = unsubscribeTaskRequest.safeParse(body)
      if (!parsed.success) return invalidArguments('取消订阅请求', parsed.error.issues, body)
      const task = ledger.getTask(id)
      if (!task) return notFound(id)
      const pr = normalizePrUrl(parsed.data.pr) ?? parsed.data.pr
      const find = () => ledger.prSubscriptions(id).findLast((sub) => sub.pr === pr)
      const current = find()
      if (!current) return fail('failure', 'not_subscribed', `任务 ${id} 没有订阅 ${pr}`)
      if (!current.active) return ok({ subscription: current, changed: false })
      const written = ledger.append(
        {
          type: 'pr.unsubscribed',
          task_id: id,
          workspace: task.workspace,
          payload: { pr, reason: 'user' },
        },
        { actor: USER_ACTOR },
      )
      if (!written.ok) return written
      const after = find()
      return after
        ? ok({ subscription: after, changed: true })
        : fail('failure', 'internal_error', '订阅写入后不可见')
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
      const { kind, text, block_seq } = parsed.data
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
      const accepted = acceptedReplyKinds(reason, task.blocked?.prior_reason)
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
      if (!accepted.includes(kind)) {
        return fail(
          'failure',
          'reply_kind_mismatch',
          `任务卡在 ${reason}，只接受 ${accepted.join(' / ')} 回复，不接受 ${kind}`,
          { reason, kind, accepted },
        )
      }
      const replyId = newReplyId()
      const base = { task_id: id, workspace: task.workspace }
      // 外部问题的选项不是本人写的。只记选中第几项，避免把标签变成可信的本人回复。
      const choice = task.blocked?.question?.options.findIndex((o) => o.label === text) ?? -1
      const answer =
        choice >= 0 && ledger.taskObservation(id)?.external != null
          ? `我选择上一个问题的第 ${choice + 1} 项`
          : text
      // 交付任务（D7）：同一批写回复与解除卡住，任务直接回到进行中，领取不变，不重新排队、不经节点。
      if (task.contract.kind === 'delivery') {
        const written = ledger.appendMany(
          [
            {
              ...base,
              type: 'task.replied',
              payload: {
                reply_id: replyId,
                kind,
                via: opts.via ?? 'cli',
                ...(answer === undefined ? {} : { text: answer }),
              },
            },
            { ...base, type: 'task.unblocked', payload: { reply_id: replyId } },
          ],
          { actor: opts.actor },
        )
        if (!written.ok) return written
        const after = ledger.getTask(id)
        const reply = ledger.getReply(replyId)
        return after && reply
          ? ok({ task: after, reply, requeued: false })
          : fail('failure', 'internal_error', '回复写入后不可见')
      }
      // 没有节点持有该任务（无头执行器已结束这一轮、或节点掉线）：带着回复重新排队（D7、D7a）。
      const requeue = ledger.activeLease(id) === null
      const session = task.blocked?.session
      const written = ledger.appendMany(
        [
          {
            ...base,
            type: 'task.replied',
            payload: {
              reply_id: replyId,
              kind,
              via: opts.via ?? 'cli',
              ...(answer === undefined ? {} : { text: answer }),
            },
          },
          ...(requeue &&
          task.attempt > 0 &&
          !ledger
            .taskEvents(id)
            .some(
              (event) =>
                event.type === 'task.attempt_ended' && event.payload.attempt === task.attempt,
            )
            ? [
                {
                  ...base,
                  type: 'task.attempt_ended' as const,
                  payload: { attempt: task.attempt, reason: 'blocked' as const },
                },
              ]
            : []),
          ...(requeue
            ? [
                {
                  ...base,
                  type: 'task.requeued_with_reply' as const,
                  payload: { reply_id: replyId, ...(session ? { session } : {}) },
                },
              ]
            : []),
        ],
        { actor: opts.actor },
      )
      if (!written.ok) return written
      const after = ledger.getTask(id)
      const reply = ledger.getReply(replyId)
      return after && reply
        ? ok({ task: after, reply, requeued: requeue })
        : fail('failure', 'internal_error', '回复写入后不可见')
    },
  }
}
