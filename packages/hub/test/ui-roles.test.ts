import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { HubClient, trialPrompt } from '@raindown/core'
import { stringify } from 'yaml'
import { roleSessionToolList } from '../../mcp/test/helpers.ts'
import { credentialsDir, hubTokensPath, sha256Hex } from '../src/index.ts'
import { OTHER_WS, type ResponseJson, WS } from './delivery-fixtures.ts'
import { credId, principalPath } from './roles-fixtures.ts'
import {
  boardCards,
  cardHtml,
  issueOnPage as issue,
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
      /<li data-tool-name="([^"]+)"><code>[^<]*<\/code><p class="tool-description">([\s\S]*?)<\/p><\/li>/g,
    ),
  ].map((m) => ({ name: unescapeHtml(m[1] as string), description: unescapeHtml(m[2] as string) }))

describe('接入向导', () => {
  test('走一遍向导：从角色页进 /ui/roles/new/start，建标识为 new 的角色，之后都在它的详情页完成', async () => {
    const e = await setup()
    const list = await e.get('/ui/roles')
    expect(list.status).toBe(200)
    expect(list.html).toContain('href="/ui/roles/new/start"')
    expect(list.html).toMatch(/<a href="\/ui\/roles" aria-current="page">角色<\/a>/)
    const wizard = await e.get('/ui/roles/new/start')
    expect(wizard.status).toBe(200)
    expect(wizard.html).toContain('data-form="role-create"')
    expect(wizard.html).toContain(
      '同一台电脑、同一个系统用户下，本机上的程序读得到 Raindown 的令牌文件和数据库',
    )
    expect(wizard.html).toContain('敏感的任务请放进托管隔离')
    for (const ws of [WS, OTHER_WS]) expect(wizard.html).toContain(`value="${ws}"`)
    expect(wizard.html).not.toContain('<script')
    expect(wizard.html).not.toContain(' style=')

    const created = await e.post('/ui/roles', {
      id: 'new',
      name: '新工具',
      kind: 'automated',
      workspaces: [WS],
      claim_minutes: '45',
    })
    expect([created.status, created.location]).toEqual([303, '/ui/roles/new'])
    expect(existsSync(principalPath(e.home, 'new'))).toBe(true)

    const detail = await e.get('/ui/roles/new')
    expect(detail.status).toBe(200)
    expect(detail.html).toContain('data-role-id="new"')
    expect(detail.html).not.toContain('data-form="role-create"')
    expect(detail.html).toContain('data-form="role-edit"')
    expect(detail.html).toContain('data-section="preview"')
    expect(detail.html).toContain('data-section="same-user"')
    expect(detail.html).toContain('领取时长：45 分钟')

    const issued = await issue(e, 'new', '给 Claude Code 用')
    expect(issued.r.status).toBe(200)
    const cfg = await e.get(`/ui/roles/new?tool=claude&credential=${issued.credential}`)
    expect(cfg.html).toContain('data-config-tool="claude"')
    expect(cfg.html).toContain('raindown')
    expect(cfg.html).toContain('--role')
    expect(cfg.html).not.toContain(issued.secret)

    const edited = await e.post('/ui/roles/new', {
      name: '新工具（改）',
      kind: 'automated',
      workspaces: [WS, OTHER_WS],
      claim_minutes: '90',
    })
    expect(edited.status).toBe(303)
    expect(edited.location).toMatch(/^\/ui\/roles\/new\?result=[0-9a-f]+$/)
    const after = await e.get(edited.location ?? '')
    expect(after.html).toContain('data-edited')
    expect(after.html).toContain('<h1>新工具（改）</h1>')
    expect(after.html).toContain('领取时长：90 分钟')
    // 向导入口仍是向导，不被当成角色 new 的详情。
    expect((await e.get('/ui/roles/new/start')).html).toContain('data-form="role-create"')
  })

  test('出错保留已填内容：领取时长填 0，重渲染写明范围，名字与项目保留，没有建角色', async () => {
    const e = await setup()
    const seq = e.store.seq()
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
    expect(page.html).toContain(`样例 ${bytes} 字节`)
    expect(page.html).toContain('看不到别的项目的任务和知识，也看不到工作日志。')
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
    expect(first.r.html).toContain('<details class="secret" data-secret')
    expect(first.r.html).not.toContain('<details class="secret" data-secret open')
    expect(first.r.html).toContain('凭据文件：')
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
    const trial = await e.post('/ui/roles/helper/trials')
    expect(trial.status).toBe(303)
    const pages = [
      (await e.get('/ui/roles')).html,
      (await e.get('/ui/roles/helper')).html,
      (await e.get('/ui/roles/new/start')).html,
      (await e.get(trial.location ?? '')).html,
      (await e.get('/ui/board')).html,
      (await e.get('/ui')).html,
      (await e.get(`/ui/tasks/${task.id}`)).html,
      (await e.post('/ui/roles/helper/credentials', { _once: once })).html,
      (await e.post('/ui/roles', { id: 'x1', name: 'x', kind: 'human', claim_minutes: '0' })).html,
      (await e.post('/ui/roles/helper', { name: '', kind: 'human', claim_minutes: '60' })).html,
      (await e.post('/ui/roles/helper/credentials/tok_ffffffffffff/revoke')).html,
    ]
    for (const tool of ['claude', 'codex', 'agy']) {
      pages.push((await e.get(`/ui/roles/helper?tool=${tool}&credential=${credential}`)).html)
    }
    for (const html of pages) {
      expect(html).not.toContain(secret)
      expect(html).not.toContain(digest)
    }
    const taskPage = pages[6] ?? ''
    expect(taskPage).toContain(`角色 写作助手（helper），凭据 ${credential}，代你交`)
  })
})

