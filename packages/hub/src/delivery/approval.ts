import { createHash } from 'node:crypto'
import {
  type ApprovalDecision,
  type ApprovalReceipt,
  type ApprovalVoid,
  approvalDecision,
  type Did,
  type EventOf,
  fail,
  type ImportantThing,
  type LedgerEvent,
  ok,
  type Principal,
  parseRoleActor,
  type Result,
  type SubmissionActs,
  taskRev,
  USER_ACTOR,
} from '@raindown/core'
import { approvalsOf } from '../ledger/approvals.ts'
import type { EventInput, LedgerStore } from '../ledger/store.ts'
import type { HubLogger } from '../server/maintenance.ts'
import type { HubTokenStore } from '../server/tokens.ts'
import { awaitPickupFallback, awaitPickupOf } from './await-pickup.ts'
import { runPageOnly } from './run-page.ts'

/**
 * 重要动作的点头（add-conversation D11、D12）。
 * 都从任务自己的事件算，不另存；删掉投影重放出来的结论相同。
 */

/** 一次申请此刻怎样了。`used`：同意了，已经随一次交上来的结果用掉。 */
export type Approval = ImportantThing & {
  approval_id: string
  /** 申请的时刻和那条事件的序号。 */
  asked_at: string
  asked_seq: number
  /** 使用者附的话。 */
  note: string | null
} & ({ state: 'waiting' | 'agreed' | 'declined' | 'used' } | { state: 'void'; why: ApprovalVoid })

/**
 * `events` 是这一张任务的事件，按序号从旧到新；每一次申请一项，次序相同。任务页、对话页、说明里的那一段和
 * 交结果时的核对都用它一份；任务视图的 `blocked` 里只有原因，不带是哪一件。
 *
 * 作废看这期间发生过的事件，不看此刻谁持有、第几版：所以重新接上、转回来、重试给它都不会活过来。
 */
export type ApprovalsOf = (events: readonly LedgerEvent[]) => Approval[]

/** 要使用者看着原因签收的一条。`thing` 是说的哪一件；`empty` 是空列表，没有哪一件。 */
export type ActsConcern =
  | { why: 'unasked'; thing: ImportantThing }
  | { why: 'declined'; thing: ImportantThing }
  | { why: 'void'; thing: ImportantThing; void: ApprovalVoid }
  | { why: 'unreported'; thing: ImportantThing }
  | { why: 'empty' }

/**
 * 交结果时怎么对（D12 的表）。`none`：没带、也不要求；`clear`：全是还算数的同意，不挡自动完成，也当作看过；
 * `owner`：等使用者看，每条一个原因；`invalid`：这次不收（400），`message` 写给 bot。
 */
export type ActsVerdict =
  | { kind: 'none' }
  | { kind: 'clear' }
  | { kind: 'owner'; concerns: ActsConcern[] }
  | { kind: 'invalid'; message: string }

/**
 * `events` 是**这次提交之前**这一张任务的事件：约定、是不是只读、是不是工作流或试一试都在 `task.created` 里。
 * 四处共用：交结果当场完成、等中枢查完再完成、检查全过时批量完成、账本重放。
 */
export type ActsVerdictOf = (events: readonly LedgerEvent[], did: Did[] | undefined) => ActsVerdict

/** 只给页面用；角色没有任何入口。 */
export interface ApprovalService {
  /** 卡片已经关闭、答过了，都是 `approval_closed`。 */
  decide(task_id: string, input: ApprovalDecision): Promise<Result<null>>
}

/**
 * 使用者在卡片上给在做的任务补一句（D13）；同一个 `key` 重复送达只记一条。
 * 收不下是 `note_refused`，带 `RoomLeft`：到了条数或字数给 `chars_left`（条数满了是 0），放不进任务说明给
 * `bytes_left`，试排时连同点头那一段一起算（`briefExtraLeft`、`leastBriefApproval`）。
 */
export interface NoteService {
  add(task_id: string, input: { text: string; key: string }): Promise<Result<{ note_id: string }>>
}

// ---------- 交结果时怎么对（D12） ----------

