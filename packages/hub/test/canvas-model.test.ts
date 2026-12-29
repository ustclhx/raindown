import { describe, expect, test } from 'bun:test'
import { scheduleText } from '@raindown/core'
import { graphOf, pageGives } from '../../core/test/flow-def.ts'
import { layoutFlow } from '../../ui/src/raindown/flow-layout.ts'
import { canvasOfPage, readText } from '../src/ui/canvas-model.ts'

/** 由做法页画出流程（add-playbook-flows playbook-canvas）：先后、份数、退回线、怎么开始，和排版不重叠。 */

const doc = pageGives({ plan: 'doc' })
const judge = pageGives({ verdict: ['ok', 'fix'] })
const threeSteps = {
  kind: 'demo',
  reads: ['internal/outline'],
  steps: [
    { id: 'draft', post: 'writer', do: '各写一稿', copies: 2, different_models: true, gives: doc },
    { id: 'merge', post: 'lead', do: '合成一稿', after: ['draft'], gives: doc },
    {
      ...{ id: 'review', post: 'reviewer', do: '复核', after: ['merge'], gives: judge },
      ...{ reads: ['internal/points'], not_by: ['merge'], other_model: ['merge'] },
      back: { when: { verdict: 'fix' }, max: 2 },
    },
  ],
  result: 'merge',
}
const draw = (run: unknown) =>
  canvasOfPage(graphOf(run), {
    versionOf: (id) => (id === 'internal/outline' ? '第 7 版' : '版本未知'),
    titleOf: (id) => (id === 'internal/outline' ? '方案怎么写' : null),
    normsOf: () => 2,
  })
const overlaps = (a: Box, b: Box) =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
type Box = { x: number; y: number; w: number; h: number }
/** 卡片和资料两两不重叠，都在图里面。 */
function tidy(model: ReturnType<typeof draw>, pages = true) {
  const at = layoutFlow(model, pages)
  const boxes = [...at.cards.map((c) => c.box), ...at.blocks.map((b) => b.box), at.start, at.end]
  for (const [i, a] of boxes.entries()) {
    expect(a.x >= 0 && a.y >= 0 && a.x + a.w <= at.width && a.y + a.h <= at.height).toBe(true)
    for (const b of boxes.slice(i + 1)) expect(overlaps(a, b)).toBe(false)
  }
  // 线不穿过任何一张卡：只在自己的两头挨着边。
  for (const { d } of at.lines)
    for (const s of segments(d))
      for (const box of boxes)
        if (overlaps(s, { x: box.x + 1, y: box.y + 1, w: box.w - 2, h: box.h - 2 }))
          throw new Error(`线 ${d} 穿过了 ${JSON.stringify(box)}`)
  // 每一条先后都有一条线，从那一张的右边到这一张的左边。
  const ends = at.lines.filter((l) => l.kind === 'flow').map((l) => segments(l.d))
  const joined = (a: Box, b: Box) =>
    ends.some((path) => {
      const [first, last] = [path[0], path.at(-1)]
      return (
        first?.from[0] === a.x + a.w &&
        Math.abs(first.from[1] - (a.y + a.h / 2)) < 1 &&
        last?.to[0] === b.x - 2 &&
        Math.abs(last.to[1] - (b.y + b.h / 2)) < 1
      )
    })
  const boxOf = new Map(at.cards.map((c) => [c.step.id, c.box]))
  const last = new Set(at.cards.flatMap((c) => c.step.after))
  for (const { step, box } of at.cards) {
    for (const from of step.after.length === 0 ? [at.start] : step.after.map((x) => boxOf.get(x)))
      expect([step.id, joined(from as Box, box)]).toEqual([step.id, true])
    if (!last.has(step.id)) expect(joined(box, at.end)).toBe(true)
  }
  // 各走各的竖线，看得出谁接谁。
  const lanes = ends.flatMap((path) =>
    path.filter((s) => s.from[0] === s.to[0]).map((s) => ({ ...s, path })),
  )
  for (const [i, a] of lanes.entries())
    for (const b of lanes.slice(i + 1))
      if (a.x === b.x && a.y < b.y + b.h && b.y < a.y + a.h && !sameEnd(a.path, b.path))
        throw new Error(`两条线叠在一起：${JSON.stringify([a.path, b.path])}`)
  return at
}
type Segment = Box & { from: [number, number]; to: [number, number] }
/** 一条线拆成一段一段；横竖线只有 M、H、V 三种写法。 */
function segments(d: string): Segment[] {
  const out: Segment[] = []
  let [x, y] = [0, 0]
  for (const [, op, nums] of d.matchAll(/([MHV])([-\d. ]+)/g)) {
    const [a, b] = (nums as string).trim().split(' ').map(Number) as [number, number]
    const from: [number, number] = [x, y]
    if (op === 'M') [x, y] = [a, b]
    else if (op === 'H') x = a
    else y = a
    if (op === 'M') continue
    const box = { x: Math.min(from[0], x), y: Math.min(from[1], y) }
    out.push({ ...box, w: Math.abs(x - from[0]), h: Math.abs(y - from[1]), from, to: [x, y] })
  }
  return out
}
/** 从同一张出来、或到同一张去的，共用一段是对的。 */
const sameEnd = (a: Segment[], b: Segment[]) =>
  String(a[0]?.from) === String(b[0]?.from) || String(a.at(-1)?.to) === String(b.at(-1)?.to)

