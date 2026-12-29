/** `Select` 的 `dependsOn`：选项跟着同一个表单里另一个下拉变（见 `interactive.tsx`）。只动原生的下拉，看得见的那份跟着它变。 */

interface Group {
  hidden: boolean
  disabled: boolean
  dataset: { when?: string }
}
interface Option {
  value: string
  selected: boolean
  disabled: boolean
  parentElement: object | null
}
interface Select extends EventTarget {
  value: string
  dataset: { dependsOn?: string }
  selectedOptions: ArrayLike<Option>
  options: Iterable<Option>
  form: (EventTarget & { elements: { namedItem(name: string): Select | null } }) | null
  querySelectorAll(selector: string): Iterable<Group>
}
declare const document: { querySelectorAll(selector: string): Iterable<Select> }
declare const window: EventTarget

function follow(select: Select) {
  const source = select.form?.elements.namedItem(select.dataset.dependsOn ?? '')
  if (!source) return
  const sync = () => {
    const off = new Set<unknown>()
    for (const group of select.querySelectorAll('optgroup[data-when]')) {
      const match = group.dataset.when === source.value
      group.hidden = !match
      group.disabled = !match
      if (!match) off.add(group)
    }
    const chosen = select.selectedOptions[0]
    if (chosen && !off.has(chosen.parentElement)) return
    // 同一个值在列着的组里也有就换成那一个，没有就回到第一项。
    const left = [...select.options].filter((o) => !o.disabled && !off.has(o.parentElement))
    const next = left.find((o) => o.value === chosen?.value) ?? left[0]
    if (next) next.selected = true
    else select.value = ''
  }
  // 重置表单、后退时浏览器恢复上次选的，都是事件先到、值后变，也不发 change。
  const later = () => setTimeout(sync)
  source.addEventListener('change', sync)
  select.form?.addEventListener('reset', later)
  window.addEventListener('pageshow', later)
  sync()
}

export function followSelects() {
  for (const select of document.querySelectorAll('select[data-depends-on]')) {
    try {
      follow(select)
    } catch (error) {
      console.error(error)
    }
  }
}

interface Switched extends EventTarget {
  value: string
  selectedOptions: ArrayLike<{ disabled: boolean }>
  form: (EventTarget & { querySelector(selector: string): object | null }) | null
  querySelectorAll(selector: string): Iterable<{ disabled: boolean; dataset: { offWith?: string } }>
}

/** 选项的 `offWith`：同一张表单里勾着带那个记号的，它就选不了；正选着的空出来，不替人换成别的。 */
export function switchOptions() {
  const all = document.querySelectorAll('select:has(option[data-off-with])')
  for (const select of all as unknown as Iterable<Switched>) {
    const { form } = select
    if (!form) continue
    const sync = () => {
      for (const o of select.querySelectorAll('option[data-off-with]'))
        o.disabled = form.querySelector(`:checked[data-mark~="${o.dataset.offWith}"]`) !== null
      if (select.selectedOptions[0]?.disabled) select.value = ''
    }
    const later = () => setTimeout(sync)
    form.addEventListener('change', sync)
    form.addEventListener('reset', later)
    window.addEventListener('pageshow', later)
    sync()
  }
}

interface Details {
  open: boolean
  dataset: { openWith?: string }
  closest(
    selector: 'form',
  ): (EventTarget & { querySelector(selector: string): object | null }) | null
}

/** `Disclosure` 的 `openWith`：选中带那个记号的选项就展开；只展开，不替人收起。 */
export function openDisclosures() {
  for (const details of document.querySelectorAll(
    'details[data-open-with]',
  ) as unknown as Iterable<Details>) {
    const form = details.closest('form')
    form?.addEventListener('change', () => {
      if (form.querySelector(`:checked[data-mark~="${details.dataset.openWith}"]`))
        details.open = true
    })
  }
}

interface Shown {
  dataset: {
    chosenOf?: string
    chosenValue?: string
    chosenExcept?: string
    chosenFilled?: string
  }
  toggleAttribute(name: string, force: boolean): boolean
  closest(selector: 'form'): Select['form']
  querySelectorAll(selector: string): Iterable<{ type: string; checked?: boolean; value: string }>
}

/** `Chosen`：跟着同一张表单里那个下拉的所选值显示。 */
export function showChosen() {
  for (const el of document.querySelectorAll('[data-chosen-of]') as unknown as Iterable<Shown>) {
    const form = el.closest('form')
    if (!form) continue
    const sync = () => {
      const chosen = form.elements.namedItem(el.dataset.chosenOf ?? '')?.value
      const { chosenValue, chosenExcept, chosenFilled } = el.dataset
      const listed = (chosenExcept ?? chosenValue ?? '').split(' ').includes(String(chosen))
      const filled =
        chosenFilled !== undefined &&
        [
          ...el.querySelectorAll(
            chosenFilled
              .split(' ')
              .map((name) => `[name="${name}"]`)
              .join(),
          ),
        ].some((x) => (x.type === 'checkbox' ? x.checked === true : x.value.trim() !== ''))
      const on = chosenExcept === undefined ? listed : !listed || filled
      el.toggleAttribute('data-on', on)
    }
    // 别的下拉跟着变时（`dependsOn`）不发 change，等它们变完再看。
    const later = () => setTimeout(sync)
    form.addEventListener('change', later)
    form.addEventListener('reset', later)
    window.addEventListener('pageshow', later)
    sync()
  }
}
