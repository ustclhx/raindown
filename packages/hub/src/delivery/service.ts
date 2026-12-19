import { randomBytes } from 'node:crypto'
import {
  acceptTaskRequest,
  CHECKERS,
  type CheckerRegistry,
  type CheckResult,
  type ClaimTaskData,
  type ClaimView,
  type CreateTaskData,
  checkContractSecrets,
  claimId as claimIdSchema,
  claimTaskRequest,
  collectProblems,
  containsSpecSecret,
  createDeliveryTaskRequest,
  type DecideTaskData,
  type DeliveryContract,
  type DeliveryReportData,
  decide,
  deliveryReportKeys,
  deliveryReportRequest,
  fail,
  hideSecrets,
  loadDeliverable,
  managedContractBase,
  normalizeSheet,
  ok,
  type PinnedDeliverable,
  type PolicyConfig,
  policyVersion,
  type RegisteredSecrets,
  type Result,
  returnTaskRequest,
  runChecks,
  type SheetProblem,
  type SubmissionReceipt,
  type SubmissionView,
  sheetDigest,
  submitKey,
  type TaskDeliveryDetail,
  type TaskView,
  toReportQuestion,
  USER_ACTOR,
} from '@raindown/core'
import type { z } from 'zod'
import { knownSecretRedactor } from '../ledger/scrub.ts'
import type { EventInput, LedgerStore, SubmissionRecord } from '../ledger/store.ts'
import { isReservedIdempotencyKey } from '../ledger/supervisor-checks.ts'
import { generateTaskId, type WorkspaceCheck } from '../ledger/tasks.ts'
import { auditRules } from '../policy/service.ts'

/**
 * 交付服务（add-delivery-tasks D4–D8、D13）：建交付任务、领取、交结果单、提问 / 卡住 / 失败、签收与退回。
 *
 * - "本期只有使用者本人"集中在 `actorPolicy`（谁能建、领、交、签）与 `claimPolicy`（能不能领）两处；
 *   下个变更开放角色领取时只改这两处。
 * - 每个操作在读账本、判定、写账本之间不 `await`：中枢是单进程同步事务，并发请求因此按到达顺序串行，
 *   "同时领只有一个成功""同键不同内容只有一份成功"不需要另加锁。
 * - 授权（身份、种类、领取归属）先于任何会泄露约定内容的校验：授权通过之前不返回字段问题、版本或
 *   提交是否存在。
 */

/** 交付服务只读写这些账本接口；测试可以换掉其中的读取（例如受控的历史领取）。 */
export type DeliveryLedger = Pick<
  LedgerStore,
  | 'append'
  | 'appendMany'
  | 'getTask'
  | 'findTaskByIdempotencyKey'
  | 'activeClaim'
  | 'taskClaims'
  | 'taskSubmissions'
  | 'submissionByKey'
  | 'pendingSubmission'
  | 'wakeOf'
>

export interface DeliveryServiceOptions {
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
  /** 建任务时固化策略版本；生产环境注入共享策略加载器。 */
  policy?: { load(): Promise<Result<PolicyConfig>>; current?(): PolicyConfig | undefined }
  now?: () => number
  newTaskId?: (nowMs: number) => string
  newClaimId?: () => string
  newSubmissionId?: () => string
}

export interface CreateDeliveryOptions {
  actor: string
  /** 调用方所在的唤醒：只由路由按唤醒绑定 token 填入。 */
  wake?: { task_id: string }
}

export interface DeliveryService {
  createTask(body: unknown, opts: CreateDeliveryOptions): Promise<Result<CreateTaskData>>
  claimTask(id: string, body: unknown, opts: { actor: string }): Result<ClaimTaskData>
  report(id: string, body: unknown, opts: { actor: string }): Result<DeliveryReportData>
  acceptTask(id: string, body: unknown, opts: { actor: string }): Result<DecideTaskData>
  returnTask(id: string, body: unknown, opts: { actor: string }): Result<DecideTaskData>
}

/** 领取编号：`c-` + 16 位十六进制。 */
export const generateClaimId = () => `c-${randomBytes(8).toString('hex')}`
/** 提交编号：`s-` + 16 位十六进制。 */
export const generateSubmissionId = () => `s-${randomBytes(8).toString('hex')}`

