import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  loadPrincipal,
  ROLE_TOKEN_PREFIX,
  raindownPaths,
  renderAgentConfig,
  roleSessionToolNames,
} from '@raindown/core'
import { PRIVATE_NETWORK_DOC } from '../src/ui/role-views.tsx'
import { cleanRoots, credId, principalPath, roleSecret } from './roles-fixtures.ts'
import { unescapeHtml } from './ui-fixtures.ts'
import {
  finished,
  type Json,
  startReceiver,
  startWakeHub,
  type WakeHub,
  type WakeReceiver,
  WS,
} from './wake-hub-fixtures.ts'

/**
 * 网页上的连法、叫醒方式、试一次叫醒、指给谁与没人来领的提示（add-bot-access 第 6 节）。
 * 全部挂在真实中枢上：真实登录码换会话、真实发送器、真实接收端和可推进的假时钟。
 *
 * 失败输出不带页面原文、地址、命令和鉴权引用：断言前一律先算成布尔值，再连同说明一起交给 expect。
 */

const roots: string[] = []
const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
  cleanRoots(roots)
})

/** 一组"说明 → 是否成立"，失败时只看到哪几条不成立。 */
const checks = (list: Record<string, boolean>) =>
  expect(
    Object.entries(list)
      .filter(([, v]) => !v)
      .map(([k]) => k),
  ).toEqual([])

interface Page {
  status: number
  html: string
  location: string | null
}

/** 网页会话：真实登录码换 cookie；POST 以 multipart 表单发出，缺省带同源 Origin。 */
async function browser(h: WakeHub) {
  const code = await h.call('POST', '/v1/ui/login-code', h.userToken, {})
  if (code.status !== 201) throw new Error(`登录码 ${code.status}`)
  const login = await fetch(`${h.hub.url}${code.body.data.login_path}`, { redirect: 'manual' })
  const value = /raindown_ui_session=([^;]+)/.exec(login.headers.get('set-cookie') ?? '')?.[1]
  if (!value) throw new Error('没有会话 cookie')
  const session = `raindown_ui_session=${value}`
  return {
    async get(path: string): Promise<Page> {
      const res = await fetch(`${h.hub.url}${path}`, {
        headers: { Cookie: session },
        redirect: 'manual',
      })
      return { status: res.status, html: await res.text(), location: res.headers.get('location') }
    },
    async post(
      path: string,
      fields: Record<string, string | string[]> = {},
      o: { origin?: string | null; cookie?: boolean; headers?: Record<string, string> } = {},
    ): Promise<Page> {
      const form = new FormData()
      for (const [k, v] of Object.entries(fields)) {
        for (const one of Array.isArray(v) ? v : [v]) form.append(k, one)
      }
      const headers: Record<string, string> = { ...o.headers }
      const origin = o.origin === undefined ? h.hub.url : o.origin
      if (origin !== null) headers.Origin = origin
      if (o.cookie !== false) headers.Cookie = session
      const res = await fetch(`${h.hub.url}${path}`, {
        method: 'POST',
        headers,
        body: form,
        redirect: 'manual',
      })
      return { status: res.status, html: await res.text(), location: res.headers.get('location') }
    },
  }
}

/** 基本设置表单的四项（与角色文件一致）；改叫醒时一起提交。 */
const base = (id: string, over: Record<string, string | string[]> = {}) => ({
  name: `角色 ${id}`,
  kind: 'automated',
  workspaces: WS,
  claim_minutes: '60',
  ...over,
})

const wakeOfFile = async (h: WakeHub, id: string) => {
  const r = await loadPrincipal(h.home, id)
  if (!r.ok) throw new Error(`角色 ${id} 读不出来`)
  return r.data.wake
}

/** 页面里 `data-section="…"` 所在那一段（到下一个 `</section>` 为止）。 */
const section = (html: string, name: string) => {
  const start = html.indexOf(`data-section="${name}"`)
  return start < 0 ? '' : html.slice(start, html.indexOf('</section>', start))
}

