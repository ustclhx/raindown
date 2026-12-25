import { dateWords, type ProgressEntry, type ProgressState, VERDICT_LABEL } from '@raindown/core'
import {
  Badge,
  ItemRow,
  ItemRows,
  MetaLine,
  Section,
  type Status,
  StatusBadge,
  TextLink,
} from '@raindown/ui'
import type { FC } from 'react'
import { outcomePagePath } from '../reports/outcomes.ts'
import type { TaskOutcomeLine, TaskSuggestionLine } from './outcome-views.tsx'
import { AbsoluteTime, Time } from './page.tsx'
import { progressTime } from './progress-board.ts'
import { goText, isWebLink, problemText, type TaskProgress } from './progress-views.tsx'
import { mutedNote } from './task-parts.tsx'
import { webWording } from './wording.tsx'

/** 任务页上和别处有关的三块（redesign-web-ui D6）：平台上的进展、提出的建议、相关决策的成效。没有的不显示。 */

const PROGRESS_STATUS: Record<ProgressState, Status> = {
  todo: 'not_started',
  doing: 'doing',
  needs_owner: 'waiting',
  done: 'done',
  cancelled: 'cancelled',
}

const ProgressRow: FC<{ entry: ProgressEntry; now: number }> = ({ entry: e, now }) => {
  const open = e.closed_at === null
  const spot = [e.place, e.number].filter((x) => x !== null && x !== '').join(' · ')
  return (
    <ItemRow
      title={e.title}
      status={<StatusBadge status={PROGRESS_STATUS[e.state]} />}
      meta={
        <MetaLine
          who={e.bots.map((b) => b.name).join('、')}
          time={<Time iso={progressTime(e)} now={now} />}
          more={[e.platform, spot]}
        />
      }
      data-progress-id={e.id}
      data-state={e.state}
    >
      {e.question && open ? <p className="whitespace-pre-wrap">{e.question}</p> : null}
      {e.waiting_for && open ? <p>在等：{e.waiting_for}</p> : null}
      {e.note ? <p className="whitespace-pre-wrap text-muted-foreground">{e.note}</p> : null}
      {e.state === 'needs_owner' ? (
        <p className="text-waiting-text" data-progress-go>
          {goText(e)}
        </p>
      ) : null}
      {e.links.map((link) => (
        <p key={link}>
          {/* 只有 http、https 才做成链接，其余当普通文字。 */}
          {isWebLink(link) ? (
            <TextLink href={link} external>
              {link}
            </TextLink>
          ) : (
            link
          )}
        </p>
      ))}
    </ItemRow>
  )
}

/** 平台上的进展：这张任务关联的平台事项；没读成的写明是什么时候的情况。 */
export const TaskProgressSection: FC<{ progress: TaskProgress; now: number }> = ({
  progress,
  now,
}) => (
  <Section title="平台上的进展" data-section="platform-progress">
    {progress.unread.map((s) => (
      <p key={s.id} className={mutedNote} data-progress-unread={s.id}>
        没读到 {s.name} 的最新进度
        {s.last_success_at === null ? null : (
          <>
            ，下面是 <AbsoluteTime iso={s.last_success_at} /> 的情况
          </>
        )}
        。{problemText(s, progress.registrations_unreadable)}
      </p>
    ))}
    <ItemRows>
      {progress.entries.map((e) => (
        <ProgressRow key={e.id} entry={e} now={now} />
      ))}
    </ItemRows>
  </Section>
)

const SUGGESTION_STATUS: Record<TaskSuggestionLine['state'], Status> = {
  pending: 'waiting',
  approved: 'approved',
  rejected: 'rejected',
  superseded: 'superseded',
}

/** 这张任务提出的建议（按建议的 `from_task`）。 */
export const TaskSuggestions: FC<{ list: TaskSuggestionLine[]; now: number }> = ({ list, now }) =>
  list.length === 0 ? null : (
    <Section title="它提出的建议" data-section="task-suggestions">
      <ItemRows>
        {list.map((s) => (
          <ItemRow
            key={s.id}
            href={`/ui/suggestions/${encodeURIComponent(s.id)}`}
            title={s.goal ?? '含外部内容的建议，点开看全文'}
            status={
              <StatusBadge
                status={SUGGESTION_STATUS[s.state]}
                detail={s.state === 'pending' ? '批准' : undefined}
              />
            }
            meta={<MetaLine time={<Time iso={s.at} now={now} />} />}
            data-suggestion={s.id}
          />
        ))}
      </ItemRows>
    </Section>
  )

/** 结论那句话前面已有角标，去掉句首重复的"达标："。 */
const afterBadge = ({ view: o }: TaskOutcomeLine): string => {
  const s = webWording(o.summary)
  const head = o.verdict === undefined ? '' : `${VERDICT_LABEL[o.verdict]}：`
  return head && s.startsWith(head) ? s.slice(head.length) : s
}

/** 相关决策的成效：出处里写了这张任务的决策。 */
export const TaskOutcomes: FC<{ list: TaskOutcomeLine[] }> = ({ list }) =>
  list.length === 0 ? null : (
    <Section title="相关决策的成效" data-section="task-outcomes">
      <ItemRows>
        {list.map((line) => {
          const { view: o, progress } = line
          return (
            <ItemRow
              key={o.id}
              href={outcomePagePath(o.id)}
              title={o.title}
              status={
                <>
                  <StatusBadge status={o.verdict ?? 'observing'} />
                  {o.late ? <Badge>补判</Badge> : null}
                </>
              }
              data-outcome={o.id}
            >
              <p className={mutedNote}>
                {progress ? (
                  <>
                    {progress.head} · {dateWords(o.judge_on)}判定
                    {progress.warn ? (
                      <>
                        ；
                        <span className="text-waiting-text" data-warn>
                          {progress.warn}
                        </span>
                      </>
                    ) : null}
                  </>
                ) : (
                  afterBadge(line)
                )}
              </p>
            </ItemRow>
          )
        })}
      </ItemRows>
    </Section>
  )
