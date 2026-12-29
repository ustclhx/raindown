import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { TASK_EVENT_RULES } from '@raindown/core'
import ts from 'typescript'

/**
 * 能让任务变成完成的入口，逐个登记（add-conversation D12）。写明怎样保证"要看着原因签的，没在网页上看过不能完成"。
 * 都要登记：写"完成"那几种事件的地方、碰签收方法的地方、说"旁边写着原因"的地方。
 */

const ROOT = join(import.meta.dir, '..', '..')
const SCAN = ['hub/src', 'core/src', 'cli/src', 'mcp/src']
/** 写下去任务就完成的事件；后两种的去向由载荷算，也算进来。 */
const DONE = ['task.accepted', 'task.auto_accepted', 'task.auto_closed', 'task.trial_finished']
/** 替使用者签收的服务方法。 */
const SIGNS = ['acceptTask', 'applyPlatformSignOff']

const REGISTERED: Readonly<Record<string, readonly [count: number, why: string]>> = {
  'hub/src/delivery/service.ts task.accepted': [
    2,
    'acceptTask：不是写着原因的网页表单来的，web_only 一律 use_task_page；平台签收：signOffQuestion 先排除 web_only，账本再核一次',
  ],
  'hub/src/delivery/service.ts task.auto_accepted': [
    1,
    '交结果当场完成：actsVerdict 要使用者看的不走这里',
  ],
  'hub/src/delivery/evidence.ts task.auto_accepted': [
    1,
    '等中枢查完再完成：按 submissionSettlement',
  ],
  'hub/src/delivery/norm-review.ts task.auto_accepted': [
    1,
    '规范都核过再完成：按 submissionSettlement',
  ],
  'hub/src/delivery/service.ts task.auto_closed': [2, '自动开的审查、规范复核：不收 did'],
  'hub/src/delivery/service.ts task.trial_finished': [1, '试一试：不收 did'],
  'hub/src/principals/trial.ts task.trial_finished': [1, '试一试：不收 did'],
  'hub/src/delivery/service.ts acceptTask': [3, '实现，和外面那层遮蔽'],
  'hub/src/delivery/service.ts applyPlatformSignOff': [3, '实现，和外面那层遮蔽'],
  'hub/src/delivery/routes.ts acceptTask': [1, '接口和命令行：不带 on_page，web_only 不收'],
  'hub/src/ui/task-routes.tsx acceptTask': [1, '任务页和看板详情的表单，旁边写着原因'],
  'hub/src/ui/task-routes.tsx on_page': [1, '任务页和看板详情：TaskReview 写着原因'],
  'hub/src/ui/chat-routes.tsx acceptTask': [1, '对话里的卡片，旁边写着原因'],
  'hub/src/ui/chat-routes.tsx on_page': [1, '对话里的卡片：Concerns 写着原因'],
  'hub/src/platform-signoff/service.ts applyPlatformSignOff': [1, '平台签收：web_only 不问也不收'],
}
const FIX =
  '新加能让任务完成的入口时：先确认 submissionSettlement(...).web_only 的结果在这里完成不了（使用者没看过原因），' +
  '再到 hub/test/task-done-entries.test.ts 的 REGISTERED 里写明靠什么挡住'

/** 属性名的值，加了引号、写在方括号里的也认得；算出来的认不出，为 null。 */
const nameOf = (n: ts.PropertyName | undefined): string | null => {
  if (n === undefined) return null
  const inner = ts.isComputedPropertyName(n) ? n.expression : n
  return ts.isIdentifier(n) || ts.isStringLiteralLike(inner) ? (inner as ts.Identifier).text : null
}

