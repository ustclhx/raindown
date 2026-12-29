import {
  type CheckResult,
  type EventPayload,
  type EvidenceAttemptFact,
  evidenceAckProblem,
  evidenceStatusOf,
  fail,
  HUB_PROBE_CHECKER,
  isKeyActorName,
  type LedgerEvent,
  type LedgerEventDraft,
  OBSERVATION_EVENT_SCOPES,
  OBSERVATION_EVENT_WRITERS,
  type ObservationEventType,
  type PinnedDeliverable,
  parseRoleActor,
  REPORT_BOTS_NEW_MAX,
  REPORT_KNOWLEDGE_NEW_MAX,
  type ReportKnowledge,
  type Result,
  reportDailyWriteProblem,
  reportPatrolOf,
  reviewGroup,
  roleActor,
  type SqlValue,
  type SubmissionOutcome,
  type SuggestionCreated,
  scheduleGroup,
  signOffReason,
  submissionOutcome,
  type TaskStatus,
  TERMINAL_STATUSES,
  triageGroup,
  USER_ACTOR,
} from '@raindown/core'
import { actsOf, submittedVerdict } from '../delivery/approval.ts'
import {
  blockedByUnclear,
  type CheckedNorm,
  type NormReviews,
  type ReviewEnd,
} from './norm-reviews.ts'

/**
 * 监测与分诊新事件与扩展字段的账本核对（add-observations-and-triage D14、D15、D17、D22；tasks 1B.1）。
 *
 * 分两处，互不混用：
 * - `validate`：逐条核对**此前的固定事实**（写入与重放共用）：写入者、信封与载荷里的同名引用、状态键、
 *   建议只处理一次、同一日期一份日报、审查与取证属于哪张任务的哪份结果单。只读账本与投影，不读文件、
 *   不看权限、不重发网络、不按机器时区重算日期。
 * - `finishBatch`：**只在写入收口**核对同批的配对（照试单 `trialBatch` 的做法），缺配对整批回滚；
 *   重放时不调用。
 *
 * 写入时 `batch` 是这一批里已经写进去的事件（按顺序）；重放时为 null。
 */

type Get = <T>(sql: string, ...params: SqlValue[]) => T | undefined
type All = <T>(sql: string, ...params: SqlValue[]) => T[]

const invalid = (message: string, details?: unknown): Result<never> =>
  fail('failure', 'invalid_event', message, details)
const actorMismatch = (type: string, actor: string, want: string): Result<never> =>
  fail('failure', 'actor_mismatch', `${type} 只接受 ${want} 写入（实际为 ${actor}）`, {
    type,
    actor,
  })
const transition = (type: string, why: string, from: TaskStatus | null): Result<never> =>
  fail('failure', 'invalid_transition', why, { from, type })

const isObservationType = (type: string): type is ObservationEventType =>
  Object.hasOwn(OBSERVATION_EVENT_SCOPES, type)

const isTerminal = (s: TaskStatus) => (TERMINAL_STATUSES as readonly TaskStatus[]).includes(s)

/** 一张任务建单时的事实（取自它的 task.created）。 */
interface Created {
  seq: number
  actor: string
  workspace: string
  status: TaskStatus
  payload: EventPayload<'task.created'>
}

type EventOf<T extends LedgerEvent['type']> = Extract<LedgerEvent, { type: T }>
/** 规范复核结束的几种写法，和到时间了、要接着取消的两种。 */
const REVIEW_ENDS: ReadonlySet<string> = new Set([
  'task.auto_closed',
  'task.failed',
  'task.cancelled',
])
const LAPSED: ReadonlySet<string> = new Set(['task.claim_expired', 'task.pickup_overdue'])
/** 原任务不再等验收的几种写法。 */
const LEAVES_VERIFYING: ReadonlySet<string> = new Set([
  'task.accepted',
  'task.auto_accepted',
  'task.returned',
  'task.handed_off',
  'task.cancelled',
])

type TaskCreatedDraft = Extract<LedgerEventDraft, { type: 'task.created' }>

/** 约定副本里中枢取证那一条（每份约定最多一条）。 */
function hubProbeChecks(pinned: PinnedDeliverable | undefined) {
  return (pinned?.spec.checks ?? []).filter((c) => c.checker === HUB_PROBE_CHECKER)
}

/** 结果单的去向；`auto` 且约定有中枢取证时带依据的是第几次。 */
export interface Settlement {
  outcome: SubmissionOutcome
  evidence_attempt?: number
  /** 交的时候写的重要的事有对不上的：只能在网页上看着原因签收，不给平台（add-conversation D12）。 */
  web_only?: true
  /** 由角色核的规范各得出什么；没有这样的规范时不写。 */
  norms?: CheckedNorm[]
}
export interface SettlementOptions {
  /** 核这份结果的一张复核正要这样结束，还没写下。 */
  ending?: { review: string; end: ReviewEnd } | undefined
  /** 重放只核结构：规范核得怎样不再算一遍，它们的规矩以后可能变。 */
  replaying?: boolean
}

export interface ObservationChecks {
  validate(
    draft: LedgerEventDraft,
    bound: number,
    batch: readonly LedgerEvent[] | null,
  ): Result<never> | null
  openReviews(taskId: string): string[]
  /** 写入收口：一批写完之后核对同批配对。 */
  finishBatch(written: readonly LedgerEvent[]): Result<never> | null
  /**
   * 一份结果单按账本事实该怎么结束（add-auto-accept D1）：合同、约定副本、检查结果、最新一次取证。
   * 试单、自动化开的审查、规范复核与没有检查记录的为 null。
   */
  settlement(
    taskId: string,
    submissionId: string,
    bound: number,
    o?: SettlementOptions,
  ): Settlement | null
  /** 某张任务在序号上界之前的全部取证尝试（D22：按任务历史回查，不只看投影）。 */
  evidenceAttempts(taskId: string, bound: number): EvidenceAttemptFact[]
}

