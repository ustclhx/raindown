import { z } from 'zod'
import { chatSeen, reportId } from '../chat/schema.ts'
import { HubClient } from '../daemon/client.ts'
import { CHECKERS, findChecker } from '../deliverables/checkers.ts'
import { observationWords } from '../deliverables/schema.ts'
import {
  AUTO_ACCEPTED_TEXT,
  AWAITING_EVIDENCE_TEXT,
  AWAITING_REVIEW_TEXT,
  autoProgressText,
  expectsOwner,
  isSelfClosing,
  NO_SIGN_OFF_TEXT,
  RETURN_UNASSIGNED_TEXT,
  resumedText,
  SELF_CLOSING_TEXT,
  signOffReason,
  signOffText,
  taskAssignee,
} from '../ledger/auto-accept.ts'
import { taskId } from '../ledger/common.ts'
import {
  type CheckResult,
  type ClaimView,
  claimId,
  DECISION_TEXT_MAX,
  docWords,
  formatEvidenceRef,
  HANDOFF_MODES,
  HANDOFF_NOTE_MAX,
  KNOWLEDGE_PROBLEM_TEXT,
  type NormalizedField,
  SUBMISSION_IDEMPOTENCY_KEY_MAX,
  type SubmissionKnowledge,
  type SubmissionView,
  submissionId,
} from '../ledger/delivery.ts'
import type { EventOf } from '../ledger/events.ts'
import { EVIDENCE_ACK_TEXT, evidenceOutcomeText } from '../ledger/evidence.ts'
import type { PlatformSignOffProblem, PlatformSignOffStatus } from '../ledger/platform-signoff.ts'
import {
  type AcceptTaskRequest,
  acceptTaskRequest,
  type ClaimTaskData,
  type CreateDeliveryTaskRequest,
  type CreateTaskData,
  createDeliveryTaskRequest,
  type HandoffTaskRequest,
  type RoleClaimData,
  type RoleCreateTaskData,
  type ShowTaskData,
  type TaskDeliveryDetail,
} from '../ledger/protocol.ts'
import type { TaskStage } from '../ledger/stage.ts'
import { isTerminalStatus, type TaskView } from '../ledger/task.ts'
import { rulesOf } from '../ledger/task-rules.ts'
import { principalId } from '../principals/types.ts'
import { fail, type Result } from '../result.ts'
import { roleSessionOf } from './binding.ts'
import { defineOperation, type OpContext, requireUser } from './operation.ts'

/**
 * 交付任务的操作（add-delivery-tasks D13）：建任务、领取、签收、退回。
 * 权限与格式都以中枢为准：建任务、领取使用者本人和角色都可以（中枢按身份判），
 * 签收、退回和换手只给本人（`userOnly`），MCP 不提供。交结果单走 `raindown_report`。
 */

const client = (ctx: OpContext) => new HubClient(ctx)

/**
 * 任务状态的中文说明（人读输出用，`--json` 保持原样），网页共用。`verifying` 可能在等中枢查、也可能在等使用者：
 * 手里没有阶段时只写"已交结果"；有阶段的用 `taskStatusText`。
 */
export const TASK_STATUS_LABEL: Record<TaskView['status'], string> = {
  queued: '排队中',
  running: '进行中',
  blocked: '卡住了',
  verifying: '已交结果',
  done: '已完成',
  failed: '失败',
  cancelled: '已取消',
}

/** 状态的说法：自动完成与本人签收分开写；还在核规范、只在等中枢查完的不写"等验收"。列表与详情共用。 */
export const taskStatusText = (task: {
  status: TaskView['status']
  stage?: TaskStage | null | undefined
  auto_accepted?: boolean | undefined
  reviewers?: readonly string[] | undefined
}): string =>
  autoProgressText(task) ??
  (task.status === 'verifying' && task.stage ? '等验收' : TASK_STATUS_LABEL[task.status])

const head = (task: TaskView) =>
  `${task.id} — ${TASK_STATUS_LABEL[task.status]}\n目标：${task.contract.goal}\n项目：${task.workspace}`

/** 某个必填项没写或只有空白（只看是否存在，提示文字固定，不引用输入内容）。 */
const missing = (raw: unknown, key: string): boolean => {
  const value =
    raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>)[key] : undefined
  return value === undefined || (typeof value === 'string' && value.trim() === '')
}

const taskCreateInput = createDeliveryTaskRequest.extend({
  assignee: principalId.optional().meta({
    description: '指给的角色标识：指给它后其他角色不能领，你本人仍能领；要能进这个项目',
  }),
})

