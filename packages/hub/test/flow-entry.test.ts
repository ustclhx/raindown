import { afterAll, beforeAll, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  BRIEF_MAX_BYTES,
  jsonBytes,
  loadPrincipal,
  openDatabase,
  raindownPaths,
} from '@raindown/core'
import { writeWorkspace } from '../../core/test/helpers.ts'
import { callJson, connect } from '../../mcp/test/helpers.ts'
import { SESSION_COOKIE } from '../src/ui/app.tsx'
import { DO } from '../src/ui/flow-form.ts'
import { encodeForm } from './browser-form.ts'
import type { Json, Reply } from './flow-hub-fixtures.ts'
import { type FlowLive, flowLive, LIVE_PEOPLE, SHEET } from './flow-live.ts'
import { type EntryHub, startEntryHub } from './mcp-entry-fixtures.ts'
import {
  cleanRoots,
  commitPrincipals,
  roleRecord,
  roleSecret,
  writePrincipal,
} from './roles-fixtures.ts'
import { FakeClock, sseReader } from './server-fixtures.ts'

/**
 * 工作流打开以后（add-flows 第 6 块）：起的是产品那一个中枢（`runHub`），使用者点网页，bot 走网络入口 `/v1/mcp`，
 * 旧会话用没绑定角色的那份工具。核两件事：每一处都接上了；从哪个入口都看不出别人交没交、写了什么。
 */

const WS = 'ws/demo'
const TIMES = 100
const MIN = 60_000
/** 日报定在零点过五分，半夜前开始：跨过零点就出前一天的，不用真的走一天。 */
const LATE = new Date(2026, 11, 28, 23, 30).getTime()

const roots: string[] = []
const clock = new FakeClock(LATE)
let h: EntryHub
let f: FlowLive
let flow = ''

beforeAll(async () => {
  h = await startEntryHub(roots, {
    principals: Object.fromEntries(
      Object.entries(LIVE_PEOPLE).map(([id, p]) => [
        id,
        { kind: 'automated', workspaces: [WS], max_active: 20, claim_minutes: 10_080, ...p },
      ]),
    ),
    registry: Object.keys(LIVE_PEOPLE).map((id, i) => roleRecord(i + 1, id, 'automated')),
    beforeStart: (home) =>
      writeFileSync(join(home, 'config', 'inbox.yaml'), 'digest: { time: "00:05" }\n'),
    hub: { clock },
  })
  commitPrincipals(h.home)
  // 旧会话的工具照配置里的端口找中枢。
  writeFileSync(join(h.home, 'config', 'hub.yaml'), `port: ${h.hub.port}\n`)
  f = await flowLive({ url: h.hub.url, userToken: h.userToken, people: LIVE_PEOPLE })
}, 60_000)
afterAll(async () => {
  await h?.hub.stop()
  cleanRoots(roots)
})

const PLAN = (who: string) =>
  `# ${who}的方案\n\n${'把要做的事写清楚。'.repeat(1000)}\n\n${who}写完了`
/** 一次新的运行，三份都领走。 */
async function threeHeld(ask: string) {
  const run = await f.start(flow, ask)
  const held = [await f.claim('aa'), await f.claim('bb'), await f.claim('dd')] as const
  return { run, held }
}
type Held = Awaited<ReturnType<typeof f.claim>>
const give = (at: Held, summary: string, plan = PLAN(at.role)) =>
  f.submit(
    at,
    summary,
    { plan, unsure: `${at.role}没把握的一处` },
    at.role === 'dd' ? 'model-d2' : undefined,
  )

test('加模板时当场填模型：写进角色文件，存得下，开得了跑', async () => {
  const empty = await f.page(f.project(WS))
  expect(empty.text).toContain('几个 bot 一起做一件事，先选一个模板。')
  flow = await f.addFlow(
    WS,
    'three-drafts',
    {
      'who.writer.1': 'aa',
      'who.writer.2': 'bb',
      'who.writer.3': 'dd',
      'who.lead.1': 'demo-bot',
      'who.reviewer.1': 'bb',
    },
    { dd: 'model-d2' },
  )
  const dd = await loadPrincipal(h.home, 'dd')
  expect(dd.ok && dd.data.model).toBe('model-d2')
})

