import type { Database, EventType, LedgerEventDraft } from '@raindown/core'

/**
 * 认得格式、但这个版本还不能处理的写法（add-task-sharing-rules D10）：投影、校验和可见范围都没跟上，收下就会
 * 丢掉含义，或让不该看的人看到。写入、重放、打开账本三处都只看这一份；哪一块做好了就删掉对应的行。
 * 每行是事件、载荷里的位置、值；写了值的只拦这个值，没写的有这一项就拦。位置里的 `*` 是数组的每一项，最多一处。
 */
export const UNOPENED: readonly (readonly [event: EventType, path: string, value?: string])[] = [
  ['inbox.item_created', 'source', 'chat'],
  ['inbox.item_created', 'source', 'flow'],
  // 对话、总入口、点头和补话（add-conversation）：第 2 块的投影和校验做好了，整段删掉。
  ['chat.sent', 'chat_id'],
  ['chat.claimed', 'chat_id'],
  ['chat.ended', 'chat_id'],
  ['chat.deleted', 'chat_id'],
  ['task.noted', 'note_id'],
  ['task.approval_closed', 'approval_ids'],
  ['task.blocked', 'reason', 'approval'],
  ['task.unblocked', 'approval'],
  ['task.submitted', 'did'],
  ['task.submitted', 'seen_note'],
  ['task.cancelled', 'basis'],
  ['task.created', 'contract.title'],
  ['task.created', 'deliverable.spec.acts'],
  // 工作流（add-flows）：校验和投影是第 3 块，做好了一起删。放开时仍要核：`model` 只有工作流的任务能带，
  // 长文不超过 32768 字节。
  ['flow.started', 'run_id'],
  ['flow.decided', 'run_id'],
  ['flow.paused', 'run_id'],
  ['flow.pause_cleared', 'run_id'],
  ['flow.ended', 'run_id'],
  ['task.submitted', 'model'],
  ['task.created', 'deliverable.spec.fields.*.type', 'doc'],
  ['task.submitted', 'fields.*.type', 'doc'],
]

const describe = ([event, path, value]: (typeof UNOPENED)[number]) =>
  `${event} 的 ${path}${value === undefined ? '' : `: ${value}`}`

/** 这个位置上的全部值；`*` 展开数组，没有的不算。 */
const valuesAt = (payload: unknown, path: string): unknown[] =>
  path.split('.').reduce<unknown[]>(
    (values, key) =>
      values.flatMap((v) => {
        if (key === '*') return Array.isArray(v) ? v : []
        const next = (v as Record<string, unknown> | null | undefined)?.[key]
        return next === undefined ? [] : [next]
      }),
    [payload],
  )

/** 这条事件用了哪种还不能处理的写法；没有返回 null。 */
export function unopenedIn(draft: Pick<LedgerEventDraft, 'type' | 'payload'>): string | null {
  const hit = UNOPENED.find(
    ([event, path, value]) =>
      event === draft.type &&
      valuesAt(draft.payload, path).some((actual) => value === undefined || actual === value),
  )
  return hit === undefined ? null : describe(hit)
}

/** 重放和打开账本时遇到，都这样说。 */
export const UNOPENED_HINT =
  '这些内容是更新的版本写的，这个版本处理不了。账本和任务数据都没有改动，请换回写下它们的那个版本或更新的版本再启动'

/** 已有账本里第一处还不能处理的写法。只读，不改任何东西。 */
export function unopenedInLedger(db: Database): { seq: number; what: string } | null {
  let first: { seq: number; what: string } | null = null
  for (const u of UNOPENED) {
    const [event, path, value] = u
    const [list, item] = path.split('.*.')
    const [json, at] = item === undefined ? ['payload_json', path] : ['value', item]
    const cond =
      value === undefined ? `json_type(${json}, ?) IS NOT NULL` : `json_extract(${json}, ?) = ?`
    const where =
      item === undefined
        ? cond
        : `EXISTS (SELECT 1 FROM json_each(payload_json, '$.${list}') WHERE ${cond})`
    const row = db
      .prepare(`SELECT MIN(seq) AS seq FROM events WHERE type = ? AND ${where}`)
      .get(event, `$.${at}`, ...(value === undefined ? [] : [value])) as {
      seq: number | null
    }
    if (row.seq !== null && (first === null || row.seq < first.seq))
      first = { seq: row.seq, what: describe(u) }
  }
  return first
}
