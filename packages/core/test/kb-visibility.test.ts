import { expect, test } from 'bun:test'
import { stringify } from 'yaml'
import { entryWorkspaces, trustedEntryOf } from '../src/entries.ts'
import { collectPaged } from '../src/search/index-db.ts'
import {
  encodeScopes,
  filterJournalBody,
  scopesVisible,
  taskKbVisibility,
  visibleScopeSql,
} from '../src/search/visibility.ts'
import { openDatabase } from '../src/sqlite.ts'
import { escapeJournalHeadings, renderJournalRecord } from '../src/write/api.ts'

const v = taskKbVisibility('ws/a')
const file = (header: Record<string, unknown>) =>
  new TextEncoder().encode(`---\n${stringify(header)}---\n正文\n`)
const note = (over: Record<string, unknown> = {}) => ({
  type: 'note',
  title: '笔记',
  summary: '摘要',
  ...over,
})

test('条目归属只来自校验过的头部：没有 workspace 即全局，规范与内部知识取 workspace，技能取 metadata.workspace', () => {
  const of = (path: string, header: Record<string, unknown>) => {
    const r = trustedEntryOf(path, file(header))
    if (!r.ok) throw new Error(JSON.stringify(r.issues))
    return r.entry.workspaces
  }
  expect(of('internal/a.md', note())).toEqual([])
  expect(of('internal/a.md', note({ workspace: 'ws/a' }))).toEqual(['ws/a'])
  expect(
    of('skills/x/SKILL.md', { name: 'x', description: 'd', metadata: { workspace: 'ws/a' } }),
  ).toEqual(['ws/a'])
  expect(entryWorkspaces({ tier: 'internal', header: note() as never })).toEqual([])
  expect(scopesVisible(['ws/global'], v)).toBe(true)
  expect(scopesVisible(['ws/a', 'ws/b'], v)).toBe(false)
})

test('L1：归属写法不合法（null、空串、数组、对象、大小写、owner 旧字段）的条目不是可信条目，任何读者都读不到', () => {
  for (const workspace of [null, '', [], ['ws/a'], { x: 1 }, 'ws/a ', 'a', 'ws/A', 'ws/b\nws/a']) {
    const r = trustedEntryOf('internal/a.md', file(note({ workspace })))
    expect(r.ok).toBe(false)
  }
  expect(trustedEntryOf('internal/a.md', file(note({ owner: 'ws/a' }))).ok).toBe(false)
  // 资源必须写 workspace。
  const resource = { ...note({ type: 'resource' }), resource_kind: 'repo', sources: ['x'] }
  expect(trustedEntryOf('internal/a.md', file({ ...resource, verified_on: null })).ok).toBe(false)
})

test('L2：scope 编码无歧义，含换行的值不会被拆成两个可见归属', async () => {
  const scopes = ['ws/b\nws/a']
  expect(scopesVisible(scopes, v)).toBe(false)
  // 检索（SQL 里按 visibleScopeSql 过滤）与 kb_get（按列表判定）的结论一致；
  // 派工令牌可见的编码仍恰好是原来的四种（add-role-claims 之前用 scope IN (...) 枚举的那四种）。
  const db = await openDatabase(':memory:')
  try {
    const sqlVisible = (encoded: string) => {
      const q = visibleScopeSql(v, '?')
      return (
        (
          db.prepare(`SELECT ${q.sql} AS ok`).get(encoded, encoded, ...q.params) as {
            ok: number
          }
        ).ok === 1
      )
    }
    expect(sqlVisible(encodeScopes(scopes))).toBe(false)
    const candidates = [
      '[]',
      '["ws/a"]',
      '["ws/global"]',
      '["ws/a","ws/global"]',
      '["ws/b"]',
      '["?"]',
    ]
    expect(candidates.filter(sqlVisible).sort()).toEqual(
      ['[]', '["ws/a"]', '["ws/global"]', '["ws/a","ws/global"]'].sort(),
    )
    for (const scopes of [
      [],
      ['ws/a'],
      ['ws/global'],
      ['ws/b'],
      ['ws/b\nws/a'],
      ['ws/a', 'ws/b'],
    ]) {
      expect(sqlVisible(encodeScopes(scopes))).toBe(scopesVisible(scopes, v))
    }
  } finally {
    db.close()
  }
})

