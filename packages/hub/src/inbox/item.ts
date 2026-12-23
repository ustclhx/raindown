import { type InboxConfig, type InboxLevel, resolveInboxLevel } from '@raindown/core'
import type { EventInput, LedgerStore } from '../ledger/store.ts'

/**
 * 建收件箱条目的唯一入口（inbox spec "默认分级"）：级别在这里按来源、项目、原因和 `config/inbox.yaml` 算出，
 * 调用方不能传级别。别处不能自己写 `inbox.item_created`，由 `hub/test/inbox-item-guard.test.ts` 检查。
 */

type Created = Extract<EventInput, { type: 'inbox.item_created' }>

export type InboxItemDraft = Omit<Created, 'type' | 'payload'> & {
  payload: Omit<Created['payload'], 'level'> & { level?: never }
}

/** 只当登记的钥匙用；有的服务只拿到账本的一部分接口。 */
type LedgerKey = Pick<LedgerStore, 'getInboxItem'>
type Levels = () => Pick<InboxConfig, 'levels'>

/** 每个账本当前生效的分级设置：按账本登记一次，所有来源共用，不必逐个服务传。 */
const bound = new WeakMap<LedgerKey, Levels>()

/** 登记这个账本的分级设置（热加载时 `levels` 返回新值）；没有登记时用默认级别。 */
export function bindInboxLevels(ledger: LedgerKey, levels: Levels): void {
  bound.set(ledger, levels)
}

function levelOf(ledger: LedgerKey, item: InboxItemDraft): InboxLevel {
  const { source, reason } = item.payload
  // 日报自身固定按摘要级别（docs/inbox.md "日报"；inbox spec 的推送节奏里日报条目单独推送，不看级别设置）。
  if (source === 'digest') return 'digest'
  return resolveInboxLevel(bound.get(ledger)?.() ?? { levels: [] }, {
    source,
    workspace: item.workspace ?? null,
    reason: reason ?? null,
  })
}

/** 建好的草稿：级别只读，调用方不能拿到后再改。 */
type SealedCreated = Omit<Created, 'payload'> & {
  payload: Omit<Created['payload'], 'level'> & { readonly level: InboxLevel }
}

/** 建一条收件箱条目的事件草稿。 */
export function inboxItemCreated(ledger: LedgerKey, item: InboxItemDraft): SealedCreated {
  return {
    ...item,
    type: 'inbox.item_created',
    payload: { ...item.payload, level: levelOf(ledger, item) },
  }
}
