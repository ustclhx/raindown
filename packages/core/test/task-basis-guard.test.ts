import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'

/**
 * 按来源定的五件事（谁看得到、看不看得到前一个人的、要不要必带重发号、旧领取号能不能接着用、在哪里办）
 * 只在 `basisRules` 里写（task-basis "按来源定的规矩只写一处"）。源码里读来源种类的每一处都要在这里登记，
 * 写明有几行、用来做什么。
 *
 * 按语法树在一个文件里认，认不出：来源传进没写 `TaskBasis` 类型的参数、经别的文件或别的函数的返回值转一手、
 * 先存进对象或数组再取出来、属性名是拼出来的 SQL。
 */

const PACKAGES = join(import.meta.dir, '..', '..')
const HOME = 'core/src/ledger/basis.ts'
const FIX =
  '谁看得到、看不看得到前一个人的、要不要带重发号、旧领取号能不能用、在哪里办，改用 basisRules(种类) 的对应一项（packages/core/src/ledger/basis.ts）；是别的用途就在 packages/core/test/task-basis-guard.test.ts 的 USES 里登记这一行、有几行、什么用途'

/** `文件: 那一行` → 有几行这样写、用来做什么。 */
const USES: Readonly<Record<string, readonly [times: number, why: string]>> = {
  "core/src/ledger/auto-accept.ts: return p?.review_of !== undefined || p?.basis?.kind === 'norm_review'":
    [1, '规范复核交了就自动结束'],
  "hub/src/ledger/basis-checks.ts: if (basis.kind === 'norm_review') return reviewProblem(p, basis)":
    [1, '规范复核建单时核对它核的是哪份结果'],
  "hub/src/delivery/service.ts: const byPage = basis?.kind === 'relayed' && basis.by_page === true":
    [1, '同一个重发号：分清总入口原来填的是做法，还是指给人、按默认那一页'],
  "hub/src/ledger/norm-reviews.ts: if (p.basis?.kind === 'flow' || p.basis?.kind === 'norm_review') return []":
    [1, '工作流的步骤和复核自己不开复核'],
  "hub/src/ledger/norm-reviews.ts: p.basis?.kind !== 'flow' && unclearNorms(p.knowledge).length > 0":
    [1, '工作流的步骤有规范说不清也照样完成，由运行停下来'],
  'core/src/principals/visibility.ts: basis_kind: TaskBasisKind | null': [1, '判定字段的来处'],
  "core/src/principals/visibility.ts: ...(basisRules(src.basis_kind).audience === 'holder'": [
    1,
    '交给 basisRules',
  ],
  'core/src/principals/visibility.ts: basis_kind: task.basis?.kind ?? null,': [
    1,
    '取出来交给上一行',
  ],
  "hub/src/ui/task-shared.tsx: task.basis?.kind === 'chat' &&": [
    1,
    '总入口派给它自己的，页面写明是它接下转交',
  ],
  "core/src/principals/brief.ts: const byEntry = basis?.kind === 'relayed' || (basis?.kind === 'chat' && basis.via === 'entry')":
    [1, '总入口派的，说明里写明只做标题那一份'],
  "core/src/principals/brief.ts: if (basis?.kind !== 'relayed') return contract": [
    1,
    '总入口转告的要求给别人看之前先遮蔽',
  ],
  "hub/src/ui/task-knowledge.ts: const reviewing = task.basis?.kind === 'norm_review'": [
    1,
    '复核任务自己的页面不写核得怎样',
  ],
  "hub/src/ui/task-knowledge.ts: const flow = created.payload.basis?.kind === 'flow'": [
    1,
    '工作流的步骤写明还不能复核',
  ],
  'hub/src/ledger/store.ts: draft.payload.basis?.kind ?? null,': [1, '幂等键按入口隔离，核前缀'],
  "hub/src/delivery/approval.ts: if (basis?.kind === 'flow' || isSelfClosing(created.payload, [created])) {":
    [1, '工作流的任务交结果不写做了哪几件重要的事'],
  "hub/src/delivery/await-pickup.ts: task.basis?.kind === 'flow' || task.basis?.kind === 'norm_review'":
    [1, '工作流的任务和规范复核最多等一天'],
  'core/src/ledger/task-rules.ts: basisRules(task.basis?.kind ?? null)': [1, '交给 basisRules'],
  "hub/src/ledger/norm-reviews.ts: task.basis?.kind === 'norm_review' ? cleanReview(said) : said": [
    1,
    '复核任务里角色写的字，给人看之前先清洗',
  ],
  "core/src/principals/role-events.ts: if (basisRules(created?.basis?.kind ?? null).past === 'all') return { events, facts }":
    [1, '交给 basisRules'],
  'hub/src/ledger/schema.ts: basis_kind       TEXT,': [1, '投影的列'],
  "hub/src/ledger/schema.ts: column: 'basis_kind',": [1, '给旧库补这一列'],
  "hub/src/ledger/schema.ts: ddl: 'ALTER TABLE tasks ADD COLUMN basis_kind TEXT',": [
    1,
    '给旧库补这一列',
  ],
  'hub/src/ledger/apply.ts: automation_group, external, basis_kind, flow_run)': [1, '写投影'],
  'hub/src/ledger/apply.ts: e.payload.basis?.kind ?? null,': [1, '写投影'],
  "hub/src/ledger/apply.ts: if (e.payload.basis?.kind === 'flow')": [1, '并进上游的外部标记'],
  "hub/src/ledger/observation-checks.ts: const fromChat = p.basis?.kind === 'chat'": [
    1,
    '对话来源的只读和外部标记，角色和本人也能写',
  ],
  "hub/src/ledger/flow.ts: if (basis?.kind !== 'flow') break": [1, '工作流的任务才算进运行的事实'],
  "hub/src/ledger/flow-checks.ts: if (basis?.kind !== 'flow') return null": [
    1,
    '工作流的任务才核运行、步骤和上游',
  ],
  "hub/src/ledger/chat-checks.ts: const chatBasis = (basis: TaskBasis | undefined) => (basis?.kind === 'chat' ? basis : null)":
    [1, '核从对话起的任务和那几句对得上'],
  'hub/src/ledger/basis-checks.ts: switch (basis.kind) {': [1, '哪种来源该由谁写入'],
  'hub/src/ledger/store.ts: const LAST_CLAIMANT_IF_BASIS = `CASE WHEN t.basis_kind IS NULL THEN NULL ELSE ${LAST_CLAIMANT} END`':
    [1, '没有来源的不查最近领取人'],
  "hub/src/ledger/store.ts: const NOT_HOLDER_ONLY = `t.basis_kind IS NULL OR t.basis_kind NOT IN (${HOLDER_KINDS.map((k) => `'${k}'`).join(', ')})`":
    [1, 'canSeeTask、canUnboundSeeTask 的 SQL 写法，种类由 basisRules 算出'],
  'hub/src/ledger/store.ts: SELECT e.type,e.task_id,MAX(e.seq) AS seq,t.basis_kind AS kind FROM events e JOIN tasks t ON t.id=e.task_id':
    [1, '日报记下算进了哪几种来源'],
  'hub/src/ledger/unbound.ts: const kind = task?.basis?.kind': [
    1,
    '日报记下算进了哪几种来源，能不能看由 basisRules 定',
  ],
  "hub/src/chat/service.ts: basis?.kind === 'chat' &&": [1, '转成任务同号再来，和上次比内容'],
  "hub/src/ledger/store.ts: e.payload.basis?.kind === 'chat' &&": [
    1,
    'bot 自己起、同一批就领走的不带叫醒计划',
  ],
  'hub/src/ledger/store.ts: CASE WHEN t.basis_kind IS NULL THEN NULL ELSE': [
    1,
    '没有来源的不查建单事件',
  ],
  'hub/src/ledger/store.ts: t.basis_kind, ${LAST_CLAIMANT_IF_BASIS} AS last_claimant,': [
    1,
    '取出来交给 visibilityTask',
  ],
  "hub/src/ui/board-routes.tsx: ...(task.basis?.kind === 'relayed'": [1, '看板卡片写明是谁转述的'],
  "hub/src/ui/task-views.tsx: {task.basis?.kind === 'relayed' ? (": [1, '任务页写明是谁转述的'],
  "hub/src/ui/chat-views.tsx: {task.basis?.kind === 'relayed' ? (": [
    1,
    '对话里的卡片写明是谁转述的',
  ],
  "hub/src/ui/chat-shown.ts: if (!o.external || task.basis?.kind !== 'chat') return null": [
    1,
    '从对话里起、带外部内容的，标题写固定说法',
  ],
  "hub/src/ui/task-about-view.tsx: if (basis?.kind === 'chat')": [1, '任务页给出原对话的链接'],
  "hub/src/flows/basis.ts: ): Extract<TaskBasis, { kind: 'flow' }> | null => (task?.basis?.kind === 'flow' ? task.basis : null)":
    [1, '收发格式、推进、收件箱、通知要认工作流的任务，都从这里取'],
}

