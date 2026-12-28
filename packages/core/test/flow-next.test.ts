import { describe, expect, test } from 'bun:test'
import {
  FLOW_MISSING_WHY_BYTES,
  type FlowDefinition,
  type FlowPause,
  type FlowRole,
  type FlowStep,
  type FlowWorkStep,
  jsonBytes,
  nextMoves,
  readRun,
  seatUnfit,
} from '../src/index.ts'
import { checkWorld, finishTogether, HOUR, role, World } from './flow-sim.ts'

/**
 * 推进的场景（add-flows 2.2，`flow-runs` 规格里算法管得到的几条）。每一格怎么变在 `flow-table.test.ts`，
 * 随机次序在 `flow-random.ts`；这里是说得出名字的情形。
 */

const step = (id: string, by: string, over: Partial<FlowWorkStep> = {}): FlowStep =>
  ({ id, by, goal: `做 ${id}`, gives: { text: 'doc' }, ...over }) as FlowStep
const verdict = { gives: { verdict: ['ok', 'fix'], 'must?': 'list' } } as Partial<FlowWorkStep>
const flow = (places: FlowDefinition['places'], ...steps: FlowStep[]): FlowDefinition => ({
  id: 'demo-flow',
  name: '示例',
  use_when: '测试',
  places,
  limits: { hours: 24, parallel: 4 },
  steps,
})
/** 三人各写一份、一人合、一人核、使用者看。 */
const drafts = (reviewer: FlowDefinition['places'][string] = { who: ['ee'] }): FlowDefinition =>
  flow(
    {
      writer: { who: ['aa', 'bb', 'cc'], different_models: true },
      lead: { who: ['dd'] },
      reviewer,
    },
    step('draft', 'writer', { separate: true }),
    step('merge', 'lead', { after: ['draft'], at_least: 2 }),
    step('review', 'reviewer', {
      after: ['merge'],
      not_by: ['merge'],
      other_model: ['merge'],
      back: { when: { verdict: 'fix' }, max: 2 },
      ...verdict,
    }),
    { id: 'read', by: 'owner', after: ['review'], shows: 'merge.text' },
  )
const people = (...ids: string[]) => ids.map((id) => role(id))
const ROLES = people('aa', 'bb', 'cc', 'dd', 'ee', 'ff', 'gg')
const reading = (...ids: string[]) =>
  ROLES.map((r) => ({ ...r, reads_external: ids.includes(r.id) }))
const start = (def: FlowDefinition = drafts(), roles: FlowRole[] = ROLES) =>
  World.start(def, structuredClone(roles))

const pass = (r: string | null) => expect(r).toBeNull()
const write = (w: World, id: string, seat = 1, choices: Record<string, string> = {}) => {
  pass(w.claim(id, seat))
  pass(w.submit(id, seat, { choices }))
}
const lose = (w: World, id: string, seat = 1, why = '额度用完') => {
  pass(w.claim(id, seat))
  pass(w.fail(id, seat, why))
}
const ok = { verdict: 'ok' }
const fix = { verdict: 'fix' }
const toMerge = (w = start()) => {
  for (const seat of [1, 2, 3]) write(w, 'draft', seat)
  return w
}
const toReview = (w = start()) => {
  toMerge(w)
  write(w, 'merge')
  return w
}
const states = (w: World) => Object.fromEntries(w.state().steps.map((s) => [s.id, s.state]))
const reasons = (w: World) => w.state().pauses.map((p) => p.reason)
const stepOf = (w: World, id: string) => w.state().steps.find((s) => s.id === id)
const update = (w: World, id: string, over: Partial<FlowRole>) => {
  w.roles = w.roles.map((r) => (r.id === id ? { ...r, ...over } : r))
  w.settle()
}
const swap = (id: string, seat: number, to: string) => ({ op: 'swap', step: id, seat, to }) as const
const noted = (w: World, kind: 'paused' | 'pause_cleared'): FlowPause[] =>
  w.facts.flatMap((f) => (f.kind === kind ? [f.pause] : []))

