import { BRIEF_HELP_MAX_BYTES } from '../deliverables/schema.ts'
import { subjectLabel } from '../automation/checks.ts'
import { CHECKERS, findChecker } from '../deliverables/checkers.ts'
import type { DeliverableFieldSpec, DeliverableSpec } from '../deliverables/types.ts'
import { buildCatalogue, type CatalogueEntry } from '../kb/catalogue.ts'
import {
  EXPERIENCE_SECTION_MAX_BYTES,
  type ExperienceItem,
  type ExperiencePack,
  experienceBytes,
  experienceDataRef,
} from '../kb/experience.ts'
import {
  briefNormsBytes,
  NORMS_SECTION_MAX_BYTES,
  type NormBriefItem,
  type NormPack,
  normBriefItem,
} from '../kb/norms.ts'
import { packSkills, type SkillPin } from '../kb/skills.ts'
import { IMPORTANT_ACT_TEXT } from '../ledger/approval-notes.ts'
import { isSelfClosing, SELF_CLOSING_TEXT, signOffReason } from '../ledger/auto-accept.ts'
import type { RoleCredentialSnapshot } from '../ledger/delivery.ts'
import type { TaskEventOut } from '../ledger/protocol.ts'
import { taskStageSchema } from '../ledger/stage.ts'
import { type DeliveryContract, TASK_STATUSES } from '../ledger/task.ts'
import { DATA_FIELD_HINT, externalPlaceholder } from '../provenance/exit.ts'
import { sanitizeExternal } from '../provenance/sanitize.ts'
import { fail, ok, type Result } from '../result.ts'
import {
  answerText,
  BRIEF_CONTEXT_ITEM_MAX_BYTES,
  BRIEF_CONTEXT_TOTAL_MAX_BYTES,
  BRIEF_GAP_TEXT,
  BRIEF_GOAL_MAX_BYTES,
  BRIEF_HISTORY_ITEMS_MAX,
  BRIEF_HISTORY_TEXT_MAX_BYTES,
  BRIEF_KNOWLEDGE_MAX_BYTES,
  BRIEF_KNOWLEDGE_MORE,
  BRIEF_MAX_BYTES,
  BRIEF_MORE_COMPLETE,
  BRIEF_MORE_RECORDS,
  BRIEF_MORE_SHEETS,
  BRIEF_OBSERVATIONS_MAX,
  BRIEF_PINNED_ITEM_MAX_BYTES,
  type BriefDeliverable,
  type BriefExtra,
  type BriefField,
  type BriefGap,
  type BriefHistoryItem,
  type BriefKnowledge,
  type BriefNorms,
  type BriefObservationInput,
  type BriefPinnedItem,
  type BriefSkills,
  type BriefTask,
  fitPrefix,
  fitString,
  handedContract,
  jsonBytes,
  questionText,
  READONLY_TASK_NOTE,
  roleEventText,
  roleVisibleEvents,
  SAMPLE_PURGED_TEXT,
  sampleDataRef,
  type TaskBrief,
  type TaskBriefOptions,
  titleNote,
  type ViewOf,
} from './brief.ts'
import {
  type BriefData,
  type BriefDataItem,
  type DataSlice,
  type DataText,
  dataPointer,
  fenceSlice,
  responseFenceTag,
  sliceDataTexts,
  splitExternalView,
} from './brief-data.ts'
import { briefReadFirst } from './brief-trim.ts'
import {
  knownCheckParams,
  pastFactsOf,
  type RoleEventView,
  type RolePastFacts,
} from './role-events.ts'
import { type Principal, roleActor } from './types.ts'

/**
 * 角色领到的任务说明（add-role-claims D8；add-reviewed-knowledge D10、D11）：读任务详情与领取共用这一个函数。
 *
 * 打包顺序：骨架（含四条置顶的位置）→ 规范（整节）→ 技能 → 目标（至少留 1000 编码字节）→ 经验 →
 * 观察 → 上下文 → 约定 → 数据原文 → 历史 → 知识目录（只用剩下的空间，写在目标后面）。每放一段都按最终紧凑 JSON 的 UTF-8 字节量一次整体。
 * 规范、技能取自建任务时固定的 `knowledge`（不带提交号、树编号、正文摘要）；经验与知识目录由中枢按角色此刻看得到的现算。
 *
 * 常量、字节函数、模式与历史文字都在 `brief.ts`；本文件单向引用它，`brief.ts` 不引用本文件。
 */

// ---------- 常量 ----------

/** 目标至少留的编码空间（含引号与转义）（D10）。目标本身更短时只留它自己的长度。 */
export const BRIEF_GOAL_RESERVE_BYTES = 1000
/** 必需空间不够时，四条置顶每条收到的上限（D10）。够的时候仍是 600。 */
export const BRIEF_PINNED_ITEM_SQUEEZED_BYTES = 400

/** 观察放不下时 `more` 里的读法：把"全部记录用"改成"全部记录和观察用"，不另加提示字段（D10）。 */
const MORE_RECORDS = '全部记录用'
const MORE_RECORDS_AND_OBSERVATIONS = '全部记录和观察用'

// ---------- 三节的输入：第 1A 节的打包结果 ----------

export interface BriefKnowledgeInput {
  /** 任务固定的规范（`task.created.knowledge` 的 `norms` 与 `norms_omitted`）。两者都空时没有"规范"一节。 */
  norms?: NormPack
  /** 任务固定的技能（`knowledge.skills`）。空时没有"技能"一节。 */
  skills?: readonly SkillPin[]
  /** `packExperience` 的结果（已按 1024 字节装好）。没有条目也没有省略时没有"经验"一节。 */
  experience?: ExperiencePack
  /** 知识目录的候选（add-knowledge-finding D4）：调用方已按角色与项目过滤好，不含规范。 */
  catalogue?: readonly CatalogueEntry[]
}

export interface BriefLayoutOptions extends TaskBriefOptions {
  knowledge?: BriefKnowledgeInput
  /** `rolePast` 算好的；`events` 已经去掉过一部分的必须给。 */
  facts?: RolePastFacts
  /** 这张任务带外部内容：总入口写的标题要清洗，不能读外部内容的不给。 */
  external?: boolean
}

/** 观察一节（带观察条数的省略数）。 */
type LayoutObservation = NonNullable<TaskBrief['observation']>

/**
 * 规范整节：建单时已按 3072 字节装好（`packNorms`），这里整条照放、不截短。万一手里的副本超了
 * （手改进来的旧数据），按顺序整条试放，放不下的整条计入省略数，后面更短的仍可放进来。
 */
function briefNormsOf(pack: NormPack): BriefNorms {
  const all = pack.pins.map(normBriefItem)
  const total = pack.omitted + all.length
  const items: NormBriefItem[] = []
  for (const item of all) {
    if (briefNormsBytes([...items, item], total - items.length - 1) <= NORMS_SECTION_MAX_BYTES)
      items.push(item)
  }
  return { items, omitted: total - items.length }
}

// ---------- 记录、置顶、约定、观察（与 brief.ts 的私有函数同一规则，第 5 节合并为一份） ----------

