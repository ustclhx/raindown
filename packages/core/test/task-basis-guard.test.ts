import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 按来源定的五件事（谁看得到、看不看得到前一个人的、要不要必带重发号、旧领取号能不能接着用、在哪里办）
 * 只在 `basisRules` 里写（task-basis "按来源定的规矩只写一处"）。源码里读来源种类的每一处都要在这里登记，
 * 写明它用来做什么。
 */

const PACKAGES = join(import.meta.dir, '..', '..')
const HOME = 'core/src/ledger/basis.ts'
const FIX =
  '谁看得到、看不看得到前一个人的、要不要带重发号、旧领取号能不能用、在哪里办，改用 basisRules(种类) 的对应一项（packages/core/src/ledger/basis.ts）；是别的用途就在 packages/core/test/task-basis-guard.test.ts 的 USES 里登记这一行并写明用途'

/** 这几种写法都算在读来源的种类。 */
const READS = [
  /basis\w*['"\]]*\s*[?!]?\.\s*kind\b/i,
  /\bbasis_?kind\b/i,
  /\{[^{}]*\bkind\b[^{}]*\}\s*=\s*[\w.?!()]*basis\b/i,
]

/** `文件: 那一行` → 用来做什么。 */
const USES: Readonly<Record<string, string>> = {
  'core/src/principals/visibility.ts: basis_kind: TaskBasisKind | null': '判定字段的来处',
  "core/src/principals/visibility.ts: ...(basisRules(src.basis_kind).audience === 'holder'":
    '交给 basisRules',
  'core/src/principals/visibility.ts: basis_kind: task.basis?.kind ?? null,': '取出来交给上一行',
  "hub/src/ledger/store.ts: (SELECT json_extract(e.payload_json, '$.basis.kind') FROM events e WHERE e.seq = t.created_seq) AS basis_kind,":
    '取出来交给 visibilityTask',
}

/** 读了来源种类的行；类型名和引入不算。 */
const readsOf = (text: string): string[] =>
  text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => !/^(\*|\/\/|\/\*|import\b)/.test(l))
    .filter((l) => READS.some((re) => re.test(l.replaceAll('TaskBasisKind', ''))))

const found = readdirSync(PACKAGES).flatMap((pkg) => {
  const src = join(PACKAGES, pkg, 'src')
  let files: string[]
  try {
    files = readdirSync(src, { recursive: true }) as string[]
  } catch {
    return []
  }
  return files
    .filter((f) => /\.tsx?$/.test(f))
    .map((f) => ({ name: `${pkg}/src/${f}`, path: join(src, f) }))
    .filter((f) => f.name !== HOME)
    .flatMap((f) => readsOf(readFileSync(f.path, 'utf8')).map((line) => `${f.name}: ${line}`))
})

test('读来源种类的地方都登记过', () => {
  const extra = found.filter((f) => !Object.hasOwn(USES, f))
  if (extra.length > 0) throw new Error(`${extra.join('\n')}\n${FIX}`)
  expect(Object.keys(USES).filter((u) => !found.includes(u))).toEqual([])
})

test('认得出另写一遍的写法，不误认别的 kind', () => {
  for (const line of [
    "if (task.basis?.kind === 'flow') return null",
    "const mine = basis.kind === 'chat'",
    'switch (created.payload.basis!.kind) {',
    'const { kind } = task.basis',
    "where.push(`t.basis_kind IN ('chat', 'flow')`)",
    "const basisKind = 'flow'",
  ])
    expect([line, readsOf(line).length]).toEqual([line, 1])
  for (const line of [
    "if (caller.kind === 'role') return null",
    "basis: 'reported',",
    'import { type TaskBasisKind } from "@raindown/core"',
    '// 看 basis.kind',
  ])
    expect([line, readsOf(line).length]).toEqual([line, 0])
})
