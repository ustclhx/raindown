import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { browserForms, type FillOptions, type FormFields } from './browser-form.ts'
import { DEVICE } from './connect-rig.ts'
import { startConnectHub } from './connect-start.ts'
import { callMsg, type EntryHub, type RpcDoc, toolDoc } from './mcp-entry-fixtures.ts'
import { memoryVault } from './memory-vault.ts'
import { cleanRoots, principalPath } from './roles-fixtures.ts'
import { tidyHtml } from './tidy-html.ts'
import { formTo, unescapeHtml } from './ui-fixtures.ts'
import { startReceiver } from './wake-hub-fixtures.ts'
import { visibleText, webWordingProblems } from './web-wording.ts'

/**
 * 接入 bot 从头走一遍（add-bot-connect 6.5）：真的中枢、真的登录后端，使用者那一头全经网页的表单，
 * bot 那一头照协议发请求。用例名后面的括号是对应的 Scenario；页面的写法另由 `ui-connect.test.ts` 查。
 */

setDefaultTimeout(60_000)
const roots: string[] = []
const hubs: EntryHub[] = []
const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
  for (const h of hubs.splice(0)) await h.hub.stop()
  cleanRoots(roots)
})

const WS = 'ws/demo'
const NEW = { kind: 'new', name: '设计师', workspaces: WS, principal_kind: 'automated' }

