import { afterEach, describe, expect, test } from 'bun:test'
import { REPORT_KNOWLEDGE_PATROL_TEXT } from '@raindown/core'
import {
  createHubApp,
  createInboxReactor,
  createInboxRoutes,
  createNodeProtocol,
  createTaskService,
  createUiApp,
  createUiLoginCodeRoutes,
  createUiSessions,
  LOGIN_CODE_TTL_MS,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  uiSessionsPath,
} from '../src/index.ts'
import { assetHref } from '../src/ui/assets.ts'
import { anyRole, contractInput, must, tempLedger } from './ledger-helpers.ts'
import { authHeaders, FakeClock } from './server-fixtures.ts'
import { visibleText, webWordingProblems } from './web-wording.ts'

/**
 * "需要我的"页面（add-m1-inbox 6.1；inbox-web spec 全部场景）：`app.request` 加 cookie 流程。
 */

const PORT = 47_123
const HOST = `127.0.0.1:${PORT}`
const ORIGIN = `http://${HOST}`

/** 提醒上点了会提交什么：按钮带的 `action`（批准、驳回、忽略），或隐藏字段里的回复。 */
const hasAction = (html: string, action: string) =>
  [...html.matchAll(/<(?:button|input) [^>]*>/g)].some(
    ([tag]) => tag.includes('name="action"') && tag.includes(`value="${action}"`),
  )

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn()
})

async function setup() {
  const clock = new FakeClock(Date.parse('2026-10-25T08:00:00Z'))
  const { store, dir, cleanup } = await tempLedger({ now: clock.now })
  const tasks = createTaskService({
    ledger: store,
    workspaceExists: () => true,
    roles: anyRole,
    now: clock.now,
  })
  const protocol = createNodeProtocol({ ledger: store, clock, leaseTtlS: 60, leaseWaitMaxS: 30 })
  const reactor = createInboxReactor({ ledger: store })
  reactor.start()
  const inbox = { ledger: store, tasks, home: dir }
  const sessions = createUiSessions({ path: uiSessionsPath(dir), now: clock.now })
  const app = createHubApp({
    token: 'x'.repeat(43),
    mount: [
      { path: '/', app: createInboxRoutes(inbox) },
      { path: '/', app: createUiLoginCodeRoutes(sessions) },
      {
        path: '/',
        app: createUiApp({
          sessions,
          inbox,
          port: () => PORT,
          settle: () => reactor.idle(),
          now: clock.now,
        }),
      },
    ],
  })
  cleanups.push(() => {
    reactor.stop()
    protocol.stop()
    cleanup()
  })

  const get = (path: string, headers: Record<string, string> = {}) =>
    app.request(path, { headers: { Host: HOST, ...headers } })
  const issueCode = async (actor?: string) => {
    const res = await app.request('/v1/ui/login-code', {
      method: 'POST',
      headers: {
        ...authHeaders,
        'Content-Type': 'application/json',
        ...(actor ? { 'X-Raindown-Actor': actor } : {}),
      },
      body: '{}',
    })
    return { res, doc: (await res.json()) as { data: { code: string; login_path: string } } }
  }
  /** 完整的登录流程，返回可放进 Cookie 头的值。 */
  const login = async () => {
    const { doc } = await issueCode()
    const res = await get(doc.data.login_path)
    expect(res.status).toBe(303)
    const cookie = /raindown_ui_session=([^;]+)/.exec(res.headers.get('set-cookie') ?? '')?.[1]
    if (!cookie) throw new Error('没有会话 cookie')
    return `${SESSION_COOKIE}=${cookie}`
  }
  const act = (
    id: string,
    body: unknown,
    headers: Record<string, string | undefined> = {},
  ): Promise<Response> => {
    const h: Record<string, string> = {
      Host: HOST,
      Origin: ORIGIN,
      'Content-Type': 'application/json',
    }
    for (const [k, v] of Object.entries(headers)) {
      if (v === undefined) delete h[k]
      else h[k] = v
    }
    return Promise.resolve(
      app.request(`/ui/items/${encodeURIComponent(id)}/act`, {
        method: 'POST',
        headers: h,
        body: JSON.stringify(body),
      }),
    )
  }
  const createBlocked = async (
    reason: 'question' | 'awaiting_approval' = 'awaiting_approval',
    extra: Record<string, unknown> = {},
  ) => {
    const task = must(await tasks.createTask(contractInput(), { actor: 'codex' })).task
    must(
      protocol.service.registerNode(
        { node_id: 'n1', hostname: 'test', version: '0.0.0', capabilities: ['executor:fake'] },
        'user',
      ),
    )
    const lease = must(
      await protocol.service.acquire({ node_id: 'n1', capabilities: ['executor:fake'], wait_s: 0 }),
    ).lease
    if (!lease) throw new Error('没有租约')
    must(
      protocol.service.renew(lease.lease_id, {
        lease_token: lease.lease_token,
        blocked: { reason, message: '要执行 git push，请确认', ...extra },
      }),
    )
    await reactor.idle()
    const item = store.listInboxItems({ task_id: task.id })[0]
    if (!item) throw new Error('没有条目')
    return { task, lease, item }
  }
  const createItem = (id: string, title: string, body = '', level = 'decide') =>
    must(
      store.append(
        {
          type: 'inbox.item_created',
          payload: {
            item_id: id,
            source: 'task',
            source_ref: id,
            level: level as 'decide',
            title,
            body,
            actions: [],
          },
        },
        { actor: 'hub' },
      ),
    )
  return {
    app,
    store,
    clock,
    protocol,
    reactor,
    get,
    issueCode,
    login,
    act,
    createBlocked,
    createItem,
  }
}

