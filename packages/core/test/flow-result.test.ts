import { describe, expect, test } from 'bun:test'
import { type FlowDefinition, finalResult, RUN_VERDICTS, runVerdict, staff } from '../src/index.ts'
import { type Gives, graphOf, pageGives } from './flow-def.ts'
import { role, World, WS } from './flow-sim.ts'

/** 最后结果只有一份（add-playbook-flows F2、F6）：一处取，按预期比。 */

const step = (id: string, short: Gives, over: Record<string, unknown> = {}) => ({
  ...{ id, post: id, do: `做 ${id}`, gives: pageGives(short) },
  ...over,
})
const JUDGE: Gives = { verdict: ['通过', '要改'] }
const STATE: Gives = { state: ['正常', '有异常', '没读到数据'] }
const roles = ['aa', 'bb', 'cc', 'dd'].map((id) => role(id))
function start(steps: unknown[], over: Record<string, unknown> = {}): World {
  const graph = graphOf({ kind: 'demo', steps, ...over })
  const posts = Object.fromEntries(graph.steps.map((s, i) => [s.post, [roles[i]?.id as string]]))
  const { definition } = staff(graph, { workspace: WS, posts, broken: [], roles, pages: {} })
  return World.start(definition as FlowDefinition, roles)
}
const hand = (w: World, id: string, choices: Record<string, string> = {}) => {
  expect(w.claim(id)).toBeNull()
  expect(w.submit(id, 1, { choices })).toBeNull()
}
const result = (w: World) => finalResult(w.run(), w.state())
const newest = (w: World, id: string) => w.task(id).submissions.at(-1)?.id

describe('最后结果', () => {
  // 页里把合稿写在最后，先后只看 after。
  const PLAN = [
    step('check', JUDGE, { after: ['merge'], back: { when: { verdict: '要改' }, max: 1 } }),
    step('merge', { plan: 'doc' }, { after: ['draft'] }),
    step('draft', { plan: 'doc' }),
  ]
  test('步骤次序打乱、退回过一次：取第 2 轮的合稿，不是旧稿也不是复核', () => {
    const w = start(PLAN, { result: 'merge' })
    expect(result(w)).toBeNull()
    hand(w, 'draft')
    hand(w, 'merge')
    const first = newest(w, 'merge')
    expect(result(w)?.submission_id).toBe(first)
    hand(w, 'check', { verdict: '要改' })
    // 退回了、还没重交：旧稿不算。
    expect(result(w)).toBeNull()
    hand(w, 'merge')
    hand(w, 'check', { verdict: '通过' })
    expect(w.ended).toBe('done')
    expect(result(w)).toMatchObject({ step: 'merge', submission_id: newest(w, 'merge') })
    expect(newest(w, 'merge')).not.toBe(first)
  })

  test('本人说就用这一版的算', () => {
    const w = start(PLAN, { result: 'merge' })
    hand(w, 'draft')
    hand(w, 'merge')
    hand(w, 'check', { verdict: '要改' })
    hand(w, 'merge')
    hand(w, 'check', { verdict: '要改' })
    expect(w.decide({ op: 'use_as_is', step: 'check' })).toBeNull()
    expect(w.ended).toBe('done')
    expect(result(w)?.submission_id).toBe(newest(w, 'merge') as string)
  })

  test('没有长文的一步也能是最后结果；停掉的没有结果', () => {
    const w = start([step('look', STATE)], { expect: { state: '正常' } })
    const stopped = w.clone()
    expect(stopped.decide({ op: 'stop' })).toBeNull()
    expect(runVerdict(w.def, result(stopped))).toBe('no_result')
    hand(w, 'look', { state: '没读到数据' })
    expect(result(w)).toMatchObject({ step: 'look', choices: { state: '没读到数据' } })
    expect(runVerdict(w.def, result(w))).toBe('differs')
  })
})

test('只比交来的选项：四种说法', () => {
  const got = { choices: { state: '正常' } }
  const expected = { expect: { state: '正常' } }
  expect([
    runVerdict(expected, got),
    runVerdict(expected, { choices: {} }),
    runVerdict({}, got),
    runVerdict(expected, null),
  ]).toEqual([...RUN_VERDICTS])
  // 标识叫 constructor、没交这一项，也不算符合。
  expect(runVerdict({ expect: { constructor: 'x' } } as never, { choices: {} })).toBe('differs')
})