const thingOf = ({ action, target, detail }: ImportantThing): ImportantThing => ({
  action,
  target,
  detail,
})

/** 用掉之后那份结果又不作数了：是退回、转手，还是放回。 */
function usedThen(events: readonly LedgerEvent[], approvalId: string): ApprovalVoid {
  const used = events.findIndex(
    (e) =>
      e.type === 'task.submitted' &&
      e.payload.did?.some((d) => 'approval_id' in d && d.approval_id === approvalId),
  )
  const next = events.slice(used + 1).find((e) => e.type === 'task.handed_off')
  const returned = events.slice(used + 1).find((e) => e.type === 'task.returned')
  if (next?.type !== 'task.handed_off' || (returned && returned.seq < next.seq)) return 'returned'
  return next.payload.mode === 'release' ? 'released' : 'handed_off'
}

export const actsVerdict: ActsVerdictOf = (events, did) => {
  const invalid = (message: string): ActsVerdict => ({ kind: 'invalid', message })
  const created = events.find((e): e is EventOf<'task.created'> => e.type === 'task.created')
  if (created === undefined) return { kind: 'none' }
  const { contract, basis, review_of, deliverable, readonly } = created.payload
  // 它们不走普通的完成判断，收下就没法收尾。
  if (basis?.kind === 'flow' || contract.trial !== undefined || review_of !== undefined) {
    return did === undefined
      ? { kind: 'none' }
      : invalid('这张任务不用写做了哪几件重要的事：去掉 did 再交')
  }
  const asked = approvalsOf(events)
  if (did === undefined) {
    // 这一版里问过的：问的时候和现在是同一版。
    const rev = taskRev(events)
    if (asked.some((a) => taskRev(events.filter((e) => e.seq <= a.asked_seq)) === rev))
      return invalid('这一版问过点头：在 did 里写明做了哪几件，没做就交空列表')
    return readonly !== true && (deliverable?.spec.acts?.length ?? 0) > 0
      ? invalid('这类活会做重要的事：在 did 里写明做了哪几件，没做就交空列表')
      : { kind: 'none' }
  }
  const concerns: ActsConcern[] = []
  const named = new Set<string>()
  for (const d of did) {
    if (!('approval_id' in d)) {
      concerns.push({ why: 'unasked', thing: thingOf(d) })
      continue
    }
    const a = asked.find((x) => x.approval_id === d.approval_id)
    if (a === undefined || a.state === 'waiting') return invalid('没有这个点头编号')
    if (named.has(a.approval_id)) return invalid('同一个点头编号只能写一次')
    named.add(a.approval_id)
    const thing = thingOf(a)
    if (a.state === 'declined') concerns.push({ why: 'declined', thing })
    if (a.state === 'void') concerns.push({ why: 'void', thing, void: a.why })
    // 一次同意只能用一次。
    if (a.state === 'used')
      concerns.push({ why: 'void', thing, void: usedThen(events, a.approval_id) })
  }
  for (const a of asked)
    if (a.state === 'agreed' && !named.has(a.approval_id))
      concerns.push({ why: 'unreported', thing: thingOf(a) })
  if (did.length === 0) concerns.push({ why: 'empty' })
  return concerns.length > 0 ? { kind: 'owner', concerns } : { kind: 'clear' }
}

/** 算完成时用的那一半：对不上又已经在账本里的，按要使用者看处理。 */
export const actsOf = (verdict: ActsVerdict): SubmissionActs | undefined =>
  verdict.kind === 'none' ? undefined : verdict.kind === 'clear' ? 'clear' : 'owner'

/**
 * 谁交的也要看：使用者自己接手做、自己交的，不用问自己，网页的表单上也没有这一项。他写了的照样对。
 */
export const verdictBy = (
  events: readonly LedgerEvent[],
  actor: string,
  did: Did[] | undefined,
): ActsVerdict =>
  actor === USER_ACTOR && did === undefined ? { kind: 'none' } : actsVerdict(events, did)

