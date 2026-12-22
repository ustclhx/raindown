/**
 * 知识可见范围的对照用例（add-role-claims 4.5；add-reviewed-knowledge 1B 换成四级格式与读取上下文）：
 * 同一批条目分别按派工与角色身份检索、按字段查询、直接读，
 * 把三处结果整理成可比较的 JSON。Bun 测试与 Node 子进程都执行这里的 `runKbVisibilityCases`，结果必须相同。
 *
 * 本文件不引用 bun:test，Node 可以直接加载。
 */
import { join } from 'node:path'
import { scanHomeBrain } from '../src/entries.ts'
import { initRaindownHome } from '../src/init.ts'
import type { KbReader } from '../src/kb/access.ts'
import { getEntry, queryIndex, searchIndex } from '../src/search/index-db.ts'
import { GLOBAL_WORKSPACE_REF } from '../src/search/visibility.ts'
import { writeKbFile, writeText } from './helpers.ts'

const WORD = '发布清单'

/** 二十个项目：ws/demo、ws/global 加 ws/w01…ws/w18。 */
export const TWENTY = [
  'ws/demo',
  GLOBAL_WORKSPACE_REF,
  ...Array.from({ length: 18 }, (_, i) => `ws/w${String(i + 1).padStart(2, '0')}`),
]

/**
 * 条目标识 → 头部里的归属。四级格式里一条可信条目最多属于一个项目（不写即全局）；
 * 归属写法不合法的（`internal/notes/bad`）不是可信条目，任何读者都读不到。
 */
const ENTRIES: Record<string, Record<string, unknown>> = {
  'internal/notes/none': {},
  'internal/notes/demo': { workspace: 'ws/demo' },
  'internal/notes/other': { workspace: 'ws/other' },
  'internal/notes/global': { workspace: GLOBAL_WORKSPACE_REF },
  'internal/notes/w18': { workspace: 'ws/w18' },
  'internal/notes/w19': { workspace: 'ws/w19' },
  'internal/notes/bad': { workspace: ['ws/demo', 'ws/other'] },
  'internal/repos/demo': {
    type: 'resource',
    resource_kind: 'repo',
    workspace: 'ws/demo',
    sources: ['用户确认（2026-11-01）'],
    verified_on: null,
    path: '/tmp/demo',
  },
}
export const ENTRY_IDS = Object.keys(ENTRIES).sort()
export const JOURNALS = ['journal/2026-11-01', 'journal/2026-11-02']

export async function seedKbHome(home: string): Promise<void> {
  const init = await initRaindownHome(home)
  if (!init.ok) throw new Error(init.error.message)
  for (const [id, fields] of Object.entries(ENTRIES)) {
    writeKbFile(home, `${id}.md`, {
      type: 'note',
      title: `${WORD} ${id}`,
      summary: id,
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

const role = (workspaces: string[]): KbReader => ({
  kind: 'role',
  principal: { id: 'reader', workspaces, reads_external: false, can: [] },
})

/** 读取上下文（D7）：派工令牌带任务的项目，角色带自己的项目集合。 */
export const READERS: Record<string, KbReader> = {
  'task ws/demo': { kind: 'task', workspace: 'ws/demo' },
  'task ws/other': { kind: 'task', workspace: 'ws/other' },
  'task ws/global': { kind: 'task', workspace: GLOBAL_WORKSPACE_REF },
  'role [ws/demo, ws/global]': role(['ws/demo', GLOBAL_WORKSPACE_REF]),
  'role [ws/demo]': role(['ws/demo']),
  'role 20 个项目': role(TWENTY),
}

export interface CaseResult {
  search: string[]
  query: string[]
  get: Record<string, string>
  journalBodies: Record<string, string>
}

export async function runKbVisibilityCases(home: string) {
  const out: Record<string, CaseResult> = {}
  for (const [name, v] of Object.entries(READERS)) {
    const search = await searchIndex(home, { query: WORD, limit: 100, includeJournal: true }, v)
    const query = await queryIndex(home, ['tier=internal'], v)
    if (!search.ok) throw new Error(search.error.message)
    if (!query.ok) throw new Error(query.error.message)
    const get: Record<string, string> = {}
    const journalBodies: Record<string, string> = {}
    for (const id of [...ENTRY_IDS, ...JOURNALS]) {
      const r = await getEntry(home, id, v)
      get[id] = r.ok ? 'ok' : `${r.error.code}:${r.error.message}`
      if (r.ok && id.startsWith('journal/') && 'body' in r.data) journalBodies[id] = r.data.body
    }
    out[name] = {
      search: search.data.results.map((r) => r.id).sort(),
      query: query.data.results.map((r) => r.id).sort(),
      get,
      journalBodies,
    }
  }
  // 改动前的规则（visibleScopeEncodings 时期）：每个归属都是任务项目或 global，空列表可见。
  // 归属从可信枚举里取，不是可信条目的记为 ['?']（任何读者都不可见）。
  const scan = await scanHomeBrain(home)
  if (!scan.ok) throw new Error(scan.error.message)
  const scopes: Record<string, string[]> = {}
  for (const id of ENTRY_IDS) {
    scopes[id] = scan.data.entries.find((e) => e.id === id)?.workspaces ?? ['?']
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