/** 不用使用者看的任务在"谁签收"一行的说法。 */
const NO_SIGN_OFF = '不用签收：交齐且检查都通过就自动完成'

/** "谁签收"一行的全部写法；试排按其中最长的留位置（`briefExtraLeft`）。 */
const SIGNED_BY = {
  voided: '无需签收',
  self_closing: SELF_CLOSING_TEXT,
  no_sign_off: NO_SIGN_OFF,
  no_submission: '使用者（还没有结果单要签收）',
  checking: '还在等中枢查完，通过就自动完成',
  reviewing: '指定的角色还在核规范，核完再定',
  waiting: '使用者（还没签收）',
  returned: '使用者（退回了这份结果单）',
  auto: '自动完成，没有经过使用者确认',
  self_delegated: '使用者，本人确认（由 agent 代交）',
  self: '使用者，本人确认',
  user: '使用者',
} as const

const roleName = (id: string, me: Pick<Principal, 'id'>) =>
  id === me.id ? `你（角色 ${id}）` : `角色 ${id}`

function actorName(who: string, me: Principal): string {
  if (who === 'user') return '使用者本人'
  if (who.startsWith('role:')) return roleName(who.slice('role:'.length), me)
  return who
}

const submittedByRole = (
  credential: string,
  role: string,
  onBehalf: boolean,
  me: Pick<Principal, 'id'>,
) => `凭据 ${credential}，${roleName(role, me)}，${onBehalf ? '代使用者交' : '自己交'}`

function recordOf(
  task: BriefTask,
  views: readonly RoleEventView[],
  me: Principal,
  selfClosing: boolean,
) {
  let latestClaimant: string | null = null
  const voided = new Set<string>()
  let pending: string | null = null
  for (const v of views) {
    if (v.type === 'task.claimed') latestClaimant = v.payload.claimant
    if (v.type === 'task.submitted') pending = v.payload.submission_id
    if (
      (v.type === 'task.accepted' ||
        v.type === 'task.returned' ||
        v.type === 'task.auto_accepted') &&
      v.payload.submission_id === pending
    ) {
      pending = null
    }
    if (v.type === 'task.handed_off') {
      if (v.payload.to_claim !== null) latestClaimant = v.payload.to_claim.claimant
      const id = v.payload.voided_submission_id
      if (id !== undefined) {
        voided.add(id)
        if (id === pending) pending = null
      }
    }
    if (v.type === 'task.cancelled' && pending !== null) {
      voided.add(pending)
      pending = null
    }
  }
  const autoAccepts = signOffReason(task.contract, task.deliverable) === null
  const handled_by =
    task.claim !== null
      ? actorName(task.claim.claimant, me)
      : latestClaimant !== null
        ? `${actorName(latestClaimant, me)}（领取已结束）`
        : '还没有人领'

  const submission = views.findLast(
    (v): v is ViewOf<'task.submitted'> =>
      v.type === 'task.submitted' && !voided.has(v.payload.submission_id),
  )
  if (submission === undefined) {
    return views.some((v) => v.type === 'task.submitted')
      ? { handled_by, submitted_by: '已交的结果单都已作废', signed_by: SIGNED_BY.voided }
      : {
          handled_by,
          submitted_by: '还没有交结果',
          signed_by: selfClosing
            ? SIGNED_BY.self_closing
            : autoAccepts
              ? SIGNED_BY.no_sign_off
              : SIGNED_BY.no_submission,
        }
  }
  const credential = submission.payload.credential
  const submitted_by =
    credential.kind === 'user'
      ? '使用者本人'
      : submittedByRole(
          (credential as RoleCredentialSnapshot).id,
          (credential as RoleCredentialSnapshot).role_id,
          submission.payload.on_behalf_of === 'user',
          me,
        )
  const id = submission.payload.submission_id
  const decided = views.findLast(
    (
      v,
    ): v is
      | ViewOf<'task.accepted'>
      | ViewOf<'task.returned'>
      | ViewOf<'task.auto_accepted'>
      | ViewOf<'task.requeued'> =>
      (v.type === 'task.accepted' ||
        v.type === 'task.returned' ||
        v.type === 'task.auto_accepted' ||
        v.type === 'task.requeued') &&
      v.payload.submission_id === id,
  )
  const signed_by =
    decided === undefined
      ? selfClosing
        ? SIGNED_BY.self_closing
        : task.stage === 'working'
          ? task.reviewers?.length
            ? SIGNED_BY.reviewing
            : SIGNED_BY.checking
          : SIGNED_BY.waiting
      : decided.type === 'task.returned' || decided.type === 'task.requeued'
        ? SIGNED_BY.returned
        : decided.type === 'task.auto_accepted'
          ? SIGNED_BY.auto
          : decided.payload.self_confirmed
            ? submission.payload.on_behalf_of === 'user'
              ? SIGNED_BY.self_delegated
              : SIGNED_BY.self
            : SIGNED_BY.user
  return { handled_by, submitted_by, signed_by }
}

/** 置顶一项的来源：原文完整，按上限再截。 */
interface PinnedSource {
  seq: number
  at: string
  by: string
  text: string
}
type PinnedSources = Partial<Record<keyof TaskBrief['pinned'], PinnedSource>>

/** 置顶区的四个来源（规则同 `brief.ts`：回答只答它之前最近一次卡住；换手关掉收件箱不算回答）。 */
function pinnedSourcesOf(
  views: readonly RoleEventView[],
  answersToHidden: ReadonlySet<number> = new Set(),
): PinnedSources {
  const answered = new Set<number>()
  let lastBlocked: ViewOf<'task.blocked'> | null = null
  for (const v of views) {
    if (v.type === 'task.blocked') lastBlocked = v
    // 答的是没给它看的提问，不能算到它自己以前那一问上。
    if (v.type === 'task.replied' && lastBlocked !== null && !answersToHidden.has(v.seq))
      answered.add(lastBlocked.seq)
  }
  const at = (v: RoleEventView, text: string): PinnedSource => ({
    seq: v.seq,
    at: v.ts,
    by: v.actor,
    text,
  })
  const openQuestion = views.findLast(
    (v): v is ViewOf<'task.blocked'> =>
      v.type === 'task.blocked' && v.payload.reason === 'question' && !answered.has(v.seq),
  )
  const answer = views.findLast((v): v is ViewOf<'task.replied'> => v.type === 'task.replied')
  const handoff = views.findLast(
    (v): v is ViewOf<'task.handed_off'> =>
      v.type === 'task.handed_off' && v.payload.note !== undefined,
  )
  // 退回有两种：待验收时退回，或退回已自动完成的一版（add-auto-accept D4）；取最近一次。
  const returned = views.findLast(
    (v): v is ViewOf<'task.returned'> | ViewOf<'task.requeued'> =>
      v.type === 'task.returned' ||
      (v.type === 'task.requeued' && v.payload.return_reason !== undefined),
  )
  const out: PinnedSources = {}
  if (openQuestion !== undefined) out.open_question = at(openQuestion, questionText(openQuestion))
  if (answer !== undefined) out.last_answer = at(answer, answerText(answer))
  if (handoff !== undefined) out.last_handoff_note = at(handoff, handoff.payload.note ?? '')
  if (returned !== undefined) {
    out.last_return_reason = at(
      returned,
      returned.type === 'task.returned'
        ? returned.payload.reason
        : (returned.payload.return_reason ?? ''),
    )
  }
  return out
}

