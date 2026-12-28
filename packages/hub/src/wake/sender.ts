/**
 * 叫醒发送器（add-bot-access D9–D12）：每个角色一个同步占位，在途期间来的触发合并成随后一轮，
 * 每次先现读设置（唯一的等待），再同步算出该为哪几轮叫、记下叫过、立即发出；最近记录与设置指纹只在内存里。
 *
 * 这里只是可直接调用的模块：订阅账本、接试发接口由 `wake/service.ts` 与 `server/run.ts` 负责。
 * 触发用 `core/src/principals/wake.ts` 的 `WakeTrigger`（入队触发带入队事件序号，持有触发带领取编号）；
 * 该叫哪几轮、读角色文件、取密钥值、叫过的记录都由调用方注入。
 *
 * 补发（add-bot-connect D16）：只有确定对方没收到的才补——请求没整个交出去就出错，或回了 429、503。首发后
 * 30 秒和 2 分钟各补一次，三次都没送到就不再叫；分不清收没收到的一律不补。补发是同一次通知：编号不变，
 * 只去掉已经不用叫的几轮，不并进新任务。等补发时不占位，新任务另算一次通知、立刻发。试发不补。
 * 对话的补发到时发不了（关了通知、缺密钥、在回别的）就停着，编号和次数都留着，能发了再接着（add-conversation D14）。
 */
import { createHash, randomUUID } from 'node:crypto'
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
  wakeHeaderEntries,
  wakeRequestBody,
  wakeSecretPath,
} from '@raindown/core'
import { type HubClock, systemClock } from '../server/clock.ts'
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

/** 第一次没送到之后隔多久补、再隔多久补第二次：首发后 30 秒和 2 分钟（add-bot-connect D16）。 */
export const WAKE_RETRY_DELAYS_MS = [30_000, 90_000] as const

export interface WakeSenderOptions {
  /** 发送时现读角色文件：此刻合法且登记了 `wake` 时返回它，否则（自己来、已删除、不合法）返回 null。 */
  readWake(role: string): Promise<WakeConfig | null>
  /**
   * 此刻该为哪几轮叫（add-bot-connect D16）：在等它、是安排给它的、还没叫过、也没提醒过使用者，取到空名额
   * 那么多。`offered` 是引起这一次的触发，返回的可以比它多，也可以是空的（记 `skipped`）。
   * 必须同步：在 `readWake` 之后同步算完、同步发出，之间不再等待。
   * 可见性用的角色文件就是这一次 `readWake` 刚读的那份（同一角色的各次严格串行）。
   */
  due(role: string, offered: readonly WakeTrigger[]): WakeTrigger[]
  /** 发出之前同步记下这几轮叫过了；缺省不记。 */
  mark?(triggers: readonly WakeTrigger[]): void
  /** 确定没收到、还要补的几轮，从叫过的里取出来。 */
  unmark?(triggers: readonly WakeTrigger[]): void
  /** 对话的这一次等待还在不在；补发停着的时候没了，就不再接着。缺省都在。 */
  waiting?(role: string, trigger: WakeTrigger): boolean
  /** 补发的定时；缺省用系统定时器。 */
  setTimeout?: HubClock['setTimeout'] | undefined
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
type WakeSecretField = 'url' | 'authorization' | 'headers'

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
   * 没有新触发时再看一遍（名额空出、中枢启动后）：有该叫的就发一次，没有就什么都不留。
   * 已经在等补发的不另发。
   */
  review(role: string): void
  /**
   * 试一次叫醒：与自动发送共用占位；有在途时 `busy`，没登记 `wake` 时 `not_configured`；
   * 开始前已停止、或在途时被中枢停止取消时 `stopped`（拿不到对方的结果）。
   */
  test(role: string): Promise<WakeTestOutcome>
  /** 这个角色最近的记录（按时间先后，最多 20 条）。不含设置指纹。 */
  recent(role: string): WakeRecentRecord[]
  /** 这一轮的通知还没有定论：这个角色正在发，或这一轮在等补发。 */
  settling(role: string, seq: number): boolean
  /** 这份设置里引用的密钥此刻都取得到、能用；对话的通知先问它，再决定轮没轮到。 */
  canSend(wake: WakeConfig): boolean
  /** 为这一次等待（编号 `seq`）最近发的那次结果怎样；最近记录里没有时为 null。 */
  resultOf(role: string, seq: number): WakeResultCode | 'sending' | null
  /** 最近记录里按 `current` 这份设置发出的那些（只比较指纹是否相等）。不含设置指纹。 */
  recentWithSettings(role: string, current: WakeConfig): WakeRecentRecord[]
  /**
   * 此刻占着位的角色（有在途发送或待发）。发送结束且没有待发时占位即删除，最近记录不受影响。
   * 仅供测试观察瞬时占位，不用于判忙、调度或接口输出：判忙看 `test` 返回的 busy，自动发送直接 `enqueue`。
   */
  activeRoles(): string[]
  /**
   * 中枢停止（D11）：丢弃待发、清掉补发的定时；先取消全部在途地址请求，再对全部在途命令整组 TERM、宽限后 KILL；
   * 全部回收后完成。
   */
  stop(): Promise<void>
}

