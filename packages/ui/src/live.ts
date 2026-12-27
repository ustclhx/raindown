/**
 * 等回话时只换有变化的部分（见 `raindown/live.tsx`）：每 5 秒取一次服务端出的同一段，一项一项对，没变的不碰，
 * 正在填、正选着字的先留着。没有脚本时页面上有一个链接可以自己看。
 */

const EVERY_MS = 5000
/** 离底部这么近算停在最下面：来了新的就跟着往下。 */
const NEAR_END = 160

interface Node {
  isEqualNode(other: Node): boolean
}
interface Control {
  value: string
  defaultValue: string
  checked: boolean
  defaultChecked: boolean
  selectedIndex: number
  options: Iterable<{ defaultSelected: boolean }>
}
export interface LiveElement extends Node {
  dataset: Record<string, string | undefined>
  children: Iterable<LiveElement>
  firstElementChild: LiveElement | null
  nextElementSibling: LiveElement | null
  textContent: string | null
  open: boolean
  cloneNode(deep: boolean): LiveElement
  contains(other: unknown): boolean
  matches(selector: string): boolean
  querySelector(selector: string): LiveElement | null
  querySelectorAll(selector: string): Iterable<LiveElement>
  getAttribute(name: string): string | null
  setAttribute(name: string, value: string): void
  removeAttribute(name: string): void
  toggleAttribute(name: string, on: boolean): void
  hasAttribute(name: string): boolean
  insertBefore(node: LiveElement, before: LiveElement | null): void
  replaceWith(node: LiveElement): void
  remove(): void
  focus(): void
}
interface Page {
  querySelector(selector: string): LiveElement | null
  querySelectorAll(selector: string): Iterable<LiveElement>
}
declare const document: Page & {
  activeElement: LiveElement | null
  documentElement: LiveElement & { scrollHeight: number; scrollTop: number; clientHeight: number }
  importNode(node: LiveElement, deep: boolean): LiveElement
  addEventListener(
    type: 'click',
    listener: (e: { target: { closest(s: string): unknown }; preventDefault(): void }) => void,
  ): void
}
declare const window: {
  getSelection(): {
    isCollapsed: boolean
    containsNode(node: LiveElement, partly: boolean): boolean
  } | null
  scrollTo(x: number, y: number): void
}
declare const DOMParser: new () => { parseFromString(html: string, type: 'text/html'): Page }

export interface LiveOptions {
  /** 接管新放进来的部件。 */
  enhance(root: LiveElement): void
  /** 拿走之前收拾好。 */
  release(root: LiveElement): void
}

/** 记下服务端给的样子，用来比有没有变；每次出页面都换的（`data-once`）不算。 */
function record(el: LiveElement): LiveElement {
  const copy = el.cloneNode(true)
  for (const once of copy.querySelectorAll('[data-once], [data-live-now] a'))
    for (const name of ['value', 'href']) once.removeAttribute(name)
  return copy
}

/** 填过、还没交的。 */
function filled(el: LiveElement): boolean {
  for (const field of el.querySelectorAll('textarea, input, select')) {
    const f = field as unknown as Control
    // 没送达、由服务端填回来的，和刚打的一样：清空或交掉之前都留着。
    if (field.matches('[data-draft] :is(textarea, select)')) {
      if (f.value !== '') return true
    } else if (field.matches('select')) {
      const first = [...f.options].findIndex((o) => o.defaultSelected)
      if (f.selectedIndex !== Math.max(0, first)) return true
    } else if (field.matches('[type=checkbox], [type=radio]')) {
      if (f.checked !== f.defaultChecked) return true
    } else if (!field.matches('[type=hidden]') && f.value !== f.defaultValue) return true
  }
  return false
}

/** 正在用的先不动：正在填、下拉或弹窗开着、选着里面的字。 */
function busy(el: LiveElement): boolean {
  const at = document.activeElement
  if (at?.matches('input, textarea, select') && el.contains(at)) return true
  if (el.querySelector('[data-popup-open], [aria-expanded="true"]')) return true
  const chosen = window.getSelection()
  if (chosen && !chosen.isCollapsed && chosen.containsNode(el, true)) return true
  return filled(el)
}

/** 换成新的一份之前，把展开的和键盘停在哪照搬过去。 */
function carry(from: LiveElement, was: LiveElement, to: LiveElement): (() => void) | null {
  const folds = (el: LiveElement) =>
    new Map(
      [...el.querySelectorAll('details')].map((d) => [
        d.querySelector('summary')?.textContent ?? '',
        d,
      ]),
    )
  const [before, after] = [folds(was), folds(to)]
  for (const [name, fold] of folds(from)) {
    const next = after.get(name)
    if (next && fold.open !== before.get(name)?.open) next.open = fold.open
  }
  const at = document.activeElement
  if (!at || !from.contains(at)) return null
  const same = [...from.querySelectorAll('a, button, summary')].indexOf(at)
  return () => [...to.querySelectorAll('a, button, summary')][same]?.focus()
}

