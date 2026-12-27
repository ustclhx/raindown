import type { z } from 'zod'
import type { NormalizedField, SubmissionKnowledge } from '../ledger/delivery.ts'
import type {
  CheckerPhase,
  checkOutcome,
  deliverableCheckSpec,
  deliverableFieldSpec,
  deliverableSpec,
  pinnedDeliverable,
  sheetProblem,
  storedDeliverableSpec,
} from './schema.ts'

/** 补齐缺省值后的约定全文（固定副本里存的就是它）。 */
export type DeliverableSpec = z.output<typeof deliverableSpec>
/** 账本里存的约定全文：另有 `acts`。 */
export type StoredDeliverableSpec = z.output<typeof storedDeliverableSpec>
/** 约定文件的写法（缺省值可以省略）。 */
export type DeliverableSpecInput = z.input<typeof deliverableSpec>
export type DeliverableFieldSpec = z.output<typeof deliverableFieldSpec>
export type DeliverableCheckSpec = z.output<typeof deliverableCheckSpec>

/** 中枢固定进任务的约定副本 `{ name, version, spec }`。 */
export type PinnedDeliverable = z.output<typeof pinnedDeliverable>

/** 结果单的一个问题：`{ target, field, label, code, message }`。 */
export type SheetProblem = z.output<typeof sheetProblem>

/** 一条检查的结果：通过、不通过（只有 intake）、需要人看（只有 review）。 */
export type CheckOutcome = z.output<typeof checkOutcome>

/** 约定本身的一个问题（加载与交叉校验用）：`path` 是约定里的位置，例如 `fields.0.type`。 */
export interface SpecProblem {
  path: string
  message: string
}

/** 按固定副本规范化后的结果单：结论 + 按副本字段顺序排列、只含已填字段的数组。 */
export interface NormalizedSheet {
  summary: string
  fields: NormalizedField[]
  /** 用了哪几条知识、有什么问题（add-knowledge-evolution D1）；没写就没有这一项。 */
  knowledge?: SubmissionKnowledge
}

/**
 * 检查器登记项（D3）。登记表的键与 `id` 相同；约定里的 `checker` 按自有键查表。
 * `params` 是 strict 的 zod schema，只能描述数据。
 */
export interface CheckerDef<P> {
  /** 约定文件里引用的登记名。 */
  id: string
  /** 页面上显示的名字。 */
  label: string
  /** intake：交结果当场跑，不过就拒收；review：入账后跑。 */
  phase: CheckerPhase
  /** 参数 schema；输出（补齐缺省值后）就是固定副本里存的参数。 */
  params: z.ZodType<P, unknown>
  /** 参数与约定其他部分的交叉校验，例如必填字段必须是约定中的字段。 */
  crossCheck?(params: P, spec: DeliverableSpec): SpecProblem[]
  run(sheet: NormalizedSheet, params: P, spec: DeliverableSpec): CheckOutcome
}
