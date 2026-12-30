import { z } from 'zod'
import { automationRule } from '../automation/schema.ts'
import { botListItem, botLists } from '../bot-archive/list-schema.ts'
import {
  BOT_SKIP_REASONS,
  BOT_SYNC_FAILURES,
  type BotDetail,
  type BotFileDiff,
  type BotListDiff,
  type BotListTrial,
  type BotOverview,
  type BotRegistration,
  type BotRestored,
  type BotRestorePlan,
  type BotSyncOutcome,
  type BotVersion,
  type InvalidBot,
} from '../bot-archive/types.ts'
import { botProgress, botProgressInput } from '../bot-progress/schema.ts'
import {
  type AnswersState,
  PROGRESS_FAILURES,
  PROGRESS_OPTIONAL_FIELDS,
  PROGRESS_REQUIRED_FIELDS,
  PROGRESS_STATES,
} from '../bot-progress/types.ts'
import type { ProgressView } from '../bot-progress/view.ts'
import { chatClaimRequest, chatPack, entryPack } from '../chat/schema.ts'
import { pinnedDeliverable } from '../deliverables/schema.ts'
import { inboxActData, inboxActRequest, inboxListData, inboxListQuery } from '../inbox/schema.ts'
import {
  type PublicTaskKnowledge,
  publicTaskKnowledge,
  publicTaskKnowledgeSchema,
  type TaskKnowledge,
  taskKnowledgeSchema,
} from '../kb/knowledge.ts'
import { researchWriteInput } from '../kb/research-input.ts'
import { LOCAL_COMMAND_ARGS_MAX } from '../local-command/limits.ts'
import { briefClaim, taskBriefSchema } from '../principals/brief.ts'
import {
  MAX_ACTIVE_DEFAULT,
  MAX_ACTIVE_MAX,
  MAX_ACTIVE_MIN,
  PICKUP_MINUTES_MAX,
  PICKUP_MINUTES_MIN,
  PRINCIPAL_CAPABILITIES,
  PRINCIPAL_CAPABILITIES_DESCRIPTION,
  PRINCIPAL_KINDS,
  PRINCIPAL_MODEL_MAX,
  principalId,
  quotedCapability,
  WAKE_BODY_MAX_BYTES,
  WAKE_HEADER_NAME_MAX,
  WAKE_HEADER_VALUE_MAX,
  WAKE_HEADERS_MAX,
  wakeHeaders,
} from '../principals/types.ts'
import { WAKE_METHODS, wakeRecentRecord, wakeResultCode } from '../principals/wake-result.ts'
import type { ExitReader } from '../provenance/exit.ts'
import { exitEvent } from '../provenance/views.ts'
import { fail, ok, type Result } from '../result.ts'
import { workspaceRef } from '../schema/common.ts'
import { kbGetOutput, kbGetRequest, kbSearchOutput, kbSearchRequest } from '../schema/search.ts'
import { shownSchema } from '../schema/shown.ts'
import { sourceId, sourceOrigin } from '../sources/schema.ts'
import { RETURN_UNASSIGNED_REASONS } from './auto-accept.ts'
import { flowRunId } from './basis.ts'
import { isChatEventType } from './chat-events.ts'
import { actor, RESERVED_ACTORS, taskId, timestamp } from './common.ts'
import {
  claimEndReason,
  claimId,
  claimView,
  DECISION_TEXT_MAX,
  HANDOFF_MODES,
  HANDOFF_NOTE_MAX,
  submissionId,
  submissionView,
  TRIAL_FINISH_REASONS,
  visibleKnowledge,
} from './delivery.ts'
import {
  type EventOf,
  eventPayloads,
  filterUnknownEventTypes,
  isKnownEventType,
  type LedgerEvent,
  ledgerEvent,
} from './events.ts'
import { flowSeen } from './flow-events.ts'
import { isKnowledgeEventType } from './knowledge-events.ts'
import {
  ACCEPT_EVIDENCE_EXTENSION,
  autoApplySetData,
  autoApplySetRequest,
  autoApplyShowData,
  autoApplyShowRequest,
  dataPutData,
  dataPutRequest,
  dataQueryData,
  dataQueryRequest,
  reportsDailyData,
  reportsDailyRequest,
  sourceDetailData,
  sourceKeyIssueData,
  sourceKeyIssueRequest,
  sourceKeyRevokeData,
  sourceKeyRevokeRequest,
  sourceProbeData,
  sourceProbeRequest,
  sourcesAddRequest,
  sourcesEditRequest,
  sourcesListData,
  sourcesListRequest,
  sourcesRemoveData,
  sourcesRemoveRequest,
  suggestionsApproveData,
  suggestionsApproveRequest,
  suggestionsCreateData,
  suggestionsCreateRequest,
  suggestionsListData,
  suggestionsListRequest,
  suggestionsRejectData,
  suggestionsRejectRequest,
  suggestionsRevertData,
  suggestionsRevertRequest,
  suggestionsShowData,
  suggestionsShowRequest,
  taskEvidenceRecheckData,
  taskEvidenceRecheckRequest,
  taskEvidenceView,
} from './observation-protocol.ts'
import { isOutcomeEventType } from './outcome-events.ts'
import {
  outcomesListData,
  outcomesListRequest,
  outcomesShowData,
  outcomesShowRequest,
} from './outcome-protocol.ts'
import { platformSignOffStatus, SIGN_OFF_CHECKS } from './platform-signoff.ts'
import { PROTOCOL_MESSAGE_MAX } from './redact.ts'
import { taskStageFilter, taskStageSchema } from './stage.ts'
import {
  DEFAULT_DELIVERABLE_NAME,
  deliveryContractShape,
  replyView,
  TRIAL_RUN_ID_RE,
  taskStatus,
  taskView,
} from './task.ts'
import { deliveryReportData, deliveryReportRequest } from './worker-report.ts'

/**
 * 中枢 HTTP 协议（hub-daemon spec；design D3、D4）。
 *
 * 约定：
 * - 全部路径以 `/v1` 开头，只监听 127.0.0.1。
 * - 除 `GET /v1/health` 外都需要 `Authorization: Bearer <token>`。操作者由 token 决定（design D9）：
 *   `state/hub.token` 是 user，可用 `X-Raindown-Actor` 降级声明非 user 身份；绑定 token 的身份固定，
 *   请求头与之不一致时返回 403 `actor_mismatch`。
 * - 成功响应：`{ ok: true, data }`；失败响应与 CLI `--json` 一致：
 *   `{ ok: false, error: { kind, code, message, details?, retryable } }`（见 `toJsonDocument`）。
 * - 请求体与响应 `data` 都用这里的 zod 定义校验，并导出到 `schemas/protocol/`。
 */

export const PROTOCOL_VERSION = 'v1'

export const DEFAULT_HUB_PORT = 7477
export const HUB_HOSTNAME = '127.0.0.1'

export const HEADERS = {
  authorization: 'Authorization',
  actor: 'X-Raindown-Actor',
  /**
   * 角色客户端每个请求只带这个头（add-role-claims D4、D7）：凭据不属于这个角色，或普通凭据带了它，
   * 中枢都返回 403 `role_mismatch`。
   */
  expectRole: 'X-Raindown-Expect-Role',
  /** 与 `expectRole` 一起带：这个客户端照哪一版约定收发，见 `ROLE_CLIENT_PROTOCOL`。 */
  roleProtocol: 'X-Raindown-Role-Protocol',
  lastEventId: 'Last-Event-ID',
} as const

/**
 * 角色客户端与中枢约定的版本。本机连接（`raindown mcp --role`）是使用者的工具起的进程，中枢升级后它还连着：
 * 收发的格式变了，旧进程会把已经写成的领取、交付当成失败。所以版本对不上时中枢在处理之前就拒绝
 * （`client_outdated`），什么都不写。角色收发的格式一变就加一，旧进程收不到的除外（新客户端在请求里写明要才给的项，如
 * `roleListTasksRequest` 的 `chats`、`runs`，`chatClaimRequest` 的 `rule`、对话回话里的 `tasks`）；由 `core/test/role-protocol.test.ts` 检查。
 */
export const ROLE_CLIENT_PROTOCOL = '9'

/** 协议错误码及其 HTTP 状态与错误类别。各组实现必须使用这里的码，不要另起。 */
export const PROTOCOL_ERRORS = {
  invalid_arguments: { status: 400, kind: 'usage' },
  unauthorized: { status: 401, kind: 'failure' },
  not_found: { status: 404, kind: 'failure' },
  unknown_workspace: { status: 422, kind: 'failure' },
  invalid_transition: { status: 409, kind: 'failure' },
  not_running: { status: 409, kind: 'failure' },
  forbidden: { status: 403, kind: 'failure' },
  not_blocked: { status: 409, kind: 'failure' },
  action_not_available: { status: 409, kind: 'failure' },
  item_closed: { status: 409, kind: 'failure' },
  user_only: { status: 403, kind: 'failure' },
  actor_mismatch: { status: 403, kind: 'failure' },
  reserved_actor: { status: 403, kind: 'failure' },
  scope_denied: { status: 403, kind: 'failure' },
  role_not_allowed: { status: 403, kind: 'failure' },
  /** 任务固定的做法、必读页或技能，这个角色读不到（add-playbook-pages P4）。 */
  pages_unreadable: { status: 403, kind: 'failure' },
  secret_suspected: { status: 400, kind: 'usage' },
  // 建任务的校验
  parent_not_found: { status: 422, kind: 'failure' },
  reserved_idempotency_key: { status: 403, kind: 'failure' },
  hub_busy: { status: 503, kind: 'retryable' },
  conflict: { status: 409, kind: 'failure' },
  /** 绑定了 workspace 的调用方写其他 workspace（design D6）。 */
  workspace_mismatch: { status: 403, kind: 'failure' },
  // 交付任务（add-delivery-tasks D13）。任务不存在或不可见沿用 not_found；
  // secret_suspected 只作为交结果问题里的 code，不作为交结果的顶层错误码。
  unknown_deliverable: { status: 404, kind: 'failure' },
  invalid_deliverable: { status: 422, kind: 'failure' },
  owner_not_allowed: { status: 403, kind: 'failure' },
  not_claimable: { status: 409, kind: 'failure' },
  already_claimed: { status: 409, kind: 'failure' },
  claim_not_found: { status: 404, kind: 'failure' },
  not_claimant: { status: 403, kind: 'failure' },
  claim_inactive: { status: 409, kind: 'failure' },
  submission_rejected: { status: 422, kind: 'failure' },
  submission_conflict: { status: 409, kind: 'failure' },
  report_status_unsupported: { status: 422, kind: 'failure' },
  not_verifying: { status: 409, kind: 'failure' },
  stale_submission: { status: 409, kind: 'failure' },
  /** 回答针对的不是现在这一问；details 给出现在这一问的序号。 */
  stale_question: { status: 409, kind: 'failure' },
  idempotency_conflict: { status: 409, kind: 'failure' },
  // 角色领取（add-role-claims D17）。claim_inactive 沿用，details.reason 为结束原因；
  // 错误说明不回显请求里的键和值。
  /** 角色已被删除、配置有误，或凭据记录的类别与角色文件不一致（D2、D3）。 */
  role_unavailable: { status: 403, kind: 'failure' },
  /** 凭据不属于请求声明的预期角色，或普通凭据带了预期角色头（D4）。 */
  role_mismatch: { status: 403, kind: 'failure' },
  /** 角色客户端照的是另一版约定（中枢升级后还没重开的会话）：处理之前就拒绝，什么都不写。 */
  client_outdated: { status: 409, kind: 'failure' },
  role_not_found: { status: 404, kind: 'failure' },
  role_exists: { status: 409, kind: 'failure' },
  /** 角色文件或请求不合法；details.problems 逐条列出（D2）。 */
  invalid_role: { status: 422, kind: 'failure' },
  // 新建项目（add-workspace-create）。
  /** 项目的内容不合法；details.problems 逐条列出。 */
  invalid_workspace: { status: 422, kind: 'failure' },
  workspace_exists: { status: 409, kind: 'failure' },
  /** config 仓库里这个项目文件有已暂存的改动。 */
  workspace_file_staged: { status: 409, kind: 'failure' },
  /** 类别已有依据（签发记录或账本里的角色凭据写入），不能再改（D2）。 */
  role_kind_immutable: { status: 409, kind: 'failure' },
  /** config 仓库里这个角色文件有已暂存的改动，先提交或取消暂存再改（D2）。 */
  role_file_staged: { status: 409, kind: 'failure' },
  /** config 仓库里这个数据源文件有已暂存的改动，先提交或取消暂存再改（add-observations-and-triage D2）。 */
  source_file_staged: { status: 409, kind: 'failure' },
  /** 指派、转交的目标角色不能进这个项目（D9、D11）。 */
  role_not_authorized: { status: 409, kind: 'failure' },
  /** 任务指给了别的角色（D9）。 */
  assigned_elsewhere: { status: 409, kind: 'failure' },
  not_handoffable: { status: 409, kind: 'failure' },
  /** 工作流的任务不能在这里处理，要去那次运行（add-task-sharing-rules D2）；details.run_id 是哪次。 */
  use_run_page: { status: 409, kind: 'failure' },
  /** 要看着原因签收的，只能在这张任务的页面上签（add-conversation D12）；details.url 是那一页。 */
  use_task_page: { status: 409, kind: 'failure' },
  // 工作流（add-flows）。
  flow_run_not_found: { status: 404, kind: 'failure' },
  // 定义有问题，存不了、开不了：`details.problems` 是全部问题。
  invalid_flow: { status: 422, kind: 'failure' },
  // 看到的版本不是现在的（在别处改过、删过）；看到的那条事件之后又有了新的。
  flow_changed: { status: 409, kind: 'failure' },
  flow_run_changed: { status: 409, kind: 'failure' },
  // 同时跑的次数或今天的位置数到了上限，不开。
  /** 自己开始时，同一页在这个项目的上一次还没走完（add-playbook-flows F5）。 */
  flow_running: { status: 409, kind: 'failure' },
  flow_limit: { status: 409, kind: 'failure' },
  // 使用者的这个决定此刻不成立，说明里写为什么。
  flow_not_allowed: { status: 409, kind: 'failure' },
  // 给 bot 的：运行停下了、同时在做的满了、这一份不能由它来做、自报的模型和登记的不同。
  flow_paused: { status: 409, kind: 'failure' },
  flow_full: { status: 409, kind: 'failure' },
  flow_person_unfit: { status: 409, kind: 'failure' },
  model_mismatch: { status: 409, kind: 'failure' },
  /** 换手需要先确认上一位已经停手（D11）。 */
  stop_unconfirmed: { status: 409, kind: 'failure' },
  /** 换手依据的领取或结果单已不是最新的（D11）。 */
  handoff_stale: { status: 409, kind: 'failure' },
  ledger_incompatible: { status: 500, kind: 'failure' },
  internal_error: { status: 500, kind: 'failure' },
  // bot 接入（add-bot-access D4、D12、D17）。网络入口的出错都是固定文字，不回显请求内容。
  /** 网络入口的请求带了 `Origin` 头（含空值）：在认证之前拒绝（D4）。 */
  origin_not_allowed: { status: 403, kind: 'failure' },
  /** 这个路径不接受这个方法（`GET /v1/mcp`），响应带 `Allow`（D1）。 */
  method_not_allowed: { status: 405, kind: 'usage' },
  /** `Accept` 没有同时接受 `application/json` 与 `text/event-stream`（D4）。 */
  not_acceptable: { status: 406, kind: 'usage' },
  /** `Content-Type` 不是 `application/json`（D4）。 */
  unsupported_media_type: { status: 415, kind: 'usage' },
  /** 请求体超过上限（D4）。 */
  body_too_large: { status: 413, kind: 'usage' },
  /** 角色没有登记叫醒方式（D7、D12）。 */
  wake_not_configured: { status: 409, kind: 'failure' },
  /** 这个角色有一次叫醒正在进行（D12）。 */
  wake_busy: { status: 409, kind: 'failure' },
  // 监测与分诊（add-observations-and-triage D11、D17、D22）。清单另见 `OBSERVATION_ERROR_CODES`。
  /** 这个数据源不接受这个写入者：探测类、不在写入名单、或外部数据源的写入者不能读外部内容（P6、P7）。 */
  source_not_writable: { status: 403, kind: 'failure' },
  /** 只读任务不能用动手类能力（P2）。 */
  readonly_task: { status: 403, kind: 'failure' },
  /** 能读外部内容的角色只能处理只读任务（P3）。 */
  external_reader_limit: { status: 403, kind: 'failure' },
  /** 带外部内容的任务只能交给能读外部内容的角色（P4）。 */
  external_task: { status: 403, kind: 'failure' },
  /** 审查任务的持有人不能是被审结果单的交单人（P9）。 */
  review_conflict: { status: 403, kind: 'failure' },
  /** 数据源文件不合法（details 写明文件与字段）。 */
  invalid_data_source: { status: 422, kind: 'failure' },
  /** 数据源还被自动化规则引用，不能删。 */
  source_in_use: { status: 409, kind: 'failure' },
  /** 这个数据源没有探测设置。 */
  probe_not_configured: { status: 409, kind: 'failure' },
  /** 建议的内容或候选组合变了，指纹对不上：请刷新后再批。 */
  suggestion_changed: { status: 409, kind: 'failure' },
  /** 改的这一页做法在用，影响和他看到的不同：没有写入，`details.impact` 是最新的（`PlaybookImpact`，没有哪里在用为 null）。 */
  impact_changed: { status: 409, kind: 'failure' },
  /** 建议已经批准、驳回或被取代。 */
  suggestion_closed: { status: 409, kind: 'failure' },
  /** 这个角色在这个项目里的待批建议已满。 */
  too_many_suggestions: { status: 409, kind: 'failure' },
  /** 同一分组已经有一张没结束的任务。 */
  group_busy: { status: 409, kind: 'failure' },
  /** 中枢取证还没通过，签收要带与当前一致的确认（D22）。 */
  evidence_not_passed: { status: 409, kind: 'failure' },
  /** 规范合计超过 3072 字节（add-reviewed-knowledge D8）：说明是哪个项目和约定、超了多少。 */
  norm_budget_exceeded: { status: 409, kind: 'failure' },
  /** 适用这张任务的规范有带不上的（add-playbook-pages P6）：没有建；说明与 `details.norms` 写是哪一条、怎么改。 */
  norms_unclear: { status: 409, kind: 'failure' },
  /** 知识差异提出后，目标条目在知识库里又改过（add-reviewed-knowledge D5）：这份差异不能再批准。 */
  kb_base_changed: { status: 409, kind: 'failure' },
  // 知识写入沿用的码（D15"沿用"）在接口上的状态：提知识差异与以后的写入接口共用。
  /** 要写进知识库的内容疑似含密钥：只报位置与规则，不回显内容。 */
  secret_detected: { status: 422, kind: 'failure' },
  /** 不是可以这样写的知识路径（外部调研、旧格式、保留名）。 */
  invalid_path: { status: 400, kind: 'usage' },
  /** 这个项目未过期的外部调研已满 500 条（add-reviewed-knowledge D6）：删掉一些或等过期后再写。 */
  research_full: { status: 409, kind: 'failure' },
  // bot 存档（add-bot-archive）。存档没成的码与 `BOT_SYNC_FAILURES` 同名，说明见 `botFailureText`。
  bot_not_found: { status: 404, kind: 'failure' },
  bot_exists: { status: 409, kind: 'failure' },
  /** 这个 bot 只看平台进度，没有登记文件夹，没有要存档的。 */
  bot_not_archived: { status: 409, kind: 'failure' },
  /** 登记的内容不合法，或平台进度试读不通；details.problems 逐条列出。 */
  invalid_bot: { status: 422, kind: 'failure' },
  /** config 仓库里这份登记文件有已暂存的改动，先提交或取消暂存再改。 */
  bot_file_staged: { status: 409, kind: 'failure' },
  /** 这份登记文件有还没提交的改动，先提交或撤销再改。 */
  bot_file_modified: { status: 409, kind: 'failure' },
  /** 没有这一版：编号不对，或不是这个 bot 的存档。 */
  bot_version_not_found: { status: 404, kind: 'failure' },
  /** 看过之后 bot 的文件夹、登记或要放回的内容变了：一个文件都没换，请重看（add-bot-restore D4）。 */
  bot_changed: { status: 409, kind: 'failure' },
  /** 选的文件或行不能退回，或空选、重复：一个文件都没换。 */
  bot_restore_blocked: { status: 422, kind: 'failure' },
  /** 没换成，已经恢复原样。 */
  bot_restore_failed: { status: 500, kind: 'failure' },
  /** 没换成，有的文件没能恢复；details 是 `botRestorePartial`。 */
  bot_restore_partial: { status: 500, kind: 'failure' },
  /** 取出的目标不能用：里面有东西、在 bot 的文件夹或数据目录里、不是完整路径。 */
  export_target_invalid: { status: 400, kind: 'usage' },
  answers_not_enabled: { status: 409, kind: 'failure' },
  root_unavailable: { status: 409, kind: 'failure' },
  unreadable: { status: 409, kind: 'failure' },
  emptied: { status: 409, kind: 'failure' },
  unstable: { status: 409, kind: 'retryable' },
  archive_too_large: { status: 422, kind: 'failure' },
  secret_scan_unavailable: { status: 503, kind: 'failure' },
  archive_modified: { status: 409, kind: 'failure' },
  write_failed: { status: 500, kind: 'failure' },
  restore_failed: { status: 500, kind: 'failure' },
  // 接入与领取（add-bot-connect）。
  /** 同时在做的已到角色的上限（D13）：先交了再领；details 列出占着名额、此刻看得见的任务。 */
  claim_limit: { status: 409, kind: 'failure' },
  /** 任务在等使用者回答，还不能接手（D11）。 */
  awaiting_owner: { status: 409, kind: 'failure' },
  /** 专用接入地址不存在、已作废或已经换掉（D1）：请使用者重新生成。 */
  connect_address_invalid: { status: 404, kind: 'failure' },
  /** 登录申请已经处理过、过期、核对码不对或输错太多次（D6、D8）；被锁住时 details.retry_at 是解锁时间。 */
  connect_request_gone: { status: 410, kind: 'failure' },
  // 对话、总入口与点头（add-conversation）。
  /** 不是这个项目此刻没暂停的总入口：不能建任务、不能派活（D10）。 */
  not_entry: { status: 403, kind: 'failure' },
  /** 今天派的、或口头交代的已经到数了（D9）：请使用者直接派。 */
  dispatch_limit: { status: 409, kind: 'failure' },
  /** 总入口的决定有不成立的，整批没做；details 是 `routeRejected`：第几个、为什么（D8）。 */
  route_rejected: { status: 409, kind: 'failure' },
  /** 没得到回话的已经装满一轮；details 是 `roomLeft`（D1）。 */
  chat_full: { status: 409, kind: 'failure' },
  /** 使用者的话写进任务要求放不进任务说明（D1）；details 是 `roomLeft`。 */
  task_too_long: { status: 409, kind: 'failure' },
  /** 页面打开以后这个对话又有了变化，请看过再点（D5）。 */
  chat_changed: { status: 409, kind: 'failure' },
  /** 在等使用者点头：只能报失败，或原样重发那一次申请；他答了、还没重新领取：只能报失败（D11）。 */
  awaiting_approval: { status: 409, kind: 'failure' },
  /** 不能再问一件（D11）：没用完的已经有 5 件，或任务说明里放不下了；`message` 分开写该怎么办。 */
  approval_limit: { status: 409, kind: 'failure' },
  /** 使用者点的那一件已经不能点了：换了人、停了，或 bot 断开了（D11）。 */
  approval_closed: { status: 409, kind: 'failure' },
  /** 使用者补了话它还没看；details 是 `notesUnread`，领取编号仍有效（D13）。 */
  notes_unread: { status: 409, kind: 'failure' },
  /** 现在不能给这张任务补话：没确认过的已经放满、放不进任务说明（details 是 `roomLeft`），或已经交了、结束了（D13）。 */
  note_refused: { status: 409, kind: 'failure' },
} as const satisfies Record<string, { status: number; kind: 'usage' | 'failure' | 'retryable' }>
export type ProtocolErrorCode = keyof typeof PROTOCOL_ERRORS

