import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import {
  loadPrincipal,
  ROLE_TOKEN_PREFIX,
  raindownPaths,
  renderAgentConfig,
  roleSessionToolNames,
} from '@raindown/core'
import { assetHref } from '../src/ui/assets.ts'
import { PRIVATE_NETWORK_DOC } from '../src/ui/role-views.tsx'
import { webWording } from '../src/ui/wording.tsx'
import { browserForms, type FillOptions, type FormFields } from './browser-form.ts'
import { entryInFile } from './entry-file.ts'
import { type MemoryVault, memoryVault } from './memory-vault.ts'
import { cleanRoots, credId, principalPath, roleSecret } from './roles-fixtures.ts'
import { tidyHtml } from './tidy-html.ts'
import { cardHtml, keyValue, startTrial, unescapeHtml } from './ui-fixtures.ts'
import {
  finished,
  type Json,
  startReceiver,
  startWakeHub,
  type WakeHub,
  type WakeReceiver,
  WS,
} from './wake-hub-fixtures.ts'
import { visibleText, webWordingProblems } from './web-wording.ts'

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

/**
 * 网页说法的守卫（web-wording.ts）：这组测试取回的每个页面都检查可见文字，命中即失败并写明该怎么改。
 * 这一节之外早就有的写法记在 WORDING_DEBT 里（页面地址 + 命中的写法），只许删、不许加；
 * 每条欠账在整组测试里必须至少还命中一次，改好了就要从表里删掉。
 */
const WORDING_DEBT: readonly { path: RegExp; word: string }[] = []
const debtHit = new Set<number>()
const wordingFailures: string[] = []
function guardWording(method: string, path: string, res: Response, html: string) {
  if (!(res.headers.get('content-type') ?? '').includes('text/html')) return
  for (const { word, problem } of webWordingProblems(html)) {
    const debt = WORDING_DEBT.findIndex((d) => d.path.test(path) && d.word === word)
    if (debt >= 0) debtHit.add(debt)
    else wordingFailures.push(`${method} ${path.replace(/\?.*$/, '')}：${problem}`)
  }
}
afterEach(() => {
  expect(wordingFailures.splice(0)).toEqual([])
})
afterAll(() => {
  const unused = WORDING_DEBT.filter((_, i) => !debtHit.has(i)).map((d) => `${d.path} ${d.word}`)
  // 欠账已经还上：从 WORDING_DEBT 里删掉这几条。
  expect(unused).toEqual([])
})

/** 网页会话：真实登录码换 cookie；POST 以 multipart 表单发出，缺省带同源 Origin。 */
async function browser(h: WakeHub) {
  const code = await h.call('POST', '/v1/ui/login-code', h.userToken, {})
  if (code.status !== 201) throw new Error(`登录码 ${code.status}`)
  const login = await fetch(`${h.hub.url}${code.body.data.login_path}`, { redirect: 'manual' })
  const value = /raindown_ui_session=([^;]+)/.exec(login.headers.get('set-cookie') ?? '')?.[1]
  if (!value) throw new Error('没有会话 cookie')
  const session = `raindown_ui_session=${value}`
  const get = async (path: string): Promise<Page> => {
    const res = await fetch(`${h.hub.url}${path}`, {
      headers: { Cookie: session },
      redirect: 'manual',
    })
    const html = tidyHtml(await res.text())
    guardWording('GET', path, res, html)
    forms.see(path, html)
    return { status: res.status, html, location: res.headers.get('location') }
  }
  const forms = browserForms(get)
  return {
    get,
    async post(
      path: string,
      fields: FormFields = {},
      o: FillOptions & {
        origin?: string | null
        cookie?: boolean
        headers?: Record<string, string>
      } = {},
    ): Promise<Page> {
      const form = await forms.fill(path, fields, o)
      const headers: Record<string, string> = { ...form.headers, ...o.headers }
      const origin = o.origin === undefined ? h.hub.url : o.origin
      if (origin !== null) headers.Origin = origin
      if (o.cookie !== false) headers.Cookie = session
      const res = await fetch(`${h.hub.url}${path}`, {
        method: 'POST',
        headers,
        body: form.body,
        redirect: 'manual',
      })
      const html = tidyHtml(await res.text())
      guardWording('POST', path, res, html)
      forms.see(path, html)
      return { status: res.status, html, location: res.headers.get('location') }
    },
  }
}

/** 基本设置表单的四项（与角色文件一致）；改叫醒时一起提交。 */
const base = (id: string, over: Record<string, string | string[]> = {}) => ({
  name: `角色 ${id}`,
  workspaces: WS,
  claim_minutes: '60',
  ...over,
})

const wakeOfFile = async (h: WakeHub, id: string) => {
  const r = await loadPrincipal(h.home, id)
  if (!r.ok) throw new Error(`角色 ${id} 读不出来`)
  return r.data.wake
}

