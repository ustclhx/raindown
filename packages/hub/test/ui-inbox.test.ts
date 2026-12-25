import { afterEach, describe, expect, test } from 'bun:test'
import { formFields, formTo, HOST, ORIGIN, type UiEnv, uiEnv, unescapeHtml } from './ui-fixtures.ts'
import { remind } from './ui-pages-inbox.ts'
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

test('一万多字的中文回复：按表单写明的编码交上去，收得下', async () => {
  const e = await setup()
  const id = remind(e, 'ask.long', { actions: ['reply'] })
  const form = formTo((await e.get('/ui/inbox')).html, act(id)) ?? ''
  const words = '字'.repeat(11_000)
  const body = /enctype="multipart\/form-data"/i.test(form)
    ? Object.entries({ action: 'reply', text: words }).reduce((f, [k, v]) => {
        f.append(k, v)
        return f
      }, new FormData())
    : new URLSearchParams({ action: 'reply', text: words })
  const res = await e.ui.request(act(id), {
    method: 'POST',
    headers: { Host: HOST, Origin: ORIGIN, Cookie: e.session },
    body,
  })
  const html = await res.text()
  // 这条提醒没有对应的任务，回复发不出去；要紧的是没有因为太长被拒，字也都还在。
  expect(text(html)).not.toContain('内容太长')
  expect(formFields(formTo(html, act(id)) ?? '').text).toBe(words)
})

test('以前存下的提问正文第一行写着"来源：领取人上报"：页面上不显示，其余照旧', async () => {
  const e = await setup()
  remind(e, 'ask.old', { body: '来源：领取人上报\n标题用哪个？\nA（推荐）：简短' })
  const shown = text((await e.get('/ui/inbox')).html)
  expect(shown).not.toContain('领取人上报')
  expect(shown).toContain('标题用哪个？')
  expect(shown).toContain('A（推荐）：简短')
})

test('有几组时顶部能跳到每一组，只有一组时不出现；局部刷新的片段里也有', async () => {
  const e = await setup()
  const jumps = (html: string) =>
    [...html.matchAll(/<a [^>]*href="#([^"]+)"[^>]*>([^<]*(?:<!-- -->)?[^<]*)<\/a>/g)].map((m) => [
      m[1],
      m[2]?.trim(),
    ])
  remind(e, 'dig.1', { level: 'digest', source: 'digest', title: '日报' })
  expect(jumps((await e.get('/ui/items')).html)).toEqual([])
  remind(e, 'ask.1')
  remind(e, 'ask.2', { level: 'interrupt' })
  for (const path of ['/ui/inbox', '/ui/items']) {
    const { html } = await e.get(path)
    const found = jumps(html).filter(([id]) => id !== 'main')
    expect(found).toEqual([
      ['lvl-interrupt', '立即处理 1'],
      ['lvl-decide', '待决定 1'],
      ['lvl-digest', '只是告诉你 1'],
    ])
    for (const [id] of found) expect(html).toContain(`id="${id}"`)
  }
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
    expect([guest.status, text(await guest.text()).includes('需要登录')]).toEqual([401, true])
    const script = await open({ Cookie: e.session })
    expect(await script.json()).toMatchObject({ ok: false })
  })

  test('编号不存在：建议和任务都写明数据没有改动', async () => {
    const e = await setup()
    const pages = [
      await e.get('/ui/suggestions/nope'),
      await e.get('/ui/tasks/nope'),
      await e.post('/ui/suggestions/nope/approve'),
      await e.post('/ui/tasks/nope/cancel'),
    ]
    for (const p of pages) {
      expect(p.status).toBe(404)
      expect(text(p.html)).toContain('数据没有改动')
      expect(text(p.html)).not.toContain('不能确定')
    }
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
    expect(text(post.html)).not.toContain('数据没有改动')
    for (const html of [get, post.html]) {
      expect(html).toContain('读不出来')
      expect(html.includes(secret)).toBe(false)
    }
  })
})
