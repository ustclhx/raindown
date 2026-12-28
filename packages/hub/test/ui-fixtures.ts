import { expect } from 'bun:test'
import { entryProjectsOf, loadPrincipal } from '@raindown/core'
import { createApprovalService, createApprovalUpkeep } from '../src/delivery/approval.ts'
import { createNoteService } from '../src/delivery/notes.ts'
import {
  createHubApp,
  createPrincipalService,
  createUiApp,
  createUiLoginCodeRoutes,
  createUiSessions,
  type UiAppDeps,
  uiSessionsPath,
} from '../src/index.ts'
import { createTrialService } from '../src/principals/trial.ts'
import { browserForms, type FillOptions, type FormFields } from './browser-form.ts'
import { deliveryEnv, type Env } from './delivery-fixtures.ts'
import { type MemoryVault, memoryVault } from './memory-vault.ts'
import { commitPrincipals } from './roles-fixtures.ts'
import { testToken } from './server-fixtures.ts'
import { tidyHtml } from './tidy-html.ts'

/**
 * 看板与任务页测试的环境（add-delivery-tasks 第 7B 节）：在第 4 节的交付环境上另挂一个只有 `/ui`
 * 的中枢应用，与接口共用同一个账本、交付服务、任务服务和登记值名单；带会话 cookie 与 Origin 发请求。
 */

export const PORT = 47_321
export const HOST = `127.0.0.1:${PORT}`
export const ORIGIN = `http://${HOST}`

export type UiEnv = Awaited<ReturnType<typeof uiEnv>>