export const taskCreateDeliveryOp = defineOperation({
  name: 'task_create',
  opaqueInput: true,
  cli: 'task new',
  summary:
    '建一张交付任务：写清要做成什么，由人或角色领取、交结果单，检查都通过就自动完成；想亲自看过才算完成的加 --sign-off（字段 owner_sign_off）。用 assignee 指给某个角色后，其他角色不能领，你本人仍能领。',
  input: taskCreateInput,
  positional: ['goal'],
  // 指定技能：`--skill <名>`，可写多次（最多 3 个）。
  // 要亲自看：`--sign-off`（add-auto-accept D2）。
  cliFlags: { skills: 'skill', owner_sign_off: 'sign-off' },
  // 角色里只有总入口能建，替使用者交代的（add-conversation D9、add-playbook-flows F7）：指给名单里的某一个，
  // 或者按指定给它的一页做法开工，两样写一样（中枢核）；约定由中枢填，重发号必填。只读只有本人能选（D11）；要本人亲自看，角色只能要求、不能写成不要。
  roleInput: taskCreateInput
    .omit({ readonly: true, owner: true, deliverable: true, seen: true })
    .extend({
      owner_sign_off: z.literal(true).optional(),
      idempotency_key: z.string().min(1).max(SUBMISSION_IDEMPOTENCY_KEY_MAX),
    }),
  roleParams: {
    goal: '',
    workspace: '形如 ws/<id>',
    context: '知识条目 id、文件路径或网址',
    parent: '父任务编号',
    idempotency_key: '重发用同一个',
    skills: '',
    assignee: '和 playbook 只写一样',
    playbook: '做法的技能名',
  },
  // 角色会话按角色的响应模式解码（不含授权依据，幂等键是原键，add-role-claims D6、D9）。
  run: (
    input: CreateDeliveryTaskRequest,
    ctx,
  ): Promise<Result<CreateTaskData | RoleCreateTaskData>> =>
    roleSessionOf(ctx.binding)
      ? client(ctx).createRoleDeliveryTask(input)
      : client(ctx).request('delivery-tasks-create', input),
  human: (data) => {
    if ('run_id' in data)
      return `${data.created ? '已开始一次运行' : '这次运行之前已经开始过'}：${data.run_id}`
    // 角色看到的任务没有合同字段（只有角色会话会拿到，那里不用人读输出）。
    if (!('contract' in data.task)) return JSON.stringify(data, null, 2)
    const { task, created } = data as Extract<CreateTaskData, { task: unknown }>
    return [
      `${created ? '已建好交付任务' : '这张任务之前已经建过'}：${head(task)}`,
      `交付约定：${task.deliverable ? `${task.deliverable.spec.title}（${task.deliverable.name}）` : '—'}`,
      `交了之后：${signOffText(signOffReason(task.contract, task.deliverable))}`,
      task.status === 'queued' ? `领取：raindown task claim ${task.id}` : '',
    ]
      .filter(Boolean)
      .join('\n')
  },
})

export const taskClaimOp = defineOperation({
  name: 'task_claim',
  opaqueInput: true,
  cli: 'task claim',
  summary: '领取一张待领的交付任务；领取后交结果单时要写上领取编号',
  input: z.strictObject({
    id: taskId.optional().meta({ description: '任务编号；只有角色会话可以不写，表示领下一件' }),
  }),
  // 只有角色会话领得到对话（add-conversation D2）。
  roleInput: z.strictObject({ id: reportId.optional(), seen: chatSeen.optional() }),
  roleParams: { id: '', seen: '上次回执里的' },
  positional: ['id'],
  // 角色会话不写编号是领下一件，写了是领指定的或接手自己名下的（add-bot-connect D13）。说明没生成出来时
  // brief 为 null、带 task_id 与 brief_error：领取已经生效，这句话原样交给调用方，不改写。
  run: async (
    input: { id?: string; seen?: string },
    ctx,
  ): Promise<Result<ClaimTaskData | RoleClaimData>> => {
    if (roleSessionOf(ctx.binding)) {
      const { id, ...rest } = input
      return client(ctx).claimRoleTask(id, rest)
    }
    if (input.id === undefined) {
      return fail(
        'usage',
        'invalid_arguments',
        '领取要写任务编号：先用 raindown task list 找到它，再运行 raindown task claim <任务编号>',
        [{ field: 'id', code: 'missing_field', message: '要写任务编号' }],
      )
    }
    return client(ctx).request('tasks-claim', {}, input.id)
  },
  human: (data) => {
    if (!('task' in data)) return JSON.stringify(data, null, 2)
    const { task, claim, claimed } = data
    return [
      `${claimed ? '已领取' : '你已经领过这张任务'}：${head(task)}`,
      `领取编号：${claim.claim_id}`,
      `做完后把结果单写成 JSON 文件（含 id、claim_id、status: "ready"、summary、fields），用 raindown report --file 交上来。`,
    ].join('\n')
  },
})

/**
 * 签收的输入（命令行与操作共用）：中枢取证没通过时要另外确认（add-observations-and-triage D22）——
 * `--accept-unverified --evidence-attempt <n> --evidence-outcome <状态>`，两项都由使用者照 `task show`
 * 所见填写，命令行不替人读状态。三项要一起给。
 */
