import type {
  AwaitPickup,
  ClaimEndReason,
  Database,
  EventOf,
  FlowInput,
  FlowMissing,
  LedgerEvent,
  Provenance,
  ReportKey,
  Statement,
  TaskStatus,
} from '@raindown/core'
import { EVIDENCE_INTERRUPTED, mergeProvenance, viaOf } from '@raindown/core'
import { createChatApplier } from './chat.ts'
import { createFlowApplier } from './flow.ts'

/**
 * 投影维护：唯一的 `apply(event)`（design D2）。
 *
 * 增量写入（`append`）与重建（`rebuild`）都调用同一个函数，保证两者结果一致。
 * 这里假定事件已经通过校验（`parseLedgerEventDraft` + `checkTaskEvent` + store 的一致性检查），
 * 只负责把事件折叠进投影表，不做业务判断。
 */
export type Applier = (event: LedgerEvent) => void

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
   * 改状态的事件一律清掉没人来领、没来取的记号和待取（add-bot-access D13；add-bot-connect D12）：
   * 离开待领、再次入队，或任务离开进行中、又有新的一轮。不改状态的事件（`task.pickup_overdue` 自己等）不经过这里。
   */
  const setStatus = (
    e: LedgerEvent,
    status: TaskStatus,
    extra = '',
    ...params: (string | number | null)[]
  ) =>
    touchTask(
      e,
      `, status = ?, pickup_overdue_seq = NULL, await_pickup_seq = NULL${extra}`,
      status,
      ...params,
    )

  /** 交付任务进入终态时结束有效领取（D4）。 */
  const endClaim = (e: LedgerEvent, reason: ClaimEndReason) => {
    stmt(
      `UPDATE task_claims SET state = 'ended', ended_at = ?, ended_seq = ?, end_reason = ?
       WHERE task_id = ? AND state = 'active'`,
    ).run(e.ts, e.seq, reason, e.task_id ?? null)
  }
  /**
   * 等人期间暂停有效领取的计时（进入卡住或等验收，add-role-claims D10）；已暂停的不再改。从请求到达那一刻停，
   * 不然过了截止才写下的，一恢复就到期。
   */
  const pauseClaim = (e: EventOf<'task.submitted' | 'task.blocked'>) => {
    stmt(
      `UPDATE task_claims SET paused_at = ?
       WHERE task_id = ? AND state = 'active' AND paused_at IS NULL`,
    ).run(e.payload.arrived_at ?? e.ts, e.task_id ?? null)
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

  /**
   * 本人回答、退回之后回到进行中：带了 `await_pickup` 的记下这一轮，领取保持暂停，等角色来取
   * （add-bot-connect D12）；没带的（旧事件、平台上的答复）当场恢复计时。
   */
  const backToRunning = (e: LedgerEvent, await_pickup: AwaitPickup | undefined, extra = '') => {
    if (await_pickup === undefined) resumeClaim(e)
    setStatus(e, 'running', extra)
    if (await_pickup !== undefined) markAwaitPickup(e)
  }
  const markAwaitPickup = (e: LedgerEvent) =>
    stmt('UPDATE tasks SET await_pickup_seq = ? WHERE id = ?').run(e.seq, e.task_id ?? null)

  /** 提问、报卡住、报失败带的重发号记到当时的有效领取上；要在领取结束之前调用。 */
  const recordReport = (
    e: LedgerEvent,
    status: 'question' | 'blocked' | 'failed',
    report: ReportKey | undefined,
  ) => {
    if (report === undefined) return
    stmt(
      `INSERT INTO claim_reports (claim_id, key, status, digest, seq)
       SELECT claim_id, ?, ?, ?, ? FROM task_claims WHERE task_id = ? AND state = 'active'`,
    ).run(report.key, status, report.digest, e.seq, e.task_id ?? null)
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
   * 外部内容累计（add-observations-and-triage D12）：建任务、上报、卡住、失败带的来源标记，和工作流建单、重做时
   * 上游的，并进 `tasks.external`，只增不减；换手、放回不洗掉。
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

  /**
   * 工作流建单和重做（add-flows D2）：上游带外部标记的，标记并进这张。看的几份（含提意见的那份）按 `inputs` 查；
   * 缺的几份，原因也写进说明，按 `missing` 查那个位置此刻最新的一张。都回查投影，事件里不另记；上游的标记只增不减，
   * 它提问、报失败时带来的也在内。
   */
  const addUpstreamExternal = (
    e: LedgerEvent,
    inputs: readonly FlowInput[] = [],
    missing: readonly FlowMissing[] = [],
  ) => {
    const absent = missing.flatMap(({ step, seat }) => {
      const latest = stmt(
        `SELECT t.id FROM tasks t JOIN events c ON c.seq = t.created_seq
          WHERE t.flow_run = (SELECT flow_run FROM tasks WHERE id = ?)
            AND json_extract(c.payload_json, '$.basis.step') = ?
            AND json_extract(c.payload_json, '$.basis.seat') = ?
          ORDER BY t.created_seq DESC LIMIT 1`,
      ).get(e.task_id ?? null, step, seat) as { id: string } | undefined
      return latest === undefined ? [] : [latest.id]
    })
    for (const id of [...inputs.map((i) => i.task_id), ...absent])
      if (stmt('SELECT 1 FROM tasks WHERE id = ? AND external IS NOT NULL').get(id))
        addExternal(e, { external: true, via: [viaOf('task', id)] })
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

  const applyFlow = createFlowApplier(stmt)
  const chat = createChatApplier(db)

  return (e) => {
    applyFlow(e)
    switch (e.type) {
      case 'task.created': {
        const c = e.payload.contract
        stmt(
          `INSERT INTO tasks (id, workspace, status, kind, contract_json, deliverable_json,
             idempotency_key, parent, created_seq, last_seq, created_at, updated_at,
             created_by, mandate_json, assignee, trial_run, trial_part, readonly,
             automation_group, external, basis_kind, flow_run)
           VALUES (?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
          c.assignee ?? null,
          c.trial?.run_id ?? null,
          c.trial?.part ?? null,
          // add-observations-and-triage D14：只读、自动化分组、来源标记（外部内容累计的起点）。
          e.payload.readonly === true ? 1 : 0,
          e.payload.automation?.group ?? null,
          e.payload.provenance === undefined ? null : JSON.stringify(e.payload.provenance),
          // add-task-sharing-rules D1：来源种类和工作流运行。
          e.payload.basis?.kind ?? null,
          e.payload.basis !== undefined && 'run_id' in e.payload.basis
            ? e.payload.basis.run_id
            : null,
        )
        if (e.payload.basis?.kind === 'flow')
          addUpstreamExternal(e, e.payload.basis.inputs, e.payload.basis.missing)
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
        setStatus(e, 'running', ', started_at = ?', e.ts)
        return
      }
      case 'task.reclaimed': {
        // 同一个角色换了会话接着做（add-bot-connect D11）：换领取，任务状态不变；待取的就算取走了。
        // 等点头时换的，新领取从这一刻起就停着计时（add-conversation D11）。
        const p = e.payload
        endClaim(e, 'reclaimed')
        stmt(
          `INSERT INTO task_claims (claim_id, task_id, claimant, credential_json, due_at, paused_at,
             claimed_at, claimed_seq, state)
           VALUES (?, ?, ?, ?, ?, (SELECT ? FROM tasks WHERE id = ? AND status = 'blocked'), ?, ?, 'active')`,
        ).run(
          p.claim_id,
          e.task_id ?? null,
          p.claimant,
          JSON.stringify(p.credential),
          p.due_at,
          e.ts,
          e.task_id ?? null,
          e.ts,
          e.seq,
        )
        touchTask(e, ', pickup_overdue_seq = NULL, await_pickup_seq = NULL')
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
        // 待取时用旧编号直接交：先把等人的时长顺延掉，再从这一刻起等验收。
        resumeClaim(e)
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
        backToRunning(e, e.payload.await_pickup)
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
             paused_at, claimed_at, claimed_seq, state)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')`,
        ).run(
          p.to_claim.claim_id,
          e.task_id ?? null,
          p.to_claim.claimant,
          takeover ? JSON.stringify({ kind: 'user' }) : null,
          takeover ? null : 'user',
          p.to_claim.due_at,
          // 等角色来取时新领取从这一刻起就暂停，不带走旧领取的暂停状态。
          p.await_pickup === undefined ? null : e.ts,
          e.ts,
          e.seq,
        )
        setStatus(e, 'running', ', started_at = ?, blocked_json = NULL', e.ts)
        if (p.await_pickup !== undefined) markAwaitPickup(e)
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
        // 任务仍是待领（D13）或仍在等它来取（add-bot-connect D16），只记下这条事件的序号。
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
      case 'task.failed':
        recordReport(e, 'failed', e.payload.report)
        resumeClaim(e)
        endClaim(e, 'failed')
        setStatus(e, 'failed', ', finished_at = ?, blocked_json = NULL', e.ts)
        addExternal(e, e.payload.provenance)
        return
      case 'task.blocked': {
        const p = e.payload
        // 等点头的是哪一件不存在这里：一律从事件算（add-conversation 2.0）。
        const blocked = {
          reason: p.reason,
          basis: p.basis,
          ...(p.question ? { question: p.question } : {}),
          ...(p.missing ? { missing: p.missing } : {}),
          ...(p.tried ? { tried: p.tried } : {}),
          message: p.message,
        }
        recordReport(e, p.reason === 'question' ? 'question' : 'blocked', p.report)
        // 交付任务的提问、报卡住：领取暂停计时；待取时用旧编号来报的，先顺延等人的时长。
        resumeClaim(e)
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
        backToRunning(e, e.payload.await_pickup, ', blocked_json = NULL')
        return
      case 'task.replied':
        stmt(
          `INSERT INTO replies (id, task_id, kind, text, by, created_at, created_seq, state)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')`,
        ).run(
          e.payload.reply_id,
          e.task_id ?? null,
          e.payload.kind,
          e.payload.text,
          e.actor,
          e.ts,
          e.seq,
        )
        touchTask(e, '')
        return
      // 补话、断开时关掉的点头：从事件算（`approvals.ts`），投影只刷新最近变动。
      // 读过哪一页也只从事件算（`page-reads.ts`）。
      case 'task.noted':
      case 'task.page_read':
      case 'task.approval_closed':
        touchTask(e, '')
        return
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
        if (e.payload.reason === 'flow_rework' || e.payload.reason === 'flow_backup') {
          // 工作流的重做、换人（add-task-sharing-rules D6）：都改指派；重做的那份结果单记为退回。
          if (e.payload.reason === 'flow_rework') {
            const latest = stmt(
              'SELECT submission_id FROM task_submissions WHERE task_id = ? ORDER BY submitted_seq DESC LIMIT 1',
            ).get(e.task_id ?? null) as { submission_id: string }
            decideSubmission(e, latest.submission_id, 'returned', null, null)
            addUpstreamExternal(e, e.payload.inputs, e.payload.missing)
          }
          setStatus(
            e,
            'queued',
            ', blocked_json = NULL, finished_at = NULL, assignee = ?',
            e.payload.assignee ?? null,
          )
          return
        }
        setStatus(e, 'queued', ', blocked_json = NULL, finished_at = NULL')
        return
      case 'task.cancelled':
        endClaim(e, 'cancelled')
        // 验收中被取消：待定的结果单作废。
        stmt(
          `UPDATE task_submissions SET state = 'void' WHERE task_id = ? AND state = 'pending'`,
        ).run(e.task_id ?? null)
        setStatus(e, 'cancelled', ', finished_at = ?, blocked_json = NULL', e.ts)
        return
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
      case 'chat.sent':
      case 'chat.claimed':
      case 'chat.ended':
      case 'chat.deleted':
        chat(e)
        return
      case 'hub.resumed':
      case 'hub.backup_done':
      case 'hub.rebuilt':
      case 'channel.rebound':
      case 'channel.unlinked':
        // 中枢运维事件不影响这些投影。
        return
      default:
        // 账本可能来自更新的版本；未知事件不影响当前版本的投影。
        return
    }
  }
}
