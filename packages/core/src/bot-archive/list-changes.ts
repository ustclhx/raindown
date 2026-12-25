import { shownLine } from '../ledger/redact.ts'
import type {
  BotListChange,
  BotListDiff,
  BotListItem,
  BotListItemChange,
  BotStoredList,
} from './types.ts'

/** 平台清单两版之间变了什么（add-bot-restore D7）：给历史、差异和恢复页用的纯函数。 */

const NAMES_MAX = 3
const NAME_MAX = 60

/** 字段先后不算不同。 */
const keyOf = (item: BotListItem) =>
  JSON.stringify(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1)))
/** 清单里没有编号：用登记的第一个字段认是哪一项。 */
const nameOf = (item: BotListItem) => String(Object.values(item)[0] ?? '')

/** `items` 里有、`other` 里没有完全相同的；重复的按个数算。 */
export function itemsMissingFrom(
  items: readonly BotListItem[],
  other: readonly BotListItem[],
): BotListItem[] {
  const left = new Map<string, number>()
  for (const item of other) left.set(keyOf(item), (left.get(keyOf(item)) ?? 0) + 1)
  return items.filter((item) => {
    const n = left.get(keyOf(item)) ?? 0
    if (n > 0) left.set(keyOf(item), n - 1)
    return n === 0
  })
}

/** 先去掉完全相同的，再按名字配；同名的按排好的先后一一对应，配不上的算去掉或新增。 */
function itemChanges(
  before: readonly BotListItem[],
  after: readonly BotListItem[],
): BotListItemChange[] {
  const fresh = new Map<string, BotListItem[]>()
  for (const item of itemsMissingFrom(after, before))
    fresh.set(nameOf(item), [...(fresh.get(nameOf(item)) ?? []), item])
  const changed: BotListItemChange[] = []
  const deleted: BotListItemChange[] = []
  for (const item of itemsMissingFrom(before, after)) {
    const next = fresh.get(nameOf(item))?.shift()
    if (next) changed.push({ before: item, after: next })
    else deleted.push({ before: item, after: null })
  }
  const added = [...fresh.values()].flat().map((item) => ({ before: null, after: item }))
  return [...changed, ...added, ...deleted]
}

/** 两版清单比：没变的不列。 */
export function listDiffs(
  before: readonly BotStoredList[],
  after: readonly BotStoredList[],
): BotListDiff[] {
  const gone = before.filter((b) => !after.some((a) => a.title === b.title))
  return [
    ...after.flatMap((a) => {
      const b = before.find((x) => x.title === a.title)
      const items = itemChanges(b?.items ?? [], a.items)
      if (b === undefined) return [describe(a.title, 'added', false, items)]
      const source_changed = a.source !== b.source
      if (items.length === 0 && !source_changed) return []
      return [describe(a.title, 'changed', source_changed, items)]
    }),
    ...gone.map((b) => describe(b.title, 'deleted', false, itemChanges(b.items, []))),
  ]
}

const describe = (
  title: string,
  change: BotListChange['change'],
  source_changed: boolean,
  items: BotListItemChange[],
): BotListDiff => ({
  title,
  change,
  source_changed,
  added: items.filter((i) => i.before === null).length,
  changed: items.filter((i) => i.before !== null && i.after !== null).length,
  deleted: items.filter((i) => i.after === null).length,
  names: items
    .slice(0, NAMES_MAX)
    .map((i) => shownLine(nameOf((i.after ?? i.before) as BotListItem), NAME_MAX)),
  items,
})
