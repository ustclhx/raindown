import { afterEach, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type FlowDefinition, type FlowStep, ok, readPrincipal } from '@raindown/core'
// @ts-expect-error 这个包没有类型
import { JSDOM } from 'jsdom'
import type { FlowView } from '../src/flows/types.ts'
import { DO } from '../src/ui/flow-form.ts'
import { createFlowFake, FLOW_FAKE } from './flow-fake.ts'
import { type Filled, shown } from './flow-form-dom.ts'
import { flowDeps, flowProjects, plainFlow } from './flow-pages.ts'
import { type UiEnv, uiEnv } from './ui-fixtures.ts'
import { visibleText } from './web-wording.ts'

/**
 * 工作流的网页：打开以后别处变了、同一张表单交两次、返回去改了再交。都照浏览器的做法，把页面上那张表单
 * 原样交回去（`shown`），只改使用者动过的那几项；不该丢的一样都不能丢。
 */

const envs: UiEnv[] = []
const windows: { close(): void }[] = []
afterEach(() => {
  for (const w of windows.splice(0)) w.close()
  for (const e of envs.splice(0)) e.cleanup()
})

async function setup() {
  const fake = createFlowFake()
  const flows = flowDeps(fake)
  const u = await uiEnv({ roles: true, ui: () => ({ now: () => fake.now, flows }) })
  envs.push(u)
  flowProjects(u.home)
  return { u, fake, flows, service: fake.service }
}
type Env = Awaited<ReturnType<typeof setup>>

const WS = FLOW_FAKE.workspace
const APP = '/ui/projects/demo-app'
const PLAIN = `${APP}/flows/one-draft`
const READY = `${APP}/flows/${FLOW_FAKE.flows.ready}`
const ASK = '给首页写三种改版的思路，各说清楚代价。'

const saveOf = (html: string, over: Filled = {}, form = 'flow-edit') => ({
  ...shown(html, form),
  ...over,
  do: DO.save,
})
const without = (fields: Filled, name: string): Filled =>
  Object.fromEntries(Object.entries(fields).filter(([k]) => k !== name))

const read = async ({ service }: Env, id: string): Promise<FlowView & { def: FlowDefinition }> => {
  const r = await service.get(WS, id)
  if (!r.ok || r.data.definition === null) throw new Error('没有这个工作流')
  return { ...r.data, def: r.data.definition }
}
/** 别处改了这个工作流。 */
async function elsewhere(e: Env, id: string, change: (def: FlowDefinition) => void) {
  const { def, version } = await read(e, id)
  const next = structuredClone(def)
  change(next)
  const r = await e.service.save(WS, next, version)
  if (!r.ok) throw new Error(JSON.stringify(r.error))
}
const review: FlowStep = {
  id: 'review',
  by: 'reviewer',
  goal: '逐条写必须改和可以不改的',
  after: ['draft'],
  not_by: ['draft'],
  gives: { verdict: ['ok', 'fix'], 'must?': 'list' },
  back: { when: { verdict: 'fix' }, max: 2 },
}
const readStep: FlowStep = { id: 'read', by: 'owner', after: ['review'], shows: 'draft.plan' }
/** 打开着的旧页面存一次，被拦下后照重出的那张再存一次。 */
async function saveTwice({ u }: Env, url: string, first: Filled) {
  const late = await u.post(url, first)
  expect(late.status).toBe(409)
  const again = await u.post(url, saveOf(late.html))
  expect([again.status, visibleText(again.html)]).toEqual([303, ''])
  return late
}

// ---------- 旧页面 ----------

test('旧页面存两次：别处新加的步骤、规则、候补、人数、名字都还在，他改的也在', async () => {
  const e = await setup()
  await plainFlow(e.service)
  const { html } = await e.u.get(PLAIN)
  await elsewhere(e, 'one-draft', (def) => {
    def.name = '别处改的名字'
    def.places.writer = { who: ['aa'], backup: ['cc'] }
    def.places.reviewer = { who: ['bb'] }
    def.steps = [...def.steps, { ...review, other_model: ['draft'] } as FlowStep, readStep]
  })
  await saveTwice(e, PLAIN, saveOf(html, { 'who.writer.1': 'demo-bot' }))
  const { def, name } = await read(e, 'one-draft')
  expect(name).toBe('别处改的名字')
  expect(def.places).toEqual({
    writer: { who: ['demo-bot'], backup: ['cc'] },
    reviewer: { who: ['bb'] },
  })
  expect(def.steps.slice(1)).toEqual([{ ...review, other_model: ['draft'] } as FlowStep, readStep])
})