/** 监测与分诊新增的 13 个错误码（D17）：HTTP 状态、退出码与网页文字都要逐个覆盖，测试按这份清单核。 */
export const OBSERVATION_ERROR_CODES = [
  'source_not_writable',
  'readonly_task',
  'external_reader_limit',
  'external_task',
  'review_conflict',
  'invalid_data_source',
  'source_in_use',
  'probe_not_configured',
  'suggestion_changed',
  'suggestion_closed',
  'too_many_suggestions',
  'group_busy',
  'evidence_not_passed',
] as const satisfies readonly ProtocolErrorCode[]

/** 客户端侧（HubClient）专用：连接被拒绝或超时，不会出现在中枢响应中。 */
export const HUB_UNAVAILABLE = 'hub_unavailable'

/**
 * 客户端侧（角色会话）专用，只在本机产生、不分配 HTTP 状态（add-role-claims D7）：
 * 角色凭据文件没配、读不到或内容不是角色凭据。此时不发请求，也不改用使用者本人的权限。
 */
export const CREDENTIAL_MISSING = 'credential_missing'
export const CREDENTIAL_MISSING_MESSAGE =
  '这个角色会话没有配置角色凭据文件，或文件读不到、内容不是角色凭据；不会改用使用者本人的权限。请到角色页重新签发并按向导填写 RAINDOWN_HUB_TOKEN_FILE'

export const errorBody = z
  .object({
    ok: z.literal(false),
    error: z.object({
      kind: z.enum(['failure', 'usage', 'retryable']),
      code: z.string().min(1).meta({ description: '稳定的机器可读错误码' }),
      message: z.string(),
      details: z.unknown().optional(),
      retryable: z.boolean(),
    }),
  })
  .meta({ title: 'Raindown API error', description: '失败响应，与 CLI --json 的失败形态一致' })
export type ErrorBody = z.infer<typeof errorBody>

/** 成功响应信封。 */
export const okBody = <T extends z.ZodType>(data: T) => z.object({ ok: z.literal(true), data })

const limit = z.coerce.number().int().min(1).max(500)

// ---------------------------------------------------------------------------
// health / hub
// ---------------------------------------------------------------------------

export const healthData = z
  .object({
    version: z.string(),
    uptime: z.number().min(0).meta({ description: '中枢已运行的秒数' }),
    ledger_seq: z.number().int().min(0).meta({ description: '账本最新序号，空账本为 0' }),
  })
  .meta({ title: 'GET /v1/health' })
export type HealthData = z.infer<typeof healthData>

/** 中枢运行时的密钥解析状态（secret-provider "运行时解析"）：只有个数与缺失的路径，没有值。 */
export const secretsStatus = z.object({
  loaded: z.number().int().min(0).meta({ description: '已解析的密钥个数' }),
  missing: z
    .array(z.object({ path: z.string(), file: z.string() }))
    .meta({ description: '配置中引用了但尚未设置的密钥路径；依赖它们的功能不启动' }),
  error: z.string().nullable().meta({ description: '最近一次解密失败的错误码' }),
})
export type SecretsStatusData = z.infer<typeof secretsStatus>

/**
 * 角色叫醒方式引用的密钥诊断（add-bot-access D17）：只出现在本人的中枢状态里，在顶层与 `secrets` 并列。
 * 角色引用的路径不并进共享的 `secrets.missing`，共享部分对所有调用方保持原样。
 */
export const wakeSecretsStatus = z
  .object({
    library: z
      .enum(['initialized', 'not_initialized'])
      .meta({ description: '密钥库（config/secrets.sops.yaml）是否已初始化' }),
    last_load: z.enum(['ok', 'failed', 'never']).meta({
      description:
        '上次解密的结果：ok 成功；failed 失败（沿用上次成功的值，首次就失败时没有旧值）；never 还没解密过',
    }),
    missing: z
      .array(z.object({ role: principalId, path: z.string() }))
      .meta({ description: '角色叫醒方式的 url 或 authorization 引用了、密钥服务里却没有的路径' }),
  })
  .meta({ title: '叫醒引用的密钥', description: '只给本人：角色叫醒方式引用的密钥是否齐全' })
export type WakeSecretsStatusData = z.infer<typeof wakeSecretsStatus>

/** 推送渠道的状态（notify-channel；add-m1-inbox 4.1）。 */
export const channelStatus = z.object({
  id: z.string(),
  state: z.enum(['running', 'backoff', 'disabled', 'stopped']).meta({
    description:
      'running 正常；backoff 失败后等待重试；disabled 缺少密钥等原因未启动；stopped 正在停止',
  }),
  missing_secrets: z.array(z.string()).meta({ description: '该渠道缺少的密钥路径' }),
  failures: z.number().int().min(0).meta({ description: '连续失败次数' }),
  next_retry_at: timestamp.nullable(),
  last_error: z.string().nullable().meta({ description: '最近一次失败的说明（已脱敏）' }),
  failed_items: z
    .number()
    .int()
    .min(0)
    .default(0)
    .meta({ description: '记为推送失败（放弃推送或同步）的条目数' }),
  ignored_inbound: z
    .number()
    .int()
    .min(0)
    .default(0)
    .meta({ description: '被忽略的入站消息与按钮数（例如陌生 chat 发来的），自中枢启动起计' }),
  warning: z.string().nullable().default(null).meta({
    description: '需要用户注意的情况，例如"可能有人在使用同一个 bot token"',
  }),
  last_rebound_at: timestamp
    .nullable()
    .default(null)
    .meta({ description: '最近一次改绑（channel.rebound）的时间' }),
})
export type ChannelStatusData = z.infer<typeof channelStatus>

export const hubStatusData = healthData
  .extend({
    pid: z.number().int().positive(),
    started_at: timestamp,
    runtime: z.enum(['bun', 'node']),
    last_backup: z.object({ path: z.string(), at: timestamp }).nullable(),
    secrets: secretsStatus.default({ loaded: 0, missing: [], error: null }),
    wake_secrets: wakeSecretsStatus.optional().meta({
      description: '只给本人：角色叫醒方式引用的密钥是否齐全；其他调用方的响应里没有这一项',
    }),
    role_conflicts: z
      .array(
        z.object({
          role: principalId,
          file: z.string().meta({ description: '角色文件，相对数据目录' }),
          field: z.enum(['kind', 'reads_external']),
        }),
      )
      .optional()
      .meta({
        description:
          '只给本人：角色文件里与第一次签发凭据时固定下来的值不一致的字段（这些角色的凭据调用会被拒绝）；其他调用方的响应里没有这一项',
      }),
    channels: z.array(channelStatus).default([]).meta({ description: '推送渠道的状态' }),
  })
  .meta({ title: 'GET /v1/hub/status' })
export type HubStatusData = z.infer<typeof hubStatusData>

// ---------------------------------------------------------------------------
// hub tokens（design D9：按 token 绑定操作者身份）
// ---------------------------------------------------------------------------

/** 保留身份定义在 common.ts（避免与角色模式循环依赖），这里照旧导出。 */
export { RESERVED_ACTORS }

/** 名字（不区分大小写）属于保留身份。 */
export const isReservedName = (a: string) =>
  (RESERVED_ACTORS as readonly string[]).includes(a.toLowerCase())
/** 身份（不区分大小写）以 `node:` 开头：以前给执行节点用的，只在旧事件和旧令牌里有，不能再声明。 */
export const isNodeActor = (a: string) => a.toLowerCase().startsWith('node:')

/**
 * 身份（不区分大小写）以 `role:` 开头：角色身份只由中枢按角色凭据认定（add-role-claims D9），
 * 不能声明，也不能绑定到普通 token。
 */
export const isRoleActorName = (a: string) => a.toLowerCase().startsWith('role:')

/**
 * 接入密钥（add-observations-and-triage D4）：身份 `key:<编号>`，明文前缀 `fhk_`。身份前缀与种类双向一致：
 * `key:` 身份只能是接入密钥，接入密钥只能是 `key:` 身份；普通令牌不能用 `key:` 身份（不区分大小写），
 * 也不能声明它。
 */
export const KEY_ACTOR_PREFIX = 'key:'
export const SOURCE_KEY_TOKEN_PREFIX = 'fhk_'
export const isKeyActorName = (a: string) => a.toLowerCase().startsWith(KEY_ACTOR_PREFIX)
export const keyActor = (id: string) => `${KEY_ACTOR_PREFIX}${id}`

/**
 * user token 用 `X-Raindown-Actor` 降级时可以声明的身份：除精确的 `user` 外，
 * 不能是保留身份或其大小写变体，也不能是 `node:*`、`role:*` 或 `key:*`。
 */
export const isDeclarableActor = (a: string) =>
  a === 'user' ||
  (!isReservedName(a) && !isNodeActor(a) && !isRoleActorName(a) && !isKeyActorName(a))

export const hubTokenId = z
  .string()
  .regex(/^tok_[0-9a-f]{12}$/, 'token id 格式为 tok_ 加 12 位十六进制')
  .meta({ description: '绑定 token 的 id（不是 token 本身）' })

/**
 * 登记表里角色凭据记录的角色字段（add-role-claims D3）：角色标识、签发时的类别、是否代交凭据
 * （`delegate === (kind === 'human')`）。记录的身份为 `role:<标识>`。
 */
export const tokenRoleRef = z
  .strictObject({
    id: principalId,
    kind: z.enum(PRINCIPAL_KINDS),
    delegate: z.boolean().meta({ description: '代交凭据（人带着的 agent 代使用者交）' }),
    reads_external: z.boolean().optional().meta({
      description:
        '签发时这个角色能不能读外部内容（add-observations-and-triage D11）；旧记录没有这个字段，按不能算',
    }),
  })
  .meta({ title: '角色凭据的角色' })
export type TokenRoleRef = z.infer<typeof tokenRoleRef>

/**
 * 登记表里接入密钥记录的数据源（add-observations-and-triage D4）：签发时的数据源标识、项目与来源。
 * 记录的身份为 `key:<编号>`。
 */
export const tokenSourceRef = z
  .strictObject({ id: sourceId, workspace: workspaceRef, origin: sourceOrigin })
  .meta({ title: '接入密钥的数据源', description: '签发时数据源的标识、项目与来源' })
export type TokenSourceRef = z.infer<typeof tokenSourceRef>

/** token 记录的公开视图：不含摘要。 */
export const hubTokenView = z
  .object({
    id: hubTokenId,
    actor,
    issued_at: timestamp,
    note: z.string().optional(),
    last_used_at: timestamp.nullable(),
    revoked_at: timestamp.nullable(),
    role: tokenRoleRef
      .optional()
      .meta({ description: '角色凭据才有：所属角色、签发时的类别与代交标记' }),
    source: tokenSourceRef.optional().meta({ description: '接入密钥才有：签发时的数据源快照' }),
  })
  .meta({ title: 'Hub token' })
