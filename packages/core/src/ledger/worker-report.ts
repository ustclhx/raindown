import { z } from 'zod'
import { principalModel } from '../principals/types.ts'
import { fail, ok, type Result } from '../result.ts'
import { issueDetail } from '../validation-issue.ts'
import { approvalReceipt, didList, importantThing, noteId, notesUnread } from './approval-notes.ts'
import { taskId } from './common.ts'
import {
  claimId,
  KNOWLEDGE_PROBLEM_KINDS,
  KNOWLEDGE_PROBLEMS_MAX,
  KNOWLEDGE_USED_MAX,
  SUBMISSION_IDEMPOTENCY_KEY_MAX,
  SUBMISSION_SUMMARY_MAX,
  submissionReceipt,
} from './delivery.ts'
import { PROTOCOL_MESSAGE_MAX } from './redact.ts'

const text = z.string().trim().min(1).max(PROTOCOL_MESSAGE_MAX)
export const reportOption = z.strictObject({
  label: z.string().trim().min(1).max(100),
  description: text,
})
export const reportQuestion = z
  .strictObject({
    text,
    options: z.array(reportOption).min(2).max(8),
    recommended: z.string().trim().min(1).max(100),
  })
  .superRefine((q, ctx) => {
    if (new Set(q.options.map((o) => o.label)).size !== q.options.length)
      ctx.addIssue({ code: 'custom', path: ['options'], message: '选项标签不能重复' })
    if (!q.options.some((o) => o.label === q.recommended))
      ctx.addIssue({ code: 'custom', path: ['recommended'], message: '推荐项必须是选项标签' })
  })
export type ReportQuestion = z.infer<typeof reportQuestion>

/**
 * 交付任务上报的状态，`approval` 是动手前申请点头（add-conversation D11）；`DELIVERY_UNSUPPORTED_STATUSES`
 * 能解析，但中枢返回 `report_status_unsupported`。
 */
export const DELIVERY_REPORT_STATUSES = [
  'progress',
  'question',
  'ready',
  'blocked',
  'failed',
  'dropped',
  'approval',
] as const
export const DELIVERY_UNSUPPORTED_STATUSES = ['progress', 'dropped'] as const
export const isUnsupportedDeliveryStatus = (
  status: string,
): status is (typeof DELIVERY_UNSUPPORTED_STATUSES)[number] =>
  (DELIVERY_UNSUPPORTED_STATUSES as readonly string[]).includes(status)

const deliverySummary = z.string().trim().min(1).max(SUBMISSION_SUMMARY_MAX)
/** 结果单字段的原始值：文本、选项为字符串，数值为数字，证据为字符串数组；按固定副本规范化。 */
export const deliveryFieldValue = z.union([z.string(), z.number(), z.array(z.string())])
export type DeliveryFieldValue = z.infer<typeof deliveryFieldValue>
export type DeliveryFields = Record<string, DeliveryFieldValue>

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * 逐项复制全部自有键到没有原型的对象：`__proto__` 这类键原样保留为普通字段，
 * 交给按固定副本的规范化报告 `unknown_field`（D5：有未知字段时禁止查键）。
 * 不能用 `z.record`：它把结果写进普通对象，`__proto__` 会被当成原型而静默丢掉。
 */
function copyOwnFields(value: unknown): unknown {
  if (!isPlainRecord(value)) return value
  const out: Record<string, unknown> = Object.create(null)
  for (const key of Object.keys(value)) {
    Object.defineProperty(out, key, {
      value: value[key],
      enumerable: true,
      writable: true,
      configurable: true,
    })
  }
  return out
}

const { $schema: _, ...fieldValueJsonSchema } = z.toJSONSchema(deliveryFieldValue)

/** 结果单字段（合并输入与交付请求共用）：键不限于约定里的字段，是否认识由规范化判断。 */
export const deliveryFields = z
  .preprocess(
    copyOwnFields,
    z.unknown().superRefine((value, ctx) => {
      if (!isPlainRecord(value)) {
        ctx.addIssue({ code: 'custom', message: '结果单字段应为对象：键是字段名' })
        return
      }
      for (const key of Object.keys(value)) {
        const parsed = deliveryFieldValue.safeParse(value[key])
        if (!parsed.success)
          ctx.addIssue({
            code: 'custom',
            path: [key],
            message: '字段值应为文本、数字或文本列表',
          })
      }
    }),
  )
  .meta({
    type: 'object',
    additionalProperties: fieldValueJsonSchema,
    description: '结果单字段：键是约定里的字段名',
  }) as unknown as z.ZodType<DeliveryFields>

/**
 * 交结果时顺手写的 `knowledge`（add-knowledge-evolution D1）：这里只看形状，标识、说明的核对在规范化里，
 * 问题连同字段的问题一次返回、写明第几项。
 */