describe('一步什么时候开始', () => {
  test('一、慢不算结论：交了两份，第三份还在做，合稿不开始', () => {
    const w = start()
    write(w, 'draft', 1)
    write(w, 'draft', 2)
    pass(w.claim('draft', 3))
    w.later(2 * HOUR)
    expect(stepOf(w, 'merge')?.state).toBe('waiting')
    pass(w.expire('draft', 3))
    w.settle()
    expect(stepOf(w, 'merge')?.state).toBe('waiting')
  })

  test('一、复核说要改还没处理，不算有结论：看稿不开始', () => {
    const w = toReview()
    for (let i = 0; i < 2; i++) {
      write(w, 'review', 1, fix)
      write(w, 'merge')
    }
    write(w, 'review', 1, fix)
    expect(states(w)).toMatchObject({ review: 'running', read: 'waiting' })
  })

  test('二、还可能达到的不够就停，不等其余的做完；换好一个就继续', () => {
    const w = start()
    pass(w.claim('draft', 1))
    lose(w, 'draft', 2)
    expect(reasons(w)).toEqual([])
    lose(w, 'draft', 3)
    expect(w.state().pauses).toEqual([{ reason: 'not_enough', step: 'merge' }])
    expect(w.seat('draft', 1).state).toBe('working')
    pass(w.decide(swap('draft', 2, 'ff')))
    expect(reasons(w)).toEqual([])
    expect(w.seat('draft', 2)).toMatchObject({ who: 'ff', state: 'open', instead_of: 'bb' })
    checkWorld(w)
  })

  test('二、最后一步自己也要到齐', () => {
    const w = start(
      flow(
        { a: { who: ['aa'] }, b: { who: ['bb', 'cc'] } },
        step('x', 'a'),
        step('y', 'b', { after: ['x'] }),
      ),
    )
    write(w, 'x')
    write(w, 'y', 1)
    lose(w, 'y', 2)
    expect(w.ended).toBeNull()
    expect(w.state().pauses).toEqual([{ reason: 'not_enough', step: 'y' }])
    pass(w.decide(swap('y', 2, 'ff')))
    write(w, 'y', 2)
    expect(w.ended).toBe('done')
  })

  test('三、先看够不够再判跳过：复核没成，写着"通过才做"的下一步不会跳过', () => {
    const w = start(
      flow(
        { a: { who: ['aa'] }, b: { who: ['bb'] }, c: { who: ['cc'] } },
        step('make', 'a'),
        step('check', 'b', { after: ['make'], ...verdict }),
        step('ship', 'c', { after: ['check'], when: { 'check.verdict': 'ok' } }),
      ),
    )
    write(w, 'make')
    lose(w, 'check')
    expect(w.state().pauses).toEqual([{ reason: 'not_enough', step: 'ship' }])
    expect(stepOf(w, 'ship')?.state).toBe('waiting')
    pass(w.decide(swap('check', 1, 'ff')))
    write(w, 'check', 1, fix)
    // 这回真的不通过：跳过，整次就走完了。
    expect(states(w)).toEqual({ make: 'done', check: 'done', ship: 'skipped' })
    expect(w.ended).toBe('done')
  })

  const branch = () =>
    start(
      flow(
        { a: { who: ['aa'] }, b: { who: ['bb'] }, c: { who: ['cc'] }, d: { who: ['dd'] } },
        step('sort', 'a', { gives: { kind: ['long', 'short'] } }),
        step('long', 'b', { after: ['sort'], when: { 'sort.kind': 'long' } }),
        step('polish', 'c', { after: ['long'] }),
        step('plain', 'c', { after: ['sort'] }),
        step('end', 'd', { after: ['polish', 'plain'] }),
      ),
    )
  test('三、有一支跳过：接在它后面的跟着跳过，汇合不等它，也不写成缺席', () => {
    const w = branch()
    write(w, 'sort', 1, { kind: 'short' })
    expect(states(w)).toMatchObject({ long: 'skipped', polish: 'skipped', plain: 'running' })
    write(w, 'plain')
    expect(stepOf(w, 'end')).toMatchObject({ state: 'running', missing: [] })
    expect(stepOf(w, 'end')?.inputs.map((i) => i.step)).toEqual(['plain'])
    expect(reasons(w)).toEqual([])
  })

  test('四、没有先后关系的同时放行', () => {
    const w = branch()
    const before = w.facts.length
    write(w, 'sort', 1, { kind: 'long' })
    const made = w.facts.slice(before).flatMap((f) => (f.kind === 'created' ? [f.step] : []))
    expect(made.sort()).toEqual(['long', 'plain'])
  })
})

describe('汇合与缺席', () => {
  test('缺一份：合稿开始并写着缺谁和原因，之后不能再补', () => {
    const w = start()
    lose(w, 'draft', 3)
    write(w, 'draft', 1)
    expect(stepOf(w, 'merge')?.state).toBe('waiting')
    write(w, 'draft', 2)
    expect(w.task('merge').missing).toEqual([{ step: 'draft', seat: 3, why: '报失败：额度用完' }])
    expect(w.seat('draft', 3).state).toBe('absent')
    expect(w.decide(swap('draft', 3, 'ff'))).toContain('按缺了这一份')
  })

  test('接它的那一步因上游重做作废后，没成的又可以换', () => {
    const w = start()
    lose(w, 'draft', 3)
    write(w, 'draft', 1)
    write(w, 'draft', 2)
    pass(w.decide({ op: 'rework', step: 'draft', seat: 1, note: '再细一点' }))
    expect(w.seat('draft', 3).state).toBe('failed')
    pass(w.decide(swap('draft', 3, 'ff')))
    write(w, 'draft', 1)
    expect(stepOf(w, 'merge')?.state).toBe('waiting')
    write(w, 'draft', 3)
    expect(w.task('merge')).toMatchObject({ status: 'queued', round: 2, missing: [] })
  })

  test('不能把自己点死：少了就不够的那一份点不了不要', () => {
    const w = start()
    pass(w.decide({ op: 'drop', step: 'draft', seat: 3 }))
    expect(w.decide({ op: 'drop', step: 'draft', seat: 2 })).toBe(
      '少了这一份就不够 2 份了，可以换人',
    )
    // 每一份都要的地方，一份也不能不要。
    write(w, 'draft', 1)
    write(w, 'draft', 2)
    expect(w.decide({ op: 'drop', step: 'merge', seat: 1 })).toContain('不能少')
  })

  test('原因先按编码后的字节数缩短，不切断一个字；谁和开头的原因一定在', () => {
    const missing = (reason: string) => {
      const w = start()
      lose(w, 'draft', 3, reason)
      write(w, 'draft', 1)
      write(w, 'draft', 2)
      return w.task('merge').missing[0]
    }
    const size = (s: string) => jsonBytes(s) - 2
    const head = size('报失败：')
    // 前面垫几个字母，让四字节的字正好停在边界上、多出一到三个字节。
    for (let pad = 0; pad < 8; pad++) {
      const got = missing('a'.repeat(pad) + '𠮷'.repeat(80))
      expect(got).toMatchObject({ step: 'draft', seat: 3 })
      const why = got?.why as string
      expect(why).toMatch(new RegExp(`^报失败：a{${pad}}𠮷+…$`, 'u'))
      expect(size(why)).toBeLessThanOrEqual(FLOW_MISSING_WHY_BYTES)
      expect(size(why)).toBeGreaterThan(FLOW_MISSING_WHY_BYTES - 4)
    }
    // 刚好放得下的一个字不少，多一个字节就缩。
    const room = FLOW_MISSING_WHY_BYTES - head
    const exact = 'a'.repeat(room % 4) + '𠮷'.repeat(Math.floor(room / 4))
    expect(missing(exact)?.why).toBe(`报失败：${exact}`)
    expect(missing(`a${exact}`)?.why).toEndWith('…')
    // 引号和反斜线编码后更长，按编码后的算。
    const quoted = missing('"\\'.repeat(100))?.why as string
    expect(size(quoted)).toBeLessThanOrEqual(FLOW_MISSING_WHY_BYTES)
    expect(quoted).toStartWith('报失败："')
  })
})

