// biome-ignore-all lint/suspicious/noTemplateCurlyInString: 样例代码里就是要写模板字符串
import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { NOTICE_WORDS } from './web-wording.ts'

/**
 * 网页和提醒里不再出现“叫醒”“试单”（add-bot-connect 6）：同一件事只用“通知”和“试一试”。
 * 这里看源码里的字符串和标签之间的字，不用等某一页真的显示出来；注释、字段名和接口说明（`.meta(…)`）不算。
 * 页面显示出来的另由 `web-wording.ts` 检查。
 */

const ROOT = join(import.meta.dir, '..', '..', '..')

/** 写给人看的字在哪些地方；目录连同下面的都算。 */
const PLACES = [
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
]

/** 还没改的，记着有几处：只许减少，改掉以后把数字一起改小，归零就删掉这一行。 */
const DEBT: Record<string, number> = {
  // add-bot-connect 第 5 块改这个文件时一起改。
  'packages/hub/src/inbox/reactor.ts': 3,
}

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
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === 'meta'
    ) {
      walk(n.expression.expression)
      return
    }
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
  test('写给人看的字里没有“叫醒”“试单”，欠账只减不增', () => {
    const problems: string[] = []
    const left = new Map(Object.entries(DEBT))
    for (const file of PLACES.flatMap(filesIn)) {
      const hits = oldWords(file, readFileSync(join(ROOT, file), 'utf8'))
      const owed = left.get(file) ?? 0
      left.delete(file)
      if (hits.length > owed) problems.push(...hits)
      else if (hits.length < owed)
        problems.push(`${file} 只剩 ${hits.length} 处了：把 DEBT 里的 ${owed} 改小，归零就删掉`)
    }
    for (const file of left.keys()) problems.push(`${file} 已经没有了：从 DEBT 里删掉`)
    expect(problems).toEqual([])
  })

  test('认得出字符串、标签之间的字和拼接的句子；注释、接口说明不算', () => {
    const bad = [
      "const a = '试一次叫醒'",
      'const b = <p>还没跑过试单。</p>',
      'const c = `试了一次叫醒（${m}）`',
      'const d = <X title="试单" />',
    ]
    for (const code of bad) expect(oldWords('a.tsx', code)).toHaveLength(1)
    const good = ['// 叫醒', '/** 试单 */', "z.string().meta({ description: '叫醒' })", 'f(wake)']
    for (const code of good) expect(oldWords('a.tsx', code)).toEqual([])
  })
})
