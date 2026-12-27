import { describe, expect, test } from 'bun:test'
import {
  checkFlow,
  type FlowDefinition,
  type FlowPlace,
  type FlowRole,
  type FlowStep,
  type FlowWorkStep,
} from '../src/index.ts'
import { FLOW_CHECK_CASES, FLOW_CHECK_ROLES } from './fixtures/flow-check-cases.ts'
import { role, WS } from './flow-sim.ts'

/** 保存、开跑时的核对（add-flows D1 的表，任务 2.1、2.5）：每一行至少一例通过、一例不通过。 */

const base = (): FlowDefinition => ({
  id: 'three-drafts',
  name: '多方独立出方案',
  use_when: '大方案',
  places: {
    writer: { who: ['aa', 'bb', 'cc'], different_models: true },
    lead: { who: ['dd'] },
    reviewer: { who: ['bb'], backup: ['cc'] },
  },
  limits: { hours: 24, parallel: 4 },
  steps: [
    {
      id: 'draft',
      by: 'writer',
      goal: '写',
      separate: true,
      gives: { plan: 'doc', unsure: 'line' },
    },
    { id: 'merge', by: 'lead', after: ['draft'], at_least: 2, goal: '合', gives: { plan: 'doc' } },
    {
      id: 'review',
      by: 'reviewer',
      after: ['merge'],
      goal: '核',
      not_by: ['merge'],
      other_model: ['merge'],
      gives: { verdict: ['ok', 'fix'], 'must?': 'list' },
      back: { when: { verdict: 'fix' }, max: 2 },
    },
    { id: 'read', by: 'owner', after: ['review'], shows: 'merge.plan' },
  ],
})
const PEOPLE = ['aa', 'bb', 'cc', 'dd', 'ee', 'ff', 'gg', 'hh', 'ii', 'jj'].map((id) => role(id))

type Edit = (
  steps: Record<'draft' | 'merge' | 'review' | 'read', FlowWorkStep>,
  places: Record<'writer' | 'lead' | 'reviewer' | 'spare', FlowPlace>,
  def: FlowDefinition,
) => void
const edited = (edit: Edit = () => {}): FlowDefinition => {
  const def = base()
  edit(
    Object.fromEntries(def.steps.map((s) => [s.id, s])) as unknown as Parameters<Edit>[0],
    def.places as Parameters<Edit>[1],
    def,
  )
  return def
}
const check = (def: FlowDefinition, roles: FlowRole[] = PEOPLE) =>
  checkFlow(def, { workspace: WS, roles })
const said = (edit?: Edit, roles?: FlowRole[]) =>
  check(edited(edit), roles).map((p) => `${p.at} ${p.code}`)
const change = (id: string, over: Partial<FlowRole>) =>
  PEOPLE.map((r) => (r.id === id ? { ...r, ...over } : r))
const work = (id: string, by: string, over: Partial<FlowWorkStep> = {}): FlowStep =>
  ({ id, by, goal: `做 ${id}`, gives: { text: 'doc' }, ...over }) as FlowStep
/** 几步随便拼的定义；位置名和里面的人写在一起。 */
const flow = (places: Record<string, string[]>, ...steps: FlowStep[]): FlowDefinition => ({
  ...base(),
  places: Object.fromEntries(Object.entries(places).map(([k, who]) => [k, { who }])),
  steps,
})
const codes = (def: FlowDefinition) => check(def).map((p) => `${p.at} ${p.code}`)

describe('shows 的约定', () => {
  for (const c of FLOW_CHECK_CASES)
    test(c.name, () => {
      const got = checkFlow(c.def, { workspace: WS, roles: FLOW_CHECK_ROLES })
      expect(got.map((p) => [p.at, p.code])).toEqual(c.at === null ? [] : [[c.at, c.code as never]])
    })
})

test('design 里的例子没有问题', () => {
  expect(said()).toEqual([])
})

