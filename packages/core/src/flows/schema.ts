import { z } from 'zod'
import {
  CHOICE_OPTION_MAX,
  choiceFieldSpec,
  DELIVERABLE_FIELD_NAME_RE,
  DELIVERABLE_FIELDS_MAX,
  deliverableName,
  docFieldSpec,
  evidenceFieldSpec,
  numberFieldSpec,
  textFieldSpec,
} from '../deliverables/schema.ts'
import { SKILL_NAME_RE } from '../kb/paths.ts'
import { FLOW_SEATS_MAX, flowKey } from '../ledger/basis.ts'
import { codePoints, principalId } from '../principals/types.ts'

/**
 * 一次运行的定义（add-playbook-flows F2）：开始时由做法页的步骤图加项目的岗位编出，每步有人，固定进 `flow.started`；
 * 引擎、停因、决定、运行页只认它。写法对不对在保存做法页时已经核过（`steps.ts`），人选由 `staff.ts` 核。
 */

// ---------- 上限 ----------

export const FLOW_NAME_MAX = 40
export const FLOW_USE_WHEN_MAX = 200
export const FLOW_STEPS_MAX = 12
export const FLOW_PARALLEL = 4
export const FLOW_HOURS = 24
/** 本人一次最多延长几小时。 */
export const FLOW_HOURS_MAX = 168
/** 一个项目同时跑几次，和一天开跑的位置数合计。 */
export const FLOW_RUNS_PER_WORKSPACE = 3
export const FLOW_SEATS_PER_DAY = 120
export const FLOW_BACK_DEFAULT = 2
export const FLOW_BACK_MAX = 5

/** 下一步的说明里：每份摘要、每个短文本字段最多几个字。 */
export const FLOW_BRIEF_SUMMARY_MAX = 300
export const FLOW_BRIEF_TEXT_MAX = 300
/** 按页读长文，每页最多多少字节。 */
export const FLOW_DOC_PAGE_MAX_BYTES = 6000

// ---------- 几种文字 ----------

export const FLOW_ASK_MAX = 1000
export const FLOW_NOTE_MAX = 300
export const FLOW_GOAL_MAX = 300

/**
 * 使用者写的一段话：不能是空的，字数有上限。放不放得进给 bot 的说明要看那张任务还带着什么，
 * 建单前按实际内容试排（`FlowBriefRequired`），这里不定字节数。
 */
const words = (what: string, max: number, description: string) =>
  z
    .string()
    .superRefine((s, ctx) => {
      const n = codePoints(s)
      const add = (message: string) => ctx.addIssue({ code: 'custom', message })
      if (s.trim() === '') add(`${what}不能是空的`)
      else if (n > max) add(`${what}最多 ${max} 个字（现在 ${n} 个字）`)
    })
    .meta({ description, minLength: 1, maxLength: max })

export const flowAsk = words(
  '开跑时写的话',
  FLOW_ASK_MAX,
  `使用者开跑时写的话，1–${FLOW_ASK_MAX} 个字，每一步的说明里都有`,
)
export const flowNote = words(
  '退回时写的话',
  FLOW_NOTE_MAX,
  `使用者退回时写的话，1–${FLOW_NOTE_MAX} 个字`,
)

// ---------- 定义 ----------

/** `by` 写成它，是使用者本人来看，不能拿来当位置的名字。 */
export const FLOW_OWNER = 'owner'

const required = {
  required: z.literal(true).optional().meta({ description: '必填；没写就是选填' }),
}
/** 要交的一项：和交付约定的字段一样写，另写是不是必填。 */
export const stepGive = z.discriminatedUnion('type', [
  textFieldSpec.extend(required),
  choiceFieldSpec.extend(required),
  numberFieldSpec.safeExtend(required),
  evidenceFieldSpec.extend(required),
  docFieldSpec.extend(required),
])

/** 只有一项的"字段: 选项"。 */
const oneChoice = (description: string) =>
  z
    .record(
      z.string().regex(DELIVERABLE_FIELD_NAME_RE, '写一个可选值字段'),
      z.string().min(1).max(CHOICE_OPTION_MAX),
    )
    .refine((r) => Object.keys(r).length === 1, { message: '只能写一项' })
    .meta({ description, minProperties: 1, maxProperties: 1 })

const steps = (description: string) =>
  z
    .array(flowKey)
    .min(1)
    .max(FLOW_STEPS_MAX)
    .refine((s) => new Set(s).size === s.length, { message: '同一步写了两次' })
    .meta({ description, uniqueItems: true })

const people = (description: string) =>
  z
    .array(principalId)
    .min(1, '至少要有一个 bot')
    .max(FLOW_SEATS_MAX, `最多 ${FLOW_SEATS_MAX} 个`)
    .refine((ids) => new Set(ids).size === ids.length, { message: '同一个 bot 写了两次' })
    .meta({ description, uniqueItems: true })

const flowPlace = z.strictObject({
  who: people(`这一步由谁做，1–${FLOW_SEATS_MAX} 个；几个人就是几份`),
  backup: people('报失败时依次换上的候补').optional(),
  different_models: z.literal(true).optional().meta({ description: '几个人的模型要各不相同' }),
})

