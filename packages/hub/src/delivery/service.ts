import { createHash, randomBytes, randomUUID } from 'node:crypto'
import {
  ASSIGNEE_FIX,
  acceptTaskRequest,
  approvalLimit,
  type Caller,
  CHECKERS,
  type CheckerRegistry,
  type CheckResult,
  CLAIM_HELD_MAX,
  type ClaimEndReason,
  type ClaimTaskData,
  type ClaimView,
  type CreateTaskData,
  canClaimTask,
  canonicalJson,
  canSeeTask,
  checkAssignee,
  checkContractSecrets,
  checkDeliverableSpec,
  claimId as claimIdSchema,
  claimNextRequest,
  claimTaskRequest,
  collectProblems,
  containsSpecSecret,
  createDeliveryTaskRequest,
  DEFAULT_DELIVERABLE_NAME,
  DELIVERY_GOAL_MAX,
  type DecideTaskData,
  type DeliverableLoadOptions,
  type DeliveryContract,
  type DeliveryRecord,
  type DeliveryReportData,
  type DeliveryReportRequest,
  deliverableVersion,
  deliveryReportKeys,
  deliveryReportRequest,
  deriveProvenance,
  EVERY_KEY_PREFIX,
  type EventOf,
  type EventPayload,
  type EvidenceAck,
  evidenceAckProblem,
  evidenceStatusOf,
  evidenceStatusText,
  exitReceipt,
  fail,
  fixedRoleOnly,
  gonePinnedPages,
  type HandoffBasis,
  type HandoffTaskData,
  handedContract,
  handoffTaskRequest,
  hiddenKnowledgeProblems,
  hideSecrets,
  invalidArgumentsFailure,
  isRoleCredential,
  isTerminalStatus,
  isUnsupportedDeliveryStatus,
  type KnowledgeSnapshot,
  type KnowledgeSnapshots,
  kbReaderOf,
  knowledgeReport,
  knowledgeSnapshots,
  type LedgerEvent,
  loadDeliverable,
  loadPrincipal,
  loadPrincipalSync,
  localDate,
  matchPolicyRules,
  mustRead,
  type NormalizedSheet,
  normalizeSheet,
  ok,
  type PermitCode,
  type PermitRole,
  type PermitTask,
  type PinnedDeliverable,
  type PinnedPage,
  type PinnedPlaybook,
  type PlatformAnswer,
  type Posts,
  PROTOCOL_ERRORS,
  type Principal,
  type Provenance,
  pageNeeds,
  parseRoleActor,
  permits,
  pinnedPageText,
  pinnedRefs,
  planWake,
  playbookOf,
  policiesAtCreate,
  quotedCapability,
  type RegisteredSecrets,
  type RejectedAfterEnd,
  type Result,
  type ReturnUnassignedReason,
  type RoleClaimData,
  type RoleCreatedTask,
  raindownPaths,
  readableEntryIds,
  readWorkspaceItemsSync,
  returnTaskRequest,
  roleActor,
  roleToolInput,
  rulesOf,
  runChecks,
  type SheetProblem,
  SIGN_OFF_OPTIONS,
  type SignOffDecision,
  type SignOffQuestion,
  type SubmissionDecision,
  type SubmissionReceipt,
  type SubmissionView,
  sheetDigest,
  signOffPrompt,
  signOffReason,
  submissionOutcome,
  submitKey,
  type TaskDeliveryDetail,
  type TaskKnowledge,
  type TaskView,
  taskAssignee,
  taskCreateDeliveryOp,
  taskKnowledgeOf,
  taskNotFound,
  toReportQuestion,
  trialResult,
  USER_ACTOR,
  unknownDeliverable,
  unreadablePages,
  visibilityOfTask,
  workspaceProblemText,
} from '@raindown/core'
import type { z } from 'zod'
import { NOT_ENTRY } from '../chat/entry.ts'
import { pageForEntry } from '../chat/entry-page.ts'
import type { EntryService } from '../chat/types.ts'
import { sameStart } from '../flows/again.ts'
import { flowBasisOf } from '../flows/basis.ts'
import type { FlowRuntime } from '../flows/service.ts'
import { approvalsOf, unreadNotes, waitingApproval } from '../ledger/approvals.ts'
import { playbookRoom, talkRoom, talkTask } from '../ledger/brief-room.ts'
import { blockedByUnclear, shownOf, unclearNorms } from '../ledger/norm-reviews.ts'
import type { Settlement } from '../ledger/observation-checks.ts'
import { knowledgeIn, pagesOf, unreadPages } from '../ledger/page-reads.ts'
import { knownSecretRedactor, scrubPayload } from '../ledger/scrub.ts'
import type { EventInput, LedgerStore, SubmissionRecord } from '../ledger/store.ts'
import { isReservedIdempotencyKey, taskKeyPrefix } from '../ledger/task-rules.ts'
import { generateTaskId, type WorkspaceCheck } from '../ledger/tasks.ts'
import {
  callerActor,
  credentialSnapshot,
  exitReaderOf,
  sameReadScope,
} from '../principals/caller.ts'
import type { BoundTokenLookup } from '../server/tokens.ts'
import {
  type ApprovalUpkeep,
  actsOf,
  approvalIdOf,
  receiptOfApproval,
  verdictBy,
} from './approval.ts'
import { awaitPickupOf } from './await-pickup.ts'
import { mustClaimAgain } from './claim-again.ts'
import { isClaimDue, writeClaimExpiry } from './expiry.ts'
import { goalRoom } from './goal-room.ts'
import type { DeliveryHooks, HookAct, RoleCaller, SettleFn, SettleOutcome } from './hooks.ts'
import { hubProbeSnapshot, hubProbeSourceOf } from './hub-probe.ts'
import { afterReview, dropReviews, openReviews } from './norm-review.ts'
import { claimBatch, unseenNotes } from './notes.ts'
import { createDeliveryQueue, type HeldItem, type WaitingItem } from './queue.ts'
import { runPageOnly } from './run-page.ts'

/**
 * 交付服务（add-delivery-tasks D4–D8、D13；add-role-claims D5、D9–D12）：建交付任务、领取、交结果单、
 * 提问 / 卡住 / 失败、签收与退回、换手、到期。
 *
 * - 调用者是 `Caller`（D5，路由用 `callerFrom` 从认证结果推导）：谁能做什么集中在 `actorPolicy`；
 *   领取、结果单上的凭据与代交对象只由 `Caller` 生成，请求体里的同名字段按未知字段拒绝。
 * - 路由在读请求体之前判过可见，那不是写入许可：服务在读完请求体和一切异步工作之后，按可信的 `Caller`
 *   和最新的任务、领取再裁决一次。最终裁决和写入之间不 `await`：中枢是单进程同步事务，
 *   "同时领只有一个成功""同一领取只写一条到期"因此不需要另加锁。
 * - 一次裁决只取一次时钟（D10）：判定到期和事件时间戳用同一个值，经 `AppendOptions.at` 传给账本。
 * - 授权（身份、可见、领取归属）先于任何会泄露约定内容的校验。
 */

/** 放回待领前后比较的状态事件：任一条在读角色文件期间写入，旧的放回请求即为陈旧。 */
const RELEASE_STATE_EVENTS: ReadonlySet<string> = new Set([
  'task.claimed',
  'task.reclaimed',
  'task.handed_off',
  'task.blocked',
  'task.unblocked',
  'task.submitted',
  'task.returned',
  'task.claim_expired',
])

/** 交付服务只读写这些账本接口；测试可以换掉其中的读取（例如受控的历史领取）。 */
export type DeliveryLedger = Pick<
  LedgerStore,
  | 'append'
  | 'appendMany'
  | 'withTaskSnapshot'
  | 'getTask'
  | 'listTasks'
  | 'findTaskByIdempotencyKey'
  | 'roleTaskLookup'
  | 'activeClaim'
  | 'taskClaims'
  | 'handoffStopClaim'
  | 'taskSubmissions'
  | 'submissionByKey'
  | 'claimReport'
  | 'credentialPassedTrial'
  | 'taskRound'
  | 'pendingSubmission'
  | 'submissionSettlement'
  | 'openAutomationTask'
  | 'taskEvents'
  | 'latestTaskEvent'
  | 'trialRun'
  | 'evidenceAttempts'
  | 'taskObservation'
  | 'reviewOf'
  | 'openReviewTaskIds'
  | 'normReviewTarget'
  | 'openNormReviews'
  | 'listInboxItems'
  | 'eventsByPayload'
>

/**
 * 换手或到期之后，旧领取还在来写、被拒的次数（D11）：只在内存里按领取编号记，只给本人看，重启清零。
 * 交付服务记，任务详情读；中枢启动时建一份，两边共用。
 */
export interface RejectionLog {
  record(claimId: string, reason: ClaimEndReason, atMs: number): void
  of(claimIds: readonly string[]): RejectedAfterEnd[]
}

export function createRejectionLog(): RejectionLog {
  const seen = new Map<string, RejectedAfterEnd>()
  return {
    record(claimId, reason, atMs) {
      const prev = seen.get(claimId)
      seen.set(claimId, {
        claim_id: claimId,
        reason,
        count: (prev?.count ?? 0) + 1,
        last_at: new Date(atMs).toISOString(),
      })
    },
    of(claimIds) {
      return claimIds.flatMap((id) => {
        const hit = seen.get(id)
        return hit ? [{ ...hit }] : []
      })
    },
  }
}

export interface DeliveryServiceOptions {
  stopping?: () => boolean
  ledger: DeliveryLedger
  /** 数据目录：约定从 `config/deliverables/` 现读，不缓存。 */
  home: string
  workspaceExists: WorkspaceCheck
  /**
   * 已登记密钥值的替换函数，必须与账本写入用的名单相同（中枢注入 `knownSecretRedactor(redactor.redact)`）。
   * 约定加载与结果单的结构化值都用它判断，使写入前的名单替换永远不会改动这些值。
   */
  registeredSecrets?: RegisteredSecrets
  /** 检查器登记表，缺省为 `CHECKERS`（测试注入）。 */
  registry?: CheckerRegistry
  /** 读角色文件（指派与转交的目标）；缺省现读 `config/principals/<标识>.yaml`。 */
  principals?: (id: string) => Promise<Result<Principal>>
  /**
   * 凭据登记表的只读查询（角色建任务写入前核原凭据仍有效，add-role-claims D3、D5）。
   * 不提供时角色建任务一律 401。
   */
  credentials?: Pick<BoundTokenLookup, 'active'>
  /** 换手或到期后旧领取被拒的计数；缺省各服务自带一份。 */
  rejections?: RejectionLog
  /**
   * 知识库快照（add-reviewed-knowledge D15）：建任务时固定规范与技能。中枢注入与自动化共用的一份；
   * 缺省按数据目录下的 `brain/` 现取。
   */
  knowledge?: KnowledgeSnapshots
  /**
   * 这份结果单（谁交的、什么时候交的），能不能由本人在 bot 的平台上签收（add-platform-signoff D3、D7）：能的，回执里带题面。
   * 缺省一律不能。
   */
  platformSignOff?: (q: Pick<SignOffQuestion, 'role' | 'submitted_at'>) => boolean
  /** 对话和工作流的接入点（add-task-sharing-rules D8）；不给就是都没有。 */
  hooks?: DeliveryHooks
  /** 任务页上那张点头卡片的地址（add-conversation D11），写在申请点头的回执里。 */
  approvalUrl: (taskId: string, approvalId: string) => string
  /**
   * 总入口（add-conversation D9、D10）：角色建单只有这个项目此刻的总入口能建，算使用者在别处交代的。
   * 必须写明：null 是没有总入口，角色一律不能建。
   */
  entry: Pick<
    EntryService,
    'usable' | 'mayCreate' | 'mayAssign' | 'pageAdded' | 'mayOpen' | 'mayGive' | 'quotaLeft'
  > | null
  /** 按几步的做法开工时开的是一次运行（add-playbook-flows F7）；不给就开不了。 */
  runs?: Pick<FlowRuntime, 'startRun' | 'startedWith'>
  /** 断开时没能关掉的点头：重新领、上报之前先补关，关不上这一次就不收（add-conversation D11）。 */
  approvals?: Pick<ApprovalUpkeep, 'close'>
  now?: () => number
  newTaskId?: (nowMs: number) => string
  newClaimId?: () => string
  newSubmissionId?: () => string
}

export interface CreateDeliveryOptions {
  recheck?: () => Promise<Result<unknown>>
  caller: Caller
  /**
   * 本人批准建议时建任务（add-observations-and-triage D13，第 6 节）：任务带 `suggestion` 标记，
   * 与 `after` 给出的事件（批准、关收件箱条目）同批写入。`verify` 在写入前的同步段里调用，拿这次建任务
   * 实际读到的执行人角色文件与约定副本重算指纹、核建议仍待批，不通过就整批不写。只给本人。
   */
  suggestion?: SuggestionApproval
}

export interface SuggestionApproval {
  mark: { id: string; fingerprint: string }
  verify(assigned: Principal | null, pinned: PinnedDeliverable): Result<null>
  after(taskId: string): { events: EventInput[]; actors: string[] }
}

/** 请求到达的时刻，由路由截取，到没到期按它判（add-conversation D2）；不写就是此刻。 */
interface Arrival {
  at?: number
}

export interface DeliveryService {
  createTask(body: unknown, opts: CreateDeliveryOptions): Promise<Result<CreateTaskData>>
  /** 总入口此刻真能用这一页开出普通任务：约定、岗位、名单和接不接得了，和建任务核的是同一套。同步。 */
  entryCanCreate(i: {
    role: Principal
    snapshot: KnowledgeSnapshot
    workspace: string
    page: string
  }): boolean
  /** 角色来领之前先异步核好的，不带编号的是领下一件；不行就返回原因。 */
  prepareClaim(caller: Caller, id?: string): Promise<Result<unknown>>
  /** 带编号领取。角色领自己名下的就是接手：旧领取作废、换新编号（add-bot-connect D11）；本人照旧返回现有领取。 */
  claimTask(id: string, body: unknown, opts: { caller: Caller } & Arrival): Result<ClaimTaskData>
  /**
   * 角色领下一件（add-bot-connect D13）：选单、查名额、换编号在一段同步代码里做完。`at` 是请求到达的时刻，
   * 由路由截取，原样交给 `beforeTasks` 判对话到没到期；任务的领取时限仍从写下的那一刻算。
   */
  claimNext(body: unknown, opts: { caller: Caller; at: number }): Result<ClaimNextOutcome>
  /** 此刻还有几张能给这份凭据；领取和交结果的返回里带。不是角色为 0。 */
  remaining(caller: Caller): number
  /**
   * 领取写成之后、返回之前再问一次：按此刻的身份还能不能拿这张任务。不能就给出原因，
   * 说明里没有任务和领取编号。能就给出此刻的身份，返回里的说明和数量都按它。
   */
  mayKeep(caller: Caller, id: string, claimId?: string): Result<Caller>
  /** `confirm`：读完结果单写到的知识条目、写入之前，再核一次交的人权限没变；不通过就不收。 */
  report(
    id: string,
    body: unknown,
    opts: { caller: Caller; confirm?: () => Promise<Result<Principal>> } & Arrival,
  ): Promise<Result<DeliveryReportData>>
  /** `on_page`：来自旁边写着要看的原因的网页表单，由那张表单的处理写明，请求里带不进来（add-conversation D12）。 */
  acceptTask(
    id: string,
    body: unknown,
    opts: { caller: Caller; on_page?: true },
  ): Result<DecideTaskData>
  /** 退回待验收的结果单；或退回已自动完成的、撤回在平台上签收的任务（重新排队，指回交这一版的角色）。 */
  returnTask(id: string, body: unknown, opts: { caller: Caller }): Promise<Result<DecideTaskData>>
  handoff(id: string, body: unknown, opts: { caller: Caller }): Promise<Result<HandoffTaskData>>
  /** 这张任务此刻该在平台上问的题，或为什么没有（add-platform-signoff D3）；题只在这里算。 */
  signOffQuestion(taskId: string): SignOffQuestion | NoSignOffQuestion
  /** 此刻在等本人签收、可以在平台上问的结果单（add-platform-signoff D4）；角色启用没有由调用方看。 */
  signOffQuestions(): SignOffQuestion[]
  /** 本人同意了之后，这一版此刻差不差中枢自己查的那一项（add-platform-signoff D4）。 */
  signOffEvidence(q: SignOffQuestion): SignOffEvidence
  /**
   * 把核对过的平台答复写进账本（add-platform-signoff D4、D6）。在写事务里重新核对一遍，不信调用方；
   * 只有 `applied` 写了账本。
   */
  applyPlatformSignOff(
    question: SignOffQuestion,
    decision: SignOffDecision,
    proof: PlatformAnswer,
  ): Result<PlatformSignOffOutcome>
}

/** 领下一件的结果：领到的任务与领取（说明由路由生成），或为什么没给。 */
export type ClaimNextOutcome =
  | ({ kind: 'task' } & ClaimTaskData)
  /** 接入点先给了一轮对话；内容由对话那一路的路由备好。 */
  | { kind: 'turn'; turn_id: string; claim_id: string }
  | Extract<RoleClaimData, { kind: 'none' }>

/** 中枢自己查的那一项此刻怎么样：通过了（或约定里没有）、还没查完、没通过。 */
export type SignOffEvidence = 'pass' | 'waiting_evidence' | 'evidence_failed'
/** 没有题：没在等本人签收、任务含外部内容、不是角色交的、题面里有不能给出去的。 */
export type NoSignOffQuestion = 'not_waiting' | 'external' | 'not_by_role' | 'no_prompt'