test('旧页面上看过的规则别处才勾上：他没动过就照新的；他自己去掉的留着去掉', async () => {
  const e = await setup()
  await elsewhere(e, 'three-drafts', (def) => {
    for (const s of def.steps) if (s.id === 'review' && 'other_model' in s) delete s.other_model
  })
  const { html } = await e.u.get(READY)
  await elsewhere(e, 'three-drafts', (def) => {
    for (const s of def.steps) if (s.id === 'review' && 'gives' in s) s.other_model = ['merge']
  })
  const mine = without(saveOf(html, { 'who.lead.1': 'cc' }), 'differ.place.writer')
  await saveTwice(e, READY, mine)
  const { def } = await read(e, 'three-drafts')
  expect(def.steps.find((s) => s.id === 'review')).toMatchObject({ other_model: ['merge'] })
  expect(def.places).toMatchObject({ lead: { who: ['cc'] }, writer: { who: ['aa', 'bb', 'cc'] } })
  expect(def.places.writer?.different_models).toBeUndefined()
})

test.each<[string, string[], Record<string, string>, string[]]>([
  [
    '加了一个',
    ['aa', 'bb', 'cc', 'demo-bot'],
    { 'who.writer.2': 'dd' },
    ['aa', 'dd', 'cc', 'demo-bot'],
  ],
  ['减了一个', ['aa', 'bb'], { 'who.writer.1': 'demo-bot' }, ['demo-bot', 'bb']],
  ['换了他没动的', ['aa', 'bb', 'dd'], { 'who.writer.1': 'demo-bot' }, ['demo-bot', 'bb', 'dd']],
  ['换了他也动过的', ['aa', 'bb', 'dd'], { 'who.writer.3': 'demo-bot' }, ['aa', 'bb', 'demo-bot']],
])('别处%s人：和他改的合在一起', async (_, now, mine, want) => {
  const e = await setup()
  await elsewhere(e, 'three-drafts', (def) => {
    def.places.writer = { who: ['aa', 'bb', 'cc'] }
    def.places.lead = { who: ['aa'] }
  })
  const { html } = await e.u.get(READY)
  await elsewhere(e, 'three-drafts', (def) => {
    def.places.writer = { who: now }
  })
  await saveTwice(e, READY, saveOf(html, mine))
  expect((await read(e, 'three-drafts')).def.places.writer?.who).toEqual(want)
})

test('别处去掉了候补，他换了一个：重出的页面上选着他的，照它再存就是他的', async () => {
  const e = await setup()
  await elsewhere(e, 'three-drafts', (def) => {
    def.places.lead = { who: ['demo-bot'], backup: ['aa'] }
  })
  const { html } = await e.u.get(READY)
  await elsewhere(e, 'three-drafts', (def) => {
    def.places.lead = { who: ['demo-bot'] }
  })
  const late = await saveTwice(e, READY, saveOf(html, { 'backup.lead.1': 'cc' }))
  expect(shown(late.html, 'flow-edit')['backup.lead.1']).toBe('cc')
  expect((await read(e, 'three-drafts')).def.places.lead).toEqual({
    who: ['demo-bot'],
    backup: ['cc'],
  })
})

test('两个人各去掉两位，合起来没人了：空着的格子看得见，写明还差几个，不替他填', async () => {
  const e = await setup()
  await elsewhere(e, 'three-drafts', (def) => {
    def.places.writer = { who: ['aa', 'bb', 'cc', 'dd'] }
  })
  let { html } = await e.u.get(READY)
  for (let i = 0; i < 2; i++) {
    const less = await e.u.post(READY, { ...saveOf(html), do: DO.drop('writer', 1) })
    expect(less.status).toBe(200)
    html = less.html
  }
  await elsewhere(e, 'three-drafts', (def) => {
    def.places.writer = { who: ['aa', 'bb'] }
  })
  const late = await e.u.post(READY, saveOf(html))
  expect(late.status).toBe(409)
  expect(visibleText(late.html)).toContain(
    '你和别处都去掉过人，合起来还差 2 个，请在空着的格子里选。',
  )
  const page = shown(late.html, 'flow-edit')
  expect([page['who.writer.1'], page['who.writer.2']]).toEqual(['', ''])
  const { version } = await read(e, 'three-drafts')
  const bare = await e.u.post(READY, saveOf(late.html))
  expect([bare.status, (await read(e, 'three-drafts')).version]).toEqual([422, version])
  expect(visibleText(bare.html)).toContain('还没选人')
  const done = await e.u.post(
    READY,
    saveOf(bare.html, { 'who.writer.1': 'cc', 'who.writer.2': 'aa' }),
  )
  expect(done.status).toBe(303)
  expect((await read(e, 'three-drafts')).def.places.writer?.who).toEqual(['cc', 'aa'])
})

