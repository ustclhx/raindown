/**
 * 中枢取证（add-observations-and-triage D22；delivery-tasks"中枢取证"）。
 *
 * - 第 1 次：结果单入账同批的 `task.checked` 里 hub_probe 记 pending，就算开始。账本提交后订阅回调把它
 *   延后执行（交结果的一方先拿到回执），而且只在第 1 次没完成、没作废、也没有更高编号时才发请求。
 * - 本人"再查一次"：只对 `verifying` 的最新结果单；先写递增的开始、再发请求；同一份结果单串行——
 *   从 pending 入账起（含延后订阅还没出发）就算在途，此时再点返回当前这次、不另开；没有次数上限。
 * - 网络请求不在写事务里；探测按建任务时固定的快照，出发与返回各核一次，不一致记没测成 `source_changed`。
 * - 每次尝试只完成一次；停机时取消在途请求、不写完成，下一次 `hub.started` 时按投影规则作废（编号保留）。
 * - 没要求使用者亲自看的任务，最新一次查到通过就同批写自动完成（add-auto-accept D2）；没通过、没测成、
 *   被重启打断的仍等使用者，"再查一次"通过后照样自动完成。
 * - 取证不写采样、不改监测状态、不触发规则（只调用读取器）。
 */
import {
  type Caller,
  type EventPayload,
  type EvidenceAttemptFact,
  evidenceStatusOf,
  fail,
  HUB_PROBE_CHECKER,
  ok,
  type ProbeSnapshot,
  type Result,
  type taskEvidenceRecheckData,
  taskNotFound,
} from '@raindown/core'
import type { z } from 'zod'
import type { EventInput, LedgerStore } from '../ledger/store.ts'
import { PROBE_CANCELLED } from '../probe/reader.ts'
import type { ProbeService } from '../probe/service.ts'

type EvidenceLedger = Pick<
  LedgerStore,
  | 'subscribe'
  | 'getTask'
  | 'append'
  | 'appendMany'
  | 'evidenceAttempts'
  | 'latestTaskEvent'
  | 'pendingSubmission'
  | 'submissionSettlement'
>

export interface EvidenceServiceOptions {
  ledger: EvidenceLedger
  probes: Pick<ProbeService, 'evidence'>
  logger?: { warn(message: string, detail?: unknown): void }
  /** 延后执行第 1 次（缺省 `setTimeout(fn, 0)`）；测试注入以控制"延后订阅还没出发"。 */
  defer?: (fn: () => void) => void
}

export interface EvidenceService {
  start(): void
  /** 本人"再查一次"：新开的一次等它查完再返回；已有一次在途时立即返回那一次"正在查"。 */
  recheck(taskId: string, caller: Caller): Promise<Result<TaskEvidenceRecheckData>>
  /** 等延后的第 1 次与在途的尝试都结束（测试用）。 */
  idle(): Promise<void>
  /** 停订阅；在途请求由读取器的停止取消，取消的不写。 */
  stop(): void
}

type TaskEvidenceRecheckData = z.infer<typeof taskEvidenceRecheckData>

const key = (task: string, sub: string) => `${task}\u0000${sub}`

