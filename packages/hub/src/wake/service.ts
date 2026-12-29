/**
 * 叫醒接线（add-bot-access D8、D11、D12）：订阅账本提交 → `wakeTargets` → 发送器。
 *
 * - 只在提交之后收到事件（账本的订阅本来就在提交之后通知）；重建只通知 `hub.rebuilt`，不触发叫醒。
 * - 回调里只算叫醒谁、把触发放进发送器（同步，不等发送）；需要看角色文件的三种持有触发
 *   （转手、本人回答、本人退回）先异步读这几个角色的文件，再按同一个纯函数算一次。
 * - 每次发之前同步算该为哪几轮叫（add-bot-connect D16）：在等它的、使用者或自动化安排给它的、还没叫过、也没
 *   提醒过使用者的，按该给它的次序取到空名额那么多；叫过的记进 `state/wake-state.json`，重启后不再叫。
 * - 对话（add-conversation D14）：有人说了话，或回完一轮 30 秒后还有在等的，都再看一遍那个 bot；算法同上，
 *   只是不占名额，正在回话时先不叫；开始等的时候没有通知计划的不叫。一时不能通知的（关了通知、离开项目、角色
 *   没了、密钥没取到），能了以后再看一遍，仍按原来的时刻和编号。
 * - 没有新事也会再看一遍：名额从满变成有空 60 秒后仍有空，以及中枢启动后。
 * - 工作流的任务看轮到谁（add-flows D3，见 `flow-turns.ts`）：没轮到的不叫，也不算在等。
 * - 运行停下、结束、没开成告诉总入口（add-playbook-flows F7，见 `entry-notices.ts`），不占名额。
 * - 停止（D11）：先停订阅、不再放新的触发，再交给发送器丢弃待发、取消在途地址请求、整组结束在途命令；
 *   之后才由中枢关账本。
 *
 * 发送的结果只进内存里的最近记录，不写账本、不改变任何裁决（D14）。
 */
import {
  canSeeTask,
  isChatEventType,
  type LedgerEvent,
  loadPrincipal,
  type Principal,
  parseRoleActor,
  type Result,
  readPrincipalSync,
  roleActor,
  type TaskView,
  taskAssignee,
  visibilityOfTask,
  WAKE_TRIGGER_EVENTS,
  type WakeConfig,
  type WakeResultCode,
  type WakeRole,
  type WakeTrigger,
  wakeTargets,
  workspaceRefsSync,
} from '@raindown/core'
import { plannedFor } from '../chat/facts.ts'
import type { DeliveryHooks } from '../delivery/hooks.ts'
import type { WaitedMs } from '../delivery/pickup-overdue.ts'
import { createDeliveryQueue, type DeliveryQueue } from '../delivery/queue.ts'
import { flowBasisOf } from '../flows/basis.ts'
import type { LedgerStore, RoundEvent } from '../ledger/store.ts'
import { type HubClock, systemClock } from '../server/clock.ts'
import { createEntryNotices } from './entry-notices.ts'
import { createFlowTurns, type FlowTurnSource } from './flow-turns.ts'
import {
  createWakeSender,
  type SendTrigger,
  type WakeSender,
  type WakeSenderOptions,
} from './sender.ts'
import { createWakeState, wakeStatePath } from './state.ts'

/** 名额空出后隔多久再看一遍：做完的会话通常会接着领。 */
export const WAKE_REVIEW_DELAY_MS = 60_000
/** 回完一轮还有在等的：给它这么久自己接着取，没取再通知一次。 */
export const CHAT_REVIEW_DELAY_MS = 30_000

export type WakeLedger = Pick<
  LedgerStore,
  | 'subscribe'
  | 'getTask'
  | 'activeClaim'
  | 'listTasks'
  | 'taskRound'
  | 'taskClaims'
  | 'taskObservation'
  | 'reviewOf'
  | 'latestTaskEvent'
  | 'pickupOverdueRounds'
  | 'eventsAfter'
  | 'seq'
  | 'eventsBetween'
  | 'chats'
  | 'flowRun'
>

