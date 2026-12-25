import {
  BOT_RESTORE_LISTS_WHY,
  type BotListChange,
  type BotListItem,
  type BotListView,
  type BotRestoreList,
  botListChangeText,
  botListGoneText,
  botListValueText,
} from '@raindown/core'
import type { FC } from 'react'
import { DiffLines, type DiffRow } from './kb-review-views.tsx'
import { WebText } from './wording.tsx'

/**
 * bot 在平台上的清单（add-bot-restore D7）：现在存着什么、某一版里变了什么、退回时哪些要自己到平台上改。
 * 内容来自平台，已在路由中遮蔽过，只按纯文本输出；长的用 `<details>` 折起来，不用脚本。
 */

/** 多过这么多项，或字数多过这么多，整份先折起来。 */
const OPEN_ITEMS = 5
const OPEN_CHARS = 1000
/** 一个值多过这么多字，单独折起来，先露出开头。 */
const VALUE_CHARS = 160
const VALUE_HEAD = 40

const Value: FC<{ name: string; value: string }> = ({ name, value }) =>
  value.length <= VALUE_CHARS ? (
    <div>
      <span className="help">{name}：</span>
      <code>{value}</code>
    </div>
  ) : (
    <details>
      <summary>
        {name}：<code>{[...value].slice(0, VALUE_HEAD).join('')}…</code>
      </summary>
      <code>{value}</code>
    </details>
  )

const Items: FC<{ items: readonly BotListItem[]; label?: string }> = ({
  items,
  label = '看内容',
}) => {
  if (items.length === 0) return null
  const chars = items.reduce(
    (n, item) => n + Object.values(item).reduce<number>((m, v) => m + String(v).length, 0),
    0,
  )
  return (
    <details open={items.length <= OPEN_ITEMS && chars <= OPEN_CHARS}>
      <summary>{label}</summary>
      <ul className="bot-items">
        {items.map((item, i) => (
          <li key={i}>
            {Object.entries(item).map(([name, value]) => (
              <Value key={name} name={name} value={botListValueText(value)} />
            ))}
          </li>
        ))}
      </ul>
    </details>
  )
}

/** 详情页的一节；没登记清单的 bot 没有这一节。 */
export const ListsSection: FC<{ lists: readonly BotListView[] }> = ({ lists }) =>
  lists.length === 0 ? null : (
    <section data-section="lists">
      <h2>平台上的清单</h2>
      {lists.map((l) => {
        const mark = l.state === 'failed' ? l.text.indexOf('。') + 1 : 0
        return (
          <div key={l.title} className="bot-list" data-list={l.state}>
            <h3>{l.title}</h3>
            <p className="help">
              {mark > 0 ? (
                <span className="state" data-state="failing">
                  {l.text.slice(0, mark)}
                </span>
              ) : null}
              <WebText text={l.text.slice(mark)} />
            </p>
            {l.items === null ? null : <Items items={l.items} />}
          </div>
        )
      })}
    </section>
  )

/** 某一版里一份清单变了什么；`rows` 为 null 是太多，没有显示。 */
export interface ListChangeModel {
  change: BotListChange
  rows: DiffRow[][] | null
}

export const ListChanges: FC<{ lists: readonly ListChangeModel[]; command: string }> = ({
  lists,
  command,
}) => (
  <>
    {lists.map(({ change, rows }) => (
      <section key={change.title} data-section="list-change" data-list-change={change.change}>
        <h2>平台上的“{change.title}”</h2>
        <p className="meta">{botListChangeText({ ...change, names: [] })}</p>
        {rows === null ? (
          <>
            <p>内容太多，没有显示。要看全，在终端里运行：</p>
            <pre className="cmd">{command}</pre>
          </>
        ) : (
          rows.map((r, i) => <DiffLines key={i} rows={r} />)
        )}
      </section>
    ))}
  </>
)

/** 退回页：清单不会跟着退回；那一版有、现在没有的列出来照着改。 */
export const RestoreLists: FC<{ lists: readonly BotRestoreList[] }> = ({ lists }) => (
  <section data-section="lists">
    <h2>平台上的清单不会跟着退回</h2>
    <p>
      {BOT_RESTORE_LISTS_WHY}。
      {lists.length > 0 ? '下面是那一版里有、最近存下的没有的，需要的话照着到平台上改。' : ''}
    </p>
    {lists.map((l) => (
      <div key={l.title} className="bot-list" data-list-gone>
        <h3>{l.title}</h3>
        <p className="help">{botListGoneText(l)}。</p>
        <Items items={l.items} label={`看那一版里的这 ${l.items.length} 项`} />
      </div>
    ))}
  </section>
)
