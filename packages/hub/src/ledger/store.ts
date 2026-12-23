import {
  ACTIVITY_TEXT_MAX,
  type ActiveDelegation,
  type Activity,
  activeDelegation,
  CHECKERS,
  type CheckResult,
  type ClaimView,
  type Credential,
  canonicalJson,
  checkTaskEvent,
  type DailyReport,
  type Database,
  DELEGATION_ENDING_EVENTS,
  DELIVERY_ONLY_EVENT_TYPES,
  type DeliverableSpec,
  type DeliveryContract,
  type DeliveryTaskEventType,
  deliverableVersion,
  EVENT_SCOPES,
  type EventOf,
  type EventPayload,
  type EventType,
  type EvidenceAttemptFact,
  type EvidenceStatus,
  type ExperienceRow,
  eventPayloads,
  fail,
  findChecker,
  HUB_PROBE_CHECKER,
  INBOX_LEVEL_RANK,
  type InboxItemView,
  type InboxLevel,
  type InboxSource,
  inboxShortId,
  isAllowedHumanPrEvent,
  isDeliveryTaskEventType,
  isIsolationUnavailable,
  isManagedTask,
  isOutcomeEventType,
  isQueueEvent,
  isRoleCredential,
  type LedgerEvent,
  type LedgerEventDraft,
  type ListTasksQuery,
  type ManagedTaskView,
  type MisconfiguredCode,
  type NodeView,
  type NormalizedField,
  normalizePrUrl,
  OBSERVATION_EVENT_SCOPES,
  type OutcomeFixed,
  type OutcomeJudged,
  type OutcomeTallied,
  ok,
  openDatabase,
  type PinnedDeliverable,
  type Provenance,
  type PrSubscriptionView,
  parseLedgerEventDraft,
  parseRoleActor,
  type QueueEvent,
  type RebuildData,
  type ReplyView,
  type Result,
  type RoleTaskLookup,
  readExecutorInfo,
  readIsolationProbeReport,
  roleActor,
  type SqlValue,
  type SubmissionView,
  type SuggestionCreated,
  type SuggestionEffect,
  sanitizeText,
  type TaskKind,
  type TaskResume,
  type TaskStatus,
  type TaskView,
  TERMINAL_STATUSES,
  TRIAL_DELIVERABLE,
  type TrialStep,
  taskKnowledgeWriteProblem,
  trialCodeOf,
  trialDecoyContract,
  trialMainContract,
  trialMainGoal,
  trialResult,
  USER_ACTOR,
  type VisibilityTask,
  visibilityTask,
  type WakeOrigin,
  type WakePlan,
  wakePlanOf,
  withDeliverableDefaults,
} from '@raindown/core'
import type { z } from 'zod'
import { redactDeep } from '../secrets/redactor.ts'
import { type Applier, createApplier } from './apply.ts'
import { createObservationChecks } from './observation-checks.ts'
import {
  createOutcomeChecks,
  OUTCOME_QUERIES,
  OUTCOME_SELECT,
  type OutcomeBatch,
} from './outcome-checks.ts'
import type { EventFilter, LedgerMaintenance, LedgerReader } from './port.ts'
import { indexTaskPrs } from './pr-index.ts'
import {
  CLAIMS_AND_SUBMISSIONS_DDL,
  CONSTRAINT_UPGRADE_TABLES,
  LEDGER_COLUMN_MIGRATIONS,
  LEDGER_DDL,
  PROJECTION_KEYS,
  PROJECTION_TABLES,
  type ProjectionTable,
  SOFT_COLUMNS,
} from './schema.ts'
import { knownSecretRedactor, scrubPayload } from './scrub.ts'

/**
 * 账本 store（design D1、D2；tasks.md 2.1、2.2）。
 *
 * 写入流程：在同一个事务里 校验信封与载荷（`parseLedgerEventDraft`）→ 基于投影当前状态检查
 * 状态机（`checkTaskEvent`）与一致性 → 插入事件 → `apply(event)` 更新投影；事务提交后按序通知
 * 订阅者。任何一步失败都整体回滚，不写入任何东西。
 */

/** 待写入事件：没有 seq / ts；actor 由 `append` 的选项提供。 */
export type EventInput = {
  [T in EventType]: {
    type: T
    workspace?: string
    task_id?: string
    actor?: string
    /** 调用方形态：带默认值的字段可省略，写入时由 schema 补齐。 */
    payload: T extends 'task.observed'
      ? Omit<EventPayload<'task.observed'>, 'ref_seq'> & { ref_seq?: number }
      : z.input<(typeof eventPayloads)[T]>
  }
}[EventType]

/** 投影里的一条建议（add-observations-and-triage D13）。 */
export interface SuggestionRecord {
  id: string
  workspace: string
  by: string
  state: 'pending' | 'approved' | 'rejected' | 'superseded'
  /** 入账的 `suggestion.created` 载荷。 */
  payload: SuggestionCreated
  created_seq: number
  created_at: string
  decided_at: string | null
  decided_by: string | null
  effect: SuggestionEffect | null
  /** 批准时本人带的指纹（`suggestion.approved.fingerprint`）；没批准为 null。 */
  fingerprint: string | null
  superseded_by: string | null
}

export interface SuggestionFilter {
  workspace?: string | undefined
  by?: string | undefined
  state?: SuggestionRecord['state'] | undefined
}

export interface AppendOptions {
  /** 操作者，写入事件信封的 `actor`。 */
  actor: string
  /**
   * 逐条覆盖操作者（与 drafts 按下标对应，缺省项用 `actor`）。只供中枢内部在同一事务里写入不同身份的
   * 事件（例如用户批准合并与 hub 建 merger，D10）；草稿自身的 `actor` 字段始终被忽略。每条事件仍按
   * 写入身份白名单（`EVENT_ACTORS`）校验。给出时长度必须等于 drafts，否则整体不写（`invalid_arguments`）。
   */
  actors?: readonly (string | undefined)[]
  /**
   * 写入前在**同一事务**里执行的额外核对（只读投影，不写任何东西）：失败时整体不写。
   * 用于必须与写入原子完成的核对，例如 `task_respond` 对调用方唤醒、委托与卡住序号的核对（D15）。
   */
  check?: () => Result<null>
  /**
   * 这批事件的时间（毫秒）。中枢的一次同步裁决只取一次时钟，判定与事件时间戳用同一个值
   * （add-role-claims D10）；缺省取账本自己的时钟。
   */
  at?: number
  /**
   * 算日报那一批的实际日期与时区（add-decision-outcomes D3、D7）。成效事件只能在带它的一批里写：
   * 定下与判定日期要等于它，计数日期要早于它。
   */
  outcomes?: OutcomeBatch
}

/** 一份度量的成效（add-decision-outcomes D7，取自投影 `outcomes`）。 */
export interface OutcomeRecord {
  record: string
  workspace: string
  decision: string
  state: 'pending' | 'judged'
  judge_on: string
  digest: string
  fixed: OutcomeFixed
  fixed_seq: number
  judged: OutcomeJudged | null
  judged_seq: number | null
}

export interface RebuildOptions {
  /** 活动租约重置后的有效期秒数；缺省用各租约 `lease.granted` 时的 ttl_s（D2）。 */
  leaseTtlS?: number
  /** 写入 `hub.rebuilt` 的操作者，默认 `hub`。 */
  actor?: string
}

export interface LeaseRecord {
  lease_id: string
  task_id: string
  node_id: string
  attempt: number
  token_sha256: string
  ttl_s: number
  granted_at: string
  expires_at: string
  state: 'active' | 'released' | 'expired'
  ended_at: string | null
}

export interface OpenLedgerOptions {
  /** 毫秒时钟，默认 `Date.now`；事件 ts 与软状态时间都取自它。测试可注入。 */
  now?: () => number
  /** 每个任务保留的最近活动条数，默认 50。 */
  activityKeep?: number
  /**
   * 写入前对事件载荷与活动片段中所有字符串做的替换（secret-hygiene "已知密钥值的脱敏"）。
   * 中枢传入脱敏名单；重建只重放已写入（已脱敏）的事件，不再替换。
   */
  redact?: (text: string) => string
}

/** 收件箱条目的查询条件（3.2 的 inbox_list 在此之上加参数校验）。 */
export interface InboxItemFilter {
  state?: 'open' | 'closed'
  level?: InboxLevel
  workspace?: string
  task_id?: string
  source?: InboxSource
  /** 默认 200。 */
  limit?: number
}

/** 唤醒任务的账本记录（`supervisor.wake_started`）。 */
export interface WakeRecord {
  task_id: string
  workspace: string
  origin: WakeOrigin
  generation: number
  /** `supervisor.wake_started` 事件的 seq。 */
  seq: number
  /** 这次唤醒合并的账本事件 seq（`supervisor.wake_started.events`，中枢写入）。 */
  events: number[]
  /** 合并了 PR 评论（`pr.wake_requested`）的唤醒：来源记为 instruction:pr。 */
  source?: 'pr'
}

/**
 * 一份结果单连同提交键与内容摘要（只在中枢内部查重用）。对外的详情、回执用 `SubmissionView`，
 * 不带这两个摘要（D5）。
 */
export type SubmissionRecord = SubmissionView & { submit_key: string; digest: string }

/**
 * 写事务内的任务快照（`withTaskSnapshot`）：同一个事务里按序号重读的任务与最近一次入队，
 * 以及事务内取的当前时间。没人来领的检查（add-bot-access D13）与重试、放回时的叫醒计划（D8"先读后写"）用它。
 */
export interface TaskSnapshot {
  /** 事务内取一次的当前时间（毫秒，账本时钟，可注入）；快照里写入的事件缺省用它作时间。 */
  now: number
  /** 即将分配的序号；下面的查询都只看它之前的事件。 */
  next_seq: number
  /** 任务的当前投影；任务不存在时为 null。 */
  task: TaskView | null
  /** 投影 `tasks.pickup_overdue_seq`：本轮待领期间的没人来领事件序号，没有时为 null。 */
  pickup_overdue_seq: number | null
  /** `next_seq` 之前最近一次入队事件（交付任务新建、重试、放回待领）；没有时为 null。 */
  last_queued: QueueEvent | null
}

/** 快照回调里写入用的追加：与快照同一个事务，订阅者在外层事务提交之后才收到通知。 */
export interface SnapshotWriter {
  /**
   * 追加事件，返回写入的事件。校验失败时抛出内部中止，整个快照事务回滚，`withTaskSnapshot` 返回这个失败
   * （回调捕获了它照样回滚）；`at` 缺省为快照的 `now`。只在回调同步执行期间有效，之后调用一律抛错、不写入。
   */
  append(drafts: readonly EventInput[], opts: AppendOptions): LedgerEvent[]
}

/** 每张投影表按主键排序后的行（JSON 字段保持原文）。 */
export type ProjectionSnapshot = Record<ProjectionTable, Record<string, unknown>[]>

export interface LedgerStore extends LedgerReader, LedgerMaintenance {
  /** 追加一条事件。 */
  append(draft: EventInput, opts: AppendOptions): Result<LedgerEvent>
  /** 在一个事务里依次追加多条事件；任一条不合法则全部不写。 */
  appendMany(drafts: readonly EventInput[], opts: AppendOptions): Result<LedgerEvent[]>
  /**
   * 写事务内重读任务与最近入队后再写（add-bot-access D8、D13）：在一个写事务里取快照、调用 `fn`，
   * `fn` 返回失败、抛错或其中的追加被拒时整体回滚、不通知；成功时提交，订阅者在提交之后按序收到通知。
   * 写事务期间 `append` / `appendMany` / `withTaskSnapshot` / `rebuild` 一律被拒（`invalid_arguments`），
   * 只能用给它的 `tx.append`。`fn` 必须同步，返回 Promise 时整笔回滚并返回 `invalid_arguments`。
   */
  withTaskSnapshot<T>(
    taskId: string,
    fn: (snap: TaskSnapshot, tx: SnapshotWriter) => Result<T>,
  ): Result<T>
  /** 清空投影并按 seq 重放全部事件，软状态按 D2 重置，最后写入 `hub.rebuilt`。 */
  rebuild(opts?: RebuildOptions): Result<RebuildData>

  /** 最近一条事件；beforeSeq 用于取得本次 hub.started 之前的恢复边界。 */
  latestEvent(beforeSeq?: number, type?: EventType): LedgerEvent | null
  /** 某时刻（含）之后策略自动放行（auto、auto-report）的次数（Telegram `/status`）。 */
  countAutoDecisions(sinceIso: string): number
  /** 某 workspace 中给定类型的最近 limit 条事件，按 seq 倒序（简报的代回复记录等）。 */
  recentEvents(workspace: string, types: readonly EventType[], limit: number): LedgerEvent[]
  /** 某类型在时间窗 [fromIso, toIso) 内的事件，按 seq 升序，最多 limit 条（日报等）。 */
  /** 某类型、`ts` 在 [fromIso, toIso) 内、seq > afterSeq（缺省 0）的事件，按 seq 升序，最多 limit 条。 */
  eventsBetween(
    type: EventType,
    fromIso: string,
    toIso: string,
    limit?: number,
    afterSeq?: number,
  ): LedgerEvent[]
  hasScheduleFire(ruleId: string, plannedAt: string): boolean
  /**
   * 某类型中载荷字段 `key`（顶层）等于 `value` 的事件，按 seq 升序（任务提案、决策回看去重等按载荷查找）。
   */
  eventsByPayload(type: EventType, key: string, value: string): LedgerEvent[]

  getTask(id: string): TaskView | null
  /** 仅供中枢内部检查，不混入对外任务视图。 */
  taskObservation(id: string): {
    readonly: boolean
    automation_group: string | null
    external: Provenance | null
    evidence: (EvidenceStatus & { submission_id: string }) | null
  } | null
  /** 组装原任务重交批次时，取出要一起结束的审查任务。 */
  openReviewTaskIds(taskId: string): string[]
  /**
   * 一张任务的审查记录（add-observations-and-triage D15，第 7 节补的只读入口，只给原任务页显示）：
   * 审查判定写下的 `automation.fired{ trigger: delivered }`，按先后；开了的带审查任务编号。
   */
  reviewRecords(taskId: string): {
    seq: number
    submission_id: string
    role: string
    rule: string
    outcome: 'opened' | 'skipped_limit' | 'misconfigured'
    task: string | null
    detail_code: string | null
  }[]
  evidenceAttempts(taskId: string): EvidenceAttemptFact[]
  /** 托管任务；不存在或是交付任务时为 null。读执行器、角色等托管专有字段的路径用它。 */
  getManagedTask(id: string): ManagedTaskView | null
  /**
   * `open_only`：只取未结束（非 done / failed / cancelled）的任务；`exclude_ids`：排除这些任务；
   * `limit: -1` 不截取。
   */
  listTasks(filter?: TaskListFilter): TaskView[]
  /** 与 `listTasks` 同样的筛选下的总数（不看 limit、offset）。 */
  countTasks(filter?: TaskListFilter): number
  /**
   * 角色按编号读任务时一次取出判定信息（add-role-claims D6）：任务本身；是诱饵时同一查询带出同一轮主任务的
   * 有效领取编号、那条领取的凭据编号与它已有的观察。不存在时为 null。普通任务与缺失都只查这一次。
   */
  roleTaskLookup(id: string): RoleTaskLookup | null
  /** 从可重放的 PR 索引读取，按创建时间倒序分页，包含历史派工产物。 */
  tasksForPr(workspace: string, pr: string, limit?: number, offset?: number): TaskView[]
  taskPrs(taskId: string): string[]
  /** 任务的 PR 订阅（含已结束的），按订阅先后。 */
  prSubscriptions(taskId: string): PrSubscriptionView[]
  /** 有效订阅（可按 workspace 过滤），按订阅先后；pr-watcher 据此决定轮询哪些 PR。 */
  activePrSubscriptions(workspace?: string): (PrSubscriptionView & { workspace: string })[]
  /** 某 workspace、PR 各种类已入账的最大游标（kind → cursor）。 */
  prCursors(workspace: string, pr: string): Record<string, string>
  /** 某 workspace、PR、种类中游标不早于 since 的已入账游标（同一秒竞态去重用）。 */
  prEventCursorsSince(workspace: string, pr: string, kind: string, sinceIso: string): string[]
  /** 一条 pr.event（不存在或不是 pr.event 时为 null）。 */
  prEvent(seq: number): EventOf<'pr.event'> | null
  /** ts 不早于 since 的 pr.event，按 seq 升序（中枢启动时补处理直通）。 */
  recentPrEvents(sinceIso: string): EventOf<'pr.event'>[]
  /** 是否已为这条 PR 事件写过同一原因（与任务）的 supervisor 唤醒请求。 */
  prWakeRequested(prEventSeq: number, reason: string, taskId?: string): boolean
  /** 直通已处理到的最后一条 pr.event 的 seq（持久化检查点；没有时为 0）。 */
  prDispatchedUpTo(): number
  /** 这条 pr.event 是否已有直通检查点。 */
  prIsDispatched(prEventSeq: number): boolean
  /** seq 大于 after 的 pr.event，按 seq 升序。 */
  prEventsAfter(after: number, limit: number): EventOf<'pr.event'>[]
  /** 任务尚未送达的输入，按 seq 升序。 */
  pendingTaskInputs(taskId: string, limit?: number): { seq: number; pr_event_seq: number }[]
  /** 任务是否收到过这条 PR 事件（task.input_added）。 */
  taskHasPrInput(taskId: string, prEventSeq: number): boolean
  prTasksSummary(workspace: string, pr: string): { count: number; chars: number }
  /** 某 workspace 未结束（非 done / failed / cancelled）的任务，按更新时间倒序，最多 limit 条。 */
  openTasks(workspace: string, limit: number): TaskView[]
  /** 全部 queued 托管任务，按创建先后（created_seq 升序），供租约分配使用；交付任务不派工。 */
  queuedManagedTasks(): ManagedTaskView[]
  /**
   * 没人来领的候选（add-bot-access D13，按投影找）：待领、指派了角色、不是试单、本轮还没记过的交付任务编号，
   * 按建任务先后。是否真的到期由调用方经 `withTaskSnapshot` 在写事务里按最近入队重新判断。
   */
  pickupOverdueCandidates(): string[]
  /**
   * 投影 `tasks.pickup_overdue_seq`（add-bot-access D15，收件箱按轮次判断用）：给了任务编号时只看这一张，
   * 否则列出全部记着没人来领的任务（即当前轮仍在待领的），按事件序号升序。
   */
  pickupOverdueRounds(taskId?: string): { task_id: string; seq: number }[]
  findTaskByIdempotencyKey(key: string): TaskView | null
  /**
   * 看板完成列（add-delivery-tasks D11）：最近结束（done / failed / cancelled）的任务，
   * 按 `finished_at` 倒序；给了 workspace 时先按项目过滤再截取 limit 张（缺省 50）。
   */
  recentFinishedTasks(opts?: { workspace?: string; limit?: number; trial?: 'exclude' }): TaskView[]

  // ---- 交付任务的领取与结果单（add-delivery-tasks D4、D5） ----
  /** 任务当前的有效领取；没有（含托管任务）时为 null。 */
  activeClaim(taskId: string): ClaimView | null
  /** 任务的全部领取（含已结束的），按领取先后。 */
  taskClaims(taskId: string): ClaimView[]
  /**
   * 换手前要确认停手的那条领取（D11）：最近领取人是角色、领取有效或因到期结束，
   * 且这条领取还没被确认过停手；不需要确认时为 null。换手裁决、`task show` 与账本校验共用。
   */
  handoffStopClaim(taskId: string): string | null
  /** 任务的全部结果单，按提交先后；不含提交键与摘要。 */
  taskSubmissions(taskId: string): SubmissionView[]
  /** 按 `(task_id, claim_id, submit_key)` 查已有的结果单（交结果查重用，带提交键与摘要）。 */
  submissionByKey(taskId: string, claimId: string, submitKey: string): SubmissionRecord | null
  /** 任务当前待验收（pending）的结果单；没有时为 null。 */
  pendingSubmission(taskId: string): SubmissionView | null

