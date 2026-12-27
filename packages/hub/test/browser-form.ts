/**
 * 网页测试交表单只走这里（add-bot-connect 第 6 块）：和浏览器发的一样，编码、隐藏项和按下的按钮都从打开过的
 * 页面上那张表单取。直接拼 `FormData` 发的是另一种请求：一项内容都没有的表单，浏览器交上去正文是空的。
 *
 * 用法：打开的每一页交给 `see`，提交前用 `fill` 换出请求体。`fields` 只写人填的那几项；写 `null` 表示去掉这一项。
 * 还没打开过有这张表单的页面时，照提交地址从近到远打开它的上级页面去找（`/ui/tasks/x/accept` 在 `/ui/tasks/x` 上）。
 * 页面上没有这张表单、或表单里没有这一项时直接报错；要测"绕过页面自己拼的请求"，写明 `handmade: true`，
 * 那时只发给出的几项。
 */

export type FormFields = Record<string, string | string[] | null> | [string, string][]
export interface FillOptions {
  /** 不是从页面上点出来的：别的网站、脚本、改过的页面发来的。 */
  handmade?: boolean
}
/** 换了来源或会话的，一律算自己拼的：从本站页面上点不出来。 */
type Sent = FillOptions & { origin?: unknown; cookie?: unknown }
export interface FormBody {
  headers: Record<string, string>
  body: FormData | string | undefined
}

interface Control {
  tag: string
  attrs: Map<string, string>
}
interface PageForm {
  attrs: Map<string, string>
  controls: Control[]
}
interface Target {
  multipart: boolean
  hidden: [string, string][]
  buttons: Control[]
  names: Set<string>
}

const URLENCODED = 'application/x-www-form-urlencoded'
const decode = (s: string) =>
  s
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replaceAll('&#47;', '/')
    .replaceAll('&amp;', '&')

