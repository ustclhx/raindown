import { beforeEach, describe, expect, test } from 'bun:test'
import { CHAT_FAKE } from './chat-fake.ts'
import { CHAT_PAGES, type ChatWorld, chatWorld, QUESTION } from './chat-pages.tsx'
import { problems } from './page-checks.ts'
import { tabsOf } from './shell-html.ts'
import { uiEnv } from './ui-fixtures.ts'
import { webWordingProblems } from './web-wording.ts'

/**
 * 对话几页（add-conversation 6.1–6.4），对着假实现。提交都从打开过的页面上点出来，不用脚本。
 *
 * | Scenario / 要求 | 测试 |
 * |---|---|
 * | 等着的时候在打字 | `packages/ui/test/live.test.ts`；真浏览器：`bun scripts/ui-walk.ts --typing` |
 * | 不能通知的 bot | “发送前就写明它要自己来取” |
 * | 删除对话 | “删除：真的没了，任务还在” |
 * | 贴了密钥、写得太长 | “没发出去时说明原因，打的字还在；像密钥的不留” |
 * | 只选一句、旧页面上再点 | “转成任务”“页面旧了” |
 * | 转给别人、改发 | “转给别的 bot”“改发、停止等待、再问一次” |
 * | D15 每种状态 | “每一页”“每种状态写什么” |
 * | D12 的几种原因 | “有重要动作的结果写明是哪一件、为什么” |
 */

const { chats: C, workspaces: W, roles: R } = CHAT_FAKE
let w: ChatWorld
beforeEach(async () => {
  w = await chatWorld()
})

const textOf = (html: string) =>
  html
    .replace(/<script[\s\S]*?<\/script>/g, '')
    .replace(/<[^>]+>/g, '')
    .replaceAll('&quot;', '"')
const page = async (path: string) => textOf((await w.get(path)).html)
const chatText = (id: string) => page(`/ui/chats/${id}`)
const task = (id: string, nth = 0) => w.cardsOf(id)[nth]?.task.id as string
const card = (id: string, what: string, nth = 0) => `/ui/chats/${id}/cards/${task(id, nth)}/${what}`
const turnOf = (id: string) => {
  const r = w.chat.view(id)
  if (!r.ok) throw new Error(id)
  return r.data.turns.at(-1)?.turn_id as string
}
/** 先打开这一段对话，再交上面的一张表单。 */
const act = async (id: string, path: string, fields: Parameters<ChatWorld['post']>[1] = {}) => {
  await w.get(`/ui/chats/${id}`)
  return w.post(path, fields)
}

