import { describe, expect, test } from 'bun:test'
import {
  everyKey,
  FLOW_EVENT_PAYLOADS,
  FLOW_MISSED_DETAIL_MAX,
  FLOW_MISSED_REASONS,
  FLOW_PAUSE_REASONS,
  flowDecision,
  flowDecisionShapes,
  flowDefinition,
  flowPause,
  flowPauseShapes,
  flowPersonName,
  flowSeats,
  isOwnerStep,
  samePause,
} from '../src/index.ts'
import { flowOf, workStep } from './flow-def.ts'

/** 运行定义、开始和没开成的事件、停因和决定的写法（add-flows D1、add-playbook-flows F2）。 */

const DEF = flowOf(
  { writer: { who: ['aa', 'bb', 'cc'], backup: ['dd'] }, merger: { who: ['aa'] } },
  [
    workStep('draft', 'writer', { separate: true }),
    workStep('merge', 'merger', { after: ['draft'], at_least: 2 }),
    { id: 'confirm', by: 'owner', after: ['merge'], shows: 'merge.text' },
  ],
)

test('编好的一份读得进，再读一遍不变；使用者看的不算份数', () => {
  expect(flowDefinition.parse(DEF)).toEqual(DEF)
  expect(flowSeats(DEF)).toBe(4)
  expect(DEF.steps.filter(isOwnerStep).map((s) => s.shows)).toEqual(['merge.text'])
  for (const bad of [
    { ...DEF, each: 'x' },
    { ...DEF, id: 'Demo' },
    { ...DEF, result: '' },
    { ...DEF, expect: { a: 'x', b: 'y' } },
    { ...DEF, steps: [] },
    { ...DEF, places: { writer: { who: ['aa', 'aa'] } } },
  ])
    expect(flowDefinition.safeParse(bad).success).toBe(false)
  expect(flowDefinition.safeParse({ ...DEF, id: `n${'-long'.repeat(12)}-ab` }).success).toBe(true)
})

test('位置只认自己写的键：标识叫 constructor 也算得出份数', () => {
  const steps = [workStep('draft', 'constructor')]
  expect(flowSeats(flowOf({ writer: { who: ['aa'] } }, steps))).toBe(0)
  const own = JSON.parse('{"constructor":{"who":["aa","bb"]}}') as typeof DEF.places
  expect(flowSeats(flowOf(own, steps))).toBe(2)
})

describe('开始的事件', () => {
  const page = { id: 'skills/demo-flow', content: 'a'.repeat(40), version: 3, workspace: 'ws/demo' }
  const pinned = {
    commit: 'b'.repeat(40),
    playbook: page,
    pages: [],
    norms: [],
    steps: { draft: { reads: [], norms: [] }, merge: { reads: [], norms: [] } },
  }
  const base = {
    ...{ run_id: `r-${'0'.repeat(16)}`, flow_id: 'demo-flow', version: '0'.repeat(16) },
    ...{ ask: '写一份方案', key: 'k-1' },
  }
  const now = {
    ...{ ...base, definition: DEF, pinned, by: { kind: 'user' }, seen: '1'.repeat(16) },
  }
  const read = (payload: unknown) => FLOW_EVENT_PAYLOADS['flow.started'].safeParse(payload)

  test('新的要写清固定了哪一页、谁开始的；标识对不上就不收', () => {
    expect(read(now).success).toBe(true)
    for (const by of [
      { kind: 'entry', role: 'aa' },
      { kind: 'every', planned: '2026-12-30T09:00' },
    ])
      expect(read({ ...now, by }).success).toBe(true)
    const { pinned: _pinned, ...without } = now
    const { by: _by, ...nobody } = now
    for (const bad of [
      without,
      nobody,
      { ...now, flow_id: 'another-flow' },
      { ...now, pinned: { ...pinned, playbook: { ...page, id: 'skills/another' } } },
      { ...now, pinned: { ...pinned, steps: { draft: { reads: ['internal/x'], norms: [] } } } },
      { ...now, by: { kind: 'every', planned: '09:00' } },
    ])
      expect(read(bad).success).toBe(false)
  })

  test('升级前的照样读得进：没有固定，步骤里带条件，要交的写成“名字: 类型”', () => {
    const definition = {
      ...{ id: 'three-drafts', name: '多模型方案', use_when: '大方案' },
      places: { writer: { who: ['aa', 'bb'], different_models: true }, lead: { who: ['cc'] } },
      limits: { hours: 24, parallel: 4 },
      steps: [
        ...[{ id: 'draft', by: 'writer', goal: '写', separate: true, gives: { plan: 'doc' } }],
        {
          ...{ id: 'merge', by: 'lead', goal: '合', after: ['draft'], at_least: 1 },
          gives: { plan: 'doc', kind: ['long', 'short'], 'note?': 'line' },
        },
        {
          ...{ id: 'look', by: 'owner', after: ['merge'], shows: 'merge.plan' },
          when: { 'merge.kind': 'long' },
        },
      ],
    }
    const old = { ...base, flow_id: 'three-drafts', definition }
    const got = read(old)
    expect(got.success).toBe(true)
    expect(got.data as unknown).toEqual(old)
    expect(read({ ...old, by: { kind: 'user' } }).success).toBe(false)
  })

  test('没开成的写清哪一页、哪个计划时刻、为什么', () => {
    const missed = FLOW_EVENT_PAYLOADS['flow.missed']
    const planned = '2026-12-30T09:00'
    const one = { page: 'demo-flow', planned, key: everyKey('demo-flow', planned) }
    for (const reason of FLOW_MISSED_REASONS)
      expect(missed.safeParse({ ...one, reason }).success).toBe(true)
    expect(one.key).toBe('every:demo-flow:2026-12-30T09:00')
    expect(missed.safeParse({ ...one, reason: 'other' }).success).toBe(false)
    const detail = '长'.repeat(FLOW_MISSED_DETAIL_MAX)
    expect(missed.safeParse({ ...one, reason: 'limit', detail }).success).toBe(true)
    expect(missed.safeParse({ ...one, reason: 'limit', detail: `${detail}长` }).success).toBe(false)
  })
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
