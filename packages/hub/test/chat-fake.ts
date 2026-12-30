import {
  type ApprovalDecision,
  type ApprovalVoid,
  ASSIGNEE_FIX,
  approvalDecision,
  approvalLimit,
  BRIEF_READ_FIRST_BYTES,
  briefExtraLeft,
  CHAT_BEFORE_CHARS_MAX,
  CHAT_BEFORE_ITEMS_MAX,
  CHAT_BEFORE_TURNS_MAX,
  CHAT_CLAIM_MINUTES,
  CHAT_EXTERNAL_HIDDEN,
  CHAT_MSGS_MAX,
  CHAT_OVERDUE_MINUTES,
  CHAT_SLOW_SECONDS,
  type ChatClaimData,
  type ChatDone,
  type ChatEnd,
  type ChatLine,
  type ChatMaterialLine,
  type ChatPack,
  type ChatReportData,
  type ChatReportRequest,
  type ChatRequeue,
  type ClaimView,
  canSeeTask,
  chatBeforeMore,
  chatReportProblem,
  chatReportRequest,
  chatReportTexts,
  chatRoom,
  checkAssignee,
  codePoints,
  DELIVERY_GOAL_MAX,
  type Did,
  didList,
  ENTRY_DAILY_CHAT_MAX,
  ENTRY_DAILY_RELAYED_MAX,
  ENTRY_HELD_CHARS_MAX,
  ENTRY_HELD_MSGS_MAX,
  ENTRY_NO_NOTICE,
  ENTRY_ROSTER_MAX,
  ENTRY_SELF,
  ENTRY_TASK_BY,
  ENTRY_TASKS_MAX,
  ENTRY_TITLE_MAX,
  ENTRY_WHAT_MAX,
  type EntryAction,
  type EntryPack,
  type EventPayload,
  entryRule,
  eventPayloads,
  fail,
  findHighConfidenceSecrets,
  type HandoffBasis,
  type HandoffTaskRequest,
  type ImportantThing,
  isTerminalStatus,
  layoutChatPack,
  layoutChatPage,
  leastBriefApproval,
  mergeMsgs,
  type NotesUnread,
  noteCharsLeft,
  noteText,
  ok,
  type Principal,
  type ProtocolErrorCode,
  type Provenance,
  parseRoleActor,
  type Result,
  type RoomLeft,
  type RouteRejected,
  reportStatusProblem,
  roleActor,
  TASK_STAGE_LABELS,
  type TaskBasis,
  type TaskView,
  taskStage,
  taskStageNote,
  titleNote,
  USER_ACTOR,
  viaOf,
  visibilityOfTask,
  type WakeResultCode,
  wakeResultPhrase,
} from '@raindown/core'
import { PINNED_GENERAL } from '../../core/test/helpers.ts'
import { ENTRY_UNRECORDED, entryProblem } from '../src/chat/entry.ts'
import type {
  ChatAsked,
  ChatCard,
  ChatMessage,
  ChatRecipient,
  ChatService,
  ChatTurn,
  ChatTurnView,
  EntryInput,
  EntryService,
  EntrySetting,
  RouteOutcome,
  TurnClaim,
} from '../src/chat/types.ts'
import type {
  ActsConcern,
  ActsVerdict,
  Approval,
  ApprovalService,
  NoteService,
} from '../src/delivery/approval.ts'
import type { RoleCaller } from '../src/delivery/hooks.ts'

/** 照此刻看到的版本保存总入口。 */
/** 截短的留一个省略号。 */
const short = (text: string, max: number) =>
  [...text].length <= max ? text : `${[...text].slice(0, max - 1).join('')}…`
/** 现在是谁在做：领过的看最后是谁领的，没领过的看指给谁。 */
const doneBy = (t: TaskView): string => {
  const by = t.status === 'queued' ? null : (t.last_claimant ?? null)
  return by === 'user' ? ENTRY_TASK_BY.user : (by?.replace('role:', '') ?? (t.assignee as string))
}

export const saveEntry = async (entry: EntryService, workspace: string, i: EntryInput) =>
  entry.save(workspace, i, await entry.version(workspace))

/**
 * `ChatService`、`EntryService`、点头和补话的假实现（add-conversation 1.5）：全在内存、有状态，按 design 的规则答，
 * 页面不等后端就能做完。`CHAT_FAKE` 里 D15 表的每种状态各有一份现成数据，都是用下面这些动作走出来的，
 * 不是手拼的；bot 那一头用返回的 `bot` 触发，时间用 `advance` 推。
 */

const SECOND = 1000
const MINUTE = 60 * SECOND

const hex = (n: number) => n.toString(16).padStart(16, '0')
const chatOf = (n: number) => `h-${hex(n)}`

export const CHAT_FAKE = {
  /** 设了总入口的项目、没设的、设了但不合格的、暂停的。 */
  workspaces: {
    entry: 'ws/demo-app',
    plain: 'ws/demo-site',
    broken: 'ws/demo-docs',
    paused: 'ws/demo-shop',
    /** 项目文件里的 `entry` 早就写着别的东西：按没设处理，保存总入口时会换掉它。 */
    leftover: 'ws/demo-blog',
  },
  /** `cc` 要自己来取；`dd` 的通知发不出去；`bb` 能读外部内容。 */
  roles: { entry: 'demo-bot', aa: 'aa', bb: 'bb', pull: 'cc', unreachable: 'dd' },
  /** 每种状态的对话。"一句话也没有"和"没设总入口"看 `compose`，不带 `chat_id`。 */
  chats: {
    /** 已发出，等它来取。 */
    waiting: chatOf(1),
    /** 收件人不会收到通知。 */
    pull: chatOf(2),
    notice_failed: chatOf(3),
    claimed: chatOf(4),
    /** 90 秒没来取。 */
    slow: chatOf(5),
    /** 15 分钟没来取。 */
    overdue: chatOf(6),
    /** 它说没做成。 */
    failed: chatOf(7),
    /** 取走了 10 分钟没回。 */
    expired: chatOf(8),
    stopped: chatOf(9),
    replied: chatOf(10),
    /** 总入口：有一句没有处理，有一句问回来还挂着。 */
    routed: chatOf(11),
    /** 改发给了别的 bot。 */
    moved: chatOf(12),
    /** 选一句转成任务，其余重新发了。 */
    rest: chatOf(13),
    /** 派出去几张：待领、在做、已完成。 */
    dispatched: chatOf(14),
    /** 有卡片在等点头。 */
    approval: chatOf(15),
    /** 等你看，因为重要动作：D12 的每种原因各一张。 */
    concerns: chatOf(16),
    /** 已经交了、想补话。 */
    submitted: chatOf(17),
    /** 有外部内容的话，转给过别的 bot。 */
    external: chatOf(18),
    /** 在等点头的时候 bot 断开了：卡片关了，给换人或停。 */
    disconnected: chatOf(19),
    /** 通知过，但中枢重启过，不知道成没成。 */
    notice_tried: chatOf(20),
  },
} as const

interface FakeRole extends Omit<ChatRecipient, 'is_entry'> {
  workspaces: string[]
  can: Principal['can']
  /** 通知发给它时的结果。 */
  notice: WakeResultCode
}
type FakeMessage = Omit<ChatMessage, 'turn_id' | 'ignored'>
interface FakeTurn extends ChatTurn {
  since: number
  claimed_at: number | null
  notice: WakeResultCode | 'tried' | null
  reason: string | null
  reply: number | null
  from: ChatTurnView['from']
  done: ChatDone[]
  /** 每一句什么时候进这一轮的：一句话此刻在哪一轮，看最晚的那次。 */
  joined: Map<number, number>
  /** 领取它的是哪份凭据。 */
  credential: string | null
  /** 回完的那次请求：同号同内容回原结果。 */
  answered: { key: string | null; body: string; data: ChatReportData } | null
}
interface FakeChat {
  chat_id: string
  workspace: string
  seen: number
  messages: FakeMessage[]
  turns: FakeTurn[]
  /** 总入口问回来、还挂着的，按问的是哪一位分开：换了总入口不带给新的。 */
  held: Map<string, number[]>
  /** 给过哪些 `seen`，各是给谁、哪份凭据的。 */
  receipts: { seen: string; role: string; credential: string }[]
  last_to: string
  last_at: number
}
/** `key` 是重发号，按任务和角色（`by`）认；`asked_in` 是在哪一版问的。 */
type Asked = Approval & { key: string; by: string; asked_in: number }
interface FakeTask {
  view: TaskView
  /** 建它的那条事件：按真的格式核过，只读、来源标记都在这里。 */
  created: EventPayload<'task.created'>
  chat: string | null
  from: ChatCard['from']
  /** 第几版。 */
  rev: number
  approvals: Asked[]
  /** 使用者答了、它还没重新领取：这时只能报失败。 */
  answered: boolean
  concerns: ActsConcern[]
  /** `confirmed`：它交结果时带回过编号。`seen` 只用来显示。 */
  notes: (ChatCard['notes'][number] & { key: string; confirmed: boolean })[]
  submission: ChatCard['submission']
  block_seq: number | null
  /** 最近一次领取，结束了的也算；`stop`：换手前要先确认它停下。 */
  latest: { claim_id: string; stop: boolean } | null
  /** 全部领取，从旧到新。 */
  claims: ClaimView[]
  /** 最近一次换人、退回、结束的序号：总入口那一包之后变过就不能补、不能停。 */
  changed: number
}
interface FakeSetting {
  role: string
  can_send_to: string[] | null
  playbook: string | null
  paused: boolean
}

export interface ChatFakeOptions {
  /** 起始时刻（毫秒），默认 2026-01-01T08:00:00Z。 */
  now?: number
  /** `false`：不放现成的对话和总入口，角色和项目照旧。 */
  seed?: boolean
}