describe('停因', () => {
  test('先清后记；写下后再算一次是空的；清掉以后再出现会再记一次', () => {
    const w = start()
    w.later(24 * HOUR)
    expect(noted(w, 'paused')).toEqual([{ reason: 'deadline' }])
    w.later(HOUR)
    expect(noted(w, 'paused')).toHaveLength(1)
    pass(w.decide({ op: 'more_time', hours: 1 }))
    expect(noted(w, 'pause_cleared')).toEqual([{ reason: 'deadline' }])
    w.later(HOUR)
    expect(noted(w, 'paused')).toEqual([{ reason: 'deadline' }, { reason: 'deadline' }])
    expect(nextMoves(w.run(), w.now)).toMatchObject({ clear: [], pause: [], create: [] })
  })

  test('同一次里一个没了、另一个来了：先写没了的', () => {
    const w = toReview()
    for (let i = 0; i < 2; i++) {
      write(w, 'review', 1, fix)
      write(w, 'merge')
    }
    write(w, 'review', 1, fix)
    w.roles = w.roles.map((r) => (r.id === 'dd' ? { ...r, workspaces: [] } : r))
    const before = w.facts.length
    pass(w.decide({ op: 'once_more', step: 'review' }))
    expect(w.facts.slice(before).map((f) => f.kind)).toEqual(['decided', 'pause_cleared', 'paused'])
    expect(w.state().pauses).toEqual([{ reason: 'person_unfit', step: 'merge', seat: 1 }])
  })

  test('没有合适的人：角色改回来就自动没了', () => {
    const w = toMerge(
      start(
        drafts(),
        ROLES.filter((r) => r.id !== 'ee'),
      ),
    )
    write(w, 'merge')
    expect(w.state().pauses).toEqual([{ reason: 'person_unfit', step: 'review', seat: 1 }])
    w.roles = [...w.roles, role('ee')]
    w.settle()
    expect(reasons(w)).toEqual([])
    expect(w.seat('review')).toMatchObject({ who: 'ee', state: 'open' })
  })

  test('建好以后在等的人不合适了：待领、到期、回答了等他来取，三种都停下请换人；登记改回来就自己没了', () => {
    const waits: Record<string, (w: World) => void> = {
      待领: () => {},
      到期: (w) => {
        pass(w.claim('draft', 2))
        pass(w.expire('draft', 2))
      },
      待取: (w) => {
        pass(w.claim('draft', 2))
        pass(w.ask('draft', 2))
        pass(w.answer('draft', 2))
      },
    }
    for (const wait of Object.values(waits)) {
      const w = start()
      wait(w)
      pass(w.claim('draft', 1))
      const all = w.roles
      w.roles = all.map((r) => (r.id === 'bb' ? { ...r, workspaces: [] } : r))
      w.settle()
      expect(w.state().pauses).toEqual([{ reason: 'person_unfit', step: 'draft', seat: 2 }])
      // 正在做的不受影响，照交照收。
      pass(w.submit('draft', 1))
      checkWorld(w)
      const fixed = w.clone()
      fixed.roles = all
      fixed.settle()
      expect(reasons(fixed)).toEqual([])
      pass(w.decide(swap('draft', 2, 'ff')))
      expect(reasons(w)).toEqual([])
      expect(w.seat('draft', 2)).toMatchObject({ who: 'ff', state: 'open' })
    }
  })

  test('手上正在做、等使用者回答的人不合适了：不停下，照旧由他提问', () => {
    const w = start()
    pass(w.claim('draft', 2))
    w.roles = w.roles.map((r) => (r.id === 'bb' ? { ...r, workspaces: [] } : r))
    w.settle()
    expect(reasons(w)).toEqual([])
  })

  test('到时限：在做的照收，下一步不建；延长后继续，时限从点的那一刻算', () => {
    const w = start()
    write(w, 'draft', 1)
    write(w, 'draft', 2)
    pass(w.claim('draft', 3))
    w.later(25 * HOUR)
    pass(w.submit('draft', 3))
    expect(w.latest('merge', 1)).toBeUndefined()
    pass(w.decide({ op: 'more_time', hours: 3 }))
    expect(w.state().deadline).toBe(w.now + 3 * HOUR)
    expect(w.seat('merge').state).toBe('open')
    expect(w.decide({ op: 'more_time', hours: 3 })).toContain('还没到时限')
  })

  test('设置读不出来：没到时限照旧等着，到了照样停、能延长；别的停因照记着的', () => {
    const w = start()
    const now = (at: number, noted: FlowPause[] = []) => {
      const facts = noted.map((pause, i) => ({ kind: 'paused' as const, seq: 1000 + i, at, pause }))
      const run = { ...w.run(), roles: [], unreadable: ['角色文件 a.yaml'] }
      return nextMoves({ ...run, facts: [...run.facts, ...facts] }, at)
    }
    const until = w.state().deadline
    expect(now(until - 1)).toMatchObject({ pause: [], clear: [], create: [] })
    expect(now(until)).toMatchObject({ pause: [{ reason: 'deadline' }], clear: [], cancel: [] })
    const unfit = { reason: 'person_unfit' as const, step: 'draft', seat: 1 }
    expect(now(until, [{ reason: 'deadline' }, unfit])).toMatchObject({ pause: [], clear: [] })
    expect(now(until - 1, [{ reason: 'deadline' }, unfit])).toMatchObject({
      pause: [],
      clear: [{ reason: 'deadline' }],
    })
  })

  test('到了时限，最后一步交了照样结束', () => {
    const w = start(flow({ a: { who: ['aa'] } }, step('only', 'a')))
    pass(w.claim('only'))
    w.later(30 * HOUR)
    expect(reasons(w)).toEqual(['deadline'])
    pass(w.submit('only'))
    expect(w.ended).toBe('done')
  })

  test('停下时来领不给；恢复后领得到', () => {
    const w = start()
    lose(w, 'draft', 1)
    lose(w, 'draft', 2)
    expect(w.claim('draft', 3)).toBe('flow_paused')
    pass(w.decide(swap('draft', 1, 'ff')))
    pass(w.claim('draft', 3))
  })
})

