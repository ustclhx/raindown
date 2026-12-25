/** @jsxImportSource react */
import { cva } from 'class-variance-authority'
import type { ReactNode } from 'react'
import { cn } from '../cn.ts'

const badgeVariants = cva(
  'small-icons inline-flex w-fit shrink-0 items-center gap-1 rounded-full border border-border-strong px-2 py-0.5 text-note whitespace-nowrap',
  {
    variants: {
      variant: {
        neutral: 'text-muted-foreground',
        active: 'text-active-text',
        waiting: 'text-waiting-text',
        done: 'text-done-text',
        danger: 'text-destructive',
        count:
          'min-w-4 justify-center border-transparent bg-waiting px-1.5 py-px text-tag font-medium text-waiting-foreground tabular-nums',
      },
    },
  },
)

export interface BadgeProps {
  /** 颜色只表示状态：进行中、等你、完成、出错；其余用 `neutral`。`count` 是等你的数量。 */
  variant?: 'neutral' | 'active' | 'waiting' | 'done' | 'danger' | 'count'
  className?: string
  /** 文字，前面可以放一个图标。 */
  children: ReactNode
}

/** 角标：状态、类别、数量。不能点。 */
export function Badge({ variant = 'neutral', className, children }: BadgeProps) {
  return (
    <span data-slot="badge" className={cn(badgeVariants({ variant }), className)}>
      {children}
    </span>
  )
}
