/**
 * 共用三项的类型守卫（add-observations-and-triage 1A.10）：只由 `bun run typecheck` 检查，不运行。
 *
 * 来源标记、建议、权限三处与下一个变更共用，**只能加成员**：可以给联合加分支、给表加一行、给输入加可选字段，
 * 不能改已有成员的形状。这里把已有成员冻结成类型，与现在的导出逐个比较；改了已有成员的形状，下面的
 * 守卫过不了类型检查，报错里写着"只能加成员"。加成员但漏写分派（指纹、能力类别、来源编号格式）同样过不了。
 * `shared-contracts.test.ts` 另用编译器验证改形状时的报错文字，并用实际协议样例跑一遍。
 */

import type { z } from 'zod'
import type {
  Capability,
  CapabilityClass,
  FingerprintParts,
  PermitCode,
  PermitHolder,
  PermitRole,
  PermitTask,
  Provenance,
  ProvenanceViaKind,
  SuggestionCreated,
  SuggestionEffect,
  SuggestionKind,
} from '../src/index.ts'
import {
  CAPABILITY_CLASS,
  CAPABILITY_TOOLS,
  type checkAssignee,
  FINGERPRINT_PARTS,
  type permits,
  type suggestionApprovedPayload,
  type suggestionRejectedPayload,
  type suggestionSupersededPayload,
  VIA_ID,
} from '../src/index.ts'

/** 两个类型完全相同（双向可赋值，含可选与只读的差别）。 */
export type Same<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false

/** 不同时，`true` 赋不进去，报错写明"只能加成员"。 */
export type OnlyAddMembers<T extends boolean> = T extends true
  ? true
  : '只能加成员：共用结构的已有成员不能改形状；请改回原样，或另加一个新成员（见 shared-contracts.typetest.ts）'

// ---------- 冻结的已有成员 ----------

export type FrozenViaKinds = 'source' | 'task' | 'role' | 'suggestion'
export type FrozenProvenance = { external: true; via: string[] }

export type FrozenTaskSuggestion = {
  id: string
  workspace: string
  by: string
  why: string
  touches: ('code' | 'config' | 'spec' | 'skill' | 'other')[]
  target?: string | undefined
  from_task?: string | undefined
  replaces?: string | undefined
  provenance?: FrozenProvenance | undefined
  digest: string
  kind: 'task'
  task: { goal: string; deliverable?: string | undefined; assignee?: string | undefined }
}
export type FrozenTaskEffect = { kind: 'task'; task: string; readonly: boolean }
export type FrozenApproved = {
  id: string
  fingerprint: string
  effect: SuggestionEffect
  provenance_cleared?: true | undefined
}
export type FrozenRejected = { id: string; reason?: string | undefined }
export type FrozenSuperseded = { id: string; by: string }
export type FrozenTaskFingerprint = {
  goal: string
  workspace: string
  deliverable: { name: string; version: string }
  assignee:
    | 'none'
    | {
        id: string
        kind: 'human' | 'automated'
        workspaces: readonly string[]
        can: readonly string[]
        reads_external: boolean
      }
  readonly: boolean
}

export type FrozenCapabilityClass = {
  readonly task_create: 'act'
  readonly task_propose: 'suggest'
  readonly data_put: 'record'
  readonly data_query: 'read'
}
export type FrozenPermitRole = {
  id: string
  kind: 'human' | 'automated'
  workspaces: readonly string[]
  can: readonly string[]
  reads_external: boolean
}
export type FrozenPermitTask = {
  workspace: string
  readonly: boolean
  external: boolean
}
export type FrozenPermitCodes =
  | 'external_task'
  | 'external_reader_limit'
  | 'readonly_task'
  | 'review_conflict'

// ---------- 现在的导出与冻结的成员逐个比较 ----------

type TaskSuggestion = Extract<SuggestionCreated, { kind: 'task' }>

export const viaKinds: OnlyAddMembers<
  Same<Extract<ProvenanceViaKind, FrozenViaKinds>, FrozenViaKinds>
> = true
export const provenance: OnlyAddMembers<Same<Provenance, FrozenProvenance>> = true
export const taskSuggestion: OnlyAddMembers<
  Same<Omit<TaskSuggestion, 'task'>, Omit<FrozenTaskSuggestion, 'task'>>
> = true
// 任务内容可以再加可选字段（如 owner_sign_off）：只比冻结的那几项。
export const taskSuggestionContent: OnlyAddMembers<
  Same<
    Pick<TaskSuggestion['task'], keyof FrozenTaskSuggestion['task']>,
    FrozenTaskSuggestion['task']
  >
