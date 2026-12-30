import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  type ApprovalRequest,
  awaitOverdueText,
  type BlockedReason,
  clipText,
  type EventOf,
  flowPersonTag,
  IMPORTANT_ACT_TEXT,
  INBOX_BODY_MAX,
  INBOX_TITLE_MAX,
  type InboxCloseReason,
  type InboxItemView,
  type InboxVia,
  inspectPrincipalsDir,
  isChatEventType,
  isFlowEventType,
  type LedgerEvent,
  PRINCIPAL_FILE_MAX_BYTES,
  parseRoleActor,
  parseYaml,
  principalFile,
  principalId,
  readRegularFile,
  type TaskStatus,
  type TaskView,
  wakePlanOf,
  withoutReportOutcomes,
} from '@raindown/core'
import { chatItemId } from '../chat/expiry.ts'
import { type AwaitAdvice, awaitAdvice } from '../delivery/claim-again.ts'
import { flowBasisOf } from '../flows/basis.ts'
import { MISSED_REF } from '../flows/missed.ts'
import type { FlowRuntime } from '../flows/service.ts'
import { approvalsOf, waitingApproval } from '../ledger/approvals.ts'
import type { EventInput, LedgerStore } from '../ledger/store.ts'
import type { HubLogger } from '../server/maintenance.ts'
import { blockedText } from './blocked.ts'
import { inboxItemCreated } from './item.ts'
import { BLOCKED_LABEL, localMinute } from './words.ts'

/**
 * 收件箱反应器（add-m1-inbox design D1；inbox spec "条目来源""默认分级""自动关闭"）。
 *
 * 订阅账本事件，把底层事件转换成收件箱事件：
 * - `task.blocked` → 开条目（按卡住原因与 `config/inbox.yaml` 分级）；
 * - `task.claim_expired` → 开一条"领取到期"条目（没有回复动作；试单不开，add-role-claims D10）；
 * - `task.unblocked`、`task.requeued`、换手、试单结束、终态 → 关闭该任务未关闭的条目（换手连提问一起关）；
 * - `task.pickup_overdue` → 开一条"没人来领"条目，带 `claim_id` 的是"没来取"（add-bot-connect D16）（`pick` 来源，没有回复动作，add-bot-access D15），
 *   这一轮结束（领走或转手、取消、再次入队）时按序号关闭；其他来源的条目不受它影响；
 * - 工作流停下、轮到使用者看（add-flows 4.9），自己开始的和预期不同、没有结果、没开成（add-playbook-flows F5、F6）→ 各开一条，没有任务编号；
 *   该有哪几条由工作流给，这里只补开和关闭。
 *
 * **幂等**：条目 id 由源事件确定（`blk.<seq>`、`exp.<seq>`、`pick.<seq>`），账本拒绝重复创建（`duplicate_item`）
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
  logger?: Pick<HubLogger, 'warn'>
  /** 续跑游标文件（`state/inbox-reactor.json`）；缺省不持久化，只靠账本推导。 */
  cursorPath?: string
  /** 写入收件箱事件的操作者，默认 `hub`。 */
  actor?: string
  /** 工作流此刻该有的条目；不给就不产生这一种。 */
  flows?: Pick<FlowRuntime, 'inbox' | 'unexpected' | 'missed'>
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
  /** 定时清扫里、工作流推进之后：设置坏了又修好时账本里没有新事件，停着的提醒照此刻改过来（add-flows D11）。 */
  syncFlows(): void
}

