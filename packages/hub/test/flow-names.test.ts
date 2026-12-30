// biome-ignore-all lint/suspicious/noTemplateCurlyInString: 样例代码里就是要写模板字符串
import { expect, test } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { FLOW_FIX, FLOW_WORDS } from './web-wording.ts'

/**
 * 使用者和 bot 看得到的字里，写着怎么做的那一页叫“做法”，开出来的那一次叫“运行”，不再叫“工作流”
 * （add-playbook-flows）。看的是源码里的字符串和标签之间的字；页面显示出来的另由 `web-wording.ts` 检查。
 */

const ROOT = join(import.meta.dir, '..', '..')
const PLACES = ['core/src', 'hub/src', 'cli/src', 'mcp/src', 'ui/src']
/** 看不到的：建表语句，和界面上认旧条目用的那一句。 */
const NOT_SHOWN: Record<string, RegExp> = {
  'hub/src/ledger/schema.ts': /^/,
  'hub/src/ui/inbox-views.tsx': /^来源：工作流$/,
  'hub/src/delivery/expiry.ts': /^工作流的推进$/,
}
/** 收发格式的字段说明会写进 `schemas/`，不跟着改；命令和工具的说明在 `ops/` 里，照查。 */
const FORMAT = /^core\/src\/(?:ledger|principals)\//
/** 账本写入时的核对和抛出的异常：正常用不到，出错了查日志才看。 */
const INTERNAL = /^(?:invalid|wrongWriter|Error|\S*logger\S*\.\w+)$/

const filesIn = (path: string): string[] =>
  statSync(join(ROOT, path)).isDirectory()
    ? readdirSync(join(ROOT, path)).flatMap((name) => filesIn(`${path}/${name}`))
    : /\.tsx?$/.test(path)
      ? [path]
      : []

function hidden(file: string, node: ts.Node): boolean {
  for (let p = node.parent; p; p = p.parent) {
    if ((ts.isCallExpression(p) || ts.isNewExpression(p)) && INTERNAL.test(p.expression.getText()))
      return true
    if (FORMAT.test(file) && ts.isPropertyAssignment(p) && p.name.getText() === 'description')
      return true
    if (ts.isFunctionLike(p)) return false
  }
  return false
}

export function flowWords(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const hits: string[] = []
  const walk = (n: ts.Node) => {
    if (
      (ts.isStringLiteralLike(n) ||
        ts.isJsxText(n) ||
        ts.isTemplateHead(n) ||
        ts.isTemplateMiddleOrTemplateTail(n)) &&
      FLOW_WORDS.test(n.text) &&
      NOT_SHOWN[file]?.test(n.text) !== true &&
      !hidden(file, n)
    )
      hits.push(
        `${file}:${source.getLineAndCharacterOfPosition(n.getStart()).line + 1} ${FLOW_FIX}`,
      )
    ts.forEachChild(n, walk)
  }
  walk(source)
  return hits
}

test('写给人和 bot 看的字里没有“工作流”', () => {
  expect(
    PLACES.flatMap(filesIn).flatMap((f) => flowWords(f, readFileSync(join(ROOT, f), 'utf8'))),
  ).toEqual([])
})

test('认得出字符串、标签之间的字、拼接的句子和工具说明；注释、日志、旧文件的说明不算', () => {
  const bad = [
    "const a = '工作流停下了'",
    'const b = <p>这是工作流里的一步</p>',
    'const c = `等你处理的工作流 ${n} 次`',
    "return fail('usage', 'x', '只用于工作流的任务')",
    "z.string().meta({ description: '工作流里要求的模型' })",
  ]
  for (const code of bad) expect(flowWords('core/src/ops/a.tsx', code)).toHaveLength(1)
  const good = [
    '// 工作流',
    "logger?.warn('工作流没能推进')",
    "invalid('工作流的任务')",
    'const d = `${where}里的旧工作流没有生效`',
  ]
  for (const code of good) expect(flowWords('core/src/ops/a.tsx', code)).toEqual([])
  const format = "z.string().meta({ description: '工作流的标识' })"
  expect(flowWords('core/src/ledger/a.ts', format)).toEqual([])
})
