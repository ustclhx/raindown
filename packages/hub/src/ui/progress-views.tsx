import {
  type DailyReport,
  type ProgressEntry,
  type ProgressFailure,
  type ProgressFailureReason,
  type ProgressSourceStatus,
  type ProgressState,
  REPORT_PROGRESS_HEADING,
  reportProgressLines,
} from '@raindown/core'
import type { FC } from 'react'
import { AbsoluteTime, Time } from './page.tsx'
import { progressTime } from './progress-board.ts'

/**
 * bot 平台上的事在任务页与日报页上的样子（add-platform-progress D6），看板上的在 `board-cards.tsx`。平台来的文字都走 JSX 的默认转义；
 * 只读，没有签收和退回，要处理就写明去哪个平台。
 */

export const STATE_TEXT: Record<ProgressState, string> = {
  todo: '还没开始',
  doing: '进行中',
  needs_owner: '在等你',
  done: '已完成',
  cancelled: '已取消',
}

export const who = (e: ProgressEntry) => e.bots.map((b) => b.name).join('、')

const joined = (...parts: (string | null)[]) =>
  parts.filter((x) => x !== null && x !== '').join(' · ')
/** 平台、在哪、编号："示例平台 · 日常频道 · #12"。 */
export const whereText = (e: ProgressEntry) => joined(e.platform, e.place, e.number)
/** "去 示例平台 处理（日常频道 · #12）"。 */
export const goText = (e: ProgressEntry) => {
  const spot = joined(e.place, e.number)
  return `去 ${e.platform} 处理${spot === '' ? '' : `（${spot}）`}`
}

export const isWebLink = (link: string): boolean => {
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

const MISMATCH =
  '平台给出的内容和登记里写的对不上。请重新登记一次它的平台进度，登记时会指出哪一项写错了。'
/** 网页上说的没读成的原因：不写命令和字段的名字，那些在终端登记时会指出来。 */
const FAILURE_TEXT: Record<ProgressFailureReason, string> = {
  command_not_started: '读进度的程序没能运行起来。请看看它还在不在、能不能运行。',
  command_failed:
    '平台的程序报错退出了。请看看平台开着没有、登录过期没有，或者在终端里运行一次登记的命令。',
  timeout: '等太久没有结果。请看看平台是不是卡住了。',
  output_too_large: '平台一次给出的内容太多，没有读完。请让登记的命令少给一些。',
  too_many_pages: '平台上的事分了太多页，没有读完。请让登记的命令一页多给一些。',
  output_invalid: MISMATCH,
  items_missing: MISMATCH,
  cursor_invalid: MISMATCH,
  field_missing: MISMATCH,
  field_invalid: MISMATCH,
  status_unknown: '有一件事的状态，登记里没有写它算哪一种。请在登记里补上。',
  duplicate_conflict:
    '有两件事的编号相同、内容却不同。偶尔一次可能是正好在变；一直这样，请看看登记里的编号写对了没有。',
  stopped: '停下了，没有读完。',
}
const failureText = (f: ProgressFailure): string =>
  f.reason === 'status_unknown' && f.status !== undefined
    ? `有一件事的状态是“${f.status}”，登记里没有写它算哪一种。请在登记里补上。`
    : FAILURE_TEXT[f.reason]

/** 为什么没读成、要做什么。整个登记文件夹读不了时另有一句，不再逐个说。 */
export const problemText = (s: ProgressSourceStatus, unreadable: boolean): string | null =>
  s.problem === null
    ? null
    : s.problem.reason === 'registration_invalid'
      ? unreadable
        ? null
        : '它的设置文件读不出来，请到角色页“bot 的存档”看哪里写错了，改好后会自动继续读。'
      : `${failureText(s.problem)}好了以后会自动${s.last_success_at === null ? '显示' : '更新'}。`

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
