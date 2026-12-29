import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { renderDailyReport, taskShowOp } from '@raindown/core'
import { sweepAwaitPickup, sweepPickupOverdue } from '../src/delivery/pickup-overdue.ts'
import { WS } from './delivery-fixtures.ts'
import { DOER, EDITOR, LEGAL, type NormBench, normBench, SCOUT } from './norm-review-fixtures.ts'
import { boardCards, cardHtml, linksIn, type UiEnv, uiEnv } from './ui-fixtures.ts'
import { visibleText, webWordingProblems } from './web-wording.ts'

/**
 * 规范复核在网页上怎么说（add-playbook-pages P7）：任务、复核、退回都经真实的临时中枢走出来，
 * 每一步打开使用者会看到的那一页。
 */

setDefaultTimeout(60_000)
const envs: NormBench['e'][] = []
afterEach(async () => {
  for (const e of envs.splice(0)) await e.cleanup()
})

const YES = ['做到了', '第二段写了出处'] as const
const NO = ['没做到', '第三段没写出处'] as const
/** 复核角色在夹具里的名字。 */
const ED = '复核 21'

async function web(norms: Record<string, string | null>) {
  const b = await normBench(envs, norms)
  const u: UiEnv = await uiEnv({ base: b.e })
  const page = async (path: string) => {
    const r = await u.get(path)
    expect([path, r.status]).toEqual([path, 200])
    expect([path, webWordingProblems(r.html)]).toEqual([path, []])
    return { html: r.html, text: visibleText(r.html) }
  }
  const task = (id: string) => page(`/ui/tasks/${id}`)
  const card = async (id: string) => visibleText(cardHtml((await page('/ui/board')).html, id))
  /** 退回以后还是原来那次领取接着做。 */
  const again = async (id: string, claim: string) => b.must(await b.submit(DOER, id, claim))
  return { ...b, u, page, task, card, again }
}
/** 签收区里这条规范的结论。 */
const outcomes = (html: string) =>
  [...html.matchAll(/data-norm-outcome="([^"]+)"/g)].map((m) => m[1])
const why = (html: string) => /data-why="([^"]+)"/.exec(html)?.[1]
const links = (html: string) => linksIn(html).map(([href]) => href)
const canSign = (html: string) => html.includes('/accept"')

test('等复核：任务页、看板都写在等谁，不算等你，但可以直接签收；做到了就自动完成', async () => {
  const w = await web({ 'cite-source': 'editor' })
  const { task } = await w.sent()
  const review = w.open(task).editor as string
  const waiting = await w.task(task)
  expect(why(waiting.html)).toBe('review')
  expect(waiting.text).toContain(`现在不用操作：在等 ${ED} 核规范`)
  expect(waiting.text).toContain(`等 ${ED} 核`)
  expect(waiting.text).not.toContain('自动检查中')
  expect(canSign(waiting.html)).toBe(true)
  expect(links(waiting.html)).toContain(`/ui/tasks/${review}`)
  expect(await w.card(task)).toContain(`在等 ${ED} 核规范`)
  expect(await w.inbox()).toEqual([])

  w.must(await w.judge(EDITOR, review, [YES]))
  expect(w.status(task)).toBe('done')
  const done = await w.task(task)
  expect(outcomes(done.html)).toContain('met')
  expect(done.text).toContain(`由 ${ED} 核过，做到了`)
  expect(done.text).toContain('第二段写了出处')
  expect(done.text).toContain('自动完成，没有经过你确认')
  expect(done.html).not.toContain('data-norms-unchecked')
})

