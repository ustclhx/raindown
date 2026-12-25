import { createContext, type ReactNode, useContext } from 'react'
import { cn } from '../cn.ts'
import { Label } from './label.tsx'

interface FieldState {
  id: string
  describedBy: string | undefined
  invalid: boolean
  required: boolean
  disabled: boolean
  limit: number | undefined
}

const FieldContext = createContext<FieldState | null>(null)

/** 控件自己写的属性；没写的从外面的 `Field` 取。 */
export interface ControlProps {
  /** 提交时的字段名。 */
  name: string
  /** 放在 `Field` 里时不用写。 */
  id?: string | undefined
  required?: boolean | undefined
  disabled?: boolean | undefined
  /** 填错了；放在 `Field` 里时由它的 `error` 决定。 */
  invalid?: boolean | undefined
  /** 不在 `Field` 里、旁边也没有文字标签时写。 */
  'aria-label'?: string | undefined
  /** 控件不在表单里面时，写表单的 id。 */
  form?: string | undefined
}

/** 合并控件自己的属性和外面 `Field` 给的。 */
export function useControl(props: ControlProps) {
  const field = useContext(FieldContext)
  const invalid = props.invalid ?? field?.invalid ?? false
  return {
    name: props.name,
    id: props.id ?? field?.id,
    required: props.required ?? field?.required ?? false,
    disabled: props.disabled ?? field?.disabled ?? false,
    'aria-label': props['aria-label'],
    form: props.form,
    'aria-describedby': field?.describedBy,
    'aria-invalid': invalid || undefined,
  }
}

/** 字数上限：控件自己写的优先，其次用 `Field` 的。 */
export const useLimit = (own: number | undefined) => useContext(FieldContext)?.limit ?? own

export interface FieldProps {
  /** 控件的 id，一页里不能重复。 */
  id: string
  label: ReactNode
  /** 说明怎么填；不用说明就能填对的不写。 */
  help?: ReactNode
  /** 哪里填错了、怎么改；有它时控件标成出错。 */
  error?: ReactNode
  /** 最多多少个字：写在说明后面，也限制输入。 */
  limit?: number
  required?: boolean
  disabled?: boolean
  className?: string
  /** 一个 `Input`、`Textarea` 或 `Select`；id、说明、出错都自动连上。 */
  children: ReactNode
}

/** 表单里的一项：标签、控件、说明、错误、字数上限。 */
export function Field({
  id,
  label,
  help,
  error,
  limit,
  required = false,
  disabled = false,
  className,
  children,
}: FieldProps) {
  const hasError = error !== undefined && error !== null && error !== false && error !== ''
  const hasHelp = Boolean(help) || limit !== undefined
  const describedBy =
    [hasError ? `${id}-error` : '', hasHelp ? `${id}-help` : ''].filter(Boolean).join(' ') ||
    undefined
  return (
    <FieldContext value={{ id, describedBy, invalid: hasError, required, disabled, limit }}>
      <div data-slot="field" className={cn('flex w-full min-w-0 flex-col gap-1.5', className)}>
        <Label htmlFor={id} disabled={disabled}>
          {label}
        </Label>
        {children}
        {hasError ? <FieldError id={`${id}-error`}>{error}</FieldError> : null}
        {hasHelp ? (
          <p id={`${id}-help`} className="text-note text-muted-foreground">
            {help}
            {limit === undefined ? null : `${help ? ' ' : ''}最多 ${limit} 个字`}
          </p>
        ) : null}
      </div>
    </FieldContext>
  )
}

/** 一项的错误说明。 */
export function FieldError({ id, children }: { id?: string; children: ReactNode }) {
  return (
    <p id={id} role="alert" className="text-note text-destructive">
      {children}
    </p>
  )
}
