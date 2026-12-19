import { z } from 'zod'
import {
  checkerPhase,
  deliverableFieldName,
  deliverableVersionSchema,
  sheetProblem,
} from '../deliverables/schema.ts'
import { actor, taskId, taskStatus, timestamp } from './common.ts'

/**
 * 交付任务的领取与结果单（add-delivery-tasks D4、D5）：编号、凭据、证据引用写法、
 * 规范化后的结果单字段、检查结果，以及对外的领取视图、提交视图与回执。
 * 事件载荷（1C）、投影（2）、交付服务（4）都从这里取类型。
 */

// ---------- 领取（D4） ----------

/** 领取编号：`c-` + 16 位小写十六进制，由中枢生成。 */
export const CLAIM_ID_RE = /^c-[0-9a-f]{16}$/

export const claimId = z
  .string()
  .regex(CLAIM_ID_RE, '领取编号应为 c- 加 16 位小写十六进制')
  .meta({ description: '领取编号，由中枢在领取时生成' })

/**
 * 领取用的凭据。本期只有使用者本人 `{ kind: 'user' }`；
 * 下个变更（add-role-claims）加 `{ kind: 'role', role, credential_id }`。
 */
export const credential = z
  .discriminatedUnion('kind', [z.strictObject({ kind: z.literal('user') })])
  .meta({ description: '领取用的凭据；本期只有 { kind: user }' })
export type Credential = z.infer<typeof credential>

export const CLAIM_STATES = ['active', 'ended'] as const
export type ClaimState = (typeof CLAIM_STATES)[number]
export const claimState = z.enum(CLAIM_STATES).meta({ description: '领取状态：有效或已结束' })

/**
 * 领取结束的原因。本期只在任务进入终态时结束：签收完成 `done`、失败 `failed`、取消 `cancelled`。
 * 只有 `active` 与 `done` 的领取能取回旧回执，其余在查键前返回 `claim_inactive`。
 */
export const CLAIM_END_REASONS = ['done', 'failed', 'cancelled'] as const
export type ClaimEndReason = (typeof CLAIM_END_REASONS)[number]
export const claimEndReason = z
  .enum(CLAIM_END_REASONS)
  .meta({ description: '领取结束的原因：done 签收完成、failed 失败、cancelled 取消' })

/** 一次领取（`task show` 的领取记录、任务视图里的有效领取）。 */
export const claimView = z
  .strictObject({
    claim_id: claimId,
    task_id: taskId,
    claimant: actor.meta({ description: '领取人' }),
    credential,
    due_at: timestamp.nullable().meta({ description: '截止时间；本期恒为 null' }),
    claimed_at: timestamp,
    state: claimState,
    ended_at: timestamp.nullable(),
    end_reason: claimEndReason.nullable(),
  })
  .meta({ description: '交付任务的一次领取' })
export type ClaimView = z.infer<typeof claimView>

// ---------- 证据引用（D5） ----------

export const EVIDENCE_KINDS = ['url', 'commit', 'path'] as const
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number]

export const EVIDENCE_URL_MAX = 2048
export const EVIDENCE_PATH_MAX = 512
const URL_RE = /^https?:\/\/\S+$/i
const COMMIT_RE = /^[0-9a-fA-F]{7,64}$/
// 控制字符（含换行、制表）不能出现在路径里。
// biome-ignore lint/suspicious/noControlCharactersInRegex: 正是要拒绝控制字符
const CONTROL_RE = /[\u0000-\u001f\u007f]/
/** Windows 的绝对路径：`C:\…`、`C:/…`、`\\server\…`、`\…`；`a:b`、`C:notes` 这类不算。 */
const WINDOWS_ABSOLUTE_RE = /^(?:[A-Za-z]:[\\/]|\\)/

export type EvidenceRef = { kind: EvidenceKind; ref: string }