/** `not_current`：这一版不在等本人签收了，或题对不上；另两种是本人说通过、中枢取证还没通过。 */
export type PlatformSignOffOutcome =
  | 'applied'
  | 'waiting_evidence'
  | 'evidence_failed'
  | 'not_current'

/** 回执里告诉 bot 怎么问（D3）。 */
const ASK_OWNER_HOW = '在你的平台上照原文单独问主人'

/** 交结果期间能读的范围变了。 */
export const REPORT_SCOPE_CHANGED = '交结果期间角色权限变了，请重新提交'
/** 交的时候读不出角色文件：什么都没写，重交不会算成两次。 */
const RESEND_LATER = '这次没有收下，任务没有动；角色配置好之后，用同一个重发号原样重交'

/** 领取编号：`c-` + 16 位十六进制。 */
export const generateClaimId = () => `c-${randomBytes(8).toString('hex')}`
/** 登录或填请求头接入的凭据还没做通练习：在那之前只给它练习，不给对话和普通任务（add-bot-connect D13）。练习没开成也一样。 */
export const trialPending = (
  ledger: Pick<LedgerStore, 'credentialPassedTrial'>,
  credentials: Pick<BoundTokenLookup, 'active'> | undefined,
  credential_id: string,
): boolean =>
  credentials?.active(credential_id)?.trial_first === true &&
  !ledger.credentialPassedTrial(credential_id)
/** 提交编号：`s-` + 16 位十六进制。 */
export const generateSubmissionId = () => `s-${randomBytes(8).toString('hex')}`

/**
 * 谁能对交付任务做事（add-role-claims D5）：建任务 = 本人，或开了 `task_create` 的角色；
 * 领、交、提问、卡住、失败 = 本人或角色；签收、退回、回复、取消、重试、换手 = 本人。
 * 其他身份（降级、绑定）一律 `user_only`。取消与重试的服务也调用它。
 * 角色走到只给本人的动作时（接口按默认拒绝已挡在前面）同样拒绝，不写事件。
 */
export function actorPolicy(
  caller: Caller,
  what: string,
  allow: { role?: 'any' | 'task_create' } = {},
): Result<null> {
  if (caller.kind === 'user') return ok(null)
  if (caller.kind === 'role') {
    if (allow.role === 'any') return ok(null)
    if (allow.role === 'task_create' && caller.principal.can.includes('task_create')) {
      return ok(null)
    }
    return fail(
      'failure',
      'forbidden',
      allow.role === 'task_create' ? '这个角色没有开建任务的能力' : '角色凭据不能调用这个接口',
    )
  }
  return fail('failure', 'user_only', `只有使用者本人可以${what}，当前身份为 ${caller.actor}`, {
    actor: caller.actor,
  })
}

/**
 * 本人能不能领（add-delivery-tasks D4）：任务须为 `queued`；本人对自己仍持有的任务重复领取，
 * 返回现有领取（不写事件）；别人持有返回 `already_claimed`；其他状态返回 `not_claimable`。
 * 试单只能由它指给的角色领（D13）。角色的判定在 `canClaimTask`（core，D9 的先后次序）。
 */
export function claimPolicy(
  task: TaskView,
  active: ClaimView | null,
): Result<{ existing: ClaimView } | { existing: null }> {
  const fixed = fixedRoleOnly(task)
  if (fixed !== null) return fail('failure', 'not_claimable', fixed, { status: task.status })
  if (active) {
    // 使用者转给角色的领取凭据为空（D9）：那不是本人的领取。
    return active.claimant === USER_ACTOR && active.credential?.kind === 'user'
      ? ok({ existing: active })
      : fail('failure', 'already_claimed', `任务 ${task.id} 已由别人领取`)
  }
  if (task.status !== 'queued' || isTrial(task)) {
    return fail('failure', 'not_claimable', `任务状态为 ${task.status}，不能领取`, {
      status: task.status,
    })
  }
  return ok({ existing: null })
}

/**
 * 使用者建任务的幂等命中：同项目返回原任务，跨项目返回 `idempotency_conflict`，且不返回原任务的任何内容。
 *交付任务"要不要亲自看"不同时同样冲突。查哪个键由 `taskKeyPrefix` 定。
 */
function idempotencyHit(
  hit: TaskView | null,
  want: { workspace: string; owner_sign_off?: boolean },
): Result<TaskView | null> {
  if (!hit) return ok(null)
  if (hit.workspace === want.workspace) {
    // 同一个键、"要不要亲自看"却不同：不能悄悄返回另一种要求的任务（add-auto-accept D3）。旧任务没有这一项，不比。
    const had = hit.contract.owner_sign_off
    if (had !== undefined && want.owner_sign_off !== undefined && had !== want.owner_sign_off) {
      return fail(
        'failure',
        'idempotency_conflict',
        '这个幂等键已经建过一张任务，但"要不要使用者亲自看"与这次不同；请换一个键，或改成与上次一样',
        { field: 'owner_sign_off' },
      )
    }
    return ok(hit)
  }
  return fail('failure', 'idempotency_conflict', '这个幂等键已被另一个项目的任务用过，请换一个键', {
    field: 'idempotency_key',
  })
}

const deliverableChanged = () => fail('retryable', 'hub_busy', '交付约定刚被改过，请重试一次')

const noPost = (message: string): Result<never> =>
  fail('usage', 'invalid_arguments', message, [
    { field: 'playbook', code: 'invalid_field', message },
  ])

/** 别处交代的，要求超过任务的字数上限；没超为 null。 */
function overlong(body: unknown): Result<never> | null {
  const goal = (body as { goal?: unknown } | null)?.goal
  return typeof goal === 'string' && goal.trim().length > DELIVERY_GOAL_MAX
    ? fail('failure', 'task_too_long', `一张任务最多 ${DELIVERY_GOAL_MAX} 字，请写短一点`, {
        chars_left: DELIVERY_GOAL_MAX,
      })
    : null
}
/** 别处交代的同一个重发号，整个请求都相同才是原来那张；约定由中枢填、按做法的由谁做也是，不算（D9）。 */
function sameRelay(hit: TaskView | null, want: DeliveryContract): Result<TaskView | null> {
  if (hit === null) return ok(null)
  const { basis } = hit
  const byPage = basis?.kind === 'relayed' && basis.by_page === true
  const { deliverable: _d, ...made } = hit.contract as DeliveryContract
  const { deliverable: _w, ...asked } = want
  // 它填的是哪一样，只比那一样；另一样是中枢填的。
  const { [byPage ? 'assignee' : 'playbook']: _filled, ...sent } = made
  return canonicalJson(sent) === canonicalJson(asked)
    ? ok(hit)
    : fail(
        'failure',
        'idempotency_conflict',
        '这个重发号已经用过，这次的内容不一样，没有建。要另建一张，请换一个重发号',
        { field: 'idempotency_key' },
      )
}

/**
 * 角色（只有总入口）替使用者建的任务给它看的样子（D6、D9）：不含授权依据，幂等键去掉落账时加的前缀。
 * 它看不到后来怎样了：到哪一步、在谁手上都写建成那一刻的，原样重发拿到的也一样。
 */
export function roleCreatedTask(task: TaskView, roleId: string): RoleCreatedTask {
  const c = task.contract
  const prefix = taskKeyPrefix(roleActor(roleId), 'relayed')
  const key = c.idempotency_key
  return {
    id: task.id,
    workspace: task.workspace,
    status: 'queued',
    goal: c.goal,
    context: [...(c.context ?? [])],
    deliverable: task.deliverable
      ? { name: task.deliverable.name, version: task.deliverable.version }
      : null,
    assignee: c.assignee ?? null,
    owner_sign_off: signOffReason(c, task.deliverable) !== null,
    parent: c.parent ?? null,
    idempotency_key:
      key === undefined ? null : key.startsWith(prefix) ? key.slice(prefix.length) : key,
    created_at: task.created_at,
  }
}

/** 最近一次领取（含已结束的）：领取按先后排列，取最后一条。 */
const latestOf = (claims: readonly ClaimView[]): ClaimView | null => claims.at(-1) ?? null

/** 谁处理、谁交的、谁签收（D12），只按领取与结果单的投影算。 */
export function deliveryRecord(
  claims: readonly ClaimView[],
  submissions: readonly SubmissionView[],
): DeliveryRecord {
  const active = claims.find((c) => c.state === 'active') ?? null
  const latest = latestOf(claims)
  const sub = submissions.findLast((s) => s.state !== 'void' && s.state !== 'trial_closed')
  return {
    handled_by: (active ?? latest)?.claimant ?? null,
    handled_active: active !== null,
    submitted: sub
      ? {
          submission_id: sub.submission_id,
          submitted_by: sub.submitted_by,
          credential: sub.credential,
          on_behalf_of: sub.on_behalf_of,
        }
      : null,
    signed:
      sub?.state === 'accepted' && sub.decision
        ? { by: sub.decision.by, self_confirmed: sub.decision.self_confirmed ?? false }
        : null,
    auto_accepted: sub?.state === 'auto_accepted',
  }
}

/**
 * `task show` 的交付段：固定副本、全部领取与全部结果单、三行记录。
 * 换手依据与旧领取被拒的计数只给本人（`forUser`），其他身份分别为 null 与空数组。
 */
export function deliveryDetail(
  ledger: Pick<
    LedgerStore,
    'taskClaims' | 'taskSubmissions' | 'pendingSubmission' | 'handoffStopClaim' | 'taskObservation'
  >,
  task: TaskView,
  opts: { forUser?: boolean; rejections?: RejectionLog } = {},
): TaskDeliveryDetail {
  const claims = ledger.taskClaims(task.id)
  const submissions = shownOf(task)(ledger.taskSubmissions(task.id))
  const latest = latestOf(claims)
  const handoff: HandoffBasis | null = opts.forUser
    ? {
        latest_claim_id: latest?.claim_id ?? null,
        pending_submission_id:
          task.status === 'verifying'
            ? (ledger.pendingSubmission(task.id)?.submission_id ?? null)
            : null,
        stop_required: ledger.handoffStopClaim(task.id) !== null,
      }
    : null
  return {
    deliverable: task.deliverable,
    claims,
    submissions,
    record: deliveryRecord(claims, submissions),
    handoff,
    rejected:
      opts.forUser && opts.rejections ? opts.rejections.of(claims.map((c) => c.claim_id)) : [],
    evidence: evidenceDetail(ledger, task),
  }
}

/** 中枢取证的当前状态（D22）：最新结果单编号最大的那次；约定没有中枢取证或还没交结果单为 null。 */
function evidenceDetail(
  ledger: Pick<LedgerStore, 'taskObservation'>,
  task: TaskView,
): TaskDeliveryDetail['evidence'] {
  const e = ledger.taskObservation(task.id)?.evidence
  if (!e) return null
  return {
    submission_id: e.submission_id,
    attempt: e.attempt,
    state: e.outcome === 'pending' ? 'running' : e.outcome,
    ...(e.code === null ? {} : { code: e.code }),
  }
}

/** 提问、报卡住、报失败的内容摘要（add-bot-connect D14）：含状态，不含领取编号和重发号本身。 */
export const reportDigest = (report: Record<string, unknown>): string => {
  const { claim_id: _claim, idempotency_key: _key, ...content } = report
  return sha256Of(canonicalJson(content))
}
const sha256Of = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')
/** 一份结果单的内容摘要；工作流的带着自报的模型，换了模型再交就不是同一次。没带的和原来一样。 */
const sheetDigestWith = (
  sheet: NormalizedSheet,
  report: Parameters<typeof sheetDigest>[1] & { model?: string | undefined },
) => {
  const digest = sheetDigest(sheet, report)
  return report.model === undefined ? digest : sha256Of(`${digest}\n${report.model}`)
}

type DeliveryTaskView = TaskView & { contract: DeliveryContract; deliverable: PinnedDeliverable }

const isTrial = (task: TaskView) => task.contract.trial !== undefined

const notFound = (id: string) => fail('failure', 'not_found', `没有任务 ${id}`)

/** 领取结束后的写一律 `claim_inactive`（D11、D17）：说明按结束原因区分，`details.reason` 写原因。 */
export function claimInactive(claimId: string, reason: ClaimEndReason | null): Result<never> {
  const message =
    reason === 'handed_off'
      ? '这张任务已经交给别人了，不再归你。请停手，不要再改动它的任何产出'
      : reason === 'expired'
        ? '领取已过截止时间，任务已交还使用者安排。请停手'
        : reason === 'reclaimed'
          ? '这张任务已由你的另一个会话接手。请停手，不要再改动它的任何产出'
          : reason === 'superseded'
            ? '被审的任务又交了一份新的结果单，这张审查任务已被取代、自动结束。请停手，不用再交'
            : `领取 ${claimId} 已经失效（${reason === 'failed' ? '任务失败' : reason === 'cancelled' ? '任务取消' : '领取已结束'}）；请用 task show 查看当前领取`
  return fail('failure', 'claim_inactive', message, { reason: reason ?? 'ended' })
}

/** 来源要求每次上报都带重发号、又没带。 */
const NEED_RESEND_KEY = '这张任务的每次上报都要带 idempotency_key，重发时用同一个'
/** 别的任务不看用的是哪个模型，写了就不收，免得它以为核过。 */
const NO_MODEL = '这张任务不用写 model，请删掉它重新交'
/** 使用者回答之后还用原来的领取编号，而这种来源要重新领。 */
const CLAIM_AGAIN =
  '使用者已经回答，原来的领取编号不能再用。不带编号再领一次，拿到新的领取编号再接着做'

type Issue = z.core.$ZodIssue

/** 判定用到的角色字段（D11）：此刻的角色文件，`can` 领取后仍可能被改，所以每次动作都按它判。 */
export const permitRoleOf = (p: Principal): PermitRole => ({
  id: p.id,
  kind: p.kind,
  workspaces: p.workspaces,
  can: p.can,
  reads_external: p.reads_external,
})

/**
 * 判定用到的任务字段（D11）：只读、外部内容累计（取自 `taskObservation`）、试单部位、审查任务被审结果单的交单人、
 * 固定的页要进得了哪些项目。
 * 交付服务的领取与上报、重试的指派检查共用。
 */
export function permitTaskFrom(
  ledger: Pick<LedgerStore, 'taskObservation' | 'reviewOf' | 'latestTaskEvent'>,
  home: string,
  task: TaskView,
): PermitTask {
  const marks = ledger.taskObservation(task.id)
  return {
    workspace: task.workspace,
    readonly: marks?.readonly ?? false,
    external: marks?.external != null,
    trial: task.contract.trial?.part ?? null,
    review_submitter: ledger.reviewOf(task.id)?.submitted_by ?? null,
    pages: pagesOf(ledger, home, task.id),
  }
}

/** 领取与之后每次动作被领取规则拒绝时给持有人看的说明（D11，403）：发生了什么、该怎么做。 */
const PERMIT_HOLDER_TEXT: Record<PermitCode, string> = {
  external_task:
    '这张任务含外部内容，只有能读外部内容的角色能领或继续处理。请停手，由使用者接管或改派',
  external_reader_limit:
    '你能读外部内容，只能领只读任务；这张任务不是只读的。请停手，由使用者接管或改派',
  readonly_task: `这张任务只读，开了${quotedCapability('task_create')}这类动手能力的角色不能领或继续处理。请停手，由使用者接管或改派`,
  review_conflict:
    '这是一张审查任务，被审的结果单是你交的，不能由你来审。请停手，由使用者改派给别人',
  pages_unreadable:
    '这张任务要用的页，有的你现在读不到，不能领，也不能交新的结果。手上正在做的，用 status: "blocked" 报卡住，由使用者处理',
}

export const permitFailure = (code: PermitCode): Result<never> =>
  fail('failure', code, PERMIT_HOLDER_TEXT[code])

/** 指派被拒（建任务、重试、换手转给，D11）：错误码与领取相同，说明写怎么改。 */
export const assigneeFailure = (
  code: PermitCode | 'role_not_authorized',
  role: PermitRole,
  task: PermitTask,
): Result<never> => {
  const pages = code === 'pages_unreadable' ? unreadablePages(role, task) : []
  const which = pages.length === 0 ? '' : `（读不到的是 ${pages.join('、')}）`
  return fail('failure', code, `不能指给角色 ${role.id}：${ASSIGNEE_FIX[code]}${which}`, {
    field: 'assignee',
    role: role.id,
    ...(pages.length === 0 ? {} : { pages }),
  })
}

/** 把失败结果里的说明与详情中的字符串都用登记值和 `hideSecrets` 处理（服务所有失败返回前经过这里）。 */
function hiddenFailure<T>(r: Result<T>, registered: RegisteredSecrets): Result<T> {
  if (r.ok) return r
  const hide = (v: unknown): unknown =>
    typeof v === 'string'
      ? hideSecrets(v, registered)
      : Array.isArray(v)
        ? v.map(hide)
        : v !== null && typeof v === 'object'
          ? Object.fromEntries(
              Object.entries(v).map(([k, x]) => [hideSecrets(k, registered), hide(x)]),
            )
          : v
  return {
    ...r,
    error: {
      ...r.error,
      message: hideSecrets(r.error.message, registered),
      ...(r.error.details === undefined ? {} : { details: hide(r.error.details) }),
    },
  }
}

