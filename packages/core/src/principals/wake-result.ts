import { z } from 'zod'

/**
 * 叫醒结果码与方式（add-bot-access D17）。单独成文件、只依赖 zod：账本协议（试单结果的叫醒情况）
 * 要用它们，而 `wake.ts` 依赖的可见范围模块又引用协议，放在一起会形成循环引用。`wake.ts` 原样转出。
 */

/** 固定写法的叫醒结果码；另有 `http_<码>`、`exit_<码>`、`signal_<名>` 三种带值的写法。 */
export const WAKE_RESULT_CODES = [
  'ok',
  'redirect_refused',
  'timeout',
  'unreachable',
  'secret_missing',
  'spawn_failed',
  'skipped',
] as const

/** 叫醒结果码（不是接口错误码）。`skipped`：补发前核对已无需通知。 */
export const wakeResultCode = z
  .union([
    z.enum(WAKE_RESULT_CODES),
    z.string().regex(/^http_\d{3}$/),
    z.string().regex(/^exit_[1-9]\d{0,2}$/),
    z.string().regex(/^signal_SIG[A-Z0-9]+$/),
  ])
  .meta({
    description:
      'ok 成功；http_<码> 地址回了非 2xx；redirect_refused 地址要求跳转（不跟随）；timeout 超时；unreachable 连不上；secret_missing 鉴权密钥取不到；exit_<码> 命令非零退出；signal_<名> 命令被信号结束；spawn_failed 命令起不来；skipped 已无需通知',
  })
export type WakeResultCode = z.infer<typeof wakeResultCode>

export const WAKE_METHODS = ['url', 'command'] as const
export type WakeMethod = (typeof WAKE_METHODS)[number]