/**
 * 谁能对交付任务做事（本期只有使用者本人）：建、领、交、提问、卡住、失败、签收、退回、取消、重试。
 * 托管服务的取消与重试也调用它，保证"只有本人"只写在这一处。
 */
export function actorPolicy(actor: string, what: string): Result<null> {
  return actor === USER_ACTOR
    ? ok(null)
    : fail('failure', 'user_only', `本期只有使用者本人可以${what}，当前身份为 ${actor}`, { actor })
}

/**
 * 能不能领（D4）：只有身份 `user` 能领；任务须为 `queued`；本人对自己仍持有的任务重复领取，
 * 返回现有领取（不写事件）；别人持有返回 `already_claimed`；其他状态返回 `not_claimable`。
 */
export function claimPolicy(
  task: TaskView,
  actor: string,
  active: ClaimView | null,
): Result<{ existing: ClaimView } | { existing: null }> {
  const who = actorPolicy(actor, '领取交付任务')
  if (!who.ok) return who
  if (active) {
    return active.claimant === actor && active.credential.kind === 'user'
      ? ok({ existing: active })
      : fail('failure', 'already_claimed', `任务 ${task.id} 已由别人领取`)
  }
  if (task.status !== 'queued') {
    return fail('failure', 'not_claimable', `任务状态为 ${task.status}，不能领取`, {
      status: task.status,
    })
  }
  return ok({ existing: null })
}

/**
 * 建任务的幂等命中（两个入口共用，D13）：同种、同项目返回原任务；跨种类或跨项目返回
 * `idempotency_conflict`，且不返回原任务的任何内容。
 */
export function idempotencyHit(
  hit: TaskView | null,
  want: { kind: 'managed' | 'delivery'; workspace: string },
): Result<TaskView | null> {
  if (!hit) return ok(null)
  if (hit.contract.kind === want.kind && hit.workspace === want.workspace) return ok(hit)
  return fail(
    'failure',
    'idempotency_conflict',
    '这个幂等键已被另一种任务或另一个项目的任务用过，请换一个键',
    { field: 'idempotency_key' },
  )
}

/** `task show` 的交付段：固定副本、全部领取与全部结果单；托管任务为 null。 */
export function deliveryDetail(
  ledger: Pick<LedgerStore, 'taskClaims' | 'taskSubmissions'>,
  task: TaskView,
): TaskDeliveryDetail | null {
  if (task.contract.kind !== 'delivery' || !task.deliverable) return null
  return {
    deliverable: task.deliverable,
    claims: ledger.taskClaims(task.id),
    submissions: ledger.taskSubmissions(task.id),
  }
}

type DeliveryTaskView = TaskView & { contract: DeliveryContract; deliverable: PinnedDeliverable }

const notFound = (id: string) => fail('failure', 'not_found', `没有任务 ${id}`)
const wrongKind = (id: string) =>
  fail('failure', 'wrong_task_kind', `任务 ${id} 是托管任务，不能这样操作；这个操作只用于交付任务`)

type Issue = z.core.$ZodIssue

/** 不认识的键里可以点名的：托管任务合同的字段名（固定词表，不是请求里的原文）。 */
const PROTOCOL_FIELDS: ReadonlySet<string> = new Set(Object.keys(managedContractBase.shape))

/**
 * 校验失败的说明（交付服务唯一的出口）：不回显请求里的值。
 * - 不认识的键只报个数，不写键名原文；
 * - 路径的每一段与说明都先用写账同一份登记值和 `hideSecrets` 处理，再拼总说明；
 * - 类型错误只写期望的类型，不写收到的值；schema 自定义的说明（例如"请把产出写进结果单字段 fields"）保留。
 */
