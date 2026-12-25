import { cn } from '../cn.ts'
import { type ControlProps, useControl, useLimit } from './field.tsx'
import { controlLook } from './input.tsx'

export interface TextareaProps extends ControlProps {
  defaultValue?: string | undefined
  placeholder?: string
  /** 一开始显示几行；内容多了自己长高。 */
  rows?: number
  /** 最多多少个字；`Field` 写了 `limit` 时用它的。 */
  maxLength?: number
  /** 等宽字：配置、代码。 */
  mono?: boolean
  className?: string
}

/** 多行输入框。 */
export function Textarea({
  name,
  id,
  required,
  disabled,
  invalid,
  'aria-label': label,
  form,
  rows = 3,
  maxLength,
  mono,
  className,
  ...props
}: TextareaProps) {
  const control = useControl({ name, id, required, disabled, invalid, 'aria-label': label, form })
  return (
    <textarea
      data-slot="textarea"
      rows={rows}
      maxLength={useLimit(maxLength)}
      {...props}
      {...control}
      className={cn(controlLook, 'block py-2 touch:min-h-touch', mono && 'font-mono', className)}
    />
  )
}