test('每一页：结构、导航、用词都对', async () => {
  const bad: Record<string, unknown> = {}
  for (const p of CHAT_PAGES) {
    const { html } = await p.open(w)
    const list = [
      ...problems({ name: p.name, section: p.section }, html),
      ...webWordingProblems(html),
      ...(/领取号|投影|这一轮|http_|\b404\b|undefined|\[object/.exec(textOf(html)) ?? []),
    ]
    if (list.length > 0) bad[p.name] = list
  }
  expect(bad).toEqual({})
})

test('每种状态写什么', async () => {
  const says: [string, string][] = [
    [C.waiting, '已发出，等 查订单 来取'],
    [C.pull, '写文案 要自己来取，不会收到通知'],
    [C.notice_failed, '通知没发出去：对方没有收下'],
    [C.claimed, '看反馈 取走了，正在回'],
    [C.slow, '1 分钟了，查订单 还没来取'],
    [C.overdue, '16 分钟了，查订单 还没来取'],
    [C.failed, '这次没回成：订单系统登录不上'],
    [C.expired, '这次没回成：取走 10 分钟了还没回'],
    [C.stopped, '已停止等待。它在自己平台上可能还在跑。'],
    [C.routed, '没有处理'],
    [C.moved, '已改发给 查订单'],
    [C.rest, '其余几句已重新发给 查订单'],
    [C.approval, '要同意请点上面的卡片，打字不算'],
    [C.disconnected, '它已经断开，这一次不用点了。可以换人或停'],
    [C.submitted, '已经交了。要改请退回并写一句，或另派一张'],
  ]
  for (const [id, words] of says) expect(await chatText(id)).toContain(words)
  // 90 秒没来取，“改发给…”直接展开。
  const opened = async (id: string) =>
    /<details[^>]* open/.test((await w.get(`/ui/chats/${id}`)).html)
  expect([await opened(C.waiting), await opened(C.slow)]).toEqual([false, true])
  // 断开的没有“同意”“不同意”，在等点头的有。
  const buttons = async (id: string) =>
    (await w.get(`/ui/chats/${id}`)).html.includes('name="_decision"')
  expect([await buttons(C.approval), await buttons(C.disconnected)]).toEqual([true, false])
  expect(await page(`/ui/tasks/${w.fake.relayed?.id}`)).toContain('总管 说是你在别处交代的')
})

test('有人在等回话才接着看；没人等就不看', async () => {
  const on = async (id: string) => /data-live-on=""/.test((await w.get(`/ui/chats/${id}`)).html)
  expect(await on(C.waiting)).toBe(true)
  expect(await on(C.claimed)).toBe(true)
  expect(await on(C.replied)).toBe(false)
  const part = await w.get(`/ui/chats/${C.waiting}/live`)
  expect(part.status).toBe(200)
  // 只有会变的那几段，没有整页，也没有输入框。
  expect(part.html).toContain('data-live-list=')
  expect(part.html).not.toContain('id="composer"')
  // 没登录、对话不在了：不给内容，页面停下来露出链接。
  for (const r of [
    await w.get(`/ui/chats/${C.waiting}/live`, false),
    await w.get('/ui/chats/h-ffffffffffffffff/live'),
  ]) {
    expect(r.status).toBeGreaterThanOrEqual(400)
    expect(r.html).toBe('')
  }
})

test('不用脚本：新开一段，发送，自己看到新回复', async () => {
  await w.get('/ui/chats')
  const sent = await w.post('/ui/chats', {
    workspace: W.plain,
    _to: `${W.plain}:aa`,
    _text: '今天几单？',
  })
  expect(sent.status).toBe(303)
  const at = sent.location as string
  expect(await page(at)).toContain('已发出，等 查订单 来取')
  const id = /chats\/(h-[0-9a-f]+)/.exec(at)?.[1] as string
  expect((await act(id, `/ui/chats/${id}/messages`, { _to: 'aa', _text: '分开算' })).status).toBe(
    303,
  )
  const again = /data-live-now[^>]*><a[^>]*href="([^"]+)"/.exec((await w.get(at)).html)?.[1]
  expect(again).toBeDefined()
  expect(await chatText(id)).toContain('分开算')
})

test('同一张表单交两次，只发一句', async () => {
  const { html } = await w.get(`/ui/chats/${C.replied}`)
  const key = /name="_key" value="([^"]+)"/.exec(html)?.[1] as string
  for (const _ of [1, 2])
    expect(
      (
        await w.post(
          `/ui/chats/${C.replied}/messages`,
          { _to: 'aa', _text: '只此一句', _key: key },
          { handmade: true },
        )
      ).status,
    ).toBe(303)
  const v = w.chat.view(C.replied)
  expect(v.ok && v.data.messages.filter((m) => m.text === '只此一句').length).toBe(1)
})

test('没发出去时说明原因，打的字还在；像密钥的不留', async () => {
  const path = `/ui/chats/${C.replied}/messages`
  const long = '长'.repeat(2001)
  const a = await act(C.replied, path, { _to: 'aa', _text: long })
  expect(a.status).toBeGreaterThanOrEqual(400)
  expect(a.html).toContain(long)
  const secret = ['sk', 'ant', 'api03', 'Ab1'.repeat(20)].join('-')
  const b = await act(C.replied, path, { _to: 'aa', _text: secret })
  expect(b.status).toBeGreaterThanOrEqual(400)
  expect(b.html).not.toContain(secret)
  const c = await w.post('/ui/chats', { workspace: W.plain, _to: `${W.plain}:aa`, _text: long })
  expect(c.html).toContain(long)
})

test('发送前就写明它要自己来取', async () => {
  for (const path of ['/ui/chats', `/ui/chats/${C.replied}`])
    expect(await page(path)).toContain('写文案（要自己来取，不会收到通知）')
})

