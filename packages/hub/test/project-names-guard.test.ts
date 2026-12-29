// biome-ignore-all lint/suspicious/noTemplateCurlyInString: 样例代码里就是要写模板字符串
import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { webWordingProblems } from './web-wording.ts'

/**
 * 网页上显示项目一律用名称（add-project-names）：`ui/*.tsx` 里不能把项目标识直接写成看得见的文字，
 * 要经 `ProjectNames` 的 `of`、`list` 或 `inText`。
 *
 * 看得见的地方：标签之间的 `{…}`；`label`、`title`、`placeholder`、`aria-label`、`alt` 这些属性和对象键；
 * `{ label: '项目', value: … }` 这种成对显示的值；自定义组件的 `value`（只读格）。
 * 网址、`data-*`、表单控件的 `value` 照旧用标识。函数调用的结果不追查（`names.of(ref)`、`projectHref(ref)`）。
 *
 * 这里按变量名认标识（`workspace`、`ws`、`ref`……），换个名字就认不出；运行时另有一道：
 * `web-wording.ts` 禁止页面的可见文字里出现 `ws/<标识>`。
 */

const DIR = join(import.meta.dir, '..', 'src', 'ui')
const REF_NAMES = new Set(['workspace', 'ws', 'ref', 'wsRef', 'workspaceRef', 'projectRef'])
const LIST_NAMES = new Set(['workspaces', 'refs'])
const SHOWN_KEYS = new Set(['label', 'title', 'placeholder', 'aria-label', 'alt', 'text'])
const FIX =
  '项目要显示名称：路由里 loadProjectNames(home, hide)，页面上写 names.of(ref)（几个用 names.list(refs)，系统说明用 names.inText(text)）'

/** 名字像、但不是项目标识的地方：写明它是什么。 */
const NOT_PROJECTS: Record<string, string> = {
  'source-views.tsx {projectId(model.ref)}': '项目页“详情”里的标识',
  'task-review-view.tsx {r.ref}': '结果单里的一条证据（网址、提交、文件位置）',
  'task-views.tsx {r.ref}': '结果单里的一条证据（网址、提交、文件位置）',
}

const nameOf = (e: ts.Expression): string | null =>
  ts.isIdentifier(e) ? e.text : ts.isPropertyAccessExpression(e) ? e.name.text : null

/** 这个表达式的值会不会就是项目标识（或由它拼成的文字）。 */
function showsRef(e: ts.Expression): boolean {
  if (ts.isStringLiteralLike(e)) return /\bws\/[a-z0-9]/.test(e.text)
  if (ts.isElementAccessExpression(e)) return LIST_NAMES.has(nameOf(e.expression) ?? '')
  if (ts.isCallExpression(e) && ts.isIdentifier(e.expression)) {
    if (e.expression.text === 'projectId') return true
    if (e.expression.text === 'hide') return e.arguments.some(showsRef)
  }
  if (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e))
    return showsRef(e.expression)
  if (ts.isConditionalExpression(e)) return showsRef(e.whenTrue) || showsRef(e.whenFalse)
  if (ts.isBinaryExpression(e)) {
    const op = e.operatorToken.kind
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) return showsRef(e.right)
    if (
      op === ts.SyntaxKind.QuestionQuestionToken ||
      op === ts.SyntaxKind.BarBarToken ||
      op === ts.SyntaxKind.PlusToken
    )
      return showsRef(e.left) || showsRef(e.right)
    return false
  }
  if (ts.isTemplateExpression(e)) return e.templateSpans.some((s) => showsRef(s.expression))
  if (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression)) {
    const method = e.expression.name.text
    const of = e.expression.expression
    if (method === 'join') return LIST_NAMES.has(nameOf(of) ?? '')
    if (method === 'replace' || method === 'slice' || method === 'toString') return showsRef(of)
    return false
  }
  return REF_NAMES.has(nameOf(e) ?? '')
}