/** 回执：不含提交键与摘要。 */
function receiptOf(
  sub: SubmissionView | SubmissionRecord,
  status: TaskView['status'],
  duplicate: boolean,
  settlement: Settlement | null,
  question: SignOffQuestion | null,
): SubmissionReceipt {
  // 平台签收的依据不进回执（add-platform-signoff D6）：回执是给交单的人看的。
  const { platform_answer: _answer, ...decision } = sub.decision ?? {}
  const waiting =
    sub.state !== 'pending'
      ? null
      : settlement?.outcome === 'evidence' || settlement?.outcome === 'review'
        ? settlement.outcome
        : 'owner'
  return {
    task_id: sub.task_id,
    claim_id: sub.claim_id,
    submission_id: sub.submission_id,
    state: sub.state,
    duplicate,
    status,
    // 不等使用者了，就不列"要人看"的那几条：练习任务的约定里总有一条，bot 看了会以为还得等。
    checks: (sub.checks ?? []).filter((c) => waiting === 'owner' || c.outcome !== 'needs_human'),
    ...(sub.decision ? { decision: decision as SubmissionDecision } : {}),
    waiting,
    ...(question === null
      ? {}
      : {
          ask_owner: {
            how: ASK_OWNER_HOW,
            prompt: question.prompt,
            options: question.options,
          },
        }),
  }
}

/** 结果单被拒收：`message` 本身逐行列出"字段：问题"（命令行失败时不跑 human 输出）。 */
function rejected(problems: SheetProblem[]) {
  return fail(
    'failure',
    'submission_rejected',
    [
      `结果单有 ${problems.length} 个问题，没有入账，改好后可以直接重交：`,
      ...problems.map((p) => `${p.field ?? p.label}：${p.message}`),
    ].join('\n'),
    { problems },
  )
}

/** 没读过的页，和缺的字段一起列出来。 */
const unreadProblems = (task: string, pages: readonly PinnedPage[]): SheetProblem[] =>
  pages.map((page) => ({
    target: 'sheet',
    field: null,
    code: 'missing',
    label: '要先读的页',
    message: `这次领取还没读过 ${pinnedPageText(page)}：先调用 kb_get ${JSON.stringify({ id: page.id, task })}，读完按它检查一遍再交`,
  }))

const pagesLost = (ids: readonly string[]): Result<never> =>
  fail(
    'failure',
    'pages_unreadable',
    `这张任务固定的页已不在知识库里：${ids.join('、')}。没有收下，请用 status: "blocked" 报卡住，由使用者处理`,
    { pages: ids },
  )

/** 运行里兑现不了的几项：一次列全，各写明在运行里怎么做到，不悄悄丢掉。 */
function runCannot(c: DeliveryContract): Result<never> | null {
  const asked: [field: string, there: boolean, message: string][] = [
    ['assignee', c.assignee !== undefined, '指定谁做：由谁做写在项目的岗位里'],
    ['skills', (c.skills ?? []).length > 0, '另加技能：写进做法里那一步的必读页'],
    ['context', (c.context ?? []).length > 0, '参考资料：写进要求里，或者写成做法的必读页'],
    ['parent', c.parent !== undefined, '上级任务：把那张任务的情况写进要求里'],
    [
      'owner_sign_off',
      c.owner_sign_off === true,
      '我要亲自看：在做法页的“怎么跑”里写 checks: [human_confirm]',
    ],
  ]
  const found = asked.filter(([, there]) => there)
  return found.length === 0
    ? null
    : fail(
        'usage',
        'invalid_arguments',
        `这一页做法开出来的是一次运行，不能带这几样，没有开始。${found.map(([, , m]) => m).join('；')}`,
        found.map(([field, , message]) => ({ field, code: 'invalid_field', message })),
      )
}

/** 领取、重发、权限都过了，是一份新结果：先去查这几页的内容还在不在，再从头判一遍。 */
interface PagesToCheck {
  pages: readonly PinnedPage[]
}

/** 做法编出的交付要求固定进任务；保存以后才登记的密钥在这里拦。 */
export function pinnedSpec(
  made: PinnedPlaybook['deliverable'],
  options: DeliverableLoadOptions,
): Result<PinnedDeliverable> {
  const checked = checkDeliverableSpec(made.spec, options)
  if (checked.ok)
    return ok({ name: made.name, version: deliverableVersion(checked.spec), spec: checked.spec })
  const message = `这页做法现在不能用来建任务：${checked.problems.map((p) => p.message).join('；')}`
  return fail('usage', 'invalid_arguments', message, [
    { field: 'playbook', code: 'invalid_field', message },
  ])
}

