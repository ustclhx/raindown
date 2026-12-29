import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import {
  CHAT_CLAIM_MINUTES,
  CHAT_OVERDUE_MINUTES,
  openDatabase,
  raindownPaths,
} from '@raindown/core'
import { type ChatHub, chatHub, WS } from './chat-hub-rig.ts'
import { said, sayTo, setEntryOn } from './hub-browser.ts'
import { cleanRoots, roleSecret } from './roles-fixtures.ts'
import { currentOf, navOf, tabsOf } from './shell-html.ts'

/**
 * 对话在用起来的中枢里真的接上了（add-conversation 7.1、7.3）：清扫、等你的数、只能在网页上点的几样，
 * 各走一遍。单项规则另有各自的测试，这里只看接没接上。
 */

setDefaultTimeout(60_000)
const roots: string[] = []
let c: ChatHub
const start = async () => {
  c = await chatHub(roots)
  return c
}
afterEach(async () => {
  await c?.stop()
  cleanRoots(roots)
})
const MIN = 60_000
const SWEEP = 30_000
/** 导航上"等你"的数，看板里要和它一样。 */
async function waiting() {
  const { html } = await c.web.get('/ui/board')
  const nav = [...html.matchAll(/等你 <\/span>(\d+)/g)].map((m) => Number(m[1]))
  const group = Number(/data-group="waiting_you" data-count="(\d+)"/.exec(html)?.[1] ?? 0)
  expect(new Set(nav.length === 0 ? [0] : nav)).toEqual(new Set([group]))
  return { count: group, html }
}
const chatEvents = async (type: string) => (await c.h.events()).filter((e) => e.type === type)

test('没人来取满 15 分钟：清扫开出提醒，看板和导航按轮次算；来取走就都没了，旧工具里看不到说了什么', async () => {
  await start()
  const secretWords = '这句话只给它看'
  // 两个对话：同一个人、同一句话，算两件。
  const one = await sayTo(c.web, { workspace: WS, to: 'aa', text: secretWords })
  const two = await sayTo(c.web, { workspace: WS, to: 'aa', text: secretWords })
  expect(one).not.toBe(two)
  await c.rx.nth('aa', 1)
  await c.h.clock.advance(CHAT_OVERDUE_MINUTES * MIN - SWEEP)
  expect((await waiting()).count).toBe(0)
  expect(await chatEvents('inbox.item_created')).toEqual([])
  await c.h.clock.advance(2 * SWEEP)
  const items = await chatEvents('inbox.item_created')
  expect(items.map((e) => e.payload.source)).toEqual(['chat', 'chat'])
  const now = await waiting()
  expect(now.count).toBe(2)
  for (const id of [one, two]) expect(now.html).toContain(`/ui/chats/${id}`)
  // 再扫几轮不重复提醒。
  await c.h.clock.advance(4 * SWEEP)
  expect(await chatEvents('inbox.item_created')).toHaveLength(2)

  // 没绑定角色的旧工具能读的：列表、收件箱、日报、简报。
  const seqs = (await c.h.events()).map((e) => `/v1/events/${e.seq}`)
  for (const path of ['/v1/tasks?limit=50', '/v1/inbox', '/v1/reports/daily', ...seqs]) {
    const r = await c.h.call('GET', path, c.h.userToken)
    expect([path, JSON.stringify(r.body).includes(secretWords)]).toEqual([path, false])
  }
  const inbox = await c.h.call('GET', '/v1/inbox', c.h.userToken)
  expect(JSON.stringify(inbox.body)).toContain('还没来取你的话')

  for (const n of [1, 2]) {
    const pack = await c.next('aa')
    expect(pack.kind).toBe('chat')
    expect((await waiting()).count).toBe(2 - n)
    c.ok(await c.report('aa', pack, { status: 'reply', summary: '看过了' }))
  }
  expect((await chatEvents('inbox.item_closed')).length).toBe(2)
})

