import { assetHref } from '../src/ui/assets.ts'

/** 从整页 HTML 里取外壳的各部分（redesign-web-ui D4）。 */

const part = (html: string, open: RegExp, close: string) => {
  const at = open.exec(html)?.index
  return at === undefined ? '' : html.slice(at, html.indexOf(close, at))
}
const texts = (html: string) =>
  html
    .split(/<[^>]*>/)
    .map((t) => t.trim())
    .filter(Boolean)
/** 第一段文字，跳过图标。 */
const firstText = (html: string) => texts(html)[0] ?? ''
const links = (html: string, label = firstText) =>
  [...html.matchAll(/<a ([^>]*)>([\s\S]*?)<\/a>/g)].map((m) => ({
    href: /href="([^"]*)"/.exec(m[1] as string)?.[1] ?? '',
    label: label(m[2] as string),
    current: /aria-current="page"/.test(m[1] as string),
  }))

/** 桌面侧栏里的链接，次序和页面上一样；项目名也在内。 */
export const navOf = (html: string) => links(part(html, /<nav aria-label="页面"/, '</nav>'))
/** 手机底部栏；名称在数量后面。 */
export const tabsOf = (html: string) =>
  links(
    part(html.slice(html.indexOf('</main>')), /<nav aria-label="页面"/, '</nav>'),
    (inner) => texts(inner).at(-1) ?? '',
  )
/** 导航标出的是哪一项；标在"项目"下面某个项目上的算"项目"。 */
export const currentOf = (html: string) =>
  navOf(html)
    .filter((n) => n.current)
    .map((n) => (n.href.startsWith('/ui/projects/') ? '项目' : n.label))
/** 位置，写成"项目 › 演示项目"；顶层页面没有上级，是空的。 */
export const crumbsOf = (html: string) =>
  [...part(html, /<nav aria-label="位置"/, '</nav>').matchAll(/<li[\s\S]*?<\/li>/g)]
    .map((m) => firstText(m[0]))
    .join(' › ')
/** 正文，不含外壳。 */
export const mainOf = (html: string) => part(html, /<main/, '</main>')
/** 除了外壳带的那一个同源脚本，页面上还有的脚本；应当为空。 */
export const extraScripts = (html: string) =>
  [...html.matchAll(/<script[^>]*>/g)]
    .map((m) => m[0])
    .filter((s) => !s.startsWith(`<script src="${assetHref('app.js')}" defer`))
