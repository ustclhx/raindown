import { beforeEach, describe, expect, test } from 'bun:test'
import type { SubmissionView } from '@raindown/core'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { TaskReview } from '../src/ui/task-review-view.tsx'
import { CHAT_FAKE, saveEntry } from './chat-fake.ts'
import { CHAT_PAGES, type ChatWorld, chatWorld, OWN, pickAt, QUESTION } from './chat-pages.tsx'
import { problems } from './page-checks.ts'
import { webWordingProblems } from './web-wording.ts'

/**
 * 对话几页（add-conversation 6.1–6.4），对着假实现。提交都从打开过的页面上点出来，不用脚本。
 *
 * | Scenario / 要求 | 测试 |
 * |---|---|
 * | 等着的时候在打字 | `packages/ui/test/live.test.ts`；真浏览器：`bun scripts/ui-walk.ts --typing` |
 * | 不能通知的 bot | “发送前就写明它要自己来取” |
 * | 删除对话 | “删除：真的没了，任务还在”“删除对话” |
 * | 贴了密钥、写得太长 | “没发出去时说明原因，打的字还在；像密钥的不留” |
 * | 只选一句、旧页面上再点 | “转成任务”“页面旧了”“旧页面” |
 * | 换过手的任务 | “换过手的，写的都是实际在做的那个” |
 * | 点头时表单没了、刷新时有填回来的字 | “没送达的字不丢”；`packages/ui/test/live.test.ts` |
 * | 同一次点击交了两种内容 | “同一张表单交两次、内容不一样” |
 * | 外部来的原因 | `chat-external-guard.test.ts` |
 * | 名单里的都离开了项目、旧页面上保存 | “总入口” |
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
/** 下拉里不能选的。 */
const disabled = (html: string) =>
  [...html.matchAll(/<option\b[^>]*>/g)]
    .filter(([tag]) => tag.includes('disabled=""'))
    .map(([tag]) => /value="([^"]*)"/.exec(tag)?.[1] ?? '')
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
    [C.notice_tried, '通知过，还没来取'],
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
  // 不知道通知成没成：不写已发出，也不写没发出去；照样能改发、能停。
  expect(await chatText(C.notice_tried)).not.toMatch(/已发出|没发出去/)
  const tried = (await w.get(`/ui/chats/${C.notice_tried}`)).html
  for (const action of ['move', 'stop'])
    expect(tried).toMatch(new RegExp(`action="[^"]*/turns/[^"/]+/${action}"`))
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

test('总入口派给自己的：卡片和任务页写明是它自己接下转交；派给别人的、后来转给别人的没有这一句', async () => {
  const OWN_TEXT = '自己接下，在它的平台上转交'
  const id = task(C.dispatched)
  expect(await chatText(C.dispatched)).not.toContain(OWN_TEXT)
  w.patches.set(id, OWN)
  expect(await chatText(C.dispatched)).toContain(`总管 ${OWN_TEXT}`)
  expect(await page(`/ui/tasks/${id}`)).toContain(`总管（从一段对话里${OWN_TEXT}）`)
  // 使用者又转给了别人：现在做的不是它了。
  w.patches.set(id, (c) => {
    const own = OWN(c)
    const claim = own.task.claim && { ...own.task.claim, claimant: 'role:cc' }
    return { ...own, task: { ...own.task, claim } }
  })
  expect(await chatText(C.dispatched)).not.toContain(OWN_TEXT)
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
  await w.get(pickAt(w, C.waiting, 'task', 1))
  expect((await w.post(path, { _msgs: '1', _to: 'dd' })).status).toBe(303)
  const text = await chatText(C.waiting)
  expect(text).toContain('其余几句已重新发给 查订单')
  expect(w.cardsOf(C.waiting).map((c) => c.task.assignee)).toEqual(['dd'])
  // bot 的话上没有“转成任务”。
  const bot = /data-from="[^"]*"/.exec((await w.get(`/ui/chats/${C.replied}`)).html)
  expect(bot).toBeDefined()
  expect((await w.get(`/ui/chats/${C.replied}`)).html).not.toContain('/task?n=2&')
  expect((await w.get(`/ui/chats/${C.replied}`)).html).toContain('/forward?n=2&')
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
  await w.get(pickAt(w, id, 'task'))
  const r = await w.post(`/ui/chats/${id}/task`, { _msgs: long, _to: 'aa' })
  expect(r.status).toBeGreaterThanOrEqual(400)
  expect(r.html).toContain('data-problems')
  expect(r.html.match(/checked=""/g)?.length).toBe(long.length)
  expect(w.cardsOf(id)).toEqual([])
})

