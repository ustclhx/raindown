/** @jsxImportSource react */
import { CSPProvider } from '@base-ui/react/csp-provider'
import type { ReactNode } from 'react'

/** 每个接管的部件外面都包一层：内容安全策略不允许行内样式，让 Base UI 不输出 `<style>`。 */
export const UiProvider = ({ children }: { children: ReactNode }) => (
  <CSPProvider disableStyleElements>{children}</CSPProvider>
)