test('选了“不要候补”再加一个人：存下来还是不要候补', async () => {
  const e = await setup()
  await elsewhere(e, 'three-drafts', (def) => {
    def.places.lead = { who: ['demo-bot'], backup: ['aa'] }
  })
  const { html } = await e.u.get(READY)
  const more = await e.u.post(READY, {
    ...shown(html, 'flow-edit'),
    'backup.lead.1': '',
    do: DO.add('writer'),
  })
  const less = await e.u.post(READY, {
    ...shown(more.html, 'flow-edit'),
    do: DO.drop('writer', 4),
  })
  expect((await e.u.post(READY, saveOf(less.html))).status).toBe(303)
  expect((await read(e, 'three-drafts')).def.places.lead).toEqual({ who: ['demo-bot'] })
})

// ---------- 当场填模型 ----------

const modelOf = async ({ service }: Env, id: string) => {
  const r = await service.people(WS)
  return r.ok ? r.data.people.find((p) => p.id === id)?.model : undefined
}

test('补模型：别处刚登记过的不覆盖，留着他写的，写明现在登记的是什么', async () => {
  const e = await setup()
  const { html } = await e.u.get(READY)
  const asked = await e.u.post(READY, saveOf(html, { 'who.writer.3': 'dd' }))
  e.fake.setModel('dd', 'model-other')
  const late = await e.u.post(READY, saveOf(asked.html, { 'model.dd': 'model-late' }))
  expect([late.status, await modelOf(e, 'dd')]).toEqual([422, 'model-other'])
  expect(visibleText(late.html)).toContain('model-other')
  expect(shown(late.html, 'flow-edit')['model.dd']).toBe('model-late')
  // 照提示清空，就用现在登记的。
  expect((await e.u.post(READY, saveOf(late.html, { 'model.dd': '' }))).status).toBe(303)
  expect(await modelOf(e, 'dd')).toBe('model-other')
})

test('补模型：核过之后、写进去之前别处刚登记，也不覆盖', async () => {
  const e = await setup()
  const { html } = await e.u.get(READY)
  const asked = await e.u.post(READY, saveOf(html, { 'who.writer.3': 'dd' }))
  const { check } = e.flows.flows
  e.flows.flows.check = async (ws, def) => {
    const r = await check(ws, def)
    e.fake.setModel('dd', 'model-other')
    return r
  }
  const late = await e.u.post(READY, saveOf(asked.html, { 'model.dd': 'model-late' }))
  expect([late.status, await modelOf(e, 'dd')]).toEqual([422, 'model-other'])
  expect(visibleText(late.html)).toContain('model-other')
})

test('补模型：只收正在请他补的那个人，别的一概不写', async () => {
  const e = await setup()
  const { html } = await e.u.get(READY)
  for (const id of ['aa', 'dd']) {
    const before = await modelOf(e, id)
    await e.u.post(READY, saveOf(html, { [`model.${id}`]: 'model-x' }), { handmade: true })
    expect([id, await modelOf(e, id)]).toEqual([id, before])
  }
})