test(`同时在做的几份：别人交了，从哪个工具都看不出来；拿别人的编号读 ${TIMES} 次，和不存在一样`, async () => {
  const { run, held } = await threeHeld('写一份方案甲')
  const [mine, his, third] = held
  const own = () =>
    Promise.all(
      (
        [
          ['task_show', { id: mine.id }],
          ['task_show', { id: mine.id, section: 'contract' }],
          ['task_show', { id: mine.id, section: 'history' }],
          ['task_list', {}],
          ['task_list', { mine: true }],
          ['task_list', { status: 'done' }],
          ['kb_search', { query: '乙的主张' }],
        ] as [string, Json][]
      ).map(async ([name, args]) => (await f.tool('aa', name, args)).text),
    )
  const before = await own()
  const secret = '乙的主张：先不做'
  await give(his, secret, `${secret}\n${PLAN('bb')}`)
  expect(await own()).toEqual(before)
  await f.report(third, { status: 'failed', summary: '丁做不下去了', reason: '丁做不下去了' })
  expect(await own()).toEqual(before)

  // 真的有的结果单编号，从使用者那边取来。
  const [sheet] = (await f.user('GET', `/v1/tasks/${his.id}`)).text.match(SHEET) ?? []
  if (sheet === undefined) throw new Error('没有取到结果单编号')
  const marks = [secret, sheet, his.id, his.claim, third.id, '丁做不下去了', run]
  const none = 't-20261228-010000-000000'
  const calls = (id: string, claim: string, doc: string): [string, Json][] => [
    ['task_show', { id }],
    ['task_show', { id, section: 'history' }],
    ['task_show', { id, section: 'contract' }],
    ['task_show', { id, claim_id: claim, doc, part: 1 }],
    ['task_claim', { id }],
    [
      'raindown_report',
      {
        id,
        claim_id: claim,
        idempotency_key: 'peek',
        status: 'failed',
        summary: '看',
        reason: '看',
      },
    ],
  ]
  const missing = await Promise.all(
    calls(none, his.claim, sheet).map(([name, args]) => f.tool('aa', name, args)),
  )
  for (let tries = 0; tries < TIMES; ) {
    for (const id of [his.id, third.id])
      for (const [i, [name, args]] of calls(id, his.claim, sheet).entries()) {
        const r = await f.tool('aa', name, args)
        tries++
        expect([name, r.body.ok]).toEqual([name, false])
        expect(r.text.replaceAll(id, none)).toBe((missing[i] as Reply).text)
      }
    // 用自己的任务和领取去读别人的：编号是真的还是编的，说的一样。
    const [real, made] = [
      await f.readPart(mine, sheet, 1),
      await f.readPart(mine, `s-${'f'.repeat(16)}`, 1),
    ]
    expect([real.text, real.body.error.code]).toEqual([made.text, 'not_found'])
    for (const [name, args] of [
      ['task_list', {}],
      ['task_claim', {}],
    ] as [string, Json][]) {
      const { text } = await f.tool('aa', name, args)
      for (const m of marks) expect([name, text.includes(m)]).toEqual([name, false])
    }
    tries += 4
  }
  // 名单里没有的工具，角色叫不到。
  for (const name of ['inbox_list', 'ws_brief', 'task_retry'])
    expect((await f.tool('aa', name)).body.error.code).toBe('unknown_tool')
  await f.decide(run, 'stop')
}, 60_000)

test('合稿的照说明里那句话读得到每一份全文；换掉以后、拿旧编号，一页也读不到', async () => {
  const { run, held } = await threeHeld('写一份方案乙')
  for (const it of held) await give(it, `${it.role} 的摘要`)
  const old = await f.claim('demo-bot')
  expect(jsonBytes(old.brief)).toBeLessThanOrEqual(BRIEF_MAX_BYTES)
  expect(old.brief.more).toContain(
    'flow 里各份只是摘要，全文用 task_show 带 claim_id 和 doc（s- 开头的编号）读，part 从 1 起，接着读 next，空就是读完了。',
  )
  // 先写方案的看不到这句，它没有要读的。
  expect(held[0].brief.more).not.toContain('doc')
  const from = old.brief.flow.from as string[]
  const sheets = from.map((line) => line.split(' ')[1] as string)
  for (const [i, sheet] of sheets.entries()) {
    const who = (from[i] as string).split(' ')[0] as string
    const { text, parts } = await f.readDoc(old, sheet)
    expect(text).toContain(PLAN(who))
    expect(text).toContain(`${who}没把握的一处`)
    expect(parts).toBeGreaterThan(1)
  }
  const [first] = sheets as [string]

  await f.decide(run, 'swap', { step: 'merge', seat: 1 }, { to: 'ee', stopped_claim: old.claim })
  const next = await f.claim('ee')
  expect(next.id).not.toBe('')
  const denied = await f.readPart(next, `s-${'f'.repeat(16)}`, 1)
  const wrong: Pick<Held, 'role' | 'id' | 'claim'>[] = [
    old,
    { ...old, claim: next.claim },
    { ...next, claim: old.claim },
    { ...next, role: 'aa' },
    { ...next, role: 'bb' },
    { ...next, role: 'demo-bot' },
  ]
  for (let i = 0; i < TIMES; i++) {
    const at = wrong[i % wrong.length] as Held
    const r = await f.readPart(at, first, 1)
    expect([at.role, r.body.ok]).toEqual([at.role, false])
    expect(r.text.replaceAll(first, `s-${'f'.repeat(16)}`)).toBe(denied.text)
  }
  // 换掉的那位再交也不收，说明也不再给它。
  const late = await f.report(old, { status: 'failed', summary: '不成', reason: '不成' })
  expect(late.body.ok).toBe(false)
  expect((await f.tool('demo-bot', 'task_show', { id: old.id })).text).not.toContain(first)
  expect((await f.readDoc(next, first)).text).toContain('写完了')
  await f.decide(run, 'stop')
}, 60_000)

