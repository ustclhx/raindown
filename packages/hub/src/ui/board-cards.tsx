import {
  autoProgressText,
  type BoardColumn,
  PLATFORM_SIGN_OFF_TEXT,
  type PlatformSignOffStatus,
  type ProgressEntry,
  platformSignOffProblem,
  showsLastRead,
  type TaskStage,
  type TaskView,
} from '@raindown/core'
import {
  Badge,
  ButtonLink,
  cn,
  MetaLine,
  type Status,
  StatusBadge,
  TaskCard,
  TaskRow,
  TextLink,
} from '@raindown/ui'
import type { FC, ReactNode } from 'react'
import { BLOCKED_LABEL } from '../inbox/words.ts'
import { headline, runHref, type TaskRun } from './flow-words.ts'
import type { BoardLayout } from './forms.ts'
import { chatHref, Time } from './page.tsx'
import {
  type BoardProgress,
  interleave,
  type LinkedProgress,
  PROGRESS_COLUMN,
  progressTime,
} from './progress-board.ts'
import { goText, STATE_TEXT, whereText, who as whoOnPlatform } from './progress-views.tsx'
import { suggestionHref } from './suggestion-views.tsx'
import { external, LastRead, relayedText, taskHref } from './task-shared.tsx'
import { CHAT_ASK, SUGGESTION_ASK, type WaitingAsk, waitingAsk } from './waiting-ask.ts'

/**
 * 看板上的一条：任务、待批的建议、在等你的工作流、没人来取的对话、平台上的事，都先换成同一组内容（`summaryOf`），
 * 再摆成一行（`WaitingRow`、`ListRow`）或一张卡片（`BoardCardView`）。项目页也用。
 */

export interface BoardCard extends LinkedProgress {
  id: string
  goal: string
  /** 从对话里起、带外部内容的：`goal` 是固定说法，原来的标题在这里，折起来。 */
  folded?: string
  workspace: string
  /** 项目名称。 */
  project: string
  status: TaskView['status']
  stage: TaskStage | null
  /** 阶段的补充说明（没人来领、等它来取、没来取时有）；没有为 null。 */
  note: string | null
  column: BoardColumn
  /** 谁在做：人和 bot 写名称。没人时写"没指定"。 */
  who: string
  /** 卡住的原因；没卡住为 null。 */
  blocked_reason: NonNullable<TaskView['blocked']>['reason'] | null
  /** 卡住时问的、说的第一行；没有的、含外部内容的为 null。 */
  blocked_text: string | null
  /** 带外部内容（add-observations-and-triage D12）。 */
  external: boolean
  readonly: boolean
  /** 最近一次自动检查没通过（D22）。 */
  evidence_failed: boolean
  /** 检查都通过后自动完成的，没有经过你确认。 */
  auto_accepted: boolean
  /** 等你签收时 bot 的平台那边到哪一步了（add-platform-signoff D5）；没启用为 null。 */
  sign_off: PlatformSignOffStatus | null
  /** 当前这一版是你在 bot 的平台上签收或退回的；在 Raindown 里做的为 null。 */
  platform_decision: { kind: 'accepted' | 'returned'; platform: string; at: string } | null
  /** 属于哪个工作流的哪一步（add-flows D12）；普通任务为 null。 */
  run: TaskRun | null
  /** 总入口口头转来的：它叫什么（add-conversation D9）。 */
  relayed_by?: string
  updated_at: string
}

/** 待批的建议（D18）。 */
export interface SuggestionCard {
  id: string
  workspace: string
  /** 项目名称。 */
  project: string
  /** 目标（一行）；带外部内容的为 null，只写固定说明。 */
  goal: string | null
  /** 为什么这么建议；带外部内容的为 null。 */
  why: string | null
  /** 提议的角色的名称。 */
  by: string
  created_at: string
}

/** 在等你的一次工作流运行，里面等你的几件都在这一条里（add-flows D12）。 */
export interface RunCard {
  id: string
  /** 开跑时写的话。 */
  goal: string
  /** 工作流的名字。 */
  name: string
  workspace: string
  /** 项目名称。 */
  project: string
  ask: WaitingAsk
  /** 为什么停、谁在问什么，一件一行，一样的话也各写各的；带外部内容的停因不写。 */
  lines: { key: string; text: string }[]
  external: boolean
  /** 里面的任务在平台上的事。 */
  progress?: ProgressEntry[]
  updated_at: string
}