test('没登录、别的网站发来的，一律不做', async () => {
  const path = `/ui/chats/${C.replied}/messages`
  const before = w.chat.view(C.replied)
  const other = await w.post(
    path,
    { _to: 'aa', _text: '混进来' },
    { handmade: true, origin: 'http://evil.test' },
  )
  expect(other.status).toBe(403)
  expect((await w.get(`/ui/chats/${C.replied}`, false)).status).toBe(401)
  expect(w.chat.view(C.replied)).toEqual(before)
})

test('改发、停止等待、再问一次', async () => {
  const at = (id: string, what: string) => `/ui/chats/${id}/turns/${turnOf(id)}/${what}`
  const none = await act(C.waiting, at(C.waiting, 'move'))
  expect(none.status).toBe(400)
  expect(textOf(none.html)).toContain('请先选改发给谁')
  expect((await act(C.waiting, at(C.waiting, 'move'), { _to: 'bb' })).status).toBe(303)
  expect(await chatText(C.waiting)).toContain('已改发给 看反馈')
  expect((await act(C.waiting, at(C.waiting, 'stop'))).status).toBe(303)
  expect(await chatText(C.waiting)).toContain('已停止等待。')
  expect((await act(C.failed, at(C.failed, 'again'))).status).toBe(303)
  expect(await chatText(C.failed)).toContain('等 查订单 来取')
})

test('页面旧了：不照做，给最新的一页', async () => {
  const id = C.pull
  const stop = `/ui/chats/${id}/turns/${turnOf(id)}/stop`
  await w.get(`/ui/chats/${id}`)
  await w.fake.bot.next('cc')
  const r = await w.post(stop)
  expect(r.status).toBe(409)
  expect(textOf(r.html)).toContain('写文案 取走了，正在回')
})

test('转成任务：只能选自己的话，其余几句重新发出去', async () => {
  const path = `/ui/chats/${C.waiting}/task`
  expect(
    (await act(C.waiting, `/ui/chats/${C.waiting}/messages`, { _to: 'aa', _text: '还有前天的' }))
      .status,
  ).toBe(303)
  await w.get(`${path}?n=1`)
  expect((await w.post(path, { _msgs: '1', _to: 'dd' })).status).toBe(303)
  const text = await chatText(C.waiting)
  expect(text).toContain('其余几句已重新发给 查订单')
  expect(w.cardsOf(C.waiting).map((c) => c.task.assignee)).toEqual(['dd'])
  // bot 的话上没有“转成任务”。
  const bot = /data-from="[^"]*"/.exec((await w.get(`/ui/chats/${C.replied}`)).html)
  expect(bot).toBeDefined()
  expect((await w.get(`/ui/chats/${C.replied}`)).html).not.toContain('/task?n=2"')
  expect((await w.get(`/ui/chats/${C.replied}`)).html).toContain('/forward?n=2"')
})

test('转成任务放不下：说明原因，选的几句还选着', async () => {
  const id = C.replied
  for (const to of ['aa', 'bb', 'cc', 'dd'])
    await act(id, `/ui/chats/${id}/messages`, { _to: to, _text: '长'.repeat(1300) })
  const v = w.chat.view(id)
  const long = v.ok
    ? v.data.messages
        .filter((m) => m.from === 'owner' && m.text.length > 1000)
        .map((m) => String(m.n))
    : []
  expect(long.length).toBeGreaterThan(2)
  await w.get(`/ui/chats/${id}/task`)
  const r = await w.post(`/ui/chats/${id}/task`, { _msgs: long, _to: 'aa' })
  expect(r.status).toBeGreaterThanOrEqual(400)
  expect(r.html).toContain('data-problems')
  expect(r.html.match(/checked=""/g)?.length).toBe(long.length)
  expect(w.cardsOf(id)).toEqual([])
})