describe('选好的人', () => {
  test('还有别的停因时只记下；都解除了才轮到他', () => {
    const w = toMerge()
    w.roles = w.roles.map((r) => (r.id === 'ee' ? { ...r, workspaces: [] } : r))
    pass(w.claim('merge'))
    w.later(25 * HOUR)
    pass(w.submit('merge'))
    expect(reasons(w).sort()).toEqual(['deadline', 'person_unfit'])
    pass(w.decide(swap('review', 1, 'ff')))
    expect(reasons(w)).toEqual(['deadline'])
    expect(w.seat('review')).toMatchObject({ who: 'ff', state: 'waiting', handled: [] })
    expect(w.latest('review', 1)).toBeUndefined()
    pass(w.decide({ op: 'more_time', hours: 3 }))
    expect(w.seat('review')).toMatchObject({ who: 'ff', state: 'open', instead_of: 'ee' })
    pass(w.claim('review', 1, 'ff'))
  })

  test('上游重做后仍算数：没领过的仍是选好的，领过的仍是最后经手的', () => {
    const redo = (w: World) => {
      pass(w.decide({ op: 'rework', step: 'merge', seat: 1, note: '再改改' }))
      write(w, 'merge')
    }
    const picked = toReview()
    pass(picked.decide(swap('review', 1, 'ff')))
    redo(picked)
    expect(picked.seat('review')).toMatchObject({ who: 'ff', state: 'open', handled: [] })
    const taken = toReview()
    pass(taken.claim('review'))
    pass(taken.decide(swap('review', 1, 'ff')))
    pass(taken.claim('review'))
    redo(taken)
    expect(taken.seat('review')).toMatchObject({ who: 'ff', handled: ['ee', 'ff'] })
  })
})