/** 按每项上限截好的置顶区；某项连固定内容都超过上限时返回 null。 */
function pinnedAt(sources: PinnedSources, limit: number): TaskBrief['pinned'] | null {
  const pinned: TaskBrief['pinned'] = {}
  for (const key of [
    'open_question',
    'last_answer',
    'last_handoff_note',
    'last_return_reason',
  ] as const) {
    const source = sources[key]
    if (source === undefined) continue
    const base = { seq: source.seq, at: source.at, by: source.by }
    const fitted = fitPrefix(
      source.text,
      (s) => jsonBytes({ ...base, text: s, truncated: s !== source.text }) <= limit,
    )
    const item: BriefPinnedItem = { ...base, ...fitted }
    if (jsonBytes(item) > limit) return null
    pinned[key] = item
  }
  return pinned
}

/** 约定写了会做的重要的事：做之前、交的时候各要报什么。 */
const actsNote = (acts: NonNullable<DeliverableSpec['acts']>): string =>
  `会做重要的事（${acts.map((a) => `${a} ${IMPORTANT_ACT_TEXT[a]}`).join('、')}）：每件动手前先用 approval 申请，同意了才能做；交结果时在 did 写明做了哪几件，没做就交空列表`

/** 约定从最全到最简的几种写法：全部 → 省掉说明 → 字段只留名字、类型、必填。 */
function deliverableOf(
  task: BriefTask,
  selfClosing: boolean,
  readonly: boolean,
): BriefDeliverable[] | null {
  if (task.deliverable === null) return null
  const { name, version, spec } = task.deliverable
  const required = new Set<string>()
  const humanChecks: string[] = []
  const otherChecks: string[] = []
  for (const check of spec.checks) {
    const params = knownCheckParams(check)
    if (check.checker === 'required_fields') {
      for (const f of (params.fields as string[] | undefined) ?? []) required.add(f)
    }
    // 交了就自动结束的（试单、自动开的审查）没有人要确认，不带这条提示。
    if (!selfClosing && check.checker === 'human_confirm' && typeof params.prompt === 'string') {
      humanChecks.push(params.prompt)
    }
    if (check.checker !== 'required_fields' && check.checker !== 'human_confirm') {
      otherChecks.push(findChecker(CHECKERS, check.checker)?.label ?? check.checker)
    }
  }
  const humanCheck = humanChecks.length === 0 ? null : humanChecks.join('\n')
  const head = {
    name,
    version,
    title: spec.title,
    human_check: humanCheck,
    ...(otherChecks.length === 0 ? {} : { other_checks: otherChecks }),
    // 只读的、交了就自动结束的做不了这些事，也不用报。
    ...(readonly || selfClosing || spec.acts === undefined || spec.acts.length === 0
      ? {}
      : { acts: actsNote(spec.acts) }),
    ...(spec.observation === null ? {} : { observation_days: spec.observation.days }),
  }
  const described = spec.description !== ''
  const noDescription = described ? { description_omitted: true } : {}
  const fullFields = spec.fields.map((f): BriefField => {
    const help = fitString(f.help, BRIEF_HELP_MAX_BYTES)
    const base: BriefField = {
      name: f.name,
      type: f.type,
      required: required.has(f.name),
      label: f.label,
      help: help.text,
      ...(help.truncated ? { help_truncated: true } : {}),
    }
    switch (f.type) {
      case 'text':
        return { ...base, max_length: f.max_length }
      case 'choice':
        return { ...base, options: f.options }
      case 'number':
        return {
          ...base,
          ...(f.min === undefined ? {} : { min: f.min }),
          ...(f.max === undefined ? {} : { max: f.max }),
          integer: f.integer,
        }
      case 'doc':
        return base
      default:
        return { ...base, max_items: f.max_items }
    }
  })
  return [
    {
      ...head,
      ...(described ? { description: spec.description } : {}),
      fields: fullFields,
      fields_reduced: false,
    },
    ...(described
      ? [{ ...head, ...noDescription, fields: fullFields, fields_reduced: false }]
      : []),
    {
      ...head,
      ...noDescription,
      fields: spec.fields.map((f) => ({
        name: f.name,
        type: f.type,
        required: required.has(f.name),
      })),
      fields_reduced: true,
    },
  ]
}

type ObservationItem = LayoutObservation['items'][number]
type Sample = LayoutObservation['samples'][number]

function observationOf(input: BriefObservationInput): {
  items: ObservationItem[]
  samples: Sample[]
  texts: DataText[]
} {
  const items = [...input.items]
    .sort((a, b) => b.seq - a.seq)
    .slice(0, BRIEF_OBSERVATIONS_MAX)
    .map((o) => ({
      seq: o.seq,
      at: o.at,
      kind: o.kind,
      source: o.source,
      subject: subjectLabel(o.subject_key),
    }))
  const texts: DataText[] = []
  const samples = input.samples.map((s): Sample => {
    if (s.purged) return { source: s.source, row: s.row, purged: SAMPLE_PURGED_TEXT }
    const head = {
      source: s.source,
      row: s.row,
      ...(s.status === undefined ? {} : { status: s.status }),
    }
    if (!s.readable) return head
    const ref = sampleDataRef(s.source, s.row)
    const raw: string[] = []
    if (s.subject !== undefined) raw.push(`对象：${s.subject}`)
    if (s.fields !== undefined) {
      const fields = JSON.stringify(s.fields, (_key, value: unknown) =>
        typeof value === 'string' ? sanitizeExternal(value) : value,
      )
      raw.push(`字段：${fields}`)
    }
    if (s.text !== undefined) raw.push(`原文：${s.text}`)
    if (raw.length > 0) texts.push({ ref, text: raw.join('\n') })
    return {
      ...head,
      at: s.at,
      ...(s.value === undefined ? {} : { value: s.value }),
      ...(s.code === undefined ? {} : { code: s.code }),
      ...(raw.length > 0 ? { data: dataPointer(ref) } : {}),
    }
  })
  return { items, samples, texts }
}

// ---------- 经验 ----------

/** 经验的每条可信项与它的 `data` 片（按任务号关联）。 */
function experienceEntries(pack: ExperiencePack, readsExternal: boolean) {
  return pack.section.items.map((item) => {
    const refs = new Set([
      experienceDataRef(item.task, 'goal'),
      experienceDataRef(item.task, 'result'),
    ])
    const slices = pack.data.filter((s) => refs.has(s.ref))
    // 任务此刻可见不等于仍能读它的外部文字。经验没有经过事件出口。
    return {
      item,
      slices: readsExternal
        ? slices
        : slices.map((s) => ({ ...s, text: externalPlaceholder(item.task) })),
    }
  })
}

// ---------- 知识目录 ----------

