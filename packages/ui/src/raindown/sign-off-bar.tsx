import type { ReactNode } from 'react'
import { Button } from '../components/button.tsx'
import { Field } from '../components/field.tsx'
import { Textarea } from '../components/textarea.tsx'

export interface SignOffBarProps {
  /** 签收提交到哪。 */
  action: string
  /** 退回提交到哪；同一个表单，备注框里的字就是退回的原因。 */
  returnAction: string
  /** 随表单提交的隐藏字段。 */
  fields?: Record<string, string>
  note: {
    name: string
    limit: number
    defaultValue?: string
    /** 上次提交时哪里没填对。 */
    error?: ReactNode
  }
  /** 签收前要另外勾选的（`Checkbox`），排在备注框上面。 */
  children?: ReactNode
}

/** 签收条：备注框、退回、签收。放进 `PageBody` 的 `footer`：桌面吸底，手机在底部栏上方。 */
export function SignOffBar({ action, returnAction, fields, note, children }: SignOffBarProps) {
  return (
    <form
      method="post"
      action={action}
      encType="multipart/form-data"
      data-form="sign-off"
      className="above-tabbar sticky z-10 flex flex-col gap-2 border-t border-border bg-background px-4 py-3 md:px-6"
    >
      {Object.entries(fields ?? {}).map(([name, value]) => (
        <input key={name} type="hidden" name={name} value={value} />
      ))}
      {children}
      <div className="flex max-w-detail flex-col gap-2 sm:flex-row sm:items-end">
        <Field
          id="sign-off-note"
          label={<span className="sr-only">备注，退回时写原因</span>}
          error={note.error}
          className="gap-0 sm:flex-1"
        >
          <Textarea
            name={note.name}
            rows={1}
            maxLength={note.limit}
            defaultValue={note.defaultValue}
            placeholder="备注（退回时写原因）"
          />
        </Field>
        <div className="flex gap-2">
          <Button formAction={returnAction} className="flex-1 sm:flex-none">
            退回
          </Button>
          <Button variant="primary" className="flex-1 sm:flex-none">
            签收
          </Button>
        </div>
      </div>
    </form>
  )
}
