import type { ReactNode } from 'react'
import { Button } from '../components/button.tsx'
import { Field } from '../components/field.tsx'
import { Textarea } from '../components/textarea.tsx'

interface SignOffBarBase {
  /** 表单的 id：页面别处的控件用 `form` 写上它，就随这张表单一起提交。 */
  id?: string
  /** 主按钮上的字，缺省"签收"；知识审阅和建议写"批准"。 */
  submitLabel?: string
  /** 另一个按钮上的字，缺省"退回"；知识审阅和建议写"驳回"。 */
  returnLabel?: string
  /** 随表单提交的隐藏字段。 */
  fields?: Record<string, string>
  /** 备注框。两个按钮共用它，提交的字段名固定是 `_note`。 */
  note: {
    limit: number
    /** 框里的提示字，也是读屏念的名称，后面自动接上最多几个字。缺省"备注（退回时写原因）"。 */
    placeholder?: string
    defaultValue?: string
    /** 上次提交时哪里没填对。 */
    error?: ReactNode
  }
  /** 这张表单叫什么：写了没交的字按它带回来（见 `DraftScope`）。 */
  keep?: string
  /** 签收前要另外勾选的（`Checkbox`），排在备注框上面。 */
  children?: ReactNode
}

/** 两个地址至少给一个；没给的那一侧不显示按钮。 */
export type SignOffBarProps = SignOffBarBase &
  (
    | {
        /** 主按钮（签收）提交到哪。 */
        action: string
        /** 另一个按钮（退回）提交到哪；同一个表单，备注框里的字就是退回的原因。 */
        returnAction?: string
      }
    | { action?: undefined; returnAction: string }
  )

/** 签收条：备注框、退回、签收。放进 `PageBody` 的 `footer`：桌面吸底，手机在底部栏上方。 */
export function SignOffBar({
  id,
  action,
  returnAction,
  submitLabel = '签收',
  returnLabel = '退回',
  fields,
  note,
  keep,
  children,
}: SignOffBarProps) {
  const hint = `${note.placeholder ?? '备注（退回时写原因）'}，最多 ${note.limit} 字`
  return (
    <form
      id={id}
      method="post"
      action={action ?? returnAction}
      encType="multipart/form-data"
      data-form="sign-off"
      data-keep={keep}
      className="above-tabbar sticky z-10 border-t border-border bg-background"
    >
      {Object.entries(fields ?? {}).map(([name, value]) => (
        <input key={name} type="hidden" name={name} value={value} />
      ))}
      {/* 宽度和边距与 `PageBody` 的正文一样，两边对齐。 */}
      <div className="flex w-full max-w-detail flex-col gap-2 px-4 py-3 md:px-6">
        {children}
        <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
          <Field
            id="sign-off-note"
            label={<span className="sr-only">{hint}</span>}
            error={note.error}
            className="gap-0 sm:flex-1"
          >
            <Textarea
              name="_note"
              rows={1}
              maxLength={note.limit}
              defaultValue={note.defaultValue}
              placeholder={hint}
            />
          </Field>
          <div className="flex gap-2">
            {returnAction === undefined ? null : (
              <Button formAction={returnAction} className="flex-1 sm:flex-none">
                {returnLabel}
              </Button>
            )}
            {action === undefined ? null : (
              <Button variant="primary" className="flex-1 sm:flex-none">
                {submitLabel}
              </Button>
            )}
          </div>
        </div>
      </div>
    </form>
  )
}
