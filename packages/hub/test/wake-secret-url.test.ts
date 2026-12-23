import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import type { ServerResponse } from 'node:http'
import { join } from 'node:path'
import { fail, ok, raindownPaths, runDoctor } from '@raindown/core'
import { cleanRoots } from './roles-fixtures.ts'
import { finished, secretsHarness, startWakeHub, type WakeHub, WS } from './wake-hub-fixtures.ts'
import { headerValues, startReceiver, type TestServer } from './wake-test-servers.ts'

/**
 * 整条网址存在密钥库里的叫醒（add-secret-wake-url）：真实中枢、真实建单与角色编辑接口、本机接收端。
 * 网址的值只在测试里拼出；凡是查"搜不到"，也同时查遮蔽标记不在——标记在，就说明值写进去过、只是被遮住了。
 */

const roots: string[] = []
const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
  cleanRoots(roots)
})

const newToken = () => `tk${randomBytes(8).toString('hex')}`
const MASK = '[secret:bots/demo]'
const REF = 'secret://bots/demo'

async function receiver(handler?: (res: ServerResponse) => void): Promise<TestServer> {
  const r = await startReceiver((_req, res) => (handler ? handler(res) : res.end()))
  cleanups.push(() => r.close())
  return r
}

async function setup(values: Record<string, string>) {
  const s = secretsHarness()
  s.set(ok(new Map(Object.entries(values))))
  const logs: string[] = []
  const log = (...a: unknown[]) =>
    void logs.push(a.map((x) => (x instanceof Error ? x.stack : JSON.stringify(x))).join(' '))
  const h = await startWakeHub(
    roots,
    [
      { id: 'aa', n: 2 },
      { id: 'bb', n: 3 },
    ],
    { secrets: s.options, logger: { info: log, warn: log } },
  )
  cleanups.push(() => h.stop())
  await s.reload(h.home)
  return { h, s, logs }
}

async function edit(h: WakeHub, id: string, wake: Record<string, unknown>) {
  const r = await h.cli.request('roles-edit', wake, { id })
  if (!r.ok) throw new Error(r.error.code)
  return r.data
}

async function wakeOnce(h: WakeHub, id: string): Promise<string> {
  const r = await h.cli.request('delivery-tasks-create', {
    workspace: WS,
    goal: '活',
    assignee: id,
  })
  if (!r.ok) throw new Error(r.error.code)
  return finished(h, r.data.task.id, id)
}

/** 数据目录里每个文件的原始内容（含账本、日志、配置、Git 对象之外的 Git 文件）。 */
function filesText(dir: string): string {
  return readdirSync(dir)
    .map((name) => {
      const path = join(dir, name)
      const st = statSync(path, { throwIfNoEntry: false })
      if (!st) return ''
      if (st.isDirectory()) return filesText(path)
      return st.isFile() ? readFileSync(path, 'latin1') : ''
    })
    .join('\n')
}