describe('直接访问页面', () => {
  test('没有会话：提示要登录、写明怎么登录，不显示任何条目，片段与操作被拒绝', async () => {
    const ctx = await setup()
    const { item } = await ctx.createBlocked()
    const page = await ctx.get('/ui/inbox')
    expect(page.status).toBe(401)
    const text = await page.text()
    expect(text).toContain('需要登录')
    expect(text).toContain('raindown ui')
    expect(text).not.toContain(item.title)
    expect(text).not.toContain(item.id)
    expect((await ctx.get('/ui/items')).status).toBe(401)
    const seq = ctx.store.seq()
    const denied = await ctx.act(item.id, { action: 'approve' })
    expect(denied.status).toBe(401)
    // 伪造的 cookie 同样无效。
    const forged = await ctx.get('/ui/inbox', { Cookie: `${SESSION_COOKIE}=${'A'.repeat(43)}` })
    expect(forged.status).toBe(401)
    expect(await forged.text()).not.toContain(item.title)
    expect(ctx.store.seq()).toBe(seq)
  })
})

describe('在页面上批准', () => {
  test('结构化问题显示问题与推荐按钮，不写成推断，点选仍按原标签回复', async () => {
    const ctx = await setup()
    const question = {
      text: '标题用哪个？',
      options: [
        { label: 'A', description: '短标题' },
        { label: 'B', description: '长标题' },
      ],
      recommended: 'A',
    }
    const { task, item } = await ctx.createBlocked('question', { basis: 'reported', question })
    const cookie = await ctx.login()
    const html = await (await ctx.get('/ui/inbox', { Cookie: cookie })).text()
    expect(html).not.toContain('不一定准')
    expect(html).toContain('标题用哪个？')
    const option = /<button (?=[^>]*name="text")(?=[^>]*value="A")[^>]*>[\s\S]*?<\/button>/.exec(
      html,
    )
    expect(visibleText(option?.[0] ?? '').replace(/\s/g, '')).toBe('A（推荐）')
    const res = await ctx.act(item.id, { action: 'reply', text: 'A' }, { Cookie: cookie })
    expect(res.status).toBe(200)
    expect(ctx.store.taskReplies(task.id)[0]?.text).toBe('A')
  })

  test('批准后任务收到回复；条目先移到"已提交"，节点送达后关闭（via web），从列表中移除', async () => {
    const ctx = await setup()
    const { task, lease, item } = await ctx.createBlocked('awaiting_approval')
    const cookie = await ctx.login()
    const page = await ctx.get('/ui/inbox', { Cookie: cookie })
    expect(page.status).toBe(200)
    const html = await page.text()
    // 标题开头的 [workspace] 与卡片上的 workspace 标签重复，页面上去掉。
    expect(item.title.startsWith('[ws/demo] ')).toBe(true)
    expect(html).toContain(`>${item.title.slice('[ws/demo] '.length)}</h3>`)
    expect(html).toContain('>demo</span>')
    expect(html).toContain(`data-id="${item.id}"`)
    expect(hasAction(html, 'approve')).toBe(true)
    expect(hasAction(html, 'deny')).toBe(true)
    expect(html).toContain('placeholder="驳回理由（可不填）"')
    expect(hasAction(html, 'reply')).toBe(false)
    expect(hasAction(html, 'dismiss')).toBe(true)
    expect(hasAction(html, 'accept')).toBe(false)

    const res = await ctx.act(item.id, { action: 'approve' }, { Cookie: cookie })
    expect(res.status).toBe(200)
    expect(ctx.store.taskReplies(task.id)[0]).toMatchObject({ kind: 'approve', by: 'user' })

    // 回复待送达：不再出现在待处理分组中，只在"已提交"一栏，没有操作按钮。
    const pending = await (await ctx.get('/ui/items', { Cookie: cookie })).text()
    expect(pending).toContain('data-state="waiting"')
    expect(hasAction(pending, 'approve')).toBe(false)
    expect(pending).toContain('已批准')

    const reply = must(
      ctx.protocol.service.renew(lease.lease_id, { lease_token: lease.lease_token }),
    ).reply
    if (!reply) throw new Error('没有回复')
    must(
      ctx.protocol.service.ackReply(lease.lease_id, {
        lease_token: lease.lease_token,
        reply_id: reply.reply_id,
      }),
    )
    await ctx.reactor.idle()
    expect(ctx.store.getTask(task.id)?.status).toBe('running')
    // 渠道（Telegram）据此关闭事件回改消息：关闭原因、操作者与渠道都在条目上。
    expect(ctx.store.getInboxItem(item.id)?.closed).toMatchObject({
      reason: 'task_running',
      cause_actor: 'user',
      via: 'web',
    })
    const after = await (await ctx.get('/ui/items', { Cookie: cookie })).text()
    expect(after).not.toContain(item.id)
    expect(after).toContain('没有提醒')
  })

  test('升级后打开旧知识提案只能收起提醒', async () => {
    const ctx = await setup()
    const id = 'prop.previous'
    expect(
      ctx.store.append(
        {
          type: 'inbox.item_created',
          payload: {
            item_id: id,
            source: 'proposal',
            source_ref: 'previous',
            title: '旧知识提案',
            level: 'decide',
            actions: [],
          },
        },
        { actor: 'hub' },
      ).ok,
    ).toBe(true)
    const Cookie = await ctx.login()
    const html = await (await ctx.get('/ui/inbox', { Cookie })).text()
    expect(html).toContain('旧知识提案已停用')
    expect(hasAction(html, 'accept') || hasAction(html, 'reject')).toBe(false)
    expect(hasAction(html, 'dismiss')).toBe(true)
    expect((await ctx.act(id, { action: 'dismiss' }, { Cookie })).status).toBe(200)
    expect(ctx.store.getInboxItem(id)?.state).toBe('closed')
  })

  test('回复与收起提醒：只显示条目支持的操作；身份固定为 user、渠道固定为 web', async () => {
    const ctx = await setup()
    const { task, item } = await ctx.createBlocked('question')
    const cookie = await ctx.login()
    const html = await (await ctx.get('/ui/inbox', { Cookie: cookie })).text()
    expect(hasAction(html, 'reply')).toBe(true)
    expect(hasAction(html, 'approve')).toBe(false)
    expect(html).toContain('<textarea')

    // 页面不能自报渠道或身份。
    const spoof = await ctx.act(item.id, { action: 'dismiss', via: 'cli' }, { Cookie: cookie })
    expect(spoof.status).toBe(400)
    const empty = await ctx.act(item.id, { action: 'reply', text: '  ' }, { Cookie: cookie })
    expect(empty.status).toBe(400)

    const replied = await ctx.act(
      item.id,
      { action: 'reply', text: '用方案 A' },
      { Cookie: cookie },
    )
    expect(replied.status).toBe(200)
    expect(ctx.store.taskReplies(task.id)[0]).toMatchObject({ kind: 'text', text: '用方案 A' })

    ctx.createItem('ask.d1', '要不要升级依赖')
    const dismissed = await ctx.act('ask.d1', { action: 'dismiss' }, { Cookie: cookie })
    expect(dismissed.status).toBe(200)
    expect(
      ((await dismissed.json()) as { data: { item: { state: string } } }).data.item.state,
    ).toBe('closed')
    expect(ctx.store.getInboxItem('ask.d1')?.closed).toMatchObject({
      reason: 'dismissed',
      cause_actor: 'user',
      via: 'web',
    })
    const again = await ctx.act('ask.d1', { action: 'dismiss' }, { Cookie: cookie })
    expect(again.status).toBe(409)
    expect(await again.json()).toMatchObject({ error: { code: 'item_closed' } })
  })

  test('按级别分组：Interrupt 在最前；输出片段可折叠并再次脱敏', async () => {
    const ctx = await setup()
    const { task } = await ctx.createBlocked('awaiting_approval')
    ctx.createItem('ask.dg', '昨天的摘要', '', 'digest')
    ctx.createItem('ask.dc', '选哪个方案', '', 'decide')
    const secret = `ghp_${'a1B2'.repeat(9)}`
    ctx.store.recordActivity(task.id, [
      { ts: new Date(ctx.clock.now()).toISOString(), kind: 'output', text: `token=${secret}` },
      {
        ts: new Date(ctx.clock.now()).toISOString(),
        kind: 'output',
        text: '$ git push origin main',
      },
    ])
    const cookie = await ctx.login()
    const html = await (await ctx.get('/ui/inbox', { Cookie: cookie })).text()
    const at = (s: string) => html.indexOf(s)
    expect(at('id="lvl-interrupt"')).toBeGreaterThan(0)
    expect(at('id="lvl-interrupt"')).toBeLessThan(at('id="lvl-decide"'))
    expect(at('id="lvl-decide"')).toBeLessThan(at('id="lvl-digest"'))
    const folded = html.slice(html.indexOf('最近的输出 · 2 行'), at('$ git push origin main'))
    expect(html.slice(0, html.indexOf('最近的输出')).lastIndexOf('<details')).toBeGreaterThan(0)
    expect(folded.length).toBeGreaterThan(0)
    expect(folded).not.toContain('</details>')
    expect(html).toContain('$ git push origin main')
    expect(html).not.toContain(secret)
    expect(html).toContain('[REDACTED')
  })
})

