import { Select as SelectPrimitive } from '@base-ui/react/select'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { cn } from '../cn.ts'
import type { NativeElement, NativeSelectElement } from '../dom.ts'
import { CheckIcon, SelectIcon } from '../icons.tsx'
import { type Marked, markAttribute } from '../marks.ts'
import type { useControl } from './field.tsx'
import { controlLook } from './input.tsx'

export interface SelectOption extends Marked {
  /** 提交的值；"不指定"用空字符串。 */
  value: string
  label: string
  disabled?: boolean
}

export interface SelectGroup {
  /** 这一组的名字。 */
  label: string
  /** 下拉写了 `dependsOn` 时：那一项选中这个值，才列出这一组。 */
  when?: string | undefined
  options: SelectOption[]
}

type Size = 'default' | 'sm'
const look = (size: Size = 'default') =>
  cn(
    controlLook,
    'cursor-pointer text-left',
    size === 'sm' ? 'h-control-sm text-note touch:text-note' : 'h-control touch:h-touch',
  )

const isGroup = (o: SelectOption | SelectGroup): o is SelectGroup => 'options' in o
const option = (o: SelectOption) => (
  <option key={o.value} value={o.value} disabled={o.disabled} {...markAttribute(o.mark)}>
    {o.label}
  </option>
)

export interface NativeSelectProps extends ReturnType<typeof useControl> {
  options: (SelectOption | SelectGroup)[]
  defaultValue?: string | undefined
  placeholder?: string | undefined
  size?: Size | undefined
  dependsOn?: string | undefined
}

/** 服务端出的原生下拉。始终由它提交、校验、决定默认选中哪项。 */
export function NativeSelect({
  options,
  defaultValue,
  placeholder,
  size,
  dependsOn,
  ...control
}: NativeSelectProps) {
  return (
    <div className="relative">
      <select
        data-slot="select"
        {...control}
        defaultValue={defaultValue}
        data-depends-on={dependsOn}
        className={cn(look(size), 'appearance-none truncate pr-8')}
      >
        {placeholder === undefined ? null : (
          <option value="" hidden={control.required} data-placeholder="">
            {placeholder}
          </option>
        )}
        {options.map((o) =>
          isGroup(o) ? (
            <optgroup key={o.when ?? o.label} label={o.label} data-when={o.when}>
              {o.options.map(option)}
            </optgroup>
          ) : (
            option(o)
          ),
        )}
      </select>
      <span className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-icon">
        <SelectIcon />
      </span>
    </div>
  )
}

interface Item {
  /** 第几项：值可以重复，也可以是空的，位置不会。 */
  value: number
  label: string
  disabled: boolean
  placeholder: boolean
  group: string | undefined
}

/** 照原生下拉现在的样子读：别的脚本改了选项、停用或选中，这里跟着变。 */
function read(select: NativeSelectElement) {
  const items: Item[] = []
  let selected: Item | undefined
  let index = 0
  for (const o of select.options) {
    const group = o.parentElement?.tagName === 'OPTGROUP' ? o.parentElement : undefined
    const item = {
      value: index,
      label: o.text,
      disabled: o.disabled || group?.disabled === true,
      placeholder: o.dataset.placeholder !== undefined,
      group: group?.label,
    }
    if (index === select.selectedIndex) selected = item
    if (!o.hidden && !group?.hidden) items.push(item)
    index++
  }
  return { items, selected, disabled: select.matches(':disabled') }
}

/** 相邻的同一组放在一起；不分组的各自单独。 */
function grouped(items: Item[]) {
  const out: { label: string | undefined; items: Item[] }[] = []
  for (const item of items) {
    const last = out.at(-1)
    if (last && last.label === item.group) last.items.push(item)
    else out.push({ label: item.group, items: [item] })
  }
  return out
}

