import type { EventPayload } from '@raindown/core'
import type { EventInput, LedgerStore } from '../src/index.ts'
import { claimIdOf, deliveryDrafts, must, submissionIdOf, WS } from './ledger-helpers.ts'
import { createdDraft, minutes, roleClaimDraft, roleCred, T0 } from './wake-ledger-fixtures.ts'

/** 接手、等它来取、重发号的账本夹具（add-bot-connect 第 2 块）。时间都从 `T0` 起按分钟给。 */

type Draft<T extends EventInput['type']> = Extract<EventInput, { type: T }>
const onTask = <T extends EventInput['type']>(
  id: string,
  type: T,
  payload: Draft<T>['payload'],
): EventInput => ({ type, task_id: id, workspace: WS, payload }) as EventInput

export const at = (m: number) => new Date(T0 + minutes(m)).toISOString()
export const awaitOf = (role = 'aa', m = 15) => ({ role, minutes: m })
export const reportOf = (n: number, digest = 'a') => ({
  key: `k:${n.toString(16).padStart(64, '0')}`,
  digest: digest.repeat(64),
})

/** 用新领取 `to` 接手旧领取 `from`，截止在第 `due` 分钟（试单给 null）。 */
export const reclaimDraft = (
  id: string,
  from: number,
  to: number,
  due: number | null,
  over: Partial<EventPayload<'task.reclaimed'>> = {},
  role = 'aa',
) =>
  onTask(id, 'task.reclaimed', {
    from_claim_id: claimIdOf(from),
    claim_id: claimIdOf(to),
    claimant: `role:${role}`,
    credential: roleCred(role, to),
    due_at: due === null ? null : at(due),
    ...over,
  })

const extend = (e: EventInput, extra: object) =>
  ({ ...e, payload: { ...(e.payload as object), ...extra } }) as EventInput

export const askDraft = (id: string, extra: object = {}) =>
  extend(deliveryDrafts(id)['task.blocked:question'], extra)
export const stuckDraft = (id: string, extra: object = {}) =>
  extend(deliveryDrafts(id)['task.blocked:other'], extra)
export const failDraft = (id: string, extra: object = {}) =>
  extend(deliveryDrafts(id)['task.failed'], extra)
export const resumedDraft = (id: string) => onTask(id, 'task.unblocked', { resumed: true })
export const answerDrafts = (id: string, extra: object = {}, n = 1) => {
  const d = deliveryDrafts(id, { reply: `r-${id}-${n}` })
  return [d['task.replied'], extend(d['task.unblocked'], extra)]
}
export const returnDraft = (id: string, submission: number, extra: object = {}) =>
  extend(deliveryDrafts(id, { submission: submissionIdOf(submission) })['task.returned'], extra)
/** 角色用领取 `claim` 交第 `n` 份结果单（连同检查结果）。 */
export const submitDrafts = (
  id: string,
  claim: number,
  n: number,
  role = 'aa',
  extra: object = {},
) => {
  const d = deliveryDrafts(id, {
    claim: claimIdOf(claim),
    submission: submissionIdOf(n),
    key: n.toString(16).padStart(2, '0'),
  })
  return [
    extend(d['task.submitted'], { credential: roleCred(role, claim), ...extra }),
    d['task.checked'],
  ]
}
/** 使用者把任务转给 `role`；`from` 是它此刻的有效领取。 */
export const reassignDraft = (
  id: string,
  to: number,
  due: number,
  o: { role?: string; from?: { n: number; role: string }; await_pickup?: object } = {},
) => {
  const from = o.from
  return onTask(id, 'task.handed_off', {
    mode: 'reassign',
    from_claim_id: from ? claimIdOf(from.n) : null,
    previous_claim_id: from ? claimIdOf(from.n) : null,
    previous_claimant: from ? `role:${from.role}` : null,
    stop_confirmed_claim_id: from ? claimIdOf(from.n) : null,
    to_claim: {
      claim_id: claimIdOf(to),
      claimant: `role:${o.role ?? 'aa'}`,
      due_at: at(due),
    },
    ...(o.await_pickup === undefined ? {} : { await_pickup: o.await_pickup }),
  } as Draft<'task.handed_off'>['payload'])
}
export const awaitOverdueDraft = (id: string, seq: number, claim: number, role = 'aa') =>
  onTask(id, 'task.pickup_overdue', { queued_seq: seq, role, claim_id: claimIdOf(claim) })

/** 谁写这类事件：检查与提醒由中枢，任务的决定由使用者，其余由持有角色。 */
const HUB = new Set(['task.checked', 'task.pickup_overdue', 'task.claim_expired'])
const ROLE = new Set([
  'task.claimed',
  'task.reclaimed',
  'task.submitted',
  'task.blocked',
  'task.failed',
])
const authorOf = (e: EventInput, role: string) =>
  HUB.has(e.type)
    ? 'hub'
    : ROLE.has(e.type) || (e.type === 'task.unblocked' && e.payload.resumed)
      ? `role:${role}`
      : 'user'

/** 第 `m` 分钟写一批，写入者按事件种类定；返回结果，不断言。 */
export const tryWrite = (
  store: LedgerStore,
  m: number,
  drafts: EventInput[],
  o: { role?: string; actor?: string } = {},
) => {
  const actors = drafts.map((e) => o.actor ?? authorOf(e, o.role ?? 'aa'))
  return store.appendMany(drafts, { actor: actors[0] ?? 'user', actors, at: T0 + minutes(m) })
}
/** 同上，断言写成；返回最后一条的序号。 */
export const write = (
  store: LedgerStore,
  m: number,
  drafts: EventInput | EventInput[],
  role = 'aa',
) => must(tryWrite(store, m, [drafts].flat(), { role })).at(-1)?.seq as number

/** 建一张任务并由角色用第 `n` 个领取领走，时长 60 分钟。 */
export function claimedTask(store: LedgerStore, id: string, n: number, m = 0, role = 'aa') {
  write(store, m, createdDraft(id))
  write(store, m, roleClaimDraft(id, role, n, T0 + minutes(m + 60)), role)
}

/** 任务与它有效领取的几项，断言用。 */
export function stateOf(store: LedgerStore, id: string) {
  const row = store.snapshot().tasks.find((t) => t.id === id)
  const claim = store.activeClaim(id)
  return {
    status: row?.status,
    await_seq: row?.await_pickup_seq,
    overdue_seq: row?.pickup_overdue_seq,
    claim: claim?.claim_id ?? null,
    due: claim?.due_at ?? null,
    paused: claim?.paused_at ?? null,
  }
}