test('给角色填模型：空着才写；有一个填不了，几个角色文件都逐字节不变', async () => {
  const { u } = await setup()
  const { principals } = u
  if (!principals) throw new Error('没有角色服务')
  const files = () =>
    ['bot', 'bot2'].map((id) =>
      readFileSync(join(u.home, 'config/principals', `${id}.yaml`), 'utf8'),
    )
  const before = files()
  const long = await principals.fillModels({ bot: 'model-a', bot2: '长'.repeat(61) })
  const gone = await principals.fillModels({ bot: 'model-a', nobody: 'model-a' })
  expect([long.ok, gone.ok]).toEqual([false, false])
  expect(files()).toEqual(before)
  // 两处同时填：只有一处写得进去。
  const both = await Promise.all(
    ['model-a', 'model-b'].map((bot) => principals.fillModels({ bot })),
  )
  expect(both.map((r) => r.ok)).toEqual([true, false])
  const [, late] = both
  expect(late?.ok ? null : late?.error).toMatchObject({
    code: 'models_refused',
    details: { bot: { now: 'model-a' } },
  })
  const filled = files()
  expect((await principals.fillModels({ bot: ' Model-A ' })).ok).toBe(true)
  expect((await principals.fillModels({ bot2: 'model-c', bot: 'model-b' })).ok).toBe(false)
  expect(files()).toEqual(filled)
})

test('没接上工作流时，角色修改里带“用的模型”和不认识的项一样拒绝，文件不变', async () => {
  const u = await uiEnv({ roles: true })
  envs.push(u)
  const before = await readPrincipal(u.home, 'bot')
  if (before.state !== 'ok') throw new Error('读不到角色')
  const { name, workspaces, can, claim_minutes } = before.principal
  const rest = {
    name,
    workspaces: [...workspaces],
    can: [...can],
    claim_minutes: `${claim_minutes}`,
  }
  await u.get('/ui/roles/bot')
  for (const extra of [{ model: 'demo-off' }, { nothing: 'x' }] as Record<string, string>[]) {
    const r = await u.post('/ui/roles/bot', { ...rest, ...extra }, { handmade: true })
    expect([Object.keys(extra), r.status]).toEqual([Object.keys(extra), 400])
  }
  expect(await readPrincipal(u.home, 'bot')).toEqual(before)
  expect((await u.post('/ui/roles/bot', rest)).status).toBe(303)
})

// ---------- 开跑 ----------

test('返回去改了要求再点：不跳到上一次，写明已经开跑了，新写的留着，再点一次才开', async () => {
  const e = await setup()
  const { html } = await e.u.get(READY)
  const url = `${READY}/start`
  const first = { ...shown(html, 'flow-start'), ask: '第一条' }
  const one = await e.u.post(url, first)
  const two = await e.u.post(url, { ...first, ask: '第二条' })
  expect(two.status).toBe(409)
  expect(visibleText(two.html)).toContain('上一次已经开跑了')
  expect(two.html).toContain(`href="${one.location}"`)
  const left = shown(two.html, 'flow-start')
  expect(left.ask).toBe('第二条')
  expect(e.service.runs(WS, 50).filter((r) => r.ask === '第二条')).toHaveLength(0)
  const three = await e.u.post(url, left)
  expect([three.status, three.location === one.location]).toEqual([303, false])
  // 原样重发的还是回到第一次。
  expect((await e.u.post(url, first)).location).toBe(one.location)
})

test('开跑那一刻文件坏了：写的话还给他，说清坏了、可以换一个工作流', async () => {
  const e = await setup()
  await e.u.get(READY)
  const broken = await e.service.get(WS, FLOW_FAKE.flows.broken)
  if (!broken.ok) throw new Error('没有写坏的那个')
  const { get } = e.flows.flows
  let bad = false
  e.flows.flows.get = async (ws, id) => (bad ? ok({ ...broken.data, id, name: id }) : get(ws, id))
  e.flows.flows.start = async () => {
    bad = true
    const r = await e.service.start({
      workspace: WS,
      flow: FLOW_FAKE.flows.broken,
      version: broken.data.version,
      ask: ASK,
      key: 'k-broken',
    })
    return r
  }
  const r = await e.u.post(`${READY}/start`, { ask: ASK })
  const text = visibleText(r.html)
  expect(r.status).toBe(409)
  expect(r.html).toMatch(new RegExp(`data-kept[\\s\\S]*${ASK}`))
  expect(text).toContain('换一个工作流')
  expect(text).not.toContain('怎么做')
  // 提交之前就已经坏了的，也一样。
  const again = await e.u.post(`${READY}/start`, { ask: ASK }, { handmade: true })
  expect(again.html).toMatch(new RegExp(`data-kept[\\s\\S]*${ASK}`))
})

// ---------- 新建 ----------