/** 同上，密钥库里的位置换回存着的值；先确认网页上填的地址在文件里只有位置。 */
const wakeWithValue = async (h: WakeHub, id: string, vault: MemoryVault) => {
  const wake = await wakeOfFile(h, id)
  if (!wake || !('url' in wake)) return wake
  expect(wake.url).toMatch(/^secret:\/\/wake-secrets\//)
  return { ...wake, url: vault.values.get(wake.url.replace('secret://', '')) }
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
  if (!('task' in r.data)) throw new Error('该建成一张任务')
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
  const vault = memoryVault()
  const h = await startWakeHub(
    roots,
    [
      (() => {
        const wake = aaWake(rx)
        return { id: 'aa', n: 2, can: ['task_create'], ...(wake ? { wake } : {}) }
      })(),
      { id: 'bb', n: 3, can: ['task_create'] },
    ],
    { vault, ...extra },
  )
  cleanups.push(() => h.stop())
  return { rx, h, web: await browser(h), vault }
}

describe('向导第 3、4 步：网络入口与叫醒方式（role-onboarding "选网络入口和叫醒方式"）', () => {
  test('选网络入口拿 Codex 配置，再登记调用地址、不带鉴权、等 5 分钟；保存时和点“试一次叫醒”各收到一次', async () => {
    const { rx, h, web, vault } = await hubWithReceiver({}, () => undefined)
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
    // 网页上的引导语换成网页说法，成对反引号画成行内代码；这里还原成反引号再比。
    const intros = (expected.data.steps ?? [])
      .map((s) => s.intro)
      .filter((s): s is string => !!s)
      .map(webWording)
    const generic = unescapeHtml(
      (await web.get('/ui/roles/aa?connect=network&tool=generic')).html.replace(/<\/?code>/g, '`'),
    )
    checks({
      '200': cfg.status === 200,
      高亮第三步: cfg.html.includes('data-wizard-step="3"'),
      写着网络入口的地址: text.includes(networkUrl),
      有私有网络说明: cfg.html.includes(PRIVATE_NETWORK_DOC),
      通用说明分了步骤: generic.includes('data-config-steps'),
      每一步的引导语都在: intros.length > 0 && intros.every((s) => generic.includes(s)),
      选工具那一排不整个标未实测: /tool=agy[^>]*>\s*Antigravity\s*<\/a>/.test(cfg.html),
      本机连接的切换也在: cfg.html.includes('本机连接'),
    })
    // 本机连接的同一个工具不出网络入口的说明。
    const local = await web.get('/ui/roles/aa?tool=codex')
    checks({ 本机连接没有私有网络说明: !local.html.includes(PRIVATE_NETWORK_DOC) })

    // 第 4 步：叫醒方式输入框全是空的，没有隐藏的旧值。
    const page = await web.get('/ui/roles/aa')
    const wakeHtml = section(page.html, 'wake')
    checks({
      有第四步: /<h3[^>]*>通知方式<\/h3>/.test(wakeHtml),
      现在是自己来: wakeHtml.includes('data-wake-current="self"'),
      自己来时没有试一次叫醒: !wakeHtml.includes('data-form="wake-test"'),
      输入框没有预填: !/name="wake_url"[^>]*value="[^"]+"/.test(page.html),
      选项默认保持不变: /value="keep"[^>]*checked/.test(page.html),
      命令一栏有危险提示:
        /这条命令会以你的账号在这台电脑上运行<\/p><div[^>]*>请只填你信任的程序/.test(page.html),
    })

    const saved = await web.post('/ui/roles/aa', {
      wake_mode: 'url',
      wake_url: rx.url('aa'),
      wake_auth_kind: 'none',
      pickup_minutes: '5',
    })
    checks({ 保存后回到叫醒一节: saved.status === 303 && !!saved.location?.endsWith('#wake') })
    expect(
      isDeepStrictEqual(await wakeWithValue(h, 'aa', vault), {
        url: rx.url('aa'),
        pickup_minutes: 5,
      }),
    ).toBe(true)
    const after = await web.get(saved.location ?? '')
    checks({
      写明叫醒方式改了:
        /通知方式已保存。<\/p><div[^>]*>之后发通知时使用新设置，已在等待的任务不重新计时。/.test(
          section(after.html, 'wake'),
        ),
      显示现在的地址: section(after.html, 'wake').includes('data-wake-current="url"'),
      有试一次叫醒: section(after.html, 'wake').includes('data-form="wake-test"'),
    })

    const tried = await web.post('/ui/roles/aa/wake-test')
    checks({ 试完回到叫醒一节: tried.status === 303 && !!tried.location?.endsWith('#wake') })
    // 不在向导里保存通知地址时已经自动试过一次（add-bot-connect"接好之后"），这是第二次。
    expect(rx.count('aa')).toBe(2)
    const result = await web.get(tried.location ?? '')
    const notice = /<div role="status" data-wake-test="ok"[\s\S]*?(?=<div data-wake-current)/.exec(
      result.html,
    )?.[0]
    checks({
      写明成功: !!notice?.includes('成功'),
      写明方式: !!notice?.includes('调用地址'),
      写明用时: !!notice && /用时 [0-9.]+ ?(毫秒|秒)/.test(notice),
      不说已送达: !result.html.includes('已送达'),
      说明要跑试单才算: !!notice?.includes('要确认它真的会来，再跑一次“试一试”'),
      最近记录里有这次试一次叫醒: section(result.html, 'wake').includes('data-trigger="test"'),
    })
    expect(rx.count('aa')).toBe(2)
  })
})

