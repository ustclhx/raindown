import {
  EVERY_KEY_PREFIX,
  type EventOf,
  type FlowFact,
  type FlowInput,
  type FlowMissing,
  type FlowPause,
  flowSeats,
  type LedgerEvent,
  type NormalizedField,
  parseRoleActor,
  type RunFacts,
  type RunPinned,
  type SqlValue,
  type Statement,
  samePause,
} from '@raindown/core'
import type { SettleOutcome } from '../delivery/hooks.ts'
import type { FlowRunRow } from '../flows/types.ts'
import { FLOW_EVENTS_WHERE } from './schema.ts'

/**
 * 工作流运行在账本里的投影和读法（add-flows 3.2）。`flow_runs` 只由 `flow.*` 事件得出；
 * 走到哪了由 `flowFacts` 给的事实现算。读法只给中枢自己推进和使用者的页面，不直接给角色。
 */

// ---------- 投影 ----------

type RawRun = Omit<FlowRunRow, 'pauses' | 'legacy'> & { pauses: string; legacy: number }
const rowOf = (r: RawRun): FlowRunRow => ({
  ...r,
  legacy: r.legacy === 1,
  pauses: JSON.parse(r.pauses) as FlowPause[],
})
const RUN_COLUMNS =
  'r.run_id, r.workspace, r.flow_id, r.state, r.started_seq, r.seats, r.legacy, r.pauses, r.ended_seq'

/** 由 `apply.ts` 对每条事件调用；不是工作流的事件不管。 */
export function createFlowApplier(stmt: (sql: string) => Statement): (e: LedgerEvent) => void {
  const setPauses = (run_id: string, change: (now: FlowPause[]) => FlowPause[]) => {
    const row = stmt('SELECT pauses FROM flow_runs WHERE run_id = ?').get(run_id) as {
      pauses: string
    }
    stmt('UPDATE flow_runs SET pauses = ? WHERE run_id = ?').run(
      JSON.stringify(change(JSON.parse(row.pauses) as FlowPause[])),
      run_id,
    )
  }
  return (e) => {
    switch (e.type) {
      case 'flow.started':
        stmt(
          `INSERT INTO flow_runs (run_id, workspace, flow_id, state, started_seq, seats, legacy, pauses)
           VALUES (?, ?, ?, 'running', ?, ?, ?, '[]')`,
        ).run(
          e.payload.run_id,
          e.workspace ?? null,
          e.payload.flow_id,
          e.seq,
          flowSeats(e.payload.definition),
          'pinned' in e.payload ? 0 : 1,
        )
        return
      case 'flow.paused': {
        const { run_id, ...pause } = e.payload
        setPauses(run_id, (now) => [...now, pause])
        return
      }
      case 'flow.pause_cleared': {
        const { run_id, ...pause } = e.payload
        setPauses(run_id, (now) => now.filter((p) => !samePause(p, pause)))
        return
      }
      case 'flow.ended':
        stmt(`UPDATE flow_runs SET state = ?, ended_seq = ?, pauses = '[]' WHERE run_id = ?`).run(
          e.payload.how,
          e.seq,
          e.payload.run_id,
        )
        return
      default:
        // 使用者的决定只留在事件表里，由 `flowFacts` 读。
        return
    }
  }
}

// ---------- 查 ----------

export interface FlowQuery {
  get: <T>(sql: string, ...params: SqlValue[]) => T | undefined
  all: <T>(sql: string, ...params: SqlValue[]) => T[]
}

export const findRun = (q: FlowQuery, run_id: string): FlowRunRow | null => {
  const row = q.get<RawRun>(`SELECT ${RUN_COLUMNS} FROM flow_runs r WHERE r.run_id = ?`, run_id)
  return row === undefined ? null : rowOf(row)
}

/** 开始那一条写的；升级前的没有 `pinned`。 */
export const startedOf = (q: FlowQuery, run: FlowRunRow): EventOf<'flow.started'>['payload'] =>
  JSON.parse(
    q.get<{ payload: string }>(
      'SELECT payload_json AS payload FROM events WHERE seq = ?',
      run.started_seq,
    )?.payload as string,
  )

/**
 * 这次运行和它全部任务最新一条事件的序号，只看 `bound` 之前的。检查结果、自动完成这些不转成事实的也算；
 * 收件箱提醒不改变运行，不算。写入时同一批排在前面的已经在事件表里，自然算进去。
 */