export function createEvidenceService(o: EvidenceServiceOptions): EvidenceService {
  const { ledger } = o
  const defer = o.defer ?? ((fn: () => void) => void setTimeout(fn, 0))
  const inflight = new Map<string, { attempt: number; promise: Promise<void> }>()
  const deferred = new Set<Promise<void>>()
  let unsubscribe: (() => void) | null = null
  let stopped = false

  /** 建任务时固定的取证快照；没有（不是取证任务）为 null。 */
  const snapshotOf = (taskId: string): ProbeSnapshot | null => {
    const created = ledger.latestTaskEvent(taskId, 'task.created')
    if (created?.type !== 'task.created') return null
    return (created.payload as EventPayload<'task.created'>).probe_snapshot ?? null
  }

  const mine = (taskId: string, sub: string): EvidenceAttemptFact[] =>
    ledger.evidenceAttempts(taskId).filter((a) => a.submission_id === sub)

  /** 发出某一次尝试的请求并写完成；同一次尝试在本进程里只发一次。 */
  function ensure(
    taskId: string,
    workspace: string,
    sub: string,
    attempt: number,
    snap: ProbeSnapshot,
  ) {
    const k = key(taskId, sub)
    const current = inflight.get(k)
    if (current && current.attempt === attempt) return current.promise
    const promise = (async () => {
      const r = await o.probes.evidence(snap)
      if (r === PROBE_CANCELLED || stopped) return
      const outcome = r.outcome === 'ok' ? 'pass' : r.outcome
      // 只差这次取证、没要求亲自看的，查到通过就在同一批里自动完成（add-auto-accept D2）。晚到的不算：
      // 任务已换手、取消、签收，结果单已换版，或已经有更新的一次，都只记这次完成。从判定到写入是同步的。
      const settle =
        outcome === 'pass' &&
        ledger.getTask(taskId)?.status === 'verifying' &&
        ledger.pendingSubmission(taskId)?.submission_id === sub
          ? ledger.submissionSettlement(taskId, sub)
          : null
      const completes = settle?.outcome === 'evidence' && settle.evidence_attempt === attempt
      const drafts: EventInput[] = [
        {
          type: 'task.evidence_checked',
          task_id: taskId,
          workspace,
          payload: {
            task: taskId,
            submission_id: sub,
            attempt,
            phase: 'finished',
            outcome,
            code: r.code,
            ...('http_status' in r && r.http_status !== null ? { http_status: r.http_status } : {}),
            ...('duration_ms' in r ? { duration_ms: r.duration_ms } : {}),
          },
        },
        ...(completes
          ? [
              {
                type: 'task.auto_accepted' as const,
                task_id: taskId,
                workspace,
                payload: { submission_id: sub, evidence_attempt: attempt },
              },
            ]
          : []),
      ]
      const written = ledger.appendMany(drafts, { actor: 'hub' })
      if (!written.ok) {
        o.logger?.warn('取证结果没有记下', { task: taskId, attempt, code: written.error.code })
      }
    })().finally(() => {
      if (inflight.get(k)?.promise === promise) inflight.delete(k)
    })
    inflight.set(k, { attempt, promise })
    return promise
  }

  /** 延后订阅：只执行第 1 次，且只在它没完成、没作废、也没有更高编号时。 */
  function runFirst(taskId: string, sub: string) {
    if (stopped) return
    const task = ledger.getTask(taskId)
    const snap = snapshotOf(taskId)
    if (!task || !snap) return
    const attempts = mine(taskId, sub)
    const first = attempts.find((a) => a.attempt === 1)
    if (!first || first.finished || first.voided) return
    if (attempts.some((a) => a.attempt > 1)) return
    void ensure(taskId, task.workspace, sub, 1, snap)
  }

  const onEvent = (e: Parameters<Parameters<EvidenceLedger['subscribe']>[0]>[0]) => {
    if (stopped || e.type !== 'task.checked' || e.task_id === undefined) return
    const results = (e.payload as EventPayload<'task.checked'>).results
    if (!results.some((r) => r.checker === HUB_PROBE_CHECKER && r.outcome === 'pending')) return
    const taskId = e.task_id
    const sub = (e.payload as EventPayload<'task.checked'>).submission_id
    let done: () => void = () => {}
    const settled = new Promise<void>((r) => {
      done = r
    })
    deferred.add(settled)
    defer(() => {
      try {
        runFirst(taskId, sub)
      } finally {
        deferred.delete(settled)
        done()
      }
    })
  }

  const view = (taskId: string, sub: string) => {
    const status = evidenceStatusOf(ledger.evidenceAttempts(taskId), sub)
    if (!status) return null
    return {
      submission_id: sub,
      attempt: status.attempt,
      state: status.outcome === 'pending' ? ('running' as const) : status.outcome,
      ...(status.code === null ? {} : { code: status.code }),
    }
  }

  return {
    start() {
      if (unsubscribe || stopped) return
      unsubscribe = ledger.subscribe(onEvent)
    },
    async recheck(taskId, caller) {
      if (caller.kind !== 'user') {
        return fail('failure', 'user_only', '只有使用者本人可以让中枢再查一次')
      }
      const task = ledger.getTask(taskId)
      if (task?.contract.kind !== 'delivery') return taskNotFound(taskId)
      const snap = snapshotOf(taskId)
      if (!snap) {
        return fail(
          'failure',
          'invalid_transition',
          '这张任务的交付约定没有中枢取证，没有可以再查的',
        )
      }
      const pending = ledger.pendingSubmission(taskId)
      if (task.status !== 'verifying' || !pending) {
        return fail(
          'failure',
          'not_verifying',
          `任务状态为 ${task.status}，没有可以再查的结果单；只有交了结果、还没签收或退回时才能再查一次`,
          { status: task.status },
        )
      }
      if (stopped) return fail('retryable', 'hub_busy', '中枢正在停止，请稍后再查')
      const sub = pending.submission_id
      const attempts = mine(taskId, sub)
      const last = attempts.reduce<EvidenceAttemptFact | null>(
        (m, a) => (m === null || a.attempt > m.attempt ? a : m),
        null,
      )
      if (last && !last.finished && !last.voided) {
        // 在途（含第 1 次已入账、延后订阅还没出发）：立即返回当前这次"正在查"，不另开、不等。
        // 同一次尝试在本进程里只发一次请求：延后订阅随后到达时复用这一个。
        void ensure(taskId, task.workspace, sub, last.attempt, snap)
        const evidence = view(taskId, sub)
        if (!evidence) return fail('failure', 'internal_error', '取证状态不可见')
        return ok({ task: taskId, evidence, reused: true })
      }
      const attempt = (last?.attempt ?? 0) + 1
      // 先写开始、再发请求。
      const started = ledger.append(
        {
          type: 'task.evidence_checked',
          task_id: taskId,
          workspace: task.workspace,
          payload: {
            task: taskId,
            submission_id: sub,
            attempt,
            phase: 'started',
            trigger: 'manual',
            source: {
              id: snap.id,
              workspace: snap.workspace,
              origin: snap.origin,
              criteria: snap.criteria,
            },
          },
        },
        { actor: 'hub' },
      )
      if (!started.ok) return started

      await ensure(taskId, task.workspace, sub, attempt, snap)
      const evidence = view(taskId, sub)
      if (!evidence) return fail('failure', 'internal_error', '取证写入后不可见')
      return ok({ task: taskId, evidence, reused: false })
    },
    async idle() {
      for (;;) {
        const waiting = [...deferred, ...[...inflight.values()].map((v) => v.promise)]
        if (waiting.length === 0) return
        await Promise.all(waiting)
      }
    },
    stop() {
      stopped = true
      unsubscribe?.()
      unsubscribe = null
    },
  }
}
