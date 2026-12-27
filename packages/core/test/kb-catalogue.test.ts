import { describe, expect, test } from 'bun:test'
import { stringify } from 'yaml'
import { type TrustedEntry, trustedEntryOf } from '../src/entries.ts'
import {
  buildCatalogue,
  type CatalogueEntry,
  catalogueEntryOf,
  rankFieldsOf,
} from '../src/kb/catalogue.ts'
import { utf8Bytes } from '../src/kb/text.ts'
import { internalHeaderOf, normHeaderOf, skillHeaderOf } from './helpers.ts'

/** 知识目录（add-knowledge-finding D4）。 */

const entry = (path: string, header: Record<string, unknown>, body = '正文\n'): TrustedEntry => {
  const r = trustedEntryOf(path, new TextEncoder().encode(`---\n${stringify(header)}---\n${body}`))
  if (!r.ok) throw new Error(JSON.stringify(r.issues))
  return r.entry
}
const cat = (path: string, header: Record<string, unknown>) => catalogueEntryOf(entry(path, header))
const note = (over: Record<string, unknown> = {}) => internalHeaderOf('note', over)
const plain = (n: number, workspace = 'ws/demo'): CatalogueEntry[] =>
  Array.from({ length: n }, (_, i) => {
    const id = `internal/n${String(i).padStart(3, '0')}`
    return {
      id,
      title: `第 ${i} 条`,
      tier: 'internal',
      type: 'note',
      workspace,
      current: true,
      text: [{ text: i % 50 === 7 ? '续费域名' : '别的事', weight: 1 }],
    }
  })

describe('列什么、怎么排', () => {
  test('全局在前，其余按项目；组内按级、种类、标识', () => {
    const ws = 'ws/demo'
    const entries = [
      cat('skills/deploy/SKILL.md', skillHeaderOf('deploy', { metadata: { workspace: ws } })),
      cat('internal/b-note.md', note({ title: 'B', workspace: ws })),
      cat('internal/a-note.md', note({ title: 'A', workspace: ws })),
      cat('internal/z-plan.md', internalHeaderOf('plan', { title: '计划', workspace: ws })),
      cat('norms/n.md', normHeaderOf({ title: '规范', workspace: ws })),
      cat('internal/g.md', note({ title: '全局的' })),
      cat('internal/early.md', note({ title: '早', workspace: 'ws/a' })),
    ]
    expect(buildCatalogue(entries, { maxBytes: 8192 })).toEqual({
      omitted: 0,
      text: [
        'ws/global',
        'internal/g 全局的',
        'ws/a',
        'internal/early 早',
        'ws/demo',
        'norms/n 规范',
        'internal/z-plan 计划',
        'internal/a-note A',
        'internal/b-note B',
        'skills/deploy deploy 技能：什么时候用',
      ].join('\n'),
    })
  })

  test('被取代的、驳回的决策不列，也不算进省略数', () => {
    const decision = (status: string) => internalHeaderOf('decision', { title: status, status })
    const entries = [
      cat('internal/old.md', note({ superseded_by: 'internal/new' })),
      cat('internal/new.md', note({ title: '新的' })),
      cat('internal/d1.md', decision('superseded')),
      cat('internal/d2.md', decision('rejected')),
      cat('internal/d3.md', decision('proposed')),
    ]
    expect(buildCatalogue(entries, { maxBytes: 8192 }).text).toBe(
      'ws/global\ninternal/new 新的\nws/xuanxue-saas\ninternal/d3 proposed',
    )
    expect(buildCatalogue(entries, { maxBytes: 0 })).toEqual({ text: '', omitted: 2 })
  })

  test('标题里的换行和控制字符换成空格；60 字原样，61 字截短', () => {
    const line = (title: string) =>
      buildCatalogue([cat('internal/a.md', note({ title }))], { maxBytes: 8192 }).text.split('\n')
    expect(line('一\n二\u0007三\u2028四')).toEqual(['ws/global', 'internal/a 一 二 三 四'])
    expect(line('字'.repeat(60))[1]).toBe(`internal/a ${'字'.repeat(60)}`)
    expect(line('字'.repeat(61))[1]).toBe(`internal/a ${'字'.repeat(59)}…`)
  })
})

