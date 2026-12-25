import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import type { ServerResponse } from 'node:http'
import { join } from 'node:path'
import { fail, ok, raindownPaths, runDoctor } from '@raindown/core'
import { cleanRoots, principalPath } from './roles-fixtures.ts'
import { tidyHtml } from './tidy-html.ts'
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

const configHead = (h: WakeHub) =>
  execFileSync('git', ['-C', raindownPaths(h.home).config, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim()

/** 网页会话：真实登录码换会话；`post` 不跟随跳转。 */
async function browser(h: WakeHub) {
  const code = await h.call('POST', '/v1/ui/login-code', h.userToken, {})
  const login = await fetch(`${h.hub.url}${code.body.data.login_path}`, { redirect: 'manual' })
  const Cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
  return {
    get: async (path: string) =>
      (await fetch(`${h.hub.url}${path}`, { headers: { Cookie } })).text(),
    async post(path: string, fields: Record<string, string>) {
      const body = new FormData()
      for (const [k, v] of Object.entries(fields)) body.append(k, v)
      const res = await fetch(`${h.hub.url}${path}`, {
        method: 'POST',
        headers: { Cookie, Origin: h.hub.url },
        body,
        redirect: 'manual',
      })
      return { status: res.status, html: tidyHtml(await res.text()) }
    },
  }
}
const roleForm = (id: string) => ({
  name: `角色 ${id}`,
  kind: 'automated',
  workspaces: WS,
  claim_minutes: '60',
})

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

  test('把密钥库里已有的网址或密钥误填成明文：接口和网页都拒绝，文件和提交不变，不带值；普通地址照常能存', async () => {
    const token = newToken()
    const key = newToken()
    const { h } = await setup({
      'bots/demo': `https://Bot.example/hook/${token}`,
      'bots/hook': key,
    })
    await edit(h, 'aa', { wake_url: REF })
    const file = principalPath(h.home, 'aa')
    const before = [configHead(h), readFileSync(file, 'utf8')]
    const bad: Record<string, unknown>[] = [
      { wake_url: `https://Bot.example/hook/${token}`, wake_no_auth: true },
      // 写法规范化之后是同一条网址，或把密钥夹在地址里、写成百分号编码。
      { wake_url: `https://bot.example:443/hook/${token}?a=1`, wake_no_auth: true },
      { wake_url: `https://other.example/?k=${key}`, wake_no_auth: true },
      { wake_url: `https://other.example/?k=%74${key.slice(1)}`, wake_no_auth: true },
      { wake_command: '/bin/echo', wake_arg: ['-d', `https://Bot.example/hook/${token}`] },
      { wake_command: '/bin/echo', wake_arg: [`--key=${key}`] },
      // 把密钥本身写在 secret:// 后面。
      { wake_url: `secret://${key}` },
      { wake_url: REF, wake_auth: `secret://${key}` },
    ]
    const results: unknown[] = []
    for (const wake of bad) {
      const edited = await h.cli.request('roles-edit', wake, { id: 'aa' })
      const added = await h.cli.request('roles-add', {
        id: 'cc',
        name: '新角色',
        kind: 'automated',
        workspaces: [WS],
        ...wake,
      })
      for (const r of [edited, added]) {
        const text = JSON.stringify(r)
        results.push([
          r.ok ? 'ok' : r.error.code,
          text.includes('secret://<路径>'),
          [token, key, key.slice(1), '[secret:'].some((x) => text.includes(x)),
        ])
      }
    }
    expect(results).toEqual(Array(16).fill(['invalid_role', true, false]))
    const web = await browser(h)
    const page = await web.post('/ui/roles/aa', {
      ...roleForm('aa'),
      wake_mode: 'url',
      wake_url: `https://Bot.example/hook/${token}`,
      wake_auth_kind: 'none',
    })
    expect([page.status, page.html.includes(token), page.html.includes('[secret:')]).toEqual([
      422,
      false,
      false,
    ])
    expect([configHead(h), readFileSync(file, 'utf8')]).toEqual(before)
    expect(existsSync(principalPath(h.home, 'cc'))).toBe(false)
    const plain = await edit(h, 'aa', { wake_url: 'https://bot.example/open', wake_no_auth: true })
    expect(plain.wake).toEqual({ url: 'https://bot.example/open', pickup_minutes: 15 })
  })

  test('密钥库读不了时，普通的叫醒设置照常能存', async () => {
    const { h, s } = await setup({})
    s.set(fail('failure', 'secrets_decrypt_failed', '解密失败'))
    await s.reload(h.home)
    const saved = await edit(h, 'aa', { wake_url: 'https://bot.example/open', wake_no_auth: true })
    expect(saved.wake).toEqual({ url: 'https://bot.example/open', pickup_minutes: 15 })
  })

  test('网页保存失败：没校验通过的内容一律不回填，整个响应里搜不到；合法的位置留着', async () => {
    const { h } = await setup({})
    const web = await browser(h)
    const mark = `zz${randomBytes(6).toString('hex')}`
    const secretUrl = `https://bot.example/hook/${mark}`
    const url = { wake_mode: 'url' }
    const command = { wake_mode: 'command', wake_command: '/bin/echo' }
    const cases: Record<string, Record<string, string>> = {
      没选鉴权的明文网址: { ...url, wake_url: secretUrl },
      引用里写了网址: { ...url, wake_url: `secret://${secretUrl}` },
      引用中间有空格: { ...url, wake_url: `secret:// ${secretUrl}` },
      引用前后有空格: { ...url, wake_url: ` secret://${secretUrl} ` },
      引用大小写不同: { ...url, wake_url: `SECRET://${mark}` },
      少写斜杠: { ...url, wake_url: `secret:${mark}` },
      鉴权写成明文: {
        ...url,
        wake_url: 'https://bot.example/',
        wake_auth_kind: 'secret',
        wake_auth: mark,
      },
      等待时长先报错: { ...url, wake_url: secretUrl, wake_auth: mark, pickup_minutes: 'x' },
      等待时长里写了别的: { ...url, wake_url: REF, pickup_minutes: mark },
      领取时长先报错: { ...url, wake_url: secretUrl, wake_auth: mark, claim_minutes: 'x' },
      名字先报错: { ...url, wake_url: secretUrl, wake_auth_kind: 'none', name: '' },
      没选中的栏: { ...command, wake_url: secretUrl, wake_auth: mark, pickup_minutes: 'x' },
      程序填成网址: { ...command, wake_command: secretUrl },
      参数里有网址: { ...command, wake_arg: secretUrl, pickup_minutes: 'x' },
      参数里有密钥: { ...command, wake_arg: mark, claim_minutes: 'x' },
    }
    const wrong: string[] = []
    for (const [name, fields] of Object.entries(cases)) {
      const r = await web.post('/ui/roles/aa', { ...roleForm('aa'), ...fields })
      if (r.status !== 422 || r.html.includes(mark)) wrong.push(name)
    }
    expect(wrong).toEqual([])
    const kept = await web.post('/ui/roles/aa', {
      ...roleForm('aa'),
      ...url,
      wake_url: REF,
      wake_auth_kind: 'secret',
      wake_auth: 'secret://bots/hook',
      pickup_minutes: 'x',
    })
    expect([
      kept.html.includes(`value="${REF}"`),
      kept.html.includes('value="secret://bots/hook"'),
    ]).toEqual([true, true])
  })

  test('存成空的也算缺失：网址和鉴权密钥都一样；只有格式不合格时不说已经就绪；共享的密钥状态不变', async () => {
    const good = 'https://bot.example/hook'
    const { h, s } = await setup({ 'bots/demo': '', 'bots/hook': 'k' })
    await edit(h, 'aa', { wake_url: REF, wake_auth: 'secret://bots/hook' })
    const web = await browser(h)
    const look = async (values: Record<string, string>) => {
      s.set(ok(new Map(Object.entries(values))))
      await s.reload(h.home)
      const status = await h.cli.status()
      if (!status.ok) throw new Error(status.error.code)
      const report = await runDoctor(h.home, 'RAINDOWN_HOME', {
        launchAgentsDir: join(h.home, 'LaunchAgents'),
        userHome: h.home,
        isolationNodes: async () => fail('retryable', 'hub_unavailable', '测试不读节点'),
        inspectClaudeSdk: async () => null,
        hubStatus: () => h.cli.status(),
      })
      const html = await web.get('/ui/roles/aa')
      return {
        loaded: status.data.secrets?.loaded,
        missing: status.data.wake_secrets?.missing.map((m) => m.path),
        doctor: JSON.stringify(report).includes('引用的位置都有值，能否发送请试一次叫醒'),
        page: html.includes('引用的位置都有值，能否发送请试一次叫醒'),
        warned: ['url', 'authorization'].filter((f) =>
          html.includes(`data-wake-secret-field="${f}"`),
        ),
      }
    }
    expect([
      await look({ 'bots/demo': '', 'bots/hook': 'k' }),
      await look({ 'bots/demo': good, 'bots/hook': '' }),
      await look({ 'bots/demo': '不是网址', 'bots/hook': 'k' }),
    ]).toEqual([
      { loaded: 2, missing: ['bots/demo'], doctor: false, page: false, warned: ['url'] },
      { loaded: 2, missing: ['bots/hook'], doctor: false, page: false, warned: ['authorization'] },
      { loaded: 2, missing: [], doctor: true, page: true, warned: [] },
    ])
  })
})
