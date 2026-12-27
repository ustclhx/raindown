// @ts-expect-error 这个包没有类型
import { JSDOM } from 'jsdom'

/** 照浏览器读页面上的表单：测试交上去的，就是页面上摆着的。 */

export type Filled = Record<string, string | string[]>

export function dom(html: string) {
  const { window } = new JSDOM(html)
  return window
}

/** 这一页上那张表单此刻会交上去的全部内容。 */
export function shown(html: string, form: string): Filled {
  const window = dom(html)
  const found = window.document.querySelector(`form[data-form="${form}"]`)
  if (found === null) throw new Error(`页面上没有 ${form} 这张表单`)
  const data = new window.FormData(found)
  const out: Filled = Object.fromEntries(
    [...new Set<string>(data.keys())].map((k) => {
      const all: string[] = data.getAll(k)
      return [k, all.length > 1 ? all : (all[0] ?? '')]
    }),
  )
  window.close()
  return out
}
