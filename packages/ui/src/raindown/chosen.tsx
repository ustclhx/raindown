import type { ReactNode } from 'react'
import { cn } from '../cn.ts'

export type ChosenProps = {
  /** 同一张表单里哪个下拉的名字。 */
  of: string
  /** 刚打开时下拉选着什么。 */
  now: string
  className?: string
  children: ReactNode
} & (
  | {
      /** 选中这个值时显示。 */
      value: string
    }
  | {
      /** 选中这几个值时收起，别的都显示。 */
      except: readonly string[]
    }
)

/**
 * 跟着下拉的所选值显示，用在选项是现读出来的地方（选项固定的用 `marks.ts`）。没有脚本时每一份都显示，
 * 所以里面要写明说的是哪一项。收起的照样提交。
 */
export function Chosen({ of, now, className, children, ...when }: ChosenProps) {
  const on = 'value' in when ? when.value === now : !when.except.includes(now)
  return (
    <div
      data-slot="chosen"
      data-chosen-of={of}
      {...('value' in when
        ? { 'data-chosen-value': when.value }
        : { 'data-chosen-except': when.except.join(' ') })}
      data-on={on ? '' : undefined}
      className={cn('not-data-on:hidden noscript:block', className)}
    >
      {children}
    </div>
  )
}