describe('向导第 4 步选"保持不变"：角色文件和历史碰都不碰', () => {
  const file = (h: WakeHub) => join(raindownPaths(h.home).config, 'principals/aa.yaml')
  const gitOut = (h: WakeHub, ...args: string[]) =>
    execFileSync('git', ['-C', raindownPaths(h.home).config, ...args], { encoding: 'utf8' })
  const state = (h: WakeHub) => ({
    file: readFileSync(file(h), 'utf8'),
    head: gitOut(h, 'rev-parse', 'HEAD'),
    status: gitOut(h, 'status', '--porcelain'),
  })
  test.each([
    ['带注释、已存进历史', true],
    ['有没存进历史的改动', false],
  ])('%s', async (_, committed) => {
    const { h, web } = await hubWithReceiver()
    writeFileSync(file(h), `# 手写的说明，不能丢\n${readFileSync(file(h), 'utf8')}`)
    if (committed) {
      gitOut(h, 'add', 'principals/aa.yaml')
      gitOut(
        h,
        ...['-c', 'user.name=测试', '-c', 'user.email=test@example.invalid'],
        ...['commit', '-qm', '手写说明'],
      )
    }
    const before = state(h)
    expect(before.status.includes('principals/aa.yaml')).toBe(!committed)
    const r = await web.post('/ui/roles/aa?step=4', { wake_mode: 'keep' })
    expect([r.status, r.location]).toEqual([303, '/ui/roles/aa?step=5'])
    expect(state(h)).toEqual(before)
    // 详情页的基本设置原样保存一次，同样不写。
    const same = await web.post('/ui/roles/aa', {
      ...base('aa', { can: 'task_create', claim_minutes: '120' }),
    })
    expect(same.status).toBe(303)
    expect(state(h)).toEqual(before)
  })
})