describe('登录码与会话', () => {
  test('登录码：仅 user 可申请；一次性；60 秒后失效；cookie 属性与 303 跳转', async () => {
    const ctx = await setup()
    const ai = await ctx.issueCode('codex')
    expect(ai.res.status).toBe(403)
    expect(ai.doc).toMatchObject({ error: { code: 'user_only' } })
    const anonymous = await ctx.app.request('/v1/ui/login-code', { method: 'POST' })
    expect(anonymous.status).toBe(401)

    const { res, doc } = await ctx.issueCode()
    expect(res.status).toBe(201)
    expect(doc.data.code).toMatch(/^[A-Za-z0-9_-]{43}$/)
    const first = await ctx.get(doc.data.login_path)
    expect(first.status).toBe(303)
    expect(first.headers.get('location')).toBe('/ui')
    expect(first.headers.get('referrer-policy')).toBe('same-origin')
    const setCookie = first.headers.get('set-cookie') ?? ''
    expect(setCookie).toContain('HttpOnly')
    expect(setCookie).toContain('SameSite=Strict')
    expect(setCookie).toContain('Path=/ui')
    expect(setCookie).toContain(`Max-Age=${SESSION_TTL_MS / 1000}`)
    expect(setCookie).not.toContain(doc.data.code)

    const reused = await ctx.get(doc.data.login_path)
    expect(reused.status).toBe(401)
    expect(reused.headers.get('set-cookie')).toBeNull()
    expect(await reused.text()).toContain('登录链接无效或已过期')

    const late = await ctx.issueCode()
    await ctx.clock.advance(LOGIN_CODE_TTL_MS + 1)
    expect((await ctx.get(late.doc.data.login_path)).status).toBe(401)
    expect((await ctx.get('/ui/login?code=')).status).toBe(401)
  })

  test('退出登录或会话过期后请求被拒绝', async () => {
    const ctx = await setup()
    ctx.createItem('ask.x', '一个条目')
    const cookie = await ctx.login()
    expect((await ctx.get('/ui/inbox', { Cookie: cookie })).status).toBe(200)
    // 退出同样要校验 Origin。
    const noOrigin = await ctx.app.request('/ui/logout', {
      method: 'POST',
      headers: { Host: HOST, Cookie: cookie },
    })
    expect(noOrigin.status).toBe(403)
    const out = await ctx.app.request('/ui/logout', {
      method: 'POST',
      headers: { Host: HOST, Origin: ORIGIN, Cookie: cookie },
    })
    expect(out.status).toBe(303)
    expect(out.headers.get('set-cookie')).toContain('Max-Age=0')
    expect((await ctx.get('/ui/inbox', { Cookie: cookie })).status).toBe(401)
    expect((await ctx.get('/ui/items', { Cookie: cookie })).status).toBe(401)
    expect((await ctx.act('ask.x', { action: 'dismiss' }, { Cookie: cookie })).status).toBe(401)

    const fresh = await ctx.login()
    expect((await ctx.get('/ui/inbox', { Cookie: fresh })).status).toBe(200)
    await ctx.clock.advance(SESSION_TTL_MS + 1)
    expect((await ctx.get('/ui/inbox', { Cookie: fresh })).status).toBe(401)
    expect((await ctx.act('ask.x', { action: 'dismiss' }, { Cookie: fresh })).status).toBe(401)
    expect(ctx.store.getInboxItem('ask.x')?.state).toBe('open')
  })
})

