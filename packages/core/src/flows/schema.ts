import { z } from 'zod'
import {
  CHOICE_OPTION_MAX,
  DELIVERABLE_FIELD_NAME_RE,
  DOC_FIELD_MAX_BYTES,
} from '../deliverables/schema.ts'
import { FLOW_SEATS_MAX, flowKey } from '../ledger/basis.ts'
import { codePoints, principalId } from '../principals/types.ts'
import { issueDetail } from '../validation-issue.ts'

/**
 * 工作流的定义（add-flows D1）：`config/flows/<项目标识>/<工作流标识>.yaml` 的写法，和它的各项上限（D10）。
 *
 * 这里只核写法：键、类型、长短、单独一项的取值。要对着别的步骤、位置和角色才知道对不对的
 * （引用、次序、五条限制、谁能接），由 `checkFlow` 核，签名在 `types.ts`。
 */

// ---------- 上限 ----------

export const FLOW_NAME_MAX = 40
export const FLOW_USE_WHEN_MAX = 200
export const FLOW_STEPS_MAX = 12
export const FLOW_PLACES_MAX = 12
export const FLOW_GIVES_MAX = 6
export const FLOW_OPTIONS_MIN = 2
export const FLOW_OPTIONS_MAX = 6
/** 一次运行里全部步骤的位置合计；重做不另算。 */
export const FLOW_RUN_SEATS_MAX = 20
export const FLOW_PARALLEL_DEFAULT = 4
export const FLOW_PARALLEL_MAX = 8
export const FLOW_HOURS_DEFAULT = 24
export const FLOW_HOURS_MAX = 168
/** 一个项目同时跑几次，和一天开跑的位置数合计。 */
export const FLOW_RUNS_PER_WORKSPACE = 3
export const FLOW_SEATS_PER_DAY = 120
export const FLOW_BACK_DEFAULT = 2
export const FLOW_BACK_MAX = 5

/** 交上来的几种内容各多长（`line`、`list` 按字算，`doc` 按字节算）。 */
export const FLOW_LINE_MAX = 300
export const FLOW_LIST_MAX = 2000
export const FLOW_DOC_MAX_BYTES = DOC_FIELD_MAX_BYTES
/** 下一步的说明里：每份摘要、每个 `list` 最多几个字。 */
export const FLOW_BRIEF_SUMMARY_MAX = 300
export const FLOW_BRIEF_LIST_MAX = 200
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

/** 要交的一项：长文、一句话、一行一条，或者写成数组的可选值。 */
export const flowGive = z
  .union(
    [
      z.enum(['doc', 'line', 'list']),
      z
        .array(z.string().min(1).max(CHOICE_OPTION_MAX))
        .min(FLOW_OPTIONS_MIN)
        .max(FLOW_OPTIONS_MAX)
        .refine((o) => new Set(o).size === o.length, { message: '可选值不能重复' })
        .refine((o) => o.every((v) => v.trim() !== ''), { message: '可选值不能是空的' }),
    ],
    { error: '只能写 doc、line、list，或者一组可选值' },
  )
  .meta({
    description: `doc 长文、line 一句话（≤${FLOW_LINE_MAX} 字）、list 一行一条（≤${FLOW_LIST_MAX} 字）、写成数组的是可选值（${FLOW_OPTIONS_MIN}–${FLOW_OPTIONS_MAX} 个）`,
  })
export type FlowGive = z.infer<typeof flowGive>

const GIVE_NAME_RE = new RegExp(`${DELIVERABLE_FIELD_NAME_RE.source.slice(0, -1)}\\??$`)

/** 去掉表示"可以不填"的问号。 */
export const giveName = (key: string): string => (key.endsWith('?') ? key.slice(0, -1) : key)
export const giveOptional = (key: string): boolean => key.endsWith('?')

