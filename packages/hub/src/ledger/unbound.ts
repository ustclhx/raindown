import {
  canUnboundSeeTask,
  type InboxItemView,
  isFlowEventType,
  type LedgerEvent,
  reportItemId,
  type TaskView,
} from '@raindown/core'
import { startOfLocalDay } from '../inbox/cadence.ts'
import type { LedgerStore } from './store.ts'

/**
 * 没有绑定角色、也不是本人的会话读不到只给经手人看的任务（add-task-sharing-rules D4）。规则在 core 的
 * `canUnboundSeeTask`，这里把它用到编号上：别的内容里提到这样一张任务的，也不能带出去。
 */
type Lookup = Pick<LedgerStore, 'roleTaskLookup'>

/** 这个编号是一张它看不到的任务。不存在的不算。 */
export function hiddenFromUnbound(ledger: Lookup, id: string): boolean {
  const found = ledger.roleTaskLookup(id)
  return found !== null && !canUnboundSeeTask(found.task)
}

const ID_LIKE = /[A-Za-z0-9][A-Za-z0-9_.-]*/g

/** 这些内容里（逐个字符串）有没有提到它看不到的任务。 */
export function mentionsHidden(ledger: Lookup, value: unknown): boolean {
  if (typeof value === 'string') {
    return [...new Set(value.match(ID_LIKE))].some((word) => {
      const id = word.replace(/[.-]+$/, '')
      return id.length <= 128 && hiddenFromUnbound(ledger, id)
    })
  }
  if (value === null || typeof value !== 'object') return false
  return Object.values(value).some((v) => mentionsHidden(ledger, v))
}

/** 看得到的任务，父任务是它看不到的：不写父任务。 */
export function withoutHiddenParent<T extends TaskView>(ledger: Lookup, task: T): T {
  const { parent, ...contract } = task.contract
  return parent !== undefined && hiddenFromUnbound(ledger, parent) ? { ...task, contract } : task
}

/**
 * 整种都不给它看的收件箱来源，和它的条目编号怎么开头：这些条目不带任务编号，看不出说的是哪张任务。加一种来源只加
 * 这一行：列表、事件、日报都跟着不给。
 */
const HIDDEN_SOURCES: Partial<Record<InboxItemView['source'], string>> = { flow: 'flow.' }

type ItemLookup = Lookup & Pick<LedgerStore, 'reportTraces'>

/** 收件箱条目给不给它看；日报看写的时候有没有它看不到的（`reportHidden`）。 */
export function itemHidden(ledger: ItemLookup, item: InboxItemView): boolean {
  return (
    HIDDEN_SOURCES[item.source] !== undefined ||
    (item.task_id !== null && hiddenFromUnbound(ledger, item.task_id)) ||
    mentionsHidden(ledger, [item.title, item.body, item.source_ref]) ||
    (item.id.startsWith(REPORT) && reportHidden(ledger, item.id.slice(REPORT.length)))
  )
}

const REPORT = reportItemId('')
/**
 * 这一天的日报里有没有它看不到的：一条、一个数、一句失败提示都算。日报写成以后分不出哪个数里有它，所以按来源看
 * 当时账本里有什么，有就整份不给，也不提示少了一份。
 */
function reportHidden(ledger: ItemLookup, date: string): boolean {
  const day = (offset: number) =>
    new Date(startOfLocalDay(Date.parse(`${date}T12:00:00`), offset)).toISOString()
  const found = ledger.reportTraces(date, day(0), day(1))
  return found !== null && (found.tasks || found.items.some((i) => itemHidden(ledger, i)))
}

/** 说的是不给它看的收件箱条目：建、改、关、推送都带条目编号。 */
function aboutHiddenItem(ledger: ItemLookup, payload: object): boolean {
  const { item_id, item_ids } = payload as { item_id?: unknown; item_ids?: unknown }
  return [item_id, item_ids]
    .flat()
    .some(
      (id) =>
        typeof id === 'string' &&
        (Object.values(HIDDEN_SOURCES).some((prefix) => id.startsWith(prefix)) ||
          (id.startsWith(REPORT) && reportHidden(ledger, id.slice(REPORT.length)))),
    )
}

/** 一条事件给它看的样子：任务看不到的、不属于哪张任务却提到这种任务的、工作流运行的，都是 null。 */
export function unboundEvent(ledger: ItemLookup, event: LedgerEvent): LedgerEvent | null {
  // 工作流的事不带任务编号，但里面有使用者的话和谁做哪一份。
  if (isFlowEventType(event.type) || aboutHiddenItem(ledger, event.payload)) return null
  if (event.type === 'report.daily' && reportHidden(ledger, event.payload.date)) return null
  if (event.task_id === undefined) return mentionsHidden(ledger, event.payload) ? null : event
  if (hiddenFromUnbound(ledger, event.task_id)) return null
  if (event.type !== 'task.created') return event
  const { parent, ...contract } = event.payload.contract
  return parent !== undefined && hiddenFromUnbound(ledger, parent)
    ? { ...event, payload: { ...event.payload, contract } }
    : event
}
