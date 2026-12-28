import { z } from 'zod'
import { type IMPORTANT_ACTS, importantAct } from '../deliverables/schema.ts'
import { codePoints } from '../principals/types.ts'
import { shownSchema } from '../schema/shown.ts'
import { DECISION_TEXT_MAX } from './delivery.ts'

/** 重要动作点一次头、交结果时写明做了哪几件、给在做的任务补话（add-conversation D11–D13）的写法。 */

const words = (max: number, what: string) =>
  z
    .string()
    .trim()
    .min(1, `请写明${what}`)
    .refine((s) => codePoints(s) <= max, { message: `${what}最多 ${max} 个字` })
    .meta({ description: what, maxLength: max })

// ---------- 点头 ----------

export const APPROVAL_ID_RE = /^a-[0-9a-f]{16}$/
export const approvalId = z
  .string()
  .regex(APPROVAL_ID_RE, '点头编号应为 a- 加 16 位小写十六进制')
  .meta({ description: '点头编号，由中枢在 bot 申请时分配' })

/** 一张任务里，在等点头的（同时最多一件）加上同意了还没用的，最多几件；也是交结果时最多写几件。 */
export const APPROVALS_OPEN_MAX = 5
export const APPROVAL_TARGET_MAX = 100
export const APPROVAL_DETAIL_MAX = 500

/** 给人看的叫法：卡片、约定说明、提醒都从这里取。 */
export const IMPORTANT_ACT_TEXT: Readonly<Record<(typeof IMPORTANT_ACTS)[number], string>> = {
  publish: '发布上线',
  pay: '花钱',
  message: '对外发消息',
  delete: '删数据',
  access: '改权限或密钥',
  rules: '改规范或技能',
}

const actShape = {
  action: importantAct,
  target: words(APPROVAL_TARGET_MAX, '对象'),
  detail: words(APPROVAL_DETAIL_MAX, '细节').meta({
    description: '构建号、金额、收件人这类会变的东西；成品的链接也写在这里',
    maxLength: APPROVAL_DETAIL_MAX,
  }),
}
/** 一件重要的事：做什么、对谁、细节。 */
export const importantThing = z.strictObject(actShape)
export type ImportantThing = z.infer<typeof importantThing>

/** `task.blocked.approval`。 */
export const approvalRequest = z.strictObject({ approval_id: approvalId, ...actShape })
export type ApprovalRequest = z.infer<typeof approvalRequest>

/** `task.unblocked.approval`：只有使用者在网页上写得出来。 */
export const approvalDecision = z.strictObject({
  approval_id: approvalId,
  decision: z.enum(['agreed', 'declined']).meta({ description: 'agreed 同意、declined 不同意' }),
  note: words(DECISION_TEXT_MAX, '附的话').optional(),
})
export type ApprovalDecision = z.infer<typeof approvalDecision>

/** 写错了就把两种写法和六种动作都列出来：工具说明里放不下它们。 */
export const DID_HINT = `每件写 {approval_id}，或写全 {action,target,detail}：action 只能是 ${Object.entries(
  IMPORTANT_ACT_TEXT,
)
  .map(([act, what]) => `${act}（${what}）`)
  .join('、')}；target 最多 ${APPROVAL_TARGET_MAX} 个字，detail 最多 ${APPROVAL_DETAIL_MAX} 个字`
/** 交结果时写的一件：事先点过头的写编号，没点过的写做了什么。 */
export const didItem = z.union([z.strictObject({ approval_id: approvalId }), importantThing], {
  error: DID_HINT,
})
export type Did = z.infer<typeof didItem>
export const didList = z
  .array(didItem)
  .max(APPROVALS_OPEN_MAX, `最多写 ${APPROVALS_OPEN_MAX} 件`)
  .refine(
    (items) => {
      const ids = items.flatMap((d) => ('approval_id' in d ? [d.approval_id] : []))
      return new Set(ids).size === ids.length
    },
    { message: '同一个点头编号只能写一次' },
  )
  .meta({ description: '做了哪几件重要的事；空列表是说没有做' })

/** 一次申请此刻怎样了：在等、同意了还没用、不同意、同意了已经随结果用掉、不算数了。 */
export const APPROVAL_STATES = ['waiting', 'agreed', 'declined', 'used', 'void'] as const
/** 为什么不算数。`note`：同意之后又补了话；其余是期间发生过的事，发生过一次就永久不算。 */
export const APPROVAL_VOID_REASONS = [
  'note',
  'returned',
  'failed',
  'cancelled',
  'handed_off',
  'released',
  'disconnected',
] as const
export type ApprovalVoid = (typeof APPROVAL_VOID_REASONS)[number]

const approvalResult = {
  approval_id: approvalId,
  state: z.enum(APPROVAL_STATES),
  why: z.enum(APPROVAL_VOID_REASONS).optional().meta({ description: 'state 为 void 时：为什么' }),
  note: z.string().optional().meta({ description: '使用者附的话' }),
}
const voidHasWhy = (a: { state: string; why?: string | undefined }) =>
  (a.state === 'void') === (a.why !== undefined)
const WHY_WRONG = { message: 'void 必须写 why，别的不写' }

/**
 * 申请点头的回执（D11）：`url` 是任务页那张卡片，链接本身不放行。同一个重发号再问，回原来的编号和此刻的
 * 结论，`seq` 是原来那次的，不写账本。
 */
export const approvalReceipt = z
  .strictObject({
    seq: z.number().int().positive(),
    duplicate: z.literal(true).optional(),
    ...approvalResult,
    url: z.url(),
  })
  .refine(voidHasWhy, WHY_WRONG)
export type ApprovalReceipt = z.infer<typeof approvalReceipt>