const taskAcceptInput = z
  .strictObject({
    id: taskId,
    submission_id: acceptTaskRequest.shape.submission_id,
    note: acceptTaskRequest.shape.note,
    accept_unverified: z.boolean().optional().meta({
      description: '中枢取证没通过（正在查、没通过、没测成）时仍然签收；要同时写第几次与状态',
    }),
    evidence_attempt: z.number().int().min(1).optional().meta({
      description: '确认的是第几次取证（照 task show 里"中枢取证"一行填）',
    }),
    evidence_outcome: z.enum(['pending', 'fail', 'unknown']).optional().meta({
      description:
        '确认时看到的取证状态：pending 正在查、fail 没通过、unknown 没测成（照 task show 填）',
    }),
  })
  .superRefine((v, ctx) => {
    const parts = [v.evidence_attempt, v.evidence_outcome]
    const any = v.accept_unverified === true || parts.some((p) => p !== undefined)
    if (any && (v.accept_unverified !== true || parts.some((p) => p === undefined))) {
      ctx.addIssue({
        code: 'custom',
        path: ['accept_unverified'],
        message:
          '确认签收没通过的取证要三项一起写：--accept-unverified --evidence-attempt <第几次> --evidence-outcome <状态>',
      })
    }
  })

export const taskAcceptOp = defineOperation({
  name: 'task_accept',
  opaqueInput: true,
  cli: 'task accept',
  summary:
    '签收交付任务的结果单（只限使用者本人，命令行和网页都可以）；提交编号从 task show 里取。中枢取证没通过时，照 task show 所见加 --accept-unverified --evidence-attempt <第几次> --evidence-outcome <状态>',
  input: taskAcceptInput,
  positional: ['id'],
  userOnly: true,
  inputHint: (raw) =>
    missing(raw, 'submission_id')
      ? '签收要写提交编号：先运行 raindown task show <任务编号> 查看结果单的提交编号，再加 --submission-id <提交编号>'
      : undefined,
  run: async (input: z.output<typeof taskAcceptInput>, ctx) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    const { id, accept_unverified, evidence_attempt, evidence_outcome, ...rest } = input
    const body: AcceptTaskRequest = {
      ...rest,
      ...(accept_unverified && evidence_attempt !== undefined && evidence_outcome !== undefined
        ? { evidence_ack: { attempt: evidence_attempt, outcome: evidence_outcome } }
        : {}),
    }
    return client(ctx).request('tasks-accept', body, id)
  },
  human: ({ task, submission }) =>
    [
      `已签收：${head(task)}`,
      `结果单 ${submission.submission_id}：${SUBMISSION_STATE_LABEL[submission.state]}${confirmation(
        submission.decision?.self_confirmed,
        submission.on_behalf_of === 'user',
      )}`,
    ].join('\n'),
})

export const taskReturnOp = defineOperation({
  name: 'task_return',
  opaqueInput: true,
  cli: 'task return',
  summary:
    '退回交付任务的结果单并写明原因（只限使用者本人，命令行和网页都可以）。还没签收的回到进行中，等补交；已经自动完成的回到待领，原来交的角色还能接就指给它，否则由你重新安排',
  input: z.strictObject({
    id: taskId,
    reason: z.string().trim().min(1).max(DECISION_TEXT_MAX).meta({ description: '退回原因' }),
    submission_id: submissionId,
  }),
  positional: ['id', 'reason'],
  userOnly: true,
  inputHint: (raw) =>
    [
      missing(raw, 'reason')
        ? '退回要写原因：原因写在任务编号后面，例如 raindown task return <任务编号> 缺少截图 --submission-id <提交编号>'
        : '',
      missing(raw, 'submission_id')
        ? '退回要写提交编号：先运行 raindown task show <任务编号> 查看结果单的提交编号，再加 --submission-id <提交编号>'
        : '',
    ]
      .filter(Boolean)
      .join('\n') || undefined,
  run: async (input: { id: string; reason: string; submission_id: string }, ctx) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    const { id, ...body } = input
    return client(ctx).request('tasks-return', body, id)
  },
  human: ({ task, submission, unassigned }) => {
    const assignee = taskAssignee(task)
    return [
      `已退回结果单 ${submission.submission_id}：${head(task)}`,
      unassigned === undefined
        ? '任务回到进行中，领取人改好后重新交结果单即可。'
        : unassigned !== null
          ? `任务回到待领。${RETURN_UNASSIGNED_TEXT[unassigned]}。`
          : `任务回到待领，指给角色 ${assignee}；它重新领取时看得到退回原因。`,
    ].join('\n')
  },
})

/** `--seen-claim none`：任务从没被领过。 */
export const SEEN_CLAIM_NONE = 'none'

const HANDOFF_MODE_LABEL: Record<(typeof HANDOFF_MODES)[number], string> = {
  takeover: '你接管了',
  reassign: '已转给角色',
  release: '已放回待领',
}

