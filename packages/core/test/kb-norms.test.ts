import { describe, expect, test } from 'bun:test'
import {
  briefNormsBytes,
  brokenNorm,
  checkNormBudget,
  checkText,
  eventNormsBytes,
  NORMS_SECTION_MAX_BYTES,
  type NormCheck,
  type NormRecord,
  type NormTaskContext,
  normApplies,
  normBudgetMessage,
  normCheck,
  normsBriefSection,
  normsSectionBytes,
  packNorms,
  reviewOverflow,
  sortNorms,
} from '../src/kb/norms.ts'
import type { NormHeader } from '../src/kb/schema.ts'
import { utf8Bytes } from '../src/kb/text.ts'

const norm = (id: string, text: string, h: Partial<NormHeader> = {}): NormRecord => ({
  id: `norms/${id}`,
  header: {
    title: id,
    summary: id,
    version: 1,
    effective_on: '2026-12-01',
    owner: 'user',
    ...h,
  } as NormHeader,
  text,
  digest: 'd'.repeat(64),
})

const ctx = (over: Partial<NormTaskContext> = {}): NormTaskContext => ({
  workspace: 'ws/demo',
  deliverable: 'dev',
  today: '2026-12-23',
  required: new Set(),
  ...over,
})

/** 不受上限约束地量：这几条全放进去时整节多大（人工核对）。 */
const fullBytes = (list: NormRecord[]) =>
  normsSectionBytes(
    sortNorms(list).map((n) => ({
      id: n.id,
      version: n.header.version,
      effective_on: n.header.effective_on,
      digest: n.digest,
      text: n.text,
      check: normCheck(n.header),
    })),
    0,
  )

/** 带转义字符和多字节字符的正文，再用 'a' 补到让整节恰好 `target` 字节。 */
function tuned(others: NormRecord[], id: string, target: number): NormRecord {
  const seed = '引号"反斜杠\\换行\n制表\t汉字😀é'.repeat(20)
  const fill = target - fullBytes([...others, norm(id, seed)])
  if (fill < 0) throw new Error('种子太长')
  return norm(id, seed + 'a'.repeat(fill))
}

describe('字节口径', () => {
  test('说明计整个 norms 字段、事件计 norms 与 norms_omitted，都含前导逗号', () => {
    expect(briefNormsBytes([], 0)).toBe(Buffer.byteLength(',"norms":{"items":[],"omitted":0}'))
    expect(eventNormsBytes([], 0)).toBe(Buffer.byteLength(',"norms":[],"norms_omitted":0'))
    expect(eventNormsBytes([], 12)).toBe(Buffer.byteLength(',"norms":[],"norms_omitted":12'))
  })
})

describe('打包进 3072 字节', () => {
  const a = norm('a', 'x'.repeat(1000))
  test('3071 放下（正文含转义与多字节字符）', () => {
    const under = tuned([a], 'b', 3071)
    const p = packNorms([a, under], [], ctx())
    expect(p.omitted).toBe(0)
    expect(normsSectionBytes(p.pins, p.omitted)).toBe(3071)
  })
  test('恰好 3072 放下、3073 不放（正文含转义与多字节字符）', () => {
    const exact = tuned([a], 'b', 3072)
    const p = packNorms([a, exact], [], ctx())
    expect(p.omitted).toBe(0)
    expect(normsSectionBytes(p.pins, p.omitted)).toBe(3072)
    const over = norm('b', `${exact.text}a`)
    const q = packNorms([a, over], [], ctx())
    expect(q.pins.map((x) => x.id)).toEqual(['norms/a'])
    expect(q.omitted).toBe(1)
    expect(normsSectionBytes(q.pins, q.omitted)).toBeLessThanOrEqual(NORMS_SECTION_MAX_BYTES)
  })
  test('两种序列化取较大者：事件更长时按事件算', () => {
    const exact = tuned([a], 'b', 3072)
    const p = packNorms([a, exact], [], ctx())
    const brief = briefNormsBytes(normsBriefSection(p).items, p.omitted)
    const event = eventNormsBytes(p.pins, p.omitted)
    expect(Math.max(brief, event)).toBe(3072)
    expect(brief).not.toBe(event)
  })
  test('手改进来的超长规范整条计入 omitted，不截短，后面的照样放', () => {
    const long = norm('b-long', 'y'.repeat(5000))
    const c = norm('c', '短')
    const p = packNorms([a, long, c], [], ctx())
    expect(p.pins.map((x) => x.id)).toEqual(['norms/a', 'norms/c'])
    expect(p.omitted).toBe(1)
    expect(p.pins.find((x) => x.id === 'norms/a')?.text).toBe(a.text)
    expect(p.pins.find((x) => x.id === 'norms/c')?.text).toBe('短')
  })
  test('排序：全局在前、项目在后，同级按标识', () => {
    const list = [
      norm('b', 'b', { workspace: 'ws/demo' }),
      norm('z', 'z'),
      norm('a', 'a', { workspace: 'ws/demo' }),
      norm('c', 'c'),
    ]
    expect(sortNorms(list).map((n) => n.id)).toEqual(['norms/c', 'norms/z', 'norms/a', 'norms/b'])
    expect(packNorms(list, [], ctx()).pins.map((n) => n.id)).toEqual([
      'norms/c',
      'norms/z',
      'norms/a',
      'norms/b',
    ])
  })
})

