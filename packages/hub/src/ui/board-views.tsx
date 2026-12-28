import {
  BOARD_COLUMN_LABELS,
  BOARD_COLUMNS,
  type BoardColumn,
  type ProgressEntry,
} from '@raindown/core'
import {
  BackIcon,
  ButtonLink,
  cn,
  Disclosure,
  EmptyState,
  ReportIcon,
  Section,
  Segmented,
  SelectIcon,
  StatusIcon,
  sectionCrumb,
  TaskRows,
} from '@raindown/ui'
import type { FC, ReactNode } from 'react'
import {
  type BoardCard,
  BoardCardView,
  type BoardItem,
  boardHref,
  type ChatWaitingCard,
  COLUMN_STATUS,
  itemId,
  itemsIn,
  ListRow,
  type RunCard,
  type SuggestionCard,
  WaitingRow,
} from './board-cards.tsx'
import { ProgressNotices, UnreadNotice } from './board-notices.tsx'
import { BoardPane, type PaneItem } from './board-pane.tsx'
import { BOARD_LAYOUTS, type BoardLayout } from './forms.ts'
import { type BoardProgress, progressIncomplete } from './progress-board.ts'
import type { ProjectNames } from './project-names.ts'
import { SitePage } from './shell.tsx'

/** 看板（`/ui/board`）的三种排列（redesign-web-ui D5）；用 `data-*` 标出测试要定位的元素。 */

export interface BoardModel {
  layout: BoardLayout
  /** 当前的项目筛选；不筛选时为 null。 */
  workspace: string | null
  /** 可以筛选的项目。 */
  projects: ProjectNames
  /** 未结束的任务全部、完成的取最近 50 张；同一份数据给三种排列用。 */
  cards: BoardCard[]
  /** 待批的建议（D18）：放在"等你"一组，三种排列都有，项目筛选同样生效。 */
  suggestions: SuggestionCard[]
  /** 在等你的工作流，一次运行一条（add-flows D12）：同样三种排列都有。 */
  runs: RunCard[]
  /** 对话里没人来取的，一轮一条（add-conversation D14）：同样三种排列都有。 */
  chats: ChatWaitingCard[]
  /** bot 平台上的事（add-platform-progress D6）；没有配置时没有。 */
  progress?: BoardProgress | null
  /** 未关闭的提醒条数（"全部提醒（n）"，没有时也显示）。 */
  reminders: number
  /** 并排放不下时显示哪一组（`?group=`）；没指定为 null。 */
  group: WorkColumn | null
  /** 清单右边显示的一条；`asked` 是地址里点名要看的，窄屏上只显示它。 */
  pane: { item: PaneItem | null; asked: boolean }
  now: number
}

const LAYOUT_LABEL: Record<BoardLayout, string> = {
  list: '清单',
  columns: '按状态',
  projects: '按项目',
}

/** 各排列里分组的次序都一样：要本人处理的在最前。 */
const WORK_COLUMNS = ['doing', 'todo', 'done'] as const satisfies readonly BoardColumn[]
export type WorkColumn = (typeof WORK_COLUMNS)[number]
export const isWorkColumn = (v: string | undefined): v is WorkColumn =>
  v !== undefined && (WORK_COLUMNS as readonly string[]).includes(v)
const GROUPS = ['waiting_you', ...WORK_COLUMNS] as const

/** "完成"一组先列这么多，其余收起来：平台上做完的事一多，会把整页拉得很长。 */
const DONE_OPEN = 10

const NoneHere: FC<{ column: BoardColumn; incomplete: boolean; className?: string }> = ({
  column,
  incomplete,
  className,
}) => (
  <p className={cn('text-note text-muted-foreground', className)} data-empty-note="">
    {incomplete ? '已读到的内容里' : ''}
    {column === 'waiting_you' ? '没有待处理事项' : '没有任务'}
  </p>
)