export const taskHandoffOp = defineOperation({
  name: 'task_handoff',
  opaqueInput: true,
  cli: 'task handoff',
  summary:
    '换人接手一张交付任务（只限使用者本人）：--mode takeover 你接管、reassign 转给某个角色（--to）、release 放回待领；--seen-claim 写 task show 显示的最近一次领取编号',
  input: z.strictObject({
    id: taskId,
    mode: z.enum(HANDOFF_MODES).meta({
      description: 'takeover 你接管、reassign 转给某个角色、release 放回待领',
    }),
    seen_claim: z.union([claimId, z.literal(SEEN_CLAIM_NONE)]).meta({
      description: 'task show 显示的最近一次领取编号（含已结束的）；从没被领过写 none',
    }),
    seen_submission: submissionId.optional().meta({
      description: '任务已经交了结果、还没结束时，task show 显示的当前结果单编号',
    }),
    to: principalId.optional().meta({ description: '转给哪个角色（--mode reassign 时必填）' }),
    note: z
      .string()
      .trim()
      .min(1)
      .refine((v) => [...v].length <= HANDOFF_NOTE_MAX, {
        message: `留言最多 ${HANDOFF_NOTE_MAX} 个字`,
      })
      .optional()
      .meta({ description: `给接手的人的留言，最多 ${HANDOFF_NOTE_MAX} 个字` }),
    confirm_stopped: z.boolean().optional().meta({
      description: '已确认上一位角色停手（task show 提示需要确认时必填）',
    }),
  }),
  positional: ['id'],
  userOnly: true,
  inputHint: (raw) =>
    missing(raw, 'seen_claim')
      ? '换手要写 --seen-claim：先运行 raindown task show <任务编号> 看最近一次领取的编号，再加 --seen-claim <领取编号>（从没被领过写 none）'
      : undefined,
  run: async (
    input: {
      id: string
      mode: (typeof HANDOFF_MODES)[number]
      seen_claim: string
      seen_submission?: string
      to?: string
      note?: string
      confirm_stopped?: boolean
    },
    ctx,
  ) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    const { id, seen_claim, seen_submission, confirm_stopped, ...rest } = input
    const body: HandoffTaskRequest = {
      ...rest,
      seen_claim_id: seen_claim === SEEN_CLAIM_NONE ? null : seen_claim,
      ...(seen_submission === undefined ? {} : { seen_submission_id: seen_submission }),
      ...(confirm_stopped ? { stop_confirmed: true } : {}),
    }
    return client(ctx).request('tasks-handoff', body, id)
  },
  human: ({ task, claim, voided_submission_id }) =>
    [
      `${HANDOFF_MODE_LABEL[claim === null ? 'release' : claim.claimant === 'user' ? 'takeover' : 'reassign']}：${head(task)}`,
      claim
        ? `新的领取：${claim.claim_id}（${who(claim.claimant)}${claim.due_at ? `，截止 ${claim.due_at}` : ''}）`
        : '',
      voided_submission_id ? `原结果单 ${voided_submission_id} 已作废，不能再签收或退回` : '',
    ]
      .filter(Boolean)
      .join('\n'),
})

// ---------------------------------------------------------------------------
// task show 的交付段
// ---------------------------------------------------------------------------

const SUBMISSION_STATE_LABEL: Record<SubmissionView['state'], string> = {
  pending: '待验收',
  accepted: '已签收',
  returned: '已退回',
  void: '已作废（任务已取消或换人接手）',
  trial_closed: '试一试自动结束，无需签收',
  auto_closed: '交了就自动结束，无需签收',
  auto_accepted: AUTO_ACCEPTED_TEXT,
}
/** 结果单状态的说法：当前这份还在核规范、只在等中枢查完时跟任务写同一句，不写"待验收"。命令行与网页共用。 */
export const submissionStateText = (
  state: SubmissionView['state'],
  task: {
    status: TaskView['status']
    stage?: TaskStage | null | undefined
    reviewers?: readonly string[] | undefined
  },
): string => (state === 'pending' ? autoProgressText(task) : null) ?? SUBMISSION_STATE_LABEL[state]
const CLAIM_END_LABEL: Record<NonNullable<ClaimView['end_reason']>, string> = {
  done: '任务已完成',
  failed: '任务失败',
  cancelled: '任务取消',
  expired: '领取到期，交还给你安排',
  handed_off: '已换人接手',
  trial_finished: '试一试结束',
  auto_closed: '交了就自动结束',
  superseded: '原任务有了新的结果单，这份审查被取代',
  reclaimed: '同一个角色的另一个会话接手，换了新的领取编号',
}
/**
 * 平台上的签收走到哪一步（add-platform-signoff D5）：任务详情写整句，看板写短句。命令行与网页共用。
 * 每句都不能让人以为两边都得点。
 */
export const PLATFORM_SIGN_OFF_TEXT: Record<
  PlatformSignOffStatus['state'],
  { full: (platform: string) => string; short: (platform: string) => string }
> = {
  looking: {
    full: (p) =>
      `还没在 ${p} 上看到 bot 问你要不要通过，你可以直接在 Raindown 里签收。等它问了，在那边回答也行，答一处就够。`,
    short: (p) => `还没在 ${p} 上看到 bot 问你，可以直接在这里签收`,
  },
  asked: {
    full: (p) => `bot 也在 ${p} 上问了你。在那边回答或在 Raindown 里签收都行，答一处就够。`,
    short: (p) => `bot 也在 ${p} 上问了你，答一处就够`,
  },
  waiting_evidence: {
    full: (p) => `你已经在 ${p} 上同意了，不用再签收。自动检查还没查完，通过后任务就会完成。`,
    short: (p) => `你已经在 ${p} 上同意了，等自动检查通过就完成`,
  },
  confirming: {
    full: (p) =>
      `你已经在 ${p} 上同意了，自动检查也通过了，不用再签收。Raindown 再读一遍、确认你没有改口，任务就会完成。`,
    short: (p) => `你已经在 ${p} 上同意了，自动检查也通过了，正在核对你有没有改口`,
  },
  evidence_failed: {
    full: (p) =>
      `你已经在 ${p} 上同意了，但自动检查没有通过，所以任务还没完成。再查一次，通过了就会完成，不用再去那边回答；也可以在 Raindown 里确认签收。`,
    short: (p) => `你已经在 ${p} 上同意了，但自动检查没有通过，要你看一下`,
  },
}