describe('适用与生效', () => {
  test('按交付约定与项目适用（norm-delivery 场景）', () => {
    const g = norm('g', 'g', { deliverables: ['dev'] })
    const p = norm('p', 'p', { workspace: 'ws/demo' })
    const ids = (c: NormTaskContext) => packNorms([g, p], [], c).pins.map((x) => x.id)
    expect(ids(ctx())).toEqual(['norms/g', 'norms/p'])
    expect(ids(ctx({ deliverable: 'general' }))).toEqual(['norms/p'])
    expect(ids(ctx({ workspace: 'ws/demo-other' }))).toEqual(['norms/g'])
  })
  test('明天生效的规范今天不生效，但算进预算', () => {
    const tomorrow = norm('t', 'z'.repeat(1500), { effective_on: '2026-12-24' })
    const today = norm('s', 'z'.repeat(1500))
    expect(normApplies(tomorrow, ctx())).toBe(false)
    expect(normApplies(tomorrow, ctx({ today: '2026-12-24' }))).toBe(true)
    expect(packNorms([tomorrow, today], [], ctx()).pins.map((x) => x.id)).toEqual(['norms/s'])
    const third = norm('u', 'z'.repeat(400))
    // 三条全当作同时生效：1500 + 1500 + 400 超了；去掉明天那条就不超。
    expect(checkNormBudget([tomorrow, today, third]).length).toBeGreaterThan(0)
    expect(checkNormBudget([today, third])).toEqual([])
  })
})

describe('怎么核', () => {
  const checks = (list: NormRecord[], over: Partial<NormTaskContext> = {}) =>
    normsBriefSection(packNorms(list, [], ctx(over))).items.map((i) => i.check)

  test('三种写法各有各的标注；字数不超过原来的"需要人核对"', () => {
    const list = [
      norm('a', 'a', { check: 'remind' }),
      norm('b', 'b', { check: { checker: 'required_fields', fields: ['verified_how'] } }),
      norm('c', 'c', { check: { reviewer: 'editor' } }),
    ]
    const shown = checks(list, { required: new Set(['verified_how']) })
    expect(shown).toEqual(['提醒，不拦', '由程序核', '交后复核'])
    const old = checkText({ kind: 'human' })
    expect(old).toBe('需要人核对')
    for (const text of shown) expect(utf8Bytes(text) <= utf8Bytes(old)).toBe(true)
  })

  test('旧规范没写 check，或写着 enforced_by：都是提醒', () => {
    expect(
      checks([norm('a', 'a'), norm('b', 'b', { enforced_by: { checker: 'required_fields' } })]),
    ).toEqual(['提醒，不拦', '提醒，不拦'])
  })

  test('升级前固定的标注照原样显示', () => {
    expect(checkText({ kind: 'checker', id: 'required_fields', label: '旧名字' })).toBe(
      '由程序检查：旧名字',
    )
  })
})

