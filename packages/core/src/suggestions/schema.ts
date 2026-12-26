import { createHash } from 'node:crypto'
import { z } from 'zod'
import { deliverableName } from '../deliverables/schema.ts'
import { canonicalJson } from '../deliverables/version.ts'
import { classifyEntryId, TRUSTED_TIERS, type TrustedTier, tierOf } from '../kb/paths.ts'
import { FILE_MAX_BYTES } from '../kb/schema.ts'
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
 * 指纹里的版本信息按 `kind` 各自定义：`kind: task`（要做的一件事）与 `kind: kb_diff`（一份知识差异，
 * add-reviewed-knowledge D5）。
 *
 * **只能加成员**：`kb_diff` 在 `SUGGESTION_CONTENTS`、`SUGGESTION_EFFECTS`、`FINGERPRINT_PARTS` 里各加了一项，
 * 没改 `task` 分支和外层字段。`core/test/shared-contracts.test.ts` 守着这一点。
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
    owner_sign_off: z
      .literal(true)
      .optional()
      .meta({ description: '要使用者亲自看过结果才算完成；只能写 true，不需要就不写' }),
  })
  .meta({ description: '要做的一件事' })

/** 知识差异能改的三级（D5）：规范、内部知识、技能；外部调研不经差异。 */
export const KB_DIFF_TIERS = TRUSTED_TIERS
export type KbDiffTier = TrustedTier

/** 知识差异的 `touches`（单元素）：规范 `[spec]`、技能 `[skill]`、内部知识 `[other]`（D5）。 */
export const KB_DIFF_TOUCH = {
  norm: 'spec',
  internal: 'other',
  skill: 'skill',
} as const satisfies Record<KbDiffTier, SuggestionTouch>

/** 差异全文的上限等于这一级的文件上限（规范 4 KiB，其余 64 KiB），按 UTF-8 字节算。 */
export const KB_DIFF_AFTER_MAX_BYTES = {
  norm: FILE_MAX_BYTES.norm,
  internal: FILE_MAX_BYTES.internal,
  skill: FILE_MAX_BYTES.skill,
} as const satisfies Record<KbDiffTier, number>

/** 差异的目标：规范、内部知识或技能里一个文件的条目标识，≤200 字符；外部调研与旧格式不是。 */
export const kbDiffPath = z
  .string()
  .max(SUGGESTION_TARGET_MAX)
  .refine(
    (id) => {
      const p = classifyEntryId(id)
      return p !== null && tierOf(p) !== 'research'
    },
    { message: '要写成规范、内部知识或技能里一个文件的条目标识' },
  )
  .meta({
    description:
      '条目标识：norms/<名>、internal/<名>、skills/<名>（SKILL.md）或 skills/<名>/<文件>',
  })

const utf8Length = (text: string) => Buffer.byteLength(text, 'utf8')
const sha256Of = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')

/** `kind: kb_diff` 的内容：把一个文件从基线改成这份全文（一份差异只改一个文件，D5）。 */
export const kbDiffSuggestionContent = z
  .strictObject({
    tier: z.enum(KB_DIFF_TIERS).meta({ description: '目标级：norm、internal、skill' }),
    path: kbDiffPath,
    base: sha256Hex
      .nullable()
      .meta({ description: '提出时当前提交里这份文件内容的 sha256；新建为 null' }),
    after: z.string().meta({ description: '新全文（已清洗）；上限等于这一级的文件上限' }),
    after_digest: sha256Hex.meta({ description: 'after 的 UTF-8 字节 sha256' }),
  })
  .superRefine((d, ctx) => {
    const p = classifyEntryId(d.path)
    if (p !== null && tierOf(p) !== d.tier) {
      ctx.addIssue({ code: 'custom', path: ['tier'], message: 'tier 要与目标所在的级一致' })
    }
    const max = KB_DIFF_AFTER_MAX_BYTES[d.tier]
    if (utf8Length(d.after) > max) {
      ctx.addIssue({ code: 'custom', path: ['after'], message: `全文不超过 ${max} 字节` })
    }
    if (sha256Of(d.after) !== d.after_digest) {
      ctx.addIssue({ code: 'custom', path: ['after_digest'], message: 'after_digest 与全文不符' })
    }
  })
  .meta({ description: '一份知识差异：把一个文件从基线改成这份全文' })
