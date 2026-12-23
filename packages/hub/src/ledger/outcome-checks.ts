import {
  checkJudgement,
  fail,
  isOutcomeEventType,
  type LedgerEvent,
  type LedgerEventDraft,
  MAX_SAMPLES_MAX,
  measureDigest,
  type OutcomeFixed,
  type OutcomeJudged,
  type OutcomeTallied,
  PENDING_OUTCOMES_MAX,
  type ReportOutcomeRow,
  type Result,
  type SqlValue,
} from '@raindown/core'

/**
 * 决策成效三种事件的账本核对（add-decision-outcomes design D7；tasks 4.3）。
 *
 * 分三处，互不混用：
 * - `structure`：写入与重放共用，只看事件自身（信封的项目与载荷一致）。写入者只许中枢由 store 的
 *   `EVENT_ACTORS` 统一挡，载荷模式由 `parseLedgerEventDraft` 先验。
 * - `gate`：**只在写入收口**逐条核对这一批的实际日期与时区、重算的度量摘要、在测状态与上限、计数日期、
 *   按已记计数重算的结论。重放不调用：不读当前配置、时钟、时区库或知识库，以后收紧这里的规则，旧事件照样能重放。
 * - `finishBatch`：只在写入收口，一批写完后核对日报的成效行与本批判定一一对应。
 *
 * 唯一性不靠先查再写：同一决策同时一份在测、同一度量同一天一条计数、同一份度量一次判定，由数据库的
 * 部分唯一索引保证（`schema.ts`），同一批里的重复也会撞上；store 把撞索引转成 `duplicate_event`。
 */

type Get = <T>(sql: string, ...params: SqlValue[]) => T | undefined
type All = <T>(sql: string, ...params: SqlValue[]) => T[]

/** 算日报那一批的上下文（第 5 节传入）：整批开始时取一次的实际日期与中枢时区名。 */
export interface OutcomeBatch {
  today: string
  timezone: string
}

const invalid = (message: string): Result<never> => fail('failure', 'invalid_event', message)

type OutcomeDraft = Extract<
  LedgerEventDraft,
  { type: 'outcome.fixed' | 'outcome.tallied' | 'outcome.judged' }
>

/** 投影里一份度量的样子。 */
interface OutcomeRow {
  workspace: string
  state: 'pending' | 'judged'
  fixed_json: string
}

export interface OutcomeChecks {
  structure(draft: LedgerEventDraft): Result<never> | null
  gate(draft: LedgerEventDraft, batch: OutcomeBatch | undefined): Result<never> | null
  finishBatch(written: readonly LedgerEvent[]): Result<never> | null
  /** 某份度量已记下的全部计数，按日期排（走 `events_outcome_tallied` 索引）。 */
  talliesOf(record: string): OutcomeTallied[]
}

/** 成效投影的列。 */
export const OUTCOME_SELECT = `SELECT record, workspace, decision, state, judge_on, digest, fixed_seq,
  judged_seq, fixed_json, judged_json FROM outcomes`

/**
 * 两个高频读：一份度量的全部计数（判定时）、全部在测的（每批一次）。测试用 EXPLAIN QUERY PLAN 核对它们走索引。
 */
export const OUTCOME_QUERIES = {
  tallies: `SELECT payload_json FROM events
    WHERE type = 'outcome.tallied' AND json_extract(payload_json, '$.record') = ?
    ORDER BY json_extract(payload_json, '$.date')`,
  pending: `${OUTCOME_SELECT} WHERE state = 'pending' ORDER BY judge_on, workspace, decision`,
  // 读一条决策时（`kb_get`，第 6 节）：项目与决策标识一起匹配，在测的走部分唯一索引，已判的走 `outcomes_decision`。
  decisionPending: `${OUTCOME_SELECT} WHERE workspace = ? AND decision = ? AND state = 'pending'`,
  decisionJudged: `${OUTCOME_SELECT} WHERE workspace = ? AND decision = ? AND state = 'judged'
    ORDER BY judged_seq DESC LIMIT ?`,
} as const

