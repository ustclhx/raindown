/** @jsxImportSource react */
import type { ReactNode } from 'react'
import { cn } from '../cn.ts'

interface PartProps {
  id?: string
  className?: string
  children: ReactNode
}

/** 卡片：一件东西或一段内容。里面依次放 `CardHeader`、`CardContent`、`CardFooter`，用得到的才放。 */
export function Card({ className, ...props }: PartProps) {
  return (
    <div
      data-slot="card"
      className={cn(
        'flex min-w-0 flex-col rounded-card bg-card text-body text-foreground shadow-card',
        className,
      )}
      {...props}
    />
  )
}

export interface CardHeaderProps {
  title: ReactNode
  /** 标题用几级，按它在页面里的层次写。 */
  level?: 2 | 3 | 4
  /** 标题下面一行次要文字。 */
  description?: ReactNode
  /** 右上角的操作。 */
  action?: ReactNode
  className?: string
}

/** 卡片的标题行。 */
export function CardHeader({ title, level = 2, description, action, className }: CardHeaderProps) {
  const Heading = `h${level}` as const
  return (
    <div
      data-slot="card-header"
      className={cn('flex items-start gap-3 px-4 pt-4 last:pb-4', className)}
    >
      <div className="min-w-0 flex-1">
        <Heading className="text-body font-semibold wrap-anywhere">{title}</Heading>
        {description ? <p className="text-note text-muted-foreground">{description}</p> : null}
      </div>
      {action}
    </div>
  )
}

/** 卡片的正文。 */
export function CardContent({ className, ...props }: PartProps) {
  return <div data-slot="card-content" className={cn('min-w-0 p-4', className)} {...props} />
}

/** 卡片底部的一行，上面有线隔开：放操作或标签。 */
export function CardFooter({ className, ...props }: PartProps) {
  return (
    <div
      data-slot="card-footer"
      className={cn(
        'flex flex-wrap items-center gap-2 border-t border-border px-4 py-3',
        className,
      )}
      {...props}
    />
  )
}
