import { AlertDialog as AlertDialogPrimitive } from '@base-ui/react/alert-dialog'
import { useId } from 'react'
import { cn } from '../cn.ts'
import { Button, type ButtonSize, type ButtonVariant, buttonLook } from './button.tsx'
import { Field } from './field.tsx'
import { Textarea } from './textarea.tsx'

export interface ConfirmFormProps {
  /** 确认后提交到哪。 */
  action: string
  /** 随表单提交的隐藏字段。 */
  fields?: Record<string, string> | undefined
  /** 要一并填的一段话，如退回的原因。 */
  note?:
    | {
        name: string
        label: string
        help?: string
        required?: boolean
        limit?: number
      }
    | undefined
  /** 确认按钮上的字，写清会发生什么，如"取消这张任务"。 */
  confirm: string
  /** 确认按钮的外观，默认危险。 */
  confirmVariant?: ButtonVariant | undefined
}

export interface AlertDialogProps extends ConfirmFormProps {
  /** 打开弹窗的按钮上的字。 */
  trigger: string
  triggerVariant?: ButtonVariant | undefined
  triggerSize?: ButtonSize | undefined
  /** 问的是什么，如"取消这张任务？"。 */
  title: string
  /** 确认之后会怎样、能不能恢复。 */
  description?: string | undefined
  /** 不做了的按钮，默认"返回"。 */
  cancel?: string | undefined
}

/** 表单里要提交的字段：弹窗和原地展开的那一份都用它。 */
function ConfirmFields({ fields, note }: Pick<ConfirmFormProps, 'fields' | 'note'>) {
  const id = useId()
  return (
    <>
      {Object.entries(fields ?? {}).map(([name, value]) => (
        <input key={name} type="hidden" name={name} value={value} />
      ))}
      {note ? (
        <Field
          id={id}
          label={note.label}
          help={note.help}
          required={note.required ?? false}
          {...(note.limit === undefined ? {} : { limit: note.limit })}
        >
          <Textarea name={note.name} />
        </Field>
      ) : null}
    </>
  )
}

/** 服务端出的原生版本：按钮一样，点开后在原地展开说明和表单。 */
export function ConfirmDisclosure({
  trigger,
  triggerVariant = 'outline',
  triggerSize = 'default',
  description,
  action,
  fields,
  note,
  confirm,
  confirmVariant = 'danger',
}: AlertDialogProps) {
  return (
    <details>
      <summary className={cn(buttonLook(triggerVariant, triggerSize), 'no-marker')}>
        {trigger}
      </summary>
      <form
        method="post"
        action={action}
        encType="multipart/form-data"
        className="flex flex-col items-start gap-3 pt-3"
      >
        {description ? <p className="text-body text-muted-foreground">{description}</p> : null}
        <ConfirmFields fields={fields} note={note} />
        <Button variant={confirmVariant}>{confirm}</Button>
      </form>
    </details>
  )
}

/** 浏览器里接管后显示的那一份；页面用 `@raindown/ui` 导出的 `AlertDialog`。 */
export function AlertDialogControl({
  trigger,
  triggerVariant = 'outline',
  triggerSize = 'default',
  title,
  description,
  cancel = '返回',
  action,
  fields,
  note,
  confirm,
  confirmVariant = 'danger',
}: AlertDialogProps) {
  return (
    <AlertDialogPrimitive.Root>
      <AlertDialogPrimitive.Trigger
        render={
          <Button type="button" variant={triggerVariant} size={triggerSize}>
            {trigger}
          </Button>
        }
      />
      <AlertDialogPrimitive.Portal>
        <AlertDialogPrimitive.Backdrop className="fixed inset-0 z-50 bg-overlay" />
        <AlertDialogPrimitive.Viewport className="fixed inset-0 z-50 flex items-center justify-center overflow-y-auto p-4">
          <AlertDialogPrimitive.Popup className="m-auto w-full max-w-dialog rounded-card bg-card p-6 text-foreground shadow-popup outline-none">
            <form
              method="post"
              action={action}
              encType="multipart/form-data"
              className="flex flex-col gap-4"
            >
              <div className="flex flex-col gap-2">
                <AlertDialogPrimitive.Title className="text-section font-semibold">
                  {title}
                </AlertDialogPrimitive.Title>
                {description ? (
                  <AlertDialogPrimitive.Description className="text-body text-muted-foreground">
                    {description}
                  </AlertDialogPrimitive.Description>
                ) : null}
              </div>
              <ConfirmFields fields={fields} note={note} />
              <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
                <AlertDialogPrimitive.Close render={<Button type="button">{cancel}</Button>} />
                <Button variant={confirmVariant}>{confirm}</Button>
              </div>
            </form>
          </AlertDialogPrimitive.Popup>
        </AlertDialogPrimitive.Viewport>
      </AlertDialogPrimitive.Portal>
    </AlertDialogPrimitive.Root>
  )
}
