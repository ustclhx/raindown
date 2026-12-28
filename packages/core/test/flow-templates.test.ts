import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import {
  checkFlow,
  type FlowDefinition,
  flowTemplates,
  giveName,
  isOwnerStep,
  parseFlow,
} from '../src/index.ts'
import { finishTogether, role, World, WS } from './flow-sim.ts'

/** 随代码带的两个模板（add-flows D13，任务 2.5）：填好人就能过核对，也走得完。 */

const PEOPLE: Record<string, Record<string, string[]>> = {
  'three-drafts': { writer: ['aa', 'bb', 'cc'], lead: ['dd'], reviewer: ['bb'] },
  'make-and-check': { maker: ['aa'], checker: ['bb'] },
}
const roles = ['aa', 'bb', 'cc', 'dd'].map((id) => role(id))

test('正好这两个，标识不重复', () => {
  expect(flowTemplates().map((t) => t.id)).toEqual(Object.keys(PEOPLE))
})

describe('每个模板', () => {
  for (const { id } of flowTemplates()) {
    const get = () =>
      flowTemplates().find((t) => t.id === id) as ReturnType<typeof flowTemplates>[0]
    const filled = (): FlowDefinition => {
      const t = get()
      for (const [key, who] of Object.entries(PEOPLE[id] ?? {}))
        (t.definition.places[key] as { who: string[] }).who = who
      return t.definition
    }

    test(`${id}：填好人能存，都配合就走得完`, () => {
      const parsed = parseFlow(filled())
      if (!parsed.ok) throw new Error(JSON.stringify(parsed.problems))
      expect(parsed.definition).toEqual(filled())
      expect(checkFlow(parsed.definition, { workspace: WS, roles })).toEqual([])
      for (const n of [0, 1]) finishTogether(World.start(parsed.definition, roles), n)
    })

    test(`${id}：没填人的存不了，每个位置都写明要几个人`, () => {
      const { definition, places } = get()
      const parsed = parseFlow(definition)
      expect(parsed.ok).toBe(false)
      const at = parsed.ok ? [] : parsed.problems.map((p) => p.at)
      expect(at.sort()).toEqual(
        Object.keys(places)
          .map((k) => `places.${k}.who`)
          .sort(),
      )
      expect(Object.keys(places)).toEqual(Object.keys(definition.places))
      for (const [key, { label, need }] of Object.entries(places)) {
        expect(label).toMatch(/[一-鿿]/)
        expect(PEOPLE[id]?.[key]).toHaveLength(need)
      }
    })

    test(`${id}：给人看的字里没有字段名、可选值、步骤和位置的标识`, () => {
      const { name, use_when, note, places, definition } = get()
      const work = definition.steps.flatMap((s) => (isOwnerStep(s) ? [] : [s]))
      const inner = new Set([
        ...Object.keys(definition.places),
        ...definition.steps.map((s) => s.id),
        ...work.flatMap((s) => Object.keys(s.gives).map(giveName)),
        ...work.flatMap((s) => Object.values(s.gives).flat()),
      ])
      const leaked = (text: string) =>
        (text.match(/[a-z][a-z0-9_-]*/gi) ?? []).filter((w) => inner.has(w.toLowerCase()))
      expect(leaked('有必须改的选 fix 并逐条写进must')).toEqual(['fix', 'must'])
      const shown = [name, use_when, note, ...Object.values(places).map((p) => p.label)]
      // 写成使用者看得懂的话。怎么填、怎么选由约定自动写给 bot（`stepDeliverable`），这里不用写。
      for (const text of [...shown, ...work.map((s) => s.goal)])
        expect([text, leaked(text)]).toEqual([text, []])
    })

    test(`${id}：说明写清 Raindown 拦不住什么`, () => {
      const { note } = get()
      for (const need of ['同一台电脑', '共享记忆', '同一个会话', '新会话', 'Raindown 核实不了'])
        expect(note).toContain(need)
      expect(note).not.toContain('\n')
    })
  }
})

/** `docs/flows.md` 写着各要几个 bot，数字从核对的规则来（add-flows 6.1）。 */
test('最少几个 bot：和使用说明写的一样，再少一个就存不了', () => {
  const LEAST = {
    'three-drafts': [
      { writer: ['aa', 'bb', 'cc'], lead: ['aa'], reviewer: ['bb'] },
      { writer: ['aa', 'bb', 'aa'], lead: ['aa'], reviewer: ['bb'] },
    ],
    'make-and-check': [
      { maker: ['aa'], checker: ['bb'] },
      { maker: ['aa'], checker: ['aa'] },
    ],
  }
  const counts = Object.entries(LEAST).map(([id, [enough, fewer]]) => {
    const passes = (who: Record<string, string[]> | undefined) => {
      const def = flowTemplates().find((t) => t.id === id)?.definition as FlowDefinition
      for (const [key, ids] of Object.entries(who ?? {}))
        (def.places[key] as { who: string[] }).who = ids
      const parsed = parseFlow(def)
      return parsed.ok && checkFlow(parsed.definition, { workspace: WS, roles }).length === 0
    }
    expect([id, passes(enough), passes(fewer)]).toEqual([id, true, false])
    return `${new Set(Object.values(enough ?? {}).flat()).size} 个`
  })
  const guide = readFileSync(new URL('../../../docs/flows.md', import.meta.url), 'utf8')
  expect(guide).toContain(`| 最少几个 bot | ${counts.join(' | ')} |`)
})

test('改返回的那一份，不影响下一次给的', () => {
  const [first] = flowTemplates()
  if (first) first.definition.name = '改掉'
  expect(flowTemplates()[0]?.definition.name).not.toBe('改掉')
})