/** 名字就写明是来源的：`basis`、`flowBasis`、`basis_json`。 */
const BASIS_NAME = /basis(_?json)?$/i
/** 名字就写明是来源种类的：`basis_kind`、`basisKind`。 */
const KIND_NAME = /^basis_?kind$/i
/** 文字（主要是 SQL）里的写法。 */
const IN_TEXT = /\bbasis\w*\s*\.\s*kind\b|\bbasis_?kind\b/gi

/** 读来源种类的那几行，一行只算一次。 */
function readsOf(text: string, fileName = 'x.tsx'): string[] {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true)
  // 只绑定这一个文件里的名字，好按作用域找同一个变量；不查类型，也不读别的文件。
  const options: ts.CompilerOptions = {
    noLib: true,
    noResolve: true,
    types: [],
    jsx: ts.JsxEmit.Preserve,
  }
  const checker = ts
    .createProgram([fileName], options, {
      getSourceFile: (f) => (f === fileName ? source : undefined),
      getDefaultLibFileName: () => 'lib.d.ts',
      writeFile: () => {},
      getCurrentDirectory: () => '',
      getCanonicalFileName: (f) => f,
      useCaseSensitiveFileNames: () => true,
      getNewLine: () => '\n',
      fileExists: (f) => f === fileName,
      readFile: () => undefined,
    })
    .getTypeChecker()

  const aliases = new Set<ts.Symbol>()
  const hits = new Set<number>()
  const hit = (pos: number) => hits.add(source.getLineAndCharacterOfPosition(pos).line)
  const visit = (node: ts.Node, each: (n: ts.Node) => void) => {
    each(node)
    ts.forEachChild(node, (n) => visit(n, each))
  }
  const symbolOf = (id: ts.Identifier) =>
    ts.isShorthandPropertyAssignment(id.parent)
      ? checker.getShorthandAssignmentValueSymbol(id.parent)
      : checker.getSymbolAtLocation(id)
  /** 属性名：`a`、`'a'`、`['a']` 都一样；算出来的返回 undefined。 */
  const nameOf = (n: ts.Node | undefined): string | undefined => {
    if (n === undefined) return undefined
    if (ts.isComputedPropertyName(n)) return nameOf(n.expression)
    return ts.isIdentifier(n) || ts.isStringLiteralLike(n) ? n.text : undefined
  }

  /** 这个表达式的值是不是来源。 */
  const isBasis = (e: ts.Node): boolean => {
    if (
      ts.isParenthesizedExpression(e) ||
      ts.isNonNullExpression(e) ||
      ts.isAsExpression(e) ||
      ts.isSatisfiesExpression(e) ||
      ts.isTypeAssertionExpression(e) ||
      ts.isAwaitExpression(e)
    )
      return isBasis(e.expression)
    if (ts.isIdentifier(e)) {
      const symbol = symbolOf(e)
      return BASIS_NAME.test(e.text) || (symbol !== undefined && aliases.has(symbol))
    }
    if (ts.isPropertyAccessExpression(e)) return BASIS_NAME.test(e.name.text)
    if (ts.isElementAccessExpression(e)) return BASIS_NAME.test(nameOf(e.argumentExpression) ?? '')
    if (ts.isConditionalExpression(e)) return isBasis(e.whenTrue) || isBasis(e.whenFalse)
    if (ts.isBinaryExpression(e)) {
      const op = e.operatorToken.kind
      if (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.EqualsToken)
        return isBasis(e.right)
      return (
        (op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.BarBarToken) &&
        (isBasis(e.left) || isBasis(e.right))
      )
    }
    // `{ ...basis }` 是换了个壳的来源；`JSON.parse(x.basis_json)`、`currentBasis(…)` 给出来源。
    if (ts.isObjectLiteralExpression(e))
      return e.properties.some((p) => ts.isSpreadAssignment(p) && isBasis(p.expression))
    if (ts.isCallExpression(e))
      return (
        isBasis(e.expression) ||
        (/\bparse$/.test(e.expression.getText()) && e.arguments.some(isBasis))
      )
    return false
  }
  const addAlias = (id: ts.Node): boolean => {
    if (!ts.isIdentifier(id)) return false
    const symbol = symbolOf(id)
    if (symbol === undefined || aliases.has(symbol)) return false
    aliases.add(symbol)
    return true
  }

  /** 解构（声明、参数、赋值三种写法）：`basis` 是正在拆的这一层是不是来源。返回有没有认出新的别名。 */
  const unpack = (pattern: ts.Node, basis: boolean): boolean => {
    const parts: { key: string | undefined; target: ts.Node; rest: boolean; at: ts.Node }[] = []
    if (ts.isObjectBindingPattern(pattern))
      for (const el of pattern.elements)
        parts.push({
          key: nameOf(el.propertyName ?? el.name),
          target: el.name,
          rest: el.dotDotDotToken !== undefined,
          at: el.propertyName ?? el.name,
        })
    else if (ts.isObjectLiteralExpression(pattern))
      for (const p of pattern.properties) {
        if (ts.isSpreadAssignment(p))
          parts.push({ key: undefined, target: p.expression, rest: true, at: p })
        else if (ts.isShorthandPropertyAssignment(p))
          parts.push({ key: p.name.text, target: p.name, rest: false, at: p.name })
        else if (ts.isPropertyAssignment(p)) {
          const to = p.initializer
          // `{ kind: k = 'x' }` 的默认值不算目标。
          const target = ts.isBinaryExpression(to) ? to.left : to
          parts.push({ key: nameOf(p.name), target, rest: false, at: p.name })
        }
      }
    else return basis && addAlias(pattern)
    let grew = false
    for (const p of parts) {
      if (basis && p.key === 'kind' && !p.rest) hit(p.at.getStart())
      if (unpack(p.target, p.rest ? basis : BASIS_NAME.test(p.key ?? ''))) grew = true
    }
    return grew
  }
  const typedBasis = (t: ts.TypeNode | undefined): boolean =>
    t !== undefined && /\bTaskBasis\b(?!\s*\[)/.test(t.getText())

  // 别名可以一个传一个，认到不再有新的为止。
  for (let grew = true; grew; ) {
    grew = false
    visit(source, (n) => {
      if (ts.isVariableDeclaration(n) || ts.isParameter(n)) {
        const basis = typedBasis(n.type) || (n.initializer !== undefined && isBasis(n.initializer))
        if (unpack(n.name, basis)) grew = true
      } else if (
        ts.isBinaryExpression(n) &&
        n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        unpack(n.left, isBasis(n.right))
      )
        grew = true
    })
  }

  visit(source, (n) => {
    if (ts.isPropertyAccessExpression(n)) {
      if (n.name.text === 'kind' && isBasis(n.expression)) hit(n.name.getStart())
    } else if (ts.isElementAccessExpression(n)) {
      // 键是变量时看不出取的是不是种类，也要登记。
      const key = nameOf(n.argumentExpression)
      const known = ts.isStringLiteralLike(n.argumentExpression)
      if ((key === 'kind' || !known) && isBasis(n.expression)) hit(n.argumentExpression.getStart())
    }
    if (ts.isIdentifier(n) && KIND_NAME.test(n.text)) hit(n.getStart())
    if (ts.isStringLiteralLike(n) || ts.isTemplateLiteralToken(n))
      for (const m of n.getText().matchAll(IN_TEXT)) hit(n.getStart() + m.index)
  })
  const lines = text.split('\n')
  return [...hits].sort((a, b) => a - b).map((i) => (lines[i] ?? '').trim())
}

