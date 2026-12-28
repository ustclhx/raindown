import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { STAGE_EVENTS } from '../src/ledger/store.ts'

/**
 * 看板、导航数数时只从账本取 `STAGE_EVENTS` 这几种事件。算阶段的几个函数认了哪种事件，就要在里面；漏了，阶段会悄悄算错。
 */

const PACKAGES = join(import.meta.dir, '..', '..')
const READERS: Readonly<Record<string, readonly string[]>> = {
  'core/src/ledger/stage.ts': ['pickupOverdueInRound', 'taskStageNote', 'awaitOverdueText'],
  'core/src/ledger/basis.ts': ['taskRev'],
  'hub/src/ledger/approvals.ts': ['voids', 'approvalsOf'],
  'hub/src/delivery/approval.ts': ['submittedVerdict', 'actsVerdict', 'usedThen', 'verdictBy'],
}

/** 这几个函数里写到的事件种类。 */
function eventsNamed(source: string, names: readonly string[]): string[] {
  const out = new Set<string>()
  const left = new Set(names)
  const strings = (n: ts.Node) => {
    if (ts.isStringLiteral(n) && n.text.startsWith('task.')) out.add(n.text)
    ts.forEachChild(n, strings)
  }
  const visit = (n: ts.Node) => {
    if (
      (ts.isFunctionDeclaration(n) || ts.isVariableDeclaration(n)) &&
      n.name !== undefined &&
      ts.isIdentifier(n.name) &&
      left.delete(n.name.text)
    )
      strings(n)
    ts.forEachChild(n, visit)
  }
  visit(ts.createSourceFile('x.ts', source, ts.ScriptTarget.Latest, true))
  if (left.size > 0) throw new Error(`找不到 ${[...left].join('、')}：改了名字就一起改 READERS`)
  return [...out]
}

test('算阶段要看的事件都取得到；新认一种没加的会失败', () => {
  const named = Object.entries(READERS).flatMap(([file, names]) =>
    eventsNamed(readFileSync(join(PACKAGES, file), 'utf8'), names),
  )
  const known: readonly string[] = STAGE_EVENTS
  // 等它来取的几种不写名字，认的是载荷里的 `await_pickup`。
  const awaits = ['task.unblocked', 'task.returned', 'task.handed_off']
  expect([...named, ...awaits].filter((t) => !known.includes(t))).toEqual([])
  expect(known.filter((t) => ![...named, ...awaits].includes(t))).toEqual([])
  expect(eventsNamed("const voids = (e) => e.type === 'task.new'", ['voids'])).toEqual(['task.new'])
})