describe('旧网页提交（role-wake "旧网页提交"）', () => {
  test('没有叫醒项的表单、选"保持不变"却带着旧内容的表单，都不清掉也不加上叫醒方式', async () => {
    const { rx, h, web } = await hubWithReceiver()
    const before = await wakeOfFile(h, 'aa')
    const noWake = await web.post('/ui/roles/aa', base('aa', { name: '改个名字' }))
    expect(noWake.status).toBe(303)
    expect(isDeepStrictEqual(await wakeOfFile(h, 'aa'), before)).toBe(true)
    const stale = await web.post(
      '/ui/roles/aa',
      {
        ...base('aa'),
        wake_mode: 'keep',
        wake_url: `${rx.url('aa')}-old`,
        wake_command: '/bin/echo',
        pickup_minutes: '9',
      },
      { handmade: true },
    )
    expect(stale.status).toBe(303)
    expect(isDeepStrictEqual(await wakeOfFile(h, 'aa'), before)).toBe(true)
    // 第一个页面打开表单；第二个页面把命令改成 B；回到第一个页面只改显示名提交：命令仍是 B。
    const first = await web.get('/ui/roles/aa')
    checks({ 第一个页面打开了: first.status === 200 })
    const b = await web.post('/ui/roles/aa', {
      wake_mode: 'command',
      wake_command: '/bin/echo',
      wake_arg: 'B',
    })
    expect(b.status).toBe(303)
    const commandB = await wakeOfFile(h, 'aa')
    const late = await web.post(
      '/ui/roles/aa',
      {
        ...base('aa', { name: '只改显示名' }),
        wake_mode: 'keep',
        wake_url: '',
        wake_command: '',
        wake_arg: Array.from({ length: 15 }, () => ''),
        pickup_minutes: '',
      },
      { handmade: true },
    )
    expect(late.status).toBe(303)
    expect(isDeepStrictEqual(await wakeOfFile(h, 'aa'), commandB)).toBe(true)
    expect(isDeepStrictEqual(commandB, { command: ['/bin/echo', 'B'], pickup_minutes: 1 })).toBe(
      true,
    )
    // 自己来的角色交旧表单也不会多出叫醒方式。
    const self = await web.post('/ui/roles/bb', base('bb', { can: 'task_create' }))
    expect(self.status).toBe(303)
    expect((await wakeOfFile(h, 'bb')) === undefined).toBe(true)
    // 结果提示里不说叫醒方式改了。
    const shown = await web.get(self.location ?? '')
    checks({ 不说叫醒改了: !shown.html.includes('通知方式已保存') })
  })

  test('叫醒方式单独一张表单：只改叫醒，别处刚改的名字、能力都不动；没填对时也不动', async () => {
    const { rx, h, web, vault } = await hubWithReceiver({}, () => undefined)
    // 表单里只有叫醒方式的几项。
    const page = await web.get('/ui/roles/aa')
    const form = /<form[^>]*data-form="wake"[\s\S]*?<\/form>/.exec(page.html)?.[0] ?? ''
    const names = new Set([...form.matchAll(/ name="([^"]+)"/g)].map((m) => m[1]))
    expect([...names].sort()).toEqual([
      'pickup_minutes',
      'wake_arg',
      'wake_auth',
      'wake_auth_kind',
      'wake_body',
      'wake_command',
      'wake_header_name',
      'wake_header_value',
      'wake_mode',
      'wake_url',
    ])
    // 页面开着的时候，名字和能力在别处改了。
    const renamed = await web.post(
      '/ui/roles/aa',
      base('aa', { name: '新名字', can: 'kb_propose' }),
    )
    expect(renamed.status).toBe(303)
    const bad = await web.post('/ui/roles/aa', {
      wake_mode: 'url',
      wake_url: rx.url('aa'),
      pickup_minutes: 'x',
    })
    expect(bad.status).toBe(422)
    const saved = await web.post('/ui/roles/aa', {
      wake_mode: 'url',
      wake_url: rx.url('aa'),
      wake_auth_kind: 'none',
      pickup_minutes: '5',
    })
    expect(saved.status).toBe(303)
    expect(
      isDeepStrictEqual(await wakeWithValue(h, 'aa', vault), {
        url: rx.url('aa'),
        pickup_minutes: 5,
      }),
    ).toBe(true)
    const after = (await web.get('/ui/roles/aa')).html
    expect(after).toMatch(/<h1[^>]*>新名字<\/h1>/)
    expect(after).toMatch(/value="kb_propose"[^>]* checked/)
  })

  test('改成自己来再改回调用地址；只改等待时长；自己来时只改时长被拒并说明', async () => {
    const { rx, h, web, vault } = await hubWithReceiver()
    expect((await web.post('/ui/roles/aa', { wake_mode: 'self' })).status).toBe(303)
    expect((await wakeOfFile(h, 'aa')) === undefined).toBe(true)
    const onlyMinutes = await web.post('/ui/roles/aa', {
      wake_mode: 'minutes',
      pickup_minutes: '20',
    })
    checks({
      '422': onlyMinutes.status === 422,
      说明没有原来的目标: onlyMinutes.html.includes('没有原来的通知目标，不能只改等待时长'),
    })
    expect((await wakeOfFile(h, 'aa')) === undefined).toBe(true)
    const back = await web.post('/ui/roles/aa', {
      wake_mode: 'url',
      wake_url: rx.url('aa'),
      wake_auth_kind: 'none',
    })
    expect(back.status).toBe(303)
    // 没填等待时长：编辑函数写下缺省的 15 分钟。
    expect(
      isDeepStrictEqual(await wakeWithValue(h, 'aa', vault), {
        url: rx.url('aa'),
        pickup_minutes: 15,
      }),
    ).toBe(true)
    expect(
      (
        await web.post('/ui/roles/aa', {
          wake_mode: 'minutes',
          pickup_minutes: '30',
        })
      ).status,
    ).toBe(303)
    expect(
      isDeepStrictEqual(await wakeWithValue(h, 'aa', vault), {
        url: rx.url('aa'),
        pickup_minutes: 30,
      }),
    ).toBe(true)
  })

  test('地址里夹着像凭据的内容：存进密钥库，角色文件和页面里都没有', async () => {
    const { h, web, vault } = await hubWithReceiver({}, () => undefined)
    const sample = `${ROLE_TOKEN_PREFIX}${'x'.repeat(43)}`
    const saved = await web.post('/ui/roles/aa', {
      wake_mode: 'url',
      wake_url: `http://127.0.0.1:9/hook?token=${sample}`,
      wake_auth_kind: 'none',
    })
    const page = await web.get(saved.location ?? '')
    checks({
      保存成功: saved.status === 303,
      页面里没有样本: !page.html.includes(sample),
      角色文件里没有样本: !readFileSync(principalPath(h.home, 'aa'), 'utf8').includes(sample),
      存进了密钥库: [...vault.values.values()].some((v) => v.includes(sample)),
    })
  })
})

describe('普通地址不进页面', () => {
  test('只写已设置和域名，路径、参数、端口都没有；留空是不变，没填对时提醒重填', async () => {
    const token = 'path-part-4c1d'
    const url = `https://hooks.example.com:8443/in/${token}?key=${token}`
    const { h, web } = await hubWithReceiver({}, () => ({
      url,
      authorization: 'secret://bots/hook',
      pickup_minutes: 9,
    }))
    const before = await wakeOfFile(h, 'aa')
    const page = await web.get('/ui/roles/aa')
    const wakeHtml = section(page.html, 'wake')
    checks({
      写已设置和域名: keyValue(wakeHtml, '地址') === '已设置（hooks.example.com）',
      输入框空着: /name="wake_url"[^>]*value="[^"]+"/.test(page.html) === false,
      写明留空不变: wakeHtml.includes('placeholder="留空表示不变"'),
    })
    const pages = [page.html, (await web.get('/ui/roles/aa?step=4')).html]

    // 地址留空、密钥不选：都不变。
    const same = await web.post('/ui/roles/aa', { wake_mode: 'url', wake_url: ' ' })
    expect(same.status).toBe(303)
    expect(isDeepStrictEqual(await wakeOfFile(h, 'aa'), before)).toBe(true)
    // 地址留空、只改密钥和时长：地址还是原来的。
    const auth = await web.post('/ui/roles/aa', {
      wake_mode: 'url',
      wake_url: '',
      wake_auth_kind: 'none',
      pickup_minutes: '12',
    })
    expect(auth.status).toBe(303)
    const plain = { url, pickup_minutes: 12 }
    expect(isDeepStrictEqual(await wakeOfFile(h, 'aa'), plain)).toBe(true)
    // 填了新的地址、等待时长却没填对：不保存，不回填，提醒重填；这时留空交不会悄悄当成改好了。
    const typed = `https://hooks.example.com/new/${token}`
    const bad = await web.post('/ui/roles/aa', {
      wake_mode: 'url',
      wake_url: typed,
      pickup_minutes: 'x',
    })
    pages.push(bad.html, (await web.get(auth.location ?? '')).html)
    checks({
      没保存: bad.status === 422,
      提醒重填: bad.html.includes(
        '刚才填的地址不会显示在页面上，请重新填一遍。留空的话，还是原来的地址。',
      ),
      文件没变: isDeepStrictEqual(await wakeOfFile(h, 'aa'), plain),
      哪一页都没有路径和参数: pages.every((html) => !html.includes(token)),
      // 页面里有随机的十六进制编号，可能恰好含这四个数字：只认单独出现的。
      哪一页都没有端口: pages.every((html) => !/(?<![0-9a-f])8443(?![0-9a-f])/i.test(html)),
    })
    // 现在不是调用地址的：没有可以不变的，必须填。
    const none = await web.post('/ui/roles/bb', { wake_mode: 'url', wake_url: '' })
    checks({
      自己来时必须填: none.status === 422 && none.html.includes('请填要调用的地址。'),
      自己来没有被改: (await wakeOfFile(h, 'bb')) === undefined,
    })
  })
})