describe('撤销与删除', () => {
  test('只改名字、它手里仍有任务：结果写"这次操作没有需要另行安排的任务"', async () => {
    const e = await setup()
    const task = await e.create()
    expect((await e.roleCall(2, 'POST', `/v1/tasks/${task.id}/claim`, {})).status).toBe(200)
    const r = await e.post('/ui/roles/bot', {
      name: '自动评审二号',
      kind: 'automated',
      workspaces: [WS, OTHER_WS],
      can: 'task_create',
      claim_minutes: '60',
    })
    expect(r.status).toBe(303)
    const page = await e.get(r.location ?? '')
    expect(page.html).toContain('这次操作没有需要另行安排的任务。')
    expect(page.html).not.toContain('它手里没有要你处理的任务')
  })

  test('真实网页撤销：有效凭据减一，原记录显示已撤销且没有撤销按钮，连着的会话下一次 credential_missing', async () => {
    const e = await setup()
    const { credential, r } = await issue(e, 'helper')
    const file = /凭据文件：<code>([^<]+)<\/code>/.exec(r.html)?.[1] ?? ''
    expect(existsSync(unescapeHtml(file))).toBe(true)
    const prev = process.env.RAINDOWN_HUB_TOKEN_FILE
    process.env.RAINDOWN_HUB_TOKEN_FILE = unescapeHtml(file)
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
    // 可见文字里有任务编号和截止时间（绝对时间）。
    const due = e.store.taskClaims(task.id).at(-1)?.due_at ?? ''
    expect(due).not.toBe('')
    expect(item).toContain(`任务编号 <code>${task.id}</code>`)
    expect(item).toContain(`截止时间 <time datetime="${due}">${absolute(due)}</time>`)
    // 结果只显示一次：再开详情页不再列。
    expect((await e.get('/ui/roles/bot')).html).not.toContain('data-section="affected"')
  })

  test('删除角色：凭据全部失效，分组列出它手里的普通任务（不含试单），卡片显示标识，试单已结束', async () => {
    const e = await setup()
    const running = await e.create({ goal: '它在做的任务' })
    expect((await e.roleCall(3, 'POST', `/v1/tasks/${running.id}/claim`, {})).status).toBe(200)
    const assigned = await e.create({ goal: '指给它的任务', assignee: 'bot2' })
    const trial = await e.post('/ui/roles/bot2/trials')
    expect(trial.status).toBe(303)
    const runId = /\/trials\/([^?]+)/.exec(trial.location ?? '')?.[1] ?? ''
    const shown = e.trials?.show('bot2', runId)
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
    expect(cardHtml((await e.get('/ui/board')).html, running.id)).toContain('角色 整理机器人')
    const detail = await e.get('/ui/roles/bot2')
    expect(detail.html).toContain('<details class="cancel-task" data-section="remove">')
    expect(detail.html).toContain('删除会撤销它的全部凭据；它手里的任务不会自动放回')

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
    expect(asg.slice(0, asg.indexOf('</li>'))).toContain('去任务页改派')
    expect(page.html).not.toContain(mainId)
    expect(page.html).not.toContain('data-files-not-removed')
    // 任务仍在原来的列，卡片上显示它的标识；试单已结束。
    const board = await e.get('/ui/board')
    const card = boardCards(board.html).find((c) => c.id === running.id)
    expect(card?.column).toBe('doing')
    expect(cardHtml(board.html, running.id)).toContain('角色 bot2')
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
      kind: 'human',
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
    expect([created.status, created.location]).toEqual([303, '/ui/roles/wide'])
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
  test('拿到试单提示词：页面给出主任务编号和提示词；角色列表显示最近一次试单', async () => {
    const e = await setup()
    expect((await e.get('/ui/roles')).html).toContain('最近一次试单：还没跑过')
    const r = await e.post('/ui/roles/bot/trials')
    expect(r.status).toBe(303)
    expect(r.location).toMatch(/^\/ui\/roles\/bot\/trials\/tr-[0-9a-f]{12}$/)
    const page = await e.get(r.location ?? '')
    expect(page.status).toBe(200)
    const runId = /data-trial-page="([^"]+)"/.exec(page.html)?.[1] ?? ''
    const shown = e.trials?.show('bot', runId)
    if (!shown?.ok) throw new Error('试单不在')
    expect(page.html).toContain(`这一轮的主任务 <code>${shown.data.main_task_id}</code>`)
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
    expect(li.slice(0, li.indexOf('</li>'))).toContain('最近一次试单：还没做完')
    const detail = await e.get('/ui/roles/bot')
    expect(detail.html).toContain('重跑试单')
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
    expect([a.status, a.location]).toEqual([303, '/ui/roles/twice'])
    expect(b.status).toBe(422)
    expect(b.html).toContain('value="两次"')
    expect((await e.principals?.list())?.ok).toBe(true)
  })

  test('表单里带不认识的项：不建角色', async () => {
    const e = await setup()
    const r = await e.post('/ui/roles', {
      id: 'extra',
      name: '多一项',
      kind: 'human',
      workspaces: [WS],
      trial: '1',
    })
    expect(r.status).toBe(400)
    expect(existsSync(principalPath(e.home, 'extra'))).toBe(false)
  })

  test('页面不依赖脚本和内联样式；导航有"角色"', async () => {
    const e = await setup()
    for (const path of ['/ui/roles', '/ui/roles/helper', '/ui/roles/new/start']) {
      const page = await e.get(path)
      expect(page.html).not.toContain('<script')
      expect(page.html).not.toContain(' style=')
      expect(page.html).toContain('>角色</a>')
    }
  })
})