const SETTINGS_MISMATCH = '读到的内容和这个 bot 的设置对不上，设置要改一下'
const PLATFORM_PROBLEM_TEXT: Record<PlatformSignOffProblem, string> = {
  command_not_started: '读平台的程序没能运行起来，请看看它还在不在',
  command_failed: '平台没有正常回应，请看看它开着没有、登录过期没有',
  timeout: '等太久没有结果，请看看平台是不是卡住了',
  output_too_large: '内容太多，没能读完',
  too_many_pages: '内容太多，没能读完',
  output_invalid: SETTINGS_MISMATCH,
  items_missing: SETTINGS_MISMATCH,
  cursor_invalid: SETTINGS_MISMATCH,
  field_missing: SETTINGS_MISMATCH,
  field_invalid: '读到的内容和这个 bot 的设置对不上，或者里面的编号像密钥，设置要改一下',
  status_unknown: SETTINGS_MISMATCH,
  duplicate_conflict: SETTINGS_MISMATCH,
  stopped: '读到一半停下了',
  clock_ahead: '平台的时间比这台电脑快，要等到那个时间才算',
}
/** 最近一次没读成、没读完的原因；没有为 null。 */
export const platformSignOffProblem = (s: PlatformSignOffStatus): string | null =>
  s.problem === null ? null : `最近一次没读成：${PLATFORM_PROBLEM_TEXT[s.problem]}`
/** 本人在平台上已经同意了：网页写在签收按钮上面，不再叫人核对后签收。 */
export const agreedOnPlatform = (s: PlatformSignOffStatus): boolean =>
  s.state !== 'looking' && s.state !== 'asked'
/** 接下来等的是读平台，才写最后读到几点；等自动检查的不写。 */
export const showsLastRead = (s: PlatformSignOffStatus): boolean =>
  s.state !== 'waiting_evidence' && s.state !== 'evidence_failed'

/** 撤回平台签收之后恢复不了的（add-platform-signoff D8）；命令行与网页共用。 */
export const WITHDRAW_LIMITS_TEXT =
  '已经发布、花掉、发出或删掉的恢复不了，写进知识库的内容不会撤回，接着做的其他任务也不会停。'

const CHECK_OUTCOME_LABEL: Record<CheckResult['outcome'], string> = {
  pass: '通过',
  fail: '不通过',
  needs_human: '需要人看',
  pending: '提交时已安排检查',
}

/** 身份的显示：`user` 写"你本人"，`role:<标识>` 写"角色 <标识>"，其余原样。 */
const who = (actor: string): string =>
  actor === 'user' ? '你本人' : actor.startsWith('role:') ? `角色 ${actor.slice(5)}` : actor

/** 这份结果单是用谁的凭据交的：本人，或某张角色凭据（助手代交时写明代你交）。 */
function submittedBy(s: Pick<SubmissionView, 'credential' | 'on_behalf_of'>): string {
  if (s.credential.kind === 'user') return '你本人'
  return `凭据 ${s.credential.id}，${s.on_behalf_of === 'user' ? '代你交' : '角色自己交'}`
}

/** 交结果单的人：角色要写出是哪个角色。 */
const submitter = (s: Pick<SubmissionView, 'submitted_by' | 'credential' | 'on_behalf_of'>) =>
  s.credential.kind === 'user' ? submittedBy(s) : `${who(s.submitted_by)}，${submittedBy(s)}`

/** 本人确认只认中枢给的决定；助手代交的要写明，免得被读成"自己交自己签"。 */
function confirmation(self: boolean | undefined, delegated: boolean): string {
  if (!self) return ''
  return delegated ? '（本人确认，由助手代交）' : '（本人确认）'
}

const indent = (text: string, prefix: string) =>
  text
    .split('\n')
    .map((line) => `${prefix}${line}`)
    .join('\n')

function fieldValue(field: NormalizedField): string {
  switch (field.type) {
    case 'text':
      return field.text
    case 'doc':
      return docWords(field.doc)
    case 'choice':
      return field.choice
    case 'number':
      return String(field.number)
    case 'evidence':
      return field.refs.map(formatEvidenceRef).join('、') || '（无）'
  }
}

/**
 * 自动完成时实际通过了哪几项检查（中文名）。入账时"待查"的中枢取证，能自动完成就说明后来查到了通过。
 * 只用于状态为 `auto_accepted` 的结果单；命令行、回执与网页共用。
 */