test('技能写描述：换行换成空格，60 字原样，61 字截短', () => {
  const line = (description: string) => {
    const e = cat('skills/deploy/SKILL.md', skillHeaderOf('deploy', { description }))
    return buildCatalogue([e], { maxBytes: 8192 }).text.split('\n').slice(1)
  }
  expect(line('发布前检查\n再上线')).toEqual(['skills/deploy 发布前检查 再上线'])
  expect(line('字'.repeat(60))).toEqual([`skills/deploy ${'字'.repeat(60)}`])
  expect(line('字'.repeat(61))).toEqual([`skills/deploy ${'字'.repeat(59)}…`])
})

describe('放不下时', () => {
  test('500 条：不超过上限、没有半行、省略数对得上；多一行就超', () => {
    const entries = plain(500)
    const full = buildCatalogue(entries, { maxBytes: 1_000_000 }).text.split('\n')
    const { text, omitted } = buildCatalogue(entries, { maxBytes: 8192 })
    const lines = text.split('\n')
    expect(utf8Bytes(text)).toBeLessThanOrEqual(8192)
    expect(lines).toEqual(full.slice(0, lines.length))
    expect(omitted).toBe(500 - (lines.length - 1))
    expect(utf8Bytes(full.slice(0, lines.length + 1).join('\n'))).toBeGreaterThan(8192)
  })

  test('组名算进上限；没放进条目的组不写组名；一行都放不下时是空的', () => {
    const entries = [...plain(1, 'ws/a'), ...plain(1, 'ws/b')]
    const one = 'ws/a\ninternal/n000 第 0 条'
    const size = utf8Bytes(one)
    expect(buildCatalogue(entries, { maxBytes: size })).toEqual({ text: one, omitted: 1 })
    expect(buildCatalogue(entries, { maxBytes: size + 6 })).toEqual({ text: one, omitted: 1 })
    expect(buildCatalogue(entries, { maxBytes: size - 1 })).toEqual({ text: '', omitted: 2 })
    expect(buildCatalogue([], { maxBytes: 0 })).toEqual({ text: '', omitted: 0 })
  })

  test('按 measure 算：任务说明按最终编码量', () => {
    const measure = (text: string) => utf8Bytes(JSON.stringify({ text }))
    const { text, omitted } = buildCatalogue(plain(200), { maxBytes: 1536, measure })
    expect(measure(text)).toBeLessThanOrEqual(1536)
    expect(omitted).toBeGreaterThan(0)
  })

  test('给了任务目标：200 条里讲续费域名的 4 条都在，仍按目录顺序排；放得下时不看目标', () => {
    const entries = plain(200)
    const wanted = ['internal/n007', 'internal/n057', 'internal/n107', 'internal/n157']
    const { text } = buildCatalogue(entries, { maxBytes: 200, relevantTo: '续费域名' })
    const listed = text
      .split('\n')
      .slice(1)
      .map((l) => l.split(' ')[0] as string)
    expect(wanted.every((id) => listed.includes(id))).toBe(true)
    expect(listed).toEqual([...listed].sort())
    expect(listed.length).toBeGreaterThan(4)
    const all = { maxBytes: 100_000 }
    expect(buildCatalogue(entries, { ...all, relevantTo: '续费域名' })).toEqual(
      buildCatalogue(entries, all),
    )
  })
})

describe('参与排序的各部分', () => {
  const words = (e: TrustedEntry) => rankFieldsOf(e).map((f) => [f.weight, f.text])

  test('技能的 name、description、常见问法各只算一次', () => {
    const e = entry(
      'skills/deploy/SKILL.md',
      skillHeaderOf('deploy', { metadata: { aliases: '上线 发布', owner: 'ops' }, license: 'MIT' }),
      '步骤',
    )
    expect(words(e)).toEqual([
      [3, 'deploy'],
      [3, '上线\n发布'],
      [2, 'deploy 技能：什么时候用'],
      [1, '步骤'],
      [1, 'MIT\nops'],
    ])
  })

  test('内部知识：常见问法不在其余字段里重复；外部调研的出处、取代目标都不算', () => {
    const e = entry(
      'internal/a.md',
      internalHeaderOf('resource', {
        aliases: ['主站', 'home'],
        metadata: { registrar: '甲注册商' },
        superseded_by: 'internal/hidden',
        sources: ['用户确认（2026-12-01）', 'research/demo/r-0123456789ab'],
      }),
    )
    const [, aliases, , , rest] = words(e)
    expect(aliases).toEqual([3, '主站\nhome'])
    const text = String(rest?.[1])
    expect(['domain', '用户确认', '甲注册商'].every((w) => text.includes(w))).toBe(true)
    expect(['主站', 'hidden', 'research/'].some((w) => text.includes(w))).toBe(false)
  })
})
