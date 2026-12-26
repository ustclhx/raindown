import {
  AUTO_APPLY_TRIAL_SAMPLES,
  AUTO_APPLY_WINDOW_DAYS,
  type AutoApplyStatus,
  autoApplyReady,
  type EventPayload,
  type SqlValue,
} from '@raindown/core'

/**
 * 自动生效的开关与试判（add-knowledge-evolution design D5）：没有配置文件，也不另存计数，每次从账本投影现算，
 * 所以重放出来的一定一样。
 */

type Get = <T>(sql: string, ...params: SqlValue[]) => T | undefined

const DAY_MS = 86_400_000
/** 比任何时间都晚：不限制退回的时间。 */
const LAST_TS = '9999'

export interface AutoApplySwitch {
  seq: number
  at: string
  payload: EventPayload<'knowledge.auto_apply'>
}

export function createAutoApplyReader(get: Get) {
  /** 序号上界之前最近一次开关（可只看停用）；没有就是从没开过。 */
  function lastSwitch(bound: number, state?: 'off'): AutoApplySwitch | null {
    const row = get<{ seq: number; ts: string; payload_json: string }>(
      `SELECT seq, ts, payload_json FROM events WHERE type = 'knowledge.auto_apply' AND seq < ?
         ${state === undefined ? '' : `AND json_extract(payload_json, '$.state') = 'off'`}
       ORDER BY seq DESC LIMIT 1`,
      bound,
    )
    return row ? { seq: row.seq, at: row.ts, payload: JSON.parse(row.payload_json) } : null
  }

  /**
   * 最近一次开关之后、`ts` 往前 30 天内自动生效的：几条、其中"内容有误"几条。
   * `wrong` 是正要以"内容有误"退回、还没入账的那一条，一起算上；给了 `until` 就只算到那时退回的。
   */
  function recent(
    bound: number,
    ts: string,
    { wrong = '', until = LAST_TS }: { wrong?: string; until?: string } = {},
  ): { applied: number; wrong: number } {
    return (
      get<{ applied: number; wrong: number }>(
        `SELECT COUNT(*) AS applied,
           COALESCE(SUM(id = ? OR (json_extract(reverted, '$.kind') = 'wrong'
             AND json_extract(reverted, '$.at') <= ?)), 0) AS wrong
         FROM suggestions
         WHERE state = 'approved' AND decided_by = 'hub' AND decided_seq > ? AND decided_at >= ?`,
        wrong,
        until,
        lastSwitch(bound)?.seq ?? 0,
        new Date(Date.parse(ts) - AUTO_APPLY_WINDOW_DAYS * DAY_MS).toISOString(),
      ) ?? { applied: 0, wrong: 0 }
    )
  }

  /**
   * 这一轮（最近一次停用之后提出的）算数的样本：路径、基线、内容都相同的只留最后一次裁决，再按裁决先后取最近 50 条。
   * 批准后以"内容有误"退回的改算错。
   */
  function trial(bound: number): { judged: number; wrong: number } {
    return (
      get<{ judged: number; wrong: number }>(
        `WITH samples AS (
           SELECT decided_seq,
             verdict = 'wrong' OR COALESCE(json_extract(reverted, '$.kind') = 'wrong', 0) AS wrong,
             ROW_NUMBER() OVER (
               PARTITION BY json_extract(payload_json, '$.kb_diff.path'),
                 json_extract(payload_json, '$.kb_diff.base'),
                 json_extract(payload_json, '$.kb_diff.after_digest')
               ORDER BY decided_seq DESC) AS nth
           FROM suggestions WHERE lane = 'auto' AND counted = 1 AND created_seq > ?)
         SELECT COUNT(*) AS judged, COALESCE(SUM(wrong), 0) AS wrong FROM (
           SELECT wrong FROM samples WHERE nth = 1 ORDER BY decided_seq DESC LIMIT ?)`,
        lastSwitch(bound, 'off')?.seq ?? 0,
        AUTO_APPLY_TRIAL_SAMPLES,
      ) ?? { judged: 0, wrong: 0 }
    )
  }

  function status(now: Date): AutoApplyStatus {
    const bound = Number.MAX_SAFE_INTEGER
    const { judged, wrong } = trial(bound)
    const missing = AUTO_APPLY_TRIAL_SAMPLES - judged
    const off = lastSwitch(bound, 'off')
    return {
      state: lastSwitch(bound)?.payload.state === 'on' ? 'on' : 'trial',
      judged,
      wrong,
      missing,
      ready: autoApplyReady({ missing, wrong }),
      recent: recent(bound, now.toISOString()),
      last_off: off
        ? {
            by: off.payload.by,
            at: off.at,
            ...(off.payload.reason === undefined ? {} : { reason: off.payload.reason }),
          }
        : null,
    }
  }

  /** `after` 之后被 Raindown 停用时：停用那一刻的对错（之后才退回的不算进去）；没有为 null。 */
  function stoppedSince(after: number): { applied: number; wrong: number } | null {
    const off = lastSwitch(Number.MAX_SAFE_INTEGER, 'off')
    return off === null || off.seq <= after || off.payload.by !== 'hub'
      ? null
      : recent(off.seq, off.at, { until: off.at })
  }

  return { lastSwitch, recent, status, stoppedSince }
}