export type HubTokenView = z.infer<typeof hubTokenView>

export const listTokensData = z
  .object({ tokens: z.array(hubTokenView) })
  .meta({ title: 'GET /v1/hub/tokens' })
export type ListTokensData = z.infer<typeof listTokensData>

/** 撤销角色凭据时凭据文件的处理结果（add-role-claims D3 第 3 步）。 */
export const credentialFileOutcome = z
  .object({
    path: z
      .string()
      .nullable()
      .meta({ description: '凭据文件的位置；为空表示这份凭据是登录签发的，没有文件' }),
    removed: z.boolean().meta({
      description:
        'false：文件没删掉，本机会话还能读到旧值，但直接请求中枢一律被拒；需要手动删除这个文件',
    }),
  })
  .meta({ title: '凭据文件' })

/**
 * Web 页面的一次性登录码（add-m1-inbox 6.1，design D5）：`raindown ui` 申请后打开
 * `/ui/login?code=...`。登录码只在内存中以摘要保存，60 秒内有效、只能使用一次；仅 user。
 */
export const uiLoginCodeData = z
  .object({
    code: z.string().meta({ description: '一次性登录码明文，只在申请时返回这一次' }),
    login_path: z.string().meta({ description: '登录路径（含登录码），拼在中枢地址之后打开' }),
    expires_at: timestamp,
  })
  .meta({ title: 'POST /v1/ui/login-code 响应' })
export type UiLoginCodeData = z.infer<typeof uiLoginCodeData>

/**
 * Telegram 绑定码（add-m1-inbox 5.1，telegram-channel "绑定用户本人"）：`raindown telegram link` 申请，
 * 用户在 Telegram 中给 bot 发送 `/link <绑定码>`（或打开 `link_url`）。绑定码至少 64 位随机，
 * 只在中枢内存中以摘要保存，10 分钟内有效，只能使用一次；仅 user。
 */
export const telegramLinkCodeRequest = z
  .strictObject({
    rebind: z.boolean().default(false).meta({
      description: '已绑定时必须为 true 才发码（改绑到另一个账号）；改绑成功前会通知原 chat',
    }),
  })
  .meta({ title: 'POST /v1/telegram/link-code' })
export type TelegramLinkCodeRequest = z.input<typeof telegramLinkCodeRequest>

/** `POST /v1/telegram/unlink`：解除 Telegram 绑定（仅 user）。 */
export const telegramUnlinkData = z
  .object({ unlinked: z.boolean().meta({ description: 'false 表示原本就没有绑定' }) })
  .meta({ title: 'POST /v1/telegram/unlink 响应' })
export type TelegramUnlinkData = z.infer<typeof telegramUnlinkData>

export const telegramLinkCodeData = z
  .object({
    code: z.string().meta({ description: '一次性绑定码明文，只在申请时返回这一次' }),
    command: z.string().meta({ description: '要发给 bot 的完整命令，例如 /link <绑定码>' }),
    link_url: z.string().nullable().meta({
      description: 't.me 深链接（打开后点"开始"即发送绑定码）；不知道 bot 用户名时为 null',
    }),
    expires_at: timestamp,
  })
  .meta({ title: 'POST /v1/telegram/link-code 响应' })
export type TelegramLinkCodeData = z.infer<typeof telegramLinkCodeData>

export const rebuildData = z
  .object({
    events_replayed: z.number().int().min(0),
    duration_ms: z.number().int().min(0),
    ledger_seq: z.number().int().min(0),
  })
  .meta({ title: 'POST /v1/hub/rebuild' })
export type RebuildData = z.infer<typeof rebuildData>

// ---------------------------------------------------------------------------
// tasks
// ---------------------------------------------------------------------------

/**
 * 建交付任务的请求：交付合同去掉 `kind`（strict，拒收试单标记与约定副本）。
 * `owner` 缺省 `user`；`deliverable` 和 `playbook` 二选一，都不写由中枢用 `general`；`assignee` 指给某个角色，中枢核对它存在且能进这个项目
 * （add-role-claims D9，否则 `role_not_authorized`）。
 */
export const createDeliveryTaskRequest = z
  .strictObject({
    ...deliveryContractShape,
    owner: deliveryContractShape.owner.default('user'),
    deliverable: deliveryContractShape.deliverable.optional().meta({
      description: `交付约定名；不写就用 ${DEFAULT_DELIVERABLE_NAME}。按做法做（playbook）时不写它`,
    }),
    assignee: principalId.optional().meta({
      description: '指给的角色标识：指给它后其他角色不能领，你本人仍能领；要能进这个项目',
    }),
    readonly: z
      .boolean()
      .optional()
      .meta({
        description: `只读任务（只有使用者本人能选）：只能诊断和交结果单，开了${quotedCapability('task_create')}的角色不能领；能读外部内容的角色只能领只读任务`,
      }),
    seen: flowSeen.optional(),
  })
  .meta({ title: 'Raindown delivery task request', description: '建交付任务时提交的请求' })
export type CreateDeliveryTaskRequest = z.input<typeof createDeliveryTaskRequest>
/** 按几步的做法开工：开出来的是一次运行，不是任务。 */
const startedRunShape = {
  run_id: flowRunId,
  created: z.boolean().meta({ description: 'false 表示命中幂等键，返回的是已经开的那次' }),
}
export const createTaskData = z
  .union([
    z.object({
      task: taskView,
      created: z.boolean().meta({ description: 'false 表示命中幂等键，返回的是已有任务' }),
    }),
    z.object(startedRunShape),
  ])
  .meta({ title: 'POST /v1/delivery-tasks' })
export type CreateTaskData = z.infer<typeof createTaskData>

/**
 * 角色建任务时看到的任务（add-role-claims D6、D9）：不含授权依据；幂等键是它自己给的原键，
 * 不带中枢加的 `role:<标识>:` 前缀。
 */
export const roleCreatedTask = z
  .strictObject({
    id: taskId,
    workspace: workspaceRef,
    status: taskStatus,
    goal: z.string(),
    context: z.array(z.string()),
    deliverable: z
      .strictObject({ name: z.string(), version: z.string() })
      .nullable()
      .meta({ description: '固定下来的交付约定名与版本' }),
    assignee: principalId.nullable().meta({ description: '指给的角色；没指定时为空' }),
    owner_sign_off: z.boolean().meta({ description: '使用者要不要亲自看过才算完成' }),
    parent: taskId.nullable(),
    idempotency_key: z.string().nullable().meta({ description: '你给的幂等键（原样）' }),
    created_at: timestamp,
  })
  .meta({ description: '角色建的任务（不含授权依据）' })
export type RoleCreatedTask = z.infer<typeof roleCreatedTask>
export const roleCreateTaskData = z
  .union([
    z.strictObject({
      task: roleCreatedTask,
      created: z.boolean().meta({ description: 'false 表示命中你用过的幂等键，返回的是已有任务' }),
    }),
    z.strictObject(startedRunShape),
  ])
  .meta({ title: 'POST /v1/delivery-tasks（角色）' })
export type RoleCreateTaskData = z.infer<typeof roleCreateTaskData>

// ---------------------------------------------------------------------------
// 交付任务：领取、签收、退回（add-delivery-tasks D4、D8、D13）
// ---------------------------------------------------------------------------

/** `POST /v1/tasks/:id/claim`：任务或一轮对话由路径指明，领取人取自 token；`seen` 只对对话有用。 */
export const claimTaskRequest = chatClaimRequest.meta({ title: 'POST /v1/tasks/:id/claim' })
export type ClaimTaskRequest = z.infer<typeof claimTaskRequest>
export const claimTaskData = z
  .object({
    task: taskView,
    claim: claimView,
    claimed: z
      .boolean()
      .meta({ description: 'false 表示本人已持有这张任务，返回的是现有领取，没有写事件' }),
  })
  .meta({ title: 'POST /v1/tasks/:id/claim 响应' })
export type ClaimTaskData = z.infer<typeof claimTaskData>

/** `POST /v1/tasks/claim-next`（add-bot-connect D13）：领下一件，领取人取自凭据。 */
export const claimNextRequest = chatClaimRequest.meta({ title: 'POST /v1/tasks/claim-next' })
export type ClaimNextRequest = z.infer<typeof claimNextRequest>

/** 没给出任务时，`held` 最多列几张正在做的。 */
export const CLAIM_HELD_MAX = 5

/**
 * 角色领取的结果（add-bot-connect D13）：不带编号领下一件、带编号领指定的或接手，都是这一种。
 * 说明生成出来时编号在说明里；没生成出来时另给 `task_id`，没有它就不知道去读哪一张。两种形状分开写，少了过不了类型检查。
 * `held`、`remaining` 先按此刻看得见的筛过，再计数、再截取。
 */
const claimedTask = {
  kind: z.literal('task').meta({ description: '领到了一张' }),
  // 任务详情以后可能不写编号（接手得来的号只在这里给一次，D11），这里一直必填。
  claim: briefClaim.extend({ claim_id: claimId }),
  remaining: z.number().int().nonnegative().meta({ description: '除了这张，还有几张能给你' }),
}
export const roleClaimData = z
  .union([
    z.strictObject({
      ...claimedTask,
      // 领取只在上面写一次，说明里不再重复（slim-agent-text D3）；任务编号在说明里。
      brief: taskBriefSchema.omit({ claim: true }),
    }),
    z.strictObject({
      ...claimedTask,
      brief: z.null().meta({ description: '任务说明没生成出来；领取仍然有效' }),
      brief_error: z.string().meta({ description: '没生成出来的原因' }),
      task_id: taskId.meta({ description: '领到的是哪一张：带它用 task_show 读说明' }),
    }),
    z.strictObject({
      kind: z.literal('none').meta({ description: '这次没有给出任务' }),
      reason: z.enum(['empty', 'at_limit', 'trial']).meta({
        description:
          'empty 没有活；at_limit 同时在做的已到上限，先交了再领；trial 这份凭据还没做通试单',
      }),
      held: z
        .array(
          z.strictObject({
            task_id: taskId,
            claimed_at: timestamp.meta({ description: '这次领取的时间' }),
          }),
        )
        .max(CLAIM_HELD_MAX)
        .optional()
        .meta({
          description: `你名下正在做的，最多 ${CLAIM_HELD_MAX} 张；要接手就带编号再领`,
        }),
    }),
    // 领到的是一轮对话（add-conversation D2、D7）。
    chatPack,
    entryPack,
  ])
  .meta({ title: '角色领取的响应（带编号、不带编号相同）' })
export type RoleClaimData = z.infer<typeof roleClaimData>

// ---------------------------------------------------------------------------
// 换手（add-role-claims D11）
// ---------------------------------------------------------------------------

/**
 * `POST /v1/tasks/:id/handoff`（只给本人）：接管、转给某个角色、放回待领。
 * `seen_claim_id` 是页面或命令行看到的最近一次领取（含已结束的；从没被领过时明确传 null）；
 * 等验收时还要带看到的待验收结果单 `seen_submission_id`，不在等验收时不带。对不上一律 `handoff_stale`。
 */
export const handoffTaskRequest = z
  .strictObject({
    mode: z.enum(HANDOFF_MODES).meta({
      description: 'takeover 你接管、reassign 转给某个角色、release 放回待领',
    }),
    to: principalId.optional().meta({ description: '转给哪个角色（只用于 reassign）' }),
    seen_claim_id: claimId.nullable().meta({
      description: '你看到的最近一次领取编号（含已结束的）；从没被领过时为 null',
    }),
    seen_submission_id: submissionId.optional().meta({
      description:
        '任务已经交了结果、还没结束时（正在检查或等你签收），你看到的当前结果单编号；其他时候不带',
    }),
    stop_confirmed: z.literal(true).optional().meta({
      description:
        '已确认上一位角色停手（最近领取人是角色、领取有效或因到期结束且还没确认过停手时必须带）',
    }),
    note: z
      .string()
      .trim()
      .min(1)
      .refine((v) => [...v].length <= HANDOFF_NOTE_MAX, {
        message: `留言最多 ${HANDOFF_NOTE_MAX} 个字`,
      })
      .optional()
      .meta({ description: `给接手的人的留言，最多 ${HANDOFF_NOTE_MAX} 个字` }),
  })
  .superRefine((v, ctx) => {
    if (v.mode === 'reassign' && v.to === undefined) {
      ctx.addIssue({ code: 'custom', path: ['to'], message: '转给角色时要写 to（角色标识）' })
    }
    if (v.mode !== 'reassign' && v.to !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['to'], message: '只有转给角色时才写 to' })
    }
  })
  .meta({ title: 'POST /v1/tasks/:id/handoff' })
export type HandoffTaskRequest = z.input<typeof handoffTaskRequest>
export const handoffTaskData = z
  .strictObject({
    task: taskView,
    claim: claimView.nullable().meta({ description: '换手产生的新领取；放回待领时为空' }),
    voided_submission_id: submissionId
      .nullable()
      .meta({ description: '这次换手作废的结果单；没有时为空' }),
  })
  .meta({ title: 'POST /v1/tasks/:id/handoff 响应' })
export type HandoffTaskData = z.infer<typeof handoffTaskData>

/**
 * 签收与退回都必须指明结果单：不是当前待验收的那份返回 `stale_submission`。
 * 退回也用于已自动完成的任务：指明当前自动完成的那份，任务回到待领（add-auto-accept D4）。
 */
export const acceptTaskRequest = z
  .strictObject({
    submission_id: submissionId,
    note: z.string().trim().min(1).max(DECISION_TEXT_MAX).optional().meta({
      description: '签收备注',
    }),
    // 中枢取证没通过时的签收确认（add-observations-and-triage D22）：照 task show 所见填第几次与状态。
    ...ACCEPT_EVIDENCE_EXTENSION,
  })
  .meta({ title: 'POST /v1/tasks/:id/accept' })
export type AcceptTaskRequest = z.infer<typeof acceptTaskRequest>
export const returnTaskRequest = z
  .strictObject({
    submission_id: submissionId,
    reason: z.string().trim().min(1).max(DECISION_TEXT_MAX).meta({ description: '退回原因' }),
  })
  .meta({ title: 'POST /v1/tasks/:id/return' })
export type ReturnTaskRequest = z.infer<typeof returnTaskRequest>
export const decideTaskData = z
  .object({
    task: taskView,
    submission: submissionView,
    unassigned: z.enum(RETURN_UNASSIGNED_REASONS).nullable().optional().meta({
      description:
        '退回自动完成的任务时：没有指给任何人的原因（self 上一版是本人交的、role_gone 角色已不在或进不了项目、role_unfit 角色现在不能做这张任务）；指给了原来的角色为 null，其他决定不带',
    }),
  })
  .meta({ title: 'POST /v1/tasks/:id/accept、/return 响应' })
export type DecideTaskData = z.infer<typeof decideTaskData>

/**
 * 谁处理、谁交的、谁签收（add-role-claims D12），按领取与结果单的投影算出，显示文字由读的一方写。
 * - `handled_by`：有效领取的领取人；没有有效领取时是最近一次领取的领取人（`handled_active` 为假）；
 * - `submitted`：最近一份没作废的结果单是谁、用哪份凭据交的；
 * - `signed`：那份结果单签收的人与是否本人确认（还没签收、被退回、自动完成时为空）；
 * - `auto_accepted`：那份结果单是检查都通过后自动完成的，没有经过使用者确认。
 */
export const deliveryRecord = z
  .strictObject({
    handled_by: actor.nullable(),
    handled_active: z.boolean(),
    submitted: submissionView
      .pick({ submission_id: true, submitted_by: true, credential: true, on_behalf_of: true })
      .nullable(),
    signed: z.strictObject({ by: actor, self_confirmed: z.boolean() }).nullable(),
    auto_accepted: z.boolean(),
  })
  .meta({ description: '谁处理、谁交的、谁签收' })
export type DeliveryRecord = z.infer<typeof deliveryRecord>

/** 换手要带的两个"所见编号"与是否需要停手确认（D11）；只给本人。 */
export const handoffBasis = z
  .strictObject({
    latest_claim_id: claimId.nullable().meta({
      description: '最近一次领取编号（含已结束的），换手的 --seen-claim 用它；从没被领过为空',
    }),
    pending_submission_id: submissionId.nullable().meta({
      description: '正在检查或等你签收的结果单编号，换手的 --seen-submission 用它；没有时为空',
    }),
    stop_required: z.boolean().meta({
      description: '最近领取人是角色、领取有效或因到期结束且还没确认过停手：换手前要确认它已停手',
    }),
  })
  .meta({ description: '换手依据' })
export type HandoffBasis = z.infer<typeof handoffBasis>

/** 换手或到期之后，旧领取还在来写被拒的次数（只在内存里，重启清零，只给本人，D11）。 */
export const rejectedAfterEnd = z
  .strictObject({
    claim_id: claimId,
    reason: claimEndReason,
    count: z.number().int().min(1),
    last_at: timestamp,
  })
  .meta({ description: '领取结束后还来写、被拒的次数' })
export type RejectedAfterEnd = z.infer<typeof rejectedAfterEnd>

