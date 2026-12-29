import { type ClaimView, loadPrincipalSync, ok, type Result, type TaskView } from '@raindown/core'
import { expireTurns, remindUnclaimed } from '../chat/expiry.ts'
import type { LedgerStore } from '../ledger/store.ts'
import { createEvery } from '../scheduling/every.ts'
import type { HubClock } from '../server/clock.ts'
import { lapseReview, NO_ROLE_FILES, type ReviewLedger, type RoleNow } from './norm-review.ts'
import { sweepAwaitPickup, sweepPickupOverdue, type WaitedMs } from './pickup-overdue.ts'

/**
 * 角色领取的截止时间与到期（add-role-claims D10）。
 *
 * 两处判定，结果一样：① 中枢每 30 秒扫一次（启动完成后立即先扫一次，补上停机期间到期的）；
 * ② 领取人带着领取来交结果、提问、报卡住、报失败、重复领取时，交付服务当场判定。
 * 一次裁决只取一次时钟，事件时间戳都用它；① 也按它判，② 按请求到达的时刻判（add-conversation D2）。
 * `>= due_at` 算到期（相等也算）。
 * 读、判、写之间不 `await`：写过一条之后这条领取已经结束，不会再写第二条。
 * 这里只写事件，不碰收件箱（到期提醒由收件箱按事件开）。
 */

export const CLAIM_EXPIRY_SWEEP_MS = 30_000

/** 有效领取在 `nowMs` 是否已到期：有截止时间、没在暂停（等人期间不计时）、`now >= due_at`，按时间点比较。 */
export const isClaimDue = (claim: ClaimView, nowMs: number): boolean =>
  claim.state === 'active' &&
  claim.due_at !== null &&
  claim.paused_at === null &&
  Date.parse(claim.due_at) <= nowMs

/**
 * 写一条 `task.claim_expired`：写入者 `hub`，事件时间就是这次裁决的 `at`；是规范复核的，同批取消它。
 * 调用方已在同一次同步裁决里判定这条有效领取到期。
 */
export function writeClaimExpiry(
  ledger: Pick<LedgerStore, 'appendMany'> & ReviewLedger,
  roleNow: RoleNow,
  task: Pick<TaskView, 'id' | 'workspace'>,
  claim: ClaimView,
  at: number,
): Result<null> {
  const written = ledger.appendMany(
    [
      {
        type: 'task.claim_expired',
        task_id: task.id,
        workspace: task.workspace,
        payload: { claim_id: claim.claim_id, due_at: claim.due_at as string },
      },
      ...lapseReview(ledger, roleNow, task, 'expired'),
    ],
    { actor: 'hub', at },
  )
  return written.ok ? ok(null) : written
}

/**
 * 扫一次：取一次时钟，`running` 的交付任务里有效领取已到期的各写一条到期事件。返回写了几条。
 * 某一张写失败时记下任务编号与错误码，继续下一张；它仍是有效领取，下一轮照常重试。
 */
export function sweepExpiredClaims(
  ledger: Pick<LedgerStore, 'appendMany' | 'listTasks'> & ReviewLedger,
  now: () => number,
  logger?: { warn(message: string, detail?: unknown): void },
  roleNow: RoleNow = NO_ROLE_FILES,
): number {
  const at = now()
  let written = 0
  for (const task of ledger.listTasks({ status: 'running', limit: -1 })) {
    const claim = task.claim
    if (!claim || !isClaimDue(claim, at)) continue
    const r = writeClaimExpiry(ledger, roleNow, task, claim, at)
    if (r.ok) written++
    else logger?.warn('领取到期写入失败', { task_id: task.id, code: r.error.code })
  }
  return written
}

/** 清扫里归对话的三步，每步各自独立。 */
function chatSteps(
  {
    ledger,
    nameOf,
  }: {
    ledger: Pick<LedgerStore, 'append' | 'chats' | 'getInboxItem'>
    nameOf(role: string): string
  },
  now: () => number,
  logger?: { warn(message: string, detail?: unknown): void },
): [string, () => unknown][] {
  const noted = (what: string, r: Result<unknown>) => {
    if (!r.ok) logger?.warn(`${what}写入失败`, { code: r.error.code })
  }
  return [
    ['对话到期检查', () => noted('对话到期', expireTurns(ledger, now()))],
    [
      '对话没人来取的检查',
      () => noted('对话没人来取的提醒', remindUnclaimed(ledger, now(), nameOf)),
    ],
    ['删掉的对话接着清', () => ledger.chats.retryCleanup()],
  ]
}

