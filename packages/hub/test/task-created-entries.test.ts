import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import ts from 'typescript'

/**
 * 建单入口登记（add-reviewed-knowledge 第 5 节）：写 `task.created` 的每一处都要在这里登记，说明它建的是哪种任务、
 * 怎么带 `knowledge`。交付任务（本人、角色 `task_create`、批准建议、数据、定时、审查六条入口都经下面两处）必须在
 * 同步写段之前 `await` 知识快照、用 `taskKnowledgeOf` 构造并写进 `knowledge`；试单不带。
 * 账本写入收口（`taskKnowledgeWriteProblem`）在运行时再拦一次。
 */

const ROOT = join(import.meta.dir, '..', '..')
const SCAN = ['hub/src', 'core/src', 'cli/src', 'mcp/src']

/** 文件 → 处数与它必须带的写法（交付任务）或说明（不带的原因）。 */
const REGISTERED: Record<string, { count: number; must?: string; why: string }> = {
  'hub/src/delivery/service.ts': {
    count: 1,
    must: 'knowledge: fixed.data',
    why: '交付服务：本人建、角色 task_create、批准任务建议',
  },
  'hub/src/delivery/hub-task.ts': {
    count: 1,
    must: 'knowledge: i.knowledge',
    why: '中枢开单：数据、定时、审查（HubTaskInput.knowledge 必填）',
  },
  'hub/src/chat/new-task.ts': {
    count: 1,
    must: 'knowledge: fixed.data',
    why: '从对话起的：使用者转成任务、bot 自己起，总入口派活也用它',
  },
  'hub/src/principals/trial.ts': { count: 1, why: '试单：不带 knowledge' },
  'hub/src/ui/role-routes.tsx': {
    count: 1,
    must: 'knowledge: UNAVAILABLE_KNOWLEDGE',
    why: '角色页的样例说明：只写进内存里的临时账本',
  },
}

const FIX =
  '新增建单入口时：交付任务在同步写段之前 await KnowledgeSnapshots.take()，在同步段里用 taskKnowledgeOf 构造并写进 ' +
  'payload.knowledge（中枢开单改用 hubTaskCreated 并传 knowledge）；试单不带。然后在 ' +
  'hub/test/task-created-entries.test.ts 的 REGISTERED 里登记这一处'

function files(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...files(p))
    else if (/\.tsx?$/.test(name)) out.push(p)
  }
  return out
}

// 只统计带载荷的对象，排除类型和只含 type 的叫醒提示。跟随局部常量、简写和包装函数。
function sites(file: string, text: string) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const values = new Map<string, ts.Expression>()
  const hits: string[] = []
  function walk(n: ts.Node) {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer)
      values.set(n.name.text, n.initializer)
    if (ts.isObjectLiteralExpression(n)) {
      let type: ts.Expression | undefined
      let payload: ts.Expression | undefined
      for (const p of n.properties) {
        if (!ts.isPropertyAssignment(p) && !ts.isShorthandPropertyAssignment(p)) continue
        const value = ts.isPropertyAssignment(p) ? p.initializer : p.name
        if (p.name.getText(source).replace(/['"]/g, '') === 'type') type = value
        if (p.name.getText(source).replace(/['"]/g, '') === 'payload') payload = value
      }
      const seen = new Set<ts.Expression>()
      while (type && !seen.has(type)) {
        seen.add(type)
        if (ts.isAsExpression(type) || ts.isParenthesizedExpression(type)) type = type.expression
        else if (ts.isIdentifier(type)) type = values.get(type.text)
        else break
      }
      if (
        type &&
        ts.isStringLiteralLike(type) &&
        type.text === 'task.created' &&
        (payload || n.properties.some(ts.isSpreadAssignment))
      ) {
        const k =
          payload && ts.isObjectLiteralExpression(payload)
            ? payload.properties.find(
                (p) => ts.isPropertyAssignment(p) && p.name.getText(source) === 'knowledge',
              )
            : undefined
        hits.push(k?.getText(source) ?? '')
      }
    }
    ts.forEachChild(n, walk)
  }
  walk(source)
  return hits
}
test('登记能识别单行、别名和包装函数，其他对象的 knowledge 不算', () => {
  expect(
    sites(
      'extra.ts',
      `const type = "task.created" as const; const other={knowledge:fixed.data}; function extra(payload:unknown){return {type,payload}}; send({type:'task.created', ...input})`,
    ),
  ).toEqual(['', ''])
})

describe('建单入口都带 knowledge', () => {
  test('写 task.created 的每一处都已登记；交付任务的入口带 knowledge', () => {
    const found: Record<string, number> = {}
    const problems: string[] = []
    for (const dir of SCAN) {
      for (const file of files(join(ROOT, dir))) {
        const text = readFileSync(file, 'utf8')
        // 三个中枢入口共用同一处事件构造。新调用或转交函数引用也要登记。
        const name = relative(ROOT, file)
        if (text.includes('hubTaskCreated') || name === 'hub/src/automation/index.ts') {
          const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
          let calls = 0
          function visit(n: ts.Node) {
            if (
              ts.isIdentifier(n) &&
              n.text === 'hubTaskCreated' &&
              !ts.isImportSpecifier(n.parent) &&
              !ts.isFunctionDeclaration(n.parent)
            ) {
              if (!ts.isCallExpression(n.parent) || n.parent.expression !== n)
                problems.push(`${name} 转交了 hubTaskCreated。${FIX}`)
              calls++
            }
            ts.forEachChild(n, visit)
          }
          visit(source)
          if (calls !== (name === 'hub/src/automation/index.ts' ? 3 : 0))
            problems.push(`${name} 的中枢开单入口变了。${FIX}`)
        }
        if (!text.includes('task.created')) continue
        const hits = sites(file, text)
        const n = hits.length
        const must = REGISTERED[relative(ROOT, file)]?.must
        if (must && hits.some((k) => k !== must)) problems.push(`${file} 建单缺少 ${must}。${FIX}`)
        if (n > 0) found[relative(ROOT, file)] = n
      }
    }
    for (const [file, n] of Object.entries(found)) {
      const reg = REGISTERED[file]
      if (!reg) problems.push(`${file} 写了 ${n} 处 task.created，没有登记。${FIX}`)
      else if (reg.count !== n)
        problems.push(`${file} 写了 ${n} 处 task.created，登记的是 ${reg.count}。${FIX}`)
    }
    for (const file of Object.keys(REGISTERED)) {
      if (!(file in found)) problems.push(`${file} 已经不写 task.created，请把它从登记里删掉`)
    }
    expect(problems).toEqual([])
  })
})