test('转给别的 bot：带外部内容的只能给能读的', async () => {
  const path = `/ui/chats/${C.external}/forward`
  await w.get(pickAt(w, C.external, 'forward'))
  const no = await w.post(path, { _msgs: '2', _to: 'aa', _text: '核一下' })
  expect(no.status).toBeGreaterThanOrEqual(400)
  // 选的、写的都还在。
  expect(no.html).toContain('核一下')
  expect(no.html).toMatch(/checked=""[^>]*value="2"|value="2"[^>]*checked=""/)
  // 原因写的是名字；选中了外部内容，读不了的不能再选。
  expect(textOf(no.html)).toContain('查订单 不能读，请换一个 bot')
  expect(disabled(no.html)).toEqual(expect.arrayContaining(['aa', 'cc', 'dd']))
  expect(disabled(no.html)).not.toContain('bb')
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

describe('旧页面', () => {
  test('转成任务以后，从旧页面再点：不给选，先看最新的对话和已经建的任务', async () => {
    const old = (await w.get(`/ui/chats/${C.pull}`)).html
    const link = /href="([^"]*\/task\?[^"]*)"/.exec(old)?.[1]?.replaceAll('&amp;', '&') as string
    await w.fake.chat.toTask({
      chat_id: C.pull,
      msgs: [1],
      to: 'aa',
      seen: Number(/seen=(\d+)/.exec(link)?.[1]),
      key: 'other-window',
    })
    for (const path of [
      link,
      link.replace('/task?', '/forward?'),
      `/ui/chats/${C.pull}/task?n=1`,
    ]) {
      const r = await w.get(path)
      expect(r.status).toBe(409)
      expect(r.html).not.toContain('data-form="task"')
      expect(r.html).toContain(`data-card="${task(C.pull)}"`)
      expect(textOf(r.html)).toContain('这个对话刚才有了变化')
    }
    // 看过最新的再点，就能选。
    expect((await w.get(pickAt(w, C.pull, 'task', 1))).status).toBe(200)
  })
  test('填着的时候对话变了又填错：不换成新版本，写的字留着给复制', async () => {
    const path = `/ui/chats/${C.replied}/forward`
    await w.get(pickAt(w, C.replied, 'forward', 2))
    await w.fake.chat.send({
      workspace: W.plain,
      chat_id: C.replied,
      to: 'aa',
      text: '又问',
      key: 'x',
    })
    const r = await w.post(path, { _to: 'cc', _text: '照这个写一段' })
    expect(r.status).toBe(409)
    expect(r.html).not.toContain('data-form="forward"')
    expect(r.html).toContain('data-undelivered')
    expect(textOf(r.html)).toContain('照这个写一段')
  })
})

describe('同一张表单交两次、内容不一样', () => {
  const key = (html: string, form: string) => {
    const at = html.slice(html.indexOf(`data-form="${form}"`))
    return /name="_key" value="([^"]+)"/.exec(at)?.[1] as string
  }
  const SENT = '上一次点的已经送出去了，这次改过的没有送'
  test('发话：改过的字还在，说明上一次发出去了；再点就发得出', async () => {
    const path = `/ui/chats/${C.replied}/messages`
    const k = key((await w.get(`/ui/chats/${C.replied}`)).html, 'send')
    expect((await w.post(path, { _to: 'aa', _text: '第一次', _key: k })).status).toBe(303)
    const r = await w.post(path, { _to: 'aa', _text: '改过的', _key: k })
    expect(r.status).toBe(409)
    expect(textOf(r.html)).toContain(SENT)
    expect(r.html).toContain('改过的</textarea>')
    expect((await w.post(path, { _to: 'aa', _text: '改过的' })).status).toBe(303)
  })
  test('补话', async () => {
    const path = card(C.dispatched, 'notes')
    const k = key((await w.get(`/ui/chats/${C.dispatched}`)).html, 'note')
    await w.post(path, { _text: '第一次', _key: k })
    const r = await w.post(path, { _text: '改过的', _key: k })
    expect(r.status).toBe(409)
    expect(textOf(r.html)).toContain(SENT)
    expect(r.html).toContain('改过的</textarea>')
  })
  test('转给、改发、转成任务：照实说上一次的已经做了', async () => {
    const forward = `/ui/chats/${C.replied}/forward`
    const k = key((await w.get(pickAt(w, C.replied, 'forward', 2))).html, 'forward')
    await w.post(forward, { _msgs: '2', _to: 'cc', _text: '第一次', _key: k })
    const a = await w.post(forward, { _msgs: '2', _to: 'cc', _text: '改过的', _key: k })
    expect(textOf(a.html)).toContain(SENT)
    expect(textOf(a.html)).toContain('改过的')

    const move = `/ui/chats/${C.waiting}/turns/${turnOf(C.waiting)}/move`
    const m = key((await w.get(`/ui/chats/${C.waiting}`)).html, 'move')
    await w.post(move, { _to: 'cc', _key: m })
    expect(textOf((await w.post(move, { _to: 'dd', _key: m })).html)).toContain(SENT)

    const make = `/ui/chats/${C.pull}/task`
    const t = key((await w.get(pickAt(w, C.pull, 'task', 1))).html, 'task')
    await w.post(make, { _msgs: '1', _to: 'aa', _key: t })
    const c = await w.post(make, { _msgs: '1', _to: 'dd', _key: t })
    expect(textOf(c.html)).toContain(SENT)
    expect(w.cardsOf(C.pull)).toHaveLength(1)
  })
})

