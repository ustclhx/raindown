/**
 * 叫醒发送器（add-bot-access D9–D12）：每个角色一个同步占位，在途期间来的触发合并成随后一轮，
 * 每轮先现读设置（唯一的等待），再同步逐个重核、立即发出；最近记录与设置指纹只在内存里。
 *
 * 这里只是可直接调用的模块：订阅账本、接试发接口由 `wake/service.ts` 与 `server/run.ts` 负责。
 * 触发用 `core/src/principals/wake.ts` 的 `WakeTrigger`（入队触发带入队事件序号，持有触发带领取编号）；
 * 重核函数、读角色文件、取密钥值都由调用方注入。
 *
 * 不重试、不退避、不限速、不设排队上限（D10、D21）。
 */
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import {
  isNumericLoopbackHost,
  LOCAL_COMMAND_KILL_GRACE_MS,
  type LocalCommandRequest,
  type LocalCommandRun,
  parseWakeUrl,
  runLocalCommand,
  VERSION,
  WAKE_COMMAND_TIMEOUT_MS,
  WAKE_HTTP_TIMEOUT_MS,
  WAKE_RECENT_MAX,
  WAKE_RECENT_TRIGGERS_MAX,
  type WakeConfig,
  type WakeMethod,
  type WakeRecentRecord,
  type WakeResultCode,
  type WakeTrigger,
  wakeNotificationBody,
  wakeSecretPath,
} from '@raindown/core'
import {
  isSendableSecret,
  postWake,
  type WakeHttpRequest,
  type WakeHttpResult,
  wakeHttpHeaders,
} from './http.ts'

/** 实际发出去的两种方式；只有测试替换它来得到受控的完成信号。 */
export interface WakeTransport {
  url(req: WakeHttpRequest): Promise<WakeHttpResult>
  command(req: LocalCommandRequest): LocalCommandRun
}

export const defaultWakeTransport: WakeTransport = { url: postWake, command: runLocalCommand }

export interface WakeSenderOptions {
  /** 发送时现读角色文件：此刻合法且登记了 `wake` 时返回它，否则（自己来、已删除、不合法）返回 null。 */
  readWake(role: string): Promise<WakeConfig | null>
  /**
   * 补发前重核一个触发（D12）：入队触发按入队事件序号核对任务仍待领、最近一次入队仍是它；
   * 持有触发按领取编号核对领取仍有效、持有人仍是该角色。两种都核对角色此刻看得见任务。
   * 必须同步：每轮在 `readWake` 之后同步核完整批、同步发出，核完到发出之间不再等待。
   * 可见性用的角色文件就是这一轮 `readWake` 刚读的那份（同一角色的各轮严格串行）。
   */
  recheck(role: string, trigger: WakeTrigger): boolean
  /** 从密钥服务内存里取 `url` 或 `authorization` 引用的值（路径不带 `secret://`）；取不到返回 null 或 undefined。 */
  secret(path: string): string | null | undefined
  /** 命令的工作目录：使用者主目录。默认 `os.homedir()`。 */
  home?: string
  /** 中枢环境，命令方式只从中取白名单变量。默认 `process.env`。 */
  env?: Readonly<Record<string, string | undefined>>
  /** 毫秒时钟，用于开始时间与用时。默认 `Date.now`。 */
  now?: () => number
  httpTimeoutMs?: number
  commandTimeoutMs?: number
  killGraceMs?: number
  transport?: WakeTransport
}

/**
 * `secret_missing` 的原因（不含值）：`missing` 取不到或为空，`invalid` 值不能用（网址不合格，或鉴权值里有
 * 不能放进请求头的字符）。对外共用 `secret_missing`；原因与出问题的引用（`secret_ref`）只在试一次叫醒的返回里
 * 带上，供排查提示分开写。最近记录里没有它们。
 */
export type WakeSecretReason = 'missing' | 'invalid'
type WakeSecretField = 'url' | 'authorization'

/** 试一次叫醒的结果（D12）：只有方式、结果码与用时，不含命令输出或对方的响应。 */
export type WakeTestOutcome =
  | {
      status: 'done'
      method: WakeMethod
      result: WakeResultCode
      duration_ms: number
      /** 只在结果为 `secret_missing` 时出现。 */
      secret_reason?: WakeSecretReason
      /** 同上：出问题的是哪一个引用。 */
      secret_ref?: WakeSecretField
      /** 这次的地址是从密钥库取的整条网址。 */
      url_stored?: true
    }
  | { status: 'busy' }
  | { status: 'not_configured' }
  | { status: 'stopped' }

