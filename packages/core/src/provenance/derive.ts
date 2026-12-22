import type { Provenance, ProvenanceViaKind } from './types.ts'

/**
 * 来源标记的推导（add-observations-and-triage D12）：第 1A 节只定**输入、签名和推导表**；
 * 实现 `deriveProvenance` 在第 5 节，届时按这张表逐行测试。这里没有任何可调用的推导函数，
 * 生产代码在第 5 节之前无从调用。
 */

/** 推导一处标记需要的输入：按"给谁打标"区分。 */
export type ProvenanceInput =
  /** 自动化开的分诊任务：数据源是外部的就带标记。 */
  | { target: 'triage_task'; source: { id: string; origin: 'internal' | 'external' } }
  /** 自动化开的审查任务：原任务或被审的结果单带标记就带。 */
  | {
      target: 'review_task'
      reviewed: { task: string; task_external: boolean; submission_external: boolean }
    }
  /** 自动化开的定时任务：上下文为空，不带标记。 */
  | { target: 'schedule_task' }
  /**
   * 带自由文字的上报（结果单及证据、提问、报卡住、报失败）：写入者能读外部内容，或任务已带标记时带，
   * 并累计到任务。
   */
  | {
      target: 'report'
      report: 'submitted' | 'question' | 'blocked' | 'failed'
      task: { id: string; external: boolean }
      writer: { kind: 'user' } | { kind: 'role'; id: string; reads_external: boolean }
    }
  /** 建议：提议的角色能读外部内容，或出自的任务带标记就带。 */
  | {
      target: 'suggestion'
      by: { id: string; reads_external: boolean }
      from_task?: { id: string; external: boolean }
    }
  /** 使用者或普通角色建的任务：不带。 */
  | { target: 'created_task'; by: 'user' | 'role' }
  /** 本人批准建议建出的任务：不带（人审过显示的文字），批准事件记 `provenance_cleared`。 */
  | { target: 'approved_task'; suggestion: { id: string; external: boolean } }

export type ProvenanceTarget = ProvenanceInput['target']

/** 推导函数的签名（第 5 节实现）。 */
export type DeriveProvenance = (input: ProvenanceInput) => Provenance | undefined

/** 推导表的一行：什么时候带标记、`via` 里记哪几种来源、是否累计到任务。 */
export interface ProvenanceRule {
  /** 什么时候带标记（给人看的说明）。 */
  marked_when: string
  /** 带标记时 `via` 里依次记哪几种来源（各自的编号取自输入）。不带标记的行为空。 */
  via: readonly ProvenanceViaKind[]
  /** 这条标记是否累计到任务（投影 `tasks.external`：任一事件带标记即为真）。 */
  accumulates_to_task: boolean
}

/** 推导表（D12）。每种输入一行，漏写一种过不了类型检查。 */
export const PROVENANCE_RULES = {
  triage_task: {
    marked_when: '数据源是外部的',
    via: ['source'],
    accumulates_to_task: true,
  },
  review_task: {
    marked_when: '原任务或被审的结果单带标记',
    via: ['task'],
    accumulates_to_task: true,
  },
  schedule_task: { marked_when: '从不', via: [], accumulates_to_task: false },
  report: {
    marked_when: '写入者能读外部内容，或任务已带标记',
    via: ['task', 'role'],
    accumulates_to_task: true,
  },
  suggestion: {
    marked_when: '提议的角色能读外部内容，或出自的任务带标记',
    via: ['role', 'task'],
    accumulates_to_task: false,
  },
  created_task: { marked_when: '从不', via: [], accumulates_to_task: false },
  approved_task: {
    marked_when: '从不：人审过显示的文字，批准事件记 provenance_cleared',
    via: [],
    accumulates_to_task: false,
  },
} as const satisfies Record<ProvenanceTarget, ProvenanceRule>