async function setup() {
  const vault = memoryVault()
  const { h, backend, client } = await startConnectHub(
    roots,
    hubs,
    {},
    {
      secrets: vault.hub,
    },
  )
  vault.install(h.home)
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
    o: FillOptions & { origin?: string | null; cookie?: string | null } = {},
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
          },
        }),
      ),
    )
  }
  /** 点“生成一段话”，从那段话里读出地址的码，和 bot 收到的一样。 */
  const message = async (role?: string) => {
    const made = await post('/ui/connect', role === undefined ? {} : { role })
    expect(made.status).toBe(303)
    const page = unescapeHtml((await get(made.location)).html)
    const code = /\/v1\/mcp\/([a-z0-9]{10})/.exec(page)?.[1] ?? ''
    expect(made.location).toBe(`/ui/connect/${code}`)
    return code
  }
  /** 批准以后页面自动去的那个地址里的授权码。 */
  const grantOf = (html: string) =>
    new URL(
      unescapeHtml(/http-equiv="refresh" content="1;url=([^"]+)"/.exec(html)?.[1] ?? ''),
    ).searchParams.get('code') ?? ''
  /** bot 拿着令牌在自己的地址上调一个工具。 */
  const tool = async (token: string, code: string, name: string, args: Record<string, unknown>) => {
    const r = await client.http(`/v1/mcp/${code}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify(callMsg(name, args)),
    })
    return toolDoc(r.body as RpcDoc)
  }
  /** 这个角色现在的登录：哪份凭据、哪一轮试一试。 */
  const loginOf = (role: string) => backend.service.logins(role).find((l) => l.ended === null)
  /** 照练习任务的说明做四步；`right: false` 时暗号填错。 */
  const practise = async (token: string, code: string, role: string, right = true) => {
    const login = loginOf(role)
    const run = login?.trial_run_id as string
    const trial = await h.user(`/v1/roles/${role}/trials/${run}`)
    const id = trial.body.data.main_task_id as string
    // 不带编号领：凭这份登录，先给的就是它自己的练习任务。
    const claimed = await tool(token, code, 'task_claim', {})
    expect(claimed.isError).toBe(false)
    expect(claimed.text).toContain(id)
    const shown = await tool(token, code, 'task_show', { id })
    const secret = /暗号：([A-Za-z0-9]{6})/.exec(shown.text)?.[1] ?? ''
    const decoy = trial.body.data.decoy_task_id as string
    const denied = await tool(token, code, 'task_show', { id: decoy })
    expect(denied.isError).toBe(true)
    const sent = await tool(token, code, 'raindown_report', {
      id,
      claim_id: /"claim_id":\s*"(c-[^"]+)"/.exec(claimed.text)?.[1],
      status: 'ready',
      summary: '照说明做完了',
      fields: { code: right ? secret : 'wrong1', denied: 'not_found' },
    })
    expect(sent.isError).toBe(false)
    const done = await h.user(`/v1/roles/${role}/trials/${run}`)
    expect([done.body.data.passed, done.body.data.credential_id]).toEqual([
      right,
      login?.credential_id,
    ])
    return run
  }
  const roles = () => readdirSync(dirname(principalPath(h.home, 'aa'))).sort()
  return { h, backend, client, vault, signIn, get, post, message, grantOf, tool, practise, roles }
}

test('生成一段话、登录、批准、自动试一试、填通知地址、重跑、断开、重接（从头接一个、自动试通、填通知网址、断开、重新登录）', async () => {
  const s = await setup()
  const rx = startReceiver()
  cleanups.push(() => rx.stop())
  const code = await s.message()
  const asked = await s.client.ask(code)
  // 从别的网站点进来：第一跳不带登录状态，先在站内再打开一次。
  const page = `/ui/connect/requests/${asked.id}`
  expect((await s.get(page, null)).html).toContain(`content="0;url=${page}?again=1"`)
  expect((await s.get(page)).text).toContain('它自称 Demo Client')
  const approved = await s.post(`${page}/approve`, NEW)
  expect(approved.text).toContain('已批准，正在回到')
  const token = await s.client.redeem(asked, s.grantOf(approved.html))
  expect(token.status).toBe(200)
  const access = token.body.access_token as string

  // 换到令牌时试一试已经开好，绑定的就是这份凭据。
  const at = `/ui/connect/${code}`
  expect((await s.get(at)).text).not.toContain('接好了')
  const role = s.backend.service.address(code)?.role as string
  const first = await s.practise(access, code, role, false)
  const failed = await s.get(at)
  expect(failed.text).toContain('接上了，但没有全部通过')

  // 派一张真实任务：没做通之前领不到。
  const made = await s.h.user('/v1/delivery-tasks', {
    goal: '真实任务',
    workspace: NEW.workspaces,
    assignee: role,
  })
  const real = made.body.data.task.id as string
  const early = await s.tool(access, code, 'task_claim', {})
  expect(early.text).toContain('"trial"')
  expect(early.text).not.toContain(real)

  // 重跑一次：开出来的是绑定同一份凭据的新一轮；做对了才写接好了。
  const rolePage = `/ui/roles/${role}`
  const form = formTo(failed.html, `${rolePage}/trials`) ?? ''
  const _once = /name="_once"[^>]*value="([^"]+)"/.exec(form)?.[1] ?? ''
  const rerun = await s.post(`${rolePage}/trials`, { _once })
  expect([rerun.status, rerun.location]).toEqual([303, at])
  expect(await s.practise(access, code, role)).not.toBe(first)
  expect((await s.get(at)).text).toContain('接好了，可以派任务了')

  // 做通以后，再来领给的就是真实任务。
  expect((await s.tool(access, code, 'task_claim', {})).text).toContain(real)
  expect((await s.h.user(`/v1/tasks/${real}/cancel`, {})).status).toBe(200)

  // 填通知地址和一个请求头：马上收到一次，文件里只有位置，页面只写主机名。
  const key = ['demo', 'value', 'x'.repeat(12)].join('-')
  const saved = await s.post(rolePage, {
    wake_mode: 'url',
    wake_url: `${rx.url('demo')}?k=${key}`,
    wake_auth_kind: 'none',
    wake_header_name: 'X-Demo-Key',
    wake_header_value: key,
  })
  expect(saved.status).toBe(303)
  expect(rx.count('demo')).toBe(1)
  const after = await s.get(saved.location)
  expect(after.text).toContain('试了一次通知（调用地址）：成功')
  expect(after.text).toContain('已设置（127.0.0.1）')
  expect(after.html).not.toContain(key)
  const file = readFileSync(principalPath(s.h.home, role), 'utf8')
  expect(file).not.toContain(key)
  expect(file.match(new RegExp(`secret://wake-secrets/${role}/[0-9a-f]{8}`, 'g'))).toHaveLength(2)

  // 断开全部：令牌当场失效，角色还在，写明要重新接入。
  const cut = await s.post(`${rolePage}/disconnect`)
  expect((await s.get(cut.location)).text).toContain('要再用它，请重新接入')
  expect(await s.client.call(access, code)).toBe(401)
  const lost = await s.get(at)
  expect(lost.text).toContain('现在没有连上')
  expect(lost.html).not.toContain('http-equiv="refresh"')
  expect(existsSync(principalPath(s.h.home, role))).toBe(true)

  // 重接：从角色页生成，只能确认接到它上面，没有多出角色。
  const before = s.roles()
  const next = await s.message(role)
  const again = await s.client.ask(next)
  const confirm = `/ui/connect/requests/${again.id}`
  const confirming = await s.get(confirm)
  expect(confirming.html).not.toMatch(/name="(?:name|workspaces|can)"/)
  expect(confirming.text).toContain('现在没有连上，批准后重新接上')
  const back = await s.post(`${confirm}/approve`, { kind: 'existing' })
  const renewed = await s.client.redeem(again, s.grantOf(back.html))
  expect(await s.client.call(renewed.body.access_token, next)).toBe(200)
  // 批准过的再点一次：写已经批准过，没有第二份授权码。
  const twice = await s.post(`${confirm}/approve`, { kind: 'existing' })
  expect(twice.text).toContain('已经批准过了')
  expect(twice.html).not.toContain('callback')
  // 只断开这一个连接，它的接入页也写没有连上。
  const [login] = s.backend.service.logins(role)
  await s.get(rolePage)
  const one = await s.post(`${rolePage}/credentials/${login?.credential_id}/revoke`)
  const left = await s.get(one.location)
  expect(left.text).toContain('已断开这个连接，那个 bot 现在不能领任务、交结果了')
  expect(left.html).not.toContain('回第 3 步')
  expect(await s.client.call(renewed.body.access_token, next)).toBe(401)
  expect((await s.get(`/ui/connect/${next}`)).text).toContain('现在没有连上')
  expect(s.roles()).toEqual(before)
})