describe('引用和先后', () => {
  const cases: [string, Edit, string[]][] = [
    ['没有的步骤', (s) => (s.merge.after = ['nowhere']), ['steps.merge.after missing_ref']],
    ['没有的位置', (s) => (s.merge.by = 'nobody'), ['steps.merge.by missing_ref']],
    ['标识叫 constructor', (s) => (s.merge.by = 'constructor'), ['steps.merge.by missing_ref']],
    [
      '没有的字段',
      (s) => ((s.read as unknown as { shows: string }).shows = 'merge.toString'),
      ['steps.read.shows missing_ref'],
    ],
    ['两步同名', (_, __, d) => d.steps.push(d.steps[1] as FlowStep), ['steps.merge.id duplicate']],
    ['没用到的位置', (_, p) => (p.spare = { who: ['ee'] }), ['places.spare unused_place']],
    ['不同人指到后面', (s) => (s.merge.not_by = ['review']), ['steps.merge.not_by not_before']],
    ['不同人指自己', (s) => (s.merge.not_by = ['merge']), ['steps.merge.not_by not_before']],
    [
      '不同模型指使用者那一步',
      (s) => (s.review.other_model = ['read']),
      ['steps.review.other_model missing_ref'],
    ],
  ]
  for (const [name, edit, want] of cases)
    test(name, () => expect(said(edit)).toEqual(expect.arrayContaining(want)))

  test('互相等的一圈报一次，排在后面的写走不到', () => {
    const got = said((s) => {
      s.draft.after = ['merge']
    })
    expect(got.filter((x) => x.endsWith('cycle'))).toEqual(['steps.draft.after cycle'])
    expect(got).toContain('steps.review.after unreachable')
    expect(got).toContain('steps.read.after unreachable')
  })

  test('最后一步只能有一个', () => {
    const two = flow({ a: ['aa'], b: ['bb'], c: ['cc'] }, work('x', 'a'), work('y', 'b'))
    two.steps.push(work('z', 'c', { after: ['x', 'y'] }))
    expect(codes(two)).toEqual([])
    two.steps.pop()
    delete two.places.c
    expect(codes(two)).toEqual([' many_ends'])
  })

  test('位置合计：20 个收，21 个不收', () => {
    const eight = PEOPLE.slice(0, 8).map((r) => r.id)
    const def = (extra: number) =>
      flow(
        { a: eight, b: eight, c: ['aa'], d: ['bb', 'cc', 'dd'].slice(0, extra) },
        work('x', 'a'),
        work('one', 'c', { after: ['x'] }),
        work('y', 'b', { after: ['one'] }),
        work('two', 'c', { after: ['y'] }),
        work('z', 'd', { after: ['two'] }),
      )
    expect(codes(def(2))).toEqual([])
    expect(codes(def(3))).toEqual([' too_many_seats'])
  })
})

