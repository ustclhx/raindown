import type {
  ChatClaimData,
  ChatDone,
  ChatEnd,
  ChatPack,
  ChatPage,
  ChatReportData,
  ChatRequeue,
  EntryAction,
  EntryPack,
  KnowledgeSnapshot,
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
 * 出错统一用这几个码，说明写给不懂技术的人，页面直接显示；说到 bot 时写显示的名字，标识只放在单独的字段里：
 *
 * | 码 | 什么时候 |
 * |---|---|
 * | `not_found` | 对话、轮次不在了 |
 * | `chat_changed` | 页面上看到的已经旧了：请看过再点，什么都没做；总入口的设置也用它 |
 * | `chat_full` | 没回的话满了；`details` 是 `RoomLeft`，还能写多少（按 `chatRoom` 算）；改发、再问放不下、一次转了超过 20 句给它看，也是它 |
 * | `task_too_long` | 这几句写不进一张任务：超过 20 句、拼起来太长、任务说明放不下（转成任务、bot 自己起、口头建单）；`details` 同上 |
 * | `secret_detected` | 话里有密钥 |
 * | `idempotency_conflict` | 这个 `key` 已经用过，这次的内容不一样：上一次已经做了，这次什么都没做 |
 * | `invalid_arguments` | 句子编号不对、超长、收件人不能进这个项目 |
 * | `external_task` | 转的话里有外部内容，收件人不能读 |
 * | `external_reader_limit`、`readonly_task` | 转成任务时，选的 bot 接不了这样的任务（`checkAssignee`） |
 *
 * 带 `key` 的每个动作都一样：先认重发号，同号同内容返回第一次的结果，同号不同内容是 `idempotency_conflict`，
 * 然后才核 `seen` 和别的。`seen` 不算内容。
 *
 * 请求到达的时刻由路由在最早那一处截取，作为 `at` 传进来，只用来判断到没到期，服务里不再自己取时间：
 * 备料、等写入的时候跨过到期那一刻，不改判。但账本里这一轮已经结束了就是结束了（清扫、使用者先写下了），
 * 不因为请求早到而挽回，也不为此加锁。
 *
 * 给 bot 的另有 `claim_inactive`、`claim_limit`（手上还有一轮没回）、`submission_conflict`、`not_entry`、`route_rejected`（`details` 是 `RouteRejected`）、`dispatch_limit`。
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
  /**
   * 再问一次：`turn_id` 是没回成或到期的那一轮，它的几句排成给同一个 bot 的新一轮。
   * 又没回成时再问的是新的那一轮；已经重新问过的旧一轮不能再点。
   */
  again(i: { turn_id: string; seen: number; key: string }): Promise<Result<{ turn_id: string }>>
  stop(turn_id: string, seen: number): Result<null>
  /** `rest`：没选中的那几句重新排成的几轮，一轮剩下的各排各的；没有就是空的。 */
  toTask(i: {
    chat_id: string
    msgs: number[]
    to: string
    seen: number
    key: string
  }): Promise<Result<{ task_id: string; rest: string[] }>>
  /**
   * `cleaned: false`：已经删了、读不到了，磁盘上的旧副本还没清完；中枢自己接着清，使用者不用做什么。
   * 从来没有过这个对话才是 `not_found`。
   */
  remove(chat_id: string): Result<{ cleaned: boolean }>
  /** 最近有动静的在前。 */
  list(filter?: { workspace?: string }): ChatSummary[]
  /** `after` 只影响 `messages`：只给编号比它大的；轮次和卡片总是全的，状态会变。 */
  view(chat_id: string, after?: number): Result<ChatView>
  /** 输入框要的：能发给谁、此刻默认发给谁。没有 `chat_id` 是新开一个。 */
  compose(i: { workspace: string; chat_id?: string }): Promise<Result<ChatCompose>>

  // ---------- 给 bot 用 ----------

  /** 这份凭据此刻不带编号领得到几轮；和 `claimNext` 同一个判断，只读不写。 */
  waiting(caller: RoleCaller, at: number): number
  /** 同步，接在 `DeliveryHooks.beforeTasks` 上；没有等着的返回 null。 */
  claimNext(caller: RoleCaller, at: number): Result<TurnClaim> | null
  /**
   * 给刚领到的那一次组包。组包前后各核一次：还是 `claim_id` 这一次、还是这份凭据领的、权限还在。
   * 中间被另一份会话接手了，只回 `claim_inactive`，不给别人那一次的编号。
   * 整包由 `layoutChatPack` 收到 8192 字节以内，使用者的话一字不缩。
   */
  pack(caller: RoleCaller, i: TurnClaim & ChatAsked): Promise<Result<ChatClaimData>>
  /**
   * 带编号再领：接手，换新的领取编号；返回的就是这一次的。手上另有一轮没回时是 `claim_limit`，
   * 每个角色同时只回一轮。
   */
  claim(
    caller: RoleCaller,
    i: { turn_id: string; at: number } & ChatAsked,
  ): Promise<Result<ChatClaimData>>
  /**
   * 次序：状态和写法 → 是不是这一次领取、是不是领走它的那份凭据，不是就只回 `claim_inactive`，不带任何编号
   * → 认重发号 → 这一轮是不是已经结束、按 `at` 到没到期 → 查密钥、做事。
   */
  report(
    caller: RoleCaller,
    i: { turn_id: string; at: number; body: unknown },
  ): Promise<Result<ChatReportData>>
  /** 先是这一轮的资料（取走过才有），再是以前的话，近的在前；装法见 `layoutChatPage`。 */
  page(caller: RoleCaller, turn_id: string, part: number): Result<ChatPage>
}