function SelectItem({ value, label, disabled }: Item) {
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

declare const window: EventTarget
declare const document: { activeElement: unknown }
declare const MutationObserver: new (
  callback: () => void,
) => { observe(target: unknown, options: object): void; disconnect(): void }

export interface SelectControlProps {
  size?: Size | undefined
}

/** 浏览器里接管后显示的那一份：只管显示和选择，选中什么写回原生下拉。 */
export function SelectControl({ size, native }: SelectControlProps & { native: NativeElement }) {
  const select = native.querySelector('select') as unknown as NativeSelectElement
  const trigger = useRef<HTMLButtonElement>(null)
  const [state, setState] = useState(() => read(select))
  const [missing, setMissing] = useState(false)
  const { items, selected, disabled } = state

  useLayoutEffect(() => {
    const sync = () => {
      setState(read(select))
      if (select.validity.valid) setMissing(false)
    }
    // 重置表单时，事件先到，值后变。
    const later = () => setTimeout(sync)
    const focus = () => (trigger.current as unknown as { focus(): void } | null)?.focus()
    const invalid = () => setMissing(true)
    const { form, tabIndex } = select
    const observer = new MutationObserver(sync)
    // 卸载时和接管到一半出错时都用它，让原生的恢复原样。
    const undo = () => {
      observer.disconnect()
      window.removeEventListener('pageshow', later)
      form?.removeEventListener('reset', later)
      select.removeEventListener('focus', focus)
      select.removeEventListener('invalid', invalid)
      select.removeEventListener('change', sync)
      select.removeAttribute('aria-hidden')
      select.tabIndex = tabIndex
    }
    try {
      select.tabIndex = -1
      select.setAttribute('aria-hidden', 'true')
      select.addEventListener('change', sync)
      select.addEventListener('invalid', invalid)
      // 点标签、浏览器提示必填时焦点会落到原生的上，转给看得见的。
      select.addEventListener('focus', focus)
      form?.addEventListener('reset', later)
      // 后退、刷新时浏览器会恢复上次选的，不发 change。
      window.addEventListener('pageshow', later)
      observer.observe(select, { attributes: true, childList: true, subtree: true })
      // 接管前焦点就在原生的上，等不到 focus 事件。
      if (document.activeElement === select) focus()
    } catch (error) {
      undo()
      throw error
    }
    return undo
  }, [select])

  // 名字取自原生下拉的标签。
  const [labelledBy, setLabelledBy] = useState<string>()
  useEffect(() => {
    const labels = [...select.labels]
    labels.forEach((label, i) => {
      label.id ||= `${select.id}-label${i || ''}`
    })
    if (labels.length > 0) setLabelledBy(labels.map((label) => label.id).join(' '))
  }, [select])

  const choose = (index: number | null) => {
    if (index === null || index === select.selectedIndex) return
    select.selectedIndex = index
    select.dispatchEvent(new Event('input', { bubbles: true }))
    select.dispatchEvent(new Event('change', { bubbles: true }))
  }

  return (
    <SelectPrimitive.Root
      items={selected && !items.includes(selected) ? [selected, ...items] : items}
      value={selected?.value ?? null}
      onValueChange={choose}
      onOpenChange={(open) => {
        if (open) setState(read(select))
      }}
      disabled={disabled}
    >
      <SelectPrimitive.Trigger
        ref={trigger}
        aria-label={select.getAttribute('aria-label') ?? undefined}
        aria-labelledby={labelledBy}
        aria-describedby={select.getAttribute('aria-describedby') ?? undefined}
        aria-required={select.required || undefined}
        aria-invalid={missing || select.getAttribute('aria-invalid') === 'true' || undefined}
        className={cn(
          look(size),
          'flex items-center justify-between gap-2',
          size === 'sm' && 'touch-target',
        )}
      >
        <SelectPrimitive.Value
          className={cn('min-w-0 truncate', selected?.placeholder && 'text-muted-foreground')}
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
              {grouped(items).map(({ label, items: group }) =>
                label === undefined ? (
                  group.map((i) => <SelectItem key={i.value} {...i} />)
                ) : (
                  <SelectPrimitive.Group key={group[0]?.value}>
                    <SelectPrimitive.GroupLabel className="px-2 py-1.5 text-note text-muted-foreground">
                      {label}
                    </SelectPrimitive.GroupLabel>
                    {group.map((i) => (
                      <SelectItem key={i.value} {...i} />
                    ))}
                  </SelectPrimitive.Group>
                ),
              )}
            </SelectPrimitive.List>
          </SelectPrimitive.Popup>
        </SelectPrimitive.Positioner>
      </SelectPrimitive.Portal>
    </SelectPrimitive.Root>
  )
}
