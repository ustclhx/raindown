import { z } from 'zod'
import { principalId } from '../principals/types.ts'
import { CHAT_MSGS_MAX, chatId, messageNo } from './basis.ts'
import { arrivedAt, taskId, timestamp } from './common.ts'
import { claimId, roleCredentialSnapshot } from './delivery.ts'
import { keyDigest, reportKeySchema, wakePlanSchema } from './event-parts.ts'

/**
 * 对话的事件（add-conversation D1）。载荷和作用域都登记在这里，`events.ts` 已经接好，加事件不用再改它。
 * 都带项目、不带任务编号，信封和重放按严格的写法。只有编号、谁发给谁和时间，**没有正文**：
 * 正文在 `chat_texts`，删对话时真的删掉。
 */

/** 一轮的编号：`q-` 加 16 位十六进制，和领取编号同一种写法。 */
export const TURN_ID_RE = /^q-[0-9a-f]{16}$/
export const turnId = z
  .string()
  .regex(TURN_ID_RE, '轮次编号应为 q- 加 16 位小写十六进制')
  .meta({ description: '一轮的编号，由中枢分配' })
export const isTurnId = (id: string): boolean => id.startsWith('q-')

const uniqueMsgs = (what: string) =>
  z
    .array(messageNo)
    .max(CHAT_MSGS_MAX)
    .refine((msgs) => new Set(msgs).size === msgs.length, '同一句只能写一次')
    .meta({ description: what })

/** 几处的句子并成一轮：按编号从小到大，同一句只算一次。 */
export const mergeMsgs = (...parts: readonly (readonly number[])[]): number[] =>
  [...new Set(parts.flat())].sort((a, b) => a - b)

/** 为什么重新排队：改发给别的 bot、转成任务之后剩下的、再问一次。 */
export const CHAT_REQUEUE_WHYS = ['moved', 'rest', 'again'] as const
/**
 * 这几句是从哪一轮重新排过来的。每个来源各写一条 `chat.sent`，那条的 `msgs` 就是从它来的几句；
 * 并进已有的一轮也一样，所以一轮有几个来源、各是哪几句，只看事件就知道。
 */
export const chatRequeue = z.strictObject({
  turn_id: turnId.meta({ description: '从哪一轮来的；再问一次时就是没回成的那一轮' }),
  why: z.enum(CHAT_REQUEUE_WHYS),
})
export type ChatRequeue = z.infer<typeof chatRequeue>

/**
 * 一轮怎么结束的：前四种由 bot 写，`stopped`、`moved`、`tasked` 由使用者写，`expired` 由中枢写。
 * 总入口的一次决定都是 `routed`，哪几句挂着、哪几句没处理看 `done`。
 */
export const CHAT_BOT_ENDS = ['replied', 'started', 'routed', 'failed'] as const
export const CHAT_ENDS = [...CHAT_BOT_ENDS, 'stopped', 'moved', 'tasked', 'expired'] as const
export type ChatEnd = (typeof CHAT_ENDS)[number]
const isBotEnd = (how: ChatEnd) => (CHAT_BOT_ENDS as readonly ChatEnd[]).includes(how)

/** `done` 里的动作：总入口的六种，bot 自己起的 `start`，使用者转成任务的 `task`。 */
export const CHAT_DONE_OPS = [
  'reply',
  'ask',
  'dispatch',
  'attach',
  'stop',
  'ignore',
  'start',
  'task',
] as const
export type ChatDoneOp = (typeof CHAT_DONE_OPS)[number]
const SAYS: readonly ChatDoneOp[] = ['reply', 'ask']
const ON_TASK: readonly ChatDoneOp[] = ['dispatch', 'attach', 'stop', 'start', 'task']
/** 每种结束能写哪些动作；没列的不带 `done`。 */
const DONE_OF: Partial<Record<ChatEnd, readonly ChatDoneOp[]>> = {
  started: ['start'],
  routed: ['reply', 'ask', 'dispatch', 'attach', 'stop', 'ignore'],
  tasked: ['task'],
}

/** 一轮最多几个动作；一个动作可以管好几句，几个动作也可以都依据同一句。 */
export const CHAT_DONE_MAX = 20
/** 总入口一轮最多派几张。 */
export const ENTRY_DISPATCH_MAX = 5

/**
 * 总入口的一次决定，只看自己就知道的问题。上报（`entryActions`）和账本（`chat.ended`）用同一份；
 * 要对照这一轮和任务的（漏了哪句、任务变没变）由中枢和账本另核。
 */
export function routeProblems(
  actions: readonly { op: string; msgs: readonly number[] }[],
): string[] {
  const of = (...ops: ChatDoneOp[]) => actions.filter((a) => (ops as string[]).includes(a.op))
  const problems: string[] = []
  if (of('reply').length > 1) problems.push('reply 最多一个')
  if (of('ask').length > 1) problems.push('ask 最多一个')
  if (of('dispatch').length > ENTRY_DISPATCH_MAX)
    problems.push(`一次最多派 ${ENTRY_DISPATCH_MAX} 张，其余的用 ask 问回来`)
  // 问回来的和不用回的，不能再有别的去向；答一半、问一半可以。
  const clash = (op: ChatDoneOp, others: ChatDoneOp[], words: string) =>
    actions.forEach((a, i) => {
      if (a.op !== op) return
      actions.forEach((b, j) => {
        const both = (others as string[]).includes(b.op)
          ? a.msgs.filter((n) => b.msgs.includes(n))
          : []
        if (both.length > 0)
          problems.push(
            `第 ${mergeMsgs(both).join('、')} 句不能${words}：第 ${Math.min(i, j) + 1} 个和第 ${Math.max(i, j) + 1} 个决定对不上`,
          )
      })
    })
  clash('ask', ['dispatch', 'attach', 'stop'], '既问回来又派、补进或停')
  clash('ignore', ['reply', 'ask', 'dispatch', 'attach', 'stop'], '既不用回又有别的去向')
  return problems
}