export interface WakeSender {
  /** 放入一个触发（同步，不等待发送）。没有在途时立即占位、取走整个待发集合开始一轮。 */
  enqueue(role: string, trigger: WakeTrigger): void
  /**
   * 试一次叫醒：与自动发送共用占位；有在途时 `busy`，没登记 `wake` 时 `not_configured`；
   * 开始前已停止、或在途时被中枢停止取消时 `stopped`（拿不到对方的结果）。
   */
  test(role: string): Promise<WakeTestOutcome>
  /** 这个角色最近的记录（按时间先后，最多 20 条）。不含设置指纹。 */
  recent(role: string): WakeRecentRecord[]
  /** 最近记录里按 `current` 这份设置发出的那些（只比较指纹是否相等）。不含设置指纹。 */
  recentWithSettings(role: string, current: WakeConfig): WakeRecentRecord[]
  /**
   * 此刻占着位的角色（有在途发送或待发）。发送结束且没有待发时占位即删除，最近记录不受影响。
   * 仅供测试观察瞬时占位，不用于判忙、调度或接口输出：判忙看 `test` 返回的 busy，自动发送直接 `enqueue`。
   */
  activeRoles(): string[]
  /**
   * 中枢停止（D11）：丢弃待发；先取消全部在途地址请求，再对全部在途命令整组 TERM、宽限后 KILL；
   * 全部回收后完成。
   */
  stop(): Promise<void>
}

/**
 * 设置指纹（D12）：只含方式、目标（地址或命令各项）与鉴权引用，不含密钥值和等待分钟；地址写成 `secret://` 引用时
 * 含的是引用，换了密钥库里的网址不算改设置。
 * 命令按数组序列化，所以 `["a b"]` 与 `["a","b"]` 不同。只用来判断两份设置是否相等。
 */
export function wakeSettingsFingerprint(wake: WakeConfig): string {
  const shape =
    'command' in wake
      ? ['command', wake.command]
      : ['url', wake.url, wake.authorization === undefined ? null : wake.authorization]
  return createHash('sha256').update(JSON.stringify(shape)).digest('hex')
}

/** 一次发送的内部结果：结果码，`secret_missing` 时另带不含值的原因。 */
interface SendOutcome {
  result: WakeResultCode
  secret_reason?: WakeSecretReason
  secret_ref?: WakeSecretField
  /** 这次在途发送是被中枢停止取消的（结果码仍按实际记，如地址方式记 timeout）。 */
  stopped?: true
}

const missingSecret = (ref: WakeSecretField, reason: WakeSecretReason): SendOutcome => ({
  result: 'secret_missing',
  secret_reason: reason,
  secret_ref: ref,
})

/** 内部记录：公开记录加设置指纹。指纹不出这个文件。 */
interface InternalRecord {
  record: WakeRecentRecord
  fingerprint: string
}

interface Slot {
  busy: boolean
  pending: Map<string, WakeTrigger>
  /**
   * 在途发送的取消（中枢停止时用），带方式，停止时按"地址在前、命令在后"两轮执行；
   * `byStop` 记下这次发送是否真被停止取消过，试一次叫醒据此回 stopped 而不是对方的结果。
   */
  cancel: { method: WakeMethod; run: () => Promise<void>; byStop: boolean } | null
  /** 当前这一轮（含之后同步接续的各轮）结束的信号。 */
  idle: Promise<void> | null
}

const triggerKey = (t: WakeTrigger) =>
  t.kind === 'held' ? `held:${t.seq}:${t.task_id}:${t.claim_id}` : `queued:${t.seq}:${t.task_id}`

