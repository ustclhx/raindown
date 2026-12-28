import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import {
  fail,
  loadPrincipal,
  raindownPaths,
  trialPrompt,
  WAKE_BODY_DEFAULT,
  type WakeRecentRecord,
} from '@raindown/core'
import { CONNECT_PROBLEMS } from '../src/connect/types.ts'
import { createPrincipalService } from '../src/index.ts'
import type { PrincipalService } from '../src/principals/service.ts'
import { createTrialService, type TrialService } from '../src/principals/trial.ts'
import { connectMessage } from '../src/ui/connect-routes.tsx'
import { CONNECT_FAKE } from './connect-fake.ts'
import { CONNECT_ROLES, demoConnect } from './connect-pages.ts'
import { WS } from './delivery-fixtures.ts'
import { credId, principalPath } from './roles-fixtures.ts'
import { formTo, HOST, type UiEnv, uiEnv, unescapeHtml } from './ui-fixtures.ts'
import { visibleText, webWordingProblems } from './web-wording.ts'

/**
 * 接入 bot 的页面与角色页上的连接（add-bot-connect 第 6 块）。用例名后面的括号是对应的 Scenario。
 * 登录后端用 `connect-fake.ts`；角色、凭据、试单是真的。取回的每一页都查网页说法。
 */

const NOW = Date.parse('2026-12-22T10:00:00.000Z')
const { codes, requests, user_codes, roles } = CONNECT_FAKE

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