/** 哪一轮的哪一次领取。从领到、组包到返回一路带着它。 */
export interface TurnClaim {
  turn_id: string
  claim_id: string
}
/** 领取时带的。`seen` 是上次回执里的，要是给这个角色、这份凭据的才算数，别的当没带；`rule` 是收得懂总入口的规矩。 */
export interface ChatAsked {
  seen?: string | undefined
  rule?: true | undefined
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
  /**
   * 上次在这个对话里发给谁；没有对话时是总入口；都没有就是 null。
   * 暂停或不合格的总入口不当默认，换成这个对话里上次用的别的 bot；手动选它时照普通 bot 发。
   */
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
  /** 最近一句带外部内容：列表里不露出来。 */
  last_external: boolean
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
  /** 通知怎么样了：`none` 是它收不到通知，要自己来取；`tried` 是通知过，但中枢重启过，不知道成没成。取走以后不再变。 */
  notice:
    | { state: 'none' | 'pending' | 'sent' | 'tried' }
    | { state: 'failed'; result: WakeResultCode; reason: string }
  /** 没回成的原因：`failed` 是它写的，`expired` 是中枢写的。 */
  reason: string | null
  /** 回的那句话的编号。 */
  reply: number | null
  /** 有几句是从别的轮重新排过来的：哪一轮、为什么、哪几句。可以有几个来源；没有就是空的。 */
  from: (ChatRequeue & { msgs: number[] })[]
  done: ChatDone[]
}

