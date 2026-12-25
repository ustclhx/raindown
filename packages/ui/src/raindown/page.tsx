import type { ReactNode } from 'react'
import { cn } from '../cn.ts'
import { AlertIcon } from '../icons.tsx'

/** 随便带几个 `data-*`，给测试和脚本找元素用。 */
export type DataAttributes = { [name: `data-${string}`]: string | number | boolean | undefined }

export interface PageBodyProps {
  /** 正文最宽多少：表单 672、详情 896、铺满。 */
  width?: 'form' | 'detail' | 'full'
  /** 吸在底部的 `SignOffBar`；内容短时也在最下面，不遮内容。 */
  footer?: ReactNode
  children: ReactNode
}

/** 正文的边距、最大宽度和各块之间的间隔。清单右边那一栏也用它。 */
export function PageBody({ width = 'detail', footer, children }: PageBodyProps) {
  const limit = cn(width === 'form' && 'max-w-form', width === 'detail' && 'max-w-detail')
  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <div className={cn('flex w-full flex-1 flex-col gap-6 px-4 py-6 md:px-6', limit)}>
        {children}
      </div>
      {footer}
    </div>
  )
}

export interface PageHeaderProps {
  title: ReactNode
  /** 默认 1。清单右边那一栏里用 2：那一页的一级标题是"看板"。 */
  level?: 1 | 2
  /** 标题上面的状态（`StatusBadge`）和类别（`Badge`）。 */
  status?: ReactNode
  /** 标题下面一行，用 `MetaLine`。 */
  meta?: ReactNode
  /** 只和这一页有关的次要操作；主要操作放顶部条。 */
  actions?: ReactNode
}

/** 正文开头：标题、状态、一行说明。每页恰好一个一级标题。 */
export function PageHeader({ title, level = 1, status, meta, actions }: PageHeaderProps) {
  const Heading = `h${level}` as const
  return (
    <header className="flex flex-col gap-2">
      {status ? <div className="flex flex-wrap items-center gap-2">{status}</div> : null}
      <Heading
        className={cn(
          'font-semibold wrap-anywhere text-foreground',
          level === 1 ? 'text-title' : 'text-group',
        )}
      >
        {title}
      </Heading>
      {meta}
      {actions ? <div className="flex flex-wrap gap-2 pt-1">{actions}</div> : null}
    </header>
  )
}

export interface SectionProps extends DataAttributes {
  title: ReactNode
  /** 页内链接用。 */
  id?: string
  /** 标题级别，按它在页面里的层次写。 */
  level?: 2 | 3
  /** 标题右边的数量。 */
  count?: number
  /** 标题行右边的操作。 */
  action?: ReactNode
  children: ReactNode
}

/** 正文里的一块：标题加内容。 */
export function Section({ title, id, level = 2, count, action, children, ...data }: SectionProps) {
  const Heading = `h${level}` as const
  return (
    <section id={id} className="flex min-w-0 flex-col gap-3" {...data}>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Heading className="text-section font-semibold text-foreground">{title}</Heading>
        {count === undefined ? null : (
          <span className="text-note text-muted-foreground tabular-nums">{count}</span>
        )}
        {action ? <div className="ml-auto">{action}</div> : null}
      </div>
      {children}
    </section>
  )
}

export interface EmptyStateProps extends DataAttributes {
  /** 本来就没有、筛选后没有、读取出错。 */
  kind: 'empty' | 'no-results' | 'error'
  /** 一句话：什么没有，或什么没读到。 */
  title: ReactNode
  /** 什么时候会有，或出了什么问题。 */
  children?: ReactNode
  /** 至多一个下一步：新建、清除筛选、再试一次。 */
  action?: ReactNode
}

/** 空页面：没有内容、筛选没结果、出错三种。 */
export function EmptyState({ kind, title, children, action, ...data }: EmptyStateProps) {
  return (
    <div
      data-empty={kind}
      role={kind === 'error' ? 'alert' : undefined}
      className="flex flex-col items-center gap-2 px-4 py-12 text-center text-body"
      {...data}
    >
      {kind === 'error' ? <AlertIcon className="size-6 text-destructive" /> : null}
      <p className="font-medium text-foreground">{title}</p>
      {children ? (
        <div className="max-w-dialog wrap-anywhere text-muted-foreground">{children}</div>
      ) : null}
      {action ? <div className="pt-2">{action}</div> : null}
    </div>
  )
}

export interface MetaLineProps {
  /** 负责人的名字；没人时写"没指定"。 */
  who?: ReactNode
  /** 项目名称。 */
  project?: ReactNode
  /** 时间，用 hub 的 `Time`。 */
  time?: ReactNode
  /** 排在时间后面的其他几项。 */
  more?: ReactNode[]
  className?: string
}

/** 标题下面的一行次要信息：负责人 · 项目 · 时间，次序固定，没有的不占位。 */
export function MetaLine({ who, project, time, more = [], className }: MetaLineProps) {
  const items = [who, project, time, ...more].filter(
    (x) => x !== null && x !== undefined && x !== '',
  )
  return (
    // 每一项左边留出分隔点的位置，整行再往左挪这么多并裁掉：换行后排在行首的点落在裁掉的地方，不会露出来。
    <p className={cn('min-w-0 overflow-x-clip text-note text-muted-foreground', className)}>
      <span className="-ml-4 flex flex-wrap">
        {items.map((x, i) => (
          <span key={i} className="relative min-w-0 pl-4 wrap-anywhere">
            {i > 0 ? (
              <span aria-hidden="true" className="absolute left-0 w-4 text-center">
                ·
              </span>
            ) : null}
            {x}
          </span>
        ))}
      </span>
    </p>
  )
}

export interface KeyValueProps {
  /** 值为 null 的那一行不显示。 */
  items: { label: string; value: ReactNode }[]
}

/** 名称和值一行一对。手机上值在名称下面。 */
export const KeyValue = ({ items }: KeyValueProps) => (
  <dl className="flex flex-col gap-3 text-body">
    {items
      .filter((i) => i.value !== null && i.value !== undefined)
      .map((i) => (
        <div key={i.label} className="grid grid-cols-1 gap-x-4 gap-y-0.5 sm:grid-cols-4">
          <dt className="text-muted-foreground">{i.label}</dt>
          <dd className="min-w-0 wrap-anywhere text-foreground sm:col-span-3">{i.value}</dd>
        </div>
      ))}
  </dl>
)