const CLOSING: Partial<Record<LedgerEvent['type'], InboxCloseReason>> = {
  'task.unblocked': 'task_running',
  'task.requeued': 'task_queued',
  // 交付任务的签收（D7）与其他终态一样关闭条目与提醒；自动完成也是（只关旧的，不开新的）。
  'task.accepted': 'task_done',
  'task.auto_accepted': 'task_done',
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
/** 没人来领、没来取条目：`pick.<task.pickup_overdue 的 seq>`，同一轮只有一条（add-bot-access D15）。 */
export const pickItemId = (seq: number) => `pick.${seq}`
const PICK_PREFIX = 'pick.'
/** 没人来领条目的源事件 seq；不是这种条目时为 NaN。 */
const pickSourceSeq = (itemId: string) =>
  itemId.startsWith(PICK_PREFIX) ? Number(itemId.slice(PICK_PREFIX.length)) : Number.NaN

/**
 * 结束"没人来领"这一轮的事件对应的关闭原因（D15）；不结束这一轮的事件为 null。
 * 没人来领的一轮从入队开始、到任务第一次改状态为止；没来取的从回答、退回、转给开始，到角色来取或续报为止：变成进行中（领取、接管、转给）→ `task_running`；
 * 取消 → `task_cancelled`；再次入队（重试、放回待领）→ `superseded`。待领任务不会直接到其他状态，
 * 其余改状态的事件按去向给出原因，只为不漏。
 */
export function pickRoundEndReason(e: LedgerEvent): InboxCloseReason | null {
  switch (e.type) {
    case 'task.claimed':
    // 等它来取的，角色重新领取了；用原编号直接接着报的看那次上报。
    case 'task.reclaimed':
    case 'task.unblocked':
    case 'task.returned':
    case 'task.submitted':
      return 'task_running'
    case 'task.handed_off':
      return e.payload.mode === 'release' ? 'superseded' : 'task_running'
    case 'task.requeued':
      return 'superseded'
    case 'task.cancelled':
      return 'task_cancelled'
    case 'task.accepted':
    case 'task.auto_accepted':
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

/** 没来取的条目在角色来取、续报或转手之后的说明（add-bot-connect D16）。 */
const AWAIT_CLOSE_NOTE = '任务已经有人在做，这条提醒自动关闭'
const PICK_CLOSE_NOTE: Partial<Record<InboxCloseReason, string>> = {
  task_running: '任务已经有人接手，这条提醒自动关闭',
  task_cancelled: '任务已取消，这条提醒自动关闭',
  superseded: '任务回到待领、重新开始等待，这条提醒自动关闭',
}

/** 没人来领、没来取条目的标题：发生了什么，加目标第一行的前 60 个字。 */
export function pickTitle(goal: string, what = '没人来领'): string {
  const chars = Array.from(goal.split('\n')[0] ?? '')
  const head = chars.length > 60 ? `${chars.slice(0, 60).join('')}…` : chars.join('')
  return clipText(`${what}：${head}`, INBOX_TITLE_MAX)
}

/** 工作流的任务只能在那次运行里处理：提醒里写谁（名字带标识）、去哪。 */
interface FlowReminder {
  name: string
  run_id: string
}
/** 和运行页的说法一致：没交的几种，能点的都是这两样。 */
const FLOW_WAYS = '你可以到那次运行里换人；少这一份也够往下做的，也可以不要它。'
const flowLink = (flow: FlowReminder | undefined) =>
  flow === undefined ? [] : [`去处理：/ui/runs/${flow.run_id}`]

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
  flow?: FlowReminder | undefined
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
      `这张任务指给了${p.flow ? ` ${p.flow.name}` : `角色 ${p.role}`}，从 ${localMinute(p.queued_at)} 进入待领时起等了 ${waited} 分钟${planned}，一直没人来领。`,
      // 等待期间角色可能已被删除或撤掉凭据，这里不读角色文件，所以只说"如果还在、还有权限"。
      '任务仍在待领；这个角色如果还在、还有权限，之后来领照样能领。',
      p.flow ? FLOW_WAYS : '你可以在任务页转给别的角色、点“领取”自己接手，或者取消。',
      `想调整它怎么收通知、等多久，去角色页：/ui/roles/${encodeURIComponent(p.role)}`,
      p.flow
        ? '有人来领、换了人或者不要这一份之后，这条提醒会自动关闭。'
        : '有人接手、任务取消或重新放回待领之后，这条提醒会自动关闭。',
      ...flowLink(p.flow),
    ].join('\n'),
    INBOX_BODY_MAX,
  )
}

/** 使用者做完了什么、在等它来取，正文开头用；和 `awaitOverdueText` 一样按这一轮的事件写。 */
const AWAIT_STARTED: Readonly<Record<string, string>> = {
  'task.unblocked': '回答了它的提问',
  'task.returned': '退回了它交的结果',
  'task.handed_off': '把这张任务转给了它',
}