/**
 * 知识目录一节：不超过 1536 字节与 `room`（都按 `,"knowledge":{…}` 的最终编码量）。放不下时按任务目标取最相关的几条；
 * 一行都放不下或没有条目时没有这一节。
 */
function briefKnowledgeOf(
  entries: readonly CatalogueEntry[],
  goal: string,
  room: number,
): BriefKnowledge | null {
  const sectionOf = (text: string, omitted: number): BriefKnowledge => ({
    text,
    omitted,
    ...(omitted === 0 ? {} : { more: BRIEF_KNOWLEDGE_MORE }),
  })
  const { text, omitted } = buildCatalogue(entries, {
    maxBytes: Math.min(BRIEF_KNOWLEDGE_MAX_BYTES, room),
    measure: (t, n) => jsonBytes({ knowledge: sectionOf(t, n) }) - 1,
    relevantTo: goal,
  })
  return text === '' ? null : sectionOf(text, omitted)
}

// ---------- 骨架 ----------

type AnyKey<T> = T extends unknown ? keyof T : never

/**
 * 合同、约定与字段里已经在任务说明里有交代的键。以后加了键而没在这里登记，类型检查就过不了；
 * 真带着没登记的键时按没放全算，bot 会被指去读合同。
 */
const CONTRACT_COVERED = {
  kind: true,
  goal: true,
  workspace: true,
  context: true,
  deliverable: true,
  // 做法和必读页在"做法"一节。
  playbook: true,
  // 技能在"技能"一节；要不要本人看在"谁签收"一行；试单另外判。
  skills: true,
  owner_sign_off: true,
  trial: true,
  // 总入口派的写在上下文第一条（`titleNote`）；bot 自己起的只给使用者在卡片上看（add-conversation D4、D8）。
  title: true,
  // 内部登记用，读合同也不给角色（add-role-claims D6）。
  owner: true,
  parent: true,
  idempotency_key: true,
  assignee: true,
} as const satisfies Record<keyof DeliveryContract, true>
const SPEC_COVERED = {
  title: true,
  description: true,
  fields: true,
  checks: true,
  observation: true,
  acts: true,
} as const satisfies Record<keyof DeliverableSpec, true>
const FIELD_COVERED = {
  name: true,
  label: true,
  help: true,
  type: true,
  max_length: true,
  options: true,
  min: true,
  max: true,
  integer: true,
  max_items: true,
} as const satisfies Record<AnyKey<DeliverableFieldSpec>, true>

const uncovered = (value: object, covered: object): boolean =>
  Object.keys(value).some((key) => !Object.hasOwn(covered, key))

/**
 * 任务说明的每一项没放全时去哪里读。新加一项不登记，类型检查就过不了；嵌套的内容用
 * `truncated`、`omitted`、`reduced` 结尾的键标明没放全，`markedGaps` 会自己找到，不用逐个登记。
 */
const GAP_OF = {
  id: 'contract',
  workspace: 'contract',
  status: 'contract',
  stage: 'contract',
  claim: 'history',
  record: 'history',
  pinned: 'history',
  more: 'contract',
  readonly: 'contract',
  norms: 'contract',
  skills: 'skills',
  goal: 'contract',
  goal_truncated: 'contract',
  // 目录不是任务内容，没列全不算没放全；怎么看更多写在它自己那一节。
  knowledge: null,
  // 另加的几段里没放全的，读法写在它们自己里面。
  flow: null,
  approval: null,
  playbook: null,
  notes: null,
  experience: 'experience',
  observation: 'history',
  context: 'contract',
  context_omitted: 'contract',
  deliverable: 'contract',
  deliverable_omitted: 'contract',
  data: 'history',
  history: 'history',
  history_omitted: 'history',
} as const satisfies Record<keyof TaskBrief, BriefGap | null>

const GAP_MARKER = /(^|_)(truncated|omitted|reduced)$/

/** 这个值里有没有打开的"没放全"标记（计数大于 0 或为 true），逐层找。 */
function hasOpenMarker(key: string, value: unknown): boolean {
  if (GAP_MARKER.test(key)) return value !== false && value !== 0 && value !== undefined
  if (value === null || typeof value !== 'object') return false
  return Object.entries(value).some(([k, v]) => hasOpenMarker(k, v))
}

/** 按标记找出任务说明里没放全的几处。 */
export const markedGaps = (brief: Partial<TaskBrief>): BriefGap[] =>
  (Object.entries(brief) as [keyof TaskBrief, unknown][])
    .filter(([key, value]) => hasOpenMarker(key, value))
    .flatMap(([key]) => GAP_OF[key] ?? [])

/** 历史里只有这几类略过不算没放全：建任务、领取与接手，说明里别处都写了。 */
const listable = (v: RoleEventView): boolean =>
  v.type !== 'task.created' && v.type !== 'task.claimed' && v.type !== 'task.reclaimed'

/** 这条记录的一句摘要有没有略去正文里的内容；略去的要读历史。 */
function summaryDropsContent(v: RoleEventView): boolean {
  switch (v.type) {
    case 'task.submitted':
      return v.payload.fields.length > 0 || (v.payload.did?.length ?? 0) > 0
    case 'task.checked':
      return v.payload.results.some((r) => r.outcome === 'fail')
    case 'task.blocked':
      return (
        v.payload.question !== undefined ||
        v.payload.missing !== undefined ||
        v.payload.tried !== undefined
      )
    case 'task.requeued':
      return v.payload.retry_reason !== undefined || v.payload.note !== undefined
    case 'task.created':
    case 'task.claimed':
    case 'task.reclaimed':
    case 'task.accepted':
    case 'task.returned':
    case 'task.auto_accepted':
    case 'task.replied':
    case 'task.unblocked':
    case 'task.failed':
    case 'task.cancelled':
    case 'task.handed_off':
    case 'task.claim_expired':
    case 'task.observed':
    case 'task.noted':
    case 'task.approval_closed':
      return false
  }
}

/** 工作流的一段里提到了结果单：上游各份、复核的意见（"谁 编号 内容"）或自己的上一版。 */
function mentionsSheets(extra: BriefExtra | null | undefined): boolean {
  const flow = extra?.flow
  if (flow === undefined || Array.isArray(flow)) return false
  const { from, back, mine } = flow
  return (
    (Array.isArray(from) && from.length > 0) ||
    typeof mine === 'string' ||
    (typeof back === 'string' && /^\S+ s-[0-9a-f]{16}( |$)/.test(back))
  )
}

/**
 * `more` 的写法：一处不缺才说不用再读，否则逐项写去哪里读。`readFirst` 是规范和技能让位时开头的那一句，
 * 有它就是没放全。`sheets` 是工作流的一步有结果单可看，写明全文怎么读。
 */