const newPage = async ({ u }: Env) => {
  const choose = await u.get(APP_NEW)
  const url = /href="([^"]*template=three-drafts)"/.exec(choose.html)?.[1] ?? ''
  return { url, html: (await u.get(url)).html }
}
const APP_NEW = `${APP}/new-flow`
const PEOPLE = {
  'who.writer.1': 'aa',
  'who.writer.2': 'bb',
  'who.writer.3': 'cc',
  'who.lead.1': 'demo-bot',
  'who.reviewer.1': 'bb',
}

test('同一张新建表单交两次：回到已经建好的那个；中间加过人也算同一张', async () => {
  const e = await setup()
  const count = async () => {
    const r = await e.service.list(WS)
    return r.ok ? r.data.length : 0
  }
  const before = await count()
  const { url, html } = await newPage(e)
  const more = await e.u.post(url, {
    ...shown(html, 'flow-new'),
    ...PEOPLE,
    do: DO.add('writer'),
  })
  const less = await e.u.post(url, { ...shown(more.html, 'flow-new'), do: DO.drop('writer', 4) })
  const mine = saveOf(less.html, {}, 'flow-new')
  const one = await e.u.post(url, mine)
  const two = await e.u.post(url, mine)
  expect([one.status, two.status, two.location]).toEqual([303, 303, one.location])
  expect(await count()).toBe(before + 1)
  // 返回去换了人再交：不另建，也不改已经存好的，写明存好的在哪。
  const late = await e.u.post(url, { ...mine, 'who.lead.1': 'cc', 'who.reviewer.1': 'aa' })
  expect([late.status, await count()]).toEqual([409, before + 1])
  expect(late.html).toContain(`href="${one.location?.replace('?saved=1', '')}"`)
  expect(shown(late.html, 'flow-new')['who.lead.1']).toBe('cc')
})

test('新建过一个再返回去换人、补模型：他确认另建之前，角色的模型不写', async () => {
  const e = await setup()
  const url = `${APP}/new-flow?template=make-and-check`
  const { html } = await e.u.get(url)
  const first = saveOf(html, { 'who.maker.1': 'aa', 'who.checker.1': 'bb' }, 'flow-new')
  const pair = (await e.u.post(url, first)).location?.match(/flows\/([^?]+)/)?.[1] ?? ''
  const model = async () => {
    const r = await e.service.people(WS)
    return r.ok ? r.data.people.find((p) => p.id === 'dd')?.model : undefined
  }
  const other = await e.u.post(url, { ...first, 'who.checker.1': 'dd' })
  expect([other.status, await model()]).toEqual([409, null])
  const again = await e.u.post(url, saveOf(other.html, {}, 'flow-new'))
  expect([again.status, await model()]).toEqual([422, null])
  const filled = saveOf(again.html, { 'model.dd': 'second-model' }, 'flow-new')
  // 这个标识在他填的时候又被别处用掉。
  const id = String(shown(again.html, 'flow-new').id)
  const { def } = await read(e, pair)
  expect((await e.service.save(WS, { ...def, id }, null)).ok).toBe(true)
  const late = await e.u.post(url, filled)
  expect([late.status, await model()]).toEqual([409, null])
  expect((await e.u.post(url, saveOf(late.html, {}, 'flow-new'))).status).toBe(303)
  expect(await model()).toBe('second-model')
})

test('标识叫 new 的工作流点得开，也存得了、删得了', async () => {
  const e = await setup()
  const { def } = await read(e, 'three-drafts')
  await e.service.save(WS, { ...def, id: 'new', name: '标识叫 new 的' }, null)
  const page = await e.u.get(`${APP}/flows/new`)
  expect(visibleText(page.html)).toContain('标识叫 new 的')
  expect(
    (await e.u.post(`${APP}/flows/new`, saveOf(page.html, { 'who.lead.1': 'aa' }))).status,
  ).toBe(303)
  await e.u.get(`${APP}/flows/new`)
  expect((await e.u.post(`${APP}/flows/new/remove`, {})).status).toBe(303)
})

