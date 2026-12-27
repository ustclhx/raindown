import type {
  ChatClaimData,
  ChatDone,
  ChatEnd,
  ChatPack,
  ChatPage,
  ChatReportData,
  EntryAction,
  EntryPack,
  Result,
  SubmissionView,
  TaskStage,
  TaskView,
  WakeResultCode,
} from '@raindown/core'
import type { ActsConcern, Approval } from '../delivery/approval.ts'
import type { RoleCaller } from '../delivery/hooks.ts'
import type { EventInput } from '../ledger/store.ts'

/**
 * 对话与总入口：账本、后端、点头、页面之间的接口（add-conversation"接口"一节）。
 *
 * 出错统一用这几个码，说明写给不懂技术的人，页面直接显示：
 *
 * | 码 | 什么时候 |
 * |---|---|
 * | `not_found` | 对话、轮次不在了 |
 * | `chat_changed` | 页面上看到的已经旧了：请看过再点，什么都没做 |
 * | `chat_full` | 没回的话满了；`details` 是 `RoomLeft`，还能写多少 |
 * | `task_too_long` | 这几句放不进任务说明（转成任务、bot 自己起）；`details` 同上 |
 * | `secret_detected` | 话里有密钥 |
 * | `invalid_arguments` | 句子编号不对、超长、收件人不能进这个项目 |
 * | `external_task` | 转的话里有外部内容，收件人不能读 |
 *
 * 给 bot 的另有 `claim_inactive`、`submission_conflict`、`not_entry`、`route_rejected`（`details` 是 `RouteRejected`）、`dispatch_limit`。
 */
export interface ChatService {
  /** 不带 `chat_id` 就开一个新对话。`n` 是这句话的编号。 */
  send(i: {
    workspace: string
    chat_id?: string
    to: string
    text: string
    /** 转给它看的是哪几句。 */
    refs?: number[]
    key: string
  }): Promise<Result<{ chat_id: string; turn_id: string; n: number }>>
  /** 改发给别的 bot。`seen` 照 `ChatView.seen` 带回，对不上是 `chat_changed`，下同。 */
  move(i: {
    turn_id: string
    to: string
    seen: number
    key: string
  }): Promise<Result<{ turn_id: string }>>
  /** 再问一次：没回成或到期的那几句，排成给同一个 bot 的新一轮。 */
  again(i: { turn_id: string; seen: number; key: string }): Promise<Result<{ turn_id: string }>>
  stop(turn_id: string, seen: number): Result<null>
  /** `rest`：同一轮里没选中的那几句排成的新一轮；没有就是 null。 */
  toTask(i: {
    chat_id: string
    msgs: number[]
    to: string
    seen: number
    key: string
  }): Promise<Result<{ task_id: string; rest: string | null }>>
  remove(chat_id: string): Result<null>
  /** 最近有动静的在前。 */
  list(filter?: { workspace?: string }): ChatSummary[]
  /** `after` 只影响 `messages`：只给编号比它大的；轮次和卡片总是全的，状态会变。 */
  view(chat_id: string, after?: number): Result<ChatView>
  /** 输入框要的：能发给谁、此刻默认发给谁。没有 `chat_id` 是新开一个。 */
  compose(i: { workspace: string; chat_id?: string }): Promise<Result<ChatCompose>>

  // ---------- 给 bot 用 ----------

  /** 同步，接在 `DeliveryHooks.beforeTasks` 上；没有等着的返回 null。 */
  claimNext(caller: RoleCaller, at: number): Result<{ turn_id: string }> | null
  /** 给刚领到的那一轮组包，组好后再核一次权限。 */
  pack(caller: RoleCaller, turn_id: string, seen?: string): Promise<Result<ChatClaimData>>
  /** 带编号再领：接手，换新的领取编号。 */
  claim(caller: RoleCaller, turn_id: string, seen?: string): Promise<Result<ChatClaimData>>
  report(caller: RoleCaller, turn_id: string, body: unknown): Promise<Result<ChatReportData>>
  page(caller: RoleCaller, turn_id: string, part: number): Result<ChatPage>
}

/** 发给谁：页面在发送前就要写清楚它收不收得到通知。 */
export interface ChatRecipient {
  id: string
  name: string
  is_entry: boolean
  /** false：它要自己来取，不会收到通知。 */
  notifiable: boolean
  /** false：带外部内容的话不能转给它。 */
  reads_external: boolean
}
export interface ChatCompose {
  recipients: ChatRecipient[]
  /** 上次在这个对话里发给谁；没有对话时是总入口；都没有就是 null。 */
  default_to: string | null
  /** 这个项目的总入口；没设是 null，不合格或暂停见 `EntrySetting`。 */
  entry: EntrySetting | null
}

/** 投影 `chat_turns` 的一行：账本写、后端和总入口读。 */
export interface ChatTurn {
  turn_id: string
  chat_id: string
  workspace: string
  role: string
  state: 'waiting' | 'claimed' | 'ended'
  msgs: number[]
  claim_id: string | null
  claimed_seq: number | null
  due_at: string | null
  how: ChatEnd | null
  /** 让它开始等的那条事件的序号，通知用它当编号（D14）。 */
  wait_seq: number
  /** 此刻领取它的包是不是总入口的那一种。 */
  entry: boolean
}

