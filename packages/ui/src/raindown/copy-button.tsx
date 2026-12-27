import { useEffect, useState } from 'react'
import { buttonLook } from '../components/button.tsx'
import type { NativeElement } from '../dom.ts'

declare const navigator: { clipboard?: { writeText(text: string): Promise<void> } }
declare const window: { getSelection(): { selectAllChildren(node: unknown): void } | null }

export interface CopyButtonProps {
  label: string
  /** 复制就是这一页要做的事：用主按钮。 */
  primary?: boolean
}

const SAID = {
  idle: '',
  done: '已复制',
  failed: '没能自动复制，文字已经选中，请自己复制',
} as const

/** 浏览器里接管后才有的复制按钮；页面用 `CopyBlock`。 */
export function CopyButton({
  label,
  primary = false,
  native,
}: CopyButtonProps & { native: NativeElement }) {
  const [state, setState] = useState<keyof typeof SAID>('idle')
  useEffect(() => {
    if (state !== 'done') return
    const timer = setTimeout(() => setState('idle'), 3000)
    return () => clearTimeout(timer)
  }, [state])
  const copy = async () => {
    const text = native.closest('[data-slot="copy-block"]')?.querySelector('pre')
    if (!text) return
    try {
      if (!navigator.clipboard) throw new Error('浏览器不让用剪贴板')
      await navigator.clipboard.writeText(text.textContent ?? '')
      setState('done')
    } catch {
      window.getSelection()?.selectAllChildren(text)
      setState('failed')
    }
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      <button
        type="button"
        data-slot="button"
        className={primary ? buttonLook('primary', 'default') : buttonLook('outline', 'sm')}
        onClick={() => void copy()}
      >
        {label}
      </button>
      <span role="status" className="text-note text-muted-foreground">
        {SAID[state]}
      </span>
    </div>
  )
}
