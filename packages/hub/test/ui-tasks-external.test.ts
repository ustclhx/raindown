import { afterEach, describe, expect, test } from 'bun:test'
import { WS } from './delivery-fixtures.ts'
import { hubTriage } from './hub-task-fixtures.ts'
import { boundSecret, roleSecret, writePrincipal } from './roles-fixtures.ts'
import { testToken } from './server-fixtures.ts'
import { cardHtml, HOST, type UiEnv, uiEnv } from './ui-fixtures.ts'

/**
 * 任务页与看板上的外部内容与持有人提示（add-observations-and-triage 5.9；D11、D12）：
 * 真实挂载的网页应用。角色写来的文字在带外部内容的任务上折叠并标明来源；不是本人的请求拿不到页面；
 * 现在的持有人按领取规则已不能继续时，给本人"现在的持有人已不能继续，请接管或改派"。
 */

const TB = 3
const FR = 6
const MARK = ['外部', '原文', '标记串'].join('-')
const HINT = '当前角色已不能继续处理这张任务'

const envs: UiEnv[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})

async function setup() {
  const e = await uiEnv({
    roles: true,
    boundToken: 9,
    extraRoles: {
      fr: {
        file: {
          name: '外部读者',
          kind: 'automated',
          workspaces: [WS],
          reads_external: true,
          claim_minutes: 60,
        },
        creds: [FR],
      },
    },
  })
  envs.push(e)
  return e
}

/** 去掉全部折叠块之后剩下的页面。 */
const outsideFolds = (html: string) =>
  html.replace(/<div data-external="true"><details[\s\S]*?<\/details><\/div>/g, '')

describe('带外部内容的任务（D12）', () => {
  test('能读外部内容的角色提的问题：本人页面上折叠并标明来自外部，点开能看到原文；看板卡片标"含外部内容"', async () => {
    const e = await setup()
    const { id } = hubTriage(e.store, { workspace: WS, role: 'fr' })
    const claimed = await e.roleCall(FR, 'POST', `/v1/tasks/${id}/claim`, {})
    expect(claimed.status).toBe(200)
    const asked = await e.roleCall(FR, 'POST', `/v1/tasks/${id}/report`, {
      claim_id: claimed.body.data.claim.claim_id,
      status: 'question',
      summary: `要确认 ${MARK}`,
      question: `抄来的文字 ${MARK}`,
      options: [
        { label: 'A', description: `重启 ${MARK}` },
        { label: 'B', description: '不重启' },
      ],
      recommended: 'A',
    })
    expect(asked.status).toBe(200)
    const page = await e.get(`/ui/tasks/${id}`)
    expect(page.status).toBe(200)
    expect([
      page.html.includes(MARK),
      outsideFolds(page.html).includes(MARK),
      page.html.includes('来自外部的内容，点开查看'),
    ]).toEqual([true, false, true])
    const board = await e.get('/ui/board')
    expect(cardHtml(board.html, id).includes('data-external="true"')).toBe(true)
    expect(cardHtml(board.html, id).includes('含外部内容')).toBe(true)
  })

  test('不是本人的请求：不带会话、带角色凭据、带本人令牌但声明降级身份，都拿不到原文', async () => {
    const e = await setup()
    const { id } = hubTriage(e.store, { workspace: WS, role: 'fr' })
    const claimed = await e.roleCall(FR, 'POST', `/v1/tasks/${id}/claim`, {})
    await e.roleCall(FR, 'POST', `/v1/tasks/${id}/report`, {
      claim_id: claimed.body.data.claim.claim_id,
      status: 'blocked',
      summary: `卡住了 ${MARK}`,
      missing: `缺 ${MARK}`,
      tried: '重试',
    })
    const noSession = await e.get(`/ui/tasks/${id}`, { cookie: null })
    expect(noSession.html.includes(MARK)).toBe(false)
    for (const headers of [
      { Authorization: `Bearer ${roleSecret(FR)}` },
      { Authorization: `Bearer ${testToken}`, 'X-Raindown-Actor': 'claude' },
    ]) {
      const res = await e.ui.request(`/ui/tasks/${id}`, { headers: { Host: HOST, ...headers } })
      expect((await res.text()).includes(MARK)).toBe(false)
    }
    // 正向对照：本人能看到（折叠在里面）。
    const own = await e.get(`/ui/tasks/${id}`)
    expect([own.html.includes(MARK), outsideFolds(own.html).includes(MARK)]).toEqual([true, false])
  })

  test('不带外部内容的任务：角色写来的文字照常显示，不折叠，卡片不标', async () => {
    const e = await setup()
    const { id } = hubTriage(e.store, {
      workspace: WS,
      role: 'bot2',
      external: false,
      source: 'site',
    })
    const claimed = await e.roleCall(TB, 'POST', `/v1/tasks/${id}/claim`, {})
    await e.roleCall(TB, 'POST', `/v1/tasks/${id}/report`, {
      claim_id: claimed.body.data.claim.claim_id,
      status: 'blocked',
      summary: '缺权限',
      missing: '只读账号',
      tried: '重试',
    })
    const page = await e.get(`/ui/tasks/${id}`)
    expect([page.html.includes('只读账号'), page.html.includes('data-external')]).toEqual([
      true,
      false,
    ])
    const board = await e.get('/ui/board')
    expect(cardHtml(board.html, id).includes('data-external')).toBe(false)
  })
})

