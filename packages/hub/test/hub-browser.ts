import { browserForms, type FillOptions, type FormFields } from './browser-form.ts'
import { tidyHtml } from './tidy-html.ts'

/** 登录码在地址里，出错的原因也会带上地址：断线、超时、返回不对都只报这一句，不附带原因。 */
export const LOGIN_FAILED = '没能登录网页：中枢没有正常回应，请看它是不是在运行，再跑一次'

async function sessionOf(url: string, userToken: string): Promise<string> {
  const signal = AbortSignal.timeout(10_000)
  try {
    const issued = await fetch(`${url}/v1/ui/login-code`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
      body: '{}',
      signal,
    })
    const { data } = (await issued.json()) as { data: { login_path: string } }
    const login = await fetch(`${url}${data.login_path}`, { redirect: 'manual', signal })
    const value = /raindown_ui_session=([^;]+)/.exec(login.headers.get('set-cookie') ?? '')?.[1]
    if (value) return value
  } catch {}
  throw new Error(LOGIN_FAILED)
}

/**
 * 在真的中枢上用网页：真的登录码换会话，打开页面、交表单都和浏览器发的一样，成功的提交跟着跳到下一页。
 * 角色、约定这些不归网页管的，用 `/v1` 接口另做。
 */
export async function hubBrowser(url: string, userToken: string) {
  const Cookie = `raindown_ui_session=${await sessionOf(url, userToken)}`

  const open = async (path: string) => {
    const res = await fetch(`${url}${path.replace(/#.*$/, '')}`, {
      headers: { Cookie },
      redirect: 'manual',
    })
    const html = tidyHtml(await res.text())
    forms.see(path, html)
    return { status: res.status, html }
  }
  const forms = browserForms(open)
  return {
    cookie: Cookie,
    get: open,
    /** 交一张表单；`html` 是跳过去以后那一页的，没跳转就是返回的这一页。`cookie: null` 是没登录。 */
    async post(
      path: string,
      fields: FormFields = {},
      o: FillOptions & { origin?: string | null; cookie?: null } = {},
    ) {
      const form = await forms.fill(path, fields, o)
      const origin = o.origin === undefined ? url : o.origin
      const res = await fetch(`${url}${path}`, {
        method: 'POST',
        headers: {
          ...form.headers,
          ...(o.cookie === null ? {} : { Cookie }),
          ...(origin === null ? {} : { Origin: origin }),
        },
        body: form.body,
        redirect: 'manual',
      })
      const location = res.headers.get('location')
      if (res.status === 303 && location !== null)
        return { status: 303, location, html: (await open(location)).html }
      const html = tidyHtml(await res.text())
      forms.see(path, html)
      return { status: res.status, location, html }
    },
  }
}
export type HubBrowser = Awaited<ReturnType<typeof hubBrowser>>

/** 出错时看页面上写了什么：去掉标签，只留正文那一段。 */
export const said = (html: string) =>
  html
    .replace(/^[\s\S]*<main/, '<main')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .slice(0, 400)

/** 使用者在网页上说一句：不给 `chat_id` 是开新的。返回对话编号。 */
export async function sayTo(
  web: HubBrowser,
  i: { workspace: string; to: string; text: string; chat_id?: string },
): Promise<string> {
  // 先重新打开那一页：每次打开的表单只能送一次。
  await web.get(i.chat_id === undefined ? '/ui/chats' : `/ui/chats/${i.chat_id}`)
  const r =
    i.chat_id === undefined
      ? await web.post('/ui/chats', {
          workspace: i.workspace,
          _to: `${i.workspace}:${i.to}`,
          _text: i.text,
        })
      : await web.post(`/ui/chats/${i.chat_id}/messages`, { _to: i.to, _text: i.text })
  const id = /\/ui\/chats\/(h-[0-9a-f]{16})/.exec(r.location ?? '')?.[1]
  if (r.status !== 303 || id === undefined)
    throw new Error(`没有发出去：${r.status} ${said(r.html)}`)
  return id
}

/** 使用者在项目页把一个 bot 设成总入口；不写 `send_to` 是在用的都能派。 */
export async function setEntryOn(
  web: HubBrowser,
  workspace: string,
  role: string,
  send_to?: string[],
) {
  const project = `/ui/projects/${workspace.replace(/^ws\//, '')}`
  await web.get(project)
  const r = await web.post(`${project}/entry`, {
    role,
    ...(send_to === undefined ? { scope: 'all' } : { scope: 'some', send_to }),
  })
  if (r.status !== 303) throw new Error(`没有设成总入口：${r.status} ${said(r.html)}`)
}