describe('整条网址存在密钥库里（add-secret-wake-url）', () => {
  test('地址填 secret:// 位置、不选带不带密钥就能保存；两处都取不到时各提示一条；填错时保留填的位置', async () => {
    const { h, web } = await hubWithReceiver({}, () => undefined)
    const saved = await web.post('/ui/roles/aa', {
      wake_mode: 'url',
      wake_url: 'secret://bots/demo',
    })
    expect(
      isDeepStrictEqual(await wakeOfFile(h, 'aa'), {
        url: 'secret://bots/demo',
        pickup_minutes: 15,
      }),
    ).toBe(true)
    const plain = (html: string) => section(html, 'wake').replace(/<\/?code[^>]*>/g, '')
    const one = await web.get('/ui/roles/aa')
    checks({
      保存成功: saved.status === 303,
      网址只写已设置: /<dt[^>]*>地址<\/dt><dd[^>]*>已设置<\/dd>/.test(plain(one.html)),
      网址取不到有提示: one.html.includes('data-wake-secret-field="url"'),
      没有第二条提示: !one.html.includes('data-wake-secret-field="authorization"'),
      写的是网址的位置: plain(one.html).includes('网址存放的位置 secret://bots/demo 现在取不到值'),
    })
    const both = await web.post('/ui/roles/aa', {
      wake_mode: 'url',
      wake_url: 'secret://bots/demo',
      wake_auth_kind: 'secret',
      wake_auth: 'secret://bots/hook',
    })
    const two = await web.get('/ui/roles/aa')
    checks({
      两个引用能一起存: both.status === 303,
      网址一条: two.html.includes('data-wake-secret-field="url"'),
      密钥一条: two.html.includes('data-wake-secret-field="authorization"'),
    })
    const tried = await web.post('/ui/roles/aa/wake-test')
    const result = await web.get(tried.location ?? '')
    checks({ 试一次说的是网址: plain(result.html).includes('取不到这个角色的网址') })

    // 等待时长填错：两处填的位置都留在输入框里；位置写错时说明怎么写，不回显。
    const minutes = await web.post('/ui/roles/aa', {
      wake_mode: 'url',
      wake_url: 'secret://bots/demo',
      wake_auth_kind: 'secret',
      wake_auth: 'secret://bots/hook',
      pickup_minutes: 'x',
    })
    const typo = await web.post('/ui/roles/aa', {
      wake_mode: 'url',
      wake_url: 'secret://https://bot.example/hook/abcdef',
    })
    checks({
      地址留着: /name="wake_url"[^>]*value="secret:\/\/bots\/demo"/.test(minutes.html),
      密钥位置留着: /name="wake_auth"[^>]*value="secret:\/\/bots\/hook"/.test(minutes.html),
      位置写错被拒: typo.status === 422 && plain(typo.html).includes('后面要是密钥库里的位置'),
      位置写错不回显: !typo.html.includes('abcdef'),
    })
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
    const ok = await web.post(
      '/ui/roles/aa',
      {
        ...base('aa', { workspaces: refs, can: 'task_create' }),
        wake_mode: 'command',
        wake_command: '/bin/echo',
        wake_arg: args,
        pickup_minutes: '10',
      },
      { handmade: true },
    )
    expect(ok.status).toBe(303)
    expect(
      isDeepStrictEqual(await wakeOfFile(h, 'aa'), {
        command: ['/bin/echo', ...args],
        pickup_minutes: 10,
      }),
    ).toBe(true)
    const saved = readFileSync(principalPath(h.home, 'aa'), 'utf8')
    const commits = configCommits(h)

    const tooMany = await web.post(
      '/ui/roles/aa',
      {
        ...base('aa', { workspaces: refs, can: 'task_create' }),
        wake_mode: 'command',
        wake_command: '/bin/echo',
        wake_arg: [...args, 'a16'],
      },
      { handmade: true },
    )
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
    const self = await web.post('/ui/roles/bb/wake-test', {}, { handmade: true })
    checks({
      自己来409: self.status === 409,
      说明先选方式: self.html.includes('还没有收通知的设置，所以没有试'),
    })
    const busy = await web.post('/ui/roles/aa/wake-test')
    checks({
      忙409: busy.status === 409,
      说明在收另一次: busy.html.includes('这次没有再发。请等一会儿再点“试一次通知”'),
    })
    next = 'stopped'
    const stopped = await web.post('/ui/roles/aa/wake-test')
    checks({
      停止503: stopped.status === 503,
      不说已送达: !stopped.html.includes('已送达'),
      说可能收到也可能没收到: stopped.html.includes('对方可能已经收到，也可能没收到'),
    })
    expect(rx.count('aa')).toBe(0)
  })

  test('对方回 500：照样回到角色页（200），写明结果码和排查提示，不显示对方回的内容', async () => {
    const { rx, web } = await hubWithReceiver()
    const reply = 'receiver-said-7f3a'
    rx.respond('aa', 500, reply)
    const failed = await web.post('/ui/roles/aa/wake-test')
    expect(failed.status).toBe(303)
    const shown = await web.get(failed.location ?? '')
    const box = /<div[^>]*data-wake-test="http_500"[\s\S]*?<\/div>/.exec(shown.html)?.[0] ?? ''
    checks({
      结果页200: shown.status === 200,
      写成短语: box.includes('试了一次通知（调用地址）：没成功，对方返回错误 500，用时 '),
      结果码只在属性里:
        box.includes('data-result="http_500"') && !visibleText(box).includes('http_500'),
      有排查提示: box.includes('地址回了 500：请在接收的一方查看它为什么没有接受这次请求'),
      中枢写成Raindown: !box.includes('中枢'),
      没有对方回的内容: ![failed.html, shown.html].some((html) => html.includes(reply)),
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
    for (const path of [
      '/ui/board',
      `/ui/tasks/${id}`,
      '/ui/inbox',
      '/ui/roles',
      '/ui/tasks/new',
    ]) {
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
      角色页只写设置了和域名: keyValue(wakeHtml, '地址') === '已设置（127.0.0.1）',
      角色页没有整条地址: !unescapeHtml(role.html).includes(addr),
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
    const started = await startTrial(web, 'aa')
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
      有先后: part.includes('先后：发出练习任务 → 开始发送通知 → 通知的结果返回 → 它来领取'),
      写明通知后来领了: visibleText(part).includes('来领了任务'),
      没有地址: !page.html.includes(rx.url('aa')),
    })

    const bb = await startTrial(web, 'bb')
    const bbPage = await web.get(bb.location ?? '')
    checks({ 自己来写不适用: bbPage.html.includes('data-trial-wake="not_applicable"') })
  })
})

describe('任务页、看板与需要我的：没人来领', () => {
  test('总入口建的任务照常通知，不写"不会通知"；本人放回、重试后也是；到时后写"等你安排（通知后没人来领）"，收件箱条目链接能点', async () => {
    const { h, web } = await hubWithReceiver()
    entryInFile(h.home, WS, 'bb')
    const roleCreate = async (n: number, goal: string) => {
      const r = await h.call('POST', '/v1/delivery-tasks', roleSecret(n), {
        workspace: WS,
        goal,
        assignee: 'aa',
        idempotency_key: goal,
      })
      if (r.status !== 201) throw new Error(`建任务 ${r.status}`)
      return r.body.data.task.id as string
    }
    const released = await roleCreate(3, 'bb 建给 aa（放回）')
    const retried = await roleCreate(3, 'bb 建给 aa（重试）')
    for (const id of [released, retried]) {
      const p = await web.get(`/ui/tasks/${id}`)
      checks({ [`${id} 不写不会通知`]: !p.html.includes('data-role-created') })
    }

    // 本人放回一张、本人重试另一张。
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
        [`${id} 仍不写不会通知`]: !p.html.includes('data-role-created'),
        [`${id} 还没到时`]: !p.html.includes('data-section="pickup-overdue"'),
      })
    }

    await h.clock.advance(60_000 + 30_000)
    const overdue = (await h.events()).filter((e) => e.type === 'task.pickup_overdue')
    expect(overdue.map((e) => e.task_id).sort()).toEqual([released, retried].sort())
    const p = await web.get(`/ui/tasks/${released}`)
    checks({
      状态写等你安排:
        p.html.includes('data-status="waiting">等你 · 没人来领') &&
        visibleText(p.html).includes('通知后没人来领，等你安排'),
      有没人来领一节: p.html.includes('data-section="pickup-overdue"'),
      链到角色页叫醒一节: p.html.includes('href="/ui/roles/aa#wake"'),
    })
    const board = await web.get('/ui/board')
    checks({ 看板卡片写着没人来领: cardHtml(board.html, released).includes('没人来领') })

    const inbox = await web.get('/ui/inbox')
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
    const gone = await web.get('/ui/inbox')
    checks({
      角色删了不给链接: !gone.html.includes('data-pick-link="role"'),
      写明角色已删除: gone.html.includes('data-pick-role-gone'),
    })
  })
})

