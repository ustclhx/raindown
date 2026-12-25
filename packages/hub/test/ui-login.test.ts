import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createUiSessions, SESSION_TTL_MS, uiSessionsPath } from '../src/index.ts'
import { testToken } from './server-fixtures.ts'
import { HOST, ORIGIN, type UiEnv, uiEnv } from './ui-fixtures.ts'

/** 登录状态重启后保留、没有生效的操作、登录后回到原来那一页（inbox-web "本机登录"）。 */

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn()
})

describe('会话跨重启', () => {
  const T0 = Date.parse('2026-12-25T08:00:00Z')

  function setup() {
    const home = mkdtempSync(join(tmpdir(), 'raindown-ui-login-'))
    cleanups.push(() => rmSync(home, { recursive: true, force: true }))
    const path = uiSessionsPath(home)
    let t = T0
    /** 新起一次：只从文件读回。 */
    const start = async () => {
      const s = createUiSessions({ path, now: () => t })
      await s.load()
      return s
    }
    const login = async (s: Awaited<ReturnType<typeof start>>) => {
      const r = await s.redeem(s.issueCode().code)
      if (!r) throw new Error('没有登录成功')
      return r.session
    }
    return { path, start, login, advance: (ms: number) => (t += ms) }
  }

  test('重启后仍有效，到期后失效；登录码重启后作废', async () => {
    const ctx = setup()
    const first = await ctx.start()
    const session = await ctx.login(first)
    const { code } = first.issueCode()

    const second = await ctx.start()
    expect(second.valid(session)).toBe(true)
    expect(await second.redeem(code)).toBeNull()

    ctx.advance(SESSION_TTL_MS - 1)
    expect((await ctx.start()).valid(session)).toBe(true)
    ctx.advance(1)
    expect((await ctx.start()).valid(session)).toBe(false)
  })

  test('文件里只有摘要和到期时间，只有本人能读写', async () => {
    const ctx = setup()
    const s = await ctx.start()
    const session = await ctx.login(s)
    const { code } = s.issueCode()
    const text = readFileSync(ctx.path, 'utf8')
    expect(text).not.toContain(session)
    expect(text).not.toContain(code)
    expect(JSON.parse(text)).toEqual({
      version: 1,
      sessions: [
        {
          digest: expect.stringMatching(/^[0-9a-f]{64}$/),
          expires_at: new Date(T0 + SESSION_TTL_MS).toISOString(),
        },
      ],
    })
    expect(statSync(ctx.path).mode & 0o777).toBe(0o600)
  })

  test('退出立即作废，重启后不恢复；别的会话不受影响', async () => {
    const ctx = setup()
    const s = await ctx.start()
    const gone = await ctx.login(s)
    const kept = await ctx.login(s)
    const revoking = s.revoke(gone)
    expect(s.valid(gone)).toBe(false)
    await revoking
    const next = await ctx.start()
    expect(next.valid(gone)).toBe(false)
    expect(next.valid(kept)).toBe(true)
  })

  test.each([
    ['不是 JSON', '{"version":1,"sess'],
    ['空文件', ''],
    ['格式不对', '{"version":1,"sessions":[{"digest":"x","expires_at":"2099-01-01T00:00:00Z"}]}'],
  ])('文件损坏（%s）：当作没有登录，重新登录后照常', async (_, text) => {
    const ctx = setup()
    const old = await ctx.login(await ctx.start())
    writeFileSync(ctx.path, text)
    const s = await ctx.start()
    expect(s.valid(old)).toBe(false)
    const session = await ctx.login(s)
    expect((await ctx.start()).valid(session)).toBe(true)
  })

  test('还没有文件时当作没有登录，不新建文件', async () => {
    const ctx = setup()
    expect((await ctx.start()).valid('A'.repeat(43))).toBe(false)
    expect(existsSync(ctx.path)).toBe(false)
  })
})

const RETURN = 'raindown_ui_return'
const NOT_DONE = '刚才的操作没有生效'

async function env(opts: Parameters<typeof uiEnv>[0] = {}) {
  const e = await uiEnv(opts)
  cleanups.push(e.cleanup)
  return e
}

/** 登录页记下的地址；清掉时是空字符串，没碰时是 undefined。 */
const remembered = (res: Response) => {
  const v = new RegExp(`${RETURN}=([^;]*)`).exec(res.headers.get('set-cookie') ?? '')?.[1]
  return v === undefined ? undefined : decodeURIComponent(v)
}

/** 带着记下的地址打开一次性登录链接，返回跳到哪。 */
async function loginWith(e: UiEnv, saved: string | null) {
  const issued = await e.ui.request('/v1/ui/login-code', {
    method: 'POST',
    headers: { Authorization: `Bearer ${testToken}`, 'Content-Type': 'application/json' },
    body: '{}',
  })
  const { data } = (await issued.json()) as { data: { login_path: string } }
  const res = await e.ui.request(data.login_path, {
    headers: {
      Host: HOST,
      ...(saved === null ? {} : { Cookie: `${RETURN}=${encodeURIComponent(saved)}` }),
    },
  })
  expect(res.status).toBe(303)
  return { res, location: res.headers.get('location') }
}