export type KbDiffContent = z.infer<typeof kbDiffSuggestionContent>

export const KB_LANE_REASONS_MAX = 20

/**
 * 一份知识差异按规则能不能自动生效（add-knowledge-evolution D4）：提出时由中枢判定并随建议入账。
 * 不进内容摘要与批准指纹；没有它的旧记录一律按要本人批。
 */
export const kbLane = z
  .discriminatedUnion('auto', [
    z.strictObject({ auto: z.literal(true) }),
    z.strictObject({
      auto: z.literal(false),
      reasons: z
        .array(z.string().regex(/^[a-z_]+$/, '原因应为小写字母和下划线的固定代码'))
        .min(1)
        .max(KB_LANE_REASONS_MAX)
        .meta({ description: '要本人批的原因代码' }),
    }),
  ])
  .meta({ description: '按规则能不能自动生效；只由中枢写' })
export type KbLane = z.infer<typeof kbLane>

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

/** 每种 kind 的创建载荷；加 kind 只在这里加一项。 */
export const SUGGESTION_CONTENTS = [
  z.strictObject({
    ...suggestionCommonShape,
    kind: z.literal('task'),
    task: taskSuggestionContent,
  }),
  z
    .strictObject({
      ...suggestionCommonShape,
      kind: z.literal('kb_diff'),
      kb_diff: kbDiffSuggestionContent,
      lane: kbLane.optional(),
      by_edits: z.literal(true).optional().meta({
        description: '提的时候只写了改哪几处或补哪一段：提议的角色读回时不给全文；修改的原文不入账',
      }),
    })
    .superRefine((s, ctx) => {
      // 中枢填：`touches` 是按级的单元素数组，`target` 是目标路径（D5）。
      const touch = KB_DIFF_TOUCH[s.kb_diff.tier]
      if (s.touches.length !== 1 || s.touches[0] !== touch) {
        ctx.addIssue({
          code: 'custom',
          path: ['touches'],
          message: `知识差异的 touches 是 [${touch}]`,
        })
      }
      if (s.target !== s.kb_diff.path) {
        ctx.addIssue({ code: 'custom', path: ['target'], message: '知识差异的 target 是目标路径' })
      }
    }),
] as const

/** `suggestion.created` 的载荷：按 `kind` 区分，本变更没定义的 kind 一律拒绝。 */
export const suggestionCreatedPayload = z
  .discriminatedUnion('kind', SUGGESTION_CONTENTS)
  .meta({ description: '一条建议：公共外层加按 kind 区分的内容' })
export type SuggestionCreated = z.infer<typeof suggestionCreatedPayload>
export type SuggestionKind = SuggestionCreated['kind']

// ---------- 批准的效果（按 kind 区分） ----------

const commitId = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/, '应为提交号')

const kbDiffEffect = z.strictObject({
  kind: z.literal('kb_diff'),
  path: kbDiffPath,
  commit: commitId.meta({ description: '写进 brain 的那次提交（带批准标记行）' }),
  after_digest: sha256Hex.meta({ description: '写进去的文件内容的 sha256' }),
})

