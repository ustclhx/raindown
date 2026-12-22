import type { Scheduler } from '../scheduler/index.ts'
import type { HubLogger } from '../server/maintenance.ts'
import type { SupervisorToolsDeps } from './common.ts'
import { expireQuestions } from './questions.ts'

export * from './common.ts'
export * from './decisions.ts'
export * from './merge-requests.ts'
export * from './patrol.ts'
export * from './questions.ts'
export * from './routes.ts'
export * from './task-proposals.ts'

/** 定时关闭过期提问，启动时补一次。 */
export async function startSupervisorTools(
  deps: SupervisorToolsDeps,
  o: { scheduler?: Pick<Scheduler, 'setInternalRules'>; logger?: Pick<HubLogger, 'warn'> },
): Promise<{ stop(): void }> {
  const expire = () => {
    try {
      expireQuestions(deps.ledger, deps.now())
    } catch (err) {
      o.logger?.warn('关闭过期提问失败', String(err))
    }
  }
  expire()
  const q = o.scheduler?.setInternalRules('questions:', [
    { id: 'questions:expire', cron: '0 * * * *', onFire: expire },
  ])
  if (q && !q.ok) o.logger?.warn('提问过期规则设置失败', q.error)
  return {
    stop() {
      o.scheduler?.setInternalRules('questions:', [])
    },
  }
}
