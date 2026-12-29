import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import {
  type FlowDecision,
  type FlowWorkStep,
  readPrincipal,
  stepDeliverable,
} from '@raindown/core'
// @ts-expect-error 这个包没有类型
import { JSDOM } from 'jsdom'
import { createSourceService } from '../src/data/sources.ts'
import type { RunView } from '../src/flows/types.ts'
import { flowTask } from './basis-fixtures.ts'
import { WS } from './delivery-fixtures.ts'
import type { FlowHub } from './flow-hub-fixtures.ts'
import {
  dropStates,
  type FlowStates,
  flowStates,
  LEGACY_RUNS,
  openStates,
  STATES_NOW,
} from './flow-states.ts'
import { outcomeEnv } from './outcomes-fixtures.ts'
import { type UiEnv, uiEnv } from './ui-fixtures.ts'
import { visibleText } from './web-wording.ts'

/**
 * 运行页（add-flows 5.3、add-playbook-flows）：全部不开脚本，只交页面上的表单。每种状态长什么样由 `ui-pages.test.ts`
 * 逐页核，这里核做得成、做不成时留下什么。
 */

let ready: FlowStates
let RUNS: FlowStates['runs']
beforeAll(async () => {
  ready = await flowStates()
  RUNS = ready.runs
}, 60_000)
const envs: { u: UiEnv; h: FlowHub }[] = []
afterEach(async () => {
  for (const { u, h } of envs.splice(0)) {
    u.cleanup()
    await h.drop()
  }
})
afterAll(() => dropStates(ready))

/** `projects`：连项目页一起（要带上数据源那一套）。 */
async function setup({ open = true, projects = false } = {}) {
  const h = await openStates(ready)
  const base = projects ? await outcomeEnv({ roles: true }) : undefined
  const refuse = (): never => {
    throw new Error('这里用不到')
  }
  const u = await uiEnv({
    roles: true,
    ...(base ? { base } : {}),
    ui: (e) => ({
      now: () => STATES_NOW,
      ...(open ? { flows: { flows: h.service } } : {}),
      ...(base
        ? {
            sources: {
              sources: createSourceService({
                home: e.home,
                tokens: e.tokens as NonNullable<typeof e.tokens>,
                store: () => base.obs,
                readsExternal: () => false,
                now: () => STATES_NOW,
              }),
              createProject: async () => refuse(),
              store: () => base.obs,
              prepareWrite: async () => refuse,
              keyFile: () => '',
            },
          }
        : {}),
    }),
  })
  envs.push({ u, h })
  return { u, h, service: h.service, run: (id: string): RunView => h.view(id) }
}

const decide = (run: string, op: string, at: { step?: string; seat?: number } = {}) => {
  const q = new URLSearchParams({
    op,
    ...(at.step ? { step: at.step } : {}),
    ...(at.seat ? { seat: String(at.seat) } : {}),
  })
  return `/ui/runs/${run}/decide?${q}`
}
const DECISIONS: [
  FlowDecision['op'],
  keyof FlowStates['runs'],
  { step?: string; seat?: number },
  object,
][] = [
  ['swap', 'person_unfit', { step: 'review', seat: 1 }, { to: 'cc' }],
  ['drop', 'running', { step: 'draft', seat: 2 }, {}],
  ['rework', 'your_turn', { step: 'merge', seat: 1 }, { _note: '第三节补上花费' }],
  ['once_more', 'back_exhausted', { step: 'review' }, {}],
  ['use_as_is', 'back_exhausted', { step: 'review' }, {}],
  ['more_time', 'deadline', {}, { hours: '5' }],
  ['seen', 'your_turn', { step: 'confirm' }, {}],
  ['stop', 'running', {}, {}],
]
test.each(DECISIONS)('运行页上能点：%s', async (op, state, at, fields) => {
  const { u, run } = await setup()
  const id = RUNS[state]
  await u.get(`/ui/runs/${id}`)
  const seq = run(id).seq
  const r = await u.post(decide(id, op, at), fields as Record<string, string>)
  expect([r.status, r.location]).toEqual([303, `/ui/runs/${id}`])
  expect(run(id).seq).toBeGreaterThan(seq)
})

