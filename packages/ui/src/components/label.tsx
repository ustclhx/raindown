/** @jsxImportSource react */
import type { ReactNode } from 'react'
import { cn } from '../cn.ts'

export interface LabelProps {
  /** 对应控件的 id。 */
  htmlFor: string
  /** 对应的控件不能用时变淡。 */
  disabled?: boolean
  className?: string
  children: ReactNode
}

/** 控件的名字。通常用 `Field`，它带着标签；只有控件排在一行里时才单独用。 */
export function Label({ disabled, className, ...props }: LabelProps) {
  return (
    // biome-ignore lint/a11y/noLabelWithoutControl: 控件由 htmlFor 指向，类型上必填
    <label
      data-slot="label"
      className={cn(
        'w-fit text-body font-medium text-foreground',
        disabled && 'opacity-50',
        className,
      )}
      {...props}
    />
  )
}
