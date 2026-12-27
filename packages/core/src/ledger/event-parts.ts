import { z } from 'zod'
import { PICKUP_MINUTES_MAX, PICKUP_MINUTES_MIN, principalId } from '../principals/types.ts'
import type { WakePlan } from '../principals/wake.ts'

/** 几种事件共用的载荷。单独一个文件：`events.ts` 引用 `chat-events.ts`，两边都要用到它们。 */

export const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/, '应为 64 位小写十六进制 SHA-256')

/**
 * 入队事件上的叫醒计划（add-bot-access D8）：叫醒谁、等多久。由中枢在写入时按当时的角色文件计算，
 * 调用方不能提供（三个外部请求模式都不含它）。账本只核对可重放的历史事实，见 store 的校验。
 */
export const wakePlanSchema = z
  .strictObject({
    role: principalId.meta({ description: '叫醒的角色：合同指派（放回待领时是原合同指派）' }),
    pickup_minutes: z
      .number()
      .int()
      .min(PICKUP_MINUTES_MIN)
      .max(PICKUP_MINUTES_MAX)
      .meta({ description: `通知后多久没来领就转给使用者（分钟），取入队时角色文件里的值` }),
  })
  .meta({
    title: 'Wake plan',
    description: '中枢在入队时计算的叫醒计划；调用方不能提供，旧事件没有这个字段',
  }) satisfies z.ZodType<WakePlan>

/** 重发号只存摘要：`k:` 加 64 位十六进制。里面放不进原文，删掉正文以后也不会留在事件里。 */
export const keyDigest = z.string().regex(/^k:[0-9a-f]{64}$/, '重发号应为 k: 加 64 位小写十六进制')

/**
 * 提问、报卡住、报失败时的重发号（add-bot-connect D14）。`key` 与结果单的提交键同一种写法，只存摘要；
 * `digest` 是这次内容（含状态）的摘要。只给使用者本人读，`toEventOut` 会去掉。
 */
export const reportKeySchema = z
  .strictObject({
    key: keyDigest.meta({ description: '重发号的摘要：k: 加 sha256(idempotency_key)' }),
    digest: sha256Hex.meta({ description: '这次上报内容的 SHA-256，含状态' }),
  })
  .meta({ description: '这次上报带的重发号；没带时没有这个字段' })
export type ReportKey = z.infer<typeof reportKeySchema>
