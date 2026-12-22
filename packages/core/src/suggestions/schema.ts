import { createHash } from 'node:crypto'
import { z } from 'zod'
import { deliverableName } from '../deliverables/schema.ts'
import { canonicalJson } from '../deliverables/version.ts'
import { taskId } from '../ledger/common.ts'
import { DELIVERY_GOAL_MAX } from '../ledger/task.ts'
import { type PrincipalKind, principalId } from '../principals/types.ts'
import { provenanceSchema } from '../provenance/types.ts'
import { workspaceRef } from '../schema/common.ts'
import { suggestionId } from './id.ts'

/**
 * 建议（add-observations-and-triage D13，★ 与下一个变更共用）。
 *
 * 共用的部分（编号、`by`、`workspace`、`why`、`provenance`、`digest`、`replaces`、四种事件外层、
 * 只有本人能批、指纹与 `suggestion_changed`、上限）对以后加的 `kind` 同样适用；内容、批准的效果、
 * 指纹里的版本信息按 `kind` 各自定义。本变更只有 `kind: task`。
 *
 * **只能加成员**：下一个变更在 `SUGGESTION_CONTENTS`、`SUGGESTION_EFFECTS`、`FINGERPRINT_PARTS` 里
 * 各加一个 `kb_diff` 分支，不改 `task` 分支和外层字段。`core/test/shared-contracts.test.ts` 守着这一点。
 */

export { SUGGESTION_ID_RE, suggestionId } from './id.ts'

/** 每个角色在每个项目里最多几条待批建议（D13）。 */
export const SUGGESTION_PENDING_MAX = 20
export const SUGGESTION_WHY_MAX = 2000
export const SUGGESTION_TARGET_MAX = 200
export const SUGGESTION_TOUCHES_MAX = 5
export const SUGGESTION_REJECT_REASON_MAX = 2000

/** 涉及什么（D13）。 */
export const SUGGESTION_TOUCHES = ['code', 'config', 'spec', 'skill', 'other'] as const
export type SuggestionTouch = (typeof SUGGESTION_TOUCHES)[number]

const codePoints = (t: string) => [...t].length
const textBetween = (min: number, max: number, what: string) =>
  z
    .string()
    .refine((t) => t.trim().length > 0 && codePoints(t) >= min && codePoints(t) <= max, {
      message: `${what}要 ${min}–${max} 个字`,
    })
    .meta({ minLength: min, maxLength: max })

const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/, '应为 64 位小写十六进制 SHA-256')

// ---------- 内容（按 kind 区分） ----------

/** `kind: task` 的内容：要做的一件事。 */
export const taskSuggestionContent = z
  .strictObject({
    goal: textBetween(1, DELIVERY_GOAL_MAX, '目标').meta({ description: '要做成什么' }),
    deliverable: deliverableName.optional().meta({ description: '交付约定名；缺省按建任务的规则' }),
    assignee: principalId.optional().meta({ description: '建议的执行人；不写表示不指派' }),
  })
  .meta({ description: '要做的一件事' })

/** 建议的公共外层（提、看、批对所有 kind 都一样）。 */
export const suggestionCommonShape = {
  id: suggestionId,
  workspace: workspaceRef,
  by: principalId.meta({ description: '提建议的角色；等于写入者 role:<标识> 的标识' }),
  why: textBetween(1, SUGGESTION_WHY_MAX, '理由').meta({ description: '理由' }),
  touches: z
    .array(z.enum(SUGGESTION_TOUCHES))
    .min(1)
    .max(SUGGESTION_TOUCHES_MAX)
    .refine((t) => new Set(t).size === t.length, { message: '涉及的类别不能重复' })
    .meta({
      description: '涉及什么：code、config、spec、skill、other 中 1–5 项',
      uniqueItems: true,
    }),
  target: textBetween(1, SUGGESTION_TARGET_MAX, '涉及哪里').optional().meta({
    description: '涉及哪里（文字）',
  }),
  from_task: taskId
    .optional()
    .meta({ description: '出自哪张任务；同项目、不是试单、提议者当时看得见' }),
  replaces: suggestionId.optional().meta({ description: '取代自己之前一条还没处理的建议' }),
  provenance: provenanceSchema.optional(),
  digest: sha256Hex.meta({ description: '按入账的最终内容算的摘要（suggestionDigest）' }),
}

/** 每种 kind 的创建载荷；下一个变更只在这里加一项。 */
export const SUGGESTION_CONTENTS = [
  z.strictObject({
    ...suggestionCommonShape,
    kind: z.literal('task'),
    task: taskSuggestionContent,
  }),
] as const

