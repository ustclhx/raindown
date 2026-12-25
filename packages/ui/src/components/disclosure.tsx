import type { ReactNode } from 'react'
import { cn } from '../cn.ts'
import { ExpandIcon } from '../icons.tsx'
import type { Mark } from '../marks.ts'

export interface DisclosureProps {
  /** 收起时看到的一行，写清里面是什么。 */
  summary: ReactNode
  /** 一开始就展开。 */
  open?: boolean
  /** 同一张表单里选中带这个记号的选项时自动展开（见 `marks.ts`）；没有脚本时由服务端给 `open`。 */
  openWith?: Mark
  id?: string
  className?: string
  children: ReactNode
}

/** 展开收起（原生 `details`，不用脚本）：放次要的、长的内容。 */
export function Disclosure({ summary, openWith, className, children, ...props }: DisclosureProps) {
  return (
    <details
      data-slot="disclosure"
      data-open-with={openWith}
      className={cn('group min-w-0', className)}
      {...props}
    >
      <summary className="no-marker flex w-fit cursor-pointer items-center gap-1 rounded-tag text-body font-medium text-muted-foreground focus-ring hover:text-foreground touch:min-h-touch">
        <ExpandIcon className="text-icon group-open:rotate-90" />
        {summary}
      </summary>
      <div className="pt-2">{children}</div>
    </details>
  )
}
