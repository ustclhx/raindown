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
      /** 选中这个值、或这几个里的一个时显示。 */
      value: string | readonly string[]
    }
  | {
      /** 选中这几个值时收起，别的都显示。 */
      except: readonly string[]
      /** 里面有哪一项填过就不收：填的带不进去，要让人看得到、去得掉。 */
      unlessFilled?: { names: readonly string[]; filled: boolean }
    }
)

/**
 * 跟着下拉的所选值显示，用在选项是现读出来的地方（选项固定的用 `marks.ts`）。没有脚本时每一份都显示，
 * 所以里面要写明说的是哪一项。收起的照样提交。
 */
export function Chosen({ of, now, className, children, ...when }: ChosenProps) {
  const on =
    'value' in when
      ? [when.value].flat().includes(now)
      : !when.except.includes(now) || when.unlessFilled?.filled === true
  return (
    <div
      data-slot="chosen"
      data-chosen-of={of}
      {...('value' in when
        ? { 'data-chosen-value': [when.value].flat().join(' ') }
        : {
            'data-chosen-except': when.except.join(' '),
            'data-chosen-filled': when.unlessFilled?.names.join(' '),
          })}
      data-on={on ? '' : undefined}
      className={cn('not-data-on:hidden noscript:block', className)}
    >
      {children}
    </div>
  )
}