describe('整条网址当钥匙存', () => {
  test('引用的网址能送达，请求体与请求头和明文地址时相同；带鉴权引用时鉴权头也对', async () => {
    const rx = await receiver()
    const token = newToken()
    const key = newToken()
    const { h } = await setup({ 'bots/demo': rx.url(`/hook/${token}`), 'bots/hook': key })
    await edit(h, 'aa', { wake_url: rx.url('/plain'), wake_no_auth: true })
    expect(await wakeOnce(h, 'aa')).toBe('ok')
    await edit(h, 'aa', { wake_url: REF })
    expect(await wakeOnce(h, 'aa')).toBe('ok')
    await edit(h, 'aa', { wake_url: REF, wake_auth: 'secret://bots/hook' })
    expect(await wakeOnce(h, 'aa')).toBe('ok')

    const [plain, stored, both] = rx.received
    if (!plain || !stored || !both) throw new Error('没有收到三次')
    expect([
      plain.path === '/plain',
      stored.path === `/hook/${token}`,
      both.path === `/hook/${token}`,
      stored.body === '{"type":"raindown.wake","version":1,"role":"aa"}',
      stored.body === plain.body,
      both.body === plain.body,
      JSON.stringify(stored.rawHeaders) === JSON.stringify(plain.rawHeaders),
      headerValues(stored, 'authorization').length === 0,
      JSON.stringify(headerValues(both, 'authorization')) === JSON.stringify([`Bearer ${key}`]),
    ]).toEqual(Array(9).fill(true))
  })

  test('换了密钥库里的值、不改角色：下一次就发到新网址', async () => {
    const [a, b] = [await receiver(), await receiver()]
    const { h, s } = await setup({ 'bots/demo': a.url(`/${newToken()}`) })
    await edit(h, 'aa', { wake_url: REF })
    expect(await wakeOnce(h, 'aa')).toBe('ok')
    s.set(ok(new Map([['bots/demo', b.url(`/${newToken()}`)]])))
    await s.reload(h.home)
    expect(await wakeOnce(h, 'aa')).toBe('ok')
    expect([a.received.length, b.received.length]).toEqual([1, 1])
  })

  test('送达、回 500、要求跳转、连不上、值不合格：文件、提交、角色页、接口、账本、日志、doctor、中枢状态里都搜不到网址', async () => {
    const good = await receiver()
    const broken = await receiver((res) => {
      res.statusCode = 500
      res.end()
    })
    const moved = await receiver((res) => {
      res.statusCode = 307
      res.setHeader('Location', good.url('/moved'))
      res.end()
    })
    const closed = await startReceiver()
    await closed.close()
    const token = newToken()
    const { h, s, logs } = await setup({ 'bots/demo': good.url(`/${token}`) })
    const outputs: string[] = []
    outputs.push(JSON.stringify(await edit(h, 'aa', { wake_url: REF })))

    const code = await h.call('POST', '/v1/ui/login-code', h.userToken, {})
    const login = await fetch(`${h.hub.url}${code.body.data.login_path}`, { redirect: 'manual' })
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
    const page = async (path: string, post = false) => {
      const res = await fetch(`${h.hub.url}${path}`, {
        headers: { Cookie: cookie, ...(post ? { Origin: h.hub.url } : {}) },
        ...(post ? { method: 'POST', body: new FormData() } : {}),
      })
      expect(res.status).toBe(200)
      return res.text()
    }

    const cases: [string, string][] = [
      [good.url(`/${token}`), 'ok'],
      [broken.url(`/${token}`), 'http_500'],
      [moved.url(`/${token}`), 'redirect_refused'],
      [closed.url(`/${token}`), 'unreachable'],
      [`http://bot.example/${token}`, 'secret_missing'],
    ]
    for (const [value, result] of cases) {
      s.set(ok(new Map([['bots/demo', value]])))
      await s.reload(h.home)
      expect(await wakeOnce(h, 'aa')).toBe(result)
      const tried = await h.call('POST', '/v1/roles/aa/wake-test', h.userToken, {})
      expect(tried.body.data.result).toBe(result)
      outputs.push(JSON.stringify(tried.body), await page('/ui/roles/aa/wake-test', true))
    }
    const shown = await h.call('GET', '/v1/roles/aa', h.userToken)
    expect([shown.body.data.wake.url === REF, shown.body.data.recent_wakes.length]).toEqual([
      true,
      15,
    ])
    outputs.push(JSON.stringify(shown.body), await page('/ui/roles/aa'))
    const status = await h.cli.status()
    outputs.push(JSON.stringify(status))
    const report = await runDoctor(h.home, 'RAINDOWN_HOME', {
      launchAgentsDir: join(h.home, 'LaunchAgents'),
      userHome: h.home,
      isolationNodes: async () => fail('retryable', 'hub_unavailable', '测试不读节点'),
      inspectClaudeSdk: async () => null,
      hubStatus: () => h.cli.status(),
    })
    outputs.push(JSON.stringify(report))
    const history = execFileSync(
      'git',
      ['-C', raindownPaths(h.home).config, 'log', '-p', '--all'],
      { encoding: 'utf8' },
    )
    const places: Record<string, string> = {
      返回与页面: outputs.join('\n'),
      配置历史: history,
      数据目录: filesText(h.home),
      账本: JSON.stringify(await h.events()),
      日志: logs.join('\n'),
    }
    const found = Object.entries(places)
      .filter(([, text]) => text.includes(token) || text.includes(MASK))
      .map(([where]) => where)
    expect(found).toEqual([])
    // 正向对照：位置写进了配置历史和返回，接收端确实收到了带标记的网址，跳转没有跟过去。
    expect([
      history.includes(REF),
      outputs.join('').includes(REF),
      good.received.every((r) => r.path === `/${token}`),
      moved.received.length > 0,
    ]).toEqual([true, true, true, true])
  }, 30_000)

  test('同一角色两个引用都取不到：中枢状态两条都列，只给本人看', async () => {
    const { h } = await setup({})
    await edit(h, 'aa', { wake_url: REF, wake_auth: 'secret://bots/hook' })
    const status = await h.cli.status()
    expect(status.ok && status.data.wake_secrets?.missing).toEqual([
      { role: 'aa', path: 'bots/demo' },
      { role: 'aa', path: 'bots/hook' },
    ])
    const other = await h.call('GET', '/v1/hub/status', h.userToken, undefined, {
      'X-Raindown-Actor': 'claude',
    })
    expect(JSON.stringify(other.body).includes('bots/demo')).toBe(false)
  })
})
