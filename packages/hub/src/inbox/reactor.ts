import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  type BlockedReason,
  clipText,
  type EventOf,
  foldTaskAttempts,
  INBOX_BODY_MAX,
  INBOX_TITLE_MAX,
  type InboxCloseReason,
  type InboxConfig,
  type InboxItemAction,
  type InboxItemView,
  type InboxVia,
  inspectPrincipalsDir,
  type LedgerEvent,
  PRINCIPAL_FILE_MAX_BYTES,
  parseRoleActor,
  parseYaml,
  principalFile,
  principalId,
  type ReplyEscalationReason,
  readRegularFile,
  resolveInboxLevel,
  type TaskStatus,
  type TaskView,
  wakePlanOf,
  withoutReportOutcomes,
} from '@raindown/core'
import type { EventInput, LedgerStore } from '../ledger/store.ts'
import { acceptedReplyKinds } from '../ledger/tasks.ts'
import type { HubLogger } from '../server/maintenance.ts'
import { blockedText } from './blocked.ts'

/**
 * 收件箱反应器（add-m1-inbox design D1；inbox spec "条目来源""默认分级""自动关闭"）。
 *
 * 订阅账本事件，把底层事件转换成收件箱事件：
 * - `task.blocked` → 开条目（按卡住原因与 `config/inbox.yaml` 分级）；
 * - `task.claim_expired` → 开一条"领取到期"条目（没有回复动作；试单不开，add-role-claims D10）；
 * - `task.unblocked`、`task.requeued*`、换手、试单结束、终态 → 关闭该任务未关闭的条目（换手连提问一起关）；
 * - `task.requeued(manual)` → 独立重试通知（记录发起者与上一派工事实）；
 * - `policy.decided` 的 auto-report → Digest 条目（不随任务状态关闭，由日报 3.3 处理）；
 * - `task.pickup_overdue` → 开一条"没人来领"条目（`pick` 来源，没有回复动作，add-bot-access D15），
 *   这一轮结束（领走或转手、取消、再次入队）时按序号关闭；其他来源的条目不受它影响。
 *
 * **幂等**：条目 id 由源事件确定（`blk.<seq>`、`exp.<seq>`、`pol.<seq>`、`retry.<seq>`），账本拒绝重复创建（`duplicate_item`）
 * 与重复关闭（`item_closed`）。关闭只作用于"源事件 seq 小于关闭事件 seq"的条目，所以重放旧事件
 * 不会关掉之后新开的条目。开条目前还要求该事件仍是任务最近一次卡住且任务仍处于 blocked：
 * 卡住后立刻恢复（同一批写入）不会打扰用户，首次在旧账本上运行也不会为历史卡住补开条目。
 *
 * **重建不重复**：反应器写的是普通事件，投影重建只重放事件，不重跑反应器。
 *
 * **续跑**：启动时从 `max(游标文件, ledger.inboxCursor())` 之后补处理，然后核对一次：任务已不再
 * 因该事件卡住的条目按当前状态关闭；仍卡住却没有对应条目的补开。写入失败后的 drain 也会核对。
 * "卡住的事件"取任务最近一次 `task.blocked` 或 `task.claim_expired`：到期之后，之前已回答或已关闭的
 * 提问条目不会被当成当前卡住补开。
 * 游标文件只是加速，丢失时退回账本推导。
 *
 * **异步**：订阅回调只入队，处理放到微任务中：在账本通知订阅者的循环里同步追加事件，
 * 会让 SSE 等其他订阅者先看到更大的 seq，再看到更小的 seq（SSE 按游标丢弃）。
 */

export interface InboxReactorOptions {
  ledger: LedgerStore
  /** 当前的分级配置（热加载时返回新值）。 */
  config?: () => Pick<InboxConfig, 'levels'>
  logger?: Pick<HubLogger, 'warn'>
  /** 续跑游标文件（`state/inbox-reactor.json`）；缺省不持久化，只靠账本推导。 */
  cursorPath?: string
  /** 写入收件箱事件的操作者，默认 `hub`。 */
  actor?: string
  /** 数据目录：到期条目从 `config/principals/<标识>.yaml` 读角色名；缺省或读不到时写角色标识。 */
  home?: string
}

export interface InboxReactor {
  /** 订阅账本、补处理游标之后的事件，并核对未关闭的任务条目。 */
  start(): void
  stop(): void
  /** 等到队列处理完（测试与停机用）。 */
  idle(): Promise<void>
  /** 已处理到的 seq。 */
  processed(): number
  /** 直接处理一条事件（测试用；正常路径经由订阅）。 */
  handle(event: LedgerEvent): void
  /** 立即做一次兜底核对（启动时与写入失败后的 drain 会自动做）。 */
  reconcile(): void
}

const REASON_LABEL: Readonly<Record<BlockedReason, string>> = {
  awaiting_approval: '等待授权',
  question: '提问',
  no_progress: '没有进展',
  crashed: '崩溃',
  workdir_missing: '工作目录或会话丢失',
  node_lost: '节点掉线',
  other: '卡住',
  claim_expired: '领取到期',
}

/** 正文里末尾输出最多保留的行数（渠道发送时再按配置截断，notify-channel 默认 1500 字符）。 */
const TAIL_LINES = 40

const CLOSING: Partial<Record<LedgerEvent['type'], InboxCloseReason>> = {
  'task.unblocked': 'task_running',
  'task.requeued': 'task_queued',
  'task.requeued_with_reply': 'task_queued',
  'task.done': 'task_done',
  // 交付任务的签收（D7）与其他终态一样关闭条目与提醒。
  'task.accepted': 'task_done',
  'task.failed': 'task_failed',
  'task.cancelled': 'task_cancelled',
}

const STATUS_CLOSE: Readonly<Record<TaskStatus, InboxCloseReason>> = {
  queued: 'task_queued',
  running: 'task_running',
  verifying: 'task_running',
  blocked: 'superseded',
  done: 'task_done',
  failed: 'task_failed',
  cancelled: 'task_cancelled',
}

export const blockedItemId = (seq: number) => `blk.${seq}`
/** 领取到期条目：`exp.<task.claim_expired 的 seq>`，同一次到期只有一条。 */
export const expiredItemId = (seq: number) => `exp.${seq}`
export const policyItemId = (seq: number) => `pol.${seq}`
export const outOfBandItemId = (seq: number) => `oob.${seq}`
export const retryItemId = (seq: number) => `retry.${seq}`
/** 没人来领条目：`pick.<task.pickup_overdue 的 seq>`，同一轮只有一条（add-bot-access D15）。 */
export const pickItemId = (seq: number) => `pick.${seq}`
const PICK_PREFIX = 'pick.'
/** 没人来领条目的源事件 seq；不是这种条目时为 NaN。 */
const pickSourceSeq = (itemId: string) =>
  itemId.startsWith(PICK_PREFIX) ? Number(itemId.slice(PICK_PREFIX.length)) : Number.NaN

