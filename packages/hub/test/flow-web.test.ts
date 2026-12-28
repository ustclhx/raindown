import { afterEach, expect, test } from 'bun:test'
import type { FlowDecision, FlowDefinition, FlowWorkStep } from '@raindown/core'
import { flowTemplates, readPrincipal, stepDeliverable } from '@raindown/core'
import { createSourceService } from '../src/data/sources.ts'
import type { RunView } from '../src/flows/types.ts'
import { DO, readFlowForm } from '../src/ui/flow-form.ts'
import { flowTask } from './basis-fixtures.ts'
import { WS } from './delivery-fixtures.ts'
import { createFlowFake, FLOW_FAKE } from './flow-fake.ts'
import { dom } from './flow-form-dom.ts'
import { flowDeps, flowProjects, plainFlow } from './flow-pages.ts'
import { outcomeEnv } from './outcomes-fixtures.ts'
import { type UiEnv, uiEnv } from './ui-fixtures.ts'
import { visibleText } from './web-wording.ts'

/**
 * 工作流的网页（add-flows 5.1–5.4）：全部不开脚本，只交页面上的表单。每种状态长什么样由 `ui-pages.test.ts` 逐页核，
 * 这里核做得成、做不成时留下什么。
 */

const envs: UiEnv[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})

/** `projects`：连项目页一起（要带上数据源那一套）。 */
async function setup({ open = true, projects = false } = {}) {
  const fake = createFlowFake()
  const deps = flowDeps(fake)
  const base = projects ? await outcomeEnv({ roles: true }) : undefined
  const refuse = (): never => {
    throw new Error('这里用不到')
  }
  const u = await uiEnv({
    roles: true,
    ...(base ? { base } : {}),
    ui: (e) => ({
      now: () => fake.now,
      ...(open ? { flows: deps } : {}),
      ...(base
        ? {
            sources: {
              sources: createSourceService({
                home: e.home,
                tokens: e.tokens as NonNullable<typeof e.tokens>,
                store: () => base.obs,
                readsExternal: () => false,
                now: () => fake.now,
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
  envs.push(u)
  flowProjects(u.home)
  const { service } = fake
  const run = (id: string): RunView => {
    const r = service.run(id)
    if (!r.ok) throw new Error(r.error.message)
    return r.data
  }
  return { u, fake, service, run }
}

const APP = '/ui/projects/demo-app'
const NEW = `${APP}/new-flow?template=three-drafts`
const READY = `${APP}/flows/${FLOW_FAKE.flows.ready}`
const PEOPLE = {
  'who.writer.1': 'aa',
  'who.writer.2': 'bb',
  'who.writer.3': 'cc',
  'who.lead.1': 'demo-bot',
  'who.reviewer.1': 'bb',
  'differ.place.writer': 'yes',
  'differ.step.review': 'yes',
}
const templateStep = (id: string) =>
  flowTemplates()
    .find((t) => t.id === 'three-drafts')
    ?.definition.steps.find((s) => s.id === id) as FlowWorkStep
const ASK = '给首页写三种改版的思路，各说清楚代价。'

test('从空项目开始：选模板、选人、写一段话开跑，全程不用脚本', async () => {
  const { u, service } = await setup({ projects: true })
  const empty = await u.get('/ui/projects/demo-empty')
  expect(visibleText(empty.html)).toContain('几个 bot 一起做一件事，先选一个模板。')
  expect(empty.html).toContain('href="/ui/projects/demo-empty/new-flow"')
  const choose = await u.get('/ui/projects/demo-empty/new-flow')
  expect(choose.html).toContain('template=three-drafts')
  const url = '/ui/projects/demo-empty/new-flow?template=three-drafts'
  const page = await u.get(url)
  expect(visibleText(page.html)).toContain('一次有 5 份活')
  const saved = await u.post(url, { do: DO.save, ...PEOPLE })
  expect([saved.status, saved.location]).toEqual([
    303,
    '/ui/projects/demo-empty/flows/three-drafts?saved=1',
  ])
  const flow = await u.get(saved.location ?? '')
  expect(visibleText(flow.html)).toContain('存好了')
  const started = await u.post('/ui/projects/demo-empty/flows/three-drafts/start', { ask: ASK })
  expect(started.status).toBe(303)
  expect(started.location).toMatch(/^\/ui\/runs\/r-/)
  expect((await u.get(started.location ?? '')).html).toContain(ASK)
  const got = await service.get(FLOW_FAKE.empty, 'three-drafts')
  expect(got.ok && got.data.definition?.places.writer).toEqual({
    who: ['aa', 'bb', 'cc'],
    different_models: true,
  })
})

test('一个模板加两次：文件和名字都不撞', async () => {
  const { u, service } = await setup()
  const name = u.hidden((await u.get(NEW)).html.replaceAll('id="f-name"', ''), 'name')
  const r = await u.post(NEW, { do: DO.save, name, ...PEOPLE })
  expect(r.location).toBe(`${APP}/flows/three-drafts-2?saved=1`)
  const got = await service.get(FLOW_FAKE.workspace, 'three-drafts-2')
  expect(got.ok && got.data.name).toBe('多方独立出方案 2')
})

test('没选全存不了，错写在那一格旁边，选好的留着；加人减人只重出表单', async () => {
  const { u, service } = await setup()
  const before = await service.list(FLOW_FAKE.workspace)
  const r = await u.post(NEW, {
    do: DO.save,
    ...PEOPLE,
    'who.writer.2': '',
    'who.lead.1': '',
  })
  expect(r.status).toBe(422)
  expect(r.html).toMatch(/<option[^>]*value="aa"[^>]*selected/)
  const more = await u.post(NEW, { do: DO.add('writer'), ...PEOPLE })
  expect([more.status, more.html.includes('name="who.writer.4"')]).toEqual([200, true])
  await u.get(NEW)
  const less = await u.post(NEW, { do: DO.drop('writer', 1), ...PEOPLE })
  expect(less.html).not.toContain('name="who.writer.3"')
  expect(less.html).toMatch(/name="who.writer.1"[\s\S]*?value="bb"[^>]*selected/)
  expect(await service.list(FLOW_FAKE.workspace)).toEqual(before)
})

test('没填模型的当场问，和工作流一起存下才记在那个角色上；没存成的不写，字留着', async () => {
  const { u, service } = await setup()
  const who = { ...PEOPLE, 'who.writer.3': 'dd' }
  const asked = await u.post(NEW, { do: DO.save, ...who })
  expect(asked.status).toBe(422)
  expect(asked.html).toContain('name="model.dd"')
  // 填成和别人一样的：都不存，写明和谁一样，他填的还在。
  const same = await u.post(NEW, { do: DO.save, ...who, 'model.dd': 'model-a' })
  expect(same.status).toBe(422)
  expect(visibleText(same.html)).toContain('用的是同一个模型')
  const people = await service.people(FLOW_FAKE.workspace)
  expect(people.ok && people.data.people.find((p) => p.id === 'dd')?.model).toBeNull()
  expect(same.html).toMatch(/<input[^>]*name="model.dd"[^>]*value="model-a"/)
  expect((await u.post(NEW, { do: DO.save, ...who, 'model.dd': 'model-e' })).status).toBe(303)
  const after = await service.people(FLOW_FAKE.workspace)
  expect(after.ok && after.data.people.find((p) => p.id === 'dd')?.model).toBe('model-e')
})

test('像密钥的模型不写回页面', async () => {
  const { u } = await setup()
  const key = ['sk', 'ant', 'api03', 'x'.repeat(60)].join('-')
  await u.post(NEW, { do: DO.save, ...PEOPLE, 'who.writer.3': 'dd' })
  const r = await u.post(NEW, {
    do: DO.save,
    ...PEOPLE,
    'who.writer.3': 'dd',
    'model.dd': key,
  })
  expect(r.status).toBe(422)
  expect(r.html).toContain('name="model.dd"')
  expect(r.html).not.toContain(key)
})

test('存的时候别处已经改过：不覆盖，选好的留着，再点一次才存', async () => {
  const { u, service } = await setup()
  await u.get(READY)
  const now = await service.get(FLOW_FAKE.workspace, 'three-drafts')
  if (!now.ok || now.data.definition === null) throw new Error('没有工作流')
  const other = { ...now.data.definition, use_when: '别处改过的' }
  const changed = await service.save(FLOW_FAKE.workspace, other, now.data.version)
  const mine = { ...PEOPLE, 'who.lead.1': 'cc', 'who.reviewer.1': 'demo-bot' }
  const late = await u.post(READY, { do: DO.save, ...mine })
  expect(late.status).toBe(409)
  expect(visibleText(late.html)).toContain('刚刚在别处改过')
  expect(late.html).toMatch(/name="who.lead.1"[\s\S]*?value="cc"[^>]*selected/)
  const still = await service.get(FLOW_FAKE.workspace, 'three-drafts')
  expect(still.ok && changed.ok && still.data.version === changed.data.version).toBe(true)
  expect((await u.post(READY, { do: DO.save, ...mine })).status).toBe(303)
})

test('旧页面上开跑、删：被拒，写的话还在；打开以后被删了的也一样', async () => {
  const { u, service } = await setup()
  await u.get(READY)
  const count = service.runs(FLOW_FAKE.workspace, 50).length
  const late = await u.post(`${READY}/start`, { ask: ASK, version: 'old' })
  expect([late.status, late.html.includes(ASK)]).toEqual([409, true])
  expect((await u.post(`${READY}/remove`, { version: 'old' })).status).toBe(409)
  expect(service.runs(FLOW_FAKE.workspace, 50)).toHaveLength(count)
  const now = await service.get(FLOW_FAKE.workspace, 'three-drafts')
  await service.remove(FLOW_FAKE.workspace, 'three-drafts', now.ok ? now.data.version : '')
  const gone = await u.post(`${READY}/start`, { ask: ASK })
  expect([gone.status, gone.html.includes(ASK)]).toEqual([404, true])
})

test('开跑点两下只开一次；到上限写明原因，话还在', async () => {
  const { u, service } = await setup()
  const page = await u.get(READY)
  const _key = u.hidden(page.html, '_key')
  const one = await u.post(`${READY}/start`, { ask: ASK, _key })
  const two = await u.post(`${READY}/start`, { ask: ASK, _key })
  expect(one.location).toBe(two.location)
  expect(service.runs(FLOW_FAKE.workspace, 50).filter((r) => r.ask === ASK)).toHaveLength(1)
  const full = await u.post('/ui/projects/demo-full/flows/three-drafts/start', { ask: ASK })
  expect([full.status, full.html.includes(ASK)]).toEqual([409, true])
  expect(visibleText(full.html)).toContain('等一次结束再开')
})

test('加一步复核、加一步“我来看”：先出来再选人，复核缺省要用不同的模型', async () => {
  const { u, fake, service } = await setup()
  await plainFlow(fake.service)
  const plain = `${APP}/flows/one-draft`
  const added = await u.post(plain, { do: DO.addReview, 'who.writer.1': 'aa' })
  expect(added.html).toMatch(/<input[^>]*name="differ.step.review"[^>]*checked/)
  const both = await u.post(plain, {
    do: DO.addRead,
    'who.writer.1': 'aa',
    'who.reviewer.1': 'bb',
  })
  expect(both.html).not.toContain(`value="${DO.addRead}"`)
  const r = await u.post(plain, {
    do: DO.save,
    'who.writer.1': 'aa',
    'who.reviewer.1': 'bb',
    'differ.step.review': 'yes',
  })
  expect(r.status).toBe(303)
  const got = await service.get(FLOW_FAKE.workspace, 'one-draft')
  const steps = (got.ok && got.data.definition?.steps) || []
  expect(steps.map((s) => s.id)).toEqual(['draft', 'review', 'read'])
  // 加的这一步和模板里的复核写得一样。
  expect(steps[1]).toMatchObject({ goal: templateStep('review').goal })
})

test('去掉几份以后，最少要到几份跟着降，不会存不了', () => {
  const template = createFlowFake()
    .service.templates()
    .find((t) => t.id === 'three-drafts')?.definition as FlowDefinition
  const def = { ...template, places: { ...template.places, writer: { who: ['aa', 'bb', 'cc'] } } }
  const f = readFlowForm(def, new Map([['do', [DO.drop('writer', 3)]]]))
  expect(f.def.places.writer?.who).toEqual(['aa', 'bb'])
  const merge = f.def.steps.find((s) => s.id === 'merge')
  expect(merge && 'at_least' in merge ? merge.at_least : null).toBeLessThanOrEqual(2)
})

const { runs: RUNS } = FLOW_FAKE
const decide = (run: string, op: string, at: { step?: string; seat?: number } = {}) => {
  const q = new URLSearchParams({
    op,
    ...(at.step ? { step: at.step } : {}),
    ...(at.seat ? { seat: String(at.seat) } : {}),
  })
  return `/ui/runs/${run}/decide?${q}`
}
const DECISIONS: [FlowDecision['op'], string, { step?: string; seat?: number }, object][] = [
  ['swap', RUNS.person_unfit, { step: 'review', seat: 1 }, { to: 'cc' }],
  ['drop', RUNS.running, { step: 'draft', seat: 2 }, {}],
  ['rework', RUNS.your_turn, { step: 'merge', seat: 1 }, { _note: '第三节补上花费' }],
  ['once_more', RUNS.back_exhausted, { step: 'review' }, {}],
  ['use_as_is', RUNS.back_exhausted, { step: 'review' }, {}],
  ['more_time', RUNS.deadline, {}, { hours: '5' }],
  ['seen', RUNS.your_turn, { step: 'read' }, {}],
  ['stop', RUNS.running, {}, {}],
]
test.each(DECISIONS)('运行页上能点：%s', async (op, id, at, fields) => {
  const { u, run } = await setup()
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
    return visibleText(html.slice(at, html.indexOf('data-step="read"', at)))
  }
  const said = '你决定就用这一版'
  expect((await u.get(`/ui/runs/${id}`)).html).not.toContain(said)
  await u.post(decide(id, 'use_as_is', { step: 'review' }), {})
  const { html } = await u.get(`/ui/runs/${id}`)
  expect(review(html)).toContain(said)
  expect(review(html)).toContain('要改')
  // 只写在复核那一格；合稿那格上次的意见不沾。
  expect(html.split(said)).toHaveLength(2)
  await u.post(decide(id, 'rework', { step: 'merge', seat: 1 }), { _note: '还是改一下' })
  expect(run(id).status).toBe('running')
  expect((await u.get(`/ui/runs/${id}`)).html).not.toContain(said)
})

test('旧页面上点：被拒，出最新的样子，写的字还在，什么都没变', async () => {
  const { u, fake, run } = await setup()
  await u.get(`/ui/runs/${RUNS.your_turn}`)
  fake.touch(RUNS.your_turn)
  const before = run(RUNS.your_turn)
  const r = await u.post(decide(RUNS.your_turn, 'rework', { step: 'merge', seat: 1 }), {
    _note: '第三节补上花费',
  })
  expect([r.status, r.html.includes('第三节补上花费')]).toEqual([409, true])
  expect(visibleText(r.html)).toContain('又有了新的进展')
  // 正在看的错误不被自动刷新冲掉。
  expect(r.html).not.toContain('data-refresh')
  expect(run(RUNS.your_turn)).toEqual(before)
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
  const { u, fake, run } = await setup()
  const id = RUNS.running
  await u.get(`/ui/runs/${id}`)
  const at = { step: 'draft', seat: 2 }
  const no = await u.post(decide(id, 'swap', at), { to: 'demo-bot' })
  expect(no.status).toBeGreaterThanOrEqual(400)
  expect(visibleText(no.html)).toContain('已经停手')
  const yes = await u.post(decide(id, 'swap', at), {
    to: 'demo-bot',
    stopped_claim: fake.claimOf(id, 'draft', 2),
  })
  expect(yes.status).toBe(303)
  expect(run(id).rows[0]?.[0]?.seats[1]?.who.id).toBe('demo-bot')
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
  const { u, fake, run } = await setup()
  fake.setName('cc', '示例乙')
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
  const { u } = await setup()
  const step = templateStep('review')
  const id = flowTask(u.store, 't-flow-1', {
    workspace: WS,
    deliverable: stepDeliverable('three-drafts', step),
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
      { name: 'must', help: '一行一条' },
    ],
  })
  const page = async () => {
    const text = visibleText((await u.get(`/ui/tasks/${id}`)).html)
    expect(text).toContain(step.goal)
    expect(text).toContain('结论（必填）')
    for (const word of ['会退回上一步重做', '一行一条', 'verdict', 'must', 'fix'])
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
  for (const url of [NEW, READY, `/ui/runs/${RUNS.running}`])
    expect([url, (await u.get(url)).status]).toEqual([url, 404])
  for (const url of ['/ui/board', APP, `/ui/tasks/${id}`])
    expect([url, /\/flows|\/ui\/runs\//.test((await u.get(url)).html)]).toEqual([url, false])
  expect((await u.get('/ui/roles/bot')).html).not.toContain('name="model"')
})

test('还没有工作流的项目：项目页只多出“工作流”那一节，别处和没接上时一字不差', async () => {
  const pageOf = async (open: boolean) => {
    const { u } = await setup({ open, projects: true })
    const { document } = dom((await u.get('/ui/projects/demo-empty')).html)
    const section = document.querySelector('[data-section="flows"]')
    section?.remove()
    // 示例里别的项目有在等他的运行，导航上的数字算着它们；这个项目自己的“等你”照样要一样。
    for (const badge of document.querySelectorAll(
      'nav [data-slot="badge"], aside [data-slot="badge"]',
    ))
      badge.remove()
    return { had: section !== null, html: document.documentElement.outerHTML }
  }
  const [off, on] = [await pageOf(false), await pageOf(true)]
  expect([off.had, on.had]).toEqual([false, true])
  // 表单的一次性编号每次打开都不同。
  const same = (html: string) => html.replace(/(name="_key" value=")[^"]*/g, '$1')
  expect(same(on.html)).toBe(same(off.html))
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
  for (const page of [`/ui/runs/${id}`, READY, NEW]) {
    const r = await u.get(page, { cookie: null })
    expect([page, r.status, r.html.includes('多方独立出方案')]).toEqual([page, 401, false])
  }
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
  const id = FLOW_FAKE.states.overdue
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