test('复核自己的页面：写明核哪张任务、只能由谁核；不能领、不能换人、没核成也不能重试', async () => {
  const w = await web({ 'cite-source': 'editor' })
  const { task } = await w.sent()
  const review = w.open(task).editor as string
  const forms = (html: string) =>
    ['claim', 'handoff', 'retry', 'accept'].filter((a) => html.includes(`${review}/${a}"`))
  const open = await w.task(review)
  expect(open.text).toContain('这是一张规范复核，交了就自动结束，无需签收')
  expect(open.text).toMatch(/核的是 *这张任务 *的第 *1 *份结果单/)
  expect(open.text).toMatch(new RegExp(`只能由[^。]*${ED}[^。]*。`))
  expect(links(open.html)).toContain(`/ui/tasks/${task}`)
  expect(forms(open.html)).toEqual([])
  const claimed = await w.claim(EDITOR, review)
  expect(forms((await w.task(review)).html)).toEqual([])
  w.must(
    await w.report(EDITOR, review, claimed, {
      status: 'failed',
      summary: '打不开',
      reason: '原文打不开',
    }),
  )
  const failed = await w.task(review)
  expect(forms(failed.html)).toEqual([])
  expect(failed.html).toContain('data-no-retry')
  expect(failed.text).toMatch(/这张不能重试，要不要通过由你在 *原任务 *里定/)
  const back = await w.task(task)
  expect(links(back.html)).toContain(`/ui/tasks/${review}`)
  expect(back.text).toContain('原文打不开')
})

test('没做到：自动退回，写明哪条、谁核的、为什么；重交后旧结论跟着旧的那份；两次以后等你', async () => {
  const w = await web({ 'cite-source': 'editor' })
  const { task, claim_id } = await w.sent()
  w.must(await w.judge(EDITOR, w.open(task).editor as string, [NO]))
  expect(w.status(task)).toBe('running')
  const back = await w.task(task)
  expect(back.html).toContain('data-decision="returned-by-norms"')
  expect(back.html).toContain('data-returned-norm="norms/cite-source"')
  expect(back.text).toContain('有规范没做到，自动退回给做的人改')
  expect(back.text).toContain('第三段没写出处')
  expect(back.text).not.toContain('你退回')
  expect(await w.inbox()).toEqual([])

  await w.again(task, claim_id)
  const second = await w.task(task)
  expect(why(second.html)).toBe('review')
  expect(second.html).toContain('data-returned-norm="norms/cite-source"')
  w.must(await w.judge(EDITOR, w.open(task).editor as string, [NO]))
  await w.again(task, claim_id)
  w.must(await w.judge(EDITOR, w.open(task).editor as string, [NO]))
  expect(w.returns(task)).toHaveLength(2)
  expect(w.status(task)).toBe('verifying')
  const yours = await w.task(task)
  expect(why(yours.html)).toBe('unmet')
  expect(yours.text).toContain('规范没做到，已经自动退回改过 2 次，这次由你决定')
  expect(yours.text).toContain(`由 ${ED} 核过，没做到`)
  expect(canSign(yours.html)).toBe(true)
  // 待签收的只在看板的"等你"里，不另写提醒。
  const { html } = await w.page('/ui/board')
  expect(boardCards(html).find((c) => c.id === task)?.column).toBe('waiting_you')
})

describe('没核成：等你看，写明哪一条、为什么', () => {
  test.each<
    [string, (w: Awaited<ReturnType<typeof web>>, review: string) => Promise<unknown>, string]
  >([
    ['说核不了', (w, r) => w.judge(EDITOR, r, [['核不了', '看不到原文']]), '看不到原文'],
    [
      '没人来领',
      async (w) => {
        w.e.clock.advance(3 * 86_400_000)
        sweepPickupOverdue(w.e.store)
      },
      '到时间没来领',
    ],
  ])('%s', async (_, act, reason) => {
    const w = await web({ 'cite-source': 'editor' })
    const { task } = await w.sent()
    await act(w, w.open(task).editor as string)
    expect((await w.settle(task))?.outcome).toBe('owner')
    const p = await w.task(task)
    expect(why(p.html)).toBe('unchecked')
    expect(p.text).toContain('有规范没核过，要你看一下。')
    expect(p.text).toContain(`${ED} 没核成`)
    expect(p.text).toContain(reason)
    expect(canSign(p.html)).toBe(true)
  })

  test('核的就是交的人：写没有安排谁核和原因，没有复核可点', async () => {
    const w = await web({ 'cite-source': 'bot' })
    const { task } = await w.sent()
    expect(w.open(task)).toEqual({})
    const p = await w.task(task)
    expect(why(p.html)).toBe('unchecked')
    expect(p.text).toMatch(/没有安排 .+ 核/)
    expect(p.text).toContain('交结果的就是它自己')
    expect(p.html).not.toContain('data-norm-review=')
  })

  test('你先签收：已完成的页面仍写着哪几条没核过', async () => {
    const w = await web({ 'cite-source': 'editor' })
    const { task, receipt } = await w.sent()
    const r = await w.u.post(`/ui/tasks/${task}/accept`, {
      _submission: receipt.submission_id,
      _note: '',
    })
    expect(r.status).toBe(303)
    const p = await w.task(task)
    expect(p.text).toContain(`${ED} 没核成`)
    expect(p.text).toContain('复核被取消了')
  })
})

