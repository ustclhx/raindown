import { z } from 'zod'
import { taskId, timestamp } from '../ledger/common.ts'

/**
 * 叫醒结果码、方式与最近记录（add-bot-access D12、D17）。单独成文件、只依赖 zod：账本协议（试单结果的叫醒情况）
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
      'ok 成功；http_<码> 地址回了非 2xx；redirect_refused 地址要求跳转（不跟随）；timeout 超时；unreachable 连不上；secret_missing 登记的网址或鉴权密钥取不到或不能用；exit_<码> 命令非零退出；signal_<名> 命令被信号结束；spawn_failed 命令起不来；skipped 已无需通知',
  })
export type WakeResultCode = z.infer<typeof wakeResultCode>

export const WAKE_METHODS = ['url', 'command'] as const
export type WakeMethod = (typeof WAKE_METHODS)[number]

/** 一条最近记录里列出的触发个数，超出只记数量（D12）。 */
export const WAKE_RECENT_TRIGGERS_MAX = 10

/** 能触发叫醒的事件类型（D8 的表）。 */
export const WAKE_TRIGGER_EVENTS = [
  'task.created',
  'task.requeued',
  'task.handed_off',
  'task.unblocked',
  'task.returned',
  // 对话（add-conversation D14）：说了一句，或回完一轮还有在等的。
  'chat.sent',
  'chat.ended',
  // 运行的事告诉总入口（add-playbook-flows F7）：停下来等本人、结束、没开成。
  'flow.paused',
  'flow.ended',
  'flow.missed',
] as const
export type WakeTriggerEvent = (typeof WAKE_TRIGGER_EVENTS)[number]

/**
 * 一条最近的叫醒记录（只给本人看，只在内存里，D12）。设置指纹不在这里：它只放在发送器内部的记录上，
 * 不进任何响应。
 */
export const wakeRecentRecord = z
  .strictObject({
    started_at: timestamp,
    duration_ms: z
      .number()
      .int()
      .min(0)
      .nullable()
      .meta({ description: '用时（毫秒）；还在进行时为空' }),
    method: z.enum(WAKE_METHODS).meta({ description: 'url 调用地址，command 执行命令' }),
    result: wakeResultCode.nullable().meta({ description: '结果码；还在进行时为空' }),
    trigger: z.enum(['auto', 'test']).meta({ description: 'auto 有活时自动发，test 试一次通知' }),
    triggers: z
      .array(z.strictObject({ event: z.enum(WAKE_TRIGGER_EVENTS), task_id: taskId }))
      .max(WAKE_RECENT_TRIGGERS_MAX)
      .meta({
        description: `触发它的事件类型与任务编号（对话是那一轮的，运行是那一次的），最多 ${WAKE_RECENT_TRIGGERS_MAX} 个`,
      }),
    more_triggers: z
      .number()
      .int()
      .min(0)
      .meta({ description: `超出 ${WAKE_RECENT_TRIGGERS_MAX} 个的触发数量` }),
  })
  .meta({ title: '最近的通知记录' })
/** 触发它的是一轮对话，不是任务。 */
export const isChatTrigger = (t: { event: WakeTriggerEvent }): boolean =>
  t.event === 'chat.sent' || t.event === 'chat.ended'
/** 触发它的是一次运行，或者一次没开成的。 */
export const isRunTrigger = (t: { event: WakeTriggerEvent }): boolean => t.event.startsWith('flow.')
export type WakeRecentRecord = z.infer<typeof wakeRecentRecord>

/** 试一次叫醒里 `secret_missing` 的原因（不含值）：取不到或为空、值不能用（不是合格网址或不能放进请求头）。 */
export type WakeTestSecretReason = 'missing' | 'invalid'

/** 写排查提示要知道的情况，都不含值与引用路径。 */
export interface WakeTestDetail {
  /** 只在 `secret_missing` 时有：为什么用不了。 */
  secret_reason?: WakeTestSecretReason
  /** 只在 `secret_missing` 时有：哪一个引用出了问题。 */
  secret_ref?: 'url' | 'authorization' | 'headers'
  /** 地址是从密钥库取的整条网址。 */
  url_stored?: boolean
}

/**
 * 试一次叫醒（D12）的一句本机排查提示：发生了什么、接下来怎么查。只按方式、结果码和不含值的原因写，
 * 不带地址、命令、鉴权引用、密钥值和对方的响应。命令行、接口与网页共用。
 */