test('转给别的 bot：带外部内容的只能给能读的', async () => {
  const path = `/ui/chats/${C.external}/forward`
  await w.get(`${path}?n=2`)
  const no = await w.post(path, { _msgs: '2', _to: 'aa', _text: '核一下' })
  expect(no.status).toBeGreaterThanOrEqual(400)
  // 选的、写的都还在。
  expect(no.html).toContain('核一下')
  expect(no.html).toMatch(/checked=""[^>]*value="2"|value="2"[^>]*checked=""/)
  expect((await w.post(path, { _msgs: '2', _to: 'bb', _text: '核一下' })).status).toBe(303)
  expect(await chatText(C.external)).toContain('附了上面 1 句')
})

test('删除：真的没了，任务还在', async () => {
  const id = task(C.approval)
  const r = await act(C.approval, `/ui/chats/${C.approval}/remove`)
  expect([r.status, r.location]).toEqual([303, '/ui/chats'])
  expect((await w.get(`/ui/chats/${C.approval}`)).status).toBe(404)
  // 任务没有跟着删：还能去点头。
  expect(await w.fake.notes.add(id, { text: '还在', key: 'k-after-remove' })).toMatchObject({
    ok: true,
  })
})

describe('任务卡片', () => {
  test('同意，附一句；点过的写在卡上', async () => {
    const none = await act(C.approval, card(C.approval, 'approval'), { _decision: 'x' })
    expect(none.status).toBe(400)
    const r = await act(C.approval, card(C.approval, 'approval'), {
      _decision: 'agreed',
      _note: '晚上再发',
    })
    expect(r.status).toBe(303)
    expect(w.cardsOf(C.approval)[0]?.approvals[0]).toMatchObject({
      state: 'agreed',
      note: '晚上再发',
    })
    const text = await chatText(C.approval)
    expect(text).toContain('点过头的事（1 件）')
    expect(text).not.toContain('要同意请点上面的卡片')
    // 它还没回来取结论，不能写成正在做。
    expect(text).toContain('进行中 · 等它来取')
    expect(await page(`/ui/tasks/${task(C.approval)}`)).toContain('进行中 · 等它来取')
  })
  test('不同意', async () => {
    await act(C.approval, card(C.approval, 'approval'), { _decision: 'declined' })
    expect(w.cardsOf(C.approval)[0]?.approvals[0]?.state).toBe('declined')
  })
  test('点的时候它刚断开：说清楚，不再给按钮', async () => {
    await w.get(`/ui/chats/${C.approval}`)
    await w.fake.bot.disconnect('aa')
    const r = await w.post(card(C.approval, 'approval'), { _decision: 'agreed' })
    expect(r.status).toBeGreaterThanOrEqual(400)
    expect(textOf(r.html)).toContain('它已经断开，这一次不用点了')
    expect(r.html).not.toContain('name="_decision"')
  })
  test('补一句；写得太长时字还在', async () => {
    expect(
      (await act(C.dispatched, card(C.dispatched, 'notes'), { _text: '再加上周的' })).status,
    ).toBe(303)
    expect(await chatText(C.dispatched)).toContain('再加上周的')
    const long = '长'.repeat(2001)
    const r = await act(C.dispatched, card(C.dispatched, 'notes'), { _text: long })
    expect(r.status).toBeGreaterThanOrEqual(400)
    expect(r.html).toContain(long)
  })
  test('改派：没选人不改；选了照交，在做的要先确认停下', async () => {
    const path = card(C.dispatched, 'handoff')
    expect((await act(C.dispatched, path)).status).toBe(400)
    expect(w.calls).toEqual([])
    await act(C.dispatched, path, { _to: 'bb', _stopped: 'yes' })
    expect(w.calls[0]).toMatchObject({
      what: 'handoff',
      body: { to: 'bb', stop_confirmed: true, seen_claim_id: expect.any(String) },
    })
  })
  test('停', async () => {
    await act(C.dispatched, card(C.dispatched, 'cancel'))
    expect(w.calls).toEqual([{ what: 'cancel', id: task(C.dispatched) }])
  })
  test('签收；退回要写原因', async () => {
    const no = await act(C.submitted, card(C.submitted, 'return'))
    expect(no.status).toBe(400)
    expect(textOf(no.html)).toContain('退回要写一句原因')
    await act(C.submitted, card(C.submitted, 'accept'))
    await act(C.submitted, card(C.submitted, 'return'), { _note: '短一点' })
    expect(w.calls.map((c) => [c.what, (c.body as { reason?: string }).reason])).toEqual([
      ['accept', undefined],
      ['return', '短一点'],
    ])
  })
  test('回答它的提问：点选项或自己写', async () => {
    w.patches.set(task(C.dispatched), QUESTION)
    const path = card(C.dispatched, 'reply')
    await act(C.dispatched, path, { _option: '1' })
    await act(C.dispatched, path, { _text: '两张都看' })
    expect(w.calls.map((c) => c.body)).toEqual([
      { block_seq: 7, text: '订单表' },
      { block_seq: 7, text: '两张都看' },
    ])
  })
  test('不是这段对话里的任务，不能从这里动', async () => {
    const r = await w.post(
      `/ui/chats/${C.approval}/cards/${task(C.dispatched)}/cancel`,
      {},
      { handmade: true },
    )
    expect(r.status).toBe(404)
    expect(w.calls).toEqual([])
  })
  test('带外部内容的任务：它写的都收着', async () => {
    w.outside.add(task(C.approval))
    const { html } = await w.get(`/ui/chats/${C.approval}`)
    expect(html).toContain('data-external="true"')
  })
  test('有重要动作的结果写明是哪一件、为什么', async () => {
    const text = await chatText(C.concerns)
    for (const c of w.cardsOf(C.concerns)) expect(c.concerns.length).toBeGreaterThan(0)
    for (const why of [
      '没有事先点头，它就做了',
      '你没有同意，它还是做了',
      '它说没有做要你点头的事',
    ])
      expect(text).toContain(why)
    // 任务页同一份，说法一样。
    expect(await page(`/ui/tasks/${task(C.concerns)}`)).toContain('没有事先点头，它就做了')
  })
  test('任务页同样能点头、补一句、换人、停', async () => {
    const { html } = await w.get(`/ui/tasks/${task(C.approval)}`)
    for (const what of ['approval', 'notes', 'handoff', 'cancel'])
      expect(html).toContain(`action="/ui/tasks/${task(C.approval)}/${what}`)
  })
})

