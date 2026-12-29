import {
  type AwaitPickup,
  CLAIM_MINUTES_DEFAULT,
  PICKUP_MINUTES_MAX,
  type Principal,
} from '@raindown/core'

/** 只看任务的来源。 */
type Awaited = { readonly basis?: { readonly kind: string } | undefined }
/** 工作流的任务（add-flows D3）和规范复核最多等一天；别的照原来的时长。 */
const within = (task: Awaited, minutes: number): number =>
  task.basis?.kind === 'flow' || task.basis?.kind === 'norm_review'
    ? Math.min(minutes, PICKUP_MINUTES_MAX)
    : minutes

/**
 * 等这个角色来领、来取多久（add-bot-connect D12）：收通知的取 `pickup_minutes`，自己来的取领取时长。
 * 回答、退回、转给角色，和工作流的建单、重新排队、换人、规范复核的建单都只在这里算；试单和平台上的答复不带。
 */
export const awaitPickupOf = (role: Principal, task: Awaited): AwaitPickup => ({
  role: role.id,
  minutes: within(task, role.wake?.pickup_minutes ?? role.claim_minutes),
})

/** 读不出角色文件、又必须写下"等它来取"时：时长用角色文件的缺省值。 */
export const awaitPickupFallback = (roleId: string, task: Awaited): AwaitPickup => ({
  role: roleId,
  minutes: within(task, CLAIM_MINUTES_DEFAULT),
})
