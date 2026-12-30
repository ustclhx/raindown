import type { ReactNode } from 'react'
import { cn } from '../cn.ts'
import type { DataAttributes } from './page.tsx'

/** 一行一条的列表：一整块圆角框，里面放 `ItemRow`。任务用 `TaskRows`。 */
export const ItemRows = ({
  children,
  ...data
}: DataAttributes & { /** 每项一个 `ItemRow`。 */ children: ReactNode }) => (
  <ul
    {...data}
    className="flex min-w-0 flex-col divide-y divide-border overflow-hidden rounded-card bg-card shadow-card"
  >
    {children}
  </ul>
)

export interface ItemRowProps extends DataAttributes {
  /** 页内链接用。 */
  id?: string
  /** 点这一行去哪；不写就不能点。 */
  href?: string
  title: ReactNode
  /** 标题下面一行次要信息，用 `MetaLine`。 */
  meta?: ReactNode
  /** `StatusBadge` 和 `Badge`：宽屏在右边，手机上在标题上面。 */
  status?: ReactNode
  /** 出了什么问题，红字。 */
  problem?: ReactNode
  /** 这一行自己的操作，在最右边；手机上在最下面。 */
  action?: ReactNode
  /** 标题下面的正文或展开项。 */
  children?: ReactNode
}

/** 列表里的一条：标题、状态、次要信息。能点的整行都能点，里面别的链接和按钮在它上面。 */
export function ItemRow({
  href,
  title,
  meta,
  status,
  problem,
  action,
  children,
  ...data
}: ItemRowProps) {
  return (
    <li
      {...data}
      className={cn(
        'relative flex min-w-0 flex-col gap-1.5 px-4 py-3 text-body sm:flex-row sm:items-start sm:gap-3',
        href && 'hover:bg-muted',
      )}
    >
      {status ? (
        <div className="flex shrink-0 flex-wrap items-center gap-1.5 sm:order-1">{status}</div>
      ) : null}
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <p className="font-medium wrap-anywhere text-foreground">
          {href ? (
            <a
              href={href}
              className="text-foreground no-underline focus-ring after:absolute after:inset-0"
            >
              {title}
            </a>
          ) : (
            title
          )}
        </p>
        <div className="contents links-above">
          {problem ? <p className="wrap-anywhere text-destructive">{problem}</p> : null}
          {children ? (
            <div className="min-w-0 wrap-anywhere text-foreground">{children}</div>
          ) : null}
          {meta}
        </div>
      </div>
      {action ? <div className="shrink-0 links-above sm:order-2">{action}</div> : null}
    </li>
  )
}
