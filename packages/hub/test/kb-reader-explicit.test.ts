import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

/**
 * 读取身份必传（add-reviewed-knowledge D7、1B.4；research-isolation"知识读取带显式的读取上下文"）：
 * `searchIndex`、`getEntry`、`queryIndex` 的第三个参数是读取身份，接口缺省按 `local`（本机）处理。
 * 中枢的每个非本人出口都必须显式传——漏传就会把派工令牌或角色当成本机读者。这条检查扫描各包源码里的每处调用，
 * 少了第三个参数就失败，并写明怎么改。
 */

const ROOT = join(import.meta.dir, '../..')
const SCANNED = ['hub/src', 'core/src', 'mcp/src', 'cli/src', 'node/src']
const READERS = ['searchIndex', 'getEntry', 'queryIndex'] as const

function sourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...sourceFiles(p))
    else if (/\.tsx?$/.test(name)) out.push(p)
  }
  return out
}

/** 从 `(` 之后取到配对的 `)`，按顶层逗号切参数（忽略字符串里的括号和逗号）。 */
function topLevelArgs(text: string, open: number): string[] {
  const args: string[] = []
  let depth = 0
  let quote: string | null = null
  let start = open + 1
  for (let i = open + 1; i < text.length; i++) {
    const c = text[i] as string
    if (quote) {
      if (c === '\\') i++
      else if (c === quote) quote = null
      continue
    }
    if (c === "'" || c === '"' || c === '`') quote = c
    else if ('([{'.includes(c)) depth++
    else if (')]}'.includes(c)) {
      if (depth === 0) {
        args.push(text.slice(start, i))
        break
      }
      depth--
    } else if (c === ',' && depth === 0) {
      args.push(text.slice(start, i))
      start = i + 1
    }
  }
  return args.map((a) => a.trim()).filter((a) => a !== '')
}

/** 一段源码里漏传读取身份的调用，每条带位置和改法。 */
export function missingReaderProblems(file: string, text: string): string[] {
  const problems: string[] = []
  const re = new RegExp(`(?<![\\w.])(${READERS.join('|')})\\(`, 'g')
  for (const m of text.matchAll(re)) {
    const before = text.slice(Math.max(0, (m.index ?? 0) - 16), m.index)
    if (/function\s*$/.test(before)) continue
    const args = topLevelArgs(text, (m.index ?? 0) + (m[0]?.length ?? 1) - 1)
    if (args.length >= 3) continue
    const line = text.slice(0, m.index).split('\n').length
    problems.push(
      `${file}:${line} 调用 ${m[1]} 没传读取身份：第三个参数要显式给 KbReader——` +
        "派工令牌 { kind: 'task', workspace }，角色 { kind: 'role', principal }，本人 { kind: 'user' }，" +
        '本机其他调用 LOCAL_READER；中枢的非本人出口不能靠缺省',
    )
  }
  return problems
}

describe('读取身份必传', () => {
  test('各包源码里每处检索、读取、字段查询都显式传了读取身份', () => {
    const problems: string[] = []
    let calls = 0
    for (const dir of SCANNED) {
      for (const file of sourceFiles(join(ROOT, dir))) {
        const text = readFileSync(file, 'utf8')
        const rel = relative(ROOT, file)
        if (rel.startsWith('core/src/search/')) continue // 定义处
        calls += [...text.matchAll(/(?<![\w.])(searchIndex|getEntry|queryIndex)\(/g)].length
        problems.push(...missingReaderProblems(rel, text))
      }
    }
    // 至少覆盖中枢的三个出口和本机操作的三处。
    expect(calls).toBeGreaterThanOrEqual(6)
    expect(problems).toEqual([])
  })

  test('正向对照：漏传、只传两个参数都会被报出，并写明怎么改；传了的不报', () => {
    const src = [
      'route(a, b, (input, reader) => searchIndex(deps.home, input))',
      "getEntry(home, ids.join(','))",
      'queryIndex(deps.home, input.filters, reader)',
      'export async function searchIndex(home: string, input: X, reader?: KbReader) {}',
    ].join('\n')
    const problems = missingReaderProblems('hub/src/kb/index.ts', src)
    expect(problems).toHaveLength(2)
    const explains =
      problems[0]?.includes('hub/src/kb/index.ts:1') === true &&
      problems[0].includes("kind: 'task'") &&
      problems[1]?.includes(':2') === true
    expect(explains).toBe(true)
  })
})
