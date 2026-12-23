import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import ts from 'typescript'

/**
 * 收件箱条目只能由 `inboxItemCreated`（hub/src/inbox/item.ts）建：级别在那里按来源、项目、原因和
 * `config/inbox.yaml` 算出。别处自己写建条目的事件或写死级别，本人的设置就对它不起作用。
 */

const PACKAGES = join(import.meta.dir, '..', '..')
const ENTRY = 'hub/src/inbox/item.ts'
const CONFIG = 'core/src/inbox/config.ts'
const CREATED = 'inbox.item_created'
const UPDATED = 'inbox.item_updated'

const FIX =
  '建条目请用 hub/src/inbox/item.ts 的 inboxItemCreated(ledger, { workspace, payload })，不要写 level：' +
  '级别由它按来源、项目、原因和 config/inbox.yaml 算出。新的默认级别写进 core/src/inbox/config.ts 的 defaultInboxLevel'

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) return files(p)
    return /\.tsx?$/.test(name) ? [p] : []
  })
}

const nameOf = (n: ts.PropertyName | undefined) =>
  n && (ts.isIdentifier(n) || ts.isStringLiteralLike(n)) ? n.text : ''

/** 只是读取或列举事件种类的写法：比较、分支、对象的键、名单、类型，以及出口函数按种类遮蔽正文。 */
function readsOnly(n: ts.StringLiteralLike): boolean {
  const p = n.parent
  if (ts.isBinaryExpression(p)) {
    const op = p.operatorToken.kind
    return (
      op === ts.SyntaxKind.EqualsEqualsEqualsToken ||
      op === ts.SyntaxKind.ExclamationEqualsEqualsToken
    )
  }
  if (ts.isCallExpression(p)) return p.expression.getText() === 'mapEventText'
  return (
    ts.isCaseClause(p) ||
    ts.isArrayLiteralExpression(p) ||
    ts.isLiteralTypeNode(p) ||
    (ts.isPropertyAssignment(p) && p.name === n)
  )
}

/** 一个文件里绕开统一入口的写法。 */
function problems(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const out: string[] = []
  const report = (n: ts.Node, what: string) => {
    const line = source.getLineAndCharacterOfPosition(n.getStart()).line + 1
    out.push(`${file}:${line} ${what}。${FIX}`)
  }
  const visit = (n: ts.Node) => {
    if (ts.isStringLiteralLike(n) && n.text === CREATED && !readsOnly(n))
      report(n, '自己写了建收件箱条目的事件')
    if (ts.isIdentifier(n) && /^(resolve|default)InboxLevel$/.test(n.text))
      report(n, '自己算了收件箱级别')
    // 改条目的事件也不能写死级别。
    if (ts.isStringLiteralLike(n) && n.text === UPDATED && ts.isPropertyAssignment(n.parent)) {
      const visitLevel = (x: ts.Node) => {
        if (
          (ts.isPropertyAssignment(x) || ts.isShorthandPropertyAssignment(x)) &&
          nameOf(x.name) === 'level'
        )
          report(x, '改条目时写死了级别')
        ts.forEachChild(x, visitLevel)
      }
      if (n.parent.initializer === n) visitLevel(n.parent.parent)
    }
    ts.forEachChild(n, visit)
  }
  visit(source)
  return out
}

describe('收件箱条目只有一个入口', () => {
  test('各包源码里没有别处建条目或写死级别', () => {
    const found = readdirSync(PACKAGES)
      .map((pkg) => join(PACKAGES, pkg, 'src'))
      .filter((dir) => statSync(dir, { throwIfNoEntry: false })?.isDirectory())
      .flatMap(files)
      .map((file) => relative(PACKAGES, file))
      .filter((file) => file !== ENTRY && file !== CONFIG)
      .flatMap((file) => problems(file, readFileSync(join(PACKAGES, file), 'utf8')))
    expect(found).toEqual([])
  })

  test('入口文件里只建一处', () => {
    const text = readFileSync(join(PACKAGES, ENTRY), 'utf8')
    const made = problems(ENTRY, text).filter((p) => p.includes('自己写了建收件箱条目的事件'))
    expect(made).toHaveLength(1)
  })

  test.each([
    ['直接写', `append({ type: 'inbox.item_created', payload: { level: 'decide' } })`],
    ['先存成常量', `const type = 'inbox.item_created' as const; append({ type, payload })`],
    ['交给包装函数', `send('inbox.item_created', payload)`],
    [
      '改条目时写级别',
      `append({ type: 'inbox.item_updated', payload: { item_id, level: 'digest' } })`,
    ],
    ['自己算级别', `const level = resolveInboxLevel(config, { source: 'task' })`],
  ])('拦得住：%s', (_name, code) => {
    const [first] = problems('extra.ts', code)
    expect(first).toContain('inboxItemCreated')
  })

  test('读取事件的写法不算', () => {
    const code = `if (e.type === 'inbox.item_created') f(); switch (t) { case 'inbox.item_created': }
      const list = ['inbox.item_created']; const m = { 'inbox.item_created': 1 }
      append({ type: 'inbox.item_updated', payload: { item_id, title } })`
    expect(problems('extra.ts', code)).toEqual([])
  })
})