export const runSeq = (q: FlowQuery, run_id: string, bound: number): number =>
  q.get<{ seq: number | null }>(
    `SELECT MAX(seq) AS seq FROM (
       SELECT MAX(seq) AS seq FROM events
        WHERE ${FLOW_EVENTS_WHERE} AND json_extract(payload_json, '$.run_id') = ? AND seq < ?
       UNION ALL
       SELECT (SELECT MAX(e.seq) FROM events e
                WHERE e.task_id = t.id AND e.seq < ? AND e.type LIKE 'task.%') AS seq
         FROM tasks t WHERE t.flow_run = ?)`,
    run_id,
    bound,
    bound,
    run_id,
  )?.seq ?? 0

// ---------- 事实 ----------

/** 同一批里还没写下的：使用者的决定，或者一次上报。它们排在这一批的最前面。 */
export type FlowPending = { at: number } & (
  | { kind: 'decided'; decision: Extract<FlowFact, { kind: 'decided' }>['decision'] }
  | { kind: 'report'; task_id: string; outcome: SettleOutcome }
)

/** 只看账本的事实；角色和读不读得到固定的页，由调用方此刻读好再放进来。`external` 按建的先后排。 */
export type LedgerRunFacts = Omit<RunFacts, 'roles' | 'pages' | 'lost'> & { pinned: RunPinned }

const choicesOf = (fields: readonly NormalizedField[]): Record<string, string> =>
  Object.fromEntries(fields.flatMap((f) => (f.type === 'choice' ? [[f.name, f.choice]] : [])))

/** 逐条转成事实。`external` 记着每张任务到这一条为止累计的外部标记，和投影里的规则相同。 */
function toFacts(events: readonly LedgerEvent[], external: Set<string>): FlowFact[] {
  const facts: FlowFact[] = []
  /** 每个位置此刻最新的一张。 */
  const latest = new Map<string, string>()
  const inherit = (id: string, inputs: readonly FlowInput[], missing: readonly FlowMissing[]) => {
    const absent = missing.map((m) => latest.get(`${m.step}/${m.seat}`))
    if (
      [...inputs.map((i) => i.task_id), ...absent].some((t) => t !== undefined && external.has(t))
    )
      external.add(id)
  }
  for (const e of events) {
    const base = { seq: e.seq, at: Date.parse(e.ts) }
    const task = { ...base, task_id: e.task_id as string }
    switch (e.type) {
      case 'task.created': {
        const basis = e.payload.basis
        if (basis?.kind !== 'flow') break
        if (e.payload.provenance !== undefined) external.add(task.task_id)
        const { step, seat, round, inputs, missing } = basis
        inherit(task.task_id, inputs, missing)
        latest.set(`${step}/${seat}`, task.task_id)
        const to = e.payload.contract.assignee as string
        facts.push({ ...task, kind: 'created', step, seat, round, inputs, missing, to })
        break
      }
      case 'task.claimed':
      case 'task.reclaimed':
        facts.push({
          ...task,
          kind: 'claimed',
          role: parseRoleActor(e.payload.claimant) as string,
          claim_id: e.payload.claim_id,
        })
        break
      case 'task.submitted': {
        const p = e.payload
        if (p.provenance !== undefined) external.add(task.task_id)
        facts.push({
          ...task,
          kind: 'submitted',
          role: parseRoleActor(e.actor) as string,
          submission_id: p.submission_id,
          choices: choicesOf(p.fields),
          model: p.model ?? null,
          external: external.has(task.task_id),
        })
        break
      }
      case 'task.failed':
        if (e.payload.provenance !== undefined) external.add(task.task_id)
        facts.push({
          ...task,
          kind: 'failed',
          role: parseRoleActor(e.actor) as string,
          reason: e.payload.message,
        })
        break
      case 'task.blocked':
        // 提问和报卡住都是停下来等使用者答复。
        if (e.payload.provenance !== undefined) external.add(task.task_id)
        facts.push({ ...task, kind: 'asked' })
        break
      case 'task.replied':
        facts.push({ ...task, kind: 'answered' })
        break
      case 'task.unblocked':
        if (e.payload.resumed) facts.push({ ...task, kind: 'resumed' })
        break
      case 'task.claim_expired':
        facts.push({ ...task, kind: 'expired' })
        break
      case 'task.handed_off': {
        const to = parseRoleActor(e.payload.to_claim?.claimant ?? '')
        if (to !== null) facts.push({ ...task, kind: 'handed_off', to })
        break
      }
      case 'task.requeued': {
        const p = e.payload
        const to = p.assignee as string
        if (p.reason === 'flow_backup') facts.push({ ...task, kind: 'backup', to })
        if (p.reason !== 'flow_rework') break
        const [inputs, missing] = [p.inputs ?? [], p.missing ?? []]
        inherit(task.task_id, inputs, missing)
        const round = p.round as number
        facts.push({ ...task, kind: 'reworked', to, round, inputs, missing })
        break
      }
      case 'task.cancelled':
        facts.push({ ...task, kind: 'cancelled' })
        break
      case 'flow.decided': {
        const { run_id: _run, seen: _seen, ...decision } = e.payload
        facts.push({ ...base, kind: 'decided', decision })
        break
      }
      case 'flow.paused':
      case 'flow.pause_cleared': {
        const { run_id: _run, ...pause } = e.payload
        facts.push({ ...base, kind: e.type === 'flow.paused' ? 'paused' : 'pause_cleared', pause })
        break
      }
      case 'flow.ended':
        facts.push({ ...base, kind: 'ended', how: e.payload.how })
        break
    }
  }
  return facts
}