/** 已经交上来的那一份：按它之前的事件对。不写编号时取最近一份；没有交过为 `none`。 */
export function submittedVerdict(
  events: readonly LedgerEvent[],
  submissionId?: string,
): ActsVerdict {
  const at = events.findLastIndex(
    (e) =>
      e.type === 'task.submitted' &&
      (submissionId === undefined || e.payload.submission_id === submissionId),
  )
  const sub = events[at]
  return sub?.type === 'task.submitted'
    ? verdictBy(events.slice(0, at), sub.actor, sub.payload.did)
    : { kind: 'none' }
}

// ---------- 申请 ----------

/** 按任务、角色、重发号算：同一次请求总是同一个编号，换了人是新的。 */
export const approvalIdOf = (taskId: string, actor: string, key: string): string =>
  `a-${createHash('sha256')
    .update(JSON.stringify([taskId, actor, key]))
    .digest('hex')
    .slice(0, 16)}`

export const receiptOfApproval = (
  a: Approval,
  url: string,
  duplicate: boolean,
): ApprovalReceipt => ({
  seq: a.asked_seq,
  ...(duplicate ? { duplicate: true as const } : {}),
  approval_id: a.approval_id,
  state: a.state,
  ...(a.state === 'void' ? { why: a.why } : {}),
  ...(a.note === null ? {} : { note: a.note }),
  url,
})

// ---------- 使用者的决定 ----------

/** 卡片关了以后再点，写给使用者看的。 */
const CLOSED_TEXT: Readonly<Record<ApprovalVoid, string>> = {
  note: '你后来又补了话，这一次不算了',
  returned: '这份结果已经退回，这一次不用点了',
  failed: '它已经报了没做成，这一次不用点了',
  cancelled: '这张任务已经停了，不用再点',
  handed_off: '这张任务已经换人，这一次不用点了',
  released: '这张任务已经放回待领，这一次不用点了',
  disconnected: '它已经断开，这一次不用点了。可以换个 bot 做，或者停掉这张任务',
}

export function createApprovalService(o: {
  ledger: Pick<LedgerStore, 'getTask' | 'taskEvents' | 'append'>
  /** 读角色文件：等它来取多久。 */
  principals: (id: string) => Promise<Result<Principal>>
  /** 点之前先把断开时没关掉的关上。 */
  upkeep: Pick<ApprovalUpkeep, 'close'>
  now?: () => number
}): ApprovalService {
  const { ledger } = o
  return {
    async decide(taskId, input) {
      const parsed = approvalDecision.safeParse(input)
      if (!parsed.success)
        return fail(
          'usage',
          'invalid_arguments',
          parsed.error.issues.every((i) => i.path[0] === 'note')
            ? (parsed.error.issues[0]?.message ?? '附的话没有通过检查')
            : '没有看懂这次的决定，请刷新页面再点',
        )
      const { approval_id } = parsed.data
      /** 此刻还等不等着点这一件；读完角色文件再核一次。 */
      const open = (): Result<string> => {
        const closed = o.upkeep.close(taskId)
        if (!closed.ok) return closed
        const events = ledger.getTask(taskId) === null ? [] : ledger.taskEvents(taskId)
        const a = approvalsOf(events).find((x) => x.approval_id === approval_id)
        if (a === undefined) return fail('failure', 'not_found', '没有这张卡片')
        if (a.state !== 'waiting')
          return fail(
            'failure',
            'approval_closed',
            a.state === 'void' ? CLOSED_TEXT[a.why] : '这一件已经点过了',
          )
        const claimant = ledger.getTask(taskId)?.claim?.claimant ?? ''
        return ok(parseRoleActor(claimant) ?? '')
      }
      const shown = ledger.getTask(taskId)
      const elsewhere = shown === null ? null : runPageOnly(shown)
      if (elsewhere !== null) return elsewhere
      const before = open()
      if (!before.ok) return before
      const role = await o.principals(before.data)
      const still = open()
      if (!still.ok) return still
      const task = ledger.getTask(taskId)
      if (task === null) return fail('failure', 'not_found', '没有这张任务')
      const written = ledger.append(
        {
          type: 'task.unblocked',
          task_id: taskId,
          workspace: task.workspace,
          payload: {
            approval: parsed.data,
            await_pickup: role.ok
              ? awaitPickupOf(role.data, task)
              : awaitPickupFallback(still.data, task),
          },
        },
        { actor: USER_ACTOR, ...(o.now === undefined ? {} : { at: o.now() }) },
      )
      return written.ok ? ok(null) : written
    },
  }
}