test('就用这一版：复核选的照旧写，旁边注明是他决定的；再退回就没有这句', async () => {
  const { u, run } = await setup()
  const id = RUNS.back_exhausted
  const review = (html: string) => {
    const at = html.indexOf('data-step="review"')
    return visibleText(html.slice(at, html.indexOf('data-step="confirm"', at)))
  }
  const said = '你决定就用这一版'
  expect((await u.get(`/ui/runs/${id}`)).html).not.toContain(said)
  await u.post(decide(id, 'use_as_is', { step: 'review' }), {})
  const { html } = await u.get(`/ui/runs/${id}`)
  expect(review(html)).toContain(said)
  expect(review(html)).toContain('要改')
  // 只写在复核那一格；合稿那格上次的意见不沾。图上（宽屏、手机各一份）也写。
  const list = html.slice(html.indexOf('data-section="steps"'))
  expect(list.split(said)).toHaveLength(2)
  expect(html.split(said)).toHaveLength(4)
  await u.post(decide(id, 'rework', { step: 'merge', seat: 1 }), { _note: '还是改一下' })
  expect(run(id).status).toBe('running')
  expect((await u.get(`/ui/runs/${id}`)).html).not.toContain(said)
})

test('旧页面上点：被拒，出最新的样子，写的字还在，什么都没变', async () => {
  const { u, h, run } = await setup()
  const id = RUNS.turn_late
  await u.get(`/ui/runs/${id}`)
  await h.decide(id, { op: 'more_time', hours: 30 })
  const before = run(id)
  const r = await u.post(decide(id, 'rework', { step: 'merge', seat: 1 }), {
    _note: '第三节补上花费',
  })
  expect([r.status, r.html.includes('第三节补上花费')]).toEqual([409, true])
  expect(visibleText(r.html)).toContain('又有了新的进展')
  // 正在看的错误不被自动刷新冲掉。
  expect(r.html).not.toContain('data-refresh')
  expect(run(id)).toEqual(before)
})

test('轮到它的那一轮已经过去，写的字没有框可放时单独给回去', async () => {
  const { u, service, run } = await setup()
  const id = RUNS.your_turn
  await u.get(`/ui/runs/${id}`)
  await service.decide(id, { op: 'stop' }, run(id).seq)
  const r = await u.post(decide(id, 'rework', { step: 'merge', seat: 1 }), {
    _note: '第三节补上花费',
  })
  expect(r.html).toMatch(/data-kept[\s\S]*第三节补上花费/)
})

test('换人：原来那位还在做的，要先勾已经停手', async () => {
  const { u, h, run } = await setup()
  const id = RUNS.running
  await u.get(`/ui/runs/${id}`)
  const at = { step: 'draft', seat: 2 }
  const no = await u.post(decide(id, 'swap', at), { to: 'demo-bot' })
  expect(no.status).toBeGreaterThanOrEqual(400)
  expect(visibleText(no.html)).toContain('已经停手')
  const yes = await u.post(decide(id, 'swap', at), {
    to: 'demo-bot',
    stopped_claim: h.claimOf(h.taskOf(id, 'draft', 2)),
  })
  expect(yes.status).toBe(303)
  expect(run(id).rows[0]?.[0]?.seats[1]?.who.id).toBe('demo-bot')
})

