import type {
  ClaimEndReason,
  Database,
  LedgerEvent,
  Provenance,
  Statement,
  TaskStatus,
} from '@raindown/core'
import {
  compareCursor,
  EVIDENCE_INTERRUPTED,
  mergeProvenance,
  readExecutorInfo,
} from '@raindown/core'
import { indexTaskPrs } from './pr-index.ts'

/**
 * 投影维护：唯一的 `apply(event)`（design D2）。
 *
 * 增量写入（`append`）与重建（`rebuild`）都调用同一个函数，保证两者结果一致。
 * 这里假定事件已经通过校验（`parseLedgerEventDraft` + `checkTaskEvent` + store 的一致性检查），
 * 只负责把事件折叠进投影表，不做业务判断。
 *
 * 软状态列（`last_activity_at`、`activity_json`、`last_seen_at`、`leases.expires_at` 的续约值）
 * 不在这里维护，见 store 的 `touchNode` / `renewLease` / `recordActivity`。
 */
export type Applier = (event: LedgerEvent) => void

/**
 * 结束租约的事件：任务离开 running / verifying 时，当前租约随之释放。
 * 例外：`task.blocked` 带 `lease_held: true` 时（交互式执行器的 worker 还活着，D7a）不释放。
 */
const RELEASING: ReadonlySet<LedgerEvent['type']> = new Set([
  'task.done',
  'task.failed',
  'task.blocked',
  'task.requeued',
  'task.requeued_with_reply',
  'task.cancelled',
])

/** 任务离开 blocked 的事件：尚未送达的回复不再有人等待，标记为 dropped。 */
const DROPPING_REPLIES: ReadonlySet<LedgerEvent['type']> = new Set([
  'task.handed_off',
  'task.auto_closed',
  'task.trial_finished',
  'task.done',
  'task.failed',
  'task.unblocked',
  'task.requeued',
  'task.requeued_with_reply',
  'task.cancelled',
])

const releases = (e: LedgerEvent) =>
  RELEASING.has(e.type) && !(e.type === 'task.blocked' && e.payload.lease_held === true)

