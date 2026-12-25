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
import { CopyBlock, cn, type DiffRow, Disclosure, Section } from '@raindown/ui'
import type { FC } from 'react'
import { Changes } from './bot-parts.tsx'
import { WebText } from './wording.tsx'

/**
 * bot 在平台上的清单（add-bot-restore D7）：现在存着什么、某一版里变了什么、恢复时哪些要自己到平台上改。
 * 内容来自平台，已在路由中遮蔽过，只按纯文本输出；长的折起来，不用脚本。
 */

/** 多过这么多项，或字数多过这么多，整份先折起来。 */
const OPEN_ITEMS = 5
const OPEN_CHARS = 1000
/** 一个值多过这么多字，单独折起来，先露出开头。 */
const VALUE_CHARS = 160
const VALUE_HEAD = 40

/** 平台上的原文放在 code 里，但不用等宽字：大多是一句话。 */
const valueLook = cn('font-sans whitespace-pre-wrap wrap-anywhere text-foreground')

const Value: FC<{ name: string; value: string }> = ({ name, value }) =>
  value.length <= VALUE_CHARS ? (
    <div className="min-w-0">
      {name}：<code className={valueLook}>{value}</code>
    </div>
  ) : (
    // 外面已经有一层 `Disclosure`，里面用原生的，箭头才不会跟着外层转。
    <details className="min-w-0">
      <summary className="cursor-pointer rounded-tag wrap-anywhere focus-ring touch:min-h-touch">
        {name}：<code className={valueLook}>{[...value].slice(0, VALUE_HEAD).join('')}…</code>
      </summary>
      <code className={valueLook}>{value}</code>
    </details>
  )

/** 一份清单里的各项，`summary` 是收起时看到的一行。 */
const Items: FC<{ items: readonly BotListItem[]; summary: string }> = ({ items, summary }) => {
  const chars = items.reduce(
    (n, item) => n + Object.values(item).reduce<number>((m, v) => m + String(v).length, 0),
    0,
  )
  return (
    <Disclosure summary={summary} open={items.length <= OPEN_ITEMS && chars <= OPEN_CHARS}>
      <ul className="flex min-w-0 flex-col divide-y divide-border rounded-card bg-card text-body text-muted-foreground shadow-card">
        {items.map((item, i) => (
          <li key={i} className="flex min-w-0 flex-col gap-1 px-4 py-3">
            {Object.entries(item).map(([name, value]) => (
              <Value key={name} name={name} value={botListValueText(value)} />
            ))}
          </li>
        ))}
      </ul>
    </Disclosure>
  )
}

/** 详情页"现在存着的"里平台上的几份，样子和文件分组一样；没登记清单的 bot 没有。 */
export const StoredLists: FC<{ lists: readonly BotListView[] }> = ({ lists }) =>
  lists.map(({ title, state, text, items }) => {
    const filled = items !== null && items.length > 0
    const mark = state === 'failed' ? text.indexOf('。') + 1 : 0
    return (
      <div key={title} data-list={state} className="flex min-w-0 flex-col gap-2 text-body">
        {state === 'read' && filled ? null : (
          <p className="wrap-anywhere text-muted-foreground">
            <span className="font-medium">{title}：</span>
            {mark > 0 ? <span className="text-destructive">{text.slice(0, mark)}</span> : null}
            <WebText text={text.slice(mark)} />
          </p>
        )}
        {filled ? (
          <Items
            items={items}
            summary={`${title}（${state === 'read' ? text : `${items.length} 项`}）`}
          />
        ) : null}
      </div>
    )
  })

/** 某一版里一份清单变了什么；`rows` 为 null 是太多，没有显示。 */
export interface ListChangeModel {
  change: BotListChange
  rows: DiffRow[][] | null
}

export const ListChanges: FC<{ lists: readonly ListChangeModel[]; command: string }> = ({
  lists,
  command,
}) =>
  lists.map(({ change, rows }) => (
    <Section
      key={change.title}
      title={`平台上的“${change.title}”`}
      data-section="list-change"
      data-list-change={change.change}
    >
      <p className="text-body wrap-anywhere text-muted-foreground">
        {botListChangeText({ ...change, names: [] })}
      </p>
      {rows === null ? (
        <>
          <p className="text-body">内容太多，没有显示。要看全，在终端里运行：</p>
          <CopyBlock copy="复制命令">{command}</CopyBlock>
        </>
      ) : (
        <Changes hunks={rows} label={`平台上的“${change.title}”`} />
      )}
    </Section>
  ))

/** 恢复页：清单不会跟着恢复；那一版有、现在没有的列出来照着改。 */
export const RestoreLists: FC<{ lists: readonly BotRestoreList[] }> = ({ lists }) => (
  <Section title="平台上的不会跟着恢复" data-section="lists">
    <p className="text-body">
      {BOT_RESTORE_LISTS_WHY}。
      {lists.length > 0 ? '下面这些那一版里有、最近存下的没有，需要的话照着到平台上加回来。' : ''}
    </p>
    {lists.map((l) => (
      <div
        key={l.title}
        data-list-gone=""
        className="flex min-w-0 flex-col gap-2 text-body wrap-anywhere text-muted-foreground"
      >
        <Items items={l.items} summary={`${l.title}（那一版里的 ${l.items.length} 项）`} />
        <p>{botListGoneText(l)}。</p>
      </div>
    ))}
  </Section>
)