/** 除了在等的和同意了还能用的，另给最近几条其他结论。 */
export const BRIEF_APPROVAL_PAST_MAX = 5
/** 有标了 `cut` 的才写这一句。 */
export const BRIEF_APPROVAL_CUT =
  '标了 cut 的没给全：先用 task_show 的 section=history 读全那一件，再动手'

/** 一件：编号、状态、作废原因、动作、对象总是全的（换过人的先遮蔽再给，可能比申请时长）；细节和附的话放不下时只有开头，并标 `cut`。 */
export const briefApprovalItem = z
  .strictObject({
    ...approvalResult,
    action: importantAct,
    target: shownSchema(actShape.target),
    detail: z.string().optional().meta({ description: '细节；标了 cut 时可能只有开头，或没有' }),
    cut: z.literal(true).optional().meta({ description: '细节或附的话没给全' }),
  })
  .refine(voidHasWhy, WHY_WRONG)
  .refine((a) => a.cut === true || a.detail !== undefined, '细节没给全时要标 cut')
export type BriefApprovalItem = z.infer<typeof briefApprovalItem>

const isOpen = (a: { state: string }) => a.state === 'waiting' || a.state === 'agreed'
/**
 * 任务说明里的 `approval` 一段：问过的几件，从旧到新；没有问过就没有这一段。最多一件在等，
 * 在等的加上同意了还没用的最多 5 件，其他结论最多 5 件。怎么装进说明见 `layoutBriefApproval`。
 */
export const briefApproval = z
  .strictObject({
    items: z.array(briefApprovalItem).max(APPROVALS_OPEN_MAX + BRIEF_APPROVAL_PAST_MAX),
    more: z
      .number()
      .int()
      .min(1)
      .optional()
      .meta({ description: '更早的结论还有几件没列，去历史里翻；在等的和还能用的不会漏' }),
    how: z.literal(BRIEF_APPROVAL_CUT).optional(),
  })
  .superRefine(({ items, more, how }, ctx) => {
    const wrong = (message: string) => ctx.addIssue({ code: 'custom', message })
    const open = items.filter(isOpen).length
    if (items.length === 0 && more === undefined) wrong('没有问过就不给这一段')
    if (items.filter((a) => a.state === 'waiting').length > 1) wrong('同时最多一件在等')
    if (open > APPROVALS_OPEN_MAX) wrong(`没用完的最多 ${APPROVALS_OPEN_MAX} 件`)
    if (items.length - open > BRIEF_APPROVAL_PAST_MAX)
      wrong(`其他结论最多 ${BRIEF_APPROVAL_PAST_MAX} 件`)
    if (items.some((a) => a.cut) !== (how !== undefined)) wrong('有没给全的才写怎么读全')
  })
export type BriefApproval = z.infer<typeof briefApproval>

// ---------- 补话 ----------

export const NOTE_ID_RE = /^n-[0-9a-f]{16}$/
export const noteId = z
  .string()
  .regex(NOTE_ID_RE, '补话编号应为 n- 加 16 位小写十六进制')
  .meta({ description: '补话编号：由重发号算出，同一次提交重复送达是同一条' })

/**
 * 一张任务里没确认过的补话：最多几条、合计多少字；一条最多也是这么多字。确认只有一种：交结果时带回了
 * 和正文一起给它的 `seen_note`。领过、翻过历史都不算。
 */
export const NOTES_UNREAD_MAX = 10
export const NOTES_UNREAD_CHARS_MAX = 2000
export const noteText = words(NOTES_UNREAD_CHARS_MAX, '补的话')
/** 按条数和字数，再补一条还能写多少字；还要放得进任务说明，那一项另用 `briefExtraLeft` 核。 */
export const noteCharsLeft = (unread: readonly string[]): number =>
  unread.length >= NOTES_UNREAD_MAX
    ? 0
    : Math.max(0, NOTES_UNREAD_CHARS_MAX - unread.reduce((n, t) => n + codePoints(t), 0))

/** 交结果时还有没确认过的补话：409 `notes_unread` 的 details，和认出重发时附上的那一段。 */
export const notesUnread = z.strictObject({
  notes: z.array(noteText).min(1).max(NOTES_UNREAD_MAX),
  seen_note: noteId.meta({ description: '最后一条的编号：看完再交时原样带上' }),
})
export type NotesUnread = z.infer<typeof notesUnread>

/** 说明里给了补话就跟着写的那一句。 */
export const BRIEF_NOTES_HOW = '看完照着做，交结果时带上这里的 seen_note；没带会退回'

/**
 * 任务说明里的 `notes` 一段：没确认过的从旧到新给全文，连同这一批最后一条的编号；确认过的只写条数。
 * 没有补过话就没有这一段。
 */
export const briefNotes = z
  .strictObject({
    unread: z.array(noteText).min(1).max(NOTES_UNREAD_MAX).optional(),
    seen_note: noteId.optional().meta({ description: '这一批最后一条的编号：交结果时原样带上' }),
    how: z.literal(BRIEF_NOTES_HOW).optional(),
    more: z
      .number()
      .int()
      .min(1)
      .optional()
      .meta({ description: '这里没给的还有几条，交结果时再给' }),
    read: z
      .number()
      .int()
      .min(1)
      .optional()
      .meta({ description: '确认看过的几条；换了会话先去历史里看一眼' }),
  })
  .refine((n) => Object.values(n).some((v) => v !== undefined), '没有补过话就不给这一段')
  .refine(
    ({ unread, seen_note, how }) =>
      (unread === undefined) === (seen_note === undefined) &&
      (unread === undefined) === (how === undefined),
    '给了补话就要写编号和怎么带回来',
  )
export type BriefNotes = z.infer<typeof briefNotes>
