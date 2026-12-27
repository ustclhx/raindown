import { describe, expect, test } from 'bun:test'
import type { FlowDefinition, FlowStep } from '../src/index.ts'
import { checkWorld, role, World } from './flow-sim.ts'

/**
 * design D3 那张表，一格一例。看的是 `draft` 的第一个位置：前面有 `start`，后面有最少要两份的 `merge`，
 * 旁边还有两份独立的。写"不收"的，核的是什么都没变。
 */

const step = (id: string, by: string, over: Partial<FlowStep>): FlowStep =>
  ({ id, by, goal: `做 ${id}`, gives: { text: 'doc' }, ...over }) as FlowStep
const defOf = (backup?: string[]): FlowDefinition => ({
  id: 'table',
  name: '表',
  use_when: '测试',
  places: {
    first: { who: ['aa'] },
    writer: { who: ['bb', 'cc', 'dd'], ...(backup ? { backup } : {}) },
    lead: { who: ['ee'] },
  },
  limits: { hours: 24, parallel: 3 },
  steps: [
    step('start', 'first', {}),
    step('draft', 'writer', { after: ['start'], separate: true }),
    step('merge', 'lead', { after: ['draft'], at_least: 2 }),
    { id: 'look', by: 'owner', after: ['merge'], shows: 'merge.text' },
  ],
})
const ROLES = ['aa', 'bb', 'cc', 'dd', 'ee', 'ff', 'gg'].map((id) => role(id))

const STATES = [
  '未轮到',
  '待领',
  '在做',
  '等回答',
  '待取',
  '到期',
  '已交',
  '已交，等着重做',
  '没成',
  '缺席',
] as const
type State = (typeof STATES)[number]

const pass = (r: string | null) => expect(r).toBeNull()
const write = (w: World, id: string, seat = 1) => {
  pass(w.claim(id, seat))
  pass(w.submit(id, seat))
}
const redoStart = (w: World) =>
  pass(w.decide({ op: 'rework', step: 'start', seat: 1, note: '再改改' }))

function into(state: State, backup?: string[]): World {
  const w = World.start(defOf(backup), [...ROLES])
  if (state === '未轮到') return w
  write(w, 'start')
  if (state === '待领') return w
  pass(w.claim('draft'))
  switch (state) {
    case '在做':
      break
    case '等回答':
      pass(w.ask('draft'))
      break
    case '待取':
      pass(w.ask('draft'))
      pass(w.answer('draft'))
      break
    case '到期':
      pass(w.expire('draft'))
      break
    case '已交':
      pass(w.submit('draft'))
      break
    case '已交，等着重做':
      pass(w.submit('draft'))
      redoStart(w)
      break
    case '没成':
      pass(w.fail('draft'))
      break
    case '缺席':
      write(w, 'draft', 2)
      write(w, 'draft', 3)
      pass(w.fail('draft'))
  }
  return w
}

/** 位置此刻的样子：状态、第几轮、谁。 */
const now = (w: World) => {
  const s = w.seat('draft')
  return `${s.state} ${s.round} ${s.who}`
}
const lastClaim = (w: World) => w.latest('draft', 1)?.claims.at(-1)?.id ?? 'c-none'

const KEEP = '不变'
const NO = '不收'
type Cell = string
interface Row {
  event: string
  act: (w: World) => string | null
  /** 候补是谁；没写就没有候补。 */
  backup?: string[]
  /** 没写的那一格是不会发生的。 */
  cells: Partial<Record<State, Cell>>
}
const swapTo = (to: string) => (w: World) => w.decide({ op: 'swap', step: 'draft', seat: 1, to })

const refusedFrom = (...states: State[]): Partial<Record<State, Cell>> =>
  Object.fromEntries(states.map((s) => [s, NO]))