/** 对话里没人来取的一轮（add-conversation D14）。不写说了什么。 */
export interface ChatWaitingCard {
  /** 轮次编号：同一个 bot、同一句话的两轮也是两条。 */
  id: string
  chat_id: string
  title: string
  workspace: string
  /** 项目名称。 */
  project: string
  /** 在等谁。 */
  who: string
  since: string
}

export type BoardItem =
  | { run: RunCard }
  | { chat: ChatWaitingCard }
  | { card: BoardCard }
  | { suggestion: SuggestionCard }
  | { entry: ProgressEntry }

export const itemId = (item: BoardItem): string =>
  'card' in item
    ? item.card.id
    : 'run' in item
      ? item.run.id
      : 'chat' in item
        ? item.chat.id
        : 'entry' in item
          ? item.entry.id
          : item.suggestion.id

/** 这一组里的全部，按显示的次序：建议在前，再是工作流和对话，任务与平台上的事按时间排在一起。 */
export const itemsIn = (
  column: BoardColumn,
  from: {
    cards: readonly BoardCard[]
    suggestions?: readonly SuggestionCard[]
    runs?: readonly RunCard[]
    chats?: readonly ChatWaitingCard[]
    progress?: Pick<BoardProgress, 'entries'> | null
  },
): BoardItem[] => [
  ...(column === 'waiting_you'
    ? [
        ...(from.suggestions ?? []).map((suggestion) => ({ suggestion })),
        ...(from.runs ?? []).map((run) => ({ run })),
        ...(from.chats ?? []).map((chat) => ({ chat })),
      ]
    : []),
  ...interleave(
    from.cards.filter((c) => c.column === column),
    (from.progress?.entries ?? []).filter((e) => PROGRESS_COLUMN[e.state] === column),
  ),
]

/** 看板的地址；排列、项目、选中哪一条、手机上看哪一组都写在里面。 */
export const boardHref = (params: {
  layout?: BoardLayout
  workspace?: string | null
  item?: string
  group?: BoardColumn
}) => {
  const q = new URLSearchParams()
  if (params.layout) q.set('layout', params.layout)
  if (params.workspace) q.set('workspace', params.workspace)
  if (params.group) q.set('group', params.group)
  if (params.item) q.set('item', params.item)
  const s = q.toString()
  return s ? `/ui/board?${s}` : '/ui/board'
}

export const COLUMN_STATUS: Record<BoardColumn, Status> = {
  waiting_you: 'waiting',
  doing: 'doing',
  todo: 'todo',
  done: 'done',
}

const line = cn('w-full min-w-0 wrap-anywhere line-clamp-3')

/** 平台那边到哪一步了。 */
export const SignOffLine: FC<{ status: PlatformSignOffStatus }> = ({ status: s }) => {
  const problem = platformSignOffProblem(s)
  return (
    <div className="w-full text-muted-foreground" data-platform-sign-off={s.state}>
      <p>{PLATFORM_SIGN_OFF_TEXT[s.state].short(s.platform)}</p>
      {showsLastRead(s) ? (
        <p>
          <LastRead status={s} />
        </p>
      ) : null}
      {problem === null ? null : <p data-platform-problem>{problem}</p>}
    </div>
  )
}

/** 哪个 bot、在哪个平台、到哪一步；下面没有问题可看时带上标题，免得几件事分不清。 */
const linkedText = (e: ProgressEntry): string => {
  const asked = e.question !== null && e.question !== '' && e.closed_at === null
  if (e.state === 'needs_owner') {
    return `${whoOnPlatform(e)} 在 ${e.platform} 等你${asked ? '回答：' : `处理：${e.title}`}`
  }
  return `${whoOnPlatform(e)} 在 ${whereText(e)}：${STATE_TEXT[e.state]}${asked ? '' : `，${e.title}`}`
}