const workStep = z.strictObject({
  id: flowKey,
  by: flowKey
    .refine((k) => k !== FLOW_OWNER, { message: `${FLOW_OWNER} 指使用者本人` })
    .meta({ description: '用 `places` 里的哪一个；和步骤同名' }),
  post: flowKey.meta({ description: '做法页里写的岗位' }),
  goal: words('做什么', FLOW_GOAL_MAX, `做什么，1–${FLOW_GOAL_MAX} 个字`),
  kind: deliverableName.meta({ description: '算哪类活，规范按它匹配' }),
  gives: z.array(stepGive).min(1).max(DELIVERABLE_FIELDS_MAX).meta({ description: '要交什么' }),
  after: steps('在哪几步之后；不写就是第一批').optional(),
  at_least: z
    .number()
    .int()
    .min(1)
    .max(FLOW_SEATS_MAX)
    .optional()
    .meta({ description: '前面几份里最少要到几份；不写是全部' }),
  separate: z.literal(true).optional().meta({ description: '几份之间互相看不到' }),
  not_by: steps('不能和这几步是同一个 bot').optional(),
  other_model: steps('不能和这几步是同一个模型').optional(),
  back: z
    .strictObject({
      when: oneChoice('自己交了这个值就退回'),
      max: z.number().int().min(1).max(FLOW_BACK_MAX).meta({ description: '最多退几次' }),
    })
    .optional()
    .meta({ description: '交了哪个值就退回前面那一步重做' }),
})
const ownerStep = z.strictObject({
  id: flowKey,
  by: z.literal(FLOW_OWNER),
  after: steps('在哪几步之后'),
  shows: z
    .string()
    .regex(/^[a-z][a-z0-9-]{0,19}\.[a-z][a-z0-9_]{0,39}$/, '写成"步骤.字段"，例如 merge.plan')
    .meta({ description: '使用者看的是哪一步交的哪一项' }),
})
/** 交给 bot 做的一步。 */
export type FlowWorkStep = z.infer<typeof workStep>
/** 使用者来看的一步。 */
export type FlowOwnerStep = z.infer<typeof ownerStep>
export type FlowStep = FlowWorkStep | FlowOwnerStep
export type FlowPlace = z.infer<typeof flowPlace>

export const flowDefinition = z
  .strictObject({
    id: z
      .string()
      .regex(SKILL_NAME_RE, '要是做法页的技能名')
      .meta({ description: '做法页的技能名' }),
    name: words('名字', FLOW_NAME_MAX, `名字，1–${FLOW_NAME_MAX} 个字`),
    use_when: words('什么时候用', FLOW_USE_WHEN_MAX, `什么时候用，1–${FLOW_USE_WHEN_MAX} 个字`),
    places: z.record(flowKey, flowPlace).meta({ description: '每一步由谁做，键是步骤的标识' }),
    limits: z.strictObject({
      hours: z.number().int().min(1).meta({ description: '跑到几小时停下来问' }),
      parallel: z.number().int().min(1).meta({ description: '同时做几份' }),
    }),
    steps: z
      .array(z.union([ownerStep, workStep]))
      .min(1)
      .max(FLOW_STEPS_MAX)
      .meta({ description: '有哪些步骤，先后由 after 决定' }),
    result: flowKey.meta({ description: '哪一步交的是最后结果' }),
    expect: oneChoice('最后结果的哪一项选了哪个值才算符合预期').optional(),
  })
  .meta({ title: '一次运行的定义', description: '由做法页和项目的岗位编出，开始时固定' })
export type FlowDefinition = z.infer<typeof flowDefinition>

export const isOwnerStep = (step: FlowStep): step is FlowOwnerStep => step.by === FLOW_OWNER

/** 这一步由谁做；没有是 undefined。只认自己写的键：标识可以叫 `constructor`。 */
export const placeOfStep = (def: FlowDefinition, step: FlowWorkStep): FlowPlace | undefined =>
  Object.hasOwn(def.places, step.by) ? def.places[step.by] : undefined

/** 这份定义一次有几份活：使用者看的不算。升级前的定义也用它算当天的份数。 */
export const flowSeats = (def: {
  places: Readonly<Record<string, Pick<FlowPlace, 'who'>>>
  steps: readonly { by: string }[]
}): number =>
  def.steps.reduce(
    (n, s) => n + (Object.hasOwn(def.places, s.by) ? (def.places[s.by]?.who.length ?? 0) : 0),
    0,
  )

// ---------- 问题 ----------

export const FLOW_PROBLEM_CODES = [
  'post_missing',
  'post_broken',
  'post_short',
  'same_person',
  'person_missing',
  'person_workspace',
  'person_dispatches',
  'person_pages',
  'model_missing',
  'model_same',
  'reads_external',
  // 按实际内容试排，给 bot 的说明放不下
  'too_long',
] as const
export type FlowProblemCode = (typeof FLOW_PROBLEM_CODES)[number]

/** 开始前要先处理的一处。 */
export interface FlowProblem {
  /** 哪个岗位；和岗位无关的（话太长）为 null。 */
  post: string | null
  code: FlowProblemCode
  /** 给使用者看的：哪里不对、怎么改。提到 bot 写 `flowPersonName` 给的名字，页面原样显示。 */
  message: string
  /** 和哪几个 bot 有关；页面据此写在那个人旁边。 */
  who?: string[]
}