export function passedCheckLabels(checks: readonly CheckResult[] | null): string[] {
  return [
    ...new Set((checks ?? []).map((c) => findChecker(CHECKERS, c.checker)?.label ?? c.checker)),
  ]
}

function describeCheck(check: CheckResult): string {
  const label = findChecker(CHECKERS, check.checker)?.label ?? check.checker
  const head = `${label}：${CHECK_OUTCOME_LABEL[check.outcome]}`
  if (check.outcome === 'fail')
    return `${head}（${check.problems.map((p) => p.message).join('；')}）`
  if (check.outcome === 'needs_human') return `${head} — ${check.prompt}`
  return head
}

/** 用到了哪几条知识、里面有什么问题；没写就没有这几行。 */
const describeKnowledge = (k: SubmissionKnowledge | undefined): string[] => [
  ...(k?.used ? [`    用到的知识：${k.used.join('、')}`] : []),
  ...(k?.problems ?? []).map((p) =>
    indent(
      `知识里的问题：${p.kind === 'missing' ? '' : `${p.id} `}${KNOWLEDGE_PROBLEM_TEXT[p.kind]}：${p.note}`,
      '    ',
    ),
  ),
]

function describeSubmission(
  sub: SubmissionView,
  n: number,
  labels: ReadonlyMap<string, string>,
  /** 这份结果单的中枢取证另有最新状态的一行：不再写"提交时已安排检查"。 */
  hasEvidence: boolean,
  task: ShowTaskData['task'],
  /** 交了就自动结束的任务没有人要确认：不列人工确认那几条。 */
  selfClosing: boolean,
  /** 签收过、后来又退回的：只有平台上的签收能这样撤回。 */
  withdrawn: boolean,
): string[] {
  const checks =
    sub.checks?.filter(
      (c) =>
        (!hasEvidence || c.outcome !== 'pending') && (!selfClosing || c.outcome !== 'needs_human'),
    ) ?? null
  const lines = [
    `- 第 ${n} 份 ${sub.submission_id}：${submissionStateText(sub.state, task)}（交的人：${submitter(sub)}；交于 ${sub.submitted_at}，约定版本 ${sub.deliverable_version}）`,
    indent(`结论：${sub.summary}`, '    '),
    ...sub.fields.map((f) => indent(`${labels.get(f.name) ?? f.name}：${fieldValue(f)}`, '    ')),
    ...describeKnowledge(sub.knowledge),
    ...(checks?.length === 0 && sub.checks?.length
      ? []
      : [`    检查：${checks === null ? '还没出结果' : checks.length ? '' : '（无）'}`]),
    ...(checks ?? []).map((c) => indent(describeCheck(c), '      ')),
  ]
  const d = sub.decision
  if (d) {
    const what = withdrawn ? '撤回签收' : sub.state === 'returned' ? '退回' : '签收'
    const p = d.platform_answer
    lines.push(
      `    ${what}：${who(d.by)} 于 ${p ? `${p.answered_at} 在 ${p.platform} 上` : d.at}${confirmation(d.self_confirmed, sub.on_behalf_of === 'user')}`,
    )
    if (d.text)
      lines.push(indent(`${sub.state === 'returned' ? '原因' : '备注'}：${d.text}`, '    '))
  }
  return lines
}

/** 提问、卡住与回答，按发生先后排列（回答取自回复记录，与提问一一对应地按时间穿插）。 */
function describeConversation(
  events: ShowTaskData['events'],
  replies: ShowTaskData['replies'],
): string[] {
  const lines: string[] = []
  const byId = new Map(replies.map((r) => [r.id, r]))
  for (const e of events) {
    // 读接口的事件数组是按 type 区分的联合，这里按 type 取对应载荷。
    if (e.type === 'task.blocked') {
      const p = (e as EventOf<'task.blocked'>).payload
      if (p.reason === 'question' && p.question) {
        lines.push(`- 提问（${e.ts}）：${p.question.text}`)
        for (const o of p.question.options)
          lines.push(
            `    · ${o.label}${o.label === p.question.recommended ? '（推荐）' : ''}：${o.description}`,
          )
      } else {
        lines.push(`- 卡住（${e.ts}）：${p.message}`)
        if (p.missing) lines.push(indent(`缺什么：${p.missing}`, '    '))
        if (p.tried) lines.push(indent(`试过什么：${p.tried}`, '    '))
      }
    } else if (e.type === 'task.replied') {
      const p = (e as EventOf<'task.replied'>).payload
      const r = byId.get(p.reply_id)
      lines.push(`- 回答（${who(r?.by ?? e.actor)}，${e.ts}）：${r?.text ?? p.text ?? p.kind}`)
    } else if (
      e.type === 'task.unblocked' &&
      (e as EventOf<'task.unblocked'>).payload.resumed === true
    ) {
      lines.push(`- ${resumedText(e.actor)}（${e.ts}）`)
    }
  }
  return lines
}

const onRunPage = (task: TaskView) => rulesOf(task).managed_by === 'run'
const RUN_PAGE_TEXT = '这张任务是工作流里的一步，要到那次运行的页面去处理。'