const configCommits = (h: WakeHub) =>
  execFileSync('git', ['-C', raindownPaths(h.home).config, 'rev-list', '--count', 'HEAD'], {
    encoding: 'utf8',
  }).trim()

async function userCreate(h: WakeHub, assignee?: string, goal = '一张任务') {
  const r = await h.cli.request('delivery-tasks-create', {
    workspace: WS,
    goal,
    ...(assignee === undefined ? {} : { assignee }),
  })
  if (!r.ok) throw new Error(r.error.code)
  return r.data.task.id as string
}

const claimAs = async (h: WakeHub, n: number, id: string) => {
  const r = await h.call('POST', `/v1/tasks/${id}/claim`, roleSecret(n), {})
  if (r.status !== 200) throw new Error(`领取 ${r.status}`)
  return r.body.data.claim.claim_id as string
}

/** 起一个中枢和接收端；aa 收通知（地址、1 分钟），bb 自己来、能建任务。 */
async function hubWithReceiver(
  extra: Parameters<typeof startWakeHub>[2] = {},
  aaWake: (rx: WakeReceiver) => Record<string, unknown> | undefined = (rx) => ({
    url: rx.url('aa'),
    pickup_minutes: 1,
  }),
) {
  const rx = startReceiver()
  cleanups.push(() => rx.stop())
  const h = await startWakeHub(
    roots,
    [
      (() => {
        const wake = aaWake(rx)
        return { id: 'aa', n: 2, can: ['task_create'], ...(wake ? { wake } : {}) }
      })(),
      { id: 'bb', n: 3, can: ['task_create'] },
    ],
    extra,
  )
  cleanups.push(() => h.stop())
  return { rx, h, web: await browser(h) }
}