function issueFields(
  issues: readonly Issue[],
  data: unknown,
  registered: RegisteredSecrets,
  allowed: readonly string[],
) {
  const hide = (text: string) => hideSecrets(text, registered)
  return issues.map((issue) => {
    const field = issue.path.map((segment) => hide(String(segment))).join('.')
    let detail: string
    if (issue.code === 'unrecognized_keys') {
      // 只点名协议里另有含义的字段（例如托管任务的 executor），其余只报个数。
      const known = issue.keys.filter((k) => PROTOCOL_FIELDS.has(k))
      const others = issue.keys.length - known.length
      detail = [
        ...(known.length > 0 ? [`${known.join('、')} 不是这里的字段`] : []),
        ...(others > 0 ? [`另有 ${others} 个不认识的字段`] : []),
      ]
        .join('；')
        .concat('，请删掉')
        // 顶层写错时附上这个操作可以填写的字段名（来自请求 schema 的固定键），方便找到拼错的位置。
        .concat(
          issue.path.length === 0 && allowed.length > 0 ? `；可以填写：${allowed.join('、')}` : '',
        )
    } else if (issue.code === 'invalid_type' && valueAt(data, issue.path) === undefined) {
      return { field, code: 'missing_field', message: `缺少必填字段 ${field}` }
    } else if (issue.code === 'invalid_type' && issue.expected !== 'never') {
      detail = `类型错误，应为 ${issue.expected}`
    } else if (issue.code === 'invalid_value') {
      detail = `取值无效，应为 ${issue.values.map((v) => JSON.stringify(v)).join(' | ')}`
    } else {
      detail = hide(issue.message)
    }
    return { field, code: 'invalid_field', message: field ? `${field}：${detail}` : detail }
  })
}