export const chatDone = z
  .strictObject({
    op: z.enum(CHAT_DONE_OPS),
    msgs: uniqueMsgs('依据的是哪几句').min(1),
    task: taskId.optional().meta({ description: '派出、补进、停掉或起的那张任务' }),
    reply: messageNo.optional().meta({ description: 'reply、ask 说的那句话的编号' }),
  })
  .superRefine((d, ctx) => {
    if (ON_TASK.includes(d.op) !== (d.task !== undefined))
      ctx.addIssue({ code: 'custom', path: ['task'], message: `${d.op} 的任务编号不对` })
    if (SAYS.includes(d.op) !== (d.reply !== undefined))
      ctx.addIssue({ code: 'custom', path: ['reply'], message: `${d.op} 的话的编号不对` })
  })
export type ChatDone = z.infer<typeof chatDone>

export const CHAT_EVENT_PAYLOADS = {
  'chat.sent': z
    .strictObject({
      chat_id: chatId,
      turn_id: turnId.meta({ description: '进了哪一轮：没被取走之前连着说的都进同一轮' }),
      to: principalId.meta({ description: '发给哪个 bot' }),
      msgs: uniqueMsgs('这一次加进这一轮的是哪几句；总入口的，含上次问回来还挂着的').min(1),
      refs: uniqueMsgs(
        '新写的那一句（msgs 里编号最大的）转给它看的是哪几句；重新排队的不写，照原来那句的',
      ),
      from: chatRequeue
        .optional()
        .meta({ description: '重新排队的才有：这几句从哪一轮来、为什么' }),
      key: keyDigest.meta({
        description:
          '重发号的摘要：k: 加 sha256(<send、move、again 或 task>:<重发号>)。一次请求写出几条时都用同一个，按同一批认',
      }),
      wake_plan: wakePlanSchema.optional(),
    })
    .superRefine((e, ctx) => {
      const wrong = (path: string, message: string) =>
        ctx.addIssue({ code: 'custom', path: [path], message })
      if (e.from === undefined) return
      if (e.refs.length > 0) wrong('refs', '重新排队的不另写转了哪几句')
      if (e.from.turn_id === e.turn_id) wrong('from', '不能从自己这一轮重新排过来')
    }),
  'chat.claimed': z.strictObject({
    chat_id: chatId,
    turn_id: turnId,
    claim_id: claimId,
    role: principalId,
    credential: roleCredentialSnapshot,
    due_at: timestamp.meta({ description: '到这个时刻还没回就作废' }),
    entry: z.boolean().meta({ description: '给它的是不是总入口的那一包' }),
    arrived_at: arrivedAt,
  }),
  'chat.ended': z
    .strictObject({
      chat_id: chatId,
      turn_id: turnId,
      how: z.enum(CHAT_ENDS),
      claim_id: claimId.optional().meta({ description: 'bot 结束的：用的是哪一次领取' }),
      reply: messageNo
        .optional()
        .meta({ description: 'replied、failed：回答或没回成的原因是第几句' }),
      done: z
        .array(chatDone)
        .min(1)
        .max(CHAT_DONE_MAX)
        .optional()
        .meta({ description: '做了哪几件、各依据哪几句' }),
      report: reportKeySchema.optional(),
      arrived_at: arrivedAt,
    })
    .superRefine((e, ctx) => {
      const wrong = (path: string, message: string) =>
        ctx.addIssue({ code: 'custom', path: [path], message })
      const bot = isBotEnd(e.how)
      if (bot !== (e.claim_id !== undefined))
        wrong('claim_id', 'bot 结束的才带、并且必须带领取编号')
      if (!bot && e.report !== undefined) wrong('report', 'bot 结束的才有重发号')
      if (!bot && e.arrived_at !== undefined) wrong('arrived_at', 'bot 结束的才有到达的时刻')
      if ((e.how === 'replied' || e.how === 'failed') !== (e.reply !== undefined))
        wrong('reply', `${e.how} 的话的编号不对`)
      const ops = DONE_OF[e.how]
      if ((ops === undefined) !== (e.done === undefined)) wrong('done', `${e.how} 的动作不对`)
      if (ops !== undefined && e.done?.some((d) => !ops.includes(d.op)))
        wrong('done', `${e.how} 只能写 ${ops.join('、')}`)
      if ((e.how === 'started' || e.how === 'tasked') && (e.done?.length ?? 1) !== 1)
        wrong('done', `${e.how} 只有一张任务`)
      if (e.how === 'routed') for (const p of routeProblems(e.done ?? [])) wrong('done', p)
    }),
  'chat.deleted': z.strictObject({ chat_id: chatId }),
} as const satisfies Record<`chat.${string}`, z.ZodType>
export type ChatEventType = keyof typeof CHAT_EVENT_PAYLOADS

export const CHAT_EVENT_SCOPES: Readonly<Record<ChatEventType, 'workspace'>> = {
  'chat.sent': 'workspace',
  'chat.claimed': 'workspace',
  'chat.ended': 'workspace',
  'chat.deleted': 'workspace',
}

export const isChatEventType = (type: string): type is ChatEventType =>
  Object.hasOwn(CHAT_EVENT_PAYLOADS, type)
