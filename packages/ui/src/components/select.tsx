/** @jsxImportSource react */
import { Select as SelectPrimitive } from '@base-ui/react/select'
import { cn } from '../cn.ts'
import { CheckIcon, SelectIcon } from '../icons.tsx'
import { controlLook } from './input.tsx'

export interface SelectOption {
  /** 提交的值；"不指定"用空字符串。 */
  value: string
  label: string
  disabled?: boolean
}

export interface SelectGroup {
  /** 这一组的名字。 */
  label: string
  options: SelectOption[]
}

/** 浏览器里接管的那一份；页面用 `@raindown/ui` 导出的 `Select`。 */
export interface SelectControlProps {
  name: string
  options: (SelectOption | SelectGroup)[]
  defaultValue?: string | undefined
  /** 还没选时显示的字；给了它又没有默认值时，一开始是空的。 */
  placeholder?: string | undefined
  size?: 'default' | 'sm' | undefined
  id?: string | undefined
  required?: boolean | undefined
  disabled?: boolean | undefined
  className?: string | undefined
  'aria-label'?: string | undefined
  'aria-describedby'?: string | undefined
  'aria-invalid'?: boolean | undefined
}

const isGroup = (o: SelectOption | SelectGroup): o is SelectGroup => 'options' in o

function SelectItem({ value, label, disabled = false }: SelectOption) {
  return (
    <SelectPrimitive.Item
      value={value}
      disabled={disabled}
      className="flex min-h-control cursor-default items-center gap-2 rounded-tag px-2 py-1.5 text-body outline-none select-none data-disabled:opacity-50 data-highlighted:bg-accent touch:min-h-touch"
    >
      <SelectPrimitive.ItemText className="min-w-0 flex-1 wrap-anywhere">
        {label}
      </SelectPrimitive.ItemText>
      <span className="flex w-4 shrink-0">
        <SelectPrimitive.ItemIndicator>
          <CheckIcon />
        </SelectPrimitive.ItemIndicator>
      </span>
    </SelectPrimitive.Item>
  )
}

export function SelectControl({
  name,
  options,
  defaultValue,
  placeholder,
  size = 'default',
  id,
  required = false,
  disabled = false,
  className,
  ...aria
}: SelectControlProps) {
  const items = options.flatMap((o) => (isGroup(o) ? o.options : [o]))
  // 与原生下拉一样：没写默认值就是第一项，除非写了占位的字。
  const initial = defaultValue ?? (placeholder === undefined ? items[0]?.value : undefined) ?? null
  return (
    <SelectPrimitive.Root
      name={name}
      items={items}
      defaultValue={initial}
      required={required}
      disabled={disabled}
    >
      <SelectPrimitive.Trigger
        data-slot="select"
        {...(id === undefined ? {} : { id })}
        {...aria}
        className={cn(
          controlLook,
          'flex cursor-pointer items-center justify-between gap-2 text-left data-placeholder:text-muted-foreground',
          size === 'sm'
            ? 'h-control-sm text-note touch-target touch:text-note'
            : 'h-control touch:h-touch',
          className,
        )}
      >
        <SelectPrimitive.Value
          className="min-w-0 truncate"
          {...(placeholder === undefined ? {} : { placeholder })}
        />
        <SelectPrimitive.Icon className="flex text-icon">
          <SelectIcon />
        </SelectPrimitive.Icon>
      </SelectPrimitive.Trigger>
      <SelectPrimitive.Portal>
        <SelectPrimitive.Positioner
          alignItemWithTrigger={false}
          align="start"
          sideOffset={4}
          collisionPadding={8}
          className="z-50"
        >
          <SelectPrimitive.Popup className="select-popup overflow-y-auto rounded-control bg-card p-1 text-foreground shadow-popup outline-none">
            <SelectPrimitive.List>
              {options.map((o) =>
                isGroup(o) ? (
                  <SelectPrimitive.Group key={o.label}>
                    <SelectPrimitive.GroupLabel className="px-2 py-1.5 text-note text-muted-foreground">
                      {o.label}
                    </SelectPrimitive.GroupLabel>
                    {o.options.map((i) => (
                      <SelectItem key={i.value} {...i} />
                    ))}
                  </SelectPrimitive.Group>
                ) : (
                  <SelectItem key={o.value} {...o} />
                ),
              )}
            </SelectPrimitive.List>
          </SelectPrimitive.Popup>
        </SelectPrimitive.Positioner>
      </SelectPrimitive.Portal>
    </SelectPrimitive.Root>
  )
}
