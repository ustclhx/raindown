import {
  type LedgerEvent,
  mustRead,
  type PermitTask,
  type PinnedPage,
  type PinnedRef,
  pageNeeds,
  pinnedRefs,
  type TaskKnowledge,
} from '@raindown/core'
import type { LedgerStore } from './store.ts'

/** 任务固定的页和读过没有（add-playbook-pages P4、P5）：都从任务自己的事件算，不另存。 */

/** 建单时固定的规范、技能、做法和必读页。 */
export const knowledgeIn = (events: readonly LedgerEvent[]): TaskKnowledge | undefined => {
  const created = events.find((e) => e.type === 'task.created')
  return created?.type === 'task.created' ? created.payload.knowledge : undefined
}

export function fixedPages(
  ledger: Pick<LedgerStore, 'latestTaskEvent'>,
  taskId: string,
): PinnedRef[] {
  const created = ledger.latestTaskEvent(taskId, 'task.created')
  return created === null ? [] : pinnedRefs(knowledgeIn([created]))
}

/** 领取规则要看的那一项（`PermitTask.pages`）。 */
export const pagesOf = (
  ledger: Pick<LedgerStore, 'latestTaskEvent'>,
  home: string,
  taskId: string,
): PermitTask['pages'] => pageNeeds(home, fixedPages(ledger, taskId))

/** 这次领取是账本第几条开始的。 */
export const claimSeq = (events: readonly LedgerEvent[], claimId: string): number | undefined =>
  events.find((e) =>
    e.type === 'task.handed_off'
      ? e.payload.to_claim?.claim_id === claimId
      : (e.type === 'task.claimed' || e.type === 'task.reclaimed') &&
        e.payload.claim_id === claimId,
  )?.seq

/** 这次领取读这一页的那条记录；没读过为 undefined。 */
export const pageRead = (
  events: readonly LedgerEvent[],
  claimId: string,
  id: string,
): LedgerEvent | undefined =>
  events.find(
    (e) => e.type === 'task.page_read' && e.payload.claim_id === claimId && e.payload.id === id,
  )

/** 这次领取还没读的做法和必读页。 */
export const unreadPages = (events: readonly LedgerEvent[], claimId: string): PinnedPage[] =>
  mustRead(knowledgeIn(events)).filter((page) => !pageRead(events, claimId, page.id))