describe('持有人已不能继续（D11）', () => {
  test('领了只读任务的角色之后被加上"建任务"：本人页面出现提示；改回后提示消失', async () => {
    const e = await setup()
    const { id } = hubTriage(e.store, {
      workspace: WS,
      role: 'bot2',
      external: false,
      source: 'site',
    })
    expect((await e.roleCall(TB, 'POST', `/v1/tasks/${id}/claim`, {})).status).toBe(200)
    expect((await e.get(`/ui/tasks/${id}`)).html.includes(HINT)).toBe(false)
    const base = { name: '整理机器人', kind: 'automated', workspaces: [WS], claim_minutes: 30 }
    writePrincipal(e.home, 'bot2', { ...base, can: ['task_create'] })
    const page = await e.get(`/ui/tasks/${id}`)
    expect([page.html.includes(HINT), page.html.includes('data-holder-ineligible="bot2"')]).toEqual(
      [true, true],
    )
    writePrincipal(e.home, 'bot2', base)
    expect((await e.get(`/ui/tasks/${id}`)).html.includes(HINT)).toBe(false)
  })

  test('待领时指给的角色不能领（含外部内容、它不能读）：本人页面出现提示', async () => {
    const e = await setup()
    const { id } = hubTriage(e.store, { workspace: WS, role: 'bot2' })
    const page = await e.get(`/ui/tasks/${id}`)
    expect(page.html.includes(HINT)).toBe(true)
  })
})

test('外部问题在收件箱和局部刷新里标明来源，选项答复不复制外部标签', async () => {
  const e = await setup()
  const { id } = await e.create({ readonly: true })
  const path = `/v1/tasks/${id}`
  const c = await e.roleCall(FR, 'POST', `${path}/claim`, {})
  const asked = await e.roleCall(FR, 'POST', `${path}/report`, {
    claim_id: c.body.data.claim.claim_id,
    status: 'question',
    summary: '确认',
    question: `${MARK}\u202e`,
    options: [
      { label: MARK, description: '说明' },
      { label: '乙', description: '其他' },
    ],
    recommended: MARK,
  })
  expect(asked.status).toBe(200)
  await e.reactor?.idle()
  for (const url of ['/ui/inbox', '/ui/items', `/ui/tasks/${id}`]) {
    const page = await e.get(url)
    expect([
      page.status,
      page.html.includes('\u202e'),
      outsideFolds(page.html).includes(MARK),
      page.html.includes('含外部内容'),
    ]).toEqual([200, false, false, true])
  }
  for (const url of [
    '/ui/inbox',
    '/ui/items',
    '/ui/board',
    '/ui/tasks/new',
    `/ui/tasks/${id}`,
    '/ui/roles',
    '/ui/roles/new/start',
    '/ui/roles/fr',
    '/ui/roles/fr/trials/invalid',
  ]) {
    for (const headers of [
      { Authorization: `Bearer ${testToken}`, 'X-Raindown-Actor': 'claude' },
      ...[roleSecret(TB), boundSecret(9)].map((token) => ({
        Authorization: `Bearer ${token}`,
      })),
    ]) {
      const page = await e.ui.request(url, { headers: { Host: HOST, ...headers } })
      expect((await page.text()).includes(MARK)).toBe(false)
    }
  }
  const asking = (await e.get(`/ui/tasks/${id}`)).html
  const option = /name="_option" value="([^"]+)"/.exec(asking)?.[1]
  if (!option) throw new Error('没有选项按钮')
  const replied = await e.post(`/ui/tasks/${id}/reply`, {
    _block: e.hidden(asking, '_block'),
    _option: option,
  })
  expect(replied.status).toBe(303)
  for (const suffix of ['', '?section=history']) {
    const r = await e.roleCall(TB, 'GET', path + suffix)
    expect([r.status, r.text.includes(MARK), r.text.includes('第 1 项')]).toEqual([
      200,
      false,
      true,
    ])
  }
})

