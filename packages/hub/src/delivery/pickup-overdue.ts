import { ok, wakePlanOf } from '@raindown/core'
import type { LedgerStore } from '../ledger/store.ts'
import { lapseReview, NO_ROLE_FILES, type ReviewLedger, type RoleNow } from './norm-review.ts'

/**
 * 这一轮到 `now` 为止等了多久（add-bot-connect D16），毫秒：只算角色名额有空的时间，占满时停表。
 * 还有该先做完的通知（到点的首次复查、排定的补发、正在发的）时返回 null，这次不提醒。
 */
export type WaitedMs = (
  role: string,
  round: { task_id: string; seq: number; ts: string },
  now: number,
) => number | null
const sinceEvent: WaitedMs = (_role, round, now) => now - Date.parse(round.ts)

/**
 * 没人来领的检查（add-bot-access D13）。
 *
 * 一张待领任务，最近一次入队事件带叫醒计划，`waited` 算出的等待满了计划里的分钟数仍没离开待领，
 * 写一条 `task.pickup_overdue`（写入者 `hub`）；是规范复核的，同批取消它（add-playbook-pages P7）。判定只看账本：期限取入队事件上记的分钟数，
 * 不看通知发没发成；名额和没做完的通知由 `waited` 现看。
 *
 * 每张候选在写事务快照里重取任务、最近入队与投影记号，用快照里的时间（账本时钟，可注入）判期限，
 * 判过就在同一个事务里写；领取先提交的，快照里已不是待领，不写。时钟回拨时还没到期限，不写也不报错。
 * 截止时刻到达即算到期（相等也算），与账本校验一致。
 *
 * 由 `delivery/expiry.ts` 的定时清扫在领取到期检查之后调用（启动时一次、之后每 30 秒）。返回写了几条。
 */
export function sweepPickupOverdue(
  ledger: Pick<LedgerStore, 'pickupOverdueCandidates' | 'withTaskSnapshot'> & ReviewLedger,
  logger?: { warn(message: string, detail?: unknown): void },
  waited: WaitedMs = sinceEvent,
  roleNow: RoleNow = NO_ROLE_FILES,
): number {
  let written = 0
  for (const id of ledger.pickupOverdueCandidates()) {
    const r = ledger.withTaskSnapshot(id, (snap, tx) => {
      const task = snap.task
      if (task === null || task.status !== 'queued') return ok(false)
      if (task.contract.trial !== undefined) return ok(false)
      if (snap.pickup_overdue_seq !== null) return ok(false)
      const queued = snap.last_queued
      const plan = queued === null ? null : wakePlanOf(queued)
      if (queued === null || plan === null) return ok(false)
      const ms = waited(plan.role, { task_id: id, seq: queued.seq, ts: queued.ts }, snap.now)
      if (ms === null || ms < plan.pickup_minutes * 60_000) return ok(false)
      tx.append(
        [
          {
            type: 'task.pickup_overdue',
            task_id: task.id,
            workspace: task.workspace,
            payload: { queued_seq: queued.seq, role: plan.role },
          },
          ...lapseReview(ledger, roleNow, task, 'overdue'),
        ],
        { actor: 'hub' },
      )
      return ok(true)
    })
    if (r.ok) {
      if (r.data) written++
    } else {
      logger?.warn('没人来领的检查写入失败', { task_id: id, code: r.error.code })
    }
  }
  return written
}

/**
 * 没来取的检查（add-bot-connect D16）：使用者回答、退回或转给角色之后，任务一直在等它来取。时限写在那条事件的
 * `await_pickup` 上，到时写一条带领取编号的 `task.pickup_overdue`。只有这一轮被取走，或旧编号续报了，任务才不再
 * 是候选；角色来拉清单、读任务、做别的任务都不算。返回写了几条。
 */
export function sweepAwaitPickup(
  ledger: Pick<LedgerStore, 'awaitPickupCandidates' | 'taskRound' | 'withTaskSnapshot'> &
    ReviewLedger,
  logger?: { warn(message: string, detail?: unknown): void },
  waited: WaitedMs = sinceEvent,
  roleNow: RoleNow = NO_ROLE_FILES,
): number {
  let written = 0
  for (const id of ledger.awaitPickupCandidates()) {
    const r = ledger.withTaskSnapshot(id, (snap, tx) => {
      const { task } = snap
      const round = ledger.taskRound(id)
      if (task === null || task.claim === null || round === null) return ok(false)
      if (task.contract.trial !== undefined) return ok(false)
      const wait = 'await_pickup' in round.payload ? round.payload.await_pickup : undefined
      if (wait === undefined) return ok(false)
      const ms = waited(wait.role, { task_id: id, seq: round.seq, ts: round.ts }, snap.now)
      if (ms === null || ms < wait.minutes * 60_000) return ok(false)
      tx.append(
        [
          {
            type: 'task.pickup_overdue',
            task_id: task.id,
            workspace: task.workspace,
            payload: { queued_seq: round.seq, role: wait.role, claim_id: task.claim.claim_id },
          },
          ...lapseReview(ledger, roleNow, task, 'overdue'),
        ],
        { actor: 'hub' },
      )
      return ok(true)
    })
    if (!r.ok) logger?.warn('没来取的检查写入失败', { task_id: id, code: r.error.code })
    else if (r.data) written++
  }
  return written
}
