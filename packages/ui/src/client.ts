import { type ComponentType, createElement } from 'react'
import { hydrateRoot } from 'react-dom/client'
import { UiProvider } from './components/provider.tsx'
import { ISLANDS, type IslandProps } from './registry.ts'

/** 只声明用到的这一点：引入整套浏览器类型会改变全仓库里 `fetch` 等的类型。 */
declare const document: {
  querySelectorAll(
    selector: string,
  ): Iterable<Element & { dataset: Record<string, string | undefined> }>
}

/** 浏览器里的入口：接管页面上每个标了 `data-island` 的部件。 */
for (const el of document.querySelectorAll('[data-island]')) {
  const part = ISLANDS[el.dataset.island as keyof IslandProps] as ComponentType<object> | undefined
  if (!part) continue
  hydrateRoot(
    el,
    createElement(UiProvider, null, createElement(part, JSON.parse(el.dataset.props ?? '{}'))),
    { identifierPrefix: el.dataset.islandId ?? '' },
  )
}
