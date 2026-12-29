import { describe, expect, test } from 'bun:test'
import { readdirSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import ts from 'typescript'

/**
 * 静态检查（add-reviewed-knowledge design D9"绝不执行"）：知识模块、检索、写入口与中枢的知识路由
 * 不得直接或经通用进程封装启动进程——`core/src/git.ts` 里启动进程的函数（`execCommand`、`git()` 等）、
 * `Bun.spawn`/`spawnSync`/`$`、`node:child_process`，以及它们的别名导入、转导出、包入口、命名空间导入、
 * 解构与动态导入。只允许 `core/src/kb/git-read.ts` 的窄函数，与下面逐处登记的现有用途。
 *
 * 用 TypeScript 的类型检查器把每个标识符解析到它真正的声明，所以改名、转导出都绕不过去。
 */

const ROOT = join(import.meta.dir, '..', '..', '..')
const SCAN_DIRS = [
  'packages/core/src/kb',
  'packages/core/src/search',
  'packages/core/src/write',
  'packages/hub/src/kb',
]
const GIT_TS = join(ROOT, 'packages/core/src/git.ts')
const FIXTURES = join(import.meta.dir, 'fixtures', 'kb-no-process')
const MESSAGE = '知识模块不得启动子进程，请用 core/src/kb/git-read.ts 里的函数'

/** `git.ts` 里会启动进程的导出。 */
const GIT_SPAWNERS = new Set([
  'execCommand',
  'git',
  'gitInit',
  'hasCommits',
  'headState',
  'hookPath',
  'gitCommit',
])
const BUN_SPAWNERS = new Set(['spawn', 'spawnSync', '$'])
const CHILD_PROCESS_MODULES = new Set(['child_process', 'node:child_process'])

/**
 * 逐处登记的现有用途（文件 → 符号 → 出现次数，含导入那一处）。只许减少：数字变小时请把这里改小，
 * 新增一处就要在评审里说明为什么不能用 git-read.ts。
 * - `kb/git-read.ts`：窄函数本身（含巡检按提交批量读文件）；
 * - `write/commit.ts`、`write/secret-store.ts`：现有统一写入口的提交；前者失败时另有 `reset`；
 * - `write/bot-archive.ts`：bot 存档的提交（读写暂存区、按原字节存对象、提交），固定参数，路径只经标准输入；
 * - `write/knowledge.ts`：批准知识差异与本人直接写的暂存（`add`）、提交与失败时的 `reset`（只这三个路径）；
 * - `kb/git-read.ts` 另有跨日恢复时只读已暂存日志（show :log.md）、读暂存区（`ls-files`）、按批准标记查历史（`log --grep`，先用 `rev-parse` 认出只有一部分的历史）、查条目最近改过没有（`log --name-only`）与查一个文件最近一次提交（`log -1`）几处只读调用；全库各页改过几次（`log --name-only`）、这一页有没有没提交的改动；固定过的页还在不在（`cat-file --batch-check`）、一个文件最近一次从没有到有是哪次提交（`log --diff-filter=A`）；
 * - `write/secrets.ts`：写入前的密钥扫描。
 */
const ALLOWED: Record<string, Record<string, number>> = {
  'packages/core/src/kb/git-read.ts': { git: 17, headState: 2 },
  'packages/core/src/write/bot-archive.ts': { git: 4, gitCommit: 2 },
  'packages/core/src/write/commit.ts': { git: 2, gitCommit: 2 },
  'packages/core/src/write/knowledge.ts': { git: 3, gitCommit: 2 },
  'packages/core/src/write/secret-store.ts': { gitCommit: 2 },
  'packages/core/src/write/secrets.ts': { execCommand: 2 },
}

function tsFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = join(dir, d.name)
    if (d.isDirectory()) return tsFiles(p)
    return /\.tsx?$/.test(d.name) && !d.name.endsWith('.d.ts') ? [p] : []
  })
}

interface Hit {
  file: string
  line: number
  symbol: string
}

function program(files: string[]): ts.Program {
  const cfg = ts.readConfigFile(join(ROOT, 'tsconfig.base.json'), ts.sys.readFile)
  const parsed = ts.parseJsonConfigFileContent(cfg.config, ts.sys, ROOT)
  return ts.createProgram(files, { ...parsed.options, noEmit: true })
}