export const knowledgeReport = z
  .strictObject({
    used: z.array(z.string()).max(KNOWLEDGE_USED_MAX).optional(),
    problems: z
      .array(
        z.strictObject({
          kind: z.enum(KNOWLEDGE_PROBLEM_KINDS),
          id: z.string().optional(),
          note: z.string(),
        }),
      )
      .max(KNOWLEDGE_PROBLEMS_MAX)
      .optional(),
  })
  .meta({
    description:
      'ready 时可选：used 是用到的知识条目标识；problems 是知识里的问题，wrong、outdated 要写 id，missing 不写',
  })
export type KnowledgeReport = z.infer<typeof knowledgeReport>

const deliveryReportShape = {
  claim_id: claimId,
  status: z.enum(DELIVERY_REPORT_STATUSES),
  summary: deliverySummary.meta({ description: 'ready 时是结论；其他状态是一句话说明' }),
  question: text.optional(),
  options: z.array(reportOption).min(2).max(8).optional(),
  recommended: z.string().trim().min(1).max(100).optional(),
  fields: deliveryFields.optional(),
  knowledge: knowledgeReport.optional(),
  idempotency_key: z.string().min(1).max(SUBMISSION_IDEMPOTENCY_KEY_MAX).optional().meta({
    description:
      '重发号：交结果、提问、报卡住、报失败都可以带；同一领取下同号同内容返回原来的结果，同号换了内容或状态报冲突',
  }),
  missing: text.optional(),
  tried: text.optional(),
  reason: text.optional(),
  model: principalModel.optional().meta({ description: '你用的模型；只有工作流的任务能写' }),
  did: didList.optional().meta({
    description:
      'ready 时写明做了哪几件重要的事，点过头的写 approval_id；approval 时只写要做的那一件',
  }),
  seen_note: noteId.optional().meta({
    description: '交结果时确认看过的最后一条补话；回执里有 notes_unread 时才用得上',
  }),
  deliverables: z
    .never({ error: '交付任务不接受 deliverables，请把产出写进结果单字段 fields' })
    .optional()
    .meta({ description: '交付任务不接受，改用结果单字段 fields' }),
}
type DeliveryReportShape = z.infer<z.ZodObject<typeof deliveryReportShape>>
type DeliveryReportKey =
  | 'question'
  | 'options'
  | 'recommended'
  | 'fields'
  | 'knowledge'
  | 'idempotency_key'
  | 'missing'
  | 'tried'
  | 'reason'
  | 'model'
  | 'did'
  | 'seen_note'

/** 交付上报各状态可带的字段与必填字段（D6）。 */
const DELIVERY_REPORT_FIELDS: Record<
  DeliveryReportShape['status'],
  { allowed: readonly DeliveryReportKey[]; required: readonly DeliveryReportKey[] }
> = {
  progress: { allowed: [], required: [] },
  question: {
    allowed: ['question', 'options', 'recommended', 'idempotency_key'],
    required: ['question', 'options', 'recommended'],
  },
  ready: {
    allowed: ['fields', 'knowledge', 'idempotency_key', 'model', 'did', 'seen_note'],
    required: ['fields'],
  },
  blocked: { allowed: ['missing', 'tried', 'idempotency_key'], required: ['missing', 'tried'] },
  failed: { allowed: ['reason', 'idempotency_key'], required: ['reason'] },
  // 不要求原因：解析通过后由中枢返回 report_status_unsupported，让上报者看到真正的原因。
  dropped: { allowed: ['reason'], required: [] },
  approval: { allowed: ['did', 'idempotency_key'], required: [] },
}

/**
 * 某个上报状态可以填写的字段名（未知字段的提示用）：所有状态共有的字段，加上该状态允许的字段；
 * 状态不认识时只给共有字段。全部取自上面的字段表与 schema 键。
 */
export function deliveryReportKeys(status: unknown): string[] {
  const perStatus = new Set<string>(Object.values(DELIVERY_REPORT_FIELDS).flatMap((f) => f.allowed))
  const common = Object.keys(deliveryReportShape).filter(
    (key) => !perStatus.has(key) && key !== 'deliverables',
  )
  const fields = Object.hasOwn(DELIVERY_REPORT_FIELDS, String(status))
    ? DELIVERY_REPORT_FIELDS[status as DeliveryReportShape['status']].allowed
    : []
  return [...common, ...fields]
}