test('手机上收起来的退回框没有脚本也交得上，没写的退回来时开着；并列要处理的几件，不替他选人、按钮一样重', async () => {
  const { u, run } = await setup()
  const id = RUNS.your_turn
  const { html } = await u.get(`/ui/runs/${id}`)
  const fold = html.slice(html.indexOf('data-fold-return'))
  expect(html).toMatch(/<details[^>]*data-fold-return=""(?![^>]* open)/)
  const form = fold.slice(0, fold.indexOf('</details>'))
  expect(form).toContain(
    `action="${decide(id, 'rework', { step: 'merge', seat: 1 }).replaceAll('&', '&amp;')}"`,
  )
  expect(form).toContain('name="_note"')
  expect(form).toContain(`name="seen" value="${run(id).seq}"`)
  const empty = await u.post(decide(id, 'rework', { step: 'merge', seat: 1 }), { _note: '' })
  expect(empty.html).toMatch(/<details[^>]*data-fold-return=""[^>]* open/)

  const two = (await u.get(`/ui/runs/${RUNS.two_pauses}`)).html
  const pauses = two.slice(two.indexOf('data-pause='), two.indexOf('data-section="canvas"'))
  expect(pauses.match(/name="to"/g)?.length).toBeGreaterThan(1)
  expect(pauses).not.toMatch(/<option value="[^"]+" selected/)
  expect(pauses).not.toMatch(/<button[^>]*bg-primary/)
})

test('点了一个决定、问题还没解除：停下的原因照样在最前面', async () => {
  const { u, run } = await setup()
  const id = RUNS.two_pauses
  await u.get(`/ui/runs/${id}`)
  await u.post(decide(id, 'more_time'), { hours: '5' })
  const left = run(id).pauses
  expect(left.map((p) => p.pause.reason)).toEqual(['not_enough'])
  const { html } = await u.get(`/ui/runs/${id}`)
  expect(visibleText(html)).toContain(left[0]?.message ?? '')
  expect(html.indexOf('data-pause=')).toBeLessThan(html.indexOf('data-step='))
})

test('服务写的句子原样显示：重名带标识，页面不替换', async () => {
  const { u, h, run } = await setup()
  h.edit('cc', { name: '示例乙' })
  const { html } = await u.get(`/ui/runs/${RUNS.two_pauses}`)
  const text = visibleText(html)
  for (const p of run(RUNS.two_pauses).pauses) expect(text).toContain(p.message)
  expect(text).toContain('示例乙（cc）')
})

test('没填对的：退回没写话、延长没写数字、没选换成谁，都说清楚，不动那次运行', async () => {
  const { u, run } = await setup()
  const cases: [string, string, object, string][] = [
    [RUNS.your_turn, 'rework', { _note: ' ' }, '写一句哪里要改'],
    [RUNS.your_turn, 'rework', { _note: '长'.repeat(301) }, '写的话太长了'],
    [RUNS.deadline, 'more_time', { hours: '很多' }, '时间没填对'],
    [RUNS.person_unfit, 'swap', {}, '还没选换成谁'],
  ]
  for (const [id, op, fields, says] of cases) {
    await u.get(`/ui/runs/${id}`)
    const before = run(id)
    const at =
      op === 'rework'
        ? { step: 'merge', seat: 1 }
        : op === 'swap'
          ? { step: 'review', seat: 1 }
          : {}
    const r = await u.post(decide(id, op, at), fields as Record<string, string>)
    expect([op, r.status, visibleText(r.html).includes(says)]).toEqual([op, 422, true])
    expect(run(id)).toEqual(before)
  }
})

test('看板和任务页都能到那次运行，写明是哪个工作流的哪一步', async () => {
  const { u } = await setup()
  const { deliverable } = await u.create()
  if (deliverable === null) throw new Error('没有约定')
  const id = flowTask(u.store, 't-flow-1', {
    workspace: WS,
    deliverable,
    role: 'bot2',
    basis: { run_id: RUNS.running },
  })
  for (const url of ['/ui/board', `/ui/tasks/${id}`]) {
    const { html } = await u.get(url)
    expect([url, html.includes(`href="/ui/runs/${RUNS.running}"`)]).toEqual([url, true])
    expect(visibleText(html)).toContain('多方独立出方案')
    expect(visibleText(html)).toContain('独立写一份方案')
  }
})

