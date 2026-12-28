import { afterAll, beforeAll, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type FlowLive, flowLive, LIVE_PEOPLE } from './flow-live.ts'
import { hubBrowser, sayTo } from './hub-browser.ts'
import { type EntryHub, startEntryHub } from './mcp-entry-fixtures.ts'
import { cleanRoots, commitPrincipals, roleRecord, writePrincipal } from './roles-fixtures.ts'
import { FakeClock } from './server-fixtures.ts'
import { visibleText } from './web-wording.ts'

/**
 * “等你”算上工作流（add-flows D12）：停下来的、轮到使用者看的、里面的 bot 在提问的，一次运行一件，点进去到运行页，处理完就
 * 不算。看板三种排列、标题和导航上的数字、项目列表、项目页、日报，都经真的中枢各看一遍。
 */

const WS = 'ws/demo'
const roots: string[] = []
const clock = new FakeClock(new Date(2026, 11, 28, 10).getTime())
let h: EntryHub
let f: FlowLive
let flow = ''

const fileOf = (p: object) => ({
  kind: 'automated',
  workspaces: [WS],
  max_active: 20,
  claim_minutes: 10_080,
  ...p,
})
beforeAll(async () => {
  h = await startEntryHub(roots, {
    principals: Object.fromEntries(Object.entries(LIVE_PEOPLE).map(([id, p]) => [id, fileOf(p)])),
    registry: Object.keys(LIVE_PEOPLE).map((id, i) => roleRecord(i + 1, id, 'automated')),
    hub: { clock },
  })
  commitPrincipals(h.home)
  f = await flowLive({ url: h.hub.url, userToken: h.userToken, people: LIVE_PEOPLE })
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
}, 60_000)
afterAll(async () => {
  await h?.hub.stop()
  cleanRoots(roots)
})

const LAYOUTS = ['columns', 'list', 'projects'] as const
/** 各处的“等你”：都该是同样的几次运行，`others` 是普通的几件，`chats` 是没人来取的几句（日报里算提醒，不在这个数里）。 */
async function everywhere(runs: string[], says: string[], others = 0, chats = 0) {
  const total = runs.length + others + chats
  const counted = total > 0 ? `(${total}) 看板` : '看板'
  for (const layout of LAYOUTS) {
    const { html, text } = await f.page(`/ui/board?layout=${layout}`)
    const groups = [...html.matchAll(/data-group="waiting_you" data-count="(\d+)"/g)]
    const sum = groups.reduce((n, [, count]) => n + Number(count), 0)
    expect([layout, sum]).toEqual([layout, total])
    const shown = [...html.matchAll(/data-run-id="([^"]+)"/g)].map(([, id]) => id)
    expect([layout, shown.sort()]).toEqual([layout, [...runs].sort()])
    expect(html).toContain(`<title>${counted}`)
    for (const s of says) expect([layout, text]).toEqual([layout, expect.stringContaining(s)])
    // 按状态、按项目的直接到运行页；清单先在右边打开，按钮到运行页。
    for (const id of runs) {
      const { html: at } =
        layout === 'list' ? await f.page(`/ui/board?layout=list&item=${id}`) : { html }
      expect(at).toContain(`href="/ui/runs/${id}"`)
    }
  }
  // 导航上的数字在别的页上也一样：和看板一样多的那个角标，手机和电脑各一个。
  const inbox = (await f.page('/ui/inbox')).html
  const badges = [...inbox.matchAll(/等你 <\/span>(\d+)/g)].map(([, n]) => Number(n))
  expect(badges).toEqual(total > 0 ? [total, total] : [])
  const project = await f.page('/ui/projects/demo')
  const [, section = ''] = project.html.match(/data-section="waiting"([\s\S]*?)<\/section>/) ?? []
  expect([...section.matchAll(/data-run-id="([^"]+)"/g)].map(([, id]) => id).sort()).toEqual(
    [...runs].sort(),
  )
  const list = (await f.page('/ui/projects')).html
  expect(list.match(/data-count="waiting">(\d+)/)?.[1] ?? '0').toBe(String(total))
  const today = (await f.user('GET', '/v1/reports/daily?today=true')).body.data.report
  expect(today.waiting.runs ?? 0).toBe(runs.length)
  expect(today.waiting.questions + today.waiting.unclaimed).toBe(others)
  /** 收件箱里工作流的那几条，和停下的、轮到看的是同一回事。 */
  const items = (await f.user('GET', '/v1/inbox')).body.data.items as { id: string; body: string }[]
  return items.filter((i) => i.id.startsWith('flow.') && runs.some((r) => i.body.includes(r)))
}
const ask = (text: string) => ({
  status: 'question',
  summary: '等你定',
  question: text,
  options: [
    { label: '好', description: '照做' },
    { label: '不好', description: '不做' },
  ],
  recommended: '好',
})
const answer = async (id: string) => {
  await f.page(`/ui/tasks/${id}`)
  const r = await f.post(`/ui/tasks/${id}/reply`, { _text: '好' })
  expect(r.status).toBe(303)
}
const plan = (who: string) => ({ plan: `# ${who}的方案\n\n写完了`, unsure: '没有' })