describe('退回', () => {
  test('退两次，第三次停下；就用这一版只对这一份有效', () => {
    const w = toReview()
    const task = w.task('merge').id
    for (const round of [2, 3]) {
      write(w, 'review', 1, fix)
      expect(w.task('merge')).toMatchObject({ id: task, round, to: 'dd', status: 'queued' })
      // 提意见的那一份也在里面，排在最后。
      expect(w.task('merge').inputs.map((i) => i.step)).toEqual([
        'draft',
        'draft',
        'draft',
        'review',
      ])
      write(w, 'merge')
    }
    expect(stepOf(w, 'review')?.backs).toBe(2)
    write(w, 'review', 1, fix)
    expect(w.state().pauses).toEqual([{ reason: 'back_exhausted', step: 'review' }])
    pass(w.decide({ op: 'use_as_is', step: 'review' }))
    expect(states(w)).toMatchObject({ review: 'done', read: 'owner_turn' })
    pass(w.decide({ op: 'rework', step: 'merge', seat: 1, note: '还是改一下' }))
    write(w, 'merge')
    write(w, 'review', 1, fix)
    expect(reasons(w)).toEqual(['back_exhausted'])
    pass(w.decide({ op: 'once_more', step: 'review' }))
    expect(w.seat('merge')).toMatchObject({ state: 'open', round: 5 })
    expect(stepOf(w, 'review')?.backs).toBe(3)
    checkWorld(w)
  })

  test('就用这一版算通过：看这份结论的按通过判，结论照实留着；再重来就作废', () => {
    const judged = (value: string) => {
      const w = start(
        flow(
          { a: { who: ['aa'] }, b: { who: ['bb'] }, c: { who: ['cc'] } },
          step('make', 'a'),
          step('check', 'b', {
            after: ['make'],
            back: { when: { verdict: 'fix' }, max: 1 },
            ...verdict,
          }),
          step('ship', 'c', { after: ['check'], when: { 'check.verdict': value } }),
        ),
      )
      write(w, 'make')
      write(w, 'check', 1, fix)
      write(w, 'make')
      write(w, 'check', 1, fix)
      pass(w.decide({ op: 'use_as_is', step: 'check' }))
      return w
    }
    const w = judged('ok')
    expect(stepOf(w, 'ship')?.state).toBe('running')
    expect(stepOf(w, 'check')?.as_is).toBe(true)
    pass(w.decide({ op: 'rework', step: 'make', seat: 1, note: '还是改一下' }))
    expect(stepOf(w, 'check')?.as_is).toBe(false)
    write(w, 'make')
    write(w, 'check', 1, fix)
    expect(reasons(w)).toEqual(['back_exhausted'])
    expect(stepOf(w, 'ship')?.state).toBe('waiting')
    const other = judged('fix')
    expect(stepOf(other, 'ship')?.state).toBe('skipped')
    expect(other.ended).toBe('done')
  })

  test('使用者退回不占复核的次数', () => {
    const w = toReview()
    pass(w.decide({ op: 'rework', step: 'merge', seat: 1, note: '再改改' }))
    expect(stepOf(w, 'review')?.backs).toBe(0)
    expect(w.task('merge').inputs).toHaveLength(3)
  })

  test('复核读到的是新稿，旧结论不放行任何一步', () => {
    const w = toReview()
    write(w, 'review', 1, fix)
    write(w, 'merge')
    const latest = w.seat('merge').submission_id as string
    expect(w.task('review').inputs.map((i) => i.submission_id)).toEqual([latest])
    expect(states(w)).toMatchObject({ merge: 'done', review: 'running', read: 'waiting' })
    expect(nextMoves(w.run(), w.now).rework).toEqual([])
  })

  test('两次因同一句话失败：合稿照样重做，不拿原来那份算数', () => {
    const def = drafts()
    def.places.writer = { who: ['aa', 'bb'] }
    ;(def.steps[1] as FlowWorkStep).at_least = 1
    const w = start(def)
    lose(w, 'draft', 2)
    write(w, 'draft', 1)
    write(w, 'merge')
    const old = w.seat('merge').submission_id
    pass(w.decide({ op: 'rework', step: 'draft', seat: 1, note: '再细一点' }))
    write(w, 'draft', 1)
    expect(w.seat('merge')).toMatchObject({ state: 'open', round: 2, submission_id: null })
    expect(w.task('merge').missing).toEqual([{ step: 'draft', seat: 2, why: '报失败：额度用完' }])
    write(w, 'merge')
    expect(w.seat('merge').submission_id).not.toBe(old)
  })

  test('复核旁边已经交了的译稿也重来，看的是新稿', () => {
    const w = start(
      flow(
        { a: { who: ['aa'] }, b: { who: ['bb'] }, c: { who: ['cc'] }, d: { who: ['dd'] } },
        step('merge', 'a'),
        step('review', 'b', {
          after: ['merge'],
          back: { when: { verdict: 'fix' }, max: 2 },
          ...verdict,
        }),
        step('translate', 'c', { after: ['merge'] }),
        step('end', 'd', { after: ['review', 'translate'] }),
      ),
    )
    write(w, 'merge')
    write(w, 'translate')
    const old = w.seat('translate').submission_id
    write(w, 'review', 1, fix)
    write(w, 'merge')
    write(w, 'review', 1, ok)
    expect(stepOf(w, 'end')?.state).toBe('waiting')
    expect(w.task('translate').inputs[0]?.submission_id).toBe(
      w.seat('merge').submission_id as string,
    )
    write(w, 'translate')
    const used = w.task('end').inputs.map((i) => i.submission_id)
    expect(used).toContain(w.seat('translate').submission_id as string)
    expect(used).not.toContain(old as string)
  })

  test('使用者退回前面的一步：正在做的复核停掉，重做完再建一张新的', () => {
    const w = toReview()
    pass(w.claim('review'))
    const old = w.task('review')
    const claim = old.claim?.id as string
    pass(w.decide({ op: 'rework', step: 'merge', seat: 1, note: '再改改' }))
    expect(old.status).toBe('cancelled')
    expect(w.submit('review', 1, { claim })).toBe('claim_inactive')
    write(w, 'merge')
    expect(w.task('review')).toMatchObject({ round: 2, status: 'queued' })
    expect(w.task('review').id).not.toBe(old.id)
  })

  test('还没轮到重做的人不合适：停下，后面的不会拿旧稿往下走', () => {
    const w = toReview()
    w.roles = w.roles.map((r) => (r.id === 'dd' ? { ...r, workspaces: [] } : r))
    write(w, 'review', 1, fix)
    expect(w.state().pauses).toEqual([{ reason: 'person_unfit', step: 'merge', seat: 1 }])
    expect(states(w)).toMatchObject({ review: 'waiting', read: 'waiting' })
    pass(w.decide(swap('merge', 1, 'ff')))
    expect(w.task('merge')).toMatchObject({ to: 'ff', round: 2, status: 'queued' })
  })
})