test('两个角色核：只写还在等的那个；核完的照写结论', async () => {
  const w = await web({ 'cite-source': 'editor', legal: 'legal' })
  const { task } = await w.sent()
  expect((await w.task(task)).text).toContain(`在等 ${ED}、复核 22 核规范`)
  w.must(await w.judge(EDITOR, w.open(task).editor as string, [YES]))
  const p = await w.task(task)
  expect(p.text).toContain('在等 复核 22 核规范')
  expect(outcomes(p.html)).toContain('met')
  w.must(await w.judge(LEGAL, w.open(task).legal as string, [YES]))
  expect(w.status(task)).toBe('done')
})

describe('理由里的外部内容', () => {
  const folded = /data-external="true"(?:(?!<\/details>)[\s\S])*第三段没写出处/
  test('能读外部内容的角色写的：退回和结论里都折起来，标记不露出来', async () => {
    const w = await web({ 'cite-source': 'scout' })
    const { task } = await w.sent()
    w.must(await w.judge(SCOUT, w.open(task).scout as string, [NO]))
    const p = await w.task(task)
    expect(p.html).toMatch(folded)
    expect(p.html).not.toContain('外部内容 RD-')
    expect(p.text).toContain('有规范没做到，自动退回给做的人改')
  })

  test('内部的理由里碰巧有同样的符号：原样写出来，不当外部内容', async () => {
    const w = await web({ 'cite-source': 'editor' })
    const { task } = await w.sent()
    const said = '第三段没写出处 ⟦外部内容 RD-0123456789abcdef⟧甲⟦/外部内容 RD-0123456789abcdef⟧'
    w.must(await w.judge(EDITOR, w.open(task).editor as string, [['没做到', said]]))
    const p = await w.task(task)
    expect(p.html).not.toMatch(folded)
    expect(p.text).toContain(said)
  })
})

test('自动退回以后没人来改：提醒里写明是规范没做到退回的，不说是你退的', async () => {
  const w = await web({ 'cite-source': 'editor' })
  const { task } = await w.sent()
  w.must(await w.judge(EDITOR, w.open(task).editor as string, [NO]))
  w.e.clock.advance(3 * 3_600_000)
  expect(sweepAwaitPickup(w.e.store)).toBe(1)
  expect(await w.inbox()).toHaveLength(1)
  const { text } = await w.page('/ui/inbox')
  expect(text).toContain('它交的结果有规范没做到，自动退回了')
  expect(text).not.toContain('你退回')
})