describe('说不清的规范', () => {
  const gaps = (
    list: NormRecord[],
    broken: Parameters<typeof packNorms>[1],
    over: Partial<NormTaskContext> = {},
  ) => packNorms(list, broken, ctx(over)).gaps

  test('要程序核的字段不是必填：不带上，写明哪几个字段；列为必填就带上', () => {
    const n = norm('a', 'a', { check: { checker: 'required_fields', fields: ['x', 'y'] } })
    const p = packNorms([n], [], ctx({ required: new Set(['x']) }))
    expect([p.pins, p.omitted, p.gaps.map((g) => g.id)]).toEqual([[], 0, ['norms/a']])
    expect(p.gaps[0]?.problem).toContain('核 y，')
    expect(gaps([n], [], { required: new Set(['x', 'y']) })).toEqual([])
  })

  test('放不下的也算；放得下的照样带', () => {
    const list = ['a', 'b', 'c'].map((id) => norm(id, 'x'.repeat(1300)))
    const p = packNorms(list, [], ctx())
    expect([p.pins.length, p.omitted, p.gaps.map((g) => g.id)]).toEqual([2, 1, ['norms/c']])
  })

  test('写坏的：别的项目、别的约定、还没生效的不算；这几项也读不出来的算', () => {
    const file = (over: Record<string, unknown>) =>
      brokenNorm('norms/x', `---\n${JSON.stringify({ check: 'nope', ...over })}\n---\n正文`, '坏了')
    const hit = (over: Record<string, unknown>) => gaps([], [file(over)]).length
    expect(hit({})).toBe(1)
    expect(hit({ workspace: 'ws/demo', deliverables: ['dev'] })).toBe(1)
    expect(hit({ workspace: 'ws/other' })).toBe(0)
    expect(hit({ deliverables: ['general'] })).toBe(0)
    expect(hit({ effective_on: '2026-12-24' })).toBe(0)
    expect(hit({ workspace: 5, deliverables: 'general', effective_on: '以后' })).toBe(1)
    expect(gaps([], [brokenNorm('norms/x', '没有头部', '坏了')])).toEqual([
      { id: 'norms/x', problem: '坏了', unplaced: true },
    ])
  })
})

describe('头部有语法错误时逐项取', () => {
  const read = (yaml: string) => brokenNorm('norms/x', `---\n${yaml}\n---\n正文`, '坏了')
  test('别处写错，读得清的项目、哪类活、日期照样算', () => {
    expect(
      read(
        'workspace: ws/other\ndeliverables: [dev]\neffective_on: 2026-12-01\ntitle: "没关上\ncheck: [',
      ),
    ).toMatchObject({
      header: { workspace: 'ws/other', deliverables: ['dev'], effective_on: '2026-12-01' },
      placed: true,
    })
    expect(read('check: [\nworkspace: ws/other').header).toEqual({ workspace: 'ws/other' })
    expect(read('check: nope')).toMatchObject({ header: {}, placed: true })
  })
  test('自己写坏、写了两次、嵌在别处、有语法错误又没见到的：看不出管哪个项目', () => {
    for (const yaml of [
      'workspace: "ws/other',
      'workspace: [ws/other',
      'workspace: ws/other\nworkspace: ws/demo',
      'meta:\n  workspace: ws/other\ncheck: [',
      'title: "没关上\nworkspace: ws/other',
      'workspace: 5',
    ])
      expect([yaml, read(yaml)]).toMatchObject([yaml, { header: {}, placed: false }])
    expect(brokenNorm('norms/x', '没有头部', '坏了').placed).toBe(false)
  })
})

