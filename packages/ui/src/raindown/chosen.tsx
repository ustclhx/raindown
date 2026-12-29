import type { ReactNode } from 'react'
import { cn } from '../cn.ts'

export interface ChosenProps {
  /** 同一张表单里哪个下拉的名字。 */
  of: string
  /** 选中这个值时显示。 */
  value: string
  /** 刚打开时下拉选着什么。 */
  now: string
  className?: string
  children: ReactNode
}

/**
 * 跟着下拉的所选值显示，用在选项是现读出来的地方（选项固定的用 `marks.ts`）。没有脚本时每一份都显示，
 * 所以里面要写明说的是哪一项。收起的照样提交。
 */
export function Chosen({ of, value, now, className, children }: ChosenProps) {
  return (
    <div
      data-slot="chosen"
      data-chosen-of={of}
      data-chosen-value={value}
      data-on={value === now ? '' : undefined}
      className={cn('not-data-on:hidden noscript:block', className)}
    >
      {children}
    </div>
  )
}
