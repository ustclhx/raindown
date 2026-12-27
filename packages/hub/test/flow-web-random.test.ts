import { afterAll, expect, test } from 'bun:test'
import type { FlowDefinition } from '@raindown/core'
import { DO } from '../src/ui/flow-form.ts'
import { createFlowFake, FLOW_FAKE } from './flow-fake.ts'
import { dom, type Filled, shown } from './flow-form-dom.ts'
import { flowDeps, flowProjects } from './flow-pages.ts'
import { type UiEnv, uiEnv } from './ui-fixtures.ts'

/**
 * 两个人各开一页，随机改、先后存，冲突后原样再存；同一张新建表单改了再交。固定种子，全走页面。两条一直成立：
 *
 * - 最后存下的，和他最后一次存时页面上显示的完全一致；
 * - 没成的提交之后，工作流和角色登记的模型都没有变。
 */

const envs: UiEnv[] = []
afterAll(() => {
  for (const e of envs) e.cleanup()
})

const WS = FLOW_FAKE.workspace
const APP = '/ui/projects/demo-app'
const FLOW = 'three-drafts'
const URL_OF = `${APP}/flows/${FLOW}`
const PEOPLE = ['aa', 'bb', 'cc', 'dd', 'demo-bot']

function randomOf(seed: number) {
  let x = seed
  const next = () => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0
    return x / 2 ** 32
  }
  const below = (n: number) => Math.floor(next() * n)
  return {
    below,
    chance: (p: number) => next() < p,
    pick: <T>(list: readonly T[]): T => list[below(list.length)] as T,
    some: (n: number) =>
      [...PEOPLE]
        .map((id) => ({ id, at: next() }))
        .sort((a, b) => a.at - b.at)
        .slice(0, n)
        .map((p) => p.id),
  }
}
type Random = ReturnType<typeof randomOf>

async function setup() {
  const fake = createFlowFake()
  const u = await uiEnv({ roles: true, ui: () => ({ now: () => fake.now, flows: flowDeps(fake) }) })
  envs.push(u)
  flowProjects(u.home)
  const def = async (id = FLOW) => {
    const r = await fake.service.get(WS, id)
    if (!r.ok || r.data.definition === null) throw new Error('没有这个工作流')
    return { def: r.data.definition, version: r.data.version }
  }
  /** 会被写到的全部：每个工作流的版本，每个角色登记的模型。 */
  const written = async () => {
    const [flows, people] = await Promise.all([fake.service.list(WS), fake.service.people(WS)])
    return {
      flows: flows.ok ? flows.data.map((f) => [f.id, f.version]) : null,
      models: people.ok ? people.data.people.map((p) => [p.id, p.model]) : null,
    }
  }
  return { u, fake, service: fake.service, def, written }
}
type Env = Awaited<ReturnType<typeof setup>>

/** 一张表单说的是什么：谁做、候补、规则、有没有复核和“我来看”。空着的是空文字。 */
interface Said {
  name: string | null
  places: Record<string, { who: string[]; backup: string[]; differ: boolean }>
  other: string[]
  steps: string[]
}
function saidBy(html: string, form = 'flow-edit'): Said {
  const { document } = dom(html)
  const root = document.querySelector(`form[data-form="${form}"]`)
  if (root === null) throw new Error('页面上没有表单')
  const said: Said = {
    name: document.querySelector('main h1')?.textContent ?? null,
    places: {},
    other: [],
    steps: [],
  }
  const at = (place: string) => {
    said.places[place] ??= { who: [], backup: [], differ: false }
    return said.places[place] as Said['places'][string]
  }
  for (const el of root.querySelectorAll('select')) {
    const [kind, place] = el.name.split('.')
    if (kind === 'who') at(place).who.push(el.value)
    else if (el.value !== '') at(place).backup.push(el.value)
  }
  for (const el of root.querySelectorAll('input[type="checkbox"]')) {
    const [, kind, id] = el.name.split('.')
    if (!el.checked) continue
    if (kind === 'place') at(id).differ = true
    else said.other.push(id)
  }
  for (const el of root.querySelectorAll('button[value^="drop-step:"]'))
    said.steps.push(el.value.split(':')[1])
  return said
}
function saidOf(def: FlowDefinition): Said {
  return {
    name: def.name,
    places: Object.fromEntries(
      Object.entries(def.places).map(([key, p]) => [
        key,
        { who: p.who, backup: p.backup ?? [], differ: p.different_models === true },
      ]),
    ),
    other: def.steps.flatMap((s) => ('other_model' in s && s.other_model ? [s.id] : [])),
    steps: def.steps.flatMap((s) => (s.by === 'owner' || ('back' in s && s.back) ? [s.id] : [])),
  }
}

