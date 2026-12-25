import type { ReactNode } from 'react'
import { cn } from '../cn.ts'
import { type Marked, markAttribute } from '../marks.ts'

/** 勾选框、单选共用：整行都能点，触屏上不小于 44 像素。 */
export const choiceRow = cn(
  'flex w-fit cursor-pointer items-start gap-2 text-body text-foreground has-disabled:cursor-not-allowed has-disabled:opacity-50 touch:min-h-touch touch:items-center',
)
export const choiceMark = cn(
  'mt-0.5 size-4 shrink-0 cursor-pointer accent-active focus-ring invalid-ring touch:mt-0',
)

export interface CheckboxProps extends Marked {
  name: string
  /** 勾上时提交的值，默认 `on`。 */
  value?: string
  label: ReactNode
  /** 勾上会怎样；看标签就懂的不写。 */
  help?: ReactNode
  id?: string
  defaultChecked?: boolean
  required?: boolean
  disabled?: boolean
  invalid?: boolean
  /** 不在表单里面时，写表单的 id。 */
  form?: string | undefined
  className?: string
}

/** 勾选框（原生元素），标签在右边。 */
export function Checkbox({ label, help, invalid, mark, className, ...props }: CheckboxProps) {
  return (
    <label data-slot="checkbox" className={cn(choiceRow, className)}>
      <input
        type="checkbox"
        aria-invalid={invalid || undefined}
        {...props}
        {...markAttribute(mark)}
        className={choiceMark}
      />
      <span className="flex flex-col">
        {label}
        {help ? <span className="text-note text-muted-foreground">{help}</span> : null}
      </span>
    </label>
  )
}