function briefMore(
  readFirst: string | null,
  sheets: boolean,
  gaps: ReadonlySet<BriefGap>,
  observationsOmitted: boolean,
): string {
  const parts = (Object.keys(BRIEF_GAP_TEXT) as BriefGap[])
    .filter((gap) => gaps.has(gap))
    .map((gap) => BRIEF_GAP_TEXT[gap])
  const complete = readFirst === null && parts.length === 0
  const text = [
    readFirst ?? '',
    complete ? BRIEF_MORE_COMPLETE : '',
    sheets ? BRIEF_MORE_SHEETS : '',
    // 最后一样可能是"记录没放全："，要和固定的那句连着。
    ...parts,
    BRIEF_MORE_RECORDS,
  ].join('')
  return observationsOmitted ? text.replace(MORE_RECORDS, MORE_RECORDS_AND_OBSERVATIONS) : text
}

/** 骨架的输入：必留的外壳、各节的最大省略数（只会变小）与规范、技能两节。 */
export interface BriefShellInput {
  head: Pick<TaskBrief, 'id' | 'workspace' | 'status' | 'stage' | 'claim' | 'record'>
  pinned: TaskBrief['pinned']
  readonly: boolean
  /** 另加的一段：大小已定，先占位置。 */
  extra?: BriefExtra | null
  /** 有观察一节时 `more` 按含观察读法的最长写法留位置。 */
  observation: { items: number; samples: number } | null
  context: number
  /** 总入口派的一份写明只做哪一份（`titleNote`）：必留，一字不缩；没有为 null。 */
  title_note: string | null
  history: number
  /** `data` 一节最多省略几片；为 null 时没有这一节。 */
  data: number | null
  /** 候选经验条数；为 null 时没有这一节。 */
  experience: number | null
  norms: BriefNorms | null
  skills: BriefSkills | null
  /** 省了规范或技能时 `more` 开头的那一句（`briefReadFirst`）。 */
  readFirst?: string | null
}

/**
 * 合法的骨架：全部必留内容、最长的 `more`、其余空节，省略数取可能的最大值，截短标记取编码最长的 `false`。
 * 之后每放一段都量一次整体；最后换成实际的计数与写法，只会更短。
 */
export function briefShell(input: BriefShellInput): TaskBrief {
  return {
    ...input.head,
    pinned: input.pinned,
    more: briefMore(
      input.readFirst ?? null,
      mentionsSheets(input.extra),
      new Set<BriefGap>([
        'contract',
        'history',
        'lost',
        ...(input.skills === null ? [] : (['skills'] as const)),
        ...(input.observation === null ? [] : (['samples'] as const)),
        ...(input.experience === null ? [] : (['experience'] as const)),
      ]),
      input.observation !== null,
    ),
    ...(input.readonly ? { readonly: READONLY_TASK_NOTE } : {}),
    ...(input.extra ?? {}),
    ...(input.norms === null ? {} : { norms: input.norms }),
    ...(input.skills === null ? {} : { skills: input.skills }),
    goal: '',
    goal_truncated: false,
    ...(input.experience === null ? {} : { experience: { items: [], omitted: input.experience } }),
    ...(input.observation === null
      ? {}
      : {
          observation: {
            items: [],
            omitted: input.observation.items,
            samples: [],
            samples_omitted: input.observation.samples,
          },
        }),
    context: input.title_note === null ? [] : [{ text: input.title_note, truncated: false }],
    context_omitted: input.context,
    deliverable: null,
    deliverable_omitted: false,
    ...(input.data === null
      ? {}
      : { data: { hint: DATA_FIELD_HINT, items: [], omitted: input.data } as BriefData }),
    history: [],
    history_omitted: input.history,
  }
}

/** 目标要留的编码空间：目标本身与 1000 字节取小（含引号与转义）。 */
const goalReserveBytes = (goal: string): number =>
  Math.min(jsonBytes(goal), BRIEF_GOAL_RESERVE_BYTES)

/** 必需空间：骨架 + 目标预留（骨架里目标是空串，已算进 2 字节的引号）。 */
const requiredBytes = (shell: TaskBrief, goal: string): number =>
  jsonBytes(shell) + goalReserveBytes(goal) - 2

/** 任务固定的规范与技能在说明里的样子；技能另给只留名字与版本的一份，必需空间按它算。 */
function fixedKnowledge(knowledge: Pick<BriefKnowledgeInput, 'norms' | 'skills'>) {
  const norms =
    knowledge.norms === undefined ||
    (knowledge.norms.pins.length === 0 && knowledge.norms.omitted === 0)
      ? null
      : briefNormsOf(knowledge.norms)
  const pins = knowledge.skills ?? []
  const skillsPacked: BriefSkills | null = pins.length === 0 ? null : packSkills(pins)
  const skillsRequired: BriefSkills | null =
    skillsPacked === null
      ? null
      : {
          ...skillsPacked,
          items: skillsPacked.items.map((it) => ({ ...it, description: '' })),
        }
  return { norms, skillsPacked, skillsRequired }
}

// ---------- 另加的一段放不下时，规范和技能让位 ----------

/** 让位到哪一步：规范、技能两节此刻的样子，和 `more` 开头的那一句。 */
interface KnowledgeStep {
  norms: BriefNorms | null
  skills: BriefSkills | null
  readFirst: string | null
}

/**
 * 按 `BRIEF_TRIM_ORDER` 一步省一条，从什么都没省到全省掉；调用处取第一个放得下的。技能的描述本来就按余量截短，
 * 这里从"只留名字"开始。同一样里从最后一条省起：规范按适用的先后排好，前面的更要紧。
 *
 * 只动说明里的两节，`knowledge` 是任务的固定副本，不改。建单时就没固定进去的规范不算"没列全"，
 * 仍记在 `omitted`，由 `more` 里"读不到"那一句说。
 */
function* knowledgeSteps(
  knowledge: Pick<BriefKnowledgeInput, 'norms' | 'skills'>,
  { norms, skillsRequired: skills }: ReturnType<typeof fixedKnowledge>,
): Generator<KnowledgeStep> {
  yield { norms, skills, readFirst: null }
  const pinned = knowledge.norms?.pins.length ?? 0
  const step = (names: number, texts: number, ids: number): KnowledgeStep => ({
    norms:
      norms === null || (ids === 0 && names === 0)
        ? null
        : {
            items: norms.items
              .slice(0, ids)
              .map((n, i) => (i < texts ? n : { id: n.id, version: n.version })),
            omitted: norms.omitted + norms.items.length - ids,
          },
    skills:
      skills === null || names === 0
        ? null
        : {
            ...skills,
            items: skills.items.slice(0, names),
            omitted: skills.omitted + skills.items.length - names,
          },
    readFirst: briefReadFirst({
      norms: pinned - texts,
      skills: (knowledge.skills?.length ?? 0) - names,
    }),
  })
  const [n, k] = [norms?.items.length ?? 0, skills?.items.length ?? 0]
  for (let names = k - 1; names >= 0; names--) yield step(names, n, n)
  for (let texts = n - 1; texts >= 0; texts--) yield step(0, texts, n)
  for (let ids = n - 1; ids >= 0; ids--) yield step(0, 0, ids)
}

/**
 * 最先让位的一样：工作流写明缺谁的几行（`flow.missing`，"谁 原因"），原因各缩到同样长，刚好放得下为止；
 * 是谁一定在。没有这一段，或者放得下，原样返回。
 */