/** `task show` 的交付段：固定副本、全部领取与全部结果单（不含提交键与摘要）。 */
export const taskDeliveryDetail = z
  .object({
    deliverable: pinnedDeliverable,
    claims: z.array(claimView).meta({ description: '按领取先后排列的全部领取' }),
    submissions: z.array(submissionView).meta({ description: '按提交先后排列的全部结果单' }),
    record: deliveryRecord,
    handoff: handoffBasis
      .nullable()
      .meta({ description: '换手依据；只有使用者本人读到，其他身份为空' }),
    rejected: z
      .array(rejectedAfterEnd)
      .meta({ description: '换手或到期后旧领取被拒的次数；只有使用者本人读到，其他身份为空数组' }),
    evidence: taskEvidenceView.nullable().meta({
      description:
        '中枢取证：最新结果单的第几次与状态（running 正在查、pass 通过、fail 没通过、unknown 没测成）；约定没有中枢取证或还没交结果单为 null。签收确认照这里填',
    }),
    platform_sign_off: platformSignOffStatus.optional(),
  })
  .meta({ description: '交付任务的约定副本、领取记录、结果单与中枢取证状态' })
export type TaskDeliveryDetail = z.infer<typeof taskDeliveryDetail>

/**
 * 事件的读出形态（add-role-claims D6）：与落账模式 `ledgerEvent` 分开，`task.submitted` 的
 * 提交键 `submit_key` 与摘要 `digest` 可以缺省（只有本人读到这两项），其余事件与落账模式相同。
 * 详情、分页、单条事件、事件流的响应和 HubClient 的解码改用它（第 4 节）。
 */
type SubmittedEvent = EventOf<'task.submitted'>
type CreatedEvent = EventOf<'task.created'>
export type TaskEventOut =
  | Exclude<LedgerEvent, SubmittedEvent | CreatedEvent>
  | (Omit<SubmittedEvent, 'payload'> & {
      payload: Omit<SubmittedEvent['payload'], 'submit_key' | 'digest'> &
        Partial<Pick<SubmittedEvent['payload'], 'submit_key' | 'digest'>>
    })
  | (Omit<CreatedEvent, 'payload'> & {
      payload: Omit<CreatedEvent['payload'], 'knowledge'> & {
        knowledge?: TaskKnowledge | PublicTaskKnowledge | undefined
      }
    })

/** 动态拼出的联合只留在模块内；导出时把类型边界放在最终模式上，推导出的类型就是 `TaskEventOut`。 */
const readEventUnion = z
  .discriminatedUnion(
    'type',
    ledgerEvent.options.map((variant) =>
      variant.shape.type.value === 'task.submitted'
        ? variant.extend({
            payload: eventPayloads['task.submitted'].partial({ submit_key: true, digest: true }),
          })
        : variant.shape.type.value === 'task.created'
          ? variant.extend({
              payload: eventPayloads['task.created'].extend({
                knowledge: z.union([taskKnowledgeSchema, publicTaskKnowledgeSchema]).optional(),
              }),
            })
          : variant,
    ) as unknown as [
      (typeof ledgerEvent.options)[number],
      ...(typeof ledgerEvent.options)[number][],
    ],
  )
  .meta({ title: 'Raindown ledger event (read)', description: '读出的账本事件；按 type 区分载荷' })
/** 读的时候先遮蔽再给，会比写入时长：不套写入的长度上限。 */
export const taskEventOut = shownSchema(readEventUnion) as unknown as z.ZodType<
  TaskEventOut,
  TaskEventOut
>

/**
 * 事件 → 读出形态：只有使用者本人读到结果单的提交键与摘要、提问与报失败的重发号，其余身份去掉
 * （add-role-claims D6、add-bot-connect D14）；
 * 带外部标记的自由文字按读者过出口（add-observations-and-triage D12）。
 * 详情、分页、单条事件、事件流与角色历史共用；读者是必填参数，调用处写不出"不过出口"的读法。
 * 只给本人的事件（`ownerOnlyEvent`）对别的读者返回 null，调用处按没有这条处理：单条按不存在，事件流跳过；
 * 成批的用 `toEventsOut`。
 * `entries` 是这位读者此刻看得到的知识条目（`readableEntryIds`），结果单的 `knowledge` 按它给；不传就不带。
 */
export function toEventOut<E extends LedgerEvent | TaskEventOut>(
  event: E,
  reader: ExitReader,
  entries?: ReadonlySet<string>,
): TaskEventOut | null {
  if (reader.kind !== 'user' && ownerOnlyEvent(event)) return null
  const exited = exitEvent(reader, event as TaskEventOut)
  if (reader.kind === 'user') return exited
  // 建任务时固定的知识：提交号、树编号、正文摘要只给本人（add-reviewed-knowledge D7、D15）。
  if (exited.type === 'task.created') {
    const knowledge = exited.payload.knowledge
    if (knowledge === undefined) return exited
    return {
      ...exited,
      payload: {
        ...exited.payload,
        knowledge: publicTaskKnowledge(knowledge, () => reader.kind !== 'role'),
      },
    } as TaskEventOut
  }
  // 平台签收的依据写着 bot、平台和记录编号，只给本人（add-platform-signoff D6）。
  if (exited.type === 'task.accepted' || exited.type === 'task.returned') {
    const { platform_answer: _answer, ...payload } = exited.payload
    return { ...exited, payload } as TaskEventOut
  }
  // 重发号和摘要只给本人（add-bot-connect D14），与结果单的提交键一样。
  if (exited.type === 'task.blocked' || exited.type === 'task.failed') {
    const { report: _report, ...payload } = exited.payload
    return { ...exited, payload } as TaskEventOut
  }
  if (exited.type !== 'task.submitted') return exited
  // 用了哪几条知识、有什么问题：按读的人看得到哪些条目给（add-knowledge-evolution D1）；没核过的不带。
  const { submit_key: _key, digest: _digest, knowledge, ...payload } = exited.payload
  const shown = entries === undefined ? undefined : visibleKnowledge(knowledge, entries)
  return {
    ...exited,
    payload: { ...payload, ...(shown === undefined ? {} : { knowledge: shown }) },
  } as TaskEventOut
}

/** 一批事件 → 这位读者读得到的那些；总数与分页都按返回的这些算。 */
export function toEventsOut(
  events: readonly (LedgerEvent | TaskEventOut)[],
  reader: ExitReader,
  entries?: ReadonlySet<string>,
): TaskEventOut[] {
  return events.flatMap((event) => toEventOut(event, reader, entries) ?? [])
}

/**
 * 只给本人读的事件（add-reviewed-knowledge D5、D7）：知识差异的建议与批准带着全文、基线摘要、指纹和提交号，
 * 本人以外的读者（降级身份……）在任务详情、分页、历史、单条事件和事件流里都读不到。只由 `toEventOut` 调用。
 */
export function ownerOnlyEvent(event: { type: string; payload: unknown }): boolean {
  // 成效快照含提交号和配置，日报可能汇集多个项目；只给本人读原始事件。
  if (isOutcomeEventType(event.type)) return true
  // 知识演进的事件跨着项目，带查询原文、指纹、提交号和退回理由（add-knowledge-evolution D8）。
  if (isKnowledgeEventType(event.type)) return true
  // 对话只给使用者在网页里看，bot 走它自己的领取（add-conversation D1）。
  if (isChatEventType(event.type)) return true
  if (event.type === 'report.daily') {
    const p = event.payload as
      | { outcomes?: unknown; bots?: unknown; progress?: unknown; knowledge?: { auto?: unknown } }
      | undefined
    // bot 的存档一节写着名字和文件路径（add-bot-archive D7、D8）；收件箱条目只写个数，不用管。
    // 平台进度一节也写着 bot 和平台的名字（add-platform-progress D7）。
    return (
      (Array.isArray(p?.outcomes) && p.outcomes.length > 0) ||
      p?.bots !== undefined ||
      p?.knowledge?.auto !== undefined ||
      p?.progress !== undefined
    )
  }
  // 收件箱条目是写给使用者看的：建立、更新、关闭、推送都只给本人。
  if (event.type.startsWith('inbox.')) return true
  const p = event.payload as { kind?: unknown; effect?: { kind?: unknown } } | undefined
  if (event.type === 'suggestion.created') return p?.kind === 'kb_diff'
  if (event.type === 'suggestion.approved') return p?.effect?.kind === 'kb_diff'
  return false
}

/** 查询串里的开关：`true` / `false`（也接受布尔值）。 */
const queryFlag = z
  .union([z.boolean(), z.enum(['true', 'false'])])
  .transform((v) => v === true || v === 'true')

export const listTasksQuery = z
  .strictObject({
    workspace: workspaceRef.optional(),
    status: taskStatus.optional(),
    stage: taskStageFilter.optional(),
    parent: taskId.optional(),
    trial: queryFlag.optional().meta({
      description: '只列试单（本人用）；缺省的列表不含试单（add-role-claims D6）',
    }),
    mine: queryFlag.optional().meta({
      description: '只列我能领的与我持有的（角色用，D16）；本人不能带',
    }),
    offset: z.coerce.number().int().nonnegative().optional(),
    limit: limit.default(50),
  })
  .meta({
    title: 'GET /v1/tasks 查询参数',
    description:
      '等人的任务优先，同组按创建时间倒序。角色凭据只能带 workspace、status、mine、offset、limit，缺省 20、最多 50 项',
  })
export type ListTasksQuery = z.infer<typeof listTasksQuery>

/** 角色读任务列表的缺省与最多项数（D8）。 */
export const ROLE_LIST_LIMIT_DEFAULT = 20
export const ROLE_LIST_LIMIT_MAX = 50

/**
 * 角色读任务列表的查询参数（D6、D8）：只认项目、状态、`mine` 与分页；筛选全在排序、计数、截页之前。
 * 试单和看不到的项目由中枢按角色范围排除，请求里写了也只会得到空结果。
 */
export const roleListTasksQuery = z.strictObject({
  workspace: workspaceRef.optional(),
  status: taskStatus.optional(),
  mine: queryFlag.optional(),
  offset: z.coerce.number().int().nonnegative().default(0),
  limit: z.coerce.number().int().min(1).max(ROLE_LIST_LIMIT_MAX).default(ROLE_LIST_LIMIT_DEFAULT),
})
/**
 * 角色客户端发来的列表查询。`chats` 是它写明收得懂返回里的 `chats` 一项（有几轮对话在等），`runs` 是收得懂总入口的
 * `runs`、`playbooks` 两项，都由客户端自己带上，不列给 bot。没带的照旧一字不差：升级前就开着的本机会话读不懂多出来的项，会把整份清单当成失败。
 */
export const roleListTasksRequest = roleListTasksQuery.extend({
  chats: queryFlag.optional(),
  runs: queryFlag.optional(),
})
export type RoleListTasksQuery = z.infer<typeof roleListTasksRequest>

/** 阶段与"是不是自动完成的"只在读取时附加，不进入任务投影。 */
const stagedTaskView = taskView.extend({
  stage: taskStageSchema.nullable().optional(),
  auto_accepted: z
    .boolean()
    .optional()
    .meta({ description: '已完成的交付任务：检查都通过后自动完成的为 true，没有经过使用者确认' }),
  reviewers: z
    .array(z.string())
    .optional()
    .meta({ description: '还没核完规范的角色；没有在等规范复核的不写' }),
})
export const listTasksData = z
  .object({ tasks: z.array(stagedTaskView) })
  .meta({ title: 'GET /v1/tasks' })
export type ListTasksData = z.infer<typeof listTasksData>

export const showTaskData = z
  .object({
    task: stagedTaskView,
    events: z
      .array(taskEventOut)
      .meta({ description: '该任务的全部事件；只有使用者本人读到结果单的提交键与摘要' }),
    replies: z.array(replyView).default([]).meta({ description: '该任务收到的全部回复' }),
    delivery: taskDeliveryDetail.meta({ description: '交付段：约定副本、领取与结果单' }),
  })
  .meta({ title: 'GET /v1/tasks/:id' })
export type ShowTaskData = z.infer<typeof showTaskData>

/**
 * 任务详情的查询参数。`history`、`contract` 两段只给角色（D8）；本人和其他身份带它们返回 `invalid_arguments`，
 * 角色只能带这两段，其余返回 `invalid_arguments`。
 * 历史翻页的游标在线上是三个标量（`until_seq`、`seq`、`part`）：首读三个都不带，续页三个都带齐。
 */
export const showTaskQuery = z.strictObject({
  section: z.enum(['summary', 'events', 'replies', 'history', 'contract']).optional(),
  offset: z.coerce.number().int().nonnegative().default(0),
  limit: z.coerce.number().int().min(1).max(1000).default(100),
  until_seq: z.coerce.number().int().min(0).optional().meta({
    description: '历史翻页的上界：原样带回上一页的 until_seq（只用于 section=history）',
  }),
  seq: z.coerce.number().int().min(1).optional().meta({
    description: '历史翻页的位置：上一页 next.seq（只用于 section=history）',
  }),
  part: z.coerce.number().int().min(0).optional().meta({
    description: '历史翻页的位置：上一页 next.part（只用于 section=history）',
  }),
})
export type ShowTaskQuery = z.input<typeof showTaskQuery>

/**
 * 角色读详情的查询：比上面多一种读法（add-flows D8）。`doc` 是结果单编号，要一起带自己这张任务此刻的领取编号；
 * `part` 从 1 数，不写是第 1 页。
 */
export const roleShowTaskQuery = showTaskQuery
  .extend({ claim_id: claimId.optional(), doc: submissionId.optional() })
  .superRefine((q, ctx) => {
    const add = (key: string, message: string) =>
      ctx.addIssue({ code: 'custom', path: [key], message })
    if (q.doc === undefined) {
      if (q.claim_id !== undefined) add('claim_id', 'claim_id 只和 doc 一起用')
      return
    }
    if (q.claim_id === undefined) add('claim_id', '读长文要带你这张任务的领取编号')
    if (q.section !== undefined) add('section', '读长文时不写 section')
    if (q.until_seq !== undefined || q.seq !== undefined) add('until_seq', '读长文只用 part 翻页')
  })

/** 只给角色的两段（D8）。 */
export const ROLE_TASK_SECTIONS = ['history', 'contract'] as const

/** 历史翻页的游标：第一次读不带；之后把上一页的 `until_seq` 与 `next` 原样带回。 */
export interface HistoryCursorInput {
  until_seq: number
  next: { seq: number; part: number }
}

/**
 * 游标 → GET 查询参数（D8）：线上是三个标量。上一页 `next` 为空表示没有下一页，返回 null，不要再请求。
 * 不传游标（首读）返回空对象。
 */
export function historyCursorQuery(
  page?: { until_seq: number; next: { seq: number; part: number } | null } | null,
): { until_seq?: number; seq?: number; part?: number } | null {
  if (page === undefined || page === null) return {}
  if (page.next === null) return null
  return { until_seq: page.until_seq, seq: page.next.seq, part: page.next.part }
}

/**
 * GET 查询参数 → 游标（D8）：三个都不带是首读（返回 undefined），三个都带齐是续页；只带一部分返回
 * `invalid_arguments`，不猜。
 */
export function historyCursorFromQuery(q: {
  until_seq?: number | undefined
  seq?: number | undefined
  part?: number | undefined
}): Result<HistoryCursorInput | undefined> {
  const given = [q.until_seq, q.seq, q.part].filter((v) => v !== undefined).length
  if (given === 0) return ok(undefined)
  if (given !== 3) {
    return fail(
      'usage',
      'invalid_arguments',
      '历史翻页要同时带 until_seq、seq、part 三项（原样带回上一页的 until_seq 和 next）；读第一页时三项都不带',
    )
  }
  return ok({
    until_seq: q.until_seq as number,
    next: { seq: q.seq as number, part: q.part as number },
  })
}

const taskPage = {
  offset: z.number().int().nonnegative(),
  limit: z.number().int().min(1).max(1000),
  total: z.number().int().nonnegative(),
  has_more: z.boolean(),
  next_offset: z.number().int().nonnegative().optional(),
}
export const taskSectionData = z
  .object({ task: taskView })
  .and(
    z.discriminatedUnion('section', [
      z.object({ section: z.literal('summary') }),
      z.object({ ...taskPage, section: z.literal('events'), events: z.array(taskEventOut) }),
      z.object({ ...taskPage, section: z.literal('replies'), replies: z.array(replyView) }),
    ]),
  )
export type TaskSectionData = z.infer<typeof taskSectionData>
export const taskShowResponse = z.union([taskSectionData, showTaskData])
export type TaskShowResponse = z.infer<typeof taskShowResponse>

/** 分页事件沿用完整详情的读侧兼容规则。 */
export const compatibleTaskShowResponse = z.preprocess((value) => {
  if (typeof value !== 'object' || value === null || !('events' in value)) return value
  return { ...value, events: filterUnknownEventTypes(value.events) }
}, taskShowResponse)

export const eventGetQuery = z.strictObject({ seq: z.coerce.number().int().positive() })
/** 未知类型保留原始 JSON；已知类型仍执行对应事件的严格校验。 */
export const readableLedgerEvent = z.union([
  taskEventOut,
  z.strictObject({
    seq: z.number().int().positive(),
    ts: timestamp,
    type: z
      .string()
      .min(1)
      .refine((type) => !isKnownEventType(type)),
    workspace: workspaceRef.optional(),
    task_id: taskId.optional(),
    actor,
    payload: z.record(z.string(), z.unknown()),
  }),
])
export const eventGetData = z.object({ event: readableLedgerEvent })
export type EventGetData = z.infer<typeof eventGetData>

export const cancelTaskRequest = z
  .strictObject({ reason: z.string().optional() })
  .meta({ title: 'POST /v1/tasks/:id/cancel' })
export type CancelTaskRequest = z.infer<typeof cancelTaskRequest>
export const cancelTaskData = z.object({ task: taskView }).meta({
  title: 'POST /v1/tasks/:id/cancel 响应',
  description: '没结束的任务立即取消',
})
export type CancelTaskData = z.infer<typeof cancelTaskData>