export const flowGives = z
  .record(
    z.string().regex(GIVE_NAME_RE, '名字要小写字母开头，只能有小写字母、数字和 _，后面可以加 ?'),
    flowGive,
  )
  .superRefine((gives, ctx) => {
    const add = (message: string) => ctx.addIssue({ code: 'custom', message })
    const keys = Object.keys(gives)
    if (keys.length < 1 || keys.length > FLOW_GIVES_MAX) add(`要交的有 1–${FLOW_GIVES_MAX} 项`)
    if (keys.length > 0 && keys.every(giveOptional))
      add('至少要有一项必填：把最要紧的那一项名字后面的 ? 去掉')
    if (new Set(keys.map(giveName)).size !== keys.length)
      add('同一个名字写了两次（加不加 ? 算同一个）')
    if (Object.values(gives).filter((g) => g === 'doc').length > 1) add('长文（doc）最多一项')
  })
  .meta({
    description: '要交什么：名字后面加 ? 是可以不填，至少一项必填',
    maxProperties: FLOW_GIVES_MAX,
  })

/** 只有一项的"字段: 值"。 */
const oneChoice = (key: RegExp, keyMessage: string, description: string) =>
  z
    .record(z.string().regex(key, keyMessage), z.string().min(1).max(CHOICE_OPTION_MAX))
    .refine((r) => Object.keys(r).length === 1, { message: '只能写一个条件' })
    .meta({ description, minProperties: 1, maxProperties: 1 })

const STEP_FIELD_RE = /^[a-z][a-z0-9-]{0,19}\.[a-z][a-z0-9_]{0,39}$/

/** 第 3 期才有的键：单独报"还不支持"，免得人以为写错了字。 */
export const FLOW_LATER_KEYS = ['each', 'every', 'expect', 'links'] as const
const later = z.never({ error: '还不支持' }).optional().meta({ description: '还不支持' })
const laterKeys = { each: later, every: later, expect: later, links: later }

const steps = (description: string) =>
  z
    .array(flowKey)
    .min(1)
    .max(FLOW_STEPS_MAX)
    .refine((s) => new Set(s).size === s.length, { message: '同一步写了两次' })
    .meta({ description, uniqueItems: true })

const people = (min: number, description: string) =>
  z
    .array(principalId)
    .min(min, '至少要有一个 bot')
    .max(FLOW_SEATS_MAX, `最多 ${FLOW_SEATS_MAX} 个`)
    .refine((ids) => new Set(ids).size === ids.length, { message: '同一个 bot 写了两次' })
    .meta({ description, uniqueItems: true })

const flowPlace = z.strictObject({
  who: people(1, `这个位置上是谁，1–${FLOW_SEATS_MAX} 个；几个人就是几份`),
  backup: people(1, '报失败时依次换上的候补').optional(),
  different_models: z.literal(true).optional().meta({ description: '几个人的模型要各不相同' }),
})

const stepShape = {
  id: flowKey,
  by: flowKey.meta({ description: `哪个位置来做；写 ${FLOW_OWNER} 是使用者来看` }),
  goal: words('做什么', FLOW_GOAL_MAX, `做什么，1–${FLOW_GOAL_MAX} 个字`).optional(),
  gives: flowGives.optional(),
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
  when: oneChoice(
    STEP_FIELD_RE,
    '写成"步骤.字段"，例如 review.verdict',
    '前面某一步交了这个值才做，例如 {review.verdict: ok}',
  ).optional(),
  back: z
    .strictObject({
      when: oneChoice(
        DELIVERABLE_FIELD_NAME_RE,
        '写这一步要交的一个可选值字段',
        '自己交了这个值就退回',
      ),
      max: z
        .number()
        .int()
        .min(1)
        .max(FLOW_BACK_MAX)
        .default(FLOW_BACK_DEFAULT)
        .meta({ description: `最多退几次，1–${FLOW_BACK_MAX}，缺省 ${FLOW_BACK_DEFAULT}` }),
    })
    .optional()
    .meta({ description: '交了哪个值就退回前面那一步重做' }),
  shows: z
    .string()
    .regex(STEP_FIELD_RE, '写成"步骤.字段"，例如 merge.plan')
    .optional()
    .meta({ description: '使用者看的是哪一步交的哪一项' }),
  ...laterKeys,
}
type StepShape = z.infer<z.ZodObject<typeof stepShape>>

/** 使用者来看的一步只能写这几项。 */
const OWNER_KEYS: readonly string[] = ['id', 'by', 'after', 'when', 'shows']