export async function uiEnv(
  opts: Parameters<typeof deliveryEnv>[0] & {
    /** 用已经建好的交付环境（例如决策成效的环境），不另建。 */
    base?: Env
    /** 网页应用的其他依赖（项目页、成效页等）。 */
    ui?: (e: Env, vault: MemoryVault) => Partial<UiAppDeps>
    /** 真的在某个端口上监听时用（走查脚本）；缺省只在内存里收请求。 */
    port?: number
    /** 网页上填的地址和密钥存进这里（只在内存里）；`null` 表示还没有建立密钥库。 */
    vault?: Map<string, string> | null
  } = {},
) {
  const { base, ui: extraUi, port = PORT, vault = new Map(), ...envOpts } = opts
  const HOST = `127.0.0.1:${port}`
  const ORIGIN = `http://${HOST}`
  const e: Env = base ?? (await deliveryEnv({ reactor: true, ...envOpts }))
  // 角色页（add-role-claims 10A）：带角色夹具时，与接口同一份登记表、账本上建角色服务与试单服务；
  // 夹具写进的角色文件先提交到 config 仓库（像经命令建的一样），网页才能修改它们。
  let roles:
    | {
        principals: ReturnType<typeof createPrincipalService>
        trials: ReturnType<typeof createTrialService>
      }
    | undefined
  const memory = memoryVault(vault ?? new Map())
  if (e.tokens) {
    if (vault) memory.install(e.home)
    commitPrincipals(e.home)
    roles = {
      principals: createPrincipalService({
        home: e.home,
        tokens: e.tokens,
        ledger: e.store,
        entryOf: (id) => entryProjectsOf(e.home, id),
      }),
      trials: createTrialService({ home: e.home, tokens: e.tokens, ledger: e.store, now: e.clock }),
    }
  }
  // Raindown 在停时知识页不写（add-reviewed-knowledge 8B）：测试用 setStopping 切换。
  let stopping = false
  const setStopping = (on: boolean) => {
    stopping = on
  }
  const extra = extraUi?.(e, memory) ?? {}
  const now = e.clock.peek
  // 对话、点头和补话和中枢里接得一样；`ui` 里给了就用给的。
  const chats: UiAppDeps['chats'] =
    e.chat && e.tokens && extra.chats === undefined
      ? {
          chat: e.chat,
          entry: e.entry,
          approvals: createApprovalService({
            ledger: e.store,
            principals: (id) => loadPrincipal(e.home, id),
            upkeep: createApprovalUpkeep({ tokens: e.tokens, ledger: e.store }),
            now,
          }),
          notes: createNoteService({ ledger: e.store, now }),
          backupDays: () => 14,
        }
      : null
  const sessions = createUiSessions({ path: uiSessionsPath(e.home) })
  const ui = createHubApp({
    token: testToken,
    mount: [
      { path: '/', app: createUiLoginCodeRoutes(sessions) },
      {
        path: '/',
        app: createUiApp({
          sessions,
          inbox: e.inboxDeps,
          ...(opts.clock ? { now: opts.clock } : {}),
          port: () => port,
          settle: async () => {
            await e.reactor?.idle()
          },
          delivery: {
            delivery: e.delivery,
            registeredSecrets: e.registeredSecrets,
            rejections: e.rejections,
            ...(e.evidence ? { evidence: e.evidence } : {}),
            ...(opts.signOffStatus ? { signOffStatus: opts.signOffStatus } : {}),
          },
          ...(roles
            ? {
                roles: {
                  ...roles,
                  ledger: e.store,
                  secretsOptions: memory.store,
                  secret: (path: string) => memory.values.get(path),
                },
              }
            : {}),
          chats,
          suggestions: e.suggestions,
          knowledge: { stopping: () => stopping },
          ...extra,
        }),
      },
    ],
  })

  const issued = await ui.request('/v1/ui/login-code', {
    method: 'POST',
    headers: { Authorization: `Bearer ${testToken}`, 'Content-Type': 'application/json' },
    body: '{}',
  })
  const { data } = (await issued.json()) as { data: { login_path: string } }
  const login = await ui.request(data.login_path, { headers: { Host: HOST } })
  const value = /raindown_ui_session=([^;]+)/.exec(login.headers.get('set-cookie') ?? '')?.[1]
  if (!value) throw new Error('没有会话 cookie')
  const session = `raindown_ui_session=${value}`

  const forms = browserForms((page) => get(page))
  /** GET 一个页面；`cookie: null` 表示不带会话；`accept: 'text/html'` 表示浏览器直接打开。 */
  async function get(
    path: string,
    o: { cookie?: string | null; extra?: string; accept?: string } = {},
  ) {
    const cookies = [o.cookie === null ? null : (o.cookie ?? session), o.extra].filter(Boolean)
    const res = await ui.request(path, {
      headers: {
        Host: HOST,
        ...(cookies.length > 0 ? { Cookie: cookies.join('; ') } : {}),
        ...(o.accept ? { Accept: o.accept } : {}),
      },
    })
    const html = tidyHtml(await res.text())
    forms.see(path, html)
    return { res, status: res.status, html }
  }

  /** 交表单，和浏览器发的一样（见 `browser-form.ts`）；`origin: null` 不带 Origin，`cookie: null` 不带会话。 */
  async function post(
    path: string,
    fields: FormFields = {},
    o: FillOptions & {
      origin?: string | null
      cookie?: string | null
      headers?: Record<string, string>
    } = {},
  ) {
    const form = await forms.fill(path, fields, o)
    const headers: Record<string, string> = { Host: HOST, ...form.headers, ...o.headers }
    const origin = o.origin === undefined ? ORIGIN : o.origin
    if (origin !== null) headers.Origin = origin
    const cookie = o.cookie === undefined ? session : o.cookie
    if (cookie !== null) headers.Cookie = cookie
    const res = await ui.request(path, { method: 'POST', headers, body: form.body })
    const html = tidyHtml(await res.text())
    forms.see(path, html)
    return {
      res,
      status: res.status,
      html,
      location: res.headers.get('location'),
    }
  }

  /** 账本里全部事件的条数（写入口被拒时不应变化）。 */
  const eventCount = () => e.store.eventsAfter(0, {}, 1_000_000).length

  /** 页面里某个隐藏字段的值。 */
  const hidden = (html: string, name: string) => {
    const v = new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1]
    if (v === undefined) throw new Error(`页面里没有 ${name}`)
    return v
  }

  /** 打开任务页，取交结果表单的领取编号与提交键。 */
  async function submitForm(id: string) {
    const page = await get(`/ui/tasks/${id}`)
    expect(page.status).toBe(200)
    return { _claim: hidden(page.html, '_claim'), _key: hidden(page.html, '_key'), html: page.html }
  }

  /** 经网页交一份结果单（默认约定 general）；返回响应。 */
  async function webSubmit(
    id: string,
    fields: Record<string, string | string[]> = {},
    o: FillOptions = {},
  ) {
    const form = await submitForm(id)
    return post(
      `/ui/tasks/${id}/submit`,
      {
        _claim: form._claim,
        _key: form._key,
        _summary: '整理好了',
        'field.output': '见共享文档第三节',
        ...fields,
      },
      o,
    )
  }

  return {
    ...e,
    e,
    ui,
    session,
    get,
    post,
    eventCount,
    hidden,
    submitForm,
    webSubmit,
    setStopping,
    principals: roles?.principals,
    trials: roles?.trials,
  }
}

