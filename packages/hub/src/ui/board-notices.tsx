import type { ProgressSourceStatus } from '@raindown/core'
import { Alert } from '@raindown/ui'
import type { FC } from 'react'
import { AbsoluteTime } from './page.tsx'
import type { BoardProgress } from './progress-board.ts'
import { problemText } from './progress-views.tsx'

/** 登记写坏、又从没读成过时，看不出是哪个平台。 */
const onPlatform = (s: ProgressSourceStatus) =>
  s.platform === null ? '平台上' : ` ${s.platform} 上`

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
    <div className="flex flex-col gap-2 px-4 pt-4 md:px-6" data-progress-notices="">
      {unreadable ? (
        <div role="status" data-progress-registrations="">
          <Alert variant="waiting" title="放 bot 设置的文件夹读不出来">
            不知道登记了哪些 bot、它们有没有事在等你。请看看 Raindown 数据文件夹里的 config/bots
            能不能打开，好了以后会自动更新。
          </Alert>
        </div>
      ) : null}
      {progress.unread.map((s) => {
        const never = s.last_success_at === null
        return (
          <div key={s.id} role="status" data-progress-unread={s.id}>
            <Alert
              variant={never && s.problem === null ? 'info' : 'waiting'}
              title={
                never
                  ? `还没有读到过 ${s.name} 在${onPlatform(s)}的事`
                  : `没读到 ${s.name} 在${onPlatform(s)}的最新进度`
              }
            >
              {s.last_success_at !== null ? (
                <>
                  现在显示的是 <AbsoluteTime iso={s.last_success_at} /> 的情况。
                </>
              ) : s.problem === null ? (
                '通常一两分钟内会读到。'
              ) : (
                '所以看不出它在忙什么、有没有事在等你。'
              )}
              {problemText(s, unreadable)}
            </Alert>
          </div>
        )
      })}
      {more.length > 0 ? (
        <div data-progress-more="">
          <Alert title="这里没显示全">平台上还有 {more.join('、')}，请到平台上看。</Alert>
        </div>
      ) : null}
    </div>
  )
}
