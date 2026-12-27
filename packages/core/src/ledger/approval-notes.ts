import { z } from 'zod'
import { type IMPORTANT_ACTS, importantAct } from '../deliverables/schema.ts'
import { codePoints } from '../principals/types.ts'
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

/** 一张任务里，在等点头的加上同意了还没用的，最多几件；也是交结果时最多写几件。 */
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

/** 交结果时写的一件：事先点过头的写编号，没点过的写做了什么。 */
export const didItem = z.union([z.strictObject({ approval_id: approvalId }), importantThing])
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

// ---------- 补话 ----------

export const NOTE_ID_RE = /^n-[0-9a-f]{16}$/
export const noteId = z
  .string()
  .regex(NOTE_ID_RE, '补话编号应为 n- 加 16 位小写十六进制')
  .meta({ description: '补话编号：由重发号算出，同一次提交重复送达是同一条' })

/** 一张任务里没看过的补话：最多几条、合计多少字；一条最多也是这么多字。 */
export const NOTES_UNREAD_MAX = 10
export const NOTES_UNREAD_CHARS_MAX = 2000
export const noteText = words(NOTES_UNREAD_CHARS_MAX, '补的话')

/** 交结果时有没看过的补话：409 `notes_unread` 的 details，和认出重发时附上的那一段。 */
export const notesUnread = z.strictObject({
  notes: z.array(noteText).min(1).max(NOTES_UNREAD_MAX),
  seen_note: noteId.meta({ description: '最后一条的编号：看完再交时原样带上' }),
})
export type NotesUnread = z.infer<typeof notesUnread>
