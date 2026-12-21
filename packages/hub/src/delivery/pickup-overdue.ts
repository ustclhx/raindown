import { ok, wakePlanOf } from '@raindown/core'
import type { LedgerStore } from '../ledger/store.ts'

/**
 * 没人来领的检查（add-bot-access D13）。
 *
 * 一张待领任务，最近一次入队事件带叫醒计划，从那条事件的时间起过了计划里的分钟数仍没离开待领，
 * 写一条 `task.pickup_overdue`（写入者 `hub`）。判定只看账本：期限取入队事件上记的分钟数，
 * 不读角色文件，也不看通知发没发成。
 *
 * 每张候选在写事务快照里重取任务、最近入队与投影记号，用快照里的时间（账本时钟，可注入）判期限，
 * 判过就在同一个事务里写；领取先提交的，快照里已不是待领，不写。时钟回拨时还没到期限，不写也不报错。
 * 截止时刻到达即算到期（相等也算），与账本校验一致。
 *
 * 由 `delivery/expiry.ts` 的定时清扫在领取到期检查之后调用（启动时一次、之后每 30 秒）。返回写了几条。
 */
export function sweepPickupOverdue(
  ledger: Pick<LedgerStore, 'pickupOverdueCandidates' | 'withTaskSnapshot'>,
  logger?: { warn(message: string, detail?: unknown): void },
): number {
  let written = 0
  for (const id of ledger.pickupOverdueCandidates()) {
    const r = ledger.withTaskSnapshot(id, (snap, tx) => {
      const task = snap.task
      if (task === null || task.status !== 'queued') return ok(false)
      if (task.contract.kind !== 'delivery' || task.contract.trial !== undefined) return ok(false)
      if (snap.pickup_overdue_seq !== null) return ok(false)
      const queued = snap.last_queued
      const plan = queued === null ? null : wakePlanOf(queued)
      if (queued === null || plan === null) return ok(false)
      if (snap.now < Date.parse(queued.ts) + plan.pickup_minutes * 60_000) return ok(false)
      tx.append(
        [
          {
            type: 'task.pickup_overdue',
            task_id: task.id,
            workspace: task.workspace,
            payload: { queued_seq: queued.seq, role: plan.role },
          },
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