async function setup(
  o: {
    recent?: WakeRecentRecord[]
    /** 试一次通知时收到的地址和请求头：密钥位置已换成存着的值。 */
    sent?: Record<string, string>[]
    vault?: Map<string, string> | null
    trials?: (real: TrialService) => TrialService
    principals?: (real: PrincipalService) => PrincipalService
    /** 页面和试单服务读的账本。 */
    ledger?: (real: UiEnv['store']) => UiEnv['store']
  } = {},
) {
  const connect = demoConnect(NOW)
  const e = await uiEnv({
    roles: true,
    extraRoles: CONNECT_ROLES,
    clock: Object.assign(() => NOW, { peek: () => NOW, advance: () => {} }) as never,
    ...(o.vault === undefined ? {} : { vault: o.vault }),
    ui: (env, { store, values }) => {
      const tokens = env.tokens as NonNullable<typeof env.tokens>
      const ledger = o.ledger?.(env.store) ?? env.store
      const real = createTrialService({ home: env.home, tokens, ledger, now: () => NOW })
      const principals = createPrincipalService({
        entryOf: () => [],
        home: env.home,
        tokens,
        ledger: env.store,
        recentWakes: (id) => (id === 'ee' ? (o.recent ?? []) : []),
      })
      const { sent } = o
      return {
        connect: connect.service,
        roles: {
          principals: o.principals?.(principals) ?? principals,
          trials: o.trials?.(real) ?? real,
          ledger,
          secretsOptions: store,
          secret: (path) => values.get(path),
          ...(sent
            ? {
                wakeTest: async (id) => {
                  const role = await loadPrincipal(env.home, id)
                  const wake = role.ok ? role.data.wake : undefined
                  if (!wake || !('url' in wake)) return { status: 'not_configured' as const }
                  const read = (v: string) => values.get(v.replace(/^secret:\/\//, '')) ?? v
                  sent.push(
                    Object.fromEntries(
                      Object.entries({
                        url: wake.url,
                        ...(wake.authorization ? { authorization: wake.authorization } : {}),
                        ...wake.headers,
                      }).map(([k, v]) => [k, read(v)]),
                    ),
                  )
                  return { status: 'done' as const, method: 'url', result: 'ok', duration_ms: 12 }
                },
              }
            : {}),
        },
      }
    },
  })
  cleanups.push(() => e.cleanup())
  const get = async (path: string, opts?: Parameters<UiEnv['get']>[1]) => {
    const r = await e.get(path, opts)
    expect(webWordingProblems(r.html)).toEqual([])
    return { ...r, text: visibleText(r.html).replace(/\s+/g, ' ') }
  }
  const post = async (...args: Parameters<UiEnv['post']>) => {
    const r = await e.post(...args)
    expect(webWordingProblems(r.html)).toEqual([])
    return { ...r, text: visibleText(r.html).replace(/\s+/g, ' ') }
  }
  return { e, get, post, connect, ready: () => connect.ready(e) }
}

const request = (id: string, action = '') => `/ui/connect/requests/${id}${action}`
const roleCount = async (e: UiEnv) => {
  const r = await e.principals?.list()
  return r?.ok ? r.data.roles.length : -1
}

describe('接入页（bot-connect "接入页"）', () => {
  test('点一次生成一段话：有工具名字、地址和三步，写明注意的几件事；这一页没有别的必点', async () => {
    const { get, post, connect } = await setup()
    const start = await get('/ui/connect')
    expect(start.text).toContain('一段话只能接一个 bot，30 分钟内有效')
    expect(start.text).toContain('你批准之前，它什么都看不到')
    expect(start.text).toContain('只能接这台电脑上的 bot')
    // 几条出路：核对码、填请求头、手动填写。
    expect(start.html).toContain('href="/ui/connect/code"')
    expect(start.html).toMatch(/href="\/ui\/connect\/header"[^>]*>填请求头接入/)
    expect(start.html).toMatch(/href="\/ui\/roles\/new\/start"[^>]*>查看填写内容/)

    const made = await post('/ui/connect')
    expect(made.status).toBe(303)
    const code = /^\/ui\/connect\/([a-z0-9]{10})$/.exec(made.location ?? '')?.[1] ?? ''
    const url = connect.service.address(code)?.url ?? ''
    const shown = await get(made.location ?? '')
    expect(unescapeHtml(shown.html)).toContain(connectMessage(url))
    expect(shown.text).toContain('还剩 30 分钟')
    expect(shown.html).toContain('http-equiv="refresh"')
    const message = connectMessage(url)
    for (const part of [
      '名字：raindown',
      url,
      '不要加到这台电脑上所有程序共用的设置里',
      '共用设置里的不要动',
      '把批准链接发给我',
      'script -q /dev/null claude mcp login raindown',
      `orca bot tools add ${url} --name raindown-bot`,
      `codex mcp add raindown --url ${url}`,
      `agy mcp add --type http raindown ${url}`,
      '重开会话',
      'task_claim',
      '直接告诉我是哪一步',
    ])
      expect(message).toContain(part)
  })

  test('叫 bot 用工具时不写死工具的名字：各处名字不同，共用设置里可能正好有个同名的，连的是别的身份', () => {
    const url = 'http://127.0.0.1:7477/v1/mcp/abcdefghjk'
    for (const text of [connectMessage(url), trialPrompt('t-20261228-000000-aaaaaa')])
      expect(text).not.toMatch(/(调用|使用|用)\s*raindown|raindown(-bot)?\s*(的|里)/)
    expect(connectMessage(url)).toContain('你这次新加的那个工具里的 task_claim')
  })

  test('重新生成只作废被替换的那一段；作废的写不能用了，从没有过的是另一页（专用地址"过期"）', async () => {
    const { get, post, connect } = await setup()
    await get(`/ui/connect/${codes.waiting}`)
    const next = await post('/ui/connect', { replaces: codes.waiting })
    expect(next.status).toBe(303)
    expect(connect.service.address(codes.waiting)?.state).toBe('closed')
    expect(connect.service.address(codes.browser)?.state).toBe('open')
    const old = await get(`/ui/connect/${codes.waiting}`)
    const expired = await get(`/ui/connect/${codes.expired}`)
    for (const p of [old, expired]) {
      expect(p.text).toContain('这段话不能用了')
      expect(formTo(p.html, '/ui/connect')).toContain('重新生成一段')
    }
    expect((await get('/ui/connect/nope')).status).toBe(404)
    // 已经接上的不能换掉：回到它那一页。
    const bound = await post('/ui/connect', { replaces: codes.connected }, { handmade: true })
    expect(bound.location).toBe(`/ui/connect/${codes.connected}`)
  })

  test('从角色页来的，重新生成仍只接到它；指定别的角色被拒，旧的照旧能用（重新生成从角色页来的地址）', async () => {
    const { get, post, connect } = await setup()
    const page = await get(`/ui/connect/${codes.switching}`)
    expect(page.text).toContain('把这段话发给要接“翻译”的 bot')
    const other = await post(
      '/ui/connect',
      { replaces: codes.switching, role: roles.relogin },
      { handmade: true },
    )
    expect(other.status).toBeGreaterThanOrEqual(400)
    expect(connect.service.address(codes.switching)?.state).toBe('open')
    await get(`/ui/connect/${codes.switching}`)
    const next = await post('/ui/connect', { replaces: codes.switching })
    const code = (next.location ?? '').split('/').at(-1) ?? ''
    expect(connect.service.address(code)?.role).toBe(roles.switching)
  })

  test('接过又断开、批准后没来连：写现在没有连上、可以重新接入，不再自动刷新；刚批准的照旧等（断开后再看、批准后没来）', async () => {
    const { get, post, connect } = await setup()
    const at = `/ui/connect/${codes.switching}`
    const lost = async (path: string, role: string) => {
      const p = await get(path)
      expect(p.text).toContain('现在没有连上')
      expect(p.text).not.toContain('等它连上来')
      expect(p.html).not.toContain('http-equiv="refresh"')
      expect(formTo(p.html, '/ui/connect')).toContain(`name="role" value="${role}"`)
      expect(formTo(p.html, '/ui/connect')).toContain('重新接入')
    }
    await post(request(requests.switching, '/approve'))
    const fresh = await get(at)
    expect(fresh.text).toContain('已批准，等它连上来')
    expect(fresh.html).toContain('http-equiv="refresh"')
    connect.fake.advance(60_000)
    await lost(at, roles.switching)
    await post(`/ui/roles/${roles.relogin}/disconnect`)
    await lost(`/ui/connect/${codes.relogin}`, roles.relogin)
  })

  test('角色已经删掉：旧的那一页还能重新生成，生成的是给新接入的（删掉角色）', async () => {
    const { e, get, post, connect } = await setup()
    await e.principals?.remove(roles.switching)
    await connect.fake.removeRole(roles.switching)
    const old = await get(`/ui/connect/${codes.switching}`)
    expect(old.text).toContain('这段话不能用了')
    expect(formTo(old.html, '/ui/connect')).not.toContain('name="role"')
    const next = await post('/ui/connect')
    expect(next.status).toBe(303)
    const code = (next.location ?? '').split('/').at(-1) ?? ''
    expect(connect.service.address(code)).toMatchObject({ state: 'open', role: null })
  })

  test('平台没弹出网页：接入页和角色列表都有同一张批准页的入口（平台没弹出网页）', async () => {
    const { get } = await setup()
    for (const path of ['/ui/connect', '/ui/roles']) {
      const p = await get(path)
      expect(p.text).toContain('有一个 bot 想接入，等你批准')
      expect(p.text).toContain('它自称 Demo Client · 还剩 10 分钟')
      expect(p.html).toContain(`href="${request(requests.browser)}"`)
    }
    // 一段话自己的页面上只有接这一段的，别的申请不混进来。
    const own = await get(`/ui/connect/${codes.browser}`)
    expect(own.html).toContain(request(requests.browser))
    expect(own.html).not.toContain(request(requests.verified))
  })

  test('没输对核对码之前，哪一页的源码里都没有核对码和申请编号（核对码不能绕过输入）', async () => {
    const { get } = await setup()
    const seen = await Promise.all(
      [
        '/ui/connect',
        '/ui/roles',
        '/ui/connect/code',
        `/ui/connect/${codes.code_waiting}`,
        `/ui/roles/${roles.connected}`,
      ].map((p) => get(p)),
    )
    for (const p of seen) {
      for (const secret of [user_codes.waiting, 'BDFKMP', requests.code_waiting])
        expect(p.html).not.toContain(secret)
    }
    expect(seen[0]?.text).toContain('有一个 bot 在等你输入核对码')
    expect(seen[1]?.text).toContain('有一个 bot 在等你输入核对码')
    const guess = await get(request(requests.code_waiting))
    expect(guess.status).toBeGreaterThanOrEqual(400)
    expect(guess.text).toContain('这个申请不在了')
    expect(guess.html).not.toContain(user_codes.waiting)
  })
})

describe('批准页（bot-connect "批准页"）', () => {
  const values = { kind: 'new', name: '设计师', workspaces: WS }

  test('从生成到批准一共三下：生成、复制、批准；批准后经站内一页回到对方（从头接一个、批准）', async () => {
    const { get, post, connect } = await setup()
    const made = await post('/ui/connect')
    const code = (made.location ?? '').split('/').at(-1) ?? ''
    connect.fake.client.ask(code, { id: 'req-new' })
    const page = await get(request('req-new'))
    expect(formTo(page.html, request('req-new', '/approve'))).not.toBeNull()
    const done = await post(request('req-new', '/approve'), values)
    expect(done.status).toBe(200)
    expect(done.text).toContain('已批准，正在回到 这台电脑上的程序')
    const back = unescapeHtml(
      /http-equiv="refresh" content="1;url=([^"]+)"/.exec(done.html)?.[1] ?? '',
    )
    expect(back).toStartWith('http://127.0.0.1:51945/callback?')
    // 不自动过去时，点的是同一个地址。
    expect(unescapeHtml(done.html)).toContain(`href="${back}"`)
    expect(done.res.headers.get('cache-control')).toContain('no-store')
    expect(connect.service.address(code)?.state).toBe('bound')
    expect((await get(`/ui/connect/${code}`)).text).toContain('已批准，等它连上来')
  })

  test('名字标明是自称、没有核对过身份；核对过的写主机名；写明回到哪里、还剩多久、重要的事仍要同意（冒充的名字）', async () => {
    const { get, connect } = await setup()
    connect.fake.client.ask(codes.waiting, { id: 'req-fake', name: 'Claude Code' })
    const p = await get(request('req-fake'))
    expect(p.text).toContain('它自称 Claude Code')
    expect(p.text).toContain('没有核对过身份')
    expect(p.text).toContain('批准后回到 这台电脑上的程序')
    expect(p.text).toContain('还剩 10 分钟')
    expect(p.text).toContain('不是你刚才接的 bot，就点“拒绝”')
    expect(p.text).toContain('重要的事仍然要你同意')
    const verified = await get(request(requests.verified))
    expect(verified.text).toContain('已核对，来自 client.example')
    expect(verified.text).not.toContain('没有核对过身份')
  })

  test('名字里看不见的字符、标签和很长的一串都不会改变页面', async () => {
    const { get, connect } = await setup()
    connect.fake.client.ask(codes.waiting, {
      id: 'req-odd',
      name: `<b>假\u202e的</b>${'长'.repeat(500)}`,
    })
    const p = await get(request('req-odd'))
    expect(p.html).not.toContain('<b>')
    expect(p.html).not.toContain('\u202e')
    expect(p.html).not.toContain('长'.repeat(100))
  })

  test('没选项目、没起名都不批准，申请还在，填过的留着；改好再点就成', async () => {
    const { post } = await setup()
    const bad = await post(request(requests.browser, '/approve'), {
      kind: 'new',
      name: '设计师',
      can: 'task_propose',
    })
    expect(bad.status).toBe(422)
    expect(bad.text).toContain('还没有批准')
    expect(bad.html).toContain('value="设计师"')
    expect(bad.html).toMatch(/value="task_propose"[^>]*checked/)
    expect((await post(request(requests.browser, '/approve'), values)).status).toBe(200)
  })

  test('已有的角色只能确认或拒绝：写明已经接了谁、旧的会不会断；没有可改的权限（同一段话发给了两个 bot、换平台）', async () => {
    const { get, post, connect } = await setup()
    const again = await get(request(requests.relogin))
    expect(again.text).toContain('这个地址已经接了“审稿人”')
    expect(again.text).toContain('原来的会断开')
    const other = await get(request(requests.switching))
    expect(other.text).toContain('原来的照常能用')
    for (const p of [again, other])
      expect(p.html).not.toMatch(/name="(?:name|workspaces|can|reads_external|principal_kind)"/)
    const before = connect.service.logins(roles.relogin)
    expect((await post(request(requests.relogin, '/deny'))).status).toBe(200)
    expect(connect.service.logins(roles.relogin)).toEqual(before)
  })

  test('没登录点进来：先在站内再打开一次，还没有才请登录，登录后回到同一张批准页（从聊天网页点进来）', async () => {
    const { e, get } = await setup()
    const path = request(requests.browser)
    const first = await get(path, { cookie: null })
    expect(first.status).toBe(200)
    expect(first.text).toContain('正在打开')
    expect(first.html).not.toContain('Demo Client')
    const again = `${path}?again=1`
    expect(first.html).toContain(`content="0;url=${again}"`)
    // 已经登录的，第二跳带上了登录状态，直接看到批准页。
    expect((await get(again)).text).toContain('让这个 bot 接进来？')
    // 真的没登录：和别的页一样请登录，不再转圈；登录后回来的地址由登录页带着。
    const out = await e.get(again, { cookie: null, accept: 'text/html' })
    expect(out.html).not.toContain('正在打开')
    expect(out.html).not.toContain('Demo Client')
    expect([302, 303, 401]).toContain(out.status)
  })

  test('不能被嵌进别的网页；从别的网站提交的返回 403，没登录的不处理，都没有建角色（被嵌进别的网页）', async () => {
    const { e, get, post, connect } = await setup()
    const page = await get(request(requests.browser))
    expect(page.res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
    const count = await roleCount(e)
    for (const path of [
      '/ui/connect',
      '/ui/connect/code',
      request(requests.browser, '/approve'),
      request(requests.browser, '/deny'),
      `/ui/roles/${roles.connected}/disconnect`,
    ]) {
      expect((await post(path, values, { origin: 'https://evil.example' })).status).toBe(403)
      expect((await post(path, values, { origin: null })).status).toBe(403)
      const out = await e.post(path, values, { cookie: null })
      expect(out.status === 401 || out.status === 303 || out.html.includes('登录')).toBe(true)
    }
    expect(await roleCount(e)).toBe(count)
    expect(connect.service.address(codes.browser)?.state).toBe('open')
    expect(connect.service.request(requests.browser, '')).not.toBeNull()
    expect(connect.service.logins(roles.connected)).toHaveLength(2)
  })

  test('连点两下批准、退回去再点：写已经批准过了、去哪看，不再给一遍授权码；另一张申请不在了（连点两下、同时点两次、同一地址两张申请）', async () => {
    const { e, get, post, connect } = await setup()
    connect.fake.client.ask(codes.browser, { id: 'req-second' })
    await get(request('req-second'))
    const page = request(requests.browser)
    expect((await post(`${page}/approve`, values)).status).toBe(200)
    const count = await roleCount(e)
    const again = await post(`${page}/approve`, values)
    const denied = await post(`${page}/deny`)
    const reopened = await get(page)
    expect([again.status, denied.status, reopened.status]).toEqual([200, 410, 200])
    for (const late of [again, denied, reopened]) {
      expect(late.text).toContain('已经批准过了')
      expect(late.html).not.toContain('http-equiv="refresh"')
      expect(late.html).not.toContain('callback')
    }
    for (const late of [again, reopened])
      expect(late.html).toMatch(new RegExp(`href="/ui/connect/${codes.browser}"[^>]*>看它接好没有`))
    const role = connect.service.address(codes.browser)?.role
    expect(denied.text).toContain('所以这次没有拒绝')
    expect(denied.html).toMatch(new RegExp(`href="/ui/roles/${role}"[^>]*>打开“[^”]+”去断开`))
    const other = await post(request('req-second', '/approve'), values)
    expect(other.status).toBe(410)
    expect(other.text).toContain('这个申请不在了')
    expect(await roleCount(e)).toBe(count)
  })

  test('有脚本时点了批准，按钮写正在批准、不能再点', async () => {
    const { get } = await setup()
    const { html } = await get(request(requests.browser))
    expect(html).toMatch(/<form[^>]*data-form="connect-approve"[^>]*data-busy-text="正在批准"/)
  })

  test('批准后回到哪里，批准页和批准后的一页都写返回地址的主机，不是核对过的身份那个（批准、冒充的名字）', async () => {
    const { get, post, connect } = await setup()
    connect.fake.client.ask(codes.waiting, {
      id: 'req-host',
      verified_host: 'identity.example',
      return_to: { host: 'return.example', local: false },
    })
    const page = await get(request('req-host'))
    expect(page.text).toContain('已核对，来自 identity.example')
    expect(page.text).toContain('批准后回到 return.example')
    const done = await post(request('req-host', '/approve'), values)
    expect(done.text).toContain('已批准，正在回到 return.example')
    expect(done.text).not.toContain('identity.example')
  })

  test('多带了不认识的一项：400，没有批准，没有建角色', async () => {
    const { e, post, connect } = await setup()
    const count = await roleCount(e)
    const r = await post(
      request(requests.browser, '/approve'),
      { ...values, extra: '1' },
      { handmade: true },
    )
    expect(r.status).toBe(400)
    expect(await roleCount(e)).toBe(count)
    expect(connect.service.address(codes.browser)?.state).toBe('open')
    expect(connect.service.request(requests.browser, '')).not.toBeNull()
  })

  test('断开以后重新接入：批准页写现在没有连上，不说原来的会断开、也不说照常能用（断开后重新接入）', async () => {
    const { get, post, connect, ready } = await setup()
    await ready()
    await post(`/ui/roles/${roles.relogin}/disconnect`)
    const made = await connect.service.createAddress({ role: roles.relogin })
    if (!made.ok) throw new Error('没有生成地址')
    for (const [id, code] of [
      ['req-same', codes.relogin],
      ['req-next', made.data.code],
    ] as const) {
      connect.fake.client.ask(code, { id })
      const { text } = await get(request(id))
      expect(text).toContain('“审稿人”现在没有连上，批准后重新接上')
      expect(text).not.toMatch(/原来的(?:会断开|照常能用)/)
    }
  })

  test('拒绝后停在本站，写已拒绝和对方的主机；不会自己过去，要点链接（拒绝不跳走）', async () => {
    const { post } = await setup()
    const r = await post(request(requests.verified, '/deny'))
    expect(r.status).toBe(200)
    expect(r.location).toBeNull()
    expect(r.text).toContain('已拒绝')
    expect(r.text).toContain('client.example')
    expect(r.html).not.toContain('http-equiv="refresh"')
    expect(unescapeHtml(r.html)).toContain(
      'href="https://client.example/callback?error=access_denied',
    )
  })
})

describe('核对码（bot-connect "核对码"）', () => {
  const enter = (post: Awaited<ReturnType<typeof setup>>['post'], user_code: string) =>
    post('/ui/connect/code', { user_code })

  test('小写、不带短横线也认；看到同一张批准页和这个码；批准后等它自己来取（核对后批准）', async () => {
    const { get, post } = await setup()
    expect((await get('/ui/connect/code')).text).toContain('只输入你自己的 bot 刚刚给你的核对码')
    const ok = await enter(post, 'bdfkmp')
    expect(ok.status).toBe(303)
    // 地址里没有核对码。
    expect(ok.location).toBe(request(requests.code_waiting))
    const page = await get(ok.location ?? '')
    expect(page.text).toContain('BDF-KMP')
    const done = await post(request(requests.code_waiting, '/approve'), {
      kind: 'new',
      name: '设计师',
      workspaces: WS,
    })
    expect(done.location).toBe(`/ui/connect/${codes.code_waiting}`)
  })

  test('输错 5 次就锁住，写明什么时候再试，这时输对的也不受理（乱猜）', async () => {
    const { post } = await setup()
    const first = await enter(post, 'ZZZ-ZZZ')
    expect(first.text).toContain('没有找到这个核对码')
    expect(first.html).not.toContain('ZZZ-ZZZ')
    for (let i = 0; i < 3; i++) await enter(post, 'ZZZ-ZZZ')
    const locked = await enter(post, 'ZZZ-ZZZ')
    expect(locked.text).toMatch(/输错太多次了，请在 \d\d:\d\d 以后再输/)
    const right = await enter(post, user_codes.waiting)
    expect(right.status).not.toBe(303)
    expect(right.text).toContain('输错太多次了')
  })

  test('在别的登录里输对的，这里打开和提交都不在（换个会话）', async () => {
    const { get, post } = await setup()
    const page = await get(request(requests.code_entered))
    expect(page.text).toContain('这个申请不在了')
    const sent = await post(
      request(requests.code_entered, '/approve'),
      { kind: 'new' },
      { handmade: true },
    )
    expect(sent.text).toContain('这个申请不在了')
    expect((await enter(post, user_codes.entered)).status).not.toBe(303)
  })
})

describe('登录开不了头的说明', () => {
  test('五种原因不登录也能看，登没登录一个样，不带请求里的内容，不能被嵌；表外的是 404', async () => {
    const { get } = await setup()
    for (const reason of Object.keys(CONNECT_PROBLEMS)) {
      const path = `/ui/connect/problem/${reason}?client=evil-name`
      const out = await get(path, { cookie: null })
      expect(out.status).toBe(200)
      expect(out.html).toBe((await get(path)).html)
      expect(out.html).not.toContain('evil-name')
      expect(out.res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
    }
    const unreachable = await get('/ui/connect/problem/identity-unreachable', { cookie: null })
    expect(unreachable.text).toContain('请在它那里重试；仍然失败，可以手动填写')
    expect((await get('/ui/connect/problem/toString', { cookie: null })).status).toBe(404)
  })
})

describe('试一试（role-onboarding "接上后自动试一试"、"换会话后试单照样能做完"）', () => {
  test('四步都过才写接好了；做到一半、没过的各写各的；两个连接各看各的（自动试通、重跑）', async () => {
    const { get, ready } = await setup()
    await ready()
    const passed = await get(`/ui/connect/${codes.connected}`)
    expect(passed.text).toContain('接好了，可以派任务了')
    expect(passed.text).toContain('它下次来的时候会自己查有没有任务')
    expect(passed.html).not.toContain('http-equiv="refresh"')
    const half = await get(`/ui/connect/${codes.connected_second}`)
    expect(half.text).not.toContain('接好了')
    expect(half.html).toContain('data-nudge')
    expect(half.html).toContain('http-equiv="refresh"')
    expect(half.html.match(/data-passed="true"/g)).toHaveLength(1)
    const failed = await get(`/ui/connect/${codes.relogin}`)
    expect(failed.text).toContain('接上了，但没有全部通过')
    expect(failed.text).not.toContain('接好了')
    // 角色页上每个连接也只写自己那一轮。
    const role = await get(`/ui/roles/${roles.connected}`)
    expect(role.html).toMatch(new RegExp(`href="/ui/connect/${codes.connected}"[^>]*>试一试通过了`))
    expect(role.html).toMatch(
      new RegExp(`href="/ui/connect/${codes.connected_second}"[^>]*>试一试还没做完`),
    )
  })

  test('重跑带的是这个连接自己的凭据，回到它自己的页面；同一张表单交两次只跑一轮（重跑）', async () => {
    const started: (string | undefined)[] = []
    const { e, get, post, ready } = await setup({
      trials: (real) => ({
        ...real,
        start: (id, credential) => {
          started.push(credential)
          return real.start(id)
        },
      }),
    })
    await ready()
    started.length = 0
    const page = await get(`/ui/connect/${codes.connected_second}`)
    const action = `/ui/roles/${roles.connected}/trials`
    const form = formTo(page.html, action) ?? ''
    const _once = e.hidden(form, '_once')
    for (let i = 0; i < 2; i++)
      expect((await post(action, { _once })).location).toBe(`/ui/connect/${codes.connected_second}`)
    expect(started).toEqual([credId(42)])
  })

  test('一个角色页面上的重跑，拿到别的角色那里交：不受理，没有开出新的一轮', async () => {
    const started: string[] = []
    const { e, get, post, ready } = await setup({
      trials: (real) => ({
        ...real,
        start: (id) => {
          started.push(id)
          return real.start(id)
        },
      }),
    })
    await ready()
    started.length = 0
    const page = await get(`/ui/connect/${codes.connected_second}`)
    const own = `/ui/roles/${roles.connected}/trials`
    const _once = e.hidden(formTo(page.html, own) ?? '', '_once')
    const r = await post(`/ui/roles/${roles.relogin}/trials`, { _once }, { handmade: true })
    expect(r.status).toBe(409)
    expect(started).toEqual([])
    // 在自己那里照样能用。
    expect((await post(own, { _once })).status).toBe(303)
    expect(started).toEqual([roles.connected])
  })

  test('断开的写原因和重新接入（截走的授权码、续期令牌被偷用）', async () => {
    const { get } = await setup()
    for (const [code, text] of [
      [codes.reused, '登录信息被重复使用，已断开，请重新登录'],
      [codes.login_expired, '太久没有用，登录已过期，请重新登录'],
    ] as const) {
      const p = await get(`/ui/connect/${code}`)
      expect(p.text).toContain(text)
      expect(formTo(p.html, '/ui/connect')).toContain(`name="role" value="${roles.ended}"`)
    }
    const role = await get(`/ui/roles/${roles.ended}`)
    expect(role.text).toContain('登录信息被重复使用，已断开，请重新登录')
    expect(role.text).toContain('还没连上')
    expect(role.text).not.toMatch(/在线|离线/)
  })
})

describe('角色页的连接（role-identity "登录签发的凭据在同一处管理"、bot-connect "断开"）', () => {
  test('登录的和手动的都列出：登录的写哪个工具、什么时候接上和来过，没有文件位置；单独断开一个，另一个照常（两种都在列表里）', async () => {
    const { e, get, post, ready } = await setup()
    await ready()
    const page = await get(`/ui/roles/${roles.connected}`)
    const login = page.html.slice(
      page.html.indexOf(`data-login="${credId(41)}"`),
      page.html.indexOf(`data-login="${credId(42)}"`),
    )
    expect(visibleText(login)).toContain('它自称 Demo Client')
    expect(visibleText(login)).toContain('接上于')
    expect(login).not.toContain('.token')
    expect(page.html).toContain(`data-credential-id="${credId(43)}"`)
    expect(page.html).not.toContain(`data-credential-id="${credId(41)}"`)
    expect(page.text).toContain('现在有 2 个连接都能用')
    const cut = await post(`/ui/roles/${roles.connected}/credentials/${credId(41)}/revoke`)
    expect(cut.status).toBe(303)
    expect((await e.roleCall(41, 'GET', '/v1/binding')).status).toBe(401)
    expect((await e.roleCall(42, 'GET', '/v1/binding')).status).toBe(200)
  })

  test('断开全部要先确认，写明会失去什么；断开后全部凭据作废，角色和记录都在，写明要重新接入（断开）', async () => {
    const { e, get, post, ready } = await setup()
    await ready()
    const path = `/ui/roles/${roles.connected}`
    const before = await get(path)
    const at = before.html.indexOf('data-form="disconnect"')
    expect(before.html.slice(at, at + 6000)).toContain('断开后它马上就领不了任务、交不了结果')
    const done = await post(`${path}/disconnect`)
    expect(done.status).toBe(303)
    const after = await get(unescapeHtml(done.location ?? ''))
    expect(after.text).toContain('已断开 3 个连接')
    expect(after.text).toContain('要再用它，请重新接入')
    expect(after.text).toContain('还没连上')
    for (const n of [41, 42, 43])
      expect((await e.roleCall(n, 'GET', '/v1/binding')).status).toBe(401)
    expect((await post('/ui/roles/nope/disconnect', {}, { handmade: true })).status).toBe(404)
  })

  test('没接登录时，角色页和原来一样：没有连接一节，也没有断开全部', async () => {
    const e = await uiEnv({ roles: true })
    cleanups.push(() => e.cleanup())
    const { html } = await e.get('/ui/roles/bot')
    expect(html).not.toContain('data-section="logins"')
    expect((await e.post('/ui/roles/bot/disconnect', {}, { handmade: true })).status).toBe(404)
    expect((await e.get('/ui/connect')).status).toBe(404)
  })
})

describe('同时做几张（role-identity "改上限"、"升级前的角色"）', () => {
  const file = (e: UiEnv, id: string) => readFileSync(principalPath(e.home, id), 'utf8')
  const base = {
    name: '设计师',
    workspaces: WS,
    claim_minutes: '60',
  }

  test('能改成 3；0、21、不是整数都不收，文件不变；没改过的不写进文件', async () => {
    const { e, get, post } = await setup()
    const path = `/ui/roles/${roles.connected}`
    expect((await get(path)).html).toMatch(
      /name="max_active"[^>]*value="1"|value="1"[^>]*name="max_active"/,
    )
    expect((await post(path, { ...base, max_active: '1' })).status).toBe(303)
    expect(file(e, roles.connected)).not.toContain('max_active')
    expect((await post(path, { ...base, max_active: '3' })).status).toBe(303)
    const saved = file(e, roles.connected)
    expect(saved).toContain('max_active: 3')
    for (const max_active of ['0', '21', '1.5', '']) {
      const bad = await post(path, { ...base, max_active })
      expect(bad.status).toBe(422)
      expect(bad.text).toContain('同时几张要在 1 到 20 之间')
    }
    expect(file(e, roles.connected)).toBe(saved)
    // 旧页面没有这一项：不带就不动。
    expect((await post(path, { ...base, claim_minutes: '90' })).status).toBe(303)
    expect(file(e, roles.connected)).toContain('max_active: 3')
  })
})

describe('通知地址的密钥、请求头和正文（role-wake "通知请求头里的密钥"、bot-connect "填通知网址"）', () => {
  /** 运行时拼，免得测试文件本身像带着密钥。 */
  const secret = (n: number) => ['demo', 'value', n, 'x'.repeat(12)].join('-')
  const url = { wake_mode: 'url', wake_url: 'https://hooks.example.test/new' }
  const wakeOf = async (e: UiEnv, id: string) => {
    const r = await loadPrincipal(e.home, id)
    return r.ok && r.data.wake && 'url' in r.data.wake ? r.data.wake : null
  }

  test('填网址和两个密钥：保存就试一次、写明结果；文件和历史里只有两个不同的位置，页面不显示值（填通知网址、网页上填密钥、两个请求头两个密钥）', async () => {
    const vault = new Map<string, string>()
    const sent: Record<string, string>[] = []
    const { e, get, post } = await setup({ vault, sent })
    const path = `/ui/roles/${roles.connected}`
    const saved = await post(path, {
      ...url,
      wake_auth_kind: 'none',
      // 名字看不出是密钥的也一样存。
      wake_header_name: ['X-Api-Key', 'X-Demo', ''],
      wake_header_value: [secret(1), secret(2), ''],
      wake_body: '{"text":"{{text}}"}',
    })
    expect(saved.status).toBe(303)
    expect(sent).toEqual([{ url: url.wake_url, 'X-Api-Key': secret(1), 'X-Demo': secret(2) }])
    const wake = await wakeOf(e, roles.connected)
    const places = Object.values(wake?.headers ?? {})
    expect(new Set(places).size).toBe(2)
    for (const p of places) expect(p).toMatch(/^secret:\/\/wake-secrets\/demo-bot\/[0-9a-f]{8}$/)
    expect(wake?.body).toBe('{"text":"{{text}}"}')
    const after = await get(unescapeHtml(saved.location ?? ''))
    expect(after.text).toContain('试了一次通知（调用地址）：成功')
    const history = execFileSync('git', ['-C', raindownPaths(e.home).config, 'log', '-p'], {
      encoding: 'utf8',
    })
    for (const n of [1, 2])
      for (const text of [after.html, (await get(path)).html, history])
        expect(text).not.toContain(secret(n))
  })

  test('填的地址存进密钥库，不用选要不要带密钥；页面只写主机名，文件、历史和页面里都没有整条；取不到时只写“已设置”（网页上填地址）', async () => {
    const vault = new Map<string, string>()
    const { e, get, post } = await setup({ vault })
    const path = `/ui/roles/${roles.connected}`
    const address = `https://hooks.example.test/in/${secret(8)}?a=1`
    const saved = await post(path, { ...url, wake_url: address })
    expect(saved.status).toBe(303)
    const wake = await wakeOf(e, roles.connected)
    expect(wake).toEqual({ url: expect.any(String) as never, pickup_minutes: 15 })
    expect(wake?.url).toMatch(/^secret:\/\/wake-secrets\/demo-bot\/[0-9a-f]{8}$/)
    const place = wake?.url.replace('secret://', '') ?? ''
    expect(vault.get(place)).toBe(address)
    const after = await get(unescapeHtml(saved.location ?? ''))
    expect(after.text).toContain('地址 已设置（hooks.example.test）')
    const history = execFileSync('git', ['-C', raindownPaths(e.home).config, 'log', '-p'], {
      encoding: 'utf8',
    })
    for (const text of [after.html, (await get(path)).html, history])
      expect(text).not.toContain(secret(8))
    vault.delete(place)
    const gone = (await get(path)).text
    expect(gone).toContain('地址 已设置 ')
    expect(gone).not.toContain('hooks.example.test')
  })

  test('填的已经是位置就照收、不另存；原来的明文地址留空时不动（网页上填位置、原来的明文地址）', async () => {
    const vault = new Map([['bots/demo', 'https://hooks.example.test/in/demo']])
    const { e, get, post } = await setup({ vault })
    const path = `/ui/roles/${roles.connected}`
    expect((await post(path, { ...url, wake_url: 'secret://bots/demo' })).status).toBe(303)
    expect((await wakeOf(e, roles.connected))?.url).toBe('secret://bots/demo')
    expect((await get(path)).text).toContain('地址 已设置（hooks.example.test）')
    expect((await get('/ui/roles/ee')).text).toContain('地址 已设置（hooks.example.test）')
    const minutes = { wake_mode: 'url', wake_url: '', pickup_minutes: '30' }
    expect((await post('/ui/roles/ee', minutes)).status).toBe(303)
    expect((await wakeOf(e, 'ee'))?.url).toBe('https://hooks.example.test/wake')
    expect(vault.size).toBe(1)
  })

  test('地址写得不对：不存、不保存，写明怎么改，不带回页面（网页上填错地址）', async () => {
    const vault = new Map<string, string>()
    const { e, post } = await setup({ vault })
    const mark = secret(9)
    for (const [address, said] of [
      [`http://hooks.example.test/${mark}`, '地址要以 https:// 开头'],
      [`http://localhost:8787/${mark}`, '地址要以 https:// 开头'],
      [`hooks.example.test/${mark}`, '地址写法不对'],
      [`https://hooks.example.test/#${mark}`, '地址里不能带 #'],
      [`https://demo:${mark}@hooks.example.test/`, '地址里不能带用户名或密码'],
      [`ftp://hooks.example.test/${mark}`, '地址只能是 http: 或 https:'],
    ] as const) {
      const r = await post(`/ui/roles/${roles.connected}`, { ...url, wake_url: address })
      expect(r.status).toBe(422)
      expect(r.text).toContain(said)
      expect(r.text).toContain('请重新填一遍')
      expect(r.html).not.toContain(mark)
    }
    expect(vault.size).toBe(0)
    expect(await wakeOf(e, roles.connected)).toBeNull()
    const local = { ...url, wake_url: 'http://127.0.0.1:8787/hook' }
    expect((await post(`/ui/roles/${roles.connected}`, local)).status).toBe(303)
  })

  test('留空不变：地址、请求头、正文都还在；清空名字就去掉这一个', async () => {
    const { e, post } = await setup({ vault: new Map() })
    const before = await wakeOf(e, 'ee')
    const body = before?.body ?? ''
    const keep = {
      wake_mode: 'url',
      wake_url: '',
      wake_header_name: ['X-Demo-Event', 'X-Demo-Key'],
      wake_header_value: ['', ''],
      wake_body: body,
    }
    expect((await post('/ui/roles/ee', keep)).status).toBe(303)
    expect(await wakeOf(e, 'ee')).toEqual(before)
    expect(
      (await post('/ui/roles/ee', { ...keep, wake_header_name: ['X-Demo-Event', ''] })).status,
    ).toBe(303)
    expect(await wakeOf(e, 'ee')).toEqual({
      ...before,
      headers: { 'X-Demo-Event': 'task' },
    } as never)
  })

  test('换地址：旧的密钥、请求头不跟过去，页面提醒重填哪几个（换地址）', async () => {
    const vault = new Map<string, string>()
    const { e, get, post } = await setup({ vault })
    const r = await post('/ui/roles/ee', {
      ...url,
      wake_auth_kind: 'none',
      wake_header_name: ['X-Demo-Event', 'X-Demo-Key'],
      wake_header_value: ['', ''],
    })
    expect(r.status).toBe(303)
    const wake = await wakeOf(e, 'ee')
    expect(vault.get(wake?.url.replace('secret://', '') ?? '')).toBe(url.wake_url)
    expect(wake?.headers).toBeUndefined()
    expect(wake?.authorization).toBeUndefined()
    const after = await get(unescapeHtml(r.location ?? ''))
    expect(after.text).toContain('换了地址，原来的请求头（X-Demo-Event、X-Demo-Key）')
  })

  test('换地址时密钥那一格选着“保持不变”：新地址收不到旧密钥，设置里也没有留下（换地址）', async () => {
    const sent: Record<string, string>[] = []
    const { e, post } = await setup({ vault: new Map(), sent })
    const r = await post('/ui/roles/ee', { ...url, wake_auth_kind: '' })
    expect(r.status).toBe(303)
    expect((await wakeOf(e, 'ee'))?.authorization).toBeUndefined()
    expect(sent).toEqual([{ url: url.wake_url }])
  })

  test('换地址时自己写的正文没改：不带过去，提醒重填；改过的照新的存；地址没换的不动（换地址）', async () => {
    const { e, get, post } = await setup({ vault: new Map() })
    const body = (await wakeOf(e, 'ee'))?.body ?? ''
    expect(body).toContain('{{text}}')
    const save = async (fields: Record<string, string>) => {
      const r = await post('/ui/roles/ee', { wake_mode: 'url', wake_auth_kind: '', ...fields })
      expect(r.status).toBe(303)
      return get(unescapeHtml(r.location ?? ''))
    }
    // 只换别的：正文照旧。
    const same = await save({ wake_url: '', wake_body: body, pickup_minutes: '30' })
    expect(same.text).not.toContain('没有带过去')
    expect((await wakeOf(e, 'ee'))?.body).toBe(body)
    const moved = await save({ ...url, wake_body: body })
    expect(moved.text).toContain('正文没有带过去')
    expect((await wakeOf(e, 'ee'))?.body).toBeUndefined()
    const own = await save({
      wake_url: 'https://hooks.example.test/third',
      wake_body: '{"other":"{{text}}"}',
    })
    expect(own.text).not.toContain('没有带过去')
    expect((await wakeOf(e, 'ee'))?.body).toBe('{"other":"{{text}}"}')
    // 自己清空的是不要正文，不用提醒。
    const none = await save({ wake_url: 'https://hooks.example.test/fourth', wake_body: '' })
    expect(none.text).not.toContain('没有带过去')
    expect((await wakeOf(e, 'ee'))?.body).toBeUndefined()
  })

  test('换地址时正文还是 Raindown 给的默认样子：照旧用着，不提醒重填；加过东西的照样清掉（换地址）', async () => {
    const { e, get, post } = await setup({ vault: new Map() })
    const save = async (wake_url: string, wake_body: string) => {
      const r = await post('/ui/roles/ee', {
        wake_mode: 'url',
        wake_auth_kind: '',
        wake_url,
        wake_body,
      })
      expect(r.status).toBe(303)
      return get(unescapeHtml(r.location ?? ''))
    }
    await save('', WAKE_BODY_DEFAULT)
    const moved = await save('https://hooks.example.test/next', WAKE_BODY_DEFAULT)
    expect(moved.text).not.toContain('正文没有带过去')
    expect((await wakeOf(e, 'ee'))?.body).toBe(WAKE_BODY_DEFAULT)
    const mine = WAKE_BODY_DEFAULT.replace('"version":1', '"version":1,"team":"a"')
    await save('', mine)
    expect((await save('https://hooks.example.test/more', mine)).text).toContain('正文没有带过去')
    expect((await wakeOf(e, 'ee'))?.body).toBeUndefined()
  })

  test('没保存成时文件不变，填的值和名字不带回页面，说清要重填（换地址没保存成、网页保存失败不带回钥匙）', async () => {
    const vault = new Map<string, string>()
    const { e, post } = await setup({ vault })
    const file = readFileSync(principalPath(e.home, 'ee'), 'utf8')
    const fields = {
      ...url,
      wake_auth_kind: 'secret',
      wake_auth: secret(3),
      wake_header_name: ['X-Api-Key', secret(5)],
      wake_header_value: [secret(4), ''],
      wake_body: `{"key":"${secret(6)}"}`,
    }
    const noValue = await post('/ui/roles/ee', fields)
    expect(noValue.status).toBe(422)
    expect(noValue.text).toContain('第 2 个请求头没有填值')
    const badMinutes = await post('/ui/roles/ee', {
      ...fields,
      wake_header_name: ['X-Api-Key'],
      wake_header_value: [secret(4)],
      pickup_minutes: '99999',
    })
    expect(badMinutes.status).toBe(422)
    for (const r of [noValue, badMinutes]) {
      expect(r.text).toContain('请重新填一遍')
      for (const n of [3, 4, 5, 6]) expect(r.html).not.toContain(secret(n))
    }
    expect(readFileSync(principalPath(e.home, 'ee'), 'utf8')).toBe(file)
    // 这次新存的没用上，已经删掉。
    expect(vault.size).toBe(0)
  })

  test('密钥库没建立：没有保存，写明怎么建', async () => {
    const { e, post } = await setup({ vault: null })
    const r = await post(`/ui/roles/${roles.connected}`, {
      ...url,
      wake_auth_kind: 'secret',
      wake_auth: secret(7),
    })
    expect(r.status).toBe(422)
    expect(r.html).not.toContain(secret(7))
    expect(r.html).toContain('raindown secrets init')
    expect(await wakeOf(e, roles.connected)).toBeNull()
  })

  // 每组要起一个环境，分开写免得一条里起八次、电脑忙时超时。只看最近一次有结果的；没发出就跳过的不算。
  for (const [results, bad] of [
    [['ok', 'http_404'], true],
    [['http_404', 'skipped'], true],
    [['http_404', 'timeout'], false],
    [['secret_missing'], true],
    [['redirect_refused'], true],
    [['http_404', 'ok'], false],
    [['http_429'], false],
    [['http_503'], false],
  ] as const)
    test(`通知结果先后是 ${results.join('、')}：角色列表和角色页都${bad ? '写明' : '不写'}地址有问题（role-wake "确定没收到的补发"）`, async () => {
      const { get } = await setup({
        recent: results.map((result, i) => ({
          started_at: new Date(NOW - 60_000 + i * 1000).toISOString(),
          duration_ms: 5,
          method: 'url',
          result: result as WakeRecentRecord['result'],
          trigger: 'auto',
          triggers: [],
          more_triggers: 0,
        })),
      })
      for (const p of ['/ui/roles', '/ui/roles/ee'])
        expect((await get(p)).text.includes('通知地址有问题')).toBe(bad)
    })
})

describe('最近的通知里写触发它的是什么', () => {
  const rec = (triggers: WakeRecentRecord['triggers'], more_triggers = 0): WakeRecentRecord => ({
    started_at: new Date(NOW - 60_000).toISOString(),
    duration_ms: 5,
    method: 'url',
    result: 'ok',
    trigger: 'auto',
    triggers,
    more_triggers,
  })
  const A = 't-20261221-000000-aaaaaa'
  const B = 't-20261221-000000-bbbbbb'
  const line = async (r: WakeRecentRecord) => {
    const { get } = await setup({ recent: [r] })
    return /<li data-wake-record=""[^>]*>(.*?)<\/li>/s.exec((await get('/ui/roles/ee')).html)?.[1]
  }
  const link = (id: string) => `<a [^>]*href="/ui/tasks/${id}"[^>]*>${id}</a>`

  test('全是任务的，和没有对话以前逐字节一样', async () => {
    const got = await line(
      rec(
        [
          { event: 'task.created', task_id: A },
          { event: 'task.created', task_id: B },
        ],
        3,
      ),
    )
    expect(got).toMatch(new RegExp(` · 任务 ${link(A)}、${link(B)} 等另外 3 张$`))
  })

  test('混着对话的，分开写是任务还是对话，不带对话的编号', async () => {
    const got = await line(
      rec(
        [
          { event: 'chat.sent', task_id: 'q-0123456789abcdef' },
          { event: 'task.created', task_id: A },
        ],
        2,
      ),
    )
    expect(got).toMatch(new RegExp(` · 对话里的话、任务 ${link(A)} 等另外 2 件$`))
    expect(got).not.toContain('q-0123456789abcdef')
  })
})

test('页面上没有会话的内容', async () => {
  const { e, get } = await setup()
  const session = e.session.split('=')[1] ?? ''
  for (const p of ['/ui/connect', `/ui/connect/${codes.connected}`, request(requests.browser)])
    expect((await get(p)).html).not.toContain(session)
  expect(HOST).toContain('127.0.0.1')
})

describe('填请求头接入（bot-connect "填请求头接入""填请求头的凭据"）', () => {
  const HEADER = '/ui/connect/header'
  const values = { name: '小助手', workspaces: WS }
  const roleIn = (html: string, mark: string) =>
    new RegExp(`data-header-${mark}="([^"]+)"`).exec(html)?.[1] ?? ''

  test('表单和批准页是同一套；没填对写在那一项旁边，填过的留着，什么都没建；改好用同一张再交就成（没填对）', async () => {
    const { e, get, post } = await setup()
    const names = (html: string) =>
      [...new Set([...html.matchAll(/name="(\w+)"/g)].map((m) => m[1]))].filter(
        (n) => !['_once', 'kind'].includes(n ?? ''),
      )
    const form = formTo((await get(HEADER)).html, HEADER) ?? ''
    const approve = request(requests.browser, '/approve')
    expect(names(form)).toEqual(
      names(formTo((await get(request(requests.browser))).html, approve) ?? ''),
    )
    const before = await roleCount(e)
    const bad = await post(HEADER, { name: '', workspaces: WS, can: 'task_propose' })
    expect(bad.status).toBe(422)
    expect(bad.text).toContain('有一项没填对，还没有接入')
    expect(bad.html).toMatch(/value="task_propose"[^>]*checked/)
    expect((await post(HEADER, { name: '小助手' })).status).toBe(422)
    expect(await roleCount(e)).toBe(before)
    const done = await post(HEADER, values)
    expect(done.status).toBe(200)
    expect(done.html).toContain('data-header-value=')
    expect(await roleCount(e)).toBe(before + 1)
  })

  test('接到已有的角色：从那段话的页面带着它进来，不问名字和项目，不多建；它原来的连接照常（重新接入）', async () => {
    const { e, get, post } = await setup()
    const at = `${HEADER}?role=${roles.switching}`
    const waiting = await get(`/ui/connect/${codes.switching}`)
    expect(waiting.html).toContain(`href="${at}"`)
    const page = await get(at)
    expect(page.text).toContain('“翻译”会多一个连接，原来的照常能用')
    expect(page.html).not.toMatch(/name="(?:name|workspaces|can)"/)
    const before = await roleCount(e)
    const done = await post(HEADER, { role: roles.switching })
    expect(roleIn(done.html, 'values')).toBe(roles.switching)
    expect(await roleCount(e)).toBe(before)
    const shown = await e.principals?.show(roles.switching)
    const live = shown?.ok ? shown.data.credentials.filter((k) => k.revoked_at === null) : []
    expect(live).toHaveLength(2)
    // 旧的连接还在：这一轮只有新的这份做得了，旧的做完了也不会被当成新的接好了。
    const main = /练习任务 (t-[\w-]+)/.exec(done.html)?.[1] ?? ''
    const old = await e.roleCall(45, 'POST', `/v1/tasks/${main}/claim`, {})
    expect([old.status, old.body.error.code]).toEqual([409, 'not_claimable'])
    expect((await get(`${HEADER}?role=nope`)).status).toBe(404)
  })

  test('钥匙没签成：写明角色已经建好，从这里继续只补签、不再建一个；角色页也有同一个入口（中途失败）', async () => {
    let broken = true
    const { e, get, post } = await setup({
      principals: (real) => ({
        ...real,
        issueCredential: async (...args) =>
          broken
            ? fail('failure', 'credential_not_issued', '凭据未签发：没能写进登记表')
            : real.issueCredential(...args),
      }),
    })
    await get(HEADER)
    const before = await roleCount(e)
    const failed = await post(HEADER, values)
    expect(failed.status).toBeGreaterThanOrEqual(400)
    expect(failed.text).toContain('“小助手”还没有接好')
    expect(failed.text).toContain('它已经建好，名字和项目都存下了')
    // 这一页的按钮叫“继续生成”，不能让人去找角色页上的那个。
    expect(failed.text).not.toContain('签发一份凭据')
    const role = roleIn(failed.html, 'failed')
    const next = `${HEADER}?role=${role}`
    expect(failed.html).toContain(`href="${next}"`)
    expect((await get(`/ui/roles/${role}`)).html).toContain(`href="${next}"`)
    broken = false
    await get(next)
    const done = await post(HEADER, { role })
    expect(roleIn(done.html, 'values')).toBe(role)
    expect(await roleCount(e)).toBe(before + 1)
  })

  /** 最近一轮试单绑定的凭据，和主任务编号。 */
  const latest = (e: UiEnv, role: string) => {
    const run = e.store.roleLatestTrialRun(role) ?? ''
    const main = e.store.trialRun(run).main
    return { run, main: main?.id ?? '', credential: main?.contract.trial?.credential_id ?? null }
  }
  const liveOf = async (e: UiEnv, role: string) => {
    const shown = await e.principals?.show(role)
    return shown?.ok ? shown.data.credentials.filter((k) => k.revoked_at === null) : []
  }
  /** 旧连接（45 号）带不带编号都领不到最近这一轮；真正的任务照常给它。 */
  const oldIsRefused = async (e: UiEnv, real: string) => {
    const { main } = latest(e, roles.switching)
    const byId = await e.roleCall(45, 'POST', `/v1/tasks/${main}/claim`, {})
    expect([byId.status, byId.body.error.code]).toEqual([409, 'not_claimable'])
    const next = await e.roleCall(45, 'POST', '/v1/tasks/claim-next', {})
    expect(next.body.data.brief.id).toBe(real)
  }

  /** 拿结果页上那把钥匙直接调领取。 */
  const claimWith = async (e: UiEnv, html: string, path = 'claim-next') => {
    const key = /Bearer fhr_[\w-]+/.exec(html)?.[0] ?? ''
    const res = await e.app.request(`/v1/tasks/${path}`, {
      method: 'POST',
      headers: { Authorization: key, 'Content-Type': 'application/json' },
      body: '{}',
    })
    return (await res.json()) as { data: { kind: string; reason?: string; brief?: { id: string } } }
  }
  /** 角色页上这份凭据那一行的试一试表单。 */
  const rowOnce = (e: UiEnv, html: string, credential: string) => {
    const row = html.slice(html.indexOf(`data-credential-id="${credential}"`))
    return e.hidden(row.slice(row.indexOf('data-header-trial')), '_once')
  }

  for (const how of ['返回失败', '抛异常', '账本一直读不了'] as const)
    test(`试一试没开成（${how}）：三样照样给出一次，重发不多签；补开之前只给试单，补开只在它那份凭据那一行，旧连接领不到（中途失败）`, async () => {
      let broken = false
      const { e, get, post } = await setup({
        trials: (real) => ({
          ...real,
          start: async (...args) => {
            if (broken && how === '返回失败') return fail('failure', 'internal_error', '没开成')
            if (broken && how === '抛异常') throw new Error('账本读不了')
            return real.start(...args)
          },
        }),
        ledger: (real) => {
          const read =
            <A extends unknown[], R>(fn: (...args: A) => R) =>
            (...args: A): R => {
              if (broken && how === '账本一直读不了') throw new Error('账本读不了')
              return fn(...args)
            }
          return {
            ...real,
            roleOpenTrialRuns: read(real.roleOpenTrialRuns),
            roleLatestTrialRun: read(real.roleLatestTrialRun),
            credentialLatestTrialRun: read(real.credentialLatestTrialRun),
          }
        },
      })
      const role = roles.switching
      const real = await e.create({ assignee: role })
      const _once = e.hidden((await get(`${HEADER}?role=${role}`)).html, '_once')
      const before = (await liveOf(e, role)).length
      broken = true
      const done = await post(HEADER, { role, _once })
      expect(done.status).toBe(200)
      expect(done.html).toContain('data-header-value=')
      expect(done.text).toContain('只是“试一试”没有准备好')
      const again = await post(HEADER, { role, _once }, { handmade: true })
      expect(again.status).toBe(200)
      expect(again.text).toContain('已经生成过了，钥匙不再显示')
      // 补开只有一处：两页都只引到它的页面。
      const trials = `/ui/roles/${role}/trials`
      for (const page of [done, again]) {
        expect(page.html).toContain(`href="/ui/roles/${role}"`)
        expect(formTo(page.html, trials)).toBeNull()
      }
      const live = await liveOf(e, role)
      expect(live).toHaveLength(before + 1)
      const fresh = live.at(-1)?.id ?? ''

      broken = false
      expect((await claimWith(e, done.html)).data).toMatchObject({ kind: 'none', reason: 'trial' })
      const rolePage = await get(`/ui/roles/${role}`)
      expect(rolePage.html).toContain('data-header-trial="none"')
      // 只有这类凭据时，“试一试”一节只指到凭据那一行。
      const section = rolePage.html.slice(rolePage.html.indexOf('data-section="trials"'))
      expect(section).toContain('#credentials')
      expect(formTo(section, trials)).toBeNull()
      await post(trials, { _once: rowOnce(e, rolePage.html, fresh) }, { handmade: true })
      expect(latest(e, role).credential).toBe(fresh)
      await oldIsRefused(e, real.id)
      const got = await claimWith(e, done.html)
      expect(got.data.brief?.id).toBe(latest(e, role).main)
      // 重发页这时改去看结果；角色页上重跑的，还是只归它。
      expect((await post(HEADER, { role, _once }, { handmade: true })).html).toContain(
        `href="${trials}/${latest(e, role).run}"`,
      )
      const now = await get(`/ui/roles/${role}`)
      expect(now.html).toContain('data-header-trial="running"')
      const first = latest(e, role).run
      await post(trials, { _once: rowOnce(e, now.html, fresh) }, { handmade: true })
      expect(latest(e, role).run).not.toBe(first)
      expect(latest(e, role).credential).toBe(fresh)
    })

  test('普通手动签发的，备注写成“填请求头接入”也没有任何不同：照常领真正的任务，试一试谁都能做', async () => {
    const { e, get, post } = await setup()
    const role = roles.switching
    const issued = await e.principals?.issueCredential(role, { note: '填请求头接入' })
    if (!issued?.ok) throw new Error('没签成')
    const page = (await get(`/ui/roles/${role}`)).html
    expect(page).not.toContain('data-header-trial')
    const trials = `/ui/roles/${role}/trials`
    await post(trials, { _once: e.hidden(formTo(page, trials) ?? '', '_once') }, { handmade: true })
    expect(latest(e, role).credential).toBe(null)
    const real = await e.create({ assignee: role })
    const key = `Bearer ${issued.data.secret}`
    expect((await claimWith(e, key)).data.brief?.id).toBe(latest(e, role).main)
    expect((await claimWith(e, key)).data.brief?.id).toBe(real.id)
  })

  test('两张表单同时接到一个还没连上的角色：各归各的钥匙，后一轮取代前一轮；前一份从自己那一行重跑', async () => {
    const { e, get, post } = await setup()
    const role = roles.ended
    const at = `${HEADER}?role=${role}`
    const forms = [e.hidden((await get(at)).html, '_once'), e.hidden((await get(at)).html, '_once')]
    const had = new Set((await liveOf(e, role)).map((k) => k.id))
    const both = await Promise.all(
      forms.map((_once) => post(HEADER, { role, _once }, { handmade: true })),
    )
    expect(both.map((r) => r.status)).toEqual([200, 200])
    const made = (await liveOf(e, role)).map((k) => k.id).filter((id) => !had.has(id))
    expect(made).toHaveLength(2)
    const runs = made.map((id) => e.store.credentialLatestTrialRun(id))
    expect(new Set(runs).size).toBe(2)
    expect(runs).not.toContain(null)
    const last = latest(e, role)
    expect(made).toContain(last.credential ?? '')

    const other = made.find((id) => id !== last.credential) ?? ''
    const page = (await get(`/ui/roles/${role}`)).html
    expect(page).toContain('data-header-trial="not_passed"')
    await post(`/ui/roles/${role}/trials`, { _once: rowOnce(e, page, other) }, { handmade: true })
    expect(latest(e, role).credential).toBe(other)
  })

  test('新建的角色也只归这份钥匙；之后再手动签发一份普通的，角色页上跑的试一试照旧谁都能做', async () => {
    const { e, get, post } = await setup()
    await get(HEADER)
    const role = roleIn((await post(HEADER, values)).html, 'values')
    const [key] = await liveOf(e, role)
    expect(latest(e, role).credential).toBe(key?.id ?? '')
    expect((await e.principals?.issueCredential(role, { note: '四步手动填写' }))?.ok).toBe(true)
    const page = (await get(`/ui/roles/${role}`)).html
    const trials = page.slice(page.indexOf('data-section="trials"'))
    await post(`/ui/roles/${role}/trials`, { _once: e.hidden(trials, '_once') }, { handmade: true })
    expect(latest(e, role).credential).toBe(null)
  })

  test('建角色、签发时抛异常：什么都没做的能原样再交；角色建好了的接着签；说不准的请人去看，重发不再做一遍', async () => {
    let at: 'before' | 'after' | 'key' | 'blind' | null = 'before'
    const { e, get, post } = await setup({
      principals: (real) => ({
        ...real,
        show: async (id) => {
          if (at === 'blind') throw new Error('读不了')
          return real.show(id)
        },
        add: async (req) => {
          if (at === 'before') throw new Error('写不了')
          const made = await real.add(req)
          if (at === 'after' || at === 'blind') throw new Error('写完才出错')
          return made
        },
        issueCredential: async (...args) => {
          const made = await real.issueCredential(...args)
          if (at === 'key') throw new Error('写完才出错')
          return made
        },
      }),
    })
    const count = await roleCount(e)
    const open = async () => e.hidden((await get(HEADER)).html, '_once')
    let _once = await open()
    const send = () => post(HEADER, { ...values, _once }, { handmade: true })
    expect((await send()).html).toContain('data-form="connect-header"')
    expect(await roleCount(e)).toBe(count)
    at = null
    expect((await send()).html).toContain('data-header-value=')
    expect(await roleCount(e)).toBe(count + 1)

    _once = await open()
    at = 'after'
    const built = await send()
    expect(built.text).toContain('它已经建好，名字和项目都存下了')
    expect((await send()).html).toContain('data-header-failed=')
    expect(await roleCount(e)).toBe(count + 2)

    at = null
    _once = await open()
    at = 'key'
    const lost = await send()
    expect(lost.text).toContain('不确定钥匙有没有生成')
    await send()
    expect(await liveOf(e, roleIn(lost.html, 'failed'))).toHaveLength(1)
    expect(await roleCount(e)).toBe(count + 3)

    at = null
    _once = await open()
    at = 'blind'
    expect((await send()).text).toContain('不确定有没有建好')
    expect((await send()).text).toContain('不确定有没有建好')
    expect(await roleCount(e)).toBe(count + 4)
  })

  test('它正在试一试时，先说明那一轮会作废；重发页不说钥匙还有效', async () => {
    const { e, get, post } = await setup()
    const at = `${HEADER}?role=${roles.switching}`
    expect((await get(at)).text).not.toContain('会让那一轮作废')
    const _once = e.hidden((await get(at)).html, '_once')
    await post(HEADER, { role: roles.switching, _once })
    expect((await get(at)).text).toContain('还没做完，点下面的按钮会让那一轮作废')
    const key = (await liveOf(e, roles.switching)).at(-1)?.id ?? ''
    expect((await e.principals?.revokeCredential(key))?.ok).toBe(true)
    const again = await post(HEADER, { role: roles.switching, _once }, { handmade: true })
    expect(again.text).toContain('这次没有再生成')
    expect(again.text).not.toContain('仍然有效')
  })

  test('不认识的项、过期的随机值、拿别的角色的表单来交：都没有建、没有签', async () => {
    const { e, get, post } = await setup()
    const once = e.hidden((await get(HEADER)).html, '_once')
    const events = e.eventCount()
    const before = await roleCount(e)
    const made = { handmade: true }
    const tries = [
      [{ ...values, _once: once, extra: 'x' }, 400],
      [{ ...values, _once: once, can: 'everything' }, 400],
      [{ ...values, _once: 'nope' }, 409],
      [{ _once: once, role: roles.switching }, 409],
    ] as const
    for (const [fields, status] of tries) {
      const r = await post(HEADER, fields, made)
      expect(r.status).toBe(status)
      expect(r.html).not.toContain('data-header-value=')
    }
    expect([await roleCount(e), e.eventCount()]).toEqual([before, events])
  })
})