/** 收进任务里的平台事项。 */
export const LinkedProgressLines: FC<{ entries: readonly ProgressEntry[] }> = ({ entries }) => (
  <>
    {entries.map((e) => (
      <div
        key={e.id}
        className="flex w-full min-w-0 flex-col gap-0.5 text-muted-foreground"
        data-linked-progress={e.id}
        data-state={e.state}
      >
        <p className={line}>{linkedText(e)}</p>
        {e.waiting_for && e.closed_at === null ? (
          <p className={line}>在等：{e.waiting_for}</p>
        ) : null}
        {e.question && e.closed_at === null ? <p className={line}>{e.question}</p> : null}
        {e.note ? <p className={line}>{e.note}</p> : null}
        {e.state === 'needs_owner' ? (
          <p className="wrap-anywhere text-foreground" data-progress-go>
            {goText(e)}
          </p>
        ) : null}
      </div>
    ))}
  </>
)

/** 和所在分组说的不是一回事的状态：没做成、取消了；一样的为 null。 */
export const ownStatus = (card: BoardCard): Status | null =>
  card.status === 'failed' || card.status === 'cancelled' ? card.status : null

/** 状态和类别的角标：只写和平常不一样的。 */
export const CardBadges: FC<{ card: BoardCard }> = ({ card }) => {
  const own = ownStatus(card)
  return (
    <>
      {own ? <StatusBadge status={own} /> : null}
      {card.readonly ? (
        <span data-badge="readonly">
          <Badge>只读</Badge>
        </span>
      ) : null}
      {card.external ? <ExternalBadge /> : null}
    </>
  )
}
export const ExternalBadge = () => (
  <span data-external="true" data-badge="external">
    <Badge>含外部内容</Badge>
  </span>
)

/** 属于哪次运行：点了去那次运行的页面。 */
export const CardRun: FC<{ run: TaskRun }> = ({ run }) => (
  <p className={cn(line, 'text-muted-foreground')} data-task-run>
    <TextLink href={run.href}>
      {run.about ? `${run.about.name} · ${run.about.step}` : '工作流里的一步'}
    </TextLink>
  </p>
)

/** 你在平台上做的决定。 */
export const PlatformDecision: FC<{
  decision: NonNullable<BoardCard['platform_decision']>
  now: number
}> = ({ decision, now }) => (
  <p className="w-full text-muted-foreground" data-platform-decision={decision.kind}>
    你 <Time iso={decision.at} now={now} /> 在 {decision.platform} 上
    {decision.kind === 'accepted' ? '签收了' : '退回了'}
  </p>
)

/** 出了什么问题：卡住的原因、自动检查没通过。右边"在问你""没人来领"已经说了的不重复。 */
const problemOf = (card: BoardCard): ReactNode => {
  const reason = card.blocked_reason
  const said = reason === null || ['question', 'claim_expired'].includes(reason)
  const label = reason === 'other' || reason === null ? '卡住了' : BLOCKED_LABEL[reason]
  const stuck = said ? null : card.blocked_text ? `${label}：${card.blocked_text}` : label
  if (stuck === null && !card.evidence_failed) return undefined
  return (
    <>
      {stuck === null ? null : <span className="line-clamp-3">{stuck}</span>}
      {card.evidence_failed ? <span data-badge="evidence-failed">自动检查没通过</span> : null}
    </>
  )
}

interface Summary {
  /** 点了去哪。 */
  href: string
  title: string
  status: Status
  who: string
  project: string | null
  time: ReactNode
  more: ReactNode[]
  problem?: ReactNode
  /** 下面的补充；没有为空。 */
  extra: ReactNode[]
  /** 要你做什么；不等你的为 null。 */
  ask: WaitingAsk | null
  data: Record<`data-${string}`, string>
}

/** 看板上带不带进展说明：在等本人的带；已经结束的、写明了在等什么的不带。 */
const showsNote = (e: ProgressEntry): boolean =>
  e.state === 'needs_owner' || (e.closed_at === null && !e.waiting_for)

/**
 * 一条在看板上写什么。平台上的事没有自己的页面，点了在清单里看全文；要带着现在的项目筛选 `workspace`，
 * 不然它关联的任务会重新出现、把它收走，就打不开了。
 */
