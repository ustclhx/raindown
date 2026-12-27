import { describe, expect, test } from 'bun:test'
import { parse } from 'yaml'
import {
  FLOW_EVENT_PAYLOADS,
  FLOW_LATER_KEYS,
  FLOW_PAUSE_REASONS,
  FLOW_PROBLEM_CODES,
  flowDecision,
  flowDecisionShapes,
  flowDefinition,
  flowPause,
  flowPauseShapes,
  flowPersonName,
  flowSeats,
  giveName,
  giveOptional,
  isOwnerStep,
  parseFlow,
  samePause,
} from '../src/index.ts'
import { FLOW_CHECK_CASES } from './fixtures/flow-check-cases.ts'

/** 工作流定义的写法（add-flows D1；flow-definitions）：只核写法，别的由 `checkFlow` 核。 */

const YAML = `
id: three-drafts
name: 多模型方案
use_when: 要出一份方案，想让几个模型各写一份再合起来
places:
  writer: { who: [aa, bb, cc], backup: [dd], different_models: true }
  merger: { who: [aa] }
  checker: { who: [bb] }
limits: { hours: 48, parallel: 3 }
steps:
  - id: draft
    by: writer
    goal: 各自写一份方案
    gives: { plan: doc, risk: list }
    separate: true
  - id: merge
    by: merger
    goal: 合成一份
    gives: { plan: doc, dropped: list, note?: line }
    after: [draft]
    at_least: 2
  - id: review
    by: checker
    goal: 找出错的和漏的
    gives: { verdict: [ok, redo], notes: list }
    after: [merge]
    not_by: [merge]
    other_model: [merge]
    back: { when: { verdict: redo } }
  - id: look
    by: owner
    after: [review]
    when: { review.verdict: ok }
    shows: merge.plan
`
const raw = () =>
  parse(YAML) as { places: Record<string, unknown>; steps: Record<string, unknown>[] }
const problems = (edit: (d: ReturnType<typeof raw>) => void) => {
  const d = raw()
  edit(d)
  const r = parseFlow(d)
  return r.ok ? [] : r.problems
}
const step = (i: number, over: Record<string, unknown>) =>
  problems((d) => {
    d.steps[i] = { ...d.steps[i], ...over }
  })

