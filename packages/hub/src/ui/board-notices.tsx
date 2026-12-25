import type { ProgressSourceStatus } from '@raindown/core'
import { Alert, AlertIcon, Disclosure } from '@raindown/ui'
import type { FC, ReactNode } from 'react'
import { AbsoluteTime } from './page.tsx'
import type { BoardProgress } from './progress-board.ts'
import { problemText } from './progress-views.tsx'

/** 登记写坏、又从没读成过时，看不出是哪个平台。 */
const onPlatform = (s: ProgressSourceStatus) =>
  s.platform === null ? '平台上' : ` ${s.platform} 上`

/** 几个 bot 连着写，多了只写前两个。 */
const namesOf = (list: readonly ProgressSourceStatus[]): string =>
  list.length <= 2
    ? list.map((s) => s.name).join('、')
    : `${list
        .slice(0, 2)
        .map((s) => s.name)
        .join('、')} 等 ${list.length} 个 bot`

/** 外面那一行：谁没读到，现在显示的是什么时候的。 */
const unreadTitle = (list: readonly ProgressSourceStatus[]): ReactNode => {
  const [only] = list
  const one = list.length === 1 && only ? only : null
  const about = one ? `${one.name} 在${onPlatform(one)}` : `${namesOf(list)} `
  if (list.every((s) => s.last_success_at === null)) return `还没有读到过 ${about}的事`
  return (
    <>
      没读到 {about}的最新进度，显示的是{' '}
      {one?.last_success_at ? <AbsoluteTime iso={one.last_success_at} /> : '上次读到'} 的情况
    </>
  )
}

/** 展开后一个 bot 一段：原因和怎么办；有几个时先写是谁、最后一次读到是什么时候。 */
const Reason: FC<{ source: ProgressSourceStatus; named: boolean; unreadable: boolean }> = ({
  source: s,
  named,
  unreadable,
}) => (
  <p data-progress-unread={s.id}>
    {named ? `${s.name} 在${onPlatform(s)}：` : null}
    {s.last_success_at !== null ? (
      named ? (
        <>
          显示的是 <AbsoluteTime iso={s.last_success_at} /> 的情况。
        </>
      ) : null
    ) : s.problem === null ? (
      '还没有读到过，通常一两分钟内会读到。'
    ) : (
      '还没有读到过，看不出它在忙什么、有没有事在等你。'
    )}
    {problemText(s, unreadable)}
  </p>
)

/**
 * 没读到平台上的进度：不管几个 bot 都只占一条，原因和怎么办点开看。没有要说的时为 null。
 * 看板最上面用，手机上打开清单里的一条时也放在最上面。
 */
export const UnreadNotice: FC<{ progress: BoardProgress }> = ({ progress }) => {
  const { unread, registrations_unreadable: unreadable } = progress
  if (unread.length === 0 && !unreadable) return null
  // 刚登记、还没轮到读的：等一两分钟就好，没有要做的事。
  if (!unreadable && unread.every((s) => s.last_success_at === null && s.problem === null)) {
    return (
      <div role="status" data-progress-unread={unread.map((s) => s.id).join(' ')}>
        <Alert title={<>{unreadTitle(unread)}，通常一两分钟内会读到</>} />
      </div>
    )
  }
  return (
    <div
      role="status"
      className="rounded-card bg-card px-4 py-2 text-body wrap-anywhere shadow-card"
      data-progress-notice=""
    >
      <Disclosure
        summary={
          <span className="flex min-w-0 items-start gap-2 text-waiting-text">
            <AlertIcon className="mt-0.5 text-waiting" />
            <span className="min-w-0">
              {unreadable
                ? '放 bot 设置的文件夹读不出来，不知道有没有事在等你'
                : unreadTitle(unread)}
            </span>
          </span>
        }
      >
        <div className="flex flex-col gap-2 pb-1 text-muted-foreground">
          {unreadable ? (
            <p data-progress-registrations="">
              不知道登记了哪些 bot。请看看 Raindown 数据文件夹里的 config/bots
              能不能打开，好了以后会自动更新。
            </p>
          ) : null}
          {unread.map((s) => (
            <Reason
              key={s.id}
              source={s}
              named={unreadable || unread.length > 1}
              unreadable={unreadable}
            />
          ))}
        </div>
      </Disclosure>
    </div>
  )
}

/** 看板最上面：哪个 bot 没读成；还有多少条没显示。 */
export const ProgressNotices: FC<{ progress: BoardProgress }> = ({ progress }) => {
  const { needs_owner, open, closed } = progress.not_shown
  const more = [
    ...(needs_owner > 0 ? [`${needs_owner} 件在等你的`] : []),
    ...(open > 0 ? [`${open} 件没做完的`] : []),
    ...(closed > 0 ? [`${closed} 件最近结束的`] : []),
  ]
  if (progress.unread.length === 0 && more.length === 0 && !progress.registrations_unreadable)
    return null
  return (
    <div className="flex flex-col gap-2 px-4 pt-4 md:px-6" data-progress-notices="">
      <UnreadNotice progress={progress} />
      {more.length > 0 ? (
        <div data-progress-more="">
          <Alert title="这里没显示全">平台上还有 {more.join('、')}，请到平台上看。</Alert>
        </div>
      ) : null}
    </div>
  )
}
