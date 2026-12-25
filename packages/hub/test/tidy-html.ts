/** 排在最前面的属性，按这个先后。 */
const LEADING: Record<string, string[]> = {
  input: ['type', 'id', 'name', 'value', 'checked'],
  button: ['type', 'name', 'value'],
  option: ['value', 'selected'],
  form: ['method', 'action', 'enctype'],
}

/**
 * 把页面 HTML 里的属性整理成固定写法，断言不跟着渲染库的写法走：
 * - 属性名一律小写（React 写成 `maxLength`、`dateTime`；浏览器不分大小写）；
 * - 输入框、按钮、下拉项、表单的几个属性按 `LEADING` 的先后排在最前（React 把 `name`、`value`、`action` 等放在最后）。
 * 属性的有无、值和文字都不动。
 */
export function tidyHtml(html: string): string {
  return html.replace(
    /<([a-z][a-z0-9]*)((?:\s+[^\s=>/"]+(?:="[^"]*")?)+)(\s*\/?>)/g,
    (_, tag: string, raw: string, end: string) => {
      const attrs = [...raw.matchAll(/([^\s=>/"]+)(="[^"]*")?/g)].map((m) => ({
        name: (m[1] ?? '').toLowerCase(),
        value: m[2] ?? '',
      }))
      const leading = LEADING[tag] ?? []
      const rank = (name: string) => {
        const i = leading.indexOf(name)
        return i < 0 ? leading.length : i
      }
      attrs.sort((a, b) => rank(a.name) - rank(b.name))
      return `<${tag} ${attrs.map((a) => a.name + a.value).join(' ')}${end}`
    },
  )
}