const ROWS: Row[] = [
  {
    event: '轮到它',
    act: (w) => {
      write(w, 'start')
      return null
    },
    cells: { 未轮到: 'open 1 bb', '已交，等着重做': 'open 2 bb' },
  },
  {
    event: '来领',
    act: (w) => w.claim('draft', 1, 'bb'),
    cells: {
      待领: 'working 1 bb',
      在做: 'working 1 bb',
      等回答: 'asking 1 bb',
      待取: 'working 1 bb',
      ...refusedFrom('未轮到', '到期', '已交', '已交，等着重做', '没成', '缺席'),
    },
  },
  {
    event: '交结果',
    act: (w) =>
      w.latest('draft', 1) ? w.submit('draft', 1, { claim: lastClaim(w) }) : 'not_found',
    cells: {
      在做: 'submitted 1 bb',
      等回答: 'submitted 1 bb',
      ...refusedFrom('待领', '待取', '到期', '已交', '已交，等着重做', '没成', '缺席'),
    },
  },
  {
    event: '报失败，有能用的候补',
    act: (w) => w.fail('draft'),
    backup: ['ff'],
    cells: {
      在做: 'open 1 ff',
      等回答: 'open 1 ff',
      ...refusedFrom('待领', '待取', '到期', '已交', '已交，等着重做'),
    },
  },
  {
    event: '报失败，没有候补',
    act: (w) => w.fail('draft'),
    cells: {
      在做: 'failed 1 bb',
      等回答: 'failed 1 bb',
      ...refusedFrom('待领', '待取', '到期', '已交', '已交，等着重做'),
    },
  },
  {
    event: '提问',
    act: (w) => w.ask('draft'),
    cells: {
      在做: 'asking 1 bb',
      ...refusedFrom('待领', '待取', '到期', '已交', '已交，等着重做', '没成', '缺席'),
    },
  },
  {
    event: '使用者回答',
    act: (w) => w.answer('draft'),
    cells: { 等回答: 'answered 1 bb' },
  },
  {
    event: '时间到',
    act: (w) => {
      w.expire('draft')
      return null
    },
    // 待领、待取只提醒，等回答不计时：位置的样子都不变。
    cells: { 待领: KEEP, 在做: 'expired 1 bb', 等回答: KEEP, 待取: KEEP },
  },
  {
    event: '使用者换人',
    act: swapTo('gg'),
    cells: {
      待领: 'open 1 gg',
      在做: 'open 1 gg',
      等回答: 'open 1 gg',
      待取: 'open 1 gg',
      到期: 'open 1 gg',
      没成: 'open 1 gg',
      // 未轮到、等着重做的，只在没有合适的人时能选，另有两例。
      ...refusedFrom('未轮到', '已交', '已交，等着重做', '缺席'),
    },
  },
  {
    event: '不要这一份',
    act: (w) => w.decide({ op: 'drop', step: 'draft', seat: 1 }),
    cells: {
      待领: 'absent 1 bb',
      在做: 'absent 1 bb',
      等回答: 'absent 1 bb',
      待取: 'absent 1 bb',
      到期: 'absent 1 bb',
      ...refusedFrom('未轮到', '已交', '已交，等着重做', '没成', '缺席'),
    },
  },
  {
    event: '退回的就是它',
    act: (w) => w.decide({ op: 'rework', step: 'draft', seat: 1, note: '再改改' }),
    cells: {
      已交: 'open 2 bb',
      ...refusedFrom(
        '未轮到',
        '待领',
        '在做',
        '等回答',
        '待取',
        '到期',
        '已交，等着重做',
        '没成',
        '缺席',
      ),
    },
  },
  {
    event: '上游出现新界线',
    act: (w) => {
      // `start` 交过的退回；还在手的换个人，也是一条界线。
      if (w.seat('start').state === 'submitted') redoStart(w)
      else pass(w.decide({ op: 'swap', step: 'start', seat: 1, to: 'gg' }))
      return null
    },
    cells: {
      未轮到: KEEP,
      待领: 'waiting 1 bb',
      在做: 'waiting 1 bb',
      等回答: 'waiting 1 bb',
      待取: 'waiting 1 bb',
      到期: 'waiting 1 bb',
      已交: 'waiting 1 bb',
      '已交，等着重做': KEEP,
      没成: 'waiting 1 bb',
      缺席: 'waiting 1 bb',
    },
  },
  {
    event: '停掉整次运行',
    act: (w) => w.decide({ op: 'stop' }),
    cells: {
      未轮到: KEEP,
      待领: 'waiting 1 bb',
      在做: 'waiting 1 bb',
      等回答: 'waiting 1 bb',
      待取: 'waiting 1 bb',
      到期: 'waiting 1 bb',
      已交: KEEP,
      '已交，等着重做': KEEP,
      没成: KEEP,
      缺席: KEEP,
    },
  },
]