test('导航里没有对话；手机和桌面都能从看板的卡片打开原来的对话，照常接着说', async () => {
  await start()
  const chat = await sayTo(c.web, { workspace: WS, to: 'aa', text: '在吗' })
  await c.h.clock.advance(CHAT_OVERDUE_MINUTES * MIN + SWEEP)
  const board = await c.web.get('/ui/board')
  // 侧栏和底部栏是同一页里的两份导航：都没有对话，正文里的卡片两边共用。
  expect(navOf(board.html).map((n) => n.label)).not.toContain('对话')
  expect(tabsOf(board.html).map((n) => n.label)).toEqual(['看板', '项目', '知识', 'bot'])
  const main = board.html.slice(board.html.indexOf('<main'))
  expect(main).toContain(`href="/ui/chats/${chat}`)
  const opened = await c.web.get(`/ui/chats/${chat}`)
  expect(said(opened.html)).toContain('在吗')
  expect(currentOf(opened.html)).toEqual(['看板'])
  await sayTo(c.web, { workspace: WS, to: 'aa', text: '再问一句', chat_id: chat })
  expect(said((await c.web.get(`/ui/chats/${chat}`)).html)).toContain('再问一句')
})

test('取走以后没回：不用打开页面，清扫自己记作废，页面写明，再回的不收', async () => {
  await start()
  const chat = await sayTo(c.web, { workspace: WS, to: 'aa', text: '在吗' })
  const pack = await c.next('aa')
  await c.h.clock.advance(CHAT_CLAIM_MINUTES * MIN - SWEEP)
  expect(await chatEvents('chat.ended')).toEqual([])
  await c.h.clock.advance(2 * SWEEP)
  expect((await chatEvents('chat.ended')).map((e) => [e.actor, e.payload.how])).toEqual([
    ['hub', 'expired'],
  ])
  const late = await c.report('aa', pack, { status: 'reply', summary: '迟到的回话' })
  expect(late.status).toBeGreaterThanOrEqual(400)
  const { html } = await c.web.get(`/ui/chats/${chat}`)
  expect(html).not.toContain('迟到的回话')
  expect(said(html)).toContain('再问一次')
})

test('删掉的正文当时没清完：清扫接着清，清完库文件里一处不剩；停机不等人', async () => {
  await start()
  const words = '删掉以后不能还在的一句话'
  const chat = await sayTo(c.web, { workspace: WS, to: 'aa', text: words })
  const path = raindownPaths(c.h.home).ledgerDb
  const left = async () => {
    const files = await Promise.all(
      [path, `${path}-wal`].map(async (f) => {
        const file = Bun.file(f)
        return (await file.exists()) ? Buffer.from(await file.arrayBuffer()) : Buffer.alloc(0)
      }),
    )
    return files.some((b) => b.includes(Buffer.from(words)))
  }
  expect(await left()).toBe(true)
  // 另一个连接正读着，预写日志收不掉。
  const other = await openDatabase(path)
  other.exec('BEGIN')
  other.prepare('SELECT count(*) FROM events').get()
  try {
    const gone = await c.press(`/ui/chats/${chat}`, `/ui/chats/${chat}/remove`)
    expect(gone.location).toBe('/ui/chats?removed=cleaning')
    await c.h.clock.advance(SWEEP)
    expect(await left()).toBe(true)
  } finally {
    other.exec('ROLLBACK')
    other.close()
  }
  await c.h.clock.advance(SWEEP)
  expect(await left()).toBe(false)
  const at = performance.now()
  await c.h.stop()
  expect(performance.now() - at).toBeLessThan(10_000)
})

