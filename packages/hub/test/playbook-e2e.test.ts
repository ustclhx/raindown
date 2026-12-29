import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { raindownPaths } from '@raindown/core'
import { type HubBrowser, hubBrowser } from './hub-browser.ts'
import { ACCEPT, callMsg, toolDoc } from './mcp-entry-fixtures.ts'
import { normText, reviewedBy } from './norm-review-fixtures.ts'
import {
  AA,
  type Bench,
  BOOK,
  bookText,
  commitAll,
  playbookHub,
  RISK,
  save,
  TERMS,
} from './playbook-fixtures.ts'
import { cleanRoots, roleSecret } from './roles-fixtures.ts'
import { boardCards, formFields } from './ui-fixtures.ts'
import { type Json, startReceiver, type WakeReceiver, WS } from './wake-hub-fixtures.ts'
import { visibleText, webWordingProblems } from './web-wording.ts'

/**
 * 做法页端到端（add-playbook-pages 5.1）：真实的临时中枢，角色只走它自己的 MCP 网络入口，本人只走网页。
 * 一条路上每走一步都看两边：角色收到什么，网页上写什么，有没有去打扰本人，通知发了几次。
 */

setDefaultTimeout(30_000)
const roots: string[] = []
const stops: (() => unknown)[] = []
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop()
  cleanRoots(roots)
})

const [WRITER, CHECKER] = [7, 8]
const NORM = 'norms/say-source'
const PLAYBOOK = 'playbook:weekly-report'
const wakes = (rx: WakeReceiver, id: string, n: number) => ({
  id,
  n,
  workspaces: [WS, 'ws/global'],
  wake: { url: rx.url(id), pickup_minutes: 15 },
})

