/**
 * 浏览器里的几样东西，只声明用到的部分：引入整套浏览器类型会改变全仓库里 `fetch` 等的类型。
 */
export interface NativeOption {
  text: string
  disabled: boolean
  hidden: boolean
  dataset: Record<string, string | undefined>
  parentElement: { tagName: string; label?: string; disabled?: boolean; hidden: boolean } | null
}

export interface NativeSelectElement extends EventTarget {
  id: string
  options: Iterable<NativeOption>
  selectedIndex: number
  tabIndex: number
  required: boolean
  validity: { valid: boolean }
  form: EventTarget | null
  labels: Iterable<{ id: string }>
  matches(selector: string): boolean
  getAttribute(name: string): string | null
  setAttribute(name: string, value: string): void
  removeAttribute(name: string): void
}

export interface NativeElement extends Element {
  dataset: Record<string, string | undefined>
  childElementCount: number
  open?: boolean
  textContent: string | null
  closest(selector: string): NativeElement | null
  querySelector(selector: string): NativeElement | null
  querySelectorAll(selector: 'textarea'): Iterable<{ value: string }>
  setAttribute(name: string, value: string): void
  removeAttribute(name: string): void
}
