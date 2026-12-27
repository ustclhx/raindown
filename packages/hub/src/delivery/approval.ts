import type {
  ApprovalDecision,
  ApprovalVoid,
  Did,
  ImportantThing,
  LedgerEvent,
  Result,
} from '@raindown/core'

/**
 * 重要动作的点头（add-conversation D11、D12）：形状和签名先定死，第 5 块照着实现。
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
 * `bytes_left`，试排时连同点头那一段一起算（`briefExtraLeft`、`layoutBriefApproval`）。
 */
export interface NoteService {
  add(task_id: string, input: { text: string; key: string }): Promise<Result<{ note_id: string }>>
}