export function createObservationChecks(q: {
  get: Get
  all: All
  latestKnowledgeReport(before: string): { knowledge: ReportKnowledge } | null
  latestBotsReport(before: string): { bots: import('@raindown/core').ReportBotsRead } | null
  latestProgressKeys(before: string): readonly string[]
  /** 这张任务在序号上界之前的事件。 */
  taskEvents(taskId: string, bound: number): LedgerEvent[]
  reviews: NormReviews
}): ObservationChecks {
  const { get, all, reviews } = q

  /** 任务建单时的事实与当前状态；任务不存在时为 null。 */
  const created = (taskId: string, bound: number): Created | null => {
    const row = get<{
      seq: number
      actor: string
      workspace: string
      payload_json: string
      status: TaskStatus
    }>(
      `SELECT e.seq, e.actor, e.workspace, e.payload_json, t.status FROM events e
         JOIN tasks t ON t.id = e.task_id
       WHERE e.task_id = ? AND e.type = 'task.created' AND e.seq < ? ORDER BY e.seq LIMIT 1`,
      taskId,
      bound,
    )
    return row
      ? {
          seq: row.seq,
          actor: row.actor,
          workspace: row.workspace,
          status: row.status,
          payload: JSON.parse(row.payload_json) as EventPayload<'task.created'>,
        }
      : null
  }

  const submissionOf = (taskId: string, submissionId: string) =>
    get<{ submitted_seq: number; state: string }>(
      'SELECT submitted_seq, state FROM task_submissions WHERE task_id = ? AND submission_id = ?',
      taskId,
      submissionId,
    )

  /** 一个 `opened` 是否已经被别的事件用过（自动建单与触发一对一）。 */
  const openedBefore = (taskId: string, bound: number) =>
    !!get(
      `SELECT 1 FROM events WHERE seq < ? AND type IN ('observation.crossed', 'automation.fired')
         AND json_extract(payload_json, '$.outcome') = 'opened'
         AND json_extract(payload_json, '$.task') = ? LIMIT 1`,
      bound,
      taskId,
    )

  function evidenceAttempts(taskId: string, bound: number): EvidenceAttemptFact[] {
    const rows = all<{ seq: number; type: string; payload_json: string }>(
      `SELECT seq, type, payload_json FROM events WHERE task_id = ? AND seq < ?
         AND type IN ('task.checked', 'task.evidence_checked') ORDER BY seq`,
      taskId,
      bound,
    )
    const attempts: EvidenceAttemptFact[] = []
    const find = (sub: string, attempt: number) =>
      attempts.find((a) => a.submission_id === sub && a.attempt === attempt)
    for (const row of rows) {
      if (row.type === 'task.checked') {
        const p = JSON.parse(row.payload_json) as EventPayload<'task.checked'>
        if (p.results.some((r) => r.outcome === 'pending')) {
          attempts.push({
            submission_id: p.submission_id,
            attempt: 1,
            started_seq: row.seq,
            finished: null,
            voided: false,
          })
        }
        continue
      }
      const p = JSON.parse(row.payload_json) as EventPayload<'task.evidence_checked'>
      if (p.phase === 'started') {
        attempts.push({
          submission_id: p.submission_id,
          attempt: p.attempt,
          started_seq: row.seq,
          finished: null,
          voided: false,
        })
      } else {
        const a = find(p.submission_id, p.attempt)
        if (a) a.finished = { outcome: p.outcome, code: p.code }
      }
    }
    // 停机作废：开始之后、上界之前有过 hub.started 而还没完成的尝试（投影规则，重放得出同一结果）。
    for (const a of attempts) {
      if (a.finished) continue
      a.voided = !!get(
        "SELECT 1 FROM events WHERE type = 'hub.started' AND seq > ? AND seq < ? LIMIT 1",
        a.started_seq,
        bound,
      )
    }
    return attempts
  }

  function settlement(
    taskId: string,
    submissionId: string,
    bound: number,
    { ending, replaying = false }: SettlementOptions = {},
  ): Settlement | null {
    const t = created(taskId, bound)
    if (t === null || t.payload.review_of !== undefined) return null
    if (reviews.targetOf(taskId) !== null) return null
    const c = t.payload.contract
    if (c.trial !== undefined) return null
    const row = get<{ checks_json: string | null }>(
      'SELECT checks_json FROM task_submissions WHERE task_id = ? AND submission_id = ?',
      taskId,
      submissionId,
    )
    if (!row?.checks_json) return null
    const status =
      hubProbeChecks(t.payload.deliverable).length > 0
        ? evidenceStatusOf(evidenceAttempts(taskId, bound), submissionId)
        : null
    const events = q.taskEvents(taskId, bound)
    const acts = actsOf(submittedVerdict(events, submissionId))
    const norms = replaying ? [] : reviews.checked(t.payload, taskId, submissionId, ending)
    const outcome = submissionOutcome({
      sign_off: signOffReason(c, t.payload.deliverable, acts),
      checks: JSON.parse(row.checks_json) as CheckResult[],
      evidence: status,
      norms: {
        verdicts: norms.map((n) => n.verdict),
        unclear: !replaying && blockedByUnclear(t.payload),
        returns: events.filter((e) => e.type === 'task.returned' && e.actor === 'hub').length,
      },
    })
    return {
      outcome,
      ...(status === null ? {} : { evidence_attempt: status.attempt }),
      ...(acts === 'owner' ? { web_only: true as const } : {}),
      ...(norms.length === 0 ? {} : { norms }),
    }
  }

  // ---------- task.created 的新字段（D14） ----------

  function createdProblem(draft: TaskCreatedDraft, bound: number): Result<never> | null {
    const p = draft.payload
    const actor = draft.actor
    // 对话来源的只读和外部标记由中枢填，写入者却是角色或本人（add-task-sharing-rules D9）。
    const fromChat = p.basis?.kind === 'chat'
    if (p.readonly !== undefined && actor !== 'hub' && actor !== USER_ACTOR && !fromChat) {
      return actorMismatch('只读任务', actor, 'hub 或使用者本人')
    }
    for (const field of ['automation', 'review_of', 'provenance'] as const) {
      if (p[field] !== undefined && actor !== 'hub' && !(field === 'provenance' && fromChat)) {
        return actorMismatch(`task.created 的 ${field}`, actor, 'hub')
      }
    }
    // 带外部标记的只能是只读的（add-task-sharing-rules D9）；没有来源的旧任务不管，重放照旧。
    if (p.basis !== undefined && p.provenance !== undefined && p.readonly !== true) {
      return invalid('带外部标记的任务必须是只读的')
    }
    if (p.suggestion !== undefined && actor !== USER_ACTOR) {
      return actorMismatch('task.created 的 suggestion', actor, '使用者本人')
    }
    const c = p.contract
    // 审查：automation.open = review 与 review_of 同时有或同时没有（普通任务不能冒用 review_of）。
    if ((p.review_of !== undefined) !== (p.automation?.open === 'review')) {
      return invalid('审查任务必须同时带 automation.open = review 与 review_of')
    }
    const a = p.automation
    if (a !== undefined) {
      if (!p.readonly || c.owner !== USER_ACTOR || c.trial)
        return invalid('自动化任务必须是本人负责的只读任务，不能是练习任务')
      const expected =
        a.open === 'triage'
          ? triageGroup(a.role, a.rule, a.cond)
          : a.open === 'task'
            ? scheduleGroup(a.role, a.rule, c.workspace)
            : p.review_of
              ? reviewGroup(a.role, a.rule, p.review_of.task, p.review_of.submission_id)
              : null
      if (a.group !== expected) return invalid('自动化任务的分组与规则、条件或审查对象对不上')
      if (c.assignee !== a.role) return invalid('自动化任务要指派给规则的主人')
      if (a.signals !== undefined && a.open !== 'task') {
        return invalid('只有定时规则建的任务能带知识线索')
      }
    }
    if (p.review_of !== undefined) {
      const target = created(p.review_of.task, bound)
      if (target === null) return invalid('审查对象不存在')
      if (target.workspace !== c.workspace) return invalid('审查任务要与原任务在同一个项目')
      if (
        get(
          `SELECT 1 FROM events WHERE type='task.created' AND json_extract(payload_json,'$.review_of.task')=? AND seq<? AND json_extract(payload_json,'$.automation.group')=? LIMIT 1`,
          p.review_of.task,
          bound,
          p.automation?.group ?? null,
        )
      )
        return invalid('同一份结果单的同一条规则不能重复建审查任务')
      if (target.payload.automation || target.payload.contract.trial)
        return invalid('不能审查练习任务或自动化任务')
      const latest = get<{ submission_id: string }>(
        'SELECT submission_id FROM task_submissions WHERE task_id=? ORDER BY submitted_seq DESC LIMIT 1',
        p.review_of.task,
      )
      if (latest?.submission_id !== p.review_of.submission_id) {
        return invalid('审查对象的结果单不属于原任务')
      }
      if (hubProbeChecks(p.deliverable).length > 0) return invalid('审查任务的约定不能含中枢取证')
    }
    const probes = hubProbeChecks(p.deliverable)
    if (probes.length > 1) return invalid('一份约定最多一项中枢取证')
    if ((probes.length === 1) !== (p.probe_snapshot !== undefined)) {
      return invalid('约定含中枢取证时必须带中枢固定的数据源快照，不含时不能带')
    }
    const probe = probes[0]
    if (probe && p.probe_snapshot) {
      const source = (probe.params as { source?: unknown }).source
      if (p.probe_snapshot.id !== source) return invalid('取证快照的数据源与约定里的不一致')
      if (p.probe_snapshot.workspace !== c.workspace) {
        return invalid('取证的数据源要与任务在同一个项目')
      }
    }
    return null
  }

  // ---------- 逐条：此前的事实 ----------

  function validate(
    draft: LedgerEventDraft,
    bound: number,
    batch: readonly LedgerEvent[] | null,
  ): Result<never> | null {
    // 接入密钥只能写数据源，不能写任何账本事件（D4）。
    if (isKeyActorName(draft.actor)) return actorMismatch(draft.type, draft.actor, '账本写入者')
    switch (draft.type) {
      case 'task.created':
        return createdProblem(draft, bound)
      case 'task.accepted': {
        const t = draft.task_id === undefined ? null : created(draft.task_id, bound)
        if (!t) return null
        const hubProbe = hubProbeChecks(t.payload.deliverable).length > 0
        const status = hubProbe
          ? evidenceStatusOf(
              evidenceAttempts(draft.task_id as string, bound),
              draft.payload.submission_id,
            )
          : null
        const problem = evidenceAckProblem({
          hub_probe: hubProbe,
          status,
          ack: draft.payload.evidence_ack,
        })
        return problem === null
          ? null
          : invalid(
              problem === 'not_allowed'
                ? '没有中枢取证或取证已通过时，签收不能带取证确认'
                : '签收的取证确认与这份结果单当前的取证不一致',
            )
      }
      default:
        break
    }
    if (!isObservationType(draft.type)) return null
    const want = OBSERVATION_EVENT_WRITERS[draft.type]
    if (want === 'hub' && draft.actor !== 'hub')
      return actorMismatch(draft.type, draft.actor, 'hub')
    if (want === 'user' && draft.actor !== USER_ACTOR) {
      return actorMismatch(draft.type, draft.actor, '使用者本人')
    }
    if (want === 'role' && parseRoleActor(draft.actor) === null) {
      return actorMismatch(draft.type, draft.actor, '提建议的角色')
    }
    const p = draft.payload as { task?: string; workspace?: string }
    if (OBSERVATION_EVENT_SCOPES[draft.type] === 'task' && p.task !== draft.task_id) {
      return invalid(`${draft.type} 载荷里的任务与信封不一致`)
    }
    if (p.workspace !== undefined && OBSERVATION_EVENT_SCOPES[draft.type] === 'workspace') {
      if (draft.type !== 'observation.recovered' && p.workspace !== draft.workspace) {
        return invalid(`${draft.type} 载荷里的项目与信封不一致`)
      }
    }
    return observationProblem(draft, bound, batch)
  }

  /** 引用的自动化任务：存在、带 automation、在同一个项目。 */
  const automationTask = (taskId: string, ws: string | undefined, bound: number) => {
    const t = created(taskId, bound)
    if (!t?.payload.automation) return null
    return t.workspace === ws ? t : null
  }

  function observationProblem(
    draft: LedgerEventDraft,
    bound: number,
    batch: readonly LedgerEvent[] | null,
  ): Result<never> | null {
    switch (draft.type) {
      case 'observation.crossed': {
        const p = draft.payload
        const k = p.key
        const state = get<{ state: string }>(
          'SELECT state FROM monitor_states WHERE role = ? AND rule = ? AND cond = ? AND subject_key = ?',
          k.role,
          k.rule,
          k.cond,
          k.subject_key,
        )
        if (state?.state === 'crossed') return invalid('这个状态键当前已越线，不能再写越线')
        const t = automationTask(p.task, draft.workspace, bound)
        const a = t?.payload.automation
        if (!t || !a) return invalid('越线指向的任务必须是同一项目里带自动化标记的任务')
        if (
          a.open !== 'triage' ||
          a.role !== k.role ||
          a.rule !== k.rule ||
          a.cond !== k.cond ||
          a.group !== triageGroup(k.role, k.rule, k.cond)
        ) {
          return invalid('越线指向的任务分组与状态键对不上')
        }
        if (p.outcome === 'attached' && isTerminal(t.status)) {
          return invalid('只能把越线加到没结束的任务上')
        }
        if (p.outcome === 'opened') {
          if (openedBefore(p.task, bound)) return invalid('这张任务已经由别的触发开过')
          if (
            batch !== null &&
            !batch.some((e) => e.type === 'task.created' && e.task_id === p.task)
          ) {
            return invalid('opened 的越线要与它建的任务同批写入，并写在任务之后')
          }
        }
        return null
      }
      case 'observation.recovered': {
        const p = draft.payload
        const k = p.key
        const state = get<{ state: string; crossed_seq: number | null; n: number }>(
          `SELECT state, crossed_seq, n FROM monitor_states
           WHERE role = ? AND rule = ? AND cond = ? AND subject_key = ?`,
          k.role,
          k.rule,
          k.cond,
          k.subject_key,
        )
        if (state?.state !== 'crossed') return invalid('这个状态键当前没有越线，不能写恢复')
        if (state.crossed_seq !== p.crossed_seq) return invalid('crossed_seq 不是这次越线')
        if (
          !get(
            'SELECT 1 FROM events WHERE seq = ? AND workspace = ?',
            p.crossed_seq,
            draft.workspace ?? null,
          )
        )
          return invalid('恢复与越线必须在同一个项目')
        if (p.samples.total !== state.n) return invalid('恢复用的条数要与那次越线的 n 相同')
        if (p.task !== undefined) {
          const t = automationTask(p.task, draft.workspace, bound)
          if (
            !t?.payload.automation ||
            t.payload.automation.group !== triageGroup(k.role, k.rule, k.cond)
          ) {
            return invalid('恢复指向的任务分组与状态键对不上')
          }
          if (isTerminal(t.status)) return invalid('只能把恢复加到没结束的任务上')
        }
        return null
      }
      case 'task.observed': {
        const p = draft.payload
        if (p.ref_seq >= bound) return invalid('ref_seq 要指向更早的观察事件')
        const ref = get<{ type: string; payload_json: string }>(
          'SELECT type, payload_json FROM events WHERE seq = ?',
          p.ref_seq,
        )
        const want = p.kind === 'crossed' ? 'observation.crossed' : 'observation.recovered'
        if (ref?.type !== want) return invalid('ref_seq 要指向种类相同的观察事件')
        const rp = JSON.parse(ref.payload_json) as {
          outcome?: string
          task?: string
          key: { role: string; rule: string; cond: string }
        }
        if (p.kind === 'crossed' && rp.outcome !== 'attached')
          return invalid('只有附加到已有任务的越线才写观察')
        if (rp.task !== p.task) return invalid('观察事件指向的不是这张任务')
        const t = created(p.task, bound)
        const group = triageGroup(rp.key.role, rp.key.rule, rp.key.cond)
        if (!t?.payload.automation || t.payload.automation.group !== group) {
          return invalid('观察指向不同分组的任务')
        }
        if (batch !== null && batch.at(-1)?.seq !== p.ref_seq) {
          return invalid('task.observed 要同批紧随它的观察事件')
        }
        return null
      }
      case 'automation.fired': {
        const p = draft.payload
        if (p.trigger === 'data') {
          const dup = get(
            `SELECT 1 FROM events WHERE type = 'automation.fired' AND seq < ?
               AND json_extract(payload_json, '$.trigger') = 'data'
               AND json_extract(payload_json, '$.role') = ? AND json_extract(payload_json, '$.rule') = ?
               AND json_extract(payload_json, '$.day') = ? AND json_extract(payload_json, '$.outcome') = ?
             LIMIT 1`,
            bound,
            p.role,
            p.rule,
            p.day,
            p.outcome,
          )
          if (dup) return invalid('数据规则每天每种原因只记一次')
          return null
        }
        if (p.trigger === 'schedule' && p.target.workspace !== draft.workspace) {
          return invalid('定时规则的目标项目与信封不一致')
        }
        if (p.trigger === 'delivered') {
          const target = created(p.target.task, bound)
          if (
            !target ||
            target.workspace !== draft.workspace ||
            !submissionOf(p.target.task, p.target.submission_id)
          ) {
            return invalid('审查触发的原任务不在这个项目')
          }
        }
        if (p.outcome === 'opened') {
          const t = automationTask(p.task, draft.workspace, bound)
          const a = t?.payload.automation
          if (!a || a.role !== p.role || a.rule !== p.rule) {
            return invalid('opened 指向的任务必须带同一条规则的自动化标记')
          }
          const review = t?.payload.review_of
          if (
            p.trigger === 'schedule'
              ? a.open !== 'task'
              : a.open !== 'review' ||
                review?.task !== p.target.task ||
                review.submission_id !== p.target.submission_id
          ) {
            return invalid('触发种类与任务的自动化种类对不上')
          }
          if (openedBefore(p.task, bound)) return invalid('这张任务已经由别的触发开过')
          if (
            batch !== null &&
            !batch.some((e) => e.type === 'task.created' && e.task_id === p.task)
          ) {
            return invalid('opened 要与它建的任务同批写入，并写在任务之后')
          }
        }
        return null
      }
      case 'suggestion.created': {
        const p = draft.payload
        if (draft.actor !== roleActor(p.by))
          return actorMismatch(draft.type, draft.actor, `role:${p.by}`)
        if (get('SELECT 1 FROM suggestions WHERE id = ?', p.id)) return invalid('建议编号已存在')
        if (p.replaces !== undefined) {
          const old = get<{
            workspace: string
            by_role: string
            state: string
            kind: string
            payload_json: string
          }>(
            'SELECT workspace, by_role, state, kind, payload_json FROM suggestions WHERE id = ?',
            p.replaces,
          )
          if (old?.state !== 'pending' || old.workspace !== p.workspace || old.by_role !== p.by) {
            return invalid('只能取代同一项目里自己还没处理的建议')
          }
          if (old.kind !== p.kind) return invalid('只能取代同一种建议')
          // 旧建议要求亲自看的，取代它的那条不能去掉（add-auto-accept D2）。
          if (
            p.kind === 'task' &&
            p.task.owner_sign_off !== true &&
            (JSON.parse(old.payload_json) as Extract<SuggestionCreated, { kind: 'task' }>).task
              .owner_sign_off === true
          ) {
            return invalid('原来的建议要求亲自看，取代它的建议不能去掉这一条')
          }
        }
        return null
      }
      case 'suggestion.approved':
      case 'suggestion.rejected': {
        const s = get<{ state: string; workspace: string; kind: string; payload_json: string }>(
          'SELECT state,workspace,kind,payload_json FROM suggestions WHERE id = ?',
          draft.payload.id,
        )
        if (s?.state !== 'pending') return invalid('建议只能处理一次')
        if (s.workspace !== draft.workspace) return invalid('建议与处理事件必须在同一项目')
        if (draft.type === 'suggestion.rejected') return null
        const p = draft.payload
        if (p.effect.kind !== s.kind) return invalid('批准的效果与建议的种类不同')
        if (p.effect.kind === 'kb_diff') {
          // 知识差异（add-reviewed-knowledge D15）：效果的路径与写入内容的摘要要与建议的内容一致；重放不读 git。
          const content = (
            JSON.parse(s.payload_json) as Extract<SuggestionCreated, { kind: 'kb_diff' }>
          ).kb_diff
          if (p.effect.path !== content.path || p.effect.after_digest !== content.after_digest)
            return invalid('批准的效果与这份知识差异对不上')
          return null
        }
        const t = created(p.effect.task, bound)
        if (
          !t ||
          t.workspace !== s.workspace ||
          t.actor !== USER_ACTOR ||
          t.payload.suggestion?.id !== p.id ||
          t.payload.suggestion.fingerprint !== p.fingerprint ||
          (t.payload.readonly === true) !== p.effect.readonly
        ) {
          return invalid('批准的效果与建出的任务对不上')
        }
        // 提议里要求亲自看的，建出的任务不能把它去掉（add-auto-accept D3）。
        if (
          (JSON.parse(s.payload_json) as Extract<SuggestionCreated, { kind: 'task' }>).task
            .owner_sign_off === true &&
          t.payload.contract.owner_sign_off !== true
        ) {
          return invalid('建议里要求亲自看，建出的任务不能去掉这一条')
        }
        if (
          batch !== null &&
          (batch.at(-1)?.type !== 'task.created' || batch.at(-1)?.task_id !== p.effect.task)
        ) {
          return invalid('批准要与建出的任务同批写入，紧跟在任务之后')
        }
        return null
      }
      case 'suggestion.superseded': {
        const p = draft.payload
        const old = get<{ workspace: string; by_role: string; state: string }>(
          'SELECT workspace, by_role, state FROM suggestions WHERE id = ?',
          p.id,
        )
        const next = get<{ workspace: string; by_role: string; payload_json: string }>(
          'SELECT workspace, by_role, payload_json FROM suggestions WHERE id = ?',
          p.by,
        )
        if (old?.state !== 'pending') return invalid('只能取代还没处理的建议')
        if (
          !next ||
          draft.workspace !== old.workspace ||
          next.workspace !== old.workspace ||
          next.by_role !== old.by_role ||
          (JSON.parse(next.payload_json) as { replaces?: string }).replaces !== p.id
        ) {
          return invalid('取代它的新建议要同项目、同一提议人，并写明取代它')
        }
        if (draft.actor !== roleActor(old.by_role)) {
          return actorMismatch(draft.type, draft.actor, `role:${old.by_role}`)
        }
        const previous = batch?.at(-1)
        if (
          batch !== null &&
          (previous?.type !== 'suggestion.created' || previous.payload.id !== p.by)
        ) {
          return invalid('取代要紧跟新建议同批写入')
        }
        return null
      }
      case 'report.daily':
        if (get('SELECT 1 FROM daily_reports WHERE date = ?', draft.payload.date)) {
          return invalid('同一日期只有一份日报')
        }
        // 知识一节的前后一致只在写入收口核对；重放只验结构，升级前写下的日报照原样重放。
        if (batch === null) return null
        {
          const problem = reportDailyWriteProblem(draft)
          if (problem !== null) return invalid(problem)
        }
        return (
          knowledgeNewProblem(draft.payload) ??
          botsNewProblem(draft.payload) ??
          progressNewProblem(draft.payload)
        )
      case 'task.auto_closed':
        return autoClosedProblem(draft, bound, batch)
      case 'task.evidence_checked':
        return evidenceProblem(draft, bound)
      default:
        return null
    }
  }

  /**
   * 知识一节的"新出现"（add-reviewed-knowledge D12）：只能是这一份的 key 里、这一天之前最近一份有知识统计的日报没有的；
   * 没有这样的日报、或两份里任一份没列全时只能为空。
   */
  function knowledgeNewProblem(
    p: Extract<LedgerEventDraft, { type: 'report.daily' }>['payload'],
  ): Result<never> | null {
    const k = reportPatrolOf(p)
    if (k === null) return null
    const prev = q.latestKnowledgeReport(p.date)?.knowledge
    let expected: string[] = []
    if (prev !== undefined && !prev.truncated && !k.truncated) {
      const known = new Set(prev.keys)
      expected = k.keys.filter((key) => !known.has(key)).slice(0, REPORT_KNOWLEDGE_NEW_MAX)
    }
    return expected.join() === k.new.join()
      ? null
      : invalid('知识库新出现的问题要与最近一份有知识统计的日报对比得出')
  }

  /** bot 的存档一节的"新出现"（add-bot-archive D7）：上一份读到了存档的日报里没有的。 */
  function botsNewProblem(
    p: Extract<LedgerEventDraft, { type: 'report.daily' }>['payload'],
  ): Result<never> | null {
    const b = p.bots
    if (!b?.read) return null
    const known = new Set(q.latestBotsReport(p.date)?.bots.keys)
    const expected = b.keys.filter((key) => !known.has(key))
    return expected.length === b.new_total &&
      expected.slice(0, REPORT_BOTS_NEW_MAX).join() === b.new.map((a) => a.key).join()
      ? null
      : invalid('bot 的存档新出现的异常要与最近一份读到了存档的日报对比得出')
  }

  /** 平台进度一节提的（add-platform-progress D3）：以前的日报没提过的那几次故障。 */
  function progressNewProblem(
    p: Extract<LedgerEventDraft, { type: 'report.daily' }>['payload'],
  ): Result<never> | null {
    if (p.progress === undefined) return null
    const known = new Set(q.latestProgressKeys(p.date))
    const expected = p.progress.keys.filter((key) => !known.has(key))
    return expected.join() === p.progress.new.map((a) => a.key).join()
      ? null
      : invalid('平台进度新提的故障要与以前的日报对比得出')
  }

  function autoClosedProblem(
    draft: Extract<LedgerEventDraft, { type: 'task.auto_closed' }>,
    bound: number,
    batch: readonly LedgerEvent[] | null,
  ): Result<never> | null {
    const p = draft.payload
    const t = created(p.task, bound)
    const review = t?.payload.automation?.open === 'review' ? t.payload.review_of : undefined
    const normReview = reviews.targetOf(p.task) !== null
    if (t === null || (review === undefined && !normReview)) {
      return transition(draft.type, '只有自动化开的审查任务和规范复核能自动结束', t?.status ?? null)
    }
    if (p.reason === 'review_submitted') {
      const sub = get<{ submission_id: string }>(
        `SELECT submission_id FROM task_submissions WHERE task_id = ? AND state = 'pending'
         ORDER BY submitted_seq DESC LIMIT 1`,
        p.task,
      )
      if (sub?.submission_id !== p.submission_id) {
        return invalid('交了就结束要针对这张审查任务最新的结果单')
      }
      if (batch !== null) {
        const [submitted, checked] = batch.slice(-2)
        if (
          submitted?.type !== 'task.submitted' ||
          submitted.task_id !== p.task ||
          submitted.payload.submission_id !== p.submission_id ||
          checked?.type !== 'task.checked' ||
          checked.task_id !== p.task ||
          checked.payload.submission_id !== p.submission_id
        ) {
          return transition(
            draft.type,
            '交了就结束要在同一批里紧跟这份结果单的提交与检查',
            t.status,
          )
        }
      }
      return null
    }
    if (review === undefined) return invalid('规范复核没有被取代这回事，要取消')
    if (review.task !== p.by_task) return invalid('被取代的审查要指向它审查的原任务')
    if (p.by_submission === review.submission_id) return invalid('取代用的不能是被审的那份结果单')
    const by = submissionOf(p.by_task, p.by_submission)
    const old = submissionOf(review.task, review.submission_id)
    if (!by || !old || by.submitted_seq <= old.submitted_seq) {
      return invalid('取代用的结果单要是原任务更新的一份')
    }
    if (
      batch !== null &&
      !batch.some(
        (e) =>
          e.type === 'task.submitted' &&
          e.task_id === p.by_task &&
          e.payload.submission_id === p.by_submission,
      )
    ) {
      return invalid('取代要与原任务的新结果单同批写入')
    }
    return null
  }

  function evidenceProblem(
    draft: Extract<LedgerEventDraft, { type: 'task.evidence_checked' }>,
    bound: number,
  ): Result<never> | null {
    const p = draft.payload
    const t = created(p.task, bound)
    if (!t || hubProbeChecks(t.payload.deliverable).length === 0) {
      return invalid('只有约定副本里有中枢取证的任务能记取证')
    }
    if (!submissionOf(p.task, p.submission_id)) return invalid('取证的结果单不属于这张任务')
    const attempts = evidenceAttempts(p.task, bound)
    const mine = attempts.filter((a) => a.submission_id === p.submission_id)
    if (p.phase === 'started') {
      const pending = get<{ submission_id: string }>(
        "SELECT submission_id FROM task_submissions WHERE task_id = ? AND state = 'pending'",
        p.task,
      )
      if (t.status !== 'verifying' || pending?.submission_id !== p.submission_id) {
        return transition(draft.type, '只有等验收的最新结果单能再查一次', t.status)
      }
      const snap = t.payload.probe_snapshot
      if (
        !snap ||
        snap.id !== p.source.id ||
        snap.workspace !== p.source.workspace ||
        snap.origin !== p.source.origin ||
        snap.criteria !== p.source.criteria
      ) {
        return invalid('再查一次的数据源要与建单时固定的快照相同')
      }
      const last = mine.reduce((m, a) => Math.max(m, a.attempt), 0)
      if (p.attempt !== last + 1) return invalid(`再查一次的编号应为 ${last + 1}`)
      const prev = mine.find((a) => a.attempt === last)
      if (prev && !prev.finished && !prev.voided) return invalid('上一次取证还没完成')
      return null
    }
    const a = mine.find((x) => x.attempt === p.attempt)
    if (!a) return invalid('没有这一次取证')
    if (a.finished) return invalid('这一次取证已经完成过')
    if (a.voided) return invalid('这一次取证在中枢停机时已作废，不再接受完成')
    return null
  }

  // ---------- 写入收口：同批配对 ----------

  // 用 events_review_of 索引，在新提交入账时记下应取代的任务，不能按批末状态反推。
  function openReviews(taskId: string) {
    return all<{ id: string }>(
      `SELECT t.id FROM events c JOIN tasks t ON t.id=c.task_id
      WHERE c.type='task.created' AND json_extract(c.payload_json,'$.review_of.task')=?
      AND t.status NOT IN ('done','failed','cancelled')`,
      taskId,
    ).map((r) => r.id)
  }
  /** `e` 是不是一张规范复核的结束，核的正是 `of` 这张任务、这份结果单。 */
  const endedReviewOf = (
    e: LedgerEvent | undefined,
    of: EventOf<'task.auto_accepted' | 'task.returned'>,
  ): boolean => {
    if (e?.task_id === undefined || !REVIEW_ENDS.has(e.type)) return false
    const target = reviews.targetOf(e.task_id)
    return target?.task === of.task_id && target?.submission_id === of.payload.submission_id
  }
  /**
   * 规范复核的配对（add-playbook-pages P7）：没人来领、到期的同批取消；最后一份结束和处置同批；
   * 原任务不等验收了，没结束的复核同批收掉。
   */
  function normReviewProblem(written: readonly LedgerEvent[], i: number): Result<never> | null {
    const e = written[i] as LedgerEvent
    if (e.task_id === undefined) return null
    if (LEAVES_VERIFYING.has(e.type) && reviews.open(e.task_id).length > 0)
      return invalid('原任务不再等验收时，要在同一批里取消它没结束的规范复核')
    if (e.type === 'task.returned' && e.actor === 'hub' && !endedReviewOf(written[i - 1], e))
      return invalid('中枢的退回要与最后一份规范复核的结束同批写入，并紧跟在它后面')
    const target =
      LAPSED.has(e.type) || REVIEW_ENDS.has(e.type) ? reviews.targetOf(e.task_id) : null
    if (target === null) return null
    if (LAPSED.has(e.type)) {
      const next = written[i + 1]
      return next?.type === 'task.cancelled' && next.task_id === e.task_id
        ? null
        : invalid('规范复核没人来领或到期，要在同一批里紧接着取消')
    }
    if (submissionOf(target.task, target.submission_id)?.state !== 'pending') return null
    const { outcome } = settlement(target.task, target.submission_id, Number.MAX_SAFE_INTEGER) ?? {}
    return outcome === 'auto' || outcome === 'return'
      ? invalid('规范都核完了，要在同一批里把原任务完成或退回')
      : null
  }
  function finishBatch(written: readonly LedgerEvent[]): Result<never> | null {
    const after = (i: number) => written.slice(i + 1)
    for (const [i, e] of written.entries()) {
      if (e.type === 'task.created') {
        const p = e.payload
        if (p.automation !== undefined) {
          const pairs = after(i).filter(
            (x) =>
              (x.type === 'observation.crossed' || x.type === 'automation.fired') &&
              (x.payload as { outcome?: string; task?: string }).outcome === 'opened' &&
              (x.payload as { task?: string }).task === e.task_id,
          )
          if (pairs.length !== 1) {
            return invalid('自动化建单要在同一批里恰有一条开它的越线或触发记录')
          }
        }
        if (p.suggestion !== undefined) {
          const pairs = after(i).filter(
            (x) =>
              x.type === 'suggestion.approved' &&
              x.payload.id === p.suggestion?.id &&
              x.payload.effect.kind === 'task' &&
              x.payload.effect.task === e.task_id,
          )
          if (pairs.length !== 1) return invalid('按建议建的任务要同批写批准')
        }
      }
      if (e.type === 'observation.crossed' && e.payload.outcome === 'attached') {
        const next = written[i + 1]
        if (next?.type !== 'task.observed' || next.payload.ref_seq !== e.seq) {
          return invalid('attached 的越线后面要同批紧跟 task.observed')
        }
      }
      if (e.type === 'observation.recovered' && e.payload.task !== undefined) {
        const next = written[i + 1]
        if (next?.type !== 'task.observed' || next.payload.ref_seq !== e.seq) {
          return invalid('带任务的恢复后面要同批紧跟 task.observed')
        }
      }
      if (e.type === 'suggestion.created' && e.payload.replaces !== undefined) {
        const next = written[i + 1]
        if (
          next?.type !== 'suggestion.superseded' ||
          next.payload.id !== e.payload.replaces ||
          next.payload.by !== e.payload.id
        ) {
          return invalid('取代旧建议的新建议后面要同批紧跟 suggestion.superseded')
        }
      }
      if (e.type === 'report.daily' && e.payload.attention) {
        const id = `rpt.${e.payload.date}`
        if (!after(i).some((x) => x.type === 'inbox.item_created' && x.payload.item_id === id)) {
          return invalid('需要提醒的日报要同批生成它的收件箱条目')
        }
      }
      if (e.type === 'inbox.item_created' && e.payload.item_id.startsWith('rpt.')) {
        const date = e.payload.item_id.slice(4)
        if (
          e.payload.source !== 'digest' ||
          e.payload.source_ref !== date ||
          e.payload.level !== 'digest' ||
          !written
            .slice(0, i)
            .some(
              (x) => x.type === 'report.daily' && x.payload.date === date && x.payload.attention,
            )
        )
          return invalid('日报提醒必须对应同批在先且需要提醒的日报')
      }
      if (e.type === 'task.unblocked' && e.payload.resumed) {
        const next = written[i + 1]
        if (
          next?.task_id !== e.task_id ||
          next?.actor !== e.actor ||
          (next.type !== 'task.submitted' &&
            next.type !== 'task.blocked' &&
            next.type !== 'task.failed' &&
            next.type !== 'task.reclaimed')
        ) {
          return invalid('持有人接着做要与它这次上报或接手同批写入，并紧接在它之前')
        }
      }
      if (e.type === 'task.auto_accepted') {
        // 自动完成只跟在刚写下的检查或取证通过之后，同一批里写（add-auto-accept D1、D2）。
        const prev = written[i - 1]
        const follows =
          endedReviewOf(prev, e) ||
          (prev?.task_id === e.task_id &&
            ((prev?.type === 'task.checked' &&
              prev.payload.submission_id === e.payload.submission_id) ||
              (prev?.type === 'task.evidence_checked' &&
                prev.payload.phase === 'finished' &&
                prev.payload.submission_id === e.payload.submission_id &&
                prev.payload.attempt === e.payload.evidence_attempt)))
        if (!follows)
          return invalid('自动完成要与检查、取证或规范复核的结果同批写入，并紧跟在它后面')
      }
      const reviewed = normReviewProblem(written, i)
      if (reviewed !== null) return reviewed
      if (
        e.task_id !== undefined &&
        (e.type === 'task.checked' ||
          (e.type === 'task.evidence_checked' && e.payload.phase === 'finished'))
      ) {
        const sub = e.payload.submission_id
        if (
          submissionOf(e.task_id, sub)?.state === 'pending' &&
          settlement(e.task_id, sub, Number.MAX_SAFE_INTEGER)?.outcome === 'auto'
        ) {
          return invalid('检查都通过、不用亲自看的任务要同批写入自动完成')
        }
      }
      if (e.type === 'task.submitted' && e.task_id) {
        const meta = get<{ review: number; probe: number }>(
          `SELECT json_extract(payload_json,'$.review_of') IS NOT NULL AS review,
           json_extract(payload_json,'$.probe_snapshot') IS NOT NULL AS probe
           FROM events WHERE type='task.created' AND task_id=? LIMIT 1`,
          e.task_id,
        )
        const closes = meta?.review || reviews.targetOf(e.task_id) !== null
        if (closes || meta?.probe) {
          const check = written[i + 1],
            close = written[i + 2]
          if (
            check?.type !== 'task.checked' ||
            check.task_id !== e.task_id ||
            check.payload.submission_id !== e.payload.submission_id
          )
            return invalid('审查和取证任务的提交必须同批紧跟检查')
          if (
            closes &&
            (close?.type !== 'task.auto_closed' ||
              close.task_id !== e.task_id ||
              close.payload.reason !== 'review_submitted')
          )
            return invalid('审查任务和规范复核提交后必须同批自动结束')
        }
      }
    }
    return null
  }

  return { validate, finishBatch, evidenceAttempts, openReviews, settlement }
}