> = true
export const taskEffect: OnlyAddMembers<
  Same<Extract<SuggestionEffect, { kind: 'task' }>, FrozenTaskEffect>
> = true
export const approved: OnlyAddMembers<
  Same<z.infer<typeof suggestionApprovedPayload>, FrozenApproved>
> = true
export const rejected: OnlyAddMembers<
  Same<z.infer<typeof suggestionRejectedPayload>, FrozenRejected>
> = true
export const superseded: OnlyAddMembers<
  Same<z.infer<typeof suggestionSupersededPayload>, FrozenSuperseded>
> = true
export const taskFingerprint: OnlyAddMembers<
  Same<Pick<FingerprintParts['task'], keyof FrozenTaskFingerprint>, FrozenTaskFingerprint>
> = true
/** 加的只能是可选字段：旧调用只写冻结的几项也要能编译。 */
export const oldTaskSuggestion = (t: FrozenTaskSuggestion['task']): TaskSuggestion['task'] => t
export const oldTaskFingerprint = (t: FrozenTaskFingerprint): FingerprintParts['task'] => t
export const capabilityClass: OnlyAddMembers<
  Same<Pick<typeof CAPABILITY_CLASS, keyof FrozenCapabilityClass>, FrozenCapabilityClass>
> = true
export const permitRole: OnlyAddMembers<
  Same<Pick<PermitRole, keyof FrozenPermitRole>, FrozenPermitRole>
> = true
export const permitTask: OnlyAddMembers<
  Same<Pick<PermitTask, keyof FrozenPermitTask>, FrozenPermitTask>
> = true
export const permitCodes: OnlyAddMembers<
  Same<Extract<PermitCode, FrozenPermitCodes>, FrozenPermitCodes>
> = true
export const permitsSignature: OnlyAddMembers<
  Same<Parameters<typeof permits>, [holder: PermitHolder, task: PermitTask]>
> = true
export const assigneeSignature: OnlyAddMembers<
  Same<Parameters<typeof checkAssignee>, [role: PermitRole, task: PermitTask]>
> = true

// ---------- 旧调用方的可编译夹具：只用已有成员写的调用，加成员之后照样编译 ----------

export const oldRole: FrozenPermitRole = {
  id: 'bot',
  kind: 'automated',
  workspaces: ['ws/demo'],
  can: [],
  reads_external: false,
}
export const oldTask: FrozenPermitTask = { workspace: 'ws/demo', readonly: true, external: false }
export const oldEffect: SuggestionEffect = { kind: 'task', task: 't-1', readonly: false }
export const oldVia: ProvenanceViaKind[] = ['source', 'task', 'role', 'suggestion']
export const oldCapabilities: Capability[] = [
  'task_create',
  'task_propose',
  'data_put',
  'data_query',
]
export const oldClass: CapabilityClass = CAPABILITY_CLASS.data_query
export const oldTool: string = CAPABILITY_TOOLS.task_propose.tool

// ---------- 加成员却漏写分派：过不了类型检查 ----------

// @ts-expect-error 建议加了 kind 却没在 FINGERPRINT_PARTS 里写它的指纹内容
FINGERPRINT_PARTS satisfies { [K in SuggestionKind | '__missing__']: unknown }
// @ts-expect-error 能力加了一项却没在 CAPABILITY_CLASS 里归类
CAPABILITY_CLASS satisfies Record<Capability | '__missing__', CapabilityClass>
// @ts-expect-error 能力加了一项却没写工具说明
CAPABILITY_TOOLS satisfies Record<Capability | '__missing__', { tool: string; description: string }>
// @ts-expect-error 来源种类加了一项却没在 VIA_ID 里写编号格式
VIA_ID satisfies Record<ProvenanceViaKind | '__missing__', z.ZodType<string>>

// ---------- 故意违规的夹具：改了已有成员的形状，守卫报错 ----------

type ChangedEffect = { kind: 'task'; task: number; readonly: boolean }
// @ts-expect-error 只能加成员：效果里的任务编号改成数字
export const changedEffect: OnlyAddMembers<Same<ChangedEffect, FrozenTaskEffect>> = true
type ChangedTask = Omit<FrozenPermitTask, 'external'> & { external: 'yes' | 'no' }
// @ts-expect-error 只能加成员：任务投影的 external 改成别的类型
export const changedTask: OnlyAddMembers<Same<ChangedTask, FrozenPermitTask>> = true
// @ts-expect-error 只能加成员：去掉一种已有的来源
export const droppedVia: OnlyAddMembers<
  Same<Extract<'source' | 'task' | 'role', FrozenViaKinds>, FrozenViaKinds>
> = true