/** `suggestion.created` 的载荷：按 `kind` 区分，本变更没定义的 kind 一律拒绝。 */
export const suggestionCreatedPayload = z
  .discriminatedUnion('kind', SUGGESTION_CONTENTS)
  .meta({ description: '一条建议：公共外层加按 kind 区分的内容' })
export type SuggestionCreated = z.infer<typeof suggestionCreatedPayload>
export type SuggestionKind = SuggestionCreated['kind']

// ---------- 批准的效果（按 kind 区分） ----------

/** 每种 kind 批准后的效果；任务编号只在 `kind: task` 里。 */
export const SUGGESTION_EFFECTS = [
  z.strictObject({
    kind: z.literal('task'),
    task: taskId.meta({ description: '批准时同批建出的任务' }),
    readonly: z.boolean().meta({ description: '建出的任务是否只读' }),
  }),
] as const

export const suggestionEffect = z
  .discriminatedUnion('kind', SUGGESTION_EFFECTS)
  .meta({ description: '批准的效果：按 kind 区分' })
export type SuggestionEffect = z.infer<typeof suggestionEffect>

export const suggestionApprovedPayload = z
  .strictObject({
    id: suggestionId,
    fingerprint: sha256Hex.meta({ description: '本人批准时看到的那一组合的指纹' }),
    effect: suggestionEffect,
    provenance_cleared: z
      .literal(true)
      .optional()
      .meta({ description: '建议带来源标记、批准摘掉了它时为真（人审摘标记）' }),
  })
  .meta({ description: '本人批准一条建议' })

export const suggestionRejectedPayload = z
  .strictObject({
    id: suggestionId,
    reason: textBetween(1, SUGGESTION_REJECT_REASON_MAX, '驳回理由').optional(),
  })
  .meta({ description: '本人驳回一条建议' })

export const suggestionSupersededPayload = z
  .strictObject({
    id: suggestionId,
    by: suggestionId.meta({ description: '取代它的新建议' }),
  })
  .meta({ description: '提议的角色用新建议取代了旧的' })

// ---------- 内容摘要与指纹 ----------

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

/** 建议的内容摘要（D13）：除编号、`digest` 与来源标记外的全部入账内容（已脱敏）的规范 JSON 的 SHA-256。 */
export function suggestionDigest(
  s: Omit<SuggestionCreated, 'id' | 'digest' | 'provenance'> &
    Partial<Pick<SuggestionCreated, 'id' | 'digest' | 'provenance'>>,
): string {
  const { id: _id, digest: _digest, provenance: _provenance, ...content } = s
  return sha256(canonicalJson(content))
}

/** 执行人此刻的角色文件里进指纹的几项；`none` 表示不指派。 */
export type FingerprintAssignee =
  | 'none'
  | {
      id: string
      kind: PrincipalKind
      workspaces: readonly string[]
      can: readonly string[]
      reads_external: boolean
    }

/** 每种 kind 进指纹的内容（"最终要建的东西"）。下一个变更加 `kb_diff`（基线摘要等）。 */
export interface FingerprintParts {
  task: {
    goal: string
    workspace: string
    deliverable: { name: string; version: string }
    assignee: FingerprintAssignee
    readonly: boolean
  }
}

export type FingerprintInput = {
  [K in SuggestionKind]: { kind: K; id: string; digest: string } & FingerprintParts[K]
}[SuggestionKind]

/**
 * 每种 kind 的指纹内容怎么排成规范对象。按 kind 穷尽：`SuggestionKind` 加了成员而这里没加，类型检查失败。
 */
export const FINGERPRINT_PARTS: {
  [K in SuggestionKind]: (input: Extract<FingerprintInput, { kind: K }>) => Record<string, unknown>
} = {
  task: (i) => ({
    goal: i.goal,
    workspace: i.workspace,
    deliverable: { name: i.deliverable.name, version: i.deliverable.version },
    assignee:
      i.assignee === 'none'
        ? 'none'
        : {
            id: i.assignee.id,
            kind: i.assignee.kind,
            workspaces: [...i.assignee.workspaces],
            can: [...i.assignee.can].sort(),
            reads_external: i.assignee.reads_external,
          },
    readonly: i.readonly,
  }),
}

/**
 * 指纹（D13）：sha256(规范 JSON{ 编号、内容摘要、kind、最终要建的东西的全部内容 })。
 * 执行人明确写 `none` 表示不指派；改只读、改执行人或它的能力、改约定版本都会让指纹变化。
 */
export function suggestionFingerprint(input: FingerprintInput): string {
  const parts = (FINGERPRINT_PARTS[input.kind] as (i: FingerprintInput) => Record<string, unknown>)(
    input,
  )
  return sha256(canonicalJson({ id: input.id, digest: input.digest, kind: input.kind, ...parts }))
}
