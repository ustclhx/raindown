// biome-ignore-all lint/suspicious/noTemplateCurlyInString: 样例代码里就是要写模板字符串
import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { NOTICE_WORDS } from './web-wording.ts'

/**
 * 网页、提醒和命令行里不再出现“叫醒”“试单”（add-bot-connect 6）：同一件事只用“通知”和“试一试”。
 * 这里看源码里的字符串和标签之间的字，不用等某一页真的显示出来；注释、字段名和正则不算。
 * 页面显示出来的另由 `web-wording.ts` 检查。
 */

const ROOT = join(import.meta.dir, '..', '..', '..')

/** 写给人看的字在哪些地方；目录连同下面的都算。 */
const PLACES = [
  'packages/hub/src/app.ts',
  'packages/hub/src/ledger/routes.ts',
  'packages/hub/src/ui',
  'packages/hub/src/inbox',
  'packages/hub/src/channels',
  'packages/hub/src/reports',
  'packages/hub/src/principals',
  'packages/hub/src/delivery',
  'packages/core/src/reports',
  'packages/core/src/deliverables',
  'packages/core/src/ledger/stage.ts',
  'packages/core/src/principals',
  'packages/core/src/ops',
  'packages/core/src/doctor.ts',
  'packages/cli/src',
]

const filesIn = (path: string): string[] =>
  statSync(join(ROOT, path)).isDirectory()
    ? readdirSync(join(ROOT, path)).flatMap((name) => filesIn(`${path}/${name}`))
    : /\.tsx?$/.test(path)
      ? [path]
      : []

/** 一个文件里写给人看、用了旧叫法的地方。 */
export function oldWords(file: string, text: string): string[] {
  // 按扩展名认语法：`.ts` 里的 `<T>` 不会被当成标签。
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const hits: string[] = []
  const walk = (n: ts.Node) => {
    if (
      ts.isStringLiteralLike(n) ||
      ts.isJsxText(n) ||
      ts.isTemplateHead(n) ||
      ts.isTemplateMiddleOrTemplateTail(n)
    ) {
      const { line } = source.getLineAndCharacterOfPosition(n.getStart())
      for (const [word, fix] of Object.entries(NOTICE_WORDS))
        if (n.text.includes(word)) hits.push(`${file}:${line + 1} 有“${word}”，${fix}`)
    }
    ts.forEachChild(n, walk)
  }
  walk(source)
  return hits
}

describe('通知和试一试只有一种叫法', () => {
  test('写给人看的字里没有“叫醒”“试单”', () => {
    expect(
      PLACES.flatMap(filesIn).flatMap((file) =>
        oldWords(file, readFileSync(join(ROOT, file), 'utf8')),
      ),
    ).toEqual([])
  })

  test('认得出字符串、标签之间的字和拼接的句子，命令的说明也算；注释不算', () => {
    const bad = [
      "const a = '试一次叫醒'",
      'const b = <p>还没跑过试单。</p>',
      'const c = `试了一次叫醒（${m}）`',
      'const d = <X title="试单" />',
      "z.string().meta({ description: '叫醒' })",
    ]
    for (const code of bad) expect(oldWords('a.tsx', code)).toHaveLength(1)
    const good = ['// 叫醒', '/** 试单 */', 'f(wake)']
    for (const code of good) expect(oldWords('a.tsx', code)).toEqual([])
  })
})
