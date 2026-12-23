import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { ENDPOINTS } from '../packages/core/src/index.ts'
import {
  CALLERS,
  GUARD_TABLE,
  GUARD_TABLE_HEADER,
  type GuardRow,
  row,
} from '../packages/hub/test/guard-table.ts'

/**
 * `docs/hub-auth.md` 的"身份 × 接口"表必须和守卫表的共享数据 `hub/test/guard-table.ts` 的 `GUARD_TABLE`
 * 逐格一致，接口清单和 `ENDPOINTS` 一一对应（add-role-claims 11.5；add-bot-access D17）。
 * 文档表由 `bun run schemas:gen` 从这份数据生成；这个测试独立地逐行解析文档，发现不一致。
 */

const SYNC_HINT =
  '请改 hub/test/guard-table.ts 的 GUARD_TABLE 后运行 bun run schemas:gen 重生成文档表'

type DocRow = { route: string; cells: string[] }

/** 从文档里逐行读出表的每一行：接口名、方法与路由、各格。 */
function docTable(text: string): { rows: Record<string, DocRow>; duplicates: string[] } {
  const rows: Record<string, DocRow> = {}
  const duplicates: string[] = []
  for (const line of text.split('\n')) {
    const m = line.match(/^\| `([a-z-]+)`<br>`([A-Z]+ [^`]+)` \| (.*) \|$/)
    if (!m) continue
    const name = m[1] as string
    if (name in rows) duplicates.push(name)
    const cells = (m[3] as string).split(' | ').map((c) => c.replace(/^`|`$/g, ''))
    rows[name] = { route: m[2] as string, cells }
  }
  return { rows, duplicates }
}

/** 文档与守卫数据、接口清单的差异（空数组表示一致）。单独成函数，以便用改坏的夹具反向验证。 */
function docProblems(
  text: string,
  table: Readonly<Record<string, GuardRow>>,
  endpoints: Readonly<Record<string, { method: string; path: string }>>,
): string[] {
  const problems: string[] = []
  if (!text.split('\n').includes(GUARD_TABLE_HEADER)) problems.push(`列头不对：${SYNC_HINT}`)
  const { rows, duplicates } = docTable(text)
  for (const name of duplicates) problems.push(`文档里的接口 ${name} 出现了不止一行`)
  const names = Object.keys(endpoints).sort()
  if (JSON.stringify(Object.keys(table).sort()) !== JSON.stringify(names)) {
    problems.push('守卫表和 ENDPOINTS 的接口清单不一致')
  }
  for (const name of Object.keys(rows)) {
    if (!(name in endpoints)) problems.push(`文档里的 ${name} 不在 ENDPOINTS 里：${SYNC_HINT}`)
  }
  for (const name of names) {
    const doc = rows[name]
    const def = endpoints[name] as { method: string; path: string }
    const want = table[name]
    if (!doc) {
      problems.push(`文档里没有 ${name} 这一行：${SYNC_HINT}`)
      continue
    }
    if (doc.route !== `${def.method} ${def.path}`) {
      problems.push(`${name} 的方法或路径不对：${SYNC_HINT}`)
    }
    const cells = want ? CALLERS.map((c) => want[c]) : []
    if (JSON.stringify(doc.cells) !== JSON.stringify(cells)) {
      problems.push(`${name} 这一行和守卫表不一致：${SYNC_HINT}`)
    }
  }
  return problems
}

const docText = () => readFileSync(new URL('../docs/hub-auth.md', import.meta.url), 'utf8')

test('hub-auth.md 的"身份 × 接口"表与 GUARD_TABLE 逐格一致，接口与 ENDPOINTS 一一对应', () => {
  const text = docText()
  // 先验解析真的读到了东西：行数与接口数相同，每行九格。
  const { rows } = docTable(text)
  expect(Object.keys(rows)).toHaveLength(Object.keys(ENDPOINTS).length)
  for (const r of Object.values(rows)) expect(r.cells).toHaveLength(CALLERS.length)
  const scoped = Object.values(ENDPOINTS).filter((d) => d.role === 'scoped').length
  const count = Object.keys(rows).length
  expect(text.split('\n').find((line) => line.startsWith('共 '))).toBe(
    `共 ${count} 个接口，其中 ${scoped} 个按范围放行，守卫逐一核对 ${count * CALLERS.length} 格。`,
  )
  expect(docProblems(text, GUARD_TABLE, ENDPOINTS)).toEqual([])
})

test('反向：文档里改坏一格、少一行、多一列，各自报出问题', () => {
  const text = docText()
  const line = text.split('\n').find((l) => l.startsWith('| `tasks-list`<br>'))
  expect(line).toBeDefined()
  const broken = text.replace(line as string, (line as string).replace('`200`', '`201`'))
  expect(docProblems(broken, GUARD_TABLE, ENDPOINTS)).toContain(
    `tasks-list 这一行和守卫表不一致：${SYNC_HINT}`,
  )
  const missing = text.replace(`${line as string}\n`, '')
  expect(docProblems(missing, GUARD_TABLE, ENDPOINTS)).toContain(
    `文档里没有 tasks-list 这一行：${SYNC_HINT}`,
  )
  const wider = text.replace(line as string, `${(line as string).slice(0, -2)} | \`200\` |`)
  expect(docProblems(wider, GUARD_TABLE, ENDPOINTS)).toContain(
    `tasks-list 这一行和守卫表不一致：${SYNC_HINT}`,
  )
  // 守卫数据多一个接口而文档没跟上，也报出来。
  const extra = { ...ENDPOINTS, 'tasks-export': { method: 'GET', path: '/v1/tasks/export' } }
  const table = { ...GUARD_TABLE, 'tasks-export': row(...CALLERS.map(() => '200')) }
  expect(docProblems(text, table, extra)).toContain(`文档里没有 tasks-export 这一行：${SYNC_HINT}`)
})
