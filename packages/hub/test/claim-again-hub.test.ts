import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { type FlowLive, flowLive, LIVE_PEOPLE } from './flow-live.ts'
import { hubBrowser } from './hub-browser.ts'
import { type EntryHub, startEntryHub } from './mcp-entry-fixtures.ts'
import { cleanRoots, commitPrincipals, roleRecord, writePrincipal } from './roles-fixtures.ts'
import { FakeClock } from './server-fixtures.ts'
import { startReceiver, type WakeReceiver } from './wake-hub-fixtures.ts'

/**
 * “没来取”的提醒说的要和它真能不能接着交一致（add-flows 6.2e；inbox “没来取写得和做得到的一致”）：每一种都经真的中枢，照提醒写的
 * 真做一次。写着“交了会自动关闭”的，用原来的编号交得上；写着“要重新领取”的，原来的编号交不上，领走才关。
 */

const WS = 'ws/demo'
const CONTINUES = '它要是已经在做，不用管，交了会自动关闭。'
const AGAIN = '它要重新领取才能接着做，领走后这条提醒会自动关闭。'
const roots: string[] = []
const clock = new FakeClock(new Date(2026, 11, 28, 10).getTime())
let rx: WakeReceiver
let h: EntryHub
let f: FlowLive
type Held = Awaited<ReturnType<FlowLive['claim']>>
type Item = { id: string; task_id: string; source: string; body: string }

const fileOf = (id: string, over: object = {}) => ({
  kind: 'automated',
  workspaces: [WS],
  max_active: 20,
  claim_minutes: 10_080,
  wake: { url: rx.url(id), pickup_minutes: 15 },
  ...LIVE_PEOPLE[id],
  ...over,
})
beforeAll(async () => {
  rx = startReceiver()
  const ids = Object.keys(LIVE_PEOPLE)
  h = await startEntryHub(roots, {
    principals: Object.fromEntries(ids.map((id) => [id, fileOf(id)])),
    registry: ids.map((id, i) => roleRecord(i + 1, id, 'automated')),
    hub: { clock },
  })
  commitPrincipals(h.home)
  f = await flowLive({ url: h.hub.url, userToken: h.userToken, people: LIVE_PEOPLE })
}, 60_000)
afterAll(async () => {
  await h?.hub.stop()
  rx?.stop()
  cleanRoots(roots)
})

const ask = (question: string) => ({
  status: 'question',
  summary: question,
  question,
  options: [
    { label: '要', description: '写上' },
    { label: '不要', description: '不写' },
  ],
  recommended: '要',
})
const user = async (path: string, body: object) => f.good(await f.user('POST', path, body))
const picks = async (task: string): Promise<Item[]> =>
  f
    .good(await f.user('GET', '/v1/inbox?state=open'))
    .items.filter((i: Item) => i.source === 'pick' && i.task_id === task)
const answer = async (it: Held) => {
  const { items } = f.good(await f.user('GET', '/v1/inbox?state=open'))
  const item = items.find((i: Item) => i.task_id === it.id && i.source === 'task') as Item
  await user(`/v1/inbox/${item.id}/act`, { action: 'reply', text: '要' })
}
/** 到时间没来取，恰好一条；收件箱和任务页写的是同一句，另一句哪里也没有。 */
async function overdue(task: string, says: string) {
  expect(await picks(task)).toEqual([])
  await clock.advance(16 * 60_000)
  const open = await picks(task)
  expect(open).toHaveLength(1)
  const other = says === AGAIN ? CONTINUES : AGAIN
  for (const text of [
    (open[0] as Item).body,
    (await f.page('/ui/inbox')).text,
    (await f.page(`/ui/tasks/${task}`)).text,
  ]) {
    expect(text).toContain(says)
    expect(text).not.toContain(other)
  }
}
const ready = (it: Held, fields: object = { output: '见共享文档第三节' }, more: object = {}) =>
  f.report(it, {
    status: 'ready',
    summary: '写好了',
    fields,
    ...more,
    ...(it.brief.flow ? { model: LIVE_PEOPLE[it.role]?.model } : {}),
  })
