import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import ts from 'typescript'

/**
 * 带平台依据的签收、退回只有一个写入口（add-platform-signoff D6）：账本按 `platformSignOff` 这个写入选项放行，
 * 除账本自己和 `applyPlatformSignOff` 以外，源码里谁也不能带它。交付服务有一个同名的构造选项（哪些角色
 * 启用了），只能直接写在 `createDeliveryService({ … })` 里，不会和写入选项混在一起。
 */

const ROOT = join(import.meta.dir, '..', '..')
const NAME = 'platformSignOff'
const LEDGER = 'hub/src/ledger/store.ts'
const SERVICE = 'hub/src/delivery/service.ts'
const ENTRY = 'applyPlatformSignOff'
const FIX = `平台签收只能从交付服务的 ${ENTRY} 走：它在写事务里重新核对"仍在等本人、当前版、不含外部内容、取证结论"。别处要签收，调用它，不要自己带 ${NAME} 写账本`

const named = (n: ts.Node, name: string) =>
  (ts.isIdentifier(n) || ts.isStringLiteralLike(n)) && n.text === name

/** 在交付服务里、`applyPlatformSignOff` 这个方法里面。 */
function insideEntry(file: string, n: ts.Node): boolean {
  if (file !== SERVICE) return false
  for (let p = n.parent; p; p = p.parent) {
    if (ts.isMethodDeclaration(p) && named(p.name, ENTRY)) return true
  }
  return false
}
/** 是直接传给 `createDeliveryService` 的那个对象的一项（条件展开也算）。 */
function serviceOption(n: ts.Node): boolean {
  let p: ts.Node = n.parent
  while (
    ts.isObjectLiteralExpression(p) ||
    ts.isPropertyAssignment(p) ||
    ts.isShorthandPropertyAssignment(p) ||
    ts.isSpreadAssignment(p) ||
    ts.isParenthesizedExpression(p) ||
    ts.isConditionalExpression(p)
  ) {
    p = p.parent
  }
  return ts.isCallExpression(p) && named(p.expression, 'createDeliveryService')
}

/** 这个名字的每一处：放行的写入有几处，其余不该有的在哪。 */
function scan(file: string, code: string): { writes: number; bad: string[] } {
  const src = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true)
  let writes = 0
  const bad: string[] = []
  const visit = (n: ts.Node) => {
    if (named(n, NAME)) {
      if (insideEntry(file, n)) writes++
      // 交付服务声明、读取自己的构造选项。
      else if (
        !(
          file === SERVICE &&
          (ts.isPropertySignature(n.parent) || ts.isPropertyAccessExpression(n.parent))
        ) &&
        !serviceOption(n)
      ) {
        bad.push(`${file}:${src.getLineAndCharacterOfPosition(n.getStart()).line + 1}`)
      }
    }
    ts.forEachChild(n, visit)
  }
  visit(src)
  return { writes, bad }
}

describe('题面只在一处算', () => {
  test('中枢的源码里只有交付服务调用 signOffPrompt，而且只有一次', () => {
    const src = join(ROOT, 'hub', 'src')
    const calls = readdirSync(src, { recursive: true, encoding: 'utf8' })
      .filter((f) => /\.tsx?$/.test(f))
      .flatMap((f) =>
        [...readFileSync(join(src, f), 'utf8').matchAll(/\bsignOffPrompt\(/g)].map(() => f),
      )
    const how =
      '要题面用交付服务的 signOffQuestion（一张任务）或 signOffQuestions（全部）：在等谁、含不含外部内容、有没有登记过的密钥都在那里核对，另算一份会对不上'
    expect({ how, calls }).toEqual({ how, calls: ['delivery/service.ts'] })
  })
})

describe('平台签收只有一个写入口', () => {
  test('源码里没有第二处', () => {
    const found = ['core', 'hub', 'node', 'cli', 'mcp']
      .flatMap((p) =>
        readdirSync(join(ROOT, p, 'src'), { recursive: true, encoding: 'utf8' })
          .filter((f) => /\.tsx?$/.test(f))
          .map((f) => join(ROOT, p, 'src', f)),
      )
      .map((path) => ({ path, name: relative(ROOT, path) }))
      .filter((f) => f.name !== LEDGER)
      .map((f) => scan(f.name, readFileSync(f.path, 'utf8')))
    expect({ FIX, bad: found.flatMap((f) => f.bad) }).toEqual({ FIX, bad: [] })
    expect(found.reduce((n, f) => n + f.writes, 0)).toBe(1)
  })

  test('认得出绕开的写法，不误报对的写法', () => {
    const bad = (code: string, file = 'hub/src/x.ts') => scan(file, code).bad.length
    expect(bad("tx.append(d, { actor: 'user', platformSignOff: true })")).toBe(1)
    expect(bad("tx.append(d, { actor: 'user', platformSignOff: true })", SERVICE)).toBe(1)
    expect(bad("ledger.append(d, { 'platformSignOff': true })")).toBe(1)
    expect(bad("ledger.append(d, { ['platformSignOff']: true })")).toBe(1)
    expect(bad('opts.platformSignOff = true')).toBe(1)
    expect(bad('const platformSignOff = true; ledger.append(d, { platformSignOff })')).toBe(2)
    expect(bad('const o = { platformSignOff: true }')).toBe(1)
    expect(bad('createDeliveryService({ ledger, platformSignOff: (role) => on(role) })')).toBe(0)
    expect(bad('createDeliveryService({ ...(on ? { platformSignOff: on } : {}) })')).toBe(0)
    const entry = '({ applyPlatformSignOff() { tx.append(d, { platformSignOff: true }) } })'
    expect(scan(SERVICE, entry)).toEqual({ writes: 1, bad: [] })
    expect(bad(entry)).toBe(1)
  })
})