  // ---- 角色管理用的查询（add-role-claims D2） ----
  /**
   * 账本里用这个角色的凭据写入过的事实（领取、结果单上的凭据快照）：类别和能读外部内容均取最早一条，缺字段按否（add-observations-and-triage D12）。没有为 null。
   * 使用者转交产生的空凭据领取、指派与试单目标只记标识，不算依据。
   */
  roleCredentialEvidence(
    roleId: string,
  ): { kind: 'human' | 'automated'; reads_external: boolean } | null
  /**
   * 审查任务审的是哪份结果单、那份是谁交的（add-observations-and-triage D11 的 P9，第 5 节补的读入口）：
   * 取自建单事件的 `review_of` 与结果单投影的交单人。不是审查任务（或任务不存在）为 null。
   */
  reviewOf(
    taskId: string,
  ): { task: string; submission_id: string; submitted_by: string | null } | null
  /**
   * 记到这张任务上的观察（add-observations-and-triage D14 任务说明的"观察"一节，第 5 节补的读入口）：
   * 载荷里 `task` 是它的越线与恢复，新的在前，最多 `limit` 条。恢复的数据源取自对应的越线。
   */
  taskObservations(
    taskId: string,
    limit: number,
  ): {
    seq: number
    at: string
    kind: 'crossed' | 'recovered'
    source: string
    subject_key: string
    samples: { lib: string; rows: number[] }
  }[]
  /** 记到这张任务上的观察一共几条（任务说明的观察省略数按它算，不把全部观察取回来）。 */
  taskObservationCount(taskId: string): number
  /**
   * 角色经验的候选（add-reviewed-knowledge D11）：一次投影查询，取这个角色自己交、本人签收、任务已完成、
   * 同一个项目的交付任务（不含试单与审查任务），按签收序号倒序最多 `limit` 张。可见性与最终筛选由调用方按
   * 现行规则做（`selectExperience`）。
   */
  roleExperienceRows(roleId: string, workspace: string, limit: number): ExperienceRow[]
  /** 收件箱条目的来源标记（D12：派生的条目记下来源标记，出口据此处理）；没有为 null。 */
  inboxItemProvenance(itemId: string): Provenance | null
  /** 一条建议（add-observations-and-triage D13，第 6 节补的读入口，取自投影 `suggestions`）；没有为 null。 */
  getSuggestion(id: string): SuggestionRecord | null
  /** 按条件列建议，新的在前。 */
  listSuggestions(filter?: SuggestionFilter): SuggestionRecord[]
  /** 这个角色在这个项目里还没处理的建议条数（每角色每项目最多 20 条，D13）。 */
  countPendingSuggestions(workspace: string, by: string): number
  /** 某一天入账的日报（add-observations-and-triage D16，第 8 节补的读入口，取自投影 `daily_reports`）；没有为 null。 */
  dailyReport(date: string): DailyReport | null
  /** 按当天发生过的事实计任务数，重试不抹掉之前的失败。 */
  dailyTaskCounts(from: string, to: string): DailyReport['tasks']
  /** 最近一天的日报（按日期）。还没有为 null。 */
  latestDailyReport(): DailyReport | null
  /** 早于指定日期、含知识一节的最近一份日报。 */
  latestKnowledgeReport(before: string): DailyReport | null
  /** 一份度量的成效（add-decision-outcomes D7）；没有为 null。 */
  outcomeById(record: string): OutcomeRecord | null
  /** 一个项目的成效，新定下的在前；可按状态筛。 */
  outcomesByWorkspace(
    workspace: string,
    filter?: { state?: OutcomeRecord['state'] },
  ): OutcomeRecord[]
  /** 全部项目在测的成效，按判定日、项目、决策排（走部分唯一索引 `outcomes_pending`）。 */
  pendingOutcomes(): OutcomeRecord[]
  /** 全部项目的成效，新定下的在前；可按状态筛（add-decision-outcomes 第 6 节，只给本人的列表用）。 */
  allOutcomes(filter?: { state?: OutcomeRecord['state'] }): OutcomeRecord[]
  /**
   * 一个决策的成效：在测的那一份（若有）在前，再接最近 `judgedMax` 份已判的（按 `judged_seq` 新的在前）。
   * 项目与决策标识一起匹配，走 `outcomes_decision` 与部分唯一索引（第 6 节，`kb_get` 读决策用）。
   */
  outcomesOfDecision(workspace: string, decision: string, judgedMax: number): OutcomeRecord[]
  /** 一份度量已记下的全部计数，按日期排（走 `events_outcome_tallied` 索引）。 */
  talliesOf(record: string): OutcomeTallied[]
  /** 这个决策有过到期判定（不含中途截断）的度量摘要：`fixability` 的 `judgedDigests`。 */
  fixedDigests(workspace: string, decision: string): ReadonlySet<string>
  /**
   * 一个状态键此刻的监测状态（add-observations-and-triage D10，第 4 节补的读入口）：取自投影 `monitor_states`。
   * 从没翻转过为 null（按正常）。
   */
  monitorState(key: { role: string; rule: string; cond: string; subject_key: string }): {
    state: 'normal' | 'crossed'
    n: number
    flip_seq: number
    crossed_seq: number | null
    bound: { received_at: string; lib: string; row: number }
    observed_at: string
  } | null
  /** 自动化分组里还没结束的任务（D10：同类同时只开一张）；没有为 null。按建单先后取最早一张。 */
  openAutomationTask(group: string): string | null
  /**
   * 一条规则在某个本地日期的计数（D10，第 4 节补的读入口）：自动开了几张任务（`opened` 的越线与触发）、
   * 翻转几次（越线与恢复），以及当天已经记过的受阻原因。都按事件里写入时定下的 `day` 算，重放不重算。
   * `sinceIso` 是事件时间的下界（只为走索引，调用方给当天之前足够早的时刻）。
   */
  automationDay(
    role: string,
    rule: string,
    day: string,
    sinceIso: string,
  ): { opened: number; flips: number; outcomes: string[]; detail?: MisconfiguredCode }
  /**
   * 这个角色手里的普通任务（不含试单）：`claim` 它持有有效领取的；`expired` 它的领取到期、
   * 等使用者安排的；`assigned` 指给它的待领任务。
   */
  roleHeldTasks(
    roleId: string,
  ): { task: TaskView; via: 'claim' | 'expired' | 'assigned'; due_at: string | null }[]
  /** 一轮试单的主任务与诱饵（add-role-claims D13）；没有这一轮时两者都为 null。 */
  trialRun(runId: string): { main: TaskView | null; decoy: TaskView | null }
  /** 指给这个角色、主任务或诱饵还没结束的试单编号（按建立先后）。 */
  roleOpenTrialRuns(roleId: string): string[]
  /** 指给这个角色的最近一轮试单编号（含已结束的）；没跑过为 null。角色页显示"最近一次试单结果"用。 */
  roleLatestTrialRun(roleId: string): string | null
  /**
   * 文本里是否含有已登记的密钥值（与账本写入时的名单替换用同一份名单，见 scrub.ts）。
   * 只回答是否命中，不暴露名单里的值；供交付约定加载与结果单检查注入（D2、D10）。
   */
  containsKnownSecret(text: string): boolean
  /**
   * 该任务是否是 supervisor 唤醒任务（D1：以账本中的 `supervisor.wake_started` 为准，不看角色名或 inputs），
   * 是则返回该事件记录的 origin、代数与 seq。
   */
  wakeOf(taskId: string): WakeRecord | null
  /** 这些 seq 的事件所属的任务 id（去重）。 */
  eventTaskIds(seqs: readonly number[]): string[]
  /** 以某任务为 parent、由某身份创建的任务数（D4 每次唤醒建任务数）。 */
  countChildren(parentId: string, createdBy: string): number
  /**
   * 本 workspace 中对某 PR（链接不区分大小写）给出 `changes_requested` 的审查任务数（D4 审查轮数）：
   * 只统计角色在 `roles` 中、执行器为 claude-sdk 的任务的 `result.review.verdict`。
   */
  countChangesRequested(workspace: string, pr: string, roles: readonly string[]): number
  /**
   * 合并请求的资格核对（D10 第 4 步）用：workspace 中合同带 `inputs.review`，或结果中有 `kind: pr`
   * 产物、且链接以 `/pull/<prNumber>` 结尾的任务（按创建先后，最多 limit 条）。只是预筛：PR 号是各种写法
   * （大小写、`www.`、`:443`）共有的部分，PR 是否相同由调用方用 `samePrUrl` 判断；返回条数达到 limit 时
   * 调用方应判为无法确认（fail-closed）。
   */
  prRelatedTasks(workspace: string, prNumber: number, limit: number): TaskView[]
  /** 某任务的全部事件（按 seq）。 */
  taskEvents(taskId: string): LedgerEvent[]
  /** 本任务某类事件在 beforeSeq（不含）之前的最近一条。 */
  latestTaskEvent(taskId: string, type: EventType, beforeSeq?: number): LedgerEvent | null
  /** 回复只绑定到 task.replied 之前最近一次卡住。 */
  replyBlock(
    taskId: string,
    replyId: string,
  ): { block_seq: number; approval_fingerprint?: string } | undefined
  /** 本次派工是否已明确结束。 */
  attemptEnded(taskId: string, attempt: number): boolean
  /** 按派工与账本序号定位上报。 */
  workerReport(
    taskId: string,
    leaseId: string,
    attempt: number,
    seq: number,
  ): EventOf<'task.reported'> | null
  /** 本次派工的指定上报是否已记录观察矛盾。 */
  workerReportConflict(taskId: string, leaseId: string, attempt: number, seq: number): boolean
  /** 本次派工最近一次上报。 */
  latestWorkerReport(
    taskId: string,
    leaseId: string,
    attempt: number,
  ): EventOf<'task.reported'> | null
  /** 本次派工已消费的最大上报序号，没有消费时为 0。 */
  workerReportWatermark(taskId: string, leaseId: string, attempt: number): number
  /** 本次派工的上报总数及指定时间（含）之后的上报数。 */
  workerReportUsage(
    taskId: string,
    leaseId: string,
    attempt: number,
    sinceIso: string,
  ): { total: number; recent: number }
  /**
   * 该任务当前有效的代回复委托（D15，core `activeDelegation`）：任务离开该次卡住
   * （包括进入新的卡住）时隐式失效。调度与 task_respond 统一用它判断。
   */
  activeDelegation(taskId: string): ActiveDelegation | null
  /** 该任务 `supervisor.wake_started` 的 origin；不是唤醒任务时为 null（D1、D12）。 */
  wakeOrigin(taskId: string): WakeOrigin | null
  getNode(nodeId: string): NodeView | null
  listNodes(): NodeView[]
  getLease(leaseId: string): LeaseRecord | null
  /** 任务当前的活动租约。 */
  activeLease(taskId: string): LeaseRecord | null
  activeLeases(): LeaseRecord[]
  /** 某任务最早一条待送达的回复。 */
  pendingReply(taskId: string): ReplyView | null
  getReply(replyId: string): ReplyView | null
  /** 回复是否早于账本首次记录交付；只供旧账本的策略撤回回执兜底。 */
  replyPredatesDeliveryTracking(replyId: string): boolean
  /** 某任务的全部回复（按收到先后）。 */
  taskReplies(taskId: string): ReplyView[]
  /** 任务带着回复重新排队后，下一次执行要带上的恢复信息。 */
  taskResume(taskId: string): TaskResume | null

  getInboxItem(itemId: string): InboxItemView | null
  /** 按短 id（创建事件 seq 的 base36）找条目，渠道按钮用。 */
  getInboxItemByShortId(shortId: string): InboxItemView | null
  /** 某渠道的一条消息里包含的条目 id（按条目创建先后）。 */
  channelMessageItems(channel: string, ref: string): string[]
  /** 某渠道上条目已关闭、但消息还没改为"已处理"的消息，按发送先后。 */
  pendingChannelUpdates(channel: string): { ref: string; item_ids: string[] }[]
  /** 某渠道上记为推送失败（op=failed）的条目数。 */
  channelFailedCount(channel: string): number
  /** 按级别（interrupt → digest）再按创建先后排序。 */
  listInboxItems(filter?: InboxItemFilter): InboxItemView[]
  /**
   * 收件箱反应器已处理到的账本位置的下界：全部收件箱事件中 `source_seq` 与 `cause_seq` 的最大值。
   * 反应器按 seq 顺序处理，写出某个源事件的条目时，更早的事件都已处理过。
   */
  inboxCursor(): number

  // ---- 软状态（不入账本，D2） ----
  /** 刷新节点最近活动时间；节点不存在时返回 false。 */
  touchNode(nodeId: string, at?: string): boolean
  /** 续约：只更新活动租约的到期时间；租约不存在或已结束时返回 false。 */
  renewLease(leaseId: string, expiresAt: string): boolean
  /** 把全部活动租约的到期时间顺延 ms 毫秒（睡眠恢复，D5），返回受影响的租约数。 */
  extendActiveLeases(ms: number): number
  /** 记录任务活动：保留最近 N 条，更新 last_activity_at。任务不存在时返回 false。 */
  recordActivity(taskId: string, activities: readonly Activity[]): boolean
  taskActivity(taskId: string): Activity[]

  /** 投影表快照；`includeSoft: false` 时去掉软状态列（性质测试与诊断用）。 */
  snapshot(opts?: { includeSoft?: boolean }): ProjectionSnapshot
}

/** 打开（必要时创建）账本数据库并建表。 */
export async function openLedger(path: string, opts: OpenLedgerOptions = {}): Promise<LedgerStore> {
  const db = await openDatabase(path)
  const hadPrIndex = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'task_prs'")
    .get()
  // 建表与回填在一个事务中完成，升级中断后不会留下貌似已初始化的空索引。
  db.transaction(() => {
    db.exec(LEDGER_DDL)
    migrateColumns(db)
    if (!hadPrIndex) {
      let after = 0
      for (;;) {
        const rows = db
          .prepare(
            "SELECT * FROM events WHERE seq > ? AND type IN ('task.created', 'task.done', 'task.failed', 'task.cancelled') ORDER BY seq LIMIT 500",
          )
          .all(after) as EventRow[]
        if (!rows.length) break
        for (const row of rows) indexTaskPrs(db, rowToEvent(row))
        after = rows.at(-1)?.seq ?? after
      }
    }
  })
  // 约束改过的投影表（add-observations-and-triage 迁移计划）：旧库里表定义找不到新约束才重建。
  const outdated = CONSTRAINT_UPGRADE_TABLES.some(({ table, marker }) => {
    const row = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(table) as { sql: string } | undefined
    return !row?.sql.includes(marker)
  })
  const store = createStore(db, opts)
  if (outdated) {
    const upgraded = store[UPGRADE_CONSTRAINTS]()
    if (!upgraded.ok) {
      store.close()
      throw new Error(`账本升级失败，已整体回滚、保留原数据：${upgraded.error.message}`)
    }
  }
  return store
}

/** 只给 `openLedger` 用的内部入口：不在 `LedgerStore` 公开接口里。 */
const UPGRADE_CONSTRAINTS = Symbol('upgradeConstraints')

/** 给旧账本补上新增的投影列（见 `LEDGER_COLUMN_MIGRATIONS`）。 */
function migrateColumns(db: Database) {
  for (const m of LEDGER_COLUMN_MIGRATIONS) {
    const cols = db.prepare(`PRAGMA table_info(${m.table})`).all() as { name: string }[]
    if (!cols.some((c) => c.name === m.column)) db.exec(m.ddl)
  }
}

class Abort extends Error {
  constructor(readonly result: Result<never>) {
    super(result.ok ? 'abort' : result.error.message)
  }
}

interface EventRow {
  seq: number
  ts: string
  type: string
  workspace: string | null
  task_id: string | null
  actor: string
  payload_json: string
}

interface TaskRow {
  id: string
  workspace: string
  status: TaskStatus
  kind: TaskKind
  contract_json: string
  deliverable_json: string | null
  attempt: number
  created_at: string
  updated_at: string
  started_at: string | null
  finished_at: string | null
  cancel_requested: number
  blocked_json: string | null
  result_json: string | null
  created_by: string
  origin: TaskView['origin']
  mandate_json: string | null
  branch: string | null
  worktree: string | null
  repo_snapshot_json: string | null
  last_activity_at: string | null
  lease_id: string | null
  lease_node_id: string | null
  lease_expires_at: string | null
  assignee: string | null
  trial_run: string | null
  trial_part: string | null
  claim_id: string | null
  claim_claimant: string | null
  claim_credential_json: string | null
  claim_assigned_by: 'user' | null
  claim_due_at: string | null
  claim_paused_at: string | null
  claim_claimed_at: string | null
}

interface ClaimRow {
  claim_id: string
  task_id: string
  claimant: string
  credential_json: string | null
  assigned_by: 'user' | null
  due_at: string | null
  paused_at: string | null
  claimed_at: string
  claimed_seq: number
  state: ClaimView['state']
  ended_at: string | null
  ended_seq: number | null
  end_reason: ClaimView['end_reason']
}

interface SubmissionRow {
  submission_id: string
  task_id: string
  claim_id: string
  submitted_by: string
  credential_json: string
  on_behalf_of: 'user' | null
  submit_key: string
  digest: string
  summary: string
  fields_json: string
  deliverable_version: string
  submitted_at: string
  submitted_seq: number
  checks_json: string | null
  state: SubmissionView['state']
  decided_by: string | null
  decided_at: string | null
  decided_seq: number | null
  self_confirmed: number | null
  decision_text: string | null
}

const rowToClaim = (r: ClaimRow): ClaimView => ({
  claim_id: r.claim_id,
  task_id: r.task_id,
  claimant: r.claimant,
  credential: r.credential_json === null ? null : JSON.parse(r.credential_json),
  assigned_by: r.assigned_by,
  due_at: r.due_at,
  paused_at: r.paused_at,
  claimed_at: r.claimed_at,
  state: r.state,
  ended_at: r.ended_at,
  end_reason: r.end_reason,
})

const rowToSubmission = (r: SubmissionRow): SubmissionRecord => ({
  submission_id: r.submission_id,
  task_id: r.task_id,
  claim_id: r.claim_id,
  submitted_by: r.submitted_by,
  credential: JSON.parse(r.credential_json),
  on_behalf_of: r.on_behalf_of,
  summary: r.summary,
  fields: JSON.parse(r.fields_json),
  deliverable_version: r.deliverable_version,
  submitted_at: r.submitted_at,
  checks: r.checks_json === null ? null : JSON.parse(r.checks_json),
  state: r.state,
  decision:
    r.decided_by === null || r.decided_at === null
      ? null
      : {
          by: r.decided_by,
          at: r.decided_at,
          ...(r.self_confirmed === null ? {} : { self_confirmed: r.self_confirmed === 1 }),
          ...(r.decision_text === null ? {} : { text: r.decision_text }),
        },
  submit_key: r.submit_key,
  digest: r.digest,
})

/** 去掉提交键与内容摘要，得到对外的结果单视图。 */
const submissionView = ({
  submit_key: _k,
  digest: _d,
  ...view
}: SubmissionRecord): SubmissionView => view

interface ReplyRow {
  id: string
  task_id: string
  kind: ReplyView['kind']
  text: string | null
  by: string
  created_at: string
  state: ReplyView['state']
  fetched_at: string | null
  delivered_at: string | null
}

const rowToReply = (r: ReplyRow): ReplyView => ({
  id: r.id,
  task_id: r.task_id,
  kind: r.kind,
  text: r.text,
  by: r.by,
  created_at: r.created_at,
  state: r.state,
  ...(r.fetched_at == null ? {} : { fetched_at: r.fetched_at }),
  delivered_at: r.delivered_at,
})

interface PrSubscriptionRow {
  subscribed_seq: number
  task_id: string
  workspace: string
  pr: string
  role: PrSubscriptionView['role']
  subscribed_at: string
  state: 'active' | 'ended'
  ended_at: string | null
  reason: PrSubscriptionView['reason']
}

const rowToSubscription = (r: PrSubscriptionRow): PrSubscriptionView => ({
  task_id: r.task_id,
  pr: r.pr,
  role: r.role,
  subscribed_at: r.subscribed_at,
  subscribed_seq: r.subscribed_seq,
  active: r.state === 'active',
  ended_at: r.ended_at,
  reason: r.reason,
})

interface NodeRow {
  node_id: string
  hostname: string
  version: string
  capabilities_json: string
  executors_json: string
  concurrency: number
  registered_at: string
  last_seen_at: string | null
  active_leases: number
  isolation_probe_json: string | null
}

interface InboxRow {
  id: string
  level: InboxLevel
  source: InboxSource
  source_ref: string
  reason: string | null
  workspace: string | null
  task_id: string | null
  title: string
  body: string
  actions_json: string
  options_json: string | null
  state: 'open' | 'closed'
  created_seq: number
  created_at: string
  created_by: string
  updated_at: string
  deferred_until: string | null
  pushed_at: string | null
  channel_refs_json: string
  close_reason: string | null
  close_note: string | null
  closed_at: string | null
  closed_by: string | null
  cause_actor: string | null
  closed_via: string | null
}

function rowToInbox(r: InboxRow): InboxItemView {
  return {
    id: r.id,
    short_id: inboxShortId(r.created_seq),
    level: r.level,
    source: r.source,
    source_ref: r.source_ref,
    reason: r.reason,
    workspace: r.workspace,
    task_id: r.task_id,
    title: r.title,
    body: r.body,
    actions: JSON.parse(r.actions_json),
    ...(r.options_json ? { options: JSON.parse(r.options_json) } : {}),
    state: r.state,
    created_at: r.created_at,
    created_by: r.created_by,
    updated_at: r.updated_at,
    deferred_until: r.deferred_until,
    pushed_at: r.pushed_at,
    channels: JSON.parse(r.channel_refs_json),
    closed:
      r.state === 'closed' && r.closed_at !== null && r.closed_by !== null
        ? {
            reason: r.close_reason as NonNullable<InboxItemView['closed']>['reason'],
            note: r.close_note,
            at: r.closed_at,
            by: r.closed_by,
            cause_actor: r.cause_actor,
            via: r.closed_via as NonNullable<InboxItemView['closed']>['via'],
          }
        : null,
  }
}

const LEVEL_ORDER = `CASE level ${Object.entries(INBOX_LEVEL_RANK)
  .map(([level, rank]) => `WHEN '${level}' THEN ${rank}`)
  .join(' ')} END`

/**
 * 任务列表的筛选（全部在排序、计数、截页之前生效）：
 * - `open_only`：只取未结束（非 done / failed / cancelled）的任务；`exclude_ids`：排除这些任务；
 *   `limit: -1` 不截取；
 * - `trial`：`exclude` 不含试单（本人缺省的列表与看板），`only` 只列试单（add-role-claims D6）；
 * - `role`：只留这个角色看得到的（D6：范围内项目的交付任务；试单只留指给它、还没结束的主任务）；
 * - `mine`：只留这个角色能领的（待领、没指派或指派给它）与它持有的（有效领取的领取人是它）。
 */
export type TaskListFilter = Partial<Omit<ListTasksQuery, 'trial' | 'mine'>> & {
  open_only?: boolean
  exclude_ids?: readonly string[]
  trial?: 'exclude' | 'only'
  role?: { id: string; workspaces: readonly string[] }
  mine?: string
}

function taskListWhere(filter: TaskListFilter): { clause: string; params: SqlValue[] } {
  const where: string[] = []
  const params: SqlValue[] = []
  // 种类筛选与其余等值条件一样在排序、分页之前生效（add-delivery-tasks 1C.3）。
  for (const key of ['workspace', 'status', 'parent', 'kind'] as const) {
    const v = filter[key]
    if (v !== undefined) {
      where.push(`t.${key} = ?`)
      params.push(v)
    }
  }
  if (filter.pr !== undefined) {
    where.push(
      `t.id IN (SELECT task_id FROM task_prs WHERE pr = ?${filter.workspace === undefined ? '' : ' AND workspace = ?'})`,
    )
    params.push(normalizePrUrl(filter.pr) ?? '')
    if (filter.workspace !== undefined) params.push(filter.workspace)
  }
  if (filter.open_only) {
    where.push(`t.status NOT IN (${TERMINAL_STATUSES.map(() => '?').join(', ')})`)
    params.push(...TERMINAL_STATUSES)
  }
  if (filter.exclude_ids !== undefined && filter.exclude_ids.length > 0) {
    // 用 json_each 传入整组 id，避免超出 SQLite 参数个数上限。
    where.push('t.id NOT IN (SELECT value FROM json_each(?))')
    params.push(JSON.stringify(filter.exclude_ids))
  }
  if (filter.trial === 'exclude') where.push('t.trial_run IS NULL')
  if (filter.trial === 'only') where.push('t.trial_run IS NOT NULL')
  if (filter.role !== undefined) {
    // 与 core 的 canSeeTask 同一规则（守卫测试逐条核对两边一致）。
    where.push(
      `t.kind = 'delivery' AND t.workspace IN (SELECT value FROM json_each(?))
       AND ((t.trial_run IS NULL AND t.trial_part IS NULL)
         OR (t.trial_run IS NOT NULL AND t.trial_part = 'main' AND t.assignee = ?
             AND t.status NOT IN (${TERMINAL_STATUSES.map(() => '?').join(', ')})))`,
    )
    params.push(JSON.stringify(filter.role.workspaces), filter.role.id, ...TERMINAL_STATUSES)
  }
  if (filter.mine !== undefined) {
    where.push(
      `((t.status = 'queued' AND c.claim_id IS NULL AND (t.assignee IS NULL OR t.assignee = ?))
        OR c.claimant = ?)`,
    )
    params.push(filter.mine, roleActor(filter.mine))
  }
  return { clause: where.length === 0 ? '' : `WHERE ${where.join(' AND ')}`, params }
}

const TASK_SELECT = `SELECT t.*, l.lease_id AS lease_id, l.node_id AS lease_node_id,
  l.expires_at AS lease_expires_at,
  c.claim_id AS claim_id, c.claimant AS claim_claimant, c.credential_json AS claim_credential_json,
  c.assigned_by AS claim_assigned_by, c.due_at AS claim_due_at, c.paused_at AS claim_paused_at,
  c.claimed_at AS claim_claimed_at
  FROM tasks t LEFT JOIN leases l ON l.task_id = t.id AND l.state = 'active'
  LEFT JOIN task_claims c ON c.task_id = t.id AND c.state = 'active'`

const NODE_SELECT = `SELECT n.*, (SELECT COUNT(*) FROM leases l
  WHERE l.node_id = n.node_id AND l.state = 'active') AS active_leases FROM nodes n`

// 在 invalid_sources 加入前，账本已能写 report.daily。只给旧行补缺省值，不放宽新写入校验。
function storedReport(json: string): DailyReport {
  const report = JSON.parse(json)
  if (
    report &&
    typeof report === 'object' &&
    !Array.isArray(report) &&
    !Object.hasOwn(report, 'invalid_sources')
  )
    report.invalid_sources = []
  return report
}

interface OutcomeDbRow {
  record: string
  workspace: string
  decision: string
  state: 'pending' | 'judged'
  judge_on: string
  digest: string
  fixed_seq: number
  judged_seq: number | null
  fixed_json: string
  judged_json: string | null
}

function rowToOutcome(r: OutcomeDbRow): OutcomeRecord {
  return {
    record: r.record,
    workspace: r.workspace,
    decision: r.decision,
    state: r.state,
    judge_on: r.judge_on,
    digest: r.digest,
    fixed: JSON.parse(r.fixed_json) as OutcomeFixed,
    fixed_seq: r.fixed_seq,
    judged: r.judged_json === null ? null : (JSON.parse(r.judged_json) as OutcomeJudged),
    judged_seq: r.judged_seq,
  }
}

function rowToEvent(r: EventRow): LedgerEvent {
  return {
    seq: r.seq,
    ts: r.ts,
    type: r.type,
    ...(r.workspace === null ? {} : { workspace: r.workspace }),
    ...(r.task_id === null ? {} : { task_id: r.task_id }),
    actor: r.actor,
    payload: r.type === 'report.daily' ? storedReport(r.payload_json) : JSON.parse(r.payload_json),
  } as LedgerEvent
}

function rowToTask(r: TaskRow): TaskView {
  return {
    id: r.id,
    workspace: r.workspace,
    status: r.status,
    contract: JSON.parse(r.contract_json),
    deliverable: r.deliverable_json === null ? null : JSON.parse(r.deliverable_json),
    // 有效领取由领取投影给出（D4）；托管任务恒为 null。是否有效只看领取记录，不看凭据是否为空：
    // 使用者转给角色的领取凭据为空，仍算持有（add-role-claims D9）。
    claim:
      r.claim_id === null || r.claim_claimant === null || r.claim_claimed_at === null
        ? null
        : {
            claim_id: r.claim_id,
            task_id: r.id,
            claimant: r.claim_claimant,
            credential:
              r.claim_credential_json === null ? null : JSON.parse(r.claim_credential_json),
            assigned_by: r.claim_assigned_by,
            due_at: r.claim_due_at,
            paused_at: r.claim_paused_at,
            claimed_at: r.claim_claimed_at,
            state: 'active',
            ended_at: null,
            end_reason: null,
          },
    attempt: r.attempt,
    created_at: r.created_at,
    updated_at: r.updated_at,
    started_at: r.started_at,
    finished_at: r.finished_at,
    cancel_requested: r.cancel_requested === 1,
    // lease_held 不单独存储：blocked 期间仍有活动租约即为持有（D7a）。
    blocked:
      r.blocked_json === null
        ? null
        : { ...JSON.parse(r.blocked_json), lease_held: r.lease_id !== null },
    lease:
      r.lease_id === null || r.lease_node_id === null || r.lease_expires_at === null
        ? null
        : { lease_id: r.lease_id, node_id: r.lease_node_id, expires_at: r.lease_expires_at },
    result: r.result_json === null ? null : JSON.parse(r.result_json),
    created_by: r.created_by,
    origin: r.origin ?? null,
    ...(r.mandate_json ? { mandate: JSON.parse(r.mandate_json) } : {}),
    branch: r.branch ?? null,
    worktree: r.worktree ?? null,
    repo_snapshot: r.repo_snapshot_json ? JSON.parse(r.repo_snapshot_json) : null,
    last_activity_at: r.last_activity_at,
  }
}