describe('换过手的，写的都是实际在做的那个', () => {
  const HANDED = '写文案'
  const form = (html: string) =>
    /<form[^>]*data-form="handoff"[\s\S]*?<\/form>/.exec(html)?.[0] ?? ''
  const offers = (html: string) =>
    [...form(html).matchAll(/<option\b[^>]*value="([^"]*)"/g)].map((m) => m[1]).filter(Boolean)

  test('转给别人：卡片、改派列表、停手确认、没看到都是新的那个；指派没变', async () => {
    const id = task(C.dispatched)
    await w.fake.owner.handOff(id, 'cc')
    expect(w.cardsOf(C.dispatched)[0]?.task).toMatchObject({
      assignee: 'aa',
      claim: { claimant: 'role:cc' },
    })
    const { html } = await w.get(`/ui/chats/${C.dispatched}`)
    const text = textOf(html.slice(html.indexOf(`data-card="${id}"`)))
    expect(text).toContain(`我已确认 ${HANDED} 停下了`)
    expect(text).toContain(`（${HANDED} 还没来领）`)
    expect(offers(html)).toContain('aa')
    expect(offers(html)).not.toContain('cc')
    // 任务页同一处算。
    expect(await page(`/ui/tasks/${id}`)).toContain(`（${HANDED} 还没来领）`)
    // 带回去的领取编号就是要停的那一个的。
    expect((await act(C.dispatched, card(C.dispatched, 'handoff'), { _to: 'aa' })).status).toBe(409)
    const ok = await act(C.dispatched, card(C.dispatched, 'handoff'), {
      _to: 'aa',
      _stopped: 'yes',
    })
    expect(ok.status).toBe(303)
    expect(w.cardsOf(C.dispatched)[0]?.task.claim?.claimant).toBe('role:aa')
  })
  test('到时间没交：是最后领它的那个', async () => {
    const id = task(C.dispatched)
    await w.fake.owner.handOff(id, 'cc')
    await w.fake.bot.expire(id)
    const { html } = await w.get(`/ui/chats/${C.dispatched}`)
    expect(textOf(html)).toContain(`我已确认 ${HANDED} 停下了`)
    expect(offers(html)).toContain('aa')
    expect(offers(html)).not.toContain('cc')
    // 任务页从全部领取里找最后一次，说的是同一个。
    expect(await page(`/ui/tasks/${id}`)).toContain(`（${HANDED} 还没来领）`)
  })
  test('你自己接管了：写你本人，不用确认谁停下，不写谁没看到', async () => {
    const id = task(C.dispatched)
    await w.takeover(id)
    const { html } = await w.get(`/ui/chats/${C.dispatched}`)
    const text = textOf(html.slice(html.indexOf(`data-card="${id}"`)))
    expect(text).toContain('你本人')
    expect(text).toContain('你接手了')
    expect(text).not.toContain('还没来领')
    expect(form(html)).not.toContain('_stopped')
    expect(offers(html)).toContain('aa')
  })
})

test('等你签收的结果，“没同意还是做了”写在看板和任务页共用的那一块里', async () => {
  const html = renderToStaticMarkup(
    createElement(TaskReview, {
      model: await w.taskModel(task(C.concerns, 1)),
      sub: w.cardsOf(C.concerns)[1]?.submission as SubmissionView,
    }),
  )
  expect(textOf(html)).toContain('你没有同意，它还是做了')
  // 任务页只写一遍。
  const text = await page(`/ui/tasks/${task(C.concerns, 1)}`)
  expect(text.split('你没有同意，它还是做了')).toHaveLength(2)
  // 没有来源的老任务没有这一项，一个字不多。
  const { talk: _, ...plain } = await w.taskModel(task(C.concerns, 1))
  expect(
    renderToStaticMarkup(
      createElement(TaskReview, {
        model: plain,
        sub: w.cardsOf(C.concerns)[1]?.submission as SubmissionView,
      }),
    ),
  ).not.toContain('concerns')
})