/** 对话里的一张任务。和任务页是同一张任务，这里不另存。 */
export interface ChatCard {
  task: TaskView
  stage: TaskStage | null
  stage_note: string | null
  /** 从哪几句起的，每句当时在哪一轮；几句可以来自不同的轮。 */
  from: { turn_id: string; msgs: number[] }[]
  /** 正在等使用者答的那次提问或点头的序号；没有是 null。bot 断开后旧的点头关了，也是 null。 */
  block_seq: number | null
  /** 等使用者看的那份结果。 */
  submission: SubmissionView | null
  /** 这份结果的规范：还在等哪几个角色核，有没有没核过、要使用者自己看的；没有这回事时不写。 */
  norms?: { reviewers: string[]; unchecked: boolean }
  /** 和任务页同一份，都从 `ApprovalsOf` 来；`task.blocked` 里只有原因，不写是哪一件。 */
  approvals: Approval[]
  /** 等使用者看是因为重要动作：每条一个原因。 */
  concerns: ActsConcern[]
  /** 补过的话，从旧到新；`seen` 是这句之后它来领过没有：没有写"还没来领"，来过写"来领过"。只用来显示。 */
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
  | 'playbook_unusable'

export interface EntrySetting {
  role: string
  name: string
  /** null 是这个项目里全部在用的。 */
  can_send_to: string[] | null
  /** 派出的活按哪一页做法；null 是自带的通用约定。 */
  playbook: string | null
  paused: boolean
  /** `playbook_unusable` 只是派不了活，别的照常；其余的按没有总入口处理。`message` 直接显示。 */
  problem: { code: EntryProblem; message: string } | null
  /** 今天从对话里派了几张、在别处交代了几张。 */
  today: { chat: number; relayed: number }
}

export interface EntrySaved {
  /** 保存后的；取消了是 null。 */
  setting: EntrySetting | null
  note: string | null
}

export interface EntryInput {
  /** null 是取消总入口，其余几项不看。 */
  role: string | null
  can_send_to: string[] | null
  /** 只能是开普通任务的页；null 是自带的通用约定。 */
  playbook: string | null
  paused: boolean
}

/** 一次决定的结果：要写的事件、每个动作对应哪几句、总入口要说的话（编号由对话服务给）。 */
export interface RouteOutcome {
  events: EventInput[]
  done: (Omit<ChatDone, 'reply'> & { text?: string })[]
}

export interface EntryService {
  /**
   * 此刻能用的总入口是谁、派出的活按哪一页做法；没设、暂停、不合格都是 null。同步现读：领取时写不写成
   * 总入口的一轮、默认发给谁，都要和写入在同一段里判。`page` 为 null 是自带的通用约定；写着的那一样用不了时
   * 是失败，角色仍是总入口，只是派不了活。
   */
  usable(workspace: string): { role: string; page: Result<string | null> } | null
  /** 没设返回 null；不合格的照样返回，`problem` 写原因。 */
  setting(workspace: string): Promise<EntrySetting | null>
  /**
   * 项目文件里已经有的 `entry`，但不是总入口的写法（按没设处理）：原样给出来，页面在保存按钮旁写明会换掉它。
   * 没有就是 null。
   */
  leftover(workspace: string): Promise<string | null>
  /**
   * 这份设置（连同 `leftover`）此刻的版本。页面先读它、再读设置，保存时带回来：中间变了的，带回来的就是旧的。
   */
  version(workspace: string): Promise<string>
  /**
   * 保存、暂停、取消都是它，返回时已经算数。`note` 是要写给使用者看的（没能记进历史）。`seen` 是页面看到的版本，在写入锁里核对，
   * 对不上是 `chat_changed`，什么都没写。
   */
  save(workspace: string, i: EntryInput, seen: string): Promise<Result<EntrySaved>>
  /**
   * `base` 是没缩过的普通那一包；加上名单和任务，用 `layoutChatPack` 把整包收到 8192 字节以内。
   * `rule` 为假时排版之前就不放那段规矩，其余一字不差。返回的函数在最后一次等待之后才调用，名单和任务都按那一刻的算：给出去的不会是旧名单。
   */
  pack(turn: ChatTurn, base: ChatPack, rule: boolean): Promise<() => Result<EntryPack>>
  /**
   * 先异步读好文件，返回的函数在写入那个同步段里再核一遍，算出要一起写的。
   * 派给它自己的，有空位的当场领走，领取也在要写的里面。
   * 按次序一项项试：前面的派出、补进、停掉以后，后面的还成不成立。任何一项不成立就整批不成立，
   * 原因和第几项交给总入口（`route_rejected`），什么都没变。`at` 是写下的时刻；到没到期对话服务已经按到达的
   * 时刻核过，补进、停掉的依据里由它补上到达的时刻。
   */
  route(
    caller: RoleCaller,
    turn: ChatTurn,
    actions: EntryAction[],
  ): Promise<Result<(at: number) => Result<RouteOutcome>>>
  /**
   * 口头建任务，按这个次序。1、2 每次等待以后都重来一遍，3、4 在写入那个同步段里核：
   * 1. `mayCreate`：此刻是不是总入口；通过时给出没写做法时按哪一页，和 `usable` 的 `page` 一样；
   * 2. 按整个请求认重发号：相同的返回原来那次，不同的一律 `idempotency_conflict`；
   * 3. 真要新建的：`mayAssign` 指给的人在不在名单、接不接得了；填了做法的，`mayOpen` 这一页有没有指定给它用
   *    （没指定的和不存在的同一句），`mayGive` 用到的人（含候补）是不是都在名单里；
   * 4. `quotaLeft`：今天到数了是 `dispatch_limit`。
   */
  mayCreate(caller: RoleCaller, workspace: string): Result<{ page: Result<string | null> }>
  mayAssign(role: string, workspace: string, assignee: string): Result<null>
  /** 这一页最近一次从没有到有的时刻，给 `mayOpen` 用；要读历史，所以单独一步。 */
  pageAdded(snapshot: KnowledgeSnapshot, page: string): Promise<Result<number | null>>
  mayOpen(workspace: string, page: string, added: number | null): Result<null>
  mayGive(role: string, workspace: string, people: readonly string[]): Result<null>
  quotaLeft(workspace: string, at: number): Result<null>
}