describe('写法', () => {
  test('写全的一份读得进，不写的补缺省，再读一遍不变', () => {
    const r = parseFlow(raw())
    if (!r.ok) throw new Error(JSON.stringify(r.problems))
    expect(r.definition.steps[2]).toMatchObject({ back: { when: { verdict: 'redo' }, max: 2 } })
    expect(flowSeats(r.definition)).toBe(5)
    expect(r.definition.steps.filter(isOwnerStep).map((s) => s.shows)).toEqual(['merge.plan'])
    expect(flowDefinition.parse(r.definition)).toEqual(r.definition)
    const plain = raw()
    delete (plain as Record<string, unknown>).limits
    expect(flowDefinition.parse(plain).limits).toEqual({ hours: 24, parallel: 4 })
    expect([giveName('note?'), giveOptional('note?'), giveOptional('note')]).toEqual([
      'note',
      true,
      false,
    ])
  })

  test('第 3 期的键单独说还不支持，写错的键说没有这一项；一次全列出', () => {
    const found = problems((d) => {
      for (const key of FLOW_LATER_KEYS) (d as Record<string, unknown>)[key] = 'x'
      Object.assign(d.steps[1] as object, { each: 'draft', aftr: ['draft'] })
      Object.assign(d, { evry: '1d' })
    })
    expect(found.map((p) => [p.at, p.code]).sort()).toEqual([
      ['each', 'not_yet'],
      ['every', 'not_yet'],
      ['evry', 'unknown_key'],
      ['expect', 'not_yet'],
      ['links', 'not_yet'],
      ['steps.merge.aftr', 'unknown_key'],
      ['steps.merge.each', 'not_yet'],
    ])
    for (const p of found)
      expect(p.message).toContain(p.code === 'not_yet' ? '还不支持' : '请删掉或改成对的名字')
  })

  test('位置写步骤的标识，不写第几个；说明都是中文', () => {
    const cases: [ReturnType<typeof problems>, string][] = [
      [step(0, { goal: ' ' }), 'steps.draft.goal'],
      [step(0, { goal: '字'.repeat(301) }), 'steps.draft.goal'],
      [step(0, { goal: undefined }), 'steps.draft.goal'],
      [step(0, { gives: undefined }), 'steps.draft.gives'],
      [step(0, { gives: {} }), 'steps.draft.gives'],
      [step(0, { gives: { a: 'doc', b: 'doc' } }), 'steps.draft.gives'],
      [step(0, { gives: { a: 'line', 'a?': 'line' } }), 'steps.draft.gives'],
      [step(0, { gives: { 'a?': 'line', 'b?': 'doc' } }), 'steps.draft.gives'],
      [step(0, { gives: { a: 'essay' } }), 'steps.draft.gives.a'],
      [step(0, { gives: { a: ['ok'] } }), 'steps.draft.gives.a'],
      [step(0, { gives: { a: ['ok', 'ok'] } }), 'steps.draft.gives.a'],
      [step(0, { gives: { 'A b': 'line' } }), 'steps.draft.gives.A b'],
      [step(1, { at_least: 0 }), 'steps.merge.at_least'],
      [step(1, { after: [] }), 'steps.merge.after'],
      [step(1, { after: ['draft', 'draft'] }), 'steps.merge.after'],
      [step(2, { back: { when: { verdict: 'redo' }, max: 6 } }), 'steps.review.back.max'],
      [step(2, { when: { 'a.b': 'x', 'a.c': 'x' } }), 'steps.review.when'],
      [step(2, { shows: 'merge.plan' }), 'steps.review.shows'],
      [step(3, { goal: '看看' }), 'steps.look.goal'],
      [step(3, { shows: undefined }), 'steps.look.shows'],
      [step(3, { after: undefined }), 'steps.look.after'],
      [
        problems((d) => {
          d.places.owner = { who: ['aa'] }
        }),
        'places.owner',
      ],
      [
        problems((d) => {
          d.places.writer = { who: [] }
        }),
        'places.writer.who',
      ],
      [
        problems((d) => {
          ;(d as Record<string, unknown>).limits = { hours: 169 }
        }),
        'limits.hours',
      ],
    ]
    for (const [found, at] of cases) {
      expect(found.map((p) => p.at)).toContain(at)
      for (const p of found) {
        expect(FLOW_PROBLEM_CODES).toContain(p.code)
        expect(p.message).toMatch(/[一-鿿]/)
        expect(p.message).not.toMatch(/Invalid|expected|received/)
      }
    }
  })

  test('不是一份定义的内容照样说得出问题，不抛错', () => {
    for (const bad of [null, 'x', 1, [], {}, { steps: 'x' }, { steps: [null] }]) {
      const r = parseFlow(bad)
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.problems.length).toBeGreaterThan(0)
    }
  })

  test('边界上的都收：12 步、300 字、可选值 6 个；多一个就不收', () => {
    const many = (n: number) =>
      problems((d) => {
        d.steps = Array.from({ length: n }, (_, i) => ({
          id: `s${i}`,
          by: 'merger',
          goal: '字'.repeat(300),
          gives: { a: ['1', '2', '3', '4', '5', '6'] },
        }))
      })
    expect(many(12)).toEqual([])
    expect(many(13).map((p) => p.at)).toEqual(['steps'])
  })
})

test('全是选填：写清怎么改', () => {
  const [found] = step(0, { gives: { 'a?': 'line' } })
  expect(found?.message).toContain('把最要紧的那一项名字后面的 ? 去掉')
})

