/**
 * 叫醒接线（add-bot-access D8、D11、D12）：订阅账本提交 → `wakeTargets` → 发送器。
 *
 * - 只在提交之后收到事件（账本的订阅本来就在提交之后通知）；重建只通知 `hub.rebuilt`，不触发叫醒。
 * - 回调里只算叫醒谁、把触发放进发送器（同步，不等发送）；需要看角色文件的三种持有触发
 *   （转手、本人回答、本人退回）先异步读这几个角色的文件，再按同一个纯函数算一次。
 * - 补发前的重核接上账本与可见性（同步）：入队触发在写事务快照里核对任务仍待领、最近一次入队仍是这条；
 *   持有触发核对这条领取仍有效、持有人仍是该角色。两种都要这一轮刚读的角色文件看得见任务。
 * - 停止（D11）：先停订阅、不再放新的触发，再交给发送器丢弃待发、取消在途地址请求、整组结束在途命令；
 *   之后才由中枢关账本。
 *
 * 发送的结果只进内存里的最近记录，不写账本、不改变任何裁决（D14）。
 */
import {
  canSeeTask,
  type LedgerEvent,
  loadPrincipal,
  type Principal,
  type Result,
  roleActor,
  visibilityOfTask,
  WAKE_TRIGGER_EVENTS,
  type WakeConfig,
  type WakeRole,
  type WakeTrigger,
  wakeTargets,
} from '@raindown/core'
import type { LedgerStore } from '../ledger/store.ts'
import { createWakeSender, type WakeSender, type WakeSenderOptions } from './sender.ts'

export type WakeLedger = Pick<
  LedgerStore,
  'subscribe' | 'getTask' | 'activeClaim' | 'withTaskSnapshot'
>

export interface WakeServiceOptions
  extends Pick<
    WakeSenderOptions,
    'home' | 'env' | 'now' | 'httpTimeoutMs' | 'commandTimeoutMs' | 'killGraceMs' | 'transport'
  > {
  ledger: WakeLedger
  /** 数据目录：角色文件从 `config/principals/` 现读。 */
  dataHome: string
  /** 从密钥服务内存里取值（路径不带 `secret://`）；取不到返回 null。 */
  secret(path: string): string | null
  /** 读角色文件；缺省现读 `config/principals/<标识>.yaml`。测试注入以计数或制造失败。 */
  principals?: (id: string) => Promise<Result<Principal>>
}

export interface WakeService {
  readonly sender: WakeSender
  /** 开始订阅账本提交。重复调用无效。 */
  start(): void
  /** 停止（D11 的 ①–④）：停订阅，丢弃待发，取消在途地址请求，整组结束在途命令。只做一次。 */
  stop(): Promise<void>
}

const TRIGGER_TYPES = new Set<string>(WAKE_TRIGGER_EVENTS)

export function createWakeService(o: WakeServiceOptions): WakeService {
  const { ledger } = o
  const principals = o.principals ?? ((id: string) => loadPrincipal(o.dataHome, id))
  let unsubscribe: (() => void) | null = null
  let stopped = false
  let stopping: Promise<void> | null = null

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

  const recheck = (role: string, t: WakeTrigger): boolean => {
    const principal = lastRead.get(role)
    if (!principal) return false
    if (t.kind === 'queued') {
      // 只读的写事务快照：同一个事务里取任务状态与最近一次入队，不写任何事件。
      const r = ledger.withTaskSnapshot(t.task_id, (snap) => ({
        ok: true as const,
        data:
          snap.task !== null &&
          snap.task.status === 'queued' &&
          snap.last_queued?.seq === t.seq &&
          canSeeTask(principal, visibilityOfTask(snap.task)),
      }))
      return r.ok && r.data
    }
    const claim = ledger.activeClaim(t.task_id)
    if (!claim || claim.claim_id !== t.claim_id || claim.claimant !== roleActor(role)) return false
    const task = ledger.getTask(t.task_id)
    return task ? canSeeTask(principal, visibilityOfTask(task)) : false
  }

  const sender = createWakeSender({
    readWake,
    recheck,
    secret: (path) => o.secret(path),
    ...(o.home === undefined ? {} : { home: o.home }),
    ...(o.env === undefined ? {} : { env: o.env }),
    ...(o.now === undefined ? {} : { now: o.now }),
    ...(o.httpTimeoutMs === undefined ? {} : { httpTimeoutMs: o.httpTimeoutMs }),
    ...(o.commandTimeoutMs === undefined ? {} : { commandTimeoutMs: o.commandTimeoutMs }),
    ...(o.killGraceMs === undefined ? {} : { killGraceMs: o.killGraceMs }),
    ...(o.transport === undefined ? {} : { transport: o.transport }),
  })

  const onEvent = (event: LedgerEvent) => {
    if (stopped || !TRIGGER_TYPES.has(event.type) || event.task_id === undefined) return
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
      unsubscribe = ledger.subscribe(onEvent)
    },
    stop() {
      stopping ??= (async () => {
        // ① 停止订阅、不再取新的待发；②–④ 由发送器按顺序完成。
        stopped = true
        unsubscribe?.()
        unsubscribe = null
        await sender.stop()
      })()
      return stopping
    },
  }
}
