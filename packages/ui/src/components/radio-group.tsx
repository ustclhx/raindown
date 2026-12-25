import { type ReactNode, useId } from 'react'
import { cn } from '../cn.ts'
import { type Marked, markAttribute } from '../marks.ts'
import { choiceMark, choiceRow } from './checkbox.tsx'
import { FieldError } from './field.tsx'

export interface RadioGroupProps {
  name: string
  /** 这一组在选什么。 */
  legend: ReactNode
  options: ({
    value: string
    label: ReactNode
    /** 选它会怎样；看名字就懂的不写。 */
    help?: ReactNode
    id?: string
    disabled?: boolean
  } & Marked)[]
  defaultValue?: string
  /** 没选或选错了，怎么改。 */
  error?: ReactNode
  required?: boolean
  disabled?: boolean
  className?: string
}

/** 几个里选一个，都要看得见时用（原生元素）；选项多的用 `Select`。 */
export function RadioGroup({
  name,
  legend,
  options,
  defaultValue,
  error,
  required,
  disabled,
  className,
}: RadioGroupProps) {
  const errorId = useId()
  return (
    <fieldset
      data-slot="radio-group"
      disabled={disabled}
      aria-describedby={error ? errorId : undefined}
      className={cn('flex min-w-0 flex-col gap-2 touch:gap-0', className)}
    >
      <legend className="mb-1.5 text-body font-medium">{legend}</legend>
      {options.map((o) => (
        <label key={o.value} className={choiceRow}>
          <input
            type="radio"
            name={name}
            value={o.value}
            id={o.id}
            defaultChecked={o.value === defaultValue}
            required={required}
            disabled={o.disabled}
            aria-invalid={error ? true : undefined}
            {...markAttribute(o.mark)}
            className={cn(choiceMark, 'rounded-full')}
          />
          <span className="flex flex-col">
            {o.label}
            {o.help ? <span className="text-note text-muted-foreground">{o.help}</span> : null}
          </span>
        </label>
      ))}
      {error ? <FieldError id={errorId}>{error}</FieldError> : null}
    </fieldset>
  )
}