function shortenMissing(extra: BriefExtra, fits: (extra: BriefExtra) => boolean): BriefExtra {
  const flow = extra.flow
  if (flow === undefined || Array.isArray(flow) || !Array.isArray(flow.missing) || fits(extra))
    return extra
  const lines = flow.missing.map(String)
  const at = (max: number): BriefExtra => ({
    ...extra,
    flow: {
      ...flow,
      missing: lines.map((line) => {
        const gap = line.indexOf(' ')
        if (gap === -1) return line
        const why = fitString(line.slice(gap + 1), max).text
        return why === '' ? line.slice(0, gap) : `${line.slice(0, gap)} ${why}`
      }),
    },
  })
  let [low, high] = [0, Math.max(...lines.map(jsonBytes))]
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (fits(at(mid))) low = mid
    else high = mid - 1
  }
  return at(low)
}

// ---------- 写进任务之前试排 ----------

/** 试排时还不知道的计数（历史、观察、经验、数据片）按九位数留位置。 */
const TRIAL_COUNT = 999_999_999
const TRIAL_TIME = '2026-01-01T00:00:00.000Z'
/** 任务可能换人接，角色标识按最长的 24 个字符留。 */
const TRIAL_ROLE = 'r'.repeat(24)
const longestOf = (texts: readonly string[]): string =>
  texts.reduce((a, b) => (jsonBytes(b) > jsonBytes(a) ? b : a))

/** 收到 400 字节的一条置顶，恰好占满。 */
const trialPinned = (): BriefPinnedItem => {
  const item = { seq: 0, at: TRIAL_TIME, by: 'user', text: '', truncated: true }
  return { ...item, text: 'x'.repeat(BRIEF_PINNED_ITEM_SQUEEZED_BYTES - jsonBytes(item)) }
}

/**
 * 另加的一段（`BriefExtra`）写进任务之前试排：这张任务的说明带上它，最坏时还剩多少字节；负数是超了多少。
 * 建单、补话之前两路都用它（add-task-sharing-rules D8），放不下就先不写，不等领取时才报错。
 *
 * - 与 `layoutTaskBrief` 同一个骨架、同一条目标预留，规范和技能按全让位算（所以和它们多长无关）。让位以后要写
 *   `briefReadFirst` 那一句，由调用处比：**剩下的不到 `BRIEF_READ_FIRST_BYTES` 就是放不下**。
 * - 以后才会有的都当已经有：有人领着，四条置顶都在、各占满 400 字节，观察、经验、数据三节都在，记录三行取最长的
 *   写法。所以按上一条核过的，之后怎么问答、退回、换手、规范怎么变长都放得下。
 * - `extra` 给整段（含外壳）。想知道一段文字还能写多少，就把它留空传进来：返回的就是它编码后能占的字节数。
 */
export function briefExtraLeft(
  task: Pick<BriefTask, 'id' | 'workspace'> & {
    contract: Pick<BriefTask['contract'], 'goal' | 'context'>
    readonly: boolean
    /** 建单时就知道的那一条（`titleNote`）；没有可以不写。 */
    title_note?: string | null
  },
  extra: BriefExtra,
): number {
  const me = { id: TRIAL_ROLE }
  const shell = briefShell({
    head: {
      id: task.id,
      workspace: task.workspace,
      status: longestOf(TASK_STATUSES) as BriefTask['status'],
      stage: longestOf(taskStageSchema.options) as BriefTask['stage'],
      claim: {
        claim_id: `c-${'0'.repeat(16)}`,
        claimant: roleActor(TRIAL_ROLE),
        mine: true,
        due_at: TRIAL_TIME,
      },
      record: {
        handled_by: roleName(TRIAL_ROLE, me),
        submitted_by: submittedByRole(`tok_${'0'.repeat(12)}`, TRIAL_ROLE, true, me),
        signed_by: longestOf(Object.values(SIGNED_BY)),
      },
    },
    pinned: {
      open_question: trialPinned(),
      last_answer: trialPinned(),
      last_handoff_note: trialPinned(),
      last_return_reason: trialPinned(),
    },
    readonly: task.readonly,
    extra,
    observation: { items: TRIAL_COUNT, samples: TRIAL_COUNT },
    context: task.contract.context?.length ?? 0,
    title_note: task.title_note ?? null,
    history: TRIAL_COUNT,
    data: TRIAL_COUNT,
    experience: TRIAL_COUNT,
    norms: null,
    skills: null,
  })
  return BRIEF_MAX_BYTES - requiredBytes(shell, task.contract.goal)
}

const tooLarge = (message: string) => fail('failure', 'validation_failed', message)

/**
 * 新布局的任务说明。输入与 `taskBrief` 相同，另加 `knowledge`（规范、技能、候选经验）。
 *
 * - 必需空间是骨架 + 规范整节 + 技能的名字与版本 + 目标预留；放不下时四条置顶每条从 600 收到 400 字节并标
 *   `truncated`，仍放不下才返回 `validation_failed`。够的时候置顶一个字不少。
 * - 技能描述在整节 512 字节与目标预留之内按余量截短。
 * - 经验逐条试放：可信项与它的 `data` 片一起量，整节加片不超过 1024 字节且整体放得下才放，否则整条计入省略。
 * - 观察逐条放，放不下的计入省略，`more` 写明"全部记录和观察用 section=history"读。
 * - 知识目录最后放，只用剩下的空间：其他各节与没有目录时逐字节相同。
 * - 另加的一段（`options.extra`）：先不带它排一遍，到约定为止放好后剩多少就问多少；给了内容再带着它重排，
 *   它的字节先占住，挤的是数据原文、历史和知识目录；它要得更多时才轮到目标和约定。没有内容就是第一遍的结果。
 * - 带着它连必需空间都不够时，规范和技能按 `BRIEF_TRIM_ORDER` 让位（`shortenMissing`、`knowledgeSteps`），
 *   `more` 开头写明还有几条没列全、去哪里读。没有另加的一段就不会让位。
 */
export function layoutTaskBrief(
  given: BriefTask,
  events: readonly TaskEventOut[],
  principal: Principal,
  options: BriefLayoutOptions = {},
): Result<TaskBrief> {
  const task = { ...given, contract: handedContract(given.basis, given.contract) }
  const plain = layoutWith(task, events, principal, options, null)
  if (!plain.ok || options.extra === undefined) return plain.ok ? ok(plain.data.brief) : plain
  // 多出的 1 个字节：并进来时去掉一对花括号、加一个逗号。
  const extra = options.extra(plain.data.room + 1)
  if (extra === null) return ok(plain.data.brief)
  const full = layoutWith(task, events, principal, options, extra)
  // 不带它放得下、带上才放不下：写明是它，领取的回复要换一种说法（合同里没有这一段）。
  return full.ok
    ? ok(full.data.brief)
    : fail(full.error.kind, full.error.code, full.error.message, { extra: true })
}