test('没绑定角色的旧工具：列表、详情、历史、事件、收件箱、日报里一处也没有；普通任务照旧看得到', async () => {
  const PLAIN = '普通的一件事丙'
  const created = await f.user('POST', '/v1/delivery-tasks', {
    workspace: WS,
    goal: PLAIN,
    assignee: 'cc',
  })
  const plain = created.body.data.task.id as string
  const { run, held } = await threeHeld('写一份方案丙')
  const [mine, his, third] = held
  await give(mine, '甲的结论丙')
  await f.report(his, {
    status: 'question',
    summary: '等你定',
    question: '乙要问的丙',
    options: [
      { label: '好', description: '照做' },
      { label: '不好', description: '不做' },
    ],
    recommended: '好',
  })
  await f.report(third, { status: 'failed', summary: '丁没成丙', reason: '丁没成丙' })
  // 跨过零点，出前一天的日报。
  await clock.advance(LATE + 40 * MIN - clock.now())
  const [sheet = '没有'] = (await f.user('GET', `/v1/tasks/${mine.id}`)).text.match(SHEET) ?? []
  const secrets = [
    '写一份方案丙',
    '甲的结论丙',
    '乙要问的丙',
    '丁没成丙',
    sheet,
    run,
    '多方独立出方案',
  ]
  const ids = held.map((it) => it.id)
  const leaks = (text: string) => [...secrets, ...ids].filter((s) => text.includes(s))

  // 正向对照：使用者的收件箱里有提问，也有那份日报。
  const mineBox = await f.user('GET', '/v1/inbox')
  expect(leaks(mineBox.text)).toContain(his.id)
  const reports = (r: Reply) =>
    (r.body.data.items as { id: string }[]).filter((i) => i.id.startsWith('rpt.')).length
  expect(reports(mineBox)).toBe(1)
  expect(reports(await f.unbound('GET', '/v1/inbox'))).toBe(0)

  const client = await connect({ actor: 'claude', home: h.home })
  try {
    const { tools } = await client.listTools()
    const had = new Set(tools.map((t) => t.name))
    const looks: [string, Json][] = [
      ['task_list', {}],
      ['task_list', { status: 'done' }],
      ['task_list', { status: 'blocked' }],
      ['inbox_list', {}],
      ['ws_list', {}],
      ['ws_brief', { workspace: WS }],
      ['ws_resources', { workspace: WS }],
      ['suggestion_list', {}],
      ['kb_search', { query: '甲的结论丙' }],
      ...[...ids, 't-none'].flatMap((id): [string, Json][] => [
        ['task_show', { id }],
        ['task_show', { id, section: 'events' }],
        ['task_show', { id, section: 'replies' }],
        ['task_claim', { id }],
        ['task_cancel', { id }],
        ['task_retry', { id }],
      ]),
    ]
    expect(looks.map(([name]) => name).filter((n) => !had.has(n))).toEqual([])
    const said = new Map<string, unknown>()
    for (const [name, args] of looks) {
      const text = JSON.stringify(await callJson(client, name, args))
      const id = typeof args.id === 'string' ? args.id : null
      const plainText = id === null ? text : text.replaceAll(id, 't-none')
      expect([name, leaks(plainText)]).toEqual([name, []])
      // 有的编号和编的编号，说的一样。
      if (id !== null) said.set(`${name}/${args.section ?? ''}/${id}`, plainText)
    }
    for (const [key, text] of said)
      expect([key, text]).toEqual([key, said.get(key.replace(/[^/]+$/, 't-none'))])
    expect(JSON.stringify(await callJson(client, 'task_list', {}))).toContain(PLAIN)
  } finally {
    await client.close()
  }
  for (const id of ids) {
    const [real, made] = [
      await f.unbound('GET', `/v1/tasks/${id}?section=history`),
      await f.unbound('GET', '/v1/tasks/t-none?section=history'),
    ]
    expect([real.status, real.text.replaceAll(id, 't-none')]).toEqual([made.status, made.text])
  }

  // 事件从头读到最新的一条。
  const mark = await f.user('POST', '/v1/delivery-tasks', { workspace: WS, goal: '最后一件' })
  const read = async (headers: Record<string, string>) => {
    const res = await fetch(`${f.url}/v1/events?after=0`, {
      headers: { Authorization: `Bearer ${h.userToken}`, ...headers },
    })
    const stream = sseReader(res)
    try {
      let text = ''
      while (!text.includes(mark.body.data.task.id)) text += `${await stream.next()}\n`
      return text
    } finally {
      await stream.cancel()
    }
  }
  const [all, old] = [await read({}), await read({ 'X-Raindown-Actor': 'claude' })]
  expect([all.includes('flow.started'), all.includes('report.daily'), leaks(all).length]).toEqual([
    true,
    true,
    secrets.length + ids.length,
  ])
  expect([old.includes('"flow.'), old.includes('report.daily'), leaks(old)]).toEqual([
    false,
    false,
    [],
  ])
  expect(old).toContain(plain)
  await f.decide(run, 'stop')
}, 60_000)

