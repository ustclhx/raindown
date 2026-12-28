import { z } from 'zod'
import { roleReportInput } from '../chat/schema.ts'
import {
  DOC_FIELD_MAX_BYTES,
  PINNED_FIELD_TYPES,
  pinnedDeliverable,
} from '../deliverables/schema.ts'
import { claimId, submissionId } from '../ledger/delivery.ts'
import { roleClaimData, showTaskQuery } from '../ledger/protocol.ts'
import { deliveryReportRequest } from '../ledger/worker-report.ts'
import {
  briefDeliverable,
  briefField,
  docHistoryPageSchema,
  taskBriefSchema,
} from '../principals/brief.ts'
import { principalModel } from '../principals/types.ts'
import { roleTaskContract } from '../principals/visibility.ts'
import { FLOW_DOC_PAGE_MAX_BYTES } from './schema.ts'

/**
 * 打开之后对外的收发格式（add-flows 1.4、D14）：上报多一个 `model`，`task_show` 多 `claim_id`、`doc`，
 * 说明和合同里的字段类型多 `doc`。现在的格式一个字不变：接口和工具都还用原来的，只有第 4 块在测试里装上
 * 工作流时用这一份。第 6 块把它们并进原处、`ROLE_CLIENT_PROTOCOL` 加一，然后删掉这个文件。
 */

const model = principalModel.optional().meta({ description: '你用的模型' })

/** 上报：只有 `ready` 能带 `model`。不是工作流的任务带了它，中枢返回 400。 */
export const flowReportRequest = z.preprocess((raw, ctx) => {
  if (raw === null || typeof raw !== 'object' || !Object.hasOwn(raw, 'model')) return raw
  const { model: reported, status } = raw as { model?: unknown; status?: unknown }
  if (reported !== undefined && status !== 'ready')
    ctx.addIssue({ code: 'custom', path: ['model'], message: `${String(status)} 不接受 model` })
  return raw
}, deliveryReportRequest.safeExtend({ model }))
export type FlowReportRequest = z.output<typeof flowReportRequest>

/** 读长文：`doc` 是结果单编号，要一起带自己这张任务此刻的领取编号；`part` 从 1 数，不写是第 1 页。 */
export const flowShowQuery = showTaskQuery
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

/** 长文的一页。 */
export const flowDocPage = z
  .strictObject({
    doc: submissionId,
    part: z.number().int().min(1),
    text: z
      .string()
      .refine((s) => Buffer.byteLength(s, 'utf8') <= FLOW_DOC_PAGE_MAX_BYTES, {
        message: `一页最多 ${FLOW_DOC_PAGE_MAX_BYTES} 字节`,
      })
      .meta({ description: `最多 ${FLOW_DOC_PAGE_MAX_BYTES} 字节，不切断一个字` }),
    next: z.number().int().min(2).nullable().meta({ description: '下一页的 part；空表示没有了' }),
  })
  .meta({
    title: '长文的一页',
    description: `一份结果单的全部内容：长文（最多 ${DOC_FIELD_MAX_BYTES} 字节）在前，其余各项在后`,
  })
export type FlowDocPage = z.infer<typeof flowDocPage>

// ---------- 返回 ----------

const deliverable = briefDeliverable
  .extend({ fields: z.array(briefField.extend({ type: z.enum(PINNED_FIELD_TYPES) })) })
  .nullable()

export const flowTaskBrief = taskBriefSchema.extend({ deliverable })
export const flowTaskShowData = z.union([
  flowTaskBrief,
  docHistoryPageSchema,
  roleTaskContract.extend({ deliverable: pinnedDeliverable.nullable() }),
  flowDocPage,
])
export type FlowTaskShowData = z.infer<typeof flowTaskShowData>

const [claimed, ...others] = roleClaimData.options
export const flowClaimData = z.union([
  claimed.extend({ brief: flowTaskBrief.omit({ claim: true }) }),
  ...others,
])

// ---------- 工具 ----------

/** 两个工具打开之后列出的参数：只多三个名字，不另写说明。 */
export const flowReportToolInput = roleReportInput.extend({ model: z.string().optional() })
/** `task_show` 多的两项；`part` 本来就有。 */
export const flowShowToolFields = {
  claim_id: z.string().optional(),
  doc: z.string().optional(),
}