const shown = async (id: string) => f.good(await f.user('GET', `/v1/tasks/${id}`))
/** 新任务，指给 `aa`，已经领了。 */
async function ordinary(over: object = {}): Promise<Held> {
  const body = { goal: '整理对比', workspace: WS, assignee: 'aa', ...over }
  const { task } = await user('/v1/delivery-tasks', body)
  const it = await f.claim('aa')
  expect(it.id).toBe(task.id)
  return it
}
/** 照“要重新领取”做一遍。 */
async function againWorks(it: Held, code: string, fields: object, more: object = {}) {
  const no = await ready(it, fields, more)
  expect([no.body.ok, no.body.error?.code]).toEqual([false, code])
  expect(await picks(it.id)).toHaveLength(1)
  const next = await f.claim(it.role)
  expect(next.id).toBe(it.id)
  expect(next.claim).not.toBe(it.claim)
  expect(await picks(it.id)).toEqual([])
  f.good(await ready(next, fields, more))
}

describe('普通任务：原来的编号还能交，写着不用管', () => {
  const ways: Record<string, () => Promise<Held>> = {
    回答了提问: async () => {
      const it = await ordinary()
      f.good(await f.report(it, ask('标题要不要写日期')))
      await answer(it)
      return it
    },
    退回了结果: async () => {
      const it = await ordinary({ owner_sign_off: true })
      const { submission } = f.good(await ready(it))
      const back = { submission_id: submission.submission_id, reason: '再改改' }
      await user(`/v1/tasks/${it.id}/return`, back)
      return it
    },
    转给了别的角色: async () => {
      const it = await ordinary()
      await user(`/v1/tasks/${it.id}/handoff`, {
        mode: 'reassign',
        to: 'bb',
        seen_claim_id: it.claim,
        stop_confirmed: true,
      })
      return { ...it, role: 'bb', claim: (await shown(it.id)).task.claim.claim_id }
    },
  }
  for (const [what, begin] of Object.entries(ways))
    test(`${what}：原来的编号交得上，提醒跟着关掉`, async () => {
      const it = await begin()
      await overdue(it.id, CONTINUES)
      f.good(await ready(it))
      expect(await picks(it.id)).toEqual([])
    }, 30_000)
})

for (const [what, decision] of Object.entries({ 同意: 'agreed', 不同意: 'declined' }))
  test(`普通任务点了${what}：原来的编号交不上，重新领走才关`, async () => {
    const it = await ordinary()
    const thing = { action: 'publish', target: 'demo-app', detail: '构建 a82f' }
    const asked = { status: 'approval', summary: '要你点头', did: [thing] }
    const { approval_id } = f.good(await f.report(it, asked))
    const web = await hubBrowser(h.hub.url, h.userToken)
    const done = await web.post(
      `/ui/tasks/${it.id}/approval`,
      { _approval: approval_id, _decision: decision },
      { handmade: true },
    )
    expect(done.status).toBe(303)
    await overdue(it.id, AGAIN)
    await againWorks(it, 'awaiting_approval', { output: '见共享文档第三节' }, { did: [] })
  }, 30_000)

test('工作流：回答以后原来的编号交不上，重新领走才关；重名的两个，角色页的链接也分得清', async () => {
  const who = {
    'who.writer.1': 'aa',
    'who.writer.2': 'bb',
    'who.writer.3': 'dd',
    'who.lead.1': 'demo-bot',
    'who.reviewer.1': 'bb',
  }
  const flow = await f.addFlow(WS, 'three-drafts', who, { dd: 'model-d2' })
  for (const id of ['aa', 'bb']) writePrincipal(h.home, id, fileOf(id, { name: '同名' }))
  await f.start(flow, '写一份方案甲')
  await f.claim('dd')
  const held = [await f.claim('aa'), await f.claim('bb')] as const
  for (const it of held) {
    f.good(await f.report(it, ask('要不要包括试用版')))
    await answer(it)
  }
  await overdue(held[0].id, AGAIN)
  expect(await picks(held[1].id)).toHaveLength(1)
  const { html } = await f.page('/ui/inbox')
  const links = [...html.matchAll(/href="\/ui\/roles\/(\w+)#wake"[^>]*>([^<]+)</g)]
  expect(links.map(([, id, text]) => [id, text]).sort()).toEqual([
    ['aa', '同名（aa）的角色页'],
    ['bb', '同名（bb）的角色页'],
  ])
  for (const it of held) await againWorks(it, 'claim_inactive', { plan: '# 稿子', unsure: '没有' })
}, 60_000)