/** 重试失败的任务：回到待领，合同与约定副本不变。 */
export const retryTaskRequest = z
  .strictObject({ reason: z.string().trim().min(1).max(PROTOCOL_MESSAGE_MAX).optional() })
  .meta({ title: 'POST /v1/tasks/:id/retry' })
export type RetryTaskRequest = z.infer<typeof retryTaskRequest>
export const retryTaskData = z.object({ task: taskView }).meta({
  title: 'POST /v1/tasks/:id/retry 响应',
  description: '任务回到待领，需要重新领取',
})
export type RetryTaskData = z.infer<typeof retryTaskData>

/**
 * `POST /v1/tasks/:id/reply`（task-interaction spec）：只有提问或卡住的任务可以回复，任务随即继续。
 * 要写明答的是哪一问（`block_seq`），不是现在这一问返回 `stale_question`，不写任何东西。
 */
export const replyTaskRequest = z
  .strictObject({
    block_seq: z.number().int().min(1).meta({
      description: '答的是哪一问：那条 task.blocked 事件的序号，和现在这一问不同就拒绝',
    }),
    text: z.string().trim().min(1).max(16_384).meta({ description: '回复文字' }),
  })
  .meta({ title: 'POST /v1/tasks/:id/reply' })
export type ReplyTaskRequest = z.infer<typeof replyTaskRequest>
export const replyTaskData = z
  .object({ task: taskView, reply: replyView })
  .meta({ title: 'POST /v1/tasks/:id/reply 响应' })
export type ReplyTaskData = z.infer<typeof replyTaskData>

// ---------------------------------------------------------------------------
// events（SSE）
// ---------------------------------------------------------------------------

/**
 * `GET /v1/events?after=<seq>`：SSE 流。每条消息 `id` 为 seq、`event` 为事件 type、
 * `data` 为事件信封的 JSON（`ledgerEvent`）。断线重连时用 `after` 或 `Last-Event-ID`。
 */
export const eventsQuery = z
  .strictObject({
    after: z.coerce
      .number()
      .int()
      .min(0)
      .default(0)
      .meta({ description: '只发送 seq 大于它的事件' }),
    task_id: taskId.optional(),
    workspace: workspaceRef.optional(),
  })
  .meta({ title: 'GET /v1/events 查询参数' })
export type EventsQuery = z.infer<typeof eventsQuery>

// ---------------------------------------------------------------------------
// 端点清单（导出 JSON Schema 与文档用）
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 角色管理（add-role-claims D2、D3、D16）：都只给使用者本人；角色凭据调用一律 403 forbidden。
// ---------------------------------------------------------------------------

/** 角色的公开视图（角色文件加上取自文件名的标识）。 */
export const principalView = z
  .object({
    id: principalId,
    name: z.string(),
    kind: z.enum(PRINCIPAL_KINDS),
    owner: z.literal('user'),
    workspaces: z.array(workspaceRef),
    can: z.array(z.enum(PRINCIPAL_CAPABILITIES)),
    reads_external: z.boolean().meta({
      description: '能不能读外部内容：建角色时定下，从第一次签发凭据起固定',
    }),
    claim_minutes: z.number().int(),
    max_active: z
      .number()
      .int()
      .optional()
      .meta({ description: `同时最多做几张；角色文件里没写时不带，按 ${MAX_ACTIVE_DEFAULT} 算` }),
    model: z
      .string()
      .optional()
      .meta({ description: '使用者填的：用的是什么模型；角色文件里没写时不带。只给本人看' }),
    automation: z.array(automationRule).optional().meta({
      description: '自动化规则；没写时不带',
    }),
  })
  .meta({ title: '角色' })
export type PrincipalView = z.infer<typeof principalView>

/** 角色文件的一条问题：字段路径（整份文件的问题为空串）与说明。 */
export const principalProblemView = z.object({ path: z.string(), message: z.string() })

/** 角色的一份凭据（不含明文和摘要）。有效时给出凭据文件位置。 */
export const roleCredentialView = z
  .object({
    id: hubTokenId,
    kind: z.enum(PRINCIPAL_KINDS),
    delegate: z.boolean().meta({ description: 'true：代交凭据（代使用者交）' }),
    issued_at: timestamp,
    note: z.string().optional(),
    last_used_at: timestamp.nullable(),
    revoked_at: timestamp.nullable(),
    file: z
      .string()
      .nullable()
      .meta({ description: '凭据文件的位置；已撤销的和登录签发的（没有文件）为 null' }),
    trial_first: z
      .literal(true)
      .optional()
      .meta({ description: '做通试一试之前，不带编号领取只给试单（登录和填请求头接入签的）' }),
  })
  .meta({ title: '角色凭据' })
export type RoleCredentialView = z.infer<typeof roleCredentialView>

/** 角色列表的一项：文件不合法时 `role` 为 null，`problems` 逐条列出。 */
export const roleSummaryView = z.object({
  id: z.string().meta({ description: '角色标识（取自文件名）' }),
  role: principalView.nullable(),
  problems: z.array(principalProblemView),
  active_credentials: z.number().int().nonnegative().meta({ description: '有效凭据数' }),
  last_used_at: timestamp
    .nullable()
    .meta({ description: '各凭据最近一次使用时间里最晚的那个；从没用过为 null' }),
})
export type RoleSummaryView = z.infer<typeof roleSummaryView>

export const listRolesData = z
  .object({ roles: z.array(roleSummaryView) })
  .meta({ title: 'GET /v1/roles' })
export type ListRolesData = z.infer<typeof listRolesData>

/**
 * 角色登记的叫醒方式（add-bot-access D7），只出现在本人专用的响应里（角色管理接口）。
 * 角色自己经任何入口读到的视图（会话绑定、任务历史、工具输出）都没有它。
 */
export const roleWakeView = z
  .union([
    z.strictObject({
      url: z.string().meta({
        description: '调用这个地址；secret://<路径> 表示整条网址存在密钥库里，这里只有位置',
      }),
      authorization: z
        .string()
        .optional()
        .meta({ description: '鉴权引用（secret://<路径>）；不写表示不带鉴权' }),
      headers: z.record(z.string(), z.string()).optional().meta({
        description: '另带的请求头：普通值或 secret://<路径>；没设置时不带',
      }),
      body: z.string().optional().meta({ description: '正文样板；没设置时不带' }),
      pickup_minutes: z.number().int(),
    }),
    z.strictObject({
      command: z.array(z.string()).meta({ description: '执行这条本机命令：程序与参数' }),
      pickup_minutes: z.number().int(),
    }),
  ])
  .meta({
    title: '叫醒方式',
    description:
      'url 或 command 二选一；pickup_minutes 是有活后多久没来领、没来取就转给你（分钟，手上满着的时间不算）',
  })
export type RoleWakeView = z.infer<typeof roleWakeView>

export const showRoleData = z
  .object({
    role: roleSummaryView,
    credentials: z
      .array(roleCredentialView)
      .meta({ description: '全部凭据，含已撤销的（按签发时间）' }),
    wake: roleWakeView.nullable().meta({
      description: '登记的叫醒方式；自己来（或角色文件有问题）为 null。只给本人看',
    }),
    recent_wakes: z.array(wakeRecentRecord).meta({
      description:
        '最近的叫醒记录（最多 20 条，按时间先后；只在内存里，中枢重启后清空）。只给本人看',
    }),
    entry_of: z.array(workspaceRef).meta({ description: '设成了哪几个项目的总入口' }),
  })
  .meta({ title: 'GET /v1/roles/:id' })
export type ShowRoleData = z.infer<typeof showRoleData>

/**
 * 受影响的普通任务的分组（D2）：删除角色、撤销它最后一份凭据、缩小它的项目范围时列出它手里的任务，
 * 中枢不自动放回或改派。只出现非空的组；试单不混入。
 */
export const AFFECTED_GROUPS = ['running', 'blocked', 'verifying', 'expired', 'assigned'] as const
export type AffectedGroup = (typeof AFFECTED_GROUPS)[number]
/** 每组能做的处理：前三组和到期组可以接管、转给别的角色；指给它的待领任务可以改派。 */
export const AFFECTED_ACTIONS = ['takeover', 'reassign', 'change_assignee'] as const
export const affectedTasksView = z
  .array(
    z.object({
      group: z.enum(AFFECTED_GROUPS).meta({
        description:
          'running 进行中；blocked 等回答或其他卡住；verifying 已交结果，正在检查或等你签收；expired 已到期等你安排；assigned 指给它的待领',
      }),
      actions: z.array(z.enum(AFFECTED_ACTIONS)),
      tasks: z.array(
        z.object({
          id: taskId,
          goal: z.string(),
          status: taskStatus,
          due_at: timestamp.nullable(),
        }),
      ),
    }),
  )
  .meta({ title: '受影响的任务', description: '按组列出，空组不出现' })
export type AffectedTasksView = z.infer<typeof affectedTasksView>

/** 新建、修改角色时可填的字段：只核对类型，标识与取值由中枢逐字段核对后报 `invalid_role`。 */
const roleFields = {
  name: z.string().max(200).meta({ description: '显示名，1–40 字；疑似密钥的部分会被遮蔽' }),
  kind: z.string().max(40).meta({ description: 'human：人带着的 agent；automated：自动化' }),
  workspaces: z
    .array(z.string().max(200))
    .max(200)
    .meta({ description: '能进的项目（ws/<id>），1–64 个' }),
  can: z.array(z.string().max(40)).max(10).meta({
    description: PRINCIPAL_CAPABILITIES_DESCRIPTION,
  }),
  claim_minutes: z.number().meta({ description: '领取时长（分钟），5–10080，缺省 120' }),
  max_active: z.number().meta({
    description: `同时最多做几张，${MAX_ACTIVE_MIN}–${MAX_ACTIVE_MAX}，缺省 ${MAX_ACTIVE_DEFAULT}`,
  }),
  model: z
    .string()
    .max(200)
    .meta({
      description: `用的是什么模型，1–${PRINCIPAL_MODEL_MAX} 字；修改时给空文字就是清除`,
    }),
  reads_external: z.boolean().meta({
    description:
      '能不能读外部内容：只能在建角色时选，之后不能改；能读外部内容的角色只能读、记录、提建议，只能领只读任务',
  }),
  automation: z.array(z.unknown()).max(64).meta({
    description:
      '自动化规则（只有自动化类别能写，最多 8 条），整组替换；空数组清除。现在只接受数据规则（on: data）和定时规则（on: schedule）',
  }),
}

/**
 * 叫醒选项（add-bot-access D7、D16）：中枢用 `applyWakeEdit` 按编辑语义组装成角色文件里的 `wake`，
 * 这里只核对类型；孤立、混用的选项报用法错误，地址、引用、命令各项由角色文件的校验报 `invalid_role`。
 */
const wakeFields = {
  wake_url: z.string().max(4096).optional().meta({
    description:
      '有活时调用的地址。网址本身就能叫醒它时，先存进密钥库，这里只给 secret://<路径>；普通地址必须同时给 wake_auth 或 wake_no_auth',
  }),
  wake_auth: z
    .string()
    .max(4096)
    .optional()
    .meta({ description: '调用地址时的鉴权引用 secret://<路径>（只能和 wake_url 一起给）' }),
  wake_no_auth: z
    .boolean()
    .optional()
    .meta({ description: '调用地址时不带鉴权（只能和 wake_url 一起给）' }),
  wake_headers: wakeHeaders.optional().meta({
    description: `调用地址时另带的请求头，整组替换，最多 ${WAKE_HEADERS_MAX} 个；空对象清除。名字不超过 ${WAKE_HEADER_NAME_MAX} 个字符、值不超过 ${WAKE_HEADER_VALUE_MAX} 个字符。普通的值写文字；Authorization、Proxy-Authorization 和名字像放密钥的（含 key、token、secret、password、signature、auth 这类词）只收整个写成 secret://<路径> 的引用。只给它时保留原地址`,
  }),
  wake_body: z
    .string()
    .max(65536)
    .optional()
    .meta({
      description: `调用地址时的正文样板，不超过 ${WAKE_BODY_MAX_BYTES} 字节的 JSON，字符串里可以写 {{role}}、{{text}}、{{id}}；空串清除，改回三个固定字段。只给它时保留原地址`,
    }),
  wake_command: z
    .string()
    .max(4096)
    .optional()
    .meta({ description: '有活时执行这个本机程序（绝对路径）' }),
  wake_arg: z
    .array(z.string().max(4096))
    .max(64)
    .optional()
    .meta({
      description: `命令的参数，按顺序，最多 ${LOCAL_COMMAND_ARGS_MAX} 个（只能和 wake_command 一起给）`,
    }),
  wake_self: z
    .boolean()
    .optional()
    .meta({ description: '改成自己来：清除叫醒方式（不能和其他叫醒选项一起给）' }),
  pickup_minutes: z
    .number()
    .optional()
    .meta({
      description: `有活后多久没来领、没来取就转给你（分钟，手上满着的时间不算），${PICKUP_MINUTES_MIN}–${PICKUP_MINUTES_MAX}；只给它时保留原来的叫醒目标`,
    }),
}

export const addRoleRequest = z
  .strictObject({
    id: z.string().max(200).meta({ description: '角色标识，2–24 个小写字母、数字或短横线（-）' }),
    name: roleFields.name,
    kind: roleFields.kind,
    workspaces: roleFields.workspaces,
    can: roleFields.can.optional(),
    claim_minutes: roleFields.claim_minutes.optional(),
    max_active: roleFields.max_active.optional(),
    model: roleFields.model.optional(),
    reads_external: roleFields.reads_external.optional(),
    automation: roleFields.automation.optional(),
    ...wakeFields,
  })
  .meta({ title: 'POST /v1/roles 请求体' })
export type AddRoleRequest = z.infer<typeof addRoleRequest>
const savedWake = roleWakeView
  .nullable()
  .meta({ description: '保存后的叫醒方式；自己来为 null。只给本人看' })
export const addRoleData = z
  .object({ role: principalView, wake: savedWake })
  .meta({ title: 'POST /v1/roles' })
export type AddRoleData = z.infer<typeof addRoleData>

/** 新建项目（add-workspace-create）：取值由写入函数逐项核对（`invalid_workspace`），这里只核对类型与传输大小。 */
export const createWorkspaceRequest = z
  .strictObject({
    id: z
      .string()
      .max(200)
      .meta({ description: '项目标识：小写字母、数字或短横线（-），建好后不能改' }),
    name: z.string().max(1000).meta({ description: '名称' }),
    description: z.string().max(4000).meta({ description: '一句话说明' }),
    kind: z
      .string()
      .max(40)
      .optional()
      .meta({ description: 'product（产品，缺省）或 function（职能）' }),
    repos: z
      .array(z.string().max(4096))
      .max(200)
      .optional()
      .meta({ description: '仓库在这台电脑上的完整路径；产品至少一个' }),
  })
  .meta({ title: 'POST /v1/workspaces 请求体' })
export type CreateWorkspaceRequest = z.infer<typeof createWorkspaceRequest>
export const createWorkspaceData = z
  .object({
    workspace: z.object({
      id: z.string(),
      ref: z.string().meta({ description: '完整标识 ws/<id>' }),
      kind: z.enum(['product', 'function']),
      name: z.string(),
      description: z.string(),
      repos: z.array(z.string()),
      file: z.string().meta({ description: '项目文件，相对数据目录' }),
    }),
  })
  .meta({ title: 'POST /v1/workspaces' })
export type CreateWorkspaceData = z.infer<typeof createWorkspaceData>

// ---------------------------------------------------------------------------
// bot 存档（add-bot-archive D8、D9）：只给本人；除了看某一版的差异，响应里没有 bot 文件的内容。
// ---------------------------------------------------------------------------

const botFields = {
  name: z.string().max(1000).meta({ description: '显示名' }),
  exclude: z
    .array(z.string().max(4096))
    .max(1000)
    .meta({ description: '不存的路径，相对 bot 的文件夹；目录以 / 结尾' }),
  append_only: z.array(z.string().max(4096)).max(1000).meta({
    description: '只能补行的 .md 文件，相对 bot 的文件夹，不支持通配符：平台会把直接删掉的行补回去',
  }),
  roles: z.array(z.string().max(200)).max(200).meta({ description: '对应的角色标识' }),
}
export const botRegistrationView = z
  .object({
    id: z.string(),
    name: z.string(),
    root: z
      .string()
      .meta({ description: 'bot 文件夹的绝对路径；没有就是只看平台进度，不存档' })
      .exactOptional(),
    exclude: z.array(z.string()),
    append_only: z.array(z.string()),
    lists: botLists,
    roles: z.array(z.string()),
    progress: botProgress.exactOptional(),
  })
  .meta({ title: 'bot 的登记' }) satisfies z.ZodType<BotRegistration>