const flowStep = z.strictObject(stepShape).superRefine((s, ctx) => {
  const add = (key: string, message: string) =>
    ctx.addIssue({ code: 'custom', path: [key], message })
  if (s.by === FLOW_OWNER) {
    for (const key of Object.keys(s))
      if (s[key as keyof StepShape] !== undefined && !OWNER_KEYS.includes(key))
        add(key, '使用者来看的一步不写这一项')
    if (s.after === undefined) add('after', '要写明在哪一步之后看')
    if (s.shows === undefined) add('shows', '要写明看的是哪一步交的哪一项')
    return
  }
  if (s.goal === undefined) add('goal', '要写明做什么')
  if (s.gives === undefined) add('gives', '要写明交什么')
  if (s.shows !== undefined) add('shows', '只有使用者来看的一步才写这一项')
})

/** 交给 bot 做的一步。 */
export interface FlowWorkStep {
  id: string
  /** 位置的名字，不会是 `owner`。 */
  by: string
  goal: string
  /** 键可能带 `?`，用 `giveName`、`giveOptional` 读。 */
  gives: Record<string, FlowGive>
  after?: string[] | undefined
  at_least?: number | undefined
  separate?: true | undefined
  not_by?: string[] | undefined
  other_model?: string[] | undefined
  /** 只有一项，键是"步骤.字段"。 */
  when?: Record<string, string> | undefined
  /** `when` 只有一项，键是自己要交的字段。 */
  back?: { when: Record<string, string>; max: number } | undefined
}

/** 使用者来看的一步。 */
export interface FlowOwnerStep {
  id: string
  by: typeof FLOW_OWNER
  after: string[]
  /** "步骤.字段"。 */
  shows: string
  when?: Record<string, string> | undefined
}
export type FlowStep = FlowWorkStep | FlowOwnerStep

export interface FlowPlace {
  who: string[]
  backup?: string[] | undefined
  different_models?: true | undefined
}

export interface FlowDefinition {
  id: string
  name: string
  use_when: string
  places: Record<string, FlowPlace>
  limits: { hours: number; parallel: number }
  steps: FlowStep[]
}

export const flowDefinition = z
  .strictObject({
    id: flowKey,
    name: words('名字', FLOW_NAME_MAX, `名字，1–${FLOW_NAME_MAX} 个字`),
    use_when: words('什么时候用', FLOW_USE_WHEN_MAX, `什么时候用，1–${FLOW_USE_WHEN_MAX} 个字`),
    places: z
      .record(
        flowKey.refine((k) => k !== FLOW_OWNER, {
          message: `${FLOW_OWNER} 指使用者本人，位置要换个名字`,
        }),
        flowPlace,
      )
      .refine((p) => Object.keys(p).length >= 1 && Object.keys(p).length <= FLOW_PLACES_MAX, {
        message: `要有 1–${FLOW_PLACES_MAX} 个位置`,
      })
      .meta({ description: '有哪些位置，每个位置上是谁', maxProperties: FLOW_PLACES_MAX }),
    limits: z
      .strictObject({
        hours: z
          .number()
          .int()
          .min(1)
          .max(FLOW_HOURS_MAX)
          .default(FLOW_HOURS_DEFAULT)
          .meta({ description: `跑到几小时停下来问，1–${FLOW_HOURS_MAX}` }),
        parallel: z
          .number()
          .int()
          .min(1)
          .max(FLOW_PARALLEL_MAX)
          .default(FLOW_PARALLEL_DEFAULT)
          .meta({ description: `同时做几份，1–${FLOW_PARALLEL_MAX}` }),
      })
      .default({ hours: FLOW_HOURS_DEFAULT, parallel: FLOW_PARALLEL_DEFAULT }),
    steps: z
      .array(flowStep)
      .min(1)
      .max(FLOW_STEPS_MAX, `最多 ${FLOW_STEPS_MAX} 步`)
      .meta({ description: '有哪些步骤，先后由 after 决定' }),
    ...laterKeys,
  })
  .meta({
    title: '工作流',
    description: '几个 bot 怎么一起做一件事：config/flows/<项目标识>/<工作流标识>.yaml',
  }) as unknown as z.ZodType<FlowDefinition, unknown>

export const isOwnerStep = (step: FlowStep): step is FlowOwnerStep => step.by === FLOW_OWNER

