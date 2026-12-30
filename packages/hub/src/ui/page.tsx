import type { FC } from 'react'
import { BLOCKED_LABEL } from '../inbox/words.ts'

/** 几处页面共用的小块：时间、任务停下来的原因、知识页的地址。 */

export const REASON_LABEL: Record<string, string> = {
  ...BLOCKED_LABEL,
}

const pad = (n: number) => String(n).padStart(2, '0')
export function absoluteTime(iso: string): string {
  const d = new Date(iso)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}
function relativeTime(iso: string, now: number): string {
  const diff = Math.max(0, now - Date.parse(iso))
  const min = Math.floor(diff / 60_000)
  if (min < 1) return '刚刚'
  if (min < 60) return `${min} 分钟前`
  const hours = Math.floor(min / 60)
  if (hours < 24) return `${hours} 小时前`
  const d = new Date(iso)
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日 ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 绝对时间（年月日时分）：给截止时间这类可能在将来的时刻用，"多久以前"只用于过去的时刻。 */
export const AbsoluteTime: FC<{ iso: string; seconds?: boolean }> = ({ iso, seconds }) => (
  <time dateTime={iso}>
    {absoluteTime(iso)}
    {seconds ? `:${pad(new Date(iso).getSeconds())}` : ''}
  </time>
)

/** `then` 是紧跟着写的字：跟在几点几分后面空一格，跟在“5 小时前”后面不空。 */
export const Time: FC<{ iso: string; now: number; then?: string }> = ({ iso, now, then }) => {
  const text = relativeTime(iso, now)
  return (
    <>
      <time dateTime={iso} title={absoluteTime(iso)}>
        {text}
      </time>
      {then === undefined ? null : `${/\d$/.test(text) ? ' ' : ''}${then}`}
    </>
  )
}

/** 知识页"自动生效"那一块。 */
export const KB_AUTO = '/ui/knowledge#auto'
export const NORMS_HREF = '/ui/knowledge/norms'
/** 知识页"需要整理"。 */
export const KB_PATROL = '/ui/knowledge/patrol'

/** 条目页地址。标识末段恰好是 `edit` 时，最后一个斜杠写成 `%2F`，免得和编辑页混淆。 */
export const kbEntryHref = (id: string): string =>
  `/ui/knowledge/entry/${id.endsWith('/edit') ? `${id.slice(0, -'/edit'.length)}%2Fedit` : id}`

export const chatHref = (id: string) => `/ui/chats/${encodeURIComponent(id)}`