test('角色的凭据保存、删除、开跑、在运行页上点，都不成：文件和账本不变', async () => {
  const run = await f.start(flow, '写一份方案戊')
  await f.page(flow)
  await f.runPage(run)
  const dir = join(h.home, 'config', 'flows')
  const files = () =>
    readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .filter((name) => name.endsWith('.yaml'))
      .sort()
      .map((name) => [name, readFileSync(join(dir, name), 'utf8')])
  const db = await openDatabase(raindownPaths(h.home).ledgerDb)
  const seq = () => db.prepare('SELECT max(seq) AS seq FROM events').get()
  const before = [files(), seq()]
  expect(files().length).toBeGreaterThan(0)
  const secret = roleSecret(1)
  const adding = '/ui/projects/demo/new-flow?template=make-and-check'
  // 凭据放在请求头里、当成网页的登录放，都一样。
  for (const path of [
    adding,
    flow,
    `${flow}/remove`,
    `${flow}/start`,
    `/ui/runs/${run}/decide?op=stop`,
  ])
    for (const headers of [
      { Authorization: `Bearer ${secret}` },
      { Cookie: `${SESSION_COOKIE}=${secret}` },
    ]) {
      const { body } = encodeForm(Object.entries({ do: 'save', ask: '写一份', seen: '1' }), true)
      const r = await fetch(`${h.hub.url}${path}`, {
        method: 'POST',
        headers: { ...headers, Origin: h.hub.url },
        body,
        redirect: 'manual',
      })
      expect([path, r.status]).toEqual([path, 401])
    }
  expect([files(), seq()]).toEqual(before)
  db.close()
  await f.decide(run, 'stop')
}, 60_000)

test('项目里只有两个 bot 能选：写明哪个位置还缺几个、去哪里接，存不了', async () => {
  writeWorkspace(h.home, 'demo-small', {
    id: 'demo-small',
    kind: 'product',
    name: '小项目',
    description: '示例',
    repos: [],
  })
  for (const id of ['aa', 'bb'])
    writePrincipal(h.home, id, {
      kind: 'automated',
      workspaces: [WS, 'ws/demo-small'],
      max_active: 20,
      claim_minutes: 10_080,
      ...LIVE_PEOPLE[id],
    })
  commitPrincipals(h.home)
  const at = '/ui/projects/demo-small/new-flow?template=three-drafts'
  const { html, text } = await f.page(at)
  expect(text).toContain('能选的 bot 不够，现在存不了')
  expect(text).toContain('“各写一份”还缺 1 个能选的 bot')
  expect(html).toMatch(/href="\/ui\/connect[^"]*"[^>]*>接入 bot/)
  const picked = { 'who.writer.1': 'aa', 'who.writer.2': 'bb', 'who.lead.1': 'aa' }
  // 保存按钮点不了；绕过它直接交，也什么都不写。
  expect(html).toMatch(
    /<button[^>]*value="save"[^>]*disabled|<button[^>]*disabled[^>]*value="save"/,
  )
  expect([400, 422]).toContain((await f.post(at, { do: DO.save, ...picked })).status)
  expect(existsSync(join(h.home, 'config', 'flows', 'demo-small'))).toBe(false)
}, 60_000)