export interface WakeServiceOptions
  extends Pick<
    WakeSenderOptions,
    'home' | 'env' | 'now' | 'httpTimeoutMs' | 'commandTimeoutMs' | 'killGraceMs' | 'transport'
  > {
  ledger: WakeLedger
  /** 数据目录：角色文件从 `config/principals/` 现读。 */
  dataHome: string
  /** 此刻被挡住、领不到的不通知，也不算已经通知过（add-task-sharing-rules D8）；和交付服务用同一份。 */
  refuse?: DeliveryHooks['refuse']
  /** 工作流里在等人来的几份（add-flows D3），按轮次叫。必须写明：null 是没有工作流，漏了接不上过不了类型检查。 */
  flows: FlowTurnSource | null
  /** 从密钥服务内存里取值（路径不带 `secret://`）；取不到返回 null。 */
  secret(path: string): string | null
  /** 读角色文件；缺省现读 `config/principals/<标识>.yaml`。测试注入以计数或制造失败。 */
  principals?: (id: string) => Promise<Result<Principal>>
  /** 补发与空位复查的定时；缺省用系统定时器。 */
  setTimeout?: HubClock['setTimeout']
  logger?: { warn(message: string, detail?: unknown): void }
}

export interface WakeService {
  readonly sender: WakeSender
  /** 开始订阅账本提交。重复调用无效。 */
  start(): void
  /** 中枢启动、扫过到期和没来取之后：给每个有事在等的角色看一遍。 */
  review(): void
  /**
   * 角色文件改了、密钥补上了，或定时清扫之前：重新看每个角色的名额有没有从满变成有空（调高上限也算），工作流叫了
   * 5 分钟还没来领的叫下一个，停着的补发能不能接着发，和有话在等的是不是能通知了（add-conversation D14）。
   */
  refreshSlots(): void
  /**
   * 这一轮等了多久（没来领、没来取用）；工作流的从轮到它起算，还没轮到时返回 null：名额占满时停表，空出后接着走；没占满、只是在做别的不停。角色已删或
   * 读不出时不看名额。还有该先做完的通知时返回 null：正在发的、排定的补发，和还没叫过这一轮的首次空位复查。
   */
  waited: WaitedMs
  /**
   * 为这一次等待（编号 `seq`）发的通知怎样了，对话页用（add-conversation D15）。结果只在内存里：叫过却查不到的
   * （中枢重启过，或记录太旧）是 `tried`；没叫过是 null，其中缺密钥、此刻发不了的是 `secret_missing`，现算。
   */
  notified(role: string, seq: number): WakeResultCode | 'sending' | 'tried' | null
  /** 停止（D11 的 ①–④）：停订阅，丢弃待发，取消在途地址请求，整组结束在途命令。只做一次。 */
  stop(): Promise<void>
}

const TRIGGER_TYPES = new Set<string>(WAKE_TRIGGER_EVENTS)

/**
 * 这一轮是不是有人安排给这个角色的（add-bot-connect D16）：使用者、自动化写的，或任务有来源（add-task-sharing-rules
 * D7）。不看角色当时登没登记通知：先指派、之后才登记的也算；没有来源、由角色建的，和没指派给它的都不算。
 */
function arrangedFor(role: string, task: TaskView, round: RoundEvent): boolean {
  const p = round.payload
  if ('await_pickup' in p && p.await_pickup !== undefined) return p.await_pickup.role === role
  if (task.contract.trial?.part === 'decoy' || taskAssignee(task) !== role) return false
  if (task.basis !== undefined) return true
  const by =
    round.type === 'task.created' ? (round.payload.mandate?.created_by ?? round.actor) : round.actor
  return by === 'user' || by === 'hub'
}

const triggerOf = (task: TaskView, round: RoundEvent): WakeTrigger => {
  const at = { seq: round.seq, task_id: task.id }
  return task.claim === null
    ? { kind: 'queued', event: round.type as 'task.created', ...at }
    : { kind: 'held', event: round.type as 'task.returned', claim_id: task.claim.claim_id, ...at }
}

