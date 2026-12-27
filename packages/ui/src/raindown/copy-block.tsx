import type { ReactNode } from 'react'
import { cn } from '../cn.ts'
import { Island } from '../island.tsx'
import type { DataAttributes } from './page.tsx'

export interface CopyBlockProps extends DataAttributes {
  /** 要原样复制的文字：命令、配置、凭据。 */
  children: string
  /** 标题，写清这段是什么；旁边已有说明时不写。 */
  title?: ReactNode
  /** 按钮上的字，写清复制什么，如"复制命令"。 */
  copy: string
  /** 复制就是这一页要做的事：用主按钮。一页最多一个。 */
  primary?: boolean
}

/**
 * 要原样复制的一段文字，下面带复制按钮。没有脚本时没有按钮，点一下文字就全部选中，自己复制。
 * 按钮从页面上取字，这段文字不会另存一份。
 */
export function CopyBlock({ children, title, copy, primary = false, ...data }: CopyBlockProps) {
  return (
    <div data-slot="copy-block" className="flex min-w-0 flex-col gap-2">
      {title ? <p className="text-body font-medium text-foreground">{title}</p> : null}
      <pre
        className={cn(
          'rounded-control bg-muted px-3 py-2 font-mono text-note wrap-anywhere whitespace-pre-wrap text-foreground select-all',
        )}
        {...data}
      >
        {children}
      </pre>
      <Island name="copy" props={{ label: copy, primary }} native="hidden">
        {null}
      </Island>
    </div>
  )
}
