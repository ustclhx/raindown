import type { ReactNode } from 'react'
import type { DataAttributes } from './page.tsx'

export interface TextLinkProps extends DataAttributes {
  href: string
  /** 在新标签页打开，用于别的网站。 */
  external?: boolean
  children: ReactNode
}

/** 句子里的链接，带下划线。单独一个操作用 `ButtonLink`，整行能点的用 `ItemRow`、`TaskRow`。 */
export const TextLink = ({ external, children, ...props }: TextLinkProps) => (
  <a
    {...props}
    {...(external ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
    className="rounded-tag wrap-anywhere text-foreground underline underline-offset-2 focus-ring"
  >
    {children}
  </a>
)