/** 标题右边的件数；一件也没有的不写，下面已经写了没有。 */
const countOf = (items: BoardItem[]) => (items.length > 0 ? { count: items.length } : {})

/** 分组的名字，前面带状态图标。 */
const GroupName: FC<{ column: BoardColumn }> = ({ column }) => (
  <span className="flex items-center gap-2">
    <StatusIcon status={COLUMN_STATUS[column]} />
    {BOARD_COLUMN_LABELS[column]}
  </span>
)

const Reminders: FC<{ count: number }> = ({ count }) => (
  <a
    href="/ui/inbox"
    data-inbox-link=""
    className="touch-target rounded-tag text-note text-muted-foreground no-underline focus-ring hover:text-foreground hover:underline"
  >
    全部提醒（{count}）
  </a>
)

/** 先列几条，其余收起来；选中的一条在收起的里面时展开。 */
const Folded: FC<{
  items: BoardItem[]
  open: number
  selected?: string | undefined
  className?: string
  wrap: (items: BoardItem[]) => ReactNode
}> = ({ items, open, selected, className, wrap }) => {
  const rest = items.slice(open)
  return (
    <>
      {wrap(items.slice(0, open))}
      {rest.length > 0 ? (
        <div className={cn(className)} data-more-done="">
          <Disclosure
            summary={`再看 ${rest.length} 件`}
            open={rest.some((i) => itemId(i) === selected)}
          >
            {wrap(rest)}
          </Disclosure>
        </div>
      ) : null}
    </>
  )
}

const Cards: FC<{
  column: BoardColumn
  items: BoardItem[]
  incomplete: boolean
  /** 按项目排：不再写项目，空着的格子只写"没有"。 */
  byProject?: boolean
  workspace: string | null
  now: number
}> = ({ column, items, incomplete, byProject = false, workspace, now }) =>
  items.length === 0 ? (
    byProject ? (
      <p className="text-note text-muted-foreground" data-empty-note="">
        没有
      </p>
    ) : (
      <NoneHere column={column} incomplete={incomplete} />
    )
  ) : (
    <Folded
      items={items}
      open={column === 'done' ? DONE_OPEN : items.length}
      wrap={(list) => (
        <div className="flex flex-col gap-2">
          {list.map((item) => (
            <BoardCardView
              key={itemId(item)}
              item={item}
              now={now}
              workspace={workspace}
              showProject={!byProject}
            />
          ))}
        </div>
      )}
    />
  )

type Groups = Record<BoardColumn, BoardItem[]>
const groupsOf = (from: Parameters<typeof itemsIn>[1]): Groups => ({
  waiting_you: itemsIn('waiting_you', from),
  doing: itemsIn('doing', from),
  todo: itemsIn('todo', from),
  done: itemsIn('done', from),
})

/** 按状态：等你在最上面一行一条，下面三列；放不下三列时一次看一组，用链接切换。 */
const ColumnsLayout: FC<{ model: BoardModel; groups: Groups; incomplete: boolean }> = ({
  model,
  groups,
  incomplete,
}) => {
  const { now, workspace } = model
  const shown = model.group ?? WORK_COLUMNS.find((c) => groups[c].length > 0) ?? 'doing'
  const waiting = groups.waiting_you
  return (
    <>
      <div className="px-4 py-4 md:px-6">
        <Section
          title={<GroupName column="waiting_you" />}
          {...countOf(waiting)}
          action={<Reminders count={model.reminders} />}
          data-group="waiting_you"
          data-count={waiting.length}
        >
          {waiting.length === 0 ? (
            <NoneHere column="waiting_you" incomplete={incomplete} />
          ) : (
            <TaskRows kind="waiting">
              {waiting.map((item) => (
                <WaitingRow key={itemId(item)} item={item} now={now} workspace={workspace} />
              ))}
            </TaskRows>
          )}
        </Section>
      </div>
      <div
        id="groups"
        className="flex flex-1 flex-col border-t border-border lg:grid lg:grid-cols-3 lg:divide-x lg:divide-border"
      >
        <div className="px-4 pt-4 md:px-6 lg:hidden">
          <Segmented
            label="分组"
            items={WORK_COLUMNS.map((c) => ({
              href: `${boardHref({ layout: 'columns', workspace, group: c })}#groups`,
              label:
                groups[c].length > 0
                  ? `${BOARD_COLUMN_LABELS[c]} ${groups[c].length}`
                  : BOARD_COLUMN_LABELS[c],
              current: c === shown,
            }))}
          />
        </div>
        {WORK_COLUMNS.map((c) => (
          <div
            key={c}
            className={cn(
              'min-w-0 px-4 py-4 md:px-6 lg:block',
              c !== 'doing' && 'lg:pl-4',
              c !== 'done' && 'lg:pr-4',
              c !== shown && 'hidden',
            )}
          >
            <Section
              title={<GroupName column={c} />}
              {...countOf(groups[c])}
              data-group={c}
              data-count={groups[c].length}
            >
              <Cards
                column={c}
                items={groups[c]}
                incomplete={incomplete}
                workspace={workspace}
                now={now}
              />
            </Section>
          </div>
        ))}
      </div>
    </>
  )
}