/**
 * 没来取条目的正文（add-bot-connect D16）：哪个角色、等了多久、现在要不要使用者做什么。旧 bot 看到回答后可能直接
 * 接着做，不会重新领取：旧领取编号还能交的，先说"已经在做就不用管"；交不了的，说它要重新领取（`awaitAdvice`）。
 */
export function awaitBody(p: {
  role: string
  started: string
  /** 是中枢退回的（规范没做到），不是使用者。 */
  by_hub: boolean
  since: string
  advice: AwaitAdvice
  overdue_at: string
  flow?: FlowReminder | undefined
}): string {
  const waited = Math.floor((Date.parse(p.overdue_at) - Date.parse(p.since)) / 60_000)
  const began = p.by_hub
    ? `${localMinute(p.since)}，它交的结果有规范没做到，自动退回了`
    : `你在 ${localMinute(p.since)} ${AWAIT_STARTED[p.started] ?? '处理了这张任务'}`
  return clipText(
    [
      '来源：没来取',
      `${began}，${p.flow ? `${p.flow.name} ` : `角色 ${p.role} `}等了 ${waited} 分钟还没来取。`,
      p.advice,
      p.flow ? `不想等的话，${FLOW_WAYS}` : '不想等的话，可以在任务页转给别的角色，或者自己接管。',
      `想调整它怎么收通知、等多久，去角色页：/ui/roles/${encodeURIComponent(p.role)}`,
      ...flowLink(p.flow),
    ].join('\n'),
    INBOX_BODY_MAX,
  )
}

/** 任务卡住类条目（提问等卡住、领取到期）的源事件 seq；其他条目返回 NaN。 */
export function holdSourceSeq(itemId: string): number {
  if (itemId.startsWith('blk.') || itemId.startsWith('exp.')) return Number(itemId.slice(4))
  return Number.NaN
}

/** 让任务停下来等人的事件：卡住或领取到期。 */
type HoldEvent = EventOf<'task.blocked'> | EventOf<'task.claim_expired'>
const holdItemId = (e: HoldEvent) =>
  e.type === 'task.blocked' ? blockedItemId(e.seq) : expiredItemId(e.seq)

const isTrialTask = (task: TaskView) => task.contract.trial !== undefined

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

/** 等点头条目的正文（add-conversation D11）：谁要做什么、对象、细节，到哪里点。 */
export function approvalBody(p: {
  actor: string
  name: string | null
  approval: ApprovalRequest
  message: string
}): string {
  // 只有角色申请得了点头。
  const roleId = parseRoleActor(p.actor) ?? ''
  const who = p.name === null ? `角色 ${roleId} ` : `角色「${p.name}」`
  const { action, target, detail } = p.approval
  return [
    `${who}要${IMPORTANT_ACT_TEXT[action]}：${target}`,
    detail,
    p.message,
    '到任务页点“同意”或“不同意”，点过它才会动手。',
  ].join('\n')
}

/** 说的是不是同一件事：第一行“来源：…”不比，叫法改了不去动已经写下的条目。 */
const sameWords = (a: string, b: string): boolean =>
  a.replace(/^来源：.*\n/, '') === b.replace(/^来源：.*\n/, '')

/** 领取到期条目的正文：谁领的、何时领、何时到期，以及使用者可以怎么处理（D10）。 */
export function expiredBody(p: {
  claimant: string
  name: string | null
  claimed_at: string | null
  due_at: string
  flow?: FlowReminder | undefined
}): string {
  const roleId = parseRoleActor(p.claimant)
  const who = p.flow
    ? `${p.flow.name} `
    : roleId === null
      ? p.claimant
      : p.name === null
        ? `角色 ${roleId} `
        : `角色「${p.name}」`
  return clipText(
    [
      '来源：领取到期',
      `${who}领了这个任务，到截止时间还没交结果。${p.flow ? '它再交也不收了，要你安排。' : '任务已经停下来等你安排，不会自动交给别人。'}`,
      ...(p.claimed_at === null ? [] : [`领取时间：${localMinute(p.claimed_at)}`]),
      `截止时间：${localMinute(p.due_at)}`,
      p.flow
        ? FLOW_WAYS
        : '你可以自己接管接着做，转给别的角色，或者放回待领让能领的角色重新领；不需要了也可以取消任务。',
      '处理之后这条提醒会自动关闭。',
      ...flowLink(p.flow),
    ].join('\n'),
    INBOX_BODY_MAX,
  )
}