export function createWakeService(o: WakeServiceOptions): WakeService {
  const { ledger } = o
  const principals = o.principals ?? ((id: string) => loadPrincipal(o.dataHome, id))
  let unsubscribe: (() => void) | null = null
  let stopped = false
  let stopping: Promise<void> | null = null
  const now = o.now ?? Date.now
  const setTimer = o.setTimeout ?? systemClock.setTimeout
  const state = createWakeState({ path: wakeStatePath(o.dataHome), ledger, logger: o.logger })
  const readRole = (id: string) => readPrincipalSync(o.dataHome, id, workspaceRefsSync(o.dataHome))
  const roleNow = (id: string): Principal | null => {
    const read = readRole(id)
    return read.state === 'ok' ? read.principal : null
  }
  const queue: DeliveryQueue = createDeliveryQueue({
    ledger,
    home: o.dataHome,
    principal: roleNow,
    ...(o.refuse === undefined ? {} : { refuse: o.refuse }),
  })

  /** 按轮次叫的：工作流的任务。 */
  const byTurns = (task: TaskView | null) => o.flows !== null && flowBasisOf(task) !== null
  const loadRole = async (id: string): Promise<Principal | null> => {
    try {
      const r = await principals(id)
      return r.ok ? r.data : null
    } catch {
      return null
    }
  }

  // 每个角色最近一次 `readWake` 读到的角色文件：发送器在同一轮里读完设置后立即同步重核，
  // 同一角色的各轮严格串行，所以重核看到的就是这一轮刚读的那份。
  const lastRead = new Map<string, Principal | null>()

  const readWake = async (role: string): Promise<WakeConfig | null> => {
    const principal = await loadRole(role)
    lastRead.set(role, principal)
    return principal?.wake ?? null
  }

  /** 不算"一轮"的回答、转手（试单里的提问被回答等，事件上没有 `await_pickup`）：领取仍有效、持有人仍是该角色。 */
  const heldSince = (role: string, t: WakeTrigger): boolean => {
    if (t.kind !== 'held' || ledger.taskRound(t.task_id) !== null) return false
    const event = ledger.eventsAfter(t.seq - 1, {}, 1)[0]
    if (event === undefined || 'await_pickup' in event.payload) return false
    const claim = ledger.activeClaim(t.task_id)
    return claim?.claim_id === t.claim_id && claim.claimant === roleActor(role)
  }
  /** 上面这种只跟着那条事件叫一次，还要看得见才发。 */
  const stillHeld = (role: string, principal: Principal, t: WakeTrigger): boolean => {
    if (!heldSince(role, t)) return false
    const task = ledger.getTask(t.task_id)
    return task !== null && canSeeTask(principal, visibilityOfTask(task))
  }

  const due = (
    role: string,
    offered: readonly SendTrigger[],
    retrying: readonly SendTrigger[],
    principal = lastRead.get(role),
  ): SendTrigger[] => {
    if (!principal) return []
    // 名额空出不满 60 秒，任务的补发都先等着：做完的会话通常会接着领。它们不占着位，新任务照常叫。
    if (retrying.length > 0) refreshRole(role)
    const early = new Set(reviews.has(role) ? retrying.map((t) => t.seq) : [])
    const { used, max } = queue.slots(role)
    let free = max === null ? 0 : max - used
    const ready = new Map(turns?.ready(role))
    const rounds = queue.waiting(role).flatMap((item): SendTrigger[] => {
      const task = ledger.getTask(item.task_id)
      const round = ledger.taskRound(item.task_id)
      if (task === null || round === null) return []
      if (byTurns(task)) {
        // 轮到谁已经按他领下一件的次序定好了。
        if (turns?.current(task, round.seq) === undefined) return []
        free--
        const turn = ready.get(round.seq)
        return turn === undefined
          ? []
          : [{ ...triggerOf(task, round), turn: { id: turn.id, sent: turn.sent } }]
      }
      if (state.called(round.seq)) return []
      if (early.has(round.seq)) return []
      // 已经提醒过使用者的，由他决定，不再叫。
      if (ledger.pickupOverdueRounds(task.id).length > 0) return []
      if (!arrangedFor(role, task, round)) return []
      // 试单不占名额。
      if (item.kind !== 'trial' && free-- <= 0) return []
      return [triggerOf(task, round)]
    })
    const chats = chatRounds(role, principal).flatMap(({ ready_at, trigger }) =>
      ready_at <= now() ? [trigger] : [],
    )
    const held = offered.filter((t) => !early.has(t.seq) && stillHeld(role, principal, t))
    const news = offered.filter((t) => t.kind === 'run' && notices?.current(role, t) === true)
    return [...chats, ...news, ...rounds, ...held]
  }

  // ---------- 对话 ----------

  /**
   * 它刚回完的那一条：给它 `CHAT_REVIEW_DELAY_MS` 自己接着取。只从账本算，重启前后判得一样。之后又取走过别的，
   * 那一次再结束时按那一次算，所以为 null。
   */
  const justEnded = (role: string): LedgerEvent | null => {
    const at = now()
    const mine = (type: 'chat.ended' | 'chat.claimed') =>
      ledger
        .eventsBetween(
          type,
          new Date(at - CHAT_REVIEW_DELAY_MS).toISOString(),
          new Date(at + 1).toISOString(),
          -1,
        )
        .findLast((e) => e.actor === roleActor(role))
    // 写入者是它自己的结束，才是它回完的；停了、到期、改发的都不是。
    const end = mine('chat.ended')
    return end !== undefined && (mine('chat.claimed')?.seq ?? 0) < end.seq ? end : null
  }

  /**
   * 等它来取、还没叫过的几轮，和从什么时候起可以叫：它刚回完时已经在等的，都等满 30 秒一起叫；别的马上。
   * 正在回的时候叫来也领不到，先不叫，等那一轮结束再看。没登记通知、缺密钥、进不了项目的，此刻发不了，就当没轮到。
   */
  const chatRounds = (role: string, principal: Principal) => {
    if (principal.wake === undefined || !sender.canSend(principal.wake)) return []
    if (ledger.chats.turns({ role, state: 'claimed' }).length > 0) return []
    const end = justEnded(role)
    const eventAt = (seq: number) => ledger.eventsAfter(seq - 1, {}, 1)[0]
    return ledger.chats.turns({ role, state: 'waiting' }).flatMap((t) => {
      const e = eventAt(t.wait_seq)
      if (
        state.called(t.wait_seq) ||
        !principal.workspaces.includes(t.workspace) ||
        !plannedFor(eventAt(t.since_seq), role) ||
        (e?.type !== 'chat.sent' && e?.type !== 'chat.ended')
      )
        return []
      const ready_at =
        end !== null && t.wait_seq <= end.seq ? Date.parse(end.ts) + CHAT_REVIEW_DELAY_MS : now()
      const trigger = { kind: 'chat' as const, event: e.type, seq: e.seq, task_id: t.turn_id }
      return [{ ready_at, trigger }]
    })
  }

  /** 还在等的那一次等待（`wait_seq`）；已经取走、结束或换了一次的为 undefined。 */
  const waitingTurn = (role: string, seq: number) =>
    ledger.chats.turns({ role, state: 'waiting' }).find((t) => t.wait_seq === seq)

  /** 引起这次通知的那一轮还在不在等它。不看此刻能不能发：补发到时发不了，还在等的就停着（D14）。 */
  const stillWaiting = (role: string, t: SendTrigger): boolean => {
    if (t.kind === 'chat') return waitingTurn(role, t.seq) !== undefined
    if (t.kind === 'run') return notices?.current(role, t) === true
    const round = ledger.taskRound(t.task_id)
    if (round === null) return heldSince(role, t)
    if (round.seq !== t.seq) return false
    if (t.turn !== undefined) return state.turn(t.seq)?.id === t.turn.id
    // 已经提醒过使用者的，由他决定，不再叫。
    return ledger.pickupOverdueRounds(t.task_id).length === 0
  }

  const notified: WakeService['notified'] = (role, seq) => {
    if (state.called(seq)) return sender.resultOf(role, seq) ?? 'tried'
    const turn = waitingTurn(role, seq)
    const principal = turn === undefined ? null : roleNow(role)
    if (
      turn !== undefined &&
      principal?.wake !== undefined &&
      principal.workspaces.includes(turn.workspace) &&
      !sender.canSend(principal.wake)
    )
      return 'secret_missing'
    return sender.resultOf(role, seq)
  }

  /** 等着到时间再叫的定时，每个角色一个。 */
  const chatTimers = new Map<string, () => void>()
  /** 每个有话在等的 bot 看一遍：能叫的马上叫，没到时间的排到那时再看。 */
  const reviewChats = () => {
    if (stopped) return
    for (const role of new Set(ledger.chats.turns({ state: 'waiting' }).map((t) => t.role))) {
      const principal = roleNow(role)
      if (!principal?.wake) continue
      const at = chatRounds(role, principal).map((r) => r.ready_at)
      if (at.some((ms) => ms <= now())) sender.review(role)
      const next = Math.min(...at.filter((ms) => ms > now()))
      chatTimers.get(role)?.()
      chatTimers.delete(role)
      if (Number.isFinite(next))
        chatTimers.set(
          role,
          setTimer(() => {
            chatTimers.delete(role)
            reviewChats()
          }, next - now()),
        )
    }
  }

  // ---------- 名额 ----------

  /** 名额空出后等着再看一遍的定时，每个角色一个。 */
  const reviews = new Map<string, () => void>()
  const cancelReview = (role: string) => {
    reviews.get(role)?.()
    reviews.delete(role)
  }
  /** 角色此刻满没满；角色已删或读不出时为 null。 */
  const isFull = (role: string): boolean | null => {
    const { used, max } = queue.slots(role)
    return max === null ? null : used >= max
  }

  /** 这一轮在名额有空时等了多久，算到 `at`；`openedAt` 是这次空出的时间，没满过就从 `since` 算。 */
  const waitedOpen = (role: string, since: number, at: number): number => {
    const from = Math.max(since, state.openedAt(role) ?? since)
    return Math.max(0, at - from)
  }

  /** 占满了：在等它的每一轮，把这次有空的时间记进累计。工作流的从轮到那一刻起算，不在这里记。 */
  const pauseClock = (role: string) => {
    const at = now()
    const more = new Map<number, number>()
    for (const status of ['queued', 'running'] as const) {
      for (const task of ledger.listTasks({ status, mine: role, limit: -1 })) {
        const round = ledger.taskRound(task.id)
        if (round !== null && !byTurns(task))
          more.set(round.seq, waitedOpen(role, Date.parse(round.ts), at))
      }
    }
    state.setFull(role, more)
  }

  /** 记下名额变满、从满变成有空；变成有空时排 60 秒后的复查。 */
  const refreshRole = (role: string) => {
    const full = isFull(role)
    if (full === null) {
      if (readRole(role).state === 'absent') state.forget(role)
      return
    }
    if (full) {
      cancelReview(role)
      if (state.openedAt(role) !== null) pauseClock(role)
      return
    }
    if (state.openedAt(role) !== null) return
    state.setOpen(role, now())
    cancelReview(role)
    reviews.set(
      role,
      setTimer(() => {
        reviews.delete(role)
        if (stopped || isFull(role) !== false) return
        // 先叫他，再看轮次：已经在叫的不重叫一遍。
        if (canCall(role)) sender.review(role)
        turns?.review()
      }, WAKE_REVIEW_DELAY_MS),
    )
  }

  const refreshSlots = () => {
    if (stopped) return
    const roles = new Set(state.roles())
    for (const task of ledger.listTasks({ status: 'running', limit: -1 })) {
      const role = task.claim === null ? null : parseRoleActor(task.claim.claimant)
      if (role !== null) roles.add(role)
    }
    for (const role of roles) refreshRole(role)
  }

  /** 名额刚空出、60 秒后的复查还没到，而这一轮还没叫过、到时可能会叫：先叫，再谈没来。 */
  const awaitsReview = (role: string, round: { task_id: string; seq: number }): boolean => {
    if (!reviews.has(role) || state.called(round.seq) || !roleNow(role)?.wake) return false
    const task = ledger.getTask(round.task_id)
    const event = ledger.taskRound(round.task_id)
    return task !== null && event !== null && arrangedFor(role, task, event)
  }

  const sender = createWakeSender({
    readWake,
    due: (role, offered, retrying) => due(role, offered, retrying),
    // 工作流的一次只有一份，记在它自己那份记录上。
    mark: (triggers) => {
      const [t] = triggers
      if (t?.turn !== undefined) state.callTurn(t.seq, t.turn.id)
      else state.mark(triggers.map((x) => x.seq))
    },
    unmark: (triggers) => {
      const [t] = triggers
      if (t?.turn !== undefined) state.missTurn(t.seq, t.turn.id)
      else state.unmark(triggers.map((x) => x.seq))
    },
    waiting: stillWaiting,
    setTimeout: setTimer,
    secret: (path) => o.secret(path),
    ...(o.home === undefined ? {} : { home: o.home }),
    ...(o.env === undefined ? {} : { env: o.env }),
    ...(o.now === undefined ? {} : { now: o.now }),
    ...(o.httpTimeoutMs === undefined ? {} : { httpTimeoutMs: o.httpTimeoutMs }),
    ...(o.commandTimeoutMs === undefined ? {} : { commandTimeoutMs: o.commandTimeoutMs }),
    ...(o.killGraceMs === undefined ? {} : { killGraceMs: o.killGraceMs }),
    ...(o.transport === undefined ? {} : { transport: o.transport }),
  })

  /** 登记了通知，此刻发得了。 */
  const canCall = (role: string): boolean => {
    const wake = roleNow(role)?.wake
    return wake !== undefined && sender.canSend(wake)
  }

  const turns =
    o.flows === null
      ? null
      : createFlowTurns({
          ledger,
          flows: o.flows,
          state,
          now,
          queue,
          // 还记着满的，等记下空出再算 60 秒。
          resting: (role) => reviews.has(role) || state.openedAt(role) === null,
          settling: (role, seq) => sender.settling(role, seq),
          canCall,
          call: (role) => sender.review(role),
        })

  const notices =
    o.flows === null
      ? null
      : createEntryNotices({
          ledger,
          flows: o.flows,
          home: o.dataHome,
          state,
          call: (role, trigger) => sender.enqueue(role, trigger),
        })

  const onEvent = (event: LedgerEvent) => {
    if (isChatEventType(event.type)) return reviewChats()
    if (stopped) return
    notices?.onEvent(event)
    if (event.task_id !== undefined)
      for (const claimant of new Set(ledger.taskClaims(event.task_id).map((c) => c.claimant))) {
        const role = parseRoleActor(claimant)
        if (role !== null) refreshRole(role)
      }
    // 名额变没变先记好，再看轮到谁。
    turns?.onEvent()
    if (event.task_id === undefined) return
    if (!TRIGGER_TYPES.has(event.type)) return
    const task = ledger.getTask(event.task_id)
    // 工作流的看轮到谁，不跟着事件叫。
    if (!task || byTurns(task)) return
    const claim = ledger.activeClaim(task.id)
    const input = {
      task: visibilityOfTask(task),
      claim: claim ? { claim_id: claim.claim_id, claimant: claim.claimant } : null,
    }
    // 先不读角色文件算一次：带计划的入队触发不需要角色文件，立即放入。
    const wanted = new Set<string>()
    const direct = wakeTargets(event, input, (id) => {
      wanted.add(id)
      return null
    })
    for (const t of direct) sender.enqueue(t.role, t.trigger)
    if (direct.length > 0 || wanted.size === 0) return
    // 持有触发：读这几个角色此刻的文件，再按同一个纯函数判是否登记了叫醒、看不看得见。
    void (async () => {
      const loaded = new Map<string, WakeRole | null>()
      for (const id of wanted) loaded.set(id, await loadRole(id))
      if (stopped) return
      for (const t of wakeTargets(event, input, (id) => loaded.get(id) ?? null)) {
        sender.enqueue(t.role, t.trigger)
      }
    })()
  }

  return {
    sender,
    start() {
      if (unsubscribe || stopped) return
      refreshSlots()
      unsubscribe = ledger.subscribe(onEvent)
    },
    review() {
      const roles = new Set<string>()
      for (const task of ledger.listTasks({ open_only: true, limit: -1 })) {
        const round = ledger.taskRound(task.id)
        if (round === null) continue
        const role = task.claim === null ? taskAssignee(task) : parseRoleActor(task.claim.claimant)
        if (role !== null) roles.add(role)
      }
      // 此刻发不了的先不叫，不然就记成叫过了；能发了由清扫补上。
      for (const role of roles) if (canCall(role)) sender.review(role)
      turns?.review(true)
      reviewChats()
    },
    refreshSlots() {
      refreshSlots()
      if (!stopped) turns?.review()
      sender.resume((role, triggers) => {
        const principal = roleNow(role)
        if (!principal?.wake || !sender.canSend(principal.wake)) return false
        const seqs = new Set(due(role, triggers, triggers, principal).map((t) => t.seq))
        return triggers.some((t) => seqs.has(t.seq))
      })
      reviewChats()
    },
    notified,
    waited(role, round, at) {
      const task = ledger.getTask(round.task_id)
      if (byTurns(task)) {
        // 不算轮到他、停着、还在发的，都不催：和发通知看的是同一份记录。
        const turn = turns?.current(task, round.seq)
        return turn === undefined || sender.settling(role, round.seq)
          ? null
          : at - Date.parse(turn.at)
      }
      if (sender.settling(role, round.seq) || awaitsReview(role, round)) return null
      const since = Date.parse(round.ts)
      const total = at - since
      const full = isFull(role)
      if (full === null) return total
      const before = state.waited(round.seq)
      return Math.min(total, full ? before : before + waitedOpen(role, since, at))
    },
    stop() {
      stopping ??= (async () => {
        // ① 停止订阅、不再取新的待发；②–④ 由发送器按顺序完成。
        stopped = true
        unsubscribe?.()
        unsubscribe = null
        for (const role of [...reviews.keys()]) cancelReview(role)
        for (const cancel of chatTimers.values()) cancel()
        chatTimers.clear()
        await sender.stop()
      })()
      return stopping
    },
  }
}