/** 看板上的卡片：任务编号、所在分组、项目，按页面顺序。 */
export function boardCards(html: string): { id: string; column: string; workspace: string }[] {
  const re =
    /<(?:article|li) class="[^"]*" data-task-id="([^"]+)" data-column="([^"]+)" data-workspace="([^"]+)"/g
  return [...html.matchAll(re)].map((m) => ({
    id: m[1] as string,
    column: m[2] as string,
    workspace: (m[3] as string).replaceAll('&#47;', '/'),
  }))
}

/** 看板上带某个标记（如 `data-task-id="…"`）的那一条，卡片和行都行；没有时为空。 */
export function boardItem(html: string, marker: string): string {
  const at = html.indexOf(marker)
  if (at < 0) return ''
  const start = html.lastIndexOf('<', at)
  return html.slice(start, html.indexOf(html.startsWith('<li', start) ? '</li>' : '</article>', at))
}

/** 一张卡片或一行里的全部链接：地址和名称。 */
export const linksIn = (html: string): [string, string][] =>
  [...html.matchAll(/<a\b[^>]*?\bhref="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g)].map((m) => [
    unescapeHtml(m[1] as string),
    unescapeHtml((m[2] as string).replace(/<[^>]+>/g, '')).trim(),
  ])

/** 一张任务的卡片或行的 HTML 片段。 */
export function cardHtml(html: string, id: string): string {
  const card = boardItem(html, `data-task-id="${id}"`)
  if (!card) throw new Error(`看板上没有 ${id}`)
  return card
}

/** 交结果表单里某个字段的片段（`data-field` 所在的块）。 */
export function fieldHtml(html: string, name: string): string {
  const start = html.indexOf(`data-field="${name}"`)
  if (start < 0) throw new Error(`表单里没有字段 ${name}`)
  const next = html.indexOf('data-field=', start + 1)
  return html.slice(start, next < 0 ? html.indexOf('</form>', start) : next)
}

export const LAYOUTS = ['columns', 'list', 'projects'] as const

/** 在角色详情页上签发一份凭据，返回结果页、凭据编号与明文。 */
export async function issueOnPage(e: UiEnv, id: string, note = '') {
  const page = await e.get(`/ui/roles/${id}`)
  expect(page.status).toBe(200)
  const once = e.hidden(page.html, '_once')
  const r = await e.post(`/ui/roles/${id}/credentials`, { _once: once, note })
  const credential = /data-issued="([^"]+)"/.exec(r.html)?.[1] ?? ''
  const secret = /<details[^>]* data-secret=[^>]*>[\s\S]*?<pre[^>]*>([^<]+)<\/pre>/.exec(
    r.html,
  )?.[1]
  return { r, once, credential, secret: secret ?? '' }
}

/** 能打开页面、能交表单的一方：内存里的网页或真实中枢上的浏览器。 */
interface PageUser {
  get(path: string): Promise<{ html: string }>
}

/** 角色页（或向导第 5 步）上试单表单的一次性随机值；没有这张表单就报错。 */
export async function trialOnce(web: PageUser, id: string, query = ''): Promise<string> {
  const { html } = await web.get(`/ui/roles/${id}${query}`)
  const at = html.indexOf('data-form="trial"')
  const once = at < 0 ? null : /name="_once" value="([^"]+)"/.exec(html.slice(at))?.[1]
  if (!once) throw new Error(`角色 ${id} 的页面上没有试单表单`)
  return once
}

/** 打开角色页点"跑试单"（上一轮没做完时是确认之后）。 */
export async function startTrial<R>(
  web: PageUser & { post(path: string, fields: Record<string, string>): Promise<R> },
  id: string,
  query = '',
): Promise<R> {
  return web.post(`/ui/roles/${id}/trials${query}`, { _once: await trialOnce(web, id, query) })
}

/** 名称和值一行一对（`KeyValue`）里，某个名称的值；没有这一行为 null。 */
export const keyValue = (html: string, label: string): string | null =>
  new RegExp(`<dt[^>]*>${label}</dt><dd[^>]*>([\\s\\S]*?)</dd>`).exec(html)?.[1] ?? null

