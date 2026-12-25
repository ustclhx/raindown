/** @jsxImportSource react */
import type { ReactNode } from 'react'
import { cn } from '../cn.ts'
import { AlertIcon, DoneIcon, InfoIcon } from '../icons.tsx'

const LOOK = {
  info: { Icon: InfoIcon, icon: cn('text-icon'), title: '' },
  waiting: { Icon: AlertIcon, icon: cn('text-waiting'), title: cn('text-waiting-text') },
  done: { Icon: DoneIcon, icon: cn('text-done'), title: cn('text-done-text') },
  danger: { Icon: AlertIcon, icon: cn('text-destructive'), title: cn('text-destructive') },
} as const

export interface AlertProps {
  /** 说明、要你注意、做成了、出错了。 */
  variant?: keyof typeof LOOK
  /** 发生了什么。 */
  title: ReactNode
  /** 有什么影响、要做什么。 */
  children?: ReactNode
  /** 至多一个下一步。 */
  action?: ReactNode
  className?: string
}

/** 页面里的一条提示。出错时读屏会马上念出来。 */
export function Alert({ variant = 'info', title, children, action, className }: AlertProps) {
  const { Icon, icon, title: titleLook } = LOOK[variant]
  return (
    <div
      data-slot="alert"
      role={variant === 'danger' ? 'alert' : undefined}
      className={cn(
        'flex items-start gap-2 rounded-card bg-card px-4 py-3 text-body text-foreground shadow-card',
        className,
      )}
    >
      <Icon className={cn('mt-0.5', icon)} />
      <div className="min-w-0 flex-1 wrap-anywhere">
        <p className={cn('font-medium', titleLook)}>{title}</p>
        {children ? <div className="text-muted-foreground">{children}</div> : null}
      </div>
      {action}
    </div>
  )
}