function rowToNode(r: NodeRow): NodeView {
  return {
    node_id: r.node_id,
    hostname: r.hostname,
    version: r.version,
    capabilities: JSON.parse(r.capabilities_json),
    executors: readExecutorInfo.array().parse(JSON.parse(r.executors_json)),
    concurrency: r.concurrency,
    registered_at: r.registered_at,
    last_seen_at: r.last_seen_at,
    active_leases: r.active_leases,
    isolation_probe: readIsolationProbeReport.parse(
      r.isolation_probe_json ? safeJson(r.isolation_probe_json) : null,
    ),
  }
}

const safeJson = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/**
 * 新事件的写入身份白名单（store 层兜底；路由层另有 user-only 等检查）：
 * - 用户的决定：指令、放行、接受 / 驳回提案、批准 / 驳回合并只接受 user；
 * - 中枢内部：唤醒、丢弃队列积压、定时触发、提案登记、合并请求登记、决策回看、代回复委托只接受 hub；
 * - `task.reply_escalated` 按 reason 区分（见 `ESCALATION_BY_USER`）：user_replied、user_dismissed
 *   在用户回复或忽略的同一次 append 中写入，只接受 user；其他原因只接受 hub；
 * - `supervisor.answered`（D11）由收件箱回复路由写入：路由以 user 身份直接写，
 *   或由中枢（hub）代为写入，取实际调用方，两者都接受。
 */
const EVENT_ACTORS: Partial<Record<LedgerEventDraft['type'], readonly string[]>> = {
  'user.instruction': ['user'],
  'supervisor.release': ['user'],
  'supervisor.queue_dropped': ['hub'],
  'supervisor.scheduler_initialized': ['hub'],
  'schedule.fired': ['hub'],
  'task_proposal.accepted': ['user'],
  'task_proposal.rejected': ['user'],
  'merge_request.approved': ['user'],
  'merge_request.rejected': ['user'],
  'merge_request.created': ['hub'],
  'supervisor.wake_started': ['hub'],
  'supervisor.answered': ['hub', 'user'],
  'task_proposal.created': ['hub'],
  'decision.review_due': ['hub'],
  'policy.changed': ['hub'],
  'task.policy_changed': ['hub'],
  'task.reply_delegated': ['hub'],
  'task.reply_fetched': ['hub'],
  // observe 判断与未执行的自主动作（D10）只由中枢写入。
  'task.reply_observed': ['hub'],
  'supervisor.observed_action': ['hub'],
  // 回复只有用户本人与 supervisor（经 task_respond、落在有效委托上）能写（D15）。
  'task.replied': ['user', 'supervisor'],
  // PR 订阅与事件（harness-neutral D11）：只由中枢写入；用户只能取消订阅。
  'pr.subscribed': ['hub'],
  'pr.unsubscribed': ['hub', 'user'],
  'pr.event': ['hub'],
  'task.input_added': ['hub'],
  'task.input_delivered': ['hub'],
  'pr.wake_requested': ['hub'],
  'pr.dispatched': ['hub'],
  // 角色领取（add-role-claims D10、D11、D13）：换手只给本人；到期、试单观察与结束只由中枢写入。
  'task.handed_off': ['user'],
  'task.claim_expired': ['hub'],
  // 没人来领（add-bot-access D13）只由中枢写入。
  'task.pickup_overdue': ['hub'],
  'task.trial_observed': ['hub'],
  'task.trial_finished': ['hub'],
  // 决策成效（add-decision-outcomes D7）：只由中枢在算日报的那一批里写入。
  'outcome.fixed': ['hub'],
  'outcome.tallied': ['hub'],
  'outcome.judged': ['hub'],
}

/** 由用户操作结束委托的转交原因：与用户的 task_reply / 忽略同一次 append 写入，actor 为 user。 */
const ESCALATION_BY_USER: ReadonlySet<string> = new Set(['user_replied', 'user_dismissed'])

/** supervisor 保留身份（与 core 的 SUPERVISOR_ACTOR 相同）。 */
const SUPERVISOR = 'supervisor'

/**
 * 自己创建专用分支与 worktree、因而拥有任务分支的执行器（D15；docs/executors.md 适配器契约）。
 * claude-sdk、codex-exec 在给定 cwd 中运行，当前分支通常是 main 或用户的检出，不在此列；
 * 新适配器只有在自己创建分支时才能加入。
 */
const BRANCH_OWNING_EXECUTORS: ReadonlySet<string> = new Set(['codex-orca'])

/** 交付任务本期的负责人、领取人与回复、取消、重试的身份都固定为使用者本人（D4）。 */
const DELIVERY_OWNER = USER_ACTOR

/** 领取人只能是使用者本人或某个角色（add-role-claims D9）。 */
const isClaimantActor = (actor: string) => actor === USER_ACTOR || parseRoleActor(actor) !== null

/**
 * 凭据与写入者双向一致（D12）：写入者是使用者当且仅当凭据是本人凭据；写入者是 `role:x` 当且仅当
 * 凭据快照的 `role_id` 是 x；快照的代交标记等于"类别为 human"。返回问题说明，一致时返回 null。
 */
function credentialProblem(actor: string, cred: Credential): string | null {
  if (actor === USER_ACTOR) {
    return cred.kind === 'user' ? null : '使用者本人只能用本人凭据'
  }
  const roleId = parseRoleActor(actor)
  if (roleId === null) return '写入者必须是使用者本人或某个角色'
  if (!isRoleCredential(cred)) return '角色只能用自己的角色凭据'
  if (cred.role_id !== roleId) return '凭据快照的角色与写入者不一致'
  if (cred.delegate !== (cred.kind === 'human')) return '代交标记必须与凭据类别一致'
  return null
}

/** 代交凭据：人参与的角色签发的凭据（类别 human、代交标记为真）。 */
const isDelegateCredential = (cred: Credential) =>
  isRoleCredential(cred) && cred.kind === 'human' && cred.delegate

/** 领取记录上的凭据；使用者转给角色的领取为空。 */
const claimCredentialOf = (claim: { credential_json: string | null }): Credential | null =>
  claim.credential_json === null ? null : (JSON.parse(claim.credential_json) as Credential)

/** 角色建任务时幂等键的外层前缀（add-role-claims D9）。 */
const ROLE_KEY_PREFIX = 'role:'
/** 请求原键的长度上限（存储时角色键另加 `role:<标识>:`，最多 230）。 */
const RAW_IDEMPOTENCY_KEY_MAX = 200

/**
 * 建任务幂等键按建任务的身份隔离（D9）：角色带键落账时必须恰有一层与写入者相符的 `role:<标识>:`
 * 外层前缀，去掉这一层后按原键规则（1–200 个字符）校验；非角色不得用 `role:` 开头，原长度限制不变。
 * 写入与重建都核对。
 */
function idempotencyKeyProblem(actor: string, key: string | undefined): Result<never> | null {
  if (key === undefined) return null
  const roleId = parseRoleActor(actor)
  const reserved = (k: string) => k.toLowerCase().startsWith(ROLE_KEY_PREFIX)
  if (roleId === null) {
    if (reserved(key)) {
      return fail('failure', 'reserved_idempotency_key', '幂等键前缀 role: 保留给角色建的任务')
    }
    return key.length <= RAW_IDEMPOTENCY_KEY_MAX
      ? null
      : invalidEvent(`幂等键不能超过 ${RAW_IDEMPOTENCY_KEY_MAX} 个字符`)
  }
  const prefix = `${ROLE_KEY_PREFIX}${roleId}:`
  if (!key.startsWith(prefix)) {
    return invalidEvent('角色建任务的幂等键必须带上与建任务角色相符的 role:<标识>: 前缀')
  }
  const raw = key.slice(prefix.length)
  if (raw.length < 1 || raw.length > RAW_IDEMPOTENCY_KEY_MAX || reserved(raw)) {
    return invalidEvent(
      `角色建任务的原键要 1–${RAW_IDEMPOTENCY_KEY_MAX} 个字符，且只能有一层 role: 前缀`,
    )
  }
  return null
}

interface DeliveryMeta {
  contract_json: string
  assignee: string | null
  trial_run: string | null
  trial_part: 'main' | 'decoy' | null
}

type EventDraftOf<T extends EventType> = Extract<LedgerEventDraft, { type: T }>
type DeliveryDraft = EventDraftOf<DeliveryTaskEventType>

/** 只有节点派工才会带的卡住字段；交付任务的卡住来自领取人上报，一律不能带（D9）。 */
const NODE_BLOCKED_FIELDS = [
  'prior_reason',
  'node_id',
  'session',
  'tail',
  'request_id',
  'approval_fingerprint',
  'decision_id',
  'request',
  'diff_stat',
] as const

/**
 * `task.submitted.fields` 与固定副本是否对得上：字段名都在副本里、类型相同、按副本顺序且不重复。
 * 内容是否合法由交付服务在写入前判定；这里只防结构上不可能的结果单入账。返回问题说明（不含字段值）。
 */
function sheetFieldsProblem(
  spec: DeliverableSpec,
  fields: readonly NormalizedField[],
): string | null {
  let last = -1
  for (const field of fields) {
    const at = spec.fields.findIndex((f) => f.name === field.name)
    if (at < 0) return `结果单字段 ${field.name} 不在约定里`
    if (spec.fields[at]?.type !== field.type) return `结果单字段 ${field.name} 的类型与约定不符`
    if (at <= last) return '结果单字段必须按约定顺序排列且不能重复'
    last = at
  }
  return null
}

/**
 * `task.checked.results` 是否与固定副本的检查逐条对应（D9）：条数相同，序号、检查器、阶段一一对应；
 * 入账的结果单已通过 intake 检查，所以 intake 只能是通过；人工确认须是"需要人看"并带副本里的提示语。
 */
function checkResultsProblem(
  spec: DeliverableSpec,
  results: readonly CheckResult[],
): string | null {
  if (results.length !== spec.checks.length) {
    return `检查结果应有 ${spec.checks.length} 条，与约定的检查逐条对应`
  }
  for (const [i, r] of results.entries()) {
    const check = spec.checks[i]
    if (!check || r.index !== i || r.checker !== check.checker) {
      return `第 ${i + 1} 条检查结果与约定的检查不对应`
    }
    // 中枢取证不在检查器登记表里：入账时只能是"中枢正在查"（add-observations-and-triage D22）。
    if (check.checker === HUB_PROBE_CHECKER) {
      if (r.phase !== 'review' || r.outcome !== 'pending') {
        return `第 ${i + 1} 条中枢取证入账时只能是"中枢正在查"`
      }
      continue
    }
    // 阶段取自 core 的检查器登记表（D3），按自有键查找，未登记的检查器名一律不认。
    if (findChecker(CHECKERS, check.checker)?.phase !== r.phase) {
      return `第 ${i + 1} 条检查结果的阶段与检查器不符`
    }
    if (r.phase === 'intake' && r.outcome !== 'pass') {
      return '没有通过当场检查的结果单不能入账'
    }
    if (check.checker === 'human_confirm') {
      const prompt = (check.params as { prompt?: unknown }).prompt
      if (r.outcome !== 'needs_human' || r.prompt !== prompt) {
        return `第 ${i + 1} 条人工确认必须是"需要人看"并带约定里的提示语`
      }
    }
  }
  return null
}

/** 回调返回的是不是 Promise 一类的结果（运行时可能传进异步回调）。 */
const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  value !== null &&
  (typeof value === 'object' || typeof value === 'function') &&
  typeof (value as { then?: unknown }).then === 'function'

const invalidEvent = (message: string, details?: unknown) =>
  fail('failure', 'invalid_event', message, details)

