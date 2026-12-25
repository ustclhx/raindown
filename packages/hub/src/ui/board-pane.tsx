import type { ProgressEntry } from '@raindown/core'
import {
  Alert,
  Badge,
  ButtonLink,
  EmptyState,
  LinkIcon,
  MetaLine,
  PageBody,
  PageHeader,
  Section,
  StatusBadge,
  TextLink,
} from '@raindown/ui'
import type { FC, ReactNode } from 'react'
import {
  type BoardCard,
  type BoardItem,
  CardBadges,
  ExternalBadge,
  LinkedProgressLines,
  ownStatus,
  PlatformDecision,
  type SuggestionCard,
  summaryOf,
} from './board-cards.tsx'
import { Time } from './page.tsx'
import { goText, isWebLink } from './progress-views.tsx'
import { currentSubmission, TaskReview, taskSignOff } from './task-review-view.tsx'
import { ErrorBanner, external, taskHref } from './task-shared.tsx'
import type { TaskPageModel } from './task-views.tsx'

/** 清单右边那一栏（redesign-web-ui D5）：选中的一条的全文，和这里就能做的操作。 */

/** 任务页的内容里这一栏要用的；由任务页的取数给出。 */
export type TaskDetail = Omit<TaskPageModel, 'project' | 'context' | 'source_names' | 'progress'>

export type PaneItem =
  | Exclude<BoardItem, { card: BoardCard }>
  | { card: BoardCard; detail: TaskDetail }

/** 正文里的一段说明；`null` 的不出。 */
const Text: FC<{ children: ReactNode }> = ({ children }) => (
  <p className="text-body wrap-anywhere whitespace-pre-wrap">{children}</p>
)

/** 等你处理、但不是在这里签收的：说清是什么事，按钮带到能处理的地方。 */
const Ask: FC<{ reason: string; go: string; href: string; children?: ReactNode }> = ({
  reason,
  go,
  href,
  children,
}) => (
  <Alert
    variant="waiting"
    title={reason}
    action={
      <ButtonLink href={href} variant="primary">
        {go}
      </ButtonLink>
    }
  >
    {children}
  </Alert>
)

/** 卡住时说了什么、问了什么。 */
const BlockedText: FC<{ detail: TaskDetail }> = ({ detail }) => {
  const b = detail.blocked
  if (!b) return null
  return external(
    detail.external,
    <div className="flex flex-col gap-1 whitespace-pre-wrap">
      <p>{b.question?.text ?? b.message}</p>
      {b.missing ? <p>缺少：{b.missing}</p> : null}
      {b.tried ? <p>试过：{b.tried}</p> : null}
    </div>,
  )
}

/** 还没交过结果时写的一句。 */
const nothingYet = (card: BoardCard): string =>
  card.status === 'failed' || card.status === 'cancelled'
    ? '没有交过结果。'
    : card.column === 'todo'
      ? '还没有人开始做。'
      : '还没有交结果。'

const TaskPane: FC<{
  card: BoardCard
  detail: TaskDetail
  workspace: string | null
  now: number
}> = ({ card, detail, workspace, now }) => {
  const item = { card }
  const s = summaryOf(item, now)
  const sub = currentSubmission(detail)
  const back = { _back: 'list', ...(workspace === null ? {} : { _workspace: workspace }) }
  const bar = taskSignOff(detail, back)
  const nth = sub ? detail.submissions.indexOf(sub) + 1 : 0
  return (
    <PageBody footer={bar}>
      <PageHeader
        level={2}
        title={card.goal}
        status={
          <>
            {card.column === 'waiting_you' || ownStatus(card) !== null ? null : (
              <StatusBadge status={s.status} />
            )}
            <CardBadges card={card} />
          </>
        }
        meta={
          <MetaLine
            who={s.who}
            project={s.project}
            time={
              sub ? (
                <>
                  第 {nth} 版，
                  <Time iso={sub.submitted_at} now={now} /> 交
                </>
              ) : (
                s.time
              )
            }
            more={s.more}
          />
        }
        actions={
          <ButtonLink href={taskHref(card.id)} size="sm">
            打开任务
          </ButtonLink>
        }
      />
      <ErrorBanner error={detail.error} />
      {s.ask && bar === null ? (
        <Ask {...s.ask} href={s.href}>
          <BlockedText detail={detail} />
        </Ask>
      ) : null}
      {card.platform_decision ? (
        <PlatformDecision decision={card.platform_decision} now={now} />
      ) : null}
      {card.progress ? (
        <div className="flex flex-col gap-3 text-body">
          <LinkedProgressLines entries={card.progress} />
        </div>
      ) : null}
      {bar !== null && detail.knowledge?.state === 'unavailable' ? (
        <p className="text-body text-muted-foreground" data-knowledge-note="unavailable">
          建任务时读不到知识库，这张任务没带规范。
        </p>
      ) : null}
      {sub ? (
        <TaskReview model={detail} sub={sub} level={3} fields={back} />
      ) : s.ask ? null : (
        <p className="text-body text-muted-foreground">{nothingYet(card)}</p>
      )}
    </PageBody>
  )
}

