import { type AlertDialogProps, ConfirmDisclosure } from '../components/alert-dialog.tsx'
import { type ControlProps, useControl } from '../components/field.tsx'
import { NativeSelect, type NativeSelectProps } from '../components/select.tsx'
import { Island } from '../island.tsx'

export interface SelectProps
  extends ControlProps,
    Pick<NativeSelectProps, 'options' | 'defaultValue' | 'size'> {
  /** 还没选时显示的字；给了它又没有默认值时，提交的是空字符串。必填时它不算选了。 */
  placeholder?: string | undefined
  /**
   * 同一个表单里另一个下拉的 `name`：它选中什么，这里就只列 `when` 是那个值的组，没写 `when` 的一直列着。
   * 没有脚本时各组都列着，选得对不对由服务端核对。
   */
  dependsOn?: string | undefined
  /** 只放布局类；默认占满一行。 */
  className?: string
}

/** 下拉。提交、校验、默认选中哪项都和原生下拉一样，没有脚本时就是原生下拉。选项少、都要看得见时用 `RadioGroup`。 */
export function Select({
  options,
  defaultValue,
  placeholder,
  size,
  dependsOn,
  className,
  ...own
}: SelectProps) {
  return (
    <Island name="select" props={{ size }} native="covered" className={className}>
      <NativeSelect
        {...useControl(own)}
        options={options}
        defaultValue={defaultValue}
        placeholder={placeholder}
        size={size}
        dependsOn={dependsOn}
      />
    </Island>
  )
}

/** 确认危险操作：点按钮弹出说明，确认后提交表单。没有脚本时在原地展开同一份表单。自带表单，不能放进别的表单里。 */
export function AlertDialog(props: AlertDialogProps) {
  return (
    <Island name="alert-dialog" props={props} native="hidden" className="w-fit max-w-full">
      <ConfirmDisclosure {...props} />
    </Island>
  )
}