const one = (id: string, after: string[], over = {}) => ({
  ...{ id, post: `p-${id}`, do: `第 ${id} 件事，把前面交的都看一遍再写`, gives: doc },
  ...(after.length === 0 ? {} : { after }),
  ...over,
})

describe('由做法页画出流程', () => {
  test('先后、份数、岗位、退回的线、要读的几页都写着', () => {
    const { steps, pages, start } = draw(threeSteps)
    expect(steps.map((c) => c.map((s) => s.id))).toEqual([['draft'], ['merge'], ['review']])
    const [draft, , review] = steps.flat()
    expect(draft?.seats.map((s) => s.who)).toEqual([
      'writer 岗位 · 第 1 份',
      'writer 岗位 · 第 2 份',
    ])
    expect(draft?.lines).toEqual(['模型各不相同'])
    expect(review?.back).toEqual({ to: 'merge', text: '没过退回，最多 2 次' })
    expect(review?.lines).toEqual(['和第 2 步不是同一个 bot', '和第 2 步不是同一个模型'])
    expect(review?.reads.map((r) => r.page)).toEqual([
      'skills/demo-flow',
      'internal/outline',
      'internal/points',
    ])
    expect(pages.find((p) => p.id === 'internal/outline')).toMatchObject({
      title: '方案怎么写',
      version: '第 7 版',
    })
    // 读不到的那一页照样画，写版本未知。
    expect(pages.find((p) => p.id === 'internal/points')?.version).toBe('版本未知')
    expect(start.note).toBe('你或总入口')
  })

  test('在复核后面加一步译稿，图上就多一个', () => {
    const translate = { id: 'translate', post: 'lead', do: '译稿', after: ['review'], gives: doc }
    const more = draw({ ...threeSteps, steps: [...threeSteps.steps, translate] })
    expect(more.steps.at(-1)?.map((s) => [s.title, s.after])).toEqual([['译稿', ['review']]])
  })

  test('最后要给你看的，多一步“你来看”', () => {
    const last = draw({ ...threeSteps, checks: ['human_confirm'] }).steps.at(-1)
    expect(last?.map((s) => [s.title, s.after, s.reads])).toEqual([['你来看', ['review'], []]])
  })

  test.each([
    [{ every_minutes: 30 }, '每 30 分钟'],
    [{ every_minutes: 180 }, '每 3 小时'],
    [{ daily_at: '09:00' }, '每天 09:00'],
    [{ weekly: { day: 'mon', at: '08:30' } }, '每周一 08:30'],
  ] as const)('怎么开始：%j', (every, text) => {
    expect(scheduleText(every as Parameters<typeof scheduleText>[0])).toBe(text)
  })
})

describe('排版', () => {
  test('几步的做法：资料显示和收起都不重叠', () => {
    const model = draw(threeSteps)
    const [full, bare] = [tidy(model), tidy(model, false)]
    expect(full.blocks.map((b) => b.pages.length)).toEqual([2, 1])
    expect(bare.blocks).toEqual([])
    expect(bare.lines.every((l) => l.kind === 'flow')).toBe(true)
  })

  test('八步同时做再合成一稿', () => {
    const ids = [...'abcdefgh']
    tidy(draw({ kind: 'demo', steps: [...ids.map((id) => one(id, [])), one('z', ids)] }))
  })

  test('几支交叉着接、跨着接', () => {
    const steps = [
      ...['a', 'b', 'c'].map((id) => one(id, [])),
      ...[one('d', ['c']), one('e', ['a']), one('f', ['b'])],
      ...[one('g', ['e', 'a']), one('h', ['d', 'b']), one('i', ['f', 'c'])],
      one('z', ['g', 'h', 'i', 'a']),
    ]
    tidy(draw({ kind: 'demo', steps }))
    tidy(draw({ kind: 'demo', steps }), false)
  })

  test('十二步、二十份，几步同时做、跨着接：节点不重叠', () => {
    const steps = [
      one('a', [], { copies: 5 }),
      one('b', ['a']),
      one('c', ['b'], { copies: 4, reads: ['internal/points'] }),
      one('d', ['b'], { reads: ['internal/points'] }),
      one('e', ['b']),
      one('f', ['c']),
      one('g', ['d', 'e']),
      one('h', ['b', 'g']),
      one('i', ['f', 'h']),
      one('j', ['i'], { copies: 2 }),
      one('k', ['j']),
      one('l', ['k', 'b']),
    ]
    const at = tidy(draw({ kind: 'demo', steps }))
    expect(at.cards).toHaveLength(12)
    expect(at.cards.reduce((n, c) => n + c.step.seats.length, 0)).toBe(20)
    // 每一条先后都画了：起点一条、终点一条，其余每个 after 一条。
    const links = steps.reduce((n, s) => n + (('after' in s && s.after?.length) || 0), 0)
    expect(at.lines.filter((l) => l.kind === 'flow')).toHaveLength(links + 2)
  })
})

test('读过没有：没领、没读、读了几份、都读了', () => {
  const seat = (read: string[] | null, state = 'working') => ({ read, state }) as never
  expect(readText([seat(null), seat(null)], 'p')).toBe('还没开始')
  expect(readText([seat([]), seat(null)], 'p')).toBe('还没读')
  expect(readText([seat(['p']), seat(null)], 'p')).toBe('2 份里 1 份读过')
  expect(readText([seat(['p']), seat(['p', 'q'])], 'p')).toBe('读过')
  // 不做了的那一份不算。
  expect(readText([seat(['p']), seat(null, 'absent')], 'p')).toBe('读过')
})
