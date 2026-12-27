/**
 * 叫醒接线（add-bot-access D8、D11、D12）：订阅账本提交 → `wakeTargets` → 发送器。
 *
 * - 只在提交之后收到事件（账本的订阅本来就在提交之后通知）；重建只通知 `hub.rebuilt`，不触发叫醒。
 * - 回调里只算叫醒谁、把触发放进发送器（同步，不等发送）；需要看角色文件的三种持有触发
 *   （转手、本人回答、本人退回）先异步读这几个角色的文件，再按同一个纯函数算一次。
 * - 每次发之前同步算该为哪几轮叫（add-bot-connect D16）：在等它的、使用者或自动化安排给它的、还没叫过、也没
 *   提醒过使用者的，按该给它的次序取到空名额那么多；叫过的记进 `state/wake-state.json`，重启后不再叫。
 * - 没有新事也会再看一遍：名额从满变成有空 60 秒后仍有空，以及中枢启动后。
 * - 停止（D11）：先停订阅、不再放新的触发，再交给发送器丢弃待发、取消在途地址请求、整组结束在途命令；
 *   之后才由中枢关账本。
 *
 * 发送的结果只进内存里的最近记录，不写账本、不改变任何裁决（D14）。
 */
import {
  canSeeTask,
  isFlowEventType,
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
  type WakeRole,
  type WakeTrigger,
  wakeTargets,
  workspaceRefsSync,
} from '@raindown/core'
import type { DeliveryHooks } from '../delivery/hooks.ts'
import type { WaitedMs } from '../delivery/pickup-overdue.ts'
import { createDeliveryQueue, type DeliveryQueue } from '../delivery/queue.ts'
import { flowBasisOf } from '../flows/basis.ts'
import type { LedgerStore, RoundEvent } from '../ledger/store.ts'
import { type HubClock, systemClock } from '../server/clock.ts'
import { createWakeSender, type WakeSender, type WakeSenderOptions } from './sender.ts'
import { createWakeState, wakeStatePath } from './state.ts'