export function refsShown(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const hits: string[] = []
  const hit = (n: ts.Node) => {
    const { line } = source.getLineAndCharacterOfPosition(n.getStart())
    hits.push(`${file}:${line + 1} ${n.getText().replace(/\s+/g, ' ').slice(0, 80)}`)
  }
  function walk(n: ts.Node) {
    if (ts.isJsxElement(n) && ['pre', 'textarea'].includes(n.openingElement.tagName.getText()))
      return
    if (ts.isJsxText(n) && /\bws\/[a-z0-9]/.test(n.text)) hit(n)
    if (
      ts.isJsxAttribute(n) &&
      n.initializer &&
      ts.isStringLiteral(n.initializer) &&
      SHOWN_KEYS.has(n.name.getText()) &&
      showsRef(n.initializer)
    )
      hit(n)
    if (
      ts.isJsxExpression(n) &&
      n.expression &&
      (ts.isJsxElement(n.parent) || ts.isJsxFragment(n.parent)) &&
      showsRef(n.expression)
    )
      hit(n)
    if (ts.isJsxAttribute(n) && n.initializer && ts.isJsxExpression(n.initializer)) {
      const key = n.name.getText()
      const tag = n.parent.parent.tagName.getText()
      // `Checkbox` 的 value 只随表单提交，`Chosen` 的只用来比对，都不显示。
      const shown =
        SHOWN_KEYS.has(key) ||
        (key === 'value' && /^[A-Z]/.test(tag) && !['Checkbox', 'Chosen'].includes(tag))
      if (shown && n.initializer.expression && showsRef(n.initializer.expression)) hit(n)
    }
    if (ts.isPropertyAssignment(n)) {
      const key = n.name.getText().replace(/^['"]|['"]$/g, '')
      // `{ value: ref, label: 名称 }` 是下拉的一项，value 不显示；`{ label: '项目', value: … }` 是一行说明。
      const row = n.parent.properties.some(
        (p) =>
          ts.isPropertyAssignment(p) &&
          p.name.getText() === 'label' &&
          ts.isStringLiteral(p.initializer),
      )
      if ((SHOWN_KEYS.has(key) || (key === 'value' && row)) && showsRef(n.initializer)) hit(n)
    }
    // 拼进中文句子的标识（例如 `项目 ${ws}`），不管最后放在哪。
    if (
      ts.isTemplateExpression(n) &&
      /[\u4e00-\u9fff]/.test(n.head.text + n.templateSpans.map((s) => s.literal.text).join('')) &&
      showsRef(n)
    )
      hit(n)
    ts.forEachChild(n, walk)
  }
  walk(source)
  return [...new Set(hits)]
}

describe('网页上的项目写名称，不写标识', () => {
  test('ui 目录里没有直接显示标识的地方', () => {
    const files = readdirSync(DIR).filter((f) => /\.tsx?$/.test(f))
    expect(files.length).toBeGreaterThan(20)
    const hits = files.flatMap((f) => refsShown(f, readFileSync(join(DIR, f), 'utf8')))
    const left = hits.filter((h) => !Object.hasOwn(NOT_PROJECTS, h.replace(/:\d+ /, ' ')))
    if (left.length > 0) throw new Error(`${FIX}\n${left.join('\n')}`)
  })

  test('新页面用错时认得出来，正确写法不误报', () => {
    const bad = [
      '<h1>{model.workspace}</h1>',
      '<h1>ws/shop</h1>',
      '<a title="ws/demo"/>',
      '<p>{projectId(ref)}</p>',
      '<p>{refs[0]}</p>',
      '<p>{hide(workspace)}</p>',
      '<a href="/x">{ws}</a>',
      '<Shell title={`${model.ref} · 项目`} />',
      '<Crumbs trail={[{ label: o.workspace, href: "/x" }]} />',
      '<p>{r.workspaces.join("、")}</p>',
      '<p>{row.workspace ?? "全局"}</p>',
      '<ReadOnly value={values.workspace} />',
      '<Checkbox value={ws} label={ws} />',
      '<X rows={[{ label: "项目", value: ws }]} />',
      '<p>{ref.replace("ws/", "")}</p>',
      '<p>{say(`已不能进项目 ${workspace}`)}</p>',
    ]
    for (const code of bad)
      expect([code, refsShown('x.tsx', `const a = ${code}`).length]).not.toEqual([code, 0])
    expect(webWordingProblems('<p>ws&#47;shop</p>')).toHaveLength(1)
    expect(webWordingProblems('<a title="ws/shop">名称</a>')).toHaveLength(1)
    expect(webWordingProblems('<input value="ws/shop"/><code>ws/shop</code>')).toEqual([])
    const good = [
      '<pre>raindown ws show {ws}</pre>',
      '<h1 data-project={model.ref}>{names.of(model.ref)}</h1>',
      '<option value={ws}>{names.of(ws)}</option>',
      '<Checkbox value={ws} label={names.of(ws)} />',
      '<Choice options={[{ value: ws, label: names.of(ws) }]} />',
      '<a href={`/ui/x?workspace=${encodeURIComponent(ws)}`}>{names.list(r.workspaces)}</a>',
    ]
    for (const code of good) expect(refsShown('x.tsx', `const a = ${code}`)).toEqual([])
  })
})