describe('写法上的五条限制', () => {
  const PLACES = { three: ['aa', 'bb', 'cc'], d: ['dd'], e: ['ee'], f: ['ff'] }
  test('一、几个位置的步骤后面只能接一步', () => {
    const def = flow(
      PLACES,
      work('draft', 'three'),
      work('merge', 'd', { after: ['draft'], at_least: 2 }),
      work('translate', 'e', { after: ['draft'] }),
      work('end', 'f', { after: ['merge', 'translate'] }),
    )
    const got = check(def)
    expect(got.map((p) => `${p.at} ${p.code}`)).toEqual(['steps.translate.after fan_out'])
    expect(got[0]?.message).toContain('几个人一起做的')
    ;(def.steps[2] as FlowWorkStep).after = ['merge']
    expect(codes(def)).toEqual([])
  })

  test('二、最少几份只能写在只接一步的汇合上，也不能多过前面有的', () => {
    const def = flow(
      { a: ['aa'], b: ['bb'], c: ['cc'] },
      work('x', 'a'),
      work('y', 'b'),
      work('z', 'c', { after: ['x', 'y'] }),
    )
    expect(codes(def)).toEqual([])
    ;(def.steps[2] as FlowWorkStep).at_least = 1
    expect(codes(def)).toEqual(['steps.z.at_least at_least'])
    expect(said((s) => (s.merge.at_least = 4))).toEqual(['steps.merge.at_least at_least'])
    expect(said((s) => (s.merge.at_least = 3))).toEqual([])
  })

  test('三、会退回的一步只有一个人，前面只接一个人做的一步', () => {
    expect(said((_, p) => (p.reviewer = { who: ['bb', 'cc'] }))).toEqual(['steps.review.back back'])
    expect(said((_, p) => (p.lead = { who: ['dd', 'ee'] }))).toContain('steps.review.back back')
    const two = flow(
      { a: ['aa'], b: ['bb'], c: ['cc'] },
      work('x', 'a'),
      work('y', 'b'),
      work('z', 'c', {
        after: ['x', 'y'],
        gives: { verdict: ['ok', 'fix'] },
        back: { when: { verdict: 'fix' }, max: 2 },
      }),
    )
    expect(codes(two)).toEqual(['steps.z.back back'])
    expect(said((s) => (s.review.back = { when: { must: 'fix' }, max: 2 }))).toEqual([
      'steps.review.back.when back',
    ])
    expect(said((s) => (s.review.back = { when: { verdict: 'no' }, max: 2 }))).toEqual([
      'steps.review.back.when missing_ref',
    ])
  })

  test('四、按结果走只能看直接接着的、一个人做的一步', () => {
    const def = (who: string[], over: Partial<FlowWorkStep>) =>
      flow(
        { a: who, b: ['dd'], c: ['ee'] },
        work('x', 'a', { gives: { kind: ['long', 'short'], text: 'doc' } }),
        work('y', 'b', { after: ['x'] }),
        work('z', 'c', { after: ['y'], ...over }),
      )
    expect(codes(def(['aa'], {}))).toEqual([])
    expect(codes(def(['aa'], { when: { 'x.kind': 'long' } }))).toEqual(['steps.z.when when'])
    const direct = def(['aa'], {})
    ;(direct.steps[1] as FlowWorkStep).when = { 'x.kind': 'long' }
    expect(codes(direct)).toEqual([])
    ;(direct.steps[1] as FlowWorkStep).when = { 'x.text': 'long' }
    expect(codes(direct)).toEqual(['steps.y.when when'])
    ;(direct.steps[1] as FlowWorkStep).when = { 'x.kind': 'tiny' }
    expect(codes(direct)).toEqual(['steps.y.when missing_ref'])
    const many = def(['aa', 'bb'], {})
    ;(many.steps[1] as FlowWorkStep).when = { 'x.kind': 'long' }
    expect(codes(many)).toEqual(['steps.y.when when'])
  })

  test('看几个人的结论：写明决定往哪走的那一步只能有一个人', () => {
    const got = check(edited((_, p) => (p.reviewer = { who: ['bb', 'cc'] })))
    expect(got[0]?.message).toContain('决定往哪走的那一步只能有一个人')
  })

  test('按会退回的那份结论走：那一项只能有两个可选值，写清怎么改', () => {
    const def = (verdict: string[], ref = 'y.verdict') =>
      flow(
        { a: ['aa'], b: ['bb'], c: ['cc'] },
        work('x', 'a'),
        work('y', 'b', {
          after: ['x'],
          gives: { verdict, size: ['s', 'm', 'l'] },
          back: { when: { verdict: 'fix' }, max: 2 },
        }),
        work('z', 'c', { after: ['y'], when: { [ref]: ref === 'y.size' ? 's' : 'ok' } }),
      )
    expect(codes(def(['ok', 'fix']))).toEqual([])
    expect(codes(def(['ok', 'fix', 'drop'], 'y.size'))).toEqual([])
    const got = check(def(['ok', 'fix', 'drop']))
    expect(got.map((p) => `${p.at} ${p.code}`)).toEqual(['steps.z.when when'])
    expect(got[0]?.message).toContain('只能有两个可选值')
    expect(got[0]?.message).toContain('另写成一项')
  })

  test('会退回的一步往下走就是通过了：通过才做的那一步一定跑过，能给他看', () => {
    const def = (verdict: string) =>
      flow(
        { a: ['aa'], b: ['bb'], c: ['cc'] },
        work('x', 'a'),
        work('y', 'b', {
          after: ['x'],
          gives: { [verdict]: ['ok', 'fix'] },
          back: { when: { verdict: 'fix' }, max: 2 },
        }),
        work('z', 'c', { after: ['y'], when: { 'y.verdict': 'ok' } }),
        { id: 'look', by: 'owner', after: ['y', 'z'], shows: 'z.text' },
      )
    expect(codes(def('verdict'))).toEqual([])
    // 可以不填的，可能哪个都没选。
    expect(codes(def('verdict?'))).toEqual(['steps.look.shows shows'])
  })

  test('五、前面合计最多 8 份', () => {
    const def = (n: number) =>
      flow(
        {
          a: PEOPLE.slice(0, 4).map((r) => r.id),
          b: PEOPLE.slice(4, 4 + n).map((r) => r.id),
          c: ['aa'],
        },
        work('x', 'a'),
        work('y', 'b'),
        work('z', 'c', { after: ['x', 'y'] }),
      )
    expect(codes(def(4))).toEqual([])
    const got = check(def(5))
    expect(got.map((p) => `${p.at} ${p.code}`)).toEqual(['steps.z.after too_many_upstream'])
    expect(got[0]?.message).toContain('最多接 8 份')
  })
})