/** 每种引用的 `ref` 是否合法；返回问题说明，合法时返回 `null`。 */
export function evidenceRefProblem(kind: EvidenceKind, ref: string): string | null {
  switch (kind) {
    case 'url':
      if (ref.length > EVIDENCE_URL_MAX) return `网址不能超过 ${EVIDENCE_URL_MAX} 个字符`
      if (CONTROL_RE.test(ref)) return '网址不能包含换行等控制字符'
      return URL_RE.test(ref) && URL.canParse(ref) ? null : '网址应以 http:// 或 https:// 开头'
    case 'commit':
      return COMMIT_RE.test(ref) ? null : '提交编号应为 7–64 位十六进制'
    case 'path':
      if (ref.length === 0) return '路径不能为空'
      if (ref.length > EVIDENCE_PATH_MAX) return `路径不能超过 ${EVIDENCE_PATH_MAX} 个字符`
      if (ref.startsWith('/')) return '路径应为相对路径，不能以 / 开头'
      if (WINDOWS_ABSOLUTE_RE.test(ref)) return '路径应为相对路径，不能以盘符或 \\ 开头'
      if (ref.includes('..')) return '路径不能包含 ..'
      if (CONTROL_RE.test(ref)) return '路径不能包含换行等控制字符'
      return null
  }
}

/**
 * 解析一条证据线索的写法：`http(s)://…`、`commit:<7–64 位十六进制>`、`path:<相对路径>`。
 * 不做首尾空白处理，也不去取内容。不合法时返回问题说明。
 */
export function parseEvidenceRef(
  raw: string,
): { ok: true; value: EvidenceRef } | { ok: false; message: string } {
  const [kind, ref]: [EvidenceKind, string] = raw.startsWith('commit:')
    ? ['commit', raw.slice('commit:'.length)]
    : raw.startsWith('path:')
      ? ['path', raw.slice('path:'.length)]
      : ['url', raw]
  if (kind === 'url' && !/^https?:\/\//i.test(raw)) {
    return { ok: false, message: '证据应写成网址、commit:<提交编号> 或 path:<相对路径>' }
  }
  const problem = evidenceRefProblem(kind, ref)
  return problem === null ? { ok: true, value: { kind, ref } } : { ok: false, message: problem }
}

/** 把证据引用还原成写法（`parseEvidenceRef` 的逆运算）。 */
export const formatEvidenceRef = ({ kind, ref }: EvidenceRef): string =>
  kind === 'url' ? ref : `${kind}:${ref}`

export const evidenceRef = z
  .strictObject({
    kind: z.enum(EVIDENCE_KINDS),
    ref: z.string(),
  })
  .superRefine((value, ctx) => {
    const problem = evidenceRefProblem(value.kind, value.ref)
    if (problem !== null) ctx.addIssue({ code: 'custom', path: ['ref'], message: problem })
  })
  .meta({ description: '证据线索：url 网址、commit 提交编号、path 相对路径（中枢不去取）' })

// ---------- 规范化后的结果单字段（D5） ----------

/**
 * 按固定副本的字段顺序排列的结果单字段，没填的字段不出现。
 * 用数组是为了账本脱敏路径能用现有的 `*` 通配。
 */
export const normalizedField = z
  .discriminatedUnion('type', [
    z.strictObject({ name: deliverableFieldName, type: z.literal('text'), text: z.string() }),
    z.strictObject({ name: deliverableFieldName, type: z.literal('choice'), choice: z.string() }),
    z.strictObject({ name: deliverableFieldName, type: z.literal('number'), number: z.number() }),
    z.strictObject({
      name: deliverableFieldName,
      type: z.literal('evidence'),
      refs: z.array(evidenceRef),
    }),
  ])
  .meta({ description: '规范化后的结果单字段' })
export type NormalizedField = z.infer<typeof normalizedField>

// ---------- 检查结果（D3、D5） ----------

const checkResultBase = {
  index: z.number().int().min(0).meta({ description: '对应固定副本里第几条检查（从 0 开始）' }),
  checker: z.string().meta({ description: '检查器登记名' }),
}