describe('没送达的字不丢', () => {
  const lost = async (r: { html: string }) =>
    /data-undelivered[^>]*>([\s\S]*?)<\/pre>/.exec(r.html)?.[1]
  test('补话时刚好满了：表单没了，字留着给复制', async () => {
    await w.get(`/ui/chats/${C.dispatched}`)
    for (let i = 0; i < 9; i++)
      await w.fake.notes.add(task(C.dispatched), { text: `第 ${i}`, key: `n-${i}` })
    const r = await w.post(card(C.dispatched, 'notes'), { _text: '标题要改短' })
    expect(r.status).toBeGreaterThanOrEqual(400)
    expect(await lost(r)).toBe('标题要改短')
    expect(r.html).not.toContain('标题要改短</textarea>')
  })
  test('点头时断开了：附的话留着；换了一张卡也不套上去', async () => {
    await w.get(`/ui/chats/${C.approval}`)
    await w.fake.bot.disconnect('aa')
    const fields = { _decision: 'agreed', _note: '晚上八点以后再发' }
    const r = await w.post(card(C.approval, 'approval'), fields)
    expect(await lost(r)).toBe('晚上八点以后再发')
    // 又问了一件别的。
    await w.fake.bot.reconnect('aa')
    await w.fake.owner.handOff(task(C.approval), 'cc')
    await w.fake.bot.startTask(task(C.approval))
    await w.fake.bot.ask(
      task(C.approval),
      { action: 'pay', target: '服务商', detail: '100 元' },
      'other',
    )
    const again = await w.post(card(C.approval, 'approval'), fields)
    expect(again.html).toContain('服务商')
    expect(again.html).not.toContain('晚上八点以后再发</textarea>')
    expect(await lost(again)).toBe('晚上八点以后再发')
  })
  test('结果换了一版：退回时写的留着，不填到新的结果上', async () => {
    await w.get(`/ui/chats/${C.submitted}`)
    const path = card(C.submitted, 'return')
    const sub = w.cardsOf(C.submitted)[0]?.submission?.submission_id as string
    w.reject.next = 'stale_submission'
    w.patches.set(task(C.submitted), (c) => ({
      ...c,
      submission: c.submission && { ...c.submission, submission_id: 's-other' },
    }))
    const r = await w.post(path, { _submission: sub, _note: '第二段删掉' })
    expect(await lost(r)).toBe('第二段删掉')
    expect(r.html).not.toContain('第二段删掉</textarea>')
  })
  test('对话已经删了：发的话还能复制；像密钥的不留', async () => {
    await w.get(`/ui/chats/${C.replied}`)
    w.fake.chat.remove(C.replied)
    const path = `/ui/chats/${C.replied}/messages`
    const r = await w.post(path, { _to: 'aa', _text: '接着上面说' })
    expect(r.status).toBe(404)
    expect(await lost(r)).toBe('接着上面说')
    const secret = ['sk', 'ant', 'api03', 'Ab1'.repeat(20)].join('-')
    const s = await w.post(path, { _to: 'aa', _text: secret })
    expect(await lost(s)).toBeUndefined()
    expect(s.html).not.toContain(secret)
  })
  test('补话已经收不下，写的又像密钥：不写回页面', async () => {
    await w.get(`/ui/chats/${C.submitted}`)
    const secret = ['sk', 'ant', 'api03', 'Ab1'.repeat(20)].join('-')
    const r = await w.post(card(C.submitted, 'notes'), { _text: secret }, { handmade: true })
    expect(r.html).not.toContain(secret)
    expect(await lost(r)).toBeUndefined()
  })
  test('服务端填回去的字带着标记，自动刷新才认得出', async () => {
    const r = await act(C.dispatched, card(C.dispatched, 'notes'), { _text: '长'.repeat(2001) })
    expect(r.html).toMatch(/data-form="note" data-draft=""/)
    expect((await w.get(`/ui/chats/${C.dispatched}`)).html).not.toContain('data-draft')
  })
})

describe('别的表单里没处理的草稿', () => {
  const lostOf = (html: string) =>
    [...html.matchAll(/data-undelivered[^>]*>([\s\S]*?)<\/pre>/g)].map((m) => m[1])
  const formOf = (html: string, kind: string, nth = 0) =>
    [...html.matchAll(new RegExp(`<form[^>]*data-form="${kind}"[\\s\\S]*?</form>`, 'g'))][
      nth
    ]?.[0] ?? ''
  /** 页面脚本会带上的：写了字的、选了人的别的表单，和页首没送达的（`packages/ui/src/drafts.ts`）。 */
  const carry = (html: string, but: string, typed: Record<string, string> = {}) =>
    JSON.stringify([
      ...[...html.matchAll(/<form\b[^>]*data-keep="([^"]*)"[^>]*>([\s\S]*?)<\/form>/g)].flatMap(
        ([, name = '', body = '']) => {
          const text = typed[name] ?? /<textarea[^>]*>([\s\S]*?)<\/textarea>/.exec(body)?.[1] ?? ''
          const field = /<textarea[^>]*name="([^"]+)"/.exec(body)?.[1] ?? '_text'
          return name === but || text === '' ? [] : [{ form: name, fields: { [field]: text } }]
        },
      ),
      ...lostOf(html).map((text) => ({ form: 'lost', fields: { text } })),
    ])
  const send = (_drafts: string, _text: string, to = 'cc') =>
    w.post(
      `/ui/chats/${C.dispatched}/messages`,
      { _to: to, _text, _drafts, _key: `k-${_text.length}` },
      { handmade: true },
    )

  test('补话被拒以后，底部发的又被拒：两份都在，补话还在它自己的卡上', async () => {
    const note = '补'.repeat(2001)
    const one = await act(C.dispatched, card(C.dispatched, 'notes'), { _text: note })
    expect(formOf(one.html, 'note')).toContain(note)
    const two = await send(carry(one.html, 'send'), ' ')
    expect(two.status).toBe(400)
    expect(formOf(two.html, 'note')).toContain(note)
    expect(formOf(two.html, 'note')).toContain('data-draft')
    // 只在原来那张卡上，别的卡没有套上去。
    expect(two.html.split(note)).toHaveLength(2)
    // 反过来：在卡片上点，输入框里打着的也在，选的人也在。
    const name = `note ${task(C.dispatched)} `
    const three = await w.post(
      card(C.dispatched, 'handoff'),
      {
        _to: '',
        _drafts: JSON.stringify([
          { form: 'send', fields: { _to: 'dd', _text: '底部打到一半' } },
          { form: name, fields: { _text: '补到一半' } },
        ]),
      },
      { handmade: true },
    )
    expect(formOf(three.html, 'send')).toContain('底部打到一半</textarea>')
    expect(selects(three.html)['send _to']).toBe('dd')
    expect(formOf(three.html, 'note')).toContain('补到一半</textarea>')
  })
  test('做成了也带回来；已经送到的不说没送达；没有草稿照常跳回对话', async () => {
    const { html } = await w.get(`/ui/chats/${C.dispatched}`)
    const name = /data-keep="(note [^"]*)"/.exec(html)?.[1] as string
    const ok = await send(carry(html, 'send', { [name]: '还没补上' }), '先发这句')
    expect([ok.status, ok.location]).toEqual([200, null])
    expect(formOf(ok.html, 'note')).toContain('还没补上</textarea>')
    expect(textOf(ok.html)).toContain('先发这句')
    const sent = await send(
      JSON.stringify([{ form: 'lost', fields: { text: '再发一句' } }]),
      '再发一句',
    )
    expect(lostOf(sent.html)).toEqual([])
    expect((await send('[]', '第三次')).status).toBe(303)
  })
  test('原来那张表单没了的放到页首；上次就没送达的接着留，几份都在', async () => {
    const id = task(C.dispatched)
    for (let i = 0; i < 9; i++) await w.fake.notes.add(id, { text: `第 ${i}`, key: `n-${i}` })
    const r = await send(
      JSON.stringify([
        { form: `note ${id} `, fields: { _text: '标题要改短' } },
        { form: `approval ${id} a-old`, fields: { _note: '晚上再发' } },
        { form: 'lost', fields: { text: '更早的一份' } },
      ]),
      ' ',
    )
    expect(lostOf(r.html).toSorted()).toEqual(['晚上再发', '更早的一份', '标题要改短'].toSorted())
    // 对话已经删了，也都还能复制。
    w.fake.chat.remove(C.dispatched)
    expect(lostOf((await send(carry(r.html, 'send'), '最后一句')).html)).toHaveLength(4)
  })
  test('像密钥的一处不留；带来的写法不对也不挡这次提交', async () => {
    const secret = ['sk', 'ant', 'api03', 'Ab1'.repeat(20)].join('-')
    const id = task(C.dispatched)
    const r = await send(
      JSON.stringify([
        { form: `note ${id} `, fields: { _text: secret } },
        { form: 'lost', fields: { text: secret } },
      ]),
      ' ',
    )
    expect(r.html).not.toContain(secret)
    for (const bad of ['{', '{"a":1}', '[{"form":1}]'])
      expect((await send(bad, `照发 ${bad}`)).status).toBe(303)
  })
  test('没有脚本带不了：被拒的页面写明先复制', async () => {
    const says = (html: string) => /<noscript>([\s\S]*?)<\/noscript>/.exec(html)?.[1] ?? ''
    const a = await act(C.dispatched, card(C.dispatched, 'notes'), { _text: '补'.repeat(2001) })
    expect(says(a.html)).toContain('上面那一份请先复制')
    const b = await send('[]', '长'.repeat(2001))
    expect(says(b.html)).toContain('下面那一份请先复制')
    expect(says((await w.get(`/ui/chats/${C.dispatched}`)).html)).toBe('')
  })
})