describe('访问限制与安全头', () => {
  test('Host 不是本机地址加同一端口时拒绝（防 DNS rebinding）', async () => {
    const ctx = await setup()
    const cookie = await ctx.login()
    for (const host of [`evil.example:${PORT}`, '127.0.0.1:1', 'localhost', `127.0.0.2:${PORT}`]) {
      const res = await ctx.app.request('/ui/inbox', { headers: { Host: host, Cookie: cookie } })
      expect(res.status).toBe(421)
      expect(res.headers.get('content-security-policy')).toContain("default-src 'none'")
    }
    // 缺少 Host 头同样拒绝。
    expect((await ctx.app.request('/ui/inbox', { headers: { Cookie: cookie } })).status).toBe(421)
    // Host 被拒时登录码不被消耗。
    const { doc } = await ctx.issueCode()
    const rejected = await ctx.app.request(doc.data.login_path, {
      headers: { Host: `evil.example:${PORT}` },
    })
    expect(rejected.status).toBe(421)
    expect((await ctx.get(doc.data.login_path, { Host: `localhost:${PORT}` })).status).toBe(303)
  })

  test('写操作缺少 Origin 或来源不是本机同一端口时拒绝，不产生事件', async () => {
    const ctx = await setup()
    const { item } = await ctx.createBlocked()
    const cookie = await ctx.login()
    const seq = ctx.store.seq()
    for (const headers of [
      { Origin: undefined },
      { Origin: 'http://evil.example' },
      { Origin: `http://evil.example:${PORT}` },
      { Origin: 'http://127.0.0.1:1' },
      { Origin: `https://${HOST}` },
      { Origin: 'null' },
      { 'Sec-Fetch-Site': 'cross-site' },
    ]) {
      const res = await ctx.act(item.id, { action: 'approve' }, { Cookie: cookie, ...headers })
      expect(res.status).toBe(403)
      expect(await res.json()).toMatchObject({ error: { code: 'origin_denied' } })
    }
    expect(ctx.store.seq()).toBe(seq)
    const local = await ctx.act(
      item.id,
      { action: 'approve' },
      { Cookie: cookie, Origin: `http://localhost:${PORT}`, Host: `localhost:${PORT}` },
    )
    expect(local.status).toBe(200)
  })

  test('会话 cookie 不能访问 /v1', async () => {
    const ctx = await setup()
    const { item } = await ctx.createBlocked()
    const cookie = await ctx.login()
    const list = await ctx.get('/v1/inbox', { Cookie: cookie })
    expect(list.status).toBe(401)
    const act = await ctx.app.request(`/v1/inbox/${item.id}/act`, {
      method: 'POST',
      headers: { Host: HOST, Origin: ORIGIN, Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'approve' }),
    })
    expect(act.status).toBe(401)
    const code = await ctx.app.request('/v1/ui/login-code', {
      method: 'POST',
      headers: { Host: HOST, Origin: ORIGIN, Cookie: cookie },
    })
    expect(code.status).toBe(401)
    expect(ctx.store.getInboxItem(item.id)?.state).toBe('open')
  })

  test('页面里的 referrer 声明与响应头的 Referrer-Policy 一致（都是 same-origin）', async () => {
    const ctx = await setup()
    const cookie = await ctx.login()
    for (const [path, headers] of [
      ['/ui/inbox', { Cookie: cookie }],
      ['/ui/inbox', {}],
    ] as const) {
      const res = await ctx.get(path, { ...headers })
      const meta = /<meta name="referrer" content="([^"]+)"/.exec(await res.text())?.[1]
      expect(meta).toBe('same-origin')
      expect(res.headers.get('referrer-policy')).toBe(meta ?? '')
    }
  })

  test('CSP 等安全头；页面只引用同源静态脚本与样式', async () => {
    const ctx = await setup()
    const cookie = await ctx.login()
    for (const path of [
      '/ui/inbox',
      '/ui/items',
      assetHref('app.js'),
      assetHref('app.css'),
      '/ui/nope',
    ]) {
      const res = await ctx.get(path, { Cookie: cookie })
      const csp = res.headers.get('content-security-policy') ?? ''
      for (const d of [
        "default-src 'none'",
        "script-src 'self'",
        "style-src 'self'",
        "img-src 'self'",
        "connect-src 'self'",
        "form-action 'self'",
        "frame-ancestors 'none'",
      ]) {
        expect(csp).toContain(d)
      }
      expect(res.headers.get('x-content-type-options')).toBe('nosniff')
      expect(res.headers.get('referrer-policy')).toBe('same-origin')
    }
    const js = await ctx.get(assetHref('app.js'))
    expect(js.status).toBe(200)
    expect(js.headers.get('content-type')).toContain('text/javascript')
    const css = await ctx.get(assetHref('app.css'))
    expect(css.headers.get('content-type')).toContain('text/css')
    const page = await ctx.get('/ui/inbox', { Cookie: cookie })
    expect(page.headers.get('cache-control')).toBe('no-store')
    const html = await page.text()
    expect(html.startsWith('<!doctype html>')).toBe(true)
    expect(html.match(/<script/g)).toHaveLength(1)
    expect(html).toContain(`<script src="${assetHref('app.js')}" defer=""></script>`)
    expect(html).toContain(`<link rel="stylesheet" href="${assetHref('app.css')}"/>`)
    expect(html).not.toMatch(/<style|style="/)
  })

  test('地址末尾多一个斜杠（/ui/）：转到 /ui，不返回接口的 not_found', async () => {
    const ctx = await setup()
    const res = await ctx.get('/ui/')
    expect([res.status, res.headers.get('location')]).toEqual([303, '/ui'])
  })

  test('日报条目：系统写的项目标识换成名称，末尾的地址换成链接，看不到裸露的地址；别人写的文字不动', async () => {
    const ctx = await setup()
    const show = async (day: string, body: string[]) => {
      must(
        ctx.store.append(
          {
            type: 'inbox.item_created',
            payload: {
              item_id: `dig.${day}`,
              level: 'digest',
              source: 'digest',
              source_ref: day,
              title: `日报 ${day}`,
              body: body.join('\n'),
            },
          },
          { actor: 'hub' },
        ),
      )
      const html = await (await ctx.get('/ui/inbox', { Cookie: await ctx.login() })).text()
      return html.slice(html.indexOf(`data-id="dig.${day}"`)).split('</article>')[0] ?? ''
    }
    const card = await show('2026-10-24', [
      '详细内容：raindown report show --date 2026-10-24，或网页日报页 /ui/reports/2026-10-24',
      '',
      '数据源：',
      '- site（ws/demo）：计划探测 3 次正常',
      `知识库：有 1 处要整理（链接断了 1 处）。${REPORT_KNOWLEDGE_PATROL_TEXT}`,
      '- [ws/demo] 任务重新排队',
      '- 【试单】[ws/demo] 已卡住',
      '只进日报的其他提醒 3 条：',
      '- [ws/demo] 合并请求 #40 有新评论，没有任务接手',
      '- [ws/demo] 工作目录或会话被删除',
      '- [ws/demo] 任务授权策略已变化：t-1',
      '',
      '成效判定：',
      '- 换图片服务：达标 /ui/outcomes/abc',
      '- 还有 2 份没写下，见日报页 /ui/reports/2026-10-24',
      '- 还有 3 条没写下，见收件箱和日报页 /ui/reports/2026-10-24',
    ])
    expect(webWordingProblems(card)).toEqual([])
    const text = visibleText(card)
    expect(text.includes('/ui/')).toBe(false)
    for (const line of [
      '- site（demo）：计划探测 3 次正常',
      '- [demo] 任务重新排队',
      '- 【试单】[demo] 已卡住',
      '- 还有 2 份没写下，见日报',
      '- 还有 3 条没写下，见全部提醒和日报',
      '- [demo] 合并请求 #40 有新评论，没有任务接手',
      '- [demo] 工作目录或会话被删除',
      '- [demo] 任务授权策略已变化：t-1',
    ])
      expect(text).toContain(line)
    expect(card).toMatch(
      /<a [^>]*href="\/ui\/knowledge\/patrol"[^>]*>具体是哪些，到知识页“需要整理”看<\/a>。/,
    )
    expect(card).toMatch(/- 换图片服务：达标 <a [^>]*href="\/ui\/outcomes\/abc"[^>]*>查看成效<\/a>/)
    expect(card).toMatch(
      /<a [^>]*href="\/ui\/reports\/2026-10-24"[^>]*data-report-link="true"[^>]*>打开日报<\/a>/,
    )
    expect(await show('2026-10-25', ['- 角色写的：把 ws/demo 合并掉'])).toContain(
      '把 ws/demo 合并掉',
    )
  })

  test('正文太长时停在整行处，不露半行；收起的部分展开就有，一行不少', async () => {
    const ctx = await setup()
    const lines = Array.from({ length: 30 }, (_, i) => `第 ${i + 1} 行，写一些说明。`)
    ctx.createItem('ask.long', '很长的提醒', lines.join('\n'))
    ctx.createItem('ask.nine', '只多一行的提醒', lines.slice(0, 9).join('\n'))
    const html = await (await ctx.get('/ui/inbox', { Cookie: await ctx.login() })).text()
    const card = (id: string) =>
      html.slice(html.indexOf(`data-id="${id}"`)).split('</article>')[0] ?? ''
    const [shown = '', rest = ''] = card('ask.long').split('<details')
    expect(shown).toContain(`${lines.slice(0, 8).join('\n')}</div>`)
    expect(shown).not.toContain(lines[8] as string)
    expect(rest).toContain('其余 22 行')
    expect(rest).toContain(lines.slice(8).join('\n'))
    // 只多一两行时不收。
    expect(card('ask.nine')).toContain(lines.slice(0, 9).join('\n'))
    expect(card('ask.nine')).not.toContain('其余')
  })

  test('XSS：标题与正文中的标签被转义，不会执行', async () => {
    const ctx = await setup()
    ctx.createItem(
      'ask.xss',
      '<script>alert(1)</script>',
      '<img src=x onerror=alert(2)> & "引号" \'单引号\'',
      'interrupt',
    )
    const cookie = await ctx.login()
    for (const path of ['/ui/inbox', '/ui/items']) {
      const html = await (await ctx.get(path, { Cookie: cookie })).text()
      expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
      expect(html).not.toContain('<script>alert')
      expect(html).not.toContain('<img src=x')
      expect(html).toContain('&lt;img src=x onerror=alert(2)&gt; &amp;')
    }
  })
})

