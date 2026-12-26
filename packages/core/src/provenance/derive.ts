import { type Provenance, type ProvenanceViaKind, viaOf } from './types.ts'

/**
 * 来源标记的推导（add-observations-and-triage D12）：输入、签名、推导表与实现 `deriveProvenance`。
 * 只由中枢在写事件时调用；外部请求的模式都不接受 `provenance`。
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
  /** 自动化开的定时任务：上下文为空，或只有知识线索（带外部标记的任务不成线索），不带标记。 */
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
  /**
   * 知识差异（add-reviewed-knowledge D5）：提议的角色能读外部内容、出自的任务带标记，或 `sources` 里结构化地
   * 列了外部调研就带；`via` 依次记角色、任务与每条外部调研（`kb:<标识>`）。调用方先按剩余名额核过条数。
   */
  | {
      target: 'kb_diff'
      by: { id: string; reads_external: boolean }
      from_task?: { id: string; external: boolean }
      research: readonly string[]
    }
  /** 使用者或普通角色建的任务：不带。 */
  | { target: 'created_task'; by: 'user' | 'role' }
  /** 本人批准建议建出的任务：不带（人审过显示的文字），批准事件记 `provenance_cleared`。 */
  | { target: 'approved_task'; suggestion: { id: string; external: boolean } }

export type ProvenanceTarget = ProvenanceInput['target']

/** 推导函数的签名。 */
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
  kb_diff: {
    marked_when: '提议的角色能读外部内容、出自的任务带标记，或 sources 里列了外部调研',
    via: ['role', 'task', 'kb'],
    accumulates_to_task: false,
  },
  created_task: { marked_when: '从不', via: [], accumulates_to_task: false },
  approved_task: {
    marked_when: '从不：人审过显示的文字，批准事件记 provenance_cleared',
    via: [],
    accumulates_to_task: false,
  },
} as const satisfies Record<ProvenanceTarget, ProvenanceRule>

/** 按推导表给出带标记的结果：`via` 依表里的种类顺序取存在的编号；一项都没有时不带标记。 */
function marked(items: readonly [ProvenanceViaKind, string | null][]): Provenance | undefined {
  const via = items.flatMap(([kind, id]) => (id === null ? [] : [viaOf(kind, id)]))
  return via.length === 0 ? undefined : { external: true, via: [...new Set(via)] }
}

/**
 * 推导一处来源标记（D12，按 `PROVENANCE_RULES` 逐行实现）。不带标记时返回 undefined，调用方不写这个字段。
 * 上报：写入者能读外部内容记 `role:<标识>`，任务已带外部内容记 `task:<编号>`，两者都满足时两项都记。
 */
export const deriveProvenance: DeriveProvenance = (input) => {
  switch (input.target) {
    case 'triage_task':
      return input.source.origin === 'external' ? marked([['source', input.source.id]]) : undefined
    case 'review_task':
      return input.reviewed.task_external || input.reviewed.submission_external
        ? marked([['task', input.reviewed.task]])
        : undefined
    case 'report': {
      const reader = input.writer.kind === 'role' && input.writer.reads_external
      return marked([
        ['task', input.task.external ? input.task.id : null],
        ['role', reader && input.writer.kind === 'role' ? input.writer.id : null],
      ])
    }
    case 'suggestion':
      return marked([
        ['role', input.by.reads_external ? input.by.id : null],
        ['task', input.from_task?.external ? input.from_task.id : null],
      ])
    case 'kb_diff':
      return marked([
        ['role', input.by.reads_external ? input.by.id : null],
        ['task', input.from_task?.external ? input.from_task.id : null],
        ...input.research.map((id): [ProvenanceViaKind, string] => ['kb', id]),
      ])
    case 'schedule_task':
    case 'created_task':
    case 'approved_task':
      return undefined
  }
}