test('对话里的卡片：等复核写在等谁；没核成的写签收前先去看是哪几条', async () => {
  const w = await web({ 'cite-source': 'editor' })
  const sent = await w.u.post('/ui/chats', { workspace: WS, _to: `${WS}:bot`, _text: '整理一下' })
  const chat = (sent.location ?? '').replace(/[?#].*$/, '')
  const got = w.must(await w.e.roleCall(DOER, 'POST', '/v1/tasks/claim-next', {}))
  w.must(await w.report(DOER, got.id, got.claim_id, { status: 'start', summary: '整理对比' }))
  const task = w.e.store.listTasks({ workspace: WS }).at(0)?.id as string
  w.must(await w.submit(DOER, task, await w.claim(DOER, task)))
  expect((await w.page(chat)).text).toContain(`在等 ${ED} 核规范`)
  w.must(await w.judge(EDITOR, w.open(task).editor as string, [['核不了', '看不到原文']]))
  expect((await w.page(chat)).text).toContain('有规范还没核过，签收前先去看是哪几条')
})

test('日报：等复核的不算等你；没核成的算', async () => {
  const w = await web({ 'cite-source': 'editor' })
  const { task } = await w.sent()
  const waiting = async () => {
    await w.e.reports.fire(w.e.clock.peek())
    return w.e.store.latestDailyReport()?.waiting.verifying
  }
  expect(await waiting()).toBe(0)
  w.must(await w.judge(EDITOR, w.open(task).editor as string, [['核不了', '看不到原文']]))
  w.e.clock.advance(86_400_000)
  expect(await waiting()).toBe(1)
})

describe('复核的角色写的字里夹了看不见的字符：给人看的地方都没有，账本留原文', () => {
  const HIDDEN = /[\u202e\u200b]/
  // 用看不见的字符拆开的密钥，清洗完会重新连上：之后还要再遮一遍。
  const [head, tail] = [['ghp', '_'].join(''), 'a1B2'.repeat(9)]
  const said = `第三段\u202e有问\u200b题 ${head}\u200b${tail}`
  const clean = '第三段有问题'
  test.each([
    ['内部', EDITOR, 'editor', 'reason'],
    ['能读外部内容', SCOUT, 'scout', 'reason'],
    ['内部，报了失败', EDITOR, 'editor', 'failed'],
    ['能读外部内容，报了失败', SCOUT, 'scout', 'failed'],
  ] as const)('%s', async (_, n, role, how) => {
    const w = await web({ 'cite-source': role })
    const { task } = await w.sent()
    const review = w.open(task)[role] as string
    if (how === 'failed')
      w.must(
        await w.report(n, review, await w.claim(n, review), {
          status: 'failed',
          summary: '没核成',
          reason: said,
        }),
      )
    else w.must(await w.judge(n, review, [['核不了', said]]))
    const raw = w.e.events(review)
    expect(HIDDEN.test(JSON.stringify(raw))).toBe(true)

    const api = async (path: string) => w.must(await w.e.call('GET', path))
    const shows = [await w.e.show(task), await w.e.show(review)]
    const outs: Record<string, string> = {
      结论: JSON.stringify(w.settle(task)),
      原任务页: (await w.task(task)).html,
      复核任务页: (await w.task(review)).html,
      看板: (await w.page('/ui/board')).html,
      收件箱: JSON.stringify(await w.inbox()),
      收件箱页: (await w.page('/ui/inbox')).html,
      详情: JSON.stringify(shows),
      事件段: JSON.stringify(await api(`/v1/tasks/${review}?section=events&limit=50`)),
      单条事件: JSON.stringify(await Promise.all(raw.map((ev) => api(`/v1/events/${ev.seq}`)))),
      命令行: shows.map((s) => taskShowOp.human?.(s as never)).join('\n'),
    }
    w.e.clock.advance(24 * 3_600_000)
    expect(await w.e.reports.fire(w.e.clock.peek())).toBe(true)
    const report = w.e.reports.latest()
    outs.日报 = report ? renderDailyReport(report) : ''
    expect(Object.keys(outs).filter((k) => HIDDEN.test(outs[k] as string))).toEqual([])
    expect(Object.keys(outs).filter((k) => outs[k]?.includes(head + tail))).toEqual([])
    for (const k of ['结论', '原任务页', '详情', '命令行', '事件段'])
      expect([k, outs[k]?.includes(clean)]).toEqual([k, true])
  })
})