describe('人', () => {
  const cases: [string, FlowRole[], string][] = [
    ['已被删', PEOPLE.filter((r) => r.id !== 'dd'), 'places.lead.who person_missing'],
    [
      '不能进这个项目',
      change('dd', { workspaces: ['ws/demo-other'] }),
      'places.lead.who person_workspace',
    ],
    ['能派活', change('dd', { can: ['task_create'] }), 'places.lead.who person_dispatches'],
    [
      '候补也核',
      change('cc', { can: ['task_create'] }),
      'places.reviewer.backup person_dispatches',
    ],
  ]
  for (const [name, roles, want] of cases)
    test(name, () => expect(said(undefined, roles)).toContain(want))

  test('互相看不到的至少两个人，候补不能是已经在写的', () => {
    expect(said((_, p) => (p.writer.who = ['aa', 'bb']))).toEqual([])
    expect(
      said((s, p) => {
        p.writer.who = ['aa']
        delete s.merge.at_least
      }),
    ).toEqual(['steps.draft.separate separate'])
    const twice = check(edited((_, p) => (p.writer.backup = ['ee', 'aa'])))
    expect(twice).toEqual([
      expect.objectContaining({ at: 'places.writer.backup', code: 'separate', who: ['aa'] }),
    ])
  })

  test('不能自己核自己：候补也算；和更前面的写稿人重叠可以', () => {
    expect(said((_, p) => (p.reviewer.backup = ['dd']))).toEqual([
      'steps.review.not_by same_person',
    ])
    expect(said((_, p) => (p.lead.backup = ['bb']))).toEqual(['steps.review.not_by same_person'])
  })

  test('没填模型：分别写明谁没填、谁和谁相同', () => {
    const roles = PEOPLE.map((r) =>
      r.id === 'aa'
        ? { ...r, model: undefined }
        : r.id === 'cc'
          ? { ...r, model: ' MODEL-bb ' }
          : r,
    ) as FlowRole[]
    const got = check(edited(), roles)
    expect(got.map((p) => [p.at, p.code, p.who])).toEqual([
      ['places.writer.who', 'model_missing', ['aa']],
      ['places.writer.who', 'model_same', ['bb', 'cc']],
    ])
  })

  test('要求和前面不同模型：候补一起核', () => {
    expect(said(undefined, change('dd', { model: 'model-cc' }))).toEqual([
      'steps.review.other_model model_same',
    ])
    expect(said(undefined, change('dd', { model: null as never }))).toEqual([
      'steps.review.other_model model_missing',
    ])
  })

  test('有人能读外部内容，后面每一步的人都要能读；退回的意见也会带回去', () => {
    const got = (ids: string[]) =>
      said(
        undefined,
        PEOPLE.map((r) => ({ ...r, reads_external: ids.includes(r.id) })),
      )
    expect(got(['aa'])).toEqual([
      'places.lead.who reads_external',
      'places.reviewer.who reads_external',
      'places.reviewer.backup reads_external',
    ])
    expect(got(['aa', 'bb', 'cc', 'dd'])).toEqual([])
    expect(got(['bb'])).toContain('places.lead.who reads_external')
    const plain = flow({ a: ['aa'], b: ['bb'] }, work('x', 'a'), work('y', 'b', { after: ['x'] }))
    expect(check(plain, change('bb', { reads_external: true }))).toEqual([])
  })
})

test('几处错一次全报，各写明在哪一步', () => {
  const got = check(
    edited((s, p) => {
      s.draft.after = ['read']
      p.lead = { who: ['bb'] }
      p.writer.who = ['aa', 'nobody', 'cc']
    }),
  )
  expect(got.map((p) => p.code)).toEqual(
    expect.arrayContaining(['cycle', 'person_missing', 'same_person']),
  )
  for (const p of got) expect(p.message).toMatch(/[一-鿿]/)
})

test('句子写显示名：重名的带标识，角色已经删了写标识', () => {
  const roles = PEOPLE.filter((r) => r.id !== 'dd').map((r) => ({
    ...r,
    name: r.id === 'bb' || r.id === 'cc' ? '示例乙' : `示例 ${r.id}`,
    model: 'model-x',
  }))
  const got = check(edited(), roles).map((p) => p.message)
  expect(got).toContain('示例 aa 和 示例乙（bb） 用的是同一个模型，换一个')
  expect(got).toContain('dd 不在了，换一个')
})
