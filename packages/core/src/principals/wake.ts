import { z } from 'zod'
import { taskId, timestamp } from '../ledger/common.ts'
import { findHighConfidenceSecrets } from '../ledger/redact.ts'
import { fail, ok, type Result } from '../result.ts'
import {
  type Caller,
  PICKUP_MINUTES_DEFAULT,
  type Principal,
  parseRoleActor,
  principalId,
  type WakeConfig,
} from './types.ts'
import { canSeeTask, type VisibilityTask } from './visibility.ts'

/**
 * 叫醒（add-bot-access D7–D12）的数据与纯函数。文件格式与校验在 `types.ts` 的 `principalWake`；
 * 这里是编辑语义、写入时的密钥检查、通知格式与常量、结果码、最近记录，以及决定"写不写叫醒计划"
 * （`planWake`）与"叫醒谁"（`wakeTargets`）的两个纯函数。命令行、接口、网页、发送器、账本都只调用它们。
 *
 * 这里只用本文件自己定义的最小输入类型，不引用账本事件联合类型。
 */

// ---------- 编辑语义（D7） ----------

/** 命令行、接口、网页提交的叫醒选项（操作输入的字段名）。 */
export interface WakeEditInput {
  wake_url?: string | undefined
  wake_auth?: string | undefined
  wake_no_auth?: boolean | undefined
  wake_command?: string | undefined
  wake_arg?: readonly string[] | undefined
  wake_self?: boolean | undefined
  pickup_minutes?: number | undefined
}

/** 使用者本人在账本里的身份。 */
const USER_ACTOR = 'user'

const usage = (message: string): Result<never> => fail('usage', 'invalid_arguments', message)

/**
 * 按 D7 的编辑语义算出新的叫醒方式。返回值：`undefined` 保持原值（不改文件里的 `wake`）；
 * `null` 清除（自己来）；否则是要写进文件的新值。格式本身（地址、引用、命令各项）由写入时的文件校验负责。
 *
 * - 没提供任何叫醒项：保持；
 * - `wake_self`：清除；
 * - 只给 `pickup_minutes`：保留原目标只改时长，原来是自己来则 `wake_not_configured`；
 * - 给了地址或命令：整体替换目标，没给时长时沿用原时长（原来没有则 15）；
 * - 给地址时 `wake_auth` 与 `wake_no_auth` 恰好一个，地址变了也绝不沿用旧的 `authorization`；
 * - 孤立或混用的选项一律用法错误。
 */
export function applyWakeEdit(
  old: WakeConfig | undefined,
  input: WakeEditInput,
): Result<WakeConfig | null | undefined> {
  const url = input.wake_url !== undefined
  const auth = input.wake_auth !== undefined
  const noAuth = input.wake_no_auth === true
  const command = input.wake_command !== undefined
  const args = (input.wake_arg ?? []).length > 0
  const self = input.wake_self === true
  const minutes = input.pickup_minutes !== undefined

  if (self && (url || auth || noAuth || command || args || minutes)) {
    return usage('--wake-self（自己来）不能和其他叫醒选项一起用')
  }
  if (url && command) return usage('--wake-url 和 --wake-command 只能选一个')
  if (args && !command) return usage('--wake-arg 要和 --wake-command 一起用')
  if ((auth || noAuth) && !url) return usage('--wake-auth 和 --wake-no-auth 要和 --wake-url 一起用')
  if (url && auth === noAuth) {
    return usage(
      '给了 --wake-url 时要明确鉴权：写 --wake-auth=secret://<路径> 或 --wake-no-auth，二者选一个',
    )
  }

  if (self) return ok(null)
  const pickup = input.pickup_minutes ?? old?.pickup_minutes ?? PICKUP_MINUTES_DEFAULT
  if (url) {
    return ok({
      url: input.wake_url as string,
      ...(auth ? { authorization: input.wake_auth as string } : {}),
      pickup_minutes: pickup,
    })
  }
  if (command) {
    return ok({
      command: [input.wake_command as string, ...(input.wake_arg ?? [])],
      pickup_minutes: pickup,
    })
  }
  if (minutes) {
    if (!old) {
      return fail(
        'failure',
        'wake_not_configured',
        '这个角色是自己来的，没有叫醒方式，不能只改等待时长；请先登记地址或命令',
      )
    }
    return ok({ ...structuredClone(old), pickup_minutes: input.pickup_minutes as number })
  }
  return ok(undefined)
}

// ---------- 写入时查密钥（D7） ----------

/**
 * 地址与命令每一项里命中的高置信密钥规则（与建任务拒绝疑似密钥同一套），去重；不返回命中的值。
 * 写入时命中就拒绝，`raindown doctor` 用它查手改的文件。
 */
export function wakeSecretRules(wake: WakeConfig): string[] {
  const texts = 'url' in wake ? [wake.url] : wake.command
  return [...new Set(texts.flatMap((t) => findHighConfidenceSecrets(t)))]
}

/** 命中疑似密钥时的说明（不含命中的值）。 */
export const wakeSecretMessage = (rules: readonly string[]) =>
  `地址或命令里像是有密钥（${rules.join('、')}）。请改用 authorization 引用，或让你信任的脚本从安全的位置读取密钥`