describe('看板上的建议（add-observations-and-triage 6.6）', () => {
  /** 看板上某条收件箱条目的卡片。 */
  const itemHtml = (html: string, itemId: string) => {
    const start = html.indexOf(`id="item-${itemId}"`)
    if (start < 0) throw new Error(`看板上没有 ${itemId}`)
    return html.slice(start, html.indexOf('</article>', start))
  }

  test('外读角色提的建议：看板卡片只给固定说明，不显示目标、执行对象与理由；不带标记的建议照常显示目标', async () => {
    const e = await uiEnv({
      roles: true,
      extraRoles: {
        fr: {
          file: {
            name: '外部读者',
            kind: 'automated',
            workspaces: [WS],
            reads_external: true,
            can: ['task_propose', 'kb_propose'],
          },
          creds: [FR],
        },
        'plain-proposer': {
          file: { name: '提议者', kind: 'automated', workspaces: [WS], can: ['task_propose'] },
          creds: [7],
        },
      },
    })
    envs.push(e)
    const propose = (n: number, goal: string) =>
      e.roleCall(n, 'POST', '/v1/suggestions', {
        workspace: WS,
        kind: 'task',
        task: { goal, assignee: 'plain-proposer' },
        why: `理由 ${goal}`,
        touches: ['config'],
        target: goal,
      })
    const external = await propose(FR, `调整超时 ${MARK}`)
    const plain = await propose(7, '把健康检查超时调到 5 秒')
    expect([external.status, plain.status]).toEqual([201, 201])
    const extId = external.body.data.suggestion.id as string
    // 收件箱看板（"等你"）与局部刷新的片段。
    const board = await e.get('/ui/inbox')
    const items = await e.get('/ui/items')
    expect([board.status, items.status, items.html.includes(MARK)]).toEqual([200, 200, false])
    const card = itemHtml(board.html, `sug.${extId}`)
    expect([
      board.html.includes(MARK),
      card.includes('含外部内容的建议'),
      card.includes('plain-proposer'),
    ]).toEqual([false, true, false])
    // 正向对照：不带标记的建议在看板上显示目标。
    const plainCard = itemHtml(board.html, `sug.${plain.body.data.suggestion.id}`)
    expect(plainCard.includes('把健康检查超时调到 5 秒')).toBe(true)
    // 知识修改也一样：提议里写的标题不露出来，建议页的标题写标识。
    const kb = await e.roleCall(FR, 'POST', '/v1/suggestions', {
      kind: 'kb_diff',
      kb_diff: {
        path: 'internal/domains/mark-com',
        after: `---\ntype: resource\nresource_kind: domain\ntitle: 域名 ${MARK}\nsummary: 域名\nworkspace: ${WS}\nsources:\n  - 用户确认（2026-12-01）\nverified_on: 2026-12-01\n---\n正文\n`,
      },
      why: `理由 ${MARK}`,
    })
    expect(kb.status).toBe(201)
    const kbId = kb.body.data.suggestion.id as string
    for (const path of ['/ui/board', '/ui/inbox']) {
      const { html } = await e.get(path)
      expect([path, html.includes(kbId), html.includes(MARK)]).toEqual([path, true, false])
    }
    const review = await e.get(`/ui/suggestions/${kbId}`)
    expect(review.html).toContain('<title>知识修改：internal/domains/mark-com · Raindown</title>')
    // 没有会话也拿不到原文。
    expect((await e.get('/ui/inbox', { cookie: null })).html.includes(MARK)).toBe(false)
  })
})
