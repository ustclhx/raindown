import { describe, expect, test } from 'bun:test'
import { type DailyReport, PATROL_KINDS, type PatrolKind } from '@raindown/core'
import type { ReactNode } from 'react'
import {
  KB_REVIEW_READY_INTERNAL,
  KB_REVIEW_TEXT,
  type KbReviewModel,
  KbReviewPage,
  visibleControls,
} from '../src/ui/kb-review-views.tsx'
import { fragment } from '../src/ui/render.ts'
import { KnowledgeLine } from '../src/ui/report-views.tsx'
import { TaskKnowledge, type TaskKnowledgeView } from '../src/ui/task-views.tsx'
import { inShell } from './bare-page.ts'
import { unescapeHtml } from './ui-fixtures.ts'
import { visibleText, webWordingProblems } from './web-wording.ts'

/**
 * 知识页的几处固定说法（add-reviewed-knowledge 8B）：审知识修改的五种状态各一句话、各配能点的东西；
 * 任务页"规范与技能"三种来路的说法不同；日报"知识"一行在没有统计时写"不知道"，不写成没有问题。
 * 真实环境走不到或要停机才能造出的状态（补记批准、历史对不上）在这里按模板逐一核对，其余状态的真实走法在 ui-knowledge.test.ts。
 */

const html = (node: ReactNode) => fragment(inShell(node))
const text = (h: string) => visibleText(unescapeHtml(h))

const model = (state: KbReviewModel['review'] extends infer R ? R : never): KbReviewModel => ({
  id: 'sg-1',
  state: 'pending',
  project: '演示项目',
  by: '整理员（curator）',
  by_in_scope: true,
  measure: null,
  created_at: '2026-12-01T00:00:00.000Z',
  external: false,
  tier: '规范',
  tier_kind: 'norm',
  path: 'norms/report-how-verified',
  title: '报告怎么核实',
  exists: true,
  why: '把核实方式写清楚',
  from_task: null,
  replaces: null,
  superseded_by: null,
  research: [],
  review: state,
  after: '',
  notice: null,
  error: null,
  now: Date.parse('2026-12-02T00:00:00.000Z'),
})

const rows = [
  { op: 'del' as const, text: '旧的', noEol: false },
  { op: 'add' as const, text: '新的', noEol: true },
]

describe('审知识修改的五种状态', () => {
  const cases = [
    ['ready', 'fp', ['kb-approve', 'suggestion-reject'], '批准'],
    ['base_changed', null, ['suggestion-reject'], null],
    ['approval_pending', 'fp', ['kb-record'], '补记批准'],
    ['history_mismatch', null, [], null],
    ['unavailable', null, [], null],
  ] as const
  for (const [state, fp, forms, button] of cases) {
    test(`${state}：一句话与对应的按钮`, () => {
      const h = html(
        <KbReviewPage model={model({ state, rows, fingerprint: fp, created: false })} />,
      )
      const found = [...h.matchAll(/data-form="([^"]+)"/g)].map((m) => m[1])
      expect(found).toEqual([...forms])
      expect(text(h).includes(KB_REVIEW_TEXT[state])).toBe(true)
      if (button) expect(new RegExp(`<button[^>]*>${button}</button>`).test(h)).toBe(true)
      expect(webWordingProblems(h)).toEqual([])
    })
  }

  test('补记批准写明不会再次改文件；五句话互不相同', () => {
    expect(KB_REVIEW_TEXT.approval_pending.includes('只会补上记录，不会再改知识内容')).toBe(true)
    expect(new Set(Object.values(KB_REVIEW_TEXT)).size).toBe(5)
    // 读不到时给刷新；历史对不上写明请人核对。
    const unavailable = html(
      <KbReviewPage
        model={model({ state: 'unavailable', rows: [], fingerprint: null, created: false })}
      />,
    )
    expect(unavailable.includes('>刷新</a>')).toBe(true)
    expect(KB_REVIEW_TEXT.history_mismatch.includes('请找懂的人')).toBe(true)
  })
})

describe('任务页"规范与技能"的三种来路', () => {
  const view = (k: TaskKnowledgeView) => text(html(<TaskKnowledge k={k} />))
  test('旧任务、读不到知识库、有规范没放进来：说法各不相同，都不写成"没有规范"', () => {
    const missing = view({ state: 'missing' })
    const unavailable = view({ state: 'unavailable' })
    const omitted = view({ state: 'ok', norms: [], omitted: 2, skills: [] })
    const none = view({ state: 'ok', norms: [], omitted: 0, skills: [] })
    expect([
      missing.includes('知识库启用之前'),
      unavailable.includes('建任务时读不到知识库，这张任务没带规范'),
      omitted.includes('还有 2 条适用的规范因字数超限没带进这张任务'),
      none.includes('建任务时没有适用于它的规范'),
    ]).toEqual([true, true, true, true])
    for (const t of [missing, unavailable, omitted])
      expect(t.includes('建任务时没有适用于它的规范')).toBe(false)
  })

  test('技能已不在：列着但不链到当前版', () => {
    const h = html(
      <TaskKnowledge
        k={{
          state: 'ok',
          norms: [],
          omitted: 0,
          skills: [{ id: 'skills/weekly', version: '3', description: '', now: 'gone' }],
        }}
      />,
    )
    expect([
      h.includes('data-skill="skills/weekly"'),
      h.includes('href="/ui/knowledge/entry/skills/weekly"'),
    ]).toEqual([true, false])
  })
})