test('一次运行从有人提问、停下来到轮到你看：始终算一件，处理完就没有', async () => {
  await everywhere([], [])
  const run = await f.start(flow, '写一份方案甲')
  await everywhere([], [])
  const [aa, bb, dd] = [await f.claim('aa'), await f.claim('bb'), await f.claim('dd')]

  // 两个一起问，还是一件；那两张任务不再各算一件。
  await f.report(aa, ask('甲要问的'))
  expect(await everywhere([run], ['在问你', '甲要问的'])).toEqual([])
  await f.report(bb, ask('乙要问的'))
  await everywhere([run], ['甲要问的', '乙要问的'])
  // 另有一张普通任务在问，照旧自己算一件。
  const made = await f.user('POST', '/v1/delivery-tasks', {
    workspace: WS,
    goal: '普通的一件',
    assignee: 'cc',
  })
  expect(made.status).toBe(201)
  await f.report(await f.claim('cc'), ask('普通的要问的'))
  await everywhere([run], ['甲要问的', '普通的一件'], 1)
  await f.user('POST', `/v1/tasks/${made.body.data.task.id}/cancel`, {})
  await answer(aa.id)
  await everywhere([run], ['乙要问的'])
  await answer(bb.id)
  await everywhere([], [])

  // 三份有两份没成，停下来；换了人就接着跑。
  const [a2, b2] = [await f.claim('aa'), await f.claim('bb')]
  for (const it of [a2, b2])
    await f.report(it, { status: 'failed', summary: '不成', reason: '额度用完' })
  expect(await everywhere([run], ['等你定'])).toHaveLength(1)
  await f.decide(run, 'swap', { step: 'draft', seat: 1 }, { to: 'cc' })
  await everywhere([], [])
  await f.submit(await f.claim('cc'), '写好了', plan('cc'))
  await f.submit(dd, '写好了', plan('dd'), 'model-d2')
  await f.submit(await f.claim('demo-bot'), '合好了', { plan: '# 合稿', choices: '取了一份' })
  await f.submit(await f.claim('bb'), '可以', { verdict: 'ok' })
  expect(await everywhere([run], ['轮到你看'])).toHaveLength(1)

  // 同时有两次，各算一件；停掉一次只剩一件。
  const other = await f.start(flow, '写一份方案乙')
  await f.report(await f.claim('aa'), ask('丙要问的'))
  await everywhere([run, other], ['轮到你看', '丙要问的'])
  await f.decide(run, 'seen', { step: 'read' })
  await everywhere([other], ['丙要问的'])
  await f.decide(other, 'stop')
  await everywhere([], [])
}, 90_000)

test('没人来取的话和工作流一起等着：各处都是两件，取走一句、停掉一次各少一件', async () => {
  const run = await f.start(flow, '写一份方案己')
  await f.report(await f.claim('aa'), ask('己要问的'))
  const chat = await sayTo(await hubBrowser(h.hub.url, h.userToken), {
    workspace: WS,
    to: 'ee',
    text: '帮我看一眼',
  })
  await everywhere([run], ['己要问的'])
  await clock.advance(16 * 60_000)
  await everywhere([run], ['己要问的', '没人来取'], 0, 1)
  for (const path of ['/ui/projects/demo', '/ui/board?layout=projects']) {
    const { html } = await f.page(path)
    expect(html).toContain(`href="/ui/chats/${chat}"`)
    expect(html).toContain(`href="/ui/runs/${run}"`)
    expect(html).not.toContain('帮我看一眼')
  }
  await f.decide(run, 'stop')
  await everywhere([], ['没人来取'], 0, 1)
  expect((await f.tool('ee', 'task_claim')).body.ok).toBe(true)
  await everywhere([], [])
}, 60_000)

