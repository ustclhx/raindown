import type { ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

/**
 * 网页出 HTML 的唯一出口：React 在服务端渲染成静态 HTML，动态文字全部由 React 转义。
 * 浏览器里不接管整页，所以不带 React 的标记。
 */

/** 页面里的一段（局部刷新用）。 */
export const fragment = (node: ReactNode): string => renderToStaticMarkup(node)

/** 完整页面：前面加上 doctype。 */
export const page = (node: ReactNode): string => `<!doctype html>${fragment(node)}`

/**
 * 多行输入框回填的文字。浏览器会吃掉 `<textarea>` 后紧跟的第一个换行，React 只对 `\n` 开头的补一个；
 * 表单交回来的换行是 `\r\n`，先换成 `\n`，开头的空行才不会丢。
 */
export const textareaValue = (text: string): string => text.replace(/^\r\n?/, '\n')
