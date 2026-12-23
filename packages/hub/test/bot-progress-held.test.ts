import { describe, expect, test } from 'bun:test'
import type { ProgressSnapshot } from '@raindown/core'
import { type HeldBot, heldFile, takeProblem, takeSnapshot } from '../src/bot-progress/held.ts'
import { at, closedItem, DAY, item, MINUTE, snapshot, T0 } from './bot-progress-fixtures.ts'

/** 收一份快照（add-platform-progress D3）：每一种情形各一条。 */

const take = (old: HeldBot | undefined, s: ProgressSnapshot, now = T0) =>
  takeSnapshot(old, '示例 bot', s, now)
/** 手里现在有什么：`编号:状态`，关了的加 `x`，少了一轮的加 `?`。 */
const brief = (h: HeldBot) =>
  h.items
    .map((i) => `${i.id}:${i.state}${i.closed_at === null ? '' : 'x'}${i.missed ? '?' : ''}`)
    .sort()

describe('收一份快照', () => {
  test('第一次：没关的和最近关了的都收，记下读成的时间', () => {
    const h = take(undefined, snapshot([item('a')], [closedItem('b')]))
    expect(brief(h)).toEqual(['a:doing', 'b:donex'])
    expect([h.last_success_at, h.problem, h.failing_since]).toEqual([at(T0), null, null])
    expect(heldFile.safeParse({ version: 1, bots: { one: h } }).success).toBe(true)
  })

  test('缺了一轮先留着，连续两轮都没有才移除', () => {
    const h1 = take(undefined, snapshot([item('a'), item('b')]))
    const h2 = take(h1, snapshot([item('a')]))
    expect(brief(h2)).toEqual(['a:doing', 'b:doing?'])
    expect(brief(take(h2, snapshot([item('a')])))).toEqual(['a:doing'])
  })

  test('缺了一轮又出现：重新从头数', () => {
    const missing = snapshot([])
    let h = take(take(undefined, snapshot([item('a')])), missing)
    h = take(h, snapshot([item('a')]))
    expect(brief(h)).toEqual(['a:doing'])
    expect(brief(take(h, missing))).toEqual(['a:doing?'])
  })

  test('中间没读成的一轮不算"没有"', () => {
    const h1 = take(take(undefined, snapshot([item('a')])), snapshot([]))
    const h2 = takeProblem(
      h1,
      { name: 'x', platform: '示例平台' },
      { reason: 'timeout', command: 'open' },
      T0,
    )
    expect(brief(h2)).toEqual(['a:doing?'])
  })

  test('看到关了就记关了；缺了一轮之后才看到也一样', () => {
    const h1 = take(undefined, snapshot([item('a'), item('b')]))
    const h2 = take(h1, snapshot([], [closedItem('a')]), T0 + MINUTE)
    expect(brief(h2)).toEqual(['a:donex', 'b:doing?'])
    const h3 = take(h2, snapshot([], [closedItem('b', { state: 'cancelled' })]), T0 + 2 * MINUTE)
    expect(brief(h3)).toEqual(['a:donex', 'b:cancelledx'])
    expect(h3.items.map((i) => [i.id, i.closed_at]).sort()).toEqual([
      ['a', at(T0 + MINUTE)],
      ['b', at(T0 + 2 * MINUTE)],
    ])
  })

  test('关了的从中枢看到时起留 7 天，不看平台上的时间，之后每轮再看到也不重新算', () => {
    const old = closedItem('a', { updated_at: at(T0 - 30 * DAY) })
    let h = take(undefined, snapshot([item('a')]))
    h = take(h, snapshot([], [old]), T0)
    h = take(h, snapshot([], [old]), T0 + 3 * DAY)
    expect(h.items[0]?.closed_at).toBe(at(T0))
    // 平台不再给它：没到 7 天留着，到了移除。
    expect(brief(take(h, snapshot([]), T0 + 7 * DAY - 1))).toEqual(['a:donex'])
    expect(brief(take(h, snapshot([]), T0 + 7 * DAY))).toEqual([])
    // 平台还在给，哪怕刚有人改过：仍是原来的时间，不会又当成刚关的。
    const touched = closedItem('a', { updated_at: at(T0 + 8 * DAY) })
    const later = take(
      take(h, snapshot([], [old]), T0 + 8 * DAY),
      snapshot([], [touched]),
      T0 + 9 * DAY,
    )
    expect(later.items[0]?.closed_at).toBe(at(T0))
  })

  test('第一次读就已经关了 7 天以上的不收', () => {
    const old = closedItem('a', { updated_at: at(T0 - 7 * DAY) })
    const recent = closedItem('b', { updated_at: at(T0 - 7 * DAY + 1) })
    expect(brief(take(undefined, snapshot([], [old, recent])))).toEqual(['b:donex'])
  })

  test('第一次见就已经关了的用平台上最后更新的时间，不写成刚关的；平台的钟快了不写成以后', () => {
    const h = take(
      undefined,
      snapshot(
        [],
        [
          closedItem('a', { updated_at: at(T0 - 2 * DAY) }),
          closedItem('b', { updated_at: at(T0 + DAY) }),
        ],
      ),
    )
    expect(h.items.map((i) => i.closed_at)).toEqual([at(T0 - 2 * DAY), at(T0)])
  })

  test('关了又出现在没关的里：回到没关；再关一次从那时重新算', () => {
    let h = take(undefined, snapshot([], [closedItem('a')]))
    h = take(h, snapshot([item('a', { state: 'needs_owner' })]), T0 + DAY)
    expect(brief(h)).toEqual(['a:needs_owner'])
    h = take(h, snapshot([], [closedItem('a')]), T0 + 2 * DAY)
    expect(h.items[0]?.closed_at).toBe(at(T0 + 2 * DAY))
  })

  test('平台换了：原来那个平台的事项不留', () => {
    const h = take(undefined, snapshot([item('a')], [closedItem('b')]))
    expect(brief(take(h, snapshot([item('c')], [], '另一个平台')))).toEqual(['c:doing'])
  })

  test('疑似密钥都遮住，太长的截短；编号被遮蔽后仍各是各的', () => {
    const secret = (n: number) => `${'gh'}p_${String(n).repeat(36)}`
    const s = secret(1)
    const h = take(
      undefined,
      snapshot([
        item(secret(1), {
          title: `用 ${s} 登录`,
          question: `${'字'.repeat(490)}${s}`,
          note: s,
          waiting_for: s,
          place: s,
          number: s,
          links: [`https://example.com/${s}`],
          task_ids: [s, 'task-1'],
        }),
        item(secret(2)),
      ]),
    )
    expect(JSON.stringify(h)).not.toContain(s)
    expect(JSON.stringify(h)).not.toContain(s.slice(0, 8))
    expect(h.items).toHaveLength(2)
    expect(h.items[0]?.question?.length).toBeLessThanOrEqual(500)
    expect(h.items[0]?.task_ids).toEqual(['task-1'])
  })
})

