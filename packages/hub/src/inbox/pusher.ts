import {
  type InboxCadence,
  type InboxConfig,
  type InboxItemView,
  inboxCadence,
} from '@raindown/core'
import type { EventInput, LedgerStore } from '../ledger/store.ts'
import { createDailyReports, type DailyReports } from '../reports/daily.ts'
import type { Scheduler } from '../scheduler/index.ts'
import type { HubClock } from '../server/clock.ts'
import type { HubLogger } from '../server/maintenance.ts'
import { dailyCron, isQuiet, nextDeferredAt, quietEnd } from './cadence.ts'

/**
 * 推送节奏的驱动（inbox spec "推送节奏"；add-m1-inbox 3.3、design D8）。
 *
 * - **静默顺延**：静默时段内生成的 Interrupt 条目与日报条目写 `inbox.item_updated(deferred_until)`，
 *   到点由定时器唤醒推送；
 * - **定时唤醒**：用调度器的内部规则（id 以 `inbox:` 开头）在 Decide 时间点、
 *   静默时段结束唤醒，交给渠道管理器按 `planPushes` 推送；
 * - **日报**（add-observations-and-triage D1、D16）：`report:daily` 在摘要时间算前一天的日报，取代原来的
 *   `inbox:digest` 生成的摘要。只有要看一眼时才生成 `rpt.<日报日期>` 条目并推送，全部正常的一天不进收件箱、
 *   不推送（`reports/daily.ts`）。中枢停机期间错过的摘要时间，由调度器在内部规则首次设置时补发最近一次；
 * - 账本中有新的收件箱事件时，也做一次（微任务里，避免在账本通知循环中同步写入）。
 */

export interface InboxPusherOptions {
  ledger: LedgerStore
  clock: HubClock
  config: () => InboxConfig
  /** 内部定时规则；缺省只靠账本事件与顺延定时器唤醒（测试可直接调用 `fireReport` 等）。 */
  scheduler?: Pick<Scheduler, 'setInternalRules'>
  /** 渠道管理器的 flush；没有渠道时可省略。 */
  flush?: () => Promise<void>
  /** 日报（D16）；不给时按只有账本算（没有数据源一节）。 */
  reports?: DailyReports
  /** 先不推送的条目，也不顺延。 */
  held?: (itemId: string) => boolean
  logger?: Pick<HubLogger, 'warn'>
  actor?: string
}

export interface InboxPusher {
  start(): Promise<void>
  /** 顺延静默时段内的 Interrupt，然后让渠道推送到期的条目。 */
  tick(): Promise<void>
  /**
   * 计划时刻 `planned`（默认当前时间）的日报：日期是它的前一天，已入账则不动；要看一眼时同批生成条目，然后推送。
   * 补发时传入错过的计划时刻：日报的日期按它算，推送仍受静默时段约束。
   */
  fireReport(planned?: number): Promise<void>
  /** 配置变化后重新设置内部定时规则。 */
  reconfigure(): void
  stop(): void
}