// ---------- 通知格式与常量（D9–D12） ----------

export const WAKE_NOTIFICATION_TYPE = 'raindown.wake'
export const WAKE_NOTIFICATION_VERSION = 1

/** 地址方式的请求体：只有"有活"和角色标识（D9）。 */
export const wakeNotification = z
  .strictObject({
    type: z.literal(WAKE_NOTIFICATION_TYPE),
    version: z.literal(WAKE_NOTIFICATION_VERSION),
    role: principalId,
  })
  .meta({ title: '叫醒通知', description: '地址方式收到的请求体：只有"有活"和角色标识' })
export type WakeNotification = z.infer<typeof wakeNotification>

/** 请求体的字节：恰好是 `{"type":"raindown.wake","version":1,"role":"<标识>"}`。 */
export const wakeNotificationBody = (role: string): string =>
  JSON.stringify({ type: WAKE_NOTIFICATION_TYPE, version: WAKE_NOTIFICATION_VERSION, role })

/** 地址方式：连接加等响应头的总超时（D10）。 */
export const WAKE_HTTP_TIMEOUT_MS = 10_000
/** 命令方式：多久没结束就对整组 SIGTERM（D11）。 */
export const WAKE_COMMAND_TIMEOUT_MS = 30_000
/** 命令方式：SIGTERM 之后多久整组 SIGKILL；中枢停止时回收在途命令也用它（D11）。 */
export const WAKE_COMMAND_KILL_GRACE_MS = 2_000
/** 命令行请求"试一次叫醒"的超时（D12）。 */
export const WAKE_TEST_CLI_TIMEOUT_MS = 45_000
/** 每个角色在内存里保留的最近记录条数（D12）。 */
export const WAKE_RECENT_MAX = 20
/** 一条最近记录里列出的触发个数，超出只记数量（D12）。 */
export const WAKE_RECENT_TRIGGERS_MAX = 10

/** 地址方式由应用设置的请求头（小写）：只有这三个，`authorization` 只在登记了引用时出现（D9）。 */
export const WAKE_APP_HEADERS = ['content-type', 'user-agent', 'authorization'] as const

/**
 * 运行时自动加的传输头（小写）允许名单（D9）：收到的请求里除了 `WAKE_APP_HEADERS`，其余请求头都只能在这里。
 */
export const WAKE_TRANSPORT_HEADERS = [
  'host',
  'content-length',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'accept',
  'accept-encoding',
] as const

/** 命令方式只传这些环境变量（中枢环境里有就照抄，D11）。 */
export const WAKE_COMMAND_ENV = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'TMPDIR',
] as const

// ---------- 结果码与最近记录（D10–D12、D17） ----------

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

/** 能触发叫醒的事件类型（D8 的表）。 */
export const WAKE_TRIGGER_EVENTS = [
  'task.created',
  'task.requeued',
  'task.handed_off',
  'task.unblocked',
  'task.returned',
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
    trigger: z.enum(['auto', 'test']).meta({ description: 'auto 有活时自动发，test 试一次叫醒' }),
    triggers: z
      .array(z.strictObject({ event: z.enum(WAKE_TRIGGER_EVENTS), task_id: taskId }))
      .max(WAKE_RECENT_TRIGGERS_MAX)
      .meta({ description: `触发它的事件类型与任务编号，最多 ${WAKE_RECENT_TRIGGERS_MAX} 个` }),
    more_triggers: z
      .number()
      .int()
      .min(0)
      .meta({ description: `超出 ${WAKE_RECENT_TRIGGERS_MAX} 个的触发数量` }),
  })
  .meta({ title: '最近的叫醒记录' })
export type WakeRecentRecord = z.infer<typeof wakeRecentRecord>

// ---------- 叫醒计划与叫醒谁（D8） ----------

/** 入队事件上的叫醒计划：叫醒谁、等多久。中枢计算，调用方不能提供。 */
export interface WakePlan {
  role: string
  pickup_minutes: number
}

/** 调用方类别，取自 `callerFrom` 的结果：本人、角色或其他。 */
export type WakeCallerKind = Caller['kind']

/** 计算叫醒计划与叫醒对象时用到的角色字段：此刻合法的角色文件。 */
export type WakeRole = Pick<Principal, 'id' | 'workspaces' | 'wake'>

/** 入队草稿的最小形态：事件类型，`task.handed_off` 另看载荷里的 `mode`。 */
export interface WakeQueueDraft {
  type: string
  payload?: unknown
}

/**
 * 入队时的任务事实：种类、合同指派（放回时是原合同指派）与试单部位。新建任务时取自要写入的合同。
 */
export interface WakeQueueTask {
  kind: string
  assignee: string | null
  trial_part: string | null
}

const handoffMode = z.object({ mode: z.string() })

/** 这条草稿是不是进入待领的事件：交付任务新建、重试、放回待领（`release`）。 */
function isQueueDraft(draft: WakeQueueDraft): boolean {
  if (draft.type === 'task.created' || draft.type === 'task.requeued') return true
  if (draft.type !== 'task.handed_off') return false
  const mode = handoffMode.safeParse(draft.payload)
  return mode.success && mode.data.mode === 'release'
}