describe('向导第 3、4 步：网络入口与叫醒方式（role-onboarding "选网络入口和叫醒方式"）', () => {
  test('选网络入口拿 Codex 配置，再登记调用地址、不带鉴权、等 5 分钟；试一次叫醒接收端恰好收到一次', async () => {
    const { rx, h, web } = await hubWithReceiver({}, () => undefined)
    const port = new URL(h.hub.url).port
    const networkUrl = `http://127.0.0.1:${port}/v1/mcp`

    // 第 3 步：网络入口的 Codex 配置。
    const cfg = await web.get(`/ui/roles/aa?connect=network&tool=codex&credential=${credId(2)}`)
    const text = unescapeHtml(cfg.html)
    // 通用说明分步骤写，每一步的引导语都要出现在页面上。
    const expected = renderAgentConfig({
      connect: 'network',
      tool: 'generic',
      role: 'aa',
      tools: roleSessionToolNames(['task_create']),
      service: 'raindown',
      url: networkUrl,
      credentialFile: 'x',
    })
    if (!expected.ok) throw new Error(expected.error.message)
    const intros = (expected.data.steps ?? []).map((s) => s.intro).filter((s): s is string => !!s)
    const generic = unescapeHtml((await web.get('/ui/roles/aa?connect=network&tool=generic')).html)
    checks({
      '200': cfg.status === 200,
      高亮第三步: cfg.html.includes('data-wizard-step="3"'),
      写着网络入口的地址: text.includes(networkUrl),
      有私有网络说明: cfg.html.includes(PRIVATE_NETWORK_DOC),
      通用说明分了步骤: generic.includes('data-config-steps'),
      每一步的引导语都在: intros.length > 0 && intros.every((s) => generic.includes(s)),
      Antigravity标着未实测: /tool=agy[^>]*>[^<]*（未实测）/.test(cfg.html),
      本机连接的切换也在: cfg.html.includes('本机连接'),
    })
    // 本机连接的同一个工具不出网络入口的说明。
    const local = await web.get('/ui/roles/aa?tool=codex')
    checks({ 本机连接没有私有网络说明: !local.html.includes(PRIVATE_NETWORK_DOC) })

    // 第 4 步：叫醒方式输入框全是空的，没有隐藏的旧值。
    const page = await web.get('/ui/roles/aa')
    const wakeHtml = section(page.html, 'wake')
    checks({
      有第四步: wakeHtml.includes('④ 叫醒方式'),
      现在是自己来: wakeHtml.includes('data-wake-current="self"'),
      自己来时没有试一次叫醒: !wakeHtml.includes('data-form="wake-test"'),
      输入框没有预填: !/name="wake_url"[^>]*value="[^"]+"/.test(page.html),
      选项默认保持不变: /value="keep"[^>]*checked/.test(page.html),
      命令一栏有危险提示: page.html.includes('只登记你信任的脚本：它会以你的身份在这台电脑上运行'),
    })

    const saved = await web.post('/ui/roles/aa', {
      ...base('aa'),
      wake_mode: 'url',
      wake_url: rx.url('aa'),
      wake_auth_kind: 'none',
      pickup_minutes: '5',
    })
    checks({ 保存后回到叫醒一节: saved.status === 303 && !!saved.location?.endsWith('#wake') })
    expect(await wakeOfFile(h, 'aa')).toEqual({ url: rx.url('aa'), pickup_minutes: 5 })
    const after = await web.get(saved.location ?? '')
    checks({
      写明叫醒方式改了: after.html.includes('叫醒方式的改动只对之后进入待领的任务生效'),
      显示现在的地址: section(after.html, 'wake').includes('data-wake-current="url"'),
      有试一次叫醒: section(after.html, 'wake').includes('data-form="wake-test"'),
    })

    const tried = await web.post('/ui/roles/aa/wake-test')
    checks({ 试完回到叫醒一节: tried.status === 303 && !!tried.location?.endsWith('#wake') })
    expect(rx.count('aa')).toBe(1)
    const result = await web.get(tried.location ?? '')
    const notice =
      /<div class="page-notice" role="status" data-wake-test="ok">[\s\S]*?<\/div>/.exec(
        result.html,
      )?.[0]
    checks({
      写明成功: !!notice?.includes('成功'),
      写明方式: !!notice?.includes('调用地址'),
      写明用时: !!notice && /用时 [0-9.]+ ?(毫秒|秒)/.test(notice),
      不说已送达: !result.html.includes('已送达'),
      说明要跑试单才算: !!notice?.includes('要确认它真的会来，请跑一次试单'),
      最近记录里有这次试发: section(result.html, 'wake').includes('data-trigger="test"'),
    })
    expect(rx.count('aa')).toBe(1)
  })
})

