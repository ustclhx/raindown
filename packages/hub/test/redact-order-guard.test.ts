import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import ts from 'typescript'

/**
 * 遮蔽密钥的先后（add-platform-signoff 审核）：
 * - 先遮蔽、后截断：截断处切开的密钥认不出来，会露出前半截；
 * - 清洗之后再遮蔽：零宽字符拆开的密钥，清洗之后又连上了。
 *
 * 只看写在一个表达式里的；先存进变量再处理的认不出。
 */

const ROOT = join(import.meta.dir, '..', '..')
const FIX =
  '限长用 redactThenClip(text, max)，一行的标题用 shownLine(text, max, hide)；清洗写成 hide(sanitizeExternal(text))，分片用 sanitizeAndSlice'

const MASKS = new Set([
  'hide',
  'hideSecrets',
  'redactSecrets',
  'redactKnownSecrets',
  'redactThenClip',
  'sanitizeText',
  'sanitizeMessage',
])
/** 这一份就是遮蔽与截断的共用实现。 */
const SHARED = 'core/src/ledger/redact.ts'
/** 清洗之后没有直接遮蔽、但另有遮蔽或拒收的地方：文件 → 处数与原因。只许减少。 */
const SANITIZED_ELSEWHERE: Record<string, [count: number, why: string]> = {
  'core/src/principals/brief-layout.ts': [1, '拼好的字段随后经 sliceDataTexts 遮蔽'],
  'hub/src/suggestions/service.ts': [5, '清洗后的文字疑似含密钥就整条拒收'],
  'hub/src/ui/task-routes.tsx': [2, '任务页的模型整体经 hideDeep 遮蔽'],
}

const calleeOf = (n: ts.Node): string | null =>
  ts.isCallExpression(n)
    ? ts.isIdentifier(n.expression)
      ? n.expression.text
      : ts.isPropertyAccessExpression(n.expression)
        ? n.expression.name.text
        : null
    : null
const masks = (n: ts.Node) => MASKS.has(calleeOf(n) ?? '')

/** 从头截断：`clip…(…)`、`.slice(0, n)`、`.substring(0, n)`。截的已经是遮蔽过的文字不算。 */
function clips(n: ts.Node): boolean {
  if (!ts.isCallExpression(n)) return false
  const name = calleeOf(n) ?? ''
  if (/^clip[A-Z]/.test(name)) return !n.arguments[0] || !masks(n.arguments[0])
  if (name !== 'slice' && name !== 'substring') return false
  const on = ts.isPropertyAccessExpression(n.expression) ? n.expression.expression : null
  return n.arguments.length === 2 && n.arguments[0]?.getText() === '0' && !(on && masks(on))
}
function has(n: ts.Node, hit: (n: ts.Node) => boolean): boolean {
  return hit(n) || (ts.forEachChild(n, (c) => has(c, hit) || undefined) ?? false)
}

function scan(file: string, code: string) {
  const src = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true)
  const clipped: string[] = []
  const unmasked: string[] = []
  const at = (n: ts.Node) =>
    `${file}:${src.getLineAndCharacterOfPosition(n.getStart()).line + 1} ${n.getText().slice(0, 80)}`
  const visit = (n: ts.Node) => {
    if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) return
    if (masks(n) && has((n as ts.CallExpression).arguments[0] ?? n, clips)) clipped.push(at(n))
    if (
      ts.isIdentifier(n) &&
      n.text === 'sanitizeExternal' &&
      !ts.isFunctionDeclaration(n.parent)
    ) {
      const call = calleeOf(n.parent) === 'sanitizeExternal' ? n.parent.parent : n.parent
      if (!masks(call)) unmasked.push(at(n.parent))
    }
    ts.forEachChild(n, visit)
  }
  visit(src)
  return { clipped, unmasked }
}

const files = ['core', 'hub', 'node', 'cli', 'mcp'].flatMap((p) =>
  readdirSync(join(ROOT, p, 'src'), { recursive: true, encoding: 'utf8' })
    .filter((f) => /\.tsx?$/.test(f))
    .map((f) => join(ROOT, p, 'src', f)),
)

describe('遮蔽密钥的先后', () => {
  const found = files
    .map((path) => ({ path, name: relative(ROOT, path) }))
    .filter((f) => f.name !== SHARED)
    .map(({ path, name }) => ({ name, ...scan(name, readFileSync(path, 'utf8')) }))

  test('没有先截断后遮蔽的', () => {
    expect({ FIX, bad: found.flatMap((f) => f.clipped) }).toEqual({ FIX, bad: [] })
  })

  test('清洗之后都再遮蔽；例外写明原因，处数只许减少', () => {
    const bad = found.filter((f) => f.unmasked.length > (SANITIZED_ELSEWHERE[f.name]?.[0] ?? 0))
    expect({ FIX, bad: bad.flatMap((f) => f.unmasked) }).toEqual({ FIX, bad: [] })
    for (const [name, [count]] of Object.entries(SANITIZED_ELSEWHERE)) {
      expect([name, found.find((f) => f.name === name)?.unmasked.length]).toEqual([name, count])
    }
  })

  test('认得出错的写法，不误报对的写法', () => {
    const count = (code: string) => {
      const r = scan('x.ts', code)
      return [r.clipped.length, r.unmasked.length]
    }
    expect(count('redactSecrets(clipText(s, 9))')).toEqual([1, 0])
    expect(count('hide(s.trim().slice(0, 200))')).toEqual([1, 0])
    expect(count('const t = clipText(sanitizeExternal(s), 9)')).toEqual([0, 1])
    expect(count('redactDeep(v, sanitizeExternal)')).toEqual([0, 1])
    expect(count('clipText(hide(sanitizeExternal(s)), 9)')).toEqual([0, 0])
    expect(count('hide(clipText(hide(s), 9)); shownLine(s, 9, hide); s.slice(0, 9)')).toEqual([
      0, 0,
    ])
  })
})
