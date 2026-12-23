import { z } from 'zod'
import { isResearchId } from '../kb/paths.ts'
import { taskId } from '../ledger/common.ts'
import { principalId } from '../principals/types.ts'
import { sourceId } from '../sources/schema.ts'
import { suggestionId } from '../suggestions/id.ts'

/**
 * 来源标记（add-observations-and-triage D12，★ 与下一个变更共用）：
 * `provenance?: { external: true, via: [...] }`，"这里面有外部内容"。只由中枢在写事件时计算，
 * 所有外部请求的模式都不接受它。
 *
 * **只能加成员**：add-reviewed-knowledge 第 6 节加了 `kb`（外部调研的标识，`VIA_ID.kb`），
 * 不改已有成员的写法。`core/test/shared-contracts.test.ts` 守着这一点。
 */

/** `via` 里一项的种类：从哪来。 */
export const PROVENANCE_VIA_KINDS = ['source', 'task', 'role', 'suggestion', 'kb'] as const
export type ProvenanceViaKind = (typeof PROVENANCE_VIA_KINDS)[number]

/** 每种来源的编号格式；加种类时漏写这里，类型检查不过。 */
export const VIA_ID = {
  source: sourceId,
  task: taskId,
  role: principalId,
  suggestion: suggestionId,
  /** 知识差异 `sources` 里结构化列出的外部调研（add-reviewed-knowledge D5）：`research/<项目>/r-<12 位十六进制>`。 */
  kb: z.string().refine(isResearchId, { message: '应为外部调研的标识 research/<项目>/r-<编号>' }),
} as const satisfies Record<ProvenanceViaKind, z.ZodType<string>>

export const PROVENANCE_VIA_MAX = 8

/** `<种类>:<编号>`，例如 `source:feed`、`task:t-…`、`role:fr`、`suggestion:sg-…`、`kb:research/demo/r-…`。 */
export type ProvenanceVia = `${ProvenanceViaKind}:${string}`

export const viaOf = (kind: ProvenanceViaKind, id: string): ProvenanceVia => `${kind}:${id}`

/** 拆开一项 `via`；写法不对时返回 null。 */
export function parseVia(via: string): { kind: ProvenanceViaKind; id: string } | null {
  const at = via.indexOf(':')
  if (at < 0) return null
  const kind = via.slice(0, at)
  const id = via.slice(at + 1)
  if (!(PROVENANCE_VIA_KINDS as readonly string[]).includes(kind)) return null
  return VIA_ID[kind as ProvenanceViaKind].safeParse(id).success
    ? { kind: kind as ProvenanceViaKind, id }
    : null
}

export const provenanceVia = z
  .string()
  .refine((v) => parseVia(v) !== null, {
    message: `来源要写成 <种类>:<编号>，种类只能是 ${PROVENANCE_VIA_KINDS.join('、')}`,
  })
  .meta({ description: `从哪来：<种类>:<编号>，种类为 ${PROVENANCE_VIA_KINDS.join('、')}` })

export const provenanceSchema = z
  .strictObject({
    external: z.literal(true).meta({ description: '这里面有外部内容' }),
    via: z
      .array(provenanceVia)
      .min(1)
      .max(PROVENANCE_VIA_MAX)
      .refine((items) => new Set(items).size === items.length, { message: '来源不能重复' })
      .meta({ description: `从哪来，去重，1–${PROVENANCE_VIA_MAX} 项`, uniqueItems: true }),
  })
  .meta({
    title: 'Provenance',
    description:
      '来源标记：只由中枢在写事件时计算，外部请求不能提供；换手、放回不洗掉，只有本人批准建议能摘',
  })
export type Provenance = z.infer<typeof provenanceSchema>

/**
 * 合并几处来源标记（累计到任务时用）：任一带标记就带，`via` 去重保序、最多 8 项（多出的丢掉最晚的）。
 * 都不带时返回 undefined。
 */
export function mergeProvenance(
  ...marks: (Provenance | undefined | null)[]
): Provenance | undefined {
  const via: string[] = []
  for (const m of marks) {
    if (!m) continue
    for (const v of m.via) if (!via.includes(v)) via.push(v)
  }
  if (via.length === 0) return undefined
  return { external: true, via: via.slice(0, PROVENANCE_VIA_MAX) }
}