/** `task.checked.results` 的一项：与固定副本的检查逐条对应。 */
export const checkResult = z
  .discriminatedUnion('outcome', [
    z.strictObject({ ...checkResultBase, phase: checkerPhase, outcome: z.literal('pass') }),
    // 只有 intake 检查器会不通过，只有 review 检查器会要人看；另外两种组合不可能出现。
    z.strictObject({
      ...checkResultBase,
      phase: z.literal('intake'),
      outcome: z.literal('fail'),
      problems: z.array(sheetProblem).min(1),
    }),
    z.strictObject({
      ...checkResultBase,
      phase: z.literal('review'),
      outcome: z.literal('needs_human'),
      prompt: z.string(),
    }),
  ])
  .meta({ description: '一条检查的结果：pass 通过、fail 不通过、needs_human 需要人看' })
export type CheckResult = z.infer<typeof checkResult>

// ---------- 提交与回执（D5、D8） ----------

/** 提交编号：`s-` + 16 位小写十六进制，由中枢生成。 */
export const SUBMISSION_ID_RE = /^s-[0-9a-f]{16}$/

export const submissionId = z
  .string()
  .regex(SUBMISSION_ID_RE, '提交编号应为 s- 加 16 位小写十六进制')
  .meta({ description: '结果单的提交编号，由中枢在交结果时生成' })

/** 结论（`summary`）最多 2000 字。 */
export const SUBMISSION_SUMMARY_MAX = 2000
/** 签收备注、退回原因最多 2000 字。 */
export const DECISION_TEXT_MAX = 2000
/** 交结果时的幂等键 1–200 字。 */
export const SUBMISSION_IDEMPOTENCY_KEY_MAX = 200
/** 结果单（`{ summary, fields }` 的规范 JSON）UTF-8 字节数的整体限额。 */
export const SUBMISSION_MAX_BYTES = 128 * 1024

export const SUBMISSION_STATES = ['pending', 'accepted', 'returned', 'void'] as const
export type SubmissionState = (typeof SUBMISSION_STATES)[number]
export const submissionState = z.enum(SUBMISSION_STATES).meta({
  description: '结果单状态：pending 待验收、accepted 已签收、returned 已退回、void 任务取消作废',
})

/** 签收或退回的决定。 */
export const submissionDecision = z
  .strictObject({
    by: actor.meta({ description: '签收或退回的人' }),
    at: timestamp,
    self_confirmed: z
      .boolean()
      .optional()
      .meta({ description: '签收时：提交人与签收人是否同一人（本人确认）' }),
    text: z.string().optional().meta({ description: '签收备注或退回原因' }),
  })
  .meta({ description: '对结果单的签收或退回' })
export type SubmissionDecision = z.infer<typeof submissionDecision>

/**
 * 一份结果单（`task show` 的 delivery 段）。不含提交键与内容摘要：
 * 它们只在原始事件里，开放多角色读取前要另行授权过滤（D15）。
 */
export const submissionView = z
  .strictObject({
    submission_id: submissionId,
    task_id: taskId,
    claim_id: claimId,
    submitted_by: actor,
    summary: z.string().meta({ description: '结论' }),
    fields: z.array(normalizedField),
    deliverable_version: deliverableVersionSchema,
    submitted_at: timestamp,
    checks: z
      .array(checkResult)
      .nullable()
      .meta({ description: '检查结果；task.checked 入账前为 null' }),
    state: submissionState,
    decision: submissionDecision.nullable(),
  })
  .meta({ description: '交付任务的一份结果单' })
export type SubmissionView = z.infer<typeof submissionView>

/**
 * 交结果的回执。不含提交键与内容摘要，也不写出原始密钥。
 * `duplicate` 表示这是同一提交键、同一内容的重复请求，返回的是原来那份提交的当前状态。
 */
export const submissionReceipt = z
  .strictObject({
    task_id: taskId,
    claim_id: claimId,
    submission_id: submissionId,
    state: submissionState,
    duplicate: z.boolean(),
    status: taskStatus.meta({ description: '任务当前状态' }),
    checks: z.array(checkResult),
    decision: submissionDecision.optional(),
  })
  .meta({ description: '交结果的回执' })
export type SubmissionReceipt = z.infer<typeof submissionReceipt>
