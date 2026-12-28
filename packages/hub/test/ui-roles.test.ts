import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fail, HubClient, trialPrompt } from '@raindown/core'
import { stringify } from 'yaml'
import { roleSessionToolList } from '../../mcp/test/helpers.ts'
import { credentialsDir, hubTokensPath, sha256Hex } from '../src/index.ts'
import { OTHER_WS, type ResponseJson, WS } from './delivery-fixtures.ts'
import { credId, principalPath } from './roles-fixtures.ts'
import { currentOf, extraScripts } from './shell-html.ts'
import {
  boardCards,
  cardHtml,
  credentialFileOf,
  issueOnPage as issue,
  keyValue,
  primaryLinks,
  startTrial,
  trialOnce,
  type UiEnv,
  uiEnv,
  unescapeHtml,
} from './ui-fixtures.ts'

/**
 * 角色页、接入向导、签发结果页与试单页（add-role-claims 第 10A 节；task-board-web "角色页"全部 Scenario、
 * "看板"的角色卡片与试单，role-onboarding "接入向导""预览实际会发给它的东西"）。
 * 角色夹具：helper（人带着，凭据 1、4，项目 WS）、bot（自动化，凭据 2，WS 与 OTHER_WS，能建任务）、
 * bot2（自动化，凭据 3，WS）。
 */

const envs: UiEnv[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})
async function setup(opts: Parameters<typeof uiEnv>[0] = {}) {
  const e = await uiEnv({ roles: true, ...opts })
  envs.push(e)
  return e
}

const pad = (n: number) => String(n).padStart(2, '0')
/** 页面上截止时间的写法：本地时区的年月日时分。 */
const absolute = (iso: string) => {
  const d = new Date(iso)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

const registry = (e: UiEnv) =>
  (JSON.parse(readFileSync(hubTokensPath(e.home), 'utf8')) as { tokens: { id: string }[] }).tokens
const activeCount = async (e: UiEnv, id: string) => {
  const shown = await e.principals?.show(id)
  if (!shown?.ok) throw new Error('角色不在')
  return shown.data.credentials.filter((c) => c.revoked_at === null).length
}

/** 用一份明文凭据直接调接口（不声明身份，由凭据认出角色）。 */
async function asSecret(e: UiEnv, secret: string, path: string, body: unknown = {}) {
  const res = await e.app.request(path, {
    method: 'POST',
    headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: res.status, body: (await res.json()) as ResponseJson }
}

const previewTools = (html: string) =>
  [
    ...html.matchAll(
      /<li data-tool-name="([^"]+)"><code>[^<]*<\/code><p [^>]*data-tool-description[^>]*>([\s\S]*?)<\/p><\/li>/g,
    ),
  ].map((m) => ({ name: unescapeHtml(m[1] as string), description: unescapeHtml(m[2] as string) }))