/**
 * 结束"没人来领"这一轮的事件对应的关闭原因（D15）；不结束这一轮的事件为 null。
 * 一轮从入队开始、到任务第一次改状态为止：变成进行中（领取、接管、转给）→ `task_running`；
 * 取消 → `task_cancelled`；再次入队（重试、放回待领）→ `superseded`。待领任务不会直接到其他状态，
 * 其余改状态的事件按去向给出原因，只为不漏。
 */
export function pickRoundEndReason(e: LedgerEvent): InboxCloseReason | null {
  switch (e.type) {
    case 'task.claimed':
    case 'task.started':
    case 'task.unblocked':
    case 'task.returned':
    case 'task.submitted':
    case 'task.verifying':
      return 'task_running'
    case 'task.handed_off':
      return e.payload.mode === 'release' ? 'superseded' : 'task_running'
    case 'task.requeued':
    case 'task.requeued_with_reply':
      return 'superseded'
    case 'task.cancelled':
      return 'task_cancelled'
    case 'task.done':
    case 'task.accepted':
      return 'task_done'
    case 'task.failed':
      return 'task_failed'
    // 审查任务的自动结束（add-observations-and-triage D15）：交了就结束算完成，被新结果单取代算取代。
    case 'task.auto_closed':
      return e.payload.reason === 'review_submitted' ? 'task_done' : 'superseded'
    case 'task.blocked':
    case 'task.claim_expired':
      return 'superseded'
    default:
      return null
  }
}

const PICK_CLOSE_NOTE: Partial<Record<InboxCloseReason, string>> = {
  task_running: '任务已经有人接手，这条提醒自动关闭',
  task_cancelled: '任务已取消，这条提醒自动关闭',
  superseded: '任务回到待领、重新开始等待，这条提醒自动关闭',
}

/** 没人来领条目的标题：目标第一行的前 60 个字。 */
export function pickTitle(goal: string): string {
  const chars = Array.from(goal.split('\n')[0] ?? '')
  const head = chars.length > 60 ? `${chars.slice(0, 60).join('')}…` : chars.join('')
  return clipText(`没人来领：${head}`, INBOX_TITLE_MAX)
}

/**
 * 没人来领条目的正文（D15）：只写账本里的事实——指给了哪个角色、从什么时候开始等、等了多久，
 * 以及使用者可以怎么处理；不写通知发没发成。附任务页与角色页的地址。角色此刻是否还在、还有没有权限
 * 不读角色文件判断，文字按条件说。
 */
export function pickBody(p: {
  task_id: string
  role: string
  queued_at: string
  overdue_at: string
  pickup_minutes: number
}): string {
  const waited = Math.max(
    p.pickup_minutes,
    Math.floor((Date.parse(p.overdue_at) - Date.parse(p.queued_at)) / 60_000),
  )
  // 设定的等待时长与实际等了多久不同（比如中枢停过一阵）时才写出设定值。
  const planned = waited === p.pickup_minutes ? '' : `（设定的等待时长是 ${p.pickup_minutes} 分钟）`
  return clipText(
    [
      // 第一行与其他条目一样写来源，推送和接口照常带着；网页上不显示这一行。
      '来源：没人来领',
      `这张任务指给了角色 ${p.role}，从 ${localMinute(p.queued_at)} 进入待领时起等了 ${waited} 分钟${planned}，一直没人来领。`,
      // 等待期间角色可能已被删除或撤掉凭据，这里不读角色文件，所以只说"如果还在、还有权限"。
      '任务仍在待领；这个角色如果还在、还有权限，之后来领照样能领。',
      '你可以在任务页转给别的角色、点“领取”自己接手，或者取消。',
      `想调整它怎么收通知、等多久，去角色页：/ui/roles/${encodeURIComponent(p.role)}`,
      '有人接手、任务取消或重新放回待领之后，这条提醒会自动关闭。',
    ].join('\n'),
    INBOX_BODY_MAX,
  )
}

/** 条目上的操作：与 `task_reply` 接受的回复种类一致（text → reply）。 */
export function blockedActions(reason: string, priorReason?: string): InboxItemAction[] {
  return acceptedReplyKinds(reason, priorReason).map((k) => (k === 'text' ? 'reply' : k))
}

/** 正文：卡住说明，加上从末尾往前、能放进上限的输出行。 */
function blockedBody(message: string, tail: readonly string[] | undefined): string {
  const head = clipText(message, INBOX_BODY_MAX)
  const lines = (tail ?? []).slice(-TAIL_LINES)
  if (lines.length === 0) return head
  let budget = INBOX_BODY_MAX - head.length - 2
  const kept: string[] = []
  for (let i = lines.length - 1; i >= 0 && budget > 0; i--) {
    const line = lines[i] ?? ''
    if (line.length + 1 > budget) break
    kept.unshift(line)
    budget -= line.length + 1
  }
  return kept.length === 0 ? head : `${head}\n\n${kept.join('\n')}`
}

/** 任务卡住类条目（提问等卡住、领取到期）的源事件 seq；其他条目返回 NaN。 */
function holdSourceSeq(itemId: string): number {
  if (itemId.startsWith('blk.') || itemId.startsWith('exp.')) return Number(itemId.slice(4))
  return Number.NaN
}

/** 让任务停下来等人的事件：卡住或领取到期。 */
type HoldEvent = EventOf<'task.blocked'> | EventOf<'task.claim_expired'>
const holdItemId = (e: HoldEvent) =>
  e.type === 'task.blocked' ? blockedItemId(e.seq) : expiredItemId(e.seq)

const isTrialTask = (task: TaskView) =>
  task.contract.kind === 'delivery' && task.contract.trial !== undefined