describe('换人', () => {
  const backup = { who: ['ee'], backup: ['ff'] }
  test('报失败自动换候补，轮次不变，原来那位再上报被拒', () => {
    const w = toReview(start(drafts(backup)))
    pass(w.claim('review'))
    const claim = w.task('review').claim?.id as string
    pass(w.fail('review'))
    expect(w.seat('review')).toMatchObject({ who: 'ff', instead_of: 'ee', state: 'open', round: 1 })
    expect(w.submit('review', 1, { claim })).toBe('claim_inactive')
    expect(w.claim('review', 1, 'ee')).toBe('not_found')
    pass(w.claim('review'))
    // 候补也没成：用过的不再自动换回来。
    pass(w.fail('review'))
    expect(w.state().pauses).toEqual([{ reason: 'not_enough', step: 'read' }])
  })

  test('候补的模型改成和合稿一样：不换上，停下', () => {
    const w = toReview(start(drafts(backup)))
    update(w, 'ff', { model: 'model-dd' })
    lose(w, 'review')
    expect(w.seat('review')).toMatchObject({ who: 'ee', state: 'failed' })
    expect(reasons(w)).toEqual(['not_enough'])
    // 候补又合适了就自动换上。
    update(w, 'ff', { model: 'model-ff' })
    expect(w.seat('review')).toMatchObject({ who: 'ff', state: 'open' })
  })

  const shared = (backup: string[], different_models = false) => {
    const place = { who: ['aa', 'bb'], backup, ...(different_models ? { different_models } : {}) }
    const w = start(
      flow(
        { writer: place as FlowDefinition['places'][string], lead: { who: ['dd'] } },
        step('draft', 'writer', { separate: true }),
        step('merge', 'lead', { after: ['draft'] }),
      ),
    )
    pass(w.claim('draft', 1))
    pass(w.claim('draft', 2))
    const away = w.roles
    w.roles = w.roles.map((r) => (backup.includes(r.id) ? { ...r, workspaces: [] } : r))
    pass(w.fail('draft', 1))
    pass(w.fail('draft', 2))
    w.roles = away
    w.settle()
    return w
  }
  test('两份共用一个候补：只有一份换成他，另一份仍算没成', () => {
    for (const different of [false, true]) {
      const w = shared(['ff'], different)
      expect(w.seat('draft', 1)).toMatchObject({ who: 'ff', state: 'open' })
      expect(w.seat('draft', 2)).toMatchObject({ who: 'bb', state: 'failed' })
      expect(w.state().pauses).toEqual([{ reason: 'not_enough', step: 'merge' }])
      pass(w.decide(swap('draft', 2, 'gg')))
      expect(reasons(w)).toEqual([])
    }
  })
  test('还有第二个候补：两份各换一个；第二个和第一个同模型就不换', () => {
    const w = shared(['ff', 'gg'], true)
    expect([w.seat('draft', 1).who, w.seat('draft', 2).who]).toEqual(['ff', 'gg'])
    expect(reasons(w)).toEqual([])
    const same = start()
    same.def.places.writer = {
      who: ['aa', 'bb', 'cc'],
      backup: ['ff', 'gg'],
      different_models: true,
    }
    for (const seat of [1, 2]) pass(same.claim('draft', seat))
    const roles = same.roles.map((r) => (r.id === 'gg' ? { ...r, model: 'model-ff' } : r))
    same.roles = roles.map((r) => (['ff', 'gg'].includes(r.id) ? { ...r, workspaces: [] } : r))
    for (const seat of [1, 2]) pass(same.fail('draft', seat))
    same.roles = roles
    same.settle()
    expect(same.seat('draft', 1).who).toBe('ff')
    expect(same.seat('draft', 2)).toMatchObject({ who: 'bb', state: 'failed' })
  })

  /** 一步分两支再汇合：`two` 接在 `one` 后面，`three` 能退回 `one`，`end` 等两支。 */
  const forked = (
    three: Partial<FlowWorkStep>,
    end: Partial<FlowWorkStep> = {},
    spare: Record<string, string[]> = {},
  ) => {
    const place = (key: string, who: string) => ({
      who: [who],
      ...(spare[key] ? { backup: spare[key] } : {}),
    })
    return start(
      flow(
        { a: place('a', 'aa'), b: place('b', 'bb'), c: place('c', 'cc'), d: place('d', 'dd') },
        step('one', 'a', { gives: { kind: ['yes', 'no'] } }),
        step('two', 'b', { after: ['one'] }),
        step('three', 'c', {
          after: ['one'],
          gives: { verdict: ['ok', 'fix'] },
          back: { when: { verdict: 'fix' }, max: 1 },
          ...three,
        }),
        step('end', 'd', { after: ['two', 'three'], ...end }),
      ),
    )
  }
  const readers = (w: World, ...ids: string[]) => {
    for (const id of ids) update(w, id, { reads_external: true })
  }
  test('跳过的那一支不挡换人：说能点的，点了就真的换上', () => {
    for (const end of [{}, { not_by: ['two'] }]) {
      const w = forked({ when: { 'one.kind': 'yes' } }, end)
      readers(w, 'cc', 'dd')
      write(w, 'one', 1, { kind: 'no' })
      expect(states(w)).toMatchObject({ three: 'skipped' })
      if (end.not_by) update(w, 'cc', { workspaces: [] })
      lose(w, 'two')
      expect(w.state().pauses).toEqual([{ reason: 'not_enough', step: 'end' }])
      // 每一个能点的都真的换上；不能读的 ee 也在里面。
      const can = w.roles.filter((r) => w.clone().decide(swap('two', 1, r.id)) === null)
      expect(can.map((r) => r.id)).toContain('ee')
      for (const { id } of can) {
        const c = w.clone()
        pass(c.decide(swap('two', 1, id)))
        expect(c.seat('two')).toMatchObject({ who: id, state: 'open' })
        expect(reasons(c)).toEqual([])
      }
    }
  })
  test('两支先后没成：后一支换上的让前一支也能换，同一批就都换好', () => {
    const w = forked({}, {}, { b: ['ee'], c: ['ff'] })
    write(w, 'one', 1, { kind: 'no' })
    pass(w.claim('two'))
    pass(w.claim('three'))
    readers(w, 'cc', 'dd')
    pass(w.fail('two'))
    // 前面有能读的 cc，ee 接不了。
    expect(w.seat('two')).toMatchObject({ who: 'bb', state: 'failed' })
    pass(w.fail('three'))
    expect(w.seat('three')).toMatchObject({ who: 'ff', state: 'open' })
    expect(w.seat('two')).toMatchObject({ who: 'ee', state: 'open' })
    expect(reasons(w)).toEqual([])
    checkWorld(w)
  })

  test('带外部内容后一路换下去：只要求接手的能读，后面轮到时再停下选，走得完', () => {
    const w = start(
      flow(
        { a: { who: ['aa'] }, b: { who: ['bb'] }, c: { who: ['cc'] } },
        step('one', 'a'),
        step('two', 'b', { after: ['one'] }),
        step('three', 'c', { after: ['two'] }),
      ),
    )
    // 还没带来之前照旧：后面的人不能读，就不能换成能读的。
    pass(w.claim('one'))
    update(w, 'dd', { reads_external: true })
    expect(w.decide(swap('one', 1, 'dd'))).toContain('后面的人不能读')
    update(w, 'aa', { reads_external: true })
    pass(w.submit('one', 1, { external: true }))
    update(w, 'aa', { reads_external: false })
    for (const id of ['two', 'three']) {
      expect(w.state().pauses).toEqual([{ reason: 'person_unfit', step: id, seat: 1 }])
      expect(w.decide(swap(id, 1, 'ff'))).toContain('不能读外部内容')
      pass(w.decide(swap(id, 1, 'dd')))
      write(w, id)
    }
    expect(w.ended).toBe('done')
  })

  test('提问时带来外部内容、还没交：不给读不了的人，候补也不换上；从头重算一样', () => {
    const def = drafts({ who: ['ee'], backup: ['ff'] })
    // 复核能读，合稿的也能读：不然退回的意见接不了，存的时候就过不去。
    const w = toReview(start(def, reading('dd', 'ee')))
    pass(w.claim('review'))
    pass(w.ask('review', 1, true))
    const run = structuredClone(w.run())
    for (const facts of [w.run(), run]) {
      const said = seatUnfit(facts, w.now, {
        step: 'review',
        seat: 1,
        role: role('ff'),
        act: 'assign',
      })
      expect(said).toEqual({ code: 'flow_person_unfit', message: 'ff 不能读外部内容，这一份里有' })
    }
    expect(w.decide(swap('review', 1, 'gg'))).toBe('gg 不能读外部内容，这一份里有')
    pass(w.fail('review'))
    expect(w.seat('review')).toMatchObject({ who: 'ee', state: 'failed' })
    expect(reasons(w)).toEqual(['not_enough'])
    update(w, 'ff', { reads_external: true })
    expect(w.seat('review').who).toBe('ff')
  })

  test('上游交的带外部内容：下一步读不了就停下；还没建的也算', () => {
    const w = toMerge(start(drafts(), reading('dd')))
    pass(w.claim('merge'))
    pass(w.submit('merge', 1, { external: true }))
    expect(w.state().pauses).toEqual([{ reason: 'person_unfit', step: 'review', seat: 1 }])
    expect(w.decide(swap('review', 1, 'ff'))).toContain('不能读外部内容')
    update(w, 'ff', { reads_external: true })
    pass(w.decide(swap('review', 1, 'ff')))
    expect(w.external.has(w.task('review').id)).toBe(true)
  })

  test('给他看的句子写显示名，重名带标识；给 bot 看的写标识', () => {
    const w = toReview()
    for (const id of ['dd', 'ff']) update(w, id, { name: '示例乙' })
    expect(w.decide(swap('review', 1, 'dd'))).toStartWith('示例乙（dd） 做过前面的「做 merge」')
    const ask = { step: 'review', seat: 1, role: w.roleOf('dd') as FlowRole }
    expect(seatUnfit(w.run(), w.now, { ...ask, act: 'assign' })?.message).toStartWith(
      '示例乙（dd） ',
    )
    expect(seatUnfit(w.run(), w.now, { ...ask, act: 'start' })?.message).toStartWith('dd ')
    expect(w.decide(swap('review', 1, 'constructor'))).toBe('constructor 不在了，换一个')
  })
})