async function world() {
  const rx = startReceiver()
  stops.push(() => rx.stop())
  const b: Bench = await playbookHub(roots, {
    extra: [wakes(rx, 'writer', WRITER), wakes(rx, 'checker', CHECKER)],
  })
  stops.push(() => b.h.stop())
  const web: HubBrowser = await hubBrowser(b.h.hub.url, b.h.userToken)
  const page = async (path: string) => {
    const r = await web.get(path)
    expect([path, r.status, webWordingProblems(r.html)]).toEqual([path, 200, []])
    return { html: r.html, text: visibleText(r.html).replace(/\s+/g, ' ') }
  }
  let calls = 0
  /** 角色经网络入口调一次工具，返回它看到的那份 JSON。 */
  const tool = async (n: number, name: string, args: Json = {}): Promise<Json> => {
    const res = await fetch(`${b.h.hub.url}/v1/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${roleSecret(n)}`,
        'Content-Type': 'application/json',
        Accept: ACCEPT,
      },
      body: JSON.stringify(callMsg(name, args, ++calls)),
    })
    return toolDoc((await res.json()) as Json).body
  }
  return {
    ...b,
    rx,
    web,
    page,
    tool,
    /** 领下一件：任务编号、领取编号和说明。 */
    async next(n: number, id?: string) {
      const { data } = await tool(n, 'task_claim', id === undefined ? {} : { id })
      return {
        id: data.brief.id as string,
        claim: data.claim.claim_id as string,
        brief: data.brief,
      }
    },
    hand: (n: number, t: { id: string; claim: string }, fields: Json) =>
      tool(n, 'raindown_report', {
        id: t.id,
        claim_id: t.claim,
        status: 'ready',
        summary: '写好了',
        fields,
        idempotency_key: `e2e-${++calls}`,
      }),
    async readBoth(n: number, task: string) {
      for (const id of [BOOK, TERMS]) expect((await tool(n, 'kb_get', { id, task })).ok).toBe(true)
    },
    /** 本人在网页上建一张，返回任务编号。 */
    async build(over: Json): Promise<string> {
      const form = formFields((await page('/ui/tasks/new')).html)
      const r = await web.post('/ui/tasks', { ...form, workspace: WS, goal: '写本周周报', ...over })
      const id = /^\/ui\/tasks\/(t-[^/?#]+)/.exec(r.location ?? '')?.[1]
      if (id === undefined) throw new Error(`没建成：${visibleText(r.html).slice(0, 600)}`)
      return id
    },
    /** 没去打扰本人：没有提醒，看板上它在 `column` 这一列，不在“等你”（waiting_you）。 */
    async quiet(id: string, column: 'todo' | 'doing' | 'done') {
      expect((await b.h.events()).filter((e) => e.type.startsWith('inbox.'))).toEqual([])
      const card = boardCards((await page('/ui/board')).html).find((c) => c.id === id)
      expect(card?.column).toBe(column)
    },
  }
}
/** 带着这个标记的那一条列表项的字。 */
const item = (html: string, marker: string) => {
  const at = html.indexOf(marker)
  if (at < 0) throw new Error(`页面上没有 ${marker}`)
  return visibleText(html.slice(html.lastIndexOf('<li', at), html.indexOf('</li>', at)))
}
const problems = (r: Json) => [r.error?.code, r.error?.details?.problems?.length]

test('漏读被退、补读、核了没做到自动退回、换了领取编号重读、核了做到自动完成；全程没找本人，通知一次不多', async () => {
  const w = await world()
  await save(
    w.home,
    NORM,
    normText({ title: '写明出处', deliverables: ['weekly-report'], ...reviewedBy('checker') }),
  )
  const id = await w.build({ deliverable: PLAYBOOK, assignee: 'writer' })
  const fields = { report: '本周上线了两项' }
  const task = () => w.page(`/ui/tasks/${id}`)
  const line = async (p: string) => item((await task()).html, `data-page="${p}"`)

  await w.rx.nth('writer', 1)
  const first = await w.next(WRITER)
  expect(first.id).toBe(id)
  const refused = await w.hand(WRITER, first, fields)
  expect(problems(refused)).toEqual(['submission_rejected', 2])
  for (const p of [BOOK, TERMS])
    expect(refused.error.message).toContain(`kb_get {"id":"${p}","task":"${id}"}`)
  expect(await line(BOOK)).toContain('还没读')
  await w.quiet(id, 'doing')

  await w.readBoth(WRITER, id)
  expect(await line(BOOK)).toContain('已读')
  expect((await w.hand(WRITER, first, fields)).data.submission.waiting).toBe('review')
  await w.rx.nth('checker', 1)
  expect((await task()).text).toContain('在等 角色 checker 核规范')
  await w.quiet(id, 'doing')

  const review = await w.next(CHECKER)
  await w.hand(CHECKER, review, { n1_result: '没做到', n1_reason: '两项都没写出处' })
  await w.rx.nth('writer', 2)
  expect((await task()).text).toContain('两项都没写出处')
  await w.quiet(id, 'doing')

  // 换一个会话接着做：编号换了，前面读的不算。
  const again = await w.next(WRITER, id)
  expect(again.claim).not.toBe(first.claim)
  expect(JSON.stringify(again.brief)).toContain('两项都没写出处')
  const better = { report: '本周上线了两项，出处见发布记录' }
  expect(problems(await w.hand(WRITER, again, better))).toEqual(['submission_rejected', 2])
  expect(await line(TERMS)).toContain('还没读')
  await w.readBoth(WRITER, id)
  expect((await w.hand(WRITER, again, better)).data.submission.waiting).toBe('review')
  await w.rx.nth('checker', 2)
  await w.hand(CHECKER, await w.next(CHECKER), { n1_result: '做到了', n1_reason: '写了发布记录' })

  expect(await w.status(id)).toBe('done')
  expect((await task()).text).toContain('写了发布记录')
  await w.quiet(id, 'done')
  // 同一个角色的通知严格排着发：下一张的到了，前面多发的也早该到了。
  await w.build({ deliverable: PLAYBOOK, assignee: 'writer' })
  await w.rx.nth('writer', 3)
  expect([w.rx.count('writer'), w.rx.count('checker')]).toEqual([3, 2])
})

test('在网页上改一页：旧任务照旧版做完，新任务按新版，缺了新加的那项当场退回', async () => {
  const w = await world()
  const old = await w.build({ deliverable: PLAYBOOK, assignee: 'aa' })
  const edit = `/ui/knowledge/entry/${BOOK}/edit`
  const form = formFields((await w.page(edit)).html)
  const body = bookText({ gives: [RISK] }).replace(/^---\n[\s\S]*?\n---\n/, '')
  expect((await w.web.post(edit, { ...form, body })).status).toBe(303)
  const fresh = await w.build({ deliverable: PLAYBOOK, assignee: 'aa' })

  expect((await w.page(`/ui/tasks/${old}`)).text).toContain('已有新版，这张任务仍按建任务时的版本')
  expect((await w.page(`/ui/tasks/${fresh}`)).text).not.toContain('已有新版')
  const fields = { report: '本周上线了两项' }
  const versions: Json[] = []
  for (const id of [old, fresh]) {
    const t = await w.next(AA, id)
    const page = await w.tool(AA, 'kb_get', { id: BOOK, task: id })
    versions.push([t.brief.playbook[1], JSON.stringify(page.data).includes('label: 风险')])
    await w.readBoth(AA, id)
    const r = await w.hand(AA, t, fields)
    if (id === old) expect(r.data.submission.status).toBe('done')
    else {
      expect(r.error.details.problems).toEqual([
        expect.objectContaining({ field: 'risk', code: 'missing' }),
      ])
      expect((await w.hand(AA, t, { ...fields, risk: '没有' })).data.submission.status).toBe('done')
    }
    await w.quiet(id, 'done')
  }
  expect(versions).toEqual([
    [`${BOOK} 第1版`, false],
    [`${BOOK} 第2版`, true],
  ])
})

test('一张合格的普通任务：从建到完成没进过“等你”，没有提醒，只通知做的人一次', async () => {
  const w = await world()
  const id = await w.build({ goal: '整理对比', assignee: 'writer' })
  await w.rx.nth('writer', 1)
  await w.quiet(id, 'todo')
  const t = await w.next(WRITER)
  await w.quiet(id, 'doing')
  const done = await w.hand(WRITER, t, { output: '见共享文档第三节' })
  expect(done.data.submission).toMatchObject({ status: 'done', waiting: null })
  await w.quiet(id, 'done')
  expect((await w.h.events()).filter((e) => e.task_id === id).map((e) => e.type)).toEqual([
    'task.created',
    'task.claimed',
    'task.submitted',
    'task.checked',
    'task.auto_accepted',
  ])
  await w.build({ goal: '下一件', assignee: 'writer' })
  await w.rx.nth('writer', 2)
  expect([w.rx.count('writer'), w.rx.count('checker')]).toEqual([2, 0])
})

test('写坏的规范：角色那边和没有这一条一模一样；本人在网页上看得到、改得好，改好就能建', async () => {
  const w = await world()
  // 角色读得到的地方：检索、按标识读。先记下还没有这一条时的样子。
  const seen = async () => [
    await w.tool(AA, 'kb_search', { query: '青石板 写明出处' }),
    await w.tool(AA, 'kb_get', { id: NORM }),
  ]
  const before = await seen()
  expect(before.map((r) => r.ok)).toEqual([true, false])
  const dir = join(raindownPaths(w.home).brain, 'norms')
  mkdirSync(dir, { recursive: true })
  const text = normText({ title: '写明出处', check: '看情况' }, '暗号青石板：每个数字写明出处。')
  writeFileSync(join(dir, 'say-source.md'), text)
  await commitAll(w.home)
  expect(await seen()).toEqual(before)

  const blank = formFields((await w.page('/ui/tasks/new')).html)
  const goal = { goal: '写本周周报', assignee: 'aa' }
  const refused = await w.web.post('/ui/tasks', { ...blank, workspace: WS, ...goal })
  expect(refused.status).not.toBe(303)
  const href = `/ui/knowledge/entry/${NORM}`
  expect(refused.html).toContain(`href="${href}"`)
  expect((await w.page(href)).text).toContain('这条规范现在用不了')
  const form = formFields((await w.page(`${href}/edit`)).html)
  expect((await w.web.post(`${href}/edit`, { ...form, check: 'remind' })).status).toBe(303)
  expect((await w.page(href)).text).not.toContain('现在用不了')

  const id = await w.build(goal)
  expect(JSON.stringify((await w.next(AA, id)).brief.norms)).toContain('青石板')
})