// ---------- 凭据断开 ----------

/** 断开时要关的点头。撤销总是立即生效；当时没写进账本的不另记，随时从凭据登记和账本算得出是哪几件。 */
export interface ApprovalUpkeep {
  /** 这张任务漏关的：它的经手角色有凭据在申请之后撤掉了，账本里却还没关。 */
  missed(taskId: string): string[]
  /** 补关这张任务漏关的；没有就什么都不写。写不进去是 `hub_busy`，这一次操作不能接着做。 */
  close(taskId: string): Result<null>
  /** 补关全部漏关的，启动时和每 30 秒一次。 */
  sweep(): void
}

const isOpen = (a: Approval) => a.state === 'waiting' || a.state === 'agreed'

/** 撤凭据和关点头接在一起，中枢启动时建一份。 */
export function createApprovalUpkeep(o: {
  tokens: Pick<HubTokenStore, 'onRoleRevoked' | 'roleCredentials' | 'list'>
  ledger: Pick<LedgerStore, 'getTask' | 'roleHeldTasks' | 'taskEvents' | 'appendMany'>
  logger?: Pick<HubLogger, 'warn'>
}): ApprovalUpkeep {
  const { ledger, tokens, logger } = o
  const draft = (task: { id: string; workspace: string }, approval_ids: string[]): EventInput => ({
    type: 'task.approval_closed',
    task_id: task.id,
    workspace: task.workspace,
    payload: { approval_ids },
  })
  const heldBy = (roleId: string) => [
    ...new Map(ledger.roleHeldTasks(roleId).map(({ task }) => [task.id, task])).values(),
  ]
  const failed = (role: string, code: string) =>
    logger?.warn('凭据已经撤掉，但它手上的点头没能关掉，稍后再关', { role, error: code })

  /** 撤一份就全关：重新接上以后也不恢复。随结果用掉的不动。 */
  tokens.onRoleRevoked((id) => {
    const drafts = heldBy(id).flatMap((task) => {
      const open = approvalsOf(ledger.taskEvents(task.id)).filter(isOpen)
      return open.length === 0
        ? []
        : [
            draft(
              task,
              open.map((a) => a.approval_id),
            ),
          ]
    })
    if (drafts.length === 0) return
    const closed = ledger.appendMany(drafts, { actor: 'hub' })
    if (!closed.ok) failed(id, closed.error.code)
  })

  function missed(taskId: string): string[] {
    const events = ledger.taskEvents(taskId)
    return approvalsOf(events).flatMap((a) => {
      if (!isOpen(a)) return []
      const by = parseRoleActor(events.find((e) => e.seq === a.asked_seq)?.actor ?? '')
      if (by === null) return []
      // 同一刻撤的也算：宁可让它再问一次。
      return tokens
        .roleCredentials(by)
        .some((c) => c.revoked_at !== null && c.revoked_at >= a.asked_at)
        ? [a.approval_id]
        : []
    })
  }

  function close(taskId: string): Result<null> {
    const ids = missed(taskId)
    const task = ids.length === 0 ? null : ledger.getTask(taskId)
    if (task === null) return ok(null)
    const written = ledger.appendMany([draft(task, ids)], { actor: 'hub' })
    if (written.ok) return ok(null)
    failed(task.claim?.claimant ?? '', written.error.code)
    return fail(
      'retryable',
      'hub_busy',
      '这个 bot 的凭据撤过，之前的点头还没能作废，这一次先不收。请过一会儿原样再试',
    )
  }

  return {
    missed,
    close,
    sweep() {
      const roles = tokens
        .list()
        .flatMap((c) => (c.role && c.revoked_at !== null ? [c.role.id] : []))
      for (const id of new Set(roles)) for (const task of heldBy(id)) close(task.id)
    },
  }
}
