import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import ts from 'typescript'

/**
 * 成效的旧说法守卫（do-7 文字定稿）：网页由 `web-wording.ts` 逐页查；命令行、收件箱、日报、写入报错、
 * 命令简介与生成的结构说明都从源码里的字符串来，这里直接查源码（去掉注释）和 `schemas/`。
 * 说法以 `core/src/outcomes/words.ts` 为准。代码标识符与注释里的叫法不在检查范围内。
 */

const ROOT = join(import.meta.dir, '..', '..', '..')

/** 旧说法 → 该怎么写。 */
const OLD_WORDS: readonly [RegExp, string][] = [
  [/定下口径/, '写成“生效”'],
  [/在测(?!试)/, '写成“观察中”'],
  [/度量/, '写成“成效目标”'],
  [/坏的比例/, '写成“实测”（合计里写“实测比例”）'],
  [/算数/, '写成“有效 N 次，其中异常 M 次”（countWords）'],
  [/到此为止/, '中途停止写“这份记录已停止，不会再判”'],
  [/没有有效数据/, '写成“没有可用数据”'],
  [/向上取/, '取整方式不写进句子，只在说明文档里讲'],
]

function filesUnder(dir: string, exts: readonly string[]): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) out.push(...filesUnder(path, exts))
    else if (exts.some((e) => name.endsWith(e))) out.push(path)
  }
  return out
}

// 只检查语法树中的字符串、模板片段和网页正文。字符串里的 //、-- 和 /* 不是注释。
function literals(file: string, text: string): string[] {
  const lines: string[] = []
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest)
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node) || ts.isJsxText(node)) {
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line
      const value = file.endsWith('ledger/schema.ts')
        ? node.text.replace(/^[ \t]*-- .*$/gm, '')
        : node.text
      lines[line] = (lines[line] ?? '') + value
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return lines
}

function problems(files: readonly string[], strip: boolean): string[] {
  const found: string[] = []
  for (const file of files) {
    const text = readFileSync(file, 'utf8')
    if (!OLD_WORDS.some(([re]) => re.test(text))) continue
    const lines = strip ? literals(file, text) : text.split('\n')
    lines.forEach((line, i) => {
      for (const [re, fix] of OLD_WORDS) {
        if (re.test(line)) found.push(`${relative(ROOT, file)}:${i + 1} 有“${re.source}”：${fix}`)
      }
    })
  }
  return found
}

describe('成效的旧说法不再出现', () => {
  test('各包源码的字符串里没有旧说法（命令行、收件箱、日报、写入报错、命令简介都从这里来）', () => {
    const files = ['core', 'hub', 'cli', 'mcp'].flatMap((p) =>
      filesUnder(join(ROOT, 'packages', p, 'src'), ['.ts', '.tsx']),
    )
    expect(problems(files, true)).toEqual([])
  })

  test('生成的结构说明里没有旧说法', () => {
    expect(problems(filesUnder(join(ROOT, 'schemas'), ['.json', '.md']), false)).toEqual([])
  })

  test('守卫本身查得出旧说法', () => {
    expect(literals('text.ts', "const text = '说明 // 度量' // 算数")).toEqual(['说明 // 度量'])
    expect(literals('text.tsx', '<p>在测</p>')).toEqual(['在测'])
    expect(
      problems([join(import.meta.dir, 'outcome-old-words.test.ts')], true).length,
    ).toBeGreaterThan(0)
  })
})