describe('旧网页提交（role-wake "旧网页提交"）', () => {
  test('没有叫醒项的表单、选"保持不变"却带着旧内容的表单，都不清掉也不加上叫醒方式', async () => {
    const { rx, h, web } = await hubWithReceiver()
    const before = await wakeOfFile(h, 'aa')
    const noWake = await web.post('/ui/roles/aa', base('aa', { name: '改个名字' }))
    expect(noWake.status).toBe(303)
    expect(await wakeOfFile(h, 'aa')).toEqual(before)
    const stale = await web.post('/ui/roles/aa', {
      ...base('aa'),
      wake_mode: 'keep',
      wake_url: `${rx.url('aa')}-old`,
      wake_command: '/bin/echo',
      pickup_minutes: '9',
    })
    expect(stale.status).toBe(303)
    expect(await wakeOfFile(h, 'aa')).toEqual(before)
    // 第一个页面打开表单；第二个页面把命令改成 B；回到第一个页面只改显示名提交：命令仍是 B。
    const first = await web.get('/ui/roles/aa')
    checks({ 第一个页面打开了: first.status === 200 })
    const b = await web.post('/ui/roles/aa', {
      ...base('aa'),
      wake_mode: 'command',
      wake_command: '/bin/echo',
      wake_arg: 'B',
    })
    expect(b.status).toBe(303)
    const commandB = await wakeOfFile(h, 'aa')
    const late = await web.post('/ui/roles/aa', {
      ...base('aa', { name: '只改显示名' }),
      wake_mode: 'keep',
      wake_url: '',
      wake_command: '',
      wake_arg: Array.from({ length: 15 }, () => ''),
      pickup_minutes: '',
    })
    expect(late.status).toBe(303)
    expect(await wakeOfFile(h, 'aa')).toEqual(commandB)
    expect(commandB).toEqual({ command: ['/bin/echo', 'B'], pickup_minutes: 1 })
    // 自己来的角色交旧表单也不会多出叫醒方式。
    const self = await web.post('/ui/roles/bb', base('bb', { can: 'task_create' }))
    expect(self.status).toBe(303)
    expect(await wakeOfFile(h, 'bb')).toBeUndefined()
    // 结果提示里不说叫醒方式改了。
    const shown = await web.get(self.location ?? '')
    checks({ 不说叫醒改了: !shown.html.includes('叫醒方式的改动只对之后进入待领的任务生效') })
  })

  test('改成自己来再改回调用地址；只改等待时长；自己来时只改时长被拒并说明', async () => {
    const { rx, h, web } = await hubWithReceiver()
    expect((await web.post('/ui/roles/aa', { ...base('aa'), wake_mode: 'self' })).status).toBe(303)
    expect(await wakeOfFile(h, 'aa')).toBeUndefined()
    const onlyMinutes = await web.post('/ui/roles/aa', {
      ...base('aa'),
      wake_mode: 'minutes',
      pickup_minutes: '20',
    })
    checks({
      '422': onlyMinutes.status === 422,
      说明没有原来的目标: onlyMinutes.html.includes('没有原来的叫醒目标'),
    })
    expect(await wakeOfFile(h, 'aa')).toBeUndefined()
    const back = await web.post('/ui/roles/aa', {
      ...base('aa'),
      wake_mode: 'url',
      wake_url: rx.url('aa'),
      wake_auth_kind: 'none',
    })
    expect(back.status).toBe(303)
    // 没填等待时长：编辑函数写下缺省的 15 分钟。
    expect(await wakeOfFile(h, 'aa')).toEqual({ url: rx.url('aa'), pickup_minutes: 15 })
    expect(
      (
        await web.post('/ui/roles/aa', {
          ...base('aa'),
          wake_mode: 'minutes',
          pickup_minutes: '30',
        })
      ).status,
    ).toBe(303)
    expect(await wakeOfFile(h, 'aa')).toEqual({ url: rx.url('aa'), pickup_minutes: 30 })
  })

  test('地址里夹着像凭据的内容：被拒，页面上不回显，也不留在输入框里', async () => {
    const { h, web } = await hubWithReceiver({}, () => undefined)
    const sample = `${ROLE_TOKEN_PREFIX}${'x'.repeat(43)}`
    const bad = await web.post('/ui/roles/aa', {
      ...base('aa'),
      wake_mode: 'url',
      wake_url: `http://127.0.0.1:9/hook?token=${sample}`,
      wake_auth_kind: 'none',
    })
    checks({ '422': bad.status === 422, 页面里没有样本: !bad.html.includes(sample) })
    expect(await wakeOfFile(h, 'aa')).toBeUndefined()
  })
})