/** 中枢还在查：查通过以后会怎样。照中枢给的阶段说，不在这里另算。 */
const afterEvidence = (task: ShowTaskData['task']): string => {
  switch (autoProgressText(task)) {
    case AWAITING_EVIDENCE_TEXT:
      return '通过就自动完成，不用你签收。'
    case AWAITING_REVIEW_TEXT:
      return '指定的角色还在核规范，查通过了也要等核完再看下一步。'
    default:
      return '通过了也不会自动完成，要你签收。'
  }
}

/**
 * 中枢取证（add-observations-and-triage D22）：当前结果单的状态；没通过时照抄签收要加的三项。
 * 签收时确认过的，记成"签收时中枢取证：没通过（已确认）"。命令行不替人读状态，第几次与状态都照这里填。
 */
function describeEvidence(
  delivery: TaskDeliveryDetail,
  events: ShowTaskData['events'],
  task: ShowTaskData['task'],
): string[] {
  const lines: string[] = []
  const e = delivery.evidence
  if (e) {
    const source = delivery.deliverable.spec.checks.find((check) => check.checker === 'hub_probe')
      ?.params.source
    if (typeof source === 'string') lines.push(`中枢检查的是数据源 ${source} 登记的地址。`)
    const outcome = e.state === 'running' ? 'pending' : e.state
    lines.push(
      `中枢取证（结果单 ${e.submission_id}）：${evidenceOutcomeText({ outcome, code: e.code ?? null })}（第 ${e.attempt} 次）`,
    )
    const pending = delivery.submissions.find(
      (s) => s.submission_id === e.submission_id && s.state === 'pending',
    )
    if (pending && outcome !== 'pass') {
      if (outcome === 'pending') lines.push(`    ${afterEvidence(task)}`)
      lines.push(`    让中枢再查一次：raindown task evidence ${task.id}`)
      if (onRunPage(task)) lines.push(`    ${RUN_PAGE_TEXT}`)
      else
        lines.push(
          '    签收后任务就会完成，即使之后检查没通过也不会自动重开。',
          `    仍要签收：raindown task accept ${task.id} --submission-id ${e.submission_id} --accept-unverified --evidence-attempt ${e.attempt} --evidence-outcome ${outcome}`,
        )
    }
  }
  for (const ev of events) {
    if (ev.type !== 'task.accepted') continue
    const ack = (ev as EventOf<'task.accepted'>).payload.evidence_ack
    if (ack) {
      lines.push(
        `签收时中枢取证：${EVIDENCE_ACK_TEXT[ack.outcome]}（已确认）· 第 ${ack.attempt} 次`,
      )
    }
  }
  return lines
}

/** 等本人签收时平台那边到哪一步了；没启用、不是本人在读时没有。 */
function describePlatformSignOff(s: PlatformSignOffStatus | undefined): string[] {
  if (s === undefined) return []
  const problem = platformSignOffProblem(s)
  return [
    `平台上的签收：${PLATFORM_SIGN_OFF_TEXT[s.state].full(s.platform)}`,
    ...(showsLastRead(s)
      ? [
          s.last_read_at === null
            ? `    还没从 ${s.platform} 读到过。`
            : `    最后一次读到是 ${s.last_read_at}。`,
        ]
      : []),
    ...(problem === null ? [] : [`    ${problem}。之后会自动再读。`]),
  ]
}

/** `task show` 给人看的交付段：约定、观察期、领取、结果单与检查、决定、问题与回答。 */
export function describeDelivery(
  delivery: TaskDeliveryDetail,
  events: ShowTaskData['events'],
  replies: ShowTaskData['replies'],
  task: ShowTaskData['task'],
): string[] {
  const { deliverable, claims, submissions } = delivery
  const labels = new Map(deliverable.spec.fields.map((f) => [f.name, f.label]))
  const conversation = describeConversation(events, replies)
  const selfClosing = isSelfClosing(task, events)
  return [
    `交付约定：${deliverable.spec.title}（${deliverable.name}，版本 ${deliverable.version}）`,
    `交了之后：${selfClosing ? SELF_CLOSING_TEXT : signOffText(signOffReason(task.contract, deliverable))}`,
    ...(deliverable.spec.observation ? [observationWords(deliverable.spec.observation.days)] : []),
    `领取：${claims.length ? '' : '还没有人领取'}`,
    ...claims.map(
      (c) =>
        `- ${c.claim_id}：${who(c.claimant)}${c.claimant === 'user' ? '' : ' '}领于 ${c.claimed_at}；${
          c.state === 'active'
            ? '有效'
            : `已结束于 ${c.ended_at ?? '—'}（${c.end_reason ? CLAIM_END_LABEL[c.end_reason] : '—'}）`
        }`,
    ),
    `结果单：${submissions.length ? '' : '还没有交'}`,
    ...submissions.flatMap((s, i) =>
      describeSubmission(
        s,
        i + 1,
        labels,
        delivery.evidence?.submission_id === s.submission_id,
        task,
        selfClosing,
        s.state === 'returned' &&
          events.some(
            (e) =>
              e.type === 'task.accepted' &&
              (e as EventOf<'task.accepted'>).payload.submission_id === s.submission_id,
          ),
      ),
    ),
    ...describeEvidence(delivery, events, task),
    ...describePlatformSignOff(delivery.platform_sign_off),
    ...(conversation.length ? ['问题与回答：', ...conversation] : []),
    ...describeRecord(delivery.record, submissions, task, selfClosing),
    ...describeHandoff(delivery, task),
  ]
}

