import { createHash, randomBytes } from 'node:crypto'
import {
  type CheckerRegistry,
  containsSpecSecret,
  fail,
  type KnowledgeSnapshots,
  type Principal,
  type ProtocolErrorCode,
  type RegisteredSecrets,
  type Result,
} from '@raindown/core'
import type { DeliveryHooks } from '../delivery/hooks.ts'
import type { LedgerStore } from '../ledger/store.ts'
import type { BoundTokenLookup } from '../server/tokens.ts'
import type { WakeService } from '../wake/service.ts'
import type { TaskMaker } from './new-task.ts'
import type { EntryService } from './types.ts'

/** 对话服务几个文件共用的依赖、说法和小函数（add-conversation 第 3 节）。 */

export interface ChatServiceDeps {
  ledger: LedgerStore
  home: string
  credentials: Pick<BoundTokenLookup, 'active'>
  registeredSecrets: RegisteredSecrets
  /** 中枢的时钟，和账本、交付服务用同一个。 */
  now: () => number
  /** 总入口（第 4 块）；没装时每个项目都当没设。 */
  entry?: EntryService
  /** 工作流那一路此刻不让领的，算名额时和交付服务一致。 */
  refuse?: DeliveryHooks['refuse']
  /** 为这一次等待发的通知怎样了。没装时都写还没发出。 */
  wake?: Pick<WakeService, 'notified'>
  knowledge?: KnowledgeSnapshots
  registry?: CheckerRegistry
}
/** 各文件拿到的：依赖都在，外加建任务的那一步。 */
export type ChatContext = ChatServiceDeps & { taskMaker: TaskMaker }

const hex16 = () => randomBytes(8).toString('hex')
export const newChatId = () => `h-${hex16()}`
export const newTurnId = () => `q-${hex16()}`

/** 重发号只存摘要；同一个号在四种操作里互不相干。 */
export const sentKey = (what: 'send' | 'move' | 'again' | 'task', key: string): string =>
  `k:${createHash('sha256').update(`${what}:${key}`, 'utf8').digest('hex')}`

export const refuse = (code: ProtocolErrorCode, message: string, details?: unknown) =>
  fail('failure', code, message, details)
export const bad = (message: string) => fail('usage', 'invalid_arguments', message)
export const gone = () => refuse('not_found', '没有这个对话')
export const stale = () => refuse('chat_changed', '这个对话刚才有了变化，请看过再点')
export const reused = () =>
  refuse('idempotency_conflict', '这次送来的和上次的内容不一样，什么都没做。请刷新页面再发一次')
export const inactive = () => refuse('claim_inactive', '这次领取已经作废了，请停手')

/**
 * 写账本没成。能说清的原因在写之前都核过了，剩下的只有这几种；别的说明是写给开发者的，可能带着对方看不到的
 * 编号，不往外给。
 */
export function notWritten(r: Result<never>): Result<never> {
  if (r.ok) return r
  if (r.error.code === 'claim_inactive') return inactive()
  if (r.error.code === 'secret_detected' || r.error.code === 'secret_suspected')
    return refuse('secret_detected', '话里有密钥，没有收。请删掉再发')
  return fail(
    r.error.kind === 'retryable' ? 'retryable' : 'failure',
    r.error.kind === 'retryable' ? r.error.code : 'internal_error',
    '没有记下来，什么都没变，请再试一次',
  )
}

/**
 * bot 的请求写进账本用的两个时刻（D2、D14）：`arrived_at` 是到达的，判到没到期；`at` 是写下的，事件的时间用它。
 * 系统的钟往回调过时，写下的不早于到达的。
 */
export const stamps = (d: Pick<ChatServiceDeps, 'now'>, arrived: number) => ({
  arrived_at: new Date(arrived).toISOString(),
  at: Math.max(d.now(), arrived),
})

export const hasSecret = (d: Pick<ChatServiceDeps, 'registeredSecrets'>, text: string) =>
  containsSpecSecret(text, d.registeredSecrets)

/** 它登记了通知，才带叫醒计划。 */
export const wakePlanFor = (to: Principal | null) =>
  to?.wake === undefined
    ? {}
    : { wake_plan: { role: to.id, pickup_minutes: to.wake.pickup_minutes } }

/** 总入口的设置正在保存，牵涉这个角色：先不当它是、也不当它不是。 */
export const savingNow = (d: ChatServiceDeps, t: { workspace: string; role: string }): boolean =>
  d.entry?.saving(t.workspace, t.role) === true
export const isEntryNow = (d: ChatServiceDeps, workspace: string, role: string): boolean =>
  d.entry?.usable(workspace)?.role === role