/** 选中的一条排在第几条以后，列表要自己滚回去。 */
const ANCHOR_FROM = 8

/** 清单：左边一行一条，右边是选中的一条。宽屏两边各自滚动；窄屏选中后只显示右边和返回。 */
const ListLayout: FC<{ model: BoardModel; groups: Groups; incomplete: boolean }> = ({
  model,
  groups,
  incomplete,
}) => {
  const { now, workspace, pane } = model
  const waiting = groups.waiting_you
  const selected = pane.item === null ? undefined : itemId(pane.item)
  const nth = waiting.findIndex((i) => itemId(i) === selected) + 1
  let before = 0
  return (
    <div className="relative flex flex-1 flex-col">
      <div className="flex flex-1 flex-col lg:absolute lg:inset-0 lg:flex-row">
        <div
          className={cn(
            'flex-col pb-4 lg:flex lg:w-1/3 lg:shrink-0 lg:overflow-y-auto lg:border-r lg:border-border',
            pane.asked ? 'hidden' : 'flex',
          )}
          data-list=""
        >
          {model.progress ? (
            <div className="pb-4 empty:hidden">
              <ProgressNotices progress={model.progress} />
            </div>
          ) : null}
          {GROUPS.map((c) => {
            const items = groups[c]
            const from = before
            before += items.length
            return (
              <section key={c} data-group={c} data-count={items.length}>
                <div className="flex min-h-control items-center gap-2 border-b border-border bg-sidebar px-4 py-2">
                  <h2 className="text-body font-semibold">
                    <GroupName column={c} />
                  </h2>
                  {items.length > 0 ? (
                    <span className="text-note text-muted-foreground tabular-nums">
                      {items.length}
                    </span>
                  ) : null}
                  {c === 'waiting_you' ? (
                    <span className="ml-auto">
                      <Reminders count={model.reminders} />
                    </span>
                  ) : null}
                </div>
                {items.length === 0 ? (
                  <NoneHere
                    column={c}
                    incomplete={incomplete}
                    className="border-b border-border px-4 py-3"
                  />
                ) : (
                  <Folded
                    items={items}
                    open={c === 'done' ? DONE_OPEN : items.length}
                    selected={selected}
                    className="px-4 py-3"
                    wrap={(list) => (
                      <TaskRows kind="list">
                        {list.map((item) => (
                          <ListRow
                            key={itemId(item)}
                            item={item}
                            now={now}
                            workspace={workspace}
                            selected={itemId(item) === selected}
                            anchor={from + items.indexOf(item) >= ANCHOR_FROM}
                          />
                        ))}
                      </TaskRows>
                    )}
                  />
                )}
              </section>
            )
          })}
        </div>
        <div
          className={cn(
            'min-w-0 flex-1 flex-col lg:flex lg:overflow-y-auto',
            pane.asked ? 'flex' : 'hidden',
          )}
          data-pane-side=""
          data-selected={selected}
        >
          {pane.asked ? (
            <a
              href={boardHref({ layout: 'list', workspace })}
              className="flex min-h-touch items-center gap-1 border-b border-border px-4 text-body text-foreground no-underline focus-ring -outline-offset-2 lg:hidden"
            >
              <BackIcon className="text-icon" />
              {nth > 0 ? `等你 ${nth} / ${waiting.length}` : '清单'}
              <span className="sr-only">，回到清单</span>
            </a>
          ) : null}
          {/* 窄屏上左边整个收起，没读到的提示在这里也要有。 */}
          {pane.asked && model.progress ? (
            <div className="px-4 pt-4 empty:hidden md:px-6 lg:hidden">
              <UnreadNotice progress={model.progress} />
            </div>
          ) : null}
          <BoardPane
            item={pane.item}
            gone={pane.asked && pane.item === null}
            waiting={waiting.length}
            incomplete={incomplete}
            workspace={workspace}
            now={now}
          />
        </div>
      </div>
    </div>
  )
}