/**
 * 设置指纹（D12）：只含方式、目标（地址或命令各项）、鉴权引用、请求头与正文样板，不含密钥值和等待分钟；地址写成 `secret://` 引用时
 * 含的是引用，换了密钥库里的网址不算改设置。
 * 命令按数组序列化，所以 `["a b"]` 与 `["a","b"]` 不同。只用来判断两份设置是否相等。
 */
export function wakeSettingsFingerprint(wake: WakeConfig): string {
  const shape =
    'command' in wake
      ? ['command', wake.command]
      : [
          'url',
          wake.url,
          wake.authorization ?? null,
          ...(wake.headers === undefined && wake.body === undefined
            ? []
            : [Object.entries(wake.headers ?? {}), wake.body ?? null]),
        ]
  return createHash('sha256').update(JSON.stringify(shape)).digest('hex')
}

/** 一次发送的内部结果：结果码，`secret_missing` 时另带不含值的原因。 */
interface SendOutcome {
  result: WakeResultCode
  secret_reason?: WakeSecretReason
  secret_ref?: WakeSecretField
  /** 这次在途发送是被中枢停止取消的（结果码仍按实际记，如地址方式记 timeout）。 */
  stopped?: true
  /** 对方确定没收到这一次，可以补发。 */
  unreceived?: true
}

const missingSecret = (ref: WakeSecretField, reason: WakeSecretReason): SendOutcome => ({
  result: 'secret_missing',
  secret_reason: reason,
  secret_ref: ref,
})

/** 内部记录：公开记录加设置指纹和为哪几次等待发的（编号）。这两样不出这个文件。 */
interface InternalRecord {
  record: WakeRecentRecord
  seqs: ReadonlySet<number>
  fingerprint: string
}

interface Slot {
  busy: boolean
  pending: Map<string, WakeTrigger>
  /** 在途时又要求再看一遍：这一次结束后接着看。 */
  review: boolean
  /**
   * 在途发送的取消（中枢停止时用），带方式，停止时按"地址在前、命令在后"两轮执行；
   * `byStop` 记下这次发送是否真被停止取消过，试一次叫醒据此回 stopped 而不是对方的结果。
   */
  cancel: { method: WakeMethod; run: () => Promise<void>; byStop: boolean } | null
  /** 当前这一轮（含之后同步接续的各轮）结束的信号。 */
  idle: Promise<void> | null
}

const triggerKey = (t: WakeTrigger) =>
  t.kind === 'held' ? `held:${t.seq}:${t.task_id}:${t.claim_id}` : `${t.kind}:${t.seq}:${t.task_id}`

/** 一次通知的编号（`{{id}}`），给对方去重用：补发沿用，其余每次都是新的。 */
const newNotificationId = () => randomUUID().replaceAll('-', '')

/** 一次没送到、等着补发的通知。 */
interface Retry {
  id: string
  triggers: readonly WakeTrigger[]
  /** 已经确定没送到几次。 */
  failed: number
  cancel: () => void
  /** 到时间了，等占位空出就发。 */
  ready: boolean
  /** 到时间了却发不了，停着：下一次再看一遍时接着。 */
  paused: boolean
}