test('位置只认自己写的键：标识叫 constructor 也算得出份数', () => {
  const d = raw()
  Object.assign(d.steps[0] as object, { by: 'constructor' })
  const r = parseFlow(d)
  if (!r.ok) throw new Error(JSON.stringify(r.problems))
  expect(flowSeats(r.definition)).toBe(2)
  Object.assign(d.places, { constructor: { who: ['aa', 'bb'] } })
  const own = parseFlow(d)
  if (!own.ok) throw new Error(JSON.stringify(own.problems))
  expect(flowSeats(own.definition)).toBe(4)
})

test('开跑事件：写的标识和定义里的不一样就不收', () => {
  const definition = flowDefinition.parse(raw())
  const started = (flow_id: string) =>
    FLOW_EVENT_PAYLOADS['flow.started'].safeParse({
      run_id: `r-${'0'.repeat(16)}`,
      flow_id,
      version: '0'.repeat(16),
      definition,
      ask: '写一份方案',
      key: 'k-1',
    })
  expect(started(definition.id).success).toBe(true)
  const other = started('another-flow')
  expect(other.error?.issues.map((i) => [i.path.join('.'), i.message])).toEqual([
    ['flow_id', '和定义里写的标识不一样'],
  ])
})

test('给第 2 块的用例：写法都对，问题只在引用上', () => {
  for (const c of FLOW_CHECK_CASES) {
    expect(parseFlow(c.def)).toMatchObject({ ok: true })
    if (c.code !== undefined) expect(FLOW_PROBLEM_CODES).toContain(c.code)
    expect(c.at === null).toBe(c.code === undefined)
  }
})

test('给使用者看的名字：重名的都带标识，删掉的写标识', () => {
  const roles = [
    { id: 'aa', name: '示例甲' },
    { id: 'bb', name: '示例乙' },
    { id: 'cc', name: '示例乙' },
  ]
  expect(['aa', 'bb', 'cc', 'dd'].map((id) => flowPersonName(roles, id))).toEqual([
    '示例甲',
    '示例乙（bb）',
    '示例乙（cc）',
    'dd',
  ])
})

describe('停因和决定', () => {
  test('每种停因、每种决定都有自己的格式，多带少带都不收', () => {
    const at = { step: 'merge', seat: 1 }
    const pauses = [
      { reason: 'not_enough', step: 'merge' },
      { reason: 'back_exhausted', step: 'review' },
      { reason: 'deadline' },
      { reason: 'person_unfit', ...at },
    ] as const
    expect(pauses.map((p) => p.reason)).toEqual([...FLOW_PAUSE_REASONS])
    expect(Object.keys(flowPauseShapes)).toEqual([...FLOW_PAUSE_REASONS])
    for (const [i, p] of pauses.entries()) {
      expect(flowPause.parse(p)).toEqual(p)
      expect(flowPause.safeParse({ ...p, why: 'x' }).success).toBe(false)
      expect(pauses.map((q) => samePause(p, q))).toEqual(pauses.map((_, j) => i === j))
    }
    expect(samePause(pauses[3], { ...pauses[3], seat: 2 })).toBe(false)

    const decisions = [
      { op: 'seen', step: 'look' },
      { op: 'rework', ...at, note: '写细一点' },
      { op: 'swap', ...at, to: 'bb' },
      { op: 'drop', ...at },
      { op: 'once_more', step: 'review' },
      { op: 'use_as_is', step: 'review' },
      { op: 'more_time', hours: 12 },
      { op: 'stop' },
    ]
    expect(decisions.map((d) => d.op)).toEqual(Object.keys(flowDecisionShapes))
    for (const d of decisions) {
      expect(flowDecision.parse(d) as unknown).toEqual(d)
      expect(flowDecision.safeParse({ ...d, why: 'x' }).success).toBe(false)
    }
    const swap = { op: 'swap', ...at, to: 'bb', stopped_claim: `c-${'0'.repeat(16)}` }
    expect(flowDecision.safeParse(swap).success).toBe(true)
    for (const bad of [
      { op: 'rework', ...at },
      { op: 'rework', ...at, note: '字'.repeat(301) },
      { op: 'more_time', hours: 169 },
      { op: 'swap', ...at },
    ])
      expect(flowDecision.safeParse(bad).success).toBe(false)
  })
})
