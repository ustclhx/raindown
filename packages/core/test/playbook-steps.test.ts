import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { deliverableSpec, flowDefinition, layersOf, staff, stepDeliverable } from '../src/index.ts'
import { playbookProblemText } from '../src/kb/playbook.ts'
import { type Gives, graphOf, pageGives, parsedPage, playbookText } from './flow-def.ts'
import { finishTogether, role, World, WS } from './flow-sim.ts'

/** 多步的写法：编成步骤图、保存时一次查全（add-playbook-flows F1、F2）。 */

const step = (id: string, over: Record<string, unknown> = {}, short: Gives = { text: 'doc' }) => ({
  ...{ id, post: `p-${id}`.slice(0, 20), do: `做 ${id}`, gives: pageGives(short) },
  ...over,
})
const run = (steps: unknown[], over: Record<string, unknown> = {}) => ({
  ...{ kind: 'demo', steps },
  ...over,
})
const said = (page: unknown, o: Parameters<typeof playbookText>[2] = {}) =>
  (parsedPage(playbookText('demo-flow', page, o))?.problems ?? []).map(playbookProblemText)
const JUDGE: Gives = { verdict: ['通过', '要改'], 'must?': 'line' }
const BACK = { when: { verdict: '要改' }, max: 2 }

describe('多步的写法', () => {
  const sample = readFileSync(new URL('./fixtures/playbook-plan.md', import.meta.url), 'utf8')

  test('文档里的样例：三步、各是哪个岗位、哪两份同时做、退回合稿最多两次', () => {
    const book = parsedPage(sample, 'feature-plan')
    expect(book?.problems).toEqual([])
    expect(book).toMatchObject({ opens: 'run', deliverable: null, post: null })
    expect(book?.reads.map((r) => r.id)).toEqual([
      'internal/product-scope',
      'internal/review-points',
    ])
    const graph = book?.graph
    expect(graph).toMatchObject({
      id: 'feature-plan',
      result: 'merge',
      ...{ confirm: null, expect: null, every: null },
      steps: [
        { id: 'draft', post: 'writer', copies: 2, different_models: true, after: [] },
        { id: 'merge', post: 'lead', copies: 1, after: ['draft'] },
        {
          ...{ id: 'check', post: 'reviewer', after: ['merge'], not_by: ['merge'] },
          other_model: ['merge'],
          reads: ['internal/product-scope', 'internal/review-points'],
          back: { when: { verdict: '要改' }, max: 2 },
        },
      ],
    })
    for (const s of graph?.steps ?? []) {
      const { name, spec } = stepDeliverable(s)
      expect(name).toBe('feature-plan')
      expect(deliverableSpec.parse(spec)).toEqual(spec)
    }
  })

  test('只接在同一步后面的两步同时放行', () => {
    const page = run([
      step('ask'),
      step('ui', { after: ['ask'] }),
      step('api', { after: ['ask'] }),
      step('end', { after: ['ui', 'api'] }),
    ])
    const graph = graphOf(page)
    expect(layersOf(graph.steps).map((row) => row.map((s) => s.id))).toEqual([
      ['ask'],
      ['ui', 'api'],
      ['end'],
    ])
    expect(graph.result).toBe('end')
  })

  test('没写 steps、写了 every 的是一步的运行；要给本人看的在最后加一步', () => {
    const page = {
      ...{ kind: 'daily-check', post: 'checker', every: { daily_at: '09:00' } },
      gives: pageGives({ state: ['正常', '有异常'], note: 'doc' }),
      ...{ expect: { state: '正常' }, checks: ['human_confirm'] },
    }
    expect(graphOf(page)).toMatchObject({
      steps: [{ id: 'main', post: 'checker', kind: 'daily-check', copies: 1, after: [] }],
      confirm: { after: 'main', field: 'note' },
      ...{ result: 'main', expect: { field: 'state', value: '正常' } },
      every: { daily_at: '09:00' },
    })
  })

  test('最长的技能名、12 步、11 步加本人看稿都放得下，走得完；多一步就不行', () => {
    const chain = (n: number) =>
      Array.from({ length: n }, (_, i) =>
        step(`s${i}`, { do: '字'.repeat(300), ...(i > 0 ? { after: [`s${i - 1}`] } : {}) }),
      )
    const name = `n${'-long'.repeat(12)}-ab`
    expect(name).toHaveLength(64)
    for (const page of [run(chain(12)), run(chain(11), { checks: ['human_confirm'] })]) {
      const graph = graphOf(page, name)
      const roles = graph.steps.map((_, i) => role(`r${i}`))
      const posts = Object.fromEntries(graph.steps.map((s, i) => [s.post, [`r${i}`]]))
      const made = staff(graph, { workspace: WS, posts, broken: [], roles, pages: {} })
      expect(made.problems).toEqual([])
      const def = flowDefinition.parse(made.definition)
      expect(def.steps).toHaveLength(12)
      finishTogether(World.start(def, roles), 0)
    }
    expect(said(run(chain(13)))[0]).toContain('最多 12 步，现在 13 步')
    expect(said(run(chain(12), { checks: ['human_confirm'] }))[0]).toContain('最多 11 步')
  })

  test('留给程序的标识不能用；constructor 这种可以', () => {
    for (const id of ['owner', 'main', 'confirm'])
      expect(said(run([step(id)]))).toEqual([expect.stringContaining('留给程序用')])
    expect(said(run([step('a', { post: 'owner' })]))[0]).toContain('留给程序用')
    expect(said(run([step('Draft')]))[0]).toContain('小写字母开头')
    expect(graphOf(run([step('constructor')])).result).toBe('constructor')
  })
})

