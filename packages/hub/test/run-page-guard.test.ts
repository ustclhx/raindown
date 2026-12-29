import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { TASK_EVENT_RULES } from '@raindown/core'
import ts from 'typescript'

/**
 * 每个能改任务状态的入口都先问 `runPageOnly`（add-task-sharing-rules D2）：在中枢源码里找写任务状态事件的函数，
 * 函数自己、或它在同一个文件里调用的函数要问过；不用问的在这里登记原因。新加一个入口忘了问，这里就报。
 */

const SRC = join(import.meta.dir, '..', 'src')
const FIX =
  '使用者能走到的入口：写账本之前先 `const elsewhere = runPageOnly(task); if (elsewhere) return elsewhere`（packages/hub/src/delivery/run-page.ts）；中枢自己写的、角色做自己手上那张的，在 packages/hub/test/run-page-guard.test.ts 的 EXEMPT 里登记原因'

/** 会改状态的任务事件；建单另有守卫（`task-created-entries.test.ts`）。 */
const CHANGES = new Set(
  Object.entries(TASK_EVENT_RULES).flatMap(([type, t]) =>
    t.to === 'unchanged' || type === 'task.created' ? [] : [type],
  ),
)

/** `文件: 函数` → 为什么不用问。 */
const EXEMPT: Readonly<Record<string, string>> = {
  'ledger/tasks.ts: replyTask': '回答 bot 的提问，工作流的任务照样在这里回答',
  'ledger/store.ts: rowToEvent（认不出写的是哪种事件）': '从库里读出一条事件，不写',
  'principals/trial.ts: finishDraft': '试单没有来源',
  'chat/new-task.ts: takeOwn': 'bot 给自己接的那张，同一批里刚建、当场领走',
  'chat/route-actions.ts: createRoute': '总入口停它自己从对话里派的，工作流的它选不到',
  'delivery/evidence.ts: ensure': '中枢查完了自动完成',
  'delivery/expiry.ts: writeClaimExpiry': '中枢写的到期',
  'delivery/norm-review.ts: afterReview':
    '规范复核都核完了，中枢完成或退回原任务；工作流不带要由角色核的规范',
  'delivery/norm-review.ts: lapseReview': '中枢收掉到时间的规范复核',
  'delivery/norm-review.ts: dropReviews': '原任务处理了，中枢收掉它没结束的规范复核',
  'delivery/service.ts: report': '做这张的人上报',
  'delivery/service.ts: askApproval': '做这张的人申请点头；工作流的任务只读，不收',
  'delivery/service.ts: takeTask': '角色来领；本人直接领在 claimTask 里问',
  'delivery/service.ts: reopenDone': '只由退回调用，退回已经问过',
  'delivery/service.ts: reviewCloseDrafts': '审查任务交了自动结束，它没有来源',
  'delivery/service.ts: trialFinishDrafts': '试单没有来源',
  'flows/apply-moves.ts: flowDrafts（认不出写的是哪种事件）': '中枢照算法推进工作流',
  'flows/apply-moves.ts: swapDraft': '就是运行页上的换人',
  'flows/service.ts: stopLegacy': '就是运行页上的停掉，升级前开始的',
}

type Fn = ts.FunctionDeclaration | ts.MethodDeclaration | ts.ArrowFunction | ts.FunctionExpression
const isFn = (n: ts.Node): n is Fn =>
  ts.isFunctionDeclaration(n) ||
  ts.isMethodDeclaration(n) ||
  ts.isArrowFunction(n) ||
  ts.isFunctionExpression(n)
const nameOf = (f: Fn): string | null => {
  if (f.name !== undefined && ts.isIdentifier(f.name)) return f.name.text
  const p = f.parent
  return (ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p)) && ts.isIdentifier(p.name)
    ? p.name.text
    : null
}

