import {
  type DailyReport,
  type ProgressEntry,
  type ProgressSourceStatus,
  type ProgressState,
  progressFailureText,
  REPORT_PROGRESS_HEADING,
  reportProgressLines,
} from '@raindown/core'
import type { FC } from 'react'
import { AbsoluteTime, Time } from './page.tsx'
import { type BoardProgress, PROGRESS_COLUMN, progressTime } from './progress-board.ts'

/**
 * bot 平台上的事在看板、任务页与日报页上的样子（add-platform-progress D6）。平台来的文字都走 JSX 的默认转义；
 * 只读，没有签收和退回，要处理就写明去哪个平台。
 */

const STATE_TEXT: Record<ProgressState, string> = {
  todo: '还没开始',
  doing: '进行中',
  needs_owner: '在等你',
  done: '已完成',
  cancelled: '已取消',
}

const who = (e: ProgressEntry) => e.bots.map((b) => b.name).join('、')

const joined = (...parts: (string | null)[]) =>
  parts.filter((x) => x !== null && x !== '').join(' · ')
/** 平台、在哪、编号："示例平台 · 日常频道 · #12"。 */
const whereText = (e: ProgressEntry) => joined(e.platform, e.place, e.number)
/** "去 示例平台 处理（日常频道 · #12）"。 */
const goText = (e: ProgressEntry) => {
  const spot = joined(e.place, e.number)
  return `去 ${e.platform} 处理${spot === '' ? '' : `（${spot}）`}`
}

const isWebLink = (link: string): boolean => {
  const url = URL.parse(link)
  return url !== null && (url.protocol === 'http:' || url.protocol === 'https:')
}

/** 只有 http、https 才做成链接，其余当普通文字。 */
const Links: FC<{ links: readonly string[] }> = ({ links }) =>
  links.length === 0 ? null : (
    <ul className="progress-links">
      {links.map((link) => (
        <li key={link}>
          {isWebLink(link) ? (
            <a href={link} target="_blank" rel="noopener noreferrer">
              {link}
            </a>
          ) : (
            link
          )}
        </li>
      ))}
    </ul>
  )

/** 在问什么、进展说明、链接；在等你的写明去哪处理。 */
const Details: FC<{ entry: ProgressEntry }> = ({ entry: e }) => (
  <>
    {e.question && e.closed_at === null ? <p className="progress-question">{e.question}</p> : null}
    {e.note ? <p className="progress-note">{e.note}</p> : null}
    {e.state === 'needs_owner' ? (
      <p className="progress-go" data-progress-go>
        {goText(e)}
      </p>
    ) : null}
    <Links links={e.links} />
  </>
)

/** 看板上带不带进展说明：在等本人的带；已经结束的、写明了在等什么的不带，要看到平台上看。 */
const showsNote = (e: ProgressEntry): boolean =>
  e.state === 'needs_owner' || (e.closed_at === null && !e.waiting_for)

/** 看板上单独的一行。 */
export const ProgressCard: FC<{ entry: ProgressEntry; now: number }> = ({ entry: e, now }) => (
  <article
    className={`task-card col-${PROGRESS_COLUMN[e.state]} kind-progress`}
    data-progress-id={e.id}
    data-column={PROGRESS_COLUMN[e.state]}
  >
    <h3 className="title">{e.title}</h3>
    <div className="meta">
      <span className="who">{who(e)}</span>
      {e.state === 'needs_owner' ? null : <span className="progress-where">{whereText(e)}</span>}
      {e.state === 'cancelled' ? <b>{STATE_TEXT.cancelled}</b> : null}
      <Time iso={progressTime(e)} now={now} />
    </div>
    {e.waiting_for && e.closed_at === null ? (
      <p className="progress-waiting" title={e.waiting_for}>
        在等：{e.waiting_for}
      </p>
    ) : null}
    <Details entry={showsNote(e) ? e : { ...e, note: null }} />
  </article>
)

/** 哪个 bot、在哪个平台、到哪一步；下面没有问题可看时带上标题，免得几件事分不清。 */
const linkedText = (e: ProgressEntry): string => {
  const asked = e.question !== null && e.question !== '' && e.closed_at === null
  if (e.state === 'needs_owner') {
    return `${who(e)} 在 ${e.platform} 等你${asked ? '回答：' : `处理：${e.title}`}`
  }
  return `${who(e)} 在 ${whereText(e)}：${STATE_TEXT[e.state]}${asked ? '' : `，${e.title}`}`
}

/** 收进任务卡片里的一行。 */
export const LinkedProgressLines: FC<{ entries: readonly ProgressEntry[] }> = ({ entries }) => (
  <>
    {entries.map((e) => (
      <div key={e.id} className="progress-line" data-linked-progress={e.id} data-state={e.state}>
        <p>{linkedText(e)}</p>
        {e.waiting_for && e.closed_at === null ? <p>在等：{e.waiting_for}</p> : null}
        <Details entry={e} />
      </div>
    ))}
  </>
)

