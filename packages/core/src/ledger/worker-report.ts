import { z } from 'zod'
import { fail, ok, type Result } from '../result.ts'
import { issueDetail } from '../validation-issue.ts'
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

const reportShape = {
  status: z.enum(['progress', 'question', 'ready', 'blocked', 'failed', 'dropped']),
  summary: text,
  question: text.optional(),
  options: z.array(reportOption).min(2).max(8).optional(),
  recommended: z.string().trim().min(1).max(100).optional(),
  deliverables: z.array(z.string().url().max(2048)).min(1).max(5).optional(),
  missing: text.optional(),
  tried: text.optional(),
  reason: text.optional(),
  handback: z.strictObject({ pr_event_seq: z.number().int().positive(), reason: text }).optional(),
}

function validateReport(r: z.infer<z.ZodObject<typeof reportShape>>, ctx: z.RefinementCtx) {
  const fields = {
    progress: [],
    question: ['question', 'options', 'recommended'],
    ready: ['deliverables'],
    blocked: ['missing', 'tried'],
    failed: ['reason'],
    dropped: ['reason'],
  } as const
  // 按状态收敛输入，避免借非 ready 状态保存未核实的交付物。
  for (const key of [
    'question',
    'options',
    'recommended',
    'deliverables',
    'missing',
    'tried',
    'reason',
  ] as const) {
    if (r[key] !== undefined && !(fields[r.status] as readonly string[]).includes(key))
      ctx.addIssue({ code: 'custom', path: [key], message: `${r.status} 不接受 ${key}` })
  }
  const required = (
    key: 'question' | 'options' | 'recommended' | 'deliverables' | 'missing' | 'tried' | 'reason',
  ) => {
    if (r[key] === undefined)
      ctx.addIssue({ code: 'custom', path: [key], message: `${r.status} 必须提供 ${key}` })
  }
  if (r.status === 'question') {
    required('question')
    required('options')
    required('recommended')
  }
  if (r.options && new Set(r.options.map((o) => o.label)).size !== r.options.length)
    ctx.addIssue({ code: 'custom', path: ['options'], message: '选项标签不能重复' })
  if (r.recommended !== undefined && !r.options?.some((o) => o.label === r.recommended))
    ctx.addIssue({ code: 'custom', path: ['recommended'], message: '推荐项必须是选项标签' })
  if (r.status === 'ready') required('deliverables')
  if (r.status === 'blocked') {
    required('missing')
    required('tried')
  }
  if (r.status === 'failed' || r.status === 'dropped') required('reason')
}

/** worker 调用输入：id 只用于核对，调用者身份始终取自派工令牌。 */
export const workerReportInput = z
  .strictObject({ id: taskId.optional(), ...reportShape })
  .superRefine(validateReport)
/** HTTP 请求由路径指明任务，拒绝在请求体另传身份或任务 id。 */
export const workerReportRequest = z.strictObject(reportShape).superRefine(validateReport)
export type WorkerReportInput = z.infer<typeof workerReportInput>
export type WorkerReport = z.infer<typeof workerReportRequest>
export const workerReportData = z.object({
  seq: z.number().int().positive(),
  attempt: z.number().int().positive(),
})
export const pendingWorkerReport = z.object({
  seq: z.number().int().positive(),
  attempt: z.number().int().positive(),
  ...reportShape,
})

// ---------------------------------------------------------------------------
// 交付任务的上报（add-delivery-tasks D5、D6）
// ---------------------------------------------------------------------------

/** 交付任务上报的状态；`DELIVERY_UNSUPPORTED_STATUSES` 能解析，但中枢返回 `report_status_unsupported`。 */
export const DELIVERY_REPORT_STATUSES = reportShape.status.options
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

const noUrlDeliverables = (key: string) =>
  z
    .never({ error: `交付任务不接受 ${key}，请把产出写进结果单字段 fields` })
    .optional()
    .meta({ description: '交付任务不接受，改用结果单字段 fields' })

const deliveryReportShape = {
  claim_id: claimId,
  status: reportShape.status,
  summary: deliverySummary.meta({ description: 'ready 时是结论；其他状态是一句话说明' }),
  question: text.optional(),
  options: z.array(reportOption).min(2).max(8).optional(),
  recommended: z.string().trim().min(1).max(100).optional(),
  fields: deliveryFields.optional(),
  knowledge: knowledgeReport.optional(),
  idempotency_key: z.string().min(1).max(SUBMISSION_IDEMPOTENCY_KEY_MAX).optional().meta({
    description: '交结果的幂等键；同一领取下同键同内容返回原回执，同键不同内容报冲突',
  }),
  missing: text.optional(),
  tried: text.optional(),
  reason: text.optional(),
  deliverables: noUrlDeliverables('deliverables'),
  handback: noUrlDeliverables('handback'),
}
/** 交付上报一律拒收的键（托管任务的网址交付物与 PR 交回）。 */
const DELIVERY_REJECTED_KEYS: readonly string[] = ['deliverables', 'handback']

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

