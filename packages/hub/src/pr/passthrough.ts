import {
  checkTaskMandateForResume,
  DEFAULT_RESUME_PER_DAY,
  type EventOf,
  isAllowedHumanPrEvent,
  type LedgerEvent,
  type ManagedTaskView,
  type TaskView,
} from '@raindown/core'
import type { EventInput, LedgerStore } from '../ledger/store.ts'
import type { RoleLookup, WorkspaceLookup } from '../ledger/tasks.ts'
import type { HubLogger } from '../server/maintenance.ts'
import { type PrCommentCause, prCommentItem, prCommentItemId } from './comment-item.ts'

/**
 * PR 事件直通（harness-neutral D11；tasks 8.4–8.6）：pr-watcher 写下的每条 `pr.event`
 * 按订阅分发。
 *
 * - 只分发给**事件之前**就已订阅的任务（`subscribed_seq < pr_event_seq`，store 同样强制），
 *   后来才订阅的任务不会收到或被重放更早的事件；
 * - 未结束的订阅任务（排队、运行、校验、卡住）：一律写 `task.input_added{source:'pr'}`，经续约
 *   或下一次派工送达；内容（含名单外用户与机器人）由送达模板包成不可信数据；
 * - 已结束（done / failed）的订阅任务：**只有名单内人类的 PR 评论或代码行评论**才尝试恢复，且依次核对：
 *   PR 仍为 open（已合并或关闭时不恢复）、今天的恢复次数未超过 `github.resume_per_day`（默认 3）、
 *   执行配置仍在且合法（`checkTaskMandateForResume`）。全部通过才同一事务写 `task.input_added` 与
 *   `task.requeued{reason:'input'}`；否则任务保持结束，评论进收件箱给本人；
 * - 名单内的人类评论没有任何订阅任务接收时，同样进收件箱；
 * - 直通只是上下文：不改任务的授权依据与合同，也不放宽任何策略判定。
 *
 * 每条事件处理完写 `pr.dispatched{pr_event_seq}` 作为持久化检查点：中枢重启后只处理检查点之后的事件。
 * 所有写入同时按 pr_event_seq 去重，重复处理也不会重复送达或重复开条目。
 */

export interface PrPassthroughOptions {
  ledger: LedgerStore
  workspaces: WorkspaceLookup
  roles: RoleLookup
  logger?: Pick<HubLogger, 'warn'>
  now?: () => number
}

const RUNNING: ReadonlySet<TaskView['status']> = new Set([
  'queued',
  'running',
  'verifying',
  'blocked',
])
type Check = { ok: true } | { ok: false; why: string }

const RESUMABLE: ReadonlySet<TaskView['status']> = new Set(['done', 'failed'])
/** 启动时一次补处理的事件上限（其余在后续批次中处理）。 */
const CATCH_UP_BATCH = 1000

