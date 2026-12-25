import { ButtonLink, Disclosure, EmptyState, PageBody, type SiteSection } from '@raindown/ui'
import type { ReactNode } from 'react'
import { SitePage } from './shell.tsx'

/** 项目、数据源、日报、成效几页共用的小块（redesign-web-ui 2.3）。 */

type Data = { [name: `data-${string}`]: string | undefined }

/** 一块里面没有东西，或补一句说明。整页空着用 `EmptyState`。 */
export const Quiet = ({ children, ...data }: Data & { children: ReactNode }) => (
  <p {...data} className="text-body wrap-anywhere text-muted-foreground">
    {children}
  </p>
)

/** 原文：等宽，太宽时只让它自己横向滚动。 */
export const Raw = ({ children }: { children: string }) => (
  <pre className="overflow-x-auto rounded-control bg-muted p-3 font-mono text-note text-foreground">
    {children}
  </pre>
)

/** 先列前几条，其余收起来。`list` 把一段条目包成列表。 */
export const FirstFew = <T,>({
  items,
  show,
  unit,
  list,
}: {
  items: readonly T[]
  show: number
  /** 量词，如"条""件"。 */
  unit: string
  list: (part: readonly T[]) => ReactNode
}) => (
  <>
    {list(items.slice(0, show))}
    {items.length > show ? (
      <Disclosure summary={`再看 ${items.length - show} ${unit}`}>
        {list(items.slice(show))}
      </Disclosure>
    ) : null}
  </>
)

/** 一项的问题，给 `Field` 的 `error`；没有问题时为 undefined。 */
export const errorOf = (list: string[] | undefined): ReactNode =>
  list && list.length > 0
    ? list.map((p) => (
        <span key={p} className="block">
          {p}
        </span>
      ))
    : undefined

/** 要找的东西不在：写明没有什么，给一个能回去的地方。 */
export const MissingPage = ({
  current,
  title,
  code,
  what,
  children,
  href,
  go,
}: {
  current: SiteSection
  title: string
  /** 错误码，只放在 `data-error-code` 里。 */
  code: string
  /** 一句话：没有什么。 */
  what: string
  children?: ReactNode
  href: string
  /** 按钮上的字。 */
  go: string
}) => (
  <SitePage current={current} title={title}>
    <PageBody width="full">
      <EmptyState
        kind="error"
        title={what}
        data-error-code={code}
        action={<ButtonLink href={href}>{go}</ButtonLink>}
      >
        {children}
      </EmptyState>
    </PageBody>
  </SitePage>
)