describe('日报页的"知识"一行', () => {
  const counts = (over: Partial<Record<PatrolKind, number>> = {}) =>
    Object.fromEntries(PATROL_KINDS.map((k) => [k, over[k] ?? 0])) as Record<PatrolKind, number>
  const report = (knowledge: DailyReport['knowledge']) => ({ knowledge }) as unknown as DailyReport
  test('没有知识统计写"不知道"，不写成没有问题；有问题链到"需要整理"；没列全写明', () => {
    const unknown = html(<KnowledgeLine report={report(undefined)} />)
    const listed = html(
      <KnowledgeLine
        report={report({ counts: counts({ stale: 2 }), keys: [], truncated: false, new: [] })}
      />,
    )
    const truncated = html(
      <KnowledgeLine
        report={report({ counts: counts({ stale: 600 }), keys: [], truncated: true, new: [] })}
      />,
    )
    const clear = html(
      <KnowledgeLine report={report({ counts: counts(), keys: [], truncated: false, new: [] })} />,
    )
    expect([
      text(unknown).includes('不知道当时有没有问题'),
      text(unknown).includes('没有发现要整理的地方'),
      listed.includes('href="/ui/knowledge/patrol"') && text(listed).includes('2 处'),
      text(truncated).includes('没列全') && truncated.includes('href="/ui/knowledge/patrol"'),
      text(clear).includes('没有发现要整理的地方'),
    ]).toEqual([true, false, true, true, true])
    for (const h of [unknown, listed, truncated, clear]) expect(webWordingProblems(h)).toEqual([])
  })
})

test('差异被遮住时不提供批准入口，仍能驳回', () => {
  const h = html(
    <KbReviewPage
      model={model({ state: 'ready', masked: true, rows, created: false, fingerprint: 'fp' })}
    />,
  )
  expect(h.includes('name="fingerprint"')).toBe(false)
  expect(h.includes('data-form="suggestion-reject"')).toBe(true)
})

test('任务里叫 edit 的规范、技能链接到内容页', () => {
  const h = html(
    <TaskKnowledge
      k={{
        state: 'ok',
        omitted: 0,
        norms: [
          {
            id: 'norms/edit',
            title: null,
            text: '说明',
            version: 1,
            effective_on: '2026-01-01',
            checked_by: null,
            now: 'same',
          },
        ],
        skills: [{ id: 'skills/edit', version: '1', description: '', now: 'same' }],
      }}
    />,
  )
  for (const tier of ['norms', 'skills'])
    expect(h.includes(`href="/ui/knowledge/entry/${tier}%2Fedit"`)).toBe(true)
})

describe('审知识修改：第二步改的说法与交互', () => {
  test('可以批准时驳回折起来，只能驳回时直接摆出驳回按钮', () => {
    const ready = html(
      <KbReviewPage model={model({ state: 'ready', rows, fingerprint: 'fp', created: false })} />,
    )
    const changed = html(
      <KbReviewPage
        model={model({ state: 'base_changed', rows, fingerprint: null, created: false })}
      />,
    )
    expect([
      /<details[^>]*data-section="reject"/.test(ready),
      text(ready).includes('不批准，驳回这份修改'),
      /<details[^>]*data-section="reject"/.test(changed),
      /<button[^>]*>驳回<\/button>/.test(changed),
    ]).toEqual([true, true, false, true])
  })

  test('内部知识可以批准时说角色查到的就是这份；规范与技能说已建任务不变', () => {
    const internal = html(
      <KbReviewPage
        model={{
          ...model({ state: 'ready', rows, fingerprint: 'fp', created: false }),
          tier: '内部知识',
          tier_kind: 'internal',
        }}
      />,
    )
    const norm = html(
      <KbReviewPage model={model({ state: 'ready', rows, fingerprint: 'fp', created: false })} />,
    )
    expect([
      text(internal).includes(KB_REVIEW_READY_INTERNAL),
      text(norm).includes('已经建好的任务仍按原来的版本'),
    ]).toEqual([true, true])
  })

  test('标题用知识库里现在的标题；新建的写路径、不链到还不存在的条目页', () => {
    const existing = html(
      <KbReviewPage model={model({ state: 'ready', rows, fingerprint: 'fp', created: false })} />,
    )
    const created = html(
      <KbReviewPage
        model={{
          ...model({ state: 'ready', rows, fingerprint: 'fp', created: true }),
          title: null,
          exists: false,
          path: 'internal/new-plan',
        }}
      />,
    )
    expect([
      existing.includes('<title>知识修改：报告怎么核实 · Raindown</title>'),
      existing.includes('href="/ui/knowledge/entry/norms/report-how-verified"'),
      created.includes('<title>知识修改：internal/new-plan · Raindown</title>'),
      created.includes('href="/ui/knowledge/entry/internal/new-plan"'),
      text(created).includes('新建哪一条'),
      text(created).includes('批准后才会创建'),
    ]).toEqual([true, true, true, false, true, true])
  })

  test('已处理的修改按原文列出角色当时提交的全文，不当成新建', () => {
    const h = html(
      <KbReviewPage
        model={{ ...model(null), state: 'approved', after: '---\ntitle: 新\n---\n正文' }}
      />,
    )
    expect([
      text(h).includes('下面是角色当时提交的完整内容'),
      text(h).includes('这是一条新知识'),
      text(h).includes('提交 '),
    ]).toEqual([true, false, false])
  })

  test('反斜线只在后面跟着 u{ 时转义，路径和正则原样显示', () => {
    expect([
      visibleControls('C:\\data\\n'),
      visibleControls('\\u{41}'),
      visibleControls('\u0007'),
    ]).toEqual(['C:\\data\\n', '\\u{5c}u{41}', '\\u{7}'])
  })
})