describe('项目多、参数多的一次提交', () => {
  test('64 个项目加 15 个参数能保存；第 16 个参数明确被拒（命令最多 15 个参数），文件不变', async () => {
    const { h, web } = await hubWithReceiver({}, () => undefined)
    const dir = join(raindownPaths(h.home).config, 'workspaces')
    const refs: string[] = []
    for (let i = 0; i < 64; i++) {
      const id = `p${String(i).padStart(2, '0')}`
      writeFileSync(
        join(dir, `${id}.yaml`),
        `id: ${id}\nkind: product\nname: ${id}\ndescription: 测试\nrepos: []\n`,
      )
      refs.push(`ws/${id}`)
    }
    const args = Array.from({ length: 15 }, (_, i) => `a${i + 1}`)
    const ok = await web.post('/ui/roles/aa', {
      ...base('aa', { workspaces: refs, can: 'task_create' }),
      wake_mode: 'command',
      wake_command: '/bin/echo',
      wake_arg: args,
      pickup_minutes: '10',
    })
    expect(ok.status).toBe(303)
    expect(await wakeOfFile(h, 'aa')).toEqual({
      command: ['/bin/echo', ...args],
      pickup_minutes: 10,
    })
    const saved = readFileSync(principalPath(h.home, 'aa'), 'utf8')
    const commits = configCommits(h)

    const tooMany = await web.post('/ui/roles/aa', {
      ...base('aa', { workspaces: refs, can: 'task_create' }),
      wake_mode: 'command',
      wake_command: '/bin/echo',
      wake_arg: [...args, 'a16'],
    })
    checks({
      '422': tooMany.status === 422,
      写明最多15个参数: tooMany.html.includes('命令最多 15 个参数'),
      文件没变: readFileSync(principalPath(h.home, 'aa'), 'utf8') === saved,
      没有新的配置提交: configCommits(h) === commits,
    })
  })
})

describe('跨站与没登录的提交被拒（6.6）', () => {
  test('改成命令、试一次叫醒：别的网站、不带 Origin、Sec-Fetch-Site 跨站、没有会话都被拒，命令一次也没运行；同源对照成功', async () => {
    const { h, web } = await hubWithReceiver({}, () => undefined)
    const dir = join(h.home, '..', 'marks')
    mkdirSync(dir, { recursive: true })
    const mark = join(dir, 'ran')
    const fields = {
      ...base('aa', { can: 'task_create' }),
      wake_mode: 'command',
      wake_command: '/usr/bin/touch',
      wake_arg: mark,
    }
    // 跨站一律 403（与已有的危险操作同一个同源检查），没有会话 401。
    const variants: [string, Parameters<typeof web.post>[2], number][] = [
      ['别的网站', { origin: 'http://evil.example' }, 403],
      ['不带 Origin', { origin: null }, 403],
      ['Sec-Fetch-Site 跨站', { headers: { 'Sec-Fetch-Site': 'cross-site' } }, 403],
      ['没有会话', { cookie: false }, 401],
    ]
    const file = readFileSync(principalPath(h.home, 'aa'), 'utf8')
    const commits = configCommits(h)
    for (const [name, o, status] of variants) {
      const r = await web.post('/ui/roles/aa', fields, o)
      checks({
        [`${name}：改叫醒被拒`]: r.status === status,
        [`${name}：没有跳回叫醒一节`]: !r.location?.includes('#wake'),
      })
    }
    checks({
      文件一字未变: readFileSync(principalPath(h.home, 'aa'), 'utf8') === file,
      没有新的配置提交: configCommits(h) === commits,
    })
    // 同源对照：改成命令。
    expect((await web.post('/ui/roles/aa', fields)).status).toBe(303)
    for (const [name, o, status] of variants) {
      const r = await web.post('/ui/roles/aa/wake-test', {}, o)
      checks({
        [`${name}：试一次叫醒被拒`]: r.status === status,
        [`${name}：没有跳回叫醒一节`]: !r.location?.includes('#wake'),
      })
    }
    checks({ 命令一次也没运行: !existsSync(mark) })
    const own = await web.post('/ui/roles/aa/wake-test')
    checks({ 同源能试: own.status === 303, 命令运行了一次: existsSync(mark) })
    // 跨站的拒绝码与已有的危险操作一致。
    const evil = await web.post('/ui/roles/aa/wake-test', {}, { origin: 'http://evil.example' })
    const removeEvil = await web.post('/ui/roles/aa/remove', {}, { origin: 'http://evil.example' })
    expect(evil.status).toBe(removeEvil.status)
  })
})

