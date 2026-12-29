import {
  docWords,
  type NormalizedField,
  type SubmissionKnowledge,
  type SubmissionView,
} from '../ledger/delivery.ts'
import type { TaskView } from '../ledger/task.ts'
import type { ReportQuestion } from '../ledger/worker-report.ts'
import {
  EXTERNAL_PLACEHOLDER,
  type ExitReader,
  exitQualified,
  externalPlaceholder,
} from './exit.ts'
import { replaceFenced } from './fence.ts'
import type { Provenance } from './types.ts'

/**
 * 出口函数落到具体载荷上（add-observations-and-triage D12）：哪些字段是"带标记上报的文字"。
 *
 * 一张表 `EXTERNAL_TEXT_EVENT_TYPES` 列出载荷里会有外部自由文字的事件类型；`mapEventText` 按类型
 * 逐个字段换掉文字。给无资格读者时换成固定提示加对象编号（`exitEvent`、`exitTaskView`、
 * `exitSubmission`），给有资格角色时由任务说明和历史把原文挪进 `data`（`brief.ts`）。
 * 字段位置（`field`）用点号路径写，例如 `summary`、`fields.<字段名>`、`question.options.0.label`。
 *
 * 带 `provenance` 的事件类型要么在这张表里，要么在 `TRUSTED_TEXT_EVENT_TYPES`（文字全部来自规则或
 * 本人，标记只说明出处）；`hub/test/external-exit-guard.test.ts` 核对两张表覆盖全部带标记的事件。
 */

/**
 * 载荷里会有外部自由文字的事件类型。`task.created` 的目标、上下文由规则或本人写，对象名只有摘要
 * （D12"对象名只存摘要"），都不换；bot 起任务时写的标题、上一步没做成的原因是看过外部内容以后写的，要换。
 */
export const EXTERNAL_TEXT_EVENT_TYPES = [
  'task.created',
  'task.submitted',
  'task.blocked',
  'task.failed',
  'inbox.item_created',
  'suggestion.created',
] as const
export type ExternalTextEventType = (typeof EXTERNAL_TEXT_EVENT_TYPES)[number]

/** 带标记、但文字都是可信内容的事件类型。现在没有。 */
export const TRUSTED_TEXT_EVENT_TYPES = [] as const satisfies readonly string[]

export const isExternalTextEventType = (type: string): type is ExternalTextEventType =>
  (EXTERNAL_TEXT_EVENT_TYPES as readonly string[]).includes(type)

/** 把一段外部文字换成别的文字；`field` 是它在载荷里的位置。 */
export type TextMapper = (text: string, field: string) => string

type Obj = Record<string, unknown>

function mapQuestion(q: ReportQuestion, f: TextMapper, at: string): ReportQuestion {
  const labels = q.options.map((o, i) => f(o.label, `${at}.options.${i}.label`))
  const recommended = q.options.findIndex((o) => o.label === q.recommended)
  return {
    text: f(q.text, `${at}.text`),
    options: q.options.map((o, i) => ({
      label: labels[i] as string,
      description: f(o.description, `${at}.options.${i}.description`),
    })),
    // 推荐项必须仍是某个选项的标签：跟着那个选项一起换。
    recommended:
      recommended === -1 ? f(q.recommended, `${at}.recommended`) : (labels[recommended] as string),
  }
}

/** 结果单字段：文字与选项换掉；证据线索拼成一段文字后换掉（换后是文字字段）；数值是可信内容。 */
export function mapFields(fields: readonly NormalizedField[], f: TextMapper): NormalizedField[] {
  return fields.map((field): NormalizedField => {
    const at = `fields.${field.name}`
    switch (field.type) {
      case 'text':
        return { ...field, text: f(field.text, at) }
      case 'doc':
        return { ...field, doc: f(field.doc, at) }
      case 'choice':
        return { ...field, choice: f(field.choice, at) }
      case 'evidence':
        return {
          name: field.name,
          type: 'text',
          text: f(field.refs.map((r) => `${r.kind}:${r.ref}`).join('\n'), at),
        }
      default:
        return field
    }
  })
}

/**
 * 长文的出口（add-flows D8）：除了本人，谁从历史、事件、结果单里读到的都只有多少字。全文只有两处给：使用者的
 * 页面，和工作流里此刻经手的人按页读（`readFlowDoc`）。和带不带外部标记无关，所以先换它，再换外部文字。
 */
const withoutDocs = (fields: readonly NormalizedField[]): NormalizedField[] =>
  fields.map((f) => (f.type === 'doc' ? { name: f.name, type: 'text', text: docWords(f.doc) } : f))

/** 知识问题的说明是上报的文字；条目标识核对过，不换。 */
function mapKnowledge(k: SubmissionKnowledge, f: TextMapper): SubmissionKnowledge {
  if (k.problems === undefined) return k
  return {
    ...k,
    problems: k.problems.map((p, i) => ({ ...p, note: f(p.note, `knowledge.problems.${i}.note`) })),
  }
}