describe('不是同一个', () => {
  test('写过一份又来接另一份：被换掉的也算经手过', () => {
    const w = start()
    pass(w.claim('draft', 1))
    pass(w.decide(swap('draft', 1, 'ff')))
    lose(w, 'draft', 3)
    expect(w.decide(swap('draft', 3, 'aa'))).toContain('已经经手过另一份')
    // 没领过的不算经手，但还在写别的一份的不行。
    expect(w.decide(swap('draft', 3, 'bb'))).toContain('已经经手过另一份')
    pass(w.decide(swap('draft', 3, 'gg')))
  })

  test('自己核自己：合过稿的、换掉的合稿人、登记了同一个模型的，都不行', () => {
    const w = toMerge()
    pass(w.claim('merge'))
    pass(w.decide(swap('merge', 1, 'ff')))
    write(w, 'merge')
    for (const id of ['dd', 'ff'])
      expect(w.decide(swap('review', 1, id))).toContain('不能自己核自己')
    update(w, 'gg', { model: ' MODEL-FF ' })
    expect(w.decide(swap('review', 1, 'gg'))).toContain('同一个模型')
    update(w, 'gg', { model: undefined as never })
    expect(w.decide(swap('review', 1, 'gg'))).toContain('还没填')
  })

  test('交完再改登记：按交的时候登记的比', () => {
    const w = toReview()
    update(w, 'dd', { model: 'model-new' })
    update(w, 'ee', { model: 'model-dd' })
    const ask = { step: 'review', seat: 1, role: w.roleOf('ee') as FlowRole }
    const detail = seatUnfit(w.run(), w.now, { ...ask, act: 'assign' })
    expect(detail?.message).toContain('用 model-dd 登记时交的')
    // 给 bot 的只说它自己。
    for (const act of ['start', 'continue'] as const)
      expect(seatUnfit(w.run(), w.now, { ...ask, act })).toEqual({
        code: 'flow_person_unfit',
        message: 'ee 现在不符合这一份对人选的要求，做不了。请使用者处理',
      })
    update(w, 'ee', { model: 'model-new' })
    pass(w.claim('review'))
  })

  test('没登记模型就交：不收，能提问；补填以后原样再交就收', () => {
    // merge 自己没写要求，是后面的 review 要求和它不同。
    const w = toMerge()
    pass(w.claim('merge'))
    update(w, 'dd', { model: undefined })
    expect(w.submit('merge')).toBe('flow_person_unfit')
    const ask = { step: 'merge', seat: 1, role: w.roleOf('dd') as FlowRole }
    const why = seatUnfit(w.run(), w.now, { ...ask, act: 'continue' })
    expect(why?.message).toContain('请用 question 请使用者补填')
    for (const act of ['assign', 'start'] as const)
      expect(seatUnfit(w.run(), w.now, { ...ask, act })?.message).toContain('还没填用的是什么模型')
    pass(w.ask('merge'))
    update(w, 'dd', { model: 'model-dd' })
    pass(w.submit('merge'))
    expect(w.seat('review').state).toBe('open')
  })

  test('没登记模型、但不是因为这个被拒：不叫他补填', () => {
    const w = start(flow({ a: { who: ['aa'] } }, step('only', 'a')))
    pass(w.claim('only'))
    update(w, 'aa', { model: undefined, workspaces: [] })
    const ask = { step: 'only', seat: 1, role: w.roleOf('aa') as FlowRole } as const
    expect(seatUnfit(w.run(), w.now, { ...ask, act: 'continue' })?.message).toBe(
      'aa 不能进这个项目。请使用者处理',
    )
  })

  test('跳过的步骤不看：它的人被移走了，汇合处照样开始、也换得了人', () => {
    const w = start(
      flow(
        { a: { who: ['aa'] }, b: { who: ['bb'] }, c: { who: ['cc'] } },
        step('sort', 'a', { gives: { kind: ['yes', 'no'] } }),
        step('extra', 'b', { after: ['sort'], when: { 'sort.kind': 'yes' } }),
        step('end', 'c', { after: ['sort', 'extra'], other_model: ['extra'], not_by: ['extra'] }),
      ),
    )
    w.roles = w.roles.filter((r) => r.id !== 'bb')
    write(w, 'sort', 1, { kind: 'no' })
    expect(states(w)).toMatchObject({ extra: 'skipped', end: 'running' })
    expect(reasons(w)).toEqual([])
    pass(w.decide(swap('end', 1, 'ff')))
    write(w, 'end')
    expect(w.ended).toBe('done')
  })

  test('自报的模型对不上不收，任务还在做；没报、没登记的不核', () => {
    const w = start()
    pass(w.claim('draft', 1))
    expect(w.submit('draft', 1, { reported: 'model-b' })).toBe('model_mismatch')
    expect(w.seat('draft', 1).state).toBe('working')
    const ask = { step: 'draft', seat: 1, act: 'continue', reported: 'model-b' } as const
    const why = seatUnfit(w.run(), w.now, { ...ask, role: w.roleOf('aa') as FlowRole })
    expect(why?.message).toContain('登记的模型是 model-aa')
    update(w, 'aa', { model: 'model-b' })
    pass(w.submit('draft', 1, { reported: ' MODEL-B ' }))
    const plain = start(flow({ a: { who: ['aa'] } }, step('only', 'a')))
    update(plain, 'aa', { model: undefined as never })
    pass(plain.claim('only'))
    pass(plain.submit('only', 1, { reported: 'model-x' }))
  })
})