/** 每个下拉现在选着什么，和浏览器算的一样；`dependsOn` 的照脚本再算一遍。 */
function selects(html: string, script = true): Record<string, string> {
  const out: Record<string, string> = {}
  let nth = 0
  for (const [, attrs = '', body = ''] of html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/g)) {
    const form = /data-form="([^"]*)"/.exec(attrs)?.[1]
    for (const [, own = '', inner = ''] of body.matchAll(
      /<select\b([^>]*)>([\s\S]*?)<\/select>/g,
    )) {
      const name = /\bname="([^"]*)"/.exec(own)?.[1]
      const depends = /data-depends-on="([^"]*)"/.exec(own)?.[1]
      let group: string | undefined
      const options = [...inner.matchAll(/<(optgroup|option)\b([^>]*)>|<\/optgroup>/g)].flatMap(
        ([all, tag, a = '']) => {
          if (tag !== 'option') {
            group = all.startsWith('</') ? undefined : /data-when="([^"]*)"/.exec(a)?.[1]
            return []
          }
          return [
            {
              value: /\bvalue="([^"]*)"/.exec(a)?.[1] ?? '',
              off: a.includes('disabled=""'),
              selected: a.includes('selected=""'),
              group,
            },
          ]
        },
      )
      let now = options.findLast((o) => o.selected) ?? options.find((o) => !o.off)
      if (script && depends !== undefined) {
        const listed = options.filter(
          (o) => o.group === undefined || o.group === out[`${form} ${depends}`],
        )
        if (now && !listed.includes(now)) now = listed.find((o) => !o.off)
      }
      // 每张卡上都有的，按次序分开。
      const key = `${form} ${name}`
      out[key in out ? `${key} ${++nth}` : key] = now?.value ?? ''
    }
  }
  return out
}