/** 这一步的位置；没有这个位置是 undefined。只认自己写的键：标识可以叫 `constructor`。 */
export const placeOfStep = (def: FlowDefinition, step: FlowWorkStep): FlowPlace | undefined =>
  Object.hasOwn(def.places, step.by) ? def.places[step.by] : undefined

/** 这份定义一次有几份活：全部步骤的位置合计，使用者看的不算。引用不到的位置算 0。 */
export const flowSeats = (def: FlowDefinition): number =>
  def.steps.reduce((n, s) => n + (isOwnerStep(s) ? 0 : (placeOfStep(def, s)?.who.length ?? 0)), 0)

// ---------- 问题 ----------

export const FLOW_PROBLEM_CODES = [
  // 写法（`parseFlow`）
  'format',
  'unknown_key',
  'not_yet',
  // 对着整份定义才看得出的（`checkFlow`）
  'duplicate',
  'missing_ref',
  'unused_place',
  'cycle',
  'not_before',
  'unreachable',
  'many_ends',
  'fan_out',
  'at_least',
  'back',
  'when',
  'shows',
  'too_many_upstream',
  'too_many_seats',
  // 开跑时按实际内容试排，给 bot 的说明放不下
  'too_long',
  // 人
  'separate',
  'same_person',
  'person_missing',
  'person_workspace',
  'person_dispatches',
  'model_missing',
  'model_same',
  'reads_external',
] as const
export type FlowProblemCode = (typeof FLOW_PROBLEM_CODES)[number]

export interface FlowProblem {
  /**
   * 在哪里：`steps.review.not_by`、`places.writer.who`；步骤写它的标识，不写第几个。整份的写空串，
   * 开跑时写的话写 `ask`。
   */
  at: string
  code: FlowProblemCode
  /** 给使用者看的：哪里不对、怎么改。提到 bot 写 `flowPersonName` 给的名字，页面原样显示。 */
  message: string
  /** 和哪几个 bot 有关；页面据此写在那个人旁边。 */
  who?: string[]
}

/** 路径里的第几步换成那一步的标识。 */
function placeOf(path: readonly PropertyKey[], raw: unknown): string {
  const list = (raw as { steps?: unknown } | null)?.steps
  return path
    .map((part, i) => {
      if (i !== 1 || path[0] !== 'steps' || !Array.isArray(list)) return String(part)
      const id = (list[Number(part)] as { id?: unknown } | null)?.id
      return typeof id === 'string' && flowKey.safeParse(id).success ? id : String(part)
    })
    .join('.')
}

function formatText(issue: z.core.$ZodIssue, raw: unknown): string {
  // 键写得不对的，中文说明在里面那一层。
  if (issue.code === 'invalid_key' && issue.issues[0] !== undefined)
    return `${String(issue.path.at(-1))}：${issueDetail(issue.issues[0], () => '请删掉', true)}`
  const value = issue.path.reduce<unknown>(
    (v, key) => (v as Record<PropertyKey, unknown> | null | undefined)?.[key],
    raw,
  )
  if (issue.code === 'invalid_type' && value === undefined) return '缺这一项，请补上'
  return issueDetail(issue, () => '请删掉', true)
}

/** 核一份读进来的内容的写法，一次列出全部问题。对不对得上角色和别的步骤，再交给 `checkFlow`。 */
export function parseFlow(
  raw: unknown,
): { ok: true; definition: FlowDefinition } | { ok: false; problems: FlowProblem[] } {
  const parsed = flowDefinition.safeParse(raw)
  if (parsed.success) return { ok: true, definition: parsed.data }
  return {
    ok: false,
    problems: parsed.error.issues.flatMap((issue): FlowProblem[] => {
      const at = placeOf(issue.path, raw)
      if (issue.code === 'unrecognized_keys')
        return issue.keys.map((key) => ({
          at: at === '' ? key : `${at}.${key}`,
          code: 'unknown_key',
          message: `没有 ${key} 这一项，请删掉或改成对的名字`,
        }))
      const last = issue.path.at(-1)
      if (issue.code === 'invalid_type' && issue.expected === 'never')
        return [{ at, code: 'not_yet', message: `${String(last)} 这一项还不支持，请先删掉` }]
      return [{ at, code: 'format', message: formatText(issue, raw) }]
    }),
  }
}