describe('同时在做的上限', () => {
  const limited = (parallel: number) => {
    const def = drafts()
    def.limits = { hours: 24, parallel }
    return start(def)
  }
  test('最多 2 个：第三个来领被拒，不写在等谁；有人提问就空出来', () => {
    const w = limited(2)
    pass(w.claim('draft', 1))
    pass(w.claim('draft', 2))
    expect(w.claim('draft', 3)).toBe('flow_full')
    const ask = { step: 'draft', seat: 3, role: w.roleOf('cc') as FlowRole, act: 'start' } as const
    const { message } = seatUnfit(w.run(), w.now, ask) ?? { message: '' }
    expect(message).toContain('名额满了')
    expect(message).not.toMatch(/aa|bb|draft/)
    pass(w.ask('draft', 1))
    pass(w.claim('draft', 3))
  })

  test('已经持有的回答后接着做、没等回答就交，都不查名额', () => {
    for (const back of ['answer', 'submit'] as const) {
      const w = limited(1)
      pass(w.claim('draft', 1))
      pass(w.ask('draft', 1))
      pass(w.claim('draft', 2))
      if (back === 'answer') {
        pass(w.answer('draft', 1))
        pass(w.claim('draft', 1))
        expect(w.state().working).toBe(2)
      } else pass(w.submit('draft', 1))
      expect(w.claim('draft', 3)).toBe('flow_full')
    }
  })
})

describe('结束', () => {
  test('停掉：没结束的全取消，再上报都是 claim_inactive', () => {
    const w = start()
    for (const seat of [1, 2, 3]) pass(w.claim('draft', seat))
    const claims = [1, 2, 3].map((seat) => w.task('draft', seat).claim?.id as string)
    pass(w.decide({ op: 'stop' }))
    expect(w.ended).toBe('stopped')
    claims.forEach((claim, i) => {
      expect(w.submit('draft', i + 1, { claim })).toBe('claim_inactive')
    })
    expect(
      w
        .state()
        .steps.flatMap((s) => s.seats)
        .map((s) => s.state),
    ).not.toContain('working')
    expect(w.decide({ op: 'stop' })).toContain('已经结束了')
    expect(w.decide({ op: 'rework', step: 'draft', seat: 1, note: '改' })).toContain('已经结束了')
  })

  test('开着看稿页时稿子换了：旧页面上的"可以"不收', () => {
    const w = toReview()
    write(w, 'review', 1, ok)
    const seen = w.state().seq
    pass(w.decide({ op: 'rework', step: 'merge', seat: 1, note: '再改改' }))
    write(w, 'merge')
    write(w, 'review', 1, ok)
    expect(stepOf(w, 'read')?.state).toBe('owner_turn')
    expect(w.decide({ op: 'seen', step: 'read' }, seen)).toBe('flow_run_changed')
    expect(w.ended).toBeNull()
    pass(w.decide({ op: 'seen', step: 'read' }))
    expect(w.ended).toBe('done')
  })

  test('序号原样是账本给的，不从事实里取最大的', () => {
    const w = start()
    w.touch()
    expect(readRun(w.run(), w.now).seq).toBe(w.seq)
    expect(w.seq).toBeGreaterThan(w.facts.at(-1)?.seq as number)
  })

  test('步骤、位置、字段叫 constructor、toString 也照样走完', () => {
    const def = flow(
      { constructor: { who: ['aa'] }, tostring: { who: ['bb'] } } as FlowDefinition['places'],
      step('constructor', 'constructor', { gives: { valueof: ['yes', 'no'] } }),
      step('next', 'tostring', {
        after: ['constructor'],
        when: { 'constructor.valueof': 'yes' },
      }),
    )
    const w = start(def)
    finishTogether(w, 0)
    write(w, 'constructor', 1, {})
    expect(stepOf(w, 'next')?.state).toBe('skipped')
  })
})