/** 写状态事件、又没问过的函数；事件类型认不出的也列出来，要人登记。工厂函数（`create…`）只是装东西的壳，不算。 */
function unasked(text: string, file = 'x.ts'): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const calls = new Map<string, Set<string>>()
  const writers = new Set<string>()
  const unclear = new Set<string>()
  /** 同一个文件里 `const 名字 = …` 的值；同名的都算上。 */
  const consts = new Map<string, ts.Expression[]>()
  const collect = (n: ts.Node) => {
    if (
      ts.isVariableDeclaration(n) &&
      ts.isIdentifier(n.name) &&
      n.initializer !== undefined &&
      (ts.getCombinedNodeFlags(n) & ts.NodeFlags.Const) !== 0
    )
      consts.set(n.name.text, [...(consts.get(n.name.text) ?? []), n.initializer])
    ts.forEachChild(n, collect)
  }
  collect(source)
  /** 可能是哪几种字面值；算不出来的是 null。 */
  const literalsOf = (e: ts.Node, seen: readonly string[] = []): (string | null)[] => {
    if (ts.isStringLiteralLike(e)) return [e.text]
    if (ts.isAsExpression(e) || ts.isParenthesizedExpression(e) || ts.isSatisfiesExpression(e))
      return literalsOf(e.expression, seen)
    if (ts.isConditionalExpression(e))
      return [...literalsOf(e.whenTrue, seen), ...literalsOf(e.whenFalse, seen)]
    if (ts.isIdentifier(e) && !seen.includes(e.text) && consts.has(e.text))
      return (consts.get(e.text) ?? []).flatMap((v) => literalsOf(v, [...seen, e.text]))
    return [null]
  }
  /** 最外面那个有名字、不是工厂的函数。 */
  const owner = (n: ts.Node): string | null => {
    let found: string | null = null
    for (let p: ts.Node | undefined = n; p !== undefined; p = p.parent) {
      if (!isFn(p)) continue
      const name = nameOf(p)
      if (name !== null && !/^create[A-Z].*(Service|Reactor|Automation|Runtime)$/.test(name))
        found = name
    }
    return found
  }
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n)) {
      const callee = ts.isPropertyAccessExpression(n.expression) ? n.expression.name : n.expression
      const from = owner(n)
      if (from !== null && ts.isIdentifier(callee))
        calls.set(from, (calls.get(from) ?? new Set()).add(callee.text))
    }
    // 带载荷的事件草稿；只含 type 的（叫醒计划的提示、类型）不算。
    if (
      ts.isObjectLiteralExpression(n) &&
      n.properties.some((p) => p.name?.getText(source) === 'payload')
    ) {
      const type = n.properties.find((p) => p.name?.getText(source) === 'type')
      const value =
        type === undefined
          ? undefined
          : ts.isPropertyAssignment(type)
            ? type.initializer
            : ts.isShorthandPropertyAssignment(type)
              ? type.name
              : undefined
      if (value !== undefined) {
        const types = literalsOf(value)
        const by = owner(n) ?? '（文件顶层）'
        if (types.some((t) => t !== null && CHANGES.has(t))) writers.add(by)
        else if (types.includes(null)) unclear.add(`${by}（认不出写的是哪种事件）`)
      }
    }
    ts.forEachChild(n, visit)
  }
  visit(source)
  const asks = (fn: string, seen = new Set<string>()): boolean => {
    if (seen.has(fn)) return false
    seen.add(fn)
    const called = calls.get(fn) ?? new Set()
    return called.has('runPageOnly') || [...called].some((c) => asks(c, seen))
  }
  return [...[...writers].filter((w) => !asks(w)), ...unclear].sort()
}

test('改任务状态的每个入口都先问归不归运行页管，或者登记了不用问的原因', () => {
  const found = (readdirSync(SRC, { recursive: true }) as string[])
    .filter((f) => /\.tsx?$/.test(f))
    .flatMap((f) => unasked(readFileSync(join(SRC, f), 'utf8'), f).map((fn) => `${f}: ${fn}`))
  const extra = found.filter((f) => !(f in EXEMPT))
  const gone = Object.keys(EXEMPT).filter((f) => !found.includes(f))
  if (extra.length > 0) throw new Error(`${extra.join('\n')}\n没有问归不归运行页管。${FIX}`)
  expect(gone).toEqual([])
})

const write = "ledger.append({ type: 'task.cancelled', task_id: id, payload: {} })"
test.each([
  [`function stop(id) { ${write} }`, ['stop']],
  [`function createTaskService(o) { return { stop(id) { ${write} } } }`, ['stop']],
  [`const stop = (id) => { tx(() => { ${write} }) }`, ['stop']],
  [`function stop(id) { const no = runPageOnly(task); if (no) return no; ${write} }`, []],
  [`function look() { return runPageOnly(task) }\nfunction stop(id) { look(); ${write} }`, []],
  [`function a() { return runPageOnly(t) }\nfunction b() { ${write} }`, ['b']],
  ["function s() { return { type: ok ? 'task.returned' : 'task.accepted', payload } }", ['s']],
  ["function s() { return { type: 'task.checked', payload } }", []],
  ["function s() { const type = 'task.cancelled' as const; add({ type, payload }) }", ['s']],
  ["const T = 'task.failed'\nfunction s() { add({ type: T, payload }) }", ['s']],
  ["const type = 'task.checked'\nfunction s() { add({ type, payload }) }", []],
  ['function s(type) { add({ type, payload }) }', ['s（认不出写的是哪种事件）']],
  ["function s() { return planWake({ type: 'task.requeued' }, a) }", []],
] as const)('认得出：%s', (text, names) => {
  expect(unasked(text)).toEqual([...names])
})
