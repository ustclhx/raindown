import { z } from 'zod'
import { sourceId } from '../sources/schema.ts'

/**
 * 交付约定（`config/deliverables/<名字>.yaml`，add-delivery-tasks D2）的文件格式。
 *
 * 这里统一给出全部长度约束与缺省值，加载（3A）、版本、固定副本与网页表单都复用这一份，
 * 写入时不再截断。检查条目只约束"检查器名 + 参数是数据"：检查器名是否登记、参数是否合法
 * 由加载按登记表逐条核对（D2 的加载顺序：schema → 检查器名 → 参数 → 交叉校验）。
 */

/** 约定名：小写字母开头，由小写字母、数字和 `-` 组成，不超过 48 个字符。 */
export const DELIVERABLE_NAME_RE = /^[a-z][a-z0-9-]{0,47}$/

/** 结果单字段名：小写字母开头，由小写字母、数字和 `_` 组成，不超过 40 个字符。 */
export const DELIVERABLE_FIELD_NAME_RE = /^[a-z][a-z0-9_]{0,39}$/

/** 检查器登记名的写法；是否真的登记过由加载时查登记表决定。 */
export const CHECKER_ID_RE = /^[a-z][a-z0-9_]{0,63}$/

/** 约定版本：补齐缺省值后的规范 JSON 的 SHA-256 前 16 位十六进制（见 `version.ts`）。 */
export const DELIVERABLE_VERSION_RE = /^[0-9a-f]{16}$/

export const DELIVERABLE_TITLE_MAX = 60
export const DELIVERABLE_DESCRIPTION_MAX = 500
export const DELIVERABLE_LABEL_MAX = 60
export const DELIVERABLE_HELP_MAX = 200
export const DELIVERABLE_FIELDS_MAX = 20
export const DELIVERABLE_CHECKS_MIN = 1
export const DELIVERABLE_CHECKS_MAX = 10
/** 所有短文本字段 `max_length` 之和的上限。 */
export const DELIVERABLE_TEXT_TOTAL_MAX = 20_000

export const TEXT_FIELD_MAX_LENGTH = 4000
export const TEXT_FIELD_DEFAULT_MAX_LENGTH = 2000
export const CHOICE_OPTIONS_MIN = 2
export const CHOICE_OPTIONS_MAX = 20
export const CHOICE_OPTION_MAX = 100
export const EVIDENCE_FIELD_MAX_ITEMS = 10
export const EVIDENCE_FIELD_DEFAULT_MAX_ITEMS = 5
export const OBSERVATION_DAYS_MAX = 90
/** 长文最多多少字节（UTF-8），每份约定最多一个；不算进短文本合计（add-flows D8）。 */
export const DOC_FIELD_MAX_BYTES = 32_768
export const DOC_FIELDS_MAX = 1

export const HUMAN_CONFIRM_PROMPT_MAX = 200
export const HUMAN_CONFIRM_DEFAULT_PROMPT = '对照任务目标，看一眼产出是否符合'
export const REQUIRED_FIELDS_MAX = 20

/** 去掉首尾空白后不能为空、且不超过 `max` 个字符的短文本。 */
const nonBlank = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((s) => s.trim().length > 0, { message: '不能为空' })

export const deliverableName = z
  .string()
  .regex(
    DELIVERABLE_NAME_RE,
    '约定名只能由小写字母开头，包含小写字母、数字和 `-`，不超过 48 个字符',
  )
  .meta({ description: '交付约定名，对应 config/deliverables/<名字>.yaml' })

export const deliverableFieldName = z
  .string()
  .regex(
    DELIVERABLE_FIELD_NAME_RE,
    '字段名只能由小写字母开头，包含小写字母、数字和 `_`，不超过 40 个字符',
  )
  .meta({ description: '结果单字段名' })

export const deliverableVersionSchema = z
  .string()
  .regex(DELIVERABLE_VERSION_RE, '约定版本应为 16 位小写十六进制')
  .meta({ description: '约定版本：补齐缺省值后内容的 SHA-256 前 16 位' })

/** 约定文件里能写、角色现在读得到的字段类型。 */
export const DELIVERABLE_FIELD_TYPES = ['text', 'choice', 'number', 'evidence'] as const
/** 中枢固定进任务的副本还能有长文 `doc`（add-flows D8）。约定文件里先按不认识的类型拒绝，add-flows 第 6 块放开。 */
export const PINNED_FIELD_TYPES = [...DELIVERABLE_FIELD_TYPES, 'doc'] as const
export type DeliverableFieldType = (typeof PINNED_FIELD_TYPES)[number]