test('同名的两个人问一样的话：各处都是两问，名字带上标识', async () => {
  const names = ['aa', 'bb'] as const
  for (const id of names) writePrincipal(h.home, id, fileOf({ ...LIVE_PEOPLE[id], name: '同名' }))
  const run = await f.start(flow, '写一份方案戊')
  const [aa, bb] = [await f.claim('aa'), await f.claim('bb')]
  for (const it of [aa, bb]) await f.report(it, ask('想问同一件事'))
  const project = (await f.page('/ui/projects/demo')).html
  const places = {
    ...Object.fromEntries(
      await Promise.all(
        LAYOUTS.map(async (l) => [
          l,
          (await f.page(`/ui/board?layout=${l}${l === 'list' ? `&item=${run}` : ''}`)).text,
        ]),
      ),
    ),
    项目页: visibleText(project),
  }
  for (const [where, text] of Object.entries(places))
    for (const id of names)
      expect([where, id, text]).toEqual([
        where,
        id,
        expect.stringContaining(`同名（${id}）：想问同一件事`),
      ])
  const page = (await f.runPage(run)).text
  expect(page.match(/想问同一件事/g)).toHaveLength(2)
  const items = (await f.user('GET', '/v1/inbox')).body.data.items as {
    task_id: string
    body: string
  }[]
  const said = (id: string) => items.find((i) => i.task_id === id)?.body
  expect([page, said(aa.id), said(bb.id)]).toEqual([
    expect.stringMatching(/同名（aa）[\s\S]*同名（bb）/),
    expect.stringContaining('来自：同名（aa）'),
    expect.stringContaining('来自：同名（bb）'),
  ])
  await everywhere([run], ['想问同一件事'])
  await f.decide(run, 'stop')
  for (const id of names) writePrincipal(h.home, id, fileOf(LIVE_PEOPLE[id] as object))
}, 60_000)

test('按别的项目筛选时没有它，标题也不算', async () => {
  const run = await f.start(flow, '写一份方案丁')
  await f.report(await f.claim('aa'), ask('丁要问的'))
  const { html } = await f.page('/ui/board?workspace=ws%2Fglobal')
  expect(html).not.toContain(run)
  expect((await f.page('/ui/board?workspace=ws%2Fdemo')).html).toContain(`data-run-id="${run}"`)
  await f.decide(run, 'stop')
}, 60_000)

test('领了到时间没交：提醒上的按钮去那次运行，在那里换了人，提醒和“等你”都没有了', async () => {
  const aa = LIVE_PEOPLE.aa as object
  writePrincipal(h.home, 'aa', fileOf({ ...aa, claim_minutes: 30 }))
  const run = await f.start(flow, '写一份方案庚')
  const old = await f.claim('aa')
  await clock.advance(40 * 60_000)
  await everywhere([run], [])
  const { html, text } = await f.page('/ui/inbox')
  expect(text).toContain('示例甲（aa）')
  expect(text).toContain('你可以到那次运行里换人；少这一份也够往下做的，也可以不要它。')
  expect(text).not.toMatch(/放回待领|接管|去任务页换手|去处理：/)
  expect(html).toMatch(
    new RegExp(
      `<a[^>]*href="/ui/runs/${run}"[^>]*data-run-link|data-run-link[^>]*href="/ui/runs/${run}"`,
    ),
  )
  await f.decide(run, 'swap', { step: 'draft', seat: 1 }, { to: 'ee', stopped_claim: old.claim })
  expect((await f.page('/ui/inbox')).html).not.toContain(run)
  await everywhere([], [])
  await f.decide(run, 'stop')
  writePrincipal(h.home, 'aa', fileOf(aa))
}, 60_000)

test('设置坏到了时限：提醒写明去修哪里，修好以后随清扫去掉这一句', async () => {
  // 时限改成 1 小时：模拟的钟每 30 秒清扫一次，走满 24 小时太慢。
  const at = join(h.home, 'config', 'flows', 'demo', `${flow.split('/').at(-1)}.yaml`)
  writeFileSync(at, readFileSync(at, 'utf8').replace(/hours: \d+/, 'hours: 1'))
  const run = await f.start(flow, '写一份方案辛')
  const file = join(h.home, 'config', 'principals', 'aa.yaml')
  const good = readFileSync(file)
  const said = async () =>
    (await f.user('GET', '/v1/inbox')).body.data.items.find((i: { id: string }) =>
      i.id.startsWith('flow.'),
    )?.body
  /** 清扫要等读文件，模拟的钟走得比它快，会跳过几次：多扫几次，直到提醒变成要的样子。 */
  const swept = async (done: (body: string | undefined) => boolean) => {
    for (let i = 0; i < 20 && !done(await said()); i++) await clock.advance(30_000)
  }
  writeFileSync(file, 'name: [')
  await clock.advance(3_600_000)
  await swept((body) => body !== undefined)
  expect(await said()).toContain('设置暂时读不出来：角色文件 config/principals/aa.yaml')
  writeFileSync(file, good)
  await swept((body) => !body?.includes('读不出来'))
  expect(await said()).toContain('1 小时的时限')
  expect(await said()).not.toContain('读不出来')
  await f.decide(run, 'stop')
}, 60_000)