export function createApplier(db: Database): Applier {
  const stmt = (() => {
    const cache = new Map<string, Statement>()
    return (sql: string): Statement => {
      let s = cache.get(sql)
      if (s === undefined) {
        s = db.prepare(sql)
        cache.set(sql, s)
      }
      return s
    }
  })()

  const touchTask = (e: LedgerEvent, extra: string, ...params: (string | number | null)[]) => {
    stmt(`UPDATE tasks SET updated_at = ?, last_seq = ?${extra} WHERE id = ?`).run(
      e.ts,
      e.seq,
      ...params,
      e.task_id ?? null,
    )
  }
  /**
   * 改状态的事件一律清掉没人来领的记号（add-bot-access D13）：离开待领，或再次入队（重试、放回）。
   * 待领期间不改状态的事件（`task.pickup_overdue` 自己、策略判定等）不经过这里。
   */
  const setStatus = (
    e: LedgerEvent,
    status: TaskStatus,
    extra = '',
    ...params: (string | number | null)[]
  ) => touchTask(e, `, status = ?, pickup_overdue_seq = NULL${extra}`, status, ...params)

  const releaseLease = (e: LedgerEvent) => {
    stmt(
      `UPDATE leases SET state = 'released', ended_at = ? WHERE task_id = ? AND state = 'active'`,
    ).run(e.ts, e.task_id ?? null)
  }

  /** 先处理事件本身指向的回复，再把其余待送达回复标记为 dropped。 */
  const dropPendingReplies = (e: LedgerEvent) => {
    stmt(`UPDATE replies SET state = 'dropped' WHERE task_id = ? AND state = 'pending'`).run(
      e.task_id ?? null,
    )
  }

  /** 交付任务进入终态时结束有效领取（D4）；托管任务没有领取，语句不影响任何行。 */
  const endClaim = (e: LedgerEvent, reason: ClaimEndReason) => {
    stmt(
      `UPDATE task_claims SET state = 'ended', ended_at = ?, ended_seq = ?, end_reason = ?
       WHERE task_id = ? AND state = 'active'`,
    ).run(e.ts, e.seq, reason, e.task_id ?? null)
  }
  /** 等人期间暂停有效领取的计时（进入卡住或等验收，add-role-claims D10）；已暂停的不再改。 */
  const pauseClaim = (e: LedgerEvent) => {
    stmt(
      `UPDATE task_claims SET paused_at = ?
       WHERE task_id = ? AND state = 'active' AND paused_at IS NULL`,
    ).run(e.ts, e.task_id ?? null)
  }
  /** 回到进行中：截止时间顺延这一次等人的时长（只用两条事件的时间戳），清掉暂停时刻。 */
  const resumeClaim = (e: LedgerEvent) => {
    const c = stmt(
      `SELECT claim_id, due_at, paused_at FROM task_claims WHERE task_id = ? AND state = 'active'`,
    ).get(e.task_id ?? null) as
      | { claim_id: string; due_at: string | null; paused_at: string | null }
      | undefined
    if (!c || c.paused_at === null) return
    const due =
      c.due_at === null
        ? null
        : new Date(
            Date.parse(c.due_at) + Math.max(0, Date.parse(e.ts) - Date.parse(c.paused_at)),
          ).toISOString()
    stmt('UPDATE task_claims SET due_at = ?, paused_at = NULL WHERE claim_id = ?').run(
      due,
      c.claim_id,
    )
  }

  /** 对一份待定结果单作出决定（签收、退回、作废）。 */
  const decideSubmission = (
    e: LedgerEvent,
    submissionId: string,
    state: 'accepted' | 'returned',
    selfConfirmed: boolean | null,
    text: string | null,
  ) => {
    stmt(
      `UPDATE task_submissions SET state = ?, decided_by = ?, decided_at = ?, decided_seq = ?,
         self_confirmed = ?, decision_text = ?
       WHERE submission_id = ? AND task_id = ?`,
    ).run(
      state,
      e.actor,
      e.ts,
      e.seq,
      selfConfirmed === null ? null : selfConfirmed ? 1 : 0,
      text,
      submissionId,
      e.task_id ?? null,
    )
  }

  /**
   * 外部内容累计（add-observations-and-triage D12）：建任务、上报、卡住、失败带的来源标记并进 `tasks.external`，
   * 只增不减；换手、放回不洗掉。
   */
  const addExternal = (e: LedgerEvent, mark: Provenance | undefined) => {
    if (mark === undefined) return
    const row = stmt('SELECT external FROM tasks WHERE id = ?').get(e.task_id ?? null) as
      | { external: string | null }
      | undefined
    const before = row?.external ? (JSON.parse(row.external) as Provenance) : undefined
    const merged = mergeProvenance(before, mark)
    stmt('UPDATE tasks SET external = ? WHERE id = ?').run(
      merged === undefined ? null : JSON.stringify(merged),
      e.task_id ?? null,
    )
  }

  /** 取证状态（D22）：按任务与最新结果单记编号最大的那次尝试；旧结果单的尝试只记自己，不改这里。 */
  const setEvidence = (
    e: LedgerEvent,
    v: { submission_id: string; attempt: number; outcome: string; code: string | null },
  ) => {
    stmt('UPDATE tasks SET evidence = ? WHERE id = ?').run(JSON.stringify(v), e.task_id ?? null)
  }
  const evidenceOf = (taskId: string | undefined) => {
    const row = stmt('SELECT evidence FROM tasks WHERE id = ?').get(taskId ?? null) as
      | { evidence: string | null }
      | undefined
    return row?.evidence
      ? (JSON.parse(row.evidence) as { submission_id: string; attempt: number })
      : null
  }

  return (e) => {
    if (releases(e)) releaseLease(e)
    applyEvent(e)
    indexTaskPrs(db, e)
    if (DROPPING_REPLIES.has(e.type)) dropPendingReplies(e)
  }

  function applyEvent(e: LedgerEvent) {
    switch (e.type) {
      case 'task.out_of_band':
      case 'policy.changed':
      case 'policy.decided':
        // 策略判定只供审计，不修改任务或租约投影。
        return
      case 'task.created': {
        const c = e.payload.contract
        stmt(
          `INSERT INTO tasks (id, workspace, status, kind, contract_json, deliverable_json,
             idempotency_key, parent, attempt, created_seq, last_seq, created_at, updated_at,
             created_by, mandate_json, assignee, trial_run, trial_part, readonly,
             automation_group, external)
           VALUES (?, ?, 'queued', ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          e.task_id ?? null,
          e.workspace ?? null,
          c.kind,
          JSON.stringify(c),
          // 交付任务建任务时固定的约定副本（D2）；之后校验、表单、检查只用这份。
          e.payload.deliverable === undefined ? null : JSON.stringify(e.payload.deliverable),
          c.idempotency_key ?? null,
          c.parent ?? null,
          e.seq,
          e.seq,
          e.ts,
          e.ts,
          e.actor,
          e.payload.mandate ? JSON.stringify(e.payload.mandate) : null,
          c.kind === 'delivery' ? (c.assignee ?? null) : null,
          c.kind === 'delivery' ? (c.trial?.run_id ?? null) : null,
          c.kind === 'delivery' ? (c.trial?.part ?? null) : null,
          // add-observations-and-triage D14：只读、自动化分组、来源标记（外部内容累计的起点）。
          e.payload.readonly === true ? 1 : 0,
          e.payload.automation?.group ?? null,
          e.payload.provenance === undefined ? null : JSON.stringify(e.payload.provenance),
        )
        return
      }
      case 'task.started':
        setStatus(
          e,
          'running',
          // resume 只给紧接着的这一次执行，开始执行即消费（重建时同样在此清空）。
          ', attempt = ?, started_at = ?, blocked_json = NULL, resume_json = NULL',
          e.payload.attempt,
          e.ts,
        )
        return
      case 'lease.granted': {
        const p = e.payload
        stmt(
          `INSERT INTO leases (lease_id, task_id, node_id, attempt, token_sha256, ttl_s,
             granted_at, expires_at, state)
           SELECT ?, id, ?, attempt, ?, ?, ?, ?, 'active' FROM tasks WHERE id = ?`,
        ).run(p.lease_id, p.node_id, p.token_sha256, p.ttl_s, e.ts, p.expires_at, e.task_id ?? null)
        touchTask(e, '')
        return
      }
      // ---- 交付任务（D4、D5、D8） ----
      case 'task.claimed': {
        const p = e.payload
        stmt(
          `INSERT INTO task_claims (claim_id, task_id, claimant, credential_json, due_at,
             claimed_at, claimed_seq, state)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'active')`,
        ).run(
          p.claim_id,
          e.task_id ?? null,
          p.claimant,
          JSON.stringify(p.credential),
          p.due_at,
          e.ts,
          e.seq,
        )
        // 领取不增加 attempt：attempt 只数节点派工。
        setStatus(e, 'running', ', started_at = ?', e.ts)
        return
      }
      case 'task.submitted': {
        const p = e.payload
        stmt(
          `INSERT INTO task_submissions (submission_id, task_id, claim_id, submitted_by,
             credential_json, on_behalf_of, submit_key, digest, summary, fields_json,
             deliverable_version, submitted_at, submitted_seq, state)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
        ).run(
          p.submission_id,
          e.task_id ?? null,
          p.claim_id,
          e.actor,
          JSON.stringify(p.credential),
          p.on_behalf_of,
          p.submit_key,
          p.digest,
          p.summary,
          JSON.stringify(p.fields),
          p.deliverable_version,
          e.ts,
          e.seq,
        )
        pauseClaim(e)
        setStatus(e, 'verifying')
        addExternal(e, p.provenance)
        return
      }
      case 'task.checked':
        stmt(
          'UPDATE task_submissions SET checks_json = ? WHERE submission_id = ? AND task_id = ?',
        ).run(JSON.stringify(e.payload.results), e.payload.submission_id, e.task_id ?? null)
        // 中枢取证的第 1 次（D22）：结果单入账同批的 pending 就算开始，从这一刻起算在途。
        if (e.payload.results.some((r) => r.outcome === 'pending')) {
          setEvidence(e, {
            submission_id: e.payload.submission_id,
            attempt: 1,
            outcome: 'pending',
            code: null,
          })
        }
        touchTask(e, '')
        return
      case 'task.accepted':
        decideSubmission(
          e,
          e.payload.submission_id,
          'accepted',
          e.payload.self_confirmed,
          e.payload.note ?? null,
        )
        endClaim(e, 'done')
        setStatus(e, 'done', ', finished_at = ?, blocked_json = NULL', e.ts)
        return
      case 'task.auto_accepted':
        // 查过就完成（add-auto-accept D1）：没有决定人，也不标本人确认；领取以"完成"结束。
        stmt(
          `UPDATE task_submissions SET state = 'auto_accepted', decided_at = ?, decided_seq = ?
           WHERE submission_id = ? AND task_id = ? AND state = 'pending'`,
        ).run(e.ts, e.seq, e.payload.submission_id, e.task_id ?? null)
        endClaim(e, 'done')
        setStatus(e, 'done', ', finished_at = ?, blocked_json = NULL', e.ts)
        return
      case 'task.returned':
        decideSubmission(e, e.payload.submission_id, 'returned', null, e.payload.reason)
        // 退回后领取不变，等一份新的结果单；截止时间顺延等验收的时长。
        resumeClaim(e)
        setStatus(e, 'running')
        return
      case 'task.handed_off': {
        // 一次应用里完成全部变化（D11）：结束旧领取、作废结果单，再写新领取或回到待领，清卡住。
        const p = e.payload
        endClaim(e, 'handed_off')
        if (p.voided_submission_id !== undefined) {
          stmt(
            `UPDATE task_submissions SET state = 'void'
             WHERE submission_id = ? AND task_id = ? AND state = 'pending'`,
          ).run(p.voided_submission_id, e.task_id ?? null)
        }
        if (p.to_claim === null) {
          setStatus(e, 'queued', ', blocked_json = NULL')
          return
        }
        // 凭据与指派人按 mode 推导（D9 的表）：接管是本人凭据；转给角色只记标识、记为使用者指派。
        const takeover = p.mode === 'takeover'
        stmt(
          `INSERT INTO task_claims (claim_id, task_id, claimant, credential_json, assigned_by, due_at,
             claimed_at, claimed_seq, state)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active')`,
        ).run(
          p.to_claim.claim_id,
          e.task_id ?? null,
          p.to_claim.claimant,
          takeover ? JSON.stringify({ kind: 'user' }) : null,
          takeover ? null : 'user',
          p.to_claim.due_at,
          e.ts,
          e.seq,
        )
        setStatus(e, 'running', ', started_at = ?, blocked_json = NULL', e.ts)
        return
      }
      case 'task.claim_expired':
        endClaim(e, 'expired')
        setStatus(
          e,
          'blocked',
          ', blocked_json = ?',
          JSON.stringify({
            reason: 'claim_expired',
            message: '领取已过截止时间，任务交还给你安排',
          }),
        )
        return
      case 'task.pickup_overdue':
        // 任务仍是待领（D13），只记下这条事件的序号。
        touchTask(e, ', pickup_overdue_seq = ?', e.seq)
        return
      case 'task.trial_observed':
        // 观察只留在事件表里，不改任务投影（D17）。
        return
      // ---- 监测与分诊（add-observations-and-triage D10、D15、D22） ----
      case 'task.observed':
        // 观察只记在事件表里（任务说明的"观察"一节按事件取）；任务投影只刷新最近变动。
        touchTask(e, '')
        return
      case 'task.auto_closed': {
        const p = e.payload
        if (p.reason === 'review_submitted') {
          // 交了就结束：领取与这份结果单记为 auto_closed，没有签收人、不标本人确认。
          endClaim(e, 'auto_closed')
          stmt(
            `UPDATE task_submissions SET state = 'auto_closed', decided_at = ?, decided_seq = ?
             WHERE submission_id = ? AND task_id = ? AND state = 'pending'`,
          ).run(e.ts, e.seq, p.submission_id, e.task_id ?? null)
          setStatus(e, 'done', ', finished_at = ?, blocked_json = NULL', e.ts)
          return
        }
        // 被取代：只有仍有效的领取以 superseded 结束（已过期、已换手的保留原因），待定的结果单作废。
        endClaim(e, 'superseded')
        stmt(
          `UPDATE task_submissions SET state = 'void' WHERE task_id = ? AND state = 'pending'`,
        ).run(e.task_id ?? null)
        setStatus(e, 'cancelled', ', finished_at = ?, blocked_json = NULL', e.ts)
        return
      }
      case 'task.evidence_checked': {
        const p = e.payload
        const current = evidenceOf(e.task_id)
        if (p.phase === 'started') {
          // 只有最新结果单才能开始下一次（账本已核），这里照记。
          setEvidence(e, {
            submission_id: p.submission_id,
            attempt: p.attempt,
            outcome: 'pending',
            code: null,
          })
        } else if (current?.submission_id === p.submission_id && current.attempt === p.attempt) {
          setEvidence(e, {
            submission_id: p.submission_id,
            attempt: p.attempt,
            outcome: p.outcome,
            code: p.code,
          })
        }
        // 旧结果单的完成只记在事件里，不改当前状态；已签收的确认是快照，也不改。
        touchTask(e, '')
        return
      }
      case 'task.trial_finished': {
        // 试单结束（D13）：领取以 trial_finished 结束，待验收的结果单记为试单自动结束（不是签收）。
        endClaim(e, 'trial_finished')
        stmt(
          `UPDATE task_submissions SET state = 'trial_closed' WHERE task_id = ? AND state = 'pending'`,
        ).run(e.task_id ?? null)
        const passed = e.payload.part === 'main' && e.payload.passed
        setStatus(e, passed ? 'done' : 'cancelled', ', finished_at = ?, blocked_json = NULL', e.ts)
        return
      }
      case 'task.verifying':
        setStatus(e, 'verifying')
        return
      case 'task.done':
        setStatus(
          e,
          'done',
          ', finished_at = ?, result_json = ?, blocked_json = NULL',
          e.ts,
          JSON.stringify(e.payload.result),
        )
        return
      case 'task.failed':
        endClaim(e, 'failed')
        setStatus(
          e,
          'failed',
          ', finished_at = ?, result_json = ?, blocked_json = NULL',
          e.ts,
          e.payload.result === undefined ? null : JSON.stringify(e.payload.result),
        )
        addExternal(e, e.payload.provenance)
        return
      case 'task.blocked': {
        const p = e.payload
        const blocked = {
          reason: p.reason,
          basis: p.basis ?? 'inferred',
          ...(p.question ? { question: p.question } : {}),
          ...(p.missing ? { missing: p.missing } : {}),
          ...(p.tried ? { tried: p.tried } : {}),
          message: p.message,
          ...(p.tail ? { tail: p.tail } : {}),
          ...(p.session ? { session: p.session } : {}),
          ...(p.prior_reason ? { prior_reason: p.prior_reason } : {}),
          ...(p.diff_stat ? { diff_stat: p.diff_stat } : {}),
        }
        // 交付任务的提问、报卡住：领取暂停计时（托管任务没有领取，语句不影响任何行）。
        pauseClaim(e)
        setStatus(e, 'blocked', ', blocked_json = ?', JSON.stringify(blocked))
        addExternal(e, p.provenance)
        return
      }
      case 'task.unblocked':
        if (e.payload.reply_id !== undefined) {
          stmt(`UPDATE replies SET state = 'delivered', delivered_at = ? WHERE id = ?`).run(
            e.ts,
            e.payload.reply_id,
          )
        }
        resumeClaim(e)
        setStatus(e, 'running', ', blocked_json = NULL')
        return
      case 'task.reply_fetched':
        stmt('UPDATE replies SET fetched_at = COALESCE(fetched_at, ?) WHERE id = ?').run(
          e.ts,
          e.payload.reply_id,
        )
        touchTask(e, '')
        return
      case 'task.reply_dropped':
        stmt(`UPDATE replies SET state = 'dropped' WHERE id = ?`).run(e.payload.reply_id)
        return
      case 'task.replied':
        stmt(
          `INSERT INTO replies (id, task_id, kind, text, by, created_at, created_seq, state)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')`,
        ).run(
          e.payload.reply_id,
          e.task_id ?? null,
          e.payload.kind,
          e.payload.text ?? null,
          e.actor,
          e.ts,
          e.seq,
        )
        touchTask(e, '')
        return
      case 'task.requeued_with_reply': {
        const reply = stmt('SELECT kind, text, by FROM replies WHERE id = ?').get(
          e.payload.reply_id,
        ) as { kind: string; text: string | null; by: string } | undefined
        stmt(`UPDATE replies SET state = 'requeued', delivered_at = ? WHERE id = ?`).run(
          e.ts,
          e.payload.reply_id,
        )
        const resume = {
          reply: {
            reply_id: e.payload.reply_id,
            kind: reply?.kind ?? 'text',
            ...(reply?.text != null ? { text: reply.text } : {}),
            by: reply?.by ?? 'unknown',
          },
          ...(e.payload.session ? { session: e.payload.session } : {}),
        }
        setStatus(e, 'queued', ', blocked_json = NULL, resume_json = ?', JSON.stringify(resume))
        return
      }
      case 'task.requeued':
        if (e.payload.reason === 'owner_return') {
          // 退回自动完成的任务（add-auto-accept D4）：那份结果单记为退回，重新排队并改指派；旧领取不恢复。
          decideSubmission(
            e,
            e.payload.submission_id ?? '',
            'returned',
            null,
            e.payload.return_reason ?? null,
          )
          setStatus(
            e,
            'queued',
            ', blocked_json = NULL, finished_at = NULL, assignee = ?',
            e.payload.assignee ?? null,
          )
          return
        }
        setStatus(
          e,
          'queued',
          ', blocked_json = NULL, result_json = NULL, finished_at = NULL, resume_json = NULL',
        )
        return
      case 'task.cancel_requested':
        touchTask(e, ', cancel_requested = 1')
        return
      case 'task.cancelled':
        endClaim(e, 'cancelled')
        // 验收中被取消：待定的结果单作废。
        stmt(
          `UPDATE task_submissions SET state = 'void' WHERE task_id = ? AND state = 'pending'`,
        ).run(e.task_id ?? null)
        setStatus(
          e,
          'cancelled',
          ', finished_at = ?, blocked_json = NULL, result_json = ?',
          e.ts,
          e.payload.result === undefined ? null : JSON.stringify(e.payload.result),
        )
        return
      case 'task.lease_expired':
        stmt(`UPDATE leases SET state = 'expired', ended_at = ? WHERE lease_id = ?`).run(
          e.ts,
          e.payload.lease_id,
        )
        touchTask(e, '')
        return
      case 'task.branch_reported':
        touchTask(
          e,
          ', branch = ?, worktree = ?, repo_snapshot_json = ?',
          e.payload.branch,
          e.payload.worktree ?? null,
          e.payload.repo_snapshot ? JSON.stringify(e.payload.repo_snapshot) : null,
        )
        return
      case 'task.attempt_ended':
      case 'task.policy_changed':
        // 这里只推进任务的 last_seq。
        touchTask(e, '')
        return
      case 'node.registered': {
        const p = e.payload
        stmt(
          `INSERT INTO nodes (node_id, hostname, version, capabilities_json, executors_json,
             concurrency, registered_at, isolation_probe_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (node_id) DO UPDATE SET hostname = excluded.hostname,
             version = excluded.version, capabilities_json = excluded.capabilities_json,
             executors_json = excluded.executors_json, concurrency = excluded.concurrency,
             registered_at = excluded.registered_at,
             isolation_probe_json = COALESCE(excluded.isolation_probe_json, nodes.isolation_probe_json)`,
        ).run(
          p.node_id,
          p.hostname,
          p.version,
          JSON.stringify(p.capabilities),
          // 旧注册事件也补齐能力，保证重放后的投影与新注册一致。
          JSON.stringify(readExecutorInfo.array().parse(p.executors ?? [])),
          p.concurrency,
          e.ts,
          // 不带探针结果的注册（节点重启后探针尚未完成、旧中枢回退、降级到旧节点）沿用之前的结果，
          // 使“通过 → 不通过”的比较不会被中间的空注册打断；过期结果不会被当作已施加（PROBE_MAX_AGE_MS）。
          p.isolation_probe ? JSON.stringify(p.isolation_probe) : null,
        )
        return
      }
      case 'inbox.item_created': {
        const p = e.payload
        stmt(
          `INSERT INTO inbox_items (id, level, source, source_ref, source_seq, reason, workspace,
             task_id, title, body, actions_json, options_json, state, created_seq, created_at,
             created_by, updated_at, last_seq, deferred_until, provenance_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          p.item_id,
          p.level,
          p.source,
          p.source_ref,
          p.source_seq ?? null,
          p.reason ?? null,
          e.workspace ?? null,
          e.task_id ?? null,
          p.title,
          p.body,
          JSON.stringify(p.actions),
          p.options === undefined ? null : JSON.stringify(p.options),
          e.seq,
          e.ts,
          e.actor,
          e.ts,
          e.seq,
          p.deferred_until ?? null,
          p.provenance === undefined ? null : JSON.stringify(p.provenance),
        )
        return
      }
      case 'inbox.item_updated': {
        const p = e.payload
        const sets: string[] = []
        const params: (string | number | null)[] = []
        const set = (col: string, v: string | number | null) => {
          sets.push(`${col} = ?`)
          params.push(v)
        }
        if (p.level !== undefined) set('level', p.level)
        if (p.title !== undefined) set('title', p.title)
        if (p.body !== undefined) set('body', p.body)
        if (p.actions !== undefined) set('actions_json', JSON.stringify(p.actions))
        if (p.deferred_until !== undefined) set('deferred_until', p.deferred_until)
        set('updated_at', e.ts)
        set('last_seq', e.seq)
        db.prepare(`UPDATE inbox_items SET ${sets.join(', ')} WHERE id = ?`).run(
          ...params,
          p.item_id,
        )
        return
      }
      case 'inbox.item_closed': {
        const p = e.payload
        stmt(
          `UPDATE inbox_items SET state = 'closed', close_reason = ?, close_note = ?, closed_at = ?,
             closed_by = ?, closed_seq = ?, cause_seq = ?, cause_actor = ?, closed_via = ?,
             updated_at = ?, last_seq = ?
           WHERE id = ?`,
        ).run(
          p.reason,
          p.note ?? null,
          e.ts,
          e.actor,
          e.seq,
          p.cause_seq ?? null,
          p.cause_actor ?? null,
          p.via ?? null,
          e.ts,
          e.seq,
          p.item_id,
        )
        return
      }
      case 'inbox.pushed': {
        const p = e.payload
        for (const itemId of p.item_ids) {
          if (p.op === 'send') {
            stmt(
              `INSERT OR IGNORE INTO channel_messages
                 (channel, ref, item_id, kind, sent_at, sent_seq, synced_at)
               VALUES (?, ?, ?, ?, ?, ?, NULL)`,
            ).run(p.channel, p.ref ?? '', itemId, p.kind, e.ts, e.seq)
            stmt('UPDATE inbox_items SET pushed_at = COALESCE(pushed_at, ?) WHERE id = ?').run(
              e.ts,
              itemId,
            )
          } else if (p.op === 'update') {
            stmt(
              'UPDATE channel_messages SET synced_at = ? WHERE channel = ? AND ref = ? AND item_id = ?',
            ).run(e.ts, p.channel, p.ref ?? '', itemId)
          } else if (p.ref === undefined) {
            // 发送失败：记一行没有消息引用的记录，该条目不再推送到这个渠道。
            stmt(
              `INSERT OR IGNORE INTO channel_messages
                 (channel, ref, item_id, kind, sent_at, sent_seq, synced_at, failed_at, failed_reason)
               VALUES (?, '', ?, ?, ?, ?, ?, ?, ?)`,
            ).run(p.channel, itemId, p.kind, e.ts, e.seq, e.ts, e.ts, p.reason ?? null)
          } else {
            stmt(
              `UPDATE channel_messages SET synced_at = ?, failed_at = ?, failed_reason = ?
               WHERE channel = ? AND ref = ? AND item_id = ?`,
            ).run(e.ts, e.ts, p.reason ?? null, p.channel, p.ref, itemId)
          }
          // 条目上的消息引用（channel_refs_json）与 channel_messages 同源，按发送先后排列。
          const rows = stmt(
            `SELECT channel, ref, kind, sent_at, synced_at, failed_at, failed_reason
             FROM channel_messages WHERE item_id = ? ORDER BY sent_seq, channel, ref`,
          ).all(itemId) as {
            channel: string
            ref: string
            kind: string
            sent_at: string
            synced_at: string | null
            failed_at: string | null
            failed_reason: string | null
          }[]
          const refs = rows.map((r) => ({
            channel: r.channel,
            ref: r.ref === '' ? null : r.ref,
            kind: r.kind,
            sent_at: r.sent_at,
            synced_at: r.synced_at,
            failed:
              r.failed_at === null ? null : { reason: r.failed_reason ?? '', at: r.failed_at },
          }))
          stmt('UPDATE inbox_items SET channel_refs_json = ? WHERE id = ?').run(
            JSON.stringify(refs),
            itemId,
          )
        }
        return
      }
      case 'task.input_added':
        stmt(
          `INSERT INTO task_inputs (seq, task_id, source, pr_event_seq, state)
           VALUES (?, ?, ?, ?, 'pending')`,
        ).run(e.seq, e.task_id ?? null, e.payload.source, e.payload.pr_event_seq)
        touchTask(e, '')
        return
      case 'task.input_delivered':
        for (const seq of e.payload.input_seqs) {
          stmt(
            `UPDATE task_inputs SET state = ?, delivered_at = ?, lease_id = ?
             WHERE seq = ? AND task_id = ? AND state = 'pending'`,
          ).run(e.payload.via ?? 'running', e.ts, e.payload.lease_id, seq, e.task_id ?? null)
        }
        touchTask(e, '')
        return
      case 'pr.dispatched':
        return
      case 'pr.subscribed':
        stmt(
          `INSERT INTO pr_subscriptions (subscribed_seq, task_id, workspace, pr, role, subscribed_at, state)
           VALUES (?, ?, ?, ?, ?, ?, 'active')`,
        ).run(e.seq, e.task_id ?? null, e.workspace ?? null, e.payload.pr, e.payload.role, e.ts)
        return
      case 'pr.unsubscribed':
        stmt(
          `UPDATE pr_subscriptions SET state = 'ended', ended_at = ?, ended_seq = ?, reason = ?
           WHERE task_id = ? AND pr = ? AND state = 'active'`,
        ).run(e.ts, e.seq, e.payload.reason, e.task_id ?? null, e.payload.pr)
        return
      case 'pr.event': {
        const row = stmt(
          'SELECT cursor FROM pr_cursors WHERE workspace = ? AND pr = ? AND kind = ?',
        ).get(e.workspace ?? null, e.payload.pr, e.payload.kind) as { cursor: string } | undefined
        if (row && compareCursor(row.cursor, e.payload.cursor) >= 0) return
        stmt(
          `INSERT INTO pr_cursors (workspace, pr, kind, cursor, seq) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (workspace, pr, kind) DO UPDATE SET cursor = excluded.cursor, seq = excluded.seq`,
        ).run(e.workspace ?? null, e.payload.pr, e.payload.kind, e.payload.cursor, e.seq)
        return
      }
      case 'hub.started':
        // 停机作废（D22，投影规则）：开始了却没完成的取证按没测成（interrupted）作废，编号保留。
        stmt(
          `UPDATE tasks SET evidence = json_set(evidence, '$.outcome', 'unknown', '$.code', ?)
           WHERE evidence IS NOT NULL AND json_extract(evidence, '$.outcome') = 'pending'`,
        ).run(EVIDENCE_INTERRUPTED)
        return
      case 'observation.crossed': {
        const p = e.payload
        stmt(
          `INSERT INTO monitor_states (role, rule, cond, subject_key, state, n, flip_seq, crossed_seq,
             task_id, bound_json, observed_at)
           VALUES (?, ?, ?, ?, 'crossed', ?, ?, ?, ?, ?, ?)
           ON CONFLICT (role, rule, cond, subject_key) DO UPDATE SET state = 'crossed', n = excluded.n,
             flip_seq = excluded.flip_seq, crossed_seq = excluded.crossed_seq,
             task_id = excluded.task_id, bound_json = excluded.bound_json,
             observed_at = excluded.observed_at`,
        ).run(
          p.key.role,
          p.key.rule,
          p.key.cond,
          p.key.subject_key,
          p.n,
          e.seq,
          e.seq,
          p.task,
          JSON.stringify(p.bound),
          p.observed_at,
        )
        return
      }
      case 'observation.recovered': {
        const p = e.payload
        stmt(
          `UPDATE monitor_states SET state = 'normal', flip_seq = ?, crossed_seq = NULL, task_id = NULL,
             bound_json = ?, observed_at = ?
           WHERE role = ? AND rule = ? AND cond = ? AND subject_key = ?`,
        ).run(
          e.seq,
          JSON.stringify(p.bound),
          p.observed_at,
          p.key.role,
          p.key.rule,
          p.key.cond,
          p.key.subject_key,
        )
        return
      }
      case 'automation.fired':
        // 计数（当日开单、受阻原因）按事件的 day 现算，不另建投影。
        return
      case 'suggestion.created': {
        const p = e.payload
        stmt(
          `INSERT INTO suggestions (id, workspace, by_role, kind, state, payload_json, digest,
             created_seq, created_at, lane)
           VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)`,
        ).run(
          p.id,
          p.workspace,
          p.by,
          p.kind,
          JSON.stringify(p),
          p.digest,
          e.seq,
          e.ts,
          p.kind !== 'kb_diff' || p.lane === undefined ? null : p.lane.auto ? 'auto' : 'owner',
        )
        return
      }
      // 自动生效与本人批准的投影相同，只有 decided_by 不同（add-knowledge-evolution D8）。
      case 'suggestion.auto_approved':
      case 'suggestion.approved':
        stmt(
          `UPDATE suggestions SET state = 'approved', decided_seq = ?, decided_at = ?, decided_by = ?,
             fingerprint = ?, effect_json = ? WHERE id = ?`,
        ).run(
          e.seq,
          e.ts,
          e.actor,
          e.payload.fingerprint,
          JSON.stringify(e.payload.effect),
          e.payload.id,
        )
        return
      case 'suggestion.rejected':
        stmt(
          `UPDATE suggestions SET state = 'rejected', decided_seq = ?, decided_at = ?, decided_by = ?,
             reason = ? WHERE id = ?`,
        ).run(e.seq, e.ts, e.actor, e.payload.reason ?? null, e.payload.id)
        return
      case 'suggestion.superseded':
        stmt(
          `UPDATE suggestions SET state = 'superseded', decided_seq = ?, decided_at = ?, decided_by = ?,
             superseded_by = ? WHERE id = ?`,
        ).run(e.seq, e.ts, e.actor, e.payload.by, e.payload.id)
        return
      case 'suggestion.judged':
        stmt('UPDATE suggestions SET counted = ?, verdict = ? WHERE id = ?').run(
          e.payload.counted ? 1 : 0,
          e.payload.verdict,
          e.payload.id,
        )
        return
      case 'suggestion.reverted': {
        const { id, ...reverted } = e.payload
        stmt('UPDATE suggestions SET reverted = ? WHERE id = ?').run(
          JSON.stringify({ ...reverted, at: e.ts }),
          id,
        )
        return
      }
      case 'suggestion.restored': {
        const { id, ...restored } = e.payload
        stmt('UPDATE suggestions SET restored = ? WHERE id = ?').run(
          JSON.stringify({ ...restored, at: e.ts }),
          id,
        )
        return
      }
      case 'report.daily':
        stmt(
          `INSERT INTO daily_reports (date, planned_at, attention, payload_json, seq, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(
          e.payload.date,
          e.payload.planned_at,
          e.payload.attention ? 1 : 0,
          JSON.stringify(e.payload),
          e.seq,
          e.ts,
        )
        return
      // 决策成效（add-decision-outcomes D7）：定下插入一行在测；判定把它改成已判。计数只在事件表里（按编号与日期唯一）。
      case 'outcome.fixed': {
        const p = e.payload
        stmt(
          `INSERT INTO outcomes (record, workspace, decision, state, judge_on, digest, fixed_seq,
             fixed_json)
           VALUES (?, ?, ?, 'pending', ?, ?, ?, ?)`,
        ).run(p.record, p.workspace, p.decision, p.judge_on, p.digest, e.seq, JSON.stringify(p))
        return
      }
      case 'outcome.tallied':
        return
      case 'outcome.judged':
        stmt(
          `UPDATE outcomes SET state = 'judged', judged_seq = ?, verdict = ?, cut = ?, judged_json = ?
           WHERE record = ?`,
        ).run(
          e.seq,
          e.payload.verdict,
          e.payload.cut ?? null,
          JSON.stringify(e.payload),
          e.payload.record,
        )
        return
      case 'hub.resumed':
      case 'hub.backup_done':
      case 'hub.rebuilt':
      case 'channel.rebound':
      case 'channel.unlinked':
        // 中枢运维事件不影响这些投影（租约顺延属于软状态，由调用方直接更新 expires_at）。
        return
      default:
        // 账本可能来自更新的版本；未知事件不影响当前版本的投影。
        return
    }
  }
}