/** 按项目：一个项目一行，行内四组并排；没有任务的项目不出现。 */
const ProjectsLayout: FC<{ model: BoardModel; entries: ProgressEntry[]; incomplete: boolean }> = ({
  model,
  entries,
  incomplete,
}) => {
  const { cards, suggestions, runs, chats, now } = model
  const refs = [
    ...new Set([...cards, ...suggestions, ...runs, ...chats].map((x) => x.workspace)),
  ].sort()
  const row = (
    key: string,
    name: string,
    groups: Groups,
    data: Record<`data-${string}`, string>,
  ) => (
    <section
      key={key}
      className="flex flex-col gap-4 border-b border-border px-4 py-6 last:border-b-0 md:px-6"
      {...data}
    >
      <h2 className="text-group font-semibold wrap-anywhere">{name}</h2>
      <div className="grid gap-6 md:grid-cols-2 xl:grid-cols-4 xl:gap-4">
        {GROUPS.map((c) => (
          <Section
            key={c}
            level={3}
            title={<GroupName column={c} />}
            {...countOf(groups[c])}
            data-group={c}
            data-count={groups[c].length}
          >
            <Cards
              column={c}
              items={groups[c]}
              incomplete={incomplete}
              byProject
              workspace={model.workspace}
              now={now}
            />
          </Section>
        ))}
      </div>
    </section>
  )
  const onPlatform = groupsOf({ cards: [], progress: { entries } })
  const platform =
    entries.length > 0
      ? row('platform', '平台上的事', onPlatform, { 'data-progress-row': '' })
      : null
  // 平台上有事在等你时排最前，否则排在项目后面，不把项目里等你的压下去。
  const first = onPlatform.waiting_you.length > 0
  return (
    <>
      <div className="flex justify-end px-4 pt-4 md:px-6">
        <Reminders count={model.reminders} />
      </div>
      {first ? platform : null}
      {refs.map((ws) =>
        row(
          ws,
          model.projects.of(ws),
          groupsOf({
            cards: cards.filter((c) => c.workspace === ws),
            suggestions: suggestions.filter((s) => s.workspace === ws),
            runs: runs.filter((r) => r.workspace === ws),
            chats: chats.filter((x) => x.workspace === ws),
          }),
          { 'data-project': ws },
        ),
      )}
      {first ? null : platform}
    </>
  )
}