test('人够不够只看一步：几步之间能换着用的不算缺，能保存', async () => {
  const e = await setup()
  await elsewhere(e, 'three-drafts', (def) => {
    def.places.writer = { who: ['aa', 'bb', 'cc', 'dd'] }
    def.places.lead = { who: ['aa'] }
    def.places.reviewer = { who: ['demo-bot'] }
    for (const s of def.steps)
      if (s.id === 'review' && 'gives' in s) {
        s.not_by = ['draft', 'merge']
        delete s.other_model
      }
  })
  const { html } = await e.u.get(READY)
  expect(html).not.toContain('data-short')
  expect((await e.u.post(READY, saveOf(html))).status).toBe(303)
})

// ---------- 加上去的能去掉 ----------

test('复核和“我来看”存过以后能去掉；还有步骤接着的写明为什么不能', async () => {
  const e = await setup()
  await plainFlow(e.service)
  const start = await read(e, 'one-draft')
  let { html } = await e.u.get(PLAIN)
  html = (await e.u.post(PLAIN, { ...shown(html, 'flow-edit'), do: DO.addReview })).html
  html = (
    await e.u.post(PLAIN, {
      ...shown(html, 'flow-edit'),
      'who.reviewer.1': 'bb',
      do: DO.addRead,
    })
  ).html
  expect((await e.u.post(PLAIN, saveOf(html))).status).toBe(303)
  html = (await e.u.get(PLAIN)).html
  expect(html).toMatch(
    /<button[^>]*disabled[^>]*value="drop-step:review"|<button[^>]*value="drop-step:review"[^>]*disabled/,
  )
  expect(visibleText(html)).toContain('先去掉“我来看”')
  html = (await e.u.post(PLAIN, { ...shown(html, 'flow-edit'), do: 'drop-step:read' })).html
  html = (await e.u.post(PLAIN, { ...shown(html, 'flow-edit'), do: 'drop-step:review' })).html
  expect(html).not.toContain('who.reviewer.1')
  // 没存之前什么都没变。
  expect((await read(e, 'one-draft')).def.steps).toHaveLength(3)
  expect((await e.u.post(PLAIN, saveOf(html))).status).toBe(303)
  expect((await read(e, 'one-draft')).def).toEqual(start.def)
})

test('刚加、还没存的复核直接能去掉；去掉以后还能再加回来', async () => {
  const e = await setup()
  await e.u.get(READY)
  let { html } = await e.u.get(READY)
  const press = async (action: string, over: Record<string, string> = {}) => {
    html = (await e.u.post(READY, { ...shown(html, 'flow-edit'), ...over, do: action })).html
  }
  await press('drop-step:read')
  await press('drop-step:review')
  await press(DO.addReview)
  await press('drop-step:review')
  await press(DO.addReview)
  await press(DO.addRead, { 'who.reviewer.1': 'aa' })
  expect((await e.u.post(READY, saveOf(html))).status).toBe(303)
  const { def } = await read(e, 'three-drafts')
  expect(def.steps.map((s) => s.id)).toEqual(['draft', 'merge', 'review', 'read'])
  expect(def.places.reviewer?.who).toEqual(['aa'])
})

// ---------- 运行页 ----------

test('同时有两稿等他看：都列出来，写还有几份，各自能点', async () => {
  const e = await setup()
  const id = FLOW_FAKE.states.two_turns
  const { html } = await e.u.get(`/ui/runs/${id}`)
  expect(visibleText(html)).toContain('还有一份等你看')
  expect(visibleText(html)).toContain('第二份稿子')
  for (const at of [
    'op=seen&amp;step=read"',
    'op=seen&amp;step=read-2"',
    'step=merge-2&amp;seat=1"',
  ])
    expect([at, html.includes(at)]).toEqual([at, true])
  // 退回第二份没写话：写的错在第二份旁边。
  const r = await e.u.post(`/ui/runs/${id}/decide?op=rework&step=merge-2&seat=1`, { _note: ' ' })
  expect(r.status).toBe(422)
  expect(r.html.indexOf('写一句哪里要改</')).toBeGreaterThan(r.html.indexOf('第二份稿子'))
})

const script = await Bun.file(new URL('../src/ui/static/app.js', import.meta.url)).text()

test('自动刷新：选着字、刚交了在等回应时不刷；从缓存返回时恢复', async () => {
  const e = await setup()
  const { html } = await e.u.get(`/ui/runs/${FLOW_FAKE.runs.your_turn}`)
  const { window } = new JSDOM(html, {
    url: 'http://127.0.0.1/ui/runs/x',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  })
  windows.push(window)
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
})