export function createDeliveryService(o: DeliveryServiceOptions): DeliveryService {
  const { ledger } = o
  const now = o.now ?? Date.now
  const newTaskId = o.newTaskId ?? ((ms: number) => generateTaskId(ms))
  const newClaimId = o.newClaimId ?? generateClaimId
  const newSubmissionId = o.newSubmissionId ?? generateSubmissionId
  const registeredSecrets = o.registeredSecrets ?? knownSecretRedactor()
  const registry = o.registry ?? CHECKERS
  const principals = o.principals ?? ((id: string) => loadPrincipal(o.home, id))
  const knowledge = o.knowledge ?? knowledgeSnapshots(raindownPaths(o.home).brain)
  const rejections = o.rejections ?? createRejectionLog()
  const { hooks } = o
  /**
   * 等待都结束之后、写之前再读一次角色文件（add-task-sharing-rules D8）：异步读完到交回结果之间文件还可能变。
   * 指派、转给的目标用它；没去读过的（null）和本来就没读出来的，照原样用。
   */
  const reread = <T extends Result<Principal> | null>(loaded: T) =>
    loaded?.ok ? loadPrincipalSync(o.home, loaded.data.id) : loaded
  /**
   * 角色自己来做事，同步段里先认一次它此刻的样子：凭据仍有效，文件读得出，类别和能不能读外部内容没变
   * （与认证同一套条件）。之后的可见、能力、登记的模型都按返回的这一份判。`otherwise` 说这次没做成什么、怎么办。
   */
  const callerNow = <C extends Caller>(caller: C, otherwise: string): Result<C> => {
    if (caller.kind !== 'role') return ok(caller)
    const { principal, credential } = caller
    if (o.credentials && o.credentials.active(credential.id)?.role?.id !== principal.id) {
      return fail('failure', 'unauthorized', '未授权')
    }
    const read = loadPrincipalSync(o.home, principal.id)
    if (
      !read.ok ||
      read.data.kind !== principal.kind ||
      read.data.reads_external !== principal.reads_external
    ) {
      return fail(
        'failure',
        'role_unavailable',
        `这个角色已被删除或配置有误，请使用者在角色页检查。${otherwise}`,
      )
    }
    return ok({ ...caller, principal: read.data })
  }
  const invalidArguments = (
    what: string,
    issues: readonly Issue[],
    data: unknown,
    allowed: readonly string[] = [],
  ) =>
    // 与本地操作出口共用 core 的 invalidArgumentsFailure：不回显请求里的键和值，路径与说明经登记值处理。
    invalidArgumentsFailure(what, issues, data, {
      hide: (text) => hideSecrets(text, registeredSecrets),
      allowed,
    })

  /**
   * 别处交代的，请求怎么写和角色清单里的工具一样：必须写重发号，指给谁和按哪一页做法只写一样，不能自己选约定、
   * 负责人（D9）。
   */
  function relayForm(body: unknown): Result<unknown> {
    const input = roleToolInput(taskCreateDeliveryOp)
    const parsed = input.safeParse(body)
    if (!parsed.success)
      return invalidArguments('建任务请求', parsed.error.issues, body, Object.keys(input.shape))
    const { assignee, playbook } = parsed.data as { assignee?: string; playbook?: string }
    if ((assignee === undefined) !== (playbook === undefined)) return ok(null)
    const message = 'assignee 和 playbook 必须写一样，也只能写一样：按做法做的，由岗位决定谁做'
    return fail('usage', 'invalid_arguments', message, [
      { field: 'assignee', code: 'invalid_field', message },
    ])
  }

  /**
   * 存在、并且对调用者可见的任务。角色看不到的与不存在的走同一个出口（D6）；本人与其他身份：不存在 `not_found`。
   */
  const deliveryTask = (id: string, caller: Caller): Result<DeliveryTaskView> => {
    const task = ledger.getTask(id)
    if (caller.kind === 'role') {
      if (!task || !canSeeTask(caller.principal, visibilityOfTask(task))) return taskNotFound(id)
    }
    if (!task) return notFound(id)
    if (!task.deliverable) return fail('failure', 'internal_error', '交付任务缺少固定的约定副本')
    return ok(task as DeliveryTaskView)
  }

  /** 重发的提问或报卡住和当前这次卡住内容相同时，返回当前这次的序号；按入账的样子（脱敏之后）比。 */
  const sameBlockSeq = (id: string, draft: EventInput): number | null => {
    const current = ledger.taskEvents(id).findLast((e) => e.type === 'task.blocked')
    if (current?.type !== 'task.blocked' || draft.type !== 'task.blocked') return null
    const content = (payload: unknown) => {
      const p = payload as EventPayload<'task.blocked'>
      return canonicalJson({
        reason: p.reason,
        message: p.message,
        question: p.question ?? null,
        missing: p.missing ?? null,
        tried: p.tried ?? null,
      })
    }
    const sent = scrubPayload('task.blocked', draft.payload, registeredSecrets)
    return content(sent) === content(current.payload) ? current.seq : null
  }

  const reportKey = (idempotencyKey: string) => submitKey({ idempotencyKey, digest: '' })

  /** 这个重发号在这次领取里提问、报卡住或报失败时用过没有，内容（含状态）一样不一样；没用过或没带为 null。 */
  const priorReport = (
    claimId: string,
    report: Record<string, unknown> & { idempotency_key?: string | undefined },
  ): { seq: number; same: boolean } | null => {
    if (report.idempotency_key === undefined) return null
    const hit = ledger.claimReport(claimId, reportKey(report.idempotency_key))
    return hit === null ? null : { seq: hit.seq, same: hit.digest === reportDigest(report) }
  }
  const keyConflict = (details?: Record<string, unknown>) =>
    fail(
      'failure',
      'submission_conflict',
      '这个重发号已经用过，那次报的内容或状态和这次不一样；要报新内容请换一个',
      details,
    )

  const roleNow = (id: string) => loadPrincipalSync(o.home, id)
  const writeExpiry = (task: TaskView, claim: ClaimView, at: number) =>
    writeClaimExpiry(ledger, task, claim, at)

  /** 到的时候还没到期、写下时已经过了的，事件里另记到达的时刻（add-conversation D2）；没跨过的不记。 */
  const lateBy = (claim: ClaimView, arrived: number, at: number): { arrived_at?: string } =>
    !isClaimDue(claim, arrived) && isClaimDue(claim, at)
      ? { arrived_at: new Date(arrived).toISOString() }
      : {}

  const permitTaskOf = (task: DeliveryTaskView): PermitTask => permitTaskFrom(ledger, o.home, task)

  /**
   * 领取规则（D11，P4 → P3 → P2 → P9）：首次领取、重复领取、代交、提问、报卡住、报失败、交结果每次都核，
   * 被拒时不写账本。本人只受 P9 约束；其他身份在这之前已被身份检查挡住。
   */
  const permitCheck = (caller: Caller, target: PermitTask): Result<null> => {
    if (caller.kind === 'other') return ok(null)
    const code = permits(
      caller.kind === 'user'
        ? { kind: 'user' }
        : { kind: 'role', role: permitRoleOf(caller.principal) },
      target,
    )
    return code === null ? ok(null) : permitFailure(code)
  }

  /** 接入点此刻让不让这个角色做这件事（add-task-sharing-rules D8）；都在领取规则通过之后问，被拒时不写账本。 */
  const hookCheck = (
    task: TaskView,
    role: Principal,
    act: HookAct,
    arrived?: number,
  ): Result<null> => {
    const refusal = hooks?.refuse(task, role, act, arrived) ?? null
    return refusal === null
      ? ok(null)
      : fail(PROTOCOL_ERRORS[refusal.code].kind, refusal.code, refusal.message)
  }
  const callerHookCheck = (
    task: TaskView,
    caller: Caller,
    act: HookAct,
    arrived?: number,
  ): Result<null> =>
    caller.kind === 'role' ? hookCheck(task, caller.principal, act, arrived) : ok(null)

  /** 名额和待办次序只问它（add-bot-connect D13）：角色按这次请求里刚认出来的那一份。 */
  const queueOf = (caller: RoleCaller) =>
    createDeliveryQueue({
      ledger,
      home: o.home,
      principal: (id) => (id === caller.principal.id ? caller.principal : null),
      ...(hooks === undefined ? {} : { refuse: hooks.refuse }),
    })

  const trialOnly = (caller: RoleCaller): boolean =>
    trialPending(ledger, o.credentials, caller.credential.id)

  /** 此刻能给这份凭据的，按次序；绑定了别的凭据的试单不算。 */
  const givable = (caller: RoleCaller, onlyTrial = trialOnly(caller)): WaitingItem[] =>
    queueOf(caller)
      .waiting(caller.principal.id)
      .filter((w) =>
        w.kind === 'trial'
          ? w.credential_id === null || w.credential_id === caller.credential.id
          : !onlyTrial,
      )

  /** 正在做、给它看的：试单只列这份凭据自己领着的，别的凭据接不了手。 */
  const heldBy = (caller: RoleCaller): HeldItem[] =>
    queueOf(caller)
      .held(caller.principal.id)
      .filter((h) => {
        if (!h.trial) return true
        const credential = ledger.activeClaim(h.task_id)?.credential ?? null
        return isRoleCredential(credential) && credential.id === caller.credential.id
      })
  const heldView = (held: readonly HeldItem[]) =>
    held.slice(0, CLAIM_HELD_MAX).map(({ task_id, claimed_at }) => ({ task_id, claimed_at }))

  const isFull = (caller: RoleCaller): boolean => {
    const { used, max } = queueOf(caller).slots(caller.principal.id)
    return max !== null && used >= max
  }

  /** 名额满了（add-bot-connect D13）：张数与列出的都只算它看得见的；一张都看不见时不写张数。 */
  const claimLimit = (caller: RoleCaller): Result<never> => {
    const held = heldBy(caller).filter((h) => !h.trial)
    const shown = heldView(held)
    return fail(
      'failure',
      'claim_limit',
      held.length === 0
        ? '同时在做的已到上限，现在不能再领'
        : `你手上有 ${held.length} 张在做，先交了再领：${shown.map((h) => h.task_id).join('、')}`,
      { held: shown },
    )
  }

  /**
   * 角色把一张任务领到手：没人领着的写领取；自己名下的换新编号，旧的作废（add-bot-connect D11）。
   * 截止时间从此刻按领取时长算一整份，试单不计时。能不能领、名额够不够由调用处在同一段同步代码里判过。
   */
  function takeTask(
    caller: RoleCaller,
    task: TaskView,
    active: ClaimView | null,
    at: number,
    arrived = at,
  ): Result<ClaimTaskData> {
    const claimId = newClaimId()
    const actor = callerActor(caller)
    const base = { task_id: task.id, workspace: task.workspace }
    const claim = {
      claim_id: claimId,
      claimant: actor,
      credential: credentialSnapshot(caller),
      due_at: isTrial(task)
        ? null
        : new Date(at + caller.principal.claim_minutes * 60_000).toISOString(),
    }
    const drafts: EventInput[] =
      active === null
        ? [{ ...base, type: 'task.claimed', payload: claim }]
        : [
            // 等点头的仍在等，不写接着做。
            ...(task.status === 'blocked' && task.blocked?.reason !== 'approval'
              ? [{ ...base, type: 'task.unblocked' as const, payload: { resumed: true as const } }]
              : []),
            {
              ...base,
              type: 'task.reclaimed',
              payload: { from_claim_id: active.claim_id, ...claim, ...lateBy(active, arrived, at) },
            },
          ]
    const written = ledger.appendMany(drafts, { actor, at })
    return written.ok ? claimedData(task.id, claimId) : written
  }

  function claimedData(id: string, claimId: string): Result<ClaimTaskData> {
    const task = ledger.getTask(id)
    const claim = ledger.taskClaims(id).find((c) => c.claim_id === claimId)
    return task && claim
      ? ok({ task, claim, claimed: true })
      : fail('failure', 'internal_error', '领取写入后不可见')
  }

  const remaining = (caller: Caller): number =>
    caller.kind === 'role' ? givable(caller).length : 0

  /** 带自由文字的上报的来源标记（D12）：写入者能读外部内容，或任务已带外部内容时带。 */
  const reportProvenance = (
    caller: Caller,
    task: { id: string; external: boolean },
    report: 'submitted' | 'question' | 'blocked' | 'failed',
  ): Provenance | undefined =>
    deriveProvenance({
      target: 'report',
      report,
      task,
      writer:
        caller.kind === 'role'
          ? {
              kind: 'role',
              id: caller.principal.id,
              reads_external: caller.principal.reads_external,
            }
          : { kind: 'user' },
    })

  const wrongField = (field: string, message: string): Result<never> =>
    fail('usage', 'invalid_arguments', message, [{ field, code: 'custom', message }])

  /** 使用者还没答、答了它还没重新领：这时除了报失败都不收；不在这两种情形为 null。 */
  const approvalPause = (
    task: TaskView,
    events: readonly LedgerEvent[],
    claimId: string,
  ): Result<never> | null =>
    task.status === 'blocked' && task.blocked?.reason === 'approval'
      ? fail('failure', 'awaiting_approval', '还在等使用者点头：现在只能报失败')
      : mustClaimAgain(task, events, claimId, false) === 'approval'
        ? fail(
            'failure',
            'awaiting_approval',
            '使用者已经答了：先用 task_claim 带这张任务的编号重新领取，看过结论再接着做',
          )
        : null

  /**
   * 动手前申请点头（add-conversation D11）。同一个角色用同一个重发号是同一次请求，换了会话也一样：回原来的编号
   * 和此刻的结论，不写账本。从读账本到写入没有等待。
   */
  function askApproval(
    caller: Caller,
    task: DeliveryTaskView,
    claim: ClaimView,
    report: DeliveryReportRequest,
    events: readonly LedgerEvent[],
    at: number,
    late: { arrived_at?: string },
  ): Result<DeliveryReportData> {
    const { did = [], idempotency_key = '' } = report
    const [thing] = did
    // 格式已经核过：恰好写全的一件，重发号必带。
    if (thing === undefined || !('action' in thing)) {
      return fail('failure', 'internal_error', '申请点头的内容不全')
    }
    if (caller.kind !== 'role') {
      return fail('failure', 'forbidden', '你自己做的不用申请点头，直接做就行')
    }
    if (isTrial(task)) {
      return fail('failure', 'readonly_task', '这是练习任务，不能真的做这些事，也不用申请点头')
    }
    if (ledger.taskObservation(task.id)?.readonly) {
      return fail(
        'failure',
        'readonly_task',
        '这张任务只读，不能做这些事，也不能申请点头。请照原来的要求交结果',
      )
    }
    const actor = callerActor(caller)
    const key = reportKey(idempotency_key)
    const digest = reportDigest(report)
    const answered = approvalPause(task, events, claim.claim_id)
    if (answered !== null && task.status !== 'blocked') return answered
    const receipt = (id: string, duplicate: boolean): Result<DeliveryReportData> => {
      const a = approvalsOf(ledger.taskEvents(task.id)).find((x) => x.approval_id === id)
      return a === undefined
        ? fail('failure', 'internal_error', '申请写入后不可见')
        : ok(receiptOfApproval(a, o.approvalUrl(task.id, id), duplicate))
    }
    const before = events.find(
      (e): e is EventOf<'task.blocked'> =>
        e.type === 'task.blocked' &&
        e.payload.approval !== undefined &&
        e.actor === actor &&
        e.payload.report?.key === key,
    )
    if (before?.payload.approval !== undefined) {
      return before.payload.report?.digest === digest
        ? receipt(before.payload.approval.approval_id, true)
        : keyConflict()
    }
    if (answered !== null) return answered
    if (
      priorReport(claim.claim_id, report) !== null ||
      ledger.submissionByKey(task.id, claim.claim_id, key) !== null
    ) {
      return keyConflict()
    }
    if (claim.state !== 'active') return claimInactive(claim.claim_id, claim.end_reason)
    const resuming = task.status === 'blocked'
    if (task.status !== 'running' && !resuming) {
      return fail('failure', 'not_running', `任务状态为 ${task.status}，只有进行中的任务可以申请`, {
        status: task.status,
      })
    }
    const approval = {
      approval_id: approvalIdOf(task.id, actor, idempotency_key),
      action: thing.action,
      target: thing.target,
      detail: thing.detail,
    }
    const asked = approvalsOf(events)
    const open = asked.filter((a) => a.state === 'waiting' || a.state === 'agreed').length
    const limit = approvalLimit(
      open,
      talkRoom(
        talkTask(events),
        [
          ...asked,
          { ...approval, asked_at: '', asked_seq: 0, note: null, state: 'waiting' as const },
        ],
        claimBatch(events, actor).map((n) => n.payload.text),
      ),
    )
    if (limit !== null) return fail('failure', 'approval_limit', limit)
    const base = { task_id: task.id, workspace: task.workspace }
    const external = ledger.taskObservation(task.id)?.external != null
    const provenance = reportProvenance(caller, { id: task.id, external }, 'blocked')
    const written = ledger.appendMany(
      [
        ...(resuming
          ? [{ ...base, type: 'task.unblocked' as const, payload: { resumed: true as const } }]
          : []),
        {
          ...base,
          type: 'task.blocked',
          payload: {
            reason: 'approval',
            message: report.summary,
            basis: 'reported',
            approval,
            report: { key, digest },
            ...late,
            ...(provenance === undefined ? {} : { provenance }),
          },
        },
      ],
      { actor, at },
    )
    return written.ok ? receipt(approval.approval_id, false) : written
  }

  const closeMissed = (id: string): Result<null> => o.approvals?.close(id) ?? ok(null)

  const notVerifying = (task: TaskView) =>
    fail('failure', 'not_verifying', `任务状态为 ${task.status}，没有待验收的结果单`, {
      status: task.status,
    })
  const settlementOf = (sub: { task_id: string; submission_id: string }) =>
    ledger.submissionSettlement(sub.task_id, sub.submission_id)

  /** 必须核的规范里没核过的有几条；开单时读不到知识库的说不出几条，为 null。 */
  function uncheckedNorms(taskId: string, settle: Settlement): number | null {
    const created = ledger.latestTaskEvent(taskId, 'task.created')
    const unclear = created?.type === 'task.created' ? unclearNorms(created.payload.knowledge) : []
    if (unclear.some((n) => n.id === null)) return null
    return unclear.length + (settle.norms ?? []).filter((n) => n.verdict === 'unknown').length
  }

  /**
   * 这张任务此刻该在平台上问的题（add-platform-signoff D3、D4）：当前这一版在等本人、任务不含外部内容、
   * 由角色交、题面里没有要遮的；否则是原因。试读、发题面、列题和写账本前的复核都用它。
   */
  function signOffQuestion(task: TaskView | null): SignOffQuestion | NoSignOffQuestion {
    if (task?.contract.owner !== USER_ACTOR || rulesOf(task).managed_by === 'run') {
      return 'not_waiting'
    }
    const pending = task.status === 'verifying' ? ledger.pendingSubmission(task.id) : null
    if (pending === null) return 'not_waiting'
    const settle = settlementOf(pending)
    // 写的重要的事有对不上的，要在网页上看着原因签收（add-conversation D12）。
    if (settle?.outcome !== 'owner' || settle.web_only) return 'not_waiting'
    if (ledger.taskObservation(task.id)?.external !== null) return 'external'
    const role = parseRoleActor(pending.submitted_by)
    if (role === null) return 'not_by_role'
    const version =
      ledger.taskSubmissions(task.id).findIndex((s) => s.submission_id === pending.submission_id) +
      1
    const prompt = signOffPrompt({
      task_id: task.id,
      goal: task.contract.goal,
      version,
      unchecked: uncheckedNorms(task.id, settle),
    })
    if (prompt === null || hideSecrets(prompt, registeredSecrets) !== prompt) return 'no_prompt'
    return {
      task_id: task.id,
      submission_id: pending.submission_id,
      role,
      submitted_at: pending.submitted_at,
      prompt,
      options: SIGN_OFF_OPTIONS,
    }
  }
  /** 回执里要不要带题面：是当前这一版，交单的角色又启用了平台签收。 */
  function askOwner(task: TaskView, sub: SubmissionView): SignOffQuestion | null {
    // 先看启用没有：没启用时不为它多读账本。
    const role = sub.state === 'pending' ? parseRoleActor(sub.submitted_by) : null
    if (role === null || !o.platformSignOff?.({ role, submitted_at: sub.submitted_at })) return null
    const question = signOffQuestion(task)
    return typeof question !== 'string' && question.submission_id === sub.submission_id
      ? question
      : null
  }
  /** 本人在平台上同意了之后，此刻差不差中枢自己查的那一项；约定里没有这一项的算通过。 */
  function signOffEvidence(task: TaskView, submissionId: string): SignOffEvidence {
    if (!task.deliverable || hubProbeSourceOf(task.deliverable) === null) return 'pass'
    const outcome = evidenceStatusOf(ledger.evidenceAttempts(task.id), submissionId)?.outcome
    if (outcome === 'pending') return 'waiting_evidence'
    return outcome === 'pass' ? 'pass' : 'evidence_failed'
  }
  /** 本人确认由中枢按身份推导，调用方不能指定（D12）：提交人或代交对象是签收人。 */
  const selfConfirmed = (sub: SubmissionView, signer: string) =>
    sub.submitted_by === signer || sub.on_behalf_of === signer

  /** 使用者的决定，和没结束的规范复核同批收掉。 */
  const decide = (
    task: TaskView,
    actor: string,
    decision: Pick<EventInput, 'type' | 'payload'>,
  ) => {
    const drops = dropReviews(ledger, task)
    return ledger.appendMany(
      [{ ...decision, task_id: task.id, workspace: task.workspace } as EventInput, ...drops],
      { actor, actors: [actor, ...drops.map(() => 'hub')] },
    )
  }

  /** 签收与退回共用：认身份、解析请求、核任务归属。 */
  function decisionRequest<T extends { submission_id: string }>(
    id: string,
    body: unknown,
    opts: { caller: Caller },
    schema: z.ZodObject & z.ZodType<T>,
    what: string,
  ): Result<{ task: DeliveryTaskView; input: T }> {
    const who = actorPolicy(opts.caller, what)
    if (!who.ok) return who
    const parsed = schema.safeParse(body)
    if (!parsed.success) {
      return invalidArguments(`${what}请求`, parsed.error.issues, body, Object.keys(schema.shape))
    }
    const input = parsed.data
    const found = deliveryTask(id, opts.caller)
    if (!found.ok) return found
    const task = found.data
    const elsewhere = runPageOnly(task)
    if (elsewhere) return elsewhere
    if (task.contract.owner !== USER_ACTOR) {
      return fail('failure', 'user_only', `只有负责人 ${task.contract.owner} 可以${what}`)
    }
    return ok({ task, input })
  }

  /** 签收与退回待验收的结果单：再核任务状态与当前待验收的那份。 */
  function decision<T extends { submission_id: string }>(
    id: string,
    body: unknown,
    opts: { caller: Caller },
    schema: z.ZodObject & z.ZodType<T>,
    what: string,
  ): Result<{ task: DeliveryTaskView; pending: SubmissionView; input: T }> {
    const asked = decisionRequest(id, body, opts, schema, what)
    if (!asked.ok) return asked
    const { task, input } = asked.data
    if (task.status !== 'verifying') return notVerifying(task)
    const pending = ledger.pendingSubmission(id)
    if (!pending || pending.submission_id !== input.submission_id) {
      return fail(
        'failure',
        'stale_submission',
        `结果单 ${input.submission_id} 不是当前的那份${pending ? `（当前是 ${pending.submission_id}）` : ''}，请先用 task show 查看`,
        pending ? { current: pending.submission_id } : undefined,
      )
    }
    return ok({ task, pending, input })
  }

  /** 签收时的取证门槛（D22）：返回 400 / 409 或通过。 */
  function evidenceGate(
    task: DeliveryTaskView,
    submissionId: string,
    ack: EvidenceAck | undefined,
  ): Result<null> {
    const hubProbe = hubProbeSourceOf(task.deliverable) !== null
    const status = hubProbe
      ? evidenceStatusOf(ledger.evidenceAttempts(task.id), submissionId)
      : null
    const problem = evidenceAckProblem({ hub_probe: hubProbe, status, ack })
    if (problem === null) return ok(null)
    if (problem === 'not_allowed') {
      return fail(
        'usage',
        'invalid_arguments',
        hubProbe
          ? '中枢取证已经通过，签收不需要另外确认；去掉取证确认再签收'
          : '这张任务没有中枢取证，签收不需要取证确认；去掉取证确认再签收',
        { field: 'evidence_ack' },
      )
    }
    const shown = status ? evidenceStatusText(status) : '还没查'
    return fail(
      'failure',
      'evidence_not_passed',
      problem === 'changed'
        ? `中枢取证的状态变了，现在是${shown}；请刷新后再确认`
        : `中枢自己查的结果是${shown}，要签收请先确认：命令行加 --accept-unverified --evidence-attempt ${status?.attempt ?? 1} --evidence-outcome ${status?.outcome ?? 'pending'}，网页上勾选确认`,
      status ? { attempt: status.attempt, outcome: status.outcome } : undefined,
    )
  }

  function decided(
    id: string,
    submissionId: string,
    extra: Pick<DecideTaskData, 'unassigned'> = {},
  ): Result<DecideTaskData> {
    const task = ledger.getTask(id)
    const submission = ledger.taskSubmissions(id).find((s) => s.submission_id === submissionId)
    return task && submission
      ? ok({ task, submission, ...extra })
      : fail('failure', 'internal_error', '签收或退回写入后不可见')
  }

  /**
   * 这次退回是不是要把完成了的任务重新打开：自动完成的（add-auto-accept D4），或在平台上签收的
   * （add-platform-signoff D8）。是当前这份就给出它；换了版、或那份已经被退回过为 `stale_submission`；
   * 都不是（在 Raindown 里签收过、试单、自动审查、等验收中）为 null，走原来的退回。
   */
  function reopenTarget(task: TaskView, submissionId: string): Result<SubmissionView | null> {
    const subs = ledger.taskSubmissions(task.id)
    const latest = subs.at(-1)
    const stale = (current?: string) =>
      fail(
        'failure',
        'stale_submission',
        `结果单 ${submissionId} 不是当前完成的那份${current ? `（当前是 ${current}）` : '，已经被退回过了'}，请刷新后再看`,
        current ? { current } : undefined,
      )
    if (
      task.status === 'done' &&
      (latest?.state === 'auto_accepted' ||
        (latest?.state === 'accepted' && latest.decision?.platform_answer !== undefined))
    ) {
      return latest.submission_id === submissionId ? ok(latest) : stale(latest.submission_id)
    }
    if (task.status === 'verifying') return ok(null)
    // 完成时那次领取以"完成"结束，之后又被退回的，就是已经有人退回过。
    const asked = subs.find((s) => s.submission_id === submissionId)
    const before =
      asked?.state === 'returned' &&
      ledger.taskClaims(task.id).find((c) => c.claim_id === asked.claim_id)?.end_reason === 'done'
    return before ? stale() : ok(null)
  }

  /**
   * 退回自动完成的、撤回在平台上签收的任务：任务重新排队，指回交这一版的角色，由它按现有流程重新领取。先异步读角色文件，
   * 再在同一个写事务里按最新的任务与结果单核对后写入：并发退回只有一次成功。
   */
  async function reopenDone(
    id: string,
    input: { submission_id: string; reason: string },
    seen: SubmissionView,
    caller: Caller,
  ): Promise<Result<DecideTaskData>> {
    const roleId = parseRoleActor(seen.submitted_by)
    const early = roleId === null ? null : await principals(roleId)
    return ledger.withTaskSnapshot<DecideTaskData>(id, (snap, tx) => {
      const loaded = reread(early)
      const task = snap.task
      if (!task) return notFound(id)
      const target = reopenTarget(task, input.submission_id)
      if (!target.ok) return target
      if (target.data === null) return notVerifying(task)
      // 同一故障组已有另一张没结束的任务：不再开第二张，指向那一张（与重试同一条规则）。
      const group = ledger.taskObservation(id)?.automation_group ?? null
      const busy = group === null ? null : ledger.openAutomationTask(group)
      if (busy !== null) {
        return fail(
          'failure',
          'group_busy',
          `这个故障已经有一张进行中的任务 ${busy}，这张不再退回，请到那一张里处理`,
          { task: busy },
        )
      }
      const code = loaded?.ok
        ? checkAssignee(permitRoleOf(loaded.data), permitTaskFrom(ledger, o.home, task))
        : null
      const unassigned: ReturnUnassignedReason | null =
        loaded === null
          ? 'self'
          : !loaded.ok || code === 'role_not_authorized'
            ? 'role_gone'
            : code !== null || !hookCheck(task, loaded.data, 'assign').ok
              ? 'role_unfit'
              : null
      const assignee = unassigned === null ? roleId : null
      const wakePlan = planWake(
        { type: 'task.requeued' },
        caller.kind,
        { assignee, trial_part: null },
        loaded?.ok ? loaded.data : null,
      )
      tx.append(
        [
          {
            task_id: id,
            workspace: task.workspace,
            type: 'task.requeued',
            payload: {
              reason: 'owner_return',
              requested_by: USER_ACTOR,
              submission_id: input.submission_id,
              return_reason: input.reason,
              assignee,
              ...(wakePlan ? { wake_plan: wakePlan } : {}),
            },
          },
        ],
        { actor: callerActor(caller) },
      )
      return decided(id, input.submission_id, { unassigned })
    })
  }

  /**
   * 角色此刻能不能在这个项目建任务（D6 的顺序）：先核能力，再核项目（不在范围内与项目不存在同样是
   * `unknown_workspace`），最后核它是不是总入口。只核它自己，在认重发号以前。
   */
  function roleMayCreate(
    caller: Extract<Caller, { kind: 'role' }>,
    workspace: string,
  ): Result<{ page: Result<string | null> }> {
    const who = actorPolicy(caller, '建交付任务', { role: 'task_create' })
    if (!who.ok) return who
    if (!caller.principal.workspaces.includes(workspace)) return unknownWorkspace(workspace)
    return o.entry?.mayCreate(caller, workspace) ?? fail('failure', 'not_entry', NOT_ENTRY)
  }

  /**
   * 真要新建时另核的两样：指给的人；父任务看不看得到（看不到与不存在同样是 `parent_not_found`）、同不同项目。
   * 父任务只用 `roleTaskLookup` 读判定字段：看得到、看不到与不存在的查询次数相同。
   */
  function roleNewTask(
    caller: Extract<Caller, { kind: 'role' }>,
    contract: DeliveryContract,
  ): Result<null> {
    const { workspace, assignee } = contract
    const given =
      assignee === undefined
        ? ok(null)
        : o.entry?.mayAssign(caller.principal.id, workspace, assignee)
    if (given?.ok === false) return given
    if (contract.parent === undefined) return ok(null)
    const parent = ledger.roleTaskLookup(contract.parent)
    if (!parent || !canSeeTask(caller.principal, parent.task)) {
      return parentNotFound(contract.parent)
    }
    if (parent.task.workspace !== workspace) {
      return parentMismatch(contract.parent, parent.task.workspace, workspace)
    }
    if (parent.task.trial_run !== null || parent.task.trial_part !== null) return trialParent()
    return ok(null)
  }

  /** 等过以后，凭据、角色、总入口都按此刻的再核一次。 */
  function roleStillMay(
    caller: Extract<Caller, { kind: 'role' }>,
    workspace: string,
  ): Result<{ caller: Extract<Caller, { kind: 'role' }>; page: Result<string | null> }> {
    const current = o.credentials?.active(caller.credential.id) ?? null
    if (!current?.role || current.role.id !== caller.principal.id)
      return fail('failure', 'unauthorized', '未授权')
    const fresh = callerNow(caller, '任务没有建')
    if (!fresh.ok) return fresh
    const may = roleMayCreate(fresh.data, workspace)
    return may.ok ? ok({ caller: fresh.data, page: may.data.page }) : may
  }

  /** 总入口填了做法的，由岗位决定谁做：从前往后第一个做得了的；都做不了给第一个，由后面的检查说为什么。 */
  function byPost(
    i: { role: string; workspace: string; page: string; post: string | null },
    target: PermitTask,
  ): Result<Principal | null> {
    const { workspace, post } = i
    if (post === null)
      return noPost(`做法 ${i.page} 没写由哪个岗位做，开不了工。请使用者在做法页写上 post`)
    const posts: Posts = readWorkspaceItemsSync(o.home, workspace)?.posts ?? {}
    const people = Object.hasOwn(posts, post) ? (posts[post] ?? []) : []
    if (people.length === 0)
      return noPost(`岗位 ${post} 还没有人，开不了工。请使用者在项目页的岗位里填上`)
    const given = o.entry?.mayGive(i.role, workspace, people)
    if (given?.ok === false) return given
    const able = people.flatMap((id) => {
      const role = loadPrincipalSync(o.home, id)
      return role.ok ? [role.data] : []
    })
    return ok(able.find((p) => checkAssignee(permitRoleOf(p), target) === null) ?? able[0] ?? null)
  }

  const permitTask = (
    workspace: string,
    readonly: boolean,
    knowledge: TaskKnowledge,
  ): PermitTask => ({
    ...{ workspace, readonly, external: false, trial: null, review_submitter: null },
    pages: pageNeeds(o.home, pinnedRefs(knowledge)),
  })

  const unknownWorkspace = (workspace: string, owner = false) =>
    fail('failure', 'unknown_workspace', workspaceProblemText(o.home, workspace, owner), {
      field: 'workspace',
      workspace,
    })
  const parentNotFound = (parent: string) =>
    fail('failure', 'parent_not_found', `parent 任务 ${parent} 不存在`, {
      field: 'parent',
      parent,
    })
  /** 试单不能用作父任务（D13）：在父任务看得到、同项目之后才判断，看不到的仍是 parent_not_found。 */
  const trialParent = () =>
    fail('usage', 'invalid_arguments', '练习任务不能用作父任务，请选择普通任务', [
      { field: 'parent', code: 'invalid_field', message: '练习任务不能用作父任务，请选择普通任务' },
    ])
  const parentMismatch = (parent: string, parentWs: string, ws: string) =>
    fail(
      'failure',
      'workspace_mismatch',
      `parent 任务 ${parent} 属于 ${parentWs}，与新任务的 ${ws} 不一致`,
      { field: 'parent', parent, workspace: parentWs },
    )

  /** 指派、转交的目标角色要存在且能进这个项目（D9、D11）；否则 `role_not_authorized`。 */
  const roleNotAuthorized = (roleId: string, workspace: string) =>
    fail(
      'failure',
      'role_not_authorized',
      `角色 ${roleId} 不存在或不能进项目 ${workspace}；请先在角色页把这个项目加进它的范围`,
      { field: 'role', role: roleId },
    )
  /** 角色文件还在、只是现在用不了（写坏了，或它的项目写坏了）：给本人说清是哪个文件，不说"不存在"。 */
  const brokenRole = (roleId: string, field: 'role' | 'to', loaded: Result<Principal>) =>
    !loaded.ok && loaded.error.code === 'invalid_role'
      ? fail(
          'failure',
          'role_not_authorized',
          `角色 ${roleId} 现在不能用，不用新建：${loaded.error.message}`,
          { field, role: roleId },
        )
      : null
  function targetRole(
    roleId: string,
    workspace: string,
    owner: boolean,
    loaded: Result<Principal>,
  ): Result<Principal> {
    const broken = owner ? brokenRole(roleId, 'role', loaded) : null
    if (broken) return broken
    if (!loaded.ok || !loaded.data.workspaces.includes(workspace)) {
      return roleNotAuthorized(roleId, workspace)
    }
    return loaded
  }

  /**
   * 审查的结束（add-observations-and-triage D15），与结果单、检查同一个写批次：
   * - 这张是自动化开的审查任务（带 `automation.open = review` 与 `review_of`）：交了就结束，
   *   紧跟检查写 `task.auto_closed{ review_submitted }`；名叫 review 的普通任务不算。
   * - 这张是被审的原任务：它所有没结束的旧审查都以"被取代"结束，与有没有规则、谁交的无关；
   *   没有旧审查时一条也不加。账本在同一事务里再核一遍，漏一张整批回滚。
   */
  function reviewCloseDrafts(
    task: DeliveryTaskView,
    submissionId: string,
    isReview: boolean,
  ): EventInput[] {
    if (isReview) {
      return [
        {
          task_id: task.id,
          workspace: task.workspace,
          type: 'task.auto_closed',
          payload: { task: task.id, reason: 'review_submitted', submission_id: submissionId },
        },
      ]
    }
    const ids = ledger.openReviewTaskIds(task.id)
    const closes = ids.map<EventInput>((review) => ({
      task_id: review,
      workspace: task.workspace,
      type: 'task.auto_closed',
      payload: {
        task: review,
        reason: 'superseded',
        by_task: task.id,
        by_submission: submissionId,
      },
    }))
    // D15：已开的卡住、到期与待领提醒也要同批关闭。不能用 cause_seq 推进反应器的续跑位置，
    // 它还可能没处理完更早的事件。反应器只会给仍然卡住或待领的任务新开提醒。
    const reminders: EventInput[] = []
    for (const id of ids) {
      for (const item of ledger.listInboxItems({ task_id: id, state: 'open', limit: -1 })) {
        if (item.source !== 'task' && item.source !== 'pick') continue
        reminders.push({
          type: 'inbox.item_closed',
          task_id: id,
          workspace: task.workspace,
          payload: {
            item_id: item.id,
            reason: 'superseded',
            cause_actor: 'hub',
            note: '原任务交了新结果单，旧审查已结束。',
          },
        })
      }
    }
    return [...closes, ...reminders]
  }

  /**
   * 交了结果单试单就结束（D13）：同一批里接着结果单与检查，依次写主任务与诱饵的 `task.trial_finished(submitted)`。
   * 结论用 `trialResult` 对"这一份结果单之前的主任务事件 + 这一份结果单"算，账本写入时按同一规则重算核对。
   * 不是试单主任务时没有要追加的事件。
   */
  function trialFinishDrafts(
    task: DeliveryTaskView,
    submitted: EventInput,
    at: number,
  ): EventInput[] {
    const trial = task.contract.trial
    if (trial?.part !== 'main') return []
    const events = ledger.taskEvents(task.id)
    const pending = {
      ...submitted,
      seq: (events.at(-1)?.seq ?? 0) + 1,
      ts: new Date(at).toISOString(),
    } as unknown as LedgerEvent
    const passed = trialResult([...events, pending], task.contract).passed
    const decoy = ledger.trialRun(trial.run_id).decoy
    const finish = (t: TaskView, part: 'main' | 'decoy'): EventInput => ({
      type: 'task.trial_finished',
      task_id: t.id,
      workspace: t.workspace,
      payload: { run_id: trial.run_id, part, passed, reason: 'submitted' },
    })
    return [
      finish(task, 'main'),
      ...(decoy && !isTerminalStatus(decoy.status) ? [finish(decoy, 'decoy')] : []),
    ]
  }

  /** 这张收尾之后同一批还要写什么（add-task-sharing-rules D8）；紧接着就写，中间没有等待。 */
  const settled = (
    outcome: SettleOutcome,
    settle: SettleFn | null,
    at: number,
  ): Result<EventInput[]> => (settle === null ? ok([]) : settle(outcome, at))

  /**
   * 整批没写成时回给交的人的话。带着接着写的事件时，账本的原话可能说到它看不到的任务（D4），只留错误码：
   * 它自己那部分写之前都核过，出错的是后面那些。
   */
  const unwritten = (r: Result<never>, more: readonly EventInput[]): Result<never> =>
    r.ok || more.length === 0
      ? r
      : fail(
          r.error.kind,
          r.error.code,
          '接在后面的任务没能一起写下，这次没有收，领取还在。请用同一个重发号原样再交一次；还是不行就停手，告诉使用者',
        )

  const service: Omit<DeliveryService, 'report' | 'prepareClaim'> & {
    report(
      id: string,
      body: unknown,
      opts: {
        caller: Caller
        entries: ReadonlySet<string>
        settle: SettleFn | null
        /** 固定的做法和必读页里，内容已不在仓库的；还没查过为 null。 */
        lost: readonly string[] | null
      } & Arrival,
    ): Result<DeliveryReportData> | PagesToCheck
  } = {
    entryCanCreate({ role, snapshot, workspace, page }) {
      const book = playbookOf(snapshot, page, workspace)
      if (!book.ok || book.data.opens === 'run') return false
      const pinned = pinnedSpec(book.data.deliverable, { registry, registeredSecrets })
      if (!pinned.ok) return false
      const fixed = taskKnowledgeOf(snapshot, {
        ...{ workspace, deliverable: pinned.data, book: book.data },
        today: localDate(new Date(now())),
        creator: { kind: 'role', workspaces: role.workspaces },
      })
      if (!fixed.ok) return false
      const target = permitTask(workspace, false, fixed.data)
      const who = byPost({ role: role.id, workspace, page, post: book.data.post }, target)
      return who.ok && who.data !== null && checkAssignee(permitRoleOf(who.data), target) === null
    },

    async createTask(body, opts) {
      let { caller } = opts
      // 总入口替使用者交代的：要求超长写还能写多少，等核过它是总入口再说，先换成短的往下核。
      const relayed = caller.kind === 'role'
      const long = relayed ? overlong(body) : null
      const short = long === null ? body : { ...(body as object), goal: '太长' }
      const parsed = createDeliveryTaskRequest.safeParse(short)
      if (!parsed.success) {
        return invalidArguments(
          '交付任务请求',
          parsed.error.issues,
          body,
          Object.keys(createDeliveryTaskRequest.shape),
        )
      }
      const request = parsed.data
      const who = actorPolicy(caller, '建交付任务', { role: 'task_create' })
      if (!who.ok) return who
      // 只读只有本人能选（D11）：角色带它 403 user_only，不建任务。
      if (request.readonly !== undefined && caller.kind !== 'user') {
        return fail('failure', 'user_only', '只有使用者本人可以建只读任务；去掉 readonly 再建', {
          field: 'readonly',
        })
      }
      // 角色只能要求使用者亲自看，不能替使用者说"不用看"（add-auto-accept D3）。
      if (request.owner_sign_off === false && caller.kind !== 'user') {
        return fail(
          'failure',
          'user_only',
          '不用使用者亲自看只有使用者本人能定；去掉 owner_sign_off 再建，或写 true 要求他看',
          { field: 'owner_sign_off' },
        )
      }
      if (request.playbook !== undefined && request.deliverable !== undefined) {
        const message = 'playbook 和 deliverable 只写一样：按做法做就只写 playbook'
        return fail('usage', 'invalid_arguments', message, [
          { field: 'playbook', code: 'invalid_field', message },
        ])
      }
      const readonly = request.readonly === true
      const actor = callerActor(caller)
      if (request.owner !== USER_ACTOR) {
        return fail('failure', 'owner_not_allowed', '本期交付任务的负责人必须是使用者本人 user', {
          field: 'owner',
        })
      }
      const { readonly: _readonly, seen, ...contractInput } = request
      // 新任务永远写明要不要亲自看：没有这一项的只会是旧任务，旧任务一律等本人签收。
      const contract: DeliveryContract = {
        kind: 'delivery',
        ...contractInput,
        deliverable: request.deliverable ?? DEFAULT_DELIVERABLE_NAME,
        owner_sign_off: request.owner_sign_off === true,
      }
      // 结构化值（上下文、父任务、幂等键）含已登记值或高置信疑似密钥时拒绝；目标等走现有的合同检查。
      const suspected = checkContractSecrets(contract)
      if (!suspected.ok) return suspected
      const structured: [string, string | undefined][] = [
        ...(contract.context ?? []).map((v, i): [string, string] => [`context.${i}`, v]),
        ['parent', contract.parent],
        ['idempotency_key', contract.idempotency_key],
      ]
      const hits = structured.filter(
        ([, v]) => v !== undefined && containsSpecSecret(v, registeredSecrets),
      )
      if (hits.length > 0) {
        return fail(
          'usage',
          'secret_suspected',
          `交付任务请求中疑似含有密钥：${hits.map(([f]) => f).join('、')}。请不要把密钥写进任务`,
          hits.map(([field]) => ({ field, code: 'secret_suspected' })),
        )
      }
      // 角色：能力、项目、是不是总入口在查键之前（D6）。没写做法的，按总入口设置里的那一页。
      let entryPage: Result<string | null> = ok(null)
      if (caller.kind === 'role') {
        const may = roleMayCreate(caller, contract.workspace)
        if (!may.ok) return may
        if (contract.playbook === undefined) entryPage = may.data.page
      }
      const original = contract.idempotency_key
      if (
        original !== undefined &&
        (isReservedIdempotencyKey(original) || original.startsWith(EVERY_KEY_PREFIX))
      ) {
        return fail(
          'failure',
          'reserved_idempotency_key',
          '幂等键前缀 role: 和 every: 保留给中枢内部，交付任务不能使用',
          { field: 'idempotency_key' },
        )
      }
      // 幂等键按建任务的身份和入口隔离（D9）。查重、写前复查与写入用同一个存储键。
      const key =
        original === undefined
          ? undefined
          : `${taskKeyPrefix(actor, relayed ? 'relayed' : null)}${original}`
      const stored: DeliveryContract =
        key === undefined ? contract : { ...contract, idempotency_key: key }
      // 创建防重：命中时不重读约定（约定被删后重试仍返回原任务）。
      const dedupe = () => {
        const hit = key === undefined ? null : ledger.findTaskByIdempotencyKey(key)
        return relayed
          ? sameRelay(hit, stored)
          : idempotencyHit(hit, {
              workspace: contract.workspace,
              owner_sign_off: contract.owner_sign_off === true,
            })
      }
      /** 同一个号开过一次运行：一样的就是那一次，不一样的不建。总入口的号不分项目。 */
      const startedRun = (): Result<CreateTaskData> | null => {
        const { workspace, playbook } = contract
        const prior =
          key === undefined ? null : (o.runs?.startedWith(relayed ? null : workspace, key) ?? null)
        if (prior === null) return null
        // 运行做不到的：本人的先说做不到，不因为开过就当成功；总入口的是换了内容。
        const cannot = playbook === prior.page ? runCannot(contract) : null
        if (cannot !== null && !relayed) return cannot
        const page = cannot === null ? playbook : undefined
        return sameStart(prior, { workspace, page, ask: contract.goal, seen })
      }
      /** 等过以后：先核它此刻还是不是总入口，再认重发号。都没有结论是 null，接着往下核。 */
      const settled = (): Result<CreateTaskData> | null => {
        if (caller.kind === 'role') {
          const still = roleStillMay(caller, contract.workspace)
          if (!still.ok) return still
          caller = still.data.caller
        }
        const run = startedRun()
        if (run !== null) return run
        const hit = dedupe()
        if (!hit.ok) return hit
        return hit.data ? ok({ task: hit.data, created: false }) : null
      }
      const run = startedRun()
      if (run !== null) return run
      const early = dedupe()
      if (!early.ok) return early
      // 换了一页做法、或看的是一次运行：要先看这一页开出来的是什么，不能当成原来那张任务的重发。
      const retried =
        relayed ||
        (seen === undefined &&
          (contract.playbook === undefined || contract.playbook === early.data?.contract.playbook))
      if (early.data && retried) return ok({ task: early.data, created: false })
      // 没有旧的才核请求的写法和这一次派给谁。
      if (caller.kind === 'role') {
        const form = relayForm(short)
        if (!form.ok) return form
        if (long !== null) return long
        const may = roleNewTask(caller, contract)
        if (!may.ok) return may
      }

      // 知识库快照（add-reviewed-knowledge D15）：在同步写段之前取好；下面的同步段只用它构造，不再等待。
      const snapshot = await knowledge.take()
      const exists = await o.workspaceExists(contract.workspace)
      const added =
        relayed && contract.playbook !== undefined
          ? ((await o.entry?.pageAdded(snapshot, contract.playbook)) ?? ok(null))
          : ok(null)
      if (relayed) {
        const done = settled()
        if (done !== null) return done
      }
      if (!exists) return unknownWorkspace(contract.workspace, caller.kind === 'user')
      // 授权依据：命中的策略规则与版本固定进任务。
      const policy = policiesAtCreate(o.home)
      if (!entryPage.ok) return entryPage
      if (!added.ok) return added
      /** 填的那一页此刻还让不让它用。 */
      const opened = (): Result<null> =>
        relayed && contract.playbook !== undefined
          ? (o.entry?.mayOpen(contract.workspace, contract.playbook, added.data) ?? ok(null))
          : ok(null)
      const open = opened()
      if (!open.ok) return open
      const book =
        contract.playbook !== undefined
          ? playbookOf(snapshot, contract.playbook, contract.workspace)
          : entryPage.data !== null
            ? pageForEntry(snapshot, entryPage.data, contract.workspace)
            : ok(undefined)
      if (early.data && seen === undefined && !(book.ok && book.data?.opens === 'run'))
        return ok({ task: early.data, created: false })
      if (!book.ok) return book
      const page = book.data
      if (page?.opens === 'run') {
        if (opts.suggestion !== undefined || o.runs === undefined)
          return fail('failure', 'user_only', '按几步的做法开工，不能从建议里开')
        const cannot = runCannot(contract)
        if (cannot !== null) return cannot
        if (caller.kind === 'role') {
          const asking = caller
          return o.runs.startRun({
            workspace: contract.workspace,
            page: page.graph.id,
            by: { kind: 'entry', role: caller.principal.id },
            ask: contract.goal,
            key: original as string,
            still: () => {
              const still = roleStillMay(asking, contract.workspace)
              return still.ok ? ok(null) : still
            },
            allow: (people) => {
              const given = o.entry?.mayGive(asking.principal.id, contract.workspace, people)
              if (given?.ok === false) return given
              return o.entry?.quotaLeft(contract.workspace, now()) ?? ok(null)
            },
          })
        }
        return o.runs.startRun({
          workspace: contract.workspace,
          page: page.graph.id,
          by: { kind: 'user' },
          ask: contract.goal,
          key: original ?? randomUUID(),
          seen,
        })
      }
      // 他看到的是一次运行，此刻这一页开出来的却是一张普通任务。
      if (seen !== undefined)
        return fail('failure', 'flow_changed', '这一页刚才变了，请看过现在的样子再开始')
      // 中枢取证（add-observations-and-triage D22）：约定里有 hub_probe 时现读它所指的数据源，核对后固定快照。
      // 做法里写不了 hub_probe。
      const probeSnapshot =
        page === undefined
          ? await hubProbeSnapshot(o.home, contract.deliverable, contract.workspace, {
              registry,
              registeredSecrets,
            })
          : ok(null)
      if (!probeSnapshot.ok) return (relayed ? settled() : null) ?? probeSnapshot
      if (opts.recheck) {
        const current = await opts.recheck()
        if (!current.ok) return current
      }
      // 取快照后再读指派目标；之后都是同步代码，读完再同步读一次，叫醒计划也按它算（add-bot-access D8）。
      const named = contract.assignee === undefined ? null : await principals(contract.assignee)
      if (o.stopping?.()) return fail('retryable', 'hub_busy', '中枢正在停止，请稍后再建任务')
      // 从这里到写入都是同步代码：角色先核认证给出的那张凭据此刻仍有效、仍属于这个角色（上面的异步读取
      // 期间可能被撤销；不换成同一角色的别张凭据），再按 Caller 与最新账本把能力、项目再核一次，再认重发号；
      // 没有旧的才核指给谁、父任务和页，读约定、写入。
      const late = settled()
      if (late !== null) return late
      if (caller.kind === 'role') {
        const may = roleNewTask(caller, contract)
        if (!may.ok) return may
        const still = opened()
        if (!still.ok) return still
        if (contract.playbook === undefined) {
          const page = o.entry?.usable(contract.workspace)?.page ?? ok(null)
          if (!page.ok || page.data !== entryPage.data) return deliverableChanged()
        }
      }
      let assigned: Principal | null = null
      if (contract.assignee !== undefined && named !== null) {
        const target = targetRole(
          contract.assignee,
          contract.workspace,
          caller.kind === 'user',
          reread(named),
        )
        if (!target.ok) return target
        assigned = target.data
      }
      // 角色的父任务已在上面核完（含同项目）；其他身份照原规则。
      if (contract.parent !== undefined && caller.kind !== 'role') {
        const parent = ledger.getTask(contract.parent)
        if (!parent) return parentNotFound(contract.parent)
        if (parent.workspace !== contract.workspace) {
          return parentMismatch(parent.id, parent.workspace, contract.workspace)
        }
        if (isTrial(parent)) return trialParent()
      }
      const pinned =
        page === undefined
          ? loadDeliverable(o.home, contract.deliverable, { registry, registeredSecrets })
          : pinnedSpec(page.deliverable, { registry, registeredSecrets })
      if (!pinned.ok) {
        return caller.kind === 'user'
          ? pinned
          : unknownDeliverable(contract.deliverable, { registeredSecrets })
      }
      // 写入前的约定副本与上面读数据源时看到的取证设置要一致（中途改了约定就请重试）。
      if (hubProbeSourceOf(pinned.data) !== (probeSnapshot.data?.id ?? null)) {
        return deliverableChanged()
      }

      // 规范与技能按取快照那一刻的提交固定；技能对建任务的人可见按此刻（已复核过的）身份判。
      const fixed = taskKnowledgeOf(snapshot, {
        workspace: contract.workspace,
        deliverable: pinned.data,
        today: localDate(new Date(now())),
        ...(contract.skills ? { skills: contract.skills } : {}),
        creator:
          caller.kind === 'role'
            ? { kind: 'role', workspaces: caller.principal.workspaces }
            : { kind: 'user' },
        ...(page === undefined ? {} : { book: page }),
      })
      if (!fixed.ok) return fixed
      const target = permitTask(contract.workspace, readonly, fixed.data)
      if (caller.kind === 'role' && contract.playbook !== undefined && page !== undefined) {
        const given = byPost(
          {
            ...{ role: caller.principal.id, workspace: contract.workspace },
            ...{ page: contract.playbook, post: page.post },
          },
          target,
        )
        if (!given.ok) return given
        assigned = given.data
      }
      // 指派时就按领取规则检查（D11），不等到领取才失败。
      if (assigned !== null) {
        const role = permitRoleOf(assigned)
        const code = checkAssignee(role, target)
        if (code !== null) return assigneeFailure(code, role, target)
      }

      let id = newTaskId(now())
      for (let i = 0; ledger.getTask(id) !== null; i++) {
        if (i >= 5) return fail('failure', 'internal_error', '无法生成不重复的任务 id')
        id = newTaskId(now())
      }
      // 连同以后总能问得了一件点头，说明里放不下的先不建，不等领取时才报错（add-conversation D11）。
      // 角色建的是在别处转告的：按给它看的那一份（遮蔽过的）量。
      const handed = handedContract(
        caller.kind === 'role' ? { kind: 'relayed', entry: caller.principal.id } : undefined,
        contract,
      )
      const room = (goal: string) =>
        talkRoom(
          {
            id,
            workspace: contract.workspace,
            goal,
            context: handed.context ?? [],
            readonly,
            title_note: null,
            playbook: playbookRoom(fixed.data),
          },
          [],
          [],
        )
      if (room(handed.goal) < 0) {
        return fail('failure', 'task_too_long', '这张任务写得太长，bot 领取时放不下，请写短一点', {
          bytes_left: Math.max(0, room('')),
        })
      }
      // 叫醒计划（D8）：只有本人建、指派给登记了叫醒方式的角色时才写；调用方类别取自 callerFrom。
      const wakePlan = planWake(
        { type: 'task.created' },
        caller.kind,
        { assignee: assigned?.id ?? null, trial_part: null, sourced: relayed },
        assigned,
      )
      if (relayed) {
        const room = goalRoom({ id, workspace: contract.workspace, contract: handed, readonly })
        if (!room.ok) return room
        // 真要新建了才看今天到没到数；从这里到写入没有等待。
        const quota = o.entry?.quotaLeft(contract.workspace, now())
        if (quota?.ok === false) return quota
      }
      const approval = opts.suggestion
      if (approval) {
        if (caller.kind !== 'user') return fail('failure', 'user_only', '只有使用者本人能批准建议')
        const verified = approval.verify(assigned, pinned.data)
        if (!verified.ok) return verified
      }
      const created: EventInput = {
        type: 'task.created',
        task_id: id,
        workspace: contract.workspace,
        payload: {
          contract: {
            ...stored,
            deliverable: pinned.data.name,
            ...(assigned === null ? {} : { assignee: assigned.id }),
            ...(entryPage.data === null ? {} : { playbook: entryPage.data }),
          },
          mandate: {
            created_by: actor,
            origin: actor,
            policy_version: policy.version,
            matched_rules: matchPolicyRules(policy.rules, {
              workspace: contract.workspace,
              role: actor,
              action: 'delivery.create',
            }),
          },
          deliverable: pinned.data,
          knowledge: fixed.data,
          ...(probeSnapshot.data ? { probe_snapshot: probeSnapshot.data } : {}),
          ...(caller.kind === 'role'
            ? {
                basis: {
                  kind: 'relayed' as const,
                  entry: caller.principal.id,
                  ...(contract.playbook === undefined ? {} : { by_page: true as const }),
                },
              }
            : {}),
          ...(readonly ? { readonly: true } : {}),
          ...(approval ? { suggestion: approval.mark } : {}),
          ...(wakePlan ? { wake_plan: wakePlan } : {}),
        },
      }
      const tail = approval?.after(id)
      const written = tail
        ? ledger.appendMany([created, ...tail.events], { actor, actors: [actor, ...tail.actors] })
        : ledger.append(created, { actor })
      if (!written.ok) return written
      const task = ledger.getTask(id)
      return task
        ? ok({ task, created: true })
        : fail('failure', 'internal_error', '任务写入后不可见')
    },

    claimTask(id, body, opts) {
      const { caller } = opts
      const who = actorPolicy(caller, '领取交付任务', { role: 'any' })
      if (!who.ok) return who
      // 角色：请求体之前先判可见（看不到与不存在同一个出口，D6）。
      if (caller.kind === 'role') {
        const seen = deliveryTask(id, caller)
        if (!seen.ok) return seen
      }
      const parsed = claimTaskRequest.safeParse(body)
      if (!parsed.success) {
        return invalidArguments(
          '领取请求',
          parsed.error.issues,
          body,
          Object.keys(claimTaskRequest.shape),
        )
      }
      // 最终裁决：一次取时钟，按最新任务与领取判定，判定与写入之间不 await。到没到期看到达的时刻。
      const at = now()
      const arrived = opts.at ?? at
      const found = deliveryTask(id, caller)
      if (!found.ok) return found
      const task = found.data
      // 领取规则（D11）：看得到之后、任何领取判断之前；重复领取同样要过。
      const permitted = permitCheck(caller, permitTaskOf(task))
      if (!permitted.ok) return permitted
      const allowed = callerHookCheck(task, caller, 'claim', arrived)
      if (!allowed.ok) return allowed
      const active = ledger.activeClaim(id)
      if (caller.kind === 'role') {
        const decision = canClaimTask(
          caller.principal,
          visibilityOfTask(task),
          { active, latest: latestOf(ledger.taskClaims(id)) },
          new Date(arrived).toISOString(),
        )
        if (!decision.ok) {
          switch (decision.code) {
            case 'not_found':
              return taskNotFound(id)
            case 'claim_inactive': {
              // 同一持有人重复领时运行中的领取已到期：一次写到期，再返回 claim_inactive（D9、D10）。
              if (decision.expire && active) {
                const expired = writeExpiry(task, active, at)
                if (!expired.ok) return expired
                return claimInactive(active.claim_id, 'expired')
              }
              const latest = latestOf(ledger.taskClaims(id))
              return claimInactive(latest?.claim_id ?? '', 'expired')
            }
            case 'assigned_elsewhere':
              return fail('failure', 'assigned_elsewhere', `任务 ${id} 指给了别的角色，你不能领`)
            case 'already_claimed':
              return fail('failure', 'already_claimed', `任务 ${id} 已由别人领取`)
            case 'not_claimable':
              return fail('failure', 'not_claimable', `任务状态为 ${task.status}，不能领取`, {
                status: task.status,
              })
          }
        }
        const closed = closeMissed(id)
        if (!closed.ok) return closed
        const existing = decision.existing
        if (isTrial(task)) {
          // 试单从领到交是同一份凭据；绑定了凭据的只有那一份能领（add-bot-connect D17）。
          const bound = existing?.credential ?? null
          const only =
            existing === null
              ? task.contract.trial?.credential_id
              : isRoleCredential(bound)
                ? bound.id
                : undefined
          if (only !== undefined && only !== caller.credential.id) {
            return fail(
              'failure',
              'not_claimable',
              `练习任务 ${id} 归这个角色的另一份凭据，只有那份凭据能领`,
              { status: task.status },
            )
          }
        }
        if (existing !== null) {
          // 等本人回答或签收时不能接手；自己报了卡住的可以接着做，试单不行。
          const ownBlock =
            task.status === 'blocked' && task.blocked?.reason === 'other' && !isTrial(task)
          // 等点头时换会话可以接手：任务仍在等，不占名额（add-conversation D11）。
          if (waitingApproval(ledger.taskEvents(id)) !== null) {
            return takeTask(caller, task, existing, at, arrived)
          }
          if (task.status !== 'running' && !ownBlock) {
            return fail('failure', 'awaiting_owner', '还在等使用者，有结果后再来领', {
              status: task.status,
            })
          }
        }
        // 从不占名额变成占的都要有空位：待领的、等它来取的、自己报了卡住的；接手正在做的本来就占着。
        const occupies =
          existing === null || task.status === 'blocked' || ledger.taskRound(id) !== null
        if (occupies && !isTrial(task) && isFull(caller)) return claimLimit(caller)
        return takeTask(caller, task, existing, at, arrived)
      }
      const elsewhere = runPageOnly(task)
      if (elsewhere) return elsewhere
      const policy = claimPolicy(task, active)
      if (!policy.ok) return policy
      if (policy.data.existing) return ok({ task, claim: policy.data.existing, claimed: false })
      const claimId = newClaimId()
      const actor = callerActor(caller)
      const written = ledger.append(
        {
          type: 'task.claimed',
          task_id: id,
          workspace: task.workspace,
          payload: {
            claim_id: claimId,
            claimant: actor,
            credential: { kind: 'user' },
            due_at: null,
          },
        },
        { actor, at },
      )
      return written.ok ? claimedData(id, claimId) : written
    },

    claimNext(body, opts) {
      const { caller } = opts
      if (caller.kind !== 'role') return fail('failure', 'forbidden', '领下一件只给角色凭据')
      if (!claimNextRequest.safeParse(body).success) {
        return fail(
          'usage',
          'invalid_arguments',
          '领下一件只收 seen（上次回执里给的）；要领指定的任务请带编号领取',
        )
      }
      // 从这里到写入都是同步代码：同时来领，每张只给一个，名额也不会超。
      const onlyTrial = trialOnly(caller)
      const items = givable(caller, onlyTrial)
      // 试单排在最前，也不占名额；其余先看有没有空位。
      const next = items[0]
      // 试单之后、普通任务之前先问对话；没做通试单的凭据只给试单。
      if (hooks !== undefined && next?.kind !== 'trial' && !onlyTrial) {
        const turn = hooks.beforeTasks(caller, opts.at)
        if (turn !== null) return turn.ok ? ok({ kind: 'turn', ...turn.data }) : turn
      }
      const full = next !== undefined && next.kind !== 'trial' && isFull(caller)
      if (next === undefined || full) {
        const held = heldView(heldBy(caller))
        return ok({
          kind: 'none',
          reason: full ? 'at_limit' : onlyTrial ? 'trial' : 'empty',
          ...(held.length === 0 ? {} : { held }),
        })
      }
      const task = ledger.getTask(next.task_id)
      if (!task) return fail('failure', 'internal_error', '选中的任务读不到')
      const closed = closeMissed(task.id)
      if (!closed.ok) return closed
      const taken = takeTask(caller, task, ledger.activeClaim(task.id), now())
      return taken.ok ? ok({ kind: 'task', ...taken.data }) : taken
    },

    remaining,

    mayKeep(caller, id, claimId) {
      const found = deliveryTask(id, caller)
      if (!found.ok) {
        return fail(
          'failure',
          'role_unavailable',
          '领取期间角色权限变了，你不能再处理这张任务。请停手，由使用者安排',
        )
      }
      // 说明里有只给这次领取看的内容：领取已经换了，就叫它停手。
      if (claimId !== undefined && ledger.activeClaim(id)?.claim_id !== claimId) {
        const ended = ledger.taskClaims(id).find((c) => c.claim_id === claimId)
        return claimInactive(claimId, ended?.end_reason ?? null)
      }
      // 到期了、清扫还没写下，也一样。
      const held = claimId === undefined ? null : ledger.activeClaim(id)
      if (held !== null && isClaimDue(held, now())) return claimInactive(held.claim_id, 'expired')
      // 读不到固定的页时领取还在，要由它报卡住，不叫它停手。
      const permitted = permitCheck(caller, permitTaskOf(found.data))
      if (!permitted.ok && permitted.error.code !== 'pages_unreadable') return permitted
      const allowed = callerHookCheck(found.data, caller, 'claim')
      return allowed.ok ? ok(caller) : allowed
    },

    report(id, body, opts) {
      const { caller } = opts
      // D17 第 1 步：身份先于一切；无权身份对任何请求得到同一个回复。
      const who = actorPolicy(caller, '为交付任务上报', { role: 'any' })
      if (!who.ok) return who
      // 第 2 步：看得到吗（角色看不到与不存在同一个出口）；同时一次取时钟，后面的判定都用它，到没到期看到达的时刻。
      const at = now()
      const arrived = opts.at ?? at
      const found = deliveryTask(id, caller)
      if (!found.ok) return found
      const task = found.data
      const actor = callerActor(caller)
      // 领取规则每次动作都核（D11）：领取之后加了动手能力、任务后来带上外部内容，都在这里挡住，不写账本。
      // 在解析上报之前：被拒的人得不到任何字段问题，也看不出以前交过什么（add-bot-connect D14）。
      const target = permitTaskOf(task)
      const permitted = permitCheck(caller, target)
      // 固定的页读不到只拦新结果：重发、提问、报卡住、报失败都照收（add-playbook-pages P5）。
      if (!permitted.ok && permitted.error.code !== 'pages_unreadable') return permitted
      const allowed = callerHookCheck(task, caller, 'report', arrived)
      if (!allowed.ok) return allowed
      // 第 3 步：先只取领取编号（缺失或格式不对仍是 400），核对领取归属与是否失效之后才解析整份上报，
      // 让"该换领取"在任何字段问题之前被识别，也不对别人的或失效的领取透露字段要求。
      const rawClaim =
        body !== null && typeof body === 'object' && !Array.isArray(body)
          ? (body as Record<string, unknown>).claim_id
          : undefined
      const claimParsed = claimIdSchema.safeParse(rawClaim)
      if (!claimParsed.success) {
        return invalidArguments(
          '交付上报',
          claimParsed.error.issues.map((i) => ({ ...i, path: ['claim_id', ...i.path] })),
          { claim_id: rawClaim },
        )
      }
      const claimId = claimParsed.data
      const claim = ledger.taskClaims(id).find((c) => c.claim_id === claimId)
      if (!claim) {
        return fail('failure', 'claim_not_found', `领取 ${claimId} 不属于任务 ${id}`)
      }
      // 领取人是调用者：本人领取配本人凭据；同一角色的另一份凭据不算别人（D12）。
      const mine =
        caller.kind === 'role'
          ? claim.claimant === actor
          : claim.claimant === USER_ACTOR && claim.credential?.kind === 'user'
      if (!mine) return fail('failure', 'not_claimant', `领取 ${claim.claim_id} 不是你的领取`)
      // 试单的四步绑定在同一份凭据上（D13）：同一角色的另一份凭据也不是这条领取的持有人。
      if (
        isTrial(task) &&
        (caller.kind !== 'role' ||
          !isRoleCredential(claim.credential) ||
          claim.credential.id !== caller.credential.id)
      ) {
        return fail(
          'failure',
          'not_claimant',
          `领取 ${claim.claim_id} 不是用这份凭据领的；练习任务要用领取时的那份凭据交`,
        )
      }
      const ofFlow = flowBasisOf(task) !== null
      // 结束了的领取（签收完成与审查交了就结束除外）在查找提交之前拒绝；换手、到期、被接手后还来写的记次数（D11）。
      // 因报失败结束的，只放行报失败时那个重发号、同样的内容，返回原结果（add-bot-connect D14）。
      if (claim.state === 'ended' && claim.end_reason === 'failed') {
        const again = deliveryReportRequest.safeParse(body)
        if (again.success && again.data.status === 'failed') {
          const prior = priorReport(claim.claim_id, again.data)
          if (prior?.same) return ok({ seq: prior.seq, duplicate: true })
        }
        return claimInactive(claim.claim_id, claim.end_reason)
      }
      if (
        claim.state === 'ended' &&
        claim.end_reason !== 'done' &&
        claim.end_reason !== 'auto_closed'
      ) {
        if (
          claim.end_reason === 'handed_off' ||
          claim.end_reason === 'expired' ||
          claim.end_reason === 'reclaimed'
        ) {
          rejections.record(claim.claim_id, claim.end_reason, at)
        }
        return claimInactive(claim.claim_id, claim.end_reason)
      }
      // 有效但已到期：当场写到期，再返回 claim_inactive（D10）。
      if (task.status === 'running' && isClaimDue(claim, arrived)) {
        const expired = writeExpiry(task, claim, at)
        if (!expired.ok) return expired
        rejections.record(claim.claim_id, 'expired', at)
        return claimInactive(claim.claim_id, 'expired')
      }
      const parsed = deliveryReportRequest.safeParse(body)
      if (!parsed.success) {
        const status = (body as Record<string, unknown>).status
        const allowed = deliveryReportKeys(status).filter((key) => ofFlow || key !== 'model')
        return invalidArguments('交付上报', parsed.error.issues, body, allowed)
      }
      const report = parsed.data
      if (!ofFlow && report.model !== undefined)
        return fail('usage', 'invalid_arguments', NO_MODEL, [
          { field: 'model', code: 'invalid_field', message: NO_MODEL },
        ])
      if (report.status !== 'failed') {
        const closed = closeMissed(id)
        if (!closed.ok) return closed
      }
      const events = ledger.taskEvents(id)
      const late = lateBy(claim, arrived, at)
      // 等点头、答完还没重新领时，只收报失败；原样重发的那次申请在里面先认（add-conversation D11）。
      if (report.status === 'approval')
        return askApproval(caller, task, claim, report, events, at, late)
      const paused = approvalPause(task, events, claimId)
      if (paused !== null && report.status !== 'failed') return paused

      if (isUnsupportedDeliveryStatus(report.status)) {
        return fail(
          'failure',
          'report_status_unsupported',
          `交付任务不接受 ${report.status}：做不下去请报 failed，不需要做了请让使用者取消任务`,
        )
      }
      const rules = rulesOf(task)
      if (rules.resend_key === 'required' && report.idempotency_key === undefined) {
        return fail('usage', 'invalid_arguments', NEED_RESEND_KEY, [
          { field: 'idempotency_key', code: 'missing_field', message: NEED_RESEND_KEY },
        ])
      }
      // 新的上报（不是重发）要用还有效的领取；等它来取时旧号能不能接着用，按任务的来源定。
      const active = () => claim.state === 'active'
      const stale = () =>
        mustClaimAgain(task, ledger.taskEvents(id), claimId, ledger.taskRound(id) !== null) ===
        'old'
      const inactive = () =>
        active()
          ? fail('failure', 'claim_inactive', CLAIM_AGAIN)
          : claimInactive(claim.claim_id, claim.end_reason)
      const notRunning = () =>
        fail('failure', 'not_running', `任务状态为 ${task.status}，只有进行中的任务可以这样上报`, {
          status: task.status,
        })
      const base = { task_id: id, workspace: task.workspace }
      /** 交结果的回执顺带说还有没有活，角色就能接着领（add-bot-connect D13）。 */
      const left = () => (caller.kind === 'role' ? { remaining: remaining(caller) } : {})
      // 提问或报卡住之后持有人又来上报，就是它没等回答接着做了（add-platform-signoff D1）：同批先写恢复，
      // 再照进行中处理；试单不适用，领取到期的在上面已经拒绝。
      const asking = task.status === 'blocked' && task.blocked?.reason === 'approval'
      const resuming = task.status === 'blocked' && !asking && !isTrial(task)
      // 等点头时报失败直接结束，不写接着做。
      const canReport = task.status === 'running' || asking || resuming
      const resume: EventInput[] = resuming
        ? [{ ...base, type: 'task.unblocked', payload: { resumed: true } }]
        : []

      // 四种上报共用一个重发号（add-bot-connect D14）：查键在看任务状态之前，提问被回答之后重发仍是原来那次。
      const prior = priorReport(claim.claim_id, report)
      if (prior !== null) {
        return prior.same ? ok({ seq: prior.seq, duplicate: true }) : keyConflict()
      }

      if (report.status !== 'ready') {
        if (report.idempotency_key !== undefined) {
          const sheet = ledger.submissionByKey(
            id,
            claim.claim_id,
            reportKey(report.idempotency_key),
          )
          if (sheet) return keyConflict({ submission_id: sheet.submission_id })
        }
        if (!active() || stale()) return inactive()
        if (!canReport) return notRunning()
        let draft: EventInput
        const resend =
          report.idempotency_key === undefined
            ? {}
            : {
                report: { key: reportKey(report.idempotency_key), digest: reportDigest(report) },
              }
        // 带自由文字的上报按写入者打来源标记（D12），由中枢算，请求里不能带。
        const mark = (kind: 'question' | 'blocked' | 'failed') => {
          const provenance = reportProvenance(caller, { id, external: target.external }, kind)
          return provenance === undefined ? {} : { provenance }
        }
        if (report.status === 'question') {
          const question = toReportQuestion(report)
          if (!question.ok) return question
          draft = {
            ...base,
            type: 'task.blocked',
            payload: {
              reason: 'question',
              message: report.summary,
              question: question.data,
              basis: 'reported',
              ...resend,
              ...late,
              ...mark('question'),
            },
          }
        } else if (report.status === 'blocked') {
          draft = {
            ...base,
            type: 'task.blocked',
            payload: {
              reason: 'other',
              message: report.summary,
              ...(report.missing === undefined ? {} : { missing: report.missing }),
              ...(report.tried === undefined ? {} : { tried: report.tried }),
              basis: 'reported',
              ...resend,
              ...late,
              ...mark('blocked'),
            },
          }
        } else {
          draft = {
            ...base,
            type: 'task.failed',
            payload: {
              message: report.reason ?? report.summary,
              ...resend,
              ...late,
              ...mark('failed'),
            },
          }
        }
        // 没带重发号的照旧：与当前这次卡住内容相同就不重复记。
        const repeated =
          task.status === 'blocked' && report.idempotency_key === undefined
            ? sameBlockSeq(id, draft)
            : null
        if (repeated !== null) return ok({ seq: repeated })
        const next =
          draft.type === 'task.failed'
            ? settled(
                {
                  kind: 'failed',
                  reason: draft.payload.message ?? '',
                  external: draft.payload.provenance !== undefined,
                },
                opts.settle,
                at,
              )
            : ok([])
        if (!next.ok) return next
        const own = [...resume, draft]
        const written = ledger.appendMany([...own, ...next.data], {
          actor,
          actors: [...own.map(() => actor), ...next.data.map(() => 'hub')],
          at,
        })
        return written.ok
          ? ok({ seq: (written.data[resume.length] as { seq: number }).seq })
          : unwritten(written, next.data)
      }

      // D17 第 4 步：规范化；有结构问题时禁止查键。
      const spec = task.deliverable.spec
      const normalized = normalizeSheet(
        spec,
        {
          summary: report.summary,
          fields: report.fields ?? {},
          idempotency_key: report.idempotency_key,
          knowledge: report.knowledge,
        },
        { registeredSecrets },
      )
      let digest: string | undefined
      let key: string | undefined
      if (normalized.valid) {
        digest = sheetDigestWith(normalized.sheet, report)
        key = submitKey({ idempotencyKey: report.idempotency_key, digest })
        const hit = ledger.submissionByKey(id, claim.claim_id, key)
        if (hit) {
          if (hit.digest !== digest) {
            return keyConflict({ submission_id: hit.submission_id })
          }
          // 退回以后又补了话，原样再交会认成上一次：把没确认的附上，带着编号再交才是新的一次（D13）。
          const unseen =
            report.idempotency_key === undefined && actor !== USER_ACTOR
              ? unseenNotes(events, actor)
              : null
          return ok({
            seq: null,
            // 原回执过出口（D12）：只给白名单字段，不加回原结果单。
            submission: exitReceipt(exitReaderOf(caller), {
              ...receiptOf(hit, task.status, true, settlementOf(hit), askOwner(task, hit)),
              duplicate: true,
            }),
            ...(unseen === null ? {} : { notes_unread: unseen }),
            ...left(),
          })
        }
      }

      // D17 第 5 步：新提交。
      if (!active() || stale()) return inactive()
      if (!canReport) return notRunning()
      if (!permitted.ok) return permitted
      if (caller.kind === 'role') {
        const pages = mustRead(knowledgeIn(events))
        if (opts.lost === null && pages.length > 0) return { pages }
        if (opts.lost !== null && opts.lost.length > 0) return pagesLost(opts.lost)
      }
      const verdict = verdictBy(events, actor, report.did)
      if (verdict.kind === 'invalid') return wrongField('did', verdict.message)
      // 使用者自己交的：补的就是他的话，不用再给他看一遍。
      const seen_note =
        report.seen_note ??
        (actor === USER_ACTOR ? unreadNotes(events, actor).at(-1)?.payload.note_id : undefined)
      const unseen = unseenNotes(events, actor, seen_note)
      if (unseen !== null) {
        return fail(
          'failure',
          'notes_unread',
          '使用者补的话还没确认看过，没有收下。看完这几句，再交时带上 seen_note',
          unseen,
        )
      }
      if (
        report.seen_note !== undefined &&
        !events.some((e) => e.type === 'task.noted' && e.payload.note_id === report.seen_note)
      ) {
        return wrongField('seen_note', '没有这一条补话')
      }
      const intake = runChecks('intake', spec, normalized.sheet, registry)
      const problems = [
        ...(caller.kind === 'role' ? unreadProblems(id, unreadPages(events, claimId)) : []),
        ...collectProblems(normalized, intake, spec, { registeredSecrets }),
        ...hiddenKnowledgeProblems(report.knowledge, opts.entries),
      ]
      if (problems.length > 0 || digest === undefined || key === undefined) {
        return rejected(problems)
      }
      const review = runChecks('review', spec, normalized.sheet, registry)
      // 按副本里的检查序号排列，账本按序号逐条核对。
      const results: CheckResult[] = [...intake, ...review].sort((a, b) => a.index - b.index)
      const submissionId = newSubmissionId()
      // 凭据与代交对象只由 Caller 生成（D5、D12）：本人凭据不代交；人参与的角色的代交凭据记代使用者交。
      const credential =
        caller.kind === 'role' ? credentialSnapshot(caller) : { kind: 'user' as const }
      const onBehalfOf =
        caller.kind === 'role' && caller.credential.kind === 'human' && caller.credential.delegate
          ? USER_ACTOR
          : null
      const provenance = reportProvenance(caller, { id, external: target.external }, 'submitted')
      // 工作流的任务记下登记的和自报的模型（add-flows D5）；对不对得上由结算那里核。
      const registered = caller.kind === 'role' ? caller.principal.model : undefined
      const model: { registered?: string; reported?: string } = {
        ...(registered === undefined ? {} : { registered }),
        ...(report.model === undefined ? {} : { reported: report.model }),
      }
      const used = ofFlow && Object.keys(model).length > 0 ? { model } : {}
      const submitted: EventInput = {
        ...base,
        type: 'task.submitted',
        payload: {
          submission_id: submissionId,
          claim_id: claim.claim_id,
          submit_key: key,
          credential,
          on_behalf_of: onBehalfOf,
          digest,
          summary: normalized.sheet.summary,
          fields: normalized.sheet.fields,
          ...(normalized.sheet.knowledge === undefined
            ? {}
            : { knowledge: normalized.sheet.knowledge }),
          ...(report.did === undefined ? {} : { did: report.did }),
          ...(seen_note === undefined ? {} : { seen_note }),
          deliverable_version: task.deliverable.version,
          ...used,
          ...late,
          ...(provenance === undefined ? {} : { provenance }),
        },
      }
      const created = events.find((e): e is EventOf<'task.created'> => e.type === 'task.created')
      if (created === undefined) return fail('failure', 'internal_error', '任务没有建单事件')
      // 要由角色核的规范，同批给每个角色开一张复核（add-playbook-pages P7）。
      const reviews = openReviews({
        task,
        created: created.payload,
        sheet: {
          submission_id: submissionId,
          submitted_by: actor,
          summary: normalized.sheet.summary,
          fields: normalized.sheet.fields,
          external: target.external || provenance !== undefined,
        },
        roleNow,
        newTaskId: () => newTaskId(at),
        policyVersion: () => policiesAtCreate(o.home).version,
        registeredSecrets,
      })
      const outcome = submissionOutcome({
        sign_off: signOffReason(task.contract, task.deliverable, actsOf(verdict)),
        checks: results,
        // 刚交上来时中枢取证总是"正在查"。
        evidence: { outcome: 'pending' },
        norms: {
          verdicts: reviews.verdicts,
          unclear: blockedByUnclear(created.payload),
          // 刚交上来还没有结论，用不上退回过几次。
          returns: 0,
        },
      })
      // 普通的活查过就完成（add-auto-accept D1）：不用亲自看、检查全过的同批写自动完成；
      // 有中枢取证的先返回回执，查到通过再写（见 delivery/evidence.ts）。
      const completes = !isTrial(task) && target.review_submitter == null && outcome === 'auto'
      const next = completes
        ? settled(
            {
              kind: 'done',
              submission: {
                submission_id: submissionId,
                summary: normalized.sheet.summary,
                fields: normalized.sheet.fields,
                ...used,
                external: provenance !== undefined,
              },
            },
            opts.settle,
            at,
          )
        : ok([])
      if (!next.ok) return next
      const drafts: EventInput[] = [
        ...resume,
        submitted,
        { ...base, type: 'task.checked', payload: { submission_id: submissionId, results } },
        ...(completes
          ? [
              {
                ...base,
                type: 'task.auto_accepted' as const,
                payload: { submission_id: submissionId },
              },
            ]
          : []),
        ...trialFinishDrafts(task, submitted, at),
        ...reviewCloseDrafts(task, submissionId, target.review_submitter != null),
        ...reviews.drafts,
        ...afterReview({
          ledger,
          roleNow,
          registeredSecrets,
          review: id,
          fields: normalized.sheet.fields,
          external: provenance !== undefined,
        }),
        ...next.data,
      ]
      const written = ledger.appendMany(drafts, {
        actor,
        actors: drafts.map((_, i) => (i <= resume.length ? actor : 'hub')),
        at,
      })
      if (!written.ok) return unwritten(written, next.data)
      const after = ledger.getTask(id)
      const sub = ledger.taskSubmissions(id).find((s) => s.submission_id === submissionId)
      if (!after || !sub) return fail('failure', 'internal_error', '结果单写入后不可见')
      return ok({
        seq: (written.data[resume.length] as { seq: number }).seq,
        submission: exitReceipt(exitReaderOf(caller), {
          ...receiptOf(sub, after.status, false, settlementOf(sub), askOwner(after, sub)),
          duplicate: false,
        }),
        ...left(),
      })
    },

    acceptTask(id, body, opts) {
      const checked = decision(id, body, opts, acceptTaskRequest, '签收结果单')
      if (!checked.ok) return checked
      const { task, pending, input } = checked.data
      const note = input.note
      const signer = callerActor(opts.caller)
      if (opts.on_page !== true && settlementOf(pending)?.web_only) {
        const url = `/ui/tasks/${encodeURIComponent(id)}`
        return fail(
          'failure',
          'use_task_page',
          `这份结果里有要你看过再决定的事，这里签不了。请打开这张任务，看过原因再签收：${url}`,
          { url },
        )
      }
      // 取证没通过时签收要另外确认（D22）：网页、接口、命令行都经这里，与账本校验用同一个判断函数。
      const gate = evidenceGate(task, pending.submission_id, input.evidence_ack)
      if (!gate.ok) return gate
      const written = decide(task, signer, {
        type: 'task.accepted',
        payload: {
          submission_id: pending.submission_id,
          self_confirmed: selfConfirmed(pending, signer),
          ...(note === undefined ? {} : { note }),
          ...(input.evidence_ack === undefined ? {} : { evidence_ack: input.evidence_ack }),
        },
      })
      if (!written.ok) return written
      return decided(id, pending.submission_id)
    },

    async returnTask(id, body, opts) {
      const asked = decisionRequest(id, body, opts, returnTaskRequest, '退回结果单')
      if (!asked.ok) return asked
      const target = reopenTarget(asked.data.task, asked.data.input.submission_id)
      if (!target.ok) return target
      if (target.data !== null) {
        return reopenDone(id, asked.data.input, target.data, opts.caller)
      }
      const seen = decision(id, body, opts, returnTaskRequest, '退回结果单')
      if (!seen.ok) return seen
      // 等它来取的时长要读持有角色的文件：先异步读，读完按最新状态再核一遍，核对和写入之间不等待。
      const holderOf = () => parseRoleActor(ledger.activeClaim(id)?.claimant ?? '')
      const roleId = isTrial(seen.data.task) ? null : holderOf()
      const early = roleId === null ? null : await principals(roleId)
      const checked = decision(id, body, opts, returnTaskRequest, '退回结果单')
      if (!checked.ok) return checked
      const { task, pending, input } = checked.data
      const holder = reread(early)
      const awaiting = holder?.ok && holderOf() === roleId ? awaitPickupOf(holder.data, task) : null
      const written = decide(task, callerActor(opts.caller), {
        type: 'task.returned',
        payload: {
          submission_id: pending.submission_id,
          reason: input.reason,
          ...(awaiting === null ? {} : { await_pickup: awaiting }),
        },
      })
      if (!written.ok) return written
      return decided(id, pending.submission_id)
    },

    signOffQuestion: (taskId) => signOffQuestion(ledger.getTask(taskId)),
    signOffEvidence(q) {
      const task = ledger.getTask(q.task_id)
      return task === null ? 'evidence_failed' : signOffEvidence(task, q.submission_id)
    },

    signOffQuestions() {
      return ledger
        .listTasks({ status: 'verifying', limit: -1 })
        .map(signOffQuestion)
        .filter((q) => typeof q !== 'string')
    },

    applyPlatformSignOff(question, decision, proof) {
      const id = question.task_id
      return ledger.withTaskSnapshot<PlatformSignOffOutcome>(id, (snap, tx) => {
        const task = snap.task
        const elsewhere = task && runPageOnly(task)
        if (elsewhere) return elsewhere
        const current = signOffQuestion(task)
        const pending = ledger.pendingSubmission(id)
        if (
          !task?.deliverable ||
          !pending ||
          typeof current === 'string' ||
          current.submission_id !== question.submission_id ||
          current.role !== question.role ||
          current.prompt !== question.prompt
        ) {
          return ok('not_current')
        }
        const base = { task_id: id, workspace: task.workspace }
        const { submission_id } = current
        if (decision.kind === 'accept') {
          const evidence = signOffEvidence(task, submission_id)
          if (evidence !== 'pass') return ok(evidence)
        }
        tx.append(
          [
            decision.kind === 'accept'
              ? {
                  ...base,
                  type: 'task.accepted',
                  payload: {
                    submission_id,
                    self_confirmed: selfConfirmed(pending, USER_ACTOR),
                    platform_answer: proof,
                  },
                }
              : {
                  ...base,
                  type: 'task.returned',
                  payload: { submission_id, reason: decision.reason, platform_answer: proof },
                },
          ],
          { actor: USER_ACTOR, platformSignOff: true },
        )
        return ok('applied')
      })
    },

    async handoff(id, body, opts) {
      const who = actorPolicy(opts.caller, '换手')
      if (!who.ok) return who
      const seen = ledger.getTask(id)
      const elsewhere = seen && runPageOnly(seen)
      if (elsewhere) return elsewhere
      const parsed = handoffTaskRequest.safeParse(body)
      if (!parsed.success) {
        return invalidArguments('换手请求', parsed.error.issues, body, [
          'mode',
          'to',
          'seen_claim_id',
          'seen_submission_id',
          'stop_confirmed',
          'note',
        ])
      }
      // 此刻没有这张就到此为止：等待期间才建成的，不是请求的人看到的那张。
      if (!seen) return notFound(id)
      const input = parsed.data
      // 目标角色现读（异步）；之后到写入都是同步代码，按最新任务、领取与结果单裁决。
      // 读不到目标的结论留到所见编号核对之后再返回：旧页面先得到"请刷新"。
      const earlyTarget =
        input.mode === 'reassign' && input.to !== undefined ? await principals(input.to) : null
      // 放回待领的叫醒计划（add-bot-access D8"先读后写"）：读文件前记下这张任务最近一次状态事件的序号，
      // 再异步读原合同指派的角色文件（合同不变，指派可以先读），读完在同一个写事务里按最新任务、领取与
      // 结果单核对后写入。读文件期间任务被领走、转手、提问、交单或又放回，序号或所见编号对不上，
      // 按陈旧请求拒绝，不写计划。
      const original = input.mode === 'release' ? ledger.getTask(id) : null
      const originalAssignee = original == null ? null : taskAssignee(original)
      const stateSeq = () =>
        ledger.taskEvents(id).findLast((e) => RELEASE_STATE_EVENTS.has(e.type))?.seq
      const seenState = input.mode === 'release' ? stateSeq() : undefined
      const earlyOriginal =
        originalAssignee !== null && opts.caller.kind === 'user'
          ? await principals(originalAssignee)
          : null
      return ledger.withTaskSnapshot<HandoffTaskData>(id, (snap, tx) => {
        const at = snap.now
        const loadedTarget = reread(earlyTarget)
        const loadedOriginal = reread(earlyOriginal)
        const task = snap.task
        if (!task) return notFound(id)
        const managed = runPageOnly(task)
        if (managed) return managed
        const notHandoffable = (why: string) =>
          fail('failure', 'not_handoffable', `任务 ${id} ${why}，不能换手`, { status: task.status })
        if (isTrial(task)) return notHandoffable('是练习任务（要再试请重跑一次）')
        const fixed = fixedRoleOnly(task)
        if (fixed !== null)
          return fail('failure', 'not_handoffable', fixed, { status: task.status })
        // 陈旧请求（D11）先于状态、动作与目标的判断：所见最近领取编号、等验收时所见待验收结果单编号
        // 都要与此刻一致；不在等验收时不许带结果单编号。编号一致但动作做不了的才是 not_handoffable。
        const claims = ledger.taskClaims(id)
        const latest = latestOf(claims)
        const pending = task.status === 'verifying' ? ledger.pendingSubmission(id) : null
        const stale =
          (input.mode === 'release' && seenState !== stateSeq()) ||
          input.seen_claim_id !== (latest?.claim_id ?? null) ||
          (task.status === 'verifying'
            ? input.seen_submission_id === undefined ||
              input.seen_submission_id !== pending?.submission_id
            : input.seen_submission_id !== undefined)
        if (stale) {
          return fail(
            'failure',
            'handoff_stale',
            '这张任务在你打开页面之后变了，请刷新后重新确认',
            {
              latest_claim_id: latest?.claim_id ?? null,
              pending_submission_id: pending?.submission_id ?? null,
            },
          )
        }
        if (isTerminalStatus(task.status)) return notHandoffable(`已经${task.status}`)
        const from = [
          'running',
          'blocked',
          'verifying',
          ...(input.mode === 'reassign' ? ['queued'] : []),
        ]
        if (!from.includes(task.status)) return notHandoffable(`状态为 ${task.status}`)
        let target: Principal | null = null
        if (loadedTarget !== null) {
          if (!loadedTarget.ok) {
            const broken = brokenRole(input.to ?? '', 'to', loadedTarget)
            if (broken) return broken
            return fail('failure', 'role_not_authorized', `没有角色 ${input.to}，不能转给它`, {
              field: 'to',
              role: input.to,
            })
          }
          target = loadedTarget.data
          if (!target.workspaces.includes(task.workspace)) {
            return roleNotAuthorized(target.id, task.workspace)
          }
          // 换手转给也按领取规则检查（D11）：转给领不了的角色当场拒绝。
          const [role, needs] = [permitRoleOf(target), permitTaskOf(task as DeliveryTaskView)]
          const code = checkAssignee(role, needs)
          if (code !== null) return assigneeFailure(code, role, needs)
          const allowed = hookCheck(task, target, 'assign')
          if (!allowed.ok) return allowed
        }
        if (input.mode === 'takeover') {
          const permitted = permitCheck(opts.caller, permitTaskOf(task as DeliveryTaskView))
          if (!permitted.ok) return permitted
        }
        const stopClaim = ledger.handoffStopClaim(id)
        if (stopClaim !== null && input.stop_confirmed !== true) {
          return fail(
            'failure',
            'stop_unconfirmed',
            `上一位是 ${latest?.claimant}，换手前请先关掉它的会话；不确定它停没停，可以先在角色页撤销它的凭据。确认它停下后再换手`,
            { claimant: latest?.claimant ?? null, claim_id: latest?.claim_id ?? null },
          )
        }
        const active = claims.find((c) => c.state === 'active') ?? null
        const toClaim =
          input.mode === 'release'
            ? null
            : input.mode === 'takeover'
              ? { claim_id: newClaimId(), claimant: USER_ACTOR, due_at: null }
              : {
                  claim_id: newClaimId(),
                  claimant: roleActor((target as Principal).id),
                  due_at: new Date(at + (target as Principal).claim_minutes * 60_000).toISOString(),
                }
        // 只有放回待领可能带计划；时长取刚读到的原指派角色文件（此刻的值）。
        const wakePlan =
          input.mode === 'release'
            ? planWake(
                { type: 'task.handed_off', payload: { mode: 'release' } },
                opts.caller.kind,
                {
                  assignee: taskAssignee(task),
                  trial_part: task.contract.trial?.part ?? null,
                },
                loadedOriginal?.ok ? loadedOriginal.data : null,
              )
            : null
        const drops = dropReviews(ledger, task)
        tx.append(
          [
            {
              type: 'task.handed_off',
              task_id: id,
              workspace: task.workspace,
              payload: {
                ...(wakePlan ? { wake_plan: wakePlan } : {}),
                mode: input.mode,
                from_claim_id: active?.claim_id ?? null,
                previous_claim_id: latest?.claim_id ?? null,
                previous_claimant: latest?.claimant ?? null,
                stop_confirmed_claim_id: stopClaim,
                ...(pending ? { voided_submission_id: pending.submission_id } : {}),
                to_claim: toClaim,
                ...(target === null ? {} : { await_pickup: awaitPickupOf(target, task) }),
                ...(input.note === undefined ? {} : { note: input.note }),
              },
            },
            ...drops,
          ],
          { actor: USER_ACTOR, actors: [USER_ACTOR, ...drops.map(() => 'hub')], at },
        )
        const after = ledger.getTask(id)
        if (!after) return fail('failure', 'internal_error', '换手写入后不可见')
        const claim =
          toClaim === null
            ? null
            : (ledger.taskClaims(id).find((c) => c.claim_id === toClaim.claim_id) ?? null)
        return ok({ task: after, claim, voided_submission_id: pending?.submission_id ?? null })
      })
    },
  }
  /**
   * 收尾要用的角色文件先异步读好；只为看得到这张任务、来交结果或报失败的人读。没去读返回 undefined；
   * 读了、没有要接着写的是 null，读过就等待过，写之前同样要再核一次交的人。
   */
  const settleOf = async (
    id: string,
    body: unknown,
    caller: Caller,
  ): Promise<SettleFn | null | undefined> => {
    const status = (body as { status?: unknown } | null)?.status
    if (hooks === undefined || (status !== 'ready' && status !== 'failed')) return undefined
    const task = deliveryTask(id, caller)
    return task.ok ? hooks.prepareSettle(task.data) : undefined
  }
  // 所有失败都经同一个出口：说明与详情里的登记值和疑似密钥换成标记后再返回。
  const hide = <T>(r: Result<T>) => hiddenFailure(r, registeredSecrets)
  return {
    entryCanCreate: service.entryCanCreate,
    createTask: async (body, opts) => hide(await service.createTask(body, opts)),
    async prepareClaim(caller, id) {
      if (caller.kind !== 'role' || hooks?.prepareClaim === undefined) return ok(null)
      const task = id === undefined ? ok(null) : deliveryTask(id, caller)
      // 看不到、不是交付任务的，由领取那边说。
      return task.ok ? hide(await hooks.prepareClaim(caller.principal, task.data)) : ok(null)
    },
    claimTask(id, body, opts) {
      const caller = callerNow(opts.caller, '没有领到任务')
      return caller.ok
        ? hide(service.claimTask(id, body, { ...opts, caller: caller.data }))
        : caller
    },
    claimNext(body, opts) {
      const caller = callerNow(opts.caller, '没有领到任务')
      return caller.ok ? hide(service.claimNext(body, { ...opts, caller: caller.data })) : caller
    },
    remaining: (caller) => service.remaining(caller),
    mayKeep(caller, id, claimId) {
      const now = callerNow(caller, '你不能再处理这张任务，请停手')
      return now.ok ? hide(service.mayKeep(now.data, id, claimId)) : now
    },
    async report(id, body, opts) {
      // 结果单写到的知识条目，交的人此刻看得到哪几条：先读完再进同步段，核对和写入之间没有等待。
      const parsed = knowledgeReport.safeParse((body as { knowledge?: unknown } | null)?.knowledge)
      const ids = !parsed.success
        ? []
        : [
            ...(parsed.data.used ?? []),
            ...(parsed.data.problems ?? []).flatMap((p) => (p.id === undefined ? [] : [p.id])),
          ]
      const entries = await readableEntryIds(o.home, ids, kbReaderOf(opts.caller))
      const settle = await settleOf(id, body, opts.caller)
      const at = opts.at === undefined ? {} : { at: opts.at }
      /** 从头判一遍。`waited`：刚等待过，先再核一次交的人。 */
      const judge = async (lost: readonly string[] | null, waited: boolean) => {
        if (waited && opts.confirm) {
          const same = await opts.confirm()
          if (!same.ok) {
            // 读不出角色文件的，说法与下面同步段里的一样：写明可以原样重交。
            const now = callerNow(opts.caller, RESEND_LATER)
            return now.ok ? same : now
          }
        }
        // 从这里到写入没有等待。之后的判定、结算和回执里的数量都按此刻的身份。
        const fresh = callerNow(opts.caller, RESEND_LATER)
        if (!fresh.ok) return fresh
        const caller = fresh.data
        // 条目是按之前的权限读的，权限变了就不能拿来核对。
        if (
          ids.length > 0 &&
          caller.kind === 'role' &&
          opts.caller.kind === 'role' &&
          !sameReadScope(caller.principal, opts.caller.principal)
        ) {
          return fail('failure', 'role_unavailable', REPORT_SCOPE_CHANGED)
        }
        return service.report(id, body, { caller, entries, settle: settle ?? null, lost, ...at })
      }
      const first = await judge(null, ids.length > 0 || settle !== undefined)
      if (!('pages' in first)) return hide(first)
      const lost = await gonePinnedPages(o.home, first.pages)
      if (!lost.ok) return lost
      const second = await judge(lost.data, true)
      if ('pages' in second) return fail('failure', 'internal_error', '固定的页没有核对完')
      return hide(second)
    },
    acceptTask: (id, body, opts) => hide(service.acceptTask(id, body, opts)),
    returnTask: async (id, body, opts) => hide(await service.returnTask(id, body, opts)),
    handoff: async (id, body, opts) => hide(await service.handoff(id, body, opts)),
    signOffQuestion: (taskId) => service.signOffQuestion(taskId),
    signOffQuestions: () => service.signOffQuestions(),
    signOffEvidence: (q) => service.signOffEvidence(q),
    applyPlatformSignOff: (question, decision, proof) =>
      hide(service.applyPlatformSignOff(question, decision, proof)),
  }
}