describe('整页和每步不能写的', () => {
  test('写了 steps 就不能写顶层的 gives、post、acts；步骤里不能写检查、条件、循环', () => {
    const top = { gives: pageGives({ a: 'line' }), post: 'writer', acts: ['publish'] }
    const got = said(run([step('a')], top)).join('\n')
    for (const word of ['不能再写 gives', '不能再写 post', '不能写 acts'])
      expect(got).toContain(word)
    const inside = said(
      run([
        step('a', {
          ...{ checks: ['human_confirm'], when: { 'x.y': 'z' }, each: 'list', links: ['b'] },
          ...{ who: 'aa', limits: { hours: 3 } },
        }),
      ]),
    ).join('\n')
    for (const word of ['写在顶层', '不支持按结果', '不支持按一份名单', '不支持自己接着开'])
      expect(inside).toContain(word)
    expect(inside.match(/不认识的键/g)).toHaveLength(2)
  })

  test('给普通的页加上定时：一次列出两处；去掉 every 又能保存', () => {
    const gives = pageGives({ a: 'line' })
    const page = { kind: 'demo', gives, checks: [{ hub_probe: 'demo-site' }] }
    const own = { workspace: 'ws/demo-app' }
    expect(said(page, own)).toEqual([])
    const got = said({ ...page, every: { daily_at: '09:00' } }, own)
    expect(got).toHaveLength(2)
    const all = got.join('\n')
    for (const word of ['不能由中枢取证', '要写由哪个岗位做']) expect(all).toContain(word)
  })

  test('由中枢取证：项目里开普通任务的页能写；全局的、多步的不行', () => {
    const check = { checks: [{ hub_probe: 'demo-site' }] }
    const page = { kind: 'demo', gives: pageGives({ a: 'line' }), ...check }
    const own = { workspace: 'ws/demo-app' }
    const book = parsedPage(playbookText('demo-flow', page, own))
    expect(book?.deliverable?.spec.checks).toContainEqual(
      expect.objectContaining({ checker: 'hub_probe', params: { source: 'demo-site' } }),
    )
    for (const o of [{}, { workspace: 'ws/global' }])
      expect(said(page, o)).toEqual([expect.stringContaining('只有属于某个项目的页')])
    // 都是选填的等于没东西可查：取证通过了也不知道交了什么。
    const optional = { ...page, gives: pageGives({ 'a?': 'line' }) }
    expect(said(optional, own)).toEqual([expect.stringContaining('没有东西可查')])
    expect(said({ ...optional, checks: [...check.checks, 'human_confirm'] }, own)).toEqual([])
    expect(said(run([step('a')], check), own)).toEqual([expect.stringContaining('不能由中枢取证')])
  })

  test('自己开始的时刻只有三种，写法和定时规则一样', () => {
    const page = (every: unknown) => ({
      ...{ kind: 'demo', post: 'writer', gives: pageGives({ a: 'line' }), every },
    })
    for (const good of [
      { every_minutes: 60 },
      { daily_at: '09:00' },
      { weekly: { day: 'mon', at: '09:00' } },
    ])
      expect(graphOf(page(good)).every).toEqual(good as never)
    for (const bad of ['1d', {}, { every_minutes: 7 }, { every_minutes: 60, daily_at: '09:00' }])
      expect(said(page(bad)).length).toBeGreaterThan(0)
  })
})