const pad2 = (n: number) => String(n).padStart(2, '0')
/** 中枢所在时区的"年-月-日 时:分"，给人看的时间。 */
export function localMinute(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

/**
 * 角色的显示名：同步读 `config/principals/<标识>.yaml` 的 `name`（只为显示；读法与角色文件相同：
 * 不跟随链接、限大小、禁用别名）。角色已删除、文件不合法或读不出时返回 null，由调用方写标识。
 */
export function principalDisplayName(home: string | undefined, id: string): string | null {
  if (home === undefined || !principalId.safeParse(id).success) return null
  try {
    const dir = inspectPrincipalsDir(home)
    if (dir.state !== 'ok') return null
    const file = readRegularFile(join(dir.path, `${id}.yaml`), PRINCIPAL_FILE_MAX_BYTES)
    if (file.kind !== 'text') return null
    const yaml = parseYaml(file.text, '角色文件')
    if (!yaml.ok) return null
    const parsed = principalFile.safeParse(yaml.value)
    return parsed.success ? parsed.data.name : null
  } catch {
    return null
  }
}

/** 领取到期条目的正文：谁领的、何时领、何时到期，以及使用者可以怎么处理（D10）。 */
export function expiredBody(p: {
  claimant: string
  name: string | null
  claimed_at: string | null
  due_at: string
}): string {
  const roleId = parseRoleActor(p.claimant)
  const who =
    roleId === null ? p.claimant : p.name === null ? `角色 ${roleId} ` : `角色「${p.name}」`
  return clipText(
    [
      '来源：领取到期',
      `${who}领了这个任务，到截止时间还没交结果。任务已经停下来等你安排，不会自动交给别人。`,
      ...(p.claimed_at === null ? [] : [`领取时间：${localMinute(p.claimed_at)}`]),
      `截止时间：${localMinute(p.due_at)}`,
      '你可以自己接管接着做，转给别的角色，或者放回待领让能领的角色重新领；不需要了也可以取消任务。',
      '处理之后这条提醒会自动关闭。',
    ].join('\n'),
    INBOX_BODY_MAX,
  )
}

export function createInboxReactor(o: InboxReactorOptions): InboxReactor {
  const { ledger } = o
  const actor = o.actor ?? 'hub'
  const config = o.config ?? (() => ({ levels: [] }))
  const queue: LedgerEvent[] = []
  let done = 0
  let savedCursor = 0
  let scheduled: Promise<void> | null = null
  let unsubscribe: (() => void) | undefined
  let stopped = false

  /** 本轮处理中有写入失败：drain 结束时再核对一次（补开漏掉的条目、关闭过时的条目）。 */
  let needsReconcile = false

  /** 在一个事务里写入多条收件箱事件：任一条被拒绝则全部不写。 */
  const write = (...drafts: EventInput[]) => {
    if (drafts.length === 0) return true
    const r = ledger.appendMany(drafts, { actor })
    if (!r.ok && r.error.code !== 'duplicate_item' && r.error.code !== 'item_closed') {
      needsReconcile = true
      o.logger?.warn('收件箱事件写入失败', { types: drafts.map((d) => d.type), error: r.error })
    }
    return r.ok
  }

  const latestBlocked = (taskId: string): EventOf<'task.blocked'> | null => {
    const events = ledger.taskEvents(taskId)
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i]
      if (e?.type === 'task.blocked') return e
    }
    return null
  }
  /** 任务最近一次让它停下来等人的事件（卡住或领取到期）。 */
  const latestHold = (taskId: string): HoldEvent | null => {
    const events = ledger.taskEvents(taskId)
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i]
      if (e?.type === 'task.blocked' || e?.type === 'task.claim_expired') return e
    }
    return null
  }

  /** 任务卡住开出的未关闭条目（策略记录等同一任务上的其他来源不随任务状态关闭）。 */
  const openTaskItems = (taskId: string) =>
    ledger.listInboxItems({ task_id: taskId, source: 'task', state: 'open', limit: 1000 })

  /** 关闭任务上源事件早于 cause 的未关闭条目的草稿。 */
  function closeTaskDrafts(
    task: { id: string; workspace: string },
    reason: InboxCloseReason,
    cause: { seq?: number; actor?: string; via?: InboxVia; note?: string },
  ): EventInput[] {
    const out: EventInput[] = []
    for (const item of openTaskItems(task.id)) {
      const sourceSeq = holdSourceSeq(item.id)
      if (cause.seq !== undefined && Number.isFinite(sourceSeq) && sourceSeq >= cause.seq) continue
      out.push({
        type: 'inbox.item_closed',
        task_id: task.id,
        workspace: task.workspace,
        payload: {
          item_id: item.id,
          reason,
          ...(cause.note === undefined ? {} : { note: cause.note }),
          ...(cause.seq === undefined ? {} : { cause_seq: cause.seq }),
          ...(cause.actor === undefined ? {} : { cause_actor: cause.actor }),
          ...(cause.via === undefined ? {} : { via: cause.via }),
        },
      })
    }
    return out
  }

  /**
   * 为任务最近一次卡住开条目：关闭被取代的旧条目与开新条目在同一个事务里写入。
   * 若分两次写入、中间崩溃，关闭事件的 cause_seq 会把 inboxCursor 推过这次卡住，重启后不再补开。
   */
  function openBlocked(task: TaskView, e: EventOf<'task.blocked'>) {
    // 同一任务再次卡住（例如等待授权期间节点掉线）：旧条目由新条目取代。
    const closes = closeTaskDrafts(task, 'superseded', { seq: e.seq, actor: e.actor })
    write(...closes, blockedDraft(task, e))
  }

  function onBlocked(e: EventOf<'task.blocked'>) {
    const task = ledger.getTask(e.task_id ?? '')
    if (task?.status !== 'blocked' || latestHold(task.id)?.seq !== e.seq) return
    openBlocked(task, e)
  }

  /**
   * 领取到期（add-role-claims D10）：开一条"领取到期"条目，没有回复动作。只为任务最近一次、仍在生效的
   * 到期开；条目已存在（包括已被忽略而关闭的）不再开。试单没有截止时间（账本拒绝它的到期），不会走到这里。
   */
  function onClaimExpired(e: EventOf<'task.claim_expired'>) {
    const task = ledger.getTask(e.task_id ?? '')
    if (task?.status !== 'blocked' || task.blocked?.reason !== 'claim_expired') return
    if (latestHold(task.id)?.seq !== e.seq) return
    if (ledger.getInboxItem(expiredItemId(e.seq))) return
    const closes = closeTaskDrafts(task, 'superseded', { seq: e.seq, actor: e.actor })
    write(...closes, expiredDraft(task, e))
  }

  function expiredDraft(task: TaskView, e: EventOf<'task.claim_expired'>): EventInput {
    const claim = ledger.taskClaims(task.id).find((c) => c.claim_id === e.payload.claim_id)
    const claimant = claim?.claimant ?? ''
    const roleId = parseRoleActor(claimant)
    return {
      type: 'inbox.item_created',
      task_id: task.id,
      workspace: task.workspace,
      payload: {
        item_id: expiredItemId(e.seq),
        level: resolveInboxLevel(config(), {
          source: 'task',
          workspace: task.workspace,
          reason: 'claim_expired',
        }),
        source: 'task',
        source_ref: task.id,
        reason: 'claim_expired',
        title: blockedTitle(task, 'claim_expired'),
        body: expiredBody({
          claimant,
          name: roleId === null ? null : principalDisplayName(o.home, roleId),
          claimed_at: claim?.claimed_at ?? null,
          due_at: e.payload.due_at,
        }),
        // 到期卡住不接受回答（账本拒绝），只能换手或取消：条目上没有回复动作。
        actions: [],
        source_seq: e.seq,
      },
    }
  }

  /** 卡住或到期：开对应的条目。 */
  function openHold(task: TaskView, e: HoldEvent) {
    if (e.type === 'task.blocked') openBlocked(task, e)
    else onClaimExpired(e)
  }

  /** 条目标题：委托给 supervisor 期间加上"supervisor 处理中"（D15）。 */
  const delegatedNow = (task: TaskView, blockSeq: number) =>
    ledger.activeDelegation(task.id)?.block_seq === blockSeq

  function blockedDraft(task: TaskView, e: EventOf<'task.blocked'>): EventInput {
    const p = e.payload
    const title = blockedTitle(task, p.reason)
    return {
      type: 'inbox.item_created',
      task_id: task.id,
      workspace: task.workspace,
      payload: {
        item_id: blockedItemId(e.seq),
        level: resolveInboxLevel(config(), {
          source: 'task',
          workspace: task.workspace,
          reason: p.reason,
        }),
        source: 'task',
        source_ref: task.id,
        reason: p.reason,
        title: delegatedNow(task, e.seq) ? delegatedTitle(title) : title,
        body: blockedBody(blockedText(p, task.contract.kind), p.tail),
        ...(p.reason === 'question' && p.question
          ? { options: p.question.options.map((option) => option.label) }
          : {}),
        actions: blockedActions(p.reason, p.prior_reason),
        source_seq: e.seq,
        // 派生的条目记下来源标记（add-observations-and-triage D12）：事件流、收件箱与推送据此过出口。
        ...(p.provenance === undefined ? {} : { provenance: p.provenance }),
      },
    }
  }

  /** 带外条目独立于卡住条目，直到用户确认才关闭。 */
  function onOutOfBand(e: EventOf<'task.out_of_band'>) {
    const task = ledger.getTask(e.task_id ?? '')
    if (!task) return
    const p = e.payload
    if (p.kind === 'mds_reset') {
      // 外层 seatbelt 下 mds/ 被改动并已重置（worker-credential-isolation 4.5）：Digest 级通知，只列文件名。
      // inbox=none 只是重复重置的计数（审查第三轮），只留在任务事件中，不写收件箱。
      if (p.inbox === 'none' || ledger.getInboxItem(outOfBandItemId(e.seq))) return
      const repeated = p.inbox === 'repeated'
      // 文件名由 worker 控制：逐个 JSON 引号转义，不能伪造换行或格式。
      const files = p.files.map(
        (f) => `- ${JSON.stringify(f)}${p.repeats?.[f] ? `（${p.repeats[f]} 次）` : ''}`,
      )
      write({
        type: 'inbox.item_created',
        task_id: task.id,
        workspace: task.workspace,
        payload: {
          item_id: outOfBandItemId(e.seq),
          level: resolveInboxLevel(config(), {
            source: 'isolation',
            workspace: task.workspace,
            reason: repeated ? 'mds_reset_repeated' : p.kind,
          }),
          source: 'isolation',
          source_ref: task.id,
          source_seq: e.seq,
          reason: repeated ? 'mds_reset_repeated' : p.kind,
          title: clipText(
            repeated
              ? `[${task.workspace}] macOS Security 缓存（mds）被反复重置`
              : `[${task.workspace}] 重置了 macOS Security 缓存（mds）`,
            INBOX_TITLE_MAX,
          ),
          body: clipText(
            [
              repeated
                ? `任务 ${task.id} 运行期间，DARWIN_USER_CACHE_DIR/mds 下以下条目反复出现与已知内容不同的版本，节点每次都已删除（仍在继续重置）：`
                : `任务 ${task.id} 的 harness 在外层 seatbelt 内运行期间，DARWIN_USER_CACHE_DIR/mds 下以下条目有变化或新增，节点已在校验时删除（macOS 会自动重建）：`,
              ...files,
              repeated
                ? '可能有进程（worker 或沙箱外的程序）在持续改写这些文件，请检查。'
                : '沙箱外的进程同时合法更新这些文件也会触发重置，重建无害。同一文件之后的重复重置只计数，不再通知。',
            ].join('\n'),
            INBOX_BODY_MAX,
          ),
          actions: [],
        },
      })
      return
    }
    const drafts: EventInput[] = []
    if (p.kind === 'approval_outside_raindown') {
      for (const draft of closeTaskDrafts(task, 'handled_externally', {
        seq: e.seq,
        actor: e.actor,
      })) {
        if (draft.type !== 'inbox.item_closed') continue
        const item = ledger.getInboxItem(draft.payload.item_id)
        if (item?.reason === 'awaiting_approval') drafts.push(draft)
      }
    }
    if (!ledger.getInboxItem(outOfBandItemId(e.seq))) {
      const label =
        p.kind === 'approval_outside_raindown'
          ? '授权在 Raindown 之外被批准'
          : '工作目录或会话被删除'
      drafts.push({
        type: 'inbox.item_created',
        task_id: task.id,
        workspace: task.workspace,
        payload: {
          item_id: outOfBandItemId(e.seq),
          level: 'interrupt',
          source: 'out_of_band',
          source_ref: task.id,
          source_seq: e.seq,
          reason: p.kind,
          title: clipText(`[${task.workspace}] ${label}`, INBOX_TITLE_MAX),
          body: clipText(
            [
              label,
              `任务 ${task.id}`,
              ...(p.command ? [`命令 ${p.command}`] : []),
              ...(p.message ? [p.message] : []),
            ].join('\n'),
            INBOX_BODY_MAX,
          ),
        },
      })
    }
    write(...drafts)
  }

  /** 回复拒收是独立通知，不随任务恢复或新一轮卡住关闭。 */
  function onReplyDropped(e: EventOf<'task.reply_dropped'>) {
    const task = ledger.getTask(e.task_id ?? '')
    const itemId = `reply.${e.payload.reply_id}`
    if (!task) return
    const blocked = latestBlocked(task.id)
    const reply = ledger
      .taskEvents(task.id)
      .find(
        (event) => event.type === 'task.replied' && event.payload.reply_id === e.payload.reply_id,
      )
    // 只恢复这条 supervisor 回复所属的当前卡住；旧回复拒收通知不改新回合的标题。
    if (
      blocked &&
      reply?.actor === 'supervisor' &&
      reply.seq > blocked.seq &&
      !delegatedNow(task, blocked.seq)
    ) {
      restoreDelegatedTitle(task.id)
    }
    if (ledger.getInboxItem(itemId)) return
    write({
      type: 'inbox.item_created',
      task_id: task.id,
      workspace: task.workspace,
      payload: {
        item_id: itemId,
        source: 'reply_delivery',
        source_ref: e.payload.reply_id,
        source_seq: e.seq,
        level: 'interrupt',
        reason: e.payload.reason,
        title: clipText(
          `[${task.workspace}] 回复${e.payload.message.startsWith('这条回复可能没有送达') ? '可能没有' : '没有'}送达`,
          INBOX_TITLE_MAX,
        ),
        body: clipText(
          `任务 ${task.id}\n回复 ${e.payload.reply_id}\n${e.payload.message}`,
          INBOX_BODY_MAX,
        ),
        actions: [],
      },
    })
  }

  /** 人或 supervisor 的主动重试是独立通知，正文只读取重试发生之前的派工事实。 */
  function onRetry(e: EventOf<'task.requeued'>) {
    if (e.payload.reason !== 'manual' || ledger.getInboxItem(retryItemId(e.seq))) return
    // 交付任务没有派工（D7）：手动重试只是回到待领，不产生"第 N 次派工"提醒。
    if (ledger.getTask(e.task_id ?? '')?.contract.kind === 'delivery') return
    const requestedBy =
      e.payload.requested_by ??
      (e.actor === 'user' || e.actor === 'supervisor' ? e.actor : undefined)
    if (!requestedBy) return
    const task = ledger.getTask(e.task_id ?? '')
    if (!task) return
    const history = ledger.taskEvents(task.id).filter((event) => event.seq < e.seq)
    const previous = foldTaskAttempts(task, history).at(-1)
    const started = previous
      ? history.findLast(
          (event) => event.type === 'task.started' && event.payload.attempt === previous.attempt,
        )
      : undefined
    const priorEvents = started ? history.filter((event) => event.seq >= started.seq) : []
    const blocked = priorEvents.findLast((event) => event.type === 'task.blocked')
    const failed = priorEvents.findLast((event) => event.type === 'task.failed')
    const lines = [
      `第 ${(previous?.attempt ?? 0) + 1} 次派工：已重新排队，尚未开始`,
      `发起者：${requestedBy}`,
      previous
        ? `上次派工：第 ${previous.attempt} 次；结束事实：${previous.reason ?? '未记录'}`
        : '上次派工：未记录',
      `重试理由：${clipText(e.payload.retry_reason ?? e.payload.note ?? '未提供', 1000)}`,
    ]
    // retry 结束事实不能覆盖原先的崩溃、目录丢失或失败说明。
    if (blocked?.type === 'task.blocked') {
      lines.push(
        `上次卡住：${blocked.payload.reason}（${REASON_LABEL[blocked.payload.reason]}）；${clipText(blocked.payload.message, 800)}`,
      )
    }
    if (failed?.type === 'task.failed') {
      lines.push(
        `上次失败：${clipText([failed.payload.result?.summary, failed.payload.message].filter(Boolean).join('；'), 800)}`,
      )
    }
    if (previous?.last_report) lines.push(`上次上报：${clipText(previous.last_report, 800)}`)
    write({
      type: 'inbox.item_created',
      task_id: task.id,
      workspace: task.workspace,
      payload: {
        item_id: retryItemId(e.seq),
        source: 'task_retry',
        source_ref: task.id,
        source_seq: e.seq,
        reason: requestedBy,
        level: resolveInboxLevel(config(), {
          source: 'task_retry',
          reason: requestedBy,
          workspace: task.workspace,
        }),
        title: clipText(`任务 ${task.id} 被重试`, INBOX_TITLE_MAX),
        body: clipText(lines.join('\n'), INBOX_BODY_MAX),
        actions: [],
      },
    })
  }

  /** 终态结束此前重试通知的生命周期；后续重试不能被旧终态关闭。 */
  function closeRetryDrafts(
    task: TaskView,
    e: LedgerEvent,
    reason: InboxCloseReason,
  ): EventInput[] {
    return ledger
      .listInboxItems({ task_id: task.id, source: 'task_retry', state: 'open', limit: 1000 })
      .filter((item) => Number(item.id.slice('retry.'.length)) < e.seq)
      .map((item) => ({
        type: 'inbox.item_closed',
        task_id: task.id,
        workspace: task.workspace,
        payload: {
          item_id: item.id,
          reason,
          note: `任务进入 ${e.type.slice('task.'.length)} 终态，自动关闭重试通知`,
          cause_seq: e.seq,
          cause_actor: e.actor,
        },
      }))
  }

  function onTaskLeft(e: LedgerEvent, reason: InboxCloseReason) {
    const task = ledger.getTask(e.task_id ?? '')
    if (!task) return
    // 因回复而恢复：关闭原因归到回复者（例如在终端答复的 user），渠道据此显示来源。
    const replyId =
      e.type === 'task.unblocked' || e.type === 'task.requeued_with_reply'
        ? e.payload.reply_id
        : undefined
    const by = replyId === undefined ? undefined : ledger.getReply(replyId)?.by
    const reply =
      replyId === undefined
        ? undefined
        : ledger
            .taskEvents(task.id)
            .find((event) => event.type === 'task.replied' && event.payload.reply_id === replyId)
    const via = reply?.type === 'task.replied' ? reply.payload.via : undefined
    write(
      ...closeTaskDrafts(task, reason, {
        seq: e.seq,
        actor: by ?? e.actor,
        ...(e.type === 'task.done' && e.payload.result.completed_via === 'existing_pr'
          ? {
              note: clipText(
                `依据本任务已有 PR 判定完成：${e.payload.result.prs?.join('、')}；原卡住条目自动关闭，审查与合并资格仍须核对。`,
                1000,
              ),
            }
          : {}),
        // supervisor 代回复不是收件箱渠道：关闭记录只留 cause_actor（supervisor），不写 via。
        ...(via && via !== 'supervisor' ? { via } : {}),
      }),
      ...(e.type === 'task.done' ||
      e.type === 'task.accepted' ||
      e.type === 'task.failed' ||
      e.type === 'task.cancelled'
        ? closeRetryDrafts(task, e, reason)
        : []),
    )
  }

  /**
   * `policy.decided`（策略引擎 2.2）：auto-report 档位生成 Digest 条目，正文为请求的工具与命令。
   * 其他档位：auto 不打扰用户；需要用户的档位由随后的 `task.blocked(awaiting_approval)` 开条目。
   */
  function onPolicyDecided(e: EventOf<'policy.decided'>) {
    const p = e.payload
    if (p.level !== 'auto-report') return
    // policy.decided 是任务事件，信封必带 workspace 与 task_id。
    const ws = e.workspace as string
    const actions = p.request.actions.filter((a) => !a.startsWith('tool:'))
    const shown = actions.length > 0 ? actions : p.request.actions
    write({
      type: 'inbox.item_created',
      task_id: e.task_id as string,
      workspace: ws,
      payload: {
        item_id: policyItemId(e.seq),
        level: resolveInboxLevel(config(), { source: 'policy', workspace: ws }),
        source: 'policy',
        source_ref: String(e.seq),
        title: clipText(
          `[${ws}] 策略自动放行：${shown.join('、') || p.request.tool}`,
          INBOX_TITLE_MAX,
        ),
        body: clipText(
          [`任务 ${e.task_id}`, `工具 ${p.request.tool}`, p.request.command]
            .filter((x): x is string => typeof x === 'string' && x.length > 0)
            .join('\n'),
          INBOX_BODY_MAX,
        ),
        source_seq: e.seq,
      },
    })
  }

  /** 策略变化作为独立通知保留；不改变任务状态或取消任务。 */
  function onTaskPolicyChanged(e: EventOf<'task.policy_changed'>) {
    const ws = e.workspace as string
    write({
      type: 'inbox.item_created',
      task_id: e.task_id as string,
      workspace: ws,
      payload: {
        item_id: `policychg.${e.seq}`,
        level: 'decide',
        source: 'policy',
        source_ref: String(e.seq),
        source_seq: e.seq,
        title: clipText(`[${ws}] 任务授权策略已变化：${e.task_id}`, INBOX_TITLE_MAX),
        body: clipText(
          `${e.payload.note ? `${e.payload.note}\n\n` : ''}策略变化事件 #${e.payload.policy_seq}；任务 ${e.task_id} 依赖的规则已删除或修改：${e.payload.rules.join('、')}。任务继续保留。`,
          INBOX_BODY_MAX,
        ),
      },
    })
  }

  /**
   * 代回复委托（D15）：委托开始时条目标题标"supervisor 处理中"；委托结束（转交）时恢复标题，
   * 由 supervisor、超时或唤醒问题转交的在正文末尾注明原因（转交说明来自 supervisor，只给用户看）。
   * 按目标内容比较后再写，重放同一事件不会重复修改。
   */
  function onDelegation(e: EventOf<'task.reply_delegated'> | EventOf<'task.reply_escalated'>) {
    const task = ledger.getTask(e.task_id ?? '')
    if (!task) return
    const blockSeq = e.payload.block_seq
    const item = ledger.getInboxItem(blockedItemId(blockSeq))
    if (item?.state !== 'open') return
    const blocked = ledger.taskEvents(task.id).find((x) => x.seq === blockSeq)
    if (blocked?.type !== 'task.blocked') return
    const base = blockedTitle(task, blocked.payload.reason)
    let title = base
    let body = item.body
    if (e.type === 'task.reply_delegated') {
      title = delegatedNow(task, blockSeq) ? delegatedTitle(base) : base
    } else if (e.payload.reason === 'observe') {
      // observe（D10）：附上 supervisor 会怎么做；判断只在用户可见的条目里，不送达 worker。
      const observed = ledger
        .eventsByPayload('task.reply_observed', 'task_id', task.id)
        .findLast(
          (x) =>
            x.type === 'task.reply_observed' && x.payload.block_seq === blockSeq && x.seq < e.seq,
        )
      const line =
        observed?.type === 'task.reply_observed'
          ? observeLine(observed.payload)
          : `${OBSERVE_LINE_PREFIX}（判断记录缺失）`
      const original = blockedBody(
        blockedText(blocked.payload, task.contract.kind),
        blocked.payload.tail,
      )
      body = clipText(`${line}\n\n${original}`, INBOX_BODY_MAX)
    } else if (e.payload.reason !== 'user_replied' && e.payload.reason !== 'user_dismissed') {
      const line = clipText(
        `supervisor 未代为处理，已转交给你：${ESCALATION_LABEL[e.payload.reason]}${
          e.payload.note ? `（${e.payload.note}）` : ''
        }`,
        600,
      )
      const original = blockedBody(
        blockedText(blocked.payload, task.contract.kind),
        blocked.payload.tail,
      )
      body = clipText(`${line}\n\n${original}`, INBOX_BODY_MAX)
    }
    if (title === item.title && body === item.body) return
    write({
      type: 'inbox.item_updated',
      task_id: task.id,
      workspace: task.workspace,
      payload: {
        item_id: item.id,
        ...(title === item.title ? {} : { title }),
        ...(body === item.body ? {} : { body }),
      },
    })
  }

  /** 委托隐式结束（请求取消或当前回复拒收）：去掉"supervisor 处理中"。 */
  function restoreDelegatedTitle(taskId: string) {
    const task = ledger.getTask(taskId)
    if (task?.status !== 'blocked') return
    const blocked = latestBlocked(task.id)
    if (!blocked) return
    const item = ledger.getInboxItem(blockedItemId(blocked.seq))
    if (item?.state !== 'open' || !item.title.startsWith(DELEGATED_TITLE_PREFIX)) return
    write({
      type: 'inbox.item_updated',
      task_id: task.id,
      workspace: task.workspace,
      payload: { item_id: item.id, title: blockedTitle(task, blocked.payload.reason) },
    })
  }

  /**
   * 换手（add-role-claims D11）：关闭这张任务此前的卡住、提问与到期条目。丢弃待送达的回复不等于关条目，
   * 所以按换手事件关。接管与转给之后任务在进行中，放回待领之后任务在待领。
   */
  function onHandedOff(e: EventOf<'task.handed_off'>) {
    const task = ledger.getTask(e.task_id ?? '')
    if (!task) return
    write(
      ...closeTaskDrafts(task, e.payload.mode === 'release' ? 'task_queued' : 'task_running', {
        seq: e.seq,
        actor: e.actor,
        note: '任务已换手，这条提醒自动关闭',
      }),
    )
  }

  /** 试单结束（含重跑、删除角色时的取代，D13）：关闭试单里的提问条目。 */
  function onTrialFinished(e: EventOf<'task.trial_finished'>) {
    const task = ledger.getTask(e.task_id ?? '')
    if (!task) return
    const p = e.payload
    const reason: InboxCloseReason =
      p.reason === 'superseded'
        ? 'superseded'
        : p.part === 'main' && p.passed
          ? 'task_done'
          : 'task_cancelled'
    write(
      ...closeTaskDrafts(task, reason, {
        seq: e.seq,
        actor: e.actor,
        note:
          p.reason === 'superseded'
            ? '试单被重跑或随角色删除而结束，这条提醒自动关闭'
            : '试单已结束，这条提醒自动关闭',
      }),
    )
  }

  /** 没人来领条目的创建草稿；源事件对应的入队事件或叫醒计划找不到时为 null（账本校验保证不会发生）。 */
  function pickDraft(task: TaskView, e: EventOf<'task.pickup_overdue'>): EventInput | null {
    const queued = ledger.taskEvents(task.id).find((x) => x.seq === e.payload.queued_seq)
    const plan = queued === undefined ? null : wakePlanOf(queued)
    if (queued === undefined || plan === null) return null
    return {
      type: 'inbox.item_created',
      task_id: task.id,
      workspace: task.workspace,
      payload: {
        item_id: pickItemId(e.seq),
        level: resolveInboxLevel(config(), { source: 'pick', workspace: task.workspace }),
        source: 'pick',
        source_ref: task.id,
        title: pickTitle(task.contract.goal),
        body: pickBody({
          task_id: task.id,
          role: e.payload.role,
          queued_at: queued.ts,
          overdue_at: e.ts,
          pickup_minutes: plan.pickup_minutes,
        }),
        // 换手、自己领、取消都在任务页做：条目上没有回复动作。
        actions: [],
        source_seq: e.seq,
      },
    }
  }

  /**
   * 当前轮（投影 `pickup_overdue_seq` 等于这条事件、任务仍待领）还没有条目时开一条；条目已存在
   * （包括已被忽略而关闭的）不再开。试单不开（账本也不让试单写这种事件）。
   */
  function openPick(e: EventOf<'task.pickup_overdue'>) {
    const task = ledger.getTask(e.task_id ?? '')
    if (task?.status !== 'queued' || isTrialTask(task)) return
    if (ledger.pickupOverdueRounds(task.id)[0]?.seq !== e.seq) return
    if (ledger.getInboxItem(pickItemId(e.seq))) return
    const draft = pickDraft(task, e)
    if (draft) write(draft)
  }

  function closePickDraft(
    item: { id: string; task_id: string | null; workspace: string | null },
    reason: InboxCloseReason,
    cause: LedgerEvent,
  ): EventInput {
    return {
      type: 'inbox.item_closed',
      ...(item.task_id === null ? {} : { task_id: item.task_id }),
      ...(item.workspace === null ? {} : { workspace: item.workspace }),
      payload: {
        item_id: item.id,
        reason,
        note: PICK_CLOSE_NOTE[reason] ?? '任务已经结束，这条提醒自动关闭',
        cause_seq: cause.seq,
        cause_actor: cause.actor,
      },
    }
  }

  /**
   * 按轮次关闭这张任务上开着的没人来领条目（D15）：每条都取源事件之后、序号不超过 `upTo` 的
   * 第一条结束这一轮的事件，原因、`cause_seq`、`cause_actor`、说明都按它写。实时处理与启动补偿共用：
   * 启动时从游标之后补处理，游标可能停在两条结束事件之间，按当前事件关会记错原因。
   * 只在有待关条目时读这张任务的历史，一张任务读一次；没找到结束事件的不动。
   */
  function closePickRounds(
    taskId: string,
    items: readonly InboxItemView[],
    upTo = Number.POSITIVE_INFINITY,
  ) {
    const pending = items.filter((item) => pickSourceSeq(item.id) < upTo)
    if (pending.length === 0) return
    const events = ledger.taskEvents(taskId)
    const drafts: EventInput[] = []
    for (const item of pending) {
      const seq = pickSourceSeq(item.id)
      if (!Number.isFinite(seq)) continue
      for (const e of events) {
        if (e.seq <= seq) continue
        if (e.seq > upTo) break
        const reason = pickRoundEndReason(e)
        if (reason === null) continue
        drafts.push(closePickDraft(item, reason, e))
        break
      }
    }
    write(...drafts)
  }

  /** 这张任务上开着的没人来领条目（不截断）。 */
  const openPicks = (taskId?: string) =>
    ledger.listInboxItems({
      ...(taskId === undefined ? {} : { task_id: taskId }),
      source: 'pick',
      state: 'open',
      limit: -1,
    })

  /**
   * 没人来领条目的重启补偿（D15，按轮次判断，不只看任务最新状态）：
   * - 当前轮（投影 `pickup_overdue_seq` 记着的、任务仍待领）：缺失就补开；已关闭的不复活；
   * - 其余开着的是旧轮：按这一轮之后这张任务上第一条结束这一轮的事件补关；缺失的旧轮条目不补建。
   */
  function reconcilePicks() {
    const current = new Map<string, number>()
    for (const round of ledger.pickupOverdueRounds()) {
      current.set(round.task_id, round.seq)
      if (ledger.getInboxItem(pickItemId(round.seq))) continue
      const e = ledger.taskEvents(round.task_id).find((x) => x.seq === round.seq)
      if (e?.type === 'task.pickup_overdue') openPick(e)
    }
    const stale = new Map<string, InboxItemView[]>()
    for (const item of openPicks()) {
      if (item.task_id === null) continue
      if (current.get(item.task_id) === pickSourceSeq(item.id)) continue
      stale.set(item.task_id, [...(stale.get(item.task_id) ?? []), item])
    }
    for (const [taskId, items] of stale) closePickRounds(taskId, items)
  }

  function handle(e: LedgerEvent) {
    if (e.seq <= done) return
    try {
      if (pickRoundEndReason(e) !== null && e.task_id !== undefined) {
        closePickRounds(e.task_id, openPicks(e.task_id), e.seq)
      }
      if (e.type === 'task.pickup_overdue') openPick(e)
      else if (e.type === 'task.blocked') onBlocked(e)
      else if (e.type === 'task.claim_expired') onClaimExpired(e)
      else if (e.type === 'task.handed_off') onHandedOff(e)
      else if (e.type === 'task.trial_finished') onTrialFinished(e)
      else if (e.type === 'task.auto_closed') {
        // 审查任务交了就结束或被取代（D15）：关掉它的提问、卡住、到期等条目。
        onTaskLeft(e, e.payload.reason === 'review_submitted' ? 'task_done' : 'superseded')
      } else if (e.type === 'task.reply_dropped') onReplyDropped(e)
      else if (e.type === 'task.out_of_band') onOutOfBand(e)
      else if (e.type === 'policy.decided') onPolicyDecided(e)
      else if (e.type === 'task.policy_changed') onTaskPolicyChanged(e)
      else if (e.type === 'task.reply_delegated' || e.type === 'task.reply_escalated') {
        onDelegation(e)
      } else if (e.type === 'task.cancel_requested') restoreDelegatedTitle(e.task_id ?? '')
      else {
        const reason = CLOSING[e.type]
        if (reason !== undefined) onTaskLeft(e, reason)
        if (e.type === 'task.requeued') onRetry(e)
      }
    } catch (err) {
      o.logger?.warn('收件箱反应器处理事件失败', { seq: e.seq, type: e.type, error: String(err) })
    }
    done = e.seq
  }

  function saveCursor() {
    if (!o.cursorPath || done <= savedCursor) return
    try {
      mkdirSync(dirname(o.cursorPath), { recursive: true })
      const tmp = `${o.cursorPath}.tmp`
      writeFileSync(tmp, `${JSON.stringify({ seq: done })}\n`)
      renameSync(tmp, o.cursorPath)
      savedCursor = done
    } catch (err) {
      o.logger?.warn('收件箱游标保存失败', String(err))
    }
  }

  function drain() {
    while (queue.length > 0 && !stopped) {
      const e = queue.shift() as LedgerEvent
      handle(e)
    }
    if (needsReconcile && !stopped) reconcile()
    saveCursor()
  }

  function kick() {
    if (scheduled) return
    scheduled = Promise.resolve().then(() => {
      scheduled = null
      drain()
    })
  }

  function readCursor(): number {
    if (!o.cursorPath) return 0
    try {
      const seq = (JSON.parse(readFileSync(o.cursorPath, 'utf8')) as { seq?: unknown }).seq
      // 账本被换成更短的（例如从备份恢复）时，文件里的游标作废。
      return typeof seq === 'number' && Number.isInteger(seq) && seq <= ledger.seq() ? seq : 0
    } catch {
      return 0
    }
  }

  /**
   * 续跑与写入失败后的兜底核对：
   * - 未关闭的任务条目，若任务已不再因该事件卡住，按任务当前状态关闭；
   * - 仍处于 blocked、最近一次卡住（或领取到期）还没有对应条目的任务，补开条目。条目已存在（包括已被
   *   用户忽略而关闭的）就不动：同一次卡住只开一次；到期之前的提问条目不会因到期而补开或复活。
   * - 带外、拒收与主动重试通知扫描源事件补齐；重试通知在其后的任务终态自动关闭。
   */
  function reconcile() {
    needsReconcile = false
    for (const kind of ['approval_outside_raindown', 'session_removed', 'mds_reset']) {
      for (const event of ledger.eventsByPayload('task.out_of_band', 'kind', kind)) {
        if (event.type === 'task.out_of_band') onOutOfBand(event)
      }
    }
    for (const event of ledger.eventsByPayload('task.reply_dropped', 'reason', 'round_closed')) {
      if (event.type === 'task.reply_dropped') onReplyDropped(event)
    }
    for (const event of ledger.eventsByPayload('task.requeued', 'reason', 'manual')) {
      if (event.type === 'task.requeued') onRetry(event)
    }
    reconcilePicks()
    for (const task of ledger.listTasks({ status: 'blocked', limit: 100_000 })) {
      const e = latestHold(task.id)
      if (e === null || ledger.getInboxItem(holdItemId(e))) continue
      openHold(task, e)
    }
    for (const item of ledger.listInboxItems({ source: 'task', state: 'open', limit: 10_000 })) {
      if (item.task_id === null) continue
      const task = ledger.getTask(item.task_id)
      if (!task) continue
      const latest = latestHold(task.id)
      if (task.status === 'blocked' && latest !== null) {
        if (item.id === holdItemId(latest)) continue
        // 最近一次卡住的条目还没开：由上面的补开与关闭一起原子写入，这里不单独关闭。
        if (!ledger.getInboxItem(holdItemId(latest))) continue
      }
      write({
        type: 'inbox.item_closed',
        task_id: task.id,
        workspace: task.workspace,
        payload: {
          item_id: item.id,
          reason: STATUS_CLOSE[task.status],
          ...(task.status === 'done' && task.result?.completed_via === 'existing_pr'
            ? {
                note: clipText(
                  `依据本任务已有 PR 判定完成：${task.result.prs?.join('、')}；原卡住条目自动关闭，审查与合并资格仍须核对。`,
                  1000,
                ),
              }
            : {}),
        },
      })
    }
    // 游标可能已越过终态，通知也可能在补齐历史时才创建，因此按源 seq 再核对一次。
    for (const item of ledger.listInboxItems({
      source: 'task_retry',
      state: 'open',
      limit: 10_000,
    })) {
      if (item.task_id === null) continue
      const task = ledger.getTask(item.task_id)
      if (!task) continue
      const sourceSeq = Number(item.id.slice('retry.'.length))
      const ended = ledger
        .taskEvents(task.id)
        .find(
          (event) =>
            event.seq > sourceSeq &&
            (event.type === 'task.done' ||
              event.type === 'task.accepted' ||
              event.type === 'task.failed' ||
              event.type === 'task.cancelled'),
        )
      const reason = ended ? CLOSING[ended.type] : undefined
      if (ended && reason !== undefined) write(...closeRetryDrafts(task, ended, reason))
    }
    // 这里的写入再失败时 needsReconcile 重新置位：下一轮 drain（有新事件时）或下次启动再试，不在此循环重试。
  }

  return {
    start() {
      if (unsubscribe || stopped) return
      unsubscribe = ledger.subscribe((e) => {
        if (stopped) return
        queue.push(e)
        kick()
      })
      const from = Math.max(readCursor(), ledger.inboxCursor())
      done = from
      savedCursor = from
      for (let after = from; ; ) {
        const batch = ledger.eventsAfter(after, {}, 1000)
        if (batch.length === 0) break
        for (const e of batch) handle(e)
        after = batch[batch.length - 1]?.seq ?? after
      }
      reconcile()
      saveCursor()
    },
    stop() {
      if (stopped) return
      drain()
      stopped = true
      unsubscribe?.()
      unsubscribe = undefined
    },
    async idle() {
      while (scheduled) await scheduled
    },
    processed: () => done,
    handle,
    reconcile,
  }
}