const SuggestionPane: FC<{ suggestion: SuggestionCard; now: number }> = ({ suggestion, now }) => {
  const s = summaryOf({ suggestion }, now)
  return (
    <PageBody>
      <PageHeader
        level={2}
        title={s.title}
        status={
          <>
            <Badge>建议</Badge>
            {suggestion.goal === null ? <ExternalBadge /> : null}
          </>
        }
        meta={<MetaLine who={s.who} project={s.project} time={s.time} />}
      />
      <Ask reason="这条建议等你决定" go="去看" href={s.href}>
        批准后才会照它做。
      </Ask>
      {suggestion.why ? (
        <Section title="为什么" level={3}>
          <Text>{suggestion.why}</Text>
        </Section>
      ) : null}
    </PageBody>
  )
}

const ProgressPane: FC<{ entry: ProgressEntry; now: number }> = ({ entry: e, now }) => {
  const s = summaryOf({ entry: e }, now)
  const open = e.closed_at === null
  return (
    <PageBody>
      <PageHeader
        level={2}
        title={e.title}
        status={s.ask ? null : <StatusBadge status={s.status} />}
        meta={<MetaLine who={s.who} project={s.project} time={s.time} />}
      />
      {s.ask ? (
        <Alert variant="waiting" title={goText(e)}>
          {e.question && open ? <p className="whitespace-pre-wrap">{e.question}</p> : null}
          <p>在平台上处理完，这里会自动更新。</p>
        </Alert>
      ) : e.question && open ? (
        <Text>{e.question}</Text>
      ) : null}
      {e.waiting_for && open ? <Text>在等：{e.waiting_for}</Text> : null}
      {e.note ? <Text>{e.note}</Text> : null}
      {e.links.length > 0 ? (
        <ul className="flex flex-col gap-2 text-body wrap-anywhere">
          {e.links.map((link) => (
            <li
              key={link}
              className="flex items-start gap-1.5 touch:min-h-touch touch:items-center"
            >
              <LinkIcon className="mt-0.5 text-icon touch:mt-0" />
              <span className="min-w-0">
                {isWebLink(link) ? (
                  <TextLink href={link} external>
                    {link}
                  </TextLink>
                ) : (
                  link
                )}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </PageBody>
  )
}

export const BoardPane: FC<{
  item: PaneItem | null
  /** 地址里点名要看的那一条已经不在了。 */
  gone: boolean
  waiting: number
  /** 平台上的事没读全：不能说成没有了。 */
  incomplete: boolean
  workspace: string | null
  now: number
}> = ({ item, gone, waiting, incomplete, workspace, now }) => {
  if (item === null)
    return gone ? (
      <EmptyState
        kind="empty"
        title={incomplete ? '已读到的内容里没有这一条' : '这一条已经不在看板上了'}
        data-pane="gone"
      >
        {incomplete ? '可能还没读到，也可能' : '可能'}已经处理完了，或者不在现在筛选的项目里。
      </EmptyState>
    ) : (
      <EmptyState
        kind="empty"
        title={
          waiting > 0
            ? '还没有选中哪一条'
            : incomplete
              ? '已读到的内容里没有等你的'
              : '没有等你的了'
        }
        data-pane="none"
      >
        {waiting === 0 ? '点左边别的任务' : '点左边的一条'}，在这里看它的内容。
      </EmptyState>
    )
  if ('card' in item) return <TaskPane {...item} workspace={workspace} now={now} />
  return 'entry' in item ? (
    <ProgressPane entry={item.entry} now={now} />
  ) : (
    <SuggestionPane suggestion={item.suggestion} now={now} />
  )
}
