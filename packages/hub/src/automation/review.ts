import {
  type EventPayload,
  type KnowledgeSnapshot,
  readPrincipalsForAutomation,
  workspaceRefsSync,
} from '@raindown/core'
import type { LedgerStore } from '../ledger/store.ts'
import type { Automation } from './index.ts'

/**
 * 交付后自动审查的触发（add-observations-and-triage D15；tasks 7.1）：订阅账本，结果单入账（事务已提交）之后
 * 把审查判定延后执行——交结果的一方先拿到回执，判定不在它的写事务里。
 *
 * - 只看交付任务的 `task.submitted`；审查任务自己的结果单不再触发（一跳），其余条件由 `fireDelivered` 判。
 * - 不补扫：中枢在结果单入账后、延后的判定执行前停机，这份结果单就不审了；启动时也不回看账本。
 * - 旧审查的失效不在这里：它在原任务新结果单入账的同一个事务里完成（交付服务），与这里无关。
 */

export interface ReviewTriggerOptions {
  ledger: Pick<LedgerStore, 'subscribe'>
  automation: () => Pick<Automation, 'fireDelivered' | 'takeKnowledge'> | null
  logger?: { warn(message: string, detail?: unknown): void }
  /** 延后执行（缺省 `setTimeout(fn, 0)`）；测试注入以摆出"判定还没执行就停机"与"两个回调倒序"。 */
  defer?: (fn: () => void) => void
}

export interface ReviewTrigger {
  start(): void
  /** 等已经排上的判定都执行完（测试用）。 */
  idle(): Promise<void>
  /** 停订阅；排上了还没执行的判定不再执行（不补）。 */
  stop(): void
}

/** 现在有没有审查规则管得到这个项目的这种约定。只供任务页决定要不要写"没有审查记录"，不参与判定。 */
export function hasReviewRule(home: string, workspace: string, deliverable: string): boolean {
  return readPrincipalsForAutomation(home, workspaceRefsSync(home)).some((entry) => {
    if (entry.ok && !entry.principal.workspaces.includes(workspace)) return false
    const rules = entry.ok ? (entry.principal.automation ?? []) : entry.automation
    return rules.some(
      (rule) =>
        rule.when.on === 'delivered' &&
        rule.if.check === 'deliverable_is' &&
        rule.if.names.includes(deliverable),
    )
  })
}

export function createReviewTrigger(o: ReviewTriggerOptions): ReviewTrigger {
  const defer = o.defer ?? ((fn: () => void) => void setTimeout(fn, 0))
  const pending = new Set<Promise<void>>()
  let unsubscribe: (() => void) | null = null
  let stopped = false

  const run = async (taskId: string, submissionId: string, external: boolean) => {
    if (stopped) return
    const before = o.automation()
    if (!before) return
    // 先取知识库快照（add-reviewed-knowledge D15）。等待之后重新看停机与自动化，
    // `fireDelivered` 再同步核对原任务、最新结果单、主人、项目与规则，不拿等待前的判断写账。
    let knowledge: KnowledgeSnapshot
    try {
      knowledge = await before.takeKnowledge()
    } catch {
      knowledge = { state: 'unavailable' }
    }
    if (stopped) return
    const automation = o.automation()
    if (!automation) return
    try {
      const r = automation.fireDelivered(taskId, submissionId, external, knowledge)
      if (!r.ok) o.logger?.warn('审查判定没有记下', { task: taskId, code: r.error.code })
    } catch (err) {
      o.logger?.warn('审查判定出错', {
        task: taskId,
        error: err instanceof Error ? err.name : 'unknown',
      })
    }
  }

  return {
    start() {
      if (unsubscribe) return
      stopped = false
      unsubscribe = o.ledger.subscribe((e) => {
        if (stopped || e.type !== 'task.submitted' || e.task_id === undefined) return
        const p = e.payload as EventPayload<'task.submitted'>
        const taskId = e.task_id
        let done: () => void = () => {}
        const settled = new Promise<void>((r) => {
          done = r
        })
        pending.add(settled)
        defer(() => {
          void run(taskId, p.submission_id, p.provenance !== undefined).finally(() => {
            pending.delete(settled)
            done()
          })
        })
      })
    },
    async idle() {
      while (pending.size > 0) await Promise.all([...pending])
    },
    stop() {
      stopped = true
      unsubscribe?.()
      unsubscribe = null
    },
  }
}