describe('试一次叫醒：忙、没登记、正在停止、对方失败', () => {
  test('自己来 409；忙 409；正在停止 503（不说送达）', async () => {
    let next: 'busy' | 'stopped' = 'busy'
    const { rx, web } = await hubWithReceiver({
      wakeTest: async () => ({ status: next }),
    })
    const self = await web.post('/ui/roles/bb/wake-test')
    checks({ 自己来409: self.status === 409, 说明先选方式: self.html.includes('还没有叫醒方式') })
    const busy = await web.post('/ui/roles/aa/wake-test')
    checks({ 忙409: busy.status === 409, 说明在收另一次: busy.html.includes('正在收另一次叫醒') })
    next = 'stopped'
    const stopped = await web.post('/ui/roles/aa/wake-test')
    checks({
      停止503: stopped.status === 503,
      不说已送达: !stopped.html.includes('已送达'),
      说可能收到也可能没收到: stopped.html.includes('对方可能收到了，也可能没收到'),
    })
    expect(rx.count('aa')).toBe(0)
  })

  test('对方回 500：照样回到角色页（200），写明结果码和排查提示，不显示对方回的内容', async () => {
    const { rx, web } = await hubWithReceiver()
    rx.respond('aa', 500)
    const failed = await web.post('/ui/roles/aa/wake-test')
    expect(failed.status).toBe(303)
    const shown = await web.get(failed.location ?? '')
    const box = /data-wake-test="http_500"[\s\S]*?<\/div>/.exec(shown.html)?.[0] ?? ''
    checks({
      结果页200: shown.status === 200,
      写明结果码: box.includes('http_500'),
      有排查提示: box.includes('地址回了 500：请在接收的一方查看它为什么没有接受这次请求'),
      中枢写成Raindown: !box.includes('中枢'),
      没有对方回的内容: !box.includes('ok'),
    })
    expect(rx.count('aa')).toBe(1)
  })
})

describe('叫醒设置只给本人看', () => {
  test('看板、任务页、需要我的、角色列表、新建任务页都不出现地址；鉴权引用缺密钥时角色页提示，不写密钥值', async () => {
    const { rx, h, web } = await hubWithReceiver({}, (r) => ({
      url: r.url('aa'),
      authorization: 'secret://wake/aa',
      pickup_minutes: 1,
    }))
    const id = await userCreate(h, 'aa')
    await finished(h, id)
    const addr = rx.url('aa')
    for (const path of ['/ui/board', `/ui/tasks/${id}`, '/ui', '/ui/roles', '/ui/tasks/new']) {
      const p = await web.get(path)
      checks({
        [`${path} 打得开`]: p.status === 200,
        [`${path} 没有地址`]: !p.html.includes(addr),
        [`${path} 没有鉴权引用`]: !p.html.includes('secret://'),
      })
    }
    const role = await web.get('/ui/roles/aa')
    const wakeHtml = section(role.html, 'wake')
    checks({
      角色页有地址: unescapeHtml(wakeHtml).includes(addr),
      提示取不到密钥: wakeHtml.includes('data-wake-secret='),
      写明密钥的位置: wakeHtml.includes('wake/aa'),
      最近记录里有这张任务: wakeHtml.includes(`href="/ui/tasks/${id}"`),
      最近记录写着取不到密钥: wakeHtml.includes('data-result="secret_missing"'),
    })
  })
})

