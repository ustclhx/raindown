/** @jsxImportSource react */
import { Input as InputPrimitive } from '@base-ui/react/input'
import { cn } from '../cn.ts'
import { type ControlProps, useControl, useLimit } from './field.tsx'

/** 输入框、多行输入框、下拉共用的外观。触屏上字号 16，避免手机点进去时页面被放大。 */
export const controlLook = cn(
  'w-full min-w-0 rounded-control border border-input bg-card px-3 text-body text-foreground placeholder:text-muted-foreground focus-ring invalid-ring disabled:cursor-not-allowed disabled:opacity-50 touch:text-section',
)

export interface InputProps extends ControlProps {
  type?: 'text' | 'url' | 'email' | 'number' | 'date' | 'time' | 'password' | 'search'
  defaultValue?: string | number | undefined
  placeholder?: string
  /** 最多多少个字；`Field` 写了 `limit` 时用它的。 */
  maxLength?: number
  min?: number | string
  max?: number | string
  step?: number | string
  pattern?: string
  autoComplete?: string
  inputMode?: 'text' | 'numeric' | 'decimal' | 'url' | 'email' | 'search'
  /** 等宽字：标识、网址、命令。 */
  mono?: boolean
  className?: string
}

/** 单行输入框。 */
export function Input({
  name,
  id,
  required,
  disabled,
  invalid,
  'aria-label': label,
  maxLength,
  mono,
  className,
  type = 'text',
  ...props
}: InputProps) {
  const control = useControl({ name, id, required, disabled, invalid, 'aria-label': label })
  const limit = useLimit(maxLength)
  return (
    <InputPrimitive
      data-slot="input"
      type={type}
      {...props}
      {...control}
      {...(limit === undefined ? {} : { maxLength: limit })}
      className={cn(controlLook, 'h-control touch:h-touch', mono && 'font-mono', className)}
    />
  )
}