/** 名额空出后隔多久再看一遍：做完的会话通常会接着领。 */
export const WAKE_REVIEW_DELAY_MS = 60_000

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
  | 'pickupOverdueRounds'
  | 'eventsAfter'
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
  /** 角色文件改了，或定时清扫之前：重新看每个角色的名额有没有从满变成有空（调高上限也算）。 */
  refreshSlots(): void
  /**
   * 这一轮等了多久（没来领、没来取用）：名额占满时停表，空出后接着走；没占满、只是在做别的不停。角色已删或
   * 读不出时不看名额。还有该先做完的通知时返回 null：正在发的、排定的补发，和还没叫过这一轮的首次空位复查。
   */
  waited: WaitedMs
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
    principal: roleNow,
    ...(o.refuse === undefined ? {} : { refuse: o.refuse }),
  })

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

  /**
   * 不算"一轮"的回答、转手（试单里的提问被回答等，事件上没有 `await_pickup`）：只跟着那条事件叫一次，
   * 领取仍有效、持有人仍是该角色、看得见才发。
   */
  const stillHeld = (role: string, principal: Principal, t: WakeTrigger): boolean => {
    if (t.kind !== 'held' || ledger.taskRound(t.task_id) !== null) return false
    const event = ledger.eventsAfter(t.seq - 1, {}, 1)[0]
    if (event === undefined || 'await_pickup' in event.payload) return false
    const claim = ledger.activeClaim(t.task_id)
    if (!claim || claim.claim_id !== t.claim_id || claim.claimant !== roleActor(role)) return false
    const task = ledger.getTask(t.task_id)
    return task !== null && canSeeTask(principal, visibilityOfTask(task))
  }

  const due = (role: string, offered: readonly WakeTrigger[]): WakeTrigger[] => {
    const principal = lastRead.get(role)
    if (!principal) return []
    const { used, max } = queue.slots(role)
    let free = max === null ? 0 : max - used
    const rounds = queue.waiting(role).flatMap((item): WakeTrigger[] => {
      const task = ledger.getTask(item.task_id)
      const round = ledger.taskRound(item.task_id)
      if (task === null || round === null || state.called(round.seq)) return []
      // 已经提醒过使用者的，由他决定，不再叫。
      if (ledger.pickupOverdueRounds(task.id).length > 0) return []
      if (!arrangedFor(role, task, round)) return []
      // 试单不占名额。
      if (item.kind !== 'trial' && free-- <= 0) return []
      return [triggerOf(task, round)]
    })
    return [...rounds, ...offered.filter((t) => stillHeld(role, principal, t))]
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

  /** 被接入点挡着的每一轮，和最近一次看到它被挡着的时刻：挡着的时候不算它在等，放开以后从头数。 */
  const heldBack = new Map<number, { role: string; task_id: string; at: number }>()
  /**
   * 此刻被接入点挡住（工作流停下、同时在做的满了）：不催它；通知过的也不算数，放开以后再叫一次，它来领被拒时就是这么
   * 告诉它的。
   */
  const isHeldBack = (role: string, round: { task_id: string; seq: number }, at: number) => {
    const { task_id, seq } = round
    const principal = o.refuse === undefined ? null : roleNow(role)
    const task = principal === null ? null : ledger.getTask(task_id)
    if (principal === null || task === null) return false
    if (o.refuse?.(task, principal, 'claim') == null) return false
    heldBack.set(seq, { role, task_id, at })
    if (state.called(seq)) state.unmark([seq])
    return true
  }
  /** 没有事件也能放开的（例如角色的登记改对了）：定时看一遍，放开了就叫。 */
  const reviewHeldBack = () => {
    for (const [seq, { role, task_id }] of heldBack) {
      if (ledger.taskRound(task_id)?.seq !== seq) heldBack.delete(seq)
      else if (!isHeldBack(role, { task_id, seq }, now()) && !state.called(seq)) sender.review(role)
    }
  }

  /** 这一轮在名额有空时等了多久，算到 `at`；`openedAt` 是这次空出的时间，没满过就从"有活了"算。 */
  const waitedOpen = (role: string, round: { seq: number; ts: string }, at: number): number => {
    const since = Date.parse(round.ts)
    const from = Math.max(since, state.openedAt(role) ?? since)
    return Math.max(0, at - from)
  }

  /** 占满了：在等它的每一轮，把这次有空的时间记进累计。 */
  const pauseClock = (role: string) => {
    const at = now()
    const more = new Map<number, number>()
    for (const status of ['queued', 'running'] as const) {
      for (const task of ledger.listTasks({ status, mine: role, limit: -1 })) {
        const round = ledger.taskRound(task.id)
        if (round !== null) more.set(round.seq, waitedOpen(role, round, at))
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
        if (!stopped && isFull(role) === false) sender.review(role)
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
    reviewHeldBack()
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
    due,
    mark: (triggers) => state.mark(triggers.map((t) => t.seq)),
    unmark: (triggers) => state.unmark(triggers.map((t) => t.seq)),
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

  /**
   * 一次运行有了动静（add-flows D10）：交、失败、提问、到期、取消、换人会空出名额，停因清掉会放开等着的，所以给这次
   * 运行里每个在等的再看一遍；此刻仍领不到的不叫。
   */
  const reviewRun = (event: LedgerEvent) => {
    const run_id = isFlowEventType(event.type)
      ? (event.payload as { run_id: string }).run_id
      : flowBasisOf(event.task_id === undefined ? null : ledger.getTask(event.task_id))?.run_id
    if (run_id === undefined) return
    const roles = new Set<string>()
    for (const status of ['queued', 'running'] as const)
      for (const task of ledger.listTasks({ status, limit: -1 })) {
        const round = flowBasisOf(task)?.run_id === run_id ? ledger.taskRound(task.id) : null
        const role = task.claim === null ? taskAssignee(task) : parseRoleActor(task.claim.claimant)
        if (round === null || role === null) continue
        if (!isHeldBack(role, { task_id: task.id, seq: round.seq }, now())) roles.add(role)
      }
    for (const role of roles) sender.review(role)
  }

  const onEvent = (event: LedgerEvent) => {
    if (stopped) return
    reviewRun(event)
    if (event.task_id === undefined) return
    for (const claimant of new Set(ledger.taskClaims(event.task_id).map((c) => c.claimant))) {
      const role = parseRoleActor(claimant)
      if (role !== null) refreshRole(role)
    }
    if (!TRIGGER_TYPES.has(event.type)) return
    const task = ledger.getTask(event.task_id)
    if (!task) return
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
      for (const role of roles) sender.review(role)
    },
    refreshSlots,
    waited(role, round, at) {
      if (isHeldBack(role, round, at)) return null
      if (sender.settling(role, round.seq) || awaitsReview(role, round)) return null
      const total = at - Math.max(Date.parse(round.ts), heldBack.get(round.seq)?.at ?? 0)
      const full = isFull(role)
      if (full === null) return total
      const before = state.waited(round.seq)
      return Math.min(total, full ? before : before + waitedOpen(role, round, at))
    },
    stop() {
      stopping ??= (async () => {
        // ① 停止订阅、不再取新的待发；②–④ 由发送器按顺序完成。
        stopped = true
        unsubscribe?.()
        unsubscribe = null
        for (const role of [...reviews.keys()]) cancelReview(role)
        await sender.stop()
      })()
      return stopping
    },
  }
}