/** 交的内容都取自 `shown`；同时开着几页，不能让测试工具去找“最近那一页”。 */
const post = ({ u }: Env, url: string, fields: Filled) => {
  const items = Object.entries(fields).flatMap(([k, v]) =>
    (Array.isArray(v) ? v : [v]).map((x): [string, string] => [k, x]),
  )
  return u.post(url, items, { handmade: true })
}

/** 两个人主要改哪儿：随便改的很少碰到一起，另外两种让他们都改同一处。 */
type Focus = 'any' | 'drop' | 'backup'
const FOCUS: [string, Focus, number, number][] = [
  ['随便改', 'any', 347, 20],
  ['都去掉人', 'drop', 26, 14],
  ['都改候补', 'backup', 12, 14],
]

/** 在打开着的一页上随便改几下；加减人、加减步骤要重出表单，其余的只改格子。 */
async function fiddle(e: Env, r: Random, url: string, html: string, focus: Focus): Promise<Filled> {
  let fields = shown(html, 'flow-edit')
  let page = html
  for (let left = 1 + r.below(4); left > 0; left--) {
    if (focus === 'drop' || (focus === 'any' && r.chance(0.5))) {
      const buttons = [...dom(page).document.querySelectorAll('form[data-form="flow-edit"] button')]
        .filter((b) => !b.disabled && b.value !== DO.save)
        .map((b): string => b.value)
      const drops = buttons.filter((b) => b.startsWith('drop:'))
      const few = drops.length > 0 && (focus === 'drop' || r.chance(0.5))
      const press = r.pick(few ? drops : buttons)
      const next = await post(e, url, { ...fields, do: press })
      if (next.status !== 200) throw new Error(`按 ${press} 得到 ${next.status}`)
      page = next.html
      fields = shown(page, 'flow-edit')
      continue
    }
    const names = shownNames(page).filter((n) => focus !== 'backup' || n.startsWith('backup.'))
    if (names.length === 0) break
    const name = r.pick(names)
    if (name.startsWith('differ.')) {
      if (name in fields) delete fields[name]
      else fields[name] = 'yes'
    } else fields[name] = name.startsWith('backup.') && r.chance(0.4) ? '' : r.pick(PEOPLE)
  }
  // 空着的多半会补上，不然大半都存不了。
  for (const [name, value] of Object.entries(fields))
    if (name.startsWith('who.') && value === '' && r.chance(0.8)) fields[name] = r.pick(PEOPLE)
  return { ...fields, do: DO.save }
}
const shownNames = (html: string): string[] =>
  [
    ...dom(html).document.querySelectorAll(
      'form[data-form="flow-edit"] :is(select, input[type="checkbox"])',
    ),
  ].map((el) => el.name)

/** 随机的一个能存的工作流。 */
async function start(e: Env, r: Random, focus: Focus) {
  const now = await e.def()
  const template = e.service.templates().find((t) => t.id === FLOW)?.definition as FlowDefinition
  for (;;) {
    const [lead] = r.some(1)
    const def = structuredClone(template)
    def.name = `方案 ${r.below(1000)}`
    def.places = {
      writer: {
        who: r.some(focus === 'drop' ? 4 : 2 + r.below(3)),
        ...(r.chance(0.3) ? { different_models: true as const } : {}),
      },
      lead: {
        who: [lead as string],
        ...(focus === 'backup' || r.chance(0.5) ? { backup: r.some(1) } : {}),
      },
      reviewer: { who: r.some(1), ...(r.chance(0.3) ? { backup: r.some(1) } : {}) },
    }
    for (const s of def.steps)
      if (s.id === 'review' && 'gives' in s && r.chance(0.5)) delete s.other_model
    const saved = await e.service.save(WS, def, now.version)
    if (saved.ok) return
  }
}