/** 每种 kind 批准后的效果；任务编号只在 `kind: task` 里。 */
export const SUGGESTION_EFFECTS = [
  z.strictObject({
    kind: z.literal('task'),
    task: taskId.meta({ description: '批准时同批建出的任务' }),
    readonly: z.boolean().meta({ description: '建出的任务是否只读' }),
  }),
  kbDiffEffect,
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

// ---------- 知识差异的自动生效、判断与退回（add-knowledge-evolution D5–D8） ----------

export const suggestionAutoApprovedPayload = z
  .strictObject({
    id: suggestionId,
    fingerprint: sha256Hex.meta({ description: '中枢写入时这份差异的指纹' }),
    effect: kbDiffEffect,
  })
  .meta({ description: '一份知识差异查过后由中枢自动生效，没有经过本人确认' })

/** 本人裁决一份可以自动生效的差异时的判断：算对、内容有误、不需要。 */
export const SUGGESTION_VERDICTS = ['right', 'wrong', 'not_needed'] as const
export type SuggestionVerdict = (typeof SUGGESTION_VERDICTS)[number]

export const suggestionJudgedPayload = z
  .strictObject({
    id: suggestionId,
    counted: z.boolean().meta({ description: '算不算试判的样本：裁决当时定下，之后不重算' }),
    verdict: z
      .enum(SUGGESTION_VERDICTS)
      .meta({ description: 'right 批准了；wrong 驳回，内容有误；not_needed 驳回，不需要' }),
  })
  .refine((j) => !(j.counted && j.verdict === 'not_needed'), {
    message: '以"不需要"驳回的不算样本',
    path: ['counted'],
  })
  .meta({ description: '本人裁决时对"能不能自动生效"的判断，紧跟在批准或驳回后面' })

/** 退回时选的原因。 */
export const SUGGESTION_REVERT_KINDS = ['wrong', 'not_needed'] as const
export type SuggestionRevertKind = (typeof SUGGESTION_REVERT_KINDS)[number]

export const suggestionRevertedPayload = z
  .strictObject({
    id: suggestionId,
    kind: z
      .enum(SUGGESTION_REVERT_KINDS)
      .meta({ description: 'wrong 内容有误；not_needed 不需要' }),
    note: textBetween(1, SUGGESTION_REJECT_REASON_MAX, '退回理由').optional(),
  })
  .meta({ description: '本人退回一份已生效的知识差异；先记判断，再动文件' })

/** 没能恢复的说明最多几个字。 */
export const SUGGESTION_RESTORE_REASON_MAX = 1000

export const suggestionRestoredPayload = z
  .discriminatedUnion('restored', [
    z.strictObject({
      id: suggestionId,
      restored: z.literal(true),
      commit: commitId.meta({ description: '恢复文件的那次提交' }),
    }),
    z.strictObject({
      id: suggestionId,
      restored: z.literal(false),
      reason: textBetween(1, SUGGESTION_RESTORE_REASON_MAX, '没恢复的原因').meta({
        description: '为什么没恢复、去哪里改',
      }),
    }),
  ])
  .meta({ description: '退回之后文件恢复了没有；每份退回只有一条' })

// ---------- 内容摘要与指纹 ----------

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

/** 建议的内容摘要（D13）：除编号、`digest`、来源标记与中枢判的 `lane` 外的全部入账内容（已脱敏）的规范 JSON 的 SHA-256。 */
export function suggestionDigest(
  s: Omit<SuggestionCreated, 'id' | 'digest' | 'provenance'> &
    Partial<Pick<SuggestionCreated, 'id' | 'digest' | 'provenance'>> & {
      lane?: KbLane | undefined
    },
): string {
  const { id: _id, digest: _digest, provenance: _provenance, lane: _lane, ...content } = s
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

/** 每种 kind 进指纹的内容（"最终要建的东西"）。 */
export interface FingerprintParts {
  task: {
    goal: string
    workspace: string
    deliverable: { name: string; version: string }
    assignee: FingerprintAssignee
    readonly: boolean
    /** 要不要使用者亲自看（add-auto-accept D3）；不给按不要。 */
    owner_sign_off?: boolean | undefined
  }
  /**
   * 知识差异（D5）：级、路径、按当前提交推导的项目、当前提交里这份文件的摘要（基线）、全文摘要、
   * 技能根的树编号（不是技能为 null）。正文没变但技能根变了，指纹也变。
   */
  kb_diff: {
    tier: KbDiffTier
    path: string
    workspace: string
    base: string | null
    after_digest: string
    skill_root: string | null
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
    owner_sign_off: i.owner_sign_off === true,
  }),
  kb_diff: (i) => ({
    tier: i.tier,
    path: i.path,
    workspace: i.workspace,
    base: i.base,
    after_digest: i.after_digest,
    skill_root: i.skill_root,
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
