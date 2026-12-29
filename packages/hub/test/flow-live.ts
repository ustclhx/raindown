import { browserForms, type FormFields } from './browser-form.ts'
import { type Json, PEOPLE, type Person, type Reply } from './flow-hub-fixtures.ts'
import { type FlowPage, savePages, setPosts, threeDrafts } from './flow-page-fixtures.ts'
import { ACCEPT, callMsg } from './mcp-entry-fixtures.ts'
import { roleSecret } from './roles-fixtures.ts'
import { tidyHtml } from './tidy-html.ts'
import { visibleText } from './web-wording.ts'

/**
 * 对着真的在监听的中枢走几步的做法：页和岗位照仓库与设置文件里的样子写好，使用者经接口开始、在网页上点，bot 只用
 * 网络入口 `/v1/mcp` 上的工具，
 * 没绑定角色的旧会话带自己的名字读接口。中枢在本进程里还是另一个进程里都一样，只认地址和凭据。
 */

/** 多一位换得上来的。 */
export const LIVE_PEOPLE: Record<string, Person> = {
  ...PEOPLE,
  dd: { name: '示例丁', model: 'model-d2' },
  ee: { name: '示例戊', model: 'model-e' },
}
/** 甲、乙、丁各写一份，合稿，乙复核，给本人看。 */
export const LIVE_PAGE = threeDrafts({
  posts: { writer: ['aa', 'bb', 'dd'], lead: ['demo-bot'], reviewer: ['bb'] },
})

export const SHEET = /s-[0-9a-f]{16}/g

export type FlowLive = Awaited<ReturnType<typeof flowLive>>