test('没先点头就做了重要的事：只有网页上看着原因能签；命令行、接口、角色、平台、对话里打字都不行', async () => {
  await start()
  const chat = await sayTo(c.web, { workspace: WS, to: 'aa', text: '把新版发出去' })
  const pack = await c.next('aa')
  c.ok(await c.report('aa', pack, { status: 'start', summary: '发新版' }))
  const [id] = (await c.created()) as [string]
  const work = await c.take('aa', id)
  const did = [{ action: 'publish', target: 'demo-app', detail: '构建 a82f' }]
  const sent = c.ok(
    await c.report('aa', work, {
      status: 'ready',
      summary: '发好了',
      fields: { output: '见发布记录' },
      did,
    }),
  )
  const { submission_id } = sent.submission
  const status = async () => (await c.show(id)).task.status
  expect(await status()).toBe('verifying')
  expect((await waiting()).count).toBe(1)

  // 命令行和接口：告诉他去哪一页签。
  const cli = await c.h.cli.request('tasks-accept', { submission_id }, { id })
  expect([cli.ok, cli.ok ? '' : cli.error.code]).toEqual([false, 'use_task_page'])
  if (!cli.ok) expect(cli.error.message).toContain(`/ui/tasks/${id}`)
  // 自己在请求里写"在网页上"也不算。
  const forged = await c.h.call('POST', `/v1/tasks/${id}/accept`, c.h.userToken, {
    submission_id,
    on_page: true,
  })
  expect(forged.status).toBeGreaterThanOrEqual(400)
  // 角色自己的凭据。
  for (const n of [1, 2])
    expect(
      (await c.h.call('POST', `/v1/tasks/${id}/accept`, roleSecret(n), { submission_id })).status,
    ).toBeGreaterThanOrEqual(400)
  // 平台签收：这一版不在要去平台上问的里面。
  expect((await c.show(id)).delivery.platform_sign_off).toBeUndefined()
  // 对话里打字说同意，只是又说了一句。
  await sayTo(c.web, { workspace: WS, to: 'aa', text: '同意，通过', chat_id: chat })
  expect(await status()).toBe('verifying')
  // 没登录的、别的网站发来的。
  const accept = `/ui/tasks/${id}/accept`
  const fields = { _submission: submission_id }
  const out = await c.web.post(accept, fields, { handmade: true, cookie: null })
  expect(out.status).not.toBe(303)
  const other = await c.web.post(accept, fields, { handmade: true, origin: 'http://evil.test' })
  expect(other.status).toBe(403)
  expect(await status()).toBe('verifying')

  const page = await c.web.get(`/ui/tasks/${id}`)
  expect(page.html).toContain('没有事先点头，它就做了')
  await c.press(`/ui/tasks/${id}`, accept, { _note: '看过了' })
  expect(await status()).toBe('done')
  expect((await waiting()).count).toBe(0)
})

test('点头和补话：在任务页的表单上点，bot 重新领到结论和补的话，交上来直接完成', async () => {
  await start()
  await sayTo(c.web, { workspace: WS, to: 'aa', text: '把新版发出去' })
  c.ok(await c.report('aa', await c.next('aa'), { status: 'start', summary: '发新版' }))
  const [id] = (await c.created()) as [string]
  const work = await c.take('aa', id)
  const did = [{ action: 'publish', target: 'demo-app', detail: '构建 a82f' }]
  const { approval_id } = c.ok(
    await c.report('aa', work, { status: 'approval', summary: '要发布了', did }),
  )
  expect((await waiting()).count).toBe(1)
  // 命令行里回一句同意不算。
  const asked = (await c.h.events()).findLast((e) => e.type === 'task.blocked')
  const typed = await c.h.cli.request(
    'tasks-reply',
    { block_seq: asked?.seq, text: '同意' },
    { id },
  )
  expect([typed.ok, typed.ok ? '' : typed.error.code]).toEqual([false, 'awaiting_approval'])
  const before = c.rx.count('aa')
  await c.press(`/ui/tasks/${id}`, `/ui/tasks/${id}/approval`, { _decision: 'agreed' })
  await c.rx.nth('aa', before + 1)
  await c.press(`/ui/tasks/${id}`, `/ui/tasks/${id}/notes`, { _text: '发完看一眼首页' })
  const again = await c.take('aa', id)
  expect(again.brief.notes.unread).toEqual(['发完看一眼首页'])
  const ready = {
    status: 'ready',
    summary: '发好了',
    fields: { output: '见发布记录' },
    did: [{ approval_id }],
  }
  const no = await c.report('aa', again, ready)
  expect([no.status, no.body.error.code]).toEqual([409, 'notes_unread'])
  const { seen_note } = no.body.error.details
  // 点头以后又补了话，原来那次同意不算数了：照样要使用者看着原因签。
  c.ok(await c.report('aa', again, { ...ready, seen_note }))
  expect((await c.show(id)).task.status).toBe('verifying')
  await c.press(`/ui/tasks/${id}`, `/ui/tasks/${id}/accept`)
  expect((await c.show(id)).task.status).toBe('done')
})

test('总入口只在设好的项目里能建；设好以后口头交代的对方真的收到通知', async () => {
  await start()
  const ask = (idempotency_key: string) =>
    c.bot('demo-bot', '/v1/delivery-tasks', {
      workspace: WS,
      goal: '补昨天的日报',
      assignee: 'bb',
      idempotency_key,
    })
  const no = await ask('k-1')
  expect([no.status, no.body.error.code]).toEqual([403, 'not_entry'])
  expect(no.body.error.message).toContain('总入口')
  expect(await c.created()).toEqual([])
  await setEntryOn(c.web, WS, 'demo-bot')
  c.ok(await ask('k-1'))
  await c.rx.nth('bb', 1)
  expect(await c.created()).toHaveLength(1)
})
