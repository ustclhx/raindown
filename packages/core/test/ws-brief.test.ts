import { afterEach, describe, expect, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { gitCommit, raindownAuthor } from '../src/git.ts'
import { fitBrief, truncateSection } from '../src/ops/brief-fit.ts'
import { wsBriefOp } from '../src/ops/workspace.ts'
import { renderJournalRecord, writeEntry } from '../src/write/api.ts'
import { writeResearch } from '../src/write/research.ts'
import {
  initTempHome,
  internalHeaderOf,
  isolateHub,
  normHeaderOf,
  skillHeaderOf,
  writeKbFile,
  writeText,
} from './helpers.ts'

/** 项目简报：近期决策怎么列、长日志不挤掉别的节、看不到外部调研、不请求中枢。 */

const WS = 'ws/product-res'
const cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c()
})

async function setup() {
  const home = await initTempHome('raindown-wsbrief-')
  rmSync(join(home, 'config', 'roles'), { recursive: true, force: true })
  const restore = isolateHub(home)
  cleanups.push(() => {
    restore()
    rmSync(join(home, '..'), { recursive: true, force: true })
  })
  let requests = 0
  const brief = async (budget?: number, user = false) => {
    const ctx = {
      home,
      ...(user ? { actor: 'user', via: 'cli' as const } : { actor: 'claude', via: 'mcp' as const }),
      token: 'test-token',
      fetch: async () => {
        requests++
        return Response.json({ ok: false }, { status: 500 })
      },
    }
    const r = await wsBriefOp.run(
      { workspace: 'product-res', ...(budget === undefined ? {} : { budget }) },
      ctx,
    )
    if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`)
    return r.data
  }
  const decision = (name: string, over: Record<string, unknown>) =>
    writeKbFile(
      home,
      `internal/decisions/${name}.md`,
      internalHeaderOf('decision', { title: name, workspace: WS, ...over }),
    )
  return { home, brief, decision, requests: () => requests }
}

describe('近期决策', () => {
  test('只列本项目没驳回的，按决定日期倒序，写明结果和路径；别的项目和旧格式文件不出现', async () => {
    const s = await setup()
    s.decision('older', { decided_on: '2026-10-01', expected_outcome: '拼写错误归零' })
    s.decision('newer', { decided_on: '2026-10-09', expected_outcome: '命中率 90%' })
    s.decision('dropped', { decided_on: '2026-10-10', status: 'rejected' })
    s.decision('foreign', { decided_on: '2026-10-11', workspace: 'ws/xuanxue-saas' })
    writeText(
      join(s.home, 'brain/decisions/legacy.md'),
      `---\ntype: decision\ntitle: legacy\nworkspace: ${WS}\n---\n`,
    )
    const { text } = await s.brief()
    const lines = text.split('\n').filter((line) => line.includes('internal/decisions/'))
    expect(lines).toEqual([
      '- [newer](internal/decisions/newer.md) · approved · 决定于 2026-10-09：命中率 90%',
      '- [older](internal/decisions/older.md) · approved · 决定于 2026-10-01：拼写错误归零',
    ])
    for (const hidden of ['dropped', 'foreign', 'legacy']) expect(text).not.toContain(hidden)
  })

  test('最多列十条', async () => {
    const s = await setup()
    for (let i = 1; i <= 12; i++)
      s.decision(`d-${i}`, { decided_on: `2026-10-${String(i).padStart(2, '0')}` })
    const { text } = await s.brief(8000)
    const listed = [...text.matchAll(/internal\/decisions\/(d-\d+)\.md/g)].map((m) => m[1])
    expect(listed).toEqual(Array.from({ length: 10 }, (_, i) => `d-${12 - i}`))
  })
})

test('决策由本人写入，中枢身份不能代写', async () => {
  const { home } = await setup()
  const entry = {
    id: 'internal/decisions/check',
    frontmatter: internalHeaderOf('decision', { workspace: WS }),
  }
  const denied = await writeEntry(home, entry, { actor: 'hub' })
  expect(!denied.ok && denied.error.code).toBe('ai_forbidden_file')
  expect((await writeEntry(home, entry, { actor: 'user' })).ok).toBe(true)
})

test('日志很长时只截断日志：各节都还在，总长不超预算', async () => {
  const s = await setup()
  s.decision('keep', { decided_on: '2026-10-01', expected_outcome: '范围限定' })
  const records = Array.from({ length: 10 }, (_, i) =>
    renderJournalRecord(`10:0${i}:00`, 'codex', WS, `日志-${i} ${'很长的内容 '.repeat(60)}`),
  )
  writeText(join(s.home, 'brain/journal/2026-10-25.md'), `# 2026-10-25\n${records.join('')}`)
  const full = await s.brief(8000)
  expect(full.text).toContain(`日志-9 ${'很长的内容 '.repeat(60).trimEnd()}`)
  expect(full.omitted).toEqual([])
  expect(full.truncated).toEqual([])
  expect((await s.brief(full.text.length)).text).toBe(full.text)
  const labels = ['workspace 描述', '近期决策', '最近 journal']
  for (let budget = 64; budget <= 600; budget += 37) {
    const out = await s.brief(budget)
    expect(out.text.length).toBeLessThanOrEqual(budget)
    expect(out.omitted).toEqual(labels.slice(labels.length - out.omitted.length))
    for (const label of out.omitted) expect(out.text).toContain(label)
  }
  for (const budget of [600, 1500, 3000, 4000]) {
    const out = await s.brief(budget)
    expect(out.text.length).toBeLessThanOrEqual(budget)
    expect(out.omitted).toEqual([])
    expect(out.truncated).toEqual(['最近 journal'])
    expect(out.text).toContain('internal/decisions/keep.md')
    expect(out.text).toContain('## 最近 journal')
  }
})