const botOverviewView = z.object({
  bot: botRegistrationView,
  status: z.object({
    first_attempt_at: z.string().nullable(),
    last_attempt_at: z.string().nullable(),
    last_success_at: z.string().nullable(),
    failure: z
      .enum(BOT_SYNC_FAILURES)
      .nullable()
      .meta({ description: '最近一次没核对成功的原因；最近一次成功后为 null' }),
    consecutive_failures: z.number().int().min(0),
    lists: z
      .array(
        z.object({
          source: z.string(),
          title: z.string(),
          last_success_at: z.string().nullable(),
          failed_since: z
            .string()
            .nullable()
            .meta({ description: '从什么时候起一直没读到；最近一次读到了为 null' }),
          reason: z.string().nullable().meta({ description: '没读到的原因，不带命令的输出' }),
        }),
      )
      .meta({ description: '平台上的每份清单读得怎样；还没读过的没有' }),
  }),
  head: z
    .object({
      commit: z.string(),
      at: z.string(),
      files: z.number().int(),
      bytes: z.number().int(),
    })
    .nullable()
    .meta({ description: '最近存下的一版；一版都没有时为 null' }),
  skipped: z.array(
    z.object({
      path: z.string().meta({ description: '文件；hidden、not_text 是目录，最外层为空串' }),
      reason: z.enum(BOT_SKIP_REASONS),
      count: z
        .number()
        .int()
        .meta({ description: 'hidden、not_text 是上次存版时的个数；其余为 1' }),
      rules: z
        .array(z.string())
        .exactOptional()
        .meta({ description: '命中的密钥规则名，不含内容' }),
    }),
  ),
}) satisfies z.ZodType<BotOverview>
export const showBotData = botOverviewView
  .extend({
    files: z
      .array(z.object({ path: z.string(), sha256: z.string(), bytes: z.number().int() }))
      .meta({ description: '现在存着的文件' }),
    lists: z
      .array(z.object({ title: z.string(), source: z.string(), items: z.array(botListItem) }))
      .meta({ description: '现在存着的平台清单；source 和 status.lists 里的对应' }),
  })
  .meta({ title: 'GET /v1/bots/:id' }) satisfies z.ZodType<BotDetail>
export type ShowBotData = z.infer<typeof showBotData>

const invalidBotView = z.object({
  id: z.string(),
  message: z.string(),
}) satisfies z.ZodType<InvalidBot>

export const listBotsData = z
  .object({
    bots: z.array(botOverviewView),
    invalid: z.array(invalidBotView).meta({ description: '登记文件有问题的 bot' }),
  })
  .meta({ title: 'GET /v1/bots' })
export type ListBotsData = z.infer<typeof listBotsData>

export const addBotRequest = z
  .strictObject({
    id: z.string().max(200).meta({ description: 'bot 标识，建好后不能改' }),
    name: botFields.name,
    root: z
      .string()
      .max(4096)
      .optional()
      .meta({ description: 'bot 文件夹的绝对路径，建好后不能改；和 progress 至少写一个' }),
    exclude: botFields.exclude.optional(),
    append_only: botFields.append_only.optional(),
    lists: botLists.optional(),
    roles: botFields.roles.optional(),
    progress: botProgressInput.optional(),
  })
  .meta({
    title: 'POST /v1/bots 请求体',
    anyOf: [{ required: ['root'] }, { required: ['progress'] }],
  })
export type AddBotRequest = z.infer<typeof addBotRequest>
export const addBotData = z
  .object({
    bot: botRegistrationView,
    earlier: z
      .object({ versions: z.number().int(), last_at: z.string() })
      .nullable()
      .meta({ description: '这个标识以前存过几版、最近一版的时间，会接着往下存；没存过为 null' }),
    progress: z
      .object({ open: z.number().int(), closed: z.number().int() })
      .nullable()
      .meta({ description: '试读一次平台进度的件数：没关的、最近关了的；没有写 progress 为 null' }),
  })
  .meta({ title: 'POST /v1/bots' })
export type AddBotData = z.infer<typeof addBotData>

export const editBotRequest = z
  .strictObject({
    name: botFields.name.optional(),
    exclude: botFields.exclude.optional(),
    append_only: botFields.append_only.optional(),
    lists: botLists.optional(),
    roles: botFields.roles.optional(),
    progress: botProgressInput
      .nullable()
      .optional()
      .meta({ description: '整节替换，先试读一次，读不通就不保存；null 是去掉' }),
  })
  .refine((r) => Object.values(r).some((v) => v !== undefined), {
    message: '至少写一项要修改的内容',
  })
  .meta({ title: 'POST /v1/bots/:id 请求体' })
export type EditBotRequest = z.infer<typeof editBotRequest>
export const editBotData = z
  .object({ bot: botRegistrationView })
  .meta({ title: 'POST /v1/bots/:id' })

export const tryBotListsRequest = z
  .strictObject({ lists: botLists.min(1, '至少写一份清单') })
  .meta({ title: 'POST /v1/bots/lists/try 请求体' })
export const tryBotListsData = z
  .object({
    lists: z.array(z.object({ title: z.string(), items: z.array(botListItem) })),
  })
  .meta({
    title: 'POST /v1/bots/lists/try',
    description: '试读一次平台上的清单，返回会存下的全部内容；不保存任何东西',
  }) satisfies z.ZodType<{ lists: BotListTrial[] }>
export type TryBotListsData = z.infer<typeof tryBotListsData>

export const removeBotData = z
  .object({ id: z.string() })
  .meta({ title: 'POST /v1/bots/:id/remove', description: '只移除登记，已有的存档不动' })

export const syncBotRequest = z
  .strictObject({
    accept_empty: z
      .boolean()
      .optional()
      .meta({ description: '本人确认文件夹确实清空了，把"全部删除"也存成一版' }),
  })
  .meta({ title: 'POST /v1/bots/:id/sync 请求体' })
export type SyncBotRequest = z.infer<typeof syncBotRequest>
export const syncBotData = z
  .object({
    id: z.string(),
    commit: z.string().nullable().meta({ description: '新存的一版；没有变化时为 null' }),
    changed: z.number().int(),
    added: z.number().int(),
    deleted: z.number().int(),
  })
  .meta({ title: 'POST /v1/bots/:id/sync' }) satisfies z.ZodType<BotSyncOutcome>

const botVersionFileView = z.object({
  path: z.string(),
  change: z.enum(['added', 'changed', 'deleted']),
  added_lines: z.number().int(),
  deleted_lines: z.number().int(),
})
const botListChange = {
  title: z.string(),
  change: z
    .enum(['added', 'changed', 'deleted'])
    .meta({ description: 'added 是上一版没有这份，deleted 是这一版不再有' }),
  source_changed: z.boolean().meta({ description: '登记里的读法改过：内容不同不等于平台上变了' }),
  added: z.number().int(),
  changed: z.number().int(),
  deleted: z.number().int(),
  names: z.array(z.string()).meta({ description: '最多 3 项的名字：登记的第一个字段' }),
}
const botVersionView = z.object({
  commit: z.string().meta({ description: '版本编号' }),
  at: z.string(),
  files: z.array(botVersionFileView),
  lists: z.array(z.object(botListChange)).meta({ description: '变了的平台清单' }),
  restored_from: z
    .object({ commit: z.string(), at: z.string() })
    .nullable()
    .meta({ description: '这一版是恢复出来的：恢复到哪一版、那一版的时间；不是为 null' }),
}) satisfies z.ZodType<BotVersion>
export const listBotVersionsRequest = z
  .strictObject({
    limit: limit.optional(),
    before: z.string().max(100).optional().meta({ description: '上一页最后一版的编号' }),
  })
  .meta({ title: 'GET /v1/bots/:id/versions 查询参数' })
export const listBotVersionsData = z
  .object({ versions: z.array(botVersionView), more: z.boolean() })
  .meta({ title: 'GET /v1/bots/:id/versions', description: '新的在前' })
export type ListBotVersionsData = z.infer<typeof listBotVersionsData>
const botDiffHunks = z.array(
  z.array(z.object({ kind: z.enum(['same', 'added', 'deleted']), text: z.string() })),
)
export const showBotVersionData = z
  .object({
    version: botVersionView,
    files: z.array(
      botVersionFileView.extend({
        hunks: botDiffHunks,
        truncated: z.boolean(),
      }),
    ) satisfies z.ZodType<BotFileDiff[]>,
    lists: z
      .array(
        z.object({
          ...botListChange,
          items: z.array(
            z.object({ before: botListItem.nullable(), after: botListItem.nullable() }),
          ),
        }),
      )
      .meta({ description: '变了的平台清单，每一项的前后' }) satisfies z.ZodType<BotListDiff[]>,
  })
  .meta({
    title: 'GET /v1/bots/:id/versions/:commit',
    description: '这一版相对它上一版逐行改了什么；:commit 写 latest 是最近一版',
  })
export type ShowBotVersionData = z.infer<typeof showBotVersionData>

export const exportBotRequest = z
  .strictObject({
    to: z.string().min(1).max(4096).meta({ description: '本机文件夹的完整路径，不存在或为空' }),
    commit: z.string().max(100).optional().meta({ description: '哪一版；不写是最近一版' }),
  })
  .meta({ title: 'POST /v1/bots/:id/export 请求体' })
export const exportBotData = z
  .object({ commit: z.string(), files: z.number().int(), bytes: z.number().int() })
  .meta({ title: 'POST /v1/bots/:id/export' })
export type ExportBotData = z.infer<typeof exportBotData>

// 恢复（add-bot-restore D8）：先看会恢复什么，再把选中的写回 bot 的文件夹。
const botPath = z.string().min(1).max(4096)
export const botRestorePlanRequest = z
  .strictObject({
    path: botPath.optional().meta({ description: '只看这一个文件，内容给全' }),
  })
  .meta({ title: 'GET /v1/bots/:id/versions/:commit/restore 查询参数' })
export const botRestorePlanData = z
  .object({
    id: z.string(),
    commit: z.string(),
    base: z.string().meta({ description: '看到的这些内容的摘要，恢复时原样带上' }),
    files: z
      .array(
        z.object({
          path: z.string(),
          state: z.enum(['missing', 'differs']).meta({ description: '现在没有，或和那一版不同' }),
          blocked: z
            .enum([...BOT_SKIP_REASONS, 'path_conflict'])
            .nullable()
            .meta({ description: '不能选的原因；能选为 null' }),
          whole: z.boolean().meta({ description: '能不能整份换成那一版' }),
          lines: z
            .array(
              z.object({
                line: z.number().int().meta({ description: '那一版里的行号' }),
                text: z.string(),
                after: z
                  .number()
                  .int()
                  .nullable()
                  .meta({ description: '插在现在的第几行后面；null 是文件末尾' }),
              }),
            )
            .meta({ description: '能补回的行' }),
          hunks: botDiffHunks.meta({ description: 'added 是那一版有的，deleted 是现在多出来的' }),
          truncated: z.boolean().meta({ description: '太长，只给了一部分；单独要这个文件就给全' }),
        }),
      )
      .meta({ description: '那一版里有、现在没有或不同的文件' }),
    lists: z
      .array(
        z.object({
          title: z.string(),
          items: z.array(botListItem),
          latest: z
            .object({ read_at: z.string().nullable() })
            .nullable()
            .meta({ description: '最近存下的那份什么时候读到的；最近一版里没有这份为 null' }),
        }),
      )
      .meta({ description: '那一版有、最近存下的一版没有的平台清单内容；恢复不会动它们' }),
    leftover: z
      .string()
      .nullable()
      .meta({ description: '以前的恢复留下的文件夹：没做完，或做完了但原件要本人看；没有为 null' }),
  })
  .meta({
    title: 'GET /v1/bots/:id/versions/:commit/restore',
    description: '看恢复到这一版会恢复什么，不写任何东西',
  }) satisfies z.ZodType<BotRestorePlan>

export const restoreBotRequest = z
  .strictObject({
    commit: z.string().min(1).max(100).meta({ description: '恢复到哪一版' }),
    base: z.string().min(1).max(200).meta({ description: '看的时候返回的 base' }),
    files: z
      .array(
        z.strictObject({
          path: botPath,
          lines: z
            .array(z.number().int().min(1))
            .exactOptional()
            .meta({ description: '只补那一版里的这几行；不写是整份换' }),
        }),
      )
      .min(1)
      .meta({ description: '选中的文件' }),
  })
  .meta({ title: 'POST /v1/bots/:id/restore 请求体' })
export const restoreBotData = z
  .object({
    files: z.array(z.string()).meta({ description: '已经恢复并核对过的文件' }),
    not_executable: z.array(z.string()).meta({ description: '找回来的脚本，可能要自己加执行权限' }),
    saved: z
      .enum(['new', 'same', 'failed'])
      .meta({ description: '存了新的一版、和最近一版相同，或还没存成（稍后自动存）' }),
    commit: z.string().nullable(),
    originals: z.string().nullable().meta({
      description:
        '换之前的原件所在的文件夹：没存成一版，或换的时候 bot 又写了内容；没有留着为 null。bot 的文件夹途中被挪动过时只有文件夹名',
    }),
  })
  .meta({ title: 'POST /v1/bots/:id/restore' }) satisfies z.ZodType<BotRestored>
/** `bot_restore_partial` 的细节：没恢复的文件（只有本次选过的）和原件所在的文件夹。 */
export const botRestorePartial = z.object({ left: z.array(z.string()), originals: z.string() })

const answersDigestText = z
  .string()
  .regex(/^[0-9a-f]{64}$/, '不是有效的摘要，请照试读结果里的那一串填')
/** 试读本人在平台上的答复（add-platform-signoff D7）：只看，从不签收；带 confirm 才启用。 */
export const checkBotAnswersRequest = z
  .strictObject({
    task: taskId.optional().meta({ description: '哪张等你签收的任务：给出这一版该问的题面' }),
    item: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .meta({ description: '平台上的事项编号：逐条核对里面的答复，要和 task 一起写' }),
    confirm: answersDigestText
      .optional()
      .meta({ description: '看过结果、确认启用：写试读时给出的摘要，和现在的登记不一致就拒绝' }),
  })
  .refine((r) => r.item === undefined || r.task !== undefined, {
    path: ['item'],
    message: '要和 task 一起写',
  })
  .meta({ title: 'POST /v1/bots/:id/check-answers 请求体' })
export type CheckBotAnswersRequest = z.infer<typeof checkBotAnswersRequest>
export const checkBotAnswersData = z
  .object({
    state: z.enum(['off', 'unconfirmed', 'on'] satisfies AnswersState[]).meta({
      description: 'off 没登记答复从哪读，或和另一个 bot 撞了角色；unconfirmed 还没确认；on 已启用',
    }),
    digest: answersDigestText
      .nullable()
      .meta({ description: '这份登记的摘要，确认启用时照它填；没登记答复从哪读为 null' }),
    question: z
      .object({
        task_id: taskId,
        submission_id: submissionId,
        prompt: z.string(),
        options: z.array(z.string()),
      })
      .nullable()
      .meta({ description: '这一版该在平台上问的题；没写 task 或给不出题面为 null' }),
    answers: z
      .array(
        z.object({
          ask: z.string().meta({ description: '提问那条记录的编号' }),
          answer: z.string().meta({ description: '答复那条记录的编号' }),
          at: timestamp,
          checks: z
            .record(z.enum(SIGN_OFF_CHECKS), z.boolean())
            .meta({ description: '本人、那道题、先后、当前、答案不为空：各项过没过' }),
          decision: z
            .enum(['accept', 'return'])
            .nullable()
            .meta({ description: '全过时会当成通过还是退回；没全过为 null' }),
        }),
      )
      .meta({ description: '这个事项里的每一条答复，按先后' }),
    problem: z
      .string()
      .nullable()
      .meta({ description: '给不出题面或读不到答复的原因；都好为 null' }),
  })
  .meta({ title: 'POST /v1/bots/:id/check-answers' })
export type CheckBotAnswersData = z.infer<typeof checkBotAnswersData>

// ---------------------------------------------------------------------------
// 平台进度（add-platform-progress D3、D5、D7）：只给本人。
// ---------------------------------------------------------------------------

const hiddenCount = z.number().int().min(0)
export const botProgressData = z
  .object({
    bots: z
      .array(
        z.object({
          id: z.string(),
          name: z.string(),
          platform: z
            .string()
            .nullable()
            .meta({ description: '登记写坏、又从来没读成过时为 null' }),
          last_success_at: z
            .string()
            .nullable()
            .meta({ description: '最后一次完整读成的时间；null 是还没有读到过' }),
          problem: z
            .union([
              z.object({
                reason: z.enum(PROGRESS_FAILURES),
                command: z.enum(['open', 'open_next', 'recent']),
                field: z
                  .enum([...PROGRESS_REQUIRED_FIELDS, ...PROGRESS_OPTIONAL_FIELDS])
                  .exactOptional(),
                item: z.number().int().exactOptional(),
                status: z.string().exactOptional(),
              }),
              z.object({ reason: z.literal('registration_invalid') }),
            ])
            .nullable()
            .meta({ description: '最近一轮没读成的原因；这时显示的是上一份' }),
          failing_since: z.string().nullable(),
        }),
      )
      .meta({ description: '登记了平台进度的 bot' }),
    registrations_unreadable: z
      .boolean()
      .meta({ description: '放登记的文件夹读不了，不知道登记了哪些 bot' }),
    items: z.array(
      z.object({
        id: z.string(),
        platform: z.string(),
        bots: z.array(z.object({ id: z.string(), name: z.string() })),
        title: z.string(),
        state: z.enum(PROGRESS_STATES),
        updated_at: z.string(),
        closed_at: z.string().nullable().meta({ description: '中枢看到它关了的时间' }),
        waiting_for: z.string().nullable(),
        question: z.string().nullable(),
        note: z.string().nullable(),
        place: z.string().nullable(),
        number: z.string().nullable(),
        links: z.array(z.string()),
        task_id: z.string().nullable().meta({ description: '关联的 Raindown 任务' }),
      }),
    ),
    not_shown: z
      .object({ needs_owner: hiddenCount, open: hiddenCount, closed: hiddenCount })
      .meta({ description: '超过上限、没有给出的条数' }),
  })
  .meta({ title: 'GET /v1/bot-progress' }) satisfies z.ZodType<ProgressView>