/**
 * 这条入队事件要不要带叫醒计划（D8）：同时满足才写——① 任务有指派；② 该角色此刻文件合法且登记了 `wake`
 * （`role` 为此刻读到的合法角色文件，读不到或不合法传 null）；③ 调用方经 `callerFrom` 判定是本人；
 * ④ 不是试单的对照任务。只算交付任务。`pickup_minutes` 取此刻文件里的值。
 */
export function planWake(
  draft: WakeQueueDraft,
  caller: WakeCallerKind,
  task: WakeQueueTask,
  role: WakeRole | null,
): WakePlan | null {
  if (!isQueueDraft(draft)) return null
  if (task.kind !== 'delivery' || task.assignee === null) return null
  if (caller !== 'user') return null
  if (task.trial_part === 'decoy') return null
  if (role === null || role.id !== task.assignee || role.wake === undefined) return null
  return { role: role.id, pickup_minutes: role.wake.pickup_minutes }
}

/** 已提交事件的最小形态。 */
export interface WakeEvent {
  seq: number
  type: string
  actor: string
  task_id?: string | undefined
  payload: unknown
}

/** 事件提交之后的任务：可见性判定字段与当前的有效领取。 */
export interface WakeTask {
  task: VisibilityTask
  claim: { claim_id: string; claimant: string } | null
}

/**
 * 一个触发：入队触发按入队事件序号核对，持有触发按领取编号核对（D12 的补发前重核）。
 */
export type WakeTrigger =
  | {
      kind: 'queued'
      event: 'task.created' | 'task.requeued' | 'task.handed_off'
      seq: number
      task_id: string
    }
  | {
      kind: 'held'
      event: 'task.handed_off' | 'task.unblocked' | 'task.returned'
      seq: number
      task_id: string
      claim_id: string
    }

export interface WakeTarget {
  role: string
  trigger: WakeTrigger
}

const planCarrier = z.object({
  wake_plan: z.object({ role: z.string(), pickup_minutes: z.number() }).optional(),
})
const reassignPayload = z.object({
  mode: z.literal('reassign'),
  to_claim: z.object({ claim_id: z.string(), claimant: z.string() }),
})
const replyPayload = z.object({ reply_id: z.string() })

/**
 * 叫醒谁（D8 的表）。`principals` 按标识返回此刻合法的角色文件（读不到或不合法为 null）。
 *
 * | 事件 | 叫醒谁 |
 * |---|---|
 * | 带 `wake_plan` 的入队事件 | `wake_plan.role` |
 * | `task.handed_off` 的 `reassign` | 新领取的角色，若它此刻登记了 `wake` 且看得见任务 |
 * | `task.unblocked`，回答来自本人 | 有效领取的持有角色，若它此刻登记了 `wake` 且看得见任务 |
 * | `task.returned`（本人退回） | 同上 |
 * | 其他 | 无 |
 *
 * 持有角色按有效领取人算，不按原合同指派。
 */
export function wakeTargets(
  event: WakeEvent,
  task: WakeTask,
  principals: (id: string) => WakeRole | null,
): WakeTarget[] {
  if (event.task_id === undefined || event.task_id !== task.task.id) return []
  const task_id = event.task_id
  const seq = event.seq

  if (
    event.type === 'task.created' ||
    event.type === 'task.requeued' ||
    event.type === 'task.handed_off'
  ) {
    const plan = planCarrier.safeParse(event.payload)
    if (plan.success && plan.data.wake_plan && isQueueDraft(event)) {
      return [
        {
          role: plan.data.wake_plan.role,
          trigger: { kind: 'queued', event: event.type, seq, task_id },
        },
      ]
    }
  }

  const registered = (actor: string): WakeRole | null => {
    const id = parseRoleActor(actor)
    const role = id === null ? null : principals(id)
    return role && role.id === id && role.wake !== undefined ? role : null
  }

  if (event.type === 'task.handed_off') {
    const moved = reassignPayload.safeParse(event.payload)
    if (!moved.success) return []
    const role = registered(moved.data.to_claim.claimant)
    if (!role || !canSeeTask(role, task.task)) return []
    const claim_id = moved.data.to_claim.claim_id
    return [{ role: role.id, trigger: { kind: 'held', event: event.type, seq, task_id, claim_id } }]
  }

  const answered =
    event.type === 'task.unblocked' &&
    event.actor === USER_ACTOR &&
    replyPayload.safeParse(event.payload).success
  const returned = event.type === 'task.returned' && event.actor === USER_ACTOR
  if ((answered || returned) && task.claim) {
    const role = registered(task.claim.claimant)
    if (!role || !canSeeTask(role, task.task)) return []
    const claim_id = task.claim.claim_id
    return [
      {
        role: role.id,
        trigger: {
          kind: 'held',
          event: event.type as 'task.unblocked' | 'task.returned',
          seq,
          task_id,
          claim_id,
        },
      },
    ]
  }
  return []
}
