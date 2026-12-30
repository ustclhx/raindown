import {
  type AutoApplyStatus,
  type AwaitPickup,
  basisRules,
  CHECKERS,
  type CheckResult,
  type ClaimView,
  type Credential,
  canonicalJson,
  checkTaskEvent,
  currentBasis,
  type DailyReport,
  type Database,
  type DeliverableSpec,
  type DeliveryContract,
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
  isQueueEvent,
  isRoleCredential,
  isStrictScopeType,
  type LedgerEvent,
  type LedgerEventDraft,
  type ListTasksQuery,
  type MisconfiguredCode,
  mustRead,
  NEW_REV_REQUEUES,
  type NormalizedField,
  type OutcomeFixed,
  type OutcomeJudged,
  type OutcomeTallied,
  ok,
  openDatabase,
  type PinnedDeliverable,
  type Provenance,
  parseLedgerEventDraft,
  parseRoleActor,
  type QueueEvent,
  questionsWithoutAnswer,
  REPORT_AUTO_ACCEPTED_MAX,
  type RebuildData,
  type ReplyView,
  type ReportBotsRead,
  type ReportKnowledge,
  type Result,
  type RoleTaskLookup,
  reportPatrolOf,
  roleActor,
  type SqlValue,
  type SubmissionView,
  type SuggestionCreated,
  type SuggestionEffect,
  type SuggestionVerdict,
  signOffInOrder,
  type TaskBasisKind,
  type TaskStatus,
  type TaskView,
  TERMINAL_STATUSES,
  TRIAL_DELIVERABLE,
  type TrialStep,
  taskBasis,
  taskKnowledgeWriteProblem,
  trialCodeOf,
  trialDecoyContract,
  trialMainContract,
  trialMainGoal,
  trialResult,
  USER_ACTOR,
  type VisibilitySource,
  visibilityTask,
  type WakePlan,
  wakePlanOf,
  withDeliverableDefaults,
} from '@raindown/core'
import type { z } from 'zod'
import type { FlowRunRow } from '../flows/types.ts'
import { type Applier, createApplier } from './apply.ts'
import {
  askProblem,
  blockProblem,
  closeProblem,
  decideProblem,
  noteProblem,
  submitProblem,
  waitingApproval,
} from './approvals.ts'
import { arrivalOf, arrivalProblem } from './arrival.ts'
import { createAutoApplyReader } from './auto-apply.ts'
import { createBasisChecks } from './basis-checks.ts'
import {
  CHAT_EVENTS,
  type ChatReader,
  type ChatTextInput,
  createChatQueries,
  createChatTexts,
} from './chat.ts'
import { createChatChecks } from './chat-checks.ts'
import {
  createFlowReads,
  type FlowPending,
  type LedgerRunFacts,
  type MissedEvent,
  type PlannedRecord,
} from './flow.ts'
import { createFlowChecks } from './flow-checks.ts'
import { createKnowledgeChecks } from './knowledge-checks.ts'
import { createNormReviews } from './norm-reviews.ts'
import {
  createObservationChecks,
  type Settlement,
  type SettlementOptions,
} from './observation-checks.ts'
import {
  createOutcomeChecks,
  OUTCOME_QUERIES,
  OUTCOME_SELECT,
  type OutcomeBatch,
} from './outcome-checks.ts'
import { knowledgeIn, pageRead, unreadPages } from './page-reads.ts'
import type { EventFilter, LedgerMaintenance, LedgerReader } from './port.ts'
import {
  CONSTRAINT_UPGRADE_TABLES,
  FLOW_RUN_INDEX_DDL,
  KB_MISSED_INDEX_DDL,
  LEDGER_COLUMN_MIGRATIONS,
  LEDGER_DDL,
  PROJECTION_KEYS,
  PROJECTION_TABLES,
  type ProjectionTable,
  RETIRED_INDEXES,
  RETIRED_TABLES,
} from './schema.ts'
import { knownSecretRedactor, scrubPayload, verbatimSecret } from './scrub.ts'
import { isReservedIdempotencyKey, type TaskEntry, taskKeyPrefix } from './task-rules.ts'
import { UNOPENED_HINT, unopenedIn, unopenedInLedger } from './unopened.ts'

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
  /** 批准或自动生效时记下的指纹；没生效为 null。 */
  fingerprint: string | null
  superseded_by: string | null
  /** 按规则能不能自动生效；原因代码在 `payload.lane`。任务建议与没判过的旧记录为 null。 */
  lane: 'auto' | 'owner' | null
  /** 本人裁决时算不算试判的样本，与当时的判断；没记过为 null。 */
  counted: boolean | null
  verdict: SuggestionVerdict | null
  /** 本人退回的原因与时间；没退过为 null。 */
  reverted: (Omit<EventPayload<'suggestion.reverted'>, 'id'> & { at: string }) | null
  /** 退回之后文件恢复了没有；退过而这里为 null，就是停在了恢复途中。 */
  restored:
    | { restored: true; commit: string; at: string }
    | { restored: false; reason: string; at: string }
    | null
}

export interface SuggestionFilter {
  workspace?: string | undefined
  by?: string | undefined
  state?: SuggestionRecord['state'] | undefined
  lane?: 'auto' | undefined
  /** 只要退回已记下、文件还没有恢复结果的。 */
  unfinishedRevert?: true | undefined
}

export interface AppendOptions {
  /** 操作者，写入事件信封的 `actor`。 */
  actor: string
  /**
   * 逐条覆盖操作者（与 drafts 按下标对应，缺省项用 `actor`）。只供中枢内部在同一事务里写入不同身份的
   * 事件；草稿自身的 `actor` 字段始终被忽略。每条事件仍按
   * 写入身份白名单（`EVENT_ACTORS`）校验。给出时长度必须等于 drafts，否则整体不写（`invalid_arguments`）。
   */
  actors?: readonly (string | undefined)[]
  /**
   * 写入前在**同一事务**里执行的额外核对（只读投影，不写任何东西）：失败时整体不写。
   * 用于必须与写入原子完成的核对，例如核对任务此刻的状态。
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
  /**
   * 这批是中枢自己核对过平台上的答复之后写的（add-platform-signoff D6）：只有带它，签收、退回才能写
   * `platform_answer`。接口、命令行、上报和导入都不经过这里，带不进来。
   */
  platformSignOff?: true
  /** 这批里新说的话的正文（add-conversation D1）：和 `chat.*` 事件一一对上，同一个写事务写入。 */
  texts?: readonly ChatTextInput[]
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
  /** 写入 `hub.rebuilt` 的操作者，默认 `hub`。 */
  actor?: string
}

export interface OpenLedgerOptions {
  /** 毫秒时钟，默认 `Date.now`；事件 ts 取自它。测试可注入。 */
  now?: () => number
  /**
   * 写入前对事件载荷中所有字符串做的替换（secret-hygiene "已知密钥值写出前遮掉"）。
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

/**
 * 一张任务此刻的"一轮"（add-bot-connect D16）：待领的是最近一次入队事件，等角色来取的是带 `await_pickup`
 * 的那条事件（本人回答、退回、转给角色）。
 */
export type RoundEvent =
  | QueueEvent
  | EventOf<'task.unblocked' | 'task.returned' | 'task.handed_off'>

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
  /** 清空投影并按 seq 重放全部事件，最后写入 `hub.rebuilt`。 */
  rebuild(opts?: RebuildOptions): Result<RebuildData>

  /** 最近一条事件；beforeSeq 用于取得本次 hub.started 之前的恢复边界。 */
  latestEvent(beforeSeq?: number, type?: EventType): LedgerEvent | null
  /** 某类型、`ts` 在 [fromIso, toIso) 内、seq > afterSeq（缺省 0）的事件，按 seq 升序，最多 limit 条。 */
  eventsBetween(
    type: EventType,
    fromIso: string,
    toIso: string,
    limit?: number,
    afterSeq?: number,
  ): LedgerEvent[]
  /**
   * 某类型中载荷字段 `key`（顶层）等于 `value` 的事件，按 seq 升序（收件箱启动补建条目时按载荷查找）。
   */
  eventsByPayload(type: EventType, key: string, value: string): LedgerEvent[]
  /** 建单时固定过这一页（规范、做法、必读页、技能）的任务，没结束的在前，各自新的在前，最多 `limit` 张。 */
  tasksPinning(entry: string, limit: number): string[]

