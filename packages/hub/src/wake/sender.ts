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
 * 补发到时发不了（关了通知、缺密钥、名额满了、对话正在回别的）就停着，编号和次数都留着，能发了再接着（add-conversation D14）。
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

/**
 * 要发的一轮。工作流里轮到的带着那一次的编号和发过几次（add-flows D3）：各自是一次通知，不和别的合着发；编号和次数
 * 以那份记录为准，这里不另记。
 */
export type SendTrigger = WakeTrigger & { turn?: { readonly id: string; readonly sent: number } }

export interface WakeSenderOptions {
  /** 发送时现读角色文件：此刻合法且登记了 `wake` 时返回它，否则（自己来、已删除、不合法）返回 null。 */
  readWake(role: string): Promise<WakeConfig | null>
  /**
   * 此刻该为哪几轮叫（add-bot-connect D16）：在等它、是安排给它的、还没叫过、也没提醒过使用者，取到空名额
   * 那么多。`offered` 是引起这一次的触发，返回的可以比它多，也可以是空的（记 `skipped`）。
   * 必须同步：在 `readWake` 之后同步算完、同步发出，之间不再等待。
   * 可见性用的角色文件就是这一次 `readWake` 刚读的那份（同一角色的各次严格串行）。
   * `retrying` 是没送到、等着补发的那几轮（这一次就是补发的，也在里面）：名额刚空出时它们要再等等。
   */
  due(
    role: string,
    offered: readonly SendTrigger[],
    retrying: readonly SendTrigger[],
  ): SendTrigger[]
  /** 发出之前同步记下这几轮叫过了；缺省不记。 */
  mark?(triggers: readonly SendTrigger[]): void
  /** 确定没收到、还要补的几轮，从叫过的里取出来。 */
  unmark?(triggers: readonly SendTrigger[]): void
  /** 这一轮还在不在等它；补发到时没轮到的，还在等就停着，不在了就不再接着。缺省都在。 */
  waiting?(role: string, trigger: SendTrigger): boolean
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
   * 停着的补发，`when` 说此刻轮得到的就接着发，不看有没有新的。先问再动：一动就占位，占着位时没来取的提醒会让开。
   */
  resume(when: (role: string, triggers: readonly SendTrigger[]) => boolean): void
  /**
   * 试一次叫醒：与自动发送共用占位；有在途时 `busy`，没登记 `wake` 时 `not_configured`；
   * 开始前已停止、或在途时被中枢停止取消时 `stopped`（拿不到对方的结果）。
   */
  test(role: string): Promise<WakeTestOutcome>
  /** 这个角色最近的记录（按时间先后，最多 20 条）。不含设置指纹。 */
  recent(role: string): WakeRecentRecord[]
  /** 这一轮的通知还没有定论：这个角色正在发，或这一轮排着补发；停着的不算，不然提醒永远等不到。 */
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
  pending: Map<string, SendTrigger>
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

/** 工作流的另认是哪一次轮到的：收回又重新轮到的不是同一轮。 */
const triggerKey = (t: SendTrigger) =>
  `${t.kind}:${t.seq}:${t.task_id}:${t.kind === 'held' ? t.claim_id : ''}:${t.turn?.id ?? ''}`

/** 一次通知的编号（`{{id}}`），给对方去重用：补发沿用，其余每次都是新的。 */
export const newNotificationId = () => randomUUID().replaceAll('-', '')

/** 一次通知：编号和真的发过几次。补发拆成几份时共用这一个，次数只有一份。 */
interface Notice {
  readonly id: string
  sent: number
}

/** 首发加补发，一个编号最多真的发几次。 */
const SENDS_MAX = WAKE_RETRY_DELAYS_MS.length + 1

/** 一次没送到、等着补发的通知；几轮不能一起补时拆成几份。 */
interface Retry {
  notice: Notice
  triggers: readonly SendTrigger[]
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

