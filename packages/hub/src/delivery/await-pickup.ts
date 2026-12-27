import { type AwaitPickup, CLAIM_MINUTES_DEFAULT, type Principal } from '@raindown/core'

/**
 * 本人做完了、等这个角色来取（add-bot-connect D12）：收通知的取 `pickup_minutes`，自己来的取领取时长。
 * 回答、退回、转给角色三处都用它；试单和平台上的答复不带。
 */
export const awaitPickupOf = (role: Principal): AwaitPickup => ({
  role: role.id,
  minutes: role.wake?.pickup_minutes ?? role.claim_minutes,
})

/** 读不出角色文件、又必须写下"等它来取"时：时长用角色文件的缺省值。 */
export const awaitPickupFallback = (roleId: string): AwaitPickup => ({
  role: roleId,
  minutes: CLAIM_MINUTES_DEFAULT,
})