/** 一件重要的事（点头的申请、交结果时写的）：对象和细节。只写了点头编号的没有文字。 */
function mapThing(thing: Obj, f: TextMapper, at: string): Obj {
  const out: Obj = { ...thing }
  for (const key of ['target', 'detail'])
    if (typeof thing[key] === 'string') out[key] = f(thing[key] as string, `${at}.${key}`)
  return out
}

/** 合同里 bot 写的只有标题。 */
const mapContract = <T extends { title?: string | undefined }>(contract: T, f: TextMapper): T =>
  contract.title === undefined
    ? contract
    : { ...contract, title: f(contract.title, 'contract.title') }

/** 来源里引自别的 bot 的文字：上一步没做成的原因。 */
function mapBasis(basis: Obj, f: TextMapper): Obj {
  if (!Array.isArray(basis.missing)) return basis
  const missing = (basis.missing as Obj[]).map((m, i) => ({
    ...m,
    why: f(m.why as string, `basis.missing.${i}.why`),
  }))
  return { ...basis, missing }
}

/** 卡住说明（事件载荷与任务视图共用）：说明、缺什么、试过什么、提问，和要点头的那一件。 */
function mapBlocked<T extends Obj>(p: T, f: TextMapper): T {
  const out: Obj = { ...p }
  if (typeof p.message === 'string') out.message = f(p.message, 'message')
  if (typeof p.missing === 'string') out.missing = f(p.missing, 'missing')
  if (typeof p.tried === 'string') out.tried = f(p.tried, 'tried')
  if (p.question !== undefined && p.question !== null)
    out.question = mapQuestion(p.question as ReportQuestion, f, 'question')
  if (p.approval !== undefined) out.approval = mapThing(p.approval as Obj, f, 'approval')
  return out as T
}

/** 按事件类型换掉载荷里的外部自由文字；不在表里的类型原样返回。 */
export function mapEventText<P>(type: string, payload: P, f: TextMapper): P {
  const p = payload as Obj
  switch (type) {
    case 'task.created':
      return {
        ...p,
        contract: mapContract(p.contract as Obj, f),
        ...(p.basis === undefined ? {} : { basis: mapBasis(p.basis as Obj, f) }),
      } as P
    case 'task.submitted':
      return {
        ...p,
        summary: f(p.summary as string, 'summary'),
        fields: mapFields(p.fields as NormalizedField[], f),
        ...(p.knowledge === undefined
          ? {}
          : { knowledge: mapKnowledge(p.knowledge as SubmissionKnowledge, f) }),
        ...(p.did === undefined
          ? {}
          : { did: (p.did as Obj[]).map((d, i) => mapThing(d, f, `did.${i}`)) }),
      } as P
    case 'task.blocked':
      return mapBlocked(p, f) as P
    case 'task.failed':
      return { ...p, message: f(p.message as string, 'message') } as P
    case 'suggestion.created': {
      if (p.kind === 'kb_diff') {
        // 知识差异（add-reviewed-knowledge D5）：理由与新全文是外部文字；路径是校验过的标识。
        const diff = p.kb_diff as Obj
        return {
          ...p,
          kb_diff: { ...diff, after: f(diff.after as string, 'kb_diff.after') },
          why: f(p.why as string, 'why'),
        } as P
      }
      const task = p.task as Obj
      return {
        ...p,
        task: { ...task, goal: f(task.goal as string, 'task.goal') },
        why: f(p.why as string, 'why'),
        ...(typeof p.target === 'string' ? { target: f(p.target, 'target') } : {}),
      } as P
    }
    case 'inbox.item_created': {
      const out: Obj = { ...p, title: f(p.title as string, 'title') }
      if (typeof p.body === 'string') out.body = f(p.body, 'body')
      if (Array.isArray(p.options))
        out.options = (p.options as string[]).map((o, i) => f(o, `options.${i}`))
      return out as P
    }
    default:
      return payload
  }
}

/**
 * 给无资格读者的替换：固定提示加对象编号。选项类的位置（同一组里要互不相同）后面加序号。
 */
export function placeholderMapper(object: string): TextMapper {
  const text = externalPlaceholder(object)
  return (_text, field) => {
    // 标题最多 30 个字，接不下对象编号。
    if (field === 'contract.title') return EXTERNAL_PLACEHOLDER
    const option = /(?:^|\.)options\.(\d+)(?:\.label)?$/.exec(field)
    return option ? `${text}·${Number(option[1]) + 1}` : text
  }
}

/** 一条事件的对象编号：任务事件用任务编号，收件箱条目用条目编号，建议用建议编号。 */
const objectOf = (event: { task_id?: string | undefined; payload: unknown }): string =>
  event.task_id ?? String((event.payload as Obj).item_id ?? (event.payload as Obj).id ?? '')

const hideFenced = (text: string, object: string) =>
  replaceFenced(text, externalPlaceholder(object))