/** 页面上的全部表单，连同写在外面、用 `form` 指过来的控件。 */
function formsOf(html: string): PageForm[] {
  const forms: PageForm[] = []
  const loose: Control[] = []
  let open: PageForm | null = null
  const tags =
    /<(\/?)(form|input|button|select|textarea)\b((?:\s+[^\s=>/"]+(?:="[^"]*")?)*)\s*\/?>/gi
  for (const [, end, name = '', raw = ''] of html.matchAll(tags)) {
    const tag = name.toLowerCase()
    if (end) {
      if (tag === 'form') open = null
      continue
    }
    const attrs = new Map(
      [...raw.matchAll(/([^\s=>/"]+)(?:="([^"]*)")?/g)].map((m) => [
        (m[1] ?? '').toLowerCase(),
        decode(m[2] ?? ''),
      ]),
    )
    if (tag === 'form') {
      open = { attrs, controls: [] }
      forms.push(open)
    } else if (attrs.has('form')) loose.push({ tag, attrs })
    else open?.controls.push({ tag, attrs })
  }
  for (const c of loose)
    forms.find((f) => f.attrs.get('id') === c.attrs.get('form'))?.controls.push(c)
  return forms
}

const submits = (c: Control) =>
  (c.tag === 'button' && (c.attrs.get('type') ?? 'submit') === 'submit') ||
  (c.tag === 'input' && c.attrs.get('type') === 'submit')

/** 这一页上点得出、提交到 `path` 的每一种交法。 */
function targetsOf(html: string, page: string): Map<string, Target[]> {
  const found = new Map<string, Target[]>()
  const base = new URL(page, 'http://page.test')
  for (const form of formsOf(html)) {
    if (form.attrs.get('method')?.toLowerCase() !== 'post') continue
    const usable = form.controls.filter((c) => !c.attrs.has('disabled'))
    const ways = new Map<string, Control[]>()
    for (const b of usable.filter(submits)) {
      const to = new URL(b.attrs.get('formaction') ?? form.attrs.get('action') ?? '', base)
      const at = to.pathname + to.search
      ways.set(at, [...(ways.get(at) ?? []), b])
    }
    for (const [at, buttons] of ways) {
      const enctype = buttons[0]?.attrs.get('formenctype') ?? form.attrs.get('enctype') ?? ''
      const target: Target = {
        multipart: enctype.toLowerCase() === 'multipart/form-data',
        hidden: usable
          .filter((c) => c.attrs.get('type') === 'hidden' && c.attrs.get('name'))
          .map((c) => [c.attrs.get('name') as string, c.attrs.get('value') ?? '']),
        buttons,
        names: new Set(usable.flatMap((c) => c.attrs.get('name') || [])),
      }
      found.set(at, [...(found.get(at) ?? []), target])
    }
  }
  return found
}

/** 浏览器的两种编码；一项都没有的普通表单，正文是空的。 */
export function encodeForm(items: [string, string][], multipart: boolean): FormBody {
  if (multipart) {
    const body = new FormData()
    for (const [k, v] of items) body.append(k, v)
    return { headers: {}, body }
  }
  const text = new URLSearchParams(items).toString()
  return { headers: { 'Content-Type': URLENCODED }, body: text === '' ? undefined : text }
}

export function browserForms(open: (page: string) => Promise<unknown>) {
  /** 每个提交地址最近一次在哪一页上、有哪几张表单。 */
  const seen = new Map<string, Target[]>()
  /** 这个地址自己和它的上级页面，直到找到提交到 `path` 的表单。 */
  const look = async (path: string) => {
    const at = path.replace(/[?#].*$/, '')
    if (!seen.has(path) && at !== path) await open(path)
    for (let page = at; !seen.has(path) && page.startsWith('/ui'); ) {
      await open(page)
      page = page.slice(0, page.lastIndexOf('/'))
    }
    // 新建的表单在 `…/new` 或 `…/new/start` 上，交到列表的地址。
    for (const page of ['new', 'new/start']) if (!seen.has(path)) await open(`${at}/${page}`)
  }
  return {
    see(page: string, html: string): void {
      for (const [at, targets] of targetsOf(html, page)) seen.set(at, targets)
    },
    async fill(path: string, fields: FormFields = {}, o: Sent = {}): Promise<FormBody> {
      const entries: [string, string | string[] | null][] = Array.isArray(fields)
        ? fields
        : Object.entries(fields)
      const given = entries.flatMap(([k, v]) =>
        v === null ? [] : (Array.isArray(v) ? v : [v]).map((x): [string, string] => [k, x]),
      )
      const handmade = o.handmade ?? (o.origin !== undefined || o.cookie !== undefined)
      if (!handmade) await look(path)
      const targets = seen.get(path) ?? []
      if (handmade) return encodeForm(given, targets[0]?.multipart ?? false)
      if (targets.length === 0)
        throw new Error(
          `打开过的页面上没有提交到 ${path} 的表单。先打开有它的那一页；要测自己拼的请求，写 { handmade: true }`,
        )
      // 同一页上有几张提交到同一处的（例如每行一张）：取隐藏项和给出的最对得上的那张。
      const score = (t: Target) =>
        given.filter(([k, v]) => t.hidden.some(([n, x]) => n === k && x === v)).length * 100 -
        given.filter(([k]) => !t.names.has(k)).length
      const target = targets.reduce((a, b) => (score(b) > score(a) ? b : a))
      const names = new Set(entries.map(([k]) => k))
      const strange = given.find(([k]) => !target.names.has(k))
      if (strange)
        throw new Error(
          `提交到 ${path} 的表单里没有 ${strange[0]} 这一项，页面上填不出来；要测自己拼的请求，写 { handmade: true }`,
        )
      const button = target.buttons[0]?.attrs
      const pressed = button?.get('name')
      if (pressed && target.buttons.length > 1 && !names.has(pressed))
        throw new Error(`提交到 ${path} 的有几个按钮，写明按下的是哪个（${pressed}）`)
      return encodeForm(
        [
          ...target.hidden.filter(([k]) => !names.has(k)),
          ...given,
          ...(pressed && !names.has(pressed)
            ? [[pressed, button?.get('value') ?? ''] as [string, string]]
            : []),
        ],
        target.multipart,
      )
    },
  }
}
