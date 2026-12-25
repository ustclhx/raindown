import type { Context, Hono } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'

/**
 * 登录后回到原来那一页（redesign-web-ui D11）。没有有效登录时把那一页的地址记进 cookie，登录成功后取出来跳转。
 *
 * 本机其他端口的程序也能写同名 cookie，所以记的时候和取的时候都要过 `pageAddress`。
 */

export const RETURN_COOKIE = 'raindown_ui_return'
/** 只发给登录地址，别的请求不带。 */
const COOKIE_PATH = '/ui/login'
const MAX_AGE_S = 60 * 60
const MAX_LENGTH = 2048

/** 有 GET 地址但不是给人看的页面。 */
const NOT_PAGES = /^\/ui\/(login|items|static)(\/|$)/

/** 新建失败时，表单就显示在提交地址上；这些提交地址对应的新建页。 */
const CREATE_PAGES: readonly [RegExp, string][] = [
  [/^\/ui\/(tasks|projects)$/, '/new'],
  [/^\/ui\/roles$/, '/new/start'],
  [/^\/ui\/projects\/[^/]+\/sources$/, '/new'],
]

/** 站内页面的地址（路径加查询）；外站、`//` 开头、不在 `/ui/` 下或没有这一页的都是 null。 */
function pageAddress(app: Hono, raw: string | undefined): string | null {
  if (!raw?.startsWith('/ui/') || raw.length > MAX_LENGTH) return null
  const base = 'http://localhost'
  const url = URL.parse(raw, base)
  // 解析会消掉 `..`，所以看的是解析之后的路径。
  if (url?.origin !== base || !url.pathname.startsWith('/ui/')) return null
  if (NOT_PAGES.test(url.pathname)) return null
  const [handlers] = app.router.match('GET', url.pathname)
  return handlers.some(([[, route]]) => route.method === 'GET') ? url.pathname + url.search : null
}

/** 提交表单的那一页：取自来源地址。操作出错后表单会显示在提交地址上，那时退到它所属的页面。 */
function formPage(app: Hono, c: Context): string | null {
  const from = URL.parse(c.req.header('referer') ?? '')
  if (!from || from.host !== c.req.header('host')) return null
  if (from.pathname === new URL(c.req.url).pathname) {
    const create = CREATE_PAGES.find(([path]) => path.test(from.pathname))
    if (create) return pageAddress(app, from.pathname + create[1])
  }
  const own = pageAddress(app, from.pathname + from.search)
  if (own) return own
  let path = from.pathname
  while (path.lastIndexOf('/') > 0) {
    path = path.slice(0, path.lastIndexOf('/'))
    const parent = pageAddress(app, path)
    if (parent) return parent
  }
  return null
}

/** 记下登录后要回的页面：打开页面时是它自己，提交时是表单所在的页面。 */
export function rememberPage(app: Hono, c: Context): void {
  const url = new URL(c.req.url)
  const page =
    c.req.method === 'GET' ? pageAddress(app, url.pathname + url.search) : formPage(app, c)
  if (page === null) {
    deleteReturn(c)
    return
  }
  setCookie(c, RETURN_COOKIE, page, {
    path: COOKIE_PATH,
    httpOnly: true,
    sameSite: 'Strict',
    maxAge: MAX_AGE_S,
  })
}

/** 取出要回的页面，只用一次；没有或不合要求时回首页。 */
export function takePage(app: Hono, c: Context): string {
  const saved = getCookie(c, RETURN_COOKIE)
  if (saved === undefined) return '/ui'
  deleteReturn(c)
  return pageAddress(app, saved) ?? '/ui'
}

function deleteReturn(c: Context): void {
  deleteCookie(c, RETURN_COOKIE, { path: COOKIE_PATH })
}
