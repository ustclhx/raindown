import {
  basisRules,
  canUnboundSeeTask,
  type DailyReport,
  type InboxItemView,
  isFlowEventType,
  type LedgerEvent,
  reportItemId,
  type TaskBasisKind,
  type TaskView,
} from '@raindown/core'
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
/** 一段话里像编号的几个词。 */
const idsIn = (text: string): string[] =>
  [...new Set(text.match(ID_LIKE))]
    .map((word) => word.replace(/[.-]+$/, ''))
    .filter((id) => id.length <= 128)

/** 这些内容里（逐个字符串）有没有提到它看不到的任务。 */
export function mentionsHidden(ledger: Lookup, value: unknown): boolean {
  if (typeof value === 'string') return idsIn(value).some((id) => hiddenFromUnbound(ledger, id))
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
const HIDDEN_SOURCES = { flow: 'flow.', chat: 'chat.' } as const satisfies Partial<
  Record<TaskBasisKind & InboxItemView['source'], string>
>
const hiddenSource = (source: string): source is keyof typeof HIDDEN_SOURCES =>
  Object.hasOwn(HIDDEN_SOURCES, source)

type ItemLookup = Lookup & Pick<LedgerStore, 'dailyReport'>

/** 收件箱条目给不给它看；日报看它自己记的来源（`reportHidden`）。 */
export function itemHidden(ledger: ItemLookup, item: InboxItemView): boolean {
  return (
    hiddenSource(item.source) ||
    (item.task_id !== null && hiddenFromUnbound(ledger, item.task_id)) ||
    mentionsHidden(ledger, [item.title, item.body, item.source_ref]) ||
    (item.id.startsWith(REPORT) && storedReportHidden(ledger, item.id.slice(REPORT.length)))
  )
}

/** 这张任务是哪种来源的，没有就是空的：日报把它算进去的时候一起记下。 */
export const basisKindsOf = (task: TaskView | null): TaskBasisKind[] => {
  const kind = task?.basis?.kind
  return kind === undefined ? [] : [kind]
}

/** 这条提醒说的是哪几种来源的任务。 */
export function itemBasisKinds(
  ledger: Pick<LedgerStore, 'getTask'>,
  item: InboxItemView,
): TaskBasisKind[] {
  const ids = [item.task_id, item.title, item.body, item.source_ref].flatMap((v) =>
    v === null ? [] : idsIn(v),
  )
  return [
    ...(hiddenSource(item.source) ? [item.source] : []),
    ...ids.flatMap((id) => basisKindsOf(ledger.getTask(id))),
  ]
}

const REPORT = reportItemId('')
/**
 * 这份日报里有没有它看不到的：一条、一个数、一句失败提示都算。写成以后分不出哪个数里有它，所以有就整份不给，也不
 * 提示少了一份。算进了哪些来源是写的那一刻记下的，这里只读它，不重算；没记的是那时还没有工作流和对话。
 */
const reportHidden = (report: Pick<DailyReport, 'basis_kinds'> | null): boolean =>
  (report?.basis_kinds ?? []).some((kind) => basisRules(kind).audience === 'holder')
const storedReportHidden = (ledger: ItemLookup, date: string) =>
  reportHidden(ledger.dailyReport(date))

/** 说的是不给它看的收件箱条目：建、改、关、推送都带条目编号。 */
function aboutHiddenItem(ledger: ItemLookup, payload: object): boolean {
  const { item_id, item_ids } = payload as { item_id?: unknown; item_ids?: unknown }
  return [item_id, item_ids]
    .flat()
    .some(
      (id) =>
        typeof id === 'string' &&
        (Object.values(HIDDEN_SOURCES).some((prefix) => id.startsWith(prefix)) ||
          (id.startsWith(REPORT) && storedReportHidden(ledger, id.slice(REPORT.length)))),
    )
}

/** 一条事件给它看的样子：任务看不到的、不属于哪张任务却提到这种任务的、工作流运行的，都是 null。 */
export function unboundEvent(ledger: ItemLookup, event: LedgerEvent): LedgerEvent | null {
  // 工作流的事不带任务编号，但里面有使用者的话和谁做哪一份。
  if (isFlowEventType(event.type) || aboutHiddenItem(ledger, event.payload)) return null
  if (event.type === 'report.daily' && reportHidden(event.payload)) return null
  if (event.task_id === undefined) return mentionsHidden(ledger, event.payload) ? null : event
  if (hiddenFromUnbound(ledger, event.task_id)) return null
  if (event.type !== 'task.created') return event
  const { parent, ...contract } = event.payload.contract
  return parent !== undefined && hiddenFromUnbound(ledger, parent)
    ? { ...event, payload: { ...event.payload, contract } }
    : event
}