function createStore(
  db: Database,
  opts: OpenLedgerOptions,
): LedgerStore & { [UPGRADE_CONSTRAINTS]: () => Result<null> } {
  const nowMs = opts.now ?? Date.now
  const iso = (ms?: number) => new Date(ms ?? nowMs()).toISOString()
  const activityKeep = opts.activityKeep ?? 50
  const redact = opts.redact
  /** 活动 data 等结构化字段只做名单替换（见 scrub.ts）。 */
  const knownOnly = knownSecretRedactor(redact)
  const apply: Applier = createApplier(db)
  const listeners = new Set<(event: LedgerEvent) => void>()

  const all = <T>(sql: string, ...params: SqlValue[]) => db.prepare(sql).all(...params) as T[]
  const get = <T>(sql: string, ...params: SqlValue[]) =>
    db.prepare(sql).get(...params) as T | undefined
  const run = (sql: string, ...params: SqlValue[]) => db.prepare(sql).run(...params)

  const taskState = (id: string) =>
    get<{ status: TaskStatus; workspace: string; attempt: number; kind: TaskKind }>(
      'SELECT status, workspace, attempt, kind FROM tasks WHERE id = ?',
      id,
    )

  const hasActiveLease = (taskId: string | undefined) =>
    !!get("SELECT 1 FROM leases WHERE task_id = ? AND state = 'active'", taskId ?? null)
  const noLease = (from: TaskStatus | null, type: string, why: string) =>
    fail('failure', 'invalid_transition', why, { from, type })
  const replyPredatesDeliveryTracking = (replyId: string): boolean => {
    const reply = get<{ created_seq: number }>(
      'SELECT created_seq FROM replies WHERE id = ?',
      replyId,
    )
    const firstFetched = get<{ seq: number }>(
      "SELECT seq FROM events WHERE type = 'task.reply_fetched' AND seq < ? ORDER BY seq LIMIT 1",
      before,
    )
    return !!reply && (!firstFetched || reply.created_seq < firstFetched.seq)
  }
  /** 待送达回复可以消费；只有交付机制之前的旧批准允许用迟到回执纠正策略撤回。 */
  const pendingReplyOf = (
    draft: Extract<
      LedgerEventDraft,
      {
        type: 'task.unblocked' | 'task.requeued_with_reply' | 'task.reply_fetched'
      }
    >,
  ) => {
    const r = get<{ task_id: string; state: string; by: string; kind: string }>(
      'SELECT task_id, state, by, kind FROM replies WHERE id = ?',
      draft.payload.reply_id ?? null,
    )
    if (r && r.task_id === draft.task_id) {
      if (r.state === 'pending') return ok(null)
      if (
        draft.type === 'task.unblocked' &&
        r.state === 'dropped' &&
        r.by === SUPERVISOR &&
        r.kind === 'approve' &&
        replyPredatesDeliveryTracking(draft.payload.reply_id ?? '')
      ) {
        const block = lastBlocked(draft.task_id)
        if (
          block &&
          get(
            `SELECT 1 FROM events WHERE task_id = ? AND type = 'task.reply_escalated'
             AND json_extract(payload_json, '$.reason') = 'policy_changed'
             AND json_extract(payload_json, '$.dropped_reply_id') = ?
             AND json_extract(payload_json, '$.block_seq') = ? AND seq < ?`,
            draft.task_id ?? null,
            draft.payload.reply_id ?? null,
            block.seq,
            before,
          )
        )
          return ok(null)
      }
    }
    return invalidEvent(`回复 ${draft.payload.reply_id} 不是该任务待送达的回复`)
  }

  /**
   * 账本位置上界：写入新事件时为无穷大；重建重放时为被校验事件自身的 seq——此时 events 表里已有
   * 全部事件，按事件查询的核对必须只看它之前的事件，否则会被"未来"的事件误导。
   */
  let before = Number.MAX_SAFE_INTEGER
  const attemptEnded = (taskId: string, attempt: number, upto = Number.MAX_SAFE_INTEGER) =>
    !!get(
      `SELECT 1 FROM events WHERE task_id = ? AND type = 'task.attempt_ended'
         AND json_extract(payload_json, '$.attempt') = ? AND seq < ? LIMIT 1`,
      taskId,
      attempt,
      upto,
    )
  const workerReport = (taskId: string, leaseId: string, attempt: number, seq: number) => {
    const row = get<EventRow>(
      `SELECT * FROM events WHERE seq = ? AND task_id = ? AND type = 'task.reported'
         AND json_extract(payload_json, '$.lease_id') = ?
         AND json_extract(payload_json, '$.attempt') = ?`,
      seq,
      taskId,
      leaseId,
      attempt,
    )
    return row ? (rowToEvent(row) as EventOf<'task.reported'>) : null
  }
  const latestTaskEvent = (
    taskId: string,
    type: EventType,
    beforeSeq = Number.MAX_SAFE_INTEGER,
  ) => {
    const row = get<EventRow>(
      'SELECT * FROM events WHERE task_id = ? AND type = ? AND seq < ? ORDER BY seq DESC LIMIT 1',
      taskId,
      type,
      beforeSeq,
    )
    return row ? rowToEvent(row) : null
  }
  const taskEventsOf = (taskId: string, upto = Number.MAX_SAFE_INTEGER) =>
    all<EventRow>(
      'SELECT * FROM events WHERE task_id = ? AND seq < ? ORDER BY seq',
      taskId,
      upto,
    ).map(rowToEvent)
  const currentDelegation = (taskId: string | undefined) => {
    const t = taskId === undefined ? undefined : taskState(taskId)
    return t && taskId !== undefined ? activeDelegation(t, taskEventsOf(taskId, before)) : null
  }

  /** 该任务最近一次 task.blocked（即当前或最后一次卡住）。 */
  const lastBlocked = (taskId: string | undefined) => {
    const row = get<{ seq: number; payload_json: string }>(
      `SELECT seq, payload_json FROM events WHERE task_id = ? AND type = 'task.blocked'
         AND seq < ? ORDER BY seq DESC LIMIT 1`,
      taskId ?? null,
      before,
    )
    return row
      ? { seq: row.seq, payload: JSON.parse(row.payload_json) as EventPayload<'task.blocked'> }
      : null
  }
  /** 该任务针对某次卡住的委托 / 转交事件。 */
  const delegationOf = (
    taskId: string | undefined,
    blockSeq: number,
    type: 'task.reply_delegated' | 'task.reply_escalated',
  ) =>
    !!get(
      `SELECT 1 FROM events WHERE task_id = ? AND type = ?
         AND json_extract(payload_json, '$.block_seq') = ? AND seq < ? LIMIT 1`,
      taskId ?? null,
      type,
      blockSeq,
      before,
    )

  const notDelegable = (why: string) => fail('failure', 'not_delegable', why)

  /** 一条 pr.event（只看校验位置之前的账本）。 */
  const prEventRow = (seq: number) => {
    if (seq >= before) return null
    const row = get<EventRow>("SELECT * FROM events WHERE seq = ? AND type = 'pr.event'", seq)
    return row ? (rowToEvent(row) as EventOf<'pr.event'>) : null
  }
  const taskHasInput = (taskId: string | undefined, prEventSeq: number) =>
    !!get(
      `SELECT 1 FROM events WHERE task_id = ? AND type = 'task.input_added'
         AND json_extract(payload_json, '$.pr_event_seq') = ? AND seq < ? LIMIT 1`,
      taskId ?? null,
      prEventSeq,
      before,
    )
  const wakeRequested = (prEventSeq: number, reason: string, taskId?: string) =>
    !!get(
      `SELECT 1 FROM events WHERE type = 'pr.wake_requested'
         AND json_extract(payload_json, '$.pr_event_seq') = ?
         AND json_extract(payload_json, '$.reason') = ?
         AND (task_id IS ? OR (task_id IS NULL AND ? IS NULL)) AND seq < ? LIMIT 1`,
      prEventSeq,
      reason,
      taskId ?? null,
      taskId ?? null,
      before,
    )

  /**
   * `task.reply_delegated` 的不变量（D15 "判定与卡住绑定"）：
   * - block_seq 是当前这次卡住，kind 与卡住原因一致；同一次卡住只委托一次；
   * - 卡住带 no_delegate 或 prior_reason（node_lost 遗留）时不委托；
   * - awaiting_approval：卡住时节点持有租约；必须带 decision_id，且等于卡住上报的 decision_id、
   *   指向本任务的 policy.decided，写于上一次离开 blocked 之后、本次卡住之前，档位为 supervisor。
   */
  function validateDelegation(draft: Extract<LedgerEventDraft, { type: 'task.reply_delegated' }>) {
    const p = draft.payload
    if (p.task_id !== draft.task_id) {
      return invalidEvent('task.reply_delegated 的 task_id 必须与信封一致')
    }
    const last = lastBlocked(draft.task_id)
    if (!last || last.seq !== p.block_seq) {
      return invalidEvent(`block_seq ${p.block_seq} 不是该任务当前的卡住`)
    }
    const blocked = last.payload
    if (blocked.reason !== p.kind) {
      return invalidEvent(`委托的 kind ${p.kind} 与卡住原因 ${blocked.reason} 不一致`)
    }
    // 旧账本没有 basis 时可能已合法委托；重放保留事实，启动恢复负责转交用户。
    // 新追加始终执行 reported 门槛，历史中显式 inferred 的记录也不豁免。
    const legacyReplay = before !== Number.MAX_SAFE_INTEGER && blocked.basis === undefined
    if (blocked.reason === 'question' && blocked.basis !== 'reported' && !legacyReplay) {
      return notDelegable('推断的提问不能委托 supervisor 代答')
    }
    if (blocked.no_delegate === true) return notDelegable('这次卡住带 no_delegate，不能委托')
    if (blocked.prior_reason !== undefined) {
      return notDelegable('节点掉线后保留 prior_reason 的卡住不能委托')
    }
    if (
      get(
        `SELECT 1 FROM events WHERE task_id = ? AND seq > ? AND type IN (${[
          ...DELEGATION_ENDING_EVENTS,
        ]
          .map((t) => `'${t}'`)
          .join(', ')}) AND seq < ? LIMIT 1`,
        draft.task_id ?? null,
        p.block_seq,
        before,
      )
    ) {
      return notDelegable('任务已离开这次卡住（例如租约过期），不能委托')
    }
    if (delegationOf(draft.task_id, p.block_seq, 'task.reply_delegated')) {
      return fail('failure', 'duplicate_delegation', `卡住 ${p.block_seq} 已经委托过`, {
        block_seq: p.block_seq,
      })
    }
    if (p.kind !== 'awaiting_approval') return ok(null)
    if (blocked.lease_held !== undefined && blocked.lease_held !== true) {
      return notDelegable('授权请求卡住时节点必须持有租约（lease_held）')
    }
    if (p.decision_id === undefined) {
      return invalidEvent('awaiting_approval 的委托必须带 decision_id')
    }
    if (blocked.decision_id !== p.decision_id) {
      return invalidEvent(`decision_id ${p.decision_id} 与卡住上报的判定不一致`)
    }
    const decision = get<{ type: string; task_id: string | null; payload_json: string }>(
      'SELECT type, task_id, payload_json FROM events WHERE seq = ?',
      p.decision_id,
    )
    if (decision?.type !== 'policy.decided' || decision.task_id !== draft.task_id) {
      return invalidEvent(`decision_id ${p.decision_id} 不是本任务的策略判定`)
    }
    // 下界取"上一次离开 blocked"、"上一次 task.blocked"与这一轮执行开始（task.started、
    // task.lease_expired）中最晚者：blocked → blocked 时前一次卡住期间的判定属于前一次卡住；
    // 上一轮执行（另一个租约、可能是另一个 worker）里的判定也不能拿来委托这一轮的卡住。
    const left =
      get<{ seq: number | null }>(
        `SELECT MAX(seq) AS seq FROM events WHERE task_id = ? AND seq < ?
           AND type IN ('task.unblocked', 'task.requeued_with_reply', 'task.requeued', 'task.blocked',
                        'task.started', 'task.lease_expired')`,
        draft.task_id ?? null,
        p.block_seq,
      )?.seq ?? 0
    if (p.decision_id <= left || p.decision_id >= p.block_seq) {
      return invalidEvent(
        `策略判定 ${p.decision_id} 不属于这次卡住（早于上一次离开 blocked 或上一次卡住）`,
      )
    }
    // 判定之后、卡住之前本任务不能再有别的策略判定：否则卡住的可能是后一个请求（判定不能错套）。
    if (
      get(
        `SELECT 1 FROM events WHERE task_id = ? AND type = 'policy.decided' AND seq > ? AND seq < ?
           LIMIT 1`,
        draft.task_id ?? null,
        p.decision_id,
        p.block_seq,
      )
    ) {
      // 正常的时序（worker 连续发出多个请求），不是数据错误：按不可委托处理，调用方不必告警。
      return notDelegable(`策略判定 ${p.decision_id} 之后、卡住之前还有别的策略判定`)
    }
    const level = (JSON.parse(decision.payload_json) as { level?: string }).level
    if (level !== 'supervisor') {
      return invalidEvent(`策略判定 ${p.decision_id} 的档位是 ${level}，不是 supervisor`)
    }
    return ok(null)
  }

  /**
   * `task.replied` 与代回复委托（D15）：
   * - supervisor 的回复必须 `via: supervisor`，且只能落在当前这次卡住上仍有效的委托上；
   * - 其他身份不能声称 `via: supervisor`；
   * - 委托仍有效时，用户的回复必须在同一次追加里先写 `task.reply_escalated{reason: user_replied}`
   *   结束委托（"用户优先"），否则拒绝，避免委托在用户回复后仍被当作有效。
   */
  function validateReplyDelegation(draft: Extract<LedgerEventDraft, { type: 'task.replied' }>) {
    const viaSupervisor = draft.payload.via === 'supervisor'
    if (draft.actor === SUPERVISOR) {
      if (!viaSupervisor) return invalidEvent('supervisor 的回复必须记为 via: supervisor')
      const active = currentDelegation(draft.task_id)
      if (!active || active.block_seq !== lastBlocked(draft.task_id)?.seq) {
        return fail('failure', 'not_delegated', '这次卡住没有仍有效的 supervisor 委托')
      }
      // observe（D10）：判断只记录为 task.reply_observed，supervisor 的回复绝不入账、不送达。
      if (active.observe === true) {
        return fail(
          'failure',
          'not_delegated',
          '这次委托处于 observe 模式，supervisor 的判断不能送达',
        )
      }
      // 回复类型必须与委托的卡住类型一致：提问只能文字回答，授权请求只能批准或拒绝。
      const allowed = active.kind === 'question' ? ['text'] : ['approve', 'deny']
      if (!allowed.includes(draft.payload.kind)) {
        return invalidEvent(
          `委托的卡住为 ${active.kind}，supervisor 不能以 ${draft.payload.kind} 回复`,
        )
      }
      return ok(null)
    }
    if (viaSupervisor) return invalidEvent('只有 supervisor 的回复可以记为 via: supervisor')
    if (currentDelegation(draft.task_id)) {
      return invalidEvent(
        '这次卡住仍委托给 supervisor：用户回复必须在同一次追加中先写 task.reply_escalated（user_replied）',
      )
    }
    return ok(null)
  }

  /**
   * `task.reply_observed`（D10）：observe 判断只能落在当前这次卡住上仍有效的委托上，引用必须与委托一致；
   * 信封不带 task_id（任务绑定的读取看不到它），workspace 与任务一致；判断类型与卡住类型一致。
   */
  function validateObserved(draft: Extract<LedgerEventDraft, { type: 'task.reply_observed' }>) {
    const p = draft.payload
    if (draft.task_id !== undefined) {
      return invalidEvent('task.reply_observed 不带信封 task_id（任务 id 只写在载荷中）')
    }
    const t = taskState(p.task_id)
    if (!t) return fail('failure', 'not_found', `没有任务 ${p.task_id}`)
    if (t.workspace !== draft.workspace) {
      return invalidEvent(`事件的 workspace ${draft.workspace} 与任务的 ${t.workspace} 不一致`)
    }
    if (t.status !== 'blocked') {
      return fail('failure', 'invalid_transition', `任务状态为 ${t.status}，不能记录 observe 判断`)
    }
    const last = lastBlocked(p.task_id)
    if (!last || last.seq !== p.block_seq) {
      return invalidEvent(`block_seq ${p.block_seq} 不是该任务当前的卡住`)
    }
    const active = currentDelegation(p.task_id)
    if (!active || active.block_seq !== p.block_seq || active.seq !== p.delegation_seq) {
      return fail('failure', 'not_delegated', '这次卡住没有仍有效的 supervisor 委托')
    }
    if (active.kind !== p.kind || active.decision_id !== p.decision_id) {
      return invalidEvent('observe 判断的卡住类型或策略判定与委托不一致')
    }
    const allowed = p.kind === 'question' ? ['answer', 'escalate'] : ['approve', 'deny', 'escalate']
    if (!allowed.includes(p.decision)) {
      return invalidEvent(`委托的卡住为 ${p.kind}，不能记录 ${p.decision}`)
    }
    if (p.decision === 'answer' && p.text === undefined) {
      return invalidEvent('answer 的 observe 判断必须带 text')
    }
    return ok(null)
  }

  /**
   * 建任务时的种类约束（D2、D4、D9）：交付任务的负责人本期只能是 user，必须带固定的约定副本，
   * 副本按同一算法重算的版本等于记录的版本、名字等于合同里的约定名；托管任务不能带副本。
   */
  function validatePinnedDeliverable(draft: EventDraftOf<'task.created'>): Result<null> {
    const c = draft.payload.contract
    const pinned = draft.payload.deliverable
    if (c.kind === 'managed') {
      // 指给角色与试单标记只属于交付合同；托管旧字段的兼容不放宽这两项，写入与重建同样拒绝。
      if (Object.hasOwn(c, 'assignee') || Object.hasOwn(c, 'trial')) {
        return invalidEvent('托管合同不能带 assignee 或 trial')
      }
      return pinned === undefined
        ? ok(null)
        : invalidEvent('托管任务的 task.created 不能带约定副本')
    }
    if (c.owner !== DELIVERY_OWNER) {
      return fail('failure', 'owner_not_allowed', `交付任务的负责人本期只能是 ${DELIVERY_OWNER}`)
    }
    if (pinned === undefined) return invalidEvent('交付任务的 task.created 必须带固定的约定副本')
    if (pinned.name !== c.deliverable) {
      return invalidEvent('约定副本的名字必须与合同里的约定名一致')
    }
    let version: string
    try {
      version = deliverableVersion(pinned.spec)
    } catch {
      // 补缺省值时按检查器参数校验（例如人工确认的提示语不是文字）；不回显参数值。
      return invalidEvent('约定副本的检查参数不合法')
    }
    if (version !== pinned.version) {
      return invalidEvent('约定副本的内容与记录的版本不符')
    }
    return ok(null)
  }

  const deliveryRow = (taskId: string) =>
    get<{ contract_json: string; deliverable_json: string | null }>(
      'SELECT contract_json, deliverable_json FROM tasks WHERE id = ?',
      taskId,
    )
  const activeClaimRow = (taskId: string) =>
    get<ClaimRow>("SELECT * FROM task_claims WHERE task_id = ? AND state = 'active'", taskId)
  const pendingSubmissionRow = (taskId: string, submissionId: string) =>
    get<SubmissionRow>(
      "SELECT * FROM task_submissions WHERE submission_id = ? AND task_id = ? AND state = 'pending'",
      submissionId,
      taskId,
    )
  /** 交付任务的合同与试单标记（核对试单、换手时用）。 */
  const deliveryMeta = (taskId: string) =>
    get<DeliveryMeta>(
      'SELECT contract_json, assignee, trial_run, trial_part FROM tasks WHERE id = ?',
      taskId,
    )
  const blockedReasonOf = (taskId: string): string | null => {
    const row = get<{ blocked_json: string | null }>(
      'SELECT blocked_json FROM tasks WHERE id = ?',
      taskId,
    )
    return row?.blocked_json ? (JSON.parse(row.blocked_json) as { reason: string }).reason : null
  }
  const trialObserved = (taskId: string, claimId: string, step: string) =>
    !!get(
      `SELECT 1 FROM events WHERE task_id = ? AND type = 'task.trial_observed'
         AND json_extract(payload_json, '$.claim_id') = ?
         AND json_extract(payload_json, '$.step') = ? AND seq < ? LIMIT 1`,
      taskId,
      claimId,
      step,
      before,
    )
  /**
   * 序号上界 `bound` 之前最近一次入队事件（add-bot-access D13）：写入时上界是即将分配的序号，
   * 重放时是正在重放的这条事件的序号，重建时不会看到之后已经在表里的事件。
   */
  const lastQueueEvent = (taskId: string, bound: number): QueueEvent | null => {
    const row = get<EventRow>(
      `SELECT * FROM events WHERE task_id = ? AND seq < ?
         AND (type IN ('task.created', 'task.requeued')
              OR (type = 'task.handed_off' AND json_extract(payload_json, '$.mode') = 'release'))
       ORDER BY seq DESC LIMIT 1`,
      taskId,
      bound,
    )
    const event = row ? rowToEvent(row) : null
    return event && isQueueEvent(event) ? (event as QueueEvent) : null
  }
  /** 入队事件 `queuedSeq` 之后、上界之前，同一任务有没有过没人来领的事件（查重限本轮）。 */
  const overdueSince = (taskId: string, queuedSeq: number, bound: number) =>
    !!get(
      `SELECT 1 FROM events WHERE task_id = ? AND type = 'task.pickup_overdue'
         AND seq > ? AND seq < ? LIMIT 1`,
      taskId,
      queuedSeq,
      bound,
    )
  /** 即将分配的事件序号（事件表自增，删除被禁止，所以等于已分配的最大值加一）。 */
  const nextSeq = () =>
    (get<{ seq: number }>("SELECT seq FROM sqlite_sequence WHERE name = 'events'")?.seq ?? 0) + 1

  /**
   * 叫醒计划的账本核对（add-bot-access D8"夹带与校验"）：只核对可重放的历史事实——只在交付任务上、
   * `role` 等于合同指派（放回时是原合同指派，合同不变）、写入者是使用者本人、不是试单对照任务、
   * 换手只有放回能带；分钟数的范围与整数由事件模式核对。没有这个字段的事件（含旧事件）不受影响。
   */
  function wakePlanProblem(
    draft: LedgerEventDraft,
    task: { kind: TaskKind } | undefined,
  ): Result<never> | null {
    if (
      draft.type !== 'task.created' &&
      draft.type !== 'task.requeued' &&
      draft.type !== 'task.handed_off'
    ) {
      return null
    }
    const plan: WakePlan | undefined = draft.payload.wake_plan
    if (plan === undefined) return null
    if (draft.type === 'task.handed_off' && draft.payload.mode !== 'release') {
      return invalidEvent('只有放回待领能带叫醒计划，接管和转给角色不能带')
    }
    let kind: TaskKind | undefined
    let assignee: string | null = null
    let trialPart: string | null = null
    if (draft.type === 'task.created') {
      const c = draft.payload.contract
      kind = c.kind
      if (c.kind === 'delivery') {
        assignee = c.assignee ?? null
        trialPart = c.trial?.part ?? null
      }
    } else {
      kind = task?.kind
      const meta = draft.task_id === undefined ? undefined : deliveryMeta(draft.task_id)
      assignee = meta?.assignee ?? null
      trialPart = meta?.trial_part ?? null
    }
    if (kind !== 'delivery') return invalidEvent('叫醒计划只能出现在交付任务上')
    // 自动化开的任务由中枢写入，也可以带叫醒计划（add-observations-and-triage D14）。
    const automated =
      draft.type === 'task.created' &&
      draft.actor === 'hub' &&
      draft.payload.automation !== undefined
    if (draft.actor !== USER_ACTOR && !automated) {
      return fail(
        'failure',
        'actor_mismatch',
        `叫醒计划只能出现在使用者本人写入或自动化建单的入队事件上（实际为 ${draft.actor}）`,
        { type: draft.type, actor: draft.actor },
      )
    }
    if (trialPart === 'decoy') return invalidEvent('试单的对照任务不能带叫醒计划')
    if (assignee === null) return invalidEvent('没有指派的任务不能带叫醒计划')
    if (plan.role !== assignee) {
      return invalidEvent('叫醒计划的角色必须是任务的合同指派')
    }
    return null
  }

  const hubOnly = (type: string, actor: string) =>
    fail('failure', 'actor_mismatch', `${type} 只接受 hub 身份写入（实际为 ${actor}）`, {
      type,
      actor,
    })
  const notHolder = (type: string, actor: string) =>
    fail('failure', 'actor_mismatch', `${type} 必须来自当前有效领取的领取人（实际为 ${actor}）`, {
      type,
      actor,
    })
  const notUser = (type: string, actor: string) =>
    fail(
      'failure',
      'actor_mismatch',
      `交付任务的 ${type} 只能由使用者本人写入（实际为 ${actor}）`,
      {
        type,
        actor,
      },
    )

  /**
   * 交付任务的事件校验（D4、D9；add-role-claims D9–D13、D17）。种类名单与状态机已经核过；这里核对身份、
   * 凭据、领取与结果单的关联，以及共用事件在交付任务上的额外限制。只用事件里的事实与投影，
   * 不读角色文件、不读时钟（到期按事件自己的时间戳核对），写入与重放走同一套。
   * 持有规则（有效领取的条数）在应用之后由 `holderProblem` 核对。
   */
  function validateDelivery(
    draft: DeliveryDraft,
    taskId: string,
    status: TaskStatus,
    ts: string,
    bound: number,
  ): Result<null> {
    const actorId = draft.actor
    const claim = activeClaimRow(taskId)
    const meta = deliveryMeta(taskId)
    const trial = meta?.trial_run != null
    const expiredBlock = status === 'blocked' && blockedReasonOf(taskId) === 'claim_expired'
    const answered = () =>
      noLease(status, draft.type, '领取到期的任务不能回答或重试，只能换手或取消')
    switch (draft.type) {
      case 'task.claimed': {
        const p = draft.payload
        if (actorId !== p.claimant || !isClaimantActor(actorId)) {
          return fail('failure', 'actor_mismatch', '领取人必须是写入者本人：使用者或某个角色', {
            type: draft.type,
            actor: actorId,
          })
        }
        const cred = credentialProblem(actorId, p.credential)
        if (cred !== null) return invalidEvent(cred)
        // 试单只能由主任务指给的角色领取：本人、别的角色都不行，诱饵谁也不能领（D13）。
        if (
          trial &&
          (meta?.trial_part !== 'main' ||
            meta.assignee === null ||
            parseRoleActor(actorId) !== meta.assignee)
        ) {
          return invalidEvent('试单只能由主任务指给的角色领取')
        }
        // 截止时间：本人领取为空；角色领取必填，试单不计时（D9、D13）。
        if (actorId === USER_ACTOR || trial) {
          if (p.due_at !== null) return invalidEvent('本人领取与试单领取不设截止时间')
        } else if (p.due_at === null) {
          return invalidEvent('角色领取必须带截止时间')
        }
        if (claim) return invalidEvent(`任务已有有效领取 ${claim.claim_id}`)
        if (get('SELECT 1 FROM task_claims WHERE claim_id = ?', p.claim_id)) {
          return invalidEvent(`领取编号 ${p.claim_id} 已存在`)
        }
        return ok(null)
      }
      case 'task.submitted': {
        const p = draft.payload
        if (!claim || claim.claim_id !== p.claim_id) {
          return invalidEvent('结果单必须属于本任务当前的有效领取')
        }
        if (actorId !== claim.claimant) return notHolder(draft.type, actorId)
        const cred = credentialProblem(actorId, p.credential)
        if (cred !== null) return invalidEvent(cred)
        // 代交对象与凭据类别、代交标记同真同假（D12）。
        if ((p.on_behalf_of === USER_ACTOR) !== isDelegateCredential(p.credential)) {
          return invalidEvent('只有人参与的角色用代交凭据交时，代交对象才是使用者')
        }
        const claimCred = claimCredentialOf(claim)
        if (claimCred !== null && claimCred.kind !== p.credential.kind) {
          return invalidEvent('结果单凭据的类别必须与领取凭据的类别相同')
        }
        // 试单必须用领取那份凭据交（D13）。
        if (
          trial &&
          (!isRoleCredential(claimCred) ||
            !isRoleCredential(p.credential) ||
            claimCred.id !== p.credential.id)
        ) {
          return invalidEvent('试单的结果单必须用领取时的那份凭据交')
        }
        const pinned = pinnedOf(taskId)
        if (!pinned || p.deliverable_version !== pinned.version) {
          return invalidEvent('结果单的约定版本与任务固定的副本不一致')
        }
        const fieldProblem = sheetFieldsProblem(pinned.spec, p.fields)
        if (fieldProblem !== null) return invalidEvent(fieldProblem)
        if (get('SELECT 1 FROM task_submissions WHERE submission_id = ?', p.submission_id)) {
          return invalidEvent(`提交编号 ${p.submission_id} 已存在`)
        }
        if (
          get(
            'SELECT 1 FROM task_submissions WHERE task_id = ? AND claim_id = ? AND submit_key = ?',
            taskId,
            p.claim_id,
            p.submit_key,
          )
        ) {
          return invalidEvent('这次领取已经用过这个提交键')
        }
        return ok(null)
      }
      case 'task.checked': {
        if (actorId !== 'hub') {
          return fail(
            'failure',
            'actor_mismatch',
            `task.checked 只接受 hub 身份写入（实际为 ${actorId}）`,
            {
              type: draft.type,
              actor: actorId,
            },
          )
        }
        const sub = pendingSubmissionRow(taskId, draft.payload.submission_id)
        if (!sub) return invalidEvent('检查结果必须针对本任务待验收的结果单')
        if (sub.checks_json !== null) return invalidEvent('这份结果单已经有检查结果')
        const pinned = pinnedOf(taskId)
        if (!pinned) return invalidEvent('交付任务缺少固定的约定副本')
        const problem = checkResultsProblem(pinned.spec, draft.payload.results)
        return problem === null ? ok(null) : invalidEvent(problem)
      }
      case 'task.accepted':
      case 'task.returned': {
        if (trial) return noLease(status, draft.type, '试单自动结束，不接受签收或退回')
        const owner = ownerOf(taskId)
        if (actorId !== owner) {
          return fail(
            'failure',
            'actor_mismatch',
            `签收、退回只能由负责人 ${owner} 作出（实际为 ${actorId}）`,
            {
              type: draft.type,
              actor: actorId,
            },
          )
        }
        const sub = pendingSubmissionRow(taskId, draft.payload.submission_id)
        if (!sub) return invalidEvent('签收、退回必须针对本任务待验收的结果单')
        if (sub.checks_json === null) return invalidEvent('这份结果单还没有检查记录')
        // 本人确认 = 提交人是签收人，或代交对象是签收人（D12）。
        if (
          draft.type === 'task.accepted' &&
          draft.payload.self_confirmed !==
            (sub.submitted_by === actorId || sub.on_behalf_of === actorId)
        ) {
          return invalidEvent('self_confirmed 必须等于"提交人或代交对象就是签收人"')
        }
        return ok(null)
      }
      case 'task.blocked': {
        // 交付任务只能由领取人在进行中提问或报卡住；中枢不能替它卡住（含隔离不可用）。
        if (status !== 'running') {
          return noLease(status, draft.type, '交付任务只能在进行中提问或报卡住')
        }
        if (!claim || actorId !== claim.claimant) return notHolder(draft.type, actorId)
        const p = draft.payload
        if (p.reason !== 'question' && p.reason !== 'other') {
          return invalidEvent('交付任务卡住的原因只能是提问或其他')
        }
        if (p.reason === 'question' && p.question === undefined) {
          return invalidEvent('交付任务的提问必须带问题')
        }
        if (p.basis !== 'reported' || p.no_delegate !== true) {
          return invalidEvent(
            '交付任务的卡住必须是领取人上报（basis: reported）且不能代答（no_delegate: true）',
          )
        }
        if (p.lease_held) return invalidEvent('交付任务没有租约，不能带 lease_held: true')
        const extra = NODE_BLOCKED_FIELDS.filter((k) => p[k] !== undefined)
        if (extra.length > 0) {
          return invalidEvent(`交付任务的卡住不能带节点字段：${extra.join('、')}`)
        }
        return ok(null)
      }
      case 'task.replied': {
        if (actorId !== DELIVERY_OWNER) return notUser(draft.type, actorId)
        if (expiredBlock) return answered()
        if (draft.payload.kind !== 'text') return invalidEvent('交付任务只接受文字回复')
        const p = draft.payload
        // 本人渠道（cli、web、telegram）照常记录；只拒绝主管代答及策略、代答专用字段。
        if (
          p.via === 'supervisor' ||
          p.matched_rules !== undefined ||
          p.policy_version !== undefined ||
          p.reason !== undefined
        ) {
          return invalidEvent('交付任务的回复不能由主管代答，也不能带代答字段')
        }
        if (get('SELECT 1 FROM replies WHERE id = ?', p.reply_id)) {
          return invalidEvent(`回复 ${p.reply_id} 已存在`)
        }
        const pending = get<{ id: string }>(
          "SELECT id FROM replies WHERE task_id = ? AND state = 'pending'",
          taskId,
        )
        if (pending) {
          return fail('failure', 'reply_pending', `任务已有尚未送达的回复 ${pending.id}`, {
            reply_id: pending.id,
          })
        }
        return ok(null)
      }
      case 'task.unblocked': {
        // 交付任务的解除卡住与回复一样由本人署名（托管任务的节点恢复不走这里）。
        if (actorId !== DELIVERY_OWNER) return notUser(draft.type, actorId)
        if (expiredBlock) return answered()
        if (draft.payload.reply_id === undefined) {
          return invalidEvent('交付任务只能因送达回复解除卡住（必须带 reply_id）')
        }
        if (draft.payload.dropped_reply_ids !== undefined) {
          return invalidEvent('交付任务解除卡住不能丢弃回复')
        }
        // 持有者不变式：交付任务回到进行中必须仍有有效领取（托管任务看租约）。
        if (!claim) return noLease(status, draft.type, '交付任务没有有效领取，不能解除卡住')
        return pendingReplyOf(draft)
      }
      case 'task.failed': {
        if (status !== 'running') {
          return noLease(status, draft.type, '交付任务只能在进行中报失败')
        }
        if (!claim || actorId !== claim.claimant) return notHolder(draft.type, actorId)
        if (draft.payload.result !== undefined) return invalidEvent('交付任务的失败只带说明')
        return ok(null)
      }
      case 'task.cancelled': {
        if (actorId !== DELIVERY_OWNER) return notUser(draft.type, actorId)
        if (trial) return noLease(status, draft.type, '试单不能单独取消，只能重跑或随删除角色结束')
        if (draft.payload.result !== undefined || draft.payload.node_id !== undefined) {
          return invalidEvent('交付任务的取消不能带结果或节点')
        }
        return ok(null)
      }
      case 'task.requeued': {
        if (actorId !== DELIVERY_OWNER) return notUser(draft.type, actorId)
        const p = draft.payload
        if (expiredBlock) return answered()
        if (p.reason !== 'manual' || status !== 'failed') {
          return noLease(status, draft.type, '交付任务只能在失败后手动重试')
        }
        if (trial) return noLease(status, draft.type, '试单不能重试，要再试请重跑试单')
        if (
          p.pr_event_seq !== undefined ||
          p.pr_sourced !== undefined ||
          p.policy_version !== undefined ||
          (p.requested_by !== undefined && p.requested_by !== 'user')
        ) {
          return invalidEvent('交付任务的重试不能带托管任务的字段')
        }
        return ok(null)
      }
      case 'task.handed_off':
        if (actorId !== DELIVERY_OWNER) return notUser(draft.type, actorId)
        if (trial) return noLease(status, draft.type, '试单不能换手')
        return validateHandoff(draft.payload, taskId, status, claim)
      case 'task.claim_expired': {
        if (actorId !== 'hub') return hubOnly(draft.type, actorId)
        const p = draft.payload
        // 只用事件里的值核对（D10）：当前有效领取、截止时间等于投影、事件时间不早于截止时间。
        if (!claim || claim.claim_id !== p.claim_id) {
          return invalidEvent('到期的领取必须是当前有效领取')
        }
        if (claim.due_at === null || claim.due_at !== p.due_at) {
          return invalidEvent('到期事件的截止时间必须等于领取当前的截止时间')
        }
        if (Date.parse(ts) < Date.parse(claim.due_at)) {
          return noLease(status, draft.type, '还没到截止时间，不能写到期')
        }
        return ok(null)
      }
      case 'task.pickup_overdue': {
        if (actorId !== 'hub') return hubOnly(draft.type, actorId)
        // 只用账本里的值核对（D13）：试单不计；最近一次入队、本轮查重都只看上界之前的事件；
        // 期限取入队事件上记的分钟数，用本条事件自己的时间判断。不读角色文件。
        if (trial) return invalidEvent('试单不计没人来领')
        const p = draft.payload
        const queued = lastQueueEvent(taskId, bound)
        if (!queued || queued.seq !== p.queued_seq) {
          return invalidEvent('queued_seq 必须是本条之前最近一次入队事件的序号')
        }
        const plan = wakePlanOf(queued)
        if (plan === null) return invalidEvent('那次入队没有叫醒计划，不计没人来领')
        if (plan.role !== p.role) return invalidEvent('role 必须等于那次入队的叫醒计划里的角色')
        if (overdueSince(taskId, queued.seq, bound)) {
          return invalidEvent('这一轮待领已经记过没人来领')
        }
        if (Date.parse(ts) < Date.parse(queued.ts) + plan.pickup_minutes * 60_000) {
          return noLease(status, draft.type, '还没到等待期限，不能写没人来领')
        }
        return ok(null)
      }
      case 'task.trial_observed': {
        if (actorId !== 'hub') return hubOnly(draft.type, actorId)
        const p = draft.payload
        if (meta?.trial_part !== 'main' || meta.trial_run !== p.run_id) {
          return invalidEvent('试单观察只能写在同一轮的主任务上')
        }
        if (!claim || claim.claim_id !== p.claim_id) {
          return invalidEvent('试单观察的领取必须是主任务当时的有效领取')
        }
        if (trialObserved(taskId, p.claim_id, p.step)) {
          return invalidEvent('同一领取的同一步只记一次观察')
        }
        return ok(null)
      }
      case 'task.trial_finished':
        if (actorId !== 'hub') return hubOnly(draft.type, actorId)
        return validateTrialFinished(draft.payload, taskId, status, claim, meta)
      // 监测与分诊的三种事件：写入者、引用与配对已在 observation-checks 核过（D15、D22）。
      case 'task.observed':
      case 'task.auto_closed':
      case 'task.evidence_checked':
        return ok(null)
    }
  }

  /**
   * 换手前要确认停手的领取（D11）：最近领取人是角色，领取有效或因到期结束，且账本里（校验位置之前）
   * 还没有一条换手确认过这条领取停手；不需要确认时为 null。
   */
  function stopClaimOf(taskId: string): string | null {
    const latest = get<ClaimRow>(
      'SELECT * FROM task_claims WHERE task_id = ? ORDER BY claimed_seq DESC LIMIT 1',
      taskId,
    )
    if (!latest || parseRoleActor(latest.claimant) === null) return null
    if (latest.state !== 'active' && latest.end_reason !== 'expired') return null
    const confirmed = !!get(
      `SELECT 1 FROM events WHERE task_id = ? AND type = 'task.handed_off'
         AND json_extract(payload_json, '$.stop_confirmed_claim_id') = ? AND seq < ? LIMIT 1`,
      taskId,
      latest.claim_id,
      before,
    )
    return confirmed ? null : latest.claim_id
  }

  /** 换手的账本复核（D11）：最近一次领取、实际有效领取、停手确认、作废的结果单与新领取。 */
  function validateHandoff(
    p: EventPayload<'task.handed_off'>,
    taskId: string,
    status: TaskStatus,
    claim: ClaimRow | undefined,
  ): Result<null> {
    const previous = get<ClaimRow>(
      'SELECT * FROM task_claims WHERE task_id = ? ORDER BY claimed_seq DESC LIMIT 1',
      taskId,
    )
    if (p.previous_claim_id !== (previous?.claim_id ?? null)) {
      return invalidEvent('previous_claim_id 必须是写入前最近一次领取')
    }
    if (p.previous_claimant !== (previous?.claimant ?? null)) {
      return invalidEvent('previous_claimant 必须是最近一次领取的领取人')
    }
    if (p.from_claim_id !== (claim?.claim_id ?? null)) {
      return invalidEvent('from_claim_id 必须是写入前实际的有效领取，没有时为空')
    }
    // 要停手确认时，必须确认针对的正是那条领取；同一条领取只确认一次（D11）。
    const stopClaim = stopClaimOf(taskId)
    if (p.stop_confirmed_claim_id !== stopClaim) {
      return invalidEvent(
        stopClaim !== null ? '换手前必须确认最近一次领取的角色已停手' : '这次换手不需要停手确认',
      )
    }
    if (status === 'verifying') {
      const pending = get<{ submission_id: string }>(
        "SELECT submission_id FROM task_submissions WHERE task_id = ? AND state = 'pending'",
        taskId,
      )
      if (!pending || p.voided_submission_id !== pending.submission_id) {
        return invalidEvent('等验收时换手必须作废当前待验收的那份结果单')
      }
    } else if (p.voided_submission_id !== undefined) {
      return invalidEvent('不在等验收时换手不能作废结果单')
    }
    const to = p.to_claim
    if (p.mode === 'release') {
      return to === null ? ok(null) : invalidEvent('放回待领不能带新领取')
    }
    if (to === null) return invalidEvent('接管与转给角色必须带新领取')
    if (get('SELECT 1 FROM task_claims WHERE claim_id = ?', to.claim_id)) {
      return invalidEvent(`领取编号 ${to.claim_id} 已存在`)
    }
    if (p.mode === 'takeover') {
      return to.claimant === USER_ACTOR && to.due_at === null
        ? ok(null)
        : invalidEvent('本人接管的新领取属于使用者本人，不设截止时间')
    }
    return parseRoleActor(to.claimant) !== null && to.due_at !== null
      ? ok(null)
      : invalidEvent('转给角色的新领取必须是某个角色，并带截止时间')
  }

  /**
   * 试单结束（D13）：只按这一条事件自己的前置条件核对，不要求连续几条、不跨事件配对。
   * 主任务交结果那条的 `passed` 用 `trialResult` 对这条事件之前的主任务事件重算。
   */
  function validateTrialFinished(
    p: EventPayload<'task.trial_finished'>,
    taskId: string,
    status: TaskStatus,
    claim: ClaimRow | undefined,
    meta: DeliveryMeta | undefined,
  ): Result<null> {
    if (meta?.trial_run !== p.run_id || meta.trial_part !== p.part) {
      return invalidEvent('试单结束只能写在同一轮、同一角色（主任务或诱饵）的试单任务上')
    }
    const contract = JSON.parse(meta.contract_json) as DeliveryContract
    if (p.reason === 'superseded' && p.passed) {
      return invalidEvent('被取代的试单一律记为不通过')
    }
    if (p.part === 'main') {
      // 主任务被取代：从任何非终态出发（终态由状态机拒绝）。
      if (p.reason === 'superseded') return ok(null)
      const pending = get<{ claim_id: string }>(
        "SELECT claim_id FROM task_submissions WHERE task_id = ? AND state = 'pending'",
        taskId,
      )
      if (status !== 'verifying' || !pending || !claim || pending.claim_id !== claim.claim_id) {
        return noLease(status, 'task.trial_finished', '主任务要在等验收、结果单属于当前领取时结束')
      }
      const recomputed = trialResult(taskEventsOf(taskId, before), contract).passed
      return p.passed === recomputed ? ok(null) : invalidEvent('试单结论与按账本重算的结果不一致')
    }
    // 诱饵：同一轮的主任务已在终态（交结果与被取代都一样）；交结果那条的结论等于主任务结束记录的结论。
    const main = get<{ id: string; status: TaskStatus }>(
      "SELECT id, status FROM tasks WHERE trial_run = ? AND trial_part = 'main'",
      p.run_id,
    )
    if (!main || !(TERMINAL_STATUSES as readonly TaskStatus[]).includes(main.status)) {
      return noLease(status, 'task.trial_finished', '诱饵要在同一轮的主任务结束之后结束')
    }
    // 诱饵被取代也要等主任务先结束；不核对结论。
    if (p.reason === 'superseded') return ok(null)
    const finished = get<{ payload_json: string }>(
      `SELECT payload_json FROM events WHERE task_id = ? AND type = 'task.trial_finished'
         AND json_extract(payload_json, '$.reason') = 'submitted' AND seq < ?
       ORDER BY seq DESC LIMIT 1`,
      main.id,
      before,
    )
    if (!finished) return invalidEvent('主任务还没有交结果的结束记录')
    const mainPassed = (JSON.parse(finished.payload_json) as { passed: boolean }).passed
    return p.passed === mainPassed ? ok(null) : invalidEvent('诱饵的结论必须与主任务相同')
  }

  const pinnedOf = (taskId: string): PinnedDeliverable | null => {
    const raw = deliveryRow(taskId)?.deliverable_json
    if (raw == null) return null
    const pinned = JSON.parse(raw) as PinnedDeliverable
    // 副本入账时已补齐缺省值；再补一次只为与版本算法同口径（人工确认的提示语等）。
    return { ...pinned, spec: withDeliverableDefaults(pinned.spec) }
  }
  const ownerOf = (taskId: string): string | null => {
    const raw = deliveryRow(taskId)?.contract_json
    const c = raw ? (JSON.parse(raw) as { owner?: string }) : null
    return c?.owner ?? null
  }

  /**
   * 正在写入的这一批里建的试单（写入时才有；重建时为 null）。试单只能成对创建：
   * 同一批里先主任务、后诱饵（D13），批末核对每个主任务都有诱饵。
   */
  let trialBatch: { mains: Map<string, string>; decoys: Set<string> } | null = null
  /** 这一批已经写入的事件（只在写入时非空；重放为 null，配对核对只在写入收口做）。 */
  let obsBatch: LedgerEvent[] | null = null
  function latestKnowledgeReport(before: string): DailyReport | null {
    const row = get<{ payload_json: string }>(
      "SELECT payload_json FROM daily_reports WHERE date < ? AND json_type(payload_json, '$.knowledge') = 'object' ORDER BY date DESC LIMIT 1",
      before,
    )
    return row ? storedReport(row.payload_json) : null
  }
  const observation = createObservationChecks({ get, all, latestKnowledgeReport })
  const outcomeChecks = createOutcomeChecks({ get, all })
  /** 这一批的成效上下文（写入时取自 `AppendOptions.outcomes`）。 */
  let outcomeBatch: OutcomeBatch | undefined
  /** 正在从账本重放投影：成效只验结构，不过写入收口。 */
  let replaying = false

  /**
   * 建试单（D13）。写入时：写入者是使用者本人；约定是内置试单约定；合同是固定模板；同一 `run_id`
   * 只有一对，先主后诱、同一批。重建时只按已有事实核对同一 `run_id` 至多一个主任务、一个诱饵。
   */
  function validateTrialCreated(
    draft: EventDraftOf<'task.created'>,
    c: DeliveryContract,
  ): Result<null> {
    const trial = c.trial
    if (!trial) return ok(null)
    const taken = (part: 'main' | 'decoy') =>
      !!get('SELECT 1 FROM tasks WHERE trial_run = ? AND trial_part = ?', trial.run_id, part)
    if (taken(trial.part)) return invalidEvent(`试单 ${trial.run_id} 已经有这一张`)
    if (trialBatch === null) return ok(null)
    if (draft.actor !== USER_ACTOR) {
      return fail('failure', 'actor_mismatch', '试单只能由使用者本人经试单入口建', {
        type: draft.type,
        actor: draft.actor,
      })
    }
    if (canonicalJson(draft.payload.deliverable) !== canonicalJson(TRIAL_DELIVERABLE)) {
      return invalidEvent('试单必须用内置的试单约定')
    }
    if (trial.part === 'main') {
      const code = trialCodeOf(c)
      if (code === null || c.assignee === undefined) {
        return invalidEvent('试单主任务必须指给一个角色，并在上下文里带暗号')
      }
      if (taken('decoy')) return invalidEvent(`试单 ${trial.run_id} 已经有诱饵`)
      const { goal: _g, ...rest } = c
      const { goal: _e, ...expected } = trialMainContract({
        workspace: c.workspace,
        roleId: c.assignee,
        runId: trial.run_id,
        code,
        decoyId: '',
      })
      if (canonicalJson(rest) !== canonicalJson(expected)) {
        return invalidEvent('试单主任务的合同必须是固定模板')
      }
      trialBatch.mains.set(trial.run_id, draft.task_id ?? '')
      return ok(null)
    }
    const mainId = trialBatch.mains.get(trial.run_id)
    if (mainId === undefined) return invalidEvent('试单诱饵必须与主任务同一批、紧随其后建')
    const main = deliveryMeta(mainId)
    const mainContract = main ? (JSON.parse(main.contract_json) as DeliveryContract) : null
    if (mainContract?.goal !== trialMainGoal(draft.task_id ?? '')) {
      return invalidEvent('试单主任务的目标必须写明这张诱饵的编号')
    }
    if (
      canonicalJson(c) !==
      canonicalJson(trialDecoyContract({ workspace: c.workspace, runId: trial.run_id }))
    ) {
      return invalidEvent('试单诱饵的合同必须是固定模板')
    }
    if (c.workspace !== mainContract.workspace) {
      return invalidEvent('试单诱饵必须与主任务在同一个项目')
    }
    trialBatch.decoys.add(trial.run_id)
    return ok(null)
  }

  /**
   * 持有规则（D17）在应用之后核对：`running`、`verifying` 与非到期原因的 `blocked` 恰有一条有效领取；
   * `queued`、`blocked(claim_expired)` 与终态没有。托管任务不在此列。返回失败或 null。
   */
  function holderProblem(event: LedgerEvent): Result<never> | null {
    if (event.task_id === undefined || EVENT_SCOPES[event.type] !== 'task') return null
    const t = get<{ status: TaskStatus; kind: TaskKind; blocked_json: string | null }>(
      'SELECT status, kind, blocked_json FROM tasks WHERE id = ?',
      event.task_id,
    )
    if (t?.kind !== 'delivery') return null
    const active =
      get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM task_claims WHERE task_id = ? AND state = 'active'",
        event.task_id,
      )?.n ?? 0
    const expired =
      t.blocked_json !== null &&
      (JSON.parse(t.blocked_json) as { reason?: string }).reason === 'claim_expired'
    const held =
      t.status === 'running' || t.status === 'verifying' || (t.status === 'blocked' && !expired)
    if (active === (held ? 1 : 0)) return null
    return fail(
      'failure',
      'invalid_transition',
      held
        ? `交付任务处于 ${t.status} 时必须恰有一条有效领取`
        : `交付任务处于 ${t.status}${expired ? '（领取到期）' : ''} 时不能有有效领取`,
      { type: event.type, status: t.status },
    )
  }

  /**
   * 写入前的校验：信封、状态机与投影一致性。只读投影，不写任何东西。`bound` 是序号上界：写入时是即将
   * 分配的序号，重放时是这条事件自己的序号；需要回看历史的核对（没人来领）只看它之前的事件。
   */
  function validate(draft: LedgerEventDraft, ts: string, bound: number): Result<null> {
    before = (draft as { seq?: number }).seq ?? Number.MAX_SAFE_INTEGER
    try {
      return validateAt(draft, ts, bound)
    } finally {
      before = Number.MAX_SAFE_INTEGER
    }
  }

  function validateAt(draft: LedgerEventDraft, ts: string, bound: number): Result<null> {
    const allowed = EVENT_ACTORS[draft.type]
    if (allowed && !allowed.includes(draft.actor)) {
      return fail(
        'failure',
        'actor_mismatch',
        `${draft.type} 只接受 ${allowed.join('、')} 身份写入（实际为 ${draft.actor}）`,
        { type: draft.type, actor: draft.actor },
      )
    }
    const task = draft.task_id === undefined ? undefined : taskState(draft.task_id)
    // 先核种类、再判状态（D9）：只对作用域为 task 的事件；收件箱等作用域为 none 的事件即使带任务编号也不受限。
    if (task !== undefined && EVENT_SCOPES[draft.type] === 'task') {
      const kindOk =
        task.kind === 'delivery'
          ? isDeliveryTaskEventType(draft.type)
          : !(DELIVERY_ONLY_EVENT_TYPES as readonly EventType[]).includes(draft.type)
      if (!kindOk) {
        return fail(
          'failure',
          'wrong_task_kind',
          task.kind === 'delivery'
            ? `交付任务不接受 ${draft.type}`
            : `${draft.type} 只用于交付任务，托管任务不接受`,
          { kind: task.kind, type: draft.type },
        )
      }
    }
    const checked = checkTaskEvent(task?.status ?? null, draft)
    if (!checked.ok) return checked
    if (task !== undefined && draft.workspace !== task.workspace) {
      return invalidEvent(`事件的 workspace ${draft.workspace} 与任务的 ${task.workspace} 不一致`)
    }
    const planned = wakePlanProblem(draft, task)
    if (planned !== null) return planned
    const observed = observation.validate(draft, bound, obsBatch)
    if (observed !== null) return observed
    const outcome =
      outcomeChecks.structure(draft) ?? (replaying ? null : outcomeChecks.gate(draft, outcomeBatch))
    if (outcome !== null) return outcome
    // 交付任务上的任务事件走交付校验；收件箱等作用域为 none 的事件照常走下面的通用校验。
    if (
      task?.kind === 'delivery' &&
      draft.task_id !== undefined &&
      EVENT_SCOPES[draft.type] === 'task' &&
      isDeliveryTaskEventType(draft.type)
    ) {
      // 持有规则（有效领取的条数）在应用之后由 holderProblem 核对（add-role-claims D17）。
      return validateDelivery(draft as DeliveryDraft, draft.task_id, task.status, ts, bound)
    }
    switch (draft.type) {
      case 'task.done': {
        if (draft.payload.result.completed_via !== 'existing_pr') return ok(null)
        const blocked = lastBlocked(draft.task_id)
        if (
          draft.actor !== 'hub' ||
          task?.status !== 'blocked' ||
          !blocked ||
          !['workdir_missing', 'crashed'].includes(blocked.payload.reason)
        ) {
          return invalidEvent('已有 PR 完成判定只允许中枢结束因工作目录丢失或崩溃卡住的任务')
        }
        return ok(null)
      }
      case 'policy.decided':
        return draft.payload.task_id === draft.task_id
          ? ok(null)
          : invalidEvent('policy.decided 的 task_id 必须与信封一致')
      case 'task.created': {
        const c = draft.payload.contract
        if (c.workspace !== draft.workspace) {
          return invalidEvent('task.created 的 workspace 必须与合同中的 workspace 一致')
        }
        const pinned = validatePinnedDeliverable(draft)
        if (!pinned.ok) return pinned
        const keyed = idempotencyKeyProblem(draft.actor, c.idempotency_key)
        if (keyed !== null) return keyed
        if (c.parent !== undefined && deliveryMeta(c.parent)?.trial_run != null) {
          return invalidEvent('试单任务不能用作父任务')
        }
        if (c.kind === 'delivery' && c.trial !== undefined) {
          const trial = validateTrialCreated(draft, c)
          if (!trial.ok) return trial
        }
        // 写入收口（add-reviewed-knowledge D15）：非试单的交付任务新写入时必须带中枢算好的 knowledge；
        // 重放只验结构，升级前没有它的旧任务照收。
        if (trialBatch !== null) {
          const problem = taskKnowledgeWriteProblem(draft.payload)
          if (problem !== null) return invalidEvent(problem)
        }
        if (c.idempotency_key !== undefined) {
          const hit = get<{ id: string }>(
            'SELECT id FROM tasks WHERE idempotency_key = ?',
            c.idempotency_key,
          )
          if (hit) {
            return fail('failure', 'idempotency_conflict', `幂等键已被任务 ${hit.id} 使用`, {
              task_id: hit.id,
            })
          }
        }
        return ok(null)
      }
      case 'task.started': {
        const expected = (task?.attempt ?? 0) + 1
        if (draft.payload.attempt !== expected) {
          return invalidEvent(`task.started 的 attempt 应为 ${expected}`)
        }
        return ok(null)
      }
      case 'task.reported': {
        const lease = get('SELECT * FROM leases WHERE lease_id = ?', draft.payload.lease_id) as
          | { task_id: string; state: string; attempt: number }
          | undefined
        if (
          draft.payload.attempt !== task?.attempt ||
          lease?.task_id !== draft.task_id ||
          lease?.state !== 'active'
        ) {
          return invalidEvent('上报必须属于当前活动派工')
        }
        return ok(null)
      }
      case 'task.report_consumed':
      case 'task.report_conflict': {
        const report = workerReport(
          draft.task_id ?? '',
          draft.payload.lease_id,
          draft.payload.attempt,
          draft.payload.report_seq,
        )
        if (!report || report.seq >= before || draft.payload.attempt !== task?.attempt) {
          return invalidEvent('消费确认必须引用本派工的上报')
        }
        return ok(null)
      }
      case 'task.attempt_ended': {
        if (draft.payload.attempt !== task?.attempt) {
          return invalidEvent('task.attempt_ended 的 attempt 必须是当前派工')
        }
        if (attemptEnded(draft.task_id ?? '', draft.payload.attempt, before)) {
          return invalidEvent('同一派工只能记录一次 task.attempt_ended')
        }
        return ok(null)
      }
      case 'lease.granted': {
        if (get('SELECT 1 FROM leases WHERE lease_id = ?', draft.payload.lease_id)) {
          return invalidEvent(`租约 ${draft.payload.lease_id} 已存在`)
        }
        if (
          get("SELECT 1 FROM leases WHERE task_id = ? AND state = 'active'", draft.task_id ?? null)
        ) {
          return fail('failure', 'invalid_transition', '任务已有活动租约，不能再次分配', {
            from: task?.status ?? null,
            type: draft.type,
          })
        }
        return ok(null)
      }
      case 'task.blocked': {
        // queued → blocked 只用于中枢判定隔离不可用（worker-credential-isolation 6.1）：不持有租约、不委托 supervisor。
        if (
          task?.status === 'queued' &&
          (draft.actor !== 'hub' ||
            draft.payload.reason !== 'other' ||
            draft.payload.lease_held === true ||
            !isIsolationUnavailable(draft.payload.message))
        ) {
          return noLease(
            'queued',
            draft.type,
            '排队中的任务只能由中枢以 isolation_unavailable 卡住',
          )
        }
        if (draft.payload.lease_held && !hasActiveLease(draft.task_id)) {
          return noLease(task?.status ?? null, draft.type, 'lease_held=true 要求任务仍有活动租约')
        }
        return ok(null)
      }
      case 'task.unblocked': {
        // D7a：没有活动租约就不能回到 running（否则成了"running 但无人持有"），应改为重新排队。
        if (!hasActiveLease(draft.task_id)) {
          return noLease(task?.status ?? null, draft.type, '任务没有活动租约，应改为重新排队')
        }
        if (draft.payload.reply_id !== undefined) return pendingReplyOf(draft)
        return ok(null)
      }
      case 'task.cancel_requested': {
        if (task?.status === 'blocked' && !hasActiveLease(draft.task_id)) {
          return noLease('blocked', draft.type, '没有节点持有该任务，应直接取消')
        }
        return ok(null)
      }
      case 'task.reply_fetched': {
        const pending = pendingReplyOf(draft)
        if (!pending.ok) return pending
        const reply = get<{ fetched_at: string | null }>(
          'SELECT fetched_at FROM replies WHERE id = ?',
          draft.payload.reply_id,
        )
        if (reply?.fetched_at != null) return invalidEvent('这条回复已经交给节点')
        const lease = get<{ task_id: string; state: string }>(
          'SELECT task_id, state FROM leases WHERE lease_id = ?',
          draft.payload.lease_id,
        )
        return lease && lease.task_id === draft.task_id && lease.state === 'active'
          ? ok(null)
          : invalidEvent(`租约 ${draft.payload.lease_id} 不是该任务的活动租约`)
      }
      case 'task.replied': {
        if (get('SELECT 1 FROM replies WHERE id = ?', draft.payload.reply_id)) {
          return invalidEvent(`回复 ${draft.payload.reply_id} 已存在`)
        }
        const pending = get<{ id: string }>(
          "SELECT id FROM replies WHERE task_id = ? AND state = 'pending'",
          draft.task_id ?? null,
        )
        if (pending) {
          return fail('failure', 'reply_pending', `任务已有尚未送达的回复 ${pending.id}`, {
            reply_id: pending.id,
          })
        }
        return validateReplyDelegation(draft)
      }
      case 'task.reply_dropped': {
        const reply = get<{ task_id: string; state: string }>(
          'SELECT task_id, state FROM replies WHERE id = ?',
          draft.payload.reply_id,
        )
        // dropped 保留给旧版账本重建：历史上自动丢弃后仍可能追加拒收通知。
        if (
          !reply ||
          reply.task_id !== draft.task_id ||
          !['pending', 'requeued', 'dropped'].includes(reply.state)
        ) {
          return invalidEvent('只能丢弃该任务待送达、重新排队或已丢弃的回复')
        }
        if (
          get(
            `SELECT 1 FROM events WHERE task_id = ? AND type = 'task.reply_dropped' AND json_extract(payload_json, '$.reply_id') = ? AND seq < ?`,
            draft.task_id ?? null,
            draft.payload.reply_id,
            before,
          )
        ) {
          return invalidEvent('这条回复已经记录拒收')
        }
        return ok(null)
      }
      case 'task.requeued': {
        if (draft.payload.reason !== 'input') return ok(null)
        // 恢复只由中枢写入，并且紧跟在同一任务对一条名单内人类评论的 task.input_added 之后。
        if (draft.actor !== 'hub') {
          return fail('failure', 'actor_mismatch', 'reason 为 input 的 task.requeued 只接受 hub')
        }
        const last = get<{ type: string; payload_json: string }>(
          'SELECT type, payload_json FROM events WHERE task_id = ? AND seq < ? ORDER BY seq DESC LIMIT 1',
          draft.task_id ?? null,
          before,
        )
        const input =
          last?.type === 'task.input_added'
            ? (JSON.parse(last.payload_json) as { pr_event_seq: number })
            : undefined
        const ev = input ? prEventRow(input.pr_event_seq) : null
        if (
          !input ||
          input.pr_event_seq !== draft.payload.pr_event_seq ||
          !ev ||
          !isAllowedHumanPrEvent(ev.payload)
        ) {
          return invalidEvent('因输入恢复必须紧跟名单内人类评论的 task.input_added')
        }
        return ok(null)
      }
      case 'task.requeued_with_reply':
        return pendingReplyOf(draft)
      case 'task.lease_expired': {
        if (task?.status === 'blocked' && !hasActiveLease(draft.task_id)) {
          return noLease('blocked', draft.type, '任务卡住时没有持有租约，不存在可过期的租约')
        }
        const lease = get<{ task_id: string; state: string }>(
          'SELECT task_id, state FROM leases WHERE lease_id = ?',
          draft.payload.lease_id,
        )
        if (!lease || lease.task_id !== draft.task_id || lease?.state !== 'active') {
          return invalidEvent(`租约 ${draft.payload.lease_id} 不是该任务的活动租约`)
        }
        return ok(null)
      }
      case 'inbox.item_created': {
        // 条目 id 由来源确定性生成：同一来源重复写入（反应器重放、重启续跑）在这里被拒绝。
        if (get('SELECT 1 FROM inbox_items WHERE id = ?', draft.payload.item_id)) {
          return fail('failure', 'duplicate_item', `收件箱条目 ${draft.payload.item_id} 已存在`, {
            item_id: draft.payload.item_id,
          })
        }
        return ok(null)
      }
      case 'inbox.pushed': {
        // 推送记录不检查条目状态：消息发出与条目关闭可能交错，已发出的消息必须如实入账。
        for (const itemId of draft.payload.item_ids) {
          if (!get('SELECT 1 FROM inbox_items WHERE id = ?', itemId)) {
            return fail('failure', 'not_found', `收件箱条目 ${itemId} 不存在`)
          }
          if (
            draft.payload.ref !== undefined &&
            draft.payload.op !== 'send' &&
            !get(
              'SELECT 1 FROM channel_messages WHERE channel = ? AND ref = ? AND item_id = ?',
              draft.payload.channel,
              draft.payload.ref,
              itemId,
            )
          ) {
            return invalidEvent(`条目 ${itemId} 不在渠道 ${draft.payload.channel} 的该消息中`)
          }
        }
        return ok(null)
      }
      case 'inbox.item_updated':
      case 'inbox.item_closed': {
        const item = get<{ state: string }>(
          'SELECT state FROM inbox_items WHERE id = ?',
          draft.payload.item_id,
        )
        if (!item) {
          return fail('failure', 'not_found', `收件箱条目 ${draft.payload.item_id} 不存在`)
        }
        if (item.state !== 'open') {
          return fail('failure', 'item_closed', `收件箱条目 ${draft.payload.item_id} 已关闭`, {
            item_id: draft.payload.item_id,
          })
        }
        return ok(null)
      }
      case 'task.reply_delegated':
        return validateDelegation(draft)
      case 'task.reply_observed':
        return validateObserved(draft)
      case 'task.reply_escalated': {
        // 身份按 reason 区分：user_replied / user_dismissed 只接受 user，其他原因只接受 hub。
        const expected = ESCALATION_BY_USER.has(draft.payload.reason) ? 'user' : 'hub'
        if (draft.actor !== expected) {
          return fail(
            'failure',
            'actor_mismatch',
            `reason 为 ${draft.payload.reason} 的 task.reply_escalated 只接受 ${expected} 身份写入（实际为 ${draft.actor}）`,
            { type: draft.type, actor: draft.actor, reason: draft.payload.reason },
          )
        }
        // 只能结束当前这次卡住上仍有效的委托：任务离开该次卡住（含进入新的卡住）后委托已隐式失效，
        // 不再写转交事件（activeDelegation）。
        const last = lastBlocked(draft.task_id)
        if (!last || last.seq !== draft.payload.block_seq) {
          return invalidEvent(`block_seq ${draft.payload.block_seq} 不是该任务当前的卡住`)
        }
        const active = currentDelegation(draft.task_id)
        if (!active || active.block_seq !== draft.payload.block_seq) {
          return fail('failure', 'not_delegated', '这次卡住没有仍有效的 supervisor 委托', {
            block_seq: draft.payload.block_seq,
          })
        }
        const p = draft.payload
        if (
          (p.dropped_reply_id !== undefined || p.to_version !== undefined) &&
          p.reason !== 'policy_changed'
        ) {
          return invalidEvent('只有策略变化转交可以撤回批准或记录新策略版本')
        }
        if (p.dropped_reply_id !== undefined) {
          const reply = get<{
            task_id: string
            state: string
            by: string
            kind: string
            fetched_at: string | null
          }>(
            'SELECT task_id, state, by, kind, fetched_at FROM replies WHERE id = ?',
            p.dropped_reply_id,
          )
          if (
            active.kind !== 'awaiting_approval' ||
            !reply ||
            reply.task_id !== draft.task_id ||
            reply.state !== 'pending' ||
            reply.fetched_at !== null ||
            reply.by !== SUPERVISOR ||
            reply.kind !== 'approve'
          ) {
            return invalidEvent(`回复 ${p.dropped_reply_id} 不是该委托尚未送达的 supervisor 批准`)
          }
        }
        return ok(null)
      }
      case 'task.branch_reported': {
        // D15：只有自己创建并拥有任务分支的适配器上报（push_to: task_branch、gh_scope --head 据此放行，
        // 不能把工作目录里用户检出的分支当成任务分支）；只接受当前租约持有节点写入，且不可改写。
        const row = get<{
          contract_json: string
          branch: string | null
          worktree: string | null
        }>('SELECT contract_json, branch, worktree FROM tasks WHERE id = ?', draft.task_id ?? null)
        const executor = row
          ? (JSON.parse(row.contract_json) as { executor?: string }).executor
          : null
        if (!executor || !BRANCH_OWNING_EXECUTORS.has(executor)) {
          return invalidEvent(
            `只有创建任务分支的执行器（${[...BRANCH_OWNING_EXECUTORS].join('、')}）上报任务分支（该任务执行器为 ${executor}）`,
          )
        }
        const lease = get<{ node_id: string }>(
          "SELECT node_id FROM leases WHERE task_id = ? AND state = 'active'",
          draft.task_id ?? null,
        )
        if (!lease || draft.actor !== `node:${lease.node_id}`) {
          return fail(
            'failure',
            'invalid_lease_token',
            '只有持有该任务活动租约的节点能上报任务分支',
            { task_id: draft.task_id },
          )
        }
        // worktree 缺失的旧任务（G9 之前上报）可以补报一次：分支必须相同，补上 worktree 与快照。
        const backfill =
          row?.branch != null &&
          row.worktree == null &&
          draft.payload.worktree !== undefined &&
          draft.payload.branch === row.branch
        if (backfill && draft.payload.repo_snapshot !== undefined) {
          return invalidEvent('补报只补 worktree，不补登记仓库快照')
        }
        if (row?.branch != null && !backfill) {
          return fail('failure', 'invalid_transition', '任务分支已上报，不能更改', {
            from: task?.status ?? null,
            type: draft.type,
          })
        }
        return ok(null)
      }
      case 'supervisor.wake_started': {
        // 必须与唤醒任务的 task.created 在同一次 appendMany 中写入（D1：唤醒身份以本事件为准，
        // 不能留下"已建但没有 wake_started"的窗口）；这里要求任务创建后还没有其他任务事件。
        // store 不读角色配置：唤醒调度器（supervisor/scheduler.ts）在 createTask 前用 findSupervisorRole
        // （按 effectiveRoleKind）确认唯一的、只读的 supervisor 角色；createTask 再按有效类别只许 hub 建。
        const p = draft.payload
        if (p.task_id !== draft.task_id || p.workspace !== draft.workspace) {
          return invalidEvent('supervisor.wake_started 的 task_id、workspace 必须与信封一致')
        }
        const dup = get<{ seq: number }>(
          `SELECT seq FROM events WHERE type = 'supervisor.wake_started' AND task_id = ?
             AND seq < ? LIMIT 1`,
          draft.task_id ?? null,
          before,
        )
        if (dup) {
          return fail('failure', 'duplicate_wake', '该任务已记录为唤醒任务', { seq: dup.seq })
        }
        const row = get<{ created_seq: number; last_seq: number }>(
          'SELECT created_seq, last_seq FROM tasks WHERE id = ?',
          draft.task_id ?? null,
        )
        if (!row || row.created_seq !== row.last_seq) {
          return invalidEvent('supervisor.wake_started 必须紧随唤醒任务的 task.created 写入')
        }
        const max = get<{ g: number | null }>(
          `SELECT MAX(json_extract(payload_json, '$.generation')) AS g FROM events
           WHERE type = 'supervisor.wake_started' AND workspace = ? AND seq < ?`,
          draft.workspace ?? null,
          before,
        )?.g
        if (max != null && p.generation <= max) {
          return fail(
            'failure',
            'duplicate_wake',
            `唤醒代数必须严格递增：${draft.workspace} 已有第 ${max} 代`,
            { generation: max },
          )
        }
        return ok(null)
      }
      case 'task.input_added': {
        const ev = prEventRow(draft.payload.pr_event_seq)
        if (!ev || ev.workspace !== draft.workspace) {
          return invalidEvent(
            `pr_event_seq ${draft.payload.pr_event_seq} 不是本 workspace 的 PR 事件`,
          )
        }
        // 只送给事件发生前就已订阅的任务：后来才订阅的任务不能收到（或被重放）更早的 PR 事件。
        if (
          !get(
            `SELECT 1 FROM pr_subscriptions WHERE task_id = ? AND pr = ? AND state = 'active'
               AND subscribed_seq < ?`,
            draft.task_id ?? null,
            ev.payload.pr,
            ev.seq,
          )
        ) {
          return fail(
            'failure',
            'not_subscribed',
            `任务在该事件之前没有有效的 ${ev.payload.pr} 订阅`,
          )
        }
        if (
          get(
            'SELECT 1 FROM task_inputs WHERE task_id = ? AND pr_event_seq = ?',
            draft.task_id ?? null,
            draft.payload.pr_event_seq,
          )
        ) {
          return fail('failure', 'duplicate_input', '这条 PR 事件已送给该任务')
        }
        // 已结束的任务只能因名单内的人类评论恢复（紧接着同一事务写 task.requeued{reason: input}）。
        if (
          (task?.status === 'done' || task?.status === 'failed') &&
          !isAllowedHumanPrEvent(ev.payload)
        ) {
          return fail(
            'failure',
            'not_allowed_input',
            '机器人、CI 与名单外用户的内容不能恢复已结束的任务',
          )
        }
        return ok(null)
      }
      case 'task.input_delivered': {
        const lease = get<{ node_id: string }>(
          "SELECT node_id FROM leases WHERE lease_id = ? AND task_id = ? AND state = 'active'",
          draft.payload.lease_id,
          draft.task_id ?? null,
        )
        if (!lease) return invalidEvent(`租约 ${draft.payload.lease_id} 不是该任务的活动租约`)
        for (const seq of draft.payload.input_seqs) {
          if (
            !get(
              "SELECT 1 FROM task_inputs WHERE seq = ? AND task_id = ? AND state = 'pending'",
              seq,
              draft.task_id ?? null,
            )
          ) {
            return invalidEvent(`输入 ${seq} 不是该任务待送达的输入`)
          }
        }
        return ok(null)
      }
      case 'pr.wake_requested': {
        // 只有名单内的人类评论能唤醒 supervisor（store 兜底，调用方另有检查）。
        const ev = prEventRow(draft.payload.pr_event_seq)
        if (!ev || ev.workspace !== draft.workspace) {
          return invalidEvent(
            `pr_event_seq ${draft.payload.pr_event_seq} 不是本 workspace 的 PR 事件`,
          )
        }
        if (!ev.payload.allowed || ev.payload.actor_kind !== 'human') {
          return fail('failure', 'not_allowed_input', '只有名单内用户的人类评论能唤醒 supervisor')
        }
        if (draft.payload.reason !== 'no_subscriber' && draft.task_id === undefined) {
          return invalidEvent(`reason 为 ${draft.payload.reason} 时必须带 task_id`)
        }
        if (draft.payload.reason === 'handback' && !taskHasInput(draft.task_id, ev.seq)) {
          return fail('failure', 'handback_invalid', '只能交回本任务收到过的 PR 事件')
        }
        if (wakeRequested(ev.seq, draft.payload.reason, draft.task_id)) {
          return fail('failure', 'duplicate_event', '这条 PR 事件已经请求过唤醒')
        }
        return ok(null)
      }
      case 'pr.subscribed':
      case 'pr.unsubscribed': {
        if (normalizePrUrl(draft.payload.pr) !== draft.payload.pr) {
          return invalidEvent('PR 链接必须是规范化形式')
        }
        if (!task) return fail('failure', 'not_found', `没有任务 ${draft.task_id}`)
        const active = get(
          `SELECT 1 FROM pr_subscriptions WHERE task_id = ? AND pr = ? AND state = 'active'`,
          draft.task_id ?? null,
          draft.payload.pr,
        )
        if (draft.type === 'pr.subscribed' && active) {
          return fail('failure', 'duplicate_subscription', `任务已订阅 ${draft.payload.pr}`)
        }
        if (draft.type === 'pr.unsubscribed' && !active) {
          return fail('failure', 'not_subscribed', `任务没有有效的 ${draft.payload.pr} 订阅`)
        }
        // 用户只能以 user 原因取消；中枢判定的原因只由中枢写入。
        if (
          draft.type === 'pr.unsubscribed' &&
          (draft.actor === 'user') !== (draft.payload.reason === 'user')
        ) {
          return fail(
            'failure',
            'actor_mismatch',
            'reason 为 user 的取消只接受 user，其余原因只接受 hub',
          )
        }
        return ok(null)
      }
      case 'pr.event':
        return normalizePrUrl(draft.payload.pr) === draft.payload.pr
          ? ok(null)
          : invalidEvent('PR 链接必须是规范化形式')
      case 'supervisor.scheduler_initialized':
        // 只写一次：重复写入会让"初始化之前的事件"边界后移，丢掉真实指令。
        // 重建时重放的事件自身已在表中：只看更早的。
        return get(
          `SELECT 1 FROM events WHERE type = 'supervisor.scheduler_initialized' AND seq < ? LIMIT 1`,
          (draft as { seq?: number }).seq ?? Number.MAX_SAFE_INTEGER,
        )
          ? fail('failure', 'duplicate_event', '唤醒调度器已初始化')
          : ok(null)
      case 'schedule.fired': {
        const dup = get(
          'SELECT 1 FROM schedule_fires WHERE rule_id = ? AND planned_at = ?',
          draft.payload.rule_id,
          draft.payload.planned_at,
        )
        return dup
          ? fail('failure', 'duplicate_fire', `规则 ${draft.payload.rule_id} 在该计划时间已触发`)
          : ok(null)
      }
      default:
        return ok(null)
    }
  }

  /** 唤醒任务的账本记录（`supervisor.wake_started`）；`wakeOf` 与 `wakeOrigin` 共用。 */
  function wakeRecordOf(taskId: string): WakeRecord | null {
    const r = get<{ seq: number; workspace: string; payload_json: string }>(
      `SELECT seq, workspace, payload_json FROM events
         WHERE type = 'supervisor.wake_started' AND task_id = ? ORDER BY seq LIMIT 1`,
      taskId,
    )
    if (!r) return null
    const p = JSON.parse(r.payload_json) as {
      origin: WakeOrigin
      generation: number
      events?: number[]
      source?: 'pr'
    }
    return {
      task_id: taskId,
      workspace: r.workspace,
      origin: p.origin,
      generation: p.generation,
      seq: r.seq,
      events: p.events ?? [],
      ...(p.source === 'pr' ? { source: 'pr' as const } : {}),
    }
  }

  const insertEvent = db.prepare(
    `INSERT INTO events (ts, type, workspace, task_id, actor, payload_json)
     VALUES (?, ?, ?, ?, ?, ?) RETURNING seq`,
  )

  /** 事务内：校验 → 插入 → apply。不合法时抛出 Abort 让事务回滚。 */
  function writeOne(raw: unknown, ts: string): LedgerEvent {
    // 先脱敏再校验：脱敏后的载荷仍须符合 schema。
    const parsed = parseLedgerEventDraft(
      raw !== null && typeof raw === 'object' && 'payload' in raw
        ? {
            ...raw,
            payload: scrubPayload(
              String((raw as { type?: unknown }).type),
              (raw as { payload: unknown }).payload,
              redact,
            ),
          }
        : raw,
    )
    if (!parsed.ok) throw new Abort(parsed)
    const draft = parsed.data
    const valid = validate(draft, ts, nextSeq())
    if (!valid.ok) throw new Abort(valid)
    let event: LedgerEvent
    try {
      const row = insertEvent.get(
        ts,
        draft.type,
        draft.workspace ?? null,
        draft.task_id ?? null,
        draft.actor,
        JSON.stringify(draft.payload),
      ) as { seq: number }
      event = { ...draft, seq: row.seq, ts } as LedgerEvent
      apply(event)
    } catch (err) {
      // 成效的唯一性由索引保证（同一批里的重复也算）：撞上时整批回滚，给出说明而不是内部错误。
      const duplicate = isOutcomeEventType(draft.type) ? outcomeDuplicate(draft.type, err) : null
      if (duplicate) throw new Abort(duplicate)
      throw err
    }
    const held = holderProblem(event)
    if (held) throw new Abort(held)
    obsBatch?.push(event)
    return event
  }

  function notify(events: readonly LedgerEvent[]) {
    for (const event of events) {
      for (const listener of [...listeners]) {
        try {
          listener(event)
        } catch {
          // 订阅者的异常不影响写入方与其他订阅者。
        }
      }
    }
  }

  /** 在事务中执行 fn；Abort 转为失败结果，其他异常原样抛出。 */
  function inTransaction<T>(fn: () => T): Result<T> {
    try {
      return ok(db.transaction(fn))
    } catch (err) {
      if (err instanceof Abort) return err.result
      throw err
    }
  }

  /**
   * 本实例正在一笔外层写事务里（普通追加、写事务快照、重建三类公开入口共用）。写事务期间这三类入口
   * 一律在打开嵌套事务之前被拒绝，只允许快照给的 `tx.append`；提交（或回滚）完成后先解除标志，再通知订阅者，
   * 订阅者不会收到没有提交的事件。
   */
  let writing = false
  const reentered = (entry: string) =>
    fail(
      'usage',
      'invalid_arguments',
      `${entry} 不能在另一笔写事务里调用（包括写事务快照的回调、追加的 check、重建）：快照回调里只能用给它的 tx.append`,
    )

  /** 一笔外层写事务：先占标志再开事务，结束后解除标志；通知由调用方在这之后发。 */
  function outerWrite<T>(entry: string, fn: () => T): Result<T> {
    if (writing) return reentered(entry)
    writing = true
    try {
      return inTransaction(fn)
    } finally {
      writing = false
    }
  }

  /** 事务内：一批事件的核对与写入，不通知。失败时抛出 Abort。 */
  function appendInTransaction(drafts: readonly EventInput[], o: AppendOptions): LedgerEvent[] {
    if (drafts.length === 0) return []
    if (o.actors !== undefined && o.actors.length !== drafts.length) {
      throw new Abort(
        fail(
          'usage',
          'invalid_arguments',
          `actors 的长度 ${o.actors.length} 与事件数 ${drafts.length} 不一致`,
        ),
      )
    }
    const ts = iso(o.at)
    if (o.check) {
      const checked = o.check()
      if (!checked.ok) throw new Abort(checked)
    }
    trialBatch = { mains: new Map(), decoys: new Set() }
    obsBatch = []
    outcomeBatch = o.outcomes
    try {
      const written = writeBatch(drafts, o, ts)
      for (const run of trialBatch.mains.keys()) {
        if (!trialBatch.decoys.has(run)) {
          throw new Abort(invalidEvent('试单要成对创建：同一批里先主任务、后诱饵'))
        }
      }
      const paired = observation.finishBatch(written)
      if (paired !== null) throw new Abort(paired)
      const reported = outcomeChecks.finishBatch(written)
      if (reported !== null) throw new Abort(reported)
      return written
    } finally {
      trialBatch = null
      obsBatch = null
      outcomeBatch = undefined
    }
  }

  /** 成效事件撞上唯一索引时的说明；不是唯一约束错误时为 null。 */
  function outcomeDuplicate(type: string, err: unknown): Result<never> | null {
    if (!(err instanceof Error)) return null
    const constraint = err.message.match(/^UNIQUE constraint failed: (.+)$/)?.[1]
    let why: string
    if (
      type === 'outcome.fixed' &&
      (constraint === 'outcomes.record' || constraint === 'outcomes.workspace, outcomes.decision')
    ) {
      why = '同一决策同时只能有一份在观察，成效编号也不能重复'
    } else if (type === 'outcome.tallied' && constraint === "index 'events_outcome_tallied'") {
      why = '同一份成效同一天只能记一条统计'
    } else if (type === 'outcome.judged' && constraint === "index 'events_outcome_judged'") {
      why = '同一份成效只能判一次'
    } else {
      return null
    }
    return fail('failure', 'duplicate_event', why, { type })
  }

  function appendMany(drafts: readonly EventInput[], o: AppendOptions): Result<LedgerEvent[]> {
    if (writing) return reentered('append / appendMany')
    if (drafts.length === 0) return ok([])
    const result = outerWrite('append / appendMany', () => appendInTransaction(drafts, o))
    if (result.ok) notify(result.data)
    return result
  }

  function withTaskSnapshot<T>(
    taskId: string,
    fn: (snap: TaskSnapshot, tx: SnapshotWriter) => Result<T>,
  ): Result<T> {
    const written: LedgerEvent[] = []
    const result = outerWrite('withTaskSnapshot', () => {
      const now = nowMs()
      const next_seq = nextSeq()
      const row = get<TaskRow>(`${TASK_SELECT} WHERE t.id = ?`, taskId)
      const overdue = get<{ pickup_overdue_seq: number | null }>(
        'SELECT pickup_overdue_seq FROM tasks WHERE id = ?',
        taskId,
      )
      const snap: TaskSnapshot = {
        now,
        next_seq,
        task: row ? rowToTask(row) : null,
        pickup_overdue_seq: overdue?.pickup_overdue_seq ?? null,
        last_queued: row ? lastQueueEvent(taskId, next_seq) : null,
      }
      // 这次快照的写入器只在回调同步执行期间有效；回调退出（含抛错、返回 Promise）立即失效，
      // 失效后在任何写入之前就拒绝。追加的首次失败记下来：回调吞掉它也要整笔回滚。
      let live = true
      let firstFailure: { error: unknown } | null = null
      const tx: SnapshotWriter = {
        append(drafts, o) {
          if (!live) {
            throw new Error('写事务快照的写入器已失效：只能在回调同步执行期间使用')
          }
          try {
            const events = appendInTransaction(drafts, { ...o, at: o.at ?? now })
            written.push(...events)
            return events
          } catch (err) {
            firstFailure ??= { error: err }
            throw err
          }
        },
      }
      let out: Result<T>
      try {
        out = fn(snap, tx)
      } finally {
        live = false
      }
      if (isThenable(out)) {
        // 异步回调：之后的续写已被失效的写入器拒绝，吞掉它的拒绝以免变成未处理的异常。
        out.then(undefined, () => {})
        throw new Abort(
          fail(
            'usage',
            'invalid_arguments',
            'withTaskSnapshot 的回调必须是同步函数，事务里不能 await',
          ),
        )
      }
      if (firstFailure !== null) throw (firstFailure as { error: unknown }).error
      if (!out.ok) throw new Abort(out)
      return out.data
    })
    if (result.ok) notify(written)
    return result
  }

  function writeBatch(drafts: readonly EventInput[], o: AppendOptions, ts: string): LedgerEvent[] {
    const required = new Map<string, string[]>()
    const written = drafts.map((d, i) => {
      if (d.type === 'task.submitted' && d.task_id) {
        const reviews = observation.openReviews(d.task_id)
        if (reviews.length && d.payload?.submission_id)
          required.set(d.payload.submission_id, reviews)
      }
      // 已结束任务上的输入只能与恢复同一事务写入，并紧跟 task.requeued{reason: input}。
      // 只对托管任务：交付任务收到它时由种类检查统一返回 wrong_task_kind。
      if (d.type === 'task.input_added' && d.task_id !== undefined) {
        const state = taskState(d.task_id)
        const status = state?.kind === 'managed' ? state.status : undefined
        const next = drafts[i + 1]
        if (
          (status === 'done' || status === 'failed') &&
          !(
            next?.type === 'task.requeued' &&
            next.task_id === d.task_id &&
            (next.payload as { reason?: string }).reason === 'input'
          )
        ) {
          throw new Abort(
            invalidEvent(
              '已结束任务上的 task.input_added 必须在同一事务中紧跟 task.requeued{reason: input}',
            ),
          )
        }
      }
      const actor = o.actors?.[i] ?? o.actor
      if (d.type === 'task.observed' && d.payload?.ref_seq === undefined) {
        return writeOne(
          { ...d, actor, payload: { ...d.payload, ref_seq: obsBatch?.at(-1)?.seq } },
          ts,
        )
      }
      return writeOne({ ...d, actor }, ts)
    })
    for (const [submission, ids] of required) {
      const closed = new Set(
        written.flatMap((e) =>
          e.type === 'task.auto_closed' &&
          e.payload.reason === 'superseded' &&
          e.payload.by_submission === submission
            ? [e.task_id]
            : [],
        ),
      )
      const reviews = ids.filter((id) => !closed.has(id))
      if (reviews.length)
        throw new Abort(
          invalidEvent('原任务有了新结果单，要在同一批里取代它全部没结束的审查', { reviews }),
        )
    }
    return written
  }

  function eventsAfter(after: number, filter: EventFilter = {}, limit = 500): LedgerEvent[] {
    const where = ['seq > ?']
    const params: SqlValue[] = [after]
    if (filter.task_id !== undefined) {
      where.push('task_id = ?')
      params.push(filter.task_id)
    }
    if (filter.workspace !== undefined) {
      where.push('workspace = ?')
      params.push(filter.workspace)
    }
    params.push(limit)
    return all<EventRow>(
      `SELECT * FROM events WHERE ${where.join(' AND ')} ORDER BY seq LIMIT ?`,
      ...params,
    ).map(rowToEvent)
  }

  /** 重放时是否属于交付任务：交付任务的 task.created，或已存在的交付任务上作用域为 task 的事件。 */
  function isDeliveryHistory(event: LedgerEvent): boolean {
    if (event.type === 'task.created') {
      const c = (event.payload as { contract?: { kind?: unknown } } | undefined)?.contract
      return c?.kind === 'delivery'
    }
    return (
      event.task_id !== undefined &&
      EVENT_SCOPES[event.type] === 'task' &&
      taskState(event.task_id)?.kind === 'delivery'
    )
  }

  /** 清空全部投影、按账本从头重放（每页 1000 条；写入时的配对核对不在这里做）。返回重放的事件数。 */
  function replayProjections(): number {
    replaying = true
    try {
      return replayAll()
    } finally {
      replaying = false
    }
  }

  function replayAll(): number {
    for (const table of PROJECTION_TABLES) run(`DELETE FROM ${table}`)
    let count = 0
    let after = 0
    for (;;) {
      const batch = eventsAfter(after, {}, 1000)
      if (batch.length === 0) break
      for (const event of batch) {
        // 新版本写入的事件保留在账本中，旧版本不校验、不折叠未知类型。
        if (!Object.hasOwn(eventPayloads, event.type)) continue
        const inconsistent = (error: { message: string }) =>
          new Abort(
            fail(
              'failure',
              'ledger_inconsistent',
              `重放到 seq ${event.seq}（${event.type}）时校验失败：${error.message}`,
              { seq: event.seq, error },
            ),
          )
        // 交付任务的事件（建任务及其任务事件）重放前按写入时同样的严格结构解析；
        // 新观察事件与成效事件也严格解析（含全局与项目作用域）。不按今天的名单重新脱敏，托管历史保持原样重放。
        let replay = event
        if (
          Object.hasOwn(OBSERVATION_EVENT_SCOPES, event.type) ||
          isOutcomeEventType(event.type) ||
          isDeliveryHistory(event)
        ) {
          const { seq: _seq, ts: _ts, ...draft } = event
          const parsed = parseLedgerEventDraft(draft)
          if (!parsed.ok) throw inconsistent(parsed.error)
          replay = { ...parsed.data, seq: event.seq, ts: event.ts } as LedgerEvent
        }
        // 重放时同样校验，账本自相矛盾时整体回滚，保留原投影。
        const valid = validate(replay, replay.ts, replay.seq)
        if (!valid.ok) throw inconsistent(valid.error)
        apply(replay)
        const held = holderProblem(replay)
        if (held && !held.ok) throw inconsistent(held.error)
      }
      count += batch.length
      after = batch[batch.length - 1]?.seq ?? after
    }
    return count
  }

  /**
   * 约束升级（add-observations-and-triage 迁移计划）：一个事务里删掉约束改过的两张投影表、按新定义重建表和索引、
   * 从账本重放全部投影；软状态列（活动、心跳、租约到期）原样留下，不写重建标记。失败整体回滚，旧表与旧投影不动。
   */
  function upgradeConstraints(): Result<null> {
    const soft = PROJECTION_TABLES.filter((t) => SOFT_COLUMNS[t].length > 0).map((table) => {
      const keys = PROJECTION_KEYS[table].split(',').map((k) => k.trim())
      const cols = SOFT_COLUMNS[table]
      return {
        table,
        keys,
        cols,
        rows: all<Record<string, SqlValue>>(
          `SELECT ${[...keys, ...cols].join(', ')} FROM ${table}`,
        ),
      }
    })
    try {
      db.transaction(() => {
        for (const { table } of CONSTRAINT_UPGRADE_TABLES) run(`DROP TABLE ${table}`)
        db.exec(CLAIMS_AND_SUBMISSIONS_DDL)
        replayProjections()
        for (const { table, keys, cols, rows } of soft) {
          const update = db.prepare(
            `UPDATE ${table} SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE ${keys
              .map((k) => `${k} = ?`)
              .join(' AND ')}`,
          )
          for (const row of rows) {
            update.run(...cols.map((c) => row[c] ?? null), ...keys.map((k) => row[k] ?? null))
          }
        }
      })
      return ok(null)
    } catch (err) {
      if (err instanceof Abort) return err.result
      return fail('failure', 'internal_error', `升级失败：${(err as Error).message}`)
    }
  }

  function rebuild(o: RebuildOptions = {}): Result<RebuildData> {
    if (writing) return reentered('rebuild')
    const started = nowMs()
    let replayed: LedgerEvent[] = []
    writing = true
    try {
      replayed = db.transaction(() => {
        const count = replayProjections()
        // 软状态（D2）：清空活动与心跳；活动租约的到期时间重置为"重建时刻 + TTL"。
        const now = nowMs()
        run("UPDATE tasks SET last_activity_at = NULL, activity_json = '[]'")
        run('UPDATE nodes SET last_seen_at = NULL')
        for (const l of all<{ lease_id: string; ttl_s: number }>(
          "SELECT lease_id, ttl_s FROM leases WHERE state = 'active'",
        )) {
          const ttl = o.leaseTtlS ?? l.ttl_s
          run(
            'UPDATE leases SET expires_at = ? WHERE lease_id = ?',
            iso(now + ttl * 1000),
            l.lease_id,
          )
        }
        const marker = writeOne(
          {
            type: 'hub.rebuilt',
            actor: o.actor ?? 'hub',
            payload: { events_replayed: count, duration_ms: Math.max(0, now - started) },
          },
          iso(now),
        )
        return [marker]
      })
    } catch (err) {
      if (err instanceof Abort) return err.result
      return fail('failure', 'internal_error', `重建失败：${(err as Error).message}`)
    } finally {
      writing = false
    }
    notify(replayed)
    const marker = replayed[0] as Extract<LedgerEvent, { type: 'hub.rebuilt' }>
    return ok({ ...marker.payload, ledger_seq: marker.seq })
  }

  const leaseRow = (r: LeaseRecord | undefined) => r ?? null

  return {
    seq: () => get<{ s: number }>('SELECT COALESCE(MAX(seq), 0) AS s FROM events')?.s ?? 0,
    eventsAfter,
    latestEvent(beforeSeq, type) {
      const row = get<EventRow>(
        'SELECT * FROM events WHERE seq < ? AND (? IS NULL OR type = ?) ORDER BY seq DESC LIMIT 1',
        beforeSeq ?? Number.MAX_SAFE_INTEGER,
        type ?? null,
        type ?? null,
      )
      return row ? rowToEvent(row) : null
    },
    recentEvents(workspace, types, limit) {
      if (types.length === 0 || limit <= 0) return []
      return all<EventRow>(
        `SELECT * FROM events WHERE workspace = ? AND type IN (${types.map(() => '?').join(', ')})
           ORDER BY seq DESC LIMIT ?`,
        workspace,
        ...types,
        limit,
      ).map(rowToEvent)
    },
    countAutoDecisions(sinceIso) {
      return (
        get<{ n: number }>(
          `SELECT COUNT(*) AS n FROM events WHERE type = 'policy.decided' AND ts >= ?
             AND json_extract(payload_json, '$.level') IN ('auto', 'auto-report')`,
          sinceIso,
        )?.n ?? 0
      )
    },
    eventsBetween(type, fromIso, toIso, limit = 1000, afterSeq = 0) {
      return all<EventRow>(
        'SELECT * FROM events WHERE type = ? AND ts >= ? AND ts < ? AND seq > ? ORDER BY seq LIMIT ?',
        type,
        fromIso,
        toIso,
        afterSeq,
        limit,
      ).map(rowToEvent)
    },
    hasScheduleFire(ruleId, plannedAt) {
      return !!get(
        'SELECT 1 FROM schedule_fires WHERE rule_id = ? AND planned_at = ?',
        ruleId,
        plannedAt,
      )
    },
    eventsByPayload(type, key, value) {
      if (!/^[a-z_]+$/.test(key)) return []
      return all<EventRow>(
        `SELECT * FROM events WHERE type = ? AND json_extract(payload_json, '$.${key}') = ?
         ORDER BY seq`,
        type,
        value,
      ).map(rowToEvent)
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    append(draft, o) {
      const r = appendMany([draft], o)
      return r.ok ? ok(r.data[0] as LedgerEvent) : r
    },
    appendMany,
    withTaskSnapshot,
    openReviewTaskIds: observation.openReviews,
    reviewRecords(taskId) {
      return all<{
        seq: number
        submission_id: string
        role: string
        rule: string
        outcome: 'opened' | 'skipped_limit' | 'misconfigured'
        task: string | null
        detail_code: string | null
      }>(
        `SELECT seq,
                json_extract(payload_json, '$.target.submission_id') AS submission_id,
                json_extract(payload_json, '$.role') AS role,
                json_extract(payload_json, '$.rule') AS rule,
                json_extract(payload_json, '$.outcome') AS outcome,
                json_extract(payload_json, '$.task') AS task,
                json_extract(payload_json, '$.detail_code') AS detail_code
           FROM events
          WHERE type = 'automation.fired'
            AND json_extract(payload_json, '$.trigger') = 'delivered'
            AND json_extract(payload_json, '$.target.task') = ?
          ORDER BY seq`,
        taskId,
      )
    },
    evidenceAttempts: (id) => observation.evidenceAttempts(id, nextSeq()),
    taskObservation(id) {
      const row = get<{
        readonly: number
        automation_group: string | null
        external: string | null
        evidence: string | null
      }>('SELECT readonly,automation_group,external,evidence FROM tasks WHERE id = ?', id)
      return row
        ? {
            readonly: row.readonly === 1,
            automation_group: row.automation_group,
            external: row.external === null ? null : JSON.parse(row.external),
            evidence: row.evidence === null ? null : JSON.parse(row.evidence),
          }
        : null
    },
    rebuild,

    getTask(id) {
      const r = get<TaskRow>(`${TASK_SELECT} WHERE t.id = ?`, id)
      return r ? rowToTask(r) : null
    },
    getManagedTask(id) {
      const r = get<TaskRow>(`${TASK_SELECT} WHERE t.id = ? AND t.kind = 'managed'`, id)
      const task = r ? rowToTask(r) : null
      return task && isManagedTask(task) ? task : null
    },
    listTasks(filter = {}) {
      const { clause, params } = taskListWhere(filter)
      return all<TaskRow>(
        `${TASK_SELECT} ${clause} ORDER BY t.created_seq DESC LIMIT ? OFFSET ?`,
        ...params,
        filter.limit ?? 50,
        filter.offset ?? 0,
      ).map(rowToTask)
    },
    countTasks(filter = {}) {
      const { clause, params } = taskListWhere(filter)
      return (
        get<{ n: number }>(
          `SELECT COUNT(*) AS n FROM tasks t LEFT JOIN task_claims c ON c.task_id = t.id AND c.state = 'active' ${clause}`,
          ...params,
        )?.n ?? 0
      )
    },
    roleTaskLookup(id) {
      // 一条语句（D6）：只取判定字段，加上诱饵所在一轮主任务的有效领取、凭据编号与观察；
      // 不读合同正文、约定、领取与结果，完整任务等判为看得到之后再读。
      const r = get<
        VisibilityTask & {
          decoy_main_id: string | null
          decoy_main_claim: string | null
          decoy_main_credential: string | null
          decoy_observed: string | null
        }
      >(
        `SELECT q.id, q.kind, q.workspace, q.status, q.assignee, q.trial_run, q.trial_part,
           m.id AS decoy_main_id, mc.claim_id AS decoy_main_claim,
           json_extract(mc.credential_json, '$.id') AS decoy_main_credential,
           (SELECT json_group_array(json_extract(o.payload_json, '$.step')) FROM events o
              WHERE o.task_id = m.id AND o.type = 'task.trial_observed'
                AND json_extract(o.payload_json, '$.claim_id') = mc.claim_id) AS decoy_observed
         FROM tasks q
         LEFT JOIN tasks m ON q.trial_part = 'decoy' AND m.trial_run = q.trial_run AND m.trial_part = 'main'
         LEFT JOIN task_claims mc ON mc.task_id = m.id AND mc.state = 'active'
         WHERE q.id = ?`,
        id,
      )
      if (!r) return null
      return {
        task: visibilityTask(r),
        decoy:
          r.trial_part === 'decoy'
            ? {
                main_task_id: r.decoy_main_id,
                main_claim_id: r.decoy_main_claim,
                main_credential_id: r.decoy_main_credential,
                observed:
                  r.decoy_observed === null
                    ? []
                    : (JSON.parse(r.decoy_observed) as (TrialStep | null)[]).filter(
                        (x): x is TrialStep => x !== null,
                      ),
              }
            : null,
      }
    },
    openTasks(workspace, limit) {
      return all<TaskRow>(
        `${TASK_SELECT} WHERE t.workspace = ? AND t.status NOT IN (${TERMINAL_STATUSES.map(() => '?').join(', ')})
           ORDER BY t.updated_at DESC, t.id ASC LIMIT ?`,
        workspace,
        ...TERMINAL_STATUSES,
        limit,
      ).map(rowToTask)
    },
    pickupOverdueCandidates() {
      return all<{ id: string }>(
        `SELECT id FROM tasks WHERE status = 'queued' AND kind = 'delivery' AND assignee IS NOT NULL
           AND trial_run IS NULL AND pickup_overdue_seq IS NULL ORDER BY created_seq ASC`,
      ).map((r) => r.id)
    },
    pickupOverdueRounds(taskId) {
      const where = taskId === undefined ? '' : ' AND id = ?'
      return all<{ task_id: string; seq: number }>(
        `SELECT id AS task_id, pickup_overdue_seq AS seq FROM tasks
           WHERE pickup_overdue_seq IS NOT NULL${where} ORDER BY pickup_overdue_seq ASC`,
        ...(taskId === undefined ? [] : [taskId]),
      )
    },
    queuedManagedTasks() {
      return all<TaskRow>(
        `${TASK_SELECT} WHERE t.status = 'queued' AND t.kind = 'managed' ORDER BY t.created_seq ASC`,
      )
        .map(rowToTask)
        .filter(isManagedTask)
    },
    findTaskByIdempotencyKey(key) {
      const r = get<TaskRow>(`${TASK_SELECT} WHERE t.idempotency_key = ?`, key)
      return r ? rowToTask(r) : null
    },
    recentFinishedTasks(o = {}) {
      const where = [`t.status IN (${TERMINAL_STATUSES.map(() => '?').join(', ')})`]
      const params: SqlValue[] = [...TERMINAL_STATUSES]
      // 项目筛选在截断之前（D11）。
      if (o.workspace !== undefined) {
        where.push('t.workspace = ?')
        params.push(o.workspace)
      }
      // 看板不列试单（add-role-claims D6），同样在截断之前。
      if (o.trial === 'exclude') where.push('t.trial_run IS NULL')
      return all<TaskRow>(
        `${TASK_SELECT} WHERE ${where.join(' AND ')}
           ORDER BY t.finished_at DESC, t.last_seq DESC LIMIT ?`,
        ...params,
        o.limit ?? 50,
      ).map(rowToTask)
    },
    reviewOf(taskId) {
      const r = get<{ review_of: string | null }>(
        `SELECT json_extract(e.payload_json, '$.review_of') AS review_of
           FROM tasks t JOIN events e ON e.seq = t.created_seq
          WHERE t.id = ?`,
        taskId,
      )
      if (!r?.review_of) return null
      const of = JSON.parse(r.review_of) as { task: string; submission_id: string }
      const sub = get<{ submitted_by: string }>(
        'SELECT submitted_by FROM task_submissions WHERE submission_id = ?',
        of.submission_id,
      )
      return {
        task: of.task,
        submission_id: of.submission_id,
        submitted_by: sub?.submitted_by ?? null,
      }
    },
    taskObservationCount(taskId) {
      return (
        get<{ n: number }>(
          `SELECT COUNT(*) AS n FROM events
            WHERE type IN ('observation.crossed', 'observation.recovered')
              AND json_extract(payload_json, '$.task') = ?`,
          taskId,
        )?.n ?? 0
      )
    },
    roleExperienceRows(roleId, workspace, limit) {
      return all<{
        id: string
        workspace: string
        status: string
        contract_json: string
        external: number
        submitted_by: string
        on_behalf_of: string | null
        state: string
        decided_at: string | null
        decided_seq: number | null
        summary: string
      }>(
        `SELECT t.id, t.workspace, t.status, t.contract_json,
                CASE WHEN t.external IS NOT NULL
                       OR json_extract(s.credential_json, '$.reads_external') = 1
                     THEN 1 ELSE 0 END AS external,
                s.submitted_by, s.on_behalf_of, s.state, s.decided_at, s.decided_seq, s.summary
           FROM task_submissions s JOIN tasks t ON t.id = s.task_id
          WHERE t.workspace = ? AND t.kind = 'delivery' AND t.status = 'done'
            AND t.trial_run IS NULL AND t.trial_part IS NULL
            AND (t.automation_group IS NULL OR t.automation_group NOT LIKE 'review:%')
            AND s.submitted_by = ? AND s.state = 'accepted' AND s.decided_seq IS NOT NULL
          ORDER BY s.decided_seq DESC LIMIT ?`,
        workspace,
        roleActor(roleId),
        limit,
      ).map((r) => ({
        task_id: r.id,
        workspace: r.workspace,
        task_status: r.status,
        trial: false,
        auto_closed_review: false,
        goal: (JSON.parse(r.contract_json) as { goal: string }).goal,
        // 任务或这份结果单任一带外部标记（交的人能读外部内容）就按外部处理。
        external: r.external === 1,
        // 可见性由调用方按角色此刻的项目范围现判。
        visible: false,
        submission: {
          submitted_by: r.submitted_by,
          on_behalf_of: r.on_behalf_of,
          state: r.state,
          decided_at: r.decided_at,
          decided_seq: r.decided_seq,
          summary: r.summary,
        },
      }))
    },
    taskObservations(taskId, limit) {
      return all<{ seq: number; ts: string; type: string; p: string; source: string | null }>(
        `SELECT e.seq, e.ts, e.type, e.payload_json AS p,
                COALESCE(json_extract(e.payload_json, '$.source'),
                         (SELECT json_extract(c.payload_json, '$.source') FROM events c
                           WHERE c.seq = json_extract(e.payload_json, '$.crossed_seq'))) AS source
           FROM events e
          WHERE e.type IN ('observation.crossed', 'observation.recovered')
            AND json_extract(e.payload_json, '$.task') = ?
          ORDER BY e.seq DESC LIMIT ?`,
        taskId,
        limit,
      ).map((r) => {
        const p = JSON.parse(r.p) as {
          key: { subject_key: string }
          samples: { lib: string; rows: number[] }
        }
        return {
          seq: r.seq,
          at: r.ts,
          kind: r.type === 'observation.crossed' ? ('crossed' as const) : ('recovered' as const),
          source: r.source ?? '',
          subject_key: p.key.subject_key,
          samples: { lib: p.samples.lib, rows: p.samples.rows },
        }
      })
    },
    monitorState(key) {
      const r = get<{
        state: 'normal' | 'crossed'
        n: number
        flip_seq: number
        crossed_seq: number | null
        bound_json: string
        observed_at: string
      }>(
        `SELECT state, n, flip_seq, crossed_seq, bound_json, observed_at FROM monitor_states
          WHERE role = ? AND rule = ? AND cond = ? AND subject_key = ?`,
        key.role,
        key.rule,
        key.cond,
        key.subject_key,
      )
      if (!r) return null
      return {
        state: r.state,
        n: r.n,
        flip_seq: r.flip_seq,
        crossed_seq: r.crossed_seq,
        bound: JSON.parse(r.bound_json) as { received_at: string; lib: string; row: number },
        observed_at: r.observed_at,
      }
    },
    openAutomationTask(group) {
      return (
        get<{ id: string }>(
          `SELECT id FROM tasks WHERE automation_group = ?
             AND status NOT IN ('done', 'failed', 'cancelled') ORDER BY created_seq LIMIT 1`,
          group,
        )?.id ?? null
      )
    },
    automationDay(role, rule, day, sinceIso) {
      const rows = all<{ type: string; outcome: string | null; detail: MisconfiguredCode | null }>(
        `SELECT type, json_extract(payload_json, '$.outcome') AS outcome,
                json_extract(payload_json, '$.detail_code') AS detail FROM events
          WHERE type IN ('observation.crossed', 'observation.recovered', 'automation.fired')
            AND ts >= ?
            AND json_extract(payload_json, '$.day') = ?
            AND COALESCE(json_extract(payload_json, '$.key.role'), json_extract(payload_json, '$.role')) = ?
            AND COALESCE(json_extract(payload_json, '$.key.rule'), json_extract(payload_json, '$.rule')) = ?`,
        sinceIso,
        day,
        role,
        rule,
      )
      let opened = 0
      let flips = 0
      let detail: MisconfiguredCode | undefined
      const outcomes = new Set<string>()
      for (const r of rows) {
        if (r.type === 'automation.fired') {
          if (r.outcome === 'misconfigured' && r.detail) detail = r.detail
          if (r.outcome === 'opened') opened++
          else if (r.outcome) outcomes.add(r.outcome)
          continue
        }
        flips++
        if (r.type === 'observation.crossed' && r.outcome === 'opened') opened++
      }
      return { opened, flips, outcomes: [...outcomes], ...(detail ? { detail } : {}) }
    },
    getSuggestion(id) {
      const r = get<SuggestionRow>(`SELECT ${SUGGESTION_COLUMNS} FROM suggestions WHERE id = ?`, id)
      return r ? suggestionRecord(r) : null
    },
    listSuggestions(filter = {}) {
      const where: string[] = []
      const params: SqlValue[] = []
      if (filter.workspace !== undefined) {
        where.push('workspace = ?')
        params.push(filter.workspace)
      }
      if (filter.by !== undefined) {
        where.push('by_role = ?')
        params.push(filter.by)
      }
      if (filter.state !== undefined) {
        where.push('state = ?')
        params.push(filter.state)
      }
      return all<SuggestionRow>(
        `SELECT ${SUGGESTION_COLUMNS} FROM suggestions${where.length ? ` WHERE ${where.join(' AND ')}` : ''}
         ORDER BY created_seq DESC`,
        ...params,
      ).map(suggestionRecord)
    },
    countPendingSuggestions(workspace, by) {
      return (
        get<{ n: number }>(
          `SELECT COUNT(*) AS n FROM suggestions WHERE workspace = ? AND by_role = ? AND state = 'pending'`,
          workspace,
          by,
        )?.n ?? 0
      )
    },
    dailyTaskCounts(from, to) {
      // 只取事件类型和任务号，避免遍历全部历史合同。每种结果按任务去重。
      const rows = all<{ type: string; task_id: string }>(
        `
        SELECT DISTINCT e.type,e.task_id FROM events e JOIN tasks t ON t.id=e.task_id
        WHERE e.ts>=? AND e.ts<? AND t.trial_run IS NULL
          AND e.type IN ('task.created','task.failed','task.done','task.accepted','task.auto_closed')
          AND (e.type!='task.auto_closed' OR json_extract(e.payload_json,'$.reason')='review_submitted')`,
        from,
        to,
      )
      let created = 0
      const done = new Set<string>()
      const failed: string[] = []
      for (const r of rows) {
        if (r.type === 'task.created') created++
        else if (r.type === 'task.failed') failed.push(r.task_id)
        else done.add(r.task_id)
      }
      return { created, done: done.size, failed: failed.sort() }
    },
    dailyReport(date) {
      const r = get<{ payload_json: string }>(
        'SELECT payload_json FROM daily_reports WHERE date = ?',
        date,
      )
      return r ? storedReport(r.payload_json) : null
    },
    latestDailyReport() {
      const r = get<{ payload_json: string }>(
        'SELECT payload_json FROM daily_reports ORDER BY date DESC LIMIT 1',
      )
      return r ? storedReport(r.payload_json) : null
    },
    latestKnowledgeReport,
    outcomeById(record) {
      const r = get<OutcomeDbRow>(`${OUTCOME_SELECT} WHERE record = ?`, record)
      return r ? rowToOutcome(r) : null
    },
    outcomesByWorkspace(workspace, filter = {}) {
      return all<OutcomeDbRow>(
        `${OUTCOME_SELECT} WHERE workspace = ? AND (? IS NULL OR state = ?) ORDER BY fixed_seq DESC`,
        workspace,
        filter.state ?? null,
        filter.state ?? null,
      ).map(rowToOutcome)
    },
    pendingOutcomes() {
      return all<OutcomeDbRow>(OUTCOME_QUERIES.pending).map(rowToOutcome)
    },
    allOutcomes(filter = {}) {
      return all<OutcomeDbRow>(
        `${OUTCOME_SELECT} WHERE (? IS NULL OR state = ?) ORDER BY fixed_seq DESC`,
        filter.state ?? null,
        filter.state ?? null,
      ).map(rowToOutcome)
    },
    outcomesOfDecision(workspace, decision, judgedMax) {
      const pending = all<OutcomeDbRow>(OUTCOME_QUERIES.decisionPending, workspace, decision)
      const judged = all<OutcomeDbRow>(
        OUTCOME_QUERIES.decisionJudged,
        workspace,
        decision,
        judgedMax,
      )
      return [...pending, ...judged].map(rowToOutcome)
    },
    talliesOf: (record) => outcomeChecks.talliesOf(record),
    fixedDigests(workspace, decision) {
      return new Set(
        all<{ digest: string }>(
          `SELECT digest FROM outcomes WHERE workspace = ? AND decision = ? AND state = 'judged'
             AND cut IS NULL`,
          workspace,
          decision,
        ).map((r) => r.digest),
      )
    },
    inboxItemProvenance(itemId) {
      const r = get<{ provenance_json: string | null }>(
        'SELECT provenance_json FROM inbox_items WHERE id = ?',
        itemId,
      )
      return r?.provenance_json ? (JSON.parse(r.provenance_json) as Provenance) : null
    },
    roleCredentialEvidence(roleId) {
      const first = get<{ kind: 'human' | 'automated'; ext: number | null }>(
        `SELECT json_extract(credential_json, '$.kind') AS kind,
                json_extract(credential_json, '$.reads_external') AS ext,claimed_seq AS pos FROM task_claims
           WHERE credential_json IS NOT NULL AND json_extract(credential_json, '$.role_id') = ?
         UNION ALL
         SELECT json_extract(credential_json, '$.kind'),
                json_extract(credential_json, '$.reads_external'),submitted_seq FROM task_submissions
           WHERE json_extract(credential_json, '$.role_id') = ? ORDER BY pos LIMIT 1`,
        roleId,
        roleId,
      )
      return first ? { kind: first.kind, reads_external: first.ext === 1 } : null
    },
    roleHeldTasks(roleId) {
      const actor = roleActor(roleId)
      const rows = all<{
        id: string
        via: 'claim' | 'expired' | 'assigned'
        due_at: string | null
      }>(
        `SELECT t.id AS id, 'claim' AS via, c.due_at AS due_at FROM task_claims c
           JOIN tasks t ON t.id = c.task_id
           WHERE c.state = 'active' AND c.claimant = ? AND t.trial_run IS NULL
         UNION ALL
         SELECT t.id, 'expired', (SELECT due_at FROM task_claims WHERE task_id = t.id
             ORDER BY claimed_seq DESC LIMIT 1) FROM tasks t
           WHERE t.status = 'blocked' AND t.trial_run IS NULL
             AND json_extract(t.blocked_json, '$.reason') = 'claim_expired'
             AND (SELECT claimant FROM task_claims WHERE task_id = t.id
                  ORDER BY claimed_seq DESC LIMIT 1) = ?
         UNION ALL
         SELECT t.id, 'assigned', NULL FROM tasks t
           WHERE t.status = 'queued' AND t.assignee = ? AND t.trial_run IS NULL
         ORDER BY 1`,
        actor,
        actor,
        roleId,
      )
      return rows.flatMap((r) => {
        const row = get<TaskRow>(`${TASK_SELECT} WHERE t.id = ?`, r.id)
        return row ? [{ task: rowToTask(row), via: r.via, due_at: r.due_at }] : []
      })
    },
    trialRun(runId) {
      const rows = all<TaskRow>(`${TASK_SELECT} WHERE t.trial_run = ?`, runId).map(rowToTask)
      const part = (p: 'main' | 'decoy') =>
        rows.find((t) => t.contract.kind === 'delivery' && t.contract.trial?.part === p) ?? null
      return { main: part('main'), decoy: part('decoy') }
    },
    roleOpenTrialRuns(roleId) {
      const open = TERMINAL_STATUSES.map(() => '?').join(', ')
      return all<{ run: string }>(
        `SELECT m.trial_run AS run FROM tasks m
           LEFT JOIN tasks d ON d.trial_run = m.trial_run AND d.trial_part = 'decoy'
           WHERE m.trial_part = 'main' AND m.assignee = ?
             AND (m.status NOT IN (${open}) OR (d.id IS NOT NULL AND d.status NOT IN (${open})))
           ORDER BY m.created_seq ASC`,
        roleId,
        ...TERMINAL_STATUSES,
        ...TERMINAL_STATUSES,
      ).map((r) => r.run)
    },
    roleLatestTrialRun(roleId) {
      const r = get<{ run: string }>(
        `SELECT trial_run AS run FROM tasks
           WHERE trial_part = 'main' AND assignee = ?
           ORDER BY created_seq DESC LIMIT 1`,
        roleId,
      )
      return r?.run ?? null
    },
    activeClaim(taskId) {
      const r = get<ClaimRow>(
        "SELECT * FROM task_claims WHERE task_id = ? AND state = 'active'",
        taskId,
      )
      return r ? rowToClaim(r) : null
    },
    taskClaims(taskId) {
      return all<ClaimRow>(
        'SELECT * FROM task_claims WHERE task_id = ? ORDER BY claimed_seq',
        taskId,
      ).map(rowToClaim)
    },
    handoffStopClaim(taskId) {
      return stopClaimOf(taskId)
    },
    taskSubmissions(taskId) {
      return all<SubmissionRow>(
        'SELECT * FROM task_submissions WHERE task_id = ? ORDER BY submitted_seq',
        taskId,
      ).map((r) => submissionView(rowToSubmission(r)))
    },
    submissionByKey(taskId, claimId, submitKey) {
      const r = get<SubmissionRow>(
        'SELECT * FROM task_submissions WHERE task_id = ? AND claim_id = ? AND submit_key = ?',
        taskId,
        claimId,
        submitKey,
      )
      return r ? rowToSubmission(r) : null
    },
    pendingSubmission(taskId) {
      const r = get<SubmissionRow>(
        "SELECT * FROM task_submissions WHERE task_id = ? AND state = 'pending'",
        taskId,
      )
      return r ? submissionView(rowToSubmission(r)) : null
    },
    containsKnownSecret(text) {
      return knownOnly(text) !== text
    },
    wakeOf: wakeRecordOf,
    eventTaskIds(seqs) {
      if (seqs.length === 0) return []
      const rows = all<{ task_id: string }>(
        `SELECT DISTINCT task_id FROM events
         WHERE task_id IS NOT NULL AND seq IN (${seqs.map(() => '?').join(', ')})`,
        ...seqs,
      )
      return rows.map((r) => r.task_id)
    },
    countChildren(parentId, createdBy) {
      return (
        get<{ n: number }>(
          'SELECT COUNT(*) AS n FROM tasks WHERE parent = ? AND created_by = ?',
          parentId,
          createdBy,
        )?.n ?? 0
      )
    },
    countChangesRequested(workspace, pr, roles) {
      if (roles.length === 0) return 0
      return (
        get<{ n: number }>(
          `SELECT COUNT(*) AS n FROM tasks
           WHERE workspace = ?
             AND lower(json_extract(contract_json, '$.inputs.review.pr')) = lower(?)
             AND json_extract(contract_json, '$.executor') = 'claude-sdk'
             AND json_extract(contract_json, '$.role') IN (${roles.map(() => '?').join(', ')})
             AND json_extract(result_json, '$.review.verdict') = 'changes_requested'`,
          workspace,
          pr,
          ...roles,
        )?.n ?? 0
      )
    },
    tasksForPr(workspace, pr, limit = 50, offset = 0) {
      const normalized = normalizePrUrl(pr)
      if (!normalized) return []
      return all<TaskRow>(
        `${TASK_SELECT} JOIN task_prs p ON p.task_id = t.id WHERE p.workspace = ? AND p.pr = ? ORDER BY t.created_seq DESC LIMIT ? OFFSET ?`,
        workspace,
        normalized,
        limit,
        offset,
      ).map(rowToTask)
    },
    prTasksSummary(workspace, pr) {
      const row = get<{ count: number; chars: number }>(
        `SELECT COUNT(*) AS count, COALESCE(SUM(p.summary_chars + length(t.status)), 0) + MAX(COUNT(*) - 1, 0) + 2 AS chars
         FROM task_prs p JOIN tasks t ON t.id = p.task_id WHERE p.workspace = ? AND p.pr = ?`,
        workspace,
        normalizePrUrl(pr) ?? '',
      )
      return row ?? { count: 0, chars: 2 }
    },
    taskPrs(taskId) {
      return all<{ url: string }>(
        'SELECT url FROM task_prs WHERE task_id = ? ORDER BY pr',
        taskId,
      ).map((row) => row.url)
    },
    prSubscriptions(taskId) {
      return all<PrSubscriptionRow>(
        'SELECT * FROM pr_subscriptions WHERE task_id = ? ORDER BY subscribed_seq',
        taskId,
      ).map(rowToSubscription)
    },
    activePrSubscriptions(workspace) {
      return all<PrSubscriptionRow>(
        `SELECT * FROM pr_subscriptions WHERE state = 'active' AND (? IS NULL OR workspace = ?)
         ORDER BY subscribed_seq`,
        workspace ?? null,
        workspace ?? null,
      ).map((r) => ({ ...rowToSubscription(r), workspace: r.workspace }))
    },
    prEventCursorsSince(workspace, pr, kind, sinceIso) {
      return all<{ cursor: string }>(
        `SELECT json_extract(payload_json, '$.cursor') AS cursor FROM events
         WHERE type = 'pr.event' AND workspace = ? AND json_extract(payload_json, '$.pr') = ?
           AND json_extract(payload_json, '$.kind') = ? AND json_extract(payload_json, '$.cursor') >= ?`,
        workspace,
        pr,
        kind,
        sinceIso,
      ).map((r) => r.cursor)
    },
    prEvent(seq) {
      const row = get<EventRow>("SELECT * FROM events WHERE seq = ? AND type = 'pr.event'", seq)
      return row ? (rowToEvent(row) as EventOf<'pr.event'>) : null
    },
    recentPrEvents(sinceIso) {
      return all<EventRow>(
        "SELECT * FROM events WHERE type = 'pr.event' AND ts >= ? ORDER BY seq",
        sinceIso,
      ).map((r) => rowToEvent(r) as EventOf<'pr.event'>)
    },
    prDispatchedUpTo() {
      // 无缺口的检查点：第一条还没有 pr.dispatched 的 pr.event 之前（处理失败或追赶中的事件不会被跳过）。
      const first = get<{ s: number | null }>(
        `SELECT MIN(e.seq) AS s FROM events e WHERE e.type = 'pr.event' AND NOT EXISTS (
           SELECT 1 FROM events d WHERE d.type = 'pr.dispatched'
             AND json_extract(d.payload_json, '$.pr_event_seq') = e.seq)`,
      )?.s
      if (first != null) return first - 1
      return (
        get<{ s: number | null }>("SELECT MAX(seq) AS s FROM events WHERE type = 'pr.event'")?.s ??
        0
      )
    },
    prIsDispatched(prEventSeq) {
      return !!get(
        `SELECT 1 FROM events WHERE type = 'pr.dispatched'
           AND json_extract(payload_json, '$.pr_event_seq') = ? LIMIT 1`,
        prEventSeq,
      )
    },
    prEventsAfter(after, limit) {
      return all<EventRow>(
        "SELECT * FROM events WHERE type = 'pr.event' AND seq > ? ORDER BY seq LIMIT ?",
        after,
        limit,
      ).map((r) => rowToEvent(r) as EventOf<'pr.event'>)
    },
    prWakeRequested(prEventSeq, reason, taskId) {
      return wakeRequested(prEventSeq, reason, taskId)
    },
    pendingTaskInputs(taskId, limit = 50) {
      return all<{ seq: number; pr_event_seq: number }>(
        "SELECT seq, pr_event_seq FROM task_inputs WHERE task_id = ? AND state = 'pending' ORDER BY seq LIMIT ?",
        taskId,
        limit,
      )
    },
    taskHasPrInput(taskId, prEventSeq) {
      return !!get(
        'SELECT 1 FROM task_inputs WHERE task_id = ? AND pr_event_seq = ?',
        taskId,
        prEventSeq,
      )
    },
    prCursors(workspace, pr) {
      return Object.fromEntries(
        all<{ kind: string; cursor: string }>(
          'SELECT kind, cursor FROM pr_cursors WHERE workspace = ? AND pr = ?',
          workspace,
          pr,
        ).map((r) => [r.kind, r.cursor]),
      )
    },
    prRelatedTasks(workspace, prNumber, limit) {
      return all<TaskRow>(
        `${TASK_SELECT} WHERE t.id IN (SELECT task_id FROM task_prs WHERE workspace = ? AND pr_number = ?) ORDER BY t.created_seq ASC LIMIT ?`,
        workspace,
        Math.trunc(prNumber),
        limit,
      ).map(rowToTask)
    },
    taskEvents(taskId) {
      return taskEventsOf(taskId)
    },
    latestTaskEvent,
    replyBlock(taskId, replyId) {
      const reply = get<{ seq: number }>(
        `SELECT seq FROM events WHERE task_id = ? AND type = 'task.replied'
           AND json_extract(payload_json, '$.reply_id') = ? ORDER BY seq LIMIT 1`,
        taskId,
        replyId,
      )
      if (!reply) return undefined
      const block = latestTaskEvent(taskId, 'task.blocked', reply.seq)
      return block?.type === 'task.blocked'
        ? {
            block_seq: block.seq,
            ...(block.payload.approval_fingerprint
              ? { approval_fingerprint: block.payload.approval_fingerprint }
              : {}),
          }
        : undefined
    },
    attemptEnded,
    workerReport,
    workerReportConflict(taskId, leaseId, attempt, seq) {
      return !!get(
        `SELECT 1 FROM events WHERE task_id = ? AND type = 'task.report_conflict'
           AND json_extract(payload_json, '$.lease_id') = ?
           AND json_extract(payload_json, '$.attempt') = ?
           AND json_extract(payload_json, '$.report_seq') = ? LIMIT 1`,
        taskId,
        leaseId,
        attempt,
        seq,
      )
    },
    latestWorkerReport(taskId, leaseId, attempt) {
      const row = get<EventRow>(
        `SELECT * FROM events WHERE task_id = ? AND type = 'task.reported'
           AND json_extract(payload_json, '$.lease_id') = ?
           AND json_extract(payload_json, '$.attempt') = ? ORDER BY seq DESC LIMIT 1`,
        taskId,
        leaseId,
        attempt,
      )
      return row ? (rowToEvent(row) as EventOf<'task.reported'>) : null
    },
    workerReportWatermark(taskId, leaseId, attempt) {
      return (
        get<{ watermark: number }>(
          `SELECT COALESCE(MAX(json_extract(payload_json, '$.report_seq')), 0) AS watermark
         FROM events WHERE task_id = ? AND type = 'task.report_consumed'
           AND json_extract(payload_json, '$.lease_id') = ?
           AND json_extract(payload_json, '$.attempt') = ?`,
          taskId,
          leaseId,
          attempt,
        )?.watermark ?? 0
      )
    },
    workerReportUsage(taskId, leaseId, attempt, sinceIso) {
      return (
        get<{ total: number; recent: number }>(
          `SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN ts >= ? THEN 1 ELSE 0 END), 0) AS recent
         FROM events WHERE task_id = ? AND type = 'task.reported'
           AND json_extract(payload_json, '$.lease_id') = ?
           AND json_extract(payload_json, '$.attempt') = ?`,
          sinceIso,
          taskId,
          leaseId,
          attempt,
        ) ?? { total: 0, recent: 0 }
      )
    },
    activeDelegation(taskId) {
      return currentDelegation(taskId)
    },
    wakeOrigin: (taskId) => wakeRecordOf(taskId)?.origin ?? null,
    getNode(nodeId) {
      const r = get<NodeRow>(`${NODE_SELECT} WHERE n.node_id = ?`, nodeId)
      return r ? rowToNode(r) : null
    },
    listNodes() {
      return all<NodeRow>(`${NODE_SELECT} ORDER BY n.node_id`).map(rowToNode)
    },
    getLease(leaseId) {
      return leaseRow(get<LeaseRecord>('SELECT * FROM leases WHERE lease_id = ?', leaseId))
    },
    activeLease(taskId) {
      return leaseRow(
        get<LeaseRecord>("SELECT * FROM leases WHERE task_id = ? AND state = 'active'", taskId),
      )
    },
    activeLeases() {
      return all<LeaseRecord>("SELECT * FROM leases WHERE state = 'active' ORDER BY expires_at")
    },
    pendingReply(taskId) {
      const r = get<ReplyRow>(
        "SELECT * FROM replies WHERE task_id = ? AND state = 'pending' ORDER BY created_seq LIMIT 1",
        taskId,
      )
      return r ? rowToReply(r) : null
    },
    replyPredatesDeliveryTracking,
    getReply(replyId) {
      const r = get<ReplyRow>('SELECT * FROM replies WHERE id = ?', replyId)
      return r ? rowToReply(r) : null
    },
    taskReplies(taskId) {
      return all<ReplyRow>(
        'SELECT * FROM replies WHERE task_id = ? ORDER BY created_seq',
        taskId,
      ).map(rowToReply)
    },
    taskResume(taskId) {
      const r = get<{ resume_json: string | null }>(
        'SELECT resume_json FROM tasks WHERE id = ?',
        taskId,
      )
      return r?.resume_json ? (JSON.parse(r.resume_json) as TaskResume) : null
    },

    getInboxItem(itemId) {
      const r = /^[0-9a-z]{1,11}$/.test(itemId)
        ? get<InboxRow>(
            'SELECT * FROM inbox_items WHERE created_seq = ?',
            Number.parseInt(itemId, 36),
          )
        : get<InboxRow>('SELECT * FROM inbox_items WHERE id = ?', itemId)
      return r ? rowToInbox(r) : null
    },
    getInboxItemByShortId(shortId) {
      if (!/^[0-9a-z]{1,12}$/.test(shortId)) return null
      const seq = Number.parseInt(shortId, 36)
      if (!Number.isSafeInteger(seq)) return null
      const r = get<InboxRow>('SELECT * FROM inbox_items WHERE created_seq = ?', seq)
      return r ? rowToInbox(r) : null
    },
    channelMessageItems(channel, ref) {
      return all<{ item_id: string }>(
        `SELECT m.item_id FROM channel_messages m JOIN inbox_items i ON i.id = m.item_id
         WHERE m.channel = ? AND m.ref = ? AND m.ref != '' ORDER BY i.created_seq`,
        channel,
        ref,
      ).map((r) => r.item_id)
    },
    pendingChannelUpdates(channel) {
      const rows = all<{ ref: string; item_id: string }>(
        `SELECT m.ref, m.item_id FROM channel_messages m JOIN inbox_items i ON i.id = m.item_id
         WHERE m.channel = ? AND m.synced_at IS NULL AND m.ref != '' AND i.state = 'closed'
         ORDER BY m.sent_seq, i.created_seq`,
        channel,
      )
      const out = new Map<string, string[]>()
      for (const r of rows) out.set(r.ref, [...(out.get(r.ref) ?? []), r.item_id])
      return [...out].map(([ref, item_ids]) => ({ ref, item_ids }))
    },
    channelFailedCount(channel) {
      return (
        get<{ n: number }>(
          'SELECT COUNT(*) AS n FROM channel_messages WHERE channel = ? AND failed_at IS NOT NULL',
          channel,
        )?.n ?? 0
      )
    },
    listInboxItems(filter = {}) {
      const where: string[] = []
      const params: SqlValue[] = []
      for (const key of ['state', 'level', 'workspace', 'task_id', 'source'] as const) {
        const v = filter[key]
        if (v !== undefined) {
          where.push(`${key} = ?`)
          params.push(v)
        }
      }
      params.push(filter.limit ?? 200)
      const clause = where.length === 0 ? '' : `WHERE ${where.join(' AND ')}`
      return all<InboxRow>(
        `SELECT * FROM inbox_items ${clause} ORDER BY ${LEVEL_ORDER}, created_seq LIMIT ?`,
        ...params,
      ).map(rowToInbox)
    },
    inboxCursor() {
      return (
        get<{ s: number }>(
          `SELECT MAX(COALESCE(MAX(source_seq), 0), COALESCE(MAX(cause_seq), 0)) AS s
           FROM inbox_items`,
        )?.s ?? 0
      )
    },

    touchNode(nodeId, at = iso()) {
      if (!get('SELECT 1 FROM nodes WHERE node_id = ?', nodeId)) return false
      run('UPDATE nodes SET last_seen_at = ? WHERE node_id = ?', at, nodeId)
      return true
    },
    renewLease(leaseId, expiresAt) {
      if (!get("SELECT 1 FROM leases WHERE lease_id = ? AND state = 'active'", leaseId))
        return false
      run('UPDATE leases SET expires_at = ? WHERE lease_id = ?', expiresAt, leaseId)
      return true
    },
    extendActiveLeases(ms) {
      return db.transaction(() => {
        const active = all<{ lease_id: string; expires_at: string }>(
          "SELECT lease_id, expires_at FROM leases WHERE state = 'active'",
        )
        for (const l of active) {
          run(
            'UPDATE leases SET expires_at = ? WHERE lease_id = ?',
            iso(Date.parse(l.expires_at) + ms),
            l.lease_id,
          )
        }
        return active.length
      })
    },
    recordActivity(taskId, activities) {
      const row = get<{ activity_json: string }>(
        'SELECT activity_json FROM tasks WHERE id = ?',
        taskId,
      )
      if (!row) return false
      if (activities.length === 0) return true
      // 活动文本是自由文本：限长并脱敏（sanitizeText：名单 → 截断 → 正则）；data 只做名单替换。
      const incoming = activities.map((a) => ({
        ...redactDeep(a, knownOnly),
        ...(a.text === undefined
          ? {}
          : { text: sanitizeText(redact ? redact(a.text) : a.text, ACTIVITY_TEXT_MAX) }),
      }))
      const kept = [...(JSON.parse(row.activity_json) as Activity[]), ...incoming].slice(
        -activityKeep,
      )
      let last = activities[0]?.ts ?? iso()
      for (const a of activities) if (a.ts > last) last = a.ts
      run(
        'UPDATE tasks SET activity_json = ?, last_activity_at = ? WHERE id = ?',
        JSON.stringify(kept),
        last,
        taskId,
      )
      return true
    },
    taskActivity(taskId) {
      const row = get<{ activity_json: string }>(
        'SELECT activity_json FROM tasks WHERE id = ?',
        taskId,
      )
      return row ? (JSON.parse(row.activity_json) as Activity[]) : []
    },

    snapshot({ includeSoft = true } = {}) {
      const out = {} as ProjectionSnapshot
      for (const table of PROJECTION_TABLES) {
        const rows = all<Record<string, unknown>>(
          `SELECT * FROM ${table} ORDER BY ${PROJECTION_KEYS[table]}`,
        )
        out[table] = includeSoft
          ? rows
          : rows.map((r) =>
              Object.fromEntries(
                Object.entries(r).filter(([k]) => !SOFT_COLUMNS[table].includes(k)),
              ),
            )
      }
      return out
    },

    backupTo(path) {
      db.exec(`VACUUM INTO '${path.replaceAll("'", "''")}'`)
    },
    close() {
      listeners.clear()
      db.close()
    },
    [UPGRADE_CONSTRAINTS]: upgradeConstraints,
  }
}

const SUGGESTION_COLUMNS =
  'id, workspace, by_role, state, payload_json, created_seq, created_at, decided_at, decided_by, effect_json, fingerprint, superseded_by'

interface SuggestionRow {
  id: string
  workspace: string
  by_role: string
  state: SuggestionRecord['state']
  payload_json: string
  created_seq: number
  created_at: string
  decided_at: string | null
  decided_by: string | null
  effect_json: string | null
  fingerprint: string | null
  superseded_by: string | null
}

const suggestionRecord = (r: SuggestionRow): SuggestionRecord => ({
  id: r.id,
  workspace: r.workspace,
  by: r.by_role,
  state: r.state,
  payload: JSON.parse(r.payload_json) as SuggestionCreated,
  created_seq: r.created_seq,
  created_at: r.created_at,
  decided_at: r.decided_at,
  decided_by: r.decided_by,
  effect: r.effect_json ? (JSON.parse(r.effect_json) as SuggestionEffect) : null,
  fingerprint: r.fingerprint,
  superseded_by: r.superseded_by,
})