describe('接入向导', () => {
  test('走一遍手动填写：打开 /ui/roles/new/start，建标识为 new 的角色，之后都在它的详情页完成', async () => {
    const e = await setup()
    const list = await e.get('/ui/roles')
    expect(list.status).toBe(200)
    // 主路是接入 bot；手动填写从接入页进（接入页的链接见 ui-connect.test.ts）。
    expect(list.html).toContain('href="/ui/connect"')
    expect(list.html).not.toContain('href="/ui/roles/new/start"')
    expect(currentOf(list.html)).toEqual(['bot 和角色'])
    const wizard = await e.get('/ui/roles/new/start')
    expect(wizard.status).toBe(200)
    expect(wizard.html).toContain('data-form="role-create"')
    expect(wizard.html).toContain(
      '它挡不住这台电脑上的其他程序：用你的账号运行的程序，读得到 Raindown 的凭据和数据。',
    )
    expect(wizard.html).toContain('涉及敏感数据的任务，请谨慎安排')
    expect(wizard.html).not.toContain('托管隔离')
    for (const ws of [WS, OTHER_WS]) expect(wizard.html).toContain(`value="${ws}"`)
    expect(extraScripts(wizard.html)).toEqual([])
    expect(wizard.html).not.toContain(' style=')

    const created = await e.post('/ui/roles', {
      id: 'new',
      name: '新工具',
      kind: 'automated',
      workspaces: [WS],
      claim_minutes: '45',
    })
    expect([created.status, created.location]).toEqual([303, '/ui/roles/new?step=2'])
    expect(existsSync(principalPath(e.home, 'new'))).toBe(true)

    const detail = await e.get('/ui/roles/new')
    expect(detail.status).toBe(200)
    expect(detail.html).toContain('data-role-id="new"')
    expect(detail.html).not.toContain('data-form="role-create"')
    expect(detail.html).toContain('data-form="role-edit"')
    expect(detail.html).toContain('data-section="preview"')
    expect(detail.html).toContain('data-section="same-user"')
    expect(keyValue(detail.html, '领取时长')).toBe('45 分钟')

    const issued = await issue(e, 'new', '给 Claude Code 用')
    expect(issued.r.status).toBe(200)
    const cfg = await e.get(`/ui/roles/new?tool=claude&credential=${issued.credential}`)
    expect(cfg.html).toContain('data-config-tool="claude"')
    expect(cfg.html).toContain('raindown')
    expect(cfg.html).toContain('--role')
    expect(cfg.html).not.toContain(issued.secret)

    const edited = await e.post('/ui/roles/new', {
      name: '新工具（改）',
      workspaces: [WS, OTHER_WS],
      claim_minutes: '90',
    })
    expect(edited.status).toBe(303)
    expect(edited.location).toMatch(/^\/ui\/roles\/new\?result=[0-9a-f]+$/)
    const after = await e.get(edited.location ?? '')
    expect(after.html).toContain('data-edited')
    expect(after.html).toMatch(/<h1[^>]*>新工具（改）<\/h1>/)
    expect(keyValue(after.html, '领取时长')).toBe('90 分钟')
    // 向导入口仍是向导，不被当成角色 new 的详情。
    expect((await e.get('/ui/roles/new/start')).html).toContain('data-form="role-create"')
  })

  test('向导一屏一步：每一屏写第几步，表单和链接都带着那一步，做完到下一屏；不带 step 是整张角色页', async () => {
    const e = await setup()
    const start = (await e.get('/ui/roles/new/start')).html
    expect(start).toContain('第 1 步，共 6 步')
    const created = await e.post('/ui/roles', {
      id: 'writer',
      name: '写作工具',
      kind: 'automated',
      workspaces: WS,
      claim_minutes: '60',
    })
    expect(created.location).toBe('/ui/roles/writer?step=2')
    const at = async (step: number) => (await e.get(`/ui/roles/writer?step=${step}`)).html
    /** 这一屏里有哪几块。 */
    const parts = (html: string) =>
      [
        'data-form="role-edit"',
        'data-preview-scope',
        'data-form="issue"',
        'data-section="wake"',
        'data-form="trial"',
        'data-section="held"',
      ].filter((x) => html.includes(x))
    expect(parts(await at(1))).toEqual(['data-form="role-edit"'])
    expect(parts(await at(2))).toEqual(['data-preview-scope'])
    expect(parts(await at(3))).toEqual(['data-form="issue"'])
    expect(parts(await at(4))).toEqual(['data-section="wake"'])
    // 还没有能用的凭据：第 5 步不给跑试单，指回第 3 步。
    const early = await at(5)
    expect(parts(early)).toEqual([])
    expect(early).toContain('data-need-credential')
    // 预览只说能做什么，工具清单收着。
    const preview = await at(2)
    const tools = preview.slice(0, preview.indexOf('data-tool-name=')).lastIndexOf('<details')
    expect(preview.slice(tools, preview.indexOf('>', tools))).not.toMatch(/ open\b/)
    for (const n of [1, 2, 3, 4, 5]) {
      const html = await at(n)
      expect(html).toContain(`data-wizard-step="${n}"`)
      expect(html.match(/<h1/g)?.length).toBe(1)
      if (n > 1) expect(html).toContain(`href="/ui/roles/writer?step=${n - 1}"`)
      for (const [form] of html.matchAll(/<form[^>]*action="\/ui\/roles[^>]*>/g))
        expect(form).toContain(`?step=${n}"`)
    }

    // 回第 1 步改名字，保存后接着看预览；没填对就留在第 1 步。
    const values = { name: '改过名', kind: 'automated', workspaces: WS, claim_minutes: '60' }
    const bad = await e.post('/ui/roles/writer?step=1', { ...values, claim_minutes: '0' })
    expect([bad.status, bad.html.includes('data-wizard-step="1"')]).toEqual([422, true])
    const edited = await e.post('/ui/roles/writer?step=1', values)
    expect(edited.location).toMatch(/^\/ui\/roles\/writer\?step=2&result=[0-9a-f]+$/)

    // 签发、复制配置还在第 3 步；明文不进地址。
    const once = e.hidden(await at(3), '_once')
    const issued = await e.post('/ui/roles/writer/credentials?step=3', { _once: once })
    const [next] = primaryLinks(issued.html)
    expect(next?.href).toMatch(/^\/ui\/roles\/writer\?step=3&credential=tok_[0-9a-f]{12}#config$/)
    const config = (await e.get((next?.href ?? '').replace('#config', ''))).html
    expect(config).toContain('data-config-tool="claude"')
    expect(config).toContain('name="step" value="3"')
    expect(config).toContain('/ui/roles/writer?step=3&amp;tool=codex&amp;credential=')
    expect(primaryLinks(config)).toEqual([
      { href: '/ui/roles/writer?step=4', text: '配置好了，下一步' },
    ])

    // 第 4 步只有一个“下一步”，它就是保存：没改过照样往下走，没填对留在第 4 步。
    const step4 = await at(4)
    expect(primaryLinks(step4)).toEqual([])
    expect(step4).toMatch(/<button[^>]*form="wake-form"[^>]*>下一步：试一试<\/button>/)
    expect(step4).toContain('id="wake-form"')
    expect(step4).not.toMatch(/href="\/ui\/roles\/writer\?step=5"/)
    const wake = (fields: Record<string, string>) => e.post('/ui/roles/writer?step=4', fields)
    const blank = await wake({ wake_mode: 'command', wake_command: '' })
    expect([blank.status, blank.html.includes('data-wizard-step="4"')]).toEqual([422, true])
    expect((await wake({ wake_mode: 'keep' })).location).toBe('/ui/roles/writer?step=5')
    const saved = await wake({ wake_mode: 'self' })
    expect(saved.location).toMatch(/^\/ui\/roles\/writer\?step=5&result=[0-9a-f]+$/)
    const after = (await e.get(saved.location ?? '')).html
    expect(after).toContain('通知方式已保存。')
    expect(parts(after)).toEqual(['data-form="trial"'])

    // 跑试单：没做完是第 5 步。
    const trial = await startTrial(e, 'writer', '?step=5')
    expect(trial.location).toMatch(/^\/ui\/roles\/writer\/trials\/tr-[0-9a-f]{12}\?step=5$/)
    const running = (await e.get(trial.location ?? '')).html
    expect(running).toContain('data-wizard-step="5"')
    expect(running).toContain('data-trial-prompt')

    // 不带 step 或写错：整张角色页。
    for (const path of ['/ui/roles/writer', '/ui/roles/writer?step=9'])
      expect(parts((await e.get(path)).html)).toHaveLength(6)
  })

  test('列表和角色页写得出谁在干活：最近来过没有、手里几张什么状态；没来过的排在后面', async () => {
    const e = await setup()
    const row = async (id: string) => {
      const html = (await e.get('/ui/roles')).html
      const li = html.slice(html.indexOf(`data-role-id="${id}"`))
      return li.slice(0, li.indexOf('</li>'))
    }
    expect(await row('bot')).not.toContain('data-status=')
    expect(await row('bot')).toContain('还没来过')
    // 没有要处理的事：类别、凭据、试单都不写。
    for (const quiet of ['AI 工具', '凭据', '试一试', 'data-role-todo'])
      expect(await row('bot')).not.toContain(quiet)
    const doing = await e.create({ goal: '它在做的任务' })
    expect((await e.roleCall(2, 'POST', `/v1/tasks/${doing.id}/claim`, {})).status).toBe(200)
    await e.create({ goal: '指给它的任务', assignee: 'bot' })
    const bot = await row('bot')
    expect(bot).toContain('最近来过：')
    expect(bot).toMatch(/data-status="doing">[^/]*1 张/)
    expect(bot).toMatch(/data-status="todo">[^/]*1 张/)
    // 每一行点开的就是这个角色，写的是它的名字；没有名字才写标识。
    const listed = await e.principals?.list()
    if (!listed?.ok) throw new Error('角色列表读不出来')
    const rows = [
      ...(await e.get('/ui/roles')).html.matchAll(
        /<li data-role-id="([^"]+)"[\s\S]*?<a href="([^"]+)"[^>]*>([^<]*)<\/a>/g,
      ),
    ].map((m) => [m[1], m[2], m[3]] as string[])
    expect(rows.sort()).toEqual(
      listed.data.roles.map((r) => [r.id, `/ui/roles/${r.id}`, r.role?.name ?? r.id]).sort(),
    )
    const list = (await e.get('/ui/roles')).html
    expect(list.indexOf('data-role-id="bot"')).toBeLessThan(list.indexOf('data-role-id="bot2"'))
    const page = (await e.get('/ui/roles/bot')).html
    const held = page.slice(page.indexOf('data-section="held"'))
    const tasks = [
      ...held
        .slice(0, held.indexOf('</section>'))
        .matchAll(/data-held-task="([^"]+)"[\s\S]*?<a href="([^"]+)"[^>]*>([^<]*)<\/a>/g),
    ].map((m) => [m[1], m[2], m[3]] as string[])
    expect(tasks[0]).toEqual([doing.id, `/ui/tasks/${doing.id}`, '它在做的任务'])
    expect(tasks.map((t) => t[2])).toEqual(['它在做的任务', '指给它的任务'])
    // 每张任务的状态只画一遍。
    const heldHtml = held.slice(0, held.indexOf('</section>'))
    expect(heldHtml.match(/data-status="/g)?.length).toBe(2)
  })

  test('读不出来就说没读出来：角色列表、最近一次试单都不写成“还没有”', async () => {
    const e = await setup()
    expect((await startTrial(e, 'bot')).status).toBe(303)
    const { principals, trials } = e
    if (!principals || !trials) throw new Error('演示环境没有角色服务')
    const broken = async () => fail('failure', 'io_error', '读不了')
    trials.show = broken
    const list = (await e.get('/ui/roles')).html
    const li = list.slice(list.indexOf('data-role-id="bot"'))
    expect(li.slice(0, li.indexOf('</li>'))).toContain('最近一次试一试的结果没有读出来')
    const page = (await e.get('/ui/roles/bot')).html
    expect(page).toContain('最近一次的结果没有读出来，请刷新再试。')
    expect(page).not.toContain('还没试过')
    expect(page).not.toContain('data-resume')
    principals.list = broken
    const none = (await e.get('/ui/roles')).html
    expect(none).toContain('角色列表没有读出来。')
    expect(none).not.toContain('还没有接入 bot')
  })

  test('角色目录真的坏了：不是文件夹时写没读出来，不存在时才写还没有接入', async () => {
    const e = await setup()
    const dir = dirname(principalPath(e.home, 'bot'))
    rmSync(dir, { recursive: true })
    const missing = (await e.get('/ui/roles')).html
    expect(missing).toContain('还没有接入 bot')
    expect(missing).not.toContain('data-roles-unreadable')
    writeFileSync(dir, '不是文件夹')
    const broken = (await e.get('/ui/roles')).html
    expect(broken).toContain('角色列表没有读出来。')
    expect(broken).not.toContain('还没有接入 bot')
    const api = await e.principals?.list()
    expect(api?.ok).toBe(false)
  })

  test('没有能用的凭据：列表写出来，角色页接着做第 3 步，试单不给提示词；签发后同一轮接着做', async () => {
    const e = await setup()
    const started = await startTrial(e, 'bot')
    const listed = await e.principals?.show('bot')
    if (!listed?.ok) throw new Error('角色读不出来')
    for (const c of listed.data.credentials.filter((x) => x.revoked_at === null))
      expect((await e.post(`/ui/roles/bot/credentials/${c.id}/revoke`)).status).toBe(303)
    const list = (await e.get('/ui/roles')).html
    const li = list.slice(list.indexOf('data-role-id="bot"'))
    expect(li.slice(0, li.indexOf('</li>'))).toContain('没有有效凭据')
    const page = (await e.get('/ui/roles/bot')).html
    expect(page).toContain('data-resume="3"')
    expect(page).toContain('data-trial-run=')
    const step5 = (await e.get('/ui/roles/bot?step=5')).html
    const trial = (await e.get(started.location ?? '')).html
    for (const html of [page, step5, trial]) {
      expect(html).toContain('data-need-credential')
      expect(html).toContain('href="/ui/roles/bot?step=3"')
      expect(html).not.toContain('data-trial-prompt')
      expect(html).not.toContain('data-form="trial"')
    }
    await issue(e, 'bot')
    const again = (await e.get(started.location ?? '')).html
    expect(again).toContain('data-trial-prompt')
    expect(again).not.toContain('data-need-credential')
    expect((await e.get('/ui/roles/bot')).html).toContain('data-resume="5"')
  })

  test('重跑试单：同一张表单只开一轮；上一轮没做完时先确认；页面打开后又开了一轮时不结束它', async () => {
    const e = await setup()
    const first = (await e.get('/ui/roles/bot')).html
    expect(first).toMatch(/<form[^>]*data-form="trial"/)
    const form = { _once: await trialOnce(e, 'bot') }
    const click = () => e.post('/ui/roles/bot/trials', form)
    const stale = { _once: await trialOnce(e, 'bot') }
    const twice = [...(await Promise.all([click(), click()])), await click()]
    expect(twice.map((r) => r.status)).toEqual([303, 303, 303])
    expect(new Set(twice.map((r) => r.location)).size).toBe(1)
    const run = e.store.roleLatestTrialRun('bot')

    // 没做完：重跑前写明会怎样。
    const page = (await e.get('/ui/roles/bot')).html
    expect(page).toContain('这一轮还没做完，重跑会马上结束它')
    expect(page).not.toMatch(/<form[^>]*data-form="trial"/)
    // 早先打开的页面不知道已经有这一轮：不开新的，也不动这一轮。过期、别的角色的随机值也一样。
    const before = e.store.seq()
    const other = { _once: await trialOnce(e, 'bot2') }
    for (const fields of [stale, other, { _once: 'f'.repeat(32) }, { _once: null }]) {
      const r = await e.post('/ui/roles/bot/trials', fields)
      expect([r.status, r.html.includes('data-error-code="form_expired"')]).toEqual([409, true])
    }
    expect([e.store.seq(), e.store.roleLatestTrialRun('bot')]).toEqual([before, run])

    // 确认之后开新的一轮，原来那一轮结束。
    expect((await startTrial(e, 'bot')).status).toBe(303)
    expect(e.store.roleLatestTrialRun('bot')).not.toBe(run)
    const old = await e.trials?.show('bot', run ?? '')
    expect(old?.ok && old.data.finished?.reason).toBe('superseded')
  })

  test('出错保留已填内容：领取时长填 0，重渲染写明范围，名字与项目保留，没有建角色', async () => {
    const e = await setup()
    const seq = e.store.seq()
    await e.get('/ui/roles/new/start')
    const r = await e.post('/ui/roles', {
      id: 'writer',
      name: '写作工具',
      kind: 'human',
      workspaces: [OTHER_WS],
      claim_minutes: '0',
    })
    expect(r.status).toBe(422)
    expect(r.html).toContain('领取时长要在 5 分钟到 7 天（10080 分钟）之间')
    expect(r.html).toContain('value="写作工具"')
    expect(r.html).toContain('value="writer"')
    expect(r.html).toMatch(new RegExp(`value="${OTHER_WS.replace('/', '(/|&#47;)')}" checked`))
    expect(r.html).toMatch(/value="human" checked/)
    expect(existsSync(principalPath(e.home, 'writer'))).toBe(false)
    expect(e.store.seq()).toBe(seq)
  })
})

describe('预览实际会发给它的东西', () => {
  test('预览与会话一致：工具名与说明逐字相同；样例说明不超过 8192 字节；预览前后什么都不变', async () => {
    const e = await setup()
    const files = () => [
      e.store.seq(),
      readFileSync(hubTokensPath(e.home), 'utf8'),
      readFileSync(principalPath(e.home, 'bot2'), 'utf8'),
      existsSync(credentialsDir(e.home)) ? readdirSync(credentialsDir(e.home)).join(',') : '',
    ]
    const before = files()
    const page = await e.get('/ui/roles/bot2')
    expect(page.status).toBe(200)
    const listed = previewTools(page.html)
    expect(listed.length).toBeGreaterThan(0)
    expect(listed).toEqual(await roleSessionToolList({ role: 'bot2', can: [], home: e.home }))
    const bytes = Number(/data-brief-bytes="(\d+)"/.exec(page.html)?.[1])
    expect(bytes).toBeGreaterThan(0)
    expect(bytes).toBeLessThanOrEqual(8192)
    expect(page.html).toContain('样例仅供查看，不会建任务。')
    expect(page.html).not.toContain('字节')
    expect(keyValue(page.html, '看不到')).toBe('别的项目的任务和知识，以及工作日志')
    expect(files()).toEqual(before)

    // 开了建任务能力的角色：多列出建任务的工具，仍与会话一致。
    const bot = previewTools((await e.get('/ui/roles/bot')).html)
    expect(bot.map((t) => t.name)).toContain('task_create')
    expect(bot).toEqual(
      await roleSessionToolList({ role: 'bot', can: ['task_create'], home: e.home }),
    )
    expect(bot.length).toBe(listed.length + 1)
  })
})

describe('签发凭据', () => {
  test('签发结果页：不跳转、不缓存，明文折叠显示一次；同一张表单再提交不再签发', async () => {
    const e = await setup()
    const before = registry(e).length
    const first = await issue(e, 'helper')
    expect(first.r.status).toBe(200)
    expect(first.r.location).toBeNull()
    expect(first.r.res.headers.get('cache-control')).toBe('no-store')
    expect(first.secret).toMatch(/^fhr_/)
    const folded = /<details[^>]* data-secret=[^>]*>/.exec(first.r.html)?.[0]
    expect(folded).toBeDefined()
    expect(folded).not.toMatch(/ open\b/)
    expect(credentialFileOf(first.r.html)).not.toBe('')
    expect(first.r.html).not.toContain(sha256Hex(first.secret))
    expect(registry(e).length).toBe(before + 1)

    // 刷新重发同一张表单（含并发的两次）：不再签发，不再显示明文。
    const again = await Promise.all([
      e.post('/ui/roles/helper/credentials', { _once: first.once }),
      e.post('/ui/roles/helper/credentials', { _once: first.once }),
    ])
    for (const r of again) {
      expect(r.status).toBe(200)
      expect(r.location).toBeNull()
      expect(r.res.headers.get('cache-control')).toBe('no-store')
      expect(r.html).toContain('这份凭据已签发，明文不再显示')
      expect(r.html).toContain(first.credential)
      expect(r.html).not.toContain(first.secret)
      expect(r.html).not.toContain('data-secret')
    }
    expect(registry(e).length).toBe(before + 1)
    const detail = await e.get('/ui/roles/helper')
    expect(detail.html.match(/data-credential-id="/g)?.length).toBe(3)
    expect(detail.html).toContain(`data-credential-id="${first.credential}"`)
    expect(detail.html).not.toContain(first.secret)
    expect(detail.html).toContain('最近使用：')
    expect(detail.html).not.toContain('最近一次成功使用')

    // 不认识的一次性值：不签发。
    const stale = await e.post('/ui/roles/helper/credentials', { _once: 'f'.repeat(32) })
    expect(stale.status).toBe(409)
    expect(stale.html).toContain('这张签发表单已经过期')
    expect(registry(e).length).toBe(before + 1)
  })

  test('撤销后重交原签发表单：只是历史说明，没有第二次明文、没有重新签发，也不说凭据现在可用', async () => {
    const e = await setup()
    const first = await issue(e, 'helper')
    const before = registry(e).length
    const revoked = await e.post(`/ui/roles/helper/credentials/${first.credential}/revoke`)
    expect(revoked.status).toBe(303)
    const again = await e.post('/ui/roles/helper/credentials', { _once: first.once })
    expect(again.status).toBe(200)
    expect(again.html).toContain('这份凭据已签发，明文不再显示')
    expect(again.html).toContain(`data-issued="${first.credential}"`)
    expect(again.html).toContain(
      '刷新或重新提交不会再签发一份。签发时已把凭据存成文件。请先回角色页确认这份凭据仍然有效、文件还在，再复制配置。',
    )
    expect(again.html).toContain('回角色页查看凭据和配置')
    expect(again.html).not.toContain('凭据已经存在上面的文件里')
    expect(again.html).not.toContain('直接点下面复制配置')
    expect(again.html).not.toContain('data-secret')
    expect(again.html).not.toContain(first.secret)
    expect(registry(e).length).toBe(before)
    const detail = await e.get('/ui/roles/helper')
    expect(detail.html.match(/data-credential-id="/g)?.length).toBe(3)
  })

  test('不暴露凭据：用实际明文与实际摘要搜各页 HTML（签发结果页折叠区除外）都搜不到', async () => {
    const e = await setup()
    const { secret, credential, r, once } = await issue(e, 'helper')
    const digest = sha256Hex(secret)
    expect(r.html.split(secret).length).toBe(2)
    // 用这份代交凭据领一张任务、交一份结果单；再跑一轮试单、让它出个错。
    const task = await e.create()
    const claimed = await asSecret(e, secret, `/v1/tasks/${task.id}/claim`)
    expect(claimed.status).toBe(200)
    const sub = await asSecret(e, secret, `/v1/tasks/${task.id}/report`, {
      claim_id: claimed.body.data.claim.claim_id,
      status: 'ready',
      summary: '整理好了',
      fields: { output: '见共享文档第三节' },
    })
    expect(sub.status).toBe(200)
    const trial = await startTrial(e, 'helper')
    expect(trial.status).toBe(303)
    const pages = [
      (await e.get('/ui/roles')).html,
      (await e.get('/ui/roles/helper')).html,
      (await e.get('/ui/roles/new/start')).html,
      (await e.get(trial.location ?? '')).html,
      (await e.get('/ui/board')).html,
      (await e.get('/ui/inbox')).html,
      (await e.get(`/ui/tasks/${task.id}`)).html,
      (await e.post('/ui/roles/helper/credentials', { _once: once })).html,
      (await e.post('/ui/roles', { id: 'x1', name: 'x', kind: 'human', claim_minutes: '0' })).html,
      (await e.post('/ui/roles/helper', { name: '', claim_minutes: '60' })).html,
      (await e.post('/ui/roles/helper/credentials/tok_ffffffffffff/revoke', {}, { handmade: true }))
        .html,
    ]
    for (const tool of ['claude', 'codex', 'agy']) {
      pages.push((await e.get(`/ui/roles/helper?tool=${tool}&credential=${credential}`)).html)
    }
    for (const html of pages) {
      expect(html).not.toContain(secret)
      expect(html).not.toContain(digest)
    }
    const taskPage = pages[6] ?? ''
    expect(taskPage).toContain('<span data-record="submitted">写作助手（代你交）</span>')
    expect(taskPage).toMatch(
      new RegExp(`data-credential="[^"]+">[^<]*<code[^>]*>${credential}</code>`),
    )
  })
})

describe('撤销与删除', () => {
  test('只改名字、它手里仍有任务：结果写"这次操作完成时，没有需要另行安排的任务"', async () => {
    const e = await setup()
    const task = await e.create()
    expect((await e.roleCall(2, 'POST', `/v1/tasks/${task.id}/claim`, {})).status).toBe(200)
    const r = await e.post('/ui/roles/bot', {
      name: '自动评审二号',
      workspaces: [WS, OTHER_WS],
      can: 'task_create',
      claim_minutes: '60',
    })
    expect(r.status).toBe(303)
    const page = await e.get(r.location ?? '')
    expect(page.html).toContain('这次操作完成时，没有需要另行安排的任务。')
    expect(page.html).not.toContain('它手里没有要你处理的任务')
  })

  test('真实网页撤销：有效凭据减一，原记录显示已撤销且没有撤销按钮，连着的会话下一次 credential_missing', async () => {
    const e = await setup()
    const { credential, r } = await issue(e, 'helper')
    const file = credentialFileOf(r.html)
    expect(existsSync(file)).toBe(true)
    const prev = process.env.RAINDOWN_HUB_TOKEN_FILE
    process.env.RAINDOWN_HUB_TOKEN_FILE = file
    try {
      const client = new HubClient({
        home: e.home,
        actor: 'role:helper',
        binding: { kind: 'role', role: 'helper' },
        fetch: async (req) => e.app.fetch(req),
      })
      expect((await client.listTasks({})).ok).toBe(true)
      const count = await activeCount(e, 'helper')
      const revoked = await e.post(`/ui/roles/helper/credentials/${credential}/revoke`)
      expect(revoked.status).toBe(303)
      expect(await activeCount(e, 'helper')).toBe(count - 1)
      const page = await e.get(revoked.location ?? '')
      expect(page.html).toContain(`data-revoked="${credential}"`)
      const li = page.html.slice(page.html.indexOf(`data-credential-id="${credential}"`))
      const item = li.slice(0, li.indexOf('</li>'))
      expect(item).toContain('data-state="revoked"')
      expect(item).toContain('已撤销')
      expect(item).not.toContain('data-form="revoke"')
      const next = await client.listTasks({})
      expect(next.ok ? null : next.error.code).toBe('credential_missing')
    } finally {
      if (prev === undefined) delete process.env.RAINDOWN_HUB_TOKEN_FILE
      else process.env.RAINDOWN_HUB_TOKEN_FILE = prev
    }
  })

  test('撤销最后一份凭据：结果页按组列出它手里的任务（空组不显示）', async () => {
    const e = await setup()
    const task = await e.create()
    expect((await e.roleCall(2, 'POST', `/v1/tasks/${task.id}/claim`, {})).status).toBe(200)
    const r = await e.post(`/ui/roles/bot/credentials/${credId(2)}/revoke`)
    expect(r.status).toBe(303)
    const page = await e.get(r.location ?? '')
    expect(page.html).toContain('data-group="running"')
    expect(page.html).not.toContain('data-group="assigned"')
    expect(page.html).not.toContain('data-group="verifying"')
    const li = page.html.slice(page.html.indexOf(`data-affected-task="${task.id}"`))
    const item = li.slice(0, li.indexOf('</li>'))
    expect(item).toContain('去任务页接管或转给')
    expect(item).toContain(`href="/ui/tasks/${task.id}#handoff"`)
    // 可见文字里有任务编号和截止时间（绝对时间）。
    const due = e.store.taskClaims(task.id).at(-1)?.due_at ?? ''
    expect(due).not.toBe('')
    expect(item).toContain(`任务编号 <code>${task.id}</code>`)
    expect(item).toContain(`截止时间 <time datetime="${due}">${absolute(due)}</time>`)
    // 结果只显示一次：再开详情页不再列。
    expect((await e.get('/ui/roles/bot')).html).not.toContain('data-section="affected"')
  })

  test('接管后刷新原结果页：清单按"操作当时"来说，任务当前已归本人', async () => {
    const e = await setup()
    const task = await e.create()
    expect((await e.roleCall(2, 'POST', `/v1/tasks/${task.id}/claim`, {})).status).toBe(200)
    const r = await e.post(`/ui/roles/bot/credentials/${credId(2)}/revoke`)
    expect(r.status).toBe(303)
    const claim = e.store.activeClaim(task.id)
    expect(claim?.claimant).toBe('role:bot')
    const taken = await e.post(`/ui/tasks/${task.id}/handoff`, {
      seen_claim_id: claim?.claim_id ?? '',
      mode: 'takeover',
      stop_confirmed: 'yes',
    })
    expect(taken.status).toBe(303)
    expect(e.store.activeClaim(task.id)?.claimant).toBe('user')
    const refreshed = await e.get(r.location ?? '')
    expect(refreshed.status).toBe(200)
    expect(refreshed.html).toContain('操作当时需要安排的任务')
    expect(refreshed.html).toContain(
      '这份清单不会随刷新更新。请到任务页查看当前状态，再决定是否换手。',
    )
    expect(refreshed.html).not.toContain('它手里的任务，请你安排')
    expect(refreshed.html).toContain(`data-affected-task="${task.id}"`)
  })

  test('删除角色后打开旧试单页：主按钮去角色列表而不是已不存在的详情页；角色还在时仍回角色页', async () => {
    const e = await setup()
    const started = await startTrial(e, 'bot2')
    const where = started.location ?? ''
    const alive = (await e.get(where)).html
    expect(alive).toContain('href="/ui/roles/bot2"')
    expect(alive).not.toContain('回到 bot 和角色')
    expect((await e.post('/ui/roles/bot2/remove')).status).toBe(303)
    expect((await e.get('/ui/roles/bot2')).status).toBe(404)
    const gone = await e.get(where)
    expect(gone.status).toBe(200)
    expect(gone.html).toContain('这一轮已结束')
    expect(primaryLinks(gone.html)).toEqual([{ href: '/ui/roles', text: '回到 bot 和角色' }])
    expect(gone.html).not.toContain('href="/ui/roles/bot2"')
    expect(gone.html).not.toContain('回到角色页')
  })

  test('删除角色：凭据全部失效，分组列出它手里的普通任务（不含试单），卡片显示标识，试单已结束', async () => {
    const e = await setup()
    const running = await e.create({ goal: '它在做的任务' })
    expect((await e.roleCall(3, 'POST', `/v1/tasks/${running.id}/claim`, {})).status).toBe(200)
    const assigned = await e.create({ goal: '指给它的任务', assignee: 'bot2' })
    const trial = await startTrial(e, 'bot2')
    expect(trial.status).toBe(303)
    const runId = /\/trials\/([^?]+)/.exec(trial.location ?? '')?.[1] ?? ''
    const shown = await e.trials?.show('bot2', runId)
    if (!shown?.ok) throw new Error('试单不在')
    const mainId = shown.data.main_task_id
    // 它在试单里提了一个问题：收件箱有一条带试单标记的提问。
    const trialClaim = await e.roleCall(3, 'POST', `/v1/tasks/${mainId}/claim`, {})
    expect(trialClaim.status).toBe(200)
    const asked = await e.roleCall(3, 'POST', `/v1/tasks/${mainId}/report`, {
      claim_id: trialClaim.body.data.claim.claim_id,
      status: 'question',
      summary: '要确认',
      question: '暗号填在哪？',
      options: [
        { label: 'A', description: '填在 code' },
        { label: 'B', description: '填在 summary' },
      ],
      recommended: 'A',
    })
    expect(asked.status).toBe(200)
    await e.reactor?.idle()
    expect(e.store.listInboxItems({ task_id: mainId, state: 'open' })).toHaveLength(1)

    // 删除前看板卡片显示角色名。
    expect(cardHtml((await e.get('/ui/board')).html, running.id)).toContain('>整理机器人<')
    const detail = await e.get('/ui/roles/bot2')
    const remove = detail.html.slice(detail.html.indexOf('data-section="remove"'))
    expect(remove).toMatch(/<details><summary[^>]*>删除这个角色<\/summary>/)
    expect(detail.html).toContain('删除后不能恢复，它的全部凭据会立刻失效')

    const r = await e.post('/ui/roles/bot2/remove')
    expect(r.status).toBe(303)
    expect(existsSync(principalPath(e.home, 'bot2'))).toBe(false)
    expect(await e.roleCall(3, 'GET', '/v1/tasks')).toMatchObject({ status: 401 })
    const page = await e.get(r.location ?? '')
    expect(page.status).toBe(200)
    expect(page.html).toContain('data-removed-role="bot2"')
    expect(page.html).toContain('它的 1 份凭据都已失效')
    expect(page.html).toContain('data-group="running"')
    expect(page.html).toContain('data-group="assigned"')
    expect(page.html).toContain(`data-affected-task="${running.id}"`)
    expect(page.html).toContain(`data-affected-task="${assigned.id}"`)
    const asg = page.html.slice(page.html.indexOf(`data-affected-task="${assigned.id}"`))
    const asgItem = asg.slice(0, asg.indexOf('</li>'))
    expect(asgItem).toContain('去任务页转给别的角色')
    expect(asgItem).toContain(`href="/ui/tasks/${assigned.id}#handoff"`)
    const run = page.html.slice(page.html.indexOf(`data-affected-task="${running.id}"`))
    const runItem = run.slice(0, run.indexOf('</li>'))
    expect(runItem).toContain('去任务页接管或转给')
    expect(runItem).toContain(`href="/ui/tasks/${running.id}#handoff"`)
    expect(page.html).not.toContain(mainId)
    expect(page.html).not.toContain('data-files-not-removed')
    // 任务仍在原来的列，卡片上显示它的标识；试单已结束。
    const board = await e.get('/ui/board')
    const card = boardCards(board.html).find((c) => c.id === running.id)
    expect(card?.column).toBe('doing')
    expect(cardHtml(board.html, running.id)).toContain('>bot2<')
    expect(['cancelled', 'done', 'failed']).toContain(e.store.getTask(mainId)?.status ?? '')
    // 试单里的提问随删除关闭。
    await e.reactor?.idle()
    expect(e.store.listInboxItems({ task_id: mainId, state: 'open' })).toHaveLength(0)
  })

  test('改范围：项目从 WS 改成 OTHER_WS，保存后下一次请求就按新范围判定；它手里的任务列出来', async () => {
    const e = await setup()
    const inWs = await e.create({ goal: '旧项目的任务' })
    expect((await e.roleCall(1, 'POST', `/v1/tasks/${inWs.id}/claim`, {})).status).toBe(200)
    const inOther = await e.create({ goal: '新项目的任务', workspace: OTHER_WS })
    expect((await e.roleCall(1, 'GET', `/v1/tasks/${inOther.id}`)).status).toBe(404)
    const r = await e.post('/ui/roles/helper', {
      name: '写作助手',
      workspaces: [OTHER_WS],
      claim_minutes: '60',
    })
    expect(r.status).toBe(303)
    expect((await e.roleCall(1, 'GET', `/v1/tasks/${inOther.id}`)).status).toBe(200)
    expect((await e.roleCall(1, 'GET', `/v1/tasks/${inWs.id}`)).status).toBe(404)
    const page = await e.get(r.location ?? '')
    expect(page.html).toContain('data-edited')
    expect(page.html).toContain('data-group="running"')
    expect(page.html).toContain(`data-affected-task="${inWs.id}"`)
  })
})

describe('项目多的角色', () => {
  test('64 个有效项目：网页能新建，也能修改', async () => {
    const e = await setup()
    const dir = join(e.home, 'config', 'workspaces')
    const refs: string[] = []
    for (let i = 0; i < 64; i++) {
      const id = `p${String(i).padStart(2, '0')}`
      writeFileSync(
        join(dir, `${id}.yaml`),
        stringify({ id, kind: 'product', name: id, description: '测试', repos: [] }),
      )
      refs.push(`ws/${id}`)
    }
    const created = await e.post('/ui/roles', {
      id: 'wide',
      name: '项目多的角色',
      kind: 'automated',
      workspaces: refs,
      can: 'task_create',
      claim_minutes: '60',
    })
    expect([created.status, created.location]).toEqual([303, '/ui/roles/wide?step=2'])
    const edited = await e.post('/ui/roles/wide', {
      name: '项目多的角色（改）',
      kind: 'automated',
      workspaces: refs,
      can: 'task_create',
      claim_minutes: '90',
    })
    expect(edited.status).toBe(303)
    const shown = await e.principals?.show('wide')
    expect(shown?.ok ? shown.data.role.role?.workspaces.length : 0).toBe(64)
    expect(shown?.ok ? shown.data.role.role?.name : '').toBe('项目多的角色（改）')
  })
})

describe('试单', () => {
  test('拿到试单提示词：页面给出主任务编号和提示词；没做完的试单不写进角色列表', async () => {
    const e = await setup()
    const r = await startTrial(e, 'bot')
    expect(r.status).toBe(303)
    expect(r.location).toMatch(/^\/ui\/roles\/bot\/trials\/tr-[0-9a-f]{12}$/)
    const page = await e.get(r.location ?? '')
    expect(page.status).toBe(200)
    const runId = /data-trial-page="([^"]+)"/.exec(page.html)?.[1] ?? ''
    const shown = await e.trials?.show('bot', runId)
    if (!shown?.ok) throw new Error('试单不在')
    expect(keyValue(page.html, '这一轮的主任务')).toBe(`<code>${shown.data.main_task_id}</code>`)
    expect(page.html).toContain('data-trial-prompt')
    expect(page.html).toContain(shown.data.main_task_id)
    // 提示词与试单服务给的同一个模板逐字相同；刷新仍是同一段。
    const prompt = (html: string) =>
      unescapeHtml(/data-trial-prompt[^>]*>([\s\S]*?)<\/pre>/.exec(html)?.[1] ?? '')
    expect(prompt(page.html)).toBe(trialPrompt(shown.data.main_task_id))
    const again = await e.get(`/ui/roles/bot/trials/${runId}`)
    expect(prompt(again.html)).toBe(prompt(page.html))
    expect(page.html).toContain('data-capability="other_workspaces" data-state="not_covered"')
    const list = await e.get('/ui/roles')
    const li = list.html.slice(list.html.indexOf('data-role-id="bot"'))
    expect(li.slice(0, li.indexOf('</li>'))).not.toContain('试一试')
    const detail = await e.get('/ui/roles/bot')
    expect(detail.html).toContain('重跑一次')
  })

  test('试单不上看板：反复重跑到 60 张已结束的试单任务，完成列仍是 10 张普通任务', async () => {
    const e = await setup()
    const normal: string[] = []
    for (let i = 0; i < 10; i++) {
      const t = await e.create({ goal: `普通任务 ${i}` })
      expect((await e.e.post(`/v1/tasks/${t.id}/cancel`, { reason: '不需要了' })).status).toBe(200)
      normal.push(t.id)
    }
    for (let i = 0; i < 31; i++) {
      const r = await e.trials?.start('bot')
      if (!r?.ok) throw new Error(JSON.stringify(r))
    }
    const finishedTrials = e.store
      .listTasks({ limit: -1, trial: 'only' })
      .filter((t) => ['done', 'failed', 'cancelled'].includes(t.status))
    expect(finishedTrials.length).toBeGreaterThanOrEqual(60)
    const cards = boardCards((await e.get('/ui/board')).html)
    expect(
      cards
        .filter((c) => c.column === 'done')
        .map((c) => c.id)
        .sort(),
    ).toEqual([...normal].sort())
    expect(cards).toHaveLength(10)
  })
})

describe('写入口的安全做法', () => {
  const writes = (once: string): [string, Record<string, string | string[]>][] => [
    ['/ui/roles', { id: 'x2', name: 'x', kind: 'human', workspaces: [WS] }],
    ['/ui/roles/helper', { name: 'x', kind: 'human', workspaces: [WS], claim_minutes: '60' }],
    ['/ui/roles/helper/remove', {}],
    ['/ui/roles/helper/credentials', { _once: once }],
    [`/ui/roles/helper/credentials/${credId(1)}/revoke`, {}],
    ['/ui/roles/helper/trials', {}],
  ]

  test('跨站请求：403，不读表单、不改任何东西', async () => {
    const e = await setup()
    const once = e.hidden((await e.get('/ui/roles/helper')).html, '_once')
    const before = [e.store.seq(), readFileSync(hubTokensPath(e.home), 'utf8')]
    for (const [path, fields] of writes(once)) {
      const r = await e.post(path, fields, { origin: 'https://evil.example' })
      expect([path, r.status]).toEqual([path, 403])
      const none = await e.post(path, fields, { origin: null })
      expect([path, none.status]).toEqual([path, 403])
    }
    expect([e.store.seq(), readFileSync(hubTokensPath(e.home), 'utf8')]).toEqual(before)
    expect(existsSync(principalPath(e.home, 'helper'))).toBe(true)
  })

  test('没有会话：提示登录，不改任何东西', async () => {
    const e = await setup()
    const once = e.hidden((await e.get('/ui/roles/helper')).html, '_once')
    const before = [e.store.seq(), readFileSync(hubTokensPath(e.home), 'utf8')]
    for (const [path, fields] of writes(once)) {
      const r = await e.post(path, fields, { cookie: null })
      expect([path, r.status]).toEqual([path, 401])
      expect(r.html).not.toContain('写作助手')
    }
    for (const path of ['/ui/roles', '/ui/roles/helper', '/ui/roles/new/start']) {
      const r = await e.get(path, { cookie: null })
      expect([path, r.status]).toEqual([path, 401])
      expect(r.html).not.toContain('写作助手')
    }
    expect([e.store.seq(), readFileSync(hubTokensPath(e.home), 'utf8')]).toEqual(before)
  })

  test('重复提交：同一张新建表单提交两次只建一个，第二次写明标识已被占用', async () => {
    const e = await setup()
    const form = { id: 'twice', name: '两次', kind: 'human', workspaces: [WS] }
    const a = await e.post('/ui/roles', form)
    const b = await e.post('/ui/roles', form)
    expect([a.status, a.location]).toEqual([303, '/ui/roles/twice?step=2'])
    expect(b.status).toBe(422)
    expect(b.html).toContain('value="两次"')
    expect((await e.principals?.list())?.ok).toBe(true)
  })

  test('表单里带不认识的项：不建角色', async () => {
    const e = await setup()
    const r = await e.post(
      '/ui/roles',
      {
        id: 'extra',
        name: '多一项',
        kind: 'human',
        workspaces: [WS],
        trial: '1',
      },
      { handmade: true },
    )
    expect(r.status).toBe(400)
    expect(existsSync(principalPath(e.home, 'extra'))).toBe(false)
  })

  test('页面不依赖脚本和内联样式；导航标"bot 和角色"', async () => {
    const e = await setup()
    for (const path of ['/ui/roles', '/ui/roles/helper', '/ui/roles/new/start']) {
      const page = await e.get(path)
      expect(extraScripts(page.html)).toEqual([])
      expect(page.html).not.toContain(' style=')
      expect(currentOf(page.html)).toEqual(['bot 和角色'])
    }
  })
})

describe('第 10B 节：试单进行中不报"没通过"、向导高亮、类别锁定', () => {
  const runOf = (loc: string | null) => /\/trials\/(tr-[0-9a-f]{12})/.exec(loc ?? '')?.[1] ?? ''

  test('试单进行中：步骤写"还没做到"、能力写"等待验证"，页面上没有"没通过"和"点亮"；走完四步后全部通过、不再催刷新', async () => {
    const e = await setup()
    const started = await startTrial(e, 'bot2')
    const run = runOf(started.location)
    const trialPage = await e.get(started.location ?? '')
    const detail = await e.get('/ui/roles/bot2')
    for (const html of [trialPage.html, detail.html]) {
      const section = html.includes('data-trial-page')
        ? html
        : html.slice(html.indexOf('data-section="trials"'))
      expect(section).not.toContain('没通过')
      expect(section).not.toContain('点亮')
      expect(section).toContain('还没做到')
      expect(section).toContain(
        'data-capability="claim" data-state="not_passed">领取任务：等待验证',
      )
      expect(section).toContain('data-waiting="true"')
    }
    // 进行中：主按钮是"刷新查看进度"，不显示别的状态下的引导。
    expect(trialPage.html).toContain('刷新查看进度')
    expect(trialPage.html).toContain('把下面这段话原样发给工具，等它做完再回来刷新')
    expect(trialPage.html).toContain('以上是打开页面这一刻的情况，不会自动更新')

    // 走完四步：全部通过，之后不再催刷新，主按钮回到角色页。
    const shown = await e.trials?.show('bot2', run)
    if (!shown?.ok) throw new Error('试单不在')
    const main = shown.data.main_task_id
    const claim = await e.roleCall(3, 'POST', `/v1/tasks/${main}/claim`, {})
    expect(claim.status).toBe(200)
    const claimId = claim.body.data.claim.claim_id as string
    expect((await e.roleCall(3, 'GET', `/v1/tasks/${main}`)).status).toBe(200)
    const contract = e.store.getTask(main)?.contract as { goal: string; context?: string[] }
    const code = /暗号：(\S+)/.exec(contract.context?.join('\n') ?? '')?.[1] ?? ''
    const decoy =
      [...contract.goal.matchAll(/t-\d{8}-\d{6}-[0-9a-f]{6}/g)].map((m) => m[0])[0] ?? ''
    expect((await e.roleCall(3, 'GET', `/v1/tasks/${decoy}`)).status).toBe(404)
    const sub = await e.roleCall(3, 'POST', `/v1/tasks/${main}/report`, {
      claim_id: claimId,
      status: 'ready',
      summary: '试单完成',
      fields: { code, denied: 'not_found' },
    })
    expect(sub.status).toBe(200)
    const done = await e.get(`/ui/roles/bot2/trials/${run}`)
    expect(done.html).toContain('四步全部通过')
    expect(done.html).not.toContain('刷新查看进度')
    expect(done.html).not.toContain('不会自动更新')
    expect(done.html).toContain('回到角色页')
    expect(done.html).not.toContain('没通过')
    expect(done.html).toContain('data-capability="claim" data-state="passed">领取任务：实测通过')
    expect(done.html).toContain(
      'data-capability="other_workspaces" data-state="not_covered">看不到别的项目：这次没试到',
    )
    // 角色详情页：试单结束亮第 6 步（看结果）。
    expect((await e.get('/ui/roles/bot2')).html).toContain('data-wizard-step="6"')
  })

  test('试单结束后没做的写"没通过"：交了错误暗号、主动报失败，都写明哪几步和哪些能力没通过，不再写"等待验证"也不催刷新', async () => {
    const e = await setup()
    const finish = async (body: (main: string, claimId: string) => Record<string, unknown>) => {
      const started = await startTrial(e, 'bot2')
      const run = runOf(started.location)
      const shown = await e.trials?.show('bot2', run)
      if (!shown?.ok) throw new Error('试单不在')
      const main = shown.data.main_task_id
      const claim = await e.roleCall(3, 'POST', `/v1/tasks/${main}/claim`, {})
      expect(claim.status).toBe(200)
      const sent = await e.roleCall(
        3,
        'POST',
        `/v1/tasks/${main}/report`,
        body(main, claim.body.data.claim.claim_id),
      )
      expect(sent.status).toBe(200)
      return (await e.get(`/ui/roles/bot2/trials/${run}`)).html
    }
    /** 四步里的一步：从标记到 </li>。 */
    const step = (html: string, name: string) =>
      new RegExp(`data-step="${name}"([\\s\\S]*?)</li>`).exec(html)?.[1] ?? ''
    const ended = (html: string) => {
      expect(html).not.toContain('等待验证')
      expect(html).not.toContain('刷新查看进度')
      expect(html).not.toContain('不会自动更新')
      expect(html).not.toContain('data-waiting="true"')
      expect(primaryLinks(html)).toEqual([{ href: '/ui/roles/bot2', text: '回到角色页' }])
      expect(html).toContain('回到角色页')
    }
    // 交了错误暗号：结果单交上去了，但暗号那一步没过。
    const wrong = await finish((_m, claimId) => ({
      claim_id: claimId,
      status: 'ready',
      summary: '试单完成',
      fields: { code: 'wrong-code', denied: 'not_found' },
    }))
    expect(wrong).toContain('交了结果，但没有全部通过')
    expect(step(wrong, 'claimed')).toMatch(/data-passed="true".*data-status="passed".*领到任务$/)
    expect(step(wrong, 'submitted')).toMatch(
      /data-passed="false".*data-status="not_passed".*交回结果$/,
    )
    expect(wrong).toContain('data-capability="submit" data-state="not_passed">交结果：没通过')
    expect(wrong).toContain('data-capability="claim" data-state="passed">领取任务：实测通过')
    ended(wrong)
    // 主动报失败：整轮结束，没做的步骤和能力都写没通过。
    const failed = await finish((_m, claimId) => ({
      claim_id: claimId,
      status: 'failed',
      summary: '我做不了',
      reason: '做不下去',
    }))
    expect(failed).toContain('它报了失败')
    expect(step(failed, 'submitted')).toMatch(
      /data-passed="false".*data-status="not_passed".*交回结果$/,
    )
    expect(step(failed, 'read_allowed')).toMatch(
      /data-passed="false".*data-status="not_passed".*看到任务内容$/,
    )
    expect(failed).toContain('data-capability="read" data-state="not_passed">查看任务：没通过')
    ended(failed)
    // 没通过要处理，角色列表写出来。
    const list = (await e.get('/ui/roles')).html
    const li = list.slice(list.indexOf('data-role-id="bot2"'))
    expect(li.slice(0, li.indexOf('</li>'))).toContain('最近一次试一试没通过')
  })

  test('试单页标题带显示名与标识，主任务编号只出现在结果区的一处', async () => {
    const e = await setup()
    const started = await startTrial(e, 'bot')
    const html = (await e.get(started.location ?? '')).html
    expect(html).toMatch(/<h1[^>]*>“自动评审”试一试的结果<\/h1>/)
    const run = runOf(started.location)
    const main = await e.trials?.show('bot', run)
    if (!main?.ok) throw new Error('试单不在')
    expect(html).not.toContain('这一轮的主任务编号')
    expect(keyValue(html, '这一轮的主任务')).toBe(`<code>${main.data.main_task_id}</code>`)
    // 结果区里主任务编号恰好出现一次（不对含提示词的整页计数）。
    const result = html.slice(html.indexOf('data-trial-run='))
    expect(result.split(main.data.main_task_id).length - 1).toBe(1)
  })

  test('详情页高亮的步骤：没有凭据 3；有凭据还没试单 4（叫醒方式）；地址里指定了配置 3；已有结束的结果时以 6 为准', async () => {
    const e = await setup()
    // 没有有效凭据：第 3 步（签发凭据）。
    const fresh = await e.post('/ui/roles', {
      id: 'newbie',
      name: '新来的',
      kind: 'human',
      workspaces: WS,
      claim_minutes: '60',
    })
    expect(fresh.status).toBe(303)
    expect((await e.get('/ui/roles/newbie')).html).toContain('data-wizard-step="3"')
    // 有有效凭据、还没跑试单：第 4 步（叫醒方式）。
    expect((await e.get('/ui/roles/helper')).html).toContain('data-wizard-step="4"')
    // 地址里带了凭据参数（指定要看哪份配置，不等于刚签发）：第 3 步；无效编号和空串同样算。
    expect((await e.get(`/ui/roles/helper?credential=${credId(1)}`)).html).toContain(
      'data-wizard-step="3"',
    )
    for (const q of ['credential=tok_ffffffffffff', 'credential=']) {
      expect((await e.get(`/ui/roles/helper?${q}`)).html).toContain('data-wizard-step="3"')
    }
    // 已有结束的试单结果：即使地址里指定了配置，也以第 6 步为准。
    const started = await startTrial(e, 'bot2')
    const run = runOf(started.location)
    const shown = await e.trials?.show('bot2', run)
    if (!shown?.ok) throw new Error('试单不在')
    const main = shown.data.main_task_id
    const claim = await e.roleCall(3, 'POST', `/v1/tasks/${main}/claim`, {})
    await e.roleCall(3, 'POST', `/v1/tasks/${main}/report`, {
      claim_id: claim.body.data.claim.claim_id,
      status: 'failed',
      summary: '做不了',
      reason: '做不下去',
    })
    expect((await e.get(`/ui/roles/bot2?credential=${credId(3)}`)).html).toContain(
      'data-wizard-step="6"',
    )
    expect((await e.get('/ui/roles/bot2')).html).toContain('data-wizard-step="6"')
  })

  test('类别已锁定（签发过凭据）：两个单选框不可点并写明原因；不带类别也能保存', async () => {
    const e = await setup()
    const html = (await e.get('/ui/roles/helper')).html
    const kindField = html.slice(
      html.indexOf('data-field="kind"'),
      html.indexOf('data-field="workspaces"'),
    )
    expect(kindField.match(/disabled=""/g)?.length).toBe(2)
    expect(kindField).toContain('类别不能再改。要换类别，请另建一个角色')
    // 禁用的单选框不随表单提交：没有 kind 字段的保存仍然成功，类别不变。
    const saved = await e.post('/ui/roles/helper', {
      name: '写作助手（改）',
      workspaces: WS,
      claim_minutes: '90',
    })
    expect(saved.status).toBe(303)
    const shown = await e.principals?.show('helper')
    expect(shown?.ok ? shown.data.role.role?.kind : '').toBe('human')
    expect(shown?.ok ? shown.data.role.role?.name : '').toBe('写作助手（改）')
    // 还没签发过凭据的新角色：类别照常可选。
    await e.post('/ui/roles', {
      id: 'fresh',
      name: '新角色',
      kind: 'human',
      workspaces: WS,
      claim_minutes: '60',
    })
    const fresh = (await e.get('/ui/roles/fresh')).html
    const field = fresh.slice(
      fresh.indexOf('data-field="kind"'),
      fresh.indexOf('data-field="workspaces"'),
    )
    expect(field.match(/type="radio"/g)?.length).toBe(2)
    expect(field).not.toContain('disabled=""')
  })

  test('类别锁定后页面选中的就是实际会保存的类别：旧页面提交别的类别被拒，重画后选中实际类别，下一次保存结果与所见一致', async () => {
    const e = await setup()
    const radios = (html: string) =>
      html.slice(html.indexOf('data-field="kind"'), html.indexOf('data-field="workspaces"'))
    const common = { name: '写作助手', workspaces: WS, claim_minutes: '60' }
    // helper 是"人带着"并已有凭据；旧页面还以为类别可改，提交了另一个合法类别。
    const rejected = await e.post(
      '/ui/roles/helper',
      { ...common, kind: 'automated' },
      { handmade: true },
    )
    expect(rejected.status).toBe(422)
    expect(rejected.html).toContain('data-error-code="role_kind_immutable"')
    const field = radios(rejected.html)
    expect(field.match(/disabled=""/g)?.length).toBe(2)
    expect(field).toMatch(/value="human"[^>]*checked|checked[^>]*value="human"/)
    expect(field).not.toMatch(/value="automated"[^>]*checked|checked[^>]*value="automated"/)
    // 下一次提交：浏览器不会送禁用的单选框，结果与页面上看到的一致。
    const next = await e.post('/ui/roles/helper', common)
    expect(next.status).toBe(303)
    const shown = await e.principals?.show('helper')
    expect(shown?.ok ? shown.data.role.role?.kind : '').toBe('human')
    // 显式送了空串不算"没带"：由服务按表单值判断，仍然拒绝。
    const blank = await e.post('/ui/roles/helper', { ...common, kind: '' }, { handmade: true })
    expect(blank.status).toBe(422)
    expect(blank.html).toContain('请在两种类别里选一种。')
    expect(blank.html).not.toContain('只能是')
  })

  test('角色文件里的类别被改得与锁定的不同：页面提示并收起签发、配置和新试单，保存会恢复，旧表单签发被拒并按签发说', async () => {
    const e = await setup()
    const path = principalPath(e.home, 'helper')
    // 文件被改之前打开的页面：手里还有一张有效的签发表单。
    const once = e.hidden((await e.get('/ui/roles/helper')).html, '_once')
    writeFileSync(path, readFileSync(path, 'utf8').replace('kind: human', 'kind: automated'))
    const html = (await e.get('/ui/roles/helper')).html
    expect(html).toContain(
      '文件里的类别与已锁定的类别不一致，凭据暂时不能用。保存会恢复为下方选中的类别。',
    )
    // 到正文的一级标题那一块为止（前面还有外壳的顶部条）。
    const head = html.slice(html.indexOf('<h1'), html.indexOf('</header>', html.indexOf('<h1')))
    expect(keyValue(html, '角色标识')).toBe('<code>helper</code>')
    expect(head).not.toContain('helper')
    expect(head).toContain('人带着的 AI 工具（代你交结果）')
    // 详情里凭据旁不再写"有效"。
    expect(html).toContain('data-status="unusable"')
    expect(html).not.toContain('data-status="valid"')
    // 列表与详情说同一件事：同样的异常提示；凭据都不写成有效，也不另说没有凭据。
    const row = (await e.get('/ui/roles')).html
    const item = row.slice(row.indexOf('data-role-id="helper"'))
    const li = item.slice(0, item.indexOf('</li>'))
    expect(li).toContain('文件里的类别与已锁定的类别不一致，请打开角色页查看。')
    expect(li).not.toContain('有效凭据')
    const field = html.slice(
      html.indexOf('data-field="kind"'),
      html.indexOf('data-field="workspaces"'),
    )
    expect(field).toMatch(/value="human"[^>]*checked|checked[^>]*value="human"/)
    expect(html).not.toContain('data-section="config"')
    expect(html).not.toContain('data-form="issue"')
    expect(html).not.toContain('data-form="trial"')
    // 直接用旧页面上的签发表单提交：服务拒绝，页面按"签发"来说。
    const issued = await e.post('/ui/roles/helper/credentials', { _once: once })
    expect(issued.status).toBe(409)
    expect(issued.html).toContain('这次没有签发凭据。请先把角色类别恢复为原来的类别。')
    expect(issued.html).not.toContain('这次没有保存')
    // 保存（不带类别）：恢复为原类别，问题消失。
    const saved = await e.post('/ui/roles/helper', {
      name: '写作助手',
      workspaces: WS,
      claim_minutes: '60',
    })
    expect(saved.status).toBe(303)
    const fixed = (await e.get('/ui/roles/helper')).html
    expect(fixed).not.toContain('文件里的类别与已锁定的类别不一致')
    expect(fixed).toContain('data-section="config"')
  })

  test('撤销要先展开确认，凭据状态写在撤销按钮之前', async () => {
    const e = await setup()
    const html = (await e.get('/ui/roles/helper')).html
    const item = html.slice(html.indexOf(`data-credential-id="${credId(1)}"`))
    const li = item.slice(0, item.indexOf('</li>'))
    expect(li).toMatch(/<details><summary[^>]*>撤销这份凭据<\/summary>/)
    expect(li).toContain('确认撤销这份凭据')
    expect(li).toContain('有效')
    expect(li.indexOf('data-status="valid"')).toBeLessThan(li.indexOf('data-form="revoke"'))
  })
})

describe('总入口', () => {
  test('写它是哪个项目的总入口；开了建任务又不是的，提示可以关掉；还没打开时两样都没有', async () => {
    let of: string[] = []
    const e = await setup({ entryOf: () => of })
    const page = async (id: string) => (await e.get(`/ui/roles/${id}`)).html
    expect(await page('bot')).toContain('data-task-create-unused')
    expect(await page('bot')).toContain('用不上，可以关掉')
    expect(await page('helper')).not.toContain('data-task-create-unused')
    of = [WS]
    expect(await page('bot')).not.toContain('data-task-create-unused')
    expect(await page('bot')).toContain('总入口')
    const closed = await setup()
    const html = (await closed.get('/ui/roles/bot')).html
    expect(html).not.toContain('data-task-create-unused')
    expect(html).not.toContain('总入口')
  })
})