/** 按项目筛选：点开是一列链接，不用脚本。 */
const ProjectFilter: FC<{ model: BoardModel }> = ({ model }) => {
  const { workspace, projects } = model
  const choice = (ref: string | null, label: string) => (
    <a
      key={ref ?? ''}
      href={boardHref({ workspace: ref })}
      aria-current={ref === workspace ? 'true' : undefined}
      className={cn(
        'flex min-h-control-sm items-center rounded-tag px-2 text-body wrap-anywhere text-foreground no-underline focus-ring -outline-offset-2 hover:bg-muted touch:min-h-touch',
        ref === workspace && 'bg-accent font-medium',
      )}
    >
      {label}
    </a>
  )
  return (
    <details className="relative min-w-0" data-filter="project">
      <summary className="no-marker flex h-control cursor-pointer items-center gap-1.5 rounded-control border border-border-strong bg-card px-3 text-body focus-ring hover:bg-muted touch:h-touch">
        <span className="sr-only">按项目筛选：</span>
        <span className="truncate">{workspace === null ? '全部项目' : projects.of(workspace)}</span>
        <SelectIcon className="text-icon" />
      </summary>
      <nav
        aria-label="按项目筛选"
        className="absolute right-0 z-10 mt-1 flex max-h-dvh w-max max-w-dialog min-w-full flex-col overflow-y-auto rounded-control bg-card p-1 shadow-popup sm:right-auto sm:left-0"
      >
        {choice(null, '全部项目')}
        {projects.refs.map((ref) => choice(ref, projects.of(ref)))}
      </nav>
    </details>
  )
}

export const BoardPage: FC<{ model: BoardModel }> = ({ model }) => {
  const { layout, workspace } = model
  const entries = model.progress?.entries ?? []
  const incomplete = progressIncomplete(model.progress)
  const groups = groupsOf(model)
  const waiting = groups.waiting_you.length
  const empty = BOARD_COLUMNS.every((c) => groups[c].length === 0) && !model.pane.asked
  const notices = model.progress ? <ProgressNotices progress={model.progress} /> : null
  return (
    <SitePage
      current="board"
      title="看板"
      tabTitle={waiting > 0 ? `(${waiting}) 看板` : '看板'}
      views={
        <div className="flex items-center justify-between gap-2">
          <Segmented
            label="排列"
            items={BOARD_LAYOUTS.map((l) => ({
              href: boardHref({ layout: l, workspace }),
              label: LAYOUT_LABEL[l],
              current: l === layout,
            }))}
            className="shrink-0"
          />
          <ProjectFilter model={model} />
        </div>
      }
      actions={
        <>
          {/* 手机底部栏没有日报，从这里进。 */}
          <ButtonLink
            href={sectionCrumb('reports').href}
            variant="ghost"
            iconLabel="日报"
            className="md:hidden"
          >
            <ReportIcon className="text-icon" />
          </ButtonLink>
          <ButtonLink
            href={
              workspace
                ? `/ui/tasks/new?workspace=${encodeURIComponent(workspace)}`
                : '/ui/tasks/new'
            }
            variant="primary"
          >
            新建任务
          </ButtonLink>
        </>
      }
    >
      <div className="flex flex-1 flex-col" data-layout={layout}>
        {empty || layout !== 'list' ? notices : null}
        {empty ? (
          <>
            <div className="flex justify-end px-4 pt-4 md:px-6">
              <Reminders count={model.reminders} />
            </div>
            <EmptyState
              kind={workspace === null ? 'empty' : 'no-results'}
              title={`${incomplete ? '已读到的内容里，' : ''}${workspace === null ? '还没有任务' : '这个项目下还没有任务'}`}
              action={
                workspace === null ? undefined : (
                  <ButtonLink href={boardHref({})}>看全部项目</ButtonLink>
                )
              }
              data-board-empty=""
            >
              {workspace === null ? '新建的任务、bot 提的建议都会出现在这里。' : null}
            </EmptyState>
          </>
        ) : layout === 'columns' ? (
          <ColumnsLayout model={model} groups={groups} incomplete={incomplete} />
        ) : layout === 'list' ? (
          <ListLayout model={model} groups={groups} incomplete={incomplete} />
        ) : (
          <ProjectsLayout model={model} entries={entries} incomplete={incomplete} />
        )}
      </div>
    </SitePage>
  )
}