test('怎么选只写给 bot：领到的说明里有，任务页上没有，字段和结论写成中文', async () => {
  const { u, h } = await setup()
  const step: FlowWorkStep = h.stepOf(RUNS.running, 'review')
  const id = flowTask(u.store, 't-flow-1', {
    workspace: WS,
    deliverable: stepDeliverable(step),
    role: 'bot2',
    goal: step.goal,
    basis: { run_id: RUNS.running, step: 'review' },
  })
  const claimed = await u.roleCall(3, 'POST', `/v1/tasks/${id}/claim`, {})
  const { brief, claim } = claimed.body.data
  expect(brief.deliverable).toMatchObject({
    fields_reduced: false,
    fields: [
      {
        name: 'verdict',
        options: ['ok', 'fix'],
        help: '选 fix 会退回上一步重做，没有必须改的选 ok',
      },
      { name: 'must' },
    ],
  })
  const page = async () => {
    const text = visibleText((await u.get(`/ui/tasks/${id}`)).html)
    expect(text).toContain(step.goal)
    expect(text).toContain('结论（必填）')
    for (const word of ['会退回上一步重做', 'verdict', 'must', 'fix'])
      expect([word, text.includes(word)]).toEqual([word, false])
    return text
  }
  await page()
  const sent = await u.roleCall(3, 'POST', `/v1/tasks/${id}/report`, {
    claim_id: claim.claim_id,
    idempotency_key: 'k-1',
    status: 'ready',
    summary: '有一处要改',
    fields: { verdict: 'fix', must: '补上费用' },
  })
  expect(sent.body.ok).toBe(true)
  const text = await page()
  for (const word of ['要改', '必须改的', '补上费用']) expect(text).toContain(word)
})

