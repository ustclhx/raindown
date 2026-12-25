/** @jsxImportSource react */
import { type AlertDialogProps, ConfirmFields } from '../components/alert-dialog.tsx'
import { Button } from '../components/button.tsx'
import { Disclosure } from '../components/disclosure.tsx'
import { type ControlProps, useControl } from '../components/field.tsx'
import type { SelectControlProps } from '../components/select.tsx'
import { Island } from '../island.tsx'

export interface SelectProps
  extends ControlProps,
    Pick<SelectControlProps, 'options' | 'defaultValue' | 'placeholder' | 'size'> {
  /** 只放布局类；默认占满一行。 */
  className?: string
}

/** 下拉。字段名和值与原生下拉一样；没有脚本时提交默认值。选项少、都要看得见时用 `RadioGroup`。 */
export function Select({
  options,
  defaultValue,
  placeholder,
  size,
  className,
  ...own
}: SelectProps) {
  return (
    <Island
      name="select"
      className={className}
      props={{ ...useControl(own), options, defaultValue, placeholder, size }}
    />
  )
}

/** 确认危险操作：点按钮弹出说明，确认后提交表单。没有脚本时按钮换成原地展开的同一份表单。 */
export function AlertDialog(props: AlertDialogProps) {
  const { action, fields, note, confirm, confirmVariant = 'danger' } = props
  return (
    <>
      <Island name="alert-dialog" props={props} />
      <noscript>
        <Disclosure summary={props.trigger}>
          <form method="post" action={action} className="flex flex-col items-start gap-3">
            {props.description ? (
              <p className="text-muted-foreground">{props.description}</p>
            ) : null}
            <ConfirmFields fields={fields} note={note} id={`inline-${note?.name ?? ''}`} />
            <Button variant={confirmVariant}>{confirm}</Button>
          </form>
        </Disclosure>
      </noscript>
    </>
  )
}
