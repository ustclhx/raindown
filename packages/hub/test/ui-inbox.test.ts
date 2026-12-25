import { afterEach, describe, expect, test } from 'bun:test'
import { formFields, formTo, HOST, type UiEnv, uiEnv, unescapeHtml } from './ui-fixtures.ts'
import { visibleText, webWordingProblems } from './web-wording.ts'

/** 全部提醒：没有脚本时照样能做、等你处理的和只是告诉你的分开；地址不存在和出错时的页面。 */

const envs: UiEnv[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})

async function setup() {
  const e = await uiEnv()
  envs.push(e)
  return e
}

/** 放一条提醒；`task` 给了就是这张任务卡住、等回复的。 */
function remind(e: UiEnv, id: string, over: Record<string, unknown> = {}) {
  e.must(
    e.store.append(
      {
        type: 'inbox.item_created',
        payload: {
          item_id: id,
          source: 'task',
          source_ref: id,
          level: 'decide',
          title: `提醒 ${id}`,
          body: '写着要做什么。',
          actions: [],
          ...over,
        },
      } as Parameters<UiEnv['store']['append']>[0],
      { actor: 'hub' },
    ),
  )
  return id
}
const act = (id: string) => `/ui/items/${encodeURIComponent(id)}/act`
const text = (html: string) => visibleText(unescapeHtml(html))
const HTML = { Accept: 'text/html,application/xhtml+xml' }

describe('没有脚本时', () => {
  test('按表单忽略一条：回到全部提醒，这一条不在了；再提交一次写明已经处理过', async () => {
    const e = await setup()
    const id = remind(e, 'ask.a')
    const page = await e.get('/ui/inbox')
    const form = formTo(page.html, act(id))
    expect(form).toContain('name="action" value="dismiss"')

    const done = await e.post(act(id), { action: 'dismiss' })
    expect([done.status, done.location]).toEqual([303, '/ui/inbox'])
    expect(e.store.getInboxItem(id)?.closed).toMatchObject({ reason: 'dismissed', via: 'web' })
    expect((await e.get('/ui/inbox')).html).not.toContain(`data-id="${id}"`)

    const events = e.eventCount()
    const again = await e.post(act(id), { action: 'dismiss' })
    expect(again.status).toBe(409)
    expect(text(again.html)).toContain('刚才的操作没有生效')
    expect(text(again.html)).toContain('这条提醒已经处理过了，不用再做')
    expect(e.eventCount()).toBe(events)
  })

  test('没发出去的回复：写明原因，展开那一格并把写的字填回去；空的回复不发', async () => {
    const e = await setup()
    // 没有对应任务的提醒收不了回复：提交会被拒。
    const id = remind(e, 'ask.r', { actions: ['reply'] })
    const form = formTo((await e.get('/ui/inbox')).html, act(id)) ?? ''
    expect(formFields(form)).toEqual({ action: 'reply', text: '' })

    const events = e.eventCount()
    const words = '先这样 <b>不要</b> 发出去'
    const failed = await e.post(act(id), { action: 'reply', text: words })
    expect(failed.status).toBeGreaterThanOrEqual(400)
    expect(text(failed.html)).toContain('刚才的操作没有生效')
    expect(formFields(formTo(failed.html, act(id)) ?? '').text).toBe(words)
    const card = failed.html.slice(failed.html.indexOf(`data-id="${id}"`))
    expect(card).toMatch(/^[\s\S]*?<details[^>]* open/)

    const empty = await e.post(act(id), { action: 'reply', text: '  ' })
    expect(empty.status).toBe(400)
    expect(text(empty.html)).toContain('回复是空的，写好再发送')
    expect(e.eventCount()).toBe(events)
  })

  test('没登录、别的网站提交：写明没有生效，什么都没改', async () => {
    const e = await setup()
    const id = remind(e, 'ask.x')
    const events = e.eventCount()
    const out = await e.post(act(id), { action: 'dismiss' }, { cookie: null })
    expect(out.status).toBe(401)
    expect(text(out.html)).toContain('刚才的操作没有生效')
    const cross = await e.post(act(id), { action: 'dismiss' }, { origin: 'http://evil.example' })
    expect(cross.status).toBe(403)
    expect(text(cross.html)).toContain('这次操作没有生效')
    const logout = await e.post('/ui/logout', {}, { origin: 'http://evil.example' })
    expect(logout.status).toBe(403)
    expect(text(logout.html)).toContain('没有退出登录')
    expect((await e.get('/ui/inbox')).status).toBe(200)
    expect(e.eventCount()).toBe(events)
  })
})

test('等你处理的在前，只是告诉你的在后；没有的分组不出现', async () => {
  const e = await setup()
  remind(e, 'dig.1', { level: 'digest', source: 'digest', title: '日报' })
  const only = await e.get('/ui/inbox')
  expect(only.html).toContain('id="lvl-digest"')
  expect(only.html).not.toContain('id="lvl-decide"')
  remind(e, 'ask.1')
  remind(e, 'ask.2', { level: 'interrupt' })
  const { html } = await e.get('/ui/inbox')
  const at = ['id="lvl-interrupt"', 'id="lvl-decide"', 'id="lvl-digest"'].map((s) =>
    html.indexOf(s),
  )
  expect(at.every((x) => x > 0)).toBe(true)
  expect(at).toEqual([...at].sort((a, b) => a - b))
  expect(text(html)).toContain('只是告诉你')
})

describe('地址不存在、页面出错', () => {
  test('地址不存在：浏览器看到说得清的页面，没登录先登录；脚本和命令照旧拿到 JSON', async () => {
    const e = await setup()
    const open = (headers: Record<string, string>) =>
      e.ui.request('/ui/nope', { headers: { Host: HOST, ...headers } })
    const page = await open({ ...HTML, Cookie: e.session })
    const html = await page.text()
    expect(page.status).toBe(404)
    expect(text(html)).toContain('没有这一页')
    expect(webWordingProblems(html)).toEqual([])
    const guest = await open(HTML)
    expect([guest.status, text(await guest.text()).includes('raindown ui')]).toEqual([401, true])
    const script = await open({ Cookie: e.session })
    expect(await script.json()).toMatchObject({ ok: false })
  })

  test('页面出错：打开时写数据没有改动，提交时写不能确定；出错信息里的密钥遮掉', async () => {
    const e = await setup()
    const id = remind(e, 'ask.e')
    const secret = `ghp_${'a1B2'.repeat(9)}`
    const broken = () => {
      throw new Error(`读不出来 ${secret}`)
    }
    const { listInboxItems, getInboxItem } = e.store
    e.store.getInboxItem = broken
    const post = await e.post(act(id), { action: 'dismiss' }, { headers: HTML })
    e.store.getInboxItem = getInboxItem
    e.store.listInboxItems = broken
    const res = await e.ui.request('/ui/inbox', {
      headers: { Host: HOST, Cookie: e.session, ...HTML },
    })
    e.store.listInboxItems = listInboxItems
    const get = await res.text()
    expect([res.status, post.status]).toEqual([500, 500])
    expect(text(get)).toContain('数据没有改动')
    expect(text(post.html)).toContain('不能确定刚才的操作有没有生效')
    for (const html of [get, post.html]) {
      expect(html).toContain('读不出来')
      expect(html.includes(secret)).toBe(false)
    }
  })
})