function layoutWith(
  task: BriefTask,
  events: readonly TaskEventOut[],
  principal: Principal,
  options: BriefLayoutOptions,
  extra: BriefExtra | null,
): Result<{ brief: TaskBrief; room: number }> {
  const facts = options.facts ?? pastFactsOf(events)
  const selfClosing = facts.self_closing || isSelfClosing(task, events)
  const knowledge = task.contract.trial ? {} : (options.knowledge ?? {})
  const rawViews = roleVisibleEvents(task.id, events, facts)
  const eventTexts: DataText[] = []
  const views = rawViews.map((v) => {
    const split = splitExternalView(v, principal.reads_external)
    eventTexts.unshift(...split.texts)
    return split.view
  })
  const readonly = rawViews.some((v) => v.type === 'task.created' && v.payload.readonly === true)
  const observation =
    options.observation === undefined ? undefined : observationOf(options.observation)
  // 一般数据：先采样、再记录（新的在前）。经验的片在经验一节随条目放，排在最前。
  const slices: DataSlice[] = sliceDataTexts([...(observation?.texts ?? []), ...eventTexts])
  // 观察条数按查询另带的总数算（全部历史，不只是取回的最近 10 条）。
  const observationCount =
    options.observation === undefined
      ? 0
      : Math.max(options.observation.total ?? 0, options.observation.items.length)
  const experiencePack = knowledge.experience
  const experiences =
    experiencePack === undefined ? [] : experienceEntries(experiencePack, principal.reads_external)
  // 经验候选总数：打包时已省略的加这里要放的；骨架按它留省略数。
  const experienceTotal =
    experiencePack === undefined ? 0 : experiences.length + experiencePack.section.omitted
  const allSlices = [...experiences.flatMap((e) => e.slices), ...slices]
  const tag = allSlices.length > 0 ? responseFenceTag(allSlices, options.random) : ''
  const contextAll = task.contract.context ?? []
  const title_note = titleNote(task, {
    external: options.external === true,
    reads: principal.reads_external,
  })
  const fits = (b: TaskBrief) => jsonBytes(b) <= BRIEF_MAX_BYTES

  // 技能：先按 512 字节装好（名字与版本必送，描述按余量），必需空间只算名字与版本。
  const fixed = fixedKnowledge(knowledge)
  const { skillsPacked } = fixed

  const sources = pinnedSourcesOf(views, facts.answers_to_hidden)
  const shellOf = (
    pinned: TaskBrief['pinned'],
    { norms, skills, readFirst }: KnowledgeStep,
    more: BriefExtra | null,
  ) =>
    briefShell({
      head: {
        id: task.id,
        workspace: task.workspace,
        status: task.status,
        stage: task.stage,
        claim:
          task.claim === null
            ? null
            : {
                // 接手得来的编号只在那次领取的返回里给（add-bot-connect D11）。
                ...(facts.reclaimed.has(task.claim.claim_id)
                  ? {}
                  : { claim_id: task.claim.claim_id }),
                claimant: task.claim.claimant,
                mine: task.claim.claimant === roleActor(principal.id),
                due_at: task.claim.due_at,
              },
        record: recordOf(task, views, principal, selfClosing),
      },
      pinned,
      readonly,
      extra: more,
      observation:
        observation === undefined
          ? null
          : { items: observationCount, samples: observation.samples.length },
      context: contextAll.length,
      title_note,
      history: views.length,
      // 只有外部经验时，连 data 的外壳一起试放，不能为了会被整条省略的经验收短置顶。
      data: slices.length > 0 ? slices.length : null,
      experience: experienceTotal > 0 ? experienceTotal : null,
      norms,
      skills,
      readFirst,
    })
  // 必需空间：骨架 + 规范 + 技能的名字与版本 + 目标预留。
  const fitsWithReserve = (b: TaskBrief) => requiredBytes(b, task.contract.goal) <= BRIEF_MAX_BYTES

  const pinnedFull = pinnedAt(sources, BRIEF_PINNED_ITEM_MAX_BYTES)
  if (pinnedFull === null) {
    return tooLarge(
      `置顶记录的固定内容超过 ${BRIEF_PINNED_ITEM_MAX_BYTES} 字节，无法生成任务说明。请让使用者查看任务详情并核对记录的时间与身份标识。`,
    )
  }
  let step: KnowledgeStep = {
    norms: fixed.norms,
    skills: fixed.skillsRequired,
    readFirst: null,
  }
  const kept =
    extra === null
      ? null
      : shortenMissing(extra, (e) =>
          fitsWithReserve(shellOf(pinnedFull, { ...step, skills: skillsPacked }, e)),
        )
  let brief = shellOf(pinnedFull, step, kept)
  if (!fitsWithReserve(brief)) {
    const squeezed = pinnedAt(sources, BRIEF_PINNED_ITEM_SQUEEZED_BYTES)
    if (squeezed !== null) {
      brief = shellOf(squeezed, step, kept)
      if (extra !== null && !fitsWithReserve(brief))
        for (step of knowledgeSteps(knowledge, fixed)) {
          brief = shellOf(squeezed, step, kept)
          if (fitsWithReserve(brief)) break
        }
    }
    if (squeezed === null || !fitsWithReserve(brief)) {
      return tooLarge(
        '这张任务说明里必须放的内容（任务标识、项目、时间、置顶记录、规范、技能名字与目标）装不进 8192 字节的上限，没法生成给角色看的版本。请让使用者查看任务详情，核对项目标识和记录时间。',
      )
    }
  }

  // 技能描述：用 512 字节内装好的描述；整体（连同目标预留）放不下时再按顺序截短，名字与版本不动。
  // 已经省到名字的不再补描述。
  if (brief.skills !== undefined && skillsPacked !== null && step.readFirst === null) {
    let section = brief.skills
    skillsPacked.items.forEach((skill, i) => {
      const withText = (s: string): BriefSkills => ({
        ...section,
        items: section.items.map((it, j) => (j === i ? { ...it, description: s } : it)),
      })
      const fitted = fitPrefix(skill.description, (s) =>
        fitsWithReserve({ ...brief, skills: withText(s) }),
      )
      section = withText(fitted.text)
    })
    brief = { ...brief, skills: section }
  }

  // 目标：编码后不超过 3000 字节，且整体放得下（至少拿到上面留的空间）。
  const goal = fitPrefix(
    task.contract.goal,
    (s) => jsonBytes(s) <= BRIEF_GOAL_MAX_BYTES && fits({ ...brief, goal: s }),
  )
  brief = { ...brief, goal: goal.text, goal_truncated: goal.truncated }

  // 经验：已按 1024 字节装好；这里可信项与它的 data 片一起试放（两者合计仍不超过 1024），
  // 整体放不下的整条计入省略，原文不会排到一般数据后面再丢。
  const dataItems: BriefDataItem[] = []
  if (brief.experience !== undefined) {
    const placed: ExperienceItem[] = []
    const placedSlices: DataSlice[] = []
    for (const e of experiences) {
      const section = { items: [...placed, e.item], omitted: experienceTotal }
      const nextSlices = [...placedSlices, ...e.slices]
      if (experienceBytes(section, nextSlices) > EXPERIENCE_SECTION_MAX_BYTES) continue
      const fenced = e.slices.map((s) => fenceSlice(s, tag))
      const data: BriefData | undefined =
        fenced.length === 0
          ? brief.data
          : {
              hint: DATA_FIELD_HINT,
              items: [...dataItems, ...fenced],
              omitted: slices.length,
            }
      const next = { ...brief, experience: section, ...(data === undefined ? {} : { data }) }
      if (!fits(next)) continue
      brief = next
      placed.push(e.item)
      placedSlices.push(...e.slices)
      dataItems.push(...fenced)
    }
  }

  // 观察：最近 10 条逐条放，再放相关采样；放不下的计入省略。
  if (observation !== undefined && brief.observation !== undefined) {
    let section: LayoutObservation = brief.observation
    for (const item of observation.items) {
      const next = { ...section, items: [...section.items, item] }
      if (!fits({ ...brief, observation: next })) break
      section = next
    }
    for (const sample of observation.samples) {
      const next = { ...section, samples: [...section.samples, sample] }
      if (!fits({ ...brief, observation: next })) break
      section = next
    }
    brief = { ...brief, observation: section }
  }

  // 上下文：每条不超过 200 字节，整个数组不超过 800 字节，放不下的计入省略数。骨架里的那一条（`title_note`）另算。
  const noted = brief.context
  const contextPlaced: TaskBrief['context'] = []
  for (const raw of contextAll) {
    const next = [...contextPlaced, fitString(raw, BRIEF_CONTEXT_ITEM_MAX_BYTES)]
    const context = [...noted, ...next]
    if (jsonBytes(next) > BRIEF_CONTEXT_TOTAL_MAX_BYTES || !fits({ ...brief, context })) break
    contextPlaced.splice(0, Infinity, ...next)
    brief = { ...brief, context }
  }

  // 约定：完整 → 省掉说明 → 只留名字、类型、必填 → 整段省略。
  const deliverable = deliverableOf(task, selfClosing, readonly)
  const placedDeliverable = deliverable?.find((d) => fits({ ...brief, deliverable: d }))
  if (placedDeliverable !== undefined) brief = { ...brief, deliverable: placedDeliverable }
  const room = BRIEF_MAX_BYTES - jsonBytes(brief)

  // 数据原文：一般数据每片包住后逐片放在经验的片之后，放不下就停（预算含包裹）。
  let generalPlaced = 0
  if (brief.data !== undefined) {
    const items = [...dataItems]
    for (const slice of slices) {
      const item = fenceSlice(slice, tag)
      if (!fits({ ...brief, data: { ...brief.data, items: [...items, item] } })) break
      items.push(item)
      generalPlaced += 1
    }
    brief = { ...brief, data: { ...brief.data, items } }
  }

  // 历史：最近几条，新的在前，每条正文不超过 400 字节，放不下就停。建任务与领取在上面已经写明，不占位置。
  const listed = views.filter(listable)
  for (const v of listed.slice(-BRIEF_HISTORY_ITEMS_MAX).reverse()) {
    const text = fitString(roleEventText(v, selfClosing), BRIEF_HISTORY_TEXT_MAX_BYTES)
    const item: BriefHistoryItem = { seq: v.seq, at: v.ts, kind: v.type, by: v.actor, ...text }
    const next = [...brief.history, item]
    if (!fits({ ...brief, history: next })) break
    brief = { ...brief, history: next }
  }

  // 换成实际的计数、标记与写法：只会更短。
  const observationsOmitted =
    observation === undefined ? 0 : observationCount - (brief.observation?.items.length ?? 0)
  const { data, experience, observation: obs, ...rest } = brief
  const result: TaskBrief = {
    ...rest,
    context_omitted: contextAll.length - contextPlaced.length,
    deliverable_omitted: deliverable !== null && brief.deliverable === null,
    history_omitted: views.length - brief.history.length,
  }
  if (experience !== undefined) {
    result.experience = {
      items: experience.items,
      omitted: experienceTotal - experience.items.length,
    }
  }
  if (obs !== undefined) {
    result.observation = {
      ...obs,
      omitted: observationsOmitted,
      samples_omitted: (observation?.samples.length ?? 0) - obs.samples.length,
    }
  }
  if (data !== undefined) {
    result.data = { ...data, omitted: slices.length - generalPlaced }
  }

  // 没放全的几处：先按标记找，再补标记看不出的。
  const { contract } = task
  const spec = task.deliverable?.spec
  const sampleSlices = sliceDataTexts(observation?.texts ?? []).length
  const samples = options.observation?.samples ?? []
  const gaps = new Set<BriefGap>(
    markedGaps({
      ...result,
      history_omitted: listed.length - result.history.length,
      // 这里放不下的规范合同里有；建单时就没放进来的哪里也没有，下面另算。
      ...(result.norms === undefined
        ? {}
        : {
            norms: {
              ...result.norms,
              // 让位的已经写在 `more` 的第一句里，这里也不算。
              omitted: step.readFirst ? 0 : result.norms.omitted - (knowledge.norms?.omitted ?? 0),
            },
          }),
      // 观察读历史，采样与它的原文查数据源。
      ...(result.observation === undefined
        ? {}
        : { observation: { ...result.observation, samples_omitted: 0 } }),
      ...(result.data === undefined
        ? {}
        : {
            data: {
              ...result.data,
              omitted: slices.length - Math.max(generalPlaced, sampleSlices),
            },
          }),
    }),
  )
  if (
    // 试单的第 2 步就是再读一次。
    contract.trial !== undefined ||
    uncovered(contract, CONTRACT_COVERED) ||
    (spec !== undefined &&
      (uncovered(spec, SPEC_COVERED) || spec.fields.some((f) => uncovered(f, FIELD_COVERED))))
  )
    gaps.add('contract')
  if (listed.some(summaryDropsContent)) gaps.add('history')
  // 技能只有短描述，经验只有截短的目标与结论，都不算放全。
  if (result.skills !== undefined) gaps.add('skills')
  if (result.experience !== undefined) gaps.add('experience')
  if (generalPlaced < sampleSlices || (result.observation?.samples_omitted ?? 0) > 0)
    gaps.add('samples')
  if (
    (knowledge.norms?.omitted ?? 0) > 0 ||
    samples.some((s) => s.purged || !s.readable) ||
    (!principal.reads_external && rawViews.some((v) => v.external === true))
  )
    gaps.add('lost')
  result.more = briefMore(
    step.readFirst ?? null,
    mentionsSheets(kept),
    gaps,
    observationsOmitted > 0,
  )

  const section = briefKnowledgeOf(
    knowledge.catalogue ?? [],
    contract.goal,
    BRIEF_MAX_BYTES - jsonBytes(result),
  )
  if (section === null) return ok({ brief: result, room })
  // 位置在目标后面。
  const placed = Object.entries(result).flatMap(([key, value]) =>
    key === 'goal_truncated'
      ? [
          [key, value],
          ['knowledge', section],
        ]
      : [[key, value]],
  )
  return ok({ brief: Object.fromEntries(placed) as TaskBrief, room })
}