const found = new Map<string, number>()
for (const pkg of readdirSync(PACKAGES)) {
  const src = join(PACKAGES, pkg, 'src')
  let files: string[]
  try {
    files = readdirSync(src, { recursive: true }) as string[]
  } catch {
    continue
  }
  for (const f of files) {
    const name = `${pkg}/src/${f}`
    if (!/\.tsx?$/.test(f) || name === HOME) continue
    const text = readFileSync(join(src, f), 'utf8')
    if (!/basis/i.test(text)) continue
    for (const line of readsOf(text, name))
      found.set(`${name}: ${line}`, (found.get(`${name}: ${line}`) ?? 0) + 1)
  }
}

/** 和登记的对不上的：没登记的、比登记的多的、登记了却找不到那么多的。 */
const mismatches = (actual: ReadonlyMap<string, number>): string[] =>
  [...new Set([...actual.keys(), ...Object.keys(USES)])].flatMap((line) => {
    const [now, want] = [actual.get(line) ?? 0, USES[line]?.[0] ?? 0]
    return now === want ? [] : [`${line}\n  登记了 ${want} 行，现在有 ${now} 行`]
  })

test('读来源种类的地方都登记过，行数也对', () => {
  const wrong = mismatches(found)
  if (wrong.length > 0) throw new Error(`${wrong.join('\n')}\n${FIX}`)
})

