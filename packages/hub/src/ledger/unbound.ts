import { canUnboundSeeTask, isFlowEventType, type LedgerEvent, type TaskView } from '@raindown/core'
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

/** 说的是工作流的收件箱条目：建、改、关、推送都带条目编号，编号以 `flow.` 开头。 */
function aboutFlowItem(payload: object): boolean {
  const { item_id, item_ids } = payload as { item_id?: unknown; item_ids?: unknown }
  return [item_id, item_ids].flat().some((id) => typeof id === 'string' && id.startsWith('flow.'))
}

/** 一条事件给它看的样子：任务看不到的、不属于哪张任务却提到这种任务的、工作流运行的，都是 null。 */
export function unboundEvent(ledger: Lookup, event: LedgerEvent): LedgerEvent | null {
  // 工作流的事不带任务编号，但里面有使用者的话和谁做哪一份。
  if (isFlowEventType(event.type) || aboutFlowItem(event.payload)) return null
  if (event.task_id === undefined) return mentionsHidden(ledger, event.payload) ? null : event
  if (hiddenFromUnbound(ledger, event.task_id)) return null
  if (event.type !== 'task.created') return event
  const { parent, ...contract } = event.payload.contract
  return parent !== undefined && hiddenFromUnbound(ledger, parent)
    ? { ...event, payload: { ...event.payload, contract } }
    : event
}
