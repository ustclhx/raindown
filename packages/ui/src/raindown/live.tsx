import type { ReactNode } from 'react'
import { cn } from '../cn.ts'
import { ButtonLink } from '../components/button.tsx'

/**
 * 等着的时候只换有变化的部分（脚本在 `live.ts`）。整页和 `src` 给的那一段都用这几个出：一个 `LiveMark`，
 * 几个 `LiveList`，每项一个 `LiveItem`，按 `name` 和 `id` 对上。
 */

/** 写明去哪里取、现在要不要接着看；不显示。 */
export const LiveMark = ({ src, on }: { src: string; on: boolean }) => (
  <div hidden data-live={src} data-live-on={on ? '' : undefined} />
)

/** 会变的一组。 */
export const LiveList = ({
  name,
  log = false,
  className,
  children,
}: {
  name: string
  /** 来了新的，读屏念出来。 */
  log?: boolean
  className?: string
  children: ReactNode
}) => (
  <div
    data-live-list={name}
    role={log ? 'log' : undefined}
    className={cn('flex min-w-0 flex-col', className)}
  >
    {children}
  </div>
)

/** 一起换的一项：越小，留着不动的越多。 */
export const LiveItem = ({ id, children }: { id: string; children: ReactNode }) => (
  <div data-live-item={id} className="flex min-w-0 flex-col">
    {children}
  </div>
)

/** 表单里的重发号：每次出页面都换，不算有变化。 */
export const OnceKey = ({ name, value }: { name: string; value: string }) => (
  <input type="hidden" name={name} value={value} data-once="" />
)

/**
 * 带着页面版本的链接：地址每次都换，不算有变化；看到的是最新的时，脚本把它也跟到最新。`id` 在一页里不重复。
 */
export const VersionLink = ({
  id,
  href,
  children,
}: {
  id: string
  href: string
  children: ReactNode
}) => (
  <ButtonLink href={href} size="sm" variant="ghost" data-once={id}>
    {children}
  </ButtonLink>
)

/** 自己看有没有新的；脚本正在定时看时收起。`href` 每次要不一样，不然浏览器不会重新打开。 */
export const LiveNow = ({ href, children }: { href: string; children: ReactNode }) => (
  <div className="polling:hidden" data-live-now="">
    <ButtonLink href={href} size="sm">
      {children}
    </ButtonLink>
  </div>
)

/**
 * 这一页的表单交到 `within` 下面时，把别的表单里写了没交的字一起带上（脚本在 `drafts.ts`）。要带的表单写
 * `data-keep`，是它的名字；没送达、留着给复制的那几份也带。
 */
export const DraftScope = ({ within }: { within: string }) => <div hidden data-carry={within} />