/** 签发结果页上写的凭据文件。 */
export const credentialFileOf = (html: string): string =>
  unescapeHtml(/^<code>([^<]+)<\/code>$/.exec(keyValue(html, '凭据文件') ?? '')?.[1] ?? '')

/** 页面上样子是主要按钮的链接：地址和文字。 */
export const primaryLinks = (html: string): { href: string; text: string }[] =>
  [...html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)]
    .filter((m) => /\bbg-primary\b/.test(m[1] as string))
    .map((m) => ({
      href: unescapeHtml(/href="([^"]*)"/.exec(m[1] as string)?.[1] ?? ''),
      text: (m[2] as string).replace(/<[^>]*>/g, '').trim(),
    }))

/** 解开页面里的 HTML 实体（比对要原样复制的文字）。 */
export const unescapeHtml = (s: string) =>
  s
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replaceAll('&#47;', '/')
    .replaceAll('&amp;', '&')

/** 一张编辑表单里当前的各项（隐藏项、输入框、多行框、选中的下拉项、勾上的勾选框）。 */
export function formFields(html: string): Record<string, string | string[]> {
  const form = /<form[^>]*data-form="kb-[^"]*"[\s\S]*?<\/form>/.exec(html)?.[0] ?? html
  const out: Record<string, string | string[]> = {}
  const add = (k: string, v: string) => {
    const prev = out[k]
    out[k] = prev === undefined ? v : Array.isArray(prev) ? [...prev, v] : [prev, v]
  }
  for (const m of form.matchAll(/<input\b([^>]*)>/g)) {
    const attrs = m[1] ?? ''
    // 只认独立的属性：类名里也会有 `disabled:`、`checked:`。
    const has = (name: string) =>
      new RegExp(`\\s${name}(?=[\\s=/]|$)`).test(attrs.replace(/="[^"]*"/g, '=""'))
    const name = /name="([^"]+)"/.exec(attrs)?.[1]
    if (!name || has('disabled')) continue
    const type = /type="([^"]+)"/.exec(attrs)?.[1] ?? 'text'
    if ((type === 'checkbox' || type === 'radio') && !has('checked')) continue
    add(name, unescapeHtml(/value="([^"]*)"/.exec(attrs)?.[1] ?? ''))
  }
  for (const m of form.matchAll(/<textarea\b[^>]*name="([^"]+)"[^>]*>([\s\S]*?)<\/textarea>/g))
    add(m[1] ?? '', unescapeHtml(m[2] ?? '').replace(/^\r?\n/, ''))
  for (const m of form.matchAll(/<select\b[^>]*name="([^"]+)"[^>]*>([\s\S]*?)<\/select>/g)) {
    const v = /<option value="([^"]*)" selected/.exec(m[2] ?? '')?.[1]
    if (v !== undefined) add(m[1] ?? '', unescapeHtml(v))
  }
  return out
}

/** 页面上提交到 `action` 的那张表单（按钮自带地址的也算）；没有为 null。 */
export function formTo(html: string, action: string): string | null {
  for (const form of html.match(/<form [\s\S]*?<\/form>/g) ?? []) {
    const head = form.slice(0, form.indexOf('>'))
    if (!head.includes('method="post"')) continue
    if (
      head.includes(`action="${action}"`) ||
      form.toLowerCase().includes(`formaction="${action.toLowerCase()}"`)
    )
      return form
  }
  return null
}

/** 在表单外面、用 `form` 指到它的控件。 */
function outsideControls(html: string, form: string): string {
  const id = /^<form[^>]*\bid="([^"]+)"/.exec(form)?.[1]
  if (id === undefined) return ''
  return (html.match(/<input\b[^>]*>|<(select|textarea)\b[\s\S]*?<\/\1>/g) ?? [])
    .filter((el) => el.slice(0, el.indexOf('>')).includes(` form="${id}"`))
    .join('')
}

/** 建议页点批准时浏览器会提交的内容：表单里的，加上"换一种建法"里现在选的；不能批时为 null。 */
export function approveFields(html: string, id: string): Record<string, string> | null {
  const form = formTo(html, `/ui/suggestions/${id}/approve`)
  if (!form) return null
  const { _note, ...fields } = formFields(form + outsideControls(html, form))
  return fields as Record<string, string>
}

/** 页面上有没有驳回这条建议的入口。 */
export const canReject = (html: string, id: string) =>
  formTo(html, `/ui/suggestions/${id}/reject`) !== null