/** 登记写坏、又从没读成过时，看不出是哪个平台。 */
const onPlatform = (s: ProgressSourceStatus) =>
  s.platform === null ? '平台上' : ` ${s.platform} 上`

/** 为什么没读成、要做什么。整个登记文件夹读不了时另有一句，不再逐个说。 */
const problemText = (s: ProgressSourceStatus, unreadable: boolean): string | null =>
  s.problem === null
    ? null
    : s.problem.reason === 'registration_invalid'
      ? unreadable
        ? null
        : '它的设置文件读不出来，请到角色页“bot 的存档”看哪里写错了，改好后会自动继续读。'
      : `${progressFailureText(s.problem)}好了以后会自动${s.last_success_at === null ? '显示' : '更新'}。`

/** 看板最上面：哪个 bot 没读成、最后一次读到是什么时候、要做什么；还有多少条没显示。 */
export const ProgressNotices: FC<{ progress: BoardProgress }> = ({ progress }) => {
  const { needs_owner, open, closed } = progress.not_shown
  const more = [
    ...(needs_owner > 0 ? [`${needs_owner} 件在等你的`] : []),
    ...(open > 0 ? [`${open} 件没做完的`] : []),
    ...(closed > 0 ? [`${closed} 件最近结束的`] : []),
  ]
  const unreadable = progress.registrations_unreadable
  if (progress.unread.length === 0 && more.length === 0 && !unreadable) return null
  return (
    <div className="progress-notices">
      {unreadable ? (
        <p className="progress-notice" role="status" data-progress-registrations>
          放 bot 设置的文件夹读不出来，不知道登记了哪些 bot、它们有没有事在等你。请看看 Raindown
          数据文件夹里的 config/bots 能不能打开，好了以后会自动更新。
        </p>
      ) : null}
      {progress.unread.map((s) => (
        <p key={s.id} className="progress-notice" role="status" data-progress-unread={s.id}>
          {s.last_success_at === null ? (
            <>
              还没有读到过 <b>{s.name}</b> 在{onPlatform(s)}的事，
              {s.problem === null
                ? '通常一两分钟内会读到。'
                : '所以看不出它在忙什么、有没有事在等你。'}
            </>
          ) : (
            <>
              没读到 <b>{s.name}</b> 在{onPlatform(s)}的最新进度，现在显示的是{' '}
              <AbsoluteTime iso={s.last_success_at} /> 的情况。
            </>
          )}
          {problemText(s, unreadable)}
        </p>
      ))}
      {more.length > 0 ? (
        <p className="progress-notice" data-progress-more>
          这里没显示全：平台上还有 {more.join('、')}，请到平台上看。
        </p>
      ) : null}
    </div>
  )
}

export interface TaskProgress {
  entries: ProgressEntry[]
  /** 这些事来自哪些没读成的 bot：说明写的是什么时候读到的。 */
  unread: ProgressSourceStatus[]
  registrations_unreadable: boolean
}

/** 任务页"平台上的进展"：这张任务关联的平台事项。 */
export const TaskProgressSection: FC<{ progress: TaskProgress; now: number }> = ({
  progress,
  now,
}) => (
  <section className="task-progress" data-section="platform-progress">
    <h2>平台上的进展</h2>
    {progress.unread.map((s) => (
      <p key={s.id} className="help" data-progress-unread={s.id}>
        没读到 {s.name} 的最新进度
        {s.last_success_at === null ? null : (
          <>
            ，下面是 <AbsoluteTime iso={s.last_success_at} /> 的情况
          </>
        )}
        。{problemText(s, progress.registrations_unreadable)}
      </p>
    ))}
    <ul className="progress-list">
      {progress.entries.map((e) => (
        <li key={e.id} data-progress-id={e.id} data-state={e.state}>
          <b>{e.title}</b>
          <p className="meta">
            {STATE_TEXT[e.state]} · {who(e)} · {whereText(e)}
            {e.waiting_for && e.closed_at === null ? ` · 在等：${e.waiting_for}` : ''} ·{' '}
            <Time iso={progressTime(e)} now={now} />
          </p>
          <Details entry={e} />
        </li>
      ))}
    </ul>
  </section>
)

/** 日报页的一节；没有要提的故障时不显示。 */
export const ReportProgressLines: FC<{ report: DailyReport }> = ({ report }) => {
  const lines = reportProgressLines(report.progress)
  return lines.length === 0 ? null : (
    <div data-report-progress="">
      <p>{REPORT_PROGRESS_HEADING}</p>
      <ul className="flex list-disc flex-col gap-1 pt-1 pl-4">
        {lines.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
    </div>
  )
}