/** observe 模式下条目正文第一段的前缀（D10）；渠道渲染据此附上这一行。 */
export const OBSERVE_LINE_PREFIX = '【observe】supervisor 会：'

const OBSERVE_DECISION_LABEL = {
  approve: '批准',
  deny: '拒绝',
  answer: '回答',
  escalate: '转交给你',
} as const

/**
 * 只给本人看的条目（add-decision-outcomes D8）：成效来源（`oc.`、`ocx.`）的条目，本人以外的身份
 * 列表里没有、操作时按不存在处理。
 */
export const ownerOnlyInboxItem = (item: Pick<InboxItemView, 'source'>): boolean =>
  item.source === 'outcome'

/**
 * 去掉条目正文里只给本人看的部分，本人以外的调用方（降级身份、任务绑定、supervisor 唤醒）读收件箱时用：
 * - 开头的 observe 行（D10）：只看到条目标题与原卡住说明；
 * - 日报条目末尾的成效一段（add-decision-outcomes D8）。
 */
export function stripOwnerOnly(body: string, report: boolean): string {
  let out = body
  if (out.startsWith(OBSERVE_LINE_PREFIX)) {
    const cut = out.indexOf('\n\n')
    out = cut === -1 ? '' : out.slice(cut + 2)
  }
  return report ? withoutReportOutcomes(out) : out
}

