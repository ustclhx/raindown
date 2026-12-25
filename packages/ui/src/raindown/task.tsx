import type { ReactNode } from 'react'
import { cn } from '../cn.ts'
import { ButtonLink } from '../components/button.tsx'
import type { DataAttributes } from './page.tsx'
import { type Status, StatusIcon } from './status.tsx'

interface TaskSummary extends DataAttributes {
  href: string
  title: ReactNode
  /** `MetaLine`：负责人 · 项目 · 时间。 */
  meta: ReactNode
  /** 只写例外：卡住的原因、自动检查没通过。红字。 */
  problem?: ReactNode
  /** 类别角标（`Badge`）和平台上的进度这类补充，在最下面。 */
  children?: ReactNode
}

const problemLook = cn('text-note wrap-anywhere text-destructive')
/** 整块都能点：链接盖住整张卡片，只有里面别的链接和按钮在它上面（`links-above`）。 */
const coverLink = cn(
  'text-foreground no-underline focus-ring after:absolute after:inset-0 after:rounded-card',
)
const extra = cn('flex flex-wrap items-center gap-2 text-note')
const rest = cn('contents links-above')

/** 看板上的一张卡片。标题最多三行。 */
export function TaskCard({ href, title, meta, problem, children, ...data }: TaskSummary) {
  return (
    <article
      className="relative flex min-w-0 flex-col gap-1 rounded-card bg-card p-3 shadow-card hover:bg-muted"
      {...data}
    >
      <h3 className="line-clamp-3 text-body font-medium wrap-anywhere">
        <a href={href} className={coverLink}>
          {title}
        </a>
      </h3>
      <div className={rest}>
        {problem ? <p className={problemLook}>{problem}</p> : null}
        {meta}
        {children ? <div className={extra}>{children}</div> : null}
      </div>
    </article>
  )
}

export interface TaskRowProps extends TaskSummary {
  look:
    | {
        /** 等你的一条：右边写要你做什么，和去处理的按钮。手机上是单独的卡片。 */
        kind: 'waiting'
        /** 要你做什么，如"看结果""在问你"。 */
        reason: string
        /** 按钮上的字，如"去看""去回答"。 */
        go: string
      }
    | {
        /** 清单里的一条：左边是状态图标，点了在右边打开。 */
        kind: 'list'
        status: Status
        /** 右边正显示这一条。 */
        selected?: boolean
      }
}

/** 一行一条的任务，放在 `TaskRows` 里。 */
export function TaskRow({ href, title, meta, problem, look, children, ...data }: TaskRowProps) {
  const text = (
    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
      <h3 className="line-clamp-3 text-body font-medium wrap-anywhere">
        <a
          href={href}
          aria-current={look.kind === 'list' && look.selected ? 'true' : undefined}
          className={cn(coverLink, look.kind === 'list' && 'after:rounded-none')}
        >
          {title}
        </a>
      </h3>
      <div className={rest}>
        {problem ? <p className={problemLook}>{problem}</p> : null}
        {meta}
        {children ? <div className={extra}>{children}</div> : null}
      </div>
    </div>
  )
  if (look.kind === 'list')
    return (
      <li
        className={cn(
          'relative flex min-w-0 gap-2 border-b border-border px-4 py-3',
          look.selected ? 'bg-selected' : 'hover:bg-muted',
        )}
        {...data}
      >
        <StatusIcon status={look.status} alone className="mt-0.5" />
        {text}
      </li>
    )
  return (
    <li
      className="relative flex min-w-0 flex-col gap-3 rounded-card bg-card p-4 shadow-card hover:bg-muted sm:flex-row sm:items-center sm:rounded-none sm:bg-transparent sm:py-3 sm:pr-3 sm:shadow-none"
      {...data}
    >
      {text}
      <div className="flex shrink-0 items-center gap-3">
        <span className="text-note whitespace-nowrap text-waiting-text">{look.reason}</span>
        <ButtonLink href={href} size="sm" className="relative z-1 flex-1 sm:flex-none">
          {look.go}
        </ButtonLink>
      </div>
    </li>
  )
}

/** 装 `TaskRow` 的列表。`waiting` 是一整块圆角框，手机上分成一张张卡片；`list` 贴边排。 */
export const TaskRows = ({ kind, children }: { kind: 'waiting' | 'list'; children: ReactNode }) => (
  <ul
    className={cn(
      'flex min-w-0 flex-col',
      kind === 'waiting' &&
        'gap-3 sm:gap-0 sm:divide-y sm:divide-border sm:overflow-hidden sm:rounded-card sm:bg-card sm:shadow-card',
    )}
  >
    {children}
  </ul>
)
