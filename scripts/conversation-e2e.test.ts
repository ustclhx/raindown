import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type ChatHub, chatHub, WS } from '../packages/hub/test/chat-hub-rig.ts'
import { sayTo, setEntryOn } from '../packages/hub/test/hub-browser.ts'
import { cleanRoots } from '../packages/hub/test/roles-fixtures.ts'

/**
 * 对话从头到尾（add-conversation 7.3）：真的中枢、真的登录和表单、本机接收端真的收到通知，不开模型。
 *
 * 设总入口 → 说一句 → 派两张、两边都收到通知 → 一张问点头 → 同意 → 完成 → 另一张改派 → 补话 → 停；
 * 等点头的时候重启一次。回话记下以后，照页面自己的节奏去取，6 秒之内看得到。
 */

setDefaultTimeout(60_000)
const roots: string[] = []
let c: ChatHub
beforeAll(async () => {
  c = await chatHub(roots)
})
afterAll(async () => {
  await c?.stop()
  cleanRoots(roots)
})

/** 页面多久取一次新的，从页面脚本里读，改了这里跟着变。 */
const EVERY_MS = Number(
  /const EVERY_MS = (\d+)/.exec(
    readFileSync(join(import.meta.dir, '..', 'packages', 'ui', 'src', 'live.ts'), 'utf8'),
  )?.[1],
)
const SEEN_WITHIN_MS = 6000
/** 像页面那样每隔一阵取一次，直到看到这句话；返回从 `from` 起过了多久。 */
async function shownAfter(chat: string, text: string, from: () => number): Promise<number> {
  for (;;) {
    const { status, html } = await c.web.get(`/ui/chats/${chat}/live`)
    expect(status).toBe(200)
    if (html.includes(text)) return performance.now() - from()
    await new Promise((r) => setTimeout(r, EVERY_MS))
  }
}

test('设总入口、说一句、派两张、点头、完成、改派、补话、停，中途重启一次', async () => {
  await setEntryOn(c.web, WS, 'demo-bot')
  const chat = await sayTo(c.web, {
    workspace: WS,
    to: 'demo-bot',
    text: '把新版发出去；另外把上周的反馈整理一下',
  })
  const at = `/ui/chats/${chat}`
  const state = async (id: string) => (await c.show(id)).task.status
  const card = (id: string, action: string) => `${at}/cards/${id}/${action}`

  // 总入口收到通知，来取走，派两张。
  await c.rx.nth('demo-bot', 1)
  const pack = await c.next('demo-bot')
  expect(pack).toMatchObject({ kind: 'entry', project: WS })
  let replied = Number.POSITIVE_INFINITY
  const seen = shownAfter(chat, '两件都派出去了', () => replied)
  // 刚错过一次，要等下一次才取得到，量的是慢的那头。
  await new Promise((r) => setTimeout(r, 200))
  c.ok(
    await c.report('demo-bot', pack, {
      status: 'route',
      summary: '派了两张',
      actions: [
        { op: 'dispatch', msgs: [1], to: 'aa', title: '发新版' },
        { op: 'dispatch', msgs: [1], to: 'bb', title: '整理上周的反馈' },
        { op: 'reply', msgs: [1], text: '两件都派出去了' },
      ],
    }),
  )
  replied = performance.now()
  expect(await seen).toBeLessThanOrEqual(SEEN_WITHIN_MS)
  await Promise.all([c.rx.nth('aa', 1), c.rx.nth('bb', 1)])
  const [release, feedback] = (await c.created()) as [string, string]
  expect((await c.show(release)).task.contract.assignee).toBe('aa')

  // 一张做到要发布，先问；等的时候中枢重启。
  const first = await c.next('aa')
  expect(first.id).toBe(release)
  const did = [{ action: 'publish', target: 'demo-app', detail: '构建 a82f' }]
  const { approval_id } = c.ok(
    await c.report('aa', first, { status: 'approval', summary: '要发布了', did }),
  )
  expect(await state(release)).toBe('blocked')
  await c.restart()
  expect(await state(release)).toBe('blocked')
  const asked = await c.web.get(at)
  for (const words of ['demo-app', '构建 a82f', '两件都派出去了'])
    expect(asked.html).toContain(words)
  await c.press(at, card(release, 'approval'), { _decision: 'agreed', _note: '晚上发也行' })
  await c.rx.nth('aa', 2)
  const again = await c.take('aa', release)
  expect(JSON.stringify(again.brief.approval)).toContain('晚上发也行')
  c.ok(
    await c.report('aa', again, {
      status: 'ready',
      summary: '新版发出去了',
      fields: { output: '见发布记录' },
      did: [{ approval_id }],
    }),
  )
  expect(await state(release)).toBe('done')

  // 另一张改派给 aa，补一句，再停掉。
  await c.press(at, card(feedback, 'handoff'), { _to: 'aa' })
  await c.rx.nth('aa', 3)
  await c.press(at, card(feedback, 'notes'), { _text: '只要台湾的' })
  const held = await c.take('aa', feedback)
  expect(held.brief.notes.unread).toEqual(['只要台湾的'])
  await c.press(at, card(feedback, 'cancel'))
  expect(await state(feedback)).toBe('cancelled')
  const late = await c.report('aa', held, {
    status: 'ready',
    summary: '整理好了',
    fields: { output: '见文档' },
  })
  expect(late.status).toBeGreaterThanOrEqual(400)

  // 全程只在有话给它时通知总入口一次；重启没有补发。
  await c.h.clock.advance(60_000)
  expect([c.rx.count('demo-bot'), c.rx.count('aa'), c.rx.count('bb')]).toEqual([1, 3, 1])
  const { html } = await c.web.get(at)
  for (const [id, how] of [
    [release, 'done'],
    [feedback, 'cancelled'],
  ])
    expect(html).toContain(`data-card="${id}" data-card-state="${how}"`)
  expect((await c.web.get(`/ui/tasks/${release}`)).html).toContain('新版发出去了')
})