describe('总入口', () => {
  const save = '/ui/projects/demo-blog/entry'
  test('原来写着别的：保存旁边写明会换掉；保存后没有了', async () => {
    expect(await page('/ui/projects/demo-blog')).toContain('保存后会换掉项目文件里原来写的')
    expect(await page('/ui/projects/demo-site')).not.toContain('保存后会换掉')
    const r = await w.post(save, { role: R.entry, send_to: ['aa', 'bb'] })
    expect(r.status).toBe(303)
    const now = await w.fake.entry.setting(W.leftover)
    expect(now).toMatchObject({ role: R.entry, can_send_to: ['aa', 'bb'] })
    expect(await page('/ui/projects/demo-blog')).not.toContain('保存后会换掉')
  })
  test('没选谁：不保存，说明原因，选的都还在', async () => {
    await w.get('/ui/projects/demo-blog')
    const r = await w.post(save, { role: '', send_to: 'bb' })
    expect(r.status).toBe(400)
    expect(textOf(r.html)).toContain('请先选谁当总入口')
    expect(r.html).toMatch(/checked=""[^>]*value="bb"|value="bb"[^>]*checked=""/)
  })
  test('不设了', async () => {
    await w.get('/ui/projects/demo-app')
    expect((await w.post('/ui/projects/demo-app/entry/remove')).status).toBe(303)
    expect(await w.fake.entry.setting(W.entry)).toBeNull()
    expect(await page('/ui/chats?workspace=ws%2Fdemo-app')).toContain('这个项目还没有总入口')
  })
})

test('现在线上的导航没有变：没有“对话”，手机底栏仍是四项，地址打不开', async () => {
  expect(tabsOf((await w.get('/ui/chats')).html).map((t) => t.label)).toContain('对话')
  const u = await uiEnv()
  try {
    const { status, html } = await u.get('/ui/board')
    expect(status).toBe(200)
    expect(html).not.toContain('/ui/chats')
    expect(tabsOf(html).map((t) => t.label)).toEqual(['看板', '项目', '知识', 'bot'])
    expect((await u.get('/ui/chats')).status).toBe(404)
  } finally {
    await u.cleanup()
  }
})