test('任务的批准还没送达时，同一任务交回的评论仍能查看和收起', async () => {
  const ctx = await setup()
  const { task, item } = await ctx.createBlocked()
  const headers = { Cookie: await ctx.login() }
  const id = `prc.1.${task.id}`
  must(
    ctx.store.append(
      {
        type: 'inbox.item_created',
        workspace: task.workspace,
        task_id: task.id,
        payload: {
          item_id: id,
          source: 'pr_comment',
          source_ref: task.id,
          level: 'decide',
          title: '合并请求 #40 的评论',
          body: '处理办法\n\n评论内容：\n<b>确认</b>\n来源：PR 评论',
          actions: [],
        },
      },
      { actor: 'hub' },
    ),
  )
  expect((await ctx.act(item.id, { action: 'approve' }, headers)).status).toBe(200)
  const html = await (await ctx.get('/ui/items', headers)).text()
  expect(
    /<blockquote[^>]*>(?:<div[^>]*>)?评论内容：\n&lt;b&gt;确认&lt;\/b&gt;\n来源：PR 评论(?:<\/div>)?<\/blockquote>/.test(
      html,
    ),
  ).toBe(true)
  expect(hasAction(html, 'dismiss')).toBe(true)
  expect((await ctx.act(id, { action: 'dismiss' }, headers)).status).toBe(200)
  expect(ctx.store.getInboxItem(id)?.closed?.reason).toBe('dismissed')
  expect(ctx.store.pendingReply(task.id)?.kind).toBe('approve')
})