/** 各种字段共有的部分。 */
const fieldBase = {
  name: deliverableFieldName,
  label: nonBlank(DELIVERABLE_LABEL_MAX).meta({ description: '表单上显示的字段名，1–60 字' }),
  help: z
    .string()
    .max(DELIVERABLE_HELP_MAX)
    .default('')
    .meta({ description: '填写提示，不超过 200 字；缺省为空' }),
}

export const textFieldSpec = z.strictObject({
  ...fieldBase,
  type: z.literal('text'),
  max_length: z
    .number()
    .int()
    .min(1)
    .max(TEXT_FIELD_MAX_LENGTH)
    .default(TEXT_FIELD_DEFAULT_MAX_LENGTH)
    .meta({ description: '最多多少字，1–4000，缺省 2000' }),
})

export const choiceFieldSpec = z.strictObject({
  ...fieldBase,
  type: z.literal('choice'),
  options: z
    .array(nonBlank(CHOICE_OPTION_MAX))
    .min(CHOICE_OPTIONS_MIN)
    .max(CHOICE_OPTIONS_MAX)
    .refine((options) => new Set(options).size === options.length, {
      message: '选项不能重复',
    })
    .meta({ description: '可选的值，2–20 个，不重复，每个 1–100 字' }),
})

export const numberFieldSpec = z
  .strictObject({
    ...fieldBase,
    type: z.literal('number'),
    min: z.number().optional().meta({ description: '最小值（含）' }),
    max: z.number().optional().meta({ description: '最大值（含）' }),
    integer: z.boolean().default(false).meta({ description: '是否只能填整数，缺省 false' }),
  })
  .refine((f) => f.min === undefined || f.max === undefined || f.min <= f.max, {
    message: '最小值不能大于最大值',
    path: ['min'],
  })

export const evidenceFieldSpec = z.strictObject({
  ...fieldBase,
  type: z.literal('evidence'),
  max_items: z
    .number()
    .int()
    .min(1)
    .max(EVIDENCE_FIELD_MAX_ITEMS)
    .default(EVIDENCE_FIELD_DEFAULT_MAX_ITEMS)
    .meta({ description: '最多几条证据线索，1–10，缺省 5' }),
})

export const docFieldSpec = z.strictObject({ ...fieldBase, type: z.literal('doc') })

export const deliverableFieldSpec = z
  .discriminatedUnion('type', [textFieldSpec, choiceFieldSpec, numberFieldSpec, evidenceFieldSpec])
  .meta({ description: '结果单字段：text 短文本、choice 选项、number 数值、evidence 证据线索' })

export const pinnedFieldSpec = z
  .discriminatedUnion('type', [
    textFieldSpec,
    choiceFieldSpec,
    numberFieldSpec,
    evidenceFieldSpec,
    docFieldSpec,
  ])
  .meta({
    description:
      '结果单字段：text 短文本、choice 选项、number 数值、evidence 证据线索、doc 长文（最多 32768 字节）',
  })

/**
 * 一条检查：只有登记名与参数，参数只能是数据。
 * 登记名与参数的合法性由加载按登记表核对，所以这里参数先按任意对象接收。
 */
export const deliverableCheckSpec = z.strictObject({
  checker: z
    .string()
    .regex(CHECKER_ID_RE, '检查器名只能由小写字母开头，包含小写字母、数字和 `_`')
    .meta({ description: '检查器登记名：required_fields、human_confirm 或 hub_probe' }),
  params: z
    .preprocess(
      (raw, ctx) => {
        // YAML 会把 `__proto__` 读成自有键，而 record 解析时会静默丢掉它；
        // 必须在 record 之前拒绝，否则后面的严格参数校验看不到这个未知键。不回显原值。
        if (raw !== null && typeof raw === 'object' && Object.hasOwn(raw, '__proto__')) {
          ctx.addIssue({ code: 'custom', path: ['__proto__'], message: '未知参数 __proto__' })
        }
        return raw
      },
      z.record(z.string(), z.unknown()),
    )
    .default({})
    .meta({ description: '检查器参数，按该检查器的要求填写；缺省为空' }),
})