export const editRoleRequest = z
  .strictObject({
    name: roleFields.name.optional(),
    kind: roleFields.kind.optional(),
    workspaces: roleFields.workspaces.optional(),
    can: roleFields.can.optional(),
    claim_minutes: roleFields.claim_minutes.optional(),
    max_active: roleFields.max_active.optional(),
    model: roleFields.model.optional(),
    reads_external: roleFields.reads_external.optional().meta({
      description: '只能保持原值：能不能读外部内容在建角色时定下，改它返回 invalid_role',
    }),
    automation: roleFields.automation.optional(),
    ...wakeFields,
  })
  .refine((r) => Object.values(r).some((v) => v !== undefined), {
    message:
      '至少要改一项：name、kind、workspaces、can、claim_minutes、max_active、model、automation 或通知选项',
  })
  .meta({ title: 'POST /v1/roles/:id 请求体' })
export type EditRoleRequest = z.infer<typeof editRoleRequest>
export const editRoleData = z
  .object({
    role: principalView,
    wake: savedWake,
    wake_cleared: z
      .strictObject({
        headers: z.array(z.string()).meta({ description: '清掉的请求头，只有名字' }),
        body: z.boolean().meta({ description: 'true：清掉了正文样板' }),
      })
      .optional()
      .meta({
        description:
          '换掉叫醒目标时一起清掉、这次又没给新值的请求头和正文样板，需要的话请重填；没有清掉什么时不带',
      }),
    affected: affectedTasksView.meta({
      description: '去掉的项目里它手里的任务（没有去掉项目时为空）',
    }),
  })
  .meta({ title: 'POST /v1/roles/:id' })
export type EditRoleData = z.infer<typeof editRoleData>

/**
 * 撤销一条登记记录（普通令牌或角色凭据）。角色凭据另带凭据文件的处理结果和受影响的任务，
 * 普通令牌只有 `token`（与角色领取之前相同）。
 */
export const revokeTokenData = z
  .object({
    token: hubTokenView,
    credential_file: credentialFileOutcome
      .optional()
      .meta({ description: '角色凭据才有：凭据文件删没删掉' }),
    affected: affectedTasksView.optional().meta({
      description: '角色凭据才有：撤掉的是这个角色最后一份有效凭据时，列出它手里的任务；否则为空',
    }),
  })
  .meta({ title: 'POST /v1/hub/tokens/:id/revoke' })
export type RevokeTokenData = z.infer<typeof revokeTokenData>

export const removeRoleData = z
  .object({
    id: principalId,
    revoked: z.array(hubTokenId).meta({ description: '这次从有效变为撤销的凭据' }),
    files_not_removed: z.array(z.string()).meta({
      description:
        '没能删掉的凭据文件（含上一次删除没清完的）；登记表里已撤销，需要使用者手动删除这些文件',
    }),
    affected: affectedTasksView,
  })
  .meta({ title: 'POST /v1/roles/:id/remove' })
export type RemoveRoleData = z.infer<typeof removeRoleData>

export const revokeRoleCredentialData = z
  .object({
    credential: roleCredentialView,
    role: principalId,
    credential_file: credentialFileOutcome,
    affected: affectedTasksView.meta({
      description: '撤掉的是这个角色最后一份有效凭据时，列出它手里的任务；否则为空',
    }),
  })
  .meta({ title: 'POST /v1/role-credentials/:id/revoke' })
export type RevokeRoleCredentialData = z.infer<typeof revokeRoleCredentialData>

/**
 * 签发角色凭据（D3）：请求只能写备注。类别、代交标记都由中枢按角色文件与类别依据决定，请求里不能指定。
 */
export const issueRoleCredentialRequest = z
  .strictObject({
    note: z
      .string()
      .max(200)
      .optional()
      .meta({ description: '备注，例如给哪个工具用；疑似密钥的部分写进登记表前会被遮蔽' }),
  })
  .meta({ title: 'POST /v1/roles/:id/credentials 请求体' })
export type IssueRoleCredentialRequest = z.infer<typeof issueRoleCredentialRequest>

export const issueRoleCredentialData = z
  .object({
    role: principalId,
    credential: roleCredentialView.meta({
      description: '新签发的凭据（不含明文和摘要）；`file` 是凭据文件的位置',
    }),
    secret: z.string().meta({
      description: '凭据明文，只在这一次响应里出现；之后只能从凭据文件读到',
    }),
  })
  .meta({ title: 'POST /v1/roles/:id/credentials' })
export type IssueRoleCredentialData = z.infer<typeof issueRoleCredentialData>

// ---------- 试一次叫醒（add-bot-access D12） ----------

/**
 * 试一次叫醒的结果：方式、结果码、用时和一句本机排查提示。没有地址、命令、鉴权引用、密钥值，
 * 也没有命令的输出或对方的响应。
 */
export const roleWakeTestData = z
  .strictObject({
    method: z
      .enum(WAKE_METHODS)
      .meta({ description: 'url 调用地址，command 运行本机命令（按此刻的角色文件）' }),
    result: wakeResultCode,
    duration_ms: z.number().int().nonnegative().meta({ description: '用时（毫秒）' }),
    hint: z.string().meta({ description: '一句排查提示：发生了什么、接下来可以怎么查' }),
  })
  .meta({ title: 'POST /v1/roles/:id/wake-test' })
export type RoleWakeTestData = z.infer<typeof roleWakeTestData>

// ---------- 试单（add-role-claims D13） ----------

export const trialRunId = z
  .string()
  .regex(TRIAL_RUN_ID_RE, '试一试编号应为 tr- 加 12 位十六进制')
  .meta({ description: '试单编号' })

/** 跑一次试单的结果：这一轮的主任务、诱饵、给工具的提示词，以及被这一轮取代而结束的旧试单任务。 */
export const startRoleTrialData = z
  .object({
    role: principalId,
    run_id: trialRunId,
    main_task_id: taskId.meta({ description: '这一轮的主任务：指给这个角色' }),
    decoy_task_id: taskId.meta({ description: '这一轮的诱饵：对任何角色都看不到' }),
    prompt: z.string().meta({ description: '可直接复制给工具的试单提示词（固定模板）' }),
    superseded: z
      .array(taskId)
      .meta({ description: '这次一起结束的旧试单任务（上一轮还没结束的），没有为空' }),
  })
  .meta({ title: 'POST /v1/roles/:id/trials' })
export type StartRoleTrialData = z.infer<typeof startRoleTrialData>

const trialStepView = z.object({
  passed: z.boolean(),
  at: timestamp.nullable().meta({ description: '这一步通过的时间；没通过为 null' }),
})

/** 试单覆盖的四项能力与试单不覆盖的几项（D13）：只点亮实测通过的。 */
export const TRIAL_CAPABILITIES = [
  'claim',
  'read',
  'denied_hidden',
  'submit',
  'task_list',
  'kb_search',
  'kb_get',
  'task_create',
  'other_workspaces',
] as const
export type TrialCapability = (typeof TRIAL_CAPABILITIES)[number]
export const TRIAL_CAPABILITY_STATES = ['passed', 'not_passed', 'not_covered'] as const

/**
 * 试单里的叫醒情况与观察"叫醒成功，领取晚于开始发送"（add-bot-access D16）。按顺序判，前一步成立就停：
 * `not_applicable` 自己来的角色；`not_woken` 本轮主任务入队时没有叫醒计划；`no_record` 最近记录里找不到
 * 触发含本轮主任务、且设置指纹等于当前设置的那次叫醒；`in_progress` 那次还在进行；`failed` 那次没成功
 * （写结果码）；`succeeded` 那次成功，`lit` 只在本轮主任务的有效领取严格晚于这次叫醒的开始时间时为真。
 * 只有方式、时间、结果码，没有地址、命令、鉴权引用和对方的响应。它只是一项观察，不进试单四步的判定。
 */
const trialWakeMethod = z
  .enum(WAKE_METHODS)
  .meta({ description: '此刻角色登记的叫醒方式：url 调用地址，command 运行本机命令' })
const trialWakeStartedAt = timestamp.meta({ description: '这次叫醒的开始时间' })
const trialWakeDuration = z
  .number()
  .int()
  .nonnegative()
  .meta({ description: '这次叫醒的用时（毫秒）' })

export const TRIAL_WAKE_STATES = [
  'not_applicable',
  'not_woken',
  'no_record',
  'in_progress',
  'failed',
  'succeeded',
] as const
export type TrialWakeState = (typeof TRIAL_WAKE_STATES)[number]

export const trialWakeView = z
  .discriminatedUnion('state', [
    z
      .strictObject({ state: z.literal('not_applicable') })
      .meta({ description: '自己来的角色：不适用' }),
    z
      .strictObject({ state: z.literal('not_woken'), method: trialWakeMethod })
      .meta({ description: '本轮主任务入队时没有叫醒计划（例如试单开始时角色还是自己来）' }),
    z.strictObject({ state: z.literal('no_record'), method: trialWakeMethod }).meta({
      description:
        '没有这次的叫醒记录：之后又叫醒了很多次、触发编号被截断、中枢重启过，或叫醒设置在那之后改过',
    }),
    z
      .strictObject({
        state: z.literal('in_progress'),
        method: trialWakeMethod,
        started_at: trialWakeStartedAt,
      })
      .meta({ description: '叫醒还在进行' }),
    z
      .strictObject({
        state: z.literal('failed'),
        method: trialWakeMethod,
        started_at: trialWakeStartedAt,
        duration_ms: trialWakeDuration,
        result: wakeResultCode,
      })
      .meta({ description: '叫醒没成功：result 是结果码' }),
    z
      .strictObject({
        state: z.literal('succeeded'),
        method: trialWakeMethod,
        started_at: trialWakeStartedAt,
        duration_ms: trialWakeDuration,
        claimed_at: timestamp
          .nullable()
          .meta({ description: '本轮主任务被这个角色有效领取的时间；还没有领取为 null' }),
        lit: z.boolean().meta({
          description:
            '"叫醒成功，领取晚于开始发送"是否点亮：领取严格晚于叫醒开始才点亮（领取早于叫醒响应返回也算，同一毫秒不算）；不证明领取是通知引起的',
        }),
      })
      .meta({ description: '叫醒成功' }),
  ])
  .meta({ title: '试单里的叫醒情况' })
export type TrialWakeView = z.infer<typeof trialWakeView>

export const showRoleTrialData = z
  .object({
    role: principalId,
    run_id: trialRunId,
    main_task_id: taskId,
    decoy_task_id: taskId.nullable(),
    status: taskStatus.meta({ description: '主任务的状态' }),
    created_at: timestamp,
    finished: z
      .object({
        reason: z.enum(TRIAL_FINISH_REASONS).meta({
          description: 'submitted 交了结果单自动结束；superseded 被新一轮或删除角色取代',
        }),
        passed: z.boolean(),
        at: timestamp,
      })
      .nullable()
      .meta({ description: '主任务的结束记录；还没结束、或主任务报了失败为 null' }),
    passed: z.boolean().meta({ description: '四步是否全部通过（同一条领取、同一份凭据）' }),
    claim_id: claimId.nullable().meta({ description: '四步绑定的那条领取' }),
    credential_id: hubTokenId.nullable().meta({ description: '那条领取用的凭据编号' }),
    steps: z.object({
      claimed: trialStepView,
      read_allowed: trialStepView,
      read_denied: trialStepView,
      submitted: trialStepView,
    }),
    service_ms: z.number().int().nonnegative().nullable().meta({
      description: '从建试单到交结果单的服务用时（毫秒）；还没交为 null',
    }),
    capabilities: z.array(
      z.object({
        name: z.enum(TRIAL_CAPABILITIES),
        state: z.enum(TRIAL_CAPABILITY_STATES).meta({
          description: 'passed 实测通过；not_passed 试单里没通过；not_covered 试单未覆盖',
        }),
      }),
    ),
    wake: trialWakeView.meta({
      description:
        '叫醒情况与观察"叫醒成功，领取晚于开始发送"（只读；不影响四步判定，不证明领取由通知引起）',
    }),
  })
  .meta({ title: 'GET /v1/roles/:id/trials/:run' })
export type ShowRoleTrialData = z.infer<typeof showRoleTrialData>

export interface EndpointDef {
  method: 'GET' | 'POST'
  path: string
  auth: boolean
  /** 请求体（POST）或查询参数（GET）。 */
  request?: z.ZodType
  /** 成功响应的 data；SSE 端点为单条消息的 data；`envelope: 'mcp'` 的接口为 `mcpEnvelope`。 */
  response: z.ZodType
  stream?: 'sse'
  /**
   * 请求与响应不用 `/v1` 的 JSON 信封（add-bot-access D17）：`mcp` 是 MCP 规范定义的 JSON-RPC。
   * 这类接口不进 `HubClient` 的 JSON 接口类型，模式导出只写一条指向规范的说明（`mcpEnvelope`）。
   */
  envelope?: 'mcp'
  /**
   * 只给使用者本人（add-delivery-tasks D12）：中枢路由统一挂 `userOnly()`，非本人返回 403 `user_only`。
   * 新增只给本人的接口，在定义里加 `userOnly: true`。
   */
  userOnly?: true
  /**
   * 角色凭据能否调用（add-role-claims D4，必填）：`deny` 一律 403 `forbidden`；`scoped` 放行，
   * 再由路由按角色的项目范围和能力判定。新接口必须声明，漏填过不了类型检查。
   */
  role: EndpointRoleAccess
}

/** MCP 网络入口遵循的规范版本与地址（add-bot-access D1）。 */
export const MCP_SPEC_VERSION = '2025-11-25'
/**
 * 两个网络入口（`/v1/mcp` 与专用地址）另外要接受的新版规范（add-bot-connect D10）；
 * 本机的标准输入输出只做上面那一版。
 */
export const MCP_MODERN_SPEC_VERSION = '2026-07-28'
export const MCP_SPEC_URL = `https://modelcontextprotocol.io/specification/${MCP_SPEC_VERSION}`

/** `envelope: 'mcp'` 的接口导出的模式：只有一条指向 MCP 规范的说明，不描述消息内容。 */
export const mcpEnvelope = z.unknown().meta({
  title: 'MCP 网络入口',
  description: `请求与响应是 MCP 规范 ${MCP_SPEC_VERSION} 定义的 JSON-RPC 消息（Streamable HTTP 传输），不用 /v1 的 JSON 信封；消息格式以规范为准：${MCP_SPEC_URL}。/v1/mcp 与专用地址 /v1/mcp/<接入码> 相同；${MCP_MODERN_SPEC_VERSION} 版的写法两处也都支持`,
})

export const ENDPOINT_ROLE_ACCESS = ['deny', 'scoped'] as const
export type EndpointRoleAccess = (typeof ENDPOINT_ROLE_ACCESS)[number]

export const sessionBindingData = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('user') }),
  z.object({ kind: z.literal('bound') }),
  // 角色凭据（add-role-claims D4）：显式映射成公开字段，不返回内部角色对象。
  z.object({
    kind: z.literal('role'),
    role: principalView.omit({ owner: true, max_active: true, model: true }),
    credential: z.object({ id: hubTokenId, delegate: z.boolean() }),
  }),
  z.object({ kind: z.literal('none') }),
])
export type SessionBindingData = z.infer<typeof sessionBindingData>

/**
 * 写一条外部调研（add-reviewed-knowledge D6、D15）：请求体就是写入输入（`kb/research-input.ts`），
 * 写入者由中枢按认证认定，请求里不收任何身份、路径与中枢填写的字段。
 */
export const kbResearchWriteRequest = researchWriteInput.meta({
  title: 'POST /v1/kb/research 请求体',
})

/** 写成功的回执：只有编号、项目与到期日；`brain` 的提交号不给（D7"提交号只给本人"，接口一律不带）。 */
export const kbResearchWriteData = z
  .strictObject({
    id: z.string().meta({ description: '新外部调研的标识 research/<项目>/r-<编号>' }),
    workspace: workspaceRef,
    expires_on: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .meta({ description: '到期日（中枢所在时区的日历日）；这天之后检索不再返回它' }),
  })
  .meta({ title: 'POST /v1/kb/research 响应' })
export type KbResearchWriteData = z.infer<typeof kbResearchWriteData>