/**
 * 启动到期清扫：立即扫一次，之后每 30 秒一次。返回停止函数：不再开新的一轮，等在途的做完才算停好，之后才能关账本。
 * 工作流的推进要等（现取规范），别的几项都是同步的；启动那次和之后每次共用一份，上一轮没做完就跳过这一轮。
 * 先看名额有没有空出；同一次清扫里接着检查没人来领（add-bot-access D13）、没来取（add-bot-connect D16），再做配置核对（add-observations-and-triage D8）。各项各自独立：一项抛出的非业务异常照常报告，
 * 不挡另一项，之后的清扫照常调度。
 */
export function startClaimExpiry(o: {
  ledger: Pick<
    LedgerStore,
    | 'appendMany'
    | 'listTasks'
    | 'pickupOverdueCandidates'
    | 'awaitPickupCandidates'
    | 'taskRound'
    | 'withTaskSnapshot'
  > &
    ReviewLedger
  /** 数据目录：规范复核到时间了要退回原任务的，等它来取多久看角色文件。 */
  home: string
  clock: Pick<HubClock, 'now' | 'setTimeout'>
  logger?: { warn(message: string, detail?: unknown): void }
  /** 没人来领的检查；缺省为 `sweepPickupOverdue`（测试注入以计数或制造异常）。 */
  pickupOverdue?: typeof sweepPickupOverdue
  /** 名额（add-bot-connect D16）：清扫前重看一遍；时限只算有空的时间。不给就从"有活了"一直算。 */
  slots?: { refreshSlots(): void; waited: WaitedMs } | undefined
  /**
   * 配置核对（add-observations-and-triage D8）：同步读数据源与角色文件，定时设置变了才重新登记内部规则。
   * 调度器在清扫启动之后才建好，所以传函数，调用时再取。
   */
  configSync?: () => unknown
  /** 工作流补一次推进（add-flows 4.7）：到了时限的、角色改过之后能接着走的；排在到期之后。必须写明：null 是没有工作流。 */
  flows: (() => Promise<void>) | null
  /** 断开时没能关掉的点头在这里补关（add-conversation D11）。 */
  approvals?: { sweep(): void }
  /**
   * 对话（add-conversation D2、D14）：取走没回的作废、没人来取的提醒、删掉的接着清。`nameOf` 是角色的显示名。
   * 必须写明：null 是没有对话。
   */
  chat: {
    ledger: Pick<LedgerStore, 'append' | 'chats' | 'getInboxItem'>
    nameOf(role: string): string
  } | null
}): () => Promise<void> {
  const pickup = o.pickupOverdue ?? sweepPickupOverdue
  const roleNow: RoleNow = (id) => loadPrincipalSync(o.home, id)
  const { flows } = o
  let advancing: Promise<void> | null = null
  const advance = (run: () => Promise<void>) => {
    advancing ??= run()
      .catch((err: unknown) => o.logger?.warn('工作流的推进失败', String(err)))
      .finally(() => {
        advancing = null
      })
  }
  const steps: [string, () => unknown][] = [
    ...(o.approvals ? [['补关点头', () => o.approvals?.sweep()] as [string, () => unknown]] : []),
    ['领取到期检查', () => sweepExpiredClaims(o.ledger, () => o.clock.now(), o.logger, roleNow)],
    ...(flows ? [['工作流的推进', () => advance(flows)] as [string, () => unknown]] : []),
    ...(o.slots ? [['名额核对', o.slots.refreshSlots] as [string, () => unknown]] : []),
    ['没人来领的检查', () => pickup(o.ledger, o.logger, o.slots?.waited, roleNow)],
    ['没来取的检查', () => sweepAwaitPickup(o.ledger, o.logger, o.slots?.waited, roleNow)],
    ...(o.chat ? chatSteps(o.chat, () => o.clock.now(), o.logger) : []),
    ...(o.configSync ? [['配置核对', o.configSync] as [string, () => unknown]] : []),
  ]
  const sweep = () => {
    for (const [what, run] of steps) {
      try {
        run()
      } catch (err) {
        o.logger?.warn(`${what}失败`, String(err))
      }
    }
  }
  sweep()
  const timers = createEvery(o.clock, o.logger)
  timers.every(CLAIM_EXPIRY_SWEEP_MS, '到期清扫', sweep)
  return async () => {
    timers.stop()
    await advancing
  }
}
