/** @jsxImportSource react */
import { type ComponentType, useId } from 'react'
import { renderToString } from 'react-dom/server'
import { UiProvider } from './components/provider.tsx'
import { ISLANDS, type IslandProps } from './registry.ts'

export interface IslandElementProps<K extends keyof IslandProps> {
  name: K
  props: IslandProps[K]
  className?: string | undefined
}

/**
 * 标出要在浏览器里接管的部件：服务端先出完整内容，`client.ts` 再接管。
 * 页面不直接用它，用已经包好的 `Select`、`AlertDialog`。
 */
export function Island<K extends keyof IslandProps>(props: IslandElementProps<K>) {
  return <Host {...props} id={useId()} />
}

/** 编号先在外层取好：里面另起一次渲染，之后不能再用 hooks。 */
function Host<K extends keyof IslandProps>({
  name,
  props,
  className,
  id,
}: IslandElementProps<K> & { id: string }) {
  const Part = ISLANDS[name] as ComponentType<object>
  const html = renderToString(
    <UiProvider>
      <Part {...props} />
    </UiProvider>,
    { identifierPrefix: id },
  )
    // 内容安全策略会拦下行内样式并在控制台报错；隐藏输入框改由 theme.css 藏。文字里的引号已转义，不会误删。
    .replace(/ style="[^"]*"/g, '')
  return (
    <div
      data-island={name}
      data-island-id={id}
      data-props={JSON.stringify(props)}
      className={className}
      // biome-ignore lint/security/noDangerouslySetInnerHtml: React 自己刚输出的内容，已转义
      dangerouslySetInnerHTML={{ __html: html }}
    />
  )
}