test('没接上工作流的中枢：地址不存在，看板、项目页、任务页、角色页没有任何入口', async () => {
  const { u } = await setup({ open: false, projects: true })
  const { deliverable, workspace } = await u.create()
  if (deliverable === null) throw new Error('没有约定')
  const id = flowTask(u.store, 't-flow-1', { workspace, deliverable, role: 'bot2' })
  for (const url of [`/ui/runs/${RUNS.running}`])
    expect([url, (await u.get(url)).status]).toEqual([url, 404])
  for (const url of ['/ui/board', '/ui/projects/demo', `/ui/tasks/${id}`])
    expect([url, /\/flows|\/ui\/runs\//.test((await u.get(url)).html)]).toEqual([url, false])
  expect((await u.get('/ui/roles/bot')).html).not.toContain('name="model"')
})

test('工作流单独存的时候的地址：写明不用了，带到项目页的做法那一节', async () => {
  const { u } = await setup({ projects: true })
  for (const url of ['/ui/projects/product-app/new-flow', '/ui/projects/product-app/flows/plan']) {
    const { status, html } = await u.get(url)
    expect([url, status]).toEqual([url, 404])
    expect(visibleText(html)).toContain('这个地址不用了')
    expect(html).toContain('href="/ui/projects/product-app#playbooks"')
  }
})

test('没登录、别的网站来的：看不到，也改不了', async () => {
  const { u, run } = await setup()
  const id = RUNS.running
  const url = decide(id, 'stop')
  const before = run(id)
  for (const o of [{ cookie: null }, { origin: 'https://evil.example' }]) {
    const r = await u.post(url, { seen: String(before.seq) }, o)
    expect([401, 403]).toContain(r.status)
  }
  expect(run(id)).toEqual(before)
  const r = await u.get(`/ui/runs/${id}`, { cookie: null })
  expect([r.status, r.html.includes('多方独立出方案')]).toEqual([401, false])
})

test('角色页填用的模型：记进文件，留空就清掉，旧页面没带这一项不动它', async () => {
  const { u } = await setup()
  const at = '/ui/roles/bot'
  const model = async () => {
    const r = await readPrincipal(u.home, 'bot')
    return r.state === 'ok' ? r.principal.model : r.state
  }
  const page = await u.get(at)
  // 这一项收在折叠里，折叠的标题要写出来，不展开也知道在哪填。
  expect(visibleText(page.html)).toContain('改名称、项目、能做什么和用的模型')
  const current = await readPrincipal(u.home, 'bot')
  if (current.state !== 'ok') throw new Error('读不到角色')
  const p = current.principal
  const rest = {
    name: p.name,
    workspaces: [...p.workspaces],
    can: [...p.can],
    claim_minutes: String(p.claim_minutes),
    max_active: String(p.max_active ?? 1),
  }
  expect((await u.post(at, { ...rest, model: ' model-a ' })).status).toBe(303)
  expect(await model()).toBe('model-a')
  // 别的角色页列出已经用过的写法。
  expect(visibleText((await u.get('/ui/roles/bot2')).html)).toContain('model-a')
  expect((await u.post(at, rest)).status).toBe(303)
  expect(await model()).toBe('model-a')
  const long = await u.post(at, { ...rest, model: '长'.repeat(61) })
  expect([long.status, visibleText(long.html).includes('1–60')]).toEqual([422, true])
  expect((await u.post(at, { ...rest, model: '' })).status).toBe(303)
  expect(await model()).toBeUndefined()
  // 新建时没有这一项。
  expect((await u.get('/ui/roles/new/start')).html).not.toContain('name="model"')
})

test('到时间没交：写明它再交也不收，能换人；少一份也够的能不要', async () => {
  const { u, run } = await setup()
  const id = RUNS.overdue
  const late = run(id)
    .rows.flat()
    .flatMap((s) => s.seats)
    .find((s) => s.state === 'expired')
  expect(late?.offers).toMatchObject([
    { op: 'swap', blocked: null },
    { op: 'drop', blocked: null },
  ])
  const page = visibleText((await u.get(`/ui/runs/${id}`)).html)
  expect(page).toContain('到时间还没交')
  expect(page).toContain('它再交也不收了，要换人来做；少这一份也够往下做的，可以不要它。')
  expect(page).not.toContain('再等等')
})

test('升级前开始的：写明只能看，停得掉，别的都点不了', async () => {
  const { u, service } = await setup()
  const id = LEGACY_RUNS.held
  const { html } = await u.get(`/ui/runs/${id}`)
  const ops = [...html.matchAll(/\/decide\?op=(\w+)/g)].map(([, op]) => op)
  expect([...new Set(ops)]).toEqual(['stop'])
  expect(visibleText(html)).toContain('合成一稿')
  const no = await u.post(decide(id, 'more_time'), { hours: '5' }, { handmade: true })
  expect(no.status).toBeGreaterThanOrEqual(400)
  expect(service.run(id)).toMatchObject({ data: { legacy: true, status: 'paused' } })
  await u.get(`/ui/runs/${id}`)
  expect((await u.post(decide(id, 'stop'), {})).status).toBe(303)
  expect(service.run(id)).toMatchObject({ data: { status: 'stopped', offers: [] } })
})

const script = await Bun.file(new URL('../src/ui/static/app.js', import.meta.url)).text()

test('自动刷新：选着字、刚交了在等回应时不刷；从缓存返回时恢复', async () => {
  const { u } = await setup()
  const { html } = await u.get(`/ui/runs/${RUNS.your_turn}`)
  const { window } = new JSDOM(html, {
    url: 'http://127.0.0.1/ui/runs/x',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  })
  const every: (() => void)[] = []
  window.setInterval = (run: () => void) => every.push(run)
  let reloads = 0
  window._virtualConsole.removeAllListeners('jsdomError')
  window._virtualConsole.on('jsdomError', (error: Error) => {
    if (/navigation/i.test(error.message)) reloads++
    else throw error
  })
  window.eval(script)
  const tick = () => {
    const before = reloads
    for (const run of every) run()
    return reloads > before
  }
  const { document } = window
  expect(tick()).toBe(true)
  document.getSelection().selectAllChildren(document.querySelector('main p'))
  expect(tick()).toBe(false)
  document.getSelection().removeAllRanges()
  expect(tick()).toBe(true)
  const form = document.querySelector('main form[method="post"]')
  form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))
  expect(tick()).toBe(false)
  window.dispatchEvent(new window.PageTransitionEvent('pageshow', { persisted: true }))
  expect(tick()).toBe(true)
  window.close()
})