export function summaryOf(item: BoardItem, now: number, workspace: string | null): Summary {
  if ('suggestion' in item) {
    const s = item.suggestion
    return {
      href: suggestionHref(s.id),
      title: s.goal ?? '含外部内容的建议，点开看全文',
      status: 'waiting',
      who: s.by,
      project: s.project,
      time: <Time iso={s.created_at} now={now} />,
      more: [],
      extra: s.goal === null ? [<ExternalBadge key="external" />] : [],
      ask: SUGGESTION_ASK,
      data: {
        'data-suggestion-id': s.id,
        'data-column': 'waiting_you',
        'data-workspace': s.workspace,
      },
    }
  }
  if ('run' in item) {
    const r = item.run
    return {
      href: runHref(r.id),
      title: headline(r.goal),
      status: 'waiting',
      who: r.name,
      project: r.project,
      time: <Time iso={r.updated_at} now={now} />,
      more: [],
      extra: [
        r.external ? <ExternalBadge key="external" /> : null,
        ...r.lines.map(({ key, text }) => (
          <p key={key} className={line}>
            {text}
          </p>
        )),
        r.progress ? <LinkedProgressLines key="progress" entries={r.progress} /> : null,
      ].filter((x) => x !== null),
      ask: r.ask,
      data: { 'data-run-id': r.id, 'data-column': 'waiting_you', 'data-workspace': r.workspace },
    }
  }
  if ('chat' in item) {
    const x = item.chat
    return {
      href: chatHref(x.chat_id),
      title: x.title,
      status: 'waiting',
      who: x.who,
      project: x.project,
      time: <Time iso={x.since} now={now} />,
      more: [],
      extra: [],
      ask: CHAT_ASK,
      data: { 'data-turn-id': x.id, 'data-column': 'waiting_you', 'data-workspace': x.workspace },
    }
  }
  if ('entry' in item) {
    const e = item.entry
    const waiting = e.state === 'needs_owner'
    return {
      href: boardHref({ layout: 'list', workspace, item: e.id }),
      title: e.title,
      status:
        e.state === 'cancelled'
          ? 'cancelled'
          : e.state === 'todo'
            ? 'not_started'
            : COLUMN_STATUS[PROGRESS_COLUMN[e.state]],
      who: whoOnPlatform(e),
      // 平台上的事不归哪个项目，这里写它在哪个平台、哪里；等你的在下面写明去哪处理。
      project: waiting ? null : whereText(e),
      time: <Time iso={progressTime(e)} now={now} />,
      more: [],
      extra: [
        e.state === 'cancelled' || e.state === 'todo' ? (
          <StatusBadge key="state" status={e.state === 'todo' ? 'not_started' : 'cancelled'} />
        ) : null,
        e.waiting_for && e.closed_at === null ? (
          <p key="for" className={cn(line, 'text-muted-foreground')}>
            在等：{e.waiting_for}
          </p>
        ) : null,
        e.question && e.closed_at === null ? (
          <p key="question" className={line}>
            {e.question}
          </p>
        ) : null,
        e.note && showsNote(e) ? (
          <p key="note" className={cn(line, 'text-muted-foreground')}>
            {e.note}
          </p>
        ) : null,
        waiting ? (
          <p key="go" className="w-full wrap-anywhere text-muted-foreground" data-progress-go>
            {goText(e)}
          </p>
        ) : null,
      ].filter((x) => x !== null),
      ask: waiting ? { reason: '平台上在问你', go: '去看' } : null,
      data: { 'data-progress-id': e.id, 'data-column': PROGRESS_COLUMN[e.state] },
    }
  }
  const c = item.card
  const waiting = c.column === 'waiting_you'
  const marked = ownStatus(c) !== null || c.readonly || c.external
  const note = autoProgressText(c)
  return {
    href: `${taskHref(c.id)}${waiting && !c.asked_on_platform ? '#actions' : ''}`,
    title: c.goal,
    status: ownStatus(c) ?? COLUMN_STATUS[c.column],
    who: c.who,
    project: c.project,
    time: <Time iso={c.updated_at} now={now} />,
    more: [note, c.column === 'doing' ? c.note : null].filter((x) => x !== null),
    problem: problemOf(c),
    extra: [
      c.folded === undefined ? null : (
        <div key="title" className="w-full">
          {external(true, <p>{c.folded}</p>)}
        </div>
      ),
      c.relayed_by === undefined ? null : (
        <p key="relayed" data-relayed className="w-full text-muted-foreground">
          {relayedText(c.relayed_by)}
        </p>
      ),
      marked ? <CardBadges key="badges" card={c} /> : null,
      c.run ? <CardRun key="run" run={c.run} /> : null,
      c.platform_decision ? (
        <PlatformDecision key="decision" decision={c.platform_decision} now={now} />
      ) : null,
      c.progress ? <LinkedProgressLines key="progress" entries={c.progress} /> : null,
      c.sign_off ? <SignOffLine key="sign-off" status={c.sign_off} /> : null,
    ].filter((x) => x !== null),
    ask: waiting ? waitingAsk(c) : null,
    data: { 'data-task-id': c.id, 'data-column': c.column, 'data-workspace': c.workspace },
  }
}