export function createWakeSender(o: WakeSenderOptions): WakeSender {
  const transport = o.transport ?? defaultWakeTransport
  const now = o.now ?? Date.now
  const home = o.home ?? homedir()
  const env = o.env ?? process.env
  const httpTimeoutMs = o.httpTimeoutMs ?? WAKE_HTTP_TIMEOUT_MS
  const commandTimeoutMs = o.commandTimeoutMs ?? WAKE_COMMAND_TIMEOUT_MS
  const killGraceMs = o.killGraceMs ?? LOCAL_COMMAND_KILL_GRACE_MS
  const userAgent = `raindown/${VERSION}`

  const slots = new Map<string, Slot>()
  const records = new Map<string, InternalRecord[]>()
  let stopped = false

  const slotOf = (role: string): Slot => {
    let slot = slots.get(role)
    if (!slot) {
      slot = { busy: false, pending: new Map(), cancel: null, idle: null }
      slots.set(role, slot)
    }
    return slot
  }

  const addRecord = (role: string, rec: InternalRecord) => {
    const list = records.get(role) ?? []
    list.push(rec)
    while (list.length > WAKE_RECENT_MAX) list.shift()
    records.set(role, list)
  }

  const startRecord = (
    role: string,
    wake: WakeConfig,
    trigger: 'auto' | 'test',
    triggers: readonly WakeTrigger[],
  ): InternalRecord => {
    const rec: InternalRecord = {
      record: {
        started_at: new Date(now()).toISOString(),
        duration_ms: null,
        method: 'command' in wake ? 'command' : 'url',
        result: null,
        trigger,
        triggers: triggers
          .slice(0, WAKE_RECENT_TRIGGERS_MAX)
          .map((t) => ({ event: t.event, task_id: t.task_id })),
        more_triggers: Math.max(0, triggers.length - WAKE_RECENT_TRIGGERS_MAX),
      },
      fingerprint: wakeSettingsFingerprint(wake),
    }
    addRecord(role, rec)
    return rec
  }

  /** 从密钥服务取值；取不到、为空或取值出错都返回 null。 */
  const secretValue = (path: string): string | null => {
    try {
      return o.secret(path) || null
    } catch {
      return null
    }
  }

  /** 按这份（开始时冻结的）设置发一次，只返回结果码（`secret_missing` 另带不含值的原因）。 */
  const send = async (role: string, wake: WakeConfig, slot: Slot): Promise<SendOutcome> => {
    if ('command' in wake) {
      const run = transport.command({
        command: [...wake.command],
        home,
        env,
        timeoutMs: commandTimeoutMs,
        killGraceMs,
      })
      slot.cancel = {
        method: 'command',
        byStop: false,
        run() {
          this.byStop = run.canCancel ?? true
          return run.stop()
        },
      }
      return { result: await run.done }
    }
    // 只解析一次：检查鉴权条件与发送用同一个 URL 对象。
    const urlPath = wakeSecretPath(wake.url)
    const rawUrl = urlPath === null ? wake.url : secretValue(urlPath)
    if (rawUrl === null) return missingSecret('url', 'missing')
    const parsed = parseWakeUrl(rawUrl)
    if (!parsed.ok) {
      return urlPath === null ? { result: 'unreachable' } : missingSecret('url', 'invalid')
    }
    const url = parsed.url
    const protectedUrl = url.protocol === 'https:' || isNumericLoopbackHost(url)
    // 整条网址就是钥匙：不在网络上明文发出去。
    if (urlPath !== null && !protectedUrl) return missingSecret('url', 'invalid')
    let authorization: string | null = null
    if (wake.authorization !== undefined) {
      const path = wakeSecretPath(wake.authorization)
      // 文件校验已保证这两条；万一不满足就按取不到处理，不发。
      if (path === null || !protectedUrl) return missingSecret('authorization', 'missing')
      const value = secretValue(path)
      if (value === null) return missingSecret('authorization', 'missing')
      if (!isSendableSecret(value)) return missingSecret('authorization', 'invalid')
      authorization = value
    }
    const abort = new AbortController()
    slot.cancel = {
      method: 'url',
      byStop: false,
      async run() {
        this.byStop = true
        abort.abort()
      },
    }
    const result = await transport.url({
      url,
      body: wakeNotificationBody(role),
      headers: wakeHttpHeaders(userAgent, authorization),
      timeoutMs: httpTimeoutMs,
      signal: abort.signal,
    })
    return { result }
  }

  /** 发送并把结果写进记录；任何异常只记结果码。 */
  const sendAndRecord = async (
    role: string,
    wake: WakeConfig,
    slot: Slot,
    rec: InternalRecord,
  ): Promise<SendOutcome> => {
    const started = now()
    let outcome: SendOutcome
    try {
      outcome = await send(role, wake, slot)
    } catch {
      outcome = { result: 'command' in wake ? 'spawn_failed' : 'unreachable' }
    }
    const byStop =
      slot.cancel?.byStop === true &&
      (slot.cancel.method === 'command' || outcome.result === 'timeout')
    slot.cancel = null
    rec.record.duration_ms = Math.max(0, Math.round(now() - started))
    rec.record.result = outcome.result
    return byStop ? { ...outcome, stopped: true } : outcome
  }

  const readWakeSafe = async (role: string): Promise<WakeConfig | null> => {
    try {
      return await o.readWake(role)
    } catch {
      return null
    }
  }

  const recheckSafe = (role: string, t: WakeTrigger): boolean => {
    try {
      return o.recheck(role, t) === true
    } catch {
      return false
    }
  }

  /**
   * 一轮自动发送：先现读设置（这一轮唯一的等待），再对整批做一次同步的账本与可见性重核，
   * 随即同步发出（`send` 在第一次等待之前就交给了传输）；核完到发出之间没有任何等待。
   */
  const runRound = async (role: string, slot: Slot, batch: WakeTrigger[]): Promise<void> => {
    const wake = await readWakeSafe(role)
    // 角色已没有 `wake` 或已删除：跳过发送，已经记下的计时照旧（由账本决定）。
    if (wake === null || stopped) return
    const valid = batch.filter((t) => recheckSafe(role, t))
    if (valid.length === 0) {
      const rec = startRecord(role, wake, 'auto', batch)
      rec.record.duration_ms = 0
      rec.record.result = 'skipped'
      return
    }
    const rec = startRecord(role, wake, 'auto', valid)
    await sendAndRecord(role, wake, slot, rec)
  }

  /** 一轮结束时同步接续：待发非空就立即取走开始下一轮，否则释放占位。 */
  const afterRound = (role: string, slot: Slot) => {
    if (!stopped && slot.pending.size > 0) {
      startRound(role, slot)
      return
    }
    slot.busy = false
    slot.pending.clear()
    slot.idle = null
    // 真正空闲：删掉占位（最近记录另存，不受影响）。
    if (slots.get(role) === slot) slots.delete(role)
  }

  const startRound = (role: string, slot: Slot) => {
    slot.busy = true
    const batch = [...slot.pending.values()]
    slot.pending.clear()
    slot.idle = runRound(role, slot, batch)
      .catch(() => {})
      .then(() => afterRound(role, slot))
  }

  return {
    enqueue(role, trigger) {
      if (stopped) return
      const slot = slotOf(role)
      slot.pending.set(triggerKey(trigger), trigger)
      if (!slot.busy) startRound(role, slot)
    },

    async test(role) {
      if (stopped) return { status: 'stopped' }
      const slot = slotOf(role)
      if (slot.busy) return { status: 'busy' }
      slot.busy = true
      let release: () => void = () => {}
      slot.idle = new Promise<void>((r) => {
        release = r
      })
      try {
        const wake = await readWakeSafe(role)
        if (wake === null) return { status: 'not_configured' }
        if (stopped) return { status: 'stopped' }
        const rec = startRecord(role, wake, 'test', [])
        const sent = await sendAndRecord(role, wake, slot, rec)
        // 在途时被中枢停止取消：拿不到对方的结果，不能把取消说成对方超时或失败。
        if (sent.stopped) return { status: 'stopped' }
        return {
          status: 'done',
          method: rec.record.method,
          result: sent.result,
          duration_ms: rec.record.duration_ms ?? 0,
          ...(sent.secret_reason === undefined ? {} : { secret_reason: sent.secret_reason }),
          ...(sent.secret_ref === undefined ? {} : { secret_ref: sent.secret_ref }),
          ...('url' in wake && wakeSecretPath(wake.url) !== null ? { url_stored: true } : {}),
        }
      } finally {
        release()
        afterRound(role, slot)
      }
    },

    activeRoles() {
      return [...slots.keys()]
    },

    recent(role) {
      return (records.get(role) ?? []).map((r) => structuredClone(r.record))
    },

    recentWithSettings(role, current) {
      const fp = wakeSettingsFingerprint(current)
      return (records.get(role) ?? [])
        .filter((r) => r.fingerprint === fp)
        .map((r) => structuredClone(r.record))
    },

    async stop() {
      if (stopped) return
      stopped = true
      // ② 丢弃所有待发。
      for (const slot of slots.values()) slot.pending.clear()
      // ③ 先取消全部在途地址请求；④ 再对全部在途命令整组 TERM，限时回收，超时整组 KILL 并核实。
      // 与角色取得占位的先后无关。
      const waits: Promise<unknown>[] = []
      for (const method of ['url', 'command'] as const) {
        for (const { cancel } of slots.values()) {
          if (cancel?.method === method) {
            waits.push(cancel.run())
          }
        }
      }
      for (const { idle } of slots.values()) if (idle) waits.push(idle)
      await Promise.allSettled(waits)
    },
  }
}