export interface ChatSummary {
  chat_id: string
  workspace: string
  /** 最近一句的开头，去掉换行；最多 60 个字。 */
  excerpt: string
  last_at: string
  /** 这个对话里说过话或收过话的 bot。 */
  roles: string[]
  /** 有没有在等回话的。 */
  waiting: boolean
  /** 有没有要使用者点的卡片：等点头、等回答、等看结果。 */
  needs_you: boolean
}

/** 一轮的等待时间到了哪一档：90 秒、15 分钟（D15）。 */
export type ChatWaited = 'ok' | 'slow' | 'overdue'

export interface ChatMessage {
  n: number
  from: 'owner' | { role: string }
  /** 使用者的话发给谁；bot 的话是 null。 */
  to: string | null
  text: string
  external: boolean
  at: string
  /** 转给它看的是哪几句。 */
  refs: number[]
  /** 使用者的话此刻在哪一轮（改发、再问之后是新的那轮）；bot 的话是回的哪一轮。 */
  turn_id: string
  /** 总入口回了，但说这句不处理。 */
  ignored: boolean
}

export interface ChatTurnView {
  turn_id: string
  to: string
  msgs: number[]
  state: ChatTurn['state']
  how: ChatEnd | null
  /** 从什么时候开始等的。 */
  since: string
  claimed_at: string | null
  due_at: string | null
  /** 只在 `waiting` 时有意义。 */
  waited: ChatWaited
  /** 通知怎么样了：`none` 是它收不到通知，要自己来取。取走以后不再变。 */
  notice:
    | { state: 'none' | 'pending' | 'sent' }
    | { state: 'failed'; result: WakeResultCode; reason: string }
  /** 没回成的原因：`failed` 是它写的，`expired` 是中枢写的。 */
  reason: string | null
  /** 回的那句话的编号。 */
  reply: number | null
  /** 这一轮是另一轮改发、转成任务之后剩下的，或再问一次的：哪一轮、为什么。 */
  from_turn: { turn_id: string; why: 'moved' | 'rest' | 'again' } | null
  done: ChatDone[]
}

/** 对话里的一张任务。和任务页是同一张任务，这里不另存。 */
export interface ChatCard {
  task: TaskView
  stage: TaskStage | null
  stage_note: string | null
  /** 从哪一轮、哪几句起的。 */
  turn_id: string
  msgs: number[]
  /** 正在等使用者答的那次提问或点头的序号；没有是 null。 */
  block_seq: number | null
  /** 等使用者看的那份结果。 */
  submission: SubmissionView | null
  approvals: Approval[]
  /** 等使用者看是因为重要动作：每条一个原因。 */
  concerns: ActsConcern[]
  /** 补过的话，从旧到新；`seen` 是它看过没有。 */
  notes: { note_id: string; text: string; at: string; from: 'owner' | 'entry'; seen: boolean }[]
  /** 不能补话的原因，直接显示；能补是 null。 */
  note_refusal: string | null
}

export interface ChatView {
  chat_id: string
  workspace: string
  /** 这个对话最新一条事件的序号；改发、停、再问、转成任务时原样带回。 */
  seen: number
  /** 最近一次发给谁。 */
  last_to: string
  messages: ChatMessage[]
  turns: ChatTurnView[]
  cards: ChatCard[]
}

// ---------- 总入口 ----------

/** 设了但此刻不能用的原因。 */
export type EntryProblem =
  | 'role_missing'
  | 'not_in_project'
  | 'no_task_create'
  | 'reads_external'
  | 'deliverable_missing'

export interface EntrySetting {
  role: string
  name: string
  /** null 是这个项目里全部在用的。 */
  can_send_to: string[] | null
  deliverable: string
  paused: boolean
  /** 不为空就按没有总入口处理；`message` 直接显示。 */
  problem: { code: EntryProblem; message: string } | null
  /** 今天从对话里派了几张、在别处交代了几张。 */
  today: { chat: number; relayed: number }
}

export interface EntryInput {
  /** null 是取消总入口，其余几项不看。 */
  role: string | null
  can_send_to: string[] | null
  deliverable: string | null
  paused: boolean
}

/** 一次决定的结果：要写的事件、每个动作对应哪几句、总入口要说的话（编号由对话服务给）。 */
export interface RouteOutcome {
  events: EventInput[]
  done: (Omit<ChatDone, 'reply'> & { text?: string })[]
}

export interface EntryService {
  /** 没设返回 null；不合格的照样返回，`problem` 写原因。 */
  setting(workspace: string): Promise<EntrySetting | null>
  /** 返回保存后的；取消了是 null。 */
  save(workspace: string, i: EntryInput): Promise<Result<EntrySetting | null>>
  /** 在普通那一包上加名单和任务，并把整包收到 8192 字节以内。 */
  pack(turn: ChatTurn, base: ChatPack): Promise<Result<EntryPack>>
  /**
   * 先异步读好文件，返回的函数在写入那个同步段里再核一遍，算出要一起写的。
   * 任何一项不成立就整批不成立，原因交给总入口。
   */
  route(
    caller: RoleCaller,
    turn: ChatTurn,
    actions: EntryAction[],
  ): Promise<Result<(at: number) => Result<RouteOutcome>>>
  /** 同步：写入前那一段里再核一次。通过时给出要用的约定。 */
  mayCreate(
    caller: RoleCaller,
    workspace: string,
    assignee: string,
  ): Result<{ deliverable: string }>
}