describe('不替他换人、换项目', () => {
  const site = '/ui/projects/demo-blog'
  const leave = (who: string, ws?: string) => () => w.fake.bot.leave(who, ws)
  const everyone = ['aa', 'bb', 'cc', 'dd', 'owner', R.entry]
  const empty = (ws?: string) => () => {
    for (const r of everyone) w.fake.bot.leave(r, ws)
  }
  /** 打开哪一页、填什么、交之前什么变得用不了了。 */
  const CASES: Record<
    string,
    { open: () => string; post: () => string; fields: Record<string, string>; gone: () => void }
  > = {
    '新对话：收件的走了': {
      open: () => `/ui/chats?workspace=${W.plain}`,
      post: () => '/ui/chats',
      fields: { workspace: W.plain, _to: `${W.plain}:aa`, _text: '仅本站的退款清单' },
      gone: leave('aa'),
    },
    '新对话：整个项目没人能收了': {
      open: () => `/ui/chats?workspace=${W.plain}`,
      post: () => '/ui/chats',
      fields: { workspace: W.plain, _to: `${W.plain}:aa`, _text: '仅本站的退款清单' },
      gone: empty(W.plain),
    },
    '新对话：选的不是这个项目里的': {
      open: () => `/ui/chats?workspace=${W.plain}`,
      post: () => '/ui/chats',
      fields: { workspace: W.plain, _to: `${W.entry}:aa`, _text: '仅本站的退款清单' },
      gone: () => {},
    },
    '接着说：收件的走了': {
      open: () => `/ui/chats/${C.replied}`,
      post: () => `/ui/chats/${C.replied}/messages`,
      fields: { _to: 'cc', _text: '接着说' },
      gone: leave('cc'),
    },
    转给: {
      open: () => pickAt(w, C.replied, 'forward', 2),
      post: () => `/ui/chats/${C.replied}/forward`,
      fields: { _msgs: '2', _to: 'cc', _text: '照这个写' },
      gone: leave('cc'),
    },
    转成任务: {
      open: () => pickAt(w, C.waiting, 'task', 1),
      post: () => `/ui/chats/${C.waiting}/task`,
      fields: { _msgs: '1', _to: 'cc' },
      gone: leave('cc'),
    },
    改派: {
      open: () => `/ui/chats/${C.dispatched}`,
      post: () => card(C.dispatched, 'handoff'),
      fields: { _to: 'dd', _stopped: 'yes' },
      gone: leave('dd'),
    },
    改发: {
      open: () => `/ui/chats/${C.waiting}`,
      post: () => `/ui/chats/${C.waiting}/turns/${turnOf(C.waiting)}/move`,
      fields: { _to: 'cc' },
      gone: leave('cc'),
    },
    '补话：输入框里原来那个走了': {
      open: () => `/ui/chats/${C.dispatched}`,
      post: () => card(C.dispatched, 'notes'),
      fields: { _text: ' ' },
      gone: leave(R.entry),
    },
    '总入口：选的走了': {
      open: () => site,
      post: () => `${site}/entry`,
      fields: { role: 'dd', scope: 'all', playbook: 'general' },
      gone: leave('dd'),
    },
    '总入口：做法没有了': {
      open: () => site,
      post: () => `${site}/entry`,
      fields: { role: '', scope: 'all', playbook: 'playbook:release' },
      gone: () => void w.playbooks.splice(0, 1),
    },
  }
  for (const [name, c] of Object.entries(CASES))
    test(`${name}：每个选择框是他原来选的，或者空着`, async () => {
      const at = c.post()
      const opened = (await w.get(c.open())).html
      c.gone()
      const r = await w.post(at, c.fields)
      expect(r.status).toBeGreaterThanOrEqual(400)
      for (const script of [true, false]) {
        const before = selects(opened, script)
        const now = selects(r.html, script)
        expect(Object.keys(now).length).toBeGreaterThan(0)
        const swapped = Object.entries(now).filter(([key, value]) => {
          const mine = c.fields[key.split(' ')[1] as string]
          return value !== '' && !value.endsWith(':') && value !== before[key] && value !== mine
        })
        expect(swapped).toEqual([])
      }
    })

  test('新对话：写明为什么空着；原样再交一次也发不出去', async () => {
    const c = CASES['新对话：整个项目没人能收了'] as (typeof CASES)[string]
    await w.get(c.open())
    c.gone()
    const before = w.chat.list().length
    const r = await w.post(c.post(), c.fields)
    expect(textOf(r.html)).toContain('原来选的“演示网站”现在没有能收的 bot，请重新选一个项目')
    expect(r.html).toContain('仅本站的退款清单</textarea>')
    const now = selects(r.html)
    const again = await w.post('/ui/chats', {
      workspace: now['new-chat workspace'] ?? '',
      _to: now['new-chat _to'] ?? '',
      _text: '仅本站的退款清单',
    })
    expect(again.status).toBe(400)
    expect(w.chat.list()).toHaveLength(before)
  })
  test('新对话：收件的走了，写名字请他重新选；所有项目都没人能收，原文在页首能复制', async () => {
    const { fields } = CASES['新对话：收件的走了'] as (typeof CASES)[string]
    await w.get(`/ui/chats?workspace=${W.plain}`)
    w.fake.bot.leave('aa')
    expect(textOf((await w.post('/ui/chats', fields)).html)).toContain(
      '原来选的 查订单 现在选不了，请重新选',
    )
    empty()()
    const r = await w.post('/ui/chats', fields, { handmade: true })
    expect(r.html).not.toContain('data-form="new-chat"')
    expect(/data-undelivered[^>]*>([\s\S]*?)<\/pre>/.exec(r.html)?.[1]).toBe('仅本站的退款清单')
  })
  test('点名打开一个没人能收的项目：空着，不换成别的', async () => {
    empty(W.plain)()
    expect(selects((await w.get(`/ui/chats?workspace=${W.plain}`)).html)).toMatchObject({
      'new-chat workspace': '',
      'new-chat _to': '',
    })
  })
})