function valueAt(data: unknown, path: readonly PropertyKey[]): unknown {
  let node = data
  for (const segment of path) {
    if (node === null || typeof node !== 'object') return undefined
    node = (node as Record<PropertyKey, unknown>)[segment]
  }
  return node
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
): SubmissionReceipt {
  return {
    task_id: sub.task_id,
    claim_id: sub.claim_id,
    submission_id: sub.submission_id,
    state: sub.state,
    duplicate,
    status,
    checks: sub.checks ?? [],
    ...(sub.decision ? { decision: sub.decision } : {}),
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

export function createDeliveryService(o: DeliveryServiceOptions): DeliveryService {
  const { ledger } = o
  const now = o.now ?? Date.now
  const newTaskId = o.newTaskId ?? ((ms: number) => generateTaskId(ms))
  const newClaimId = o.newClaimId ?? generateClaimId
  const newSubmissionId = o.newSubmissionId ?? generateSubmissionId
  const registeredSecrets = o.registeredSecrets ?? knownSecretRedactor()
  const registry = o.registry ?? CHECKERS
  const invalidArguments = (
    what: string,
    issues: readonly Issue[],
    data: unknown,
    allowed: readonly string[] = [],
  ) => {
    const fields = issueFields(issues, data, registeredSecrets, allowed)
    return fail(
      'usage',
      'invalid_arguments',
      `${what}不合法：${fields.map((f) => f.message).join('；')}`,
      fields,
    )
  }

  /** 交付任务（存在且是交付种类）；不存在返回 not_found，托管返回 wrong_task_kind。 */
  const deliveryTask = (id: string): Result<DeliveryTaskView> => {
    const task = ledger.getTask(id)
    if (!task) return notFound(id)
    if (task.contract.kind !== 'delivery') return wrongKind(id)
    if (!task.deliverable) return fail('failure', 'internal_error', '交付任务缺少固定的约定副本')
    return ok(task as DeliveryTaskView)
  }

  /** 签收与退回共用：解析请求、核任务与当前待验收的结果单。 */
  function decision<T extends { submission_id: string }>(
    id: string,
    body: unknown,
    opts: { actor: string },
    schema: z.ZodObject & z.ZodType<T>,
    what: string,
  ): Result<{ task: DeliveryTaskView; pending: SubmissionView; input: T }> {
    const who = actorPolicy(opts.actor, what)
    if (!who.ok) return who
    const parsed = schema.safeParse(body)
    if (!parsed.success) {
      return invalidArguments(`${what}请求`, parsed.error.issues, body, Object.keys(schema.shape))
    }
    const input = parsed.data
    const found = deliveryTask(id)
    if (!found.ok) return found
    const task = found.data
    if (task.contract.owner !== opts.actor) {
      return fail('failure', 'user_only', `只有负责人 ${task.contract.owner} 可以${what}`)
    }
    if (task.status !== 'verifying') {
      return fail('failure', 'not_verifying', `任务状态为 ${task.status}，没有待验收的结果单`, {
        status: task.status,
      })
    }
    const pending = ledger.pendingSubmission(id)
    if (!pending || pending.submission_id !== input.submission_id) {
      return fail(
        'failure',
        'stale_submission',
        `结果单 ${input.submission_id} 不是当前待验收的那份${pending ? `（当前是 ${pending.submission_id}）` : ''}，请先用 task show 查看`,
        pending ? { current: pending.submission_id } : undefined,
      )
    }
    return ok({ task, pending, input })
  }

  function decided(id: string, submissionId: string): Result<DecideTaskData> {
    const task = ledger.getTask(id)
    const submission = ledger.taskSubmissions(id).find((s) => s.submission_id === submissionId)
    return task && submission
      ? ok({ task, submission })
      : fail('failure', 'internal_error', '签收或退回写入后不可见')
  }

  const service: DeliveryService = {
    async createTask(body, opts) {
      const parsed = createDeliveryTaskRequest.safeParse(body)
      if (!parsed.success) {
        return invalidArguments(
          '交付任务请求',
          parsed.error.issues,
          body,
          Object.keys(createDeliveryTaskRequest.shape),
        )
      }
      const request = parsed.data
      // 上游检查与托管入口相同（D13）：reply 唤醒只能回复，唤醒绑定的项目必须一致。
      if (opts.wake !== undefined) {
        const callerWake = ledger.wakeOf(opts.wake.task_id)
        if (!callerWake) return fail('failure', 'scope_denied', '调用方不是有效的唤醒任务')
        if (callerWake.origin === 'reply') {
          return fail(
            'failure',
            'reply_only_wake',
            '代回复（reply）唤醒只能用 task_respond 与只读操作，不能建任务',
          )
        }
        if (request.workspace !== callerWake.workspace) {
          return fail(
            'failure',
            'workspace_mismatch',
            `本次唤醒绑定 ${callerWake.workspace}，不能为 ${request.workspace} 建任务`,
            { field: 'workspace', workspace: callerWake.workspace },
          )
        }
      }
      const who = actorPolicy(opts.actor, '建交付任务')
      if (!who.ok) return who
      if (request.owner !== USER_ACTOR) {
        return fail('failure', 'owner_not_allowed', '本期交付任务的负责人必须是使用者本人 user', {
          field: 'owner',
        })
      }
      const contract: DeliveryContract = { kind: 'delivery', ...request }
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
      const key = contract.idempotency_key
      if (key !== undefined && isReservedIdempotencyKey(key)) {
        return fail(
          'failure',
          'reserved_idempotency_key',
          '幂等键前缀 supervisor:、task-proposal:、merge: 保留给中枢内部，交付任务不能使用',
          { field: 'idempotency_key' },
        )
      }
      // 创建防重：命中时不重读约定（约定被删后重试仍返回原任务）。
      const dedupe = () =>
        idempotencyHit(key === undefined ? null : ledger.findTaskByIdempotencyKey(key), {
          kind: 'delivery',
          workspace: contract.workspace,
        })
      const early = dedupe()
      if (!early.ok) return early
      if (early.data) return ok({ task: early.data, created: false })

      if (!(await o.workspaceExists(contract.workspace))) {
        return fail('failure', 'unknown_workspace', `workspace ${contract.workspace} 未定义`, {
          field: 'workspace',
          workspace: contract.workspace,
        })
      }
      // 授权依据：与托管入口共用策略加载与版本，策略损坏时记最近成功的快照或空规则。
      const loadedPolicy = o.policy
        ? await o.policy.load()
        : ok({ rules: [], version: policyVersion([]) })
      const policy = loadedPolicy.ok
        ? loadedPolicy.data
        : (o.policy?.current?.() ?? { rules: [], version: policyVersion([]) })

      // 从这里到写入都是同步代码：重新核对幂等键与父任务，再读约定、写入。
      const late = dedupe()
      if (!late.ok) return late
      if (late.data) return ok({ task: late.data, created: false })
      if (contract.parent !== undefined) {
        const parent = ledger.getTask(contract.parent)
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
      const pinned = loadDeliverable(o.home, contract.deliverable, {
        registry,
        registeredSecrets,
      })
      if (!pinned.ok) return pinned

      let id = newTaskId(now())
      for (let i = 0; ledger.getTask(id) !== null; i++) {
        if (i >= 5) return fail('failure', 'internal_error', '无法生成不重复的任务 id')
        id = newTaskId(now())
      }
      const decision = decide(policy.rules, {
        scope: { workspace: contract.workspace, role: opts.actor },
        actions: ['delivery.create'],
      })
      const written = ledger.append(
        {
          type: 'task.created',
          task_id: id,
          workspace: contract.workspace,
          payload: {
            contract,
            mandate: {
              created_by: opts.actor,
              origin: opts.actor,
              policy_version: policy.version,
              matched_rules: auditRules(decision.matched_rules),
            },
            deliverable: pinned.data,
          },
        },
        { actor: opts.actor },
      )
      if (!written.ok) return written
      const task = ledger.getTask(id)
      return task
        ? ok({ task, created: true })
        : fail('failure', 'internal_error', '任务写入后不可见')
    },

    claimTask(id, body, opts) {
      const who = actorPolicy(opts.actor, '领取交付任务')
      if (!who.ok) return who
      const parsed = claimTaskRequest.safeParse(body)
      if (!parsed.success) {
        return invalidArguments(
          '领取请求',
          parsed.error.issues,
          body,
          Object.keys(claimTaskRequest.shape),
        )
      }
      const found = deliveryTask(id)
      if (!found.ok) return found
      const task = found.data
      const policy = claimPolicy(task, opts.actor, ledger.activeClaim(id))
      if (!policy.ok) return policy
      if (policy.data.existing) return ok({ task, claim: policy.data.existing, claimed: false })
      const claimId = newClaimId()
      const written = ledger.append(
        {
          type: 'task.claimed',
          task_id: id,
          workspace: task.workspace,
          payload: {
            claim_id: claimId,
            claimant: opts.actor,
            credential: { kind: 'user' },
            due_at: null,
          },
        },
        { actor: opts.actor },
      )
      if (!written.ok) return written
      const after = ledger.getTask(id)
      const claim = ledger.taskClaims(id).find((c) => c.claim_id === claimId)
      return after && claim
        ? ok({ task: after, claim, claimed: true })
        : fail('failure', 'internal_error', '领取写入后不可见')
    },

    report(id, body, opts) {
      // D5 第 1 步：身份先于一切；无权身份对任何请求得到同一个回复。
      const who = actorPolicy(opts.actor, '为交付任务上报')
      if (!who.ok) return who
      const task = ledger.getTask(id)
      if (!task) return notFound(id)
      if (task.contract.kind !== 'delivery' || !task.deliverable) return wrongKind(id)
      // D5 第 2 步：先只取领取编号（缺失或格式不对仍是 400），核对领取归属与是否失效之后才解析整份上报，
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
      if (claim.claimant !== opts.actor || claim.credential.kind !== 'user') {
        return fail('failure', 'not_claimant', `领取 ${claim.claim_id} 不是你的领取`)
      }
      if (claim.state === 'ended' && claim.end_reason !== 'done') {
        return fail(
          'failure',
          'claim_inactive',
          `领取 ${claim.claim_id} 已经失效（${claim.end_reason === 'failed' ? '任务失败' : '任务取消'}）；请用 task show 查看当前领取`,
        )
      }
      const parsed = deliveryReportRequest.safeParse(body)
      if (!parsed.success) {
        const status = (body as Record<string, unknown>).status
        return invalidArguments('交付上报', parsed.error.issues, body, deliveryReportKeys(status))
      }
      const report = parsed.data

      if (report.status === 'progress' || report.status === 'dropped') {
        return fail(
          'failure',
          'report_status_unsupported',
          `交付任务不接受 ${report.status}：做不下去请报 failed，不需要做了请让使用者取消任务`,
        )
      }
      const active = () => claim.state === 'active'
      const inactive = () =>
        fail('failure', 'claim_inactive', `领取 ${claim.claim_id} 已经结束，不能再上报`)
      const notRunning = () =>
        fail('failure', 'not_running', `任务状态为 ${task.status}，只有进行中的任务可以这样上报`, {
          status: task.status,
        })
      const base = { task_id: id, workspace: task.workspace }

      if (report.status !== 'ready') {
        if (!active()) return inactive()
        if (task.status !== 'running') return notRunning()
        let draft: EventInput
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
              no_delegate: true,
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
              no_delegate: true,
            },
          }
        } else {
          draft = {
            ...base,
            type: 'task.failed',
            payload: { message: report.reason ?? report.summary },
          }
        }
        const written = ledger.append(draft, { actor: opts.actor })
        return written.ok ? ok({ seq: written.data.seq }) : written
      }

      // D5 第 3 步：规范化；有结构问题时禁止查键。
      const spec = task.deliverable.spec
      const normalized = normalizeSheet(
        spec,
        {
          summary: report.summary,
          fields: report.fields ?? {},
          idempotency_key: report.idempotency_key,
        },
        { registeredSecrets },
      )
      let digest: string | undefined
      let key: string | undefined
      if (normalized.valid) {
        digest = sheetDigest(normalized.sheet)
        key = submitKey({ idempotencyKey: report.idempotency_key, digest })
        const hit = ledger.submissionByKey(id, claim.claim_id, key)
        if (hit) {
          if (hit.digest !== digest) {
            return fail(
              'failure',
              'submission_conflict',
              '这个幂等键已经交过一份内容不同的结果单；要交新内容请换一个键',
              { submission_id: hit.submission_id },
            )
          }
          return ok({
            seq: null,
            submission: { ...receiptOf(hit, task.status, true), duplicate: true },
          })
        }
      }

      // D5 第 4 步：新提交。
      if (!active()) return inactive()
      if (task.status !== 'running') return notRunning()
      const intake = runChecks('intake', spec, normalized.sheet, registry)
      const problems = collectProblems(normalized, intake, spec, { registeredSecrets })
      if (problems.length > 0 || digest === undefined || key === undefined) {
        return rejected(problems)
      }
      const review = runChecks('review', spec, normalized.sheet, registry)
      // 按副本里的检查序号排列，账本按序号逐条核对。
      const results: CheckResult[] = [...intake, ...review].sort((a, b) => a.index - b.index)
      const submissionId = newSubmissionId()
      const written = ledger.appendMany(
        [
          {
            ...base,
            type: 'task.submitted',
            payload: {
              submission_id: submissionId,
              claim_id: claim.claim_id,
              submit_key: key,
              digest,
              summary: normalized.sheet.summary,
              fields: normalized.sheet.fields,
              deliverable_version: task.deliverable.version,
            },
          },
          { ...base, type: 'task.checked', payload: { submission_id: submissionId, results } },
        ],
        { actor: opts.actor, actors: [opts.actor, 'hub'] },
      )
      if (!written.ok) return written
      const after = ledger.getTask(id)
      const sub = ledger.taskSubmissions(id).find((s) => s.submission_id === submissionId)
      if (!after || !sub) return fail('failure', 'internal_error', '结果单写入后不可见')
      return ok({
        seq: (written.data[0] as { seq: number }).seq,
        submission: { ...receiptOf(sub, after.status, false), duplicate: false },
      })
    },

    acceptTask(id, body, opts) {
      const checked = decision(id, body, opts, acceptTaskRequest, '签收结果单')
      if (!checked.ok) return checked
      const { task, pending, input } = checked.data
      const note = input.note
      const written = ledger.append(
        {
          type: 'task.accepted',
          task_id: id,
          workspace: task.workspace,
          payload: {
            submission_id: pending.submission_id,
            // 本人确认由中枢按身份推导，调用方不能指定（D8）。
            self_confirmed: pending.submitted_by === opts.actor,
            ...(note === undefined ? {} : { note }),
          },
        },
        { actor: opts.actor },
      )
      if (!written.ok) return written
      return decided(id, pending.submission_id)
    },

    returnTask(id, body, opts) {
      const checked = decision(id, body, opts, returnTaskRequest, '退回结果单')
      if (!checked.ok) return checked
      const { task, pending, input } = checked.data
      const written = ledger.append(
        {
          type: 'task.returned',
          task_id: id,
          workspace: task.workspace,
          payload: {
            submission_id: pending.submission_id,
            reason: input.reason,
          },
        },
        { actor: opts.actor },
      )
      if (!written.ok) return written
      return decided(id, pending.submission_id)
    },
  }
  // 所有失败都经同一个出口：说明与详情里的登记值和疑似密钥换成标记后再返回。
  const hide = <T>(r: Result<T>) => hiddenFailure(r, registeredSecrets)
  return {
    createTask: async (body, opts) => hide(await service.createTask(body, opts)),
    claimTask: (id, body, opts) => hide(service.claimTask(id, body, opts)),
    report: (id, body, opts) => hide(service.report(id, body, opts)),
    acceptTask: (id, body, opts) => hide(service.acceptTask(id, body, opts)),
    returnTask: (id, body, opts) => hide(service.returnTask(id, body, opts)),
  }
}