describe('试单页的叫醒情况', () => {
  test('收通知的角色：领取晚于开始发送写"是"，并给出先后；自己来的角色写不适用', async () => {
    const { rx, h, web } = await hubWithReceiver()
    const started = await web.post('/ui/roles/aa/trials')
    expect(started.status).toBe(303)
    const run = /\/trials\/([^/?#]+)/.exec(started.location ?? '')?.[1] ?? ''
    await rx.nth('aa', 1)
    const trial = await h.call('GET', '/v1/roles/aa', h.userToken)
    const main = (trial.body.data.recent_wakes as Json[])[0].triggers[0].task_id as string
    await finished(h, main)
    await h.clock.advance(1_000)
    await claimAs(h, 2, main)
    const page = await web.get(`/ui/roles/aa/trials/${run}`)
    const part = /data-trial-wake="[^"]+"[\s\S]*?<\/div>/.exec(page.html)?.[0] ?? ''
    checks({
      状态是成功: part.startsWith('data-trial-wake="succeeded"'),
      领取晚于开始发送: part.includes('data-wake-lit="true"'),
      有先后: part.includes('先后：试单开始 → 开始发送叫醒 → 叫醒的结果返回 → 它来领取'),
      不说读到通知: part.includes('不说明对方已经读到通知，也不证明领取是通知引起的'),
      没有地址: !page.html.includes(rx.url('aa')),
    })

    const bb = await web.post('/ui/roles/bb/trials')
    const bbPage = await web.get(bb.location ?? '')
    checks({ 自己来写不适用: bbPage.html.includes('data-trial-wake="not_applicable"') })
  })
})

describe('任务页、看板与需要我的：没人来领', () => {
  test('角色建的任务先提示不会通知；本人放回后提示消失；到时后写"等你安排（通知后没人来领）"，收件箱条目链接能点', async () => {
    const { h, web } = await hubWithReceiver()
    const roleCreate = async (n: number, goal: string) => {
      const r = await h.call('POST', '/v1/delivery-tasks', roleSecret(n), {
        workspace: WS,
        goal,
        assignee: 'aa',
      })
      if (r.status !== 201) throw new Error(`建任务 ${r.status}`)
      return r.body.data.task.id as string
    }
    const released = await roleCreate(3, 'bb 建给 aa（放回）')
    const retried = await roleCreate(3, 'bb 建给 aa（重试）')
    for (const id of [released, retried]) {
      const p = await web.get(`/ui/tasks/${id}`)
      checks({ [`${id} 有角色建的提示`]: p.html.includes('data-role-created="bb"') })
    }

    // 本人放回一张、本人重试另一张：提示消失。
    const c1 = await claimAs(h, 2, released)
    const back = await h.call('POST', `/v1/tasks/${released}/handoff`, h.userToken, {
      mode: 'release',
      seen_claim_id: c1,
      stop_confirmed: true,
    })
    expect(back.status).toBe(200)
    const c2 = await claimAs(h, 2, retried)
    const failed = await h.call('POST', `/v1/tasks/${retried}/report`, roleSecret(2), {
      claim_id: c2,
      status: 'failed',
      summary: '做不了',
      reason: '缺权限',
    })
    expect(failed.status).toBe(200)
    expect(
      (await h.call('POST', `/v1/tasks/${retried}/retry`, h.userToken, { reason: '再来' })).status,
    ).toBe(200)
    await finished(h, released)
    await finished(h, retried)
    for (const id of [released, retried]) {
      const p = await web.get(`/ui/tasks/${id}`)
      checks({
        [`${id} 提示消失`]: !p.html.includes('data-role-created'),
        [`${id} 还没到时`]: !p.html.includes('data-section="pickup-overdue"'),
      })
    }

    await h.clock.advance(60_000 + 30_000)
    const overdue = (await h.events()).filter((e) => e.type === 'task.pickup_overdue')
    expect(overdue.map((e) => e.task_id).sort()).toEqual([released, retried].sort())
    const p = await web.get(`/ui/tasks/${released}`)
    checks({
      状态写等你安排: p.html.includes('等你安排（通知后没人来领）'),
      有没人来领一节: p.html.includes('data-section="pickup-overdue"'),
      链到角色页叫醒一节: p.html.includes('href="/ui/roles/aa#wake"'),
    })
    const board = await web.get('/ui/board')
    checks({ 看板卡片写着通知后没人来领: board.html.includes('（通知后没人来领）') })

    const inbox = await web.get('/ui')
    checks({
      有任务链接: inbox.html.includes(`href="/ui/tasks/${released}" data-pick-link="task"`),
      有角色链接: inbox.html.includes('href="/ui/roles/aa#wake" data-pick-link="role"'),
    })
    const taskLink = await web.get(`/ui/tasks/${released}`)
    const roleLink = await web.get('/ui/roles/aa')
    checks({ 任务链接打得开: taskLink.status === 200, 角色链接打得开: roleLink.status === 200 })

    // 角色删除后：条目里写角色页打不开，不给链接。
    const removed = await web.post('/ui/roles/aa/remove')
    expect(removed.status).toBe(303)
    const gone = await web.get('/ui')
    checks({
      角色删了不给链接: !gone.html.includes('data-pick-link="role"'),
      写明角色已删除: gone.html.includes('data-pick-role-gone'),
    })
  })
})

describe('新建任务：指给谁', () => {
  test('按项目列出角色、收通知的标"会收到通知"；指给后通知一次；不指定不通知；指给进不了项目的角色被拒并保留填写', async () => {
    const { rx, h, web } = await hubWithReceiver()
    const form = await web.get('/ui/tasks/new')
    const key = /name="_key" value="([^"]+)"/.exec(form.html)?.[1] ?? ''
    checks({
      有指给谁: form.html.includes('name="assignee"'),
      aa会收到通知: /value="aa"[^>]*>[^<]*会收到通知/.test(form.html),
      bb不标通知: /value="bb"[^>]*>[^<·]*<\/option>/.test(form.html),
      不指定是第一项: form.html.includes('不指定：谁都能领，不通知任何 bot'),
    })
    const made = await web.post('/ui/tasks', {
      _key: key,
      workspace: WS,
      goal: '指给 aa 的任务',
      deliverable: 'general',
      assignee: 'aa',
    })
    expect(made.status).toBe(303)
    const id = /\/ui\/tasks\/([^/?#]+)/.exec(made.location ?? '')?.[1] ?? ''
    const task = await h.call('GET', `/v1/tasks/${id}`, h.userToken)
    expect(task.body.data.task.contract.assignee).toBe('aa')
    expect(await finished(h, id)).toBe('ok')
    expect(rx.count('aa')).toBe(1)

    const form2 = await web.get('/ui/tasks/new')
    const plain = await web.post('/ui/tasks', {
      _key: /name="_key" value="([^"]+)"/.exec(form2.html)?.[1] ?? '',
      workspace: WS,
      goal: '谁都能领',
      deliverable: 'general',
    })
    expect(plain.status).toBe(303)
    const plainId = /\/ui\/tasks\/([^/?#]+)/.exec(plain.location ?? '')?.[1] ?? ''
    const plainTask = await h.call('GET', `/v1/tasks/${plainId}`, h.userToken)
    expect(plainTask.body.data.task.contract.assignee).toBeUndefined()

    const before = (await h.events()).length
    const bad = await web.post('/ui/tasks', {
      _key: 'k-bad',
      workspace: 'ws/demo-other',
      goal: '指给进不了的项目',
      deliverable: 'general',
      assignee: 'aa',
    })
    checks({
      被拒: bad.status >= 400,
      说明原因: bad.html.includes('“指给谁”选的角色进不了所选的项目'),
      保留目标: bad.html.includes('指给进不了的项目'),
      没有建任务: (await h.events()).length === before,
    })
    const badId = await web.post('/ui/tasks', {
      _key: 'k-bad2',
      workspace: WS,
      goal: '标识写法不对',
      deliverable: 'general',
      assignee: 'Not A Role!',
    })
    checks({
      写法不对被拒: badId.status >= 400,
      写法不对说明: badId.html.includes('“指给谁”的角色标识写法不对'),
      保留目标2: badId.html.includes('标识写法不对'),
    })
    // 接收端只收到指给 aa 的那一次。
    await userCreate(h, 'aa', '对照')
    await rx.nth('aa', 2)
    expect(rx.count('aa')).toBe(2)
  })
})