/** 必填字段检查（`required_fields`）的参数。 */
export const requiredFieldsParams = z
  .strictObject({
    fields: z
      .array(deliverableFieldName)
      .min(1)
      .max(REQUIRED_FIELDS_MAX)
      .meta({ description: '必须填写的字段名，1–20 个' }),
  })
  .meta({ description: 'required_fields 的参数' })

/** 人工确认（`human_confirm`）的参数。 */
export const humanConfirmParams = z
  .strictObject({
    prompt: z
      .string()
      .max(HUMAN_CONFIRM_PROMPT_MAX)
      .default(HUMAN_CONFIRM_DEFAULT_PROMPT)
      .meta({
        description: `验收时给人看的提示，不超过 200 字；缺省"${HUMAN_CONFIRM_DEFAULT_PROMPT}"`,
      }),
  })
  .meta({ description: 'human_confirm 的参数' })

/**
 * 中枢取证（`hub_probe`）的参数（add-observations-and-triage D22）：只有一个数据源标识，不能写地址。
 * 数据源要在建任务时存在、与任务同一项目、是内部的、带探测。
 */
export const hubProbeParams = z
  .strictObject({
    source: sourceId.meta({
      description: '中枢去查的数据源：同一项目里内部的、登记了探测地址的数据源标识',
    }),
  })
  .meta({ description: 'hub_probe 的参数：只有数据源标识' })

export const deliverableObservation = z
  .strictObject({
    days: z.number().int().min(1).max(OBSERVATION_DAYS_MAX),
  })
  .nullable()
  .default(null)
  .meta({
    description:
      '观察期天数（1–90）；只作记录，完成后不会自动检查。要到期检查效果，在决策里写成效目标',
  })

/** 观察期要到期检查效果时该怎么做（后半句；网页把它做成到说明文档的链接）。 */
export const OBSERVATION_MEASURE_HINT = '要到期检查效果，请在决策里写成效目标。'

/**
 * 约定里观察期的说法（deliverable-spec"观察期只保存"）：任务页与 `task show` 同一句。
 * 观察期只保存和显示，签收或自动完成后任务直接是完成；效果改由决策里的成效目标判定（add-decision-outcomes D8）。
 */
export const observationWords = (days: number): string =>
  `观察期 ${days} 天：只作记录，完成后不会自动检查。${OBSERVATION_MEASURE_HINT}`

/** 重要动作只有这六种（add-conversation D11）：动手前要使用者点一次头。 */
export const IMPORTANT_ACTS = ['publish', 'pay', 'message', 'delete', 'access', 'rules'] as const
export const importantAct = z.enum(IMPORTANT_ACTS).meta({
  description:
    '重要动作：publish 发布上线、pay 花钱、message 对外发消息、delete 删数据、access 改权限或密钥、rules 改规范或技能',
})
export type ImportantAct = z.infer<typeof importantAct>

const specOf = <F extends typeof deliverableFieldSpec | typeof pinnedFieldSpec>(field: F) =>
  z.strictObject({
    title: nonBlank(DELIVERABLE_TITLE_MAX).meta({ description: '约定标题，1–60 字' }),
    description: z
      .string()
      .max(DELIVERABLE_DESCRIPTION_MAX)
      .default('')
      .meta({ description: '约定说明，不超过 500 字；缺省为空' }),
    fields: z
      .array(field)
      .max(DELIVERABLE_FIELDS_MAX)
      .meta({ description: '结果单字段，0–20 个，名字不重复' }),
    checks: z
      .array(deliverableCheckSpec)
      .min(DELIVERABLE_CHECKS_MIN)
      .max(DELIVERABLE_CHECKS_MAX)
      .meta({ description: '检查，1–10 条；带人工确认的每张都等使用者签收' }),
    observation: deliverableObservation,
  })

function checkSpec(
  spec: { fields: readonly z.output<typeof pinnedFieldSpec>[] },
  ctx: z.RefinementCtx,
): void {
  const seen = new Set<string>()
  spec.fields.forEach((field, i) => {
    if (seen.has(field.name)) {
      ctx.addIssue({
        code: 'custom',
        path: ['fields', i, 'name'],
        message: '字段名重复',
      })
    }
    seen.add(field.name)
  })
  const textTotal = spec.fields.reduce(
    (sum, field) => (field.type === 'text' ? sum + field.max_length : sum),
    0,
  )
  if (textTotal > DELIVERABLE_TEXT_TOTAL_MAX) {
    ctx.addIssue({
      code: 'custom',
      path: ['fields'],
      message: `所有短文本字段的长度上限之和为 ${textTotal}，不能超过 ${DELIVERABLE_TEXT_TOTAL_MAX}`,
    })
  }
  if (spec.fields.filter((field) => field.type === 'doc').length > DOC_FIELDS_MAX) {
    ctx.addIssue({ code: 'custom', path: ['fields'], message: '长文字段最多只能有一个' })
  }
}