test('转给：能选的人跟着勾选变；没有脚本时按新选的更新名单', async () => {
  const path = `/ui/chats/${C.external}/forward`
  // 从自己那句进来：都能选，读不了的写明，并且标着勾上外部内容就选不了。
  const own = (await w.get(pickAt(w, C.external, 'forward', 1))).html
  expect(disabled(own)).toEqual([])
  expect(own.match(/data-off-with="external"/g)).toHaveLength(5)
  expect(own).toMatch(/<input[^>]*data-mark="external"[^>]*value="2"/)
  expect(/<noscript>([\s\S]*?)<\/noscript>/.exec(own)?.[1]).toContain('按选的句子更新名单')
  // 改勾外部那句，点更新：什么都没发，写的字还在，读不了的选不了，原来选的空出来。
  const before = w.chat.view(C.external)
  const r = await w.post(path, { _msgs: '2', _to: 'aa', _text: '核一下', _refresh: 'yes' })
  expect(r.status).toBe(200)
  expect(w.chat.view(C.external)).toEqual(before)
  expect(disabled(r.html)).toEqual(expect.arrayContaining(['aa', 'cc', 'dd']))
  expect(selects(r.html)['forward _to']).toBe('')
  expect(textOf(r.html)).toContain('原来选的 查订单 现在选不了')
  expect(r.html).toContain('核一下</textarea>')
  // 再改回自己那句：又能选了。
  expect(
    disabled((await w.post(path, { _msgs: '1', _to: '', _text: '', _refresh: 'yes' })).html),
  ).toEqual([])
})

describe('删除对话', () => {
  test('写清什么没了、什么还在、备份留多久；天数跟着设置', async () => {
    const text = await chatText(C.approval)
    for (const words of [
      '已经建的任务和补过的话会保留，里面有你的原话',
      '删除前的每日备份约 14 天后才换完',
      '升级时另存的备份要自己删',
      'bot 在自己平台上可能还在跑',
    ])
      expect(text).toContain(words)
    w.setup.backup_keep = 30
    expect(await chatText(C.approval)).toContain('每日备份约 30 天后才换完')
  })
  test('旧副本还没清完：说已经删了、会自己清完，不说找不到', async () => {
    w.fake.disk_busy = true
    const r = await act(C.approval, `/ui/chats/${C.approval}/remove`)
    expect(r.status).toBe(303)
    const { status, html } = await w.get(r.location as string)
    expect(status).toBe(200)
    expect(textOf(html)).toContain('对话已经删了旧的副本还在清理，会自己清完，你不用做什么。')
    expect(html).not.toContain(C.approval)
  })
})

test('列表不逐个对话去读；最近一句来自外部的不露出来', async () => {
  let read = 0
  const { view } = w.chat
  w.chat.view = (...a) => {
    read++
    return view(...a)
  }
  const text = await page('/ui/chats')
  expect(read).toBe(0)
  expect(text).toContain('最近一句来自外部，点开查看')
  expect(text).not.toContain('等了一周才到')
})

describe('先标出接不了的', () => {
  test('转成任务：能读外部内容的选不了', async () => {
    const { html } = await w.get(pickAt(w, C.waiting, 'task', 1))
    expect(disabled(html)).toEqual(['bb'])
  })
  test('改派：只看不改的，能建任务的接不了；带外部内容的，不能读的接不了', async () => {
    const id = task(C.dispatched)
    w.readonly.add(id)
    expect(disabled((await w.get(`/ui/chats/${C.dispatched}`)).html)).toContain('demo-bot')
    w.outside.add(id)
    expect(disabled((await w.get(`/ui/chats/${C.dispatched}`)).html)).toEqual(
      expect.arrayContaining(['demo-bot', 'cc', 'dd']),
    )
  })
  test('没做成的原因用名字，只说这一页能做的', async () => {
    await w.get(pickAt(w, C.waiting, 'task', 1))
    const r = await w.post(`/ui/chats/${C.waiting}/task`, { _msgs: '1', _to: 'bb' })
    const text = textOf(r.html)
    expect(text).toContain('看反馈 能读外部内容，接不了这样的任务，请换一个 bot')
    expect(text).not.toMatch(/加上只读|勾选|自己接手/)
  })
})

test('等点头时断开了：任务页上换手和取消各出一遍', async () => {
  const { html } = await w.get(`/ui/tasks/${task(C.disconnected)}`)
  expect(html.match(/data-section="arrange"/g)).toHaveLength(1)
  // 正在等点头的不在上面，下面照旧有一处。
  expect(
    (await w.get(`/ui/tasks/${task(C.approval)}`)).html.match(/data-section="arrange"/g),
  ).toHaveLength(1)
})

test('同意了还没用的和用掉的分得开', async () => {
  await act(C.approval, card(C.approval, 'approval'), { _decision: 'agreed' })
  expect(await chatText(C.approval)).toContain('已同意，还没用：')
  const id = task(C.approval)
  const approval_id = w.cardsOf(C.approval)[0]?.approvals[0]?.approval_id as string
  await w.fake.bot.startTask(id)
  expect(await w.fake.bot.submit(id, { summary: '发好了', did: [{ approval_id }] })).toMatchObject({
    ok: true,
  })
  const text = await chatText(C.approval)
  expect(text).toContain('已使用：')
  expect(text).not.toContain('已同意，还没用')
})