export function createChatFake(o: ChatFakeOptions = {}) {
  let now = o.now ?? Date.parse('2026-01-01T08:00:00.000Z')
  let seq = 0
  let serial = 0x1000
  let nextChat = 0x100
  const W = CHAT_FAKE.workspaces
  const all = Object.values(W) as string[]
  const role = (id: string, name: string, more: Partial<FakeRole> = {}): [string, FakeRole] => [
    id,
    {
      id,
      name,
      workspaces: all,
      can: [],
      notifiable: true,
      reads_external: false,
      notice: 'ok',
      ...more,
    },
  ]
  const roles = new Map<string, FakeRole>([
    role('demo-bot', '总管', { can: ['task_create'] }),
    role('aa', '查订单'),
    role('bb', '看反馈', { reads_external: true }),
    role('cc', '写文案', { notifiable: false }),
    role('dd', '改页面', { notice: 'http_404' }),
    // 名字恰好叫 owner 的 bot：转它的话要和使用者自己的话分得清。
    role('owner', '记账'),
  ])
  const settings = new Map<string, FakeSetting>()
  const leftovers = new Map<string, string>([[W.leftover, 'index.ts']])
  /** 断开了的 bot。 */
  const offline = new Set<string>()
  const chats = new Map<string, FakeChat>()
  const tasks = new Map<string, FakeTask>()
  /** 删过的对话。 */
  const removed = new Set<string>()
  /** 重发号 → 第一次的内容和结果。 */
  const keys = new Map<string, { body: string; data: unknown }>()

  const iso = (ms: number) => new Date(ms).toISOString()
  const id = (prefix: string) => `${prefix}-${hex(++serial)}`
  const no = (code: ProtocolErrorCode, message: string, details?: unknown): Result<never> =>
    fail('failure', code, message, details)
  const bad = (message: string): Result<never> => fail('usage', 'invalid_arguments', message)
  const gone = () => no('not_found', '没有这个对话')
  const stale = () => no('chat_changed', '这个对话刚才有了变化，请看过再点')
  const conflict = () => no('idempotency_conflict', '上一次已经送出去了，这次改过的没有送')
  const inactive = () => no('claim_inactive', '这次领取已经作废了，请停手')
  /** 记一条事件：返回序号，并当成页面要带回的那个。 */
  const event = (chat: FakeChat): number => {
    chat.seen = ++seq
    chat.last_at = now
    return seq
  }
  const once = <T>(key: string, content: unknown, run: () => Result<T>): Result<T> => {
    const body = JSON.stringify(content)
    const before = keys.get(key)
    if (before !== undefined) return before.body === body ? ok(before.data as T) : conflict()
    const r = run()
    if (r.ok) keys.set(key, { body, data: r.data })
    return r
  }
  const nameOf = (role: string) => roles.get(role)?.name ?? role

  // ---------- 找东西 ----------

  /** 到期没回的先记成 `expired`：不管清扫跑没跑，读到的都一样。 */
  const sweep = (at = now) => {
    for (const chat of chats.values())
      for (const t of chat.turns)
        if (t.state === 'claimed' && t.due_at !== null && Date.parse(t.due_at) <= at) {
          close(chat, t, 'expired')
          t.reason = `取走 ${CHAT_CLAIM_MINUTES} 分钟了还没回`
        }
  }
  const findTurn = (turn_id: string, at = now): { chat: FakeChat; turn: FakeTurn } | null => {
    sweep(at)
    for (const chat of chats.values()) {
      const turn = chat.turns.find((t) => t.turn_id === turn_id)
      if (turn) return { chat, turn }
    }
    return null
  }
  const msg = (chat: FakeChat, n: number) => chat.messages[n - 1] as FakeMessage
  const textsOf = (chat: FakeChat, msgs: number[]) => msgs.map((n) => msg(chat, n).text)
  /** 转来的资料跟着那句话走：这一轮有哪几句，就给那几句带的。 */
  const refsOf = (chat: FakeChat, msgs: number[]) =>
    mergeMsgs(...msgs.map((n) => msg(chat, n).refs))
  /** 这句话此刻在哪一轮。 */
  const latestTurn = (chat: FakeChat, n: number): FakeTurn | undefined =>
    chat.turns
      .filter((t) => t.joined.has(n))
      .sort((a, b) => (a.joined.get(n) as number) - (b.joined.get(n) as number))
      .at(-1)
  const openTurns = (chat: FakeChat, role: string) =>
    chat.turns.filter((t) => t.role === role && t.state !== 'ended')
  const tasksOf = (chat_id: string) => [...tasks.values()].filter((t) => t.chat === chat_id)

  // ---------- 轮次 ----------

  function close(chat: FakeChat, turn: FakeTurn, how: ChatEnd) {
    turn.state = 'ended'
    turn.how = how
    event(chat)
  }
  /** 排成一轮，或并进还没被取走的那一轮；`from` 是从哪一轮重新排过来的。 */
  const enqueue = (
    chat: FakeChat,
    to: string,
    msgs: number[],
    from: ChatRequeue | null = null,
  ): FakeTurn => {
    const who = roles.get(to) as FakeRole
    const wait_seq = event(chat)
    chat.last_to = to
    const isEntry = usableEntry(chat.workspace)?.role === to
    const notice = who.notifiable ? who.notice : null
    let turn = openTurns(chat, to).find((t) => t.state === 'waiting')
    // 总入口还没回又说了话：并进同一轮，当前领取作废，算新的一次等待（D7）。
    const busy = isEntry ? openTurns(chat, to).find((t) => t.state === 'claimed' && t.entry) : null
    if (!turn && busy) {
      Object.assign(busy, {
        state: 'waiting',
        claim_id: null,
        claimed_seq: null,
        claimed_at: null,
        due_at: null,
        credential: null,
        since: now,
        wait_seq,
        notice,
      })
      turn = busy
    }
    if (!turn) {
      turn = {
        turn_id: id('q'),
        chat_id: chat.chat_id,
        workspace: chat.workspace,
        role: to,
        state: 'waiting',
        msgs: [],
        claim_id: null,
        claimed_seq: null,
        claimed_at: null,
        due_at: null,
        credential: null,
        how: null,
        wait_seq,
        entry: isEntry,
        since: now,
        notice,
        reason: null,
        reply: null,
        from: [],
        joined: new Map(),
        done: [],
        answered: null,
      }
      chat.turns.push(turn)
    }
    turn.msgs = mergeMsgs(turn.msgs, msgs)
    for (const n of msgs) turn.joined.set(n, wait_seq)
    if (from !== null) turn.from.push({ ...from, msgs: mergeMsgs(msgs) })
    return turn
  }
  const say = (chat: FakeChat, m: Omit<FakeMessage, 'n' | 'at'>): number => {
    const n = chat.messages.length + 1
    chat.messages.push({ n, at: iso(now), ...m })
    return n
  }
  /**
   * 再排进这几句，它没回的话合起来装不装得下：取走了没回的、等着的、总入口挂着的都算，用真的编号。
   * 所有要排队的地方都先问它，放不下就什么都不改。`text` 是这次新写的一句。
   */
  const room = (
    chat: FakeChat | undefined,
    workspace: string,
    to: string,
    more: number[],
    text?: string,
  ): Result<null> => {
    const held = usableEntry(workspace)?.role === to ? (chat?.held.get(to) ?? []) : []
    const msgs = chat
      ? mergeMsgs(...openTurns(chat, to).map((t) => t.msgs), held, more)
      : ([] as number[])
    const said = msgs.map((n): [number, string] => [n, msg(chat as FakeChat, n).text])
    if (text !== undefined) said.push([(chat?.messages.length ?? 0) + 1, text])
    const r = chatRoom(said)
    if (r.ok) return ok(null)
    const why =
      text === undefined
        ? '它手上没回的话已经很多，放不下这几句，等它回了再来'
        : said.length > CHAT_MSGS_MAX
          ? `一次最多 ${CHAT_MSGS_MAX} 句，等它回了再接着说`
          : `太长了，这句最多还能写 ${r.chars} 个字`
    return no('chat_full', why, r.left)
  }
  const recipient = (workspace: string, to: string): Result<FakeRole> => {
    const r = roles.get(to)
    return r?.workspaces.includes(workspace) ? ok(r) : bad('它不能进这个项目，请换一个')
  }
  const both = (first: Result<null>, then: () => Result<null>) => (first.ok ? then() : first)
  /** 能不能把这样的任务交给它：和真的建单用同一个核对。 */
  const assignable = (
    workspace: string,
    to: string,
    task: { readonly?: boolean; external?: boolean } = {},
  ): Result<null> => {
    const r = roles.get(to) as FakeRole
    const code = checkAssignee(
      {
        id: r.id,
        kind: 'automated',
        workspaces: r.workspaces,
        can: r.can,
        reads_external: r.reads_external,
      },
      { workspace, readonly: task.readonly === true, external: task.external === true, pages: [] },
    )
    return code === null ? ok(null) : no(code, ASSIGNEE_FIX[code])
  }

  // ---------- 任务 ----------

  /**
   * 这几句写不写得进任务要求：最多依据几句、拼起来多长、任务说明放不放得下（留着一件写到最长的点头）。
   * 建单之前都先问它，放不下就什么都不改。
   */
  const goalFits = (
    workspace: string,
    texts: readonly string[],
    readonly = false,
    title_note: string | null = null,
  ): Result<null> => {
    if (texts.length > CHAT_MSGS_MAX)
      return no('task_too_long', `一张任务最多选 ${CHAT_MSGS_MAX} 句，请少选几句`, {
        chars_left: 0,
      } satisfies RoomLeft)
    const goal = texts.join('\n')
    if (goal.length > DELIVERY_GOAL_MAX) {
      const rest = goal.length - (texts.at(-1) as string).length
      return no('task_too_long', `合起来 ${goal.length} 字，一张任务最多 ${DELIVERY_GOAL_MAX} 字`, {
        chars_left: Math.max(0, DELIVERY_GOAL_MAX - rest),
      } satisfies RoomLeft)
    }
    const left = (text: string) =>
      -BRIEF_READ_FIRST_BYTES +
      briefExtraLeft(
        { id: `t-${hex(0)}`, workspace, contract: { goal: text }, readonly, title_note },
        readonly ? {} : { approval: leastBriefApproval([]) },
      )
    return left(goal) >= 0
      ? ok(null)
      : no('task_too_long', '太长了，任务说明里放不下', {
          bytes_left: Math.max(0, left('')),
        } satisfies RoomLeft)
  }

  /** 每句当时在哪一轮；几句来自不同的轮就有几条。 */
  const sourcesOf = (chat: FakeChat, msgs: number[]): ChatCard['from'] => {
    const by = new Map<string, number[]>()
    for (const n of mergeMsgs(msgs)) {
      const turn_id = (latestTurn(chat, n) as FakeTurn).turn_id
      by.set(turn_id, [...(by.get(turn_id) ?? []), n])
    }
    return [...by].map(([turn_id, from]) => ({ turn_id, msgs: from }))
  }
  const newTask = (i: {
    workspace: string
    goal: string
    title?: string
    assignee: string
    by: string
    basis: TaskBasis
    chat: string | null
    msgs?: number[]
    readonly?: boolean
    provenance?: Provenance
    sign_off?: boolean
    deliverable: string
  }): FakeTask => {
    const task_id = `t-${hex(++serial)}`
    const created = eventPayloads['task.created'].parse({
      contract: {
        kind: 'delivery',
        goal: i.goal,
        workspace: i.workspace,
        owner: 'user',
        deliverable: i.deliverable,
        assignee: i.assignee,
        ...(i.title === undefined ? {} : { title: i.title }),
        ...(i.sign_off ? { owner_sign_off: true } : {}),
      },
      deliverable: { ...PINNED_GENERAL, name: i.deliverable },
      basis: i.basis,
      ...(i.readonly ? { readonly: true } : {}),
      ...(i.provenance ? { provenance: i.provenance } : {}),
    })
    const view: TaskView = {
      id: task_id,
      workspace: i.workspace,
      status: 'queued',
      contract: created.contract,
      deliverable: created.deliverable as TaskView['deliverable'],
      assignee: i.assignee,
      claim: null,
      created_at: iso(now),
      updated_at: iso(now),
      started_at: null,
      finished_at: null,
      blocked: null,
      created_by: i.by,
      basis: i.basis,
      last_claimant: null,
    }
    const chat = i.chat === null ? undefined : chats.get(i.chat)
    const task: FakeTask = {
      view,
      created,
      chat: i.chat,
      from: chat ? sourcesOf(chat, i.msgs ?? []) : [],
      rev: 1,
      approvals: [],
      answered: false,
      concerns: [],
      notes: [],
      submission: null,
      block_seq: null,
      latest: null,
      claims: [],
      changed: ++seq,
    }
    tasks.set(task_id, task)
    if (chat) chat.seen = seq
    return task
  }
  const touch = (t: FakeTask, change: Partial<TaskView>) => {
    t.view = { ...t.view, updated_at: iso(now), ...change }
  }
  /** 写一次新的领取：不管是它自己领的，还是使用者转给它、使用者接管的。 */
  const newClaim = (t: FakeTask, claimant: string, more: Partial<ClaimView>): ClaimView => {
    const claim: ClaimView = {
      claim_id: id('c'),
      task_id: t.view.id,
      claimant,
      credential: null,
      assigned_by: null,
      due_at: iso(now + 60 * MINUTE),
      paused_at: null,
      claimed_at: iso(now),
      state: 'active',
      ended_at: null,
      end_reason: null,
      ...more,
    }
    t.latest = { claim_id: claim.claim_id, stop: parseRoleActor(claimant) !== null }
    t.claims.push(claim)
    return claim
  }
  const startTask = (t: FakeTask, role: string): string => {
    // 等点头时换会话：换新编号，任务仍在等。
    const waits = t.view.status === 'blocked'
    const claim = newClaim(t, roleActor(role), {
      credential: { id: 'tok_000000000001', role_id: role, kind: 'automated', delegate: false },
      paused_at: waits ? iso(now) : null,
    })
    for (const n of t.notes) n.seen = true
    t.answered = false
    touch(t, {
      ...(waits ? {} : { status: 'running' }),
      claim,
      started_at: iso(now),
      last_claimant: claim.claimant,
    })
    return claim.claim_id
  }
  const isOpen = (a: Approval) => a.state === 'waiting' || a.state === 'agreed'
  /** 在等的和同意了还没用的从此不算：发生过就不再恢复。 */
  const voidOpen = (t: FakeTask, why: ApprovalVoid) => {
    for (const a of t.approvals) if (isOpen(a)) Object.assign(a, { state: 'void', why })
  }
  const endTask = (t: FakeTask, status: 'done' | 'failed' | 'cancelled') => {
    t.changed = ++seq
    t.block_seq = null
    t.answered = false
    if (status !== 'done') voidOpen(t, status)
    if (t.latest) t.latest.stop = false
    touch(t, { status, claim: null, blocked: null, finished_at: iso(now) })
  }
  const heldBy = (role: string) =>
    [...tasks.values()].filter(
      (t) => t.view.claim?.claimant === roleActor(role) && t.view.status === 'running',
    ).length

  /** 补话先不收的原因；能收是 null。 */
  const noteRefusal = (t: Pick<FakeTask, 'notes'> & { view: Pick<TaskView, 'status'> }) => {
    if (isTerminalStatus(t.view.status)) return '已经结束了。要接着做请另派一张'
    if (t.view.status === 'verifying') return '已经交了。要改请退回并写一句，或另派一张'
    return noteCharsLeft(unreadOf(t.notes)) === 0
      ? '补的话太多了，等它交上来再补，或停掉另派一张'
      : null
  }
  const unreadOf = (notes: FakeTask['notes']) =>
    notes.filter((n) => !n.confirmed).map((n) => n.text)
  /** 点头那一段最少要占的（总留着问得了一件的地方），连同没确认过的补话，放进这张任务的说明还剩多少字节。 */
  const briefLeft = (t: FakeTask, asked: readonly Approval[], unread: string[]): number => {
    const approval = leastBriefApproval(
      asked.map((a) => ({
        approval_id: a.approval_id,
        state: a.state,
        ...(a.state === 'void' ? { why: a.why } : {}),
        action: a.action,
        target: a.target,
        detail: a.detail,
        ...(a.note === null ? {} : { note: a.note }),
      })),
    )
    const read = t.notes.filter((n) => n.confirmed).length
    const { goal, context } = t.created.contract
    const left = briefExtraLeft(
      {
        id: t.view.id,
        workspace: t.view.workspace,
        contract: { goal, ...(context === undefined ? {} : { context }) },
        readonly: t.created.readonly === true,
        title_note: titleNote(t.view, { external: t.created.provenance !== undefined }),
      },
      {
        ...(t.created.readonly === true ? {} : { approval }),
        ...(unread.length + read === 0
          ? {}
          : { notes: { ...(unread.length > 0 ? { unread } : {}), ...(read > 0 ? { read } : {}) } }),
      },
    )
    return left - BRIEF_READ_FIRST_BYTES
  }
  /** 再补这一句放不放得下：条数、字数和任务说明的字节，碰到哪个就按哪个写还能写多少。 */
  const noteFits = (t: FakeTask, notes: FakeTask['notes'], text: string): Result<null> => {
    const unread = unreadOf(notes)
    // 补了话，同意了还没用的就不算了。
    const asked = t.approvals.map((a) =>
      a.state === 'agreed' ? ({ ...a, state: 'void', why: 'note' } as const) : a,
    )
    const left = (last: string) => briefLeft(t, asked, [...unread, last])
    const chars = noteCharsLeft(unread)
    const over = codePoints(text) > chars
    const kept = over ? Array.from(text).slice(0, chars).join('') : text
    if (chars === 0)
      return no('note_refused', '补的话太多了，等它交上来再补，或停掉另派一张', { chars_left: 0 })
    if (left(kept) < 0)
      return no('note_refused', '太长了，任务说明里放不下，请写短一点', {
        bytes_left: Math.max(0, left('')),
      })
    return over
      ? no('note_refused', `太长了，还能写 ${chars} 个字`, { chars_left: chars })
      : ok(null)
  }
  /** 补话之后，同意了还没用的不再算数（D11）。 */
  const addNote = (t: FakeTask, text: string, key: string, from: 'owner' | 'entry') => {
    const note_id = id('n')
    t.notes.push({ note_id, text, at: iso(now), from, seen: false, confirmed: false, key })
    for (const a of t.approvals)
      if (a.state === 'agreed') Object.assign(a, { state: 'void', why: 'note' })
    touch(t, {})
    return note_id
  }
  /** 交结果时怎么对（D12 的表）；`acts` 只有约定写了才有，这里的约定都没写。 */
  const verdictOf = (t: FakeTask, did: Did[] | undefined): ActsVerdict => {
    if (did === undefined)
      return t.approvals.some((a) => a.asked_in === t.rev)
        ? { kind: 'invalid', message: '这一版问过点头：请写明做了哪几件，没做就交空列表' }
        : { kind: 'none' }
    const concerns: ActsConcern[] = []
    const named = new Set<string>()
    for (const d of did) {
      if (!('approval_id' in d)) {
        concerns.push({ why: 'unasked', thing: d })
        continue
      }
      const a = t.approvals.find((x) => x.approval_id === d.approval_id)
      if (!a || a.state === 'waiting') return { kind: 'invalid', message: '没有这个点头编号' }
      named.add(a.approval_id)
      const thing = { action: a.action, target: a.target, detail: a.detail }
      if (a.state === 'declined') concerns.push({ why: 'declined', thing })
      if (a.state === 'void') concerns.push({ why: 'void', thing, void: a.why })
      // 用掉的只能是上一版交过、又被退回的。
      if (a.state === 'used') concerns.push({ why: 'void', thing, void: 'returned' })
    }
    for (const { approval_id, state, action, target, detail } of t.approvals)
      if (state === 'agreed' && !named.has(approval_id))
        concerns.push({ why: 'unreported', thing: { action, target, detail } })
    if (did.length === 0) concerns.push({ why: 'empty' })
    return concerns.length > 0 ? { kind: 'owner', concerns } : { kind: 'clear' }
  }

  // ---------- 总入口 ----------

  const day = () => iso(now).slice(0, 10)
  const today = (workspace: string) => {
    const mine = [...tasks.values()].filter(
      (t) => t.view.workspace === workspace && t.view.created_at.startsWith(day()),
    )
    return {
      chat: mine.filter((t) => t.view.basis?.kind === 'chat' && t.view.basis.via === 'entry')
        .length,
      relayed: mine.filter((t) => t.view.basis?.kind === 'relayed').length,
    }
  }
  const problemOf = (workspace: string, s: FakeSetting): EntrySetting['problem'] => {
    const r = roles.get(s.role)
    const wrong = (code: Parameters<typeof entryProblem>[0]) => ({
      code,
      message: entryProblem(code, r?.name ?? s.role),
    })
    if (!r) return wrong('role_missing')
    if (!r.workspaces.includes(workspace)) return wrong('not_in_project')
    if (r.reads_external) return wrong('reads_external')
    return r.can.includes('task_create') ? null : wrong('no_task_create')
  }
  const settingOf = (workspace: string): EntrySetting | null => {
    const s = settings.get(workspace)
    if (!s) return null
    return {
      ...s,
      name: roles.get(s.role)?.name ?? s.role,
      problem: problemOf(workspace, s),
      today: today(workspace),
    }
  }
  function usableEntry(workspace: string): FakeSetting | null {
    const s = settings.get(workspace)
    return s && !s.paused && problemOf(workspace, s) === null ? s : null
  }
  /** 能派给哪几个别的 bot：在名单里、能进项目。派给它自己的不看名单。 */
  const canSendTo = (workspace: string, s: FakeSetting): FakeRole[] =>
    [...roles.values()].filter(
      (r) =>
        r.id !== s.role &&
        r.workspaces.includes(workspace) &&
        (s.can_send_to === null || s.can_send_to.includes(r.id)),
    )
  const notEntry = () =>
    no(
      'not_entry',
      '只有这个项目的总入口能建任务。请使用者在项目页把你设为总入口，或用 task_propose 提建议',
    )
  const wholeText = (chat: FakeChat, msgs: number[]) => textsOf(chat, msgs).join('\n')

  const routeNow = (
    who: string,
    turn: ChatTurn,
    actions: EntryAction[],
    at: number,
    maxActive = 1,
  ): Result<RouteOutcome & { apply: () => ChatDone[] }> => {
    const s = usableEntry(turn.workspace)
    if (s?.role !== who) return notEntry()
    const chat = chats.get(turn.chat_id) as FakeChat
    const problems: RouteRejected['problems'] = []
    const wrong = (action: number | null, message: string, left?: RoomLeft) =>
      problems.push({ action, message, ...(left === undefined ? {} : { left }) })
    const used = new Set(actions.flatMap((a) => a.msgs))
    const foreign = [...used].filter((n) => !turn.msgs.includes(n))
    if (foreign.length > 0) wrong(null, `第 ${foreign.join('、')} 句不在这一轮里`)
    const missed = turn.msgs.filter((n) => !used.has(n))
    if (missed.length > 0) wrong(null, `第 ${missed.join('、')} 句没有去向`)
    const names = canSendTo(turn.workspace, s).map((r) => r.id)
    names.push(who)
    const mine = tasksOf(turn.chat_id).filter((t) => t.view.created_by === roleActor(who))
    // 不在这一轮里的上面已经写明，往下只拿这一轮的话试。
    const own = (a: EntryAction) => a.msgs.filter((n) => turn.msgs.includes(n))
    /** 按次序试到这一步时，这几张任务是什么样。 */
    const sim = new Map(
      mine.map((t) => [t.view.id, { t, status: t.view.status, notes: [...t.notes] }]),
    )
    const tryAction = (a: EntryAction): Result<null> => {
      if (a.op === 'dispatch')
        return names.includes(a.to)
          ? both(assignable(turn.workspace, a.to, { readonly: a.readonly === true }), () =>
              goalFits(
                turn.workspace,
                textsOf(chat, own(a)),
                a.readonly === true,
                titleNote(
                  {
                    basis: {
                      kind: 'chat',
                      chat_id: turn.chat_id,
                      msgs: mergeMsgs(own(a)),
                      via: 'entry',
                    },
                    contract: { title: a.title },
                  },
                  { external: false },
                ),
              ),
            )
          : bad(`不能派给 ${nameOf(a.to)}`)
      if (a.op !== 'attach' && a.op !== 'stop') return ok(null)
      const now1 = sim.get(a.task)
      if (!now1) return bad(`${a.task} 不是你在这个对话里建的`)
      const { t } = now1
      if (isTerminalStatus(now1.status) && !isTerminalStatus(t.view.status))
        return bad(`${a.task} 前面已经写了停掉，不能再动它`)
      if (
        t.changed > (turn.claimed_seq ?? 0) ||
        isTerminalStatus(now1.status) ||
        now1.status === 'verifying'
      )
        return bad(`${a.task} 刚才变了，请带着编号重领一次再决定`)
      if (a.op === 'stop') {
        now1.status = 'cancelled'
        return ok(null)
      }
      const text = wholeText(chat, own(a))
      const fits = noteFits(t, now1.notes, text)
      if (fits.ok)
        now1.notes.push({
          note_id: '',
          text,
          at: '',
          from: 'entry',
          seen: false,
          confirmed: false,
          key: '',
        })
      return fits
    }
    actions.forEach((a, i) => {
      const r = tryAction(a)
      if (!r.ok) wrong(i + 1, r.error.message, r.error.details as RoomLeft | undefined)
    })
    const asked = actions.find((a) => a.op === 'ask')
    if (asked) {
      const chars = textsOf(chat, own(asked)).reduce((n, t) => n + codePoints(t), 0)
      if (asked.msgs.length > ENTRY_HELD_MSGS_MAX || chars > ENTRY_HELD_CHARS_MAX)
        wrong(actions.indexOf(asked) + 1, '问回来的太多了，请先把能处理的派掉或回掉')
    }
    if (problems.length > 0)
      return no(
        'route_rejected',
        `这次没有做，一件都没生效：${problems
          .map((p) => (p.action === null ? p.message : `第 ${p.action} 个决定：${p.message}`))
          .join('；')}`,
        { problems },
      )
    const dispatches = actions.filter((a) => a.op === 'dispatch')
    if (
      dispatches.length > 0 &&
      today(turn.workspace).chat + dispatches.length > ENTRY_DAILY_CHAT_MAX
    )
      return no('dispatch_limit', '今天派的已经到数了，请使用者直接派')
    return ok({
      events: [],
      done: actions.map((a) => ({
        op: a.op,
        msgs: a.msgs,
        ...('text' in a ? { text: a.text } : {}),
        ...('task' in a ? { task: a.task } : {}),
      })),
      apply: () =>
        actions.map((a): ChatDone => {
          const { op, msgs } = a
          const basis = { chat_id: chat.chat_id, msgs }
          switch (a.op) {
            case 'reply':
            case 'ask':
              if (a.op === 'ask') chat.held.set(who, [...msgs])
              return {
                op,
                msgs,
                reply: say(chat, {
                  from: { role: who },
                  to: null,
                  text: a.text,
                  external: false,
                  refs: [],
                }),
              }
            case 'dispatch': {
              const t = newTask({
                workspace: turn.workspace,
                goal: wholeText(chat, msgs),
                title: a.title,
                assignee: a.to,
                by: roleActor(who),
                basis: { kind: 'chat', ...basis, via: 'entry' },
                chat: chat.chat_id,
                msgs,
                readonly: a.readonly === true,
                sign_off: a.sign_off === true,
                deliverable: 'general',
              })
              if (a.to === who && heldBy(who) < maxActive) startTask(t, who)
              return { op, msgs, task: t.view.id }
            }
            case 'attach':
              addNote(
                tasks.get(a.task) as FakeTask,
                wholeText(chat, msgs),
                `${turn.turn_id}:${at}`,
                'entry',
              )
              return { op, msgs, task: a.task }
            case 'stop':
              endTask(tasks.get(a.task) as FakeTask, 'cancelled')
              return { op, msgs, task: a.task }
            default:
              return { op, msgs }
          }
        }),
    })
  }

  const versionOf = (workspace: string) =>
    JSON.stringify([settings.get(workspace), leftovers.get(workspace)])
  const noteNow = () => (fake.history_broken ? ENTRY_UNRECORDED : null)
  const entry: EntryService = {
    usable: (workspace) => {
      const s = usableEntry(workspace)
      return s && { role: s.role, page: ok(null) }
    },
    setting: async (workspace) => settingOf(workspace),
    leftover: async (workspace) => leftovers.get(workspace) ?? null,
    version: async (workspace) => versionOf(workspace),
    async save(workspace, i, seen) {
      if (seen !== versionOf(workspace))
        return no('chat_changed', '总入口的设置刚才变了，这次没有改。下面是最新的，请看过再改')
      if (i.role === null) {
        settings.delete(workspace)
        return ok({ setting: null, note: noteNow() })
      }
      const s: FakeSetting = {
        role: i.role,
        can_send_to: i.can_send_to,
        playbook: i.playbook,
        paused: i.paused,
      }
      const problem = problemOf(workspace, s)
      if (problem) return bad(problem.message)
      if (i.can_send_to?.includes(i.role)) return bad('能派给谁里不用选总入口自己')
      if (i.can_send_to?.some((r) => !roles.get(r)?.workspaces.includes(workspace)))
        return bad('名单里有不能进这个项目的 bot')
      settings.set(workspace, s)
      leftovers.delete(workspace)
      return ok({ setting: settingOf(workspace), note: noteNow() })
    },
    pack: async (turn, base, rule) => () => {
      const s = usableEntry(turn.workspace)
      if (s?.role !== turn.role) return notEntry()
      const names = [roles.get(turn.role) as FakeRole, ...canSendTo(turn.workspace, s)]
      const mine = tasksOf(turn.chat_id).filter(
        (t) =>
          t.view.created_by === roleActor(turn.role) &&
          (t.view.finished_at === null || Date.parse(t.view.finished_at) > now - 24 * 60 * MINUTE),
      )
      const listed = mine.slice(-ENTRY_TASKS_MAX)
      const pack: EntryPack = {
        ...base,
        kind: 'entry',
        ...(rule ? { rule: entryRule(60) } : {}),
        roster: names.slice(0, ENTRY_ROSTER_MAX).map((r) => {
          const name = short(r.name, ENTRY_WHAT_MAX)
          const what = r.notifiable ? name : `${name}，${ENTRY_NO_NOTICE}`
          return [r.id, `${heldBy(r.id)}/1`, r.id === turn.role ? ENTRY_SELF : what]
        }),
        ...(names.length > ENTRY_ROSTER_MAX
          ? { roster_more: names.length - ENTRY_ROSTER_MAX }
          : {}),
        ...(listed.length > 0
          ? {
              tasks: listed.map((t) => [
                t.view.id,
                doneBy(t.view),
                stageWords(t),
                short(
                  t.created.provenance ? CHAT_EXTERNAL_HIDDEN : (titleOf(t) ?? ''),
                  ENTRY_TITLE_MAX,
                ),
              ]),
            }
          : {}),
        ...(mine.length > listed.length ? { tasks_more: mine.length - listed.length } : {}),
      }
      return ok(layoutChatPack(pack))
    },
    async route(caller, turn, actions) {
      return ok((at) => {
        const r = routeNow(caller.principal.id, turn, actions, at)
        return r.ok ? ok({ events: r.data.events, done: r.data.done }) : r
      })
    },
    mayCreate: (caller, workspace) =>
      usableEntry(workspace)?.role === caller.principal.id ? ok({ page: ok(null) }) : notEntry(),
    mayAssign(_role, workspace, assignee) {
      const s = usableEntry(workspace)
      if (s === null || !canSendTo(workspace, s).some((r) => r.id === assignee))
        return bad(`不能派给 ${nameOf(assignee)}`)
      const fits = assignable(workspace, assignee)
      return fits.ok ? ok(null) : fits
    },
    pageAdded: async () => ok(null),
    mayOpen: (_workspace, page) => bad(`做法 ${page} 没有指定给你用`),
    mayGive: () => ok(null),
    quotaLeft: (workspace) =>
      today(workspace).relayed >= ENTRY_DAILY_RELAYED_MAX
        ? no('dispatch_limit', '今天在别处交代的已经到数了，请使用者直接派')
        : ok(null),
  }
  const titleOf = (t: FakeTask) => (t.view.contract as { title?: string }).title
  const stageOf = (t: FakeTask) => taskStage(t.view, {})
  const stageWords = (t: FakeTask): string => {
    const stage = stageOf(t)
    return stage !== null ? TASK_STAGE_LABELS[stage] : t.view.status === 'done' ? '已完成' : '已停'
  }

  // ---------- 给 bot 的 ----------

  /** 它看得到的：取走过的那几轮，里面它写的和转给它的（D5）。从旧到新，一轮一组。 */
  const linesOf = (chat: FakeChat, turn: FakeTurn, reads: boolean) => {
    const line = <W extends string>(n: number, who: W): [W, string] | [W, string, 'external'] => {
      const m = msg(chat, n)
      if (!m.external) return [who, m.text]
      return [who, reads ? m.text : CHAT_EXTERNAL_HIDDEN, 'external']
    }
    const answers = turn.done
      .flatMap((d) => (d.reply === undefined ? [] : [d.reply]))
      .concat(turn.reply === null ? [] : [turn.reply])
    return {
      material: refsOf(chat, turn.msgs).map((n): ChatMaterialLine => {
        const { from } = msg(chat, n)
        if (from === 'owner') return line(n, 'owner')
        return from.role === turn.role ? line(n, 'me') : line(n, `role:${from.role}` as const)
      }),
      before: [
        ...turn.msgs.map((n): [number, ChatLine] => [n, line(n, 'owner')]),
        ...answers.map((n): [number, ChatLine] => [n, line(n, 'me')]),
      ],
    }
  }
  /** 这个 bot 取走过、已经结束的几轮，不含这一轮。 */
  const pastOf = (chat: FakeChat, turn: FakeTurn) =>
    chat.turns.filter((t) => t !== turn && t.role === turn.role && t.claimed_seq !== null)

  /** 没缩过的一包：条数和字数取好了，字节最后由 `layoutChatPack` 收。 */
  const packOf = (
    chat: FakeChat,
    turn: FakeTurn,
    caller: RoleCaller,
    claim_id: string,
    seen: string | undefined,
  ): ChatPack => {
    const reads = roles.get(turn.role)?.reads_external === true
    // 给别的角色、别的凭据的不算数，照常给前文。
    const mine = chat.receipts.some(
      (r) => r.seen === seen && r.role === turn.role && r.credential === caller.credential.id,
    )
    const known = mine ? Number(seen?.split(':')[1]) : 0
    const past = pastOf(chat, turn)
    const items = past
      .slice(-CHAT_BEFORE_TURNS_MAX)
      .flatMap((t) => linesOf(chat, t, reads).before)
      .filter(([n]) => n > known && !turn.msgs.includes(n))
    const kept: typeof items = []
    let chars = 0
    for (const item of items.toReversed()) {
      chars += codePoints(item[1][1])
      if (kept.length === CHAT_BEFORE_ITEMS_MAX || chars > CHAT_BEFORE_CHARS_MAX) break
      kept.unshift(item)
    }
    const more = kept.length < items.length || past.length > CHAT_BEFORE_TURNS_MAX
    const { material } = linesOf(chat, turn, reads)
    return {
      kind: 'chat',
      id: turn.turn_id,
      claim_id,
      project: chat.workspace,
      owner: turn.msgs.map((n) => [n, msg(chat, n).text]),
      ...(kept.length > 0 ? { before: kept.map(([, line]) => line) } : {}),
      ...(more && known === 0 ? { more: chatBeforeMore(1) } : {}),
      ...(material.length > 0 ? { material } : {}),
    }
  }
  const take = (chat: FakeChat, turn: FakeTurn, caller: RoleCaller): TurnClaim => {
    const claim_id = id('c')
    Object.assign(turn, {
      claimed_seq: event(chat),
      state: 'claimed',
      claim_id,
      claimed_at: now,
      due_at: iso(now + CHAT_CLAIM_MINUTES * MINUTE),
      credential: caller.credential.id,
      // 总入口暂停、不合格时，照普通的一轮给（D6）；接手普通的一轮，还是普通的一轮。
      entry:
        usableEntry(chat.workspace)?.role === turn.role && (turn.state === 'waiting' || turn.entry),
    } satisfies Partial<FakeTurn>)
    return { turn_id: turn.turn_id, claim_id }
  }
  /** 正在回的那一轮：每个角色同时只回一轮，不管有几个对话（D2）。 */
  const answering = (role: string) =>
    [...chats.values()]
      .flatMap((c) => c.turns)
      .find((t) => t.role === role && t.state === 'claimed')
  const waitingFor = (role: string) =>
    [...chats.values()]
      .flatMap((c) => c.turns)
      .filter((t) => t.role === role && t.state === 'waiting')
      .sort((a, b) => a.wait_seq - b.wait_seq)
  const packNow = async (
    caller: RoleCaller,
    i: TurnClaim & ChatAsked,
  ): Promise<Result<ChatClaimData>> => {
    /** 还是这一次、还是这份凭据领的，它也还能进这个项目。 */
    const mine = (): Result<{ chat: FakeChat; turn: FakeTurn }> => {
      const hit = findTurn(i.turn_id)
      if (hit?.turn.role !== caller.principal.id) return gone()
      const { chat, turn } = hit
      return turn.state === 'claimed' &&
        turn.claim_id === i.claim_id &&
        turn.credential === caller.credential.id &&
        !offline.has(turn.role) &&
        roles.get(turn.role)?.workspaces.includes(chat.workspace)
        ? ok(hit)
        : inactive()
    }
    const before = mine()
    if (!before.ok) return before
    const { chat, turn } = before.data
    const base = packOf(chat, turn, caller, i.claim_id, i.seen)
    const pack = turn.entry
      ? (await entry.pack(turn, base, i.rule === true))()
      : await Promise.resolve(ok(layoutChatPack(base)))
    const after = mine()
    return after.ok ? pack : after
  }

  const answer = (
    chat: FakeChat,
    turn: FakeTurn,
    caller: RoleCaller,
    body: ChatReportRequest,
  ): Result<Omit<ChatReportData, 'more'>> => {
    const me = turn.role
    const reads = roles.get(me)?.reads_external === true
    const outside = refsOf(chat, turn.msgs).filter((n) => msg(chat, n).external)
    const tainted = reads || outside.length > 0
    const speak = (text: string) =>
      say(chat, { from: { role: me }, to: null, text, external: tainted, refs: [] })
    const receipt = (more: object = {}) => {
      const seen = `${chat.chat_id}:${chat.messages.length}`
      chat.receipts.push({ seen, role: me, credential: caller.credential.id })
      return ok({ seq: chat.seen, seen, ...more })
    }
    switch (body.status) {
      case 'reply':
        turn.reply = speak(body.summary)
        close(chat, turn, 'replied')
        return receipt()
      case 'failed':
        turn.reply = speak(body.reason)
        turn.reason = body.reason
        close(chat, turn, 'failed')
        return receipt()
      case 'start': {
        const entryNow = usableEntry(chat.workspace)?.role === me
        if (turn.entry && !entryNow)
          return no('not_entry', '你现在不是这个项目的总入口了，这次只能回话')
        if (entryNow)
          return bad(
            turn.entry
              ? '你是总入口，不用 start。用 route，dispatch 的 to 写你自己'
              : '你现在是总入口，不用 start。先用 reply 回话，请使用者再说一句',
          )
        const fits = assignable(chat.workspace, me, { readonly: tainted, external: tainted })
        if (!fits.ok)
          return no(
            fits.error.code as ProtocolErrorCode,
            '这几句里有外部内容，你接不了。请使用者自己派',
          )
        const room2 = goalFits(chat.workspace, textsOf(chat, turn.msgs), tainted)
        if (!room2.ok) return room2
        const from = outside.flatMap((n) => {
          const who = msg(chat, n).from
          return who === 'owner' ? [] : [who.role]
        })
        const full = heldBy(me) >= (caller.principal.max_active ?? 1)
        const t = newTask({
          workspace: chat.workspace,
          goal: wholeText(chat, turn.msgs),
          title: body.summary,
          assignee: me,
          by: roleActor(me),
          basis: { kind: 'chat', chat_id: chat.chat_id, msgs: [...turn.msgs], via: 'self' },
          chat: chat.chat_id,
          msgs: turn.msgs,
          ...(tainted
            ? {
                readonly: true,
                provenance: {
                  external: true,
                  via: [...new Set([...(reads ? [me] : []), ...from])].map((r) => viaOf('role', r)),
                },
              }
            : {}),
          deliverable: 'general',
        })
        const claim_id = full ? null : startTask(t, me)
        turn.done = [{ op: 'start', msgs: [...turn.msgs], task: t.view.id }]
        close(chat, turn, 'started')
        return receipt({
          task_id: t.view.id,
          ...(claim_id === null ? { note: '手上的交了再领' } : { claim_id }),
        })
      }
      case 'route': {
        if (!turn.entry) return bad('route 只有这个项目的总入口能用')
        if (usableEntry(chat.workspace)?.role !== me) return notEntry()
        const mine = body.actions.filter((a) => a.op === 'dispatch' && a.to === me).length
        if (mine > 1 && body.tasks !== true)
          return bad('这个会话是升级前开的，一次只能给自己接一张')
        const r = routeNow(me, turn, body.actions, now, caller.principal.max_active)
        if (!r.ok) return r
        turn.done = r.data.apply()
        close(chat, turn, 'routed')
        const own = turn.done.flatMap((d) => {
          const t = d.op === 'dispatch' ? tasks.get(d.task as string) : undefined
          if (t === undefined || t.view.assignee !== me) return []
          const claim_id = t.view.claim?.claim_id
          return [
            {
              title: titleOf(t),
              task_id: t.view.id,
              ...(claim_id === undefined ? { note: '手上的交了再领' } : { claim_id }),
            },
          ]
        })
        if (own.length === 0) return receipt()
        const { title: _title, ...alone } = own[0] as (typeof own)[number]
        return receipt(own.length === 1 ? alone : { tasks: own })
      }
    }
  }

  // ---------- 服务 ----------

  const checkSeen = (chat: FakeChat, seen: number) => chat.seen === seen

  const chatService: ChatService = {
    async send(i) {
      sweep()
      return once(
        `send:${i.key}`,
        [i.workspace, i.chat_id, i.to, i.text.trim(), mergeMsgs(i.refs ?? [])],
        () => {
          const existing = i.chat_id === undefined ? undefined : chats.get(i.chat_id)
          if (i.chat_id !== undefined && existing?.workspace !== i.workspace) return gone()
          const to = recipient(i.workspace, i.to)
          if (!to.ok) return to
          const text = i.text.trim()
          if (text === '') return bad('还没有写内容')
          if (findHighConfidenceSecrets(text).length > 0)
            return no('secret_detected', '这句话里有密钥，没有发出去。请删掉再发')
          const refs = [...new Set(i.refs ?? [])]
          if (refs.some((n) => existing?.messages[n - 1] === undefined))
            return bad('转的话不在这个对话里')
          if (
            !to.data.reads_external &&
            refs.some((n) => existing?.messages[n - 1]?.external === true)
          )
            return no('external_task', `这几句里有外部内容，${to.data.name} 不能读，请换一个`)
          if (refs.length > CHAT_MSGS_MAX)
            return no('chat_full', `一次最多转 ${CHAT_MSGS_MAX} 句，请少选几句`, {
              chars_left: 0,
            } satisfies RoomLeft)
          const fits = room(existing, i.workspace, i.to, [], text)
          if (!fits.ok) return fits
          const chat: FakeChat = existing ?? {
            chat_id: chatOf(nextChat++),
            workspace: i.workspace,
            seen: 0,
            messages: [],
            turns: [],
            held: new Map(),
            receipts: [],
            last_to: i.to,
            last_at: now,
          }
          chats.set(chat.chat_id, chat)
          const n = say(chat, { from: 'owner', to: i.to, text, external: false, refs })
          // 上次问回来还挂着的，和这一句一起给总入口。
          const held = usableEntry(i.workspace)?.role === i.to ? (chat.held.get(i.to) ?? []) : []
          if (held.length > 0) chat.held.delete(i.to)
          const turn = enqueue(chat, i.to, [...held, n])
          return ok({ chat_id: chat.chat_id, turn_id: turn.turn_id, n })
        },
      )
    },
    async move(i) {
      return once(`move:${i.key}`, [i.turn_id, i.to], () => {
        const hit = findTurn(i.turn_id)
        if (!hit) return gone()
        const { chat, turn } = hit
        if (!checkSeen(chat, i.seen) || turn.state === 'ended') return stale()
        const to = recipient(chat.workspace, i.to)
        if (!to.ok) return to
        if (i.to === turn.role) return bad('本来就是发给它的')
        if (!to.data.reads_external && refsOf(chat, turn.msgs).some((n) => msg(chat, n).external))
          return no('external_task', `转的话里有外部内容，${to.data.name} 不能读，请换一个`)
        const fits = room(chat, chat.workspace, i.to, turn.msgs)
        if (!fits.ok) return fits
        close(chat, turn, 'moved')
        const next = enqueue(chat, i.to, turn.msgs, {
          turn_id: turn.turn_id,
          why: 'moved',
        })
        return ok({ turn_id: next.turn_id })
      })
    },
    async again(i) {
      return once(`again:${i.key}`, i.turn_id, () => {
        const hit = findTurn(i.turn_id)
        if (!hit) return gone()
        const { chat, turn } = hit
        if (!checkSeen(chat, i.seen)) return stale()
        if (turn.how !== 'failed' && turn.how !== 'expired') return bad('这几句不用再问')
        const to = recipient(chat.workspace, turn.role)
        if (!to.ok) return to
        // 只问还停在这一轮的；已经重新问过、又没回成的，要在新的那一轮上点。
        const msgs = turn.msgs.filter((n) => latestTurn(chat, n) === turn)
        if (msgs.length === 0) return bad('这几句已经重新问过了，请看下面新的那一次')
        const fits = room(chat, chat.workspace, turn.role, msgs)
        if (!fits.ok) return fits
        const next = enqueue(chat, turn.role, msgs, {
          turn_id: turn.turn_id,
          why: 'again',
        })
        return ok({ turn_id: next.turn_id })
      })
    },
    stop(turn_id, seen) {
      const hit = findTurn(turn_id)
      if (!hit) return gone()
      if (!checkSeen(hit.chat, seen) || hit.turn.state === 'ended') return stale()
      // 等着的补话一起撤掉：同一个 bot 的都停。
      for (const t of hit.chat.turns)
        if (t.role === hit.turn.role && t.state !== 'ended') close(hit.chat, t, 'stopped')
      return ok(null)
    },
    async toTask(i) {
      return once(`task:${i.key}`, [i.chat_id, mergeMsgs(i.msgs), i.to], () => {
        sweep()
        const chat = chats.get(i.chat_id)
        if (!chat) return gone()
        if (!checkSeen(chat, i.seen)) return stale()
        const msgs = mergeMsgs(i.msgs)
        if (msgs.length === 0 || msgs.some((n) => chat.messages[n - 1]?.from !== 'owner'))
          return bad('只能选你自己说的话')
        const to = recipient(chat.workspace, i.to)
        if (!to.ok) return to
        const fits = both(assignable(chat.workspace, i.to), () =>
          goalFits(chat.workspace, textsOf(chat, msgs)),
        )
        if (!fits.ok) return fits
        const open = chat.turns.filter(
          (t) => t.state !== 'ended' && t.msgs.some((n) => msgs.includes(n)),
        )
        const t = newTask({
          workspace: chat.workspace,
          goal: wholeText(chat, msgs),
          assignee: i.to,
          by: 'user',
          basis: { kind: 'chat', chat_id: chat.chat_id, msgs, via: 'owner' },
          chat: chat.chat_id,
          msgs,
          deliverable: 'general',
        })
        // 剩下的本来就在它没回的那些话里，只会变少，一定装得下。
        const left = open.map((turn) => {
          turn.done = [
            { op: 'task', msgs: turn.msgs.filter((n) => msgs.includes(n)), task: t.view.id },
          ]
          close(chat, turn, 'tasked')
          return { turn, others: turn.msgs.filter((n) => !msgs.includes(n)) }
        })
        const rest = new Set<string>()
        for (const { turn, others } of left)
          if (others.length > 0)
            rest.add(
              enqueue(chat, turn.role, others, { turn_id: turn.turn_id, why: 'rest' }).turn_id,
            )
        for (const [who, held] of chat.held)
          chat.held.set(
            who,
            held.filter((n) => !msgs.includes(n)),
          )
        return ok({ task_id: t.view.id, rest: [...rest] })
      })
    },
    remove(chat_id) {
      if (!chats.delete(chat_id) && !removed.has(chat_id)) return gone()
      removed.add(chat_id)
      return ok({ cleaned: !fake.disk_busy })
    },
    list(filter = {}) {
      sweep()
      return [...chats.values()]
        .filter((c) => filter.workspace === undefined || c.workspace === filter.workspace)
        .sort((a, b) => b.last_at - a.last_at || b.seen - a.seen)
        .map((c) => ({
          chat_id: c.chat_id,
          workspace: c.workspace,
          excerpt: [...(c.messages.at(-1)?.text ?? '').replaceAll(/\s+/g, ' ')]
            .slice(0, 60)
            .join(''),
          last_external: c.messages.at(-1)?.external === true,
          last_at: iso(c.last_at),
          roles: [...new Set(c.turns.map((t) => t.role))],
          waiting: c.turns.some((t) => t.state !== 'ended'),
          needs_you: tasksOf(c.chat_id).some(
            (t) => t.view.status === 'verifying' || t.view.status === 'blocked',
          ),
        }))
    },
    view(chat_id, after = 0) {
      sweep()
      const chat = chats.get(chat_id)
      if (!chat) return gone()
      const turnOf = (m: FakeMessage) =>
        (m.from === 'owner'
          ? latestTurn(chat, m.n)
          : chat.turns.findLast(
              (t) => t.reply === m.n || t.done.some((d) => d.reply === m.n),
            )) as FakeTurn
      return ok({
        chat_id,
        workspace: chat.workspace,
        seen: chat.seen,
        last_to: chat.last_to,
        messages: chat.messages
          .filter((m) => m.n > after)
          .map((m) => {
            const turn = turnOf(m)
            const mine = turn.done.filter((d) => d.msgs.includes(m.n))
            return {
              ...m,
              turn_id: turn.turn_id,
              ignored: mine.length > 0 && mine.every((d) => d.op === 'ignore'),
            }
          }),
        turns: chat.turns.map((t): ChatTurnView => {
          const waited = now - t.since
          return {
            turn_id: t.turn_id,
            to: t.role,
            msgs: [...t.msgs],
            state: t.state,
            how: t.how,
            since: iso(t.since),
            claimed_at: t.claimed_at === null ? null : iso(t.claimed_at),
            due_at: t.due_at,
            waited:
              t.state !== 'waiting' || waited < CHAT_SLOW_SECONDS * SECOND
                ? 'ok'
                : waited < CHAT_OVERDUE_MINUTES * MINUTE
                  ? 'slow'
                  : 'overdue',
            notice:
              t.notice === null
                ? { state: 'none' }
                : t.notice === 'ok' || t.notice === 'tried'
                  ? { state: t.notice === 'ok' ? 'sent' : 'tried' }
                  : { state: 'failed', result: t.notice, reason: wakeResultPhrase(t.notice) },
            reason: t.reason,
            reply: t.reply,
            from: structuredClone(t.from),
            done: t.done,
          }
        }),
        cards: tasksOf(chat_id).map(cardOf),
      })
    },
    async compose({ workspace, chat_id }) {
      const chat = chat_id === undefined ? undefined : chats.get(chat_id)
      if (chat_id !== undefined && chat?.workspace !== workspace) return gone()
      const usable = usableEntry(workspace)
      // 暂停、不合格的总入口不当默认：换成这个对话里上次用的别的 bot。
      const stopped = usable === null ? settings.get(workspace)?.role : undefined
      const last =
        chat?.last_to !== stopped
          ? chat?.last_to
          : chat?.turns.findLast((t) => t.role !== stopped)?.role
      return ok({
        recipients: [...roles.values()]
          .filter((r) => r.workspaces.includes(workspace))
          .map((r) => ({
            id: r.id,
            name: r.name,
            is_entry: usable?.role === r.id,
            notifiable: r.notifiable,
            reads_external: r.reads_external,
          })),
        default_to: last ?? usable?.role ?? null,
        entry: settingOf(workspace),
      })
    },
    waiting(caller, at) {
      sweep(at)
      const me = caller.principal.id
      return offline.has(me) || answering(me) ? 0 : waitingFor(me).length
    },
    claimNext(caller, at) {
      sweep(at)
      const me = caller.principal.id
      // 正在回的那一轮不给第二份会话（D2）。
      if (offline.has(me) || answering(me)) return null
      const turn = waitingFor(me)[0]
      if (!turn) return null
      return ok(take(chats.get(turn.chat_id) as FakeChat, turn, caller))
    },
    pack: packNow,
    async claim(caller, { turn_id, at, ...asked }) {
      const hit = findTurn(turn_id, at)
      if (hit?.turn.role !== caller.principal.id) return gone()
      const { chat, turn } = hit
      if (turn.state === 'ended' || offline.has(turn.role)) return inactive()
      const busy = answering(turn.role)
      if (busy && busy !== turn)
        return no(
          'claim_limit',
          roles.get(turn.role)?.workspaces.includes((chats.get(busy.chat_id) as FakeChat).workspace)
            ? `你手上还有一轮没回，先回了再领：${busy.turn_id}`
            : '你手上还有一轮没结束，暂时不能领，过一会儿再来',
        )
      return packNow(caller, { ...take(chat, turn, caller), ...asked })
    },
    async report(caller, { turn_id, at, body }) {
      const hit = findTurn(turn_id, at)
      if (hit?.turn.role !== caller.principal.id) return gone()
      const { chat, turn } = hit
      const problem = reportStatusProblem(turn_id, (body as { status?: unknown } | null)?.status)
      if (problem !== null) return bad(problem)
      const parsed = chatReportRequest.safeParse(body)
      if (!parsed.success) return bad(chatReportProblem(parsed.error.issues, body))
      const { claim_id, idempotency_key: key = null } = parsed.data
      // 先认这一次领取：编号对、还是领走它的那份凭据。不是就只说作废了，连有没有回过都不说。
      if (
        turn.claim_id !== claim_id ||
        turn.credential !== caller.credential.id ||
        offline.has(turn.role)
      )
        return inactive()
      const more = () => {
        const n = waitingFor(turn.role).length
        return n > 0 ? { more: n } : {}
      }
      // 收不收得懂几张的回执不算内容；收不懂的只给普通回执。
      const { tasks: readsTasks, ...said } = parsed.data
      const same = JSON.stringify(said)
      const shown = (data: ChatReportData) => {
        if (!('tasks' in data)) return data
        const { tasks: own, ...plain } = data
        return readsTasks ? { ...plain, tasks: own } : plain
      }
      if (turn.answered !== null && key !== null && turn.answered.key === key) {
        if (turn.answered.body !== same)
          return no('submission_conflict', '这个重发号已经用过，内容不一样；换一个新的再交')
        const { data } = turn.answered
        const task = 'task_id' in data ? tasks.get(data.task_id)?.view : undefined
        if (task !== undefined && !canSeeTask(caller.principal, visibilityOfTask(task)))
          return no('claim_inactive', '这一轮已经起过任务，那张任务现在不归你了，不用再做')
        return ok({ ...shown(data), ...more() } as ChatReportData)
      }
      if (turn.state !== 'claimed') return inactive()
      if (chatReportTexts(parsed.data).some((t) => findHighConfidenceSecrets(t).length > 0))
        return no('secret_detected', '内容里有密钥，没有收')
      const r = answer(chat, turn, caller, parsed.data)
      if (!r.ok) return r
      const data = r.data as ChatReportData
      turn.answered = { key, body: same, data }
      return ok({ ...data, ...more() } as ChatReportData)
    },
    page(caller, turn_id, part) {
      const hit = findTurn(turn_id)
      if (hit?.turn.role !== caller.principal.id) return gone()
      const { chat, turn } = hit
      const reads = roles.get(turn.role)?.reads_external === true
      return ok(
        layoutChatPage({
          id: turn_id,
          part,
          // 还没取走过的一轮，资料不给。
          material: turn.claimed_seq === null ? [] : linesOf(chat, turn, reads).material,
          past: pastOf(chat, turn).map((t) => {
            const { material, before } = linesOf(chat, t, reads)
            return { material, before: before.map(([, line]) => line) }
          }),
        }),
      )
    },
  }

  const cardOf = (t: FakeTask): ChatCard => ({
    task: structuredClone(t.view),
    stage: stageOf(t),
    stage_note:
      t.view.blocked?.reason === 'approval' && t.block_seq === null
        ? '它已经断开，这一次不用点了。可以换人或停'
        : taskStageNote(t.view, stageOf(t)),
    from: structuredClone(t.from),
    block_seq: t.block_seq,
    submission: t.submission,
    approvals: t.approvals.map(({ key: _key, by: _by, asked_in: _rev, ...a }) => ({ ...a })),
    concerns: structuredClone(t.concerns),
    notes: t.notes.map(({ key: _key, confirmed: _confirmed, ...n }) => ({ ...n })),
    note_refusal: noteRefusal(t),
  })

  // ---------- 点头与补话 ----------

  const approvals: ApprovalService = {
    async decide(task_id, input: ApprovalDecision) {
      const parsed = approvalDecision.safeParse(input)
      if (!parsed.success) return bad('没有看懂这次的决定')
      const t = tasks.get(task_id)
      const a = t?.approvals.find((x) => x.approval_id === input.approval_id)
      if (!t || !a) return no('not_found', '没有这张卡片')
      if (a.state !== 'waiting') return no('approval_closed', '这张卡片已经关闭了，不用再点')
      a.state = input.decision
      a.note = input.note ?? null
      t.block_seq = null
      // 计时还停着，等它来取：重新领取之前，旧的领取号只能报失败。
      t.answered = true
      touch(t, { status: 'running', blocked: null })
      return ok(null)
    },
  }
  const notes: NoteService = {
    async add(task_id, i) {
      const t = tasks.get(task_id)
      if (!t) return no('not_found', '没有这张任务')
      const before = t.notes.find((n) => n.key === i.key)
      if (before)
        return before.text === i.text.trim() ? ok({ note_id: before.note_id }) : conflict()
      const refused = noteRefusal(t)
      if (refused !== null)
        return no(
          'note_refused',
          refused,
          isTerminalStatus(t.view.status) || t.view.status === 'verifying'
            ? undefined
            : { chars_left: 0 },
        )
      const text = i.text.trim()
      if (text !== '' && findHighConfidenceSecrets(text).length > 0)
        return no('secret_detected', '这句话里有密钥，没有补进去。请删掉再写')
      const fits = noteFits(t, t.notes, text)
      if (!fits.ok) return fits
      const parsed = noteText.safeParse(text)
      if (!parsed.success) return bad('补的话还没有写')
      return ok({ note_id: addNote(t, parsed.data, i.key, 'owner') })
    },
  }

  // ---------- bot 那一头 ----------

  const caller = (who: string, credential = 'tok_000000000001'): RoleCaller => {
    const r = roles.get(who) as FakeRole
    return {
      kind: 'role',
      principal: {
        id: r.id,
        name: r.name,
        kind: 'automated',
        owner: 'user',
        workspaces: r.workspaces,
        can: r.can,
        reads_external: r.reads_external,
        claim_minutes: 60,
      },
      credential: { id: credential, kind: 'automated', delegate: false },
    }
  }
  const held = (task_id: string) => {
    const t = tasks.get(task_id)
    if (!t) throw new Error(`没有任务 ${task_id}`)
    return t
  }
  const holder = (t: FakeTask) => parseRoleActor(t.view.claim?.claimant ?? '')
  /** 它此刻能不能替这张任务说话。 */
  const holding = (t: FakeTask): Result<ClaimView> =>
    t.view.claim === null || offline.has(holder(t) ?? '')
      ? no('claim_inactive', '这次领取已经作废了，请停手')
      : ok(t.view.claim)
  /** 等点头、答了还没来取：除了报失败都不收。 */
  const paused = (t: FakeTask): Result<never> | null => {
    if (t.answered)
      return no(
        'awaiting_approval',
        '使用者已经答了：先用 task_claim 带这张任务的编号重新领取，看过结论再接着做',
      )
    return t.view.blocked?.reason === 'approval'
      ? no('awaiting_approval', '还在等使用者点头：现在只能报失败')
      : null
  }
  const bot = {
    caller,
    /** 领下一轮，返回那一包；没有等着的返回 null。 */
    async next(who: string, seen?: string) {
      const me = caller(who)
      const r = chatService.claimNext(me, now)
      return r === null ? null : r.ok ? chatService.pack(me, { ...r.data, seen }) : r
    },
    /** 领走派给它的任务，或换一份会话接着做。 */
    async startTask(task_id: string): Promise<Result<string>> {
      const t = held(task_id)
      // 换过手的由接手的那个来取，指派一直是原来那个。
      const who = holder(t) ?? (t.view.assignee as string)
      if (offline.has(who)) return no('role_unavailable', '它断开了')
      if (
        isTerminalStatus(t.view.status) ||
        t.view.status === 'verifying' ||
        t.view.claim?.claimant === USER_ACTOR ||
        t.view.blocked?.reason === 'claim_expired'
      )
        return no('not_claimable', '这张任务现在不能领')
      return ok(startTask(t, who))
    },
    /** 申请点头，返回点头编号；同一个角色在这张任务里用同一个重发号，回原来的。 */
    async ask(task_id: string, thing: ImportantThing, key: string): Promise<Result<string>> {
      const t = held(task_id)
      const claim = holding(t)
      if (!claim.ok) return claim
      if (t.answered) return paused(t) as Result<never>
      const by = holder(t) as string
      const before = t.approvals.find((a) => a.key === key && a.by === by)
      if (before) {
        const same = (['action', 'target', 'detail'] as const).every((k) => before[k] === thing[k])
        return same
          ? ok(before.approval_id)
          : no('submission_conflict', '这个重发号已经用过，内容不一样；换一个新的再问')
      }
      if (t.created.readonly) return no('readonly_task', '这张是只读的，不能做这些事')
      const waits = paused(t)
      if (waits) return waits
      if (t.view.status !== 'running') return inactive()
      const asked: Asked = {
        approval_id: id('a'),
        ...thing,
        asked_at: iso(now),
        asked_seq: seq + 1,
        note: null,
        state: 'waiting',
        key,
        by,
        asked_in: t.rev,
      }
      // 没用完的满了，或者连同补话写不进任务说明，都先不收：它再来领取时一件都不能漏。
      const limit = approvalLimit(
        t.approvals.filter(isOpen).length,
        briefLeft(t, [...t.approvals, asked], unreadOf(t.notes)),
      )
      if (limit !== null) return no('approval_limit', limit)
      t.block_seq = ++seq
      t.approvals.push(asked)
      touch(t, {
        status: 'blocked',
        blocked: { reason: 'approval', message: `要${thing.target}，等你点头` },
        claim: { ...claim.data, paused_at: iso(now) },
      })
      return ok(asked.approval_id)
    },
    /** 交结果：先核做了哪几件，再看有没有没确认过的补话。 */
    async submit(
      task_id: string,
      i: { summary: string; did?: Did[]; seen_note?: string },
    ): Promise<Result<null>> {
      const t = held(task_id)
      const held1 = holding(t)
      if (!held1.ok) return held1
      const stop = paused(t)
      if (stop) return stop
      if (t.view.status !== 'running') return inactive()
      const claim = held1.data
      const did = didList.optional().safeParse(i.did)
      if (!did.success) return bad(did.error.issues.map((x) => x.message).join('；'))
      const verdict = verdictOf(t, did.data)
      if (verdict.kind === 'invalid') return bad(verdict.message)
      const all = t.notes.filter((n) => !n.confirmed)
      const unread = all.slice(all.findIndex((n) => n.note_id === i.seen_note) + 1)
      const last = unread.at(-1)
      if (last)
        return no('notes_unread', '使用者补的话还没确认看过，看完再交，带上 seen_note', {
          notes: unread.map((n) => n.text),
          seen_note: last.note_id,
        } satisfies NotesUnread)
      for (const n of all) Object.assign(n, { seen: true, confirmed: true })
      for (const d of did.data ?? []) {
        const a = 'approval_id' in d && t.approvals.find((x) => x.approval_id === d.approval_id)
        if (a && a.state === 'agreed') a.state = 'used'
      }
      t.concerns = verdict.kind === 'owner' ? verdict.concerns : []
      const waits =
        verdict.kind === 'owner' ||
        (verdict.kind === 'none' && t.created.contract.owner_sign_off === true)
      t.submission = {
        submission_id: `s-${hex(++serial)}`,
        task_id,
        claim_id: claim.claim_id,
        submitted_by: claim.claimant,
        credential: claim.credential as NonNullable<ClaimView['credential']>,
        on_behalf_of: null,
        summary: i.summary,
        fields: [],
        deliverable_version: PINNED_GENERAL.version,
        submitted_at: iso(now),
        checks: [],
        state: waits ? 'pending' : 'auto_accepted',
        decision: null,
      }
      t.changed = ++seq
      if (waits) touch(t, { status: 'verifying', claim: { ...claim, paused_at: iso(now) } })
      else endTask(t, 'done')
      return ok(null)
    },
    /** 报失败：在做的、等点头的都能报。 */
    async failTask(task_id: string): Promise<Result<null>> {
      const t = held(task_id)
      const claim = holding(t)
      if (!claim.ok) return claim
      if (t.view.status === 'verifying') return no('invalid_transition', '已经交了，不能再报失败')
      endTask(t, 'failed')
      return ok(null)
    },
    /** 口头交代来的一张：来源 `relayed`，不在任何对话里。先核是不是总入口，再认重发号，再核能不能派，最后才看今天到没到数。 */
    async relay(
      who: string,
      workspace: string,
      i: { assignee: string; goal: string; key: string },
    ): Promise<Result<TaskView>> {
      if (!roles.get(who)?.can.includes('task_create'))
        return no('forbidden', '这个角色没有开建任务')
      const may = entry.mayCreate(caller(who), workspace)
      if (!may.ok) return may
      const slot = `relay:${who}:${i.key}`
      const before = keys.get(slot)
      const body = JSON.stringify([workspace, i.assignee, i.goal])
      if (before)
        return before.body === body
          ? ok(structuredClone(held(before.data as string).view))
          : no('idempotency_conflict', '这个重发号已经用过，内容不一样；换一个新的再建')
      const given = entry.mayAssign(who, workspace, i.assignee)
      if (!given.ok) return given
      const fits = goalFits(workspace, [i.goal])
      if (!fits.ok) return fits
      const quota = entry.quotaLeft(workspace, now)
      if (!quota.ok) return quota
      const t = newTask({
        workspace,
        goal: i.goal,
        assignee: i.assignee,
        by: roleActor(who),
        basis: { kind: 'relayed', entry: who },
        chat: null,
        deliverable: 'general',
      })
      keys.set(slot, { body, data: t.view.id })
      return ok(structuredClone(t.view))
    },
    /** 领走以后到时间没交：领取结束，等使用者安排。 */
    async expire(task_id: string): Promise<Result<null>> {
      const t = held(task_id)
      if (t.view.claim === null) return inactive()
      t.changed = ++seq
      t.block_seq = seq
      touch(t, {
        status: 'blocked',
        claim: null,
        blocked: { reason: 'claim_expired', message: '到截止时间还没有交结果' },
      })
      return ok(null)
    },
    /** 断开：手上在等的和同意了还没用的都永久关闭，交上来还在等看的也一样；用掉的不动。 */
    async disconnect(who: string): Promise<Result<null>> {
      offline.add(who)
      for (const t of tasks.values())
        if (holder(t) === who) {
          voidOpen(t, 'disconnected')
          if (t.view.blocked?.reason === 'approval') t.block_seq = null
        }
      return ok(null)
    },
    /** 离开一个项目；不写就是全部。 */
    leave(who: string, workspace?: string): void {
      const r = roles.get(who)
      if (r) r.workspaces = r.workspaces.filter((x) => workspace !== undefined && x !== workspace)
    },
    async reconnect(who: string): Promise<Result<null>> {
      offline.delete(who)
      return ok(null)
    },
  }
  /** 使用者在任务页上做的，这几件由原来的服务管，这里只留要对着看的结果。 */
  const owner = {
    async giveBack(task_id: string): Promise<Result<null>> {
      const t = held(task_id)
      if (t.view.status !== 'verifying') return no('not_verifying', '现在没有结果要看')
      voidOpen(t, 'returned')
      t.rev++
      t.changed = ++seq
      t.submission = null
      t.concerns = []
      touch(t, { status: 'running' })
      return ok(null)
    },
    async retry(task_id: string): Promise<Result<null>> {
      const t = held(task_id)
      if (t.view.status !== 'failed') return no('invalid_transition', '没有失败，不用重试')
      t.changed = ++seq
      touch(t, { status: 'queued', finished_at: null })
      return ok(null)
    },
    /** 全部领取，从旧到新：和任务页取的（`deliveryDetail(…).claims`）一样，结束了的也在。 */
    claims(task_id: string): ClaimView[] {
      const t = held(task_id)
      const now1 = t.view.claim?.claim_id
      return structuredClone(t.claims).map((c) =>
        c.claim_id === now1 ? c : { ...c, state: 'ended', ended_at: c.claimed_at },
      )
    },
    /** 换手时要带回去的几个编号，和 `deliveryDetail` 给网页的是同一份。 */
    handoffBasis(task_id: string): HandoffBasis {
      const t = held(task_id)
      return {
        latest_claim_id: t.latest?.claim_id ?? null,
        pending_submission_id:
          t.view.status === 'verifying' ? (t.submission?.submission_id ?? null) : null,
        stop_required: t.latest?.stop === true,
      }
    },
    /**
     * 换手，次序和真服务一样：页面旧了 → 能不能转给它 → 停手确认。转给别人、使用者接管都写一次新的领取，
     * 放回去的重新等人领；原来的指派都不变。对新的人，补过的话全部重新给。
     */
    async handoff(task_id: string, i: HandoffTaskRequest): Promise<Result<null>> {
      const t = held(task_id)
      const basis = owner.handoffBasis(task_id)
      if (
        i.seen_claim_id !== basis.latest_claim_id ||
        (i.seen_submission_id ?? null) !== basis.pending_submission_id
      )
        return no('handoff_stale', '这张任务在你打开页面之后变了，请刷新后重新确认')
      if (isTerminalStatus(t.view.status)) return no('not_handoffable', '已经结束了')
      if (i.mode === 'reassign') {
        const fits = assignable(t.view.workspace, i.to as string, {
          readonly: t.created.readonly === true,
          external: t.created.provenance !== undefined,
        })
        if (!fits.ok) return fits
      }
      if (basis.stop_required && i.stop_confirmed !== true)
        return no('stop_unconfirmed', '换手前请先确认它已经停下')
      voidOpen(t, i.mode === 'release' ? 'released' : 'handed_off')
      t.changed = ++seq
      t.block_seq = null
      t.answered = false
      t.submission = null
      t.concerns = []
      for (const n of t.notes) Object.assign(n, { seen: false, confirmed: false })
      if (i.mode === 'release') {
        if (t.latest) t.latest.stop = false
        touch(t, { status: 'queued', claim: null, blocked: null })
        return ok(null)
      }
      const claim =
        i.mode === 'takeover'
          ? newClaim(t, USER_ACTOR, { credential: { kind: 'user' }, due_at: null })
          : newClaim(t, roleActor(i.to as string), {
              assigned_by: USER_ACTOR,
              paused_at: iso(now),
            })
      touch(t, {
        status: 'running',
        claim,
        blocked: null,
        started_at: iso(now),
        last_claimant: claim.claimant,
      })
      return ok(null)
    },
    /** 从最新的页面上转给别人，也确认过原来那个停下了。 */
    handOff(task_id: string, to: string): Promise<Result<null>> {
      const { latest_claim_id, pending_submission_id: sub } = owner.handoffBasis(task_id)
      return owner.handoff(task_id, {
        mode: 'reassign',
        to,
        seen_claim_id: latest_claim_id,
        ...(sub === null ? {} : { seen_submission_id: sub }),
        stop_confirmed: true,
      })
    },
  }

  const fake = {
    chat: chatService,
    entry,
    approvals,
    notes,
    bot,
    owner,
    /** 磁盘上的旧副本一时清不完：这时删对话是 `cleaned: false`。 */
    disk_busy: false,
    /** 配置的历史记不进去：总入口照样存成，另带一句。 */
    history_broken: false,
    /** 口头交代来的那张样例（`relayed`），任务页和项目页用。 */
    relayed: null as TaskView | null,
    now: () => now,
    advance(ms: number) {
      now += ms
    },
  }
  return { ...fake, ready: o.seed === false ? Promise.resolve(fake) : seed(fake).then(() => fake) }

  // ---------- 现成数据 ----------

  async function seed(f: typeof fake) {
    const C = CHAT_FAKE.chats
    const must = <T>(r: Result<T> | null): T => {
      if (r === null || !r.ok) throw new Error(r === null ? '没有等着的' : r.error.message)
      return r.data
    }
    let key = 0
    const send = async (
      chat_id: string,
      workspace: string,
      to: string,
      text: string,
      refs: number[] = [],
    ) => {
      const existing = chats.has(chat_id)
      nextChat = Number.parseInt(chat_id.slice(2), 16)
      const r = must(
        await chatService.send({
          workspace,
          ...(existing ? { chat_id } : {}),
          to,
          text,
          refs,
          key: `seed-${++key}`,
        }),
      )
      nextChat = 0x100
      return r
    }
    const next = async (who: string) => must(await bot.next(who))
    const report = async (who: string, pack: { id: string; claim_id: string }, body: object) =>
      must(
        await chatService.report(caller(who), {
          turn_id: pack.id,
          at: now,
          body: { claim_id: pack.claim_id, ...body },
        }),
      )
    const seen = (chat_id: string) => must(chatService.view(chat_id)).seen
    const cards = (chat_id: string) => must(chatService.view(chat_id)).cards
    const setting = (role: string, paused = false): FakeSetting => ({
      role,
      can_send_to: null,
      playbook: null,
      paused,
    })
    settings.set(W.entry, setting('demo-bot'))
    settings.set(W.broken, setting('aa'))
    settings.set(W.paused, setting('demo-bot', true))

    // 先放要走完几步的，再把时间往后推，最后放"刚发出"的。
    await send(C.replied, W.plain, 'aa', '昨天退款多少？')
    await report('aa', await next('aa'), {
      status: 'reply',
      summary: '昨天退款 3 笔，合计 214 元。',
    })
    await send(C.replied, W.plain, 'aa', '比前天多吗？')
    await report('aa', await next('aa'), { status: 'reply', summary: '少 1 笔。' })

    await send(C.failed, W.plain, 'aa', '把上周的订单导出来')
    await report('aa', await next('aa'), {
      status: 'failed',
      summary: '没导出来',
      reason: '订单系统登录不上',
    })

    await send(C.stopped, W.plain, 'aa', '查一下库存')
    await next('aa')
    must(
      chatService.stop(
        must(chatService.view(C.stopped)).turns[0]?.turn_id as string,
        seen(C.stopped),
      ),
    )

    await send(C.external, W.plain, 'bb', '最近的差评在说什么？')
    await report('bb', await next('bb'), { status: 'reply', summary: '多数在说发货慢。' })
    await send(C.external, W.plain, 'bb', '挑三条原话', [2])
    await report('bb', await next('bb'), { status: 'reply', summary: '"等了一周才到"等三条。' })

    // 总入口：一句答了、一句问回来、一句没处理。
    await send(C.routed, W.entry, 'demo-bot', '现在有几个 bot？')
    await send(C.routed, W.entry, 'demo-bot', '把价格改一下')
    await send(C.routed, W.entry, 'demo-bot', '哈哈')
    await report('demo-bot', await next('demo-bot'), {
      status: 'route',
      summary: '答一句，问一句',
      actions: [
        { op: 'reply', msgs: [1], text: '4 个。' },
        { op: 'ask', msgs: [2], text: '改哪个套餐，改成多少？' },
        { op: 'ignore', msgs: [3] },
      ],
    })

    const dispatch = async (
      chat_id: string,
      items: [text: string, to: string, title: string, more?: object][],
    ) => {
      for (const [text] of items) await send(chat_id, W.entry, 'demo-bot', text)
      const pack = await next('demo-bot')
      await report('demo-bot', pack, {
        status: 'route',
        summary: '派出去',
        actions: items.map(([, to, title, more], i) => ({
          op: 'dispatch',
          msgs: [pack.owner[i]?.[0]],
          to,
          title,
          ...more,
        })),
      })
      return cards(chat_id).map((c) => c.task.id)
    }
    const [doing = '', , finished = ''] = await dispatch(C.dispatched, [
      ['核对昨天的退款', 'aa', '核对昨日退款'],
      ['改价格表', 'cc', '改价格表'],
      ['整理本周反馈', 'bb', '整理本周反馈', { readonly: true }],
    ])
    must(await bot.startTask(doing))
    must(await notes.add(doing, { text: '顺便看看前天的', key: 'seed-note' }))
    must(await bot.startTask(finished))
    must(await bot.submit(finished, { summary: '整理好了，见共享文档' }))

    const publish = (detail: string): ImportantThing => ({
      action: 'publish',
      target: 'demo-app 正式站',
      detail,
    })
    const [asking = ''] = await dispatch(C.approval, [['把新首页发上线', 'aa', '发布新首页']])
    must(await bot.startTask(asking))
    must(await bot.ask(asking, publish('构建号 128'), 'seed-ask'))

    const [gone1 = ''] = await dispatch(C.disconnected, [['把活动页发上线', 'dd', '发布活动页']])
    must(await bot.startTask(gone1))
    must(await bot.ask(gone1, publish('构建号 129'), 'seed-gone'))
    must(await bot.disconnect('dd'))
    must(await bot.reconnect('dd'))

    // 每种原因各走一遍真的步骤：问没问、同没同意、交的时候写了什么。
    const whys = ['unasked', 'declined', 'void', 'unreported', 'empty'] as const
    const waiting = await dispatch(
      C.concerns,
      whys.map((_, i) => [`发布第 ${i + 1} 版`, 'aa', `发布第 ${i + 1} 版`]),
    )
    for (const [i, why] of whys.entries()) {
      const task_id = waiting[i] as string
      const ask = async (thing: ImportantThing, decision: 'agreed' | 'declined') => {
        must(await bot.startTask(task_id))
        const approval_id = must(await bot.ask(task_id, thing, `seed-${i}-${thing.detail}`))
        must(await approvals.decide(task_id, { approval_id, decision }))
        return { approval_id }
      }
      const thing = publish(`构建号 ${130 + i}`)
      let did: Did[] = []
      let seen_note: string | undefined
      if (why === 'unasked') did = [thing]
      if (why === 'declined') did = [await ask(thing, 'declined')]
      if (why === 'void') {
        did = [await ask(thing, 'agreed')]
        const said = { text: '标题再改短一点', key: `seed-void-${i}` }
        ;({ note_id: seen_note } = must(await notes.add(task_id, said)))
      }
      if (why === 'unreported') {
        await ask(thing, 'agreed')
        did = [await ask(publish('只发预览'), 'agreed')]
      }
      must(await bot.startTask(task_id))
      must(
        await bot.submit(task_id, {
          summary: '发布好了',
          did,
          ...(seen_note ? { seen_note } : {}),
        }),
      )
    }

    const [handed = ''] = await dispatch(C.submitted, [
      ['写一段介绍', 'cc', '写介绍', { sign_off: true }],
    ])
    must(await bot.startTask(handed))
    must(await bot.submit(handed, { summary: '写好了' }))

    f.relayed = must(
      await bot.relay('demo-bot', W.entry, {
        assignee: 'aa',
        goal: '把上周的日报补上',
        key: 'seed-relay',
      }),
    )

    // 取走了十分钟没回。
    await send(C.expired, W.plain, 'aa', '本月新增多少用户？')
    await next('aa')
    now += CHAT_CLAIM_MINUTES * MINUTE
    sweep()

    await send(C.overdue, W.plain, 'aa', '看看服务器还剩多少空间')
    now += CHAT_OVERDUE_MINUTES * MINUTE
    await send(C.slow, W.plain, 'aa', '首页打不开了吗？')
    now += CHAT_SLOW_SECONDS * SECOND

    // `cc`、`bb` 手上没有别的在等，取到的就是这一句。
    await send(C.claimed, W.plain, 'bb', '今天有新反馈吗？')
    await next('bb')

    const moved = await send(C.moved, W.plain, 'cc', '看一下这个页面')
    must(
      await chatService.move({
        turn_id: moved.turn_id,
        to: 'aa',
        seen: seen(C.moved),
        key: 'seed-move',
      }),
    )
    await send(C.rest, W.plain, 'aa', '把标题改短')
    await send(C.rest, W.plain, 'aa', '你平时几点在？')
    must(
      await chatService.toTask({
        chat_id: C.rest,
        msgs: [1],
        to: 'aa',
        seen: seen(C.rest),
        key: 'seed-task',
      }),
    )
    await send(C.notice_tried, W.plain, 'aa', '上周退了几单？')
    for (const t of chats.get(C.notice_tried)?.turns ?? []) t.notice = 'tried'
    await send(C.pull, W.plain, 'cc', '写一句欢迎语')
    await send(C.notice_failed, W.plain, 'dd', '按钮改成绿色')
    await send(C.waiting, W.plain, 'aa', '昨天卖了多少？')
    keys.clear()
  }
}
export type ChatFake = Awaited<ReturnType<typeof createChatFake>['ready']>