  const dueSafe = (
    role: string,
    offered: readonly SendTrigger[],
    retrying: readonly SendTrigger[],
  ): SendTrigger[] => {
    try {
      return o.due(role, offered, retrying)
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
  const scheduleRetry = (role: string, notice: Notice, triggers: SendTrigger[]) => {
    const retry: Retry = {
      notice,
      triggers,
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
      WAKE_RETRY_DELAYS_MS[notice.sent - 1] as number,
    )
  }

  /**
   * 补发里还在等、这一次却没轮到的，原样停着，不记也不算次数；返回停着的几轮。工作流的不停着：编号和次数在那份记录
   * 里，能叫时照记录接着发。
   */
  const pauseRetry = (role: string, retry: Retry, due: readonly SendTrigger[]) => {
    const triggers = retry.triggers.filter(
      (t) =>
        t.turn === undefined &&
        !due.some((d) => triggerKey(d) === triggerKey(t)) &&
        (o.waiting?.(role, t) ?? true),
    )
    if (triggers.length > 0) {
      // 同一次通知已经有一份停着的，并回去：能发时一起发，不各占一次。
      const same = (retries.get(role) ?? []).find((r) => r.paused && r.notice === retry.notice)
      if (same) same.triggers = [...same.triggers, ...triggers]
      else {
        const rest = { ...retry, triggers, ready: false, paused: true }
        retries.set(role, [...(retries.get(role) ?? []), rest])
      }
    }
    return triggers
  }

  /** 停着的补发里已经不再等的几轮去掉；返回还停着的。 */
  const stillPaused = (role: string): Retry[] => {
    for (const r of (retries.get(role) ?? []).filter((x) => x.paused)) {
      r.triggers = r.triggers.filter((t) => o.waiting?.(role, t) ?? true)
      if (r.triggers.length === 0) dropRetry(role, r)
    }
    return (retries.get(role) ?? []).filter((r) => r.paused)
  }

  /** 这是最后一次发：同一个编号拆出来、还在等的几份都不再发；返回那几轮。 */
  const closeNotice = (role: string, notice: Notice): readonly SendTrigger[] => {
    const rest = (retries.get(role) ?? []).filter((r) => r.notice === notice)
    for (const r of rest) {
      r.cancel()
      dropRetry(role, r)
    }
    return rest.flatMap((r) => r.triggers)
  }

  /** 停着的补发可以再试一次了；有才为真。 */
  const wakeUp = (role: string): boolean => {
    const paused = stillPaused(role)
    for (const r of paused) r.ready = true
    return paused.length > 0
  }

  const canSend = (wake: WakeConfig): boolean => {
    if ('command' in wake) return true
    const target = resolveUrl(wake)
    return !('result' in target) || target.result !== 'secret_missing'
  }

  /**
   * 一次自动发送：先现读设置（唯一的等待），再同步算出该为哪几轮叫、记下叫过，随即同步发出
   * （`send` 在第一次等待之前就交给了传输）；算完到发出之间没有任何等待。
   * 补发只带原来那几轮里还该叫的；新通知不带正等着补发的。
   */
  const runRound = async (
    role: string,
    slot: Slot,
    offered: readonly SendTrigger[],
    retry: Retry | undefined,
  ): Promise<void> => {
    const wake = await readWakeSafe(role)
    // 角色已没有 `wake` 或已删除：跳过发送，已经记下的计时照旧（由账本决定）。
    if (stopped) return
    if (wake === null || (retry && !canSend(wake))) {
      if (retry) pauseRetry(role, retry, [])
      return
    }
    const own = new Set(offered.map(triggerKey))
    const others = (retries.get(role) ?? []).flatMap((r) => r.triggers)
    const elsewhere = new Set(others.map(triggerKey))
    const all = dueSafe(role, offered, retry ? [...offered, ...others] : others).filter((t) =>
      retry ? own.has(triggerKey(t)) : !elsewhere.has(triggerKey(t)),
    )
    // 工作流轮到的一份一次通知：别的先一起发，它们随后一份一份来。
    const plain = all.filter((t) => t.turn === undefined)
    const due = plain.length > 0 ? plain : all.slice(0, 1)
    if (due.length < all.length) slot.review = true
    const kept = retry ? pauseRetry(role, retry, due) : []
    if (due.length === 0) {
      // 停着的和对话，没发出去就没有记录。
      const tasks = offered.filter(
        (t) => t.kind !== 'chat' && t.turn === undefined && !kept.includes(t),
      )
      if (tasks.length === 0) return
      const rec = startRecord(role, wake, 'auto', tasks)
      rec.record.duration_ms = 0
      rec.record.result = 'skipped'
      return
    }
    // 读设置期间又放进来的，这次已经带上的就不用再来一次。
    for (const t of due) slot.pending.delete(triggerKey(t))
    const turn = due[0]?.turn
    const notice = turn ? { ...turn } : (retry?.notice ?? { id: newNotificationId(), sent: 0 })
    notice.sent++
    // 发满了，拆开停着的那几份也算叫过，不再另起一个编号叫。
    o.mark?.(notice.sent < SENDS_MAX ? due : [...due, ...closeNotice(role, notice)])
    const rec = startRecord(role, wake, 'auto', due)
    const outcome = await sendAndRecord(role, wake, slot, rec, notice.id)
    // 确定没收到的取出来、排补发；发满了或已有定论的不再叫。
    if (!outcome.unreceived || notice.sent >= SENDS_MAX) return
    o.unmark?.(due)
    if (!stopped) scheduleRetry(role, notice, due)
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
      wakeUp(role)
      slot.pending.set(triggerKey(trigger), trigger)
      if (!slot.busy) startRound(role, slot)
    },

    review(role) {
      if (stopped) return
      wakeUp(role)
      const slot = slotOf(role)
      // 先接着停着的补发，再看有没有新的。
      slot.review = true
      if (!slot.busy) startRound(role, slot)
    },

    resume(when) {
      if (stopped) return
      for (const role of [...retries.keys()]) {
        if (!stillPaused(role).some((r) => when(role, r.triggers)) || !wakeUp(role)) continue
        const slot = slotOf(role)
        if (!slot.busy) startRound(role, slot)
      }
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

    canSend,

    settling(role, seq) {
      return (
        slots.get(role)?.busy === true ||
        (retries.get(role) ?? []).some(
          (r) =>
            !r.paused &&
            r.triggers.some(
              (t) => t.seq === seq && (t.turn === undefined || (o.waiting?.(role, t) ?? true)),
            ),
        )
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