const isTrialTask = (task: TaskView) => task.contract.trial !== undefined

/** 谁处理、谁交的、谁签收（D12）。有过提交但摘要为空，说明那些结果单都不用签收了。 */
function describeRecord(
  record: TaskDeliveryDetail['record'],
  submissions: SubmissionView[],
  task: ShowTaskData['task'],
  selfClosing: boolean,
): string[] {
  const { handled_by, handled_active, submitted, signed, auto_accepted } = record
  const noSign = submissions.some((s) => s.state === 'trial_closed')
    ? '已交练习任务，自动结束，无需签收'
    : '交过的结果单均已作废，无需签收'
  const auto = submissions.findLast((s) => s.state === 'auto_accepted')
  const accepted = submissions.findLast((s) => s.state === 'accepted')
  const platform = accepted?.decision?.platform_answer?.platform
  return [
    ...(auto_accepted && auto
      ? [
          `自动完成：通过了${passedCheckLabels(auto.checks).join('、')}，没有经过你确认。${
            onRunPage(task)
              ? RUN_PAGE_TEXT
              : `不对就退回：raindown task return ${auto.task_id} <原因> --submission-id ${auto.submission_id}`
          }`,
        ]
      : []),
    ...(accepted && platform !== undefined
      ? [
          `在 ${platform} 上签收的，不是你的意思可以撤回：raindown task return ${accepted.task_id} <原因> --submission-id ${accepted.submission_id}。撤回后任务回到待领；${WITHDRAW_LIMITS_TEXT}`,
        ]
      : []),
    `谁处理：${
      handled_by === null
        ? '还没有人领取'
        : handled_active
          ? who(handled_by)
          : `${who(handled_by)}（最近一次领取，已经结束）`
    }`,
    `谁交的：${
      submitted !== null
        ? `${submitter(submitted)}（结果单 ${submitted.submission_id}）`
        : submissions.length === 0
          ? '还没有结果单'
          : noSign
    }`,
    `谁签收：${
      signed !== null
        ? `${who(signed.by)}${confirmation(signed.self_confirmed, submitted?.on_behalf_of === 'user')}${platform === undefined ? '' : `，在 ${platform} 上`}`
        : auto_accepted
          ? AUTO_ACCEPTED_TEXT
          : selfClosing
            ? SELF_CLOSING_TEXT
            : submitted === null && submissions.length > 0
              ? '无需签收'
              : expectsOwner(task, task.stage)
                ? '还没有签收'
                : NO_SIGN_OFF_TEXT
    }`,
  ]
}

/**
 * 换手要用的编号与提示（只有本人读到 `handoff`）：最近一次领取编号给 `--seen-claim`、
 * 当前结果单编号给 `--seen-submission`，需要确认停手时提示 `--confirm-stopped`；
 * 换手或到期后旧领取还在来写、被拒的次数。试单、已结束的、只能由指定角色做的和工作流里的不能在这里换手：只保留编号和拒收统计，
 * 不再引导换手（只看任务自己，不判断调用方）。
 */
function describeHandoff(delivery: TaskDeliveryDetail, task: TaskView): string[] {
  const { handoff, rejected, record } = delivery
  const lines: string[] = []
  const isTrial = isTrialTask(task)
  const ended = isTerminalStatus(task.status)
  const claimText = handoff?.latest_claim_id ?? '无（从没被领过，写 none）'
  const refused = isTrial
    ? '练习任务不能换手，需要再试请重跑试一试'
    : ended
      ? '任务已经结束，不能换手'
      : rulesOf(task).fixed_role
        ? '这张任务只能由指定的角色来做，不能换手。你可以取消它，或直接处理原任务'
        : onRunPage(task)
          ? RUN_PAGE_TEXT
          : null
  if (handoff && refused !== null) {
    lines.push(`最近一次领取编号 ${handoff.latest_claim_id ?? '无'}`)
    lines.push(refused)
  } else if (handoff) {
    lines.push(`换手用：最近一次领取编号 ${claimText}（raindown task handoff 的 --seen-claim）`)
    if (handoff.pending_submission_id)
      lines.push(
        `换手用：当前结果单 ${handoff.pending_submission_id}（--seen-submission；换手会作废它）`,
      )
    if (handoff.stop_required) {
      const previous =
        record.handled_by === null ? '上一位处理者' : `上一位处理者（${who(record.handled_by)}）`
      lines.push(
        `换手前，请先停止${previous}的工作，确认它已停手后再加 --confirm-stopped。换手后，用这个旧领取编号上报会被拒收。`,
      )
    }
  }
  for (const r of rejected) {
    lines.push(
      `领取 ${r.claim_id} 已经${r.reason === 'expired' ? '到期' : '结束'}，旧的一方之后又来写了 ${r.count} 次，都被拒收（最近一次 ${r.last_at}）`,
    )
  }
  return lines
}