export function createInboxPusher(o: InboxPusherOptions): InboxPusher {
  const { ledger, clock } = o
  const actor = o.actor ?? 'hub'
  const cadence = (): InboxCadence => inboxCadence(o.config())
  let stopped = false
  let unsubscribe: (() => void) | undefined
  let scheduled = false
  let cancelDeferred: (() => void) | undefined
  let deferredAt: number | null = null
  let lastRules = ''
  const reports =
    o.reports ?? createDailyReports({ ledger, clock, ...(o.logger ? { logger: o.logger } : {}) })

  const warnWrite = (what: string, r: ReturnType<LedgerStore['appendMany']>) => {
    if (!r.ok && r.error.code !== 'duplicate_item' && r.error.code !== 'item_closed') {
      o.logger?.warn(what, r.error)
    }
  }

  /** 静默时段内生成、尚未推送也未顺延的 Interrupt 与日报条目：写 deferred_until。 */
  function deferQuiet(open: readonly InboxItemView[]) {
    const c = cadence()
    const now = clock.now()
    const end = quietEnd(now, c.quiet)
    if (end === null) return
    const drafts: EventInput[] = []
    for (const item of open) {
      if (item.level !== 'interrupt' && item.source !== 'digest') continue
      if (item.deferred_until !== null || item.pushed_at !== null) continue
      if (o.held?.(item.id)) continue
      if (!isQuiet(Date.parse(item.created_at), c.quiet)) continue
      drafts.push({
        type: 'inbox.item_updated',
        ...(item.task_id ? { task_id: item.task_id } : {}),
        ...(item.workspace ? { workspace: item.workspace } : {}),
        payload: { item_id: item.id, deferred_until: new Date(end).toISOString() },
      })
    }
    // 逐条写：某条刚被关闭（item_closed）不影响其他条目。
    for (const d of drafts) warnWrite('静默顺延写入失败', ledger.appendMany([d], { actor }))
  }

  /** 顺延的条目到点时唤醒（内部规则也会在静默结束时唤醒，这里兜住配置改过的情况）。 */
  function armDeferred(open: readonly InboxItemView[]) {
    const next = nextDeferredAt(open, clock.now())
    if (next === deferredAt) return
    cancelDeferred?.()
    cancelDeferred = undefined
    deferredAt = next
    if (next === null || stopped) return
    cancelDeferred = clock.setTimeout(
      () => {
        cancelDeferred = undefined
        deferredAt = null
        void tick()
      },
      Math.max(0, next - clock.now()),
    )
  }

  /** 顺延与唤醒是同步的账本操作；推送交给渠道管理器（各渠道自己串行，挂起的渠道不拖住这里）。 */
  function prepare() {
    if (stopped) return
    try {
      const open = ledger.listInboxItems({ state: 'open', limit: 10_000 })
      deferQuiet(open)
      armDeferred(ledger.listInboxItems({ state: 'open', limit: 10_000 }))
    } catch (err) {
      o.logger?.warn('推送节奏处理失败', String(err))
    }
  }

  /** 返回的 Promise 在本次推送完成时兑现（测试用；正常路径不等待）。 */
  async function tick(): Promise<void> {
    prepare()
    if (stopped) return
    await o.flush?.()
  }

  async function fireReport(planned = clock.now()) {
    if (stopped) return
    try {
      await reports.fire(planned)
    } catch (err) {
      o.logger?.warn('生成日报失败', String(err))
    }
    await tick()
  }

  function reconfigure() {
    if (!o.scheduler || stopped) return
    const c = cadence()
    const rules = [
      ...c.decide_times.map((t) => ({
        id: `inbox:decide-${t.replace(':', '')}`,
        cron: dailyCron(t),
        onFire: () => tick(),
      })),
      ...(c.quiet
        ? [{ id: 'inbox:quiet-end', cron: dailyCron(c.quiet.end), onFire: () => tick() }]
        : []),
    ]
    // 日报（D1、D16）：`report:daily` 取代原来的 `inbox:digest`。补发时用计划时刻（例如 D 日 08:30）
    // 决定是哪一天的日报（它的前一天）；推送仍受静默时段约束。
    const report = [
      {
        id: 'report:daily',
        cron: dailyCron(c.digest_time),
        onFire: (planned: Date) => fireReport(planned.getTime()),
      },
    ]
    const key = JSON.stringify([...rules, ...report].map((r) => [r.id, r.cron]))
    if (key === lastRules) return
    const r = o.scheduler.setInternalRules('inbox:', rules)
    if (!r.ok) o.logger?.warn('收件箱定时规则设置失败', r.error)
    const d = o.scheduler.setInternalRules('report:', report)
    if (!d.ok) o.logger?.warn('日报定时规则设置失败', d.error)
    if (r.ok && d.ok) lastRules = key
  }

  return {
    async start() {
      if (unsubscribe || stopped) return
      unsubscribe = ledger.subscribe((e) => {
        if (stopped || !e.type.startsWith('inbox.') || e.type === 'inbox.pushed') return
        if (scheduled) return
        scheduled = true
        queueMicrotask(() => {
          scheduled = false
          void tick()
        })
      })
      // 停机期间错过的摘要时间由调度器补发（内部规则首次设置时按上次停机前的位置补发最近一次）。
      reconfigure()
      // 不等待推送：渠道挂起不能拖住中枢启动。
      void tick()
    },
    tick,
    fireReport,
    reconfigure,
    stop() {
      stopped = true
      unsubscribe?.()
      unsubscribe = undefined
      cancelDeferred?.()
      cancelDeferred = undefined
      o.scheduler?.setInternalRules('inbox:', [])
      o.scheduler?.setInternalRules('report:', [])
    },
  }
}
