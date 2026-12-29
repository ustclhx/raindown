import { createElement } from 'react'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { UiProvider } from './components/provider.tsx'
import { followSelects, openDisclosures, showChosen, switchOptions } from './depends.ts'
import type { NativeElement } from './dom.ts'
import { keepDrafts } from './drafts.ts'
import { type LiveElement, startLive } from './live.ts'
import { type EnhancedPart, ISLANDS, type IslandProps } from './registry.ts'

interface Within {
  querySelectorAll(selector: string): Iterable<NativeElement>
}
declare const document: Within

const roots = new Map<NativeElement, Root>()

/** 接管一个部件。挂上之后才藏原生的；一开始就失败或后来出错，都退回原生的。 */
function enhance(host: NativeElement, index: number) {
  const part = ISLANDS[host.dataset.island as keyof IslandProps] as EnhancedPart<object> | undefined
  const native = host.querySelector('[data-island-native]')
  const target = host.querySelector('[data-island-root]')
  if (!part || !native || !target) return
  // 已经展开、可能正在填的，不打断；填过又收起的也不换，换了填的字就不见了。
  if (native.querySelector('details[open]')) return
  if ([...native.querySelectorAll('textarea')].some((note) => note.value !== '')) return
  const root = createRoot(target, {
    identifierPrefix: `island-${index}`,
    onUncaughtError: (error) => {
      host.removeAttribute('data-enhanced')
      console.error(error)
    },
  })
  roots.set(host, root)
  const props = { ...JSON.parse(host.dataset.props ?? '{}'), native }
  flushSync(() => root.render(createElement(UiProvider, null, createElement(part, props))))
  if (target.childElementCount > 0) host.setAttribute('data-enhanced', '')
}

/** 接管这里面每个标了 `data-island` 的部件；一个失败不影响别的。 */
let index = 0
function enhanceIn(within: Within) {
  for (const host of within.querySelectorAll('[data-island]')) {
    try {
      enhance(host, index++)
    } catch (error) {
      host.removeAttribute('data-enhanced')
      console.error(error)
    }
  }
}
function releaseIn(within: Within) {
  for (const host of within.querySelectorAll('[data-island]')) {
    roots.get(host)?.unmount()
    roots.delete(host)
  }
}

followSelects()
switchOptions()
showChosen()
openDisclosures()
keepDrafts()
// 先记下服务端给的样子，再接管。
startLive({
  enhance: (el: LiveElement) => enhanceIn(el as unknown as Within),
  release: (el: LiveElement) => releaseIn(el as unknown as Within),
})
enhanceIn(document)