/** `LedgerStore` 里工作流的几个读法。 */
export interface FlowReads {
  flowRun(run_id: string): FlowRunRow | null
  flowRuns(filter?: {
    workspace?: string
    /** 哪一页做法开的。 */
    page?: string | undefined
    state?: FlowRunRow['state']
    limit?: number
  }): FlowRunRow[]
  flowSeatsBetween(workspace: string, fromIso: string, toIso: string): number
  isLegacyRun(run_id: string): boolean
  flowRunSeq(run_id: string): number
  flowTasks(run_id: string): string[]
  flowFacts(run_id: string, pending?: FlowPending): LedgerRunFacts | null
  lastPlanned(workspace: string, page: string, until: string): PlannedRecord | null
  openMissed(): MissedEvent[]
}

export type MissedEvent = EventOf<'flow.missed'>
/** 一个计划时刻留下的那一条：开始了，或者没开成。 */
export type PlannedRecord = { planned: string } & (
  | { event: EventOf<'flow.started'> }
  | { event: MissedEvent }
)

export function createFlowReads(
  q: FlowQuery & {
    events: (sql: string, ...params: SqlValue[]) => LedgerEvent[]
    /** 即将分配的序号。 */
    nextSeq: () => number
  },
): FlowReads {
  /** 还没写下的那几条：序号接着往后排，返回事实和这几条里最后一条的序号。 */
  const pendingFacts = (
    run_id: string,
    p: FlowPending,
    external: ReadonlySet<string>,
  ): { facts: FlowFact[]; seq: number } => {
    let seq = q.nextSeq()
    if (p.kind === 'decided')
      return { facts: [{ kind: 'decided', seq, at: p.at, decision: p.decision }], seq }
    const { task_id, outcome } = p
    const holder = q.get<{ claimant: string; status: string }>(
      `SELECT c.claimant, t.status FROM tasks t JOIN task_claims c ON c.task_id = t.id
        WHERE t.id = ? AND t.flow_run = ? AND c.state = 'active'`,
      task_id,
      run_id,
    )
    if (holder === undefined)
      throw new Error('这次运行里没有这张任务，或者此刻没有人在做，不会有还没写下的上报')
    const facts: FlowFact[] = []
    // 没等到回答就交的，同一批先写恢复。
    if (holder.status === 'blocked') facts.push({ kind: 'resumed', seq: seq++, at: p.at, task_id })
    const own = { seq, at: p.at, task_id, role: parseRoleActor(holder.claimant) as string }
    if (outcome.kind === 'failed') {
      facts.push({ ...own, kind: 'failed', reason: outcome.reason })
      return { facts, seq }
    }
    const s = outcome.submission
    facts.push({
      ...own,
      kind: 'submitted',
      submission_id: s.submission_id,
      choices: choicesOf(s.fields),
      model: s.model ?? null,
      external: external.has(task_id) || s.external,
    })
    // 后面紧跟检查结果和自动完成：工作流的任务交了当场就判完（D2）。
    return { facts, seq: seq + 2 }
  }

  return {
    flowRun: (run_id) => findRun(q, run_id),
    flowRuns({ workspace, page, state, limit } = {}) {
      const where = ['1 = 1']
      const params: SqlValue[] = []
      if (workspace !== undefined) {
        where.push('r.workspace = ?')
        params.push(workspace)
      }
      if (page !== undefined) {
        where.push('r.flow_id = ?')
        params.push(page)
      }
      if (state !== undefined) {
        where.push('r.state = ?')
        params.push(state)
      }
      return q
        .all<RawRun>(
          `SELECT ${RUN_COLUMNS} FROM flow_runs r WHERE ${where.join(' AND ')}
            ORDER BY r.started_seq DESC LIMIT ?`,
          ...params,
          limit ?? -1,
        )
        .map(rowOf)
    },
    flowSeatsBetween: (workspace, fromIso, toIso) =>
      q.get<{ n: number }>(
        `SELECT COALESCE(SUM(r.seats), 0) AS n FROM flow_runs r JOIN events e ON e.seq = r.started_seq
          WHERE r.workspace = ? AND e.ts >= ? AND e.ts < ?`,
        workspace,
        fromIso,
        toIso,
      )?.n ?? 0,
    lastPlanned(workspace, page, until) {
      const prefix = `${EVERY_KEY_PREFIX}${page}:`
      const [event] = q.events(
        `SELECT * FROM events
          WHERE ${FLOW_EVENTS_WHERE} AND type IN ('flow.started', 'flow.missed') AND workspace = ?
            AND substr(json_extract(payload_json, '$.key'), 1, ?) = ?
            AND json_extract(payload_json, '$.key') <= ?
          ORDER BY json_extract(payload_json, '$.key') DESC LIMIT 1`,
        workspace,
        prefix.length,
        prefix,
        prefix + until,
      ) as (EventOf<'flow.started'> | EventOf<'flow.missed'>)[]
      if (event === undefined) return null
      return { planned: event.payload.key.slice(prefix.length), event } as PlannedRecord
    },
    openMissed() {
      const latest = q.events(
        `SELECT m.* FROM events m
          WHERE ${FLOW_EVENTS_WHERE.replaceAll('type', 'm.type')} AND m.type = 'flow.missed'
            AND NOT EXISTS (
              SELECT 1 FROM events x
               WHERE ${FLOW_EVENTS_WHERE.replaceAll('type', 'x.type')}
                 AND x.workspace = m.workspace AND x.seq > m.seq
                 AND json_extract(m.payload_json, '$.page') = CASE x.type
                       WHEN 'flow.missed' THEN json_extract(x.payload_json, '$.page')
                       WHEN 'flow.started' THEN json_extract(x.payload_json, '$.flow_id') END)
          ORDER BY m.seq`,
      ) as MissedEvent[]
      // 记得晚了、这中间已经开始过一次的，也算后来开始过。
      return latest.filter(({ workspace, payload: { page, planned } }) => {
        const [started] = q.events(
          `SELECT * FROM events
            WHERE ${FLOW_EVENTS_WHERE} AND type = 'flow.started' AND workspace = ?
              AND json_extract(payload_json, '$.flow_id') = ?
            ORDER BY ts DESC LIMIT 1`,
          workspace as string,
          page,
        )
        return started === undefined || Date.parse(started.ts) < new Date(planned).getTime()
      })
    },
    isLegacyRun: (run_id) => findRun(q, run_id)?.legacy === true,
    flowRunSeq: (run_id) => runSeq(q, run_id, q.nextSeq()),
    flowTasks: (run_id) =>
      q
        .all<{ id: string }>('SELECT id FROM tasks WHERE flow_run = ? ORDER BY created_seq', run_id)
        .map((t) => t.id),
    flowFacts(run_id, pending) {
      const run = findRun(q, run_id)
      if (run === null) return null
      const started = startedOf(q, run)
      if (!('pinned' in started)) return null
      const events = q.events(
        `SELECT * FROM events
          WHERE ${FLOW_EVENTS_WHERE} AND json_extract(payload_json, '$.run_id') = ?
         UNION ALL
         SELECT e.* FROM tasks t JOIN events e ON e.task_id = t.id
          WHERE t.flow_run = ? AND e.type LIKE 'task.%'
         ORDER BY seq`,
        run_id,
        run_id,
      )
      const external = new Set<string>()
      const facts = toFacts(events, external)
      const more = pending === undefined ? null : pendingFacts(run_id, pending, external)
      const marking =
        pending?.kind === 'report' &&
        (pending.outcome.kind === 'failed'
          ? pending.outcome.external
          : pending.outcome.submission.external)
          ? pending.task_id
          : null
      return {
        run_id,
        workspace: run.workspace,
        definition: started.definition,
        pinned: started.pinned,
        seq: more?.seq ?? (events.at(-1)?.seq as number),
        started_at: Date.parse(events[0]?.ts as string),
        facts: more === null ? facts : [...facts, ...more.facts],
        external: q
          .all<{ id: string }>(
            `SELECT id FROM tasks WHERE flow_run = ? AND (external IS NOT NULL OR id = ?)
              ORDER BY created_seq`,
            run_id,
            marking,
          )
          .map((t) => t.id),
      }
    },
  }
}