/** 找出这些文件里每一处启动进程的引用。 */
function findSpawns(p: ts.Program, files: string[]): Hit[] {
  const checker = p.getTypeChecker()
  const hits: Hit[] = []
  const classify = (sym: ts.Symbol | undefined): string | null => {
    if (sym === undefined) return null
    const target = sym.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(sym) : sym
    for (const decl of target.declarations ?? []) {
      const file = decl.getSourceFile().fileName
      if (file === GIT_TS && GIT_SPAWNERS.has(target.name)) return target.name
      if (/[\\/]@types[\\/]node[\\/]child_process\.d\.ts$/.test(file))
        return `child_process.${target.name}`
      if (/[\\/]bun-types[\\/]/.test(file) && BUN_SPAWNERS.has(target.name))
        return `Bun.${target.name}`
    }
    return null
  }
  for (const file of files) {
    const sf = p.getSourceFile(file)
    if (sf === undefined) throw new Error(`没有读到 ${file}`)
    const rel = relative(ROOT, file).split(sep).join('/')
    const at = (node: ts.Node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
    const visit = (node: ts.Node): void => {
      // 模块名本身：静态导入、转导出、动态导入、require。
      const spec =
        ts.isImportDeclaration(node) || ts.isExportDeclaration(node)
          ? node.moduleSpecifier
          : ts.isCallExpression(node) &&
              (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
                (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
            ? node.arguments[0]
            : undefined
      if (
        spec !== undefined &&
        ts.isStringLiteralLike(spec) &&
        CHILD_PROCESS_MODULES.has(spec.text)
      ) {
        hits.push({ file: rel, line: at(node), symbol: spec.text })
      }
      // require 返回 any，解构的符号无法追到声明。通用封装和包入口改用可追踪的 import。
      if (
        spec &&
        ts.isStringLiteralLike(spec) &&
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'require' &&
        (spec.text === '@raindown/core' || /(?:^|\/)git(?:\.[jt]s)?$/.test(spec.text))
      ) {
        hits.push({ file: rel, line: at(node), symbol: 'require 通用封装' })
      }
      if (ts.isIdentifier(node)) {
        let name = classify(checker.getSymbolAtLocation(node))
        // 解构：`const { spawn } = Bun` 的名字解析到本地变量，另按被解构的属性查。
        if (
          name === null &&
          ts.isBindingElement(node.parent) &&
          ts.isObjectBindingPattern(node.parent.parent)
        ) {
          const key = node.parent.propertyName ?? node.parent.name
          if (key === node && ts.isIdentifier(key)) {
            const source = checker.getTypeAtLocation(node.parent.parent)
            name = classify(checker.getPropertyOfType(source, key.text))
          }
        }
        if (name !== null) hits.push({ file: rel, line: at(node), symbol: name })
      }
      if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
        const name = classify(
          checker.getPropertyOfType(
            checker.getTypeAtLocation(node.expression),
            node.argumentExpression.text,
          ),
        )
        if (name !== null) hits.push({ file: rel, line: at(node), symbol: name })
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }
  return hits
}

/** 对照登记表：多出来的报违规；扫的是全部现有代码时（`ratchet`），少了的要求把登记改小。 */
function judge(hits: Hit[], ratchet: boolean): string[] {
  const counts = new Map<string, Map<string, number>>()
  for (const h of hits) {
    const m = counts.get(h.file) ?? new Map<string, number>()
    m.set(h.symbol, (m.get(h.symbol) ?? 0) + 1)
    counts.set(h.file, m)
  }
  const problems: string[] = []
  for (const [file, m] of counts) {
    for (const [symbol, n] of m) {
      const allowed = ALLOWED[file]?.[symbol] ?? 0
      if (n > allowed) {
        const where = hits.filter((h) => h.file === file && h.symbol === symbol).map((h) => h.line)
        problems.push(`${file}（第 ${where.join('、')} 行）用了 ${symbol}：${MESSAGE}`)
      }
    }
  }
  for (const [file, m] of ratchet ? Object.entries(ALLOWED) : []) {
    for (const [symbol, allowed] of Object.entries(m)) {
      const n = counts.get(file)?.get(symbol) ?? 0
      if (n < allowed)
        problems.push(
          `${file} 里 ${symbol} 只剩 ${n} 处，请把 kb-no-process.test.ts 的登记改成 ${n}`,
        )
    }
  }
  return problems
}

const scanned = SCAN_DIRS.flatMap((d) => tsFiles(join(ROOT, d)))
const fixtureFiles = tsFiles(FIXTURES)
const prog = program([...scanned, ...fixtureFiles])

describe('知识模块不得启动子进程', () => {
  test('现有代码：只有 git-read.ts 与逐处登记的用途', () => {
    expect(scanned.some((f) => f.endsWith(`${sep}git-read.ts`))).toBe(true)
    const problems = judge(findSpawns(prog, scanned), true)
    expect(problems).toEqual([])
  }, 60_000)

  const violations: [string, string, string][] = [
    ['别名导入', 'alias-import.ts', 'execCommand'],
    ['转导出改名', 'reexport-user.ts', 'git'],
    ['整体转导出', 'star-user.ts', 'gitCommit'],
    ['包入口', 'package-entry.ts', 'execCommand'],
    ['命名空间导入', 'namespace-import.ts', 'headState'],
    ['Bun.spawn', 'bun-spawn.ts', 'Bun.spawn'],
    ['从 Bun 解构', 'bun-destructure.ts', 'Bun.spawnSync'],
    ['node:child_process', 'child-process.ts', 'node:child_process'],
    ['require 通用封装', 'alias-import.ts', 'require 通用封装'],
    ['动态导入通用封装', 'alias-import.ts', 'git'],
    ['动态导入 child_process', 'dynamic-import.ts', 'child_process'],
  ]
  for (const [name, file, symbol] of violations) {
    test(`故意违规的夹具：${name}`, () => {
      const hits = findSpawns(prog, [join(FIXTURES, file)])
      expect(hits.some((h) => h.symbol === symbol)).toBe(true)
      const problems = judge(hits, false)
      expect(problems.length).toBeGreaterThan(0)
      expect(problems.every((p) => p.includes(MESSAGE))).toBe(true)
    })
  }

  test('正向对照：只用 git-read.ts 与不启动进程的导出', () => {
    expect(findSpawns(prog, [join(FIXTURES, 'clean.ts')])).toEqual([])
  })

  test('登记的数字只许减少：少了也要改登记', () => {
    const fewer = findSpawns(prog, scanned).filter(
      (h) => !(h.file === 'packages/core/src/write/secrets.ts' && h.symbol === 'execCommand'),
    )
    expect(judge(fewer, true)).toEqual([
      'packages/core/src/write/secrets.ts 里 execCommand 只剩 0 处，请把 kb-no-process.test.ts 的登记改成 0',
    ])
  })
})