test.each(FOCUS)(
  '两个人先后改同一个工作流（%s）：存下的就是他看到的，没成的什么都不动',
  async (_, focus, seed, rounds) => {
    const e = await setup()
    const r = randomOf(seed)
    e.fake.setModel('dd', 'model-e')
    let conflicts = 0
    let settled = 0
    /** 交一次，核两条不变式；返回还没成的那一页。 */
    const submit = async (fields: Filled, screen: string | null, says: string) => {
      const before = await e.written()
      const got = await post(e, URL_OF, fields)
      if (got.status !== 303) {
        expect([says, await e.written()]).toEqual([says, before])
        return got
      }
      if (screen !== null) {
        expect([says, saidOf((await e.def()).def)]).toEqual([says, saidBy(screen)])
        settled++
      }
      return null
    }
    for (let round = 0; round < rounds; round++) {
      await start(e, r, focus)
      const { html } = await e.u.get(URL_OF)
      // 各改各的：都改完了再先后存。
      const mine = await fiddle(e, r, URL_OF, html, focus)
      const theirs = await fiddle(e, r, URL_OF, html, focus)
      await submit(theirs, null, `${round} 乙`)
      if (r.chance(0.2)) {
        const now = await e.def()
        await e.service.save(WS, { ...now.def, name: `改名 ${round}` }, now.version)
      }
      let page = await submit(mine, null, `${round} 甲`)
      if (page?.status === 409) conflicts++
      for (let again = 0; page !== null && again < 3; again++) {
        const said = saidBy(page.html)
        // 每个位置都摆着，至少一格。
        for (const place of ['writer', 'lead'])
          expect([round, place, (said.places[place]?.who.length ?? 0) > 0]).toEqual([
            round,
            place,
            true,
          ])
        page = await submit(
          { ...shown(page.html, 'flow-edit'), do: DO.save },
          page.html,
          `${round} 原样再存`,
        )
        if (page?.status === 422) break
      }
    }
    expect([conflicts > rounds / 3, settled > rounds / 6]).toEqual([true, true])
  },
  60_000,
)

test('同一张新建表单改了再交，补着模型：没成的什么都不动，成了的就是他填的', async () => {
  const e = await setup()
  const r = randomOf(348)
  const url = `${APP}/new-flow?template=${FLOW}`
  let asked = 0
  let twice = 0
  for (let round = 0; round < 20; round++) {
    e.fake.setModel('dd', null)
    let page = (await e.u.get(url)).html
    let fields: Filled = shown(page, 'flow-new')
    const people = (list: Filled) => {
      const [a, b, c] = r.some(3)
      const [lead, reviewer] = r.some(2)
      return {
        ...list,
        'who.writer.1': a as string,
        'who.writer.2': b as string,
        'who.writer.3': c as string,
        'who.lead.1': lead as string,
        'who.reviewer.1': reviewer as string,
      }
    }
    fields = people(fields)
    // 存成一次以后，还在原来那张表单上改了接着交。
    for (let step = 0; step < 6; step++) {
      const before = await e.written()
      const got = await post(e, url, { ...fields, do: DO.save })
      if (got.status === 303) {
        const id = /flows\/([^?]+)/.exec(got.location ?? '')?.[1] ?? ''
        const { def } = await e.def(id)
        expect([round, step, def.places.writer?.who]).toEqual([
          round,
          step,
          [1, 2, 3].map((n) => fields[`who.writer.${n}`] as string),
        ])
        e.fake.setModel('dd', null)
        fields = people(fields)
        continue
      }
      expect([round, step, got.status, await e.written()]).toEqual([
        round,
        step,
        got.status,
        before,
      ])
      if (got.status === 409) twice++
      page = got.html
      fields = shown(page, 'flow-new')
      if ('model.dd' in fields) {
        asked++
        fields['model.dd'] = r.pick(['model-e', 'model-a', 'model-late'])
      } else if (r.chance(0.5)) fields = people(fields)
    }
  }
  expect([asked > 0, twice > 0]).toEqual([true, true])
}, 60_000)

test('交上来的不是完整的一页：少一栏、多一栏都整张不收，什么都不动', async () => {
  const e = await setup()
  await e.service.get(WS, FLOW)
  const { html } = await e.u.get(URL_OF)
  const whole = shown(html, 'flow-edit')
  const before = await e.written()
  const less = (name: string): Filled =>
    Object.fromEntries(Object.entries(whole).filter(([k]) => k !== name))
  const cases: [string, Filled][] = [
    ['少了合稿的人', less('who.lead.1')],
    ['少了一个写稿的', less('who.writer.3')],
    ['没有名单', less('fields')],
    ['多了没问过的模型', { ...whole, 'who.writer.3': 'dd', 'model.dd': 'unasked' }],
    ['多了一格候补', { ...whole, 'backup.lead.1': 'aa' }],
  ]
  for (const [what, fields] of cases) {
    const got = await post(e, URL_OF, { ...fields, do: DO.save })
    expect([what, got.status, got.html.includes('请重新打开')]).toEqual([what, 400, true])
    expect([what, await e.written()]).toEqual([what, before])
  }
})