function validateDeliveryReport(r: DeliveryReportShape, ctx: z.RefinementCtx) {
  const { allowed, required } = DELIVERY_REPORT_FIELDS[r.status]
  for (const key of [
    'question',
    'options',
    'recommended',
    'fields',
    'knowledge',
    'idempotency_key',
    'missing',
    'tried',
    'reason',
    'model',
    'did',
    'seen_note',
  ] as const) {
    if (r[key] !== undefined && !allowed.includes(key))
      ctx.addIssue({ code: 'custom', path: [key], message: `${r.status} 不接受 ${key}` })
  }
  for (const key of required) {
    if (r[key] === undefined)
      ctx.addIssue({ code: 'custom', path: [key], message: `${r.status} 必须提供 ${key}` })
  }
  if (r.status === 'question') {
    const question = toReportQuestion(r)
    if (!question.ok && required.every((key) => r[key] !== undefined))
      for (const issue of question.error.details as z.core.$ZodIssue[])
        ctx.addIssue({ code: 'custom', path: issue.path, message: issue.message })
  }
  if (r.status !== 'approval') return
  if (r.idempotency_key === undefined)
    ctx.addIssue({
      code: 'custom',
      path: ['idempotency_key'],
      message: 'approval 必须带 idempotency_key：同一件重发用同一个，另一件换新的',
    })
  if (r.did?.length !== 1 || !importantThing.safeParse(r.did[0]).success)
    ctx.addIssue({
      code: 'custom',
      path: ['did'],
      message: 'approval 要在 did 里写一件：[{action, target, detail}]，几件分几次问',
    })
}

/**
 * 交付任务上报的 HTTP 请求体（D6）：任务由路径指明，请求体不含 id。
 * 所有状态必须带领取编号；所有状态都不接受网址交付物；结果单字段只给 ready，重发号四种上报通用（add-bot-connect D14）。
 */
export const deliveryReportRequest = z
  .strictObject(deliveryReportShape)
  .superRefine(validateDeliveryReport)
  .meta({
    title: 'Delivery task report',
    description: '交付任务的结果单、提问、卡住、失败与申请点头',
  })
export type DeliveryReportRequest = z.infer<typeof deliveryReportRequest>

/**
 * 把交付上报的扁平提问（`question`、`options`、`recommended`）转成账本里的完整提问
 * （`task.blocked.question`，即 `reportQuestion`）：问题映射为 `text`，选项与推荐项原样保留。
 * 缺推荐项或推荐项不是任何选项的标签时返回 `invalid_arguments`。
 */
export function toReportQuestion(input: {
  question?: string | undefined
  options?: readonly { label: string; description: string }[] | undefined
  recommended?: string | undefined
}): Result<ReportQuestion> {
  const parsed = reportQuestion.safeParse({
    text: input.question,
    options: input.options,
    recommended: input.recommended,
  })
  if (parsed.success) return ok(parsed.data)
  const issues = parsed.error.issues.map((issue) =>
    issue.path[0] === 'text' ? { ...issue, path: ['question', ...issue.path.slice(1)] } : issue,
  )
  return fail(
    'usage',
    'invalid_arguments',
    `提问不合法：${issues.map((i) => `${i.path.join('.') || '（整体）'}：${issueDetail(i, () => '请删掉', false)}`).join('；')}`,
    issues,
  )
}

/**
 * `raindown_report` 操作的通用输入：交付上报的请求体加任务编号；`id` 由操作放进路径，不进请求体。申请点头、
 * `did`、`seen_note` 和工作流用的 `model` 只有角色会话有（`roleReportInput`）。
 */
export const raindownReportInput = z
  .strictObject({ id: taskId, ...deliveryReportShape })
  .omit({ deliverables: true, model: true, did: true, seen_note: true })
  .extend({ status: z.enum(DELIVERY_REPORT_STATUSES).exclude(['approval']) })
export type RaindownReportInput = z.infer<typeof raindownReportInput>

/** 交结果时顺带告诉角色还有没有活（add-bot-connect D13），它就能接着领；本人交的没有。 */
const remaining = z
  .number()
  .int()
  .nonnegative()
  .optional()
  .meta({ description: '还有几张能给你；本人交的没有这一项' })

/**
 * 交付上报的成功响应（D6）：新提交带正整数序号与 `duplicate: false` 的回执；重复提交序号为空、
 * 回执 `duplicate: true`；申请点头带编号、此刻的结论和链接；
 * 提问、卡住、失败只有序号，用原来的重发号重发的是原序号加 `duplicate: true`。各条分支都 strict，序号与重复标记不能互相矛盾。
 */
export const deliveryReportData = z.union([
  z
    .strictObject({
      seq: z.number().int().positive(),
      submission: submissionReceipt.extend({ duplicate: z.literal(false) }),
      remaining,
    })
    .meta({ description: '新的结果单已入账' }),
  z
    .strictObject({
      seq: z.null(),
      submission: submissionReceipt.extend({ duplicate: z.literal(true) }),
      remaining,
      // 靠内容认出重发时，附上它还没确认看过的补话（add-conversation D13），带上编号再交才是新的一次。
      notes_unread: notesUnread.optional(),
    })
    .meta({ description: '重复提交：没有写事件，返回原来那份结果单的回执' }),
  approvalReceipt,
  z
    .strictObject({
      seq: z.number().int().positive(),
      duplicate: z.literal(true).optional().meta({
        description: '用原来的重发号重发的：没有写事件，seq 是原来那次的',
      }),
    })
    .meta({ description: '提问、卡住或失败已入账' }),
])
export type DeliveryReportData = z.infer<typeof deliveryReportData>
