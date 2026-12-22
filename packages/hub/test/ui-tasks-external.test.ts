import { afterEach, describe, expect, test } from 'bun:test'
import { WS } from './delivery-fixtures.ts'
import { hubTriage } from './hub-task-fixtures.ts'
import { roleSecret, writePrincipal } from './roles-fixtures.ts'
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
const HINT = '现在的持有人已不能继续，请接管或改派'

const envs: UiEnv[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})

async function setup() {
  const e = await uiEnv({
    roles: true,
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
  html.replace(/<details class="external" data-external="true">[\s\S]*?<\/details>/g, '')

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