export function createOutcomeChecks(q: { get: Get; all: All }): OutcomeChecks {
  const { get, all } = q

  const rowOf = (record: string) =>
    get<OutcomeRow>('SELECT workspace, state, fixed_json FROM outcomes WHERE record = ?', record)

  function talliesOf(record: string): OutcomeTallied[] {
    return all<{ payload_json: string }>(OUTCOME_QUERIES.tallies, record).map(
      (r) => JSON.parse(r.payload_json) as OutcomeTallied,
    )
  }

  function structure(draft: LedgerEventDraft): Result<never> | null {
    if (draft.type === 'outcome.fixed' && draft.payload.workspace !== draft.workspace) {
      return invalid('outcome.fixed 载荷里的项目与信封不一致')
    }
    return null
  }

  /** 计数与判定指向的那份度量：存在、在测、与信封同一个项目。 */
  function pendingFixed(d: OutcomeDraft, record: string): Result<never> | OutcomeFixed {
    const row = rowOf(record)
    if (!row) return invalid(`${d.type} 指向的成效不存在`)
    if (row.workspace !== d.workspace) return invalid(`${d.type} 的项目与生效时不同`)
    if (row.state !== 'pending') return invalid(`${d.type} 指向的成效已经判过`)
    return JSON.parse(row.fixed_json) as OutcomeFixed
  }

  function gate(draft: LedgerEventDraft, batch: OutcomeBatch | undefined): Result<never> | null {
    if (!isOutcomeEventType(draft.type)) return null
    const d = draft as OutcomeDraft
    if (batch === undefined) return invalid('成效事件只能在算日报的那一批里写')
    switch (d.type) {
      case 'outcome.fixed': {
        const p = d.payload
        if (p.fixed_on !== batch.today) return invalid('生效日期要等于这一批的实际日期')
        if (p.timezone !== batch.timezone) return invalid('生效时的时区要等于这一批的时区')
        if (p.digest !== measureDigest(p.measure, p.judge_on)) {
          return invalid('成效目标摘要与成效目标和判定日对不上')
        }
        const judged = get(
          `SELECT 1 FROM outcomes WHERE workspace = ? AND decision = ? AND digest = ?
             AND state = 'judged' AND cut IS NULL LIMIT 1`,
          p.workspace,
          p.decision,
          p.digest,
        )
        if (judged) return invalid('同一写法已经有过到期判定，不再生效')
        const pending =
          get<{ n: number }>("SELECT COUNT(*) AS n FROM outcomes WHERE state = 'pending'")?.n ?? 0
        if (pending >= PENDING_OUTCOMES_MAX) {
          return invalid(`观察中的成效最多 ${PENDING_OUTCOMES_MAX} 项`)
        }
        return null
      }
      case 'outcome.tallied': {
        const p = d.payload
        const fixed = pendingFixed(d, p.record)
        if ('ok' in fixed) return fixed
        if (p.reasons.includes('timezone_changed') !== (fixed.timezone !== batch.timezone)) {
          return invalid('时区变化的记录要与生效时和本批的时区一致')
        }
        if (p.counted + p.unknown > MAX_SAMPLES_MAX) {
          return invalid('有效和没测成的总数不能超过单个数据源的保留上限')
        }
        if (p.date < fixed.first_day || p.date > fixed.last_day) {
          return invalid('计数的日期要在观察期内')
        }
        if (!(p.date < batch.today)) return invalid('只能记已经结束的一天')
        return null
      }
      case 'outcome.judged': {
        const p = d.payload
        const fixed = pendingFixed(d, p.record)
        if ('ok' in fixed) return fixed
        if (p.judged_on !== batch.today) return invalid('判定日期要等于这一批的实际日期')
        // 本批已写的计数在同一事务里看得到：判定按入账后的全部计数重算。
        if (!checkJudgement(fixed, talliesOf(p.record), p)) {
          return invalid('判定与生效的目标或已记的统计对不上')
        }
        return null
      }
    }
  }

  function finishBatch(written: readonly LedgerEvent[]): Result<never> | null {
    const judged = new Map<string, OutcomeJudged>()
    for (const e of written)
      if (e.type === 'outcome.judged') judged.set(e.payload.record, e.payload)
    const reports = written.filter((e) => e.type === 'report.daily')
    if (reports.length !== 1 && written.some((e) => isOutcomeEventType(e.type))) {
      return invalid('成效事件必须与一份日报同批写入')
    }
    for (const r of reports) {
      const rows: readonly ReportOutcomeRow[] = r.payload.outcomes ?? []
      if (rows.length !== judged.size) return invalid('日报的成效行要与本批判定一一对应')
      for (const row of rows) {
        const j = judged.get(row.record)
        const fixed = rowOf(row.record)
        if (!j || !fixed) return invalid('日报的成效行要与本批判定一一对应')
        const f = JSON.parse(fixed.fixed_json) as OutcomeFixed
        if (
          row.decision !== f.decision ||
          row.title !== f.title ||
          row.verdict !== j.verdict ||
          row.cut !== j.cut
        ) {
          return invalid('日报的成效行要与判定及生效的决策一致')
        }
      }
    }
    return null
  }

  return { structure, gate, finishBatch, talliesOf }
}