export async function flowLive(o: {
  url: string
  home: string
  userToken: string
  people: Record<string, Person>
}) {
  const { url, home, userToken, people } = o
  const secretOf = (role: string) => roleSecret(Object.keys(people).indexOf(role) + 1)
  const json = { 'Content-Type': 'application/json' }

  async function send(
    secret: string,
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<Reply> {
    const res = await fetch(`${url}${path}`, {
      method,
      headers: { Authorization: `Bearer ${secret}`, ...json, ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await res.text()
    return { status: res.status, body: text === '' ? {} : JSON.parse(text), text }
  }
  const user = (method: 'GET' | 'POST', path: string, body?: unknown) =>
    send(userToken, method, path, body)
  /** 没有绑定角色的旧会话：凭据是使用者的，只多报一个名字。 */
  const unbound = (method: 'GET' | 'POST', path: string, body?: unknown) =>
    send(userToken, method, path, body, { 'X-Raindown-Actor': 'claude' })

  // ---------- 使用者：网页 ----------

  const issued = await user('POST', '/v1/ui/login-code', {})
  const login = await fetch(`${url}${issued.body.data.login_path}`, { redirect: 'manual' })
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] as string
  if (cookie === '') throw new Error('没有登录成功')
  const forms = browserForms((path) => page(path))
  async function page(path: string) {
    const res = await fetch(`${url}${path}`, { headers: { Cookie: cookie }, redirect: 'manual' })
    const html = tidyHtml(await res.text())
    forms.see(path, html)
    return { status: res.status, html, text: visibleText(html) }
  }
  /** 交打开过的页面上的那张表单。 */
  async function post(path: string, fields: FormFields = {}) {
    const form = await forms.fill(path, fields)
    const res = await fetch(`${url}${path}`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: url, ...form.headers },
      ...(form.body === undefined ? {} : { body: form.body }),
      redirect: 'manual',
    })
    const html = tidyHtml(await res.text())
    forms.see(path, html)
    const location = res.headers.get('location')
    return { status: res.status, html, text: visibleText(html), location }
  }
  /** 应当成的一次提交，返回跳去的地址。 */
  async function done(path: string, fields: FormFields = {}): Promise<string> {
    const r = await post(path, fields)
    if (r.status !== 303 || r.location === null) throw new Error(`${path} ${r.status} ${r.text}`)
    return r.location
  }

  const project = (workspace: string) => `/ui/projects/${workspace.slice('ws/'.length)}`
  /** 存好这一页、填好岗位；返回开始时要的两样。 */
  async function addFlow(workspace: string, page: FlowPage) {
    await savePages(home, [page])
    setPosts(home, workspace, page.posts)
    return { workspace, playbook: page.id }
  }
  /** 写一段话开始，返回运行的编号。 */
  async function start(flow: { workspace: string; playbook: string }, ask: string) {
    const r = await user('POST', '/v1/delivery-tasks', { ...flow, goal: ask })
    if (r.body.data?.run_id === undefined) throw new Error(`没有开成运行：${r.status} ${r.text}`)
    return r.body.data.run_id as string
  }
  const runPage = (run: string) => page(`/ui/runs/${run}`)
  /** 在运行页上点一个决定。 */
  async function decide(
    run: string,
    op: string,
    at: { step?: string; seat?: number } = {},
    fields: FormFields = {},
  ) {
    await runPage(run)
    const q = new URLSearchParams({ op })
    if (at.step !== undefined) q.set('step', at.step)
    if (at.seat !== undefined) q.set('seat', String(at.seat))
    return done(`/ui/runs/${run}/decide?${q}`, fields)
  }

  // ---------- bot：网络入口上的工具 ----------

  async function tool(role: string, name: string, args: Json = {}): Promise<Reply> {
    const r = await send(secretOf(role), 'POST', '/v1/mcp', callMsg(name, args), { Accept: ACCEPT })
    const said = r.body.result?.content?.[0]?.text
    return { ...r, body: said === undefined ? {} : JSON.parse(said) }
  }
  const good = (r: Reply): Json => {
    if (r.body.ok !== true) throw new Error(`${r.status} ${r.text}`)
    return r.body.data
  }
  /** 领下一件，把说明里列的几页读完；应当有。 */
  async function claim(role: string) {
    const data = good(await tool(role, 'task_claim'))
    if (data.brief === undefined) throw new Error(`${role} 没领到：${JSON.stringify(data)}`)
    const { brief } = data
    const [, ...pages] = (brief.playbook ?? []) as string[]
    for (const line of pages)
      good(await tool(role, 'kb_get', { id: line.split(' ')[0], task: brief.id }))
    return { role, id: brief.id as string, claim: data.claim.claim_id as string, brief }
  }
  type Held = Pick<Awaited<ReturnType<typeof claim>>, 'role' | 'id' | 'claim'>
  let keys = 0
  const report = (at: Held, body: Json) =>
    tool(at.role, 'raindown_report', {
      id: at.id,
      claim_id: at.claim,
      idempotency_key: `live-${keys++}`,
      ...body,
    })
  /** 交结果；模型照登记的报。 */
  async function submit(at: Held, summary: string, fields: Json) {
    const said = people[at.role]?.model
    return good(
      await report(at, { status: 'ready', summary, fields, ...(said ? { model: said } : {}) }),
    )
  }
  const readPart = (at: Held, sheet: string, part: number) =>
    tool(at.role, 'task_show', { id: at.id, claim_id: at.claim, doc: sheet, part })
  /** 照说明里写的办法读一份全文：从 1 起，接着读 next，空就是读完了。 */
  async function readDoc(at: Held, sheet: string): Promise<{ text: string; parts: number }> {
    let [text, parts] = ['', 0]
    for (let part: number | null = 1; part !== null; parts++) {
      const p = good(await readPart(at, sheet, part))
      text += p.text
      part = p.next
    }
    return { text, parts }
  }

  return {
    url,
    secretOf,
    send,
    user,
    unbound,
    page,
    post,
    addFlow,
    start,
    runPage,
    decide,
    project,
    tool,
    good,
    claim,
    report,
    submit,
    readPart,
    readDoc,
  }
}