describe('保存时一次查全', () => {
  test('描述截短以后什么都不剩的：用技能名的前 40 个字', () => {
    const name = `demo-${'x'.repeat(45)}`
    const text = playbookText(name, run([step('make')]), {
      description: `a${'\u0300'.repeat(400)}`,
    })
    expect(parsedPage(text, name)?.graph).toMatchObject({
      name: name.slice(0, 40),
      use_when: name,
    })
  })

  test('必填的整数，上下限之间一个整数都没有：保存时就说，指到那一项；选填的、有整数的不管', () => {
    const page = (field: object) => ({
      kind: 'demo',
      gives: [
        { name: 'a', label: '甲', type: 'text', max_length: 9, required: true },
        { name: 'n', label: '几个', type: 'number', integer: true, ...field },
      ],
    })
    const got = said(page({ min: 0.1, max: 0.9, required: true }))
    expect(got).toEqual([expect.stringMatching(/^第 \d+ 行“.*没有整数/)])
    for (const good of [
      { min: 0.1, max: 0.9 },
      { min: 0.1, max: 1, required: true },
      { required: true },
    ])
      expect(said(page(good))).toEqual([])
    const many = run([step('make')])
    ;(many as { steps: { gives: object[] }[] }).steps[0]?.gives.push({
      ...{ name: 'n', label: '几个', type: 'number', integer: true },
      ...{ min: 0.1, max: 0.9, required: true },
    })
    expect(said(many)).toEqual([expect.stringContaining('没有整数')])
  })

  test('说不清退回给谁：写明有两步可退', () => {
    const got = said(
      run([step('ui'), step('api'), step('check', { after: ['ui', 'api'], back: BACK }, JUDGE)]),
    )
    expect(got).toEqual([expect.stringMatching(/有 2 步可退（ui、api）.*只能接一步.*合成一份/)])
  })

  test('两步互相等、选项不存在、写了 when：三条一次列全，各写第几行', () => {
    const got = said(
      run([
        step('a', { after: ['b'] }),
        step('b', { after: ['a'], when: { 'a.x': 'y' } }),
        step('make'),
        step(
          'check',
          { after: ['make', 'b'].slice(0, 1), back: { when: { verdict: '重做' } } },
          JUDGE,
        ),
        step('end', { after: ['check', 'b'] }),
      ]),
    ).filter((x) => !x.includes('永远轮不到'))
    expect(got).toHaveLength(3)
    const all = got.join('\n')
    for (const word of ['互相等着', '没有“重做”这个选项，只有 通过、要改', '不支持按结果'])
      expect(all).toContain(word)
    for (const line of got) expect(line).toMatch(/^第 \d+ 行“/)
    expect(new Set(got.map((x) => /第 (\d+) 行/.exec(x)?.[1])).size).toBe(3)
  })

  const three = { copies: 3 }
  const cases: [string, unknown, string][] = [
    ['没有的步骤', run([step('a', { after: ['nope'] })]), '没有 nope 这一步'],
    ['两步同名', run([step('a'), step('a', { after: ['a'] })]), '有两步都叫 a'],
    ['等自己', run([step('a', { after: ['a'] }), step('b')]), '在等它自己'],
    ['两个收尾', run([step('a'), step('b')]), '最后一步只能有一个，现在有 2 个：a、b'],
    [
      '几个人做的后面接两步',
      run([
        step('a', three),
        step('b', { after: ['a'] }),
        step('c', { after: ['a'] }),
        step('d', { after: ['b', 'c'] }),
      ]),
      '几个人一起做的，后面只能接一步',
    ],
    [
      '最少几份写在接两步的地方',
      run([step('a'), step('b'), step('c', { after: ['a', 'b'], at_least: 1 })]),
      '最少几份只能写在只接一步的地方',
    ],
    [
      '最少几份比前面的还多',
      run([step('a', three), step('b', { after: ['a'], at_least: 4 })]),
      '前面一共只有 3 份',
    ],
    [
      '退给几个人做的一步',
      run([step('a', three), step('b', { after: ['a'], back: BACK }, JUDGE)]),
      '只能退回只有一份的一步',
    ],
    [
      '几个人一起复核',
      run([step('a'), step('b', { after: ['a'], back: BACK, copies: 2 }, JUDGE)], { result: 'a' }),
      '决定退不退回的那一步只能有一份',
    ],
    ['第一步就写退回', run([step('a', { back: BACK }, JUDGE)]), '没有可以退回的'],
    [
      '退回看的那一项是选填',
      run([
        step('a'),
        step(
          'b',
          { after: ['a'], back: BACK },
          { ...{ text: 'doc' }, 'verdict?': ['通过', '要改'] },
        ),
      ]),
      '决定退不退回，要必填',
    ],
    [
      '退回看的那一项有三个选项',
      run([
        step('a'),
        step('b', { after: ['a'], back: BACK }, { verdict: ['通过', '要改', '算了'] }),
      ]),
      '只能有两个选项',
    ],
    [
      '退回看的不是可选值',
      run([step('a'), step('b', { after: ['a'], back: { when: { text: 'x' } } })]),
      '不是可选值',
    ],
    [
      '退回写了给谁',
      run([step('a'), step('b', { after: ['a'], back: { ...BACK, to: 'a' } }, JUDGE)]),
      '不用写退回给谁',
    ],
    [
      '退回六次',
      run([step('a'), step('b', { after: ['a'], back: { ...BACK, max: 6 } }, JUDGE)]),
      '最多退几次要写 1 到 5',
    ],
    [
      '前面九份',
      run([step('a', { copies: 8 }), step('b'), step('c', { after: ['a', 'b'] })]),
      '前面合计 9 份，一步最多接 8 份',
    ],
    [
      '一共二十一份',
      run(
        [
          step('a', { copies: 8 }),
          step('b', { after: ['a'] }),
          step('c', { after: ['b'], copies: 8 }),
          step('d', { after: ['c'] }),
          step('e', { after: ['d'], copies: 3 }),
        ],
        { result: 'd' },
      ),
      '一次有 21 份活，最多 20 份',
    ],
    [
      '不能自己核自己，岗位却是同一个',
      run([
        step('a', { post: 'writer' }),
        step('b', { post: 'writer', after: ['a'], not_by: ['a'] }),
      ]),
      '同一个岗位，永远是同一个 bot 做',
    ],
    [
      '不同人指到后面',
      run([step('a', { not_by: ['b'] }), step('b', { after: ['a'] })]),
      'b 不在这一步前面',
    ],
    ['最后结果有三份', run([step('a', three)]), '最后结果只能有一份'],
    ['最后结果写错', run([step('a')], { result: 'b' }), '没有 b 这一步'],
    [
      '要给本人看，却没有必填的长文',
      run([step('a', {}, { 'text?': 'doc', b: 'line' })], { checks: ['human_confirm'] }),
      '加一项必填的 doc',
    ],
    [
      '预期看的那一项是选填',
      run([step('a', {}, { text: 'doc', 'state?': ['好', '坏'] })], { expect: { state: '好' } }),
      '不能写成预期',
    ],
    ['预期写了两项', run([step('a')], { expect: { a: 'x', b: 'y' } }), '恰好写一项'],
    ['不同模型写在一份上', run([step('a', { different_models: true })]), '先写 copies'],
    ['一步全是选填', run([step('a', {}, { 'text?': 'doc' })]), '至少一项要必填'],
    ['没写做什么', run([step('a', { do: ' ' })]), '缺少 do'],
    ['做什么太长', run([step('a', { do: '字'.repeat(301) })]), '最多 300 个字，现在 301 个'],
    [
      '必读页连同顶层的超过 5 页',
      run([step('a', { reads: ['internal/d', 'internal/e', 'internal/f'] })], {
        reads: ['internal/a', 'internal/b', 'internal/c'],
      }),
      '连同顶层的最多 5 页，现在 6 页',
    ],
    [
      '顶层已经写了的必读页',
      run([step('a', { reads: ['internal/a'] })], { reads: ['internal/a'] }),
      '顶层已经写了这一页',
    ],
  ]
  for (const [what, page, want] of cases)
    test(what, () => {
      const got = said(page)
      expect(got.join('\n')).toContain(want)
      for (const line of got) expect(line).toMatch(/^第 \d+ 行“/)
    })

  test('二十份、前面八份、退回五次都收', () => {
    const page = run(
      [
        step('a', { copies: 8 }),
        step('b', { after: ['a'], at_least: 8 }),
        step('c', { after: ['b'], back: { ...BACK, max: 5 } }, JUDGE),
        step('d', { after: ['c'], copies: 8 }),
        step('e', { after: ['d'] }),
        step('f', { after: ['e'] }),
      ],
      { result: 'b' },
    )
    expect(graphOf(page).steps.reduce((n, s) => n + s.copies, 0)).toBe(20)
  })
})