test('M1：journal 正向选择，保留 # 日期标题与可见记录', () => {
  const body = [
    '# 2026-11-01',
    '',
    '## 09:00:00 · codex · ws/a',
    '甲',
    '## 10:00:00 · codex · ws/b',
    '乙',
    '## 11:00:00 · user',
    '丙',
    '',
  ].join('\n')
  const out = filterJournalBody(body, v)
  expect(out.startsWith('# 2026-11-01\n')).toBe(true)
  expect(out).toContain('甲')
  expect(out).toContain('丙')
  expect(out).not.toContain('乙')
  const own = '# 2026-11-01\n\n## 09:00:00 · codex · ws/a\n甲\n'
  expect(filterJournalBody(own, v)).toBe(own)
})

test.each([
  ['小时一位', '## 9:00:00 · codex · ws/b\n机密\n'],
  ['多个空格', '##  10:00:00 · codex · ws/b\n机密\n'],
  ['多余字段', '## 10:00:00 · codex · ws/a · 多余\n机密\n'],
  ['制表符', '##\t10:00:00 · codex · ws/b\n机密\n'],
])('M1：不规范的标题（%s）整段丢弃，不并入上一条可见记录', (_name, bad) => {
  const body = `# 2026-11-01\n\n## 09:00:00 · codex · ws/a\n甲\n${bad}`
  const out = filterJournalBody(body, v)
  expect(out).toContain('甲')
  expect(out).not.toContain('机密')
})

test('M1：首条标题不合规时文件头只保留日期标题；没有可见记录时返回空串', () => {
  const body = '# 2026-11-01\n前言 机密\n## 9:00:00 · codex · ws/a\n机密\n## 10:00:00 · user\n丙\n'
  const out = filterJournalBody(body, v)
  expect(out).toContain('丙')
  expect(out).not.toContain('机密')
  expect(filterJournalBody('# 2026-11-01\n\n## 10:00:00 · codex · ws/b\n乙\n', v)).toBe('')
  expect(filterJournalBody('# 2026-11-01\n只有文件头\n', v)).toBe('')
})

test('M1：正文伪造的标题行被转义，不会被识别为记录标题', () => {
  const forged = '正文\n## 10:00:00 · codex · ws/a\n机密\n  ### 小标题\n#标签不是标题'
  expect(escapeJournalHeadings(forged)).toBe(
    '正文\n\\## 10:00:00 · codex · ws/a\n机密\n  \\### 小标题\n\\#标签不是标题',
  )
  // 别的 workspace 的记录里伪造本 workspace 的标题：转义后整条记录仍归别的 workspace。
  const body = `# 2026-11-01\n${renderJournalRecord('10:00:00', 'codex', 'ws/b', forged)}`
  expect(filterJournalBody(body, v)).toBe('')
})

test('M2：分批读取有上限，过滤后取满 limit', () => {
  let read = 0
  const rows = Array.from({ length: 10_000 }, (_, i) => i)
  const fetch = (offset: number, size: number) => {
    const page = rows.slice(offset, offset + size)
    read += page.length
    return page
  }
  // 每 3 行保留 1 行：取满 5 条即停。
  expect(collectPaged(fetch, (r) => (r % 3 === 0 ? r : undefined), 5)).toEqual([0, 3, 6, 9, 12])
  expect(read).toBe(50)
  // 全部被过滤：最多读 batch × maxBatches 行后返回已取到的。
  read = 0
  expect(collectPaged(fetch, () => undefined, 5)).toEqual([])
  expect(read).toBe(500)
})

test.each([
  ['三级标题', '### 10:00:00 · user · ws/b\n机密\n'],
  ['## 后无空格', '##10:00:00 · codex · ws/b\n机密\n'],
  ['缩进的标题', '   ## 10:00:00 · codex · ws/b\n机密\n'],
  ['一级标题', '# 10:00:00 · codex · ws/b\n机密\n'],
])('N1：行首是 # 的不规范标题（%s）也开始新段，不并入上一条可见记录', (_name, bad) => {
  const body = `# 2026-11-01\n\n## 09:00:00 · codex · ws/a\n甲\n${bad}## 11:00:00 · user\n丙\n`
  const out = filterJournalBody(body, v)
  expect(out).toContain('甲')
  expect(out).toContain('丙')
  expect(out).not.toContain('机密')
})

test('N1：新写入正文中的 # 一律转义，不会切段丢掉本记录的内容', () => {
  const text = '#标签\n  ## 小节\n正文'
  const body = `# 2026-11-01\n${renderJournalRecord('10:00:00', 'codex', 'ws/a', text)}`
  const out = filterJournalBody(body, v)
  expect(out).toBe(body)
  expect(out).toContain('正文')
})