/** "【observe】supervisor 会：批准（理由）"——一行，最多 600 字符。 */
export function observeLine(p: {
  decision: keyof typeof OBSERVE_DECISION_LABEL
  text?: string | undefined
  reason: string
}): string {
  const flat = (s: string) => s.replace(/\s+/g, ' ').trim()
  const answer = p.decision === 'answer' && p.text ? `「${flat(p.text)}」` : ''
  return clipText(
    `${OBSERVE_LINE_PREFIX}${OBSERVE_DECISION_LABEL[p.decision]}${answer}（${flat(p.reason)}）`,
    600,
  )
}

/** 委托给 supervisor 期间的条目标题前缀（D15 "supervisor 处理中"）。 */
export const DELEGATED_TITLE_PREFIX = '【supervisor 处理中】'
const delegatedTitle = (title: string) =>
  clipText(`${DELEGATED_TITLE_PREFIX}${title}`, INBOX_TITLE_MAX)

const ESCALATION_LABEL: Record<ReplyEscalationReason, string> = {
  supervisor: 'supervisor 判断需要你来决定',
  timeout: 'supervisor 超时未回复',
  policy_changed: '代批依据的策略规则已删除或修改',
  wake_unavailable: 'supervisor 无法开始处理',
  wake_failed: 'supervisor 处理失败',
  wake_ended: 'supervisor 结束时没有回复',
  user_dismissed: '你忽略了该条目',
  user_replied: '你已回复',
  observe: '该项处于 observe 模式，supervisor 的判断只记录、未送达',
  config_unavailable: '回复时无法读取 workspace 配置，supervisor 的判断未送达',
}

/** 试单里的条目标题前缀（add-role-claims D13）：一眼和正常任务的提醒分开。 */
export const TRIAL_TITLE_PREFIX = '【试单】'

function blockedTitle(task: TaskView, reason: BlockedReason): string {
  const goal = task.contract.goal.split('\n')[0] ?? ''
  const mark = isTrialTask(task) ? TRIAL_TITLE_PREFIX : ''
  return clipText(`${mark}[${task.workspace}] ${REASON_LABEL[reason]}：${goal}`, INBOX_TITLE_MAX)
}