describe('没读成', () => {
  const bot = { name: '示例 bot', platform: '示例平台' }
  const timeout = { reason: 'timeout', command: 'recent' } as const

  test('保留上一份，只记原因、最后读成的时间和从何时起；原因变了起点不变；读成后清掉', () => {
    const h1 = take(undefined, snapshot([item('a')]))
    const h2 = takeProblem(h1, bot, timeout, T0 + MINUTE)
    const h3 = takeProblem(h2, bot, { reason: 'output_invalid', command: 'open' }, T0 + 2 * MINUTE)
    expect(h3).toEqual({
      ...h1,
      problem: { reason: 'output_invalid', command: 'open' },
      failing_since: at(T0 + MINUTE),
    })
    const h4 = take(h3, snapshot([item('a')]), T0 + 3 * MINUTE)
    expect([h4.problem, h4.failing_since, h4.outage]).toEqual([null, null, null])
  })

  test('从来没读成过：没有事项，也没有读成的时间', () => {
    const h = takeProblem(undefined, bot, timeout, T0)
    expect([h.last_success_at, h.failing_since, h.items]).toEqual([null, at(T0), []])
  })

  test('半小时以上的故障恢复后还记得起止；短的不记，也不盖掉上一次的', () => {
    let h = take(takeProblem(undefined, bot, timeout, T0), snapshot([]), T0 + 30 * MINUTE)
    const outage = { since: at(T0), until: at(T0 + 30 * MINUTE) }
    expect(h.outage).toEqual(outage)
    h = take(takeProblem(h, bot, timeout, T0 + DAY), snapshot([]), T0 + DAY + 29 * MINUTE)
    expect(h.outage).toEqual(outage)
  })
})