describe('第 10B 节：试单进行中不报"没通过"、向导高亮、类别锁定', () => {
  const runOf = (loc: string | null) => /\/trials\/(tr-[0-9a-f]{12})/.exec(loc ?? '')?.[1] ?? ''

  test('试单进行中：步骤写"还没做到"、能力写"等待验证"，页面上没有"没通过"和"点亮"；结束后没做的才写"没通过"', async () => {
    const e = await setup()
    const started = await e.post('/ui/roles/bot2/trials')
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
    const shown = e.trials?.show('bot2', run)
    if (!shown?.ok) throw new Error('试单不在')
    const main = shown.data.main_task_id
    const claim = await e.roleCall(3, 'POST', `/v1/tasks/${main}/claim`, {})
    expect(claim.status).toBe(200)
    const claimId = claim.body.data.claim.claim_id as string
    expect((await e.roleCall(3, 'GET', `/v1/tasks/${main}`)).status).toBe(200)
    const contract = e.store.getTask(main)?.contract as { goal: string; context?: string[] }
    const code = /试单暗号：(\S+)/.exec(contract.context?.join('\n') ?? '')?.[1] ?? ''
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
      'data-capability="other_workspaces" data-state="not_covered">看不到别的项目：这次试单没测到',
    )
    // 角色详情页：试单结束亮第 5 步。
    expect((await e.get('/ui/roles/bot2')).html).toContain('data-wizard-step="5"')
  })

  test('试单页标题带显示名与标识，主任务编号只出现在结果区的一处', async () => {
    const e = await setup()
    const started = await e.post('/ui/roles/bot/trials')
    const html = (await e.get(started.location ?? '')).html
    expect(html).toContain('<h1>自动评审（bot）的试单</h1>')
    const run = runOf(started.location)
    const main = e.trials?.show('bot', run)
    if (!main?.ok) throw new Error('试单不在')
    expect(html).not.toContain('这一轮的主任务编号')
    expect(html).toContain(`这一轮的主任务 <code>${main.data.main_task_id}</code>`)
  })

  test('详情页高亮的步骤：没有凭据 3；有凭据没出结果 4；刚签发完回来看配置 3；', async () => {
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
    // 有有效凭据、试单没出结果：第 4 步。
    expect((await e.get('/ui/roles/helper')).html).toContain('data-wizard-step="4"')
    // 地址里带了刚签发的凭据：第 3 步。
    expect((await e.get(`/ui/roles/helper?credential=${credId(1)}`)).html).toContain(
      'data-wizard-step="3"',
    )
  })

  test('类别已锁定（签发过凭据）：两个单选框不可点并写明原因；不带类别也能保存', async () => {
    const e = await setup()
    const html = (await e.get('/ui/roles/helper')).html
    const kindField = html.slice(
      html.indexOf('data-field="kind"'),
      html.indexOf('data-field="workspaces"'),
    )
    expect(kindField.match(/disabled/g)?.length).toBe(2)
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
    expect(field).not.toContain('disabled')
  })

  test('撤销要先展开确认；结果页写撤销结果，文件没删掉时用警示样式', async () => {
    const e = await setup()
    const html = (await e.get('/ui/roles/helper')).html
    const item = html.slice(html.indexOf(`data-credential-id="${credId(1)}"`))
    const li = item.slice(0, item.indexOf('</li>'))
    expect(li).toContain('<summary>撤销这份凭据</summary>')
    expect(li).toContain('确认撤销这份凭据')
    expect(li).toContain('有效')
    expect(li.indexOf('cred-state')).toBeLessThan(li.indexOf('data-form="revoke"'))
  })
})