export function createInboxReactor(o: InboxReactorOptions): InboxReactor {
  const { ledger } = o
  const actor = o.actor ?? 'hub'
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

  /** 任务最近一次让它停下来等人的事件（卡住或领取到期）。 */
  const latestHold = (taskId: string): HoldEvent | null => {
    const events = ledger.taskEvents(taskId)
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i]
      if (e?.type === 'task.blocked' || e?.type === 'task.claim_expired') return e
    }
    return null
  }

  /** 停在等点头、而那一件已经关了（断开）：没有要点的，不开条目，开着的关掉。 */
  const nothingToApprove = (e: HoldEvent): boolean =>
    e.type === 'task.blocked' &&
    e.payload.reason === 'approval' &&
    waitingApproval(ledger.taskEvents(e.task_id ?? '')) === null

  /** 任务卡住开出的未关闭条目（同一任务上其他来源的条目不随任务状态关闭）。 */
  const openTaskItems = (taskId: string) =>
    ledger.listInboxItems({ task_id: taskId, source: 'task', state: 'open', limit: 1000 })

  /** 关闭任务上源事件早于 cause 的未关闭条目的草稿；给了 `only` 就只关这几条。 */
  function closeTaskDrafts(
    task: { id: string; workspace: string },
    reason: InboxCloseReason,
    cause: { seq?: number; actor?: string; via?: InboxVia; note?: string },
    only?: ReadonlySet<string>,
  ): EventInput[] {
    const out: EventInput[] = []
    for (const item of openTaskItems(task.id)) {
      if (only !== undefined && !only.has(item.id)) continue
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
    if (nothingToApprove(e)) return
    // 同一任务再次卡住：旧条目由新条目取代。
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

  /** 工作流的任务：提醒里写谁、去哪次运行；普通任务没有。 */
  const flowOf = (task: TaskView, role: string): FlowReminder | undefined => {
    const run_id = flowBasisOf(task)?.run_id
    return run_id === undefined
      ? undefined
      : { run_id, name: flowPersonTag(principalDisplayName(o.home, role), role) }
  }

  function expiredDraft(task: TaskView, e: EventOf<'task.claim_expired'>): EventInput {
    const claim = ledger.taskClaims(task.id).find((c) => c.claim_id === e.payload.claim_id)
    const claimant = claim?.claimant ?? ''
    const roleId = parseRoleActor(claimant)
    return inboxItemCreated(ledger, {
      task_id: task.id,
      workspace: task.workspace,
      payload: {
        item_id: expiredItemId(e.seq),
        source: 'task',
        source_ref: task.id,
        reason: 'claim_expired',
        title: blockedTitle(task, 'claim_expired'),
        body: expiredBody({
          claimant,
          name: roleId === null ? null : principalDisplayName(o.home, roleId),
          claimed_at: claim?.claimed_at ?? null,
          due_at: e.payload.due_at,
          flow: flowOf(task, roleId ?? claimant),
        }),
        // 到期卡住不接受回答（账本拒绝），只能换手或取消：条目上没有回复动作。
        actions: [],
        source_seq: e.seq,
      },
    })
  }

  /** 卡住或到期：开对应的条目。 */
  function openHold(task: TaskView, e: HoldEvent) {
    if (e.type === 'task.blocked') openBlocked(task, e)
    else onClaimExpired(e)
  }

  function blockedDraft(task: TaskView, e: EventOf<'task.blocked'>): EventInput {
    const p = e.payload
    // 工作流里几个人可能同时问一样的话：写明是谁。
    const asker = flowOf(task, parseRoleActor(e.actor) ?? e.actor)?.name
    return inboxItemCreated(ledger, {
      task_id: task.id,
      workspace: task.workspace,
      payload: {
        item_id: blockedItemId(e.seq),
        source: 'task',
        source_ref: task.id,
        reason: p.reason,
        title: blockedTitle(task, p.reason),
        body: clipText(
          p.approval === undefined
            ? `${asker === undefined ? '' : `来自：${asker}\n`}${blockedText(p)}`
            : approvalBody({
                actor: e.actor,
                name: principalDisplayName(o.home, parseRoleActor(e.actor) ?? ''),
                approval: p.approval,
                message: p.message,
              }),
          INBOX_BODY_MAX,
        ),
        ...(p.reason === 'question' && p.question
          ? { options: p.question.options.map((option) => option.label) }
          : {}),
        // 点头只在任务页那张卡片上点，这里回复不算（add-conversation D11）。
        actions: p.reason === 'approval' ? [] : ['reply'],
        source_seq: e.seq,
        // 派生的条目记下来源标记（add-observations-and-triage D12）：事件流、收件箱与推送据此过出口。
        ...(p.provenance === undefined ? {} : { provenance: p.provenance }),
      },
    })
  }

  function onTaskLeft(e: LedgerEvent, reason: InboxCloseReason) {
    const task = ledger.getTask(e.task_id ?? '')
    if (!task) return
    // 因回复而恢复：关闭原因归到回复者（例如在终端答复的 user），渠道据此显示来源。
    const replyId = e.type === 'task.unblocked' ? e.payload.reply_id : undefined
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
        ...(via ? { via } : {}),
      }),
    )
  }

  /**
   * 断开时关掉的点头（add-conversation D11）：不用再点了，只关说这几件的提醒；同一张任务上的提问、到期照旧
   * 等使用者处理。
   */
  function onApprovalClosed(e: EventOf<'task.approval_closed'>) {
    const task = ledger.getTask(e.task_id ?? '')
    if (!task) return
    const asked = approvalsOf(ledger.taskEvents(task.id)).filter((a) =>
      e.payload.approval_ids.includes(a.approval_id),
    )
    const only = new Set(asked.map((a) => blockedItemId(a.asked_seq)))
    write(...closeTaskDrafts(task, 'superseded', { seq: e.seq, actor: e.actor }, only))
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
            ? '这次试一试被重跑或随角色删除而结束，这条提醒自动关闭'
            : '这次试一试已结束，这条提醒自动关闭',
      }),
    )
  }

  /** 没人来领、没来取条目的创建草稿；源事件所指的那一轮找不到时为 null（账本校验保证不会发生）。 */
  function pickDraft(task: TaskView, e: EventOf<'task.pickup_overdue'>): EventInput | null {
    const events = ledger.taskEvents(task.id)
    const queued = events.find((x) => x.seq === e.payload.queued_seq)
    if (queued === undefined) return null
    const plan = wakePlanOf(queued)
    const { role, claim_id } = e.payload
    const flow = flowOf(task, role)
    const body =
      claim_id !== undefined
        ? awaitBody({
            role,
            started: queued.type,
            by_hub: queued.actor === 'hub',
            since: queued.ts,
            overdue_at: e.ts,
            advice: awaitAdvice(task, events, claim_id),
            flow,
          })
        : plan === null
          ? null
          : pickBody({
              task_id: task.id,
              role,
              queued_at: queued.ts,
              overdue_at: e.ts,
              pickup_minutes: plan.pickup_minutes,
              flow,
            })
    if (body === null) return null
    const what = claim_id === undefined ? undefined : awaitOverdueText(queued.type)
    return inboxItemCreated(ledger, {
      task_id: task.id,
      workspace: task.workspace,
      payload: {
        item_id: pickItemId(e.seq),
        source: 'pick',
        source_ref: task.id,
        title: pickTitle(task.contract.goal, what),
        body,
        // 换手、自己领、取消都在任务页做：条目上没有回复动作。
        actions: [],
        source_seq: e.seq,
      },
    })
  }

  /**
   * 当前轮（投影 `pickup_overdue_seq` 等于这条事件；没人来领的任务仍待领，没来取的仍在进行中）还没有条目时开一条；条目已存在
   * （包括已被忽略而关闭的）不再开。试单不开（账本也不让试单写这种事件）。
   */
  function openPick(e: EventOf<'task.pickup_overdue'>) {
    const task = ledger.getTask(e.task_id ?? '')
    const status = e.payload.claim_id === undefined ? 'queued' : 'running'
    if (task?.status !== status || isTrialTask(task)) return
    if (ledger.pickupOverdueRounds(task.id)[0]?.seq !== e.seq) return
    if (ledger.getInboxItem(pickItemId(e.seq))) return
    const draft = pickDraft(task, e)
    if (draft) write(draft)
  }

  function closePickDraft(
    item: { id: string; task_id: string | null; workspace: string | null },
    reason: InboxCloseReason,
    cause: LedgerEvent,
    waiting: boolean,
  ): EventInput {
    const note = waiting && reason === 'task_running' ? AWAIT_CLOSE_NOTE : PICK_CLOSE_NOTE[reason]
    return {
      type: 'inbox.item_closed',
      ...(item.task_id === null ? {} : { task_id: item.task_id }),
      ...(item.workspace === null ? {} : { workspace: item.workspace }),
      payload: {
        item_id: item.id,
        reason,
        note: note ?? '任务已经结束，这条提醒自动关闭',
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
        const ended = pickRoundEndReason(e)
        if (ended === null) continue
        const source = events.find((x) => x.seq === seq)
        const waiting =
          source?.type === 'task.pickup_overdue' && source.payload.claim_id !== undefined
        // 等它来取时又提问、报卡住，说明它一直在做。
        const reason = waiting && e.type === 'task.blocked' ? 'task_running' : ended
        drafts.push(closePickDraft(item, reason, e, waiting))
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
   * 没人来领、没来取条目的重启补偿（D15，按轮次判断，不只看任务最新状态）：
   * - 当前轮（投影 `pickup_overdue_seq` 记着的；离开待领、不再等它来取时投影已清空）：缺失就补开；已关闭的不复活；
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

  /**
   * 工作流的条目：该有的没开过就开，不该有的关掉。编号跟着引起它的那条事件走，已经关过的不再开；清掉以后再停、
   * 重交以后再轮到看，编号是新的。
   */
  function syncFlow(run_id: string) {
    if (o.flows === undefined) return
    const run = ledger.flowRun(run_id)
    if (run === null) return
    const off = o.flows.unexpected(run_id)
    const want = [...o.flows.inbox(run_id), ...(off === null ? [] : [off])]
    const { workspace } = run
    const closed: Pick<
      Extract<EventInput, { type: 'inbox.item_closed' }>['payload'],
      'reason' | 'note'
    > =
      run.state === 'running'
        ? { reason: 'task_running', note: '这件事不用再处理了，这条提醒自动关闭' }
        : {
            reason: run.state === 'done' ? 'task_done' : 'task_cancelled',
            note: '这次运行已经结束，这条提醒自动关闭',
          }
    const open = ledger
      .listInboxItems({ source: 'flow', state: 'open', workspace, limit: -1 })
      .filter((i) => i.source_ref === run_id)
    const bodyOf = (w: { body: string }) => clipText(w.body, INBOX_BODY_MAX)
    /** 建的时候带没带外部标记；条目总在引起它的那条事件之后建。 */
    const openedWithMark = (w: { item_id: string; source_seq: number }) =>
      ledger
        .eventsAfter(w.source_seq, { workspace }, -1)
        .some(
          (e) =>
            e.type === 'inbox.item_created' &&
            e.payload.item_id === w.item_id &&
            e.payload.provenance !== undefined,
        )
    write(
      ...open
        .filter((i) => !want.some((w) => w.item_id === i.id))
        .map(
          (i): EventInput => ({
            type: 'inbox.item_closed',
            workspace,
            payload: { item_id: i.id, ...closed },
          }),
        ),
      // 停因还在、说的话变了（例如换了一个人，还差的份数少了）：改这一条，不重新提醒。改不了外部标记，所以要新带上
      // 标记的不改，以运行页为准。
      ...want.flatMap((w): EventInput[] => {
        const now = open.find((i) => i.id === w.item_id)
        const body = bodyOf(w)
        if (now === undefined || sameWords(now.body, body) || w.keep) return []
        if (w.provenance !== undefined && !openedWithMark(w)) return []
        return [{ type: 'inbox.item_updated', workspace, payload: { item_id: w.item_id, body } }]
      }),
      ...want
        .filter((w) => ledger.getInboxItem(w.item_id) === null)
        .map(({ keep: _keep, ...w }) =>
          inboxItemCreated(ledger, {
            workspace,
            payload: {
              ...w,
              source: 'flow',
              source_ref: run_id,
              title: clipText(w.title, INBOX_TITLE_MAX),
              body: bodyOf(w),
              // 都在运行页上处理：条目上没有回复动作。
              actions: [],
            },
          }),
        ),
    )
  }

  /**
   * 没开成的（add-playbook-flows F5）：每个项目的每一页只留一条开着的，又没开成就改这一条的字，后来开始过就关掉。使用者收起过
   * 的，到下一次没开成再写新的。
   */
  function syncMissed() {
    /** 这一条最后写的是哪一次：新建、改字都在它写的那次没开成之后。 */
    const shownUntil = (id: string) =>
      Math.max(
        ...(['inbox.item_created', 'inbox.item_updated'] as const).flatMap((type) =>
          ledger.eventsByPayload(type, 'item_id', id).map((e) => e.seq),
        ),
      )
    if (o.flows === undefined) return
    const want = o.flows.missed()
    const mine = ledger
      .listInboxItems({ source: 'flow', limit: -1 })
      .filter((i) => i.source_ref.startsWith(MISSED_REF))
    const drafts = want.flatMap((w): EventInput[] => {
      const { workspace, item_id, source_seq, source_ref, title } = w
      const same = mine.filter((i) => i.source_ref === source_ref)
      const open = same.find((i) => i.state === 'open')
      const [shown, body] = [clipText(title, INBOX_TITLE_MAX), clipText(w.body, INBOX_BODY_MAX)]
      if (open !== undefined)
        return sameWords(open.body, body)
          ? []
          : [
              {
                type: 'inbox.item_updated',
                workspace,
                payload: { item_id: open.id, title: shown, body },
              },
            ]
      if (same.some((i) => shownUntil(i.id) > source_seq)) return []
      return [
        inboxItemCreated(ledger, {
          workspace,
          payload: {
            ...{ item_id, source_seq, source_ref, body, source: 'flow', actions: [] },
            title: shown,
          },
        }),
      ]
    })
    const done = mine.filter(
      (i) => i.state === 'open' && !want.some((w) => w.source_ref === i.source_ref),
    )
    write(
      ...drafts,
      ...done.map(
        (i): EventInput => ({
          type: 'inbox.item_closed',
          ...(i.workspace === null ? {} : { workspace: i.workspace }),
          payload: {
            item_id: i.id,
            reason: 'resolved',
            note: '这一页后来开始过了，这条提醒自动关闭',
          },
        }),
      ),
    )
  }

  /**
   * 没人来取的对话（add-conversation D14）：提醒由 30 秒清扫开，这里只管关。说的那一次等待过去了（取走、结束、
   * 对话删掉）就关，只看此刻，所以补处理和重启后的核对用的是同一段。
   */
  function closeChats() {
    const waiting = new Set(
      ledger.chats.turns({ state: 'waiting' }).map((t) => chatItemId(t.turn_id, t.since_seq)),
    )
    write(
      ...ledger
        .listInboxItems({ source: 'chat', state: 'open', limit: -1 })
        .filter((item) => !waiting.has(item.id))
        .map(
          (item): EventInput => ({
            type: 'inbox.item_closed',
            ...(item.workspace === null ? {} : { workspace: item.workspace }),
            payload: {
              item_id: item.id,
              reason: 'resolved',
              note: '这几句不用再等它来取了，这条提醒自动关闭',
            },
          }),
        ),
    )
  }

  /** 这条事件是哪次运行的；不是工作流的为 null。 */
  const runOf = (e: LedgerEvent): string | null => {
    // 没开成的那一次没有运行。
    if (isFlowEventType(e.type)) return (e.payload as { run_id?: string }).run_id ?? null
    if (e.task_id === undefined || !e.type.startsWith('task.')) return null
    return flowBasisOf(ledger.getTask(e.task_id))?.run_id ?? null
  }

  /** 这一批里有动静的几次运行：一次写入有好几条事件，等都处理完，每次运行只核对一遍。 */
  const runsDue = new Set<string>()
  let missedDue = false
  function syncRuns() {
    if (missedDue) {
      missedDue = false
      try {
        syncMissed()
      } catch (err) {
        o.logger?.warn('收件箱核对没开成的失败', String(err))
      }
    }
    for (const run_id of runsDue) {
      runsDue.delete(run_id)
      try {
        syncFlow(run_id)
      } catch (err) {
        o.logger?.warn('收件箱核对工作流的条目失败', { run_id, error: String(err) })
      }
    }
  }

  function handleOne(e: LedgerEvent) {
    if (e.seq <= done) return
    try {
      if (isChatEventType(e.type)) closeChats()
      const run = runOf(e)
      if (run !== null) runsDue.add(run)
      if (e.type === 'flow.started' || e.type === 'flow.missed') missedDue = true
      if (pickRoundEndReason(e) !== null && e.task_id !== undefined) {
        closePickRounds(e.task_id, openPicks(e.task_id), e.seq)
      }
      if (e.type === 'task.pickup_overdue') openPick(e)
      else if (e.type === 'task.blocked') onBlocked(e)
      else if (e.type === 'task.claim_expired') onClaimExpired(e)
      else if (e.type === 'task.approval_closed') onApprovalClosed(e)
      else if (e.type === 'task.handed_off') onHandedOff(e)
      else if (e.type === 'task.trial_finished') onTrialFinished(e)
      else if (e.type === 'task.auto_closed') {
        // 审查任务交了就结束或被取代（D15）：关掉它的提问、卡住、到期等条目。
        onTaskLeft(e, e.payload.reason === 'review_submitted' ? 'task_done' : 'superseded')
      } else {
        const reason = CLOSING[e.type]
        if (reason !== undefined) onTaskLeft(e, reason)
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
      handleOne(e)
      if (queue.length === 0) syncRuns()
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
   */
  function reconcile() {
    needsReconcile = false
    reconcilePicks()
    closeChats()
    const runs = new Set([
      ...ledger.flowRuns({ state: 'running' }).map((r) => r.run_id),
      // 和预期不同、没有结果的那一条是走完才写的。
      ...ledger.flowRuns({ state: 'done', limit: 20 }).map((r) => r.run_id),
      ...ledger
        .listInboxItems({ source: 'flow', state: 'open', limit: -1 })
        .flatMap((i) => i.source_ref ?? []),
    ])
    for (const id of runs) syncFlow(id)
    syncMissed()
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
        if (item.id === holdItemId(latest) && !nothingToApprove(latest)) continue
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
        },
      })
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
        for (const e of batch) handleOne(e)
        after = batch[batch.length - 1]?.seq ?? after
      }
      syncRuns()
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
    handle(e) {
      handleOne(e)
      syncRuns()
    },
    reconcile,
    syncFlows() {
      if (stopped) return
      for (const { run_id } of ledger.flowRuns({ state: 'running' })) runsDue.add(run_id)
      syncRuns()
    },
  }
}

/**
 * 只给本人看的条目（add-decision-outcomes D8）：成效来源（`oc.`、`ocx.`）和工作流的条目，本人以外的身份
 * 列表里没有、操作时按不存在处理。对话的提醒也是：使用者和 bot 说话只在他自己的网页里（add-conversation D1）。
 */
export const ownerOnlyInboxItem = (item: Pick<InboxItemView, 'source'>): boolean =>
  item.source === 'outcome' || item.source === 'chat' || item.source === 'flow'

/**
 * 去掉条目正文里只给本人看的部分，本人以外的调用方（降级身份、任务绑定）读收件箱时用：
 * 日报条目末尾的成效一段（add-decision-outcomes D8）。
 */
export function stripOwnerOnly(body: string, report: boolean): string {
  return report ? withoutReportOutcomes(body) : body
}

/** 试单里的条目标题前缀（add-role-claims D13）：一眼和正常任务的提醒分开；页面上叫“试一试”。 */
export const TRIAL_TITLE_PREFIX = '【试一试】'

/** 任务类条目的标题：项目、发生了什么、任务目标的第一行。 */
function taskTitle(task: TaskView, what: string): string {
  const goal = task.contract.goal.split('\n')[0] ?? ''
  const mark = isTrialTask(task) ? TRIAL_TITLE_PREFIX : ''
  return clipText(`${mark}[${task.workspace}] ${what}：${goal}`, INBOX_TITLE_MAX)
}

const blockedTitle = (task: TaskView, reason: BlockedReason) =>
  taskTitle(task, BLOCKED_LABEL[reason])