describe('由角色核的最多 8 条', () => {
  const reviewed = (id: string, over: Partial<NormHeader> = {}) =>
    norm(id, id, { check: { reviewer: 'editor' }, ...over })
  const eight = Array.from({ length: 8 }, (_, i) => reviewed(`g${i}`))

  test('全局 8 条再给项目加一条：超的是那个项目；提醒的不占数', () => {
    expect(reviewOverflow(eight, 'norms/g0')).toBeNull()
    expect(reviewOverflow([...eight, norm('r', 'r')], 'norms/r')).toBeNull()
    expect(reviewOverflow([...eight, reviewed('p', { workspace: 'ws/demo' })], 'norms/p')).toEqual({
      label: 'ws/demo × 所有约定',
      count: 9,
    })
  })

  test('手改绕过写入、适用一张任务的有 9 条：排在最后的那条带不上，写明最多 8 条；提醒的不占数', () => {
    const p = packNorms([...eight, reviewed('z'), norm('zz', 'r')], [], ctx())
    expect(p.pins.map((n) => n.id)).toEqual([...eight.map((n) => n.id), 'norms/zz'])
    expect([p.omitted, p.gaps.map((g) => g.id)]).toEqual([0, ['norms/z']])
    expect(p.gaps[0]?.problem).toContain('最多 8 条')
    expect(packNorms(eight, [], ctx()).gaps).toEqual([])
  })

  test('两类活各 8 条不算超；还没生效的也占数', () => {
    const [a, b] = [['a'], ['b']].map((d) =>
      eight.map((_, i) => reviewed(`${d}${i}`, { deliverables: d })),
    ) as [NormRecord[], NormRecord[]]
    expect(reviewOverflow([...a, ...b], 'norms/a0')).toBeNull()
    const later = reviewed('z', { deliverables: ['a'], effective_on: '2027-01-01' })
    expect(reviewOverflow([...a, ...b, later], 'norms/z')).toEqual({
      label: '所有项目 × a',
      count: 9,
    })
  })
})

describe('写入时的预算', () => {
  test('全局规范超了：说明"所有项目 × 所有约定"超了多少，并指出第一条放不下的', () => {
    const list = [
      norm('a', 'x'.repeat(1400)),
      norm('b', 'x'.repeat(1300)),
      norm('c', 'x'.repeat(400)),
    ]
    const over = checkNormBudget(list)
    expect(over).toHaveLength(1)
    const [o] = over
    expect(o).toMatchObject({ workspace: null, deliverable: null, first_unfit: 'norms/c' })
    expect(o?.over).toBe((o?.bytes ?? 0) - 3072)
    expect(o && normBudgetMessage(o)).toContain('所有项目 × 所有约定')
  })
  test('新项目落在"其余项目"桶；只超项目那一格时只报那一格', () => {
    const g = norm('g', 'x'.repeat(1400))
    const d1 = norm('d1', 'x'.repeat(1000), { workspace: 'ws/demo' })
    const d2 = norm('d2', 'x'.repeat(800), { workspace: 'ws/demo' })
    const dev = norm('dev', 'x'.repeat(100), { deliverables: ['dev'] })
    const over = checkNormBudget([g, d1, d2, dev])
    expect(over.map((o) => [o.workspace, o.deliverable])).toEqual([
      ['ws/demo', 'dev'],
      ['ws/demo', null],
    ])
    expect(over[1] && normBudgetMessage(over[1])).toContain('ws/demo × 其余约定')
    // 只写全局规范时"其余项目"组合也被检查。
    const onlyGlobal = checkNormBudget([
      norm('a', 'x'.repeat(1500)),
      norm('b', 'x'.repeat(1500)),
      dev,
    ])
    expect(onlyGlobal.some((o) => o.workspace === null)).toBe(true)
  })
  test('按每条自己的核法算：预算放得下的，建任务时一定放得下', () => {
    const own = { check: { reviewer: 'editor' } } as const
    const a = norm('a', 'x'.repeat(1300), own)
    let fill = 0
    while (checkNormBudget([a, norm('b', 'y'.repeat(fill + 1), own)]).length === 0) fill++
    const exact = packNorms([a, norm('b', 'y'.repeat(fill), own)], [], ctx())
    expect([exact.omitted, normsSectionBytes(exact.pins, 0)]).toEqual([0, 3072])
    expect(packNorms([a, norm('b', 'y'.repeat(fill + 1), own)], [], ctx()).omitted).toBe(1)
  })
})

test('提醒的标记不比原来的 human 占地方：原来恰好放得下的规范，换了标记还放得下', () => {
  const pins = (check: NormCheck) =>
    [norm('a', 'x'.repeat(1300)), norm('b', 'x'.repeat(1408))].map((n) => ({
      id: n.id,
      version: 1,
      effective_on: '2026-12-01',
      digest: n.digest,
      text: n.text,
      check,
    }))
  expect(eventNormsBytes(pins({ kind: 'human' }), 0)).toBe(NORMS_SECTION_MAX_BYTES)
  expect(normsSectionBytes(pins({ kind: 'hint' }), 0)).toBeLessThanOrEqual(NORMS_SECTION_MAX_BYTES)
})