  getTask(id: string): TaskView | null
  /** 仅供中枢内部检查，不混入对外任务视图。 */
  taskObservation(id: string): {
    readonly: boolean
    automation_group: string | null
    external: Provenance | null
    evidence: (EvidenceStatus & { submission_id: string }) | null
    /** 等验收的这一份还在等哪几个角色核规范。 */
    reviewers: string[]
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
  /**
   * 没人来领的候选（add-bot-access D13，按投影找）：待领、指派了角色、不是试单、本轮还没记过的交付任务编号，
   * 按建任务先后。是否真的到期由调用方经 `withTaskSnapshot` 在写事务里按最近入队重新判断。
   */
  pickupOverdueCandidates(): string[]
  /**
   * 投影 `tasks.pickup_overdue_seq`（add-bot-access D15，收件箱按轮次判断用）：给了任务编号时只看这一张，
   * 否则列出全部记着没人来领、没来取的任务（即当前轮仍在等的），按事件序号升序。
   */
  pickupOverdueRounds(taskId?: string): { task_id: string; seq: number }[]
  /** 任务此刻在等谁来领或来取的那一轮（add-bot-connect D16）；不在等（含有人正在做）为 null。 */
  taskRound(taskId: string): RoundEvent | null
  /**
   * 没来取的候选（add-bot-connect D16，按投影找）：正在等角色来取、这一轮还没记过的任务编号，按这一轮的先后。
   * 是否真的到期由调用方经 `withTaskSnapshot` 在写事务里重新判断。
   */
  awaitPickupCandidates(): string[]
  findTaskByIdempotencyKey(key: string): TaskView | null
  /**
   * 看板完成列（add-delivery-tasks D11）：最近结束（done / failed / cancelled）的任务，
   * 按 `finished_at` 倒序；给了 workspace 时先按项目过滤再截取 limit 张（缺省 50）。
   */
  recentFinishedTasks(opts?: { workspace?: string; limit?: number; trial?: 'exclude' }): TaskView[]

  // ---- 交付任务的领取与结果单（add-delivery-tasks D4、D5） ----
  /** 任务当前的有效领取；没有时为 null。 */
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
  /** 按领取编号与重发号查提问、报卡住、报失败的旧记录（add-bot-connect D14）；交结果的用 `submissionByKey`。 */
  claimReport(
    claimId: string,
    key: string,
  ): { status: 'question' | 'blocked' | 'failed'; digest: string; seq: number } | null
  /** 任务当前待验收（pending）的结果单；没有时为 null。 */
  pendingSubmission(taskId: string): SubmissionView | null
  /**
   * 一份结果单按此刻的账本该怎么走（add-auto-accept D1）：自动完成、等中枢查完，还是等使用者。
   * 写自动完成的两处与账本自己的核验用同一个判定；试单、审查与没有检查记录的为 null。
   */
  submissionSettlement(
    taskId: string,
    submissionId: string,
    ending?: SettlementOptions['ending'],
  ): Settlement | null

  /** 规范复核核的是哪份结果；不是规范复核为 null。 */
  normReviewTarget(taskId: string): { task: string; submission_id: string } | null
  /** 核这张任务、还没结束的规范复核，和各由谁核。 */
  openNormReviews(taskId: string): { id: string; role: string }[]

  // ---- 角色管理用的查询（add-role-claims D2） ----
  /**
   * 账本里用这个角色的凭据写入过的事实（领取、结果单上的凭据快照）：类别和能读外部内容均取最早一条，缺字段按否（add-observations-and-triage D12）。没有为 null。
   * 使用者转交产生的空凭据领取、指派与试单目标只记标识，不算依据。
   */
  roleCredentialEvidence(
    roleId: string,
  ): { kind: 'human' | 'automated'; reads_external: boolean } | null
  /**
   * 审查任务审的、规范复核核的是哪份结果单，那份是谁交的（add-observations-and-triage D11 的 P9，第 5 节补的读入口）：
   * 取自建单事件与结果单投影的交单人。两种都不是（或任务不存在）为 null。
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
   * 同一个项目的交付任务（不含试单与审查任务，也不含换手后归了别人、它已看不到的），按签收序号倒序最多
   * `limit` 张。项目范围与最终筛选由调用方按现行规则做（`selectExperience`）。
   */
  roleExperienceRows(roleId: string, workspace: string, limit: number): ExperienceRow[]
  /** 收件箱条目的来源标记（D12：派生的条目记下来源标记，出口据此处理）；没有为 null。 */
  inboxItemProvenance(itemId: string): Provenance | null
  /** 一条建议（add-observations-and-triage D13，第 6 节补的读入口，取自投影 `suggestions`）；没有为 null。 */
  getSuggestion(id: string): SuggestionRecord | null
  /** 按条件列建议，新的在前。 */
  listSuggestions(filter?: SuggestionFilter): SuggestionRecord[]
  /** 自动生效此刻的状态（add-knowledge-evolution D5），从投影现算；`now` 定"最近 30 天"。 */
  autoApplyStatus(now: Date): AutoApplyStatus
  /** 自动生效现在开着时，最近一次开启的事件序号；没开着为 null。 */
  autoApplyOnSince(): number | null
  /** 最近自动生效的几条，新的在前。 */
  autoAppliedSuggestions(limit: number): SuggestionRecord[]
  /** 这个序号之后 Raindown 每一次停用，停用那一刻、那一轮最近 30 天的对错；先停的在前。 */
  autoApplyStoppedSince(seq: number): { applied: number; wrong: number }[]
  /** 退回这一条时让 Raindown 停用了自动生效的原因；没有为 null。 */
  autoApplyStoppedByRevert(id: string): string | null
  /** 这一轮试判（最近一次停用之后）有没有哪份日报提醒过可以开启。 */
  autoApplyReadyTold(): boolean
  /** 把这一条以"内容有误"退回之后，最近 30 天自动生效几条、其中内容有误几条。 */
  autoApplyIfWrong(id: string, now: Date): { applied: number; wrong: number }
  /** 这个角色在这个项目里还没处理的建议条数（每角色每项目最多 20 条，D13）。 */
  countPendingSuggestions(workspace: string, by: string): number
  /** 某一天入账的日报（add-observations-and-triage D16，第 8 节补的读入口，取自投影 `daily_reports`）；没有为 null。 */
  dailyReport(date: string): DailyReport | null
  /** 按当天发生过的事实计任务数，重试不抹掉之前的失败。 */
  /** 另给算进去的任务各是什么来源的；没有来源的不列。 */
  dailyTaskCounts(from: string, to: string): DailyReport['tasks'] & { basis_kinds: TaskBasisKind[] }
  /** 最近一天的日报（按日期）。还没有为 null。 */
  latestDailyReport(): DailyReport | null
  /** 早于指定日期、含知识一节的最近一份日报。 */
  latestKnowledgeReport(before: string): { knowledge: ReportKnowledge } | null
  /** 早于指定日期、读到了 bot 存档的最近一份日报：它的日期与这一节。 */
  latestBotsReport(before: string): { date: string; bots: ReportBotsRead } | null
  /** 早于指定日期、写明没读到 bot 存档的最早一份日报的日期；没有为 null。 */
  firstUnreadBotsReport(before: string): string | null
  /** 早于指定日期、有平台进度一节的最近一份日报里的故障 key；没有为空。 */
  latestProgressKeys(before: string): readonly string[]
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
  /** 指给这个角色、或由它领着的自动化任务里还有没有没结束的（add-knowledge-evolution D2）。 */
  roleHasAutomationTask(roleId: string): boolean
  /**
   * 能算出知识线索的事件（add-knowledge-evolution D2），按先后：这个项目里报了知识问题的结果单、本人的退回
   * （含带原因的重新排队）、搜不到，以及全部项目里没达标的成效判定（决策现在归哪个项目由调用方看知识库）。
   */
  knowledgeSignalEvents(
    workspace: string,
  ): EventOf<
    'task.submitted' | 'task.returned' | 'task.requeued' | 'kb.missed' | 'outcome.judged'
  >[]
  /** 这条规则派过的线索和最近一次派出的时间（毫秒）。 */
  dispatchedSignals(role: string, rule: string): { id: string; at: number }[]
  /** 一轮试单的主任务与诱饵（add-role-claims D13）；没有这一轮时两者都为 null。 */
  trialRun(runId: string): { main: TaskView | null; decoy: TaskView | null }
  /** 指给这个角色、主任务或诱饵还没结束的试单编号（按建立先后）。 */
  roleOpenTrialRuns(roleId: string): string[]
  /** 指给这个角色的最近一轮试单编号（含已结束的）；没跑过为 null。角色页显示"最近一次试单结果"用。 */
  roleLatestTrialRun(roleId: string): string | null
  /** 绑定这份凭据的最近一轮试单编号（add-bot-connect D17）；没有为 null。 */
  credentialLatestTrialRun(credentialId: string): string | null
  /** 有没有一轮通过的试单是用这份凭据交的（add-bot-connect D13）。 */
  credentialPassedTrial(credentialId: string): boolean
  /**
   * 文本里是否含有已登记的密钥值（与账本写入时的名单替换用同一份名单，见 scrub.ts）。
   * 只回答是否命中，不暴露名单里的值；供交付约定加载与结果单检查注入（D2、D10）。
   */
  containsKnownSecret(text: string): boolean
  /**
   * 某任务的全部事件（按 seq）。`only` 写 `stage` 时只给算阶段要看的那几种（`STAGE_EVENTS`），
   * 交结果那条不带正文，`summary`、`fields` 是空的。
   */
  taskEvents(taskId: string, only?: 'stage'): LedgerEvent[]
  /** 最近一份结果单此刻的状态和怎么决定的，不读正文；没交过为 null。 */
  latestDecision(taskId: string): Pick<SubmissionView, 'state' | 'decision'> | null
  /** 任务是第几版（add-task-sharing-rules D3），与 core 的 `taskRev` 相同，只数不读载荷。 */
  taskRev(taskId: string): number
  /** 本任务某类事件在 beforeSeq（不含）之前的最近一条。 */
  latestTaskEvent(taskId: string, type: EventType, beforeSeq?: number): LedgerEvent | null
  /** 回复只绑定到 task.replied 之前最近一次卡住。 */
  replyBlock(taskId: string, replyId: string): { block_seq: number } | undefined
  getReply(replyId: string): ReplyView | null
  /** 某任务的全部回复（按收到先后）。 */
  taskReplies(taskId: string): ReplyView[]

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

  /** 对话（add-conversation D1）：轮次、事件和正文。正文只有这里读得到。 */
  readonly chats: ChatReader

  /** 工作流的一次运行（add-flows 3.2）；没有返回 null。下面几个只给中枢推进和使用者的页面，不直接给角色。 */
  flowRun(run_id: string): FlowRunRow | null
  /** 新开的在前。 */
  flowRuns(filter?: {
    workspace?: string
    /** 哪一页做法开的。 */
    page?: string | undefined
    state?: FlowRunRow['state']
    limit?: number
  }): FlowRunRow[]
  /** 这段时间里开跑的一共占了几个位置（起含、止不含）。 */
  flowSeatsBetween(workspace: string, fromIso: string, toIso: string): number
  /** 升级前开始的运行：只看、只能停掉。领取、清扫、换候补、叫醒和收件箱都问这一处。 */
  isLegacyRun(run_id: string): boolean
  /** 这次运行和它全部任务最新一条事件的序号。 */
  flowRunSeq(run_id: string): number
  /** 这次运行建过的任务，旧的在前。 */
  flowTasks(run_id: string): string[]
  /**
   * 一次运行此刻的全部事实，角色由调用方另放进去；没有这次运行、或是升级前开始的返回 null。`pending` 是马上要写、排在这一批
   * 最前面的那一次决定或上报，算进事实，`seq` 也含它们。
   */
  flowFacts(run_id: string, pending?: FlowPending): LedgerRunFacts | null
  /** 这一页在这个项目不晚于 `until`（本地时间，到分钟）的最近一个计划时刻留下的那一条；没有为 null。 */
  lastPlanned(workspace: string, page: string, until: string): PlannedRecord | null
  /** 没开成、那个时刻以后也没开始过的，每个项目的每一页只有最近一条，旧的在前。 */
  openMissed(): MissedEvent[]

  /** 此刻在不在一次写入里面：里面读到的可能撤销，不能留着下次用。 */
  writing(): boolean

  /** 投影表快照（性质测试与诊断用）。 */
  snapshot(): ProjectionSnapshot
}

/** 打开（必要时创建）账本数据库并建表。 */
export async function openLedger(path: string, opts: OpenLedgerOptions = {}): Promise<LedgerStore> {
  const db = await openDatabase(path)
  const exists = (type: 'table' | 'index', name: string) =>
    db.prepare('SELECT sql FROM sqlite_master WHERE type = ? AND name = ?').get(type, name) as
      | { sql: string }
      | undefined
  // 约束或列改过的投影表（add-observations-and-triage 迁移计划），以及不再使用的表：旧库里还是旧样子才重建。
  const needsUpgrade = () =>
    RETIRED_TABLES.some((name) => exists('table', name)) ||
    CONSTRAINT_UPGRADE_TABLES.some((t) => {
      const sql = exists('table', t.table)?.sql
      if (sql === undefined) return true
      return 'gone' in t ? sql.includes(t.gone) : !sql.includes(t.marker)
    })
  // 建表、补列和投影升级在同一个事务里：中途失败时表结构、事件和投影都与打开前相同。
  try {
    // 投影不用重建时不会重放，处理不了的内容在动任何东西之前先查一遍。
    const unopened = exists('table', 'events') ? unopenedInLedger(db) : null
    if (unopened !== null)
      throw new Error(`账本第 ${unopened.seq} 条是 ${unopened.what}。${UNOPENED_HINT}`)
    // 删掉的内容用零盖掉，不留在库文件里（add-conversation D1，见 `createChatTexts`）。
    db.exec('PRAGMA secure_delete = ON')
    const store = db.transaction(() => {
      db.exec(LEDGER_DDL)
      migrateColumns(db)
      const store = createStore(db, opts)
      if (needsUpgrade()) store[UPGRADE_PROJECTIONS]()
      db.exec(KB_MISSED_INDEX_DDL)
      db.exec(FLOW_RUN_INDEX_DDL)
      return store
    })
    // 上次删了对话、还没清日志就退出的，在这里补上。
    store[RECOVER_CLEANUP]()
    return store
  } catch (err) {
    db.close()
    if (err instanceof Abort)
      throw new Error(`账本升级失败，已整体回滚、保留原数据：${err.message}`)
    throw err
  }
}

/** 只给 `openLedger` 用的内部入口：不在 `LedgerStore` 公开接口里。 */
const UPGRADE_PROJECTIONS = Symbol('upgradeProjections')
const RECOVER_CLEANUP = Symbol('recoverCleanup')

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
  contract_json: string
  deliverable_json: string
  created_at: string
  updated_at: string
  started_at: string | null
  finished_at: string | null
  blocked_json: string | null
  created_by: string
  mandate_json: string | null
  assignee: string | null
  claim_id: string | null
  claim_claimant: string | null
  claim_credential_json: string | null
  claim_assigned_by: 'user' | null
  claim_due_at: string | null
  claim_paused_at: string | null
  claim_claimed_at: string | null
  /** 建单事件里的来源、最近一次 `flow_rework` 的载荷：从事件现取，不占投影的列。 */
  basis_json: string | null
  rework_json: string | null
  last_claimant: string | null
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

/**
 * 阶段由哪几种事件算出来：没人来领、没来取看入队和等它来取的那几种，等验收看点头和 `did`。
 * 算法多认一种事件时这里也要加，由 `test/task-stage-events.test.ts` 检查。
 */
export const STAGE_EVENTS = [
  'task.created',
  'task.requeued',
  'task.handed_off',
  'task.unblocked',
  'task.returned',
  'task.pickup_overdue',
  'task.submitted',
  'task.blocked',
  'task.noted',
  'task.approval_closed',
  'task.failed',
  'task.cancelled',
  'task.auto_closed',
  'task.trial_finished',
] as const satisfies readonly EventType[]

interface DecisionRow {
  state: SubmissionView['state']
  decided_by: string | null
  decided_at: string | null
  self_confirmed: number | null
  decision_text: string | null
  /** 作出决定的那条事件里的 `platform_answer`；从事件现取，不占投影的列。 */
  platform_answer: string | null
}

interface SubmissionRow extends DecisionRow {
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
  decided_seq: number | null
  knowledge: string | null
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

const decisionOf = (r: DecisionRow): SubmissionView['decision'] =>
  r.decided_by === null || r.decided_at === null
    ? null
    : {
        by: r.decided_by,
        at: r.decided_at,
        ...(r.self_confirmed === null ? {} : { self_confirmed: r.self_confirmed === 1 }),
        ...(r.decision_text === null ? {} : { text: r.decision_text }),
        ...(r.platform_answer === null ? {} : { platform_answer: JSON.parse(r.platform_answer) }),
      }

const rowToSubmission = (r: SubmissionRow): SubmissionRecord => ({
  submission_id: r.submission_id,
  task_id: r.task_id,
  claim_id: r.claim_id,
  submitted_by: r.submitted_by,
  credential: JSON.parse(r.credential_json),
  on_behalf_of: r.on_behalf_of,
  summary: r.summary,
  fields: JSON.parse(r.fields_json),
  ...(r.knowledge === null ? {} : { knowledge: JSON.parse(r.knowledge) }),
  deliverable_version: r.deliverable_version,
  submitted_at: r.submitted_at,
  checks: r.checks_json === null ? null : JSON.parse(r.checks_json),
  state: r.state,
  decision: decisionOf(r),
  submit_key: r.submit_key,
  digest: r.digest,
})

/** 读结果单：连同作出决定的那条事件里的平台签收依据，和交单事件里的 `knowledge`。 */
const PLATFORM_ANSWER = `(SELECT json_extract(e.payload_json, '$.platform_answer')
    FROM events e WHERE e.seq = s.decided_seq) AS platform_answer`
const SUBMISSION_SELECT = `SELECT s.*, ${PLATFORM_ANSWER},
  (SELECT json_extract(e.payload_json, '$.knowledge')
    FROM events e WHERE e.seq = s.submitted_seq) AS knowledge
  FROM task_submissions s`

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
  text: string
  by: string
  created_at: string
  state: ReplyView['state']
  delivered_at: string
}

const rowToReply = (r: ReplyRow): ReplyView => ({
  id: r.id,
  task_id: r.task_id,
  kind: r.kind,
  text: r.text,
  by: r.by,
  created_at: r.created_at,
  state: r.state,
  delivered_at: r.delivered_at,
})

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
 * - `unbound`：给没有绑定角色的会话看的，去掉只给经手人看的（add-task-sharing-rules D4）；
 * - `mine`：只留这个角色能领的（待领、没指派或指派给它）与它持有的（有效领取的领取人是它）。
 */
export type TaskListFilter = Partial<Omit<ListTasksQuery, 'trial' | 'mine'>> & {
  open_only?: boolean
  exclude_ids?: readonly string[]
  trial?: 'exclude' | 'only'
  role?: { id: string; workspaces: readonly string[] }
  unbound?: true
  mine?: string
}

function taskListWhere(filter: TaskListFilter): { clause: string; params: SqlValue[] } {
  const where: string[] = []
  const params: SqlValue[] = []
  for (const key of ['workspace', 'status', 'parent'] as const) {
    const v = filter[key]
    if (v !== undefined) {
      where.push(`t.${key} = ?`)
      params.push(v)
    }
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
  if (filter.unbound === true) where.push(`(${NOT_HOLDER_ONLY})`)
  if (filter.role !== undefined) {
    // 与 core 的 canSeeTask 同一规则（守卫测试逐条核对两边一致）。
    where.push(
      `t.workspace IN (SELECT value FROM json_each(?))
       AND ((t.trial_run IS NULL AND t.trial_part IS NULL)
         OR (t.trial_run IS NOT NULL AND t.trial_part = 'main' AND t.assignee = ?
             AND t.status NOT IN (${TERMINAL_STATUSES.map(() => '?').join(', ')})))
       AND ${HOLDER_CAN_SEE}`,
    )
    params.push(
      JSON.stringify(filter.role.workspaces),
      filter.role.id,
      ...TERMINAL_STATUSES,
      ...holderParams(filter.role.id),
    )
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

/** 最近一次领取的人，含已结束的。 */
const LAST_CLAIMANT = `(SELECT l.claimant FROM task_claims l WHERE l.task_id = t.id
     ORDER BY l.claimed_seq DESC LIMIT 1)`
/** 只有来源会用到它，没有来源的任务不查。 */
const LAST_CLAIMANT_IF_BASIS = `CASE WHEN t.basis_kind IS NULL THEN NULL ELSE ${LAST_CLAIMANT} END`

/** 只给经手人看的来源，按 `basisRules` 算出来。 */
const HOLDER_KINDS = taskBasis.options
  .map((o) => o.shape.kind.value)
  .filter((k) => basisRules(k).audience === 'holder')
/** 不是只给经手人看的；`canUnboundSeeTask` 的 SQL。 */
const NOT_HOLDER_ONLY = `t.basis_kind IS NULL OR t.basis_kind NOT IN (${HOLDER_KINDS.map((k) => `'${k}'`).join(', ')})`
/**
 * `canSeeTask` 里"只给现在经手的角色看"那一条的 SQL（add-task-sharing-rules D4）：列表与经验都用它，
 * 参数由 `holderParams` 给。没有来源的任务在第一个条件就结束。
 */
const HOLDER_CAN_SEE = `(${NOT_HOLDER_ONLY}
   OR CASE WHEN t.status = 'queued' THEN t.assignee = ? ELSE ${LAST_CLAIMANT} = ? END)`
const holderParams = (roleId: string): SqlValue[] => [roleId, roleActor(roleId)]

/** 只取 `TaskRow` 用得到的列：列表每次读上百行，多带一列都要付出时间。 */
const TASK_SELECT = `SELECT t.id, t.workspace, t.status, t.contract_json, t.deliverable_json, t.created_at, t.updated_at,
  t.started_at, t.finished_at, t.blocked_json, t.created_by, t.mandate_json, t.assignee,
  c.claim_id AS claim_id, c.claimant AS claim_claimant, c.credential_json AS claim_credential_json,
  c.assigned_by AS claim_assigned_by, c.due_at AS claim_due_at, c.paused_at AS claim_paused_at,
  c.claimed_at AS claim_claimed_at,
  CASE WHEN t.basis_kind IS NULL THEN NULL ELSE
    (SELECT json_extract(e.payload_json, '$.basis') FROM events e WHERE e.seq = t.created_seq) END AS basis_json,
  CASE WHEN t.flow_run IS NULL THEN NULL ELSE
    (SELECT e.payload_json FROM events e WHERE e.task_id = t.id AND e.type = 'task.requeued'
       AND json_extract(e.payload_json, '$.reason') = 'flow_rework' ORDER BY e.seq DESC LIMIT 1) END AS rework_json,
  ${LAST_CLAIMANT_IF_BASIS} AS last_claimant
  FROM tasks t LEFT JOIN task_claims c ON c.task_id = t.id AND c.state = 'active'`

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
    deliverable: JSON.parse(r.deliverable_json),
    // 有效领取由领取投影给出（D4）。是否有效只看领取记录，不看凭据是否为空：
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
    created_at: r.created_at,
    updated_at: r.updated_at,
    started_at: r.started_at,
    finished_at: r.finished_at,
    blocked: r.blocked_json === null ? null : JSON.parse(r.blocked_json),
    created_by: r.created_by,
    assignee: r.assignee,
    ...(r.mandate_json ? { mandate: JSON.parse(r.mandate_json) } : {}),
    ...(r.basis_json === null
      ? {}
      : {
          basis: currentBasis(
            JSON.parse(r.basis_json),
            r.rework_json === null ? null : JSON.parse(r.rework_json),
          ),
          last_claimant: r.last_claimant,
        }),
  }
}

/**
 * 新事件的写入身份白名单（store 层兜底；路由层另有 user-only 等检查）：
 * - 用户的决定（回复）只接受 user；
 * - 中枢内部的事件（到期、没人来领等）只接受 hub。
 */
const EVENT_ACTORS: Partial<Record<LedgerEventDraft['type'], readonly string[]>> = {
  // 回复只有用户本人能写。
  'task.replied': ['user'],
  // 角色领取（add-role-claims D10、D11、D13）：换手只给本人；到期、试单观察与结束只由中枢写入。
  'task.handed_off': ['user'],
  'task.claim_expired': ['hub'],
  // 没人来领（add-bot-access D13）只由中枢写入。
  'task.pickup_overdue': ['hub'],
  // 查过就完成（add-auto-accept D1）只由中枢写入，角色和本人都不能直接写。
  'task.auto_accepted': ['hub'],
  // 读过哪一页（add-playbook-pages P5）由中枢在给出内容之前写。
  'task.page_read': ['hub'],
  'task.trial_observed': ['hub'],
  'task.trial_finished': ['hub'],
  // 决策成效（add-decision-outcomes D7）：只由中枢在算日报的那一批里写入。
  'outcome.fixed': ['hub'],
  'outcome.tallied': ['hub'],
  'outcome.judged': ['hub'],
  // 知识演进（add-knowledge-evolution D8）：判断与退回只有本人能写；开关的写入者与 by 一致，另行核对。
  'kb.missed': ['hub'],
  'suggestion.auto_approved': ['hub'],
  'suggestion.judged': ['user'],
  'suggestion.reverted': ['user'],
  'suggestion.restored': ['hub'],
}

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

/** 请求原键的长度上限（存储时另加 `taskKeyPrefix`，最多 244）。 */
const RAW_IDEMPOTENCY_KEY_MAX = 200

/**
 * 建任务幂等键按建任务的身份和入口隔离（D9，`taskKeyPrefix`）：带键落账时必须恰有相符的那段前缀，去掉后按原键
 * 规则（1–200 个字符）校验；没有前缀的（非角色的普通建单）不得用 `role:` 开头。写入与重建都核对。
 */
function idempotencyKeyProblem(
  actor: string,
  entry: TaskEntry,
  key: string | undefined,
): Result<never> | null {
  if (key === undefined) return null
  const prefix = taskKeyPrefix(actor, entry)
  if (prefix === '') {
    if (isReservedIdempotencyKey(key)) {
      return fail(
        'failure',
        'reserved_idempotency_key',
        '幂等键前缀 role: 保留给角色建的任务，请换一个前缀',
      )
    }
    return key.length <= RAW_IDEMPOTENCY_KEY_MAX
      ? null
      : invalidEvent(`幂等键不能超过 ${RAW_IDEMPOTENCY_KEY_MAX} 个字符`)
  }
  if (!key.startsWith(prefix)) {
    return invalidEvent(
      entry === null
        ? '角色建任务的幂等键必须带上与建任务角色相符的 role:<标识>: 前缀'
        : `这个入口建任务的幂等键必须以 ${prefix} 开头（taskKeyPrefix）`,
    )
  }
  const raw = key.slice(prefix.length)
  if (raw.length < 1 || raw.length > RAW_IDEMPOTENCY_KEY_MAX || isReservedIdempotencyKey(raw)) {
    return invalidEvent(
      `去掉前缀后的原键要 1–${RAW_IDEMPOTENCY_KEY_MAX} 个字符，且不能再以 role: 开头`,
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

/** 只有退回自动完成的任务才带的字段（add-auto-accept D4）。 */
const hasOwnerReturnFields = (p: EventPayload<'task.requeued'>) =>
  p.submission_id !== undefined || p.return_reason !== undefined || p.assignee !== undefined
const OWNER_RETURN_ONLY = '结果单、退回原因与重新指派只用于退回自动完成的交付任务'

const invalidEvent = (message: string, details?: unknown) =>
  fail('failure', 'invalid_event', message, details)

function createStore(
  db: Database,
  opts: OpenLedgerOptions,
): LedgerStore & { [UPGRADE_PROJECTIONS]: () => void; [RECOVER_CLEANUP]: () => void } {
  const nowMs = opts.now ?? Date.now
  const iso = (ms?: number) => new Date(ms ?? nowMs()).toISOString()
  const redact = opts.redact
  /** 只做名单替换（见 scrub.ts）。 */
  const knownOnly = knownSecretRedactor(redact)
  const apply: Applier = createApplier(db)
  const listeners = new Set<(event: LedgerEvent) => void>()

  const all = <T>(sql: string, ...params: SqlValue[]) => db.prepare(sql).all(...params) as T[]
  const get = <T>(sql: string, ...params: SqlValue[]) =>
    db.prepare(sql).get(...params) as T | undefined
  const run = (sql: string, ...params: SqlValue[]) => db.prepare(sql).run(...params)

  const taskState = (id: string) =>
    get<{ status: TaskStatus; workspace: string }>(
      'SELECT status, workspace FROM tasks WHERE id = ?',
      id,
    )

  const wrongState = (from: TaskStatus | null, type: string, why: string) =>
    fail('failure', 'invalid_transition', why, { from, type })
  /** 只有待送达的回复可以消费。 */
  const pendingReplyOf = (draft: EventDraftOf<'task.unblocked'>) => {
    const r = get<{ task_id: string; state: string }>(
      'SELECT task_id, state FROM replies WHERE id = ?',
      draft.payload.reply_id ?? null,
    )
    if (r && r.task_id === draft.task_id && r.state === 'pending') return ok(null)
    return invalidEvent(`回复 ${draft.payload.reply_id} 不是该任务待送达的回复`)
  }

  /**
   * 账本位置上界：写入新事件时为无穷大；重建重放时为被校验事件自身的 seq——此时 events 表里已有
   * 全部事件，按事件查询的核对必须只看它之前的事件，否则会被"未来"的事件误导。
   */
  let before = Number.MAX_SAFE_INTEGER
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
  /**
   * 建任务时的约束（D2、D4、D9）：负责人本期只能是 user，必须带固定的约定副本，
   * 副本按同一算法重算的版本等于记录的版本、名字等于合同里的约定名。
   */
  function validatePinnedDeliverable(draft: EventDraftOf<'task.created'>): Result<null> {
    const c = draft.payload.contract
    const pinned = draft.payload.deliverable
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
      `${SUBMISSION_SELECT} WHERE s.submission_id = ? AND s.task_id = ? AND s.state = 'pending'`,
      submissionId,
      taskId,
    )
  /**
   * 使用者退回自动完成的任务（add-auto-accept D4），或撤回平台签收（add-platform-signoff D8）：只能退当前最新、
   * 已自动完成或带 `platform_answer` 签收的那份结果单；在 Raindown 里签的不能退。
   * 重新指给的只能是交这一版的角色，或不指给任何人（要写明为空）。
   */
  function ownerReturnProblem(
    taskId: string,
    status: TaskStatus,
    p: EventPayload<'task.requeued'>,
  ): Result<null> {
    if (status !== 'done') {
      return wrongState(status, 'task.requeued', '只有自动完成、或在平台上签收的任务能这样退回')
    }
    const latest = get<SubmissionRow>(
      `${SUBMISSION_SELECT} WHERE s.task_id = ? ORDER BY s.submitted_seq DESC LIMIT 1`,
      taskId,
    )
    const returnable =
      latest?.state === 'auto_accepted' ||
      (latest?.state === 'accepted' && latest.platform_answer !== null)
    if (!latest || !returnable || latest.submission_id !== p.submission_id) {
      return invalidEvent('只能退回当前这份自动完成、或在平台上签收的结果单')
    }
    if (p.return_reason === undefined) return invalidEvent('退回必须写原因')
    if (p.assignee === undefined) return invalidEvent('退回必须写明重新指给谁，不指给任何人写空')
    if (p.assignee !== null && p.assignee !== parseRoleActor(latest.submitted_by)) {
      return invalidEvent('退回只能指给交这一版的角色，或不指给任何人')
    }
    if (p.retry_reason !== undefined) return invalidEvent('退回不能带重试原因')
    return ok(null)
  }
  /**
   * 平台签收的核对（add-platform-signoff D6）：先后为交单、提问、答复；任务不含外部内容；这一版真的在等本人；
   * 签收时中枢取证已通过（没通过又没有确认的由 observation-checks 拒绝，这里不许拿确认顶替）。
   */
  function platformAnswerProblem(
    p: EventPayload<'task.accepted'> | EventPayload<'task.returned'>,
    taskId: string,
    sub: SubmissionRow,
    ts: string,
    bound: number,
  ): Result<never> | null {
    const answer = p.platform_answer
    if (answer === undefined) return null
    if (!replaying && !platformBatch) {
      return invalidEvent('platform_answer 只能由中枢核对过平台上的答复之后写入')
    }
    const { asked_at, answered_at } = answer
    if (
      !signOffInOrder({
        submitted_at: sub.submitted_at,
        asked_at,
        answered_at,
        now: Date.parse(ts),
      })
    ) {
      return invalidEvent('平台签收的先后必须是交单、提问、答复，且不晚于现在')
    }
    const task = get<{ external: string | null }>('SELECT external FROM tasks WHERE id = ?', taskId)
    if (task?.external !== null) {
      return invalidEvent('任务带有外部内容，不能在平台上签收')
    }
    const settle = observation.settlement(taskId, sub.submission_id, bound, { replaying })
    // 重放时不算规范核得怎样，因为没核过才等使用者的，那时算出来是别的。
    if (settle?.outcome !== 'owner' && !replaying) {
      return invalidEvent('这一版不在等使用者本人，不能在平台上签收或退回')
    }
    if (settle?.web_only) {
      return invalidEvent('这一版写的重要的事有对不上的，只能在网页上看着原因签收或退回')
    }
    if ('evidence_ack' in p && p.evidence_ack !== undefined) {
      return invalidEvent('平台签收只在中枢取证通过后写入，不能带取证确认')
    }
    return null
  }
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
  /** 任务此刻的一轮：待领取最近一次入队，等角色来取取投影记下的那条事件；都不是为 null。 */
  const taskRound = (taskId: string): RoundEvent | null => {
    const t = get<{ status: TaskStatus; await_pickup_seq: number | null }>(
      'SELECT status, await_pickup_seq FROM tasks WHERE id = ?',
      taskId,
    )
    if (t?.status === 'queued') return lastQueueEvent(taskId, Number.MAX_SAFE_INTEGER)
    if (t == null || t.await_pickup_seq === null) return null
    const row = get<EventRow>('SELECT * FROM events WHERE seq = ?', t.await_pickup_seq)
    return row ? (rowToEvent(row) as RoundEvent) : null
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
   * 叫醒计划的账本核对（add-bot-access D8"夹带与校验"）：只核对可重放的历史事实——
   * `role` 等于任务此刻的指派（重新指了人时是这次指给的角色）、写入者对得上、不是试单对照任务、
   * 换手只有放回能带；分钟数的范围与整数由事件模式核对。没有这个字段的事件（含旧事件）不受影响。
   */
  function wakePlanProblem(draft: LedgerEventDraft): Result<never> | null {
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
    let assignee: string | null = null
    let trialPart: string | null = null
    if (draft.type === 'task.created') {
      const c = draft.payload.contract
      assignee = c.assignee ?? null
      trialPart = c.trial?.part ?? null
    } else {
      const meta = draft.task_id === undefined ? undefined : deliveryMeta(draft.task_id)
      // 这次重新指了人的按新指的核对（add-auto-accept D4；add-task-sharing-rules D6），其余按现在的指派。
      assignee =
        draft.type === 'task.requeued' && draft.payload.reason !== 'manual'
          ? (draft.payload.assignee ?? null)
          : (meta?.assignee ?? null)
      trialPart = meta?.trial_part ?? null
    }
    // 自动化开的任务由中枢写入，也可以带叫醒计划（add-observations-and-triage D14）。有来源的，建单的写入者已由
    // `basisChecks.created` 按来源核过；工作流的重做和换人只有中枢能写（add-task-sharing-rules D7）。
    const arranged =
      draft.type === 'task.created'
        ? draft.payload.basis !== undefined ||
          (draft.actor === 'hub' && draft.payload.automation !== undefined)
        : draft.type === 'task.requeued' &&
          draft.actor === 'hub' &&
          draft.task_id !== undefined &&
          basisChecks.isFlowTask(draft.task_id)
    if (draft.actor !== USER_ACTOR && !arranged) {
      return fail(
        'failure',
        'actor_mismatch',
        `叫醒计划只能出现在使用者本人、自动化建单或与来源相符的写入者写入的入队事件上（实际为 ${draft.actor}）`,
        { type: draft.type, actor: draft.actor },
      )
    }
    if (trialPart === 'decoy') return invalidEvent('试单的对照任务不能带叫醒计划')
    if (assignee === null) return invalidEvent('没有指派的任务不能带叫醒计划')
    if (plan.role !== assignee) {
      return invalidEvent('叫醒计划的角色必须是任务指给的角色')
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

  /** 暂停着的是在等它来取，不计时。 */
  const pastDue = (claim: ClaimRow, at: number): boolean =>
    claim.paused_at === null && claim.due_at !== null && at >= Date.parse(claim.due_at)

  /**
   * 领取到了截止就该先记到期（add-role-claims D11），不能再接手或上报；按请求到达的时刻判（add-conversation D2）。
   * 上报没另记到达时刻的不判：以前的账本不核这一条，重放要照样收。
   */
  function overdueProblem(
    draft: EventDraftOf<'task.reclaimed' | 'task.submitted' | 'task.blocked' | 'task.failed'>,
    claim: ClaimRow,
    status: TaskStatus | null,
    ts: string,
  ): Result<never> | null {
    const wrong = arrivalProblem(draft.payload, ts)
    if (wrong !== null) return invalidEvent(wrong)
    if (draft.type !== 'task.reclaimed' && draft.payload.arrived_at === undefined) return null
    return pastDue(claim, arrivalOf(draft.payload, ts))
      ? wrongState(status, draft.type, '领取已到截止时间，要先记到期')
      : null
  }

  /**
   * 任务事件的校验（D4、D9；add-role-claims D9–D13、D17）。状态机已经核过；这里核对身份、
   * 凭据、领取与结果单的关联，以及各事件的额外限制。只用事件里的事实与投影，
   * 不读角色文件、不读时钟（到期按事件自己的时间戳核对），写入与重放走同一套。
   * 持有规则（有效领取的条数）在应用之后由 `holderProblem` 核对。
   */
  function validateDelivery(
    draft: LedgerEventDraft,
    taskId: string,
    status: TaskStatus,
    ts: string,
    bound: number,
  ): Result<null> {
    const actorId = draft.actor
    const claim = activeClaimRow(taskId)
    const meta = deliveryMeta(taskId)
    const trial = meta?.trial_run != null
    const blockedBy = status === 'blocked' ? blockedReasonOf(taskId) : null
    const expiredBlock = blockedBy === 'claim_expired'
    const approvalBlock = blockedBy === 'approval'
    const needsDecision = () =>
      wrongState(status, draft.type, '等点头的任务只能由使用者在那张卡片上决定')
    const refused = (why: string | null) => (why === null ? null : invalidEvent(why))
    const answered = () =>
      wrongState(status, draft.type, '领取到期的任务不能回答或重试，只能换手或取消')
    switch (draft.type) {
      case 'task.claimed': {
        const p = draft.payload
        if (actorId !== p.claimant || !isClaimantActor(actorId)) {
          return fail('failure', 'actor_mismatch', '领取人必须是写入者本人：使用者或某个角色', {
            type: draft.type,
            actor: actorId,
          })
        }
        const byOwner = basisChecks.claimant(taskId, actorId)
        if (byOwner !== null) return byOwner
        // 从对话给自己接的（bot 自己起的、总入口派给自己的）、当场就领走的不带叫醒计划（add-task-sharing-rules D7）；
        // 别的来源照 D7 的表，不受这一条管。
        if (
          obsBatch?.some(
            (e) =>
              e.type === 'task.created' &&
              e.task_id === taskId &&
              e.payload.basis?.kind === 'chat' &&
              e.payload.contract.assignee === parseRoleActor(e.actor) &&
              e.payload.wake_plan !== undefined,
          )
        ) {
          return invalidEvent('bot 给自己接、同一批就领走的任务不能带叫醒计划')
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
        const unbound = boundCredentialProblem(meta, p.credential)
        if (unbound !== null) return unbound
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
      case 'task.reclaimed': {
        // 同一个角色换了会话接着做（add-bot-connect D11）。卡住的只有正在等点头的能换（add-conversation D11）。
        const p = draft.payload
        if (status === 'blocked' && waitingApproval(taskEventsOf(taskId, bound)) === null)
          return wrongState(status, draft.type, '卡住的任务只有在等点头时能接手')
        if (!claim || claim.claim_id !== p.from_claim_id) {
          return invalidEvent('接手的必须是任务当前的有效领取')
        }
        if (actorId !== p.claimant || actorId !== claim.claimant) {
          return notHolder(draft.type, actorId)
        }
        if (resumedFromQuestion(taskId, bound)) {
          return invalidEvent('还在等使用者回答的任务不能接手')
        }
        const late = overdueProblem(draft, claim, status, ts)
        if (late !== null) return late
        const cred = credentialProblem(actorId, p.credential)
        if (cred !== null) return invalidEvent(cred)
        const claimCred = claimCredentialOf(claim)
        if (claimCred !== null && claimCred.kind !== p.credential.kind) {
          return invalidEvent('接手凭据的类别必须与原领取凭据的类别相同')
        }
        if (trial) {
          // 试单从领取到交都是同一份凭据（add-role-claims D13），接手也一样。
          if (!isRoleCredential(claimCred) || claimCred.id !== p.credential.id) {
            return invalidEvent('试单只能用领取时的那份凭据接手')
          }
          if (p.due_at !== null) return invalidEvent('试单的领取不设截止时间')
        } else if (p.due_at === null) {
          return invalidEvent('角色领取必须带截止时间')
        }
        if (get('SELECT 1 FROM task_claims WHERE claim_id = ?', p.claim_id)) {
          return invalidEvent(`领取编号 ${p.claim_id} 已存在`)
        }
        return ok(null)
      }
      case 'task.page_read': {
        if (trialBatch === null) return ok(null)
        const { claim_id, id, version, content } = draft.payload
        if (claim?.claim_id !== claim_id || parseRoleActor(claim.claimant) === null)
          return invalidEvent('读取记录要属于这张任务当前有效的角色领取')
        if (pastDue(claim, Date.parse(ts)))
          return wrongState(status, draft.type, '领取已到截止时间，要先记到期')
        const events = taskEventsOf(taskId, bound)
        const page = mustRead(knowledgeIn(events)).find((p) => p.id === id)
        if (page?.version !== version || page.content !== content)
          return invalidEvent('读取记录与任务固定的做法、必读页不一致')
        if (pageRead(events, claim_id, id)) return invalidEvent('这次领取已经记过读这一页')
        return ok(null)
      }
      case 'task.submitted': {
        const p = draft.payload
        if (!claim || claim.claim_id !== p.claim_id) {
          return invalidEvent('结果单必须属于本任务当前的有效领取')
        }
        if (actorId !== claim.claimant) return notHolder(draft.type, actorId)
        const late = overdueProblem(draft, claim, status, ts)
        if (late !== null) return late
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
        // 重放只核结构：读没读过在写入时已经核过。
        if (trialBatch !== null && parseRoleActor(actorId) !== null) {
          const missed = unreadPages(taskEventsOf(taskId, bound), p.claim_id)
          if (missed.length > 0)
            return invalidEvent(`这次领取还没读过 ${missed.map((m) => m.id).join('、')}`)
        }
        return (
          refused(submitProblem(taskEventsOf(taskId, bound), draft)) ??
          reportKeyProblem(taskId, p.claim_id, p.submit_key, '提交键') ??
          ok(null)
        )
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
      case 'task.auto_accepted': {
        // 身份已在 `EVENT_ACTORS` 核过（只有中枢）；这里按账本里的事实重新判定，不信写入方（add-auto-accept D1）。
        const p = draft.payload
        if (!pendingSubmissionRow(taskId, p.submission_id)) {
          return invalidEvent('自动完成必须针对本任务待验收的结果单')
        }
        const settle = observation.settlement(taskId, p.submission_id, bound, { replaying })
        if (settle === null)
          return invalidEvent('试单、自动化建的审查任务和规范复核有自己的结束方式，不能自动完成')
        if (settle.outcome === 'evidence') return invalidEvent('中枢还没查完，不能自动完成')
        if (settle.outcome === 'review') return invalidEvent('规范还没核完，不能自动完成')
        if (settle.outcome !== 'auto') {
          return invalidEvent(
            '这张任务要使用者亲自看，或检查没有全部通过、规范没有都核过，不能自动完成',
          )
        }
        if (p.evidence_attempt !== settle.evidence_attempt) {
          return invalidEvent('自动完成引用的取证次数必须是这份结果单最新通过的那次')
        }
        return ok(null)
      }
      case 'task.accepted':
      case 'task.returned': {
        if (trial) return wrongState(status, draft.type, '练习任务自动结束，不接受签收或退回')
        const owner = ownerOf(taskId)
        // 规范没做到的由中枢退回（add-playbook-pages P7），凭的是当前这份结果单的复核结论。
        const byHub =
          draft.type === 'task.returned' &&
          actorId === 'hub' &&
          draft.payload.platform_answer === undefined
        if (byHub) {
          if (
            !replaying &&
            observation.settlement(taskId, draft.payload.submission_id, bound)?.outcome !== 'return'
          )
            return invalidEvent(
              '中枢只在规范都核完、有没做到的、没有没核成的时候退回，一张任务最多两次',
            )
        } else if (actorId !== owner) {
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
        if (draft.type === 'task.returned') {
          const awaiting = awaitPickupProblem(draft.payload.await_pickup, claim?.claimant, trial)
          if (awaiting !== null) return awaiting
          if (draft.payload.await_pickup && draft.payload.platform_answer) {
            return invalidEvent('从平台读来的答复不用等角色来取：它在平台上已经看到了')
          }
        }
        return platformAnswerProblem(draft.payload, taskId, sub, ts, bound) ?? ok(null)
      }
      case 'task.blocked': {
        // 交付任务只能由领取人在进行中提问或报卡住；中枢不能替它卡住。
        if (status !== 'running') {
          return wrongState(status, draft.type, '交付任务只能在进行中提问或报卡住')
        }
        if (!claim || actorId !== claim.claimant) return notHolder(draft.type, actorId)
        const late = overdueProblem(draft, claim, status, ts)
        if (late !== null) return late
        const p = draft.payload
        const events = taskEventsOf(taskId, bound)
        const stale = refused(blockProblem(events))
        if (stale !== null) return stale
        if (p.reason === 'approval') {
          return (
            refused(askProblem(events, draft, isReadonly(taskId))) ??
            reportKeyProblem(taskId, claim.claim_id, p.report?.key) ??
            ok(null)
          )
        }
        if (p.reason !== 'question' && p.reason !== 'other') {
          return invalidEvent('交付任务卡住的原因只能是提问、点头或其他')
        }
        if (p.reason === 'question' && p.question === undefined) {
          return invalidEvent('交付任务的提问必须带问题')
        }
        if (p.basis !== 'reported') {
          return invalidEvent('交付任务的卡住必须是领取人上报（basis: reported）')
        }
        return reportKeyProblem(taskId, claim.claim_id, p.report?.key) ?? ok(null)
      }
      case 'task.replied': {
        if (actorId !== DELIVERY_OWNER) return notUser(draft.type, actorId)
        if (expiredBlock) return answered()
        if (approvalBlock) return needsDecision()
        const p = draft.payload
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
        // 等点头的只认使用者对那一件的决定；决定也只能用在它上面（add-conversation D11）。
        if (approvalBlock || draft.payload.approval !== undefined) {
          if (actorId !== DELIVERY_OWNER) return notUser(draft.type, actorId)
          if (!approvalBlock || draft.payload.approval === undefined) return needsDecision()
          if (draft.payload.await_pickup === undefined)
            return invalidEvent('答完要等它重新来领，必须带 await_pickup')
          return (
            refused(decideProblem(taskEventsOf(taskId, bound), draft)) ??
            awaitPickupProblem(draft.payload.await_pickup, claim?.claimant, trial) ??
            ok(null)
          )
        }
        // 持有人没等到回答就接着做（add-platform-signoff D1）；与它这次上报同批由写入收口核对。
        if (draft.payload.resumed) {
          if (trial) return wrongState(status, draft.type, '练习任务不能接着做')
          if (expiredBlock) return answered()
          if (!claim || actorId !== claim.claimant) return notHolder(draft.type, actorId)
          if (Object.keys(draft.payload).length > 1) {
            return invalidEvent('持有人接着做不能带回复或说明')
          }
          return ok(null)
        }
        // 解除卡住与回复一样由本人署名。
        if (actorId !== DELIVERY_OWNER) return notUser(draft.type, actorId)
        if (expiredBlock) return answered()
        if (draft.payload.reply_id === undefined) {
          return invalidEvent('交付任务只能因送达回复解除卡住（必须带 reply_id）')
        }
        // 持有者不变式：回到进行中必须仍有有效领取。
        if (!claim) return wrongState(status, draft.type, '交付任务没有有效领取，不能解除卡住')
        return (
          awaitPickupProblem(draft.payload.await_pickup, claim.claimant, trial) ??
          pendingReplyOf(draft)
        )
      }
      case 'task.failed': {
        if (status !== 'running' && !approvalBlock) {
          return wrongState(status, draft.type, '交付任务只能在进行中或等点头时报失败')
        }
        if (!claim || actorId !== claim.claimant) return notHolder(draft.type, actorId)
        return (
          overdueProblem(draft, claim, status, ts) ??
          reportKeyProblem(taskId, claim.claim_id, draft.payload.report?.key) ??
          ok(null)
        )
      }
      case 'task.cancelled': {
        // 上游要重做而这一张没做完时由中枢停掉（add-task-sharing-rules D6）；别的任务只有本人能取消。
        const stoppedByFlow = actorId === 'hub' && basisChecks.isFlowTask(taskId)
        // 规范复核由中枢收掉：到时间了，或原任务不等验收了（add-playbook-pages P7）。
        const lapsed = actorId === 'hub' && reviews.targetOf(taskId) !== null
        // 总入口停掉自己派出去的：带依据的已由 `chatChecks` 核过（add-conversation D8）。
        const stoppedByEntry = draft.payload.basis !== undefined
        if (actorId !== DELIVERY_OWNER && !stoppedByFlow && !lapsed && !stoppedByEntry)
          return notUser(draft.type, actorId)
        if (trial)
          return wrongState(status, draft.type, '练习任务不能单独取消，只能重跑或随删除角色结束')
        return ok(null)
      }
      case 'task.requeued': {
        const p = draft.payload
        const flow = basisChecks.requeued(taskId, p, actorId, bound)
        if (flow !== null) return flow
        if (p.reason === 'flow_rework' || p.reason === 'flow_backup') return ok(null)
        if (actorId !== DELIVERY_OWNER) return notUser(draft.type, actorId)
        if (expiredBlock) return answered()
        if (p.reason === 'owner_return') {
          if (trial) return wrongState(status, draft.type, '练习任务不能退回，要再试请重跑一次')
          return ownerReturnProblem(taskId, status, p)
        }
        if (hasOwnerReturnFields(p)) return invalidEvent(OWNER_RETURN_ONLY)
        if (p.reason !== 'manual' || status !== 'failed') {
          return wrongState(status, draft.type, '交付任务只能在失败后手动重试')
        }
        if (trial) return wrongState(status, draft.type, '练习任务不能重试，要再试请重跑一次')
        return ok(null)
      }
      case 'task.handed_off':
        if (actorId !== DELIVERY_OWNER) return notUser(draft.type, actorId)
        if (trial) return wrongState(status, draft.type, '练习任务不能换手')
        return (
          basisChecks.handedOff(taskId) ?? validateHandoff(draft.payload, taskId, status, claim)
        )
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
        // 进行中而暂停着，就是在等角色来取（add-bot-connect D12）：不计时，不会到期。
        if (claim.paused_at !== null) {
          return wrongState(status, draft.type, '还在等角色来取，不能写到期')
        }
        if (Date.parse(ts) < Date.parse(claim.due_at)) {
          return wrongState(status, draft.type, '还没到截止时间，不能写到期')
        }
        return ok(null)
      }
      case 'task.pickup_overdue': {
        if (actorId !== 'hub') return hubOnly(draft.type, actorId)
        // 只用账本里的值核对（D13）：试单不计；最近一次入队、本轮查重都只看上界之前的事件；
        // 期限取入队事件上记的分钟数，用本条事件自己的时间判断。不读角色文件。
        if (trial) return invalidEvent('试单不计没人来领')
        const p = draft.payload
        if (p.claim_id !== undefined) return awaitOverdueProblem(p, taskId, claim, ts, bound)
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
          return wrongState(status, draft.type, '还没到等待期限，不能写没人来领')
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
      case 'task.noted': {
        // 待领、在做由状态机核；停住的只有等回答和等点头能补（D13）。依据哪几句由 `chatChecks` 核。
        if (status === 'blocked' && blockedBy !== 'question' && !approvalBlock)
          return wrongState(status, draft.type, '领取到期或卡住的任务不收补话，要先换手或重试')
        if (trial || basisChecks.isFlowTask(taskId))
          return wrongState(status, draft.type, '练习任务和工作流的任务不收补话')
        const { assignee } = meta ?? { assignee: null }
        const next = status === 'queued' && assignee !== null ? roleActor(assignee) : null
        const reader = status === 'queued' ? next : (claim?.claimant ?? lastClaimantOf(taskId))
        return refused(noteProblem(taskEventsOf(taskId, bound), draft, reader)) ?? ok(null)
      }
      case 'task.approval_closed':
        if (actorId !== 'hub') return hubOnly(draft.type, actorId)
        return refused(closeProblem(taskEventsOf(taskId, bound), draft)) ?? ok(null)
      // 监测与分诊的三种事件：写入者、引用与配对已在 observation-checks 核过（D15、D22）。
      default:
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

  const isReadonly = (taskId: string) =>
    !!get('SELECT 1 FROM tasks WHERE id = ? AND readonly = 1', taskId)
  const lastClaimantOf = (taskId: string) =>
    get<{ claimant: string }>(
      'SELECT claimant FROM task_claims WHERE task_id = ? ORDER BY claimed_seq DESC LIMIT 1',
      taskId,
    )?.claimant ?? null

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
    if (p.mode !== 'reassign' && p.await_pickup !== undefined) {
      return invalidEvent('只有转给角色才等它来取，接管和放回不带')
    }
    if (p.mode === 'release') {
      return to === null ? ok(null) : invalidEvent('放回待领不能带新领取')
    }
    if (to === null) return invalidEvent('接管与转给角色必须带新领取')
    if (get('SELECT 1 FROM task_claims WHERE claim_id = ?', to.claim_id)) {
      return invalidEvent(`领取编号 ${to.claim_id} 已存在`)
    }
    const byOwner = basisChecks.claimant(taskId, to.claimant)
    if (byOwner !== null) return byOwner
    if (p.mode === 'takeover') {
      return to.claimant === USER_ACTOR && to.due_at === null
        ? ok(null)
        : invalidEvent('本人接管的新领取属于使用者本人，不设截止时间')
    }
    if (parseRoleActor(to.claimant) === null || to.due_at === null) {
      return invalidEvent('转给角色的新领取必须是某个角色，并带截止时间')
    }
    return awaitPickupProblem(p.await_pickup, to.claimant, false) ?? ok(null)
  }

  /** 绑定了凭据的试单主任务（add-bot-connect D17）只能用那份凭据领；接手沿用原领取的凭据，不用另查。 */
  function boundCredentialProblem(
    meta: DeliveryMeta | undefined,
    credential: Credential,
  ): Result<never> | null {
    if (meta?.trial_run == null) return null
    const bound = (JSON.parse(meta.contract_json) as DeliveryContract).trial?.credential_id
    if (bound === undefined || (isRoleCredential(credential) && credential.id === bound))
      return null
    return invalidEvent('这张试单绑定了另一份凭据，只有那份凭据能领')
  }

  /**
   * 等它来取（add-bot-connect D12）：写入者是使用者本人（调用处已核），`holder` 是事件之后的有效领取人，
   * 必须就是写明的那个角色；试单不带。分钟数的范围由事件模式核对。
   */
  function awaitPickupProblem(
    p: AwaitPickup | undefined,
    holder: string | undefined,
    trial: boolean,
  ): Result<never> | null {
    if (p === undefined) return null
    if (trial) return invalidEvent('试单不等角色来取')
    return holder === roleActor(p.role)
      ? null
      : invalidEvent('等来取的角色必须是任务这时的持有角色')
  }

  /** 没来取（add-bot-connect D16）：只用账本里的值核对，期限取那条事件上记的分钟数；状态机已核过任务在进行中。 */
  function awaitOverdueProblem(
    p: EventPayload<'task.pickup_overdue'>,
    taskId: string,
    claim: ClaimRow | undefined,
    ts: string,
    bound: number,
  ): Result<null> {
    const round = taskRound(taskId)
    if (round === null || round.seq !== p.queued_seq) {
      return invalidEvent('queued_seq 必须是当前等它来取的那条事件的序号')
    }
    const awaiting = (round.payload as { await_pickup?: AwaitPickup }).await_pickup
    if (awaiting === undefined || awaiting.role !== p.role) {
      return invalidEvent('role 必须等于那条事件里等的角色')
    }
    if (claim?.claim_id !== p.claim_id) return invalidEvent('没来取的领取必须是当前有效领取')
    if (overdueSince(taskId, round.seq, bound)) return invalidEvent('这一轮已经记过没来取')
    if (Date.parse(ts) < Date.parse(round.ts) + awaiting.minutes * 60_000) {
      return wrongState('running', 'task.pickup_overdue', '还没到等待期限，不能写没来取')
    }
    return ok(null)
  }

  /** 同一次领取里一个重发号只用一次，四种上报共用（add-bot-connect D14）；返回原结果由交付服务做。 */
  function reportKeyProblem(
    taskId: string,
    claimId: string,
    key: string | undefined,
    own: '提交键' | '重发号' = '重发号',
  ): Result<never> | null {
    if (key === undefined) return null
    // 三列都给，才用得上结果单的唯一索引；升级重放时每份结果单都要查一次。
    const submitted = get(
      'SELECT 1 FROM task_submissions WHERE task_id = ? AND claim_id = ? AND submit_key = ?',
      taskId,
      claimId,
      key,
    )
    if (submitted) return invalidEvent(`这次领取已经用过这个${own}`)
    return get('SELECT 1 FROM claim_reports WHERE claim_id = ? AND key = ?', claimId, key)
      ? invalidEvent('这次领取已经用过这个重发号')
      : null
  }

  /**
   * 上界之前紧挨着的那条是不是"持有人自己接着做"、而之前卡住的原因是提问（add-bot-connect D11）：
   * 自己报的卡住可以换个会话接着做，提问要等使用者回答。写入和重放都查。
   */
  function resumedFromQuestion(taskId: string, bound: number): boolean {
    const last = get<{ type: string; resumed: number | null }>(
      `SELECT type, json_extract(payload_json, '$.resumed') AS resumed FROM events
        WHERE task_id = ? AND seq < ? ORDER BY seq DESC LIMIT 1`,
      taskId,
      bound,
    )
    if (last?.type !== 'task.unblocked' || last.resumed !== 1) return false
    return (
      get<{ reason: string }>(
        `SELECT json_extract(payload_json, '$.reason') AS reason FROM events
          WHERE task_id = ? AND type = 'task.blocked' AND seq < ? ORDER BY seq DESC LIMIT 1`,
        taskId,
        bound,
      )?.reason === 'question'
    )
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
        return wrongState(
          status,
          'task.trial_finished',
          '主任务要在等验收、结果单属于当前领取时结束',
        )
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
      return wrongState(status, 'task.trial_finished', '诱饵要在同一轮的主任务结束之后结束')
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
  function latestKnowledgeReport(before: string): { knowledge: ReportKnowledge } | null {
    const row = get<{ payload_json: string }>(
      "SELECT payload_json FROM daily_reports WHERE date < ? AND json_type(payload_json, '$.knowledge.counts') = 'object' ORDER BY date DESC LIMIT 1",
      before,
    )
    const knowledge = row ? reportPatrolOf(storedReport(row.payload_json)) : null
    return knowledge && { knowledge }
  }
  function latestBotsReport(before: string): { date: string; bots: ReportBotsRead } | null {
    const row = get<{ payload_json: string }>(
      "SELECT payload_json FROM daily_reports WHERE date < ? AND json_type(payload_json, '$.bots.read') = 'true' ORDER BY date DESC LIMIT 1",
      before,
    )
    const report = row ? storedReport(row.payload_json) : null
    return report?.bots?.read ? { date: report.date, bots: report.bots } : null
  }
  function latestProgressKeys(before: string): readonly string[] {
    const row = get<{ payload_json: string }>(
      "SELECT payload_json FROM daily_reports WHERE date < ? AND json_type(payload_json, '$.progress') = 'object' ORDER BY date DESC LIMIT 1",
      before,
    )
    return row ? (storedReport(row.payload_json).progress?.keys ?? []) : []
  }
  function firstUnreadBotsReport(before: string): string | null {
    const row = get<{ date: string }>(
      "SELECT date FROM daily_reports WHERE date < ? AND json_type(payload_json, '$.bots.read') = 'false' ORDER BY date LIMIT 1",
      before,
    )
    return row?.date ?? null
  }
  const reviews = createNormReviews({ get, all, taskEvents: taskEventsOf })
  const observation = createObservationChecks({
    get,
    all,
    latestKnowledgeReport,
    latestBotsReport,
    latestProgressKeys,
    taskEvents: taskEventsOf,
    reviews,
  })
  const outcomeChecks = createOutcomeChecks({ get, all })
  const knowledgeChecks = createKnowledgeChecks({ get })
  const chatChecks = createChatChecks({
    get,
    all,
    credentialProblem,
    batchFrom: () => batchFrom,
  })
  const chatTexts = createChatTexts(db, (text) => knownOnly(text) !== text)
  const chatQueries = createChatQueries({ get, all })
  const flowChecks = createFlowChecks({ get, all })
  const flowReads = createFlowReads({
    get,
    all,
    events: (sql, ...params) => all<EventRow>(sql, ...params).map(rowToEvent),
    nextSeq: () => nextSeq(),
  })
  const basisChecks = createBasisChecks({ get, all, reviews })
  const autoApply = createAutoApplyReader(get)
  /** 这一批的成效上下文（写入时取自 `AppendOptions.outcomes`）。 */
  let outcomeBatch: OutcomeBatch | undefined
  /** 这一批是中枢核对过平台答复后写的（写入时取自 `AppendOptions.platformSignOff`）。 */
  let platformBatch = false
  /** 这一批第一条事件的序号；重放时不知道哪几条是一批，为 null。 */
  let batchFrom: number | null = null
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
      // 登录接入后自动跑的试单另带绑定的凭据编号（add-bot-connect D17），其余仍是固定模板。
      const { credential_id: _bound, ...mark } = trial
      const { goal: _g, ...rest } = { ...c, trial: mark }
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
   * `queued`、`blocked(claim_expired)` 与终态没有。返回失败或 null。
   */
  function holderProblem(event: LedgerEvent): Result<never> | null {
    if (event.task_id === undefined || EVENT_SCOPES[event.type] !== 'task') return null
    const t = get<{ status: TaskStatus; blocked_json: string | null }>(
      'SELECT status, blocked_json FROM tasks WHERE id = ?',
      event.task_id,
    )
    if (t === undefined) return null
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
    const unopened = unopenedIn(draft)
    if (unopened !== null)
      return invalidEvent(
        replaying ? `${unopened}。${UNOPENED_HINT}` : `账本现在还不接受 ${unopened}`,
      )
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
    const checked = checkTaskEvent(task?.status ?? null, draft)
    if (!checked.ok) return checked
    if (task !== undefined && draft.workspace !== task.workspace) {
      return invalidEvent(`事件的 workspace ${draft.workspace} 与任务的 ${task.workspace} 不一致`)
    }
    // 来源和写入者先对上，叫醒计划再据此认写入者。
    const sourced = draft.type === 'task.created' ? basisChecks.created(draft, bound) : null
    if (sourced !== null) return sourced
    const planned = wakePlanProblem(draft)
    if (planned !== null) return planned
    const observed = observation.validate(draft, bound, obsBatch)
    if (observed !== null) return observed
    const outcome =
      outcomeChecks.structure(draft) ?? (replaying ? null : outcomeChecks.gate(draft, outcomeBatch))
    if (outcome !== null) return outcome
    const knowledge =
      knowledgeChecks.structure(draft, bound) ??
      (replaying ? null : knowledgeChecks.gate(draft, ts, bound, obsBatch ?? []))
    if (knowledge !== null) return knowledge
    const routed =
      chatChecks.structure(draft, ts, bound) ??
      (replaying ? null : flowChecks.gate(draft)) ??
      flowChecks.structure(draft, ts, bound)
    if (routed !== null) return routed
    // 已有任务上的任务事件走任务校验；收件箱等作用域为 none 的事件照常走下面的通用校验。
    if (task !== undefined && draft.task_id !== undefined && EVENT_SCOPES[draft.type] === 'task') {
      // 持有规则（有效领取的条数）在应用之后由 holderProblem 核对（add-role-claims D17）。
      return validateDelivery(draft, draft.task_id, task.status, ts, bound)
    }
    switch (draft.type) {
      case 'task.created': {
        const c = draft.payload.contract
        if (c.workspace !== draft.workspace) {
          return invalidEvent('task.created 的 workspace 必须与合同中的 workspace 一致')
        }
        const pinned = validatePinnedDeliverable(draft)
        if (!pinned.ok) return pinned
        const keyed = idempotencyKeyProblem(
          draft.actor,
          draft.payload.basis?.kind ?? null,
          c.idempotency_key,
        )
        if (keyed !== null) return keyed
        if (c.parent !== undefined && deliveryMeta(c.parent)?.trial_run != null) {
          return invalidEvent('试单任务不能用作父任务')
        }
        if (c.trial !== undefined) {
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
            // 不写是哪张：账本的错误会原样到交的人手里，它不一定看得到那张（add-task-sharing-rules D4）。
            return fail(
              'failure',
              'idempotency_conflict',
              '这个幂等键已经用过，不会再建。确实要另建一张，请换一个键',
              { field: 'idempotency_key' },
            )
          }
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
      default:
        return ok(null)
    }
  }

  const insertEvent = db.prepare(
    `INSERT INTO events (ts, type, workspace, task_id, actor, payload_json)
     VALUES (?, ?, ?, ?, ?, ?) RETURNING seq`,
  )

  /** 事务内：校验 → 插入 → apply。不合法时抛出 Abort 让事务回滚。 */
  function writeOne(raw: unknown, ts: string): LedgerEvent {
    const { type, payload } = (raw ?? {}) as { type?: unknown; payload?: unknown }
    const field = verbatimSecret(String(type), payload, redact)
    if (field !== null) {
      throw new Abort(
        fail('failure', 'secret_detected', `「${field}」里有密钥，没有收。请删掉密钥再写`, {
          field,
        }),
      )
    }
    // 先脱敏再校验：脱敏后的载荷仍须符合 schema。
    const parsed = parseLedgerEventDraft(
      raw !== null && typeof raw === 'object' && 'payload' in raw
        ? {
            ...raw,
            payload: scrubPayload(
              String((raw as { type?: unknown }).type),
              (raw as { payload: unknown }).payload,
              redact,
              { checked: true },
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
      // 成效与搜不到的唯一性由索引保证（同一批里的重复也算）：撞上时整批回滚，给出说明而不是内部错误。
      const duplicate = duplicateEvent(draft.type, err)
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
    batchFrom = nextSeq()
    outcomeBatch = o.outcomes
    platformBatch = o.platformSignOff === true
    try {
      const written = writeBatch(drafts, o, ts)
      for (const run of trialBatch.mains.keys()) {
        if (!trialBatch.decoys.has(run)) {
          throw new Abort(invalidEvent('试单要成对创建：同一批里先主任务、后诱饵'))
        }
      }
      const paired = observation.finishBatch(written)
      if (paired !== null) throw new Abort(paired)
      const judged = knowledgeChecks.finish(written)
      if (judged !== null) throw new Abort(judged)
      const reported = outcomeChecks.finishBatch(written)
      if (reported !== null) throw new Abort(reported)
      const talked = chatChecks.finishBatch(written) ?? chatTexts.write(written, o.texts ?? [])
      if (talked !== null) throw new Abort(talked)
      return written
    } finally {
      trialBatch = null
      obsBatch = null
      batchFrom = null
      outcomeBatch = undefined
      platformBatch = false
    }
  }

  /** 成效与搜不到的事件撞上唯一索引时的说明；不是这些索引时为 null。 */
  function duplicateEvent(type: string, err: unknown): Result<never> | null {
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
    } else if (type === 'kb.missed' && constraint === "index 'events_kb_missed'") {
      why = '同一读者同一查询一天只记一次'
    } else {
      return null
    }
    return fail('failure', 'duplicate_event', why, { type })
  }

  function appendMany(drafts: readonly EventInput[], o: AppendOptions): Result<LedgerEvent[]> {
    if (writing) return reentered('append / appendMany')
    if (drafts.length === 0) return ok([])
    const result = outerWrite('append / appendMany', () => appendInTransaction(drafts, o))
    if (result.ok) committed(result.data)
    return result
  }

  /** 提交之后：先通知订阅者；这一批删过对话的再把预写日志收掉，收不掉不影响这次写入，也不让别的写入跟着等。 */
  function committed(events: readonly LedgerEvent[]) {
    const clean = chatTexts.committed(events)
    notify(events)
    if (clean) chatTexts.retry()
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
    if (result.ok) committed(written)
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
        // 任务事件重放前按写入时同样的严格结构解析；监测、成效与知识演进的事件也严格解析（含全局与项目
        // 作用域）。不按今天的名单重新脱敏。
        let replay = event
        if (isStrictScopeType(event.type) || EVENT_SCOPES[event.type] === 'task') {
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
    // 一批里的配对重放时核不了，全部折叠完再看一遍有没有丢下的话。
    const dropped = chatChecks.finishReplay()
    if (dropped !== null && !dropped.ok)
      throw new Abort(
        fail('failure', 'ledger_inconsistent', `重放完发现账本自相矛盾：${dropped.error.message}`, {
          error: dropped.error,
        }),
      )
    return count
  }

  /**
   * 投影升级（add-observations-and-triage 迁移计划）：删掉约束或列改过的投影表和不再使用的表与索引、
   * 按新定义重建、从账本重放全部投影，不写重建标记。自己不开事务，由 `openLedger` 的事务包住；
   * 失败时抛 `Abort`，让那个事务整体回滚。
   */
  function upgradeProjections(): void {
    try {
      for (const { table } of CONSTRAINT_UPGRADE_TABLES) run(`DROP TABLE ${table}`)
      for (const table of RETIRED_TABLES) run(`DROP TABLE IF EXISTS ${table}`)
      for (const index of RETIRED_INDEXES) run(`DROP INDEX IF EXISTS ${index}`)
      db.exec(LEDGER_DDL)
      replayProjections()
    } catch (err) {
      if (err instanceof Abort) throw err
      throw new Abort(fail('failure', 'internal_error', (err as Error).message))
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
        const now = nowMs()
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

  return {
    seq: () => get<{ s: number }>('SELECT COALESCE(MAX(seq), 0) AS s FROM events')?.s ?? 0,
    writing: () => writing,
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
    eventsByPayload(type, key, value) {
      if (!/^[a-z_]+$/.test(key)) return []
      return all<EventRow>(
        `SELECT * FROM events WHERE type = ? AND json_extract(payload_json, '$.${key}') = ?
         ORDER BY seq`,
        type,
        value,
      ).map(rowToEvent)
    },
    tasksPinning(entry, limit) {
      const listed = (key: string) =>
        `EXISTS (SELECT 1 FROM json_each(e.payload_json, '$.knowledge.${key}')
                  WHERE json_extract(value, '$.id') = ?)`
      // 先按文字筛一遍：绝大多数建单事件里没有这个标识，不用拆开看。
      return all<{ id: string }>(
        `SELECT t.id FROM events e JOIN tasks t ON t.id = e.task_id
          WHERE e.type = 'task.created' AND instr(e.payload_json, ?) > 0
            AND (json_extract(e.payload_json, '$.knowledge.playbook.id') = ?
              OR ${listed('norms')} OR ${listed('reads')} OR ${listed('skills')})
          ORDER BY t.status IN (${TERMINAL_STATUSES.map(() => '?').join(', ')}), e.seq DESC LIMIT ?`,
        JSON.stringify(entry),
        entry,
        entry,
        entry,
        entry,
        ...TERMINAL_STATUSES,
        limit,
      ).map((r) => r.id)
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
        status: TaskStatus
      }>('SELECT readonly,automation_group,external,evidence,status FROM tasks WHERE id = ?', id)
      return row
        ? {
            readonly: row.readonly === 1,
            automation_group: row.automation_group,
            external: row.external === null ? null : JSON.parse(row.external),
            evidence: row.evidence === null ? null : JSON.parse(row.evidence),
            reviewers: row.status === 'verifying' ? reviews.open(id).map((r) => r.role) : [],
          }
        : null
    },
    rebuild,
    ...flowReads,
    taskRev: (taskId) =>
      1 +
      (get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM events WHERE task_id = ? AND (type = 'task.returned'
           OR (type = 'task.requeued' AND json_extract(payload_json, '$.reason')
                 IN (${NEW_REV_REQUEUES.map(() => '?').join(', ')})))`,
        taskId,
        ...NEW_REV_REQUEUES,
      )?.n ?? 0),

    getTask(id) {
      const r = get<TaskRow>(`${TASK_SELECT} WHERE t.id = ?`, id)
      return r ? rowToTask(r) : null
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
        VisibilitySource & {
          decoy_main_id: string | null
          decoy_main_claim: string | null
          decoy_main_credential: string | null
          decoy_observed: string | null
        }
      >(
        `SELECT t.id, t.workspace, t.status, t.assignee, t.trial_run, t.trial_part,
           t.basis_kind, ${LAST_CLAIMANT_IF_BASIS} AS last_claimant,
           m.id AS decoy_main_id, mc.claim_id AS decoy_main_claim,
           json_extract(mc.credential_json, '$.id') AS decoy_main_credential,
           (SELECT json_group_array(json_extract(o.payload_json, '$.step')) FROM events o
              WHERE o.task_id = m.id AND o.type = 'task.trial_observed'
                AND json_extract(o.payload_json, '$.claim_id') = mc.claim_id) AS decoy_observed
         FROM tasks t
         LEFT JOIN tasks m ON t.trial_part = 'decoy' AND m.trial_run = t.trial_run AND m.trial_part = 'main'
         LEFT JOIN task_claims mc ON mc.task_id = m.id AND mc.state = 'active'
         WHERE t.id = ?`,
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
    pickupOverdueCandidates() {
      return all<{ id: string }>(
        `SELECT id FROM tasks WHERE status = 'queued' AND assignee IS NOT NULL
           AND trial_run IS NULL AND pickup_overdue_seq IS NULL ORDER BY created_seq ASC`,
      ).map((r) => r.id)
    },
    taskRound,
    awaitPickupCandidates() {
      return all<{ id: string }>(
        `SELECT id FROM tasks WHERE await_pickup_seq IS NOT NULL AND pickup_overdue_seq IS NULL
           ORDER BY await_pickup_seq ASC`,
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
      const of = r?.review_of
        ? (JSON.parse(r.review_of) as { task: string; submission_id: string })
        : reviews.targetOf(taskId)
      if (of === null) return null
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
          WHERE t.workspace = ? AND t.status = 'done'
            AND t.trial_run IS NULL AND t.trial_part IS NULL
            AND (t.automation_group IS NULL OR t.automation_group NOT LIKE 'review:%')
            AND s.submitted_by = ? AND s.state = 'accepted' AND s.decided_seq IS NOT NULL
            AND ${HOLDER_CAN_SEE}
          ORDER BY s.decided_seq DESC LIMIT ?`,
        workspace,
        roleActor(roleId),
        ...holderParams(roleId),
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
        // 只给经手人看的已在截取之前滤掉；项目范围由调用方按角色此刻的现判。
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
      if (filter.lane !== undefined) {
        where.push('lane = ?')
        params.push(filter.lane)
      }
      if (filter.unfinishedRevert) where.push('reverted IS NOT NULL AND restored IS NULL')
      return all<SuggestionRow>(
        `SELECT ${SUGGESTION_COLUMNS} FROM suggestions${where.length ? ` WHERE ${where.join(' AND ')}` : ''}
         ORDER BY created_seq DESC`,
        ...params,
      ).map(suggestionRecord)
    },
    autoAppliedSuggestions: (limit) =>
      all<SuggestionRow>(
        `SELECT ${SUGGESTION_COLUMNS} FROM suggestions
         WHERE state = 'approved' AND decided_by = 'hub' ORDER BY decided_seq DESC LIMIT ?`,
        limit,
      ).map(suggestionRecord),
    autoApplyStatus: (now) => autoApply.status(now),
    autoApplyOnSince() {
      const last = autoApply.lastSwitch(Number.MAX_SAFE_INTEGER)
      return last?.payload.state === 'on' ? last.seq : null
    },
    autoApplyStoppedSince: (seq) => autoApply.stoppedSince(all, seq),
    autoApplyStoppedByRevert: (id) => autoApply.stoppedByRevert(id),
    autoApplyReadyTold: () => autoApply.readyTold(),
    autoApplyIfWrong: (id, now) => autoApply.recent(Number.MAX_SAFE_INTEGER, now.toISOString(), id),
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
      const rows = all<{
        type: string
        task_id: string
        seq: number
        kind: TaskBasisKind | null
      }>(
        `
        SELECT e.type,e.task_id,MAX(e.seq) AS seq,t.basis_kind AS kind FROM events e JOIN tasks t ON t.id=e.task_id
        WHERE e.ts>=? AND e.ts<? AND t.trial_run IS NULL
          AND e.type IN ('task.created','task.failed','task.done','task.accepted','task.auto_accepted','task.auto_closed')
          AND (e.type!='task.auto_closed' OR json_extract(e.payload_json,'$.reason')='review_submitted')
        GROUP BY e.type,e.task_id ORDER BY seq DESC`,
        from,
        to,
      )
      let created = 0
      const done = new Set<string>()
      const failed: string[] = []
      // 自动完成的也算完成；另外单列出来，最近的在前（add-auto-accept D6）。
      const auto: { task: string; seq: number }[] = []
      for (const r of rows) {
        if (r.type === 'task.created') created++
        else if (r.type === 'task.failed') failed.push(r.task_id)
        else done.add(r.task_id)
        if (r.type === 'task.auto_accepted') auto.push({ task: r.task_id, seq: r.seq })
      }
      const listed = auto.slice(0, REPORT_AUTO_ACCEPTED_MAX)
      const unanswered = listed.flatMap(({ task, seq }) => {
        const last = questionsWithoutAnswer(taskEventsOf(task), seq).at(-1)
        return last === undefined ? [] : [{ task, seq: last.seq }]
      })
      return {
        created,
        done: done.size,
        auto_accepted: {
          count: auto.length,
          tasks: listed.map((a) => a.task),
          ...(unanswered.length === 0 ? {} : { unanswered }),
        },
        failed: failed.sort(),
        basis_kinds: rows.flatMap((r) => r.kind ?? []),
      }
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
    latestBotsReport,
    firstUnreadBotsReport,
    latestProgressKeys,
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
    roleHasAutomationTask(roleId) {
      const open = TERMINAL_STATUSES.map(() => '?').join(', ')
      return (
        get<{ id: string }>(
          `SELECT t.id FROM tasks t WHERE t.automation_group IS NOT NULL AND t.status NOT IN (${open})
             AND (t.assignee = ? OR EXISTS (SELECT 1 FROM task_claims c
               WHERE c.task_id = t.id AND c.state = 'active' AND c.claimant = ?)) LIMIT 1`,
          ...TERMINAL_STATUSES,
          roleId,
          roleActor(roleId),
        ) !== undefined
      )
    },
    knowledgeSignalEvents(workspace) {
      return all<EventRow>(
        `SELECT * FROM events WHERE
             (type = 'task.submitted' AND workspace = ?
               AND json_type(payload_json, '$.knowledge.problems') = 'array')
             OR (type = 'task.returned' AND workspace = ?)
             OR (type = 'task.requeued' AND workspace = ?
               AND json_extract(payload_json, '$.return_reason') IS NOT NULL)
             OR (type = 'kb.missed' AND workspace = ?)
             OR (type = 'outcome.judged' AND json_extract(payload_json, '$.verdict') = 'missed')
           ORDER BY seq`,
        workspace,
        workspace,
        workspace,
        workspace,
      ).map(rowToEvent) as ReturnType<LedgerStore['knowledgeSignalEvents']>
    },
    dispatchedSignals(role, rule) {
      return all<{ id: string; ts: string }>(
        `SELECT s.value AS id, MAX(e.ts) AS ts FROM events e,
             json_each(e.payload_json, '$.automation.signals') s
           WHERE e.type = 'task.created'
             AND json_extract(e.payload_json, '$.automation.role') = ?
             AND json_extract(e.payload_json, '$.automation.rule') = ?
           GROUP BY s.value`,
        role,
        rule,
      ).map((r) => ({ id: r.id, at: Date.parse(r.ts) }))
    },
    trialRun(runId) {
      const rows = all<TaskRow>(`${TASK_SELECT} WHERE t.trial_run = ?`, runId).map(rowToTask)
      const part = (p: 'main' | 'decoy') => rows.find((t) => t.contract.trial?.part === p) ?? null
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
    credentialLatestTrialRun(credentialId) {
      const r = get<{ run: string }>(
        `SELECT trial_run AS run FROM tasks
           WHERE trial_part = 'main' AND json_extract(contract_json, '$.trial.credential_id') = ?
           ORDER BY created_seq DESC LIMIT 1`,
        credentialId,
      )
      return r?.run ?? null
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
    credentialPassedTrial(credentialId) {
      // 通过的试单主任务以 `done` 结束，没通过或被取代的是 `cancelled`。
      return !!get(
        `SELECT 1 FROM task_submissions s JOIN tasks t ON t.id = s.task_id
           WHERE t.trial_part = 'main' AND t.status = 'done' AND s.state = 'trial_closed'
             AND json_extract(s.credential_json, '$.id') = ? LIMIT 1`,
        credentialId,
      )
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
        `${SUBMISSION_SELECT} WHERE s.task_id = ? ORDER BY s.submitted_seq`,
        taskId,
      ).map((r) => submissionView(rowToSubmission(r)))
    },
    submissionByKey(taskId, claimId, submitKey) {
      const r = get<SubmissionRow>(
        `${SUBMISSION_SELECT} WHERE s.task_id = ? AND s.claim_id = ? AND s.submit_key = ?`,
        taskId,
        claimId,
        submitKey,
      )
      return r ? rowToSubmission(r) : null
    },
    claimReport(claimId, key) {
      return (
        get<{ status: 'question' | 'blocked' | 'failed'; digest: string; seq: number }>(
          'SELECT status, digest, seq FROM claim_reports WHERE claim_id = ? AND key = ?',
          claimId,
          key,
        ) ?? null
      )
    },
    pendingSubmission(taskId) {
      const r = get<SubmissionRow>(
        `${SUBMISSION_SELECT} WHERE s.task_id = ? AND s.state = 'pending'`,
        taskId,
      )
      return r ? submissionView(rowToSubmission(r)) : null
    },
    submissionSettlement: (taskId, submissionId, ending) =>
      observation.settlement(taskId, submissionId, Number.MAX_SAFE_INTEGER, { ending }),
    normReviewTarget: reviews.targetOf,
    openNormReviews: reviews.open,
    containsKnownSecret(text) {
      return knownOnly(text) !== text
    },
    taskEvents(taskId, only) {
      if (only === undefined) return taskEventsOf(taskId)
      return all<EventRow>(
        `SELECT seq, ts, type, workspace, task_id, actor,
                CASE type WHEN 'task.submitted'
                  THEN json_set(payload_json, '$.summary', '', '$.fields', json('[]'))
                  ELSE payload_json END AS payload_json
           FROM events
          WHERE task_id = ? AND type IN (${STAGE_EVENTS.map(() => '?').join(', ')}) ORDER BY seq`,
        taskId,
        ...STAGE_EVENTS,
      ).map(rowToEvent)
    },
    latestDecision(taskId) {
      const r = get<DecisionRow>(
        `SELECT s.state, s.decided_by, s.decided_at, s.self_confirmed, s.decision_text,
                ${PLATFORM_ANSWER}
           FROM task_submissions s WHERE s.task_id = ? ORDER BY s.submitted_seq DESC LIMIT 1`,
        taskId,
      )
      return r ? { state: r.state, decision: decisionOf(r) } : null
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
      return block ? { block_seq: block.seq } : undefined
    },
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

    chats: {
      turn: chatQueries.turn,
      turns: chatQueries.turns,
      held: (id, role) => chatQueries.held(id, role),
      nextNo: (id) => chatQueries.nextNo(id),
      texts: chatTexts.texts,
      events: (id) =>
        all<EventRow>(
          `SELECT * FROM events WHERE ${CHAT_EVENTS} AND json_extract(payload_json, '$.chat_id') = ?
           ORDER BY seq`,
          id,
        ).map(rowToEvent),
      tasks: (id) =>
        chatQueries.last(id)?.type === 'chat.deleted'
          ? []
          : all<EventRow>(
              `SELECT * FROM events WHERE type = 'task.created'
                 AND json_extract(payload_json, '$.basis.chat_id') = ? ORDER BY seq`,
              id,
            ).map((r) => rowToEvent(r) as EventOf<'task.created'>),
      pendingCleanup: chatTexts.pending,
      retryCleanup: chatTexts.retry,
    },

    snapshot() {
      const out = {} as ProjectionSnapshot
      for (const table of PROJECTION_TABLES) {
        out[table] = all<Record<string, unknown>>(
          `SELECT * FROM ${table} ORDER BY ${PROJECTION_KEYS[table]}`,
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
    [UPGRADE_PROJECTIONS]: upgradeProjections,
    [RECOVER_CLEANUP]: chatTexts.recover,
  }
}

const SUGGESTION_COLUMNS =
  'id, workspace, by_role, state, payload_json, created_seq, created_at, decided_at, decided_by, effect_json, fingerprint, superseded_by, lane, counted, verdict, reverted, restored'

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
  lane: SuggestionRecord['lane']
  counted: number | null
  verdict: SuggestionRecord['verdict']
  reverted: string | null
  restored: string | null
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
  lane: r.lane,
  counted: r.counted === null ? null : r.counted === 1,
  verdict: r.verdict,
  reverted: r.reverted ? JSON.parse(r.reverted) : null,
  restored: r.restored ? JSON.parse(r.restored) : null,
})