export function createPrPassthrough(o: PrPassthroughOptions) {
  const { ledger } = o
  const now = o.now ?? Date.now
  let unsubscribe: (() => void) | undefined
  let chain: Promise<void> = Promise.resolve()
  let stopped = false
  const queued = new Set<number>()

  const hasInput = (taskId: string, prEventSeq: number) => ledger.taskHasPrInput(taskId, prEventSeq)

  const append = (drafts: EventInput[], what: string) => {
    const r = ledger.appendMany(drafts, { actor: 'hub' })
    if (!r.ok) o.logger?.warn(`PR 直通写入失败：${what}`, r.error)
    return r.ok
  }

  /** 恢复前的全部核对；不通过时给出写进收件箱的原因。 */
  async function resumeCheck(task: ManagedTaskView, event: EventOf<'pr.event'>): Promise<Check> {
    const p = event.payload
    if (p.pr_state !== undefined && p.pr_state !== 'open') {
      const state = p.pr_state === 'merged' ? '合并' : '关闭'
      return { ok: false, why: `这个合并请求已经${state}，任务不会再重新开始。` }
    }
    const ws = await o.workspaces(task.workspace)
    const limit = ws?.github?.resume_per_day ?? DEFAULT_RESUME_PER_DAY
    const since = new Date(now() - 86_400_000).toISOString()
    const used = ledger
      .taskEvents(task.id)
      .filter(
        (e) => e.type === 'task.requeued' && e.payload.reason === 'input' && e.ts >= since,
      ).length
    if (used >= limit) {
      return {
        ok: false,
        why: `它在 24 小时内因为评论重新开始的次数到了上限（${limit} 次，项目设置 github.resume_per_day），这次没有再开始。`,
      }
    }
    const role = await o.roles(task.contract.role)
    const mandate = checkTaskMandateForResume(role.ok ? role.data : null)
    return mandate.ok
      ? { ok: true }
      : {
          ok: false,
          why: `它用的执行配置 ${task.contract.role} 已经不在，或者内容有错，没法重新开始。`,
        }
  }

  /** 没有任务接手的名单内评论交给本人；重复处理同一条评论不会再写一条。 */
  function toInbox(
    items: EventInput[],
    event: EventOf<'pr.event'>,
    workspace: string,
    cause: PrCommentCause,
  ) {
    const taskId = cause.kind === 'no_subscriber' ? undefined : cause.task_id
    if (ledger.getInboxItem(prCommentItemId(event.seq, taskId))) return
    items.push(prCommentItem(ledger, event, workspace, cause))
  }

  async function handle(event: EventOf<'pr.event'>, items: EventInput[]) {
    const workspace = event.workspace
    if (!workspace) return
    const p = event.payload
    const request = isAllowedHumanPrEvent(p)
    const seen = new Set<string>()
    let taken = false
    const rejected: { task_id: string; why: string }[] = []
    for (const sub of ledger.activePrSubscriptions(workspace)) {
      if (sub.pr !== p.pr || seen.has(sub.task_id)) continue
      // 只送给事件之前就已订阅的任务。
      if (sub.subscribed_seq === undefined || sub.subscribed_seq >= event.seq) continue
      seen.add(sub.task_id)
      // PR 订阅只属于托管任务。
      const task = ledger.getManagedTask(sub.task_id)
      if (!task || task.cancel_requested || ledger.wakeOf(task.id)) continue
      if (hasInput(task.id, event.seq)) {
        taken = true
        continue
      }
      const input: EventInput = {
        type: 'task.input_added',
        task_id: task.id,
        workspace: task.workspace,
        payload: { source: 'pr', pr_event_seq: event.seq },
      }
      if (RUNNING.has(task.status)) {
        if (append([input], `送达任务 ${task.id}`)) taken = true
        continue
      }
      // 已结束的任务：机器人、CI、审查正文与名单外用户的内容不恢复。
      if (!request || !RESUMABLE.has(task.status)) continue
      const checked = await resumeCheck(task, event)
      if (stopped) return
      const fresh = ledger.getTask(task.id)
      if (!fresh || !RESUMABLE.has(fresh.status) || fresh.cancel_requested) continue
      if (!checked.ok) {
        rejected.push({ task_id: fresh.id, why: checked.why })
        continue
      }
      const ended = ledger.attemptEnded(fresh.id, fresh.attempt)
      if (
        append(
          [
            ...(fresh.attempt > 0 && !ended
              ? [
                  {
                    type: 'task.attempt_ended' as const,
                    task_id: fresh.id,
                    workspace: fresh.workspace,
                    payload: {
                      attempt: fresh.attempt,
                      reason: fresh.status === 'done' ? ('done' as const) : ('failed' as const),
                    },
                  },
                ]
              : []),
            input,
            {
              type: 'task.requeued',
              task_id: fresh.id,
              workspace: fresh.workspace,
              payload: {
                reason: 'input',
                pr_event_seq: event.seq,
                // 因 PR 评论恢复的任务带 PR 来源污染（中枢计算）：下游不自动合并。
                pr_sourced: true,
                note: `PR ${p.pr} 上名单内用户 ${p.actor} 的评论`,
              },
            },
          ],
          `恢复任务 ${fresh.id}`,
        )
      )
        taken = true
    }
    if (request) {
      for (const r of rejected) {
        toInbox(items, event, workspace, { kind: 'resume_rejected', ...r })
        taken = true
      }
      if (!taken) toInbox(items, event, workspace, { kind: 'no_subscriber' })
    }
  }

  function enqueue(event: LedgerEvent) {
    if (stopped || event.type !== 'pr.event' || queued.has(event.seq)) return
    queued.add(event.seq)
    chain = chain
      .then(async () => {
        if (stopped) return
        const items: EventInput[] = []
        await handle(event, items)
        if (stopped) return
        // 条目和检查点一起写，避免停机后按新的订阅或恢复额度再次分发。
        append(
          [
            ...items,
            {
              type: 'pr.dispatched',
              workspace: event.workspace as string,
              payload: { pr_event_seq: event.seq },
            },
          ],
          '收件箱条目与直通检查点',
        )
      })
      .catch((error: unknown) => o.logger?.warn('PR 直通失败', String(error)))
      .finally(() => queued.delete(event.seq))
  }

  /** 从持久化检查点之后补处理（分批，直到追上）。 */
  async function catchUp() {
    let after = ledger.prDispatchedUpTo()
    for (;;) {
      if (stopped) return
      const batch = ledger.prEventsAfter(after, CATCH_UP_BATCH)
      // 检查点只推进到第一个缺口：之后已处理过的事件跳过，处理失败或追赶中的事件重新处理。
      for (const e of batch) if (!ledger.prIsDispatched(e.seq)) enqueue(e)
      await chain
      if (batch.length < CATCH_UP_BATCH) return
      after = batch.at(-1)?.seq ?? after
    }
  }

  return {
    /** 开始监听；同时从持久化检查点之后补处理停机期间的 PR 事件。 */
    start() {
      if (unsubscribe || stopped) return
      unsubscribe = ledger.subscribe(enqueue)
      void catchUp().catch((error: unknown) => o.logger?.warn('PR 直通补处理失败', String(error)))
    },
    async idle() {
      await chain
      await chain
    },
    async stop() {
      stopped = true
      unsubscribe?.()
      unsubscribe = undefined
      await chain
    },
  }
}