test('决策和日志都很长时各自截断', async () => {
  const s = await setup()
  for (let i = 0; i < 8; i++) {
    s.decision(`long-${i}`, { decided_on: '2026-10-01', expected_outcome: '目标'.repeat(40) })
  }
  writeText(
    join(s.home, 'brain/journal/2026-10-25.md'),
    renderJournalRecord('10:00:00', 'codex', WS, '正文'.repeat(600)),
  )
  const out = await s.brief(600)
  expect(out.truncated).toEqual(['近期决策', '最近 journal'])
  expect(out.text).toContain('## 近期决策')
  expect(out.text).toContain('## 最近 journal')
  expect(out.text.match(/…（本节已截断）/g)).toHaveLength(2)
  expect(out.text.length).toBeLessThanOrEqual(600)
})

test('放得下时按原顺序保留每节全文与空行', () => {
  const sections = [
    { label: 'A', text: '## A\n\n第一行\n第二行' },
    { label: 'B', text: '## B\n\n正文' },
  ]
  const text = sections.map((s) => s.text).join('\n\n')
  expect(fitBrief(sections, text.length)).toEqual({ text, omitted: [], truncated: [] })
})

test('外部调研不进简报：好的不出现，坏的不影响生成', async () => {
  const s = await setup()
  const marker = '外部来源里的一句话'
  const file = (name: string, content: string) =>
    writeText(join(s.home, 'brain/research/product-res', name), content)
  const saved = await writeResearch(
    s.home,
    {
      workspace: WS,
      title: marker,
      summary: marker,
      body: marker,
      sources: ['https://example.com/source'],
    },
    { writer: { kind: 'user' } },
  )
  if (!saved.ok) throw new Error(saved.error.code)
  file('r-bbbbbbbbbbbb.md', `---\n坏的头部: [\n---\n${marker}\n`)
  const userBrief = await s.brief(8000, true)
  const { text } = userBrief
  expect(text).not.toContain(saved.data.id)
  expect(await s.brief(8000)).toEqual(userBrief)
  expect(text).toContain('# product-res')
  expect(text).not.toContain(marker)
  expect(text).not.toContain('research/')
})