/** 没换掉的那几项里，带着页面版本的链接跟到最新：看到的已经是最新的了。 */
function follow(page: Page, next: Page) {
  const links = (from: Page) => {
    const all = [...from.querySelectorAll('[data-live-item] a[data-once]')]
    return new Map(all.map((a) => [a.getAttribute('data-once'), a]))
  }
  const fresh = links(next)
  for (const [id, a] of links(page)) {
    const href = fresh.get(id)?.getAttribute('href')
    if (href) a.setAttribute('href', href)
  }
}

export function startLive({ enhance, release }: LiveOptions) {
  const root = document.querySelector('[data-live]')
  if (!root) return
  /** 每一项上次从服务端拿到的样子。 */
  const seen = new WeakMap<LiveElement, LiveElement>()
  for (const item of document.querySelectorAll('[data-live-item]')) seen.set(item, record(item))
  let timer: ReturnType<typeof setTimeout> | undefined
  let asking = false
  /** 取不到了（要重新登录、对话删了）：链接照平常那样打开，才看得到原因。 */
  let lost = false

  /** 把一组对成新的，返回有没有变、有没有先留着没换的。 */
  const merge = (list: LiveElement, fresh: LiveElement) => {
    const wanted = [...fresh.children]
    const keys = new Set(wanted.map((el) => el.dataset.liveItem))
    const have = new Map([...list.children].map((el) => [el.dataset.liveItem, el]))
    let changed = false
    let held = false
    const added: LiveElement[] = []
    const put = (el: LiveElement): LiveElement => {
      const made = document.importNode(el, true)
      seen.set(made, record(el))
      added.push(made)
      changed = true
      return made
    }
    for (const [key, el] of have) {
      if (keys.has(key)) continue
      if (busy(el)) {
        held = true
        continue
      }
      release(el)
      el.remove()
      changed = true
    }
    let at = list.firstElementChild
    for (const want of wanted) {
      while (at && !keys.has(at.dataset.liveItem)) at = at.nextElementSibling
      let el = have.get(want.dataset.liveItem)
      if (!el) {
        list.insertBefore(put(want), at)
        continue
      }
      const was = seen.get(el)
      if (!was?.isEqualNode(record(want))) {
        if (busy(el)) held = true
        else {
          const made = put(want)
          const refocus = was ? carry(el, was, made) : null
          if (at === el) at = made
          release(el)
          el.replaceWith(made)
          refocus?.()
          el = made
        }
      }
      if (at === el) at = el.nextElementSibling
      else list.insertBefore(el, at)
    }
    for (const el of added) enhance(el)
    return { changed, held }
  }

  const later = (on: boolean) => {
    document.documentElement.toggleAttribute('data-live-polling', on)
    clearTimeout(timer)
    timer = on ? setTimeout(look, EVERY_MS) : undefined
  }

  const look = async () => {
    if (asking) return
    asking = true
    let on = true
    try {
      const res = await fetch(root.dataset.live ?? '')
      const next = new DOMParser().parseFromString(await res.text(), 'text/html')
      const marker = next.querySelector('[data-live]')
      // 要重新登录、对话删了：不再自己看，露出链接，点了就看得到原因。
      if (!res.ok || !marker) {
        lost = true
        later(false)
        return
      }
      const { scrollHeight, scrollTop, clientHeight } = document.documentElement
      const atEnd = scrollHeight - scrollTop - clientHeight < NEAR_END
      let changed = false
      let held = false
      on = marker.hasAttribute('data-live-on')
      for (const list of document.querySelectorAll('[data-live-list]')) {
        const fresh = next.querySelector(`[data-live-list="${list.dataset.liveList}"]`)
        if (!fresh) continue
        const r = merge(list, fresh)
        changed ||= r.changed
        held ||= r.held
      }
      on ||= held
      if (!held) follow(document, next)
      if (changed && atEnd) window.scrollTo(0, document.documentElement.scrollHeight)
      later(on)
    } catch (error) {
      // 一时连不上：过会儿再看。
      console.warn(error)
      later(on)
    } finally {
      asking = false
    }
  }

  document.addEventListener('click', (e) => {
    if (lost || !e.target.closest('[data-live-now]')) return
    e.preventDefault()
    look()
  })
  later(root.hasAttribute('data-live-on'))
}
