import { describe, expect, test } from 'bun:test'
import {
  briefNormsBytes,
  checkNormBudget,
  eventNormsBytes,
  NORMS_SECTION_MAX_BYTES,
  type NormCheck,
  type NormLabels,
  type NormRecord,
  type NormTaskContext,
  normApplies,
  normBriefItem,
  normBudgetMessage,
  normCheck,
  normsBriefSection,
  normsSectionBytes,
  packNorms,
  sortNorms,
} from '../src/kb/norms.ts'
import type { NormHeader } from '../src/kb/schema.ts'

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
  checkersInUse: new Set(),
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
      check: { kind: 'human' as const },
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
    const p = packNorms([a, under], ctx())
    expect(p.omitted).toBe(0)
    expect(normsSectionBytes(p.pins, p.omitted)).toBe(3071)
  })
  test('恰好 3072 放下、3073 不放（正文含转义与多字节字符）', () => {
    const exact = tuned([a], 'b', 3072)
    const p = packNorms([a, exact], ctx())
    expect(p.omitted).toBe(0)
    expect(normsSectionBytes(p.pins, p.omitted)).toBe(3072)
    const over = norm('b', `${exact.text}a`)
    const q = packNorms([a, over], ctx())
    expect(q.pins.map((x) => x.id)).toEqual(['norms/a'])
    expect(q.omitted).toBe(1)
    expect(normsSectionBytes(q.pins, q.omitted)).toBeLessThanOrEqual(NORMS_SECTION_MAX_BYTES)
  })
  test('两种序列化取较大者：事件更长时按事件算', () => {
    const exact = tuned([a], 'b', 3072)
    const p = packNorms([a, exact], ctx())
    const brief = briefNormsBytes(normsBriefSection(p).items, p.omitted)
    const event = eventNormsBytes(p.pins, p.omitted)
    expect(Math.max(brief, event)).toBe(3072)
    expect(brief).not.toBe(event)
  })
  test('手改进来的超长规范整条计入 omitted，不截短，后面的照样放', () => {
    const long = norm('b-long', 'y'.repeat(5000))
    const c = norm('c', '短')
    const p = packNorms([a, long, c], ctx())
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
    expect(packNorms(list, ctx()).pins.map((n) => n.id)).toEqual([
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
    const ids = (c: NormTaskContext) => packNorms([g, p], c).pins.map((x) => x.id)
    expect(ids(ctx())).toEqual(['norms/g', 'norms/p'])
    expect(ids(ctx({ deliverable: 'general' }))).toEqual(['norms/p'])
    expect(ids(ctx({ workspace: 'ws/demo-other' }))).toEqual(['norms/g'])
  })
  test('明天生效的规范今天不生效，但算进预算', () => {
    const tomorrow = norm('t', 'z'.repeat(1500), { effective_on: '2026-12-24' })
    const today = norm('s', 'z'.repeat(1500))
    expect(normApplies(tomorrow, ctx())).toBe(false)
    expect(normApplies(tomorrow, ctx({ today: '2026-12-24' }))).toBe(true)
    expect(packNorms([tomorrow, today], ctx()).pins.map((x) => x.id)).toEqual(['norms/s'])
    const third = norm('u', 'z'.repeat(400))
    // 三条全当作同时生效：1500 + 1500 + 400 超了；去掉明天那条就不超。
    expect(checkNormBudget([tomorrow, today, third]).length).toBeGreaterThan(0)
    expect(checkNormBudget([today, third])).toEqual([])
  })
})

describe('检查方式', () => {
  test('登记了检查器但约定没用它时是"需要人核对"；用了才是程序检查', () => {
    const n = norm('a', 'a', { enforced_by: { checker: 'required_fields' } })
    expect(normCheck(n.header, ctx())).toEqual({ kind: 'human' })
    expect(normCheck(n.header, ctx({ checkersInUse: new Set(['required_fields']) }))).toEqual({
      kind: 'checker',
      id: 'required_fields',
      label: '必填项',
    })
    const hc = norm('b', 'b', { enforced_by: { checker: 'human_confirm' } })
    expect(normCheck(hc.header, ctx({ checkersInUse: new Set(['required_fields']) }))).toEqual({
      kind: 'human',
    })
  })
  test('签收区场景：三条规范的检查文字', () => {
    const list = [
      norm('a', 'a', { enforced_by: { checker: 'required_fields' } }),
      norm('b', 'b', { enforced_by: { checker: 'human_confirm' } }),
      norm('c', 'c'),
    ]
    const section = normsBriefSection(
      packNorms(list, ctx({ checkersInUse: new Set(['required_fields']) })),
    )
    expect(section.items.map((i) => i.check)).toEqual([
      '由程序检查：必填项',
      '需要人核对',
      '需要人核对',
    ])
  })
  test('固定的显示文字不按后来的登记表重算', () => {
    const labels: NormLabels = { checker: () => '旧名字' }
    const n = norm('a', 'a', { enforced_by: { checker: 'required_fields' } })
    const [pin] = packNorms([n], ctx({ checkersInUse: new Set(['required_fields']), labels })).pins
    expect(pin && normBriefItem(pin).check).toBe('由程序检查：旧名字')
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
  test('按人工核对与已声明程序检查中较长的预留：约定后加检查器、改显示名，已批组合不溢出', () => {
    const labels: NormLabels = {
      checker: () => '一个很长很长很长很长的检查器显示名',
    }
    const decl = { enforced_by: { checker: 'required_fields' } }
    const a = norm('a', 'x'.repeat(1300), decl)
    // 调到预留口径下恰好不超。
    let fill = 0
    while (checkNormBudget([a, norm('b', 'y'.repeat(fill + 1), decl)], labels).length === 0) fill++
    const b = norm('b', 'y'.repeat(fill), decl)
    expect(checkNormBudget([a, b], labels)).toEqual([])
    // 今天约定没用这个检查器：放得下；以后约定用上了：仍放得下，不挤掉已批准的规范。
    const now = packNorms([a, b], ctx({ labels }))
    const later = packNorms([a, b], ctx({ labels, checkersInUse: new Set(['required_fields']) }))
    expect(now.omitted).toBe(0)
    expect(later.omitted).toBe(0)
    expect(normsSectionBytes(later.pins, 0)).toBeLessThanOrEqual(3072)
    expect(later.pins.map((p) => p.check.kind)).toEqual(['checker', 'checker'])
    // 只按人工核对算会少算：同样的两条换成更长的正文，人工口径放得下而预留口径超了。
    const b2 = norm('b', 'y'.repeat(fill + 10), decl)
    expect(checkNormBudget([a, b2], labels).length).toBeGreaterThan(0)
    expect(packNorms([a, b2], ctx({ labels })).omitted).toBe(0)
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