test('登录信息被重复使用：角色页写明原因；去掉这一条之后不再列出，角色还在，能重新接入（续期令牌被偷用、断开）', async () => {
  const s = await setup()
  const login = await s.client.signIn()
  expect((await s.client.refresh(login.asked, login.refresh)).status).toBe(200)
  // 旧的续期令牌又来一次：整份作废。
  expect((await s.client.refresh(login.asked, login.refresh)).status).toBe(400)
  const rolePage = `/ui/roles/${login.role}`
  const before = await s.get(rolePage)
  expect(before.text).toContain('登录信息被重复使用，已断开，请重新登录')
  expect(before.text).toContain('去掉这一条')
  expect(before.text).not.toContain('断开这个连接')
  const gone = await s.post(`${rolePage}/credentials/${login.credential}/revoke`)
  const after = await s.get(gone.location)
  expect(after.text).toContain('已去掉这一条。')
  expect(after.text).not.toContain('那个 bot 现在不能领任务')
  expect(after.html).not.toContain(`data-login="${login.credential}"`)
  expect(after.text).toContain('现在没有连接')
  expect(s.roles()).toContain(`${login.role}.yaml`)
  expect((await s.get(`/ui/connect/${login.code}`)).text).toContain('现在没有连上')
  const again = await s.client.signIn(login.code)
  expect(again.role).toBe(login.role)
})

test('核对码：没输对之前哪一页都没有码和申请编号，直接打开、直接批准都不行；输对后批准，bot 自己取到令牌（核对码不能绕过输入、核对后批准）', async () => {
  const s = await setup()
  const code = await s.message()
  const client_id = await s.client.register()
  const resource = s.client.urlOf(code)
  const device = await s.client.post('/oauth/device_authorization', { client_id, resource })
  const user_code = device.body.user_code as string
  const poll = () =>
    s.client.post('/oauth/token', {
      grant_type: DEVICE,
      device_code: device.body.device_code,
      client_id,
      resource,
    })
  // 申请编号只在中枢里：输对以前，哪一页都不给，猜到了也打不开、批准不了。
  const pages = ['/ui/connect', '/ui/roles', '/ui/connect/code', `/ui/connect/${code}`]
  for (const path of pages) {
    const { html } = await s.get(path)
    for (const text of [user_code, user_code.replace('-', ''), '/ui/connect/requests/'])
      expect(html).not.toContain(text)
  }
  const wrong = await s.post('/ui/connect/code', { user_code: 'ZZZ-ZZZ' })
  expect(wrong.text).toContain('没有找到这个核对码')
  const before = s.roles()
  const typed = await s.post('/ui/connect/code', { user_code: user_code.toLowerCase() })
  expect(typed.location).toMatch(/^\/ui\/connect\/requests\/[\w-]+$/)
  // 另一次网页登录没输过，拿到编号也打不开、批准不了。
  const other = await s.signIn()
  expect((await s.get(typed.location, other)).text).toContain('这个申请不在了')
  const stolen = await s.post(`${typed.location}/approve`, NEW, { cookie: other })
  expect(stolen.text).toContain('这个申请不在了')
  expect(s.roles()).toEqual(before)
  expect((await poll()).body.error).toBe('authorization_pending')

  expect((await s.get(typed.location)).text).toContain(user_code)
  const approved = await s.post(`${typed.location}/approve`, NEW)
  expect(approved.location).toBe(`/ui/connect/${code}`)
  // 取得太勤会让它慢下来，隔够了再取。
  let got = await poll()
  for (let i = 0; i < 6 && got.status !== 200; i++) {
    await Bun.sleep(5000)
    got = await poll()
  }
  expect(await s.client.call(got.body.access_token, code)).toBe(200)
})