export function createWakeSender(o: WakeSenderOptions): WakeSender {
  const transport = o.transport ?? defaultWakeTransport
  const now = o.now ?? Date.now
  const home = o.home ?? homedir()
  const env = o.env ?? process.env
  const httpTimeoutMs = o.httpTimeoutMs ?? WAKE_HTTP_TIMEOUT_MS
  const commandTimeoutMs = o.commandTimeoutMs ?? WAKE_COMMAND_TIMEOUT_MS
  const killGraceMs = o.killGraceMs ?? LOCAL_COMMAND_KILL_GRACE_MS
  const userAgent = `raindown/${VERSION}`
  const setTimer = o.setTimeout ?? systemClock.setTimeout

  const slots = new Map<string, Slot>()
  const records = new Map<string, InternalRecord[]>()
  /** 等着补发的，每次通知一份：不占位，到时重核再发。只在内存里，重启后还在等的算新通知。 */
  const retries = new Map<string, Retry[]>()
  let stopped = false

  const slotOf = (role: string): Slot => {
    let slot = slots.get(role)
    if (!slot) {
      slot = { busy: false, pending: new Map(), review: false, cancel: null, idle: null }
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
      seqs: new Set(triggers.map((t) => t.seq)),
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

  /** 地址、鉴权和请求头里的引用都取出来；取不到或不能用的返回原因。 */
  const resolveUrl = (
    wake: Extract<WakeConfig, { url: string }>,
  ): SendOutcome | { url: URL; authorization: string | null; headers: Record<string, string> } => {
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
    const headers: Record<string, string> = {}
    for (const h of wakeHeaderEntries(wake)) {
      if (h.path === null) {
        headers[h.name] = h.value
        continue
      }
      // 文件校验已保证；万一不满足就按取不到处理，不发。
      if (!protectedUrl) return missingSecret('headers', 'missing')
      const value = secretValue(h.path)
      if (value === null) return missingSecret('headers', 'missing')
      if (!isSendableSecret(value)) return missingSecret('headers', 'invalid')
      headers[h.name] = value
    }
    return { url, authorization, headers }
  }

  /** 按这份（开始时冻结的）设置发一次，只返回结果码（`secret_missing` 另带不含值的原因）。 */
  const send = async (
    role: string,
    wake: WakeConfig,
    slot: Slot,
    id: string,
  ): Promise<SendOutcome> => {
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
    const target = resolveUrl(wake)
    if ('result' in target) return target
    const { url, authorization, headers } = target
    const body = wakeRequestBody(wake, role, id)
    let sent = false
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
      body,
      headers: wakeHttpHeaders(userAgent, authorization, headers),
      timeoutMs: httpTimeoutMs,
      signal: abort.signal,
      onSent: () => {
        sent = true
      },
    })
    const unreceived =
      result === 'http_429' || result === 'http_503' || (result === 'unreachable' && !sent)
    return unreceived ? { result, unreceived } : { result }
  }

  /** 发送并把结果写进记录；任何异常只记结果码。 */
  const sendAndRecord = async (
    role: string,
    wake: WakeConfig,
    slot: Slot,
    rec: InternalRecord,
    id: string,
  ): Promise<SendOutcome> => {
    const started = now()
    let outcome: SendOutcome
    try {
      outcome = await send(role, wake, slot, id)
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

  const dueSafe = (role: string, offered: readonly WakeTrigger[]): WakeTrigger[] => {
    try {
      return o.due(role, offered)
    } catch {
      return []
    }
  }

  const readyRetry = (role: string) => retries.get(role)?.find((r) => r.ready)
  const dropRetry = (role: string, retry: Retry) => {
    const rest = (retries.get(role) ?? []).filter((r) => r !== retry)
    if (rest.length > 0) retries.set(role, rest)
    else retries.delete(role)
  }

  /** 排一次补发：到时沿用同一个编号，重核后再发。 */
  const scheduleRetry = (role: string, id: string, triggers: WakeTrigger[], failed: number) => {
    const retry: Retry = {
      id,
      triggers,
      failed,
      ready: false,
      paused: false,
      cancel: () => {},
    }
    retries.set(role, [...(retries.get(role) ?? []), retry])
    retry.cancel = setTimer(
      () => {
        if (stopped) return
        retry.ready = true
        const slot = slotOf(role)
        if (!slot.busy) startRound(role, slot)
      },
      WAKE_RETRY_DELAYS_MS[failed - 1] as number,
    )
  }

  /** 补发里的对话，还在等、这一次却没轮到的：原样停着，不记也不算次数。任务的照旧，之后算新的一次通知。 */
  const pauseRetry = (role: string, retry: Retry, due: readonly WakeTrigger[] = []) => {
    const triggers = retry.triggers.filter(
      (t) =>
        t.kind === 'chat' &&
        !due.some((d) => triggerKey(d) === triggerKey(t)) &&
        (o.waiting?.(role, t) ?? true),
    )
    if (triggers.length === 0) return
    const rest = { ...retry, triggers, ready: false, paused: true }
    retries.set(role, [...(retries.get(role) ?? []), rest])
  }

  /**
   * 一次自动发送：先现读设置（唯一的等待），再同步算出该为哪几轮叫、记下叫过，随即同步发出
   * （`send` 在第一次等待之前就交给了传输）；算完到发出之间没有任何等待。
   * 补发只带原来那几轮里还该叫的；新通知不带正等着补发的。
   */
  const runRound = async (
    role: string,
    slot: Slot,
    offered: readonly WakeTrigger[],
    retry: Retry | undefined,
  ): Promise<void> => {
    const wake = await readWakeSafe(role)
    // 角色已没有 `wake` 或已删除：跳过发送，已经记下的计时照旧（由账本决定）。
    if (stopped) return
    if (wake === null) {
      if (retry) pauseRetry(role, retry)
      return
    }
    const own = new Set(offered.map(triggerKey))
    const elsewhere = new Set(
      (retries.get(role) ?? []).flatMap((r) => r.triggers.map((t) => triggerKey(t))),
    )
    const due = dueSafe(role, offered).filter((t) =>
      retry ? own.has(triggerKey(t)) : !elsewhere.has(triggerKey(t)),
    )
    if (retry) pauseRetry(role, retry, due)
    if (due.length === 0) {
      // 对话没发出去就没有记录。
      const tasks = offered.filter((t) => t.kind !== 'chat')
      if (tasks.length === 0) return
      const rec = startRecord(role, wake, 'auto', tasks)
      rec.record.duration_ms = 0
      rec.record.result = 'skipped'
      return
    }
    // 读设置期间又放进来的，这次已经带上的就不用再来一次。
    for (const t of due) slot.pending.delete(triggerKey(t))
    o.mark?.(due)
    const rec = startRecord(role, wake, 'auto', due)
    const id = retry?.id ?? newNotificationId()
    const outcome = await sendAndRecord(role, wake, slot, rec, id)
    // 确定没收到的取出来、排补发；三次都没送到或已有定论的不再叫。
    const failed = (retry?.failed ?? 0) + 1
    if (!outcome.unreceived || failed > WAKE_RETRY_DELAYS_MS.length) return
    o.unmark?.(due)
    if (!stopped) scheduleRetry(role, id, due, failed)
  }

  /** 一次结束时同步接续：还有待发或要再看一遍就立即开始下一次，否则释放占位。 */
  const afterRound = (role: string, slot: Slot) => {
    if (!stopped && (slot.pending.size > 0 || slot.review || readyRetry(role))) {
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
    const retry = readyRetry(role)
    let offered = retry?.triggers ?? []
    if (retry) dropRetry(role, retry)
    else {
      slot.review = false
      offered = [...slot.pending.values()]
      slot.pending.clear()
    }
    slot.idle = runRound(role, slot, offered, retry)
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

    review(role) {
      if (stopped) return
      for (const r of retries.get(role) ?? []) if (r.paused) r.ready = true
      const slot = slotOf(role)
      // 先接着停着的补发，再看有没有新的。
      slot.review = true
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
        const sent = await sendAndRecord(role, wake, slot, rec, newNotificationId())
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

    canSend(wake) {
      if ('command' in wake) return true
      const target = resolveUrl(wake)
      return !('result' in target) || target.result !== 'secret_missing'
    },

    settling(role, seq) {
      return (
        slots.get(role)?.busy === true ||
        (retries.get(role) ?? []).some((r) => r.triggers.some((t) => t.seq === seq))
      )
    },

    recent(role) {
      return (records.get(role) ?? []).map((r) => structuredClone(r.record))
    },

    resultOf(role, seq) {
      const sent = records
        .get(role)
        ?.findLast((r) => r.record.result !== 'skipped' && r.seqs.has(seq))
      return sent === undefined ? null : (sent.record.result ?? 'sending')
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
      for (const { cancel } of [...retries.values()].flat()) cancel()
      retries.clear()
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
