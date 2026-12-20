/**
 * 知识可见范围的对照用例（add-role-claims 4.5）：同一批条目分别按派工与角色身份检索、按字段查询、直接读，
 * 把三处结果整理成可比较的 JSON。Bun 测试与 Node 子进程都执行这里的 `runKbVisibilityCases`，结果必须相同。
 *
 * 本文件不引用 bun:test，Node 可以直接加载。
 */
import { join } from 'node:path'
import { initRaindownHome } from '../src/init.ts'
import { getEntry, queryIndex, searchIndex } from '../src/search/index-db.ts'
import {
  entryScopes,
  GLOBAL_WORKSPACE_REF,
  type KbVisibility,
  taskKbVisibility,
} from '../src/search/visibility.ts'
import { writeEntry, writeText } from './helpers.ts'

const WORD = '发布清单'

/** 二十个项目：ws/demo、ws/global 加 ws/w01…ws/w18。 */
export const TWENTY = [
  'ws/demo',
  GLOBAL_WORKSPACE_REF,
  ...Array.from({ length: 18 }, (_, i) => `ws/w${String(i + 1).padStart(2, '0')}`),
]

/** 条目编号 → frontmatter 中的归属字段。覆盖空数组、单项目、多项目、无法判定（UNKNOWN_SCOPE）与含 global。 */
const ENTRIES: Record<string, Record<string, unknown>> = {
  'notes/none': {},
  'notes/demo': { workspace: 'ws/demo' },
  'notes/other': { workspace: 'ws/other' },
  'notes/demo-other': { workspace: ['ws/demo', 'ws/other'] },
  'notes/demo-w05': { workspace: ['ws/demo', 'ws/w05'] },
  'notes/global': { workspace: GLOBAL_WORKSPACE_REF },
  'notes/demo-global': { workspace: ['ws/demo', GLOBAL_WORKSPACE_REF] },
  'notes/w18': { owner: 'ws/w18' },
  'notes/w19': { owner: 'ws/w19' },
  'notes/null-owner': { owner: null },
  'notes/empty-owner': { owner: '' },
  'notes/bad-owner': { owner: { nested: true } },
  'notes/mixed': { owner: 'ws/demo', workspace: 'ws/other' },
  'resources/repos/demo': { type: 'repo', owner: 'ws/demo', path: '/tmp/demo' },
  'resources/repos/ownerless': { type: 'repo', path: '/tmp/ownerless' },
}
export const ENTRY_IDS = Object.keys(ENTRIES).sort()
export const JOURNALS = ['journal/2026-11-01', 'journal/2026-11-02']

export async function seedKbHome(home: string): Promise<void> {
  const init = await initRaindownHome(home)
  if (!init.ok) throw new Error(init.error.message)
  for (const [id, fields] of Object.entries(ENTRIES)) {
    writeEntry(home, id, {
      type: 'note',
      title: `${WORD} ${id}`,
      summary: id,
      scope: 'work',
      ...fields,
    })
  }
  writeText(
    join(home, 'brain', 'journal', '2026-11-01.md'),
    `# 2026-11-01\n\n## 09:00:00 · codex · ws/demo\n\nws/demo 的${WORD}\n\n## 10:00:00 · user\n\n全局的${WORD}\n`,
  )
  writeText(
    join(home, 'brain', 'journal', '2026-11-02.md'),
    `# 2026-11-02\n\n## 09:00:00 · codex · ws/other\n\nws/other 的${WORD}\n`,
  )
}

export const VISIBILITIES: Record<string, KbVisibility> = {
  'task ws/demo': taskKbVisibility('ws/demo'),
  'task ws/other': taskKbVisibility('ws/other'),
  'task ws/global': taskKbVisibility(GLOBAL_WORKSPACE_REF),
  'role [ws/demo, ws/global]': { source: 'role', workspaces: ['ws/demo', GLOBAL_WORKSPACE_REF] },
  'role [ws/demo]': { source: 'role', workspaces: ['ws/demo'] },
  'role 20 个项目': { source: 'role', workspaces: TWENTY },
}

export interface CaseResult {
  search: string[]
  query: string[]
  get: Record<string, string>
  journalBodies: Record<string, string>
}

export async function runKbVisibilityCases(home: string) {
  const out: Record<string, CaseResult> = {}
  for (const [name, v] of Object.entries(VISIBILITIES)) {
    const search = await searchIndex(home, { query: WORD, limit: 100, includeJournal: true }, v)
    const query = await queryIndex(home, ['scope=work'], v)
    if (!search.ok) throw new Error(search.error.message)
    if (!query.ok) throw new Error(query.error.message)
    const get: Record<string, string> = {}
    const journalBodies: Record<string, string> = {}
    for (const id of [...ENTRY_IDS, ...JOURNALS]) {
      const r = await getEntry(home, id, v)
      get[id] = r.ok ? 'ok' : `${r.error.code}:${r.error.message}`
      if (r.ok && id.startsWith('journal/')) journalBodies[id] = r.data.body
    }
    out[name] = {
      search: search.data.results.map((r) => r.id).sort(),
      query: query.data.results.map((r) => r.id).sort(),
      get,
      journalBodies,
    }
  }
  // 改动前的规则（visibleScopeEncodings 时期）：每个归属都是任务项目或 global，空列表可见。
  // 归属从不带可见范围的直接读取里取 frontmatter 计算，与新实现互不依赖。
  const scopes: Record<string, string[]> = {}
  for (const id of ENTRY_IDS) {
    const r = await getEntry(home, id)
    if (!r.ok) throw new Error(r.error.message)
    scopes[id] = entryScopes(r.data.frontmatter as Record<string, unknown>)
  }
  return { cases: out, scopes }
}

/** 改动前派工令牌的判定（复制自旧 `visibleScopeEncodings` 的语义，作参照）。 */
export function oldTaskVisible(scopes: readonly string[], workspace: string): boolean {
  const set = [...new Set([workspace, GLOBAL_WORKSPACE_REF])]
  const subsets: string[][] = [[]]
  for (const ws of set) for (const s of [...subsets]) subsets.push([...s, ws])
  const encode = (xs: readonly string[]) => JSON.stringify([...new Set(xs)].sort())
  return new Set(subsets.map(encode)).has(encode(scopes))
}
