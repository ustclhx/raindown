import {
  type ChatDone,
  type ChatEnd,
  type ChatRequeue,
  type EventPayload,
  type TaskBasis,
  UNAVAILABLE_KNOWLEDGE,
} from '@raindown/core'
import type { EventInput, LedgerStore } from '../src/index.ts'
import type { ChatTextInput } from '../src/ledger/chat.ts'
import {
  claimIdOf,
  deliveryContractOf,
  must,
  pinnedGeneral,
  pinnedPlain,
  submissionIdOf,
  WS,
} from './ledger-helpers.ts'
import { minutes, roleCred, T0 } from './wake-ledger-fixtures.ts'

/** 对话、点头和补话的账本夹具（add-conversation 第 2 块）。时间都从 `T0` 起按分钟给。 */

const hex = (n: number) => n.toString(16).padStart(16, '0')
export const H = (n: number) => `h-${hex(n)}`
export const Q = (n: number) => `q-${hex(n)}`
export const A = (n: number) => `a-${hex(n)}`
export const N = (n: number) => `n-${hex(n)}`
export const keyOf = (n: number) => `k:${n.toString(16).padStart(64, '0')}`
export const at = (m: number) => new Date(T0 + minutes(m)).toISOString()

type Of<T extends EventInput['type']> = EventPayload<T>
const onChat = (type: string, payload: object, workspace = WS) =>
  ({ type, workspace, payload }) as unknown as EventInput
const onTask = (type: string, task_id: string, payload: object, workspace = WS) =>
  ({ type, workspace, task_id, payload }) as unknown as EventInput

let keys = 0
/** 每次用新的重发号，除非给了。 */
export const sent = (
  chat: number,
  turn: number,
  to: string,
  msgs: number[],
  over: { refs?: number[]; from?: ChatRequeue; key?: string; wake_plan?: object } = {},
  ws = WS,
) =>
  onChat(
    'chat.sent',
    {
      chat_id: H(chat),
      turn_id: Q(turn),
      to,
      msgs,
      refs: [],
      key: keyOf(++keys),
      ...over,
    },
    ws,
  )
export const claimed = (
  chat: number,
  turn: number,
  n: number,
  role: string,
  due: number,
  entry = false,
  over: Partial<Of<'chat.claimed'>> = {},
) =>
  onChat('chat.claimed', {
    chat_id: H(chat),
    turn_id: Q(turn),
    claim_id: claimIdOf(n),
    role,
    credential: roleCred(role, n),
    due_at: at(due),
    entry,
    ...over,
  })
export const ended = (
  chat: number,
  turn: number,
  how: ChatEnd,
  o: { claim?: number; reply?: number; done?: ChatDone[] } = {},
) =>
  onChat('chat.ended', {
    chat_id: H(chat),
    turn_id: Q(turn),
    how,
    ...(o.claim === undefined ? {} : { claim_id: claimIdOf(o.claim) }),
    ...(o.reply === undefined ? {} : { reply: o.reply }),
    ...(o.done === undefined ? {} : { done: o.done }),
  })
export const deleted = (chat: number) => onChat('chat.deleted', { chat_id: H(chat) })
export const text = (chat: number, n: number, words = `第 ${n} 句`): ChatTextInput => ({
  chat_id: H(chat),
  n,
  text: words,
  external: false,
})

/** 从对话起的任务。 */
export const chatTask = (
  id: string,
  chat: number,
  msgs: number[],
  via: Extract<TaskBasis, { kind: 'chat' }>['via'],
  assignee: string,
  ws = WS,
) =>
  onTask(
    'task.created',
    id,
    {
      contract: deliveryContractOf({ assignee, workspace: ws }),
      deliverable: pinnedPlain,
      knowledge: UNAVAILABLE_KNOWLEDGE,
      basis: { kind: 'chat', chat_id: H(chat), msgs, via },
    },
    ws,
  )
export const noted = (
  id: string,
  n: number,
  words = `补 ${n}`,
  basis?: [number, number[]],
  ws = WS,
) =>
  onTask(
    'task.noted',
    id,
    {
      note_id: N(n),
      text: words,
      ...(basis === undefined ? {} : { basis: { chat_id: H(basis[0]), msgs: basis[1] } }),
    },
    ws,
  )
export const cancelled = (id: string, basis?: [number, number[]], ws = WS) =>
  onTask('task.cancelled', id, basis ? { basis: { chat_id: H(basis[0]), msgs: basis[1] } } : {}, ws)

/** 申请点头；重发号默认跟着点头编号走。 */
export const approvalAsked = (id: string, n: number, key = 1000 + n) =>
  onTask('task.blocked', id, {
    reason: 'approval',
    message: '等你点头',
    basis: 'reported',
    approval: { approval_id: A(n), action: 'pay', target: 'demo-app', detail: `第 ${n} 笔` },
    report: { key: keyOf(key), digest: 'a'.repeat(64) },
  })
export const decided = (
  id: string,
  n: number,
  decision: 'agreed' | 'declined' = 'agreed',
  over: object = {},
  role = 'aa',
) =>
  onTask('task.unblocked', id, {
    approval: { approval_id: A(n), decision },
    await_pickup: { role, minutes: 15 },
    ...over,
  })
export const approvalClosed = (id: string, ...ns: number[]) =>
  onTask('task.approval_closed', id, { approval_ids: ns.map(A) })
export const handedIn = (
  id: string,
  claim: number,
  n: number,
  extra: Partial<Of<'task.submitted'>> = {},
  role = 'aa',
) =>
  onTask('task.submitted', id, {
    submission_id: submissionIdOf(n),
    claim_id: claimIdOf(claim),
    submit_key: `d:${n.toString(16).padStart(64, '0')}`,
    credential: roleCred(role, claim),
    on_behalf_of: null,
    digest: 'cd'.repeat(32),
    summary: '好了',
    fields: [{ name: 'output', type: 'text', text: '见文档' }],
    deliverable_version: pinnedGeneral.version,
    ...extra,
  })

/** 第 `m` 分钟写一批：每条各写明写入者。 */
export const put = (
  store: LedgerStore,
  m: number,
  batch: readonly (readonly [actor: string, draft: EventInput])[],
  texts: readonly ChatTextInput[] = [],
) => {
  const actors = batch.map(([actor]) => actor)
  return store.appendMany(
    batch.map(([, draft]) => draft),
    { actor: actors[0] ?? 'user', actors, at: T0 + minutes(m), texts },
  )
}
/** 同上，断言写成；返回第一条的序号。 */
export const ok = (...args: Parameters<typeof put>) => must(put(...args))[0]?.seq as number
/** 断言被拒而且什么都没变；返回说明。 */
export const refused = (...args: Parameters<typeof put>): string => {
  const [store] = args
  const before = [store.seq(), JSON.stringify(store.snapshot())]
  const r = put(...args)
  if (r.ok) throw new Error('应当被拒，却写进去了')
  if (JSON.stringify([store.seq(), JSON.stringify(store.snapshot())]) !== JSON.stringify(before))
    throw new Error('被拒之后账本变了')
  return `${r.error.code} ${r.error.message}`
}

/** 使用者说一句新的：编号由账本给。 */
export const say = (
  store: LedgerStore,
  m: number,
  chat: number,
  turn: number,
  to: string,
  more: number[] = [],
) => {
  const n = store.chats.nextNo(H(chat))
  return ok(store, m, [['user', sent(chat, turn, to, [...more, n])]], [text(chat, n)])
}