/** 一个文件里写完成事件、碰签收方法的次数；`case`、比较、列举不算。 */
function entries(name: string, text: string): Record<string, number> {
  const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true)
  const out: Record<string, number> = {}
  const hit = (what: string) => {
    out[what] = (out[what] ?? 0) + 1
  }
  /** 字面量是不是拿去当 `type` 的值，或先存进变量、当参数传走。 */
  const written = (n: ts.Node): boolean => {
    const p = n.parent
    if (
      ts.isConditionalExpression(p) ||
      ts.isAsExpression(p) ||
      ts.isParenthesizedExpression(p) ||
      ts.isSatisfiesExpression(p)
    )
      return written(p)
    if (ts.isPropertyAssignment(p)) return p.initializer === n && nameOf(p.name) === 'type'
    return ts.isVariableDeclaration(p)
  }
  /** 只含 `type`、没有载荷的是筛选条件和提示，不是写入。 */
  const draft = (n: ts.Node): boolean => {
    let at: ts.Node = n
    while (!ts.isObjectLiteralExpression(at) && at.parent) at = at.parent
    return (
      !ts.isObjectLiteralExpression(at) ||
      at.properties.some((p) => ts.isSpreadAssignment(p) || nameOf(p.name) === 'payload')
    )
  }
  const walk = (n: ts.Node) => {
    if (ts.isStringLiteralLike(n) && DONE.includes(n.text) && written(n) && draft(n)) hit(n.text)
    if (
      (ts.isIdentifier(n) || ts.isStringLiteralLike(n)) &&
      SIGNS.includes(n.text) &&
      !ts.isMethodSignature(n.parent) &&
      !ts.isPropertySignature(n.parent) &&
      !ts.isLiteralTypeNode(n.parent)
    )
      hit(n.text)
    if (ts.isObjectLiteralElementLike(n) && nameOf(n.name) === 'on_page') hit('on_page')
    ts.forEachChild(n, walk)
  }
  walk(source)
  return out
}

test('认得出直接写、二选一、先存变量、转交方法；不把筛选条件和 case 算进来', () => {
  expect(
    entries(
      'x.ts',
      `send({ type: ok ? 'task.accepted' : 'task.returned', payload })
       const type = 'task.auto_accepted' as const
       const sign = d['acceptTask']; run(d.acceptTask)
       if (e.type === 'task.accepted') {} switch (e.type) { case 'task.auto_closed': }
       find({ type: 'task.accepted' })`,
    ),
  ).toEqual({ 'task.accepted': 1, 'task.auto_accepted': 1, acceptTask: 2 })
})

test('属性名带引号、写在方括号里、简写的一样认得出', () => {
  expect(
    entries(
      'x.ts',
      `ledger.append({ 'type': 'task.accepted', task_id, workspace, payload }, opts)
       send({ ["type"]: 'task.auto_closed', "payload": {} })
       d.acceptTask(id, body, { 'on_page': true }); d.acceptTask(id, body, { on_page })
       find({ 'type': 'task.accepted' })`,
    ),
  ).toEqual({ 'task.accepted': 1, 'task.auto_closed': 1, acceptTask: 2, on_page: 2 })
})

test('去向写死是完成的事件都在名单里', () => {
  const done = Object.entries(TASK_EVENT_RULES).flatMap(([type, r]) =>
    r.to === 'done' ? type : [],
  )
  expect(done.filter((type) => !DONE.includes(type))).toEqual([])
})

test('能让任务完成的入口都登记过', () => {
  const found = new Map<string, number>()
  for (const dir of SCAN)
    for (const file of readdirSync(join(ROOT, dir), { recursive: true, encoding: 'utf8' })) {
      if (!/\.tsx?$/.test(file)) continue
      const name = `${dir}/${file}`
      for (const [what, n] of Object.entries(entries(name, readFileSync(join(ROOT, name), 'utf8'))))
        found.set(`${name} ${what}`, n)
    }
  const problems = [...found].flatMap(([at, n]) =>
    REGISTERED[at]?.[0] === n
      ? []
      : [`${at} 有 ${n} 处，登记的是 ${REGISTERED[at]?.[0] ?? 0}。${FIX}`],
  )
  for (const at of Object.keys(REGISTERED))
    if (!found.has(at)) problems.push(`${at} 已经没有了，请从登记里删掉`)
  expect(problems).toEqual([])
})