/**
 * 事件的出口：不是本人的，长文只给字数；带标记、读者无资格时换掉载荷里的外部自由文字（D12）。详情、历史、事件流（实时、补发、
 * 单条）都经 `toEventOut` 调到这里。
 */
export function exitEvent<
  E extends { type: string; task_id?: string | undefined; payload: unknown },
>(reader: ExitReader, raw: E): E {
  const event =
    reader.kind === 'user' || raw.type !== 'task.submitted'
      ? raw
      : {
          ...raw,
          payload: {
            ...(raw.payload as Obj),
            fields: withoutDocs((raw.payload as { fields: NormalizedField[] }).fields),
          },
        }
  // 规范没做到由中枢退回的（add-playbook-pages P7）：事件不带标记，里面的外部理由已经用标记包住。
  const p = event.payload as Obj
  if (event.type === 'task.returned' && !exitQualified(reader))
    return { ...event, payload: { ...p, reason: hideFenced(p.reason as string, objectOf(event)) } }
  const provenance = (event.payload as Obj | undefined)?.provenance as Provenance | undefined
  if (provenance === undefined || exitQualified(reader) || !isExternalTextEventType(event.type))
    return event
  return {
    ...event,
    payload: mapEventText(event.type, event.payload, placeholderMapper(objectOf(event))),
  }
}

/**
 * 任务视图的出口：任务带外部内容（`tasks.external`）、读者无资格时，换掉由上报派生的文字
 * （卡住说明与提问）和 bot 写的标题、来源里引用的原因。合同目标、上下文是可信内容，不换。
 */
export function exitTaskView<T extends TaskView>(
  reader: ExitReader,
  task: T,
  external: Provenance | null | undefined,
): T {
  if (external == null || exitQualified(reader)) return task
  const f = placeholderMapper(task.id)
  return {
    ...task,
    contract: mapContract(task.contract, f),
    ...(task.basis === undefined ? {} : { basis: mapBasis(task.basis, f) as T['basis'] }),
    blocked: task.blocked === null ? null : mapBlocked(task.blocked, f),
  }
}

/**
 * 结果单的出口：不是本人的，长文只给字数；任务带外部内容、读者无资格时换掉结论与字段；平台签收的依据（add-platform-signoff D6）与
 * `knowledge`（要按读者看得到哪些条目给，这里不知道，见 `toEventOut`）只给本人。
 */
export function exitSubmission(
  reader: ExitReader,
  shown: SubmissionView,
  external: Provenance | null | undefined,
): SubmissionView {
  if (reader.kind === 'user') return shown
  const { knowledge: _knowledge, ...kept } = shown
  const rest = { ...kept, fields: withoutDocs(shown.fields) }
  const { platform_answer: _answer, ...decision } = shown.decision ?? {}
  const submission: SubmissionView =
    shown.decision === null
      ? rest
      : { ...rest, decision: decision as NonNullable<SubmissionView['decision']> }
  if (external == null || exitQualified(reader)) return submission
  const f = placeholderMapper(submission.task_id)
  return {
    ...submission,
    summary: f(submission.summary, 'summary'),
    fields: mapFields(submission.fields, f),
    decision:
      submission.decision?.text === undefined
        ? submission.decision
        : {
            ...submission.decision,
            text: hideFenced(submission.decision.text, submission.task_id),
          },
  }
}

/** 收件箱条目的出口：条目记下的来源标记在、读者无资格时，换掉标题、正文与选项（D12）。 */
export function exitInboxItem<
  T extends {
    id: string
    task_id?: string | null | undefined
    title: string
    body: string
    options?: string[] | undefined
  },
>(reader: ExitReader, item: T, provenance: Provenance | null | undefined): T {
  if (provenance == null || exitQualified(reader)) return item
  return mapEventText('inbox.item_created', item, placeholderMapper(item.task_id ?? item.id))
}

/**
 * 交结果回执的字段白名单（D12"重复提交返回的原回执"）：编号、状态、检查结果（约定写的说明）与签收记录，
 * 还有要在平台上问的题面，不含结论与字段原文。重复提交返回原回执时也只给这些字段，不为任何读者加回原结果单。
 */
export const RECEIPT_FIELDS = [
  'task_id',
  'claim_id',
  'submission_id',
  'state',
  'duplicate',
  'status',
  'checks',
  'decision',
  'waiting',
  'ask_owner',
] as const

/**
 * 回执的出口：只留白名单里的字段。回执本身没有原文字段，所以对有没有资格的读者都一样；
 * 走这一步是让以后给回执加字段时必须先改白名单（守卫测试核对）。
 */
export function exitReceipt<T extends Record<string, unknown>>(_reader: ExitReader, receipt: T): T {
  return Object.fromEntries(
    Object.entries(receipt).filter(([k]) => (RECEIPT_FIELDS as readonly string[]).includes(k)),
  ) as T
}
