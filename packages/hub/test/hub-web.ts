import { expect } from 'bun:test'
import { browserForms, type FillOptions, type FormFields } from './browser-form.ts'
import type { EntryHub } from './mcp-entry-fixtures.ts'
import { tidyHtml } from './tidy-html.ts'
import { unescapeHtml } from './ui-fixtures.ts'
import { visibleText, webWordingProblems } from './web-wording.ts'

/** 在真的中枢上像使用者一样用网页：先登录，之后打开页面、交页面上的表单。取回的每一页都查网页说法。 */
export async function hubWeb(h: EntryHub) {
  /** 登录一次网页，返回会话 cookie。 */
  const signIn = async () => {
    const issued = await h.user('/v1/ui/login-code', {})
    const login = await fetch(`${h.hub.url}${issued.body.data.login_path}`, { redirect: 'manual' })
    return (login.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
  }
  const session = await signIn()
  const read = async (res: Response) => {
    const html = tidyHtml(await res.text())
    expect(webWordingProblems(html)).toEqual([])
    return {
      status: res.status,
      headers: res.headers,
      location: unescapeHtml(res.headers.get('location') ?? ''),
      html,
      text: visibleText(html).replace(/\s+/g, ' '),
    }
  }
  const forms = browserForms((page) => get(page))
  const seen = (path: string, page: Awaited<ReturnType<typeof read>>) => {
    forms.see(path, page.html)
    return page
  }
  const get = async (path: string, cookie: string | null = session) =>
    seen(
      path,
      await read(
        await fetch(`${h.hub.url}${path}`, {
          redirect: 'manual',
          headers: cookie === null ? {} : { Cookie: cookie },
        }),
      ),
    )
  const post = async (
    path: string,
    fields: FormFields = {},
    o: FillOptions & {
      origin?: string | null
      cookie?: string | null
      headers?: Record<string, string>
    } = {},
  ) => {
    const form = await forms.fill(path, fields, o)
    const origin = o.origin === undefined ? h.hub.url : o.origin
    const cookie = o.cookie === undefined ? session : o.cookie
    return seen(
      path,
      await read(
        await fetch(`${h.hub.url}${path}`, {
          method: 'POST',
          redirect: 'manual',
          body: form.body,
          headers: {
            ...form.headers,
            ...(origin === null ? {} : { Origin: origin }),
            ...(cookie === null ? {} : { Cookie: cookie }),
            ...o.headers,
          },
        }),
      ),
    )
  }
  return { session, signIn, get, post }
}