describe('每一格', () => {
  for (const { event, act, backup, cells } of ROWS)
    for (const state of STATES) {
      const want = cells[state]
      if (want === undefined) continue
      test(`${event} × ${state}：${want}`, () => {
        const w = into(state, backup)
        const before = { seat: now(w), facts: w.facts.length }
        const refused = act(w)
        if (want === NO) {
          expect(refused).not.toBeNull()
          expect(w.facts).toHaveLength(before.facts)
        } else expect(refused).toBeNull()
        expect(now(w)).toBe(want === NO || want === KEEP ? before.seat : want)
        checkWorld(w)
      })
    }

  test('来领：换会话以后旧的领取作废，等回答的仍等回答', () => {
    for (const state of ['在做', '等回答'] as const) {
      const w = into(state)
      const old = lastClaim(w)
      pass(w.claim('draft'))
      expect(w.submit('draft', 1, { claim: old })).toBe('claim_inactive')
      expect(w.seat('draft').claim_id).toBe(lastClaim(w))
    }
  })

  test('来领 × 待领：停下、满员时不给；待取的不查这两样', () => {
    const full = into('待领')
    full.def.limits.parallel = 1
    pass(full.claim('draft', 2))
    expect(full.claim('draft', 1)).toBe('flow_full')
    const again = into('待取')
    again.def.limits.parallel = 1
    pass(again.claim('draft', 2))
    again.later(25 * 3_600_000)
    expect(again.claim('draft', 3)).toBe('flow_paused')
    pass(again.claim('draft', 1))
    expect(again.state().working).toBe(2)
  })

  test('轮到它、使用者换人 × 未轮到：没有合适的人才停下，也才能选；选好就轮到他', () => {
    const w = into('未轮到')
    w.roles = w.roles.map((r) => (r.id === 'bb' ? { ...r, workspaces: [] } : r))
    expect(swapTo('gg')(w)).toContain('还没轮到')
    write(w, 'start')
    expect(w.state().pauses).toEqual([{ reason: 'person_unfit', step: 'draft', seat: 1 }])
    // 一起放行的那两份也等着。
    expect(w.seat('draft', 2).state).toBe('waiting')
    pass(swapTo('gg')(w))
    expect(now(w)).toBe('open 1 gg')
    expect(w.seat('draft', 2).state).toBe('open')
    checkWorld(w)
  })

  test('轮到它、使用者换人 × 已交，等着重做：原来那位不合适就停下，选好的那位来重做', () => {
    const w = into('已交，等着重做')
    w.roles = w.roles.map((r) => (r.id === 'bb' ? { ...r, can: ['task_create'] } : r))
    write(w, 'start')
    expect(w.state().pauses).toEqual([{ reason: 'person_unfit', step: 'draft', seat: 1 }])
    const task = w.task('draft').id
    pass(swapTo('gg')(w))
    expect(now(w)).toBe('open 2 gg')
    expect(w.seat('draft')).toMatchObject({ task_id: task, instead_of: 'bb', handled: ['bb'] })
    checkWorld(w)
  })
})
