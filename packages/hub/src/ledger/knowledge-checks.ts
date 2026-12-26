import {
  AUTO_APPLY_WINDOW_DAYS,
  autoApplyTripped,
  type EventPayload,
  fail,
  isKnowledgeEventType,
  type LedgerEvent,
  type LedgerEventDraft,
  type Result,
  type SqlValue,
  type SuggestionCreated,
  USER_ACTOR,
} from '@raindown/core'

/**
 * 知识演进六种事件的账本核对（add-knowledge-evolution design D8）。
 *
 * - `structure`：写入与重放共用，只看此前的事实（建议的状态与内容、开关此刻开没开）。写入者固定的由 store 的
 *   `EVENT_ACTORS` 挡，这里只核对开关的写入者与 `by`。不读文件、git、权限和时钟。
 * - `gate`：**只在写入收口**：判断紧跟同批的裁决；中枢停用时确实越线。以后调整越线的算法，旧事件照样能重放。
 *
 * 同一读者同一查询一天一次由数据库的唯一索引保证（`schema.ts`），store 把撞索引转成 `duplicate_event`。
 */

type Get = <T>(sql: string, ...params: SqlValue[]) => T | undefined

const DAY_MS = 86_400_000
const invalid = (message: string): Result<never> => fail('failure', 'invalid_event', message)

interface SuggestionFacts {
  workspace: string
  kind: string
  state: string
  payload_json: string
  decided_by: string | null
  lane: string | null
  verdict: string | null
  reverted: string | null
  restored: string | null
}

export interface KnowledgeChecks {
  structure(draft: LedgerEventDraft, bound: number): Result<never> | null
  gate(
    draft: LedgerEventDraft,
    ts: string,
    bound: number,
    batch: readonly LedgerEvent[],
  ): Result<never> | null
}

export function createKnowledgeChecks({ get }: { get: Get }): KnowledgeChecks {
  /** 序号上界之前最近一次开关；没有就是试判。 */
  const lastSwitch = (bound: number): { seq: number; state: 'on' | 'off' } | null => {
    const row = get<{ seq: number; payload_json: string }>(
      `SELECT seq, payload_json FROM events WHERE type = 'knowledge.auto_apply' AND seq < ?
       ORDER BY seq DESC LIMIT 1`,
      bound,
    )
    if (!row) return null
    const { state } = JSON.parse(row.payload_json) as EventPayload<'knowledge.auto_apply'>
    return { seq: row.seq, state }
  }

  function structure(draft: LedgerEventDraft, bound: number): Result<never> | null {
    if (!isKnowledgeEventType(draft.type)) return null
    if (draft.type === 'kb.missed') {
      const p = draft.payload
      if (p.workspace !== draft.workspace) return invalid('kb.missed 载荷里的项目与信封不一致')
      if (!p.reader.startsWith('task:')) return null
      const task = get<{ workspace: string }>(
        'SELECT workspace FROM tasks WHERE id = ?',
        p.reader.slice('task:'.length),
      )
      return task?.workspace === p.workspace ? null : invalid('搜索的任务不在这个项目')
    }
    if (draft.type === 'knowledge.auto_apply') {
      if (draft.actor !== draft.payload.by) {
        return fail('failure', 'actor_mismatch', '开关的写入者要与 by 一致', {
          type: draft.type,
          actor: draft.actor,
        })
      }
      const on = lastSwitch(bound)?.state === 'on'
      if ((draft.payload.state === 'on') === on) {
        return invalid(on ? '自动生效已经开着' : '自动生效没有开着，不能停用')
      }
      return null
    }
    if (
      draft.type !== 'suggestion.auto_approved' &&
      draft.type !== 'suggestion.judged' &&
      draft.type !== 'suggestion.reverted' &&
      draft.type !== 'suggestion.restored'
    ) {
      return null
    }
    const s = get<SuggestionFacts>(
      `SELECT workspace, kind, state, payload_json, decided_by, lane, verdict, reverted, restored
       FROM suggestions WHERE id = ?`,
      draft.payload.id,
    )
    if (s?.kind !== 'kb_diff') return invalid(`${draft.type} 只用于知识修改的建议`)
    if (s.workspace !== draft.workspace) return invalid('建议与处理事件必须在同一项目')
    switch (draft.type) {
      case 'suggestion.auto_approved': {
        if (s.state !== 'pending') return invalid('建议只能处理一次')
        if (s.lane !== 'auto') return invalid('这份修改没有标为可以自动生效')
        if (lastSwitch(bound)?.state !== 'on') return invalid('自动生效没有开着')
        const { path, after_digest } = (
          JSON.parse(s.payload_json) as Extract<SuggestionCreated, { kind: 'kb_diff' }>
        ).kb_diff
        const { effect } = draft.payload
        return effect.path === path && effect.after_digest === after_digest
          ? null
          : invalid('自动生效的效果与这份知识差异对不上')
      }
      case 'suggestion.judged': {
        if (s.lane !== 'auto') return invalid('只有标为可以自动生效的修改才记判断')
        if (s.verdict !== null) return invalid('一份修改只记一次判断')
        // 自动生效的（decided_by 是 hub）没有本人裁决，不记判断。
        const decided = s.decided_by === USER_ACTOR ? s.state : null
        const want = draft.payload.verdict === 'right' ? 'approved' : 'rejected'
        return decided === want ? null : invalid('判断要与本人的裁决一致')
      }
      case 'suggestion.reverted':
        if (s.state !== 'approved') return invalid('只能退回已生效的修改')
        return s.reverted === null ? null : invalid('一份修改只能退回一次')
      case 'suggestion.restored':
        if (s.reverted === null) return invalid('恢复结果只能跟在退回之后')
        return s.restored === null ? null : invalid('一份退回只有一条恢复结果')
    }
  }

  function gate(
    draft: LedgerEventDraft,
    ts: string,
    bound: number,
    batch: readonly LedgerEvent[],
  ): Result<never> | null {
    if (draft.type === 'suggestion.judged') {
      const prev = batch.at(-1)
      const want = draft.payload.verdict === 'right' ? 'suggestion.approved' : 'suggestion.rejected'
      return prev?.type === want &&
        (prev as Extract<LedgerEvent, { type: typeof want }>).payload.id === draft.payload.id
        ? null
        : invalid('判断要与同一条建议的批准或驳回同批写入，并紧跟在它后面')
    }
    if (draft.type === 'knowledge.auto_apply' && draft.payload.by === 'hub') {
      // 同批在先的退回已经进了投影，这里一起算到。
      const n = get<{ applied: number; wrong: number }>(
        `SELECT COUNT(*) AS applied,
           COALESCE(SUM(json_extract(reverted, '$.kind') = 'wrong'), 0) AS wrong
         FROM suggestions
         WHERE state = 'approved' AND decided_by = 'hub' AND decided_seq > ? AND decided_at >= ?`,
        lastSwitch(bound)?.seq ?? 0,
        new Date(Date.parse(ts) - AUTO_APPLY_WINDOW_DAYS * DAY_MS).toISOString(),
      )
      return n && autoApplyTripped(n) ? null : invalid('内容有误的没有多到要停用自动生效')
    }
    return null
  }

  return { structure, gate }
}