describe('总入口', () => {
  const set = (can_send_to: string[] | null) =>
    saveEntry(w.fake.entry, W.plain, {
      role: R.entry,
      can_send_to,
      playbook: null,
      paused: false,
    })
  const site = '/ui/projects/demo-site'
  test('名单里的人离开了项目：写明是谁，请重新选；一个都没剩不会变成全部', async () => {
    await set(['cc'])
    w.left.add('cc')
    const text = await page(site)
    expect(text).toContain('名单里的 写文案 已经不在这个项目里')
    const none = await w.post(`${site}/entry`, { role: R.entry, scope: 'some' })
    expect(none.status).toBe(400)
    expect(textOf(none.html)).toContain('一个都没选')
    expect(await w.fake.entry.setting(W.plain)).toMatchObject({ can_send_to: ['cc'] })
    // 明确选了全部才是全部。
    expect((await w.post(`${site}/entry`, { role: R.entry, scope: 'all' })).status).toBe(303)
    expect(await w.fake.entry.setting(W.plain)).toMatchObject({ can_send_to: null })
  })
  test('页面打开之后设置变了：保存、取消都不照做，给最新的', async () => {
    await set(['aa'])
    for (const [path, fields] of [
      [`${site}/entry`, { role: R.entry, scope: 'all' }],
      [`${site}/entry/remove`, {}],
    ] as const) {
      await set(['aa'])
      await w.get(site)
      await set(['aa', 'dd'])
      const r = await w.post(path, fields)
      expect(r.status).toBe(409)
      expect(textOf(r.html)).toContain('总入口的设置刚才变了')
      expect(textOf(r.html)).toContain('改页面')
      expect(await w.fake.entry.setting(W.plain)).toMatchObject({ can_send_to: ['aa', 'dd'] })
    }
  })
  test('存成了但没记进历史：设置照样换掉，页面写明；取消也一样', async () => {
    await set(['aa'])
    await w.get(site)
    w.fake.history_broken = true
    const r = await w.post(`${site}/entry`, { role: R.entry, scope: 'all' })
    expect(r.status).toBe(200)
    expect(textOf(r.html)).toContain('已经生效，但没能记进配置的历史')
    expect(await w.fake.entry.setting(W.plain)).toMatchObject({ can_send_to: null })
    await w.get(site)
    const gone = await w.post(`${site}/entry/remove`, {})
    expect([gone.status, textOf(gone.html).includes('没能记进配置的历史')]).toEqual([200, true])
    expect(await w.fake.entry.setting(W.plain)).toBeNull()
    w.fake.history_broken = false
  })
  test('总入口自己不用选，选了也不算', async () => {
    await w.get(site)
    const r = await w.post(`${site}/entry`, {
      role: R.entry,
      scope: 'some',
      send_to: [R.entry, 'aa'],
    })
    expect(r.status).toBe(303)
    expect(await w.fake.entry.setting(W.plain)).toMatchObject({ can_send_to: ['aa'] })
  })

  const save = '/ui/projects/demo-blog/entry'
  test('原来写着别的：保存旁边写明会换掉；保存后没有了', async () => {
    expect(await page('/ui/projects/demo-blog')).toContain('保存后会换掉项目文件里原来写的')
    expect(await page('/ui/projects/demo-site')).not.toContain('保存后会换掉')
    const r = await w.post(save, { role: R.entry, scope: 'some', send_to: ['aa', 'bb'] })
    expect(r.status).toBe(303)
    const now = await w.fake.entry.setting(W.leftover)
    expect(now).toMatchObject({ role: R.entry, can_send_to: ['aa', 'bb'] })
    expect(await page('/ui/projects/demo-blog')).not.toContain('保存后会换掉')
  })
  test('没选谁：不保存，说明原因，选的都还在', async () => {
    await w.get('/ui/projects/demo-blog')
    const r = await w.post(save, { role: '', scope: 'some', send_to: 'bb' })
    expect(r.status).toBe(400)
    expect(textOf(r.html)).toContain('请先选谁当总入口')
    expect(r.html).toMatch(/checked=""[^>]*value="bb"|value="bb"[^>]*checked=""/)
  })
  test('选按哪页做法派活：存得下、读得回；那页没了写明派不了任务，它仍是总入口', async () => {
    await set(['aa'])
    await w.get(site)
    const r = await w.post(`${site}/entry`, {
      role: R.entry,
      scope: 'all',
      playbook: 'playbook:release',
    })
    expect(r.status).toBe(303)
    expect(await w.fake.entry.setting(W.plain)).toMatchObject({ playbook: 'release' })
    expect(await page(site)).toContain('按什么做发布结果')
    const setting = w.fake.entry.setting
    w.fake.entry.setting = async (ws) => {
      const now = await setting(ws)
      return now === null
        ? null
        : { ...now, playbook: 'gone', problem: { code: 'playbook_unusable', message: '没有了' } }
    }
    const text = await page(site)
    expect(text).toContain('现在派不了任务')
    expect(text).not.toContain('现在不能用')
    expect(text).toContain('原来选的做法现在用不了，请重新选。')
  })
  test('不设了', async () => {
    await w.get('/ui/projects/demo-app')
    expect((await w.post('/ui/projects/demo-app/entry/remove')).status).toBe(303)
    expect(await w.fake.entry.setting(W.entry)).toBeNull()
    expect(await page('/ui/chats?workspace=ws%2Fdemo-app')).toContain('这个项目还没有总入口')
  })
})