const SPEC_META = { description: '交付约定：交结果时要填什么、谁来验收' }
/** 约定文件的全文（strict，未知键报错），也是角色读到的写法。 */
export const deliverableSpec = specOf(deliverableFieldSpec).superRefine(checkSpec).meta(SPEC_META)
/**
 * 固定进任务的全文，账本、版本和中枢内部都用这一份：比约定文件多认长文（add-flows）和 `acts`
 * （add-conversation，这类活会做哪几种重要动作）。两样都没有的，解析结果和版本与 `deliverableSpec` 相同。
 */
export const pinnedSpec = specOf(pinnedFieldSpec)
  .extend({
    acts: z
      .array(importantAct)
      .min(1)
      .refine((acts) => new Set(acts).size === acts.length, { message: '同一种只能写一次' })
      .optional()
      .meta({ description: '这类活会做哪几种重要动作；写了就要在交结果时写明做了哪几件' }),
  })
  .superRefine(checkSpec)
  .meta(SPEC_META)

const PINNED_META = { description: '建任务时固定的交付约定副本' }
/** 中枢固定进 `task.created` 的约定副本：名字、版本与补齐缺省值后的全文。 */
export const pinnedDeliverable = z
  .strictObject({
    name: deliverableName,
    version: deliverableVersionSchema,
    spec: pinnedSpec,
  })
  .meta(PINNED_META)
/**
 * 角色现在读到的副本：格式里还没有长文和 `acts`，add-flows 第 6 块、add-conversation 第 7 块各自打开自己那一样。
 * 类型上按有长文的算，生成说明的代码不用写两套。
 */
export const rolePinnedDeliverable = pinnedDeliverable
  .extend({ spec: deliverableSpec })
  .meta(PINNED_META) as unknown as typeof pinnedDeliverable

export const CHECKER_PHASES = ['intake', 'review'] as const
export type CheckerPhase = (typeof CHECKER_PHASES)[number]
export const checkerPhase = z.enum(CHECKER_PHASES).meta({
  description: '检查阶段：intake 交结果当场执行，不过就拒收；review 结果单入账后执行',
})

export const SHEET_PROBLEM_CODES = [
  'missing',
  'invalid',
  'unknown_field',
  'secret_suspected',
] as const
export type SheetProblemCode = (typeof SHEET_PROBLEM_CODES)[number]
export const sheetProblemCode = z.enum(SHEET_PROBLEM_CODES)

export const SHEET_PROBLEM_TARGETS = ['field', 'summary', 'sheet'] as const

/**
 * 结果单的一个问题（D5 的 `details.problems`）。
 * `target` 区分问题落在哪：结果单字段（`field` 为字段名）、结论（`summary`）或整份结果单
 * （例如超过总大小，`sheet`）。约定字段可以叫 `summary`，所以不能只靠字段名区分。
 * 含密钥的值不出现在 `message` 里。
 */
export const sheetProblem = z.discriminatedUnion('target', [
  z.strictObject({
    target: z.literal('field'),
    field: z.string(),
    label: z.string(),
    code: sheetProblemCode,
    message: z.string(),
  }),
  z.strictObject({
    target: z.literal('summary'),
    field: z.null(),
    label: z.string(),
    code: sheetProblemCode,
    message: z.string(),
  }),
  z.strictObject({
    target: z.literal('sheet'),
    field: z.null(),
    label: z.string(),
    code: sheetProblemCode,
    message: z.string(),
  }),
])

/** 一条检查的结果（检查器 `run` 的返回）。 */
export const checkOutcome = z.discriminatedUnion('outcome', [
  z.strictObject({ outcome: z.literal('pass') }),
  /** 只有 intake 检查器会给。 */
  z.strictObject({ outcome: z.literal('fail'), problems: z.array(sheetProblem).min(1) }),
  /** 只有 review 检查器会给。 */
  z.strictObject({ outcome: z.literal('needs_human'), prompt: z.string() }),
  /** 只有中枢取证会给：结果单入账时还在路上，结果另记（add-observations-and-triage D22）。 */
  z.strictObject({ outcome: z.literal('pending') }),
])