describe('没有登录时', () => {
  test('提交表单：写明没有生效，什么都没改；登录后回到表单所在的页面', async () => {
    const e = await env()
    const task = await e.create()
    const path = `/ui/tasks/${task.id}`
    const before = e.eventCount()
    const r = await e.post(
      `${path}/claim`,
      {},
      { cookie: null, headers: { Referer: ORIGIN + path } },
    )
    expect(r.status).toBe(401)
    expect(r.html).toContain(NOT_DONE)
    expect(r.html).toContain('请登录后再做一次')
    expect(r.html).not.toContain(task.id)
    expect(e.eventCount()).toBe(before)
    const cookie = r.res.headers.get('set-cookie') ?? ''
    expect(cookie).toContain('Path=/ui/login')
    expect(cookie).toContain('HttpOnly')
    expect(cookie).toContain('SameSite=Strict')

    const saved = remembered(r.res)
    expect(saved).toBe(path)
    const back = await loginWith(e, saved ?? null)
    expect(back.location).toBe(path)
    // 只用一次；也没有自动重做。
    expect(remembered(back.res)).toBe('')
    expect(e.eventCount()).toBe(before)
  })

  test('只是打开页面：不写没有生效；登录后回到这一页，查询也带上', async () => {
    const e = await env()
    const r = await e.get('/ui/board?layout=columns', { cookie: null })
    expect(r.status).toBe(401)
    expect(r.html).toContain('请运行 raindown ui 登录')
    expect(r.html).not.toContain('没有生效')
    expect(remembered(r.res)).toBe('/ui/board?layout=columns')
    expect((await loginWith(e, '/ui/board?layout=columns')).location).toBe(
      '/ui/board?layout=columns',
    )
  })

  test('全部提醒页里的操作：回应写明没有生效，登录后回到全部提醒', async () => {
    const e = await env()
    const res = await e.ui.request('/ui/items/x/act', {
      method: 'POST',
      headers: {
        Host: HOST,
        Origin: ORIGIN,
        Referer: `${ORIGIN}/ui/inbox`,
        'Content-Type': 'application/json',
      },
      body: '{"action":"approve"}',
    })
    expect(res.status).toBe(401)
    expect(remembered(res)).toBe('/ui/inbox')
    expect(await res.text()).toContain('这次操作没有生效')
    // 定时刷新不是使用者打开的页面，不改要回的地址。
    expect(remembered((await e.get('/ui/items', { cookie: null })).res)).toBeUndefined()
  })

  test('操作出错后表单显示在提交地址上：回到它所属的页面，新建的回到新建页', async () => {
    const e = await env({ roles: true })
    const cases: [string, string, string | undefined][] = [
      // [提交到, 来自, 登录后回到]
      ['/ui/tasks/t1/submit', '/ui/tasks/t1/submit', '/ui/tasks/t1'],
      ['/ui/tasks/t1/claim', '/ui/tasks/t1/submit', '/ui/tasks/t1'],
      [
        '/ui/roles/wright/credentials',
        '/ui/roles/wright/credentials/c1/revoke',
        '/ui/roles/wright',
      ],
      ['/ui/tasks', '/ui/tasks', '/ui/tasks/new'],
      ['/ui/roles', '/ui/roles', '/ui/roles/new/start'],
      ['/ui/roles', '/ui/roles/new/start', '/ui/roles/new/start'],
      ['/ui/knowledge/new', '/ui/knowledge/new?tier=team', '/ui/knowledge/new?tier=team'],
    ]
    for (const [to, from, back] of cases) {
      const r = await e.post(to, {}, { cookie: null, headers: { Referer: ORIGIN + from } })
      expect([to, from, r.status, remembered(r.res)]).toEqual([to, from, 401, back])
    }
  })

  test('来源是外站或没有来源：不记地址', async () => {
    const e = await env()
    for (const headers of [{}, { Referer: 'https://evil.example/ui/board' }, { Referer: 'x' }]) {
      const r = await e.post('/ui/tasks', {}, { cookie: null, headers })
      expect(r.html).toContain(NOT_DONE)
      expect(remembered(r.res)).toBe('')
    }
  })
})

test('记下的地址被改成外站、// 开头或不是页面的：登录后到首页', async () => {
  const e = await env()
  expect((await loginWith(e, null)).location).toBe('/ui')
  for (const saved of [
    'https://evil.example/ui/board',
    '//evil.example/ui/board',
    '/\\evil.example/ui/board',
    '/ui//evil.example',
    '/ui/..//evil.example',
    '/ui/%2e%2e//evil.example',
    '/ui/../v1/tasks',
    '/uix/board',
    'javascript:alert(1)',
    '/ui/login?code=x',
    '/ui/items',
    '/ui/static/app.js',
    '/ui/logout',
    '/ui/no-such-page',
    '',
  ]) {
    expect([saved, (await loginWith(e, saved)).location]).toEqual([saved, '/ui'])
  }
})