describe('新建任务：指给谁', () => {
  test('按项目列出角色、收通知的标"已设为收通知"；指给后通知一次；不指定不通知；指给进不了项目的角色被拒并保留填写', async () => {
    const { rx, h, web } = await hubWithReceiver()
    const form = await web.get('/ui/tasks/new')
    const key = /name="_key" value="([^"]+)"/.exec(form.html)?.[1] ?? ''
    checks({
      有指给谁: form.html.includes('name="assignee"'),
      aa已设为收通知: /value="aa"[^>]*>[^<]*已设为收通知/.test(form.html),
      bb不标通知: /value="bb"[^>]*>[^<·]*<\/option>/.test(form.html),
      不指定是第一项: form.html.includes(
        '<option value="" selected="">不指定：符合条件的角色和你本人都能领，不通知任何角色</option>',
      ),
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
      写法不对说明: badId.html.includes('“指给谁”选的角色无效'),
      保留目标2: badId.html.includes('标识写法不对'),
    })
    // 接收端只收到指给 aa 的那一次。
    await userCreate(h, 'aa', '对照')
    await rx.nth('aa', 2)
    expect(rx.count('aa')).toBe(2)
  })
})

describe('网页说法与各状态（第 6 节文案定稿）', () => {
  test('角色页：自己来、运行命令成功与出错、取不到密钥、表单没填对；试单页没有叫醒', async () => {
    const { rx, h, web } = await hubWithReceiver()
    const self = await web.get('/ui/roles/bb')
    const selfWake = section(self.html, 'wake')
    checks({
      自己来时没有只改等待时长: !selfWake.includes('value="minutes"'),
      自己来的选项写全: selfWake.includes('自己来：不通知它，由它自己来查、来领'),
      第三步两张卡:
        /<h3[^>]*>凭据<\/h3>/.test(self.html) && /<h3[^>]*>复制工具的配置<\/h3>/.test(self.html),
    })
    // 试单开始时 bb 还是自己来，之后改成收通知：试单页写这次没有叫醒。
    const trial = await startTrial(web, 'bb')
    expect(trial.status).toBe(303)
    expect(
      (
        await web.post('/ui/roles/bb', {
          wake_mode: 'url',
          wake_url: rx.url('bb'),
          wake_auth_kind: 'none',
        })
      ).status,
    ).toBe(303)
    const trialPage = await web.get(trial.location ?? '')
    checks({
      试单页写没有叫醒: trialPage.html.includes(
        '这次没有通知它：开始试的时候，这个角色还是“自己来”。你现在已经改成收通知（调用地址），再试一次就会通知它。',
      ),
    })

    // 运行本机命令：正常结束与出错结束。
    const command = async (program: string) => {
      const saved = await web.post('/ui/roles/aa', {
        wake_mode: 'command',
        wake_command: program,
      })
      expect(saved.status).toBe(303)
      const tried = await web.post('/ui/roles/aa/wake-test')
      expect(tried.status).toBe(303)
      return (await web.get(tried.location ?? '')).html
    }
    const okHtml = await command('/usr/bin/true')
    const falseHtml = await command('/usr/bin/false')
    checks({
      命令正常结束: okHtml.includes('试了一次通知（运行本机命令）：成功，命令正常结束，用时 '),
      只说明命令正常结束: okHtml.includes('这只说明命令正常结束，不说明 bot 已经读到通知'),
      命令出错写短语: falseHtml.includes(
        '试了一次通知（运行本机命令）：没成功，命令出错结束（退出码 1），用时 ',
      ),
      最近记录写短语: /试一次 · 运行本机命令 · 没成功：命令出错结束（退出码 1） · 用时/.test(
        visibleText(section(falseHtml, 'wake')),
      ),
    })

    // 带密钥但密钥库里没有：没有发出，角色页提示怎么存。
    const secretSaved = await web.post('/ui/roles/aa', {
      wake_mode: 'url',
      wake_url: rx.url('aa'),
      wake_auth_kind: 'secret',
      wake_auth: 'secret://wake/aa',
    })
    expect(secretSaved.status).toBe(303)
    const savedPage = await web.get(secretSaved.location ?? '')
    const missing = await web.post('/ui/roles/aa/wake-test')
    const missingHtml = await web.get(missing.location ?? '')
    // 密钥位置画成行内代码，可见文字里不含它；这里连同代码一起看。
    const wakeText = section(missingHtml.html, 'wake').replace(/<\/?code[^>]*>/g, '')
    checks({
      保存后落在叫醒一节: !!secretSaved.location?.endsWith('#wake'),
      叫醒一节顶上写已保存: section(savedPage.html, 'wake').includes('data-wake-saved'),
      没有发出: missingHtml.html.includes('试了一次通知（调用地址）：没有发出。'),
      现在的设置写带密钥: wakeText.includes('带密钥（取 secret://wake/aa 里存的值）'),
      提示怎么存: wakeText.includes('密钥位置 secret://wake/aa 现在取不到值'),
      接收端没收到: rx.count('aa') === 0,
    })

    // 叫醒表单没填对：页顶写明去哪里看，并链到叫醒一节。
    const bad = await web.post('/ui/roles/aa', {
      wake_mode: 'url',
      wake_url: rx.url('aa'),
      pickup_minutes: 'x',
    })
    checks({
      '422': bad.status === 422,
      页顶说明: bad.html.includes('通知方式有一项没填对，还没有保存。'),
      链到叫醒一节: /<a href="#wake"[^>]*>[^<]*通知方式/.test(bad.html),
    })
    expect(rx.count('aa')).toBe(0)
    void h
  })

  test('没人来领、角色已删除：任务页、看板、需要我的；新建页带脚本', async () => {
    const { h, web } = await hubWithReceiver()
    const form = await web.get('/ui/tasks/new')
    checks({ 新建页带脚本: form.html.includes(`<script src="${assetHref('app.js')}" defer`) })
    const id = await userCreate(h, 'aa', '指给 aa 的任务')
    await finished(h, id)
    const before = await web.get('/ui/board')
    checks({ 看板写指给谁: cardHtml(before.html, id).includes('>角色 aa<') })
    await h.clock.advance(60_000 + 30_000)
    const task = await web.get(`/ui/tasks/${id}`)
    const inbox = await web.get('/ui/inbox')
    const card = cardOf(inbox.html, `pick.`)
    checks({
      红框带定位: /<section[^>]*id="actions"[^>]*data-section="pickup-overdue"/.test(task.html),
      任务页写指给了谁: visibleText(task.html).includes('这张任务指给了 角色 aa'),
      条目不显示来源行: !visibleText(card).includes('来源：'),
      条目有去任务页处理: /data-pick-link="task"[^>]*>\s*去任务页处理/.test(card),
      条目不再列任务页一行: !card.includes('打开这张任务'),
      角色链接用名字: /data-pick-link="role"[^>]*>角色 aa的角色页<\/a>/.test(card),
      写进入待领: visibleText(card).includes('进入待领时起等了 1 分钟，一直没人来领。'),
    })
    expect((await web.post('/ui/roles/aa/remove')).status).toBe(303)
    const goneTask = await web.get(`/ui/tasks/${id}`)
    const goneCard = cardOf((await web.get('/ui/inbox')).html, 'pick.')
    checks({
      任务页写角色已删除: visibleText(goneTask.html).includes(
        '这个角色已经删除，不会再来领了，别的角色也领不到。',
      ),
      条目写角色已删除: visibleText(goneCard).includes('角色 aa 已经删除，不会再来领了。'),
      条目不再说如果还在: !goneCard.includes('如果还在'),
      条目不再给角色链接: !goneCard.includes('data-pick-link="role"'),
    })
  })
})