/** 交付上报各状态可带的字段与必填字段（D6）。 */
const DELIVERY_REPORT_FIELDS: Record<
  DeliveryReportShape['status'],
  { allowed: readonly DeliveryReportKey[]; required: readonly DeliveryReportKey[] }
> = {
  progress: { allowed: [], required: [] },
  question: {
    allowed: ['question', 'options', 'recommended'],
    required: ['question', 'options', 'recommended'],
  },
  ready: { allowed: ['fields', 'knowledge', 'idempotency_key'], required: ['fields'] },
  blocked: { allowed: ['missing', 'tried'], required: ['missing', 'tried'] },
  failed: { allowed: ['reason'], required: ['reason'] },
  // 不要求原因：解析通过后由中枢返回 report_status_unsupported，让上报者看到真正的原因。
  dropped: { allowed: ['reason'], required: [] },
}

/**
 * 某个上报状态可以填写的字段名（未知字段的提示用）：所有状态共有的字段，加上该状态允许的字段；
 * 状态不认识时只给共有字段。全部取自上面的字段表与 schema 键。
 */
export function deliveryReportKeys(status: unknown): string[] {
  const perStatus = new Set<string>(Object.values(DELIVERY_REPORT_FIELDS).flatMap((f) => f.allowed))
  const common = Object.keys(deliveryReportShape).filter(
    (key) => !perStatus.has(key) && !DELIVERY_REJECTED_KEYS.includes(key),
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
}

/**
 * 交付任务上报的 HTTP 请求体（D6）：任务由路径指明，请求体不含 id。
 * 所有状态必须带领取编号；所有状态都不接受网址交付物与 PR 交回；结果单字段与幂等键只给 ready。
 */
export const deliveryReportRequest = z
  .strictObject(deliveryReportShape)
  .superRefine(validateDeliveryReport)
  .meta({ title: 'Delivery task report', description: '交付任务的结果单、提问、卡住与失败' })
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
 * `raindown_report` 操作的合并输入（D6）：顶层仍是对象，取托管、交付两种格式字段的并集，
 * 只校验各字段本身的类型。中枢认证后按可信的任务种类选 `workerReportRequest` 或
 * `deliveryReportRequest` 严格解析；`id` 由操作放进路径，不进请求体。
 */
export const raindownReportInput = z.strictObject({
  id: taskId.optional(),
  ...reportShape,
  claim_id: claimId.optional().meta({ description: '交付任务必填：领取编号' }),
  fields: deliveryFields.optional().meta({ description: '交付任务 ready 时的结果单字段' }),
  knowledge: knowledgeReport.optional(),
  idempotency_key: deliveryReportShape.idempotency_key,
})
export type RaindownReportInput = z.infer<typeof raindownReportInput>

/** 角色会话里 `raindown_report` 列出的参数：交付上报的请求格式加任务编号，去掉一律拒收的键与状态。 */
export const roleReportInput = z
  .strictObject({ id: taskId, ...deliveryReportShape })
  .omit({ deliverables: true, handback: true })
  .extend({
    status: reportShape.status.exclude(DELIVERY_UNSUPPORTED_STATUSES),
    // 清单里只列成对象，形状写在 `roleParams` 那一句里（每个会话都要读，逐层列出来太长）；中枢照样严格核对。
    knowledge: z.looseObject({}).optional(),
  })

/**
 * 交付上报的成功响应（D6）：新提交带正整数序号与 `duplicate: false` 的回执；重复提交序号为空、
 * 回执 `duplicate: true`；提问、卡住、失败只有序号。三条分支都 strict，序号与重复标记不能互相矛盾。
 */
export const deliveryReportData = z.union([
  z
    .strictObject({
      seq: z.number().int().positive(),
      submission: submissionReceipt.extend({ duplicate: z.literal(false) }),
    })
    .meta({ description: '新的结果单已入账' }),
  z
    .strictObject({
      seq: z.null(),
      submission: submissionReceipt.extend({ duplicate: z.literal(true) }),
    })
    .meta({ description: '重复提交：没有写事件，返回原来那份结果单的回执' }),
  z
    .strictObject({ seq: z.number().int().positive() })
    .meta({ description: '提问、卡住或失败已入账' }),
])
export type DeliveryReportData = z.infer<typeof deliveryReportData>
