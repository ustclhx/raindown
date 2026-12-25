/** @jsxImportSource react */
import type { ReactNode } from 'react'
import { cn } from '../cn.ts'

export interface SegmentedProps {
  /** 在切换什么，读屏用。 */
  label: string
  items: { href: string; label: ReactNode /** 当前这一项。 */; current?: boolean }[]
  className?: string
}

/** 分段切换：同一页的几种看法，每一段是一个链接，不用脚本。 */
export function Segmented({ label, items, className }: SegmentedProps) {
  return (
    <nav
      aria-label={label}
      data-slot="segmented"
      className={cn(
        'flex w-fit max-w-full overflow-x-auto rounded-control bg-accent p-0.5',
        className,
      )}
    >
      {items.map((i) => (
        <a
          key={i.href}
          href={i.href}
          aria-current={i.current ? 'page' : undefined}
          className="flex h-control-sm shrink-0 items-center rounded-control px-3 text-body whitespace-nowrap text-muted-foreground no-underline focus-ring -outline-offset-2 hover:text-foreground current:bg-card current:font-medium current:text-foreground current:shadow-card touch:h-touch"
        >
          {i.label}
        </a>
      ))}
    </nav>
  )
}