/** 页面里包含某个标记的那张卡片（需要我的条目，到下一个 `</article>` 为止）。 */
function cardOf(html: string, marker: string): string {
  const at = html.indexOf(marker)
  if (at < 0) return ''
  const start = html.lastIndexOf('<article', at)
  return html.slice(start, html.indexOf('</article>', at))
}

test('重复的单值字段不作决定，试一次不收表单项', async () => {
  const { web, h, rx } = await hubWithReceiver()
  const before = configCommits(h)
  const events = (await h.events()).length
  const edit = await web.post('/ui/roles/aa', {
    wake_mode: 'minutes',
    pickup_minutes: ['2', '3'],
  })
  const trial = await web.post('/ui/roles/aa/wake-test', { extra: '多余' }, { handmade: true })
  const task = await web.post('/ui/tasks', {
    workspace: WS,
    goal: '核对',
    deliverable: 'general',
    assignee: ['bb', 'aa'],
  })
  expect([edit.status, trial.status, task.status]).toEqual([400, 400, 400])
  expect(configCommits(h)).toBe(before)
  expect((await h.events()).length).toBe(events)
  expect(rx.count('aa')).toBe(0)
})

test('移出项目后不无条件承诺能领，配置读不出不等于删除', async () => {
  const { web, h } = await hubWithReceiver()
  const id = await userCreate(h, 'aa')
  await finished(h, id)
  await h.clock.advance(90000)
  const page = async () => visibleText((await web.get(`/ui/tasks/${id}`)).html)
  expect(
    (await web.post('/ui/roles/aa', { ...base('aa'), workspaces: 'ws/demo-other' })).status,
  ).toBe(303)
  expect((await page()).includes('还能进这个项目，之后来领照样能领')).toBe(true)
  writeFileSync(principalPath(h.home, 'aa'), 'invalid: true\n')
  const text = await page()
  expect(text.includes('这个角色已经删除')).toBe(false)
  expect(text.includes('还能进这个项目，之后来领照样能领')).toBe(true)
})