test('简报只读本机文件，不请求中枢', async () => {
  const s = await setup()
  // 没有任何执行配置，也照样生成。
  // 以前留下的 brain/briefs/ 也不读。
  writeText(join(s.home, 'brain/briefs/product-res.md'), '以前的笔记\n')
  const saved = await gitCommit(join(s.home, 'brain'), {
    message: '旧笔记',
    author: raindownAuthor('user'),
    paths: ['briefs/product-res.md'],
  })
  if (!saved.ok) throw new Error(saved.error.code)
  const out = await s.brief()
  expect(await s.brief(undefined, true)).toEqual(out)
  expect(s.requests()).toBe(0)
  expect(out.text).not.toContain('中枢')
  expect(out.text).not.toContain('以前的笔记')
  expect(Object.keys(out).sort()).toEqual(['omitted', 'text', 'truncated', 'workspace'])
})

test('截断一节：保留标题并标注，放不下标题时整节不给', () => {
  const section = `## X\n\n${Array.from({ length: 20 }, (_, i) => `- 第 ${i} 项内容内容`).join('\n')}`
  const cut = truncateSection(section, 120) ?? ''
  expect(cut.startsWith('## X\n\n- 第 0 项')).toBe(true)
  expect(cut.endsWith('…（本节已截断）')).toBe(true)
  expect(cut.length).toBeLessThanOrEqual(120)
  expect(section.startsWith(cut.replace('…（本节已截断）', ''))).toBe(true)
  expect(truncateSection(section, 20)).toBeNull()
  expect(truncateSection('短', 20)).toBe('短')
})

describe('现行的知识（add-knowledge-finding 3.2）', () => {
  test('目录列出笔记、计划和技能；被取代的在哪一节都不出现', async () => {
    const s = await setup()
    const put = (
      id: string,
      type: Parameters<typeof internalHeaderOf>[0],
      over: Record<string, unknown>,
    ) =>
      writeKbFile(s.home, `internal/${id}.md`, internalHeaderOf(type, { workspace: WS, ...over }))
    put('note-now', 'note', { title: '现在的笔记' })
    put('note-old', 'note', { title: '以前的笔记', superseded_by: 'internal/note-now' })
    put('plan-now', 'plan', { title: '现在的计划' })
    put('about-new', 'project', { title: '新的项目说明' })
    put('about-a-old', 'project', { title: '以前的项目说明', superseded_by: 'internal/about-new' })
    put('site', 'resource', { title: '现在的域名', verified_on: null })
    put('site-old', 'resource', {
      title: '以前的域名',
      verified_on: null,
      superseded_by: 'internal/site',
    })
    s.decision('kept', { title: '现在的决策' })
    s.decision('replaced', { title: '以前的决策', status: 'superseded' })
    put('elsewhere', 'note', { title: '别的项目', workspace: 'ws/xuanxue-saas' })
    writeKbFile(s.home, 'internal/everywhere.md', internalHeaderOf('note', { title: '全局的' }))
    writeKbFile(s.home, 'norms/check.md', normHeaderOf({ workspace: WS }))
    writeKbFile(
      s.home,
      'skills/deploy/SKILL.md',
      skillHeaderOf('deploy', { metadata: { workspace: WS } }),
    )
    const { text } = await s.brief(8000)
    const section = text.split('## 知识目录\n\n')[1]?.split('\n\n')[0]?.split('\n') ?? []
    expect(section.map((line) => line.split(' ')[1])).toEqual([
      'internal/plan-now',
      'internal/note-now',
      'skills/deploy',
    ])
    expect(section[1]).toBe('- internal/note-now 现在的笔记')
    for (const now of ['新的项目说明', '现在的域名', '现在的决策']) expect(text).toContain(now)
    expect(text).not.toContain('以前的')
    expect(text).not.toContain('-old')
  })

  test('被取代的决策不占近期决策的十条', async () => {
    const s = await setup()
    s.decision('keep', { decided_on: '2026-10-01' })
    for (let i = 1; i <= 10; i++)
      s.decision(`gone-${i}`, { decided_on: '2026-11-01', status: 'superseded' })
    const { text } = await s.brief(8000)
    expect(text).toContain('internal/decisions/keep.md')
    expect(text).not.toContain('gone-')
  })
})