export function wakeTestHint(
  method: (typeof WAKE_METHODS)[number],
  result: string,
  detail: WakeTestDetail = {},
): string {
  if (result === 'ok') {
    return method === 'url'
      ? '地址回了成功。之后有活时，中枢会按这个地址通知它'
      : '命令正常结束。之后有活时，中枢会运行这条命令通知它'
  }
  if (result === 'secret_missing' && detail.secret_ref === 'url') {
    return detail.secret_reason === 'invalid'
      ? '密钥库里存的不是能用的网址，这次没有发送：请到平台上复制整条网址（https:// 开头，不带用户名、密码和 #），用 raindown secrets set 重新存一次'
      : '密钥库里取不到这个角色的网址，这次没有发送：请用 raindown secrets set 把整条网址存到登记的位置，再用 raindown hub status 确认没有缺失'
  }
  if (result === 'secret_missing' && detail.secret_ref === 'headers') {
    return detail.secret_reason === 'invalid'
      ? '请求头引用的密钥值含换行、首尾空白，或者英文字母、数字、常见符号以外的字符（比如中文），不能放进请求头，这次没有发送：请用 raindown secrets set 重新存一个干净的值'
      : '有请求头引用的密钥取不到，这次没有发送：请用 raindown secrets set 存好这个位置的值，再用 raindown hub status 确认没有缺失'
  }
  if (result === 'secret_missing') {
    return detail.secret_reason === 'invalid'
      ? '鉴权引用的密钥值含换行、首尾空白，或者英文字母、数字、常见符号以外的字符（比如中文），不能放进请求头，这次没有发送：请用 raindown secrets set 重新存一个干净的值'
      : '鉴权引用的密钥取不到，这次没有发送：请用 raindown secrets set 存好这个路径的值，再用 raindown hub status 确认没有缺失'
  }
  if (result === 'redirect_refused') {
    return detail.url_stored
      ? '地址要求跳转，中枢不跟随跳转：请用 raindown secrets set 把跳转之后的最终网址重新存一次'
      : '地址要求跳转，中枢不跟随跳转：请把地址改成跳转之后的最终地址'
  }
  if (result === 'unreachable') {
    return detail.url_stored
      ? '连不上密钥库里存的网址：请确认接收的一方正在运行，存的网址完整、没有写错'
      : '连不上这个地址：请确认接收的一方正在运行，地址和端口写对了'
  }
  if (result === 'timeout') {
    return method === 'url'
      ? '地址 10 秒内没有回应：请确认接收的一方能很快回应（收到就回，再在后台干活）'
      : '命令 30 秒内没有结束，已被中枢结束：这条命令应当很快返回，请把耗时的工作放到后台'
  }
  if (result === 'spawn_failed') {
    return '命令起不来：请确认程序的路径存在、可以执行'
  }
  if (result === 'skipped') return '这次没有发送'
  const http = /^http_(\d{3})$/.exec(result)
  if (http && detail.url_stored && ['401', '403', '404', '410'].includes(http[1] ?? '')) {
    return `地址回了 ${http[1]}：存的网址可能已经失效，请到平台上复制现在的网址，用 raindown secrets set 重新存一次；另外带了密钥的，也请确认密钥是对方要的值`
  }
  if (http) {
    return http[1] === '401' || http[1] === '403'
      ? `地址回了 ${http[1]}，对方拒绝了这次请求：请确认鉴权引用的密钥是对方要的值`
      : `地址回了 ${http[1]}：请在接收的一方查看它为什么没有接受这次请求`
  }
  const exit = /^exit_(\d+)$/.exec(result)
  if (exit) {
    return `命令以退出码 ${exit[1]} 结束：请在本机终端直接运行这条命令查看输出`
  }
  const signal = /^signal_(\w+)$/.exec(result)
  if (signal) {
    return `命令被信号 ${signal[1]} 结束：请在本机终端直接运行这条命令，看它为什么被结束`
  }
  return '这次通知没有成功'
}

/**
 * 叫醒结果码的一句人话（网页上显示，结果码本身只放在属性里）。类型允许的每一种写法都有对应；
 * 认不出的写法原样返回。
 */
export function wakeResultPhrase(result: string): string {
  switch (result) {
    case 'ok':
      return '成功'
    case 'redirect_refused':
      return '对方要求跳转到别处，没有跟过去'
    case 'timeout':
      return '等回应超时'
    case 'unreachable':
      return '连不上这个地址'
    case 'secret_missing':
      return '存的网址或密钥用不了，没有发出'
    case 'spawn_failed':
      return '程序启动不了'
    case 'skipped':
      return '已无需通知，没有发出'
  }
  const http = /^http_(\d{3})$/.exec(result)
  if (http) {
    const code = http[1]
    if (code === '401' || code === '403') return `对方拒绝访问 ${code}`
    return code?.startsWith('5') ? `对方返回错误 ${code}` : `对方返回 ${code}`
  }
  const exit = /^exit_(\d+)$/.exec(result)
  if (exit) return `命令出错结束（退出码 ${exit[1]}）`
  if (/^signal_\w+$/.test(result)) return '命令被中止'
  return result
}

/**
 * 通知地址有没有问题（add-bot-connect D16）：看最近一次有结果的通知（跳过没发出的 `skipped`）。对方回了 4xx、
 * 要求跳转、或存的网址密钥用不了时，返回一句"通知地址有问题：…"；下一次成功后就没有了。429 会自动补发，不算。
 * 角色列表、角色页和命令行共用。
 */
export function wakeAddressProblem(records: readonly WakeRecentRecord[]): string | null {
  const last = records.findLast((r) => r.result !== null && r.result !== 'skipped')
  if (last === undefined || last.method !== 'url' || last.result === null) return null
  const http = /^http_(4\d\d)$/.exec(last.result)
  if (http && http[1] !== '429') return `通知地址有问题：对方回 ${http[1]}`
  if (last.result === 'redirect_refused' || last.result === 'secret_missing') {
    return `通知地址有问题：${wakeResultPhrase(last.result)}`
  }
  return null
}