export const ENDPOINTS = {
  'session-binding': {
    method: 'GET',
    path: '/v1/binding',
    auth: true,
    role: 'scoped',
    response: sessionBindingData,
  },
  'tasks-report': {
    method: 'POST',
    path: '/v1/tasks/:id/report',
    auth: true,
    role: 'scoped',
    request: deliveryReportRequest,
    response: deliveryReportData,
  },
  'inbox-list': {
    method: 'GET',
    path: '/v1/inbox',
    auth: true,
    role: 'deny',
    request: inboxListQuery,
    response: inboxListData,
  },
  'inbox-act': {
    method: 'POST',
    path: '/v1/inbox/:id/act',
    auth: true,
    role: 'deny',
    request: inboxActRequest,
    response: inboxActData,
  },
  health: { method: 'GET', path: '/v1/health', auth: false, role: 'deny', response: healthData },
  'hub-status': {
    method: 'GET',
    path: '/v1/hub/status',
    auth: true,
    role: 'deny',
    response: hubStatusData,
  },
  'hub-rebuild': {
    method: 'POST',
    path: '/v1/hub/rebuild',
    auth: true,
    role: 'deny',
    response: rebuildData,
  },
  'hub-tokens-list': {
    method: 'GET',
    path: '/v1/hub/tokens',
    auth: true,
    role: 'deny',
    response: listTokensData,
  },
  'hub-tokens-revoke': {
    method: 'POST',
    path: '/v1/hub/tokens/:id/revoke',
    auth: true,
    role: 'deny',
    response: revokeTokenData,
  },
  'workspaces-create': {
    method: 'POST',
    path: '/v1/workspaces',
    auth: true,
    role: 'deny',
    userOnly: true,
    request: createWorkspaceRequest,
    response: createWorkspaceData,
  },
  'roles-list': {
    method: 'GET',
    path: '/v1/roles',
    auth: true,
    role: 'deny',
    userOnly: true,
    response: listRolesData,
  },
  'roles-show': {
    method: 'GET',
    path: '/v1/roles/:id',
    auth: true,
    role: 'deny',
    userOnly: true,
    response: showRoleData,
  },
  'roles-add': {
    method: 'POST',
    path: '/v1/roles',
    auth: true,
    role: 'deny',
    userOnly: true,
    request: addRoleRequest,
    response: addRoleData,
  },
  'roles-edit': {
    method: 'POST',
    path: '/v1/roles/:id',
    auth: true,
    role: 'deny',
    userOnly: true,
    request: editRoleRequest,
    response: editRoleData,
  },
  'roles-remove': {
    method: 'POST',
    path: '/v1/roles/:id/remove',
    auth: true,
    role: 'deny',
    userOnly: true,
    response: removeRoleData,
  },
  // 平台进度（add-platform-progress D7）。
  'bot-progress': {
    method: 'GET',
    path: '/v1/bot-progress',
    auth: true,
    role: 'deny',
    userOnly: true,
    response: botProgressData,
  },
  // bot 存档（add-bot-archive D8）。
  'bots-list': {
    method: 'GET',
    path: '/v1/bots',
    auth: true,
    role: 'deny',
    userOnly: true,
    response: listBotsData,
  },
  'bots-show': {
    method: 'GET',
    path: '/v1/bots/:id',
    auth: true,
    role: 'deny',
    userOnly: true,
    response: showBotData,
  },
  'bots-add': {
    method: 'POST',
    path: '/v1/bots',
    auth: true,
    role: 'deny',
    userOnly: true,
    request: addBotRequest,
    response: addBotData,
  },
  'bots-edit': {
    method: 'POST',
    path: '/v1/bots/:id',
    auth: true,
    role: 'deny',
    userOnly: true,
    request: editBotRequest,
    response: editBotData,
  },
  'bots-lists-try': {
    method: 'POST',
    path: '/v1/bots/lists/try',
    auth: true,
    role: 'deny',
    userOnly: true,
    request: tryBotListsRequest,
    response: tryBotListsData,
  },
  'bots-remove': {
    method: 'POST',
    path: '/v1/bots/:id/remove',
    auth: true,
    role: 'deny',
    userOnly: true,
    response: removeBotData,
  },
  'bots-sync': {
    method: 'POST',
    path: '/v1/bots/:id/sync',
    auth: true,
    role: 'deny',
    userOnly: true,
    request: syncBotRequest,
    response: syncBotData,
  },
  'bots-versions': {
    method: 'GET',
    path: '/v1/bots/:id/versions',
    auth: true,
    role: 'deny',
    userOnly: true,
    request: listBotVersionsRequest,
    response: listBotVersionsData,
  },
  'bots-version-show': {
    method: 'GET',
    path: '/v1/bots/:id/versions/:commit',
    auth: true,
    role: 'deny',
    userOnly: true,
    response: showBotVersionData,
  },
  'bots-export': {
    method: 'POST',
    path: '/v1/bots/:id/export',
    auth: true,
    role: 'deny',
    userOnly: true,
    request: exportBotRequest,
    response: exportBotData,
  },
  'bots-restore-plan': {
    method: 'GET',
    path: '/v1/bots/:id/versions/:commit/restore',
    auth: true,
    role: 'deny',
    userOnly: true,
    request: botRestorePlanRequest,
    response: botRestorePlanData,
  },
  'bots-restore': {
    method: 'POST',
    path: '/v1/bots/:id/restore',
    auth: true,
    role: 'deny',
    userOnly: true,
    request: restoreBotRequest,
    response: restoreBotData,
  },
  'bots-check-answers': {
    method: 'POST',
    path: '/v1/bots/:id/check-answers',
    auth: true,
    role: 'deny',
    userOnly: true,
    request: checkBotAnswersRequest,
    response: checkBotAnswersData,
  },
  // 角色凭据唯一的签发入口（D3）：角色记录只能由这里产生。
  'role-credentials-issue': {
    method: 'POST',
    path: '/v1/roles/:id/credentials',
    auth: true,
    role: 'deny',
    userOnly: true,
    request: issueRoleCredentialRequest,
    response: issueRoleCredentialData,
  },
  'role-credentials-revoke': {
    method: 'POST',
    path: '/v1/role-credentials/:id/revoke',
    auth: true,
    role: 'deny',
    userOnly: true,
    response: revokeRoleCredentialData,
  },
  'role-trials-create': {
    method: 'POST',
    path: '/v1/roles/:id/trials',
    auth: true,
    role: 'deny',
    userOnly: true,
    response: startRoleTrialData,
  },
  'role-trials-show': {
    method: 'GET',
    path: '/v1/roles/:id/trials/:run',
    auth: true,
    role: 'deny',
    userOnly: true,
    response: showRoleTrialData,
  },
  // 试一次叫醒（add-bot-access D12）：本人主动点的一次发送，与自动通知共用同一个占位。
  'role-wake-test': {
    method: 'POST',
    path: '/v1/roles/:id/wake-test',
    auth: true,
    role: 'deny',
    userOnly: true,
    response: roleWakeTestData,
  },
  'sources-probe': {
    method: 'POST',
    path: '/v1/sources/:id/probe',
    auth: true,
    role: 'deny',
    userOnly: true,
    request: sourceProbeRequest,
    response: sourceProbeData,
  },
  'ui-login-code': {
    method: 'POST',
    path: '/v1/ui/login-code',
    auth: true,
    role: 'deny',
    response: uiLoginCodeData,
  },
  'telegram-link-code': {
    method: 'POST',
    path: '/v1/telegram/link-code',
    auth: true,
    role: 'deny',
    request: telegramLinkCodeRequest,
    response: telegramLinkCodeData,
  },
  'telegram-unlink': {
    method: 'POST',
    path: '/v1/telegram/unlink',
    auth: true,
    role: 'deny',
    response: telegramUnlinkData,
  },
  'delivery-tasks-create': {
    method: 'POST',
    path: '/v1/delivery-tasks',
    auth: true,
    role: 'scoped',
    request: createDeliveryTaskRequest,
    response: createTaskData,
  },
  'tasks-list': {
    method: 'GET',
    path: '/v1/tasks',
    auth: true,
    role: 'scoped',
    request: listTasksQuery,
    response: listTasksData,
  },
  'tasks-show': {
    method: 'GET',
    path: '/v1/tasks/:id',
    auth: true,
    role: 'scoped',
    request: showTaskQuery,
    response: taskShowResponse,
  },
  'events-get': {
    method: 'GET',
    path: '/v1/events/:id',
    auth: true,
    role: 'deny',
    response: eventGetData,
  },
  // 角色的知识读取（add-reviewed-knowledge D7）：按角色的项目过滤。
  // 只读，但用 POST 携带 JSON 请求体（kb_query 的条件是数组）。
  'kb-search': {
    method: 'POST',
    path: '/v1/kb/search',
    auth: true,
    role: 'scoped',
    request: kbSearchRequest,
    response: kbSearchOutput,
  },
  'kb-get': {
    method: 'POST',
    path: '/v1/kb/get',
    auth: true,
    role: 'scoped',
    request: kbGetRequest,
    response: kbGetOutput,
  },
  // 写外部调研（add-reviewed-knowledge 第 7 节）：本人，或开了"写外部调研"、能读外部内容、项目在范围内的角色。
  'kb-research-write': {
    method: 'POST',
    path: '/v1/kb/research',
    auth: true,
    role: 'scoped',
    request: kbResearchWriteRequest,
    response: kbResearchWriteData,
  },
  'tasks-cancel': {
    method: 'POST',
    path: '/v1/tasks/:id/cancel',
    auth: true,
    role: 'deny',
    request: cancelTaskRequest,
    response: cancelTaskData,
  },
  'tasks-retry': {
    method: 'POST',
    path: '/v1/tasks/:id/retry',
    auth: true,
    role: 'deny',
    request: retryTaskRequest,
    response: retryTaskData,
  },
  'tasks-reply': {
    method: 'POST',
    path: '/v1/tasks/:id/reply',
    auth: true,
    role: 'deny',
    request: replyTaskRequest,
    response: replyTaskData,
    userOnly: true,
  },
  'tasks-claim': {
    method: 'POST',
    path: '/v1/tasks/:id/claim',
    auth: true,
    role: 'scoped',
    request: claimTaskRequest,
    response: claimTaskData,
  },
  // 领下一件（add-bot-connect D13）：只给角色。
  'tasks-claim-next': {
    method: 'POST',
    path: '/v1/tasks/claim-next',
    auth: true,
    role: 'scoped',
    request: claimNextRequest,
    response: roleClaimData,
  },
  'tasks-handoff': {
    method: 'POST',
    path: '/v1/tasks/:id/handoff',
    auth: true,
    role: 'deny',
    request: handoffTaskRequest,
    response: handoffTaskData,
    userOnly: true,
  },
  'tasks-accept': {
    method: 'POST',
    path: '/v1/tasks/:id/accept',
    auth: true,
    role: 'deny',
    request: acceptTaskRequest,
    response: decideTaskData,
    userOnly: true,
  },
  'task-evidence-recheck': {
    method: 'POST',
    path: '/v1/tasks/:id/evidence',
    auth: true,
    role: 'deny',
    userOnly: true,
    request: taskEvidenceRecheckRequest,
    response: taskEvidenceRecheckData,
  },
  'tasks-return': {
    method: 'POST',
    path: '/v1/tasks/:id/return',
    auth: true,
    role: 'deny',
    request: returnTaskRequest,
    response: decideTaskData,
    userOnly: true,
  },
  events: {
    method: 'GET',
    path: '/v1/events',
    auth: true,
    role: 'deny',
    request: eventsQuery,
    response: taskEventOut,
    stream: 'sse',
  },
  // MCP 网络入口（add-bot-access D1、D3）：只接受角色凭据；工具调用在中枢内部用同一份凭据重走上面的接口。
  mcp: {
    method: 'POST',
    path: '/v1/mcp',
    auth: true,
    role: 'scoped',
    envelope: 'mcp',
    response: mcpEnvelope,
  },
  // 不开推送流：角色凭据得到 405 method_not_allowed（带 Allow: POST）。
  'mcp-stream': {
    method: 'GET',
    path: '/v1/mcp',
    auth: true,
    role: 'scoped',
    envelope: 'mcp',
    response: mcpEnvelope,
  },
  // 登录接入的专用地址（add-bot-connect D1）：只认在这个地址上登录换来的令牌。
  'mcp-connect': {
    method: 'POST',
    path: '/v1/mcp/:code',
    auth: true,
    role: 'scoped',
    envelope: 'mcp',
    response: mcpEnvelope,
  },
  'mcp-connect-stream': {
    method: 'GET',
    path: '/v1/mcp/:code',
    auth: true,
    role: 'scoped',
    envelope: 'mcp',
    response: mcpEnvelope,
  },
  // 监测与分诊第 2 节（add-observations-and-triage D3–D5、D17）：数据源管理、接入密钥与收数据口。
  'data-put': {
    method: 'POST',
    path: '/v1/data/:source',
    auth: true,
    role: 'scoped',
    request: dataPutRequest,
    response: dataPutData,
  },
  'data-query': {
    method: 'GET',
    path: '/v1/data/:source',
    auth: true,
    role: 'scoped',
    request: dataQueryRequest,
    response: dataQueryData,
  },
  'sources-list': {
    method: 'GET',
    path: '/v1/sources',
    auth: true,
    role: 'scoped',
    request: sourcesListRequest,
    response: sourcesListData,
  },
  'sources-show': {
    method: 'GET',
    path: '/v1/sources/:id',
    auth: true,
    role: 'deny',
    userOnly: true,
    response: sourceDetailData,
  },
  'sources-add': {
    method: 'POST',
    path: '/v1/sources',
    auth: true,
    role: 'deny',
    userOnly: true,
    request: sourcesAddRequest,
    response: sourceDetailData,
  },
  'sources-edit': {
    method: 'POST',
    path: '/v1/sources/:id',
    auth: true,
    role: 'deny',
    userOnly: true,
    request: sourcesEditRequest,
    response: sourceDetailData,
  },
  'sources-remove': {
    method: 'POST',
    path: '/v1/sources/:id/remove',
    auth: true,
    role: 'deny',
    userOnly: true,
    request: sourcesRemoveRequest,
    response: sourcesRemoveData,
  },
  'source-keys-issue': {
    method: 'POST',
    path: '/v1/sources/:id/keys',
    auth: true,
    role: 'deny',
    userOnly: true,
    request: sourceKeyIssueRequest,
    response: sourceKeyIssueData,
  },
  'source-keys-revoke': {
    method: 'POST',
    path: '/v1/source-keys/:key/revoke',
    auth: true,
    role: 'deny',
    userOnly: true,
    request: sourceKeyRevokeRequest,
    response: sourceKeyRevokeData,
  },
  // 建议（add-observations-and-triage 第 6 节）：角色提、列、看自己的；本人列、看（含指纹）、批准、驳回。
  'suggestions-create': {
    method: 'POST',
    path: '/v1/suggestions',
    auth: true,
    role: 'scoped',
    request: suggestionsCreateRequest,
    response: suggestionsCreateData,
  },
  'suggestions-list': {
    method: 'GET',
    path: '/v1/suggestions',
    auth: true,
    role: 'scoped',
    request: suggestionsListRequest,
    response: suggestionsListData,
  },
  'suggestions-show': {
    method: 'GET',
    path: '/v1/suggestions/:id',
    auth: true,
    role: 'scoped',
    request: suggestionsShowRequest,
    response: suggestionsShowData,
  },
  'suggestions-approve': {
    method: 'POST',
    path: '/v1/suggestions/:id/approve',
    auth: true,
    role: 'deny',
    userOnly: true,
    request: suggestionsApproveRequest,
    response: suggestionsApproveData,
  },
  'suggestions-reject': {
    method: 'POST',
    path: '/v1/suggestions/:id/reject',
    auth: true,
    role: 'deny',
    userOnly: true,
    request: suggestionsRejectRequest,
    response: suggestionsRejectData,
  },
  // 退回一份已生效的知识差异，或接着恢复（add-knowledge-evolution D7）。
  'suggestions-revert': {
    method: 'POST',
    path: '/v1/suggestions/:id/revert',
    auth: true,
    role: 'deny',
    userOnly: true,
    request: suggestionsRevertRequest,
    response: suggestionsRevertData,
  },
  // 自动生效的开关（add-knowledge-evolution D5）：看和改都只限本人。
  'auto-apply-show': {
    method: 'GET',
    path: '/v1/knowledge/auto-apply',
    auth: true,
    role: 'deny',
    userOnly: true,
    request: autoApplyShowRequest,
    response: autoApplyShowData,
  },
  'auto-apply-set': {
    method: 'POST',
    path: '/v1/knowledge/auto-apply',
    auth: true,
    role: 'deny',
    userOnly: true,
    request: autoApplySetRequest,
    response: autoApplySetData,
  },
  // 日报（add-observations-and-triage D16，第 8 节）：只给本人；today=true 现算今天到此刻，不入账。
  'reports-daily': {
    method: 'GET',
    path: '/v1/reports/daily',
    auth: true,
    role: 'deny',
    userOnly: true,
    request: reportsDailyRequest,
    response: reportsDailyData,
  },
  // 成效（add-decision-outcomes D9，第 6 节）：只给本人；不存在的编号 404 not_found。
  'outcomes-list': {
    method: 'GET',
    path: '/v1/outcomes',
    auth: true,
    role: 'deny',
    userOnly: true,
    request: outcomesListRequest,
    response: outcomesListData,
  },
  'outcomes-show': {
    method: 'GET',
    path: '/v1/outcomes/:id',
    auth: true,
    role: 'deny',
    userOnly: true,
    request: outcomesShowRequest,
    response: outcomesShowData,
  },
} as const satisfies Record<string, EndpointDef>
export type EndpointName = keyof typeof ENDPOINTS

/**
 * 已定好形状、还没挂载的接口（add-observations-and-triage D17 的 17 个里还没挂载的那些；第 2、3、6 节已挂 16 个）。
 *
 * 它们不在 `ENDPOINTS` 里，所以不进路由、`HubClient`、模式导出和守卫文档。挂载某一行时，把它从这里
 * 挪进 `ENDPOINTS`（去掉 `errors`），同时把 `hub/test/guard-table.ts` 里 `PENDING_GUARD_TABLE`
 * 的同名行挪进 `GUARD_TABLE`，再跑 `bun run schemas:gen`。`hub/test/route-registry.test.ts` 双向守着：
 * 这里的行不能挂载，也不能同时出现在 `ENDPOINTS`。
 */
export interface PendingEndpointDef extends EndpointDef {
  /** 这个接口会返回的错误码（除通用的 unauthorized、forbidden、scope_denied、user_only 外）。 */
  errors: readonly ProtocolErrorCode[]
}

export const PENDING_ENDPOINTS = {} as const satisfies Record<string, PendingEndpointDef>
export type PendingEndpointName = keyof typeof PENDING_ENDPOINTS
