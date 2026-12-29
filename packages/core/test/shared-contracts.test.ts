import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ts from 'typescript'
import {
  CAPABILITY_CLASS,
  checkAssignee,
  mergeProvenance,
  PROVENANCE_VIA_KINDS,
  permits,
  provenanceSchema,
  suggestionApprovedPayload,
  suggestionCreatedPayload,
  suggestionEffect,
  suggestionFingerprint,
  suggestionRejectedPayload,
  suggestionSupersededPayload,
} from '../src/index.ts'
import { PROVENANCE, VALID_PAYLOADS } from './fixtures/observation-events.ts'
import { oldTask as frozenTask, oldRole } from './shared-contracts.typetest.ts'

/**
 * 共用三项的验收（add-observations-and-triage 1A.10）：来源标记、建议、权限与下一个变更共用，只能加成员。
 *
 * - 类型：`shared-contracts.typetest.ts` 冻结已有成员、穷尽检查分派，由 `bun run typecheck` 检查；
 * - 这里：用编译器证明"改了已有成员的形状"会过不了类型检查、报错写明"只能加成员"，再用旧调用方的
 *   夹具与实际协议样例跑一遍运行时。
 */

const TYPETEST = join(import.meta.dir, 'shared-contracts.typetest.ts')
const roots: string[] = []
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true })
})

/** 编译一段引用守卫类型的代码，返回它自己的报错文字。 */
function compileErrors(source: string): string[] {
  const dir = mkdtempSync(join(tmpdir(), 'raindown-shared-contracts-'))
  roots.push(dir)
  const file = join(dir, 'violation.ts')
  writeFileSync(file, source)
  const program = ts.createProgram([file], {
    strict: true,
    noEmit: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowImportingTsExtensions: true,
    skipLibCheck: true,
    exactOptionalPropertyTypes: true,
    types: [],
  })
  const sf = program.getSourceFile(file)
  return program
    .getSemanticDiagnostics(sf)
    .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'))
}

describe('改已有成员的形状：类型检查失败，报错写明"只能加成员"', () => {
  const header = `import type { OnlyAddMembers, Same, FrozenTaskEffect, FrozenPermitTask, FrozenProvenance } from ${JSON.stringify(TYPETEST)}\n`

  test('建议效果、权限的任务投影、来源标记各改一处', () => {
    const errors = compileErrors(
      `${header}
type ChangedEffect = { kind: 'task'; task: number; readonly: boolean }
export const a: OnlyAddMembers<Same<ChangedEffect, FrozenTaskEffect>> = true
type ChangedTask = { workspace: string; readonly: 'yes'; external: boolean }
export const b: OnlyAddMembers<Same<ChangedTask, FrozenPermitTask>> = true
type ChangedProvenance = { external: boolean; via: string[] }
export const c: OnlyAddMembers<Same<ChangedProvenance, FrozenProvenance>> = true
`,
    )
    expect(errors).toHaveLength(3)
    expect(errors.every((e) => e.includes('只能加成员'))).toBe(true)
  }, 60_000)

  test('形状没变（只是加了成员）时照样编译', () => {
    const errors = compileErrors(
      `${header}
type SameEffect = { kind: 'task'; task: string; readonly: boolean }
export const a: OnlyAddMembers<Same<SameEffect, FrozenTaskEffect>> = true
type Effects = SameEffect | { kind: 'kb_diff'; base: string }
export const b: OnlyAddMembers<Same<Extract<Effects, { kind: 'task' }>, FrozenTaskEffect>> = true
`,
    )
    expect(errors).toEqual([])
  }, 60_000)
})

describe('旧调用方夹具与实际协议样例', () => {
  test('来源标记：现有四种来源、样例能解析；合并照旧', () => {
    expect([...PROVENANCE_VIA_KINDS].slice(0, 4)).toEqual(['source', 'task', 'role', 'suggestion'])
    expect(provenanceSchema.parse(PROVENANCE)).toEqual(PROVENANCE)
    expect(mergeProvenance(PROVENANCE)).toEqual(PROVENANCE)
  })

  test('建议：四种事件的实际样例能解析；效果以 kind 区分；指纹调用照旧', () => {
    const sample = (type: string) => VALID_PAYLOADS.find((f) => f.type === type)?.payload
    expect(suggestionCreatedPayload.safeParse(sample('suggestion.created')).success).toBe(true)
    expect(suggestionApprovedPayload.safeParse(sample('suggestion.approved')).success).toBe(true)
    expect(suggestionRejectedPayload.safeParse(sample('suggestion.rejected')).success).toBe(true)
    expect(suggestionSupersededPayload.safeParse(sample('suggestion.superseded')).success).toBe(
      true,
    )
    expect(suggestionEffect.parse({ kind: 'task', task: 't-1', readonly: true }).kind).toBe('task')
    const print = suggestionFingerprint({
      kind: 'task',
      id: 'sg-0123456789ab',
      digest: 'a'.repeat(64),
      goal: '复核',
      workspace: 'ws/demo',
      deliverable: { name: 'general', version: 'v1' },
      assignee: 'none',
      readonly: true,
    })
    expect(print).toMatch(/^[0-9a-f]{64}$/)
  })

  test('权限：已有字段的写法照旧得到同样的结果（固定的页是后加的必填项）', () => {
    const oldTask = { ...frozenTask, pages: [] }
    expect(permits({ kind: 'role', role: oldRole }, oldTask)).toBeNull()
    expect(permits({ kind: 'role', role: { ...oldRole, can: ['task_create'] } }, oldTask)).toBe(
      'readonly_task',
    )
    expect(checkAssignee(oldRole, { ...oldTask, external: true })).toBe('external_task')
    expect(CAPABILITY_CLASS.task_create).toBe('act')
  })
})