test('把登记过的一行再抄一遍也报', () => {
  const [line] = Object.keys(USES) as [string]
  expect(mismatches(new Map(found).set(line, 2))).toEqual([`${line}\n  登记了 1 行，现在有 2 行`])
  expect(readsOf('f(task.basis.kind)\nf(task.basis.kind)')).toHaveLength(2)
})

test.each([
  ["if (task.basis?.kind === 'flow') return null", 1],
  ["const mine = basis.kind === 'chat'", 1],
  ['switch (created.payload.basis!.kind) {}', 1],
  ["where.push(`t.basis_kind IN ('chat', 'flow')`)", 1],
  ["db.get(`SELECT 1\n  WHERE json_extract(p, '$.basis.kind') = ?`)", 1],
  ["const basisKind = 'flow'", 1],
  // 元素访问；键是变量的也算。
  ["if (task.basis?.['kind'] === 'flow') f()", 1],
  ["if (task['basis']['kind'] === 'flow') f()", 1],
  ['f(task.basis[key])', 1],
  // 别名。
  ["const b = task.basis; if (b?.kind === 'flow') requireKey()", 1],
  ["const a = task.basis ?? null\nconst b = a\nif (b?.kind === 'flow') f()", 1],
  ["let b\nb = task.basis\nif (b.kind === 'flow') f()", 1],
  ["const b = JSON.parse(row.basis_json)\nif (b.kind === 'flow') f()", 1],
  ["const { basis: b } = task\nif (b.kind === 'flow') f()", 1],
  ["const { step, ...rest } = task.basis\nif (rest.kind === 'flow') f()", 1],
  ["function g(b: TaskBasis | null) { return b?.kind === 'flow' }", 1],
  // 解构。
  ['const { kind } = task.basis', 1],
  ['const { kind: k } = task.basis', 1],
  ["const { 'kind': k } = task.basis", 1],
  ['const {basis: {kind}} = task', 1],
  ['const { payload: { basis: { kind: k } } } = event', 1],
  ['const g = ({ basis: { kind } }) => kind', 1],
  ['let kind\n;({ kind } = task.basis)', 1],
  ['let k\n;({ basis: { kind: k } } = task)', 1],
  // 跨行、加括号、断言。
  ["if (task.basis\n  ?.kind === 'flow') f()", 1],
  ["if ((task.basis as Flow).kind === 'flow') f()", 1],
] as const)('认得出：%s', (text, times) => {
  expect(readsOf(text)).toHaveLength(times)
})

test.each([
  "if (caller.kind === 'role') return null",
  "f({ basis: 'reported' })",
  'import { type TaskBasisKind } from "@raindown/core"',
  '// 看 basis.kind',
  'const { kind } = caller',
  'const { basis } = task\nconst { kind } = caller',
  'f(task.basis.round, task.basis?.inputs)',
  // 另一个作用域里的同名变量不是别名。
  '{ const b = task.basis; f(b) }\n{ const b = caller; f(b.kind) }',
])('不误认：%s', (text) => {
  expect(readsOf(text)).toEqual([])
})