describe('批准页的防护', () => {
  test('拒绝后留在本站，没有建角色；这张申请不能再批准（拒绝不跳走）', async () => {
    const s = await setup()
    const asked = await s.client.ask(await s.message())
    const page = `/ui/connect/requests/${asked.id}`
    const before = s.roles()
    const denied = await s.post(`${page}/deny`)
    expect([denied.status, denied.location]).toEqual([200, ''])
    expect(denied.text).toContain('已拒绝')
    expect(denied.html).not.toContain('http-equiv="refresh"')
    expect(denied.html).not.toContain('<script>')
    // 告诉对方的链接里只有“已拒绝”，没有授权码。
    const told = /href="(http:\/\/127\.0\.0\.1:51945[^"]*)"/.exec(denied.html)?.[1] ?? ''
    const params = new URL(unescapeHtml(told)).searchParams
    expect([params.get('error'), params.get('code')]).toEqual(['access_denied', null])
    expect((await s.post(`${page}/approve`, NEW)).text).toContain('这个申请不在了')
    expect(s.roles()).toEqual(before)
  })

  test('不能被嵌进别的网页；别的网站、没有来源、没登录的提交都不算数（被嵌进别的网页）', async () => {
    const s = await setup()
    const code = await s.message()
    const asked = await s.client.ask(code)
    const page = `/ui/connect/requests/${asked.id}`
    const before = s.roles()
    const replies = [
      await s.get('/ui/connect'),
      await s.get('/ui/connect/code'),
      await s.get(`/ui/connect/${code}`),
      await s.get(page),
      await s.get(page, null),
      await s.get('/ui/connect/problem/return-address', null),
    ]
    for (const action of ['approve', 'deny']) {
      for (const origin of ['https://evil.example', 'null', null]) {
        const r = await s.post(`${page}/${action}`, NEW, { origin })
        expect(r.status).toBe(403)
        replies.push(r)
      }
      const out = await s.post(`${page}/${action}`, NEW, { cookie: null })
      expect(out.text).not.toContain('已批准')
      replies.push(out)
    }
    for (const r of replies) {
      expect(r.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
      expect(r.headers.get('x-frame-options')).toBe('DENY')
    }
    expect(s.roles()).toEqual(before)
    // 申请还在，本人照样能批准；批准后那一页也不能被嵌。
    const approved = await s.post(`${page}/approve`, NEW)
    expect(approved.text).toContain('已批准，正在回到')
    expect(approved.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
    expect(s.roles()).toHaveLength(before.length + 1)
  })
})

test('网页上填的新密钥中枢读不出来：没有保存，直接写明没换成，文件不变，密钥库里没留下（新密钥读不出来）', async () => {
  const s = await setup()
  const rx = startReceiver()
  cleanups.push(() => rx.stop())
  const before = readFileSync(principalPath(s.h.home, 'aa'), 'utf8')
  s.vault.breakLoad()
  const fields = { wake_mode: 'url', wake_url: rx.url('demo'), wake_auth_kind: 'none' }
  const r = await s.post('/ui/roles/aa', fields)
  expect(r.status).toBe(422)
  expect(r.text).toContain('新填的密钥现在读不出来，所以没有保存，原来的设置照旧')
  expect(readFileSync(principalPath(s.h.home, 'aa'), 'utf8')).toBe(before)
  expect(s.vault.values.size).toBe(0)
  expect(rx.count('demo')).toBe(0)
})
