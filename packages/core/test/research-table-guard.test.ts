import { expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

/**
 * 外部调研的两张索引表与写入能力只有一个模块碰（add-reviewed-knowledge 2.2、design D7"检索"）：
 * - 表名 `research_entries`、`research_search` 只能出现在 `core/src/search/research.ts`；
 * - 外部调研写入能力（`write/research-capability.ts`）只能由 `write/research.ts` 与 `write/commit.ts` 引用。
 * 扫描全部包的 `src/` 与 `scripts/`。报错写明位置与怎么改，不打印源码原文。
 */

const ROOT = join(import.meta.dir, '../../..')
const TABLE_OWNER = 'packages/core/src/search/research.ts'
const CAPABILITY_USERS = [
  'packages/core/src/write/research.ts',
  'packages/core/src/write/commit.ts',
]
// SQL 名称不分大小写。保留表名前缀的单独常量也归检索模块管理。
const TABLE_RE = /research_(?:(?:entries|search)\b|['"`])/i
const CAPABILITY_RE = /research-capability(?:\.[cm]?[jt]s)?['"`]/i

function sourceFiles(): string[] {
  const out: string[] = []
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules' || name.startsWith('.')) continue
      const abs = join(dir, name)
      if (statSync(abs).isDirectory()) walk(abs)
      else if (/\.([cm]?[jt]sx?|sql)$/.test(name)) out.push(abs)
    }
  }
  for (const pkg of readdirSync(join(ROOT, 'packages'))) {
    const dir = join(ROOT, 'packages', pkg, 'src')
    if (existsSync(dir)) walk(dir)
  }
  walk(join(ROOT, 'scripts'))
  return out
}

/** 一组文件（相对仓库根的路径与内容）里的违规，每条写明怎么改。 */
export function researchGuardProblems(files: readonly { path: string; text: string }[]): string[] {
  const problems: string[] = []
  for (const f of files) {
    const literal = f.text.replace(/['"`]\s*\+\s*['"`]/g, '')
    if (f.path !== TABLE_OWNER && TABLE_RE.test(literal))
      problems.push(
        `${f.path} 引用了外部调研的索引表：外部调研只能经 core/src/search/research.ts 的函数检索与读取`,
      )
    if (!CAPABILITY_USERS.includes(f.path) && CAPABILITY_RE.test(literal))
      problems.push(
        `${f.path} 引用了外部调研写入能力：写外部调研请调用 core/src/write/research.ts 的 writeResearch / removeResearch`,
      )
  }
  return problems
}

test('两张外部调研表只在 search/research.ts 里出现；写入能力只给 research.ts 与 commit.ts', () => {
  const files = sourceFiles().map((abs) => ({
    path: relative(ROOT, abs),
    text: readFileSync(abs, 'utf8'),
  }))
  expect(files.length).toBeGreaterThan(100)
  // 正向对照：表确实在 research.ts 里建。
  const owner = files.find((f) => f.path === TABLE_OWNER)
  expect(owner !== undefined && TABLE_RE.test(owner.text)).toBe(true)
  expect(researchGuardProblems(files)).toEqual([])
})

test('故意违规夹具：别的模块写表名或引用写入能力，守卫报出位置并写明怎么改', () => {
  const problems = researchGuardProblems([
    { path: 'packages/core/src/search/index-db.ts', text: 'SELECT * FROM research_entries' },
    { path: 'packages/hub/src/kb/index.ts', text: "db.prepare('DELETE FROM research_search')" },
    {
      path: 'packages/core/src/write/api.ts',
      text: "import { RESEARCH_WRITE } from './research-capability.ts'",
    },
    { path: 'other.sql', text: 'SELECT s.id FROM RESEARCH_SEARCH AS s' },
    { path: 'other.ts', text: "export const name='resear'+'ch_entries'" },
    { path: 'prefix.ts', text: "export const prefix='research_'" },
    { path: 'alias.ts', text: "export {RESEARCH_WRITE as alias} from './research-capability.js'" },
    { path: TABLE_OWNER, text: 'CREATE TABLE research_entries' },
  ])
  expect(problems.length).toBe(7)
  expect(problems.every((p) => p.includes('请调用') || p.includes('只能经'))).toBe(true)
})

test('能力不能通过包入口或使用方换名导出', async () => {
  const { RESEARCH_WRITE } = await import('../src/write/research-capability.ts')
  for (const mod of [
    await import('../src/index.ts'),
    await import('../src/write/research.ts'),
    await import('../src/write/commit.ts'),
  ]) {
    expect(Object.values(mod).some((value) => Object.is(value, RESEARCH_WRITE))).toBe(false)
  }
})