const childrenOf = (extra: ReactNode[]) => (extra.length > 0 ? extra : undefined)

/** 等你的一条，放在 `<TaskRows kind="waiting">` 里：右边写要你做什么，和去处理的按钮。 */
export const WaitingRow: FC<{ item: BoardItem; now: number; workspace: string | null }> = ({
  item,
  now,
  workspace,
}) => {
  const s = summaryOf(item, now, workspace)
  const ask = s.ask
  if (!ask) return null
  return (
    <TaskRow
      href={s.href}
      title={s.title}
      problem={s.problem}
      meta={<MetaLine who={s.who} project={s.project} time={s.time} more={s.more} />}
      look={{ kind: 'waiting', reason: ask.reason, go: ask.go }}
      {...s.data}
    >
      {childrenOf(s.extra)}
    </TaskRow>
  )
}

/** 一张卡片。按项目排时不写项目；等你的带去处理的按钮。 */
export const BoardCardView: FC<{
  item: BoardItem
  now: number
  workspace: string | null
  showProject?: boolean
}> = ({ item, now, workspace, showProject = true }) => {
  const s = summaryOf(item, now, workspace)
  const extra = s.ask
    ? [
        ...s.extra,
        <div key="ask" className="flex w-full flex-wrap items-center justify-between gap-2 pt-1">
          <span className="text-waiting-text">{s.ask.reason}</span>
          <ButtonLink href={s.href} size="sm">
            {s.ask.go}
          </ButtonLink>
        </div>,
      ]
    : s.extra
  return (
    <TaskCard
      href={s.href}
      title={s.title}
      problem={s.problem}
      meta={
        <MetaLine
          who={s.who}
          project={showProject || 'entry' in item ? s.project : null}
          time={s.time}
          more={s.more}
        />
      }
      {...s.data}
    >
      {childrenOf(extra)}
    </TaskCard>
  )
}

/** 清单里的一条：点了在右边打开。`anchor` 是靠后的那些，选中后列表要滚回它的位置。 */
export const ListRow: FC<{
  item: BoardItem
  now: number
  workspace: string | null
  selected: boolean
  anchor: boolean
}> = ({ item, now, workspace, selected, anchor }) => {
  const s = summaryOf(item, now, workspace)
  const id = itemId(item)
  const at = `item-${id}`
  return (
    <TaskRow
      href={`${boardHref({ layout: 'list', workspace, item: id })}${anchor ? `#${at}` : ''}`}
      title={
        anchor ? (
          <span id={at} className="scroll-mt-12">
            {s.title}
          </span>
        ) : (
          s.title
        )
      }
      problem={s.problem}
      meta={
        <MetaLine
          who={s.who}
          project={s.project}
          time={s.time}
          more={
            s.ask
              ? [
                  <span key="ask" className="text-waiting-text">
                    {s.ask.reason}
                  </span>,
                ]
              : s.more
          }
        />
      }
      look={{ kind: 'list', status: s.status, selected }}
      {...s.data}
    >
      {childrenOf(s.extra)}
    </TaskRow>
  )
}
