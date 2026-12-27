import {
  APPROVALS_OPEN_MAX,
  type ApprovalDecision,
  approvalDecision,
  CHAT_BEFORE_CHARS_MAX,
  CHAT_BEFORE_ITEMS_MAX,
  CHAT_BEFORE_MORE,
  CHAT_BEFORE_TURNS_MAX,
  CHAT_CLAIM_MINUTES,
  CHAT_EXTERNAL_HIDDEN,
  CHAT_MSGS_MAX,
  CHAT_OPEN_BYTES_MAX,
  CHAT_OPEN_CHARS_MAX,
  CHAT_OVERDUE_MINUTES,
  CHAT_SLOW_SECONDS,
  type ChatDone,
  type ChatEnd,
  type ChatPack,
  type ChatPage,
  type ChatReportData,
  type ChatReportRequest,
  type ClaimView,
  chatReportRequest,
  codePoints,
  ENTRY_DAILY_CHAT_MAX,
  ENTRY_DAILY_RELAYED_MAX,
  ENTRY_HELD_CHARS_MAX,
  ENTRY_HELD_MSGS_MAX,
  ENTRY_ROSTER_MAX,
  ENTRY_TASKS_MAX,
  ENTRY_TITLE_MAX,
  type EntryAction,
  type EntryPack,
  fail,
  findHighConfidenceSecrets,
  type ImportantThing,
  isTerminalStatus,
  NOTES_UNREAD_CHARS_MAX,
  NOTES_UNREAD_MAX,
  noteText,
  ok,
  type Principal,
  type ProtocolErrorCode,
  type Result,
  type RouteRejected,
  reportStatusProblem,
  roleActor,
  TASK_STAGE_LABELS,
  type TaskBasis,
  type TaskView,
  taskStage,
  type WakeResultCode,
  wakeResultPhrase,
} from '@raindown/core'
import { PINNED_GENERAL } from '../../core/test/helpers.ts'
import type {
  ChatCard,
  ChatMessage,
  ChatRecipient,
  ChatService,
  ChatTurn,
  ChatTurnView,
  EntryService,
  EntrySetting,
  RouteOutcome,
} from '../src/chat/types.ts'
import type {
  ActsConcern,
  Approval,
  ApprovalService,
  NoteService,
} from '../src/delivery/approval.ts'
import type { RoleCaller } from '../src/delivery/hooks.ts'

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
  notice: WakeResultCode | null
  reason: string | null
  reply: number | null
  from: ChatTurnView['from_turn']
  done: ChatDone[]
  refs: number[]
  /** 回完的那次请求：同号同内容回原结果。 */
  answered: { key: string | null; body: string; data: ChatReportData } | null
}
interface FakeChat {
  chat_id: string
  workspace: string
  seen: number
  messages: FakeMessage[]
  turns: FakeTurn[]
  /** 总入口问回来、还挂着的。 */
  held: number[]
  last_to: string
  last_at: number
}
interface FakeTask {
  view: TaskView
  chat: string | null
  turn_id: string
  msgs: number[]
  approvals: Approval[]
  concerns: ActsConcern[]
  notes: (ChatCard['notes'][number] & { key: string })[]
  submission: ChatCard['submission']
  block_seq: number | null
  /** 最近一次换人、退回、结束的序号：总入口那一包之后变过就不能补、不能停。 */
  changed: number
}
interface FakeSetting {
  role: string
  can_send_to: string[] | null
  deliverable: string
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
  ])
  const settings = new Map<string, FakeSetting>()
  const chats = new Map<string, FakeChat>()
  const tasks = new Map<string, FakeTask>()
  /** 重发号 → 第一次的结果。 */
  const keys = new Map<string, unknown>()

  const iso = (ms: number) => new Date(ms).toISOString()
  const id = (prefix: string) => `${prefix}-${hex(++serial)}`
  const no = (code: ProtocolErrorCode, message: string, details?: unknown): Result<never> =>
    fail('failure', code, message, details)
  const bad = (message: string): Result<never> => fail('usage', 'invalid_arguments', message)
  const gone = () => no('not_found', '没有这个对话')
  const stale = () => no('chat_changed', '这个对话刚才有了变化，请看过再点')
  const inactive = () => no('claim_inactive', '这次领取已经不算数了，请停手')
  /** 记一条事件：返回序号，并当成页面要带回的那个。 */
  const event = (chat: FakeChat): number => {
    chat.seen = ++seq
    chat.last_at = now
    return seq
  }
  const once = <T>(key: string, run: () => Result<T>): Result<T> => {
    const before = keys.get(key)
    if (before !== undefined) return ok(before as T)
    const r = run()
    if (r.ok) keys.set(key, r.data)
    return r
  }

  // ---------- 找东西 ----------

  /** 到期没回的先记成 `expired`：不管清扫跑没跑，读到的都一样。 */
  const sweep = () => {
    for (const chat of chats.values())
      for (const t of chat.turns)
        if (t.state === 'claimed' && t.due_at !== null && Date.parse(t.due_at) <= now) {
          close(chat, t, 'expired')
          t.reason = `取走 ${CHAT_CLAIM_MINUTES} 分钟了还没回`
        }
  }
  const findTurn = (turn_id: string): { chat: FakeChat; turn: FakeTurn } | null => {
    sweep()
    for (const chat of chats.values()) {
      const turn = chat.turns.find((t) => t.turn_id === turn_id)
      if (turn) return { chat, turn }
    }
    return null
  }
  const msg = (chat: FakeChat, n: number) => chat.messages[n - 1] as FakeMessage
  const textsOf = (chat: FakeChat, msgs: number[]) => msgs.map((n) => msg(chat, n).text)
  const tasksOf = (chat_id: string) => [...tasks.values()].filter((t) => t.chat === chat_id)

  // ---------- 轮次 ----------

  function close(chat: FakeChat, turn: FakeTurn, how: ChatEnd) {
    turn.state = 'ended'
    turn.how = how
    event(chat)
  }
  /** 排成一轮，或并进还没被取走的那一轮。 */
  const enqueue = (
    chat: FakeChat,
    to: string,
    msgs: number[],
    refs: number[],
    from: FakeTurn['from'] = null,
  ): FakeTurn => {
    const who = roles.get(to) as FakeRole
    const wait_seq = event(chat)
    chat.last_to = to
    const open = chat.turns.find((t) => t.role === to && t.state === 'waiting')
    if (open) {
      open.msgs.push(...msgs)
      open.refs.push(...refs)
      return open
    }
    const isEntry = usableEntry(chat.workspace)?.role === to
    // 总入口还没回又说了话：并进同一轮，当前领取作废，算新的一次等待（D7）。
    const busy = chat.turns.find((t) => t.role === to && t.state === 'claimed')
    const notice = who.notifiable ? who.notice : null
    if (isEntry && busy) {
      busy.msgs.push(...msgs)
      busy.refs.push(...refs)
      Object.assign(busy, {
        state: 'waiting',
        claim_id: null,
        claimed_seq: null,
        claimed_at: null,
        due_at: null,
        since: now,
        wait_seq,
        notice,
      })
      return busy
    }
    const turn: FakeTurn = {
      turn_id: id('q'),
      chat_id: chat.chat_id,
      workspace: chat.workspace,
      role: to,
      state: 'waiting',
      msgs: [...msgs],
      refs: [...refs],
      claim_id: null,
      claimed_seq: null,
      claimed_at: null,
      due_at: null,
      how: null,
      wait_seq,
      entry: isEntry,
      since: now,
      notice,
      reason: null,
      reply: null,
      from,
      done: [],
      answered: null,
    }
    chat.turns.push(turn)
    return turn
  }
  const say = (chat: FakeChat, m: Omit<FakeMessage, 'n' | 'at'>): number => {
    const n = chat.messages.length + 1
    chat.messages.push({ n, at: iso(now), ...m })
    return n
  }
  /** 这几句给这个 bot 装不装得下。 */
  const room = (texts: string[]): Result<null> => {
    const chars = texts.reduce((n, t) => n + codePoints(t), 0)
    const bytes = new TextEncoder().encode(JSON.stringify(texts.map((t, i) => [i, t]))).length
    if (texts.length > CHAT_MSGS_MAX)
      return no('chat_full', `一次最多 ${CHAT_MSGS_MAX} 句，等它回了再接着说`, { chars_left: 0 })
    if (chars <= CHAT_OPEN_CHARS_MAX && bytes <= CHAT_OPEN_BYTES_MAX) return ok(null)
    const before = texts.slice(0, -1).reduce((n, t) => n + codePoints(t), 0)
    const left = Math.max(0, CHAT_OPEN_CHARS_MAX - before)
    return no('chat_full', `太长了，还能写 ${left} 个字`, { chars_left: left })
  }
  const recipient = (workspace: string, to: string): Result<FakeRole> => {
    const r = roles.get(to)
    return r?.workspaces.includes(workspace) ? ok(r) : bad('它不能进这个项目，请换一个')
  }

  // ---------- 任务 ----------

  const newTask = (i: {
    workspace: string
    goal: string
    title?: string
    assignee: string
    by: string
    basis: TaskBasis
    chat: string | null
    turn_id: string
    msgs: number[]
    readonly?: boolean
    sign_off?: boolean
    deliverable: string
  }): FakeTask => {
    const task_id = `t-${hex(++serial)}`
    const view: TaskView = {
      id: task_id,
      workspace: i.workspace,
      status: 'queued',
      contract: {
        kind: 'delivery',
        goal: i.goal,
        workspace: i.workspace,
        owner: 'user',
        deliverable: i.deliverable,
        assignee: i.assignee,
        ...(i.title === undefined ? {} : { title: i.title }),
        ...(i.readonly ? { readonly: true } : {}),
        ...(i.sign_off ? { owner_sign_off: true } : {}),
      } as TaskView['contract'],
      deliverable: { ...PINNED_GENERAL, name: i.deliverable } as unknown as TaskView['deliverable'],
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
    const task: FakeTask = {
      view,
      chat: i.chat,
      turn_id: i.turn_id,
      msgs: i.msgs,
      approvals: [],
      concerns: [],
      notes: [],
      submission: null,
      block_seq: null,
      changed: ++seq,
    }
    tasks.set(task_id, task)
    const chat = i.chat === null ? undefined : chats.get(i.chat)
    if (chat) chat.seen = seq
    return task
  }
  const touch = (t: FakeTask, change: Partial<TaskView>) => {
    t.view = { ...t.view, updated_at: iso(now), ...change }
  }
  const startTask = (t: FakeTask, role: string): string => {
    const claim_id = id('c')
    const claim: ClaimView = {
      claim_id,
      task_id: t.view.id,
      claimant: roleActor(role),
      credential: { id: 'tok_000000000001', role_id: role, kind: 'automated', delegate: false },
      assigned_by: null,
      due_at: iso(now + 60 * MINUTE),
      paused_at: null,
      claimed_at: iso(now),
      state: 'active',
      ended_at: null,
      end_reason: null,
    }
    for (const n of t.notes) n.seen = true
    touch(t, { status: 'running', claim, started_at: iso(now), last_claimant: claim.claimant })
    return claim_id
  }
  const endTask = (t: FakeTask, status: 'done' | 'failed' | 'cancelled') => {
    t.changed = ++seq
    t.block_seq = null
    for (const a of t.approvals)
      if (status !== 'done' && (a.state === 'waiting' || a.state === 'agreed'))
        Object.assign(a, { state: 'void', why: status })
    touch(t, { status, claim: null, blocked: null, finished_at: iso(now) })
  }
  const heldBy = (role: string) =>
    [...tasks.values()].filter(
      (t) => t.view.claim?.claimant === roleActor(role) && t.view.status === 'running',
    ).length

  /** 补话先不收的原因；能收是 null。 */
  const noteRefusal = (t: FakeTask): string | null => {
    if (isTerminalStatus(t.view.status)) return '已经结束了。要接着做请另派一张'
    if (t.view.status === 'verifying') return '已经交了。要改请退回并写一句，或另派一张'
    const unread = t.notes.filter((n) => !n.seen)
    const full =
      unread.length >= NOTES_UNREAD_MAX ||
      unread.reduce((n, x) => n + codePoints(x.text), 0) >= NOTES_UNREAD_CHARS_MAX
    return full ? '它还没看到前面补的话，等它取走再补' : null
  }
  /** 补话之后，同意了还没用的不再算数（D11）。 */
  const addNote = (t: FakeTask, text: string, key: string, from: 'owner' | 'entry') => {
    const note_id = id('n')
    t.notes.push({ note_id, text, at: iso(now), from, seen: false, key })
    for (const a of t.approvals)
      if (a.state === 'agreed') Object.assign(a, { state: 'void', why: 'note' })
    touch(t, {})
    return note_id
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
    if (!r) return { code: 'role_missing', message: '这个 bot 已经不在了，请换一个' }
    if (!r.workspaces.includes(workspace))
      return { code: 'not_in_project', message: `${s.role} 不能进这个项目，请换一个` }
    if (!r.can.includes('task_create'))
      return { code: 'no_task_create', message: `${s.role} 没有开"建任务"，去它的页面打开` }
    if (r.reads_external)
      return { code: 'reads_external', message: `${s.role} 能读外部内容，不能当总入口` }
    return null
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
  /** 能派给谁：在名单里、能进项目、不是它自己。 */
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
  ): Result<RouteOutcome & { apply: () => ChatDone[] }> => {
    const s = usableEntry(turn.workspace)
    if (s?.role !== who) return notEntry()
    const chat = chats.get(turn.chat_id) as FakeChat
    const problems: RouteRejected['problems'] = []
    const wrong = (action: number | null, message: string) => problems.push({ action, message })
    const used = new Set(actions.flatMap((a) => a.msgs))
    const foreign = [...used].filter((n) => !turn.msgs.includes(n))
    if (foreign.length > 0) wrong(null, `第 ${foreign.join('、')} 句不在这一轮里`)
    const missed = turn.msgs.filter((n) => !used.has(n))
    if (missed.length > 0) wrong(null, `第 ${missed.join('、')} 句没有去向`)
    const names = canSendTo(turn.workspace, s).map((r) => r.id)
    const mine = tasksOf(turn.chat_id).filter(
      (t) => t.view.basis?.kind === 'chat' && t.view.basis.via === 'entry',
    )
    actions.forEach((a, i) => {
      if (a.op === 'dispatch' && !names.includes(a.to)) wrong(i + 1, `不能派给 ${a.to}`)
      if (a.op === 'attach' || a.op === 'stop') {
        const t = mine.find((x) => x.view.id === a.task)
        if (!t) wrong(i + 1, `${a.task} 不是你在这个对话里派出去的`)
        else if (
          t.changed > (turn.claimed_seq ?? 0) ||
          isTerminalStatus(t.view.status) ||
          t.view.status === 'verifying'
        )
          wrong(i + 1, `${a.task} 刚才变了，请带着编号重领一次再决定`)
        else if (a.op === 'attach' && noteRefusal(t) !== null)
          wrong(i + 1, noteRefusal(t) as string)
      }
    })
    const asked = actions.find((a) => a.op === 'ask')
    if (asked) {
      const chars = textsOf(chat, asked.msgs).reduce((n, t) => n + codePoints(t), 0)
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
    if (today(turn.workspace).chat + dispatches.length > ENTRY_DAILY_CHAT_MAX)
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
              if (a.op === 'ask') chat.held = [...msgs]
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
                turn_id: turn.turn_id,
                msgs,
                readonly: a.readonly === true,
                sign_off: a.sign_off === true,
                deliverable: s.deliverable,
              })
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

  const entry: EntryService = {
    setting: async (workspace) => settingOf(workspace),
    async save(workspace, i) {
      if (i.role === null) {
        settings.delete(workspace)
        return ok(null)
      }
      const s: FakeSetting = {
        role: i.role,
        can_send_to: i.can_send_to,
        deliverable: i.deliverable ?? 'general',
        paused: i.paused,
      }
      const problem = problemOf(workspace, s)
      if (problem) return bad(problem.message)
      if (i.can_send_to?.includes(i.role)) return bad('不能派给它自己')
      if (i.can_send_to?.some((r) => !roles.get(r)?.workspaces.includes(workspace)))
        return bad('名单里有不能进这个项目的 bot')
      settings.set(workspace, s)
      return ok(settingOf(workspace))
    },
    async pack(turn, base) {
      const s = usableEntry(turn.workspace)
      if (s?.role !== turn.role) return notEntry()
      const names = canSendTo(turn.workspace, s)
      const mine = tasksOf(turn.chat_id).filter(
        (t) =>
          t.view.basis?.kind === 'chat' &&
          t.view.basis.via === 'entry' &&
          (t.view.finished_at === null || Date.parse(t.view.finished_at) > now - 24 * 60 * MINUTE),
      )
      const listed = mine.slice(-ENTRY_TASKS_MAX)
      const pack: EntryPack = {
        ...base,
        kind: 'entry',
        roster: names.slice(0, ENTRY_ROSTER_MAX).map((r) => [r.id, `${heldBy(r.id)}/1`, r.name]),
        ...(names.length > ENTRY_ROSTER_MAX
          ? { roster_more: names.length - ENTRY_ROSTER_MAX }
          : {}),
        ...(listed.length > 0
          ? {
              tasks: listed.map((t) => [
                t.view.id,
                t.view.assignee as string,
                stageWords(t),
                [...(titleOf(t) ?? '')].slice(0, ENTRY_TITLE_MAX).join(''),
              ]),
            }
          : {}),
        ...(mine.length > listed.length ? { tasks_more: mine.length - listed.length } : {}),
      }
      return ok(pack)
    },
    async route(caller, turn, actions) {
      return ok((at) => {
        const r = routeNow(caller.principal.id, turn, actions, at)
        return r.ok ? ok({ events: r.data.events, done: r.data.done }) : r
      })
    },
    mayCreate(caller, workspace, assignee) {
      const s = usableEntry(workspace)
      if (s?.role !== caller.principal.id) return notEntry()
      if (!canSendTo(workspace, s).some((r) => r.id === assignee))
        return bad(`不能派给 ${assignee}`)
      if (today(workspace).relayed >= ENTRY_DAILY_RELAYED_MAX)
        return no('dispatch_limit', '今天在别处交代的已经到数了，请使用者直接派')
      return ok({ deliverable: s.deliverable })
    },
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
    const shown = (m: FakeMessage) => (m.external && !reads ? CHAT_EXTERNAL_HIDDEN : m.text)
    return {
      material: turn.refs.map((n): NonNullable<ChatPack['material']>[number] => {
        const m = msg(chat, n)
        const who = m.from === 'owner' ? 'owner' : m.from.role === turn.role ? 'me' : m.from.role
        return m.external ? [who, shown(m), 'external'] : [who, shown(m)]
      }),
      said: turn.msgs.map((n): [number, 'owner' | 'me', string] => [
        n,
        'owner',
        shown(msg(chat, n)),
      ]),
      answers: turn.done
        .flatMap((d) => (d.reply === undefined ? [] : [d.reply]))
        .concat(turn.reply === null ? [] : [turn.reply])
        .map((n): [number, 'owner' | 'me', string] => [n, 'me', shown(msg(chat, n))]),
    }
  }
  /** 这个 bot 取走过、已经结束的几轮，不含这一轮。 */
  const pastOf = (chat: FakeChat, turn: FakeTurn) =>
    chat.turns.filter((t) => t !== turn && t.role === turn.role && t.claimed_seq !== null)

  const packOf = (chat: FakeChat, turn: FakeTurn, seen?: string): ChatPack => {
    const reads = roles.get(turn.role)?.reads_external === true
    const m = seen === undefined ? null : /^(h-[0-9a-f]{16}):(\d+)$/.exec(seen)
    const known = m?.[1] === chat.chat_id ? Number(m[2]) : 0
    const past = pastOf(chat, turn)
    const items = past
      .slice(-CHAT_BEFORE_TURNS_MAX)
      .flatMap((t) => {
        const l = linesOf(chat, t, reads)
        return [...l.said, ...l.answers]
      })
      .filter(([n]) => n > known && !turn.msgs.includes(n))
    const kept: typeof items = []
    let chars = 0
    for (const line of items.toReversed()) {
      chars += codePoints(line[2])
      if (kept.length === CHAT_BEFORE_ITEMS_MAX || chars > CHAT_BEFORE_CHARS_MAX) break
      kept.unshift(line)
    }
    const more = kept.length < items.length || past.length > CHAT_BEFORE_TURNS_MAX
    const { material } = linesOf(chat, turn, reads)
    return {
      kind: 'chat',
      id: turn.turn_id,
      claim_id: turn.claim_id as string,
      project: chat.workspace,
      owner: turn.msgs.map((n) => [n, msg(chat, n).text]),
      ...(kept.length > 0 ? { before: kept.map(([, who, text]) => [who, text]) } : {}),
      ...(more && known === 0 ? { more: CHAT_BEFORE_MORE } : {}),
      ...(material.length > 0 ? { material } : {}),
    }
  }
  const take = (chat: FakeChat, turn: FakeTurn) => {
    turn.claimed_seq = event(chat)
    turn.state = 'claimed'
    turn.claim_id = id('c')
    turn.claimed_at = now
    turn.due_at = iso(now + CHAT_CLAIM_MINUTES * MINUTE)
    turn.entry = usableEntry(chat.workspace)?.role === turn.role
  }
  const waitingFor = (role: string) =>
    [...chats.values()]
      .flatMap((c) => c.turns)
      .filter((t) => t.role === role && t.state === 'waiting')
      .sort((a, b) => a.wait_seq - b.wait_seq)
  /** 总入口暂停、不合格时，那一轮照普通的给不出去：它领不到新的（D6）。 */
  const givable = (role: string) =>
    waitingFor(role).filter((t) => {
      const s = settings.get(t.workspace)
      return !(s?.role === role && s.paused)
    })
  const deliver = async (turn: FakeTurn, seen?: string) => {
    const chat = chats.get(turn.chat_id) as FakeChat
    const base = packOf(chat, turn, seen)
    return turn.entry ? entry.pack(turn, base) : ok(base)
  }

  const answer = (
    chat: FakeChat,
    turn: FakeTurn,
    caller: RoleCaller,
    body: ChatReportRequest,
  ): Result<Omit<ChatReportData, 'more'>> => {
    const me = turn.role
    const reads = roles.get(me)?.reads_external === true
    const tainted = reads || [...turn.msgs, ...turn.refs].some((n) => msg(chat, n).external)
    const speak = (text: string) =>
      say(chat, { from: { role: me }, to: null, text, external: tainted, refs: [] })
    const receipt = (more: object = {}) =>
      ok({ seq: chat.seen, seen: `${chat.chat_id}:${chat.messages.length}`, ...more })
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
        if (tainted && caller.principal.can.includes('task_create'))
          return no('external_task', '这几句里有外部内容，你接不了。请使用者自己派')
        const full = heldBy(me) >= (caller.principal.max_active ?? 1)
        const t = newTask({
          workspace: chat.workspace,
          goal: wholeText(chat, turn.msgs),
          title: body.summary,
          assignee: me,
          by: roleActor(me),
          basis: { kind: 'chat', chat_id: chat.chat_id, msgs: [...turn.msgs], via: 'self' },
          chat: chat.chat_id,
          turn_id: turn.turn_id,
          msgs: [...turn.msgs],
          readonly: tainted,
          deliverable: settings.get(chat.workspace)?.deliverable ?? 'general',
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
        const r = routeNow(me, turn, body.actions, now)
        if (!r.ok) return r
        turn.done = r.data.apply()
        close(chat, turn, 'routed')
        return receipt()
      }
    }
  }

  // ---------- 服务 ----------

  const checkSeen = (chat: FakeChat, seen: number) => chat.seen === seen

  const chatService: ChatService = {
    async send(i) {
      sweep()
      return once(`send:${i.key}`, () => {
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
          return no('external_task', `这几句里有外部内容，${i.to} 不能读，请换一个`)
        const isEntry = usableEntry(i.workspace)?.role === i.to
        const open = existing?.turns.find(
          (t) => t.role === i.to && (t.state === 'waiting' || (isEntry && t.state === 'claimed')),
        )
        const held = isEntry && existing ? existing.held.filter((n) => !open?.msgs.includes(n)) : []
        const fits = room([
          ...(existing ? textsOf(existing, [...(open?.msgs ?? []), ...held]) : []),
          text,
        ])
        if (!fits.ok) return fits
        const chat: FakeChat = existing ?? {
          chat_id: chatOf(nextChat++),
          workspace: i.workspace,
          seen: 0,
          messages: [],
          turns: [],
          held: [],
          last_to: i.to,
          last_at: now,
        }
        chats.set(chat.chat_id, chat)
        const n = say(chat, { from: 'owner', to: i.to, text, external: false, refs })
        if (isEntry) chat.held = []
        const turn = enqueue(chat, i.to, [...held, n], refs)
        return ok({ chat_id: chat.chat_id, turn_id: turn.turn_id, n })
      })
    },
    async move(i) {
      return once(`move:${i.key}`, () => {
        const hit = findTurn(i.turn_id)
        if (!hit) return gone()
        const { chat, turn } = hit
        if (!checkSeen(chat, i.seen) || turn.state === 'ended') return stale()
        const to = recipient(chat.workspace, i.to)
        if (!to.ok) return to
        if (i.to === turn.role) return bad('本来就是发给它的')
        if (!to.data.reads_external && turn.refs.some((n) => msg(chat, n).external))
          return no('external_task', `转的话里有外部内容，${i.to} 不能读，请换一个`)
        const open = chat.turns.find((t) => t.role === i.to && t.state === 'waiting')
        const fits = room(textsOf(chat, [...(open?.msgs ?? []), ...turn.msgs]))
        if (!fits.ok) return fits
        close(chat, turn, 'moved')
        const next = enqueue(chat, i.to, turn.msgs, turn.refs, {
          turn_id: turn.turn_id,
          why: 'moved',
        })
        return ok({ turn_id: next.turn_id })
      })
    },
    async again(i) {
      return once(`again:${i.key}`, () => {
        const hit = findTurn(i.turn_id)
        if (!hit) return gone()
        const { chat, turn } = hit
        if (!checkSeen(chat, i.seen)) return stale()
        if (turn.how !== 'failed' && turn.how !== 'expired') return bad('这几句不用再问')
        const to = recipient(chat.workspace, turn.role)
        if (!to.ok) return to
        const next = enqueue(chat, turn.role, turn.msgs, turn.refs, {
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
      return once(`task:${i.key}`, () => {
        sweep()
        const chat = chats.get(i.chat_id)
        if (!chat) return gone()
        if (!checkSeen(chat, i.seen)) return stale()
        const msgs = [...new Set(i.msgs)].sort((a, b) => a - b)
        if (msgs.length === 0 || msgs.some((n) => chat.messages[n - 1]?.from !== 'owner'))
          return bad('只能选你自己说的话')
        const to = recipient(chat.workspace, i.to)
        if (!to.ok) return to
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
          turn_id: chat.turns.findLast((x) => x.msgs.some((n) => msgs.includes(n)))
            ?.turn_id as string,
          msgs,
          deliverable: settings.get(chat.workspace)?.deliverable ?? 'general',
        })
        let rest: string | null = null
        for (const turn of open) {
          const picked = turn.msgs.filter((n) => msgs.includes(n))
          const others = turn.msgs.filter((n) => !msgs.includes(n))
          turn.done = [{ op: 'task', msgs: picked, task: t.view.id }]
          close(chat, turn, 'tasked')
          if (others.length > 0)
            rest = enqueue(chat, turn.role, others, turn.refs, {
              turn_id: turn.turn_id,
              why: 'rest',
            }).turn_id
        }
        chat.held = chat.held.filter((n) => !msgs.includes(n))
        return ok({ task_id: t.view.id, rest })
      })
    },
    remove(chat_id) {
      if (!chats.delete(chat_id)) return gone()
      return ok(null)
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
        chat.turns.findLast((t) =>
          m.from === 'owner'
            ? t.msgs.includes(m.n)
            : t.reply === m.n || t.done.some((d) => d.reply === m.n),
        ) as FakeTurn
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
                : t.notice === 'ok'
                  ? { state: 'sent' }
                  : { state: 'failed', result: t.notice, reason: wakeResultPhrase(t.notice) },
            reason: t.reason,
            reply: t.reply,
            from_turn: t.from,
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
        default_to: chat?.last_to ?? usable?.role ?? null,
        entry: settingOf(workspace),
      })
    },
    claimNext(caller) {
      sweep()
      const me = caller.principal.id
      // 每个角色同时只回一轮；正在回的那一轮不给第二份会话（D2）。
      if (
        [...chats.values()].some((c) => c.turns.some((t) => t.role === me && t.state === 'claimed'))
      )
        return null
      const turn = givable(me)[0]
      if (!turn) return null
      take(chats.get(turn.chat_id) as FakeChat, turn)
      return ok({ turn_id: turn.turn_id })
    },
    async pack(caller, turn_id, seen) {
      const hit = findTurn(turn_id)
      if (hit?.turn.role !== caller.principal.id) return gone()
      return hit.turn.state === 'claimed' ? deliver(hit.turn, seen) : inactive()
    },
    async claim(caller, turn_id, seen) {
      const hit = findTurn(turn_id)
      if (hit?.turn.role !== caller.principal.id) return gone()
      const { chat, turn } = hit
      if (turn.state === 'ended') return inactive()
      if (turn.state === 'waiting' && !givable(turn.role).includes(turn)) return notEntry()
      take(chat, turn)
      return deliver(turn, seen)
    },
    async report(caller, turn_id, body) {
      const hit = findTurn(turn_id)
      if (hit?.turn.role !== caller.principal.id) return gone()
      const { chat, turn } = hit
      const problem = reportStatusProblem(turn_id, (body as { status?: unknown } | null)?.status)
      if (problem !== null) return bad(problem)
      const parsed = chatReportRequest.safeParse(body)
      if (!parsed.success) return bad(parsed.error.issues.map((x) => x.message).join('；'))
      const { claim_id, idempotency_key: key = null } = parsed.data
      if (turn.claim_id !== claim_id) return inactive()
      const more = () => {
        const n = givable(turn.role).length
        return n > 0 ? { more: n } : {}
      }
      const same = JSON.stringify(parsed.data)
      if (turn.answered !== null && key !== null && turn.answered.key === key)
        return turn.answered.body === same
          ? ok({ ...turn.answered.data, ...more() } as ChatReportData)
          : no('submission_conflict', '这个重发号已经用过，内容不一样；换一个新的再交')
      if (turn.state !== 'claimed') return inactive()
      const text = 'reason' in parsed.data ? parsed.data.reason : parsed.data.summary
      if (findHighConfidenceSecrets(text).length > 0)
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
      const lines = pastOf(chat, turn).flatMap((t): ChatPage['before'] => {
        const l = linesOf(chat, t, reads)
        return [
          ...l.material,
          ...[...l.said, ...l.answers].map(([, w, x]): [typeof w, string] => [w, x]),
        ]
      })
      const end = lines.length - (part - 1) * CHAT_BEFORE_ITEMS_MAX
      const from = Math.max(0, end - CHAT_BEFORE_ITEMS_MAX)
      return ok({
        kind: 'chat',
        id: turn_id,
        part,
        before: lines.slice(from, Math.max(0, end)),
        ...(from > 0 ? { next: part + 1 } : {}),
      })
    },
  }

  const cardOf = (t: FakeTask): ChatCard => ({
    task: structuredClone(t.view),
    stage: stageOf(t),
    stage_note: null,
    turn_id: t.turn_id,
    msgs: [...t.msgs],
    block_seq: t.block_seq,
    submission: t.submission,
    approvals: structuredClone(t.approvals),
    concerns: structuredClone(t.concerns),
    notes: t.notes.map(({ key: _key, ...n }) => ({ ...n })),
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
      touch(t, { status: 'running', blocked: null })
      return ok(null)
    },
  }
  const notes: NoteService = {
    async add(task_id, i) {
      const t = tasks.get(task_id)
      if (!t) return no('not_found', '没有这张任务')
      const before = t.notes.find((n) => n.key === i.key)
      if (before) return ok({ note_id: before.note_id })
      const refused = noteRefusal(t)
      if (refused !== null) return no('note_refused', refused)
      const parsed = noteText.safeParse(i.text)
      if (!parsed.success) return bad('补的话没有写，或者太长了')
      const unread = t.notes.filter((n) => !n.seen).reduce((n, x) => n + codePoints(x.text), 0)
      if (unread + codePoints(parsed.data) > NOTES_UNREAD_CHARS_MAX)
        return no('note_refused', `太长了，还能写 ${NOTES_UNREAD_CHARS_MAX - unread} 个字`, {
          chars_left: NOTES_UNREAD_CHARS_MAX - unread,
        })
      return ok({ note_id: addNote(t, parsed.data, i.key, 'owner') })
    },
  }

  // ---------- bot 那一头 ----------

  const caller = (who: string): RoleCaller => {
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
      credential: { id: 'tok_000000000001', kind: 'automated', delegate: false },
    }
  }
  const held = (task_id: string) => {
    const t = tasks.get(task_id)
    if (!t) throw new Error(`没有任务 ${task_id}`)
    return t
  }
  const bot = {
    caller,
    /** 领下一轮，返回那一包；没有等着的返回 null。 */
    async next(who: string, seen?: string) {
      const r = chatService.claimNext(caller(who), now)
      return r === null ? null : r.ok ? chatService.pack(caller(who), r.data.turn_id, seen) : r
    },
    /** 领走一张派出去的任务。 */
    startTask: (task_id: string) => startTask(held(task_id), held(task_id).view.assignee as string),
    /** 申请点头。 */
    ask(task_id: string, thing: ImportantThing): string {
      const t = held(task_id)
      const open = t.approvals.filter((a) => a.state === 'waiting' || a.state === 'agreed')
      if (open.length >= APPROVALS_OPEN_MAX) throw new Error('没用完的点头已经满了')
      const approval_id = id('a')
      t.block_seq = ++seq
      t.approvals.push({
        approval_id,
        ...thing,
        asked_at: iso(now),
        asked_seq: seq,
        note: null,
        state: 'waiting',
      })
      touch(t, {
        status: 'blocked',
        blocked: { reason: 'approval', message: `要${thing.target}，等你点头` },
      })
      return approval_id
    },
    /** 交结果。`concerns` 是核对之后要使用者看的原因；空的就看约定和"我要亲自看"。 */
    submit(task_id: string, summary: string, concerns: ActsConcern[] = []) {
      const t = held(task_id)
      const claim = t.view.claim as ClaimView
      const waits = concerns.length > 0 || t.view.contract.owner_sign_off === true
      t.concerns = concerns
      t.submission = {
        submission_id: `s-${hex(++serial)}`,
        task_id,
        claim_id: claim.claim_id,
        submitted_by: claim.claimant,
        credential: claim.credential as NonNullable<ClaimView['credential']>,
        on_behalf_of: null,
        summary,
        fields: [],
        deliverable_version: PINNED_GENERAL.version,
        submitted_at: iso(now),
        checks: [],
        state: waits ? 'pending' : 'auto_accepted',
        decision: null,
      }
      t.changed = ++seq
      if (!waits) return endTask(t, 'done')
      touch(t, { status: 'verifying', claim: { ...claim, paused_at: iso(now) } })
    },
    /** 口头交代来的一张：来源 `relayed`，不在任何对话里。 */
    relay(who: string, workspace: string, assignee: string, goal: string): Result<TaskView> {
      const may = entry.mayCreate(caller(who), workspace, assignee)
      if (!may.ok) return may
      const t = newTask({
        workspace,
        goal,
        assignee,
        by: roleActor(who),
        basis: { kind: 'relayed', entry: who },
        chat: null,
        turn_id: '',
        msgs: [],
        deliverable: may.data.deliverable,
      })
      return ok(structuredClone(t.view))
    },
    /** 断开：手上在等的和同意了还没用的都永久关闭。 */
    disconnect(who: string) {
      for (const t of tasks.values())
        if (t.view.claim?.claimant === roleActor(who))
          for (const a of t.approvals)
            if (a.state === 'waiting' || a.state === 'agreed')
              Object.assign(a, { state: 'void', why: 'disconnected' })
    },
  }

  const fake = {
    chat: chatService,
    entry,
    approvals,
    notes,
    bot,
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
      must(await chatService.report(caller(who), pack.id, { claim_id: pack.claim_id, ...body }))
    const seen = (chat_id: string) => must(chatService.view(chat_id)).seen
    const cards = (chat_id: string) => must(chatService.view(chat_id)).cards
    const setting = (role: string, paused = false): FakeSetting => ({
      role,
      can_send_to: null,
      deliverable: 'general',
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
      items: [text: string, to: string, title: string][],
    ) => {
      for (const [text] of items) await send(chat_id, W.entry, 'demo-bot', text)
      const pack = await next('demo-bot')
      await report('demo-bot', pack, {
        status: 'route',
        summary: '派出去',
        actions: items.map(([, to, title], i) => ({
          op: 'dispatch',
          msgs: [pack.owner[i]?.[0]],
          to,
          title,
        })),
      })
      return cards(chat_id).map((c) => c.task.id)
    }
    const [doing = '', , finished = ''] = await dispatch(C.dispatched, [
      ['核对昨天的退款', 'aa', '核对昨日退款'],
      ['改价格表', 'cc', '改价格表'],
      ['整理本周反馈', 'bb', '整理本周反馈'],
    ])
    bot.startTask(doing)
    must(await notes.add(doing, { text: '顺便看看前天的', key: 'seed-note' }))
    bot.startTask(finished)
    bot.submit(finished, '整理好了，见共享文档')

    const publish = (detail: string): ImportantThing => ({
      action: 'publish',
      target: 'demo-app 正式站',
      detail,
    })
    const [asking = ''] = await dispatch(C.approval, [['把新首页发上线', 'aa', '发布新首页']])
    bot.startTask(asking)
    bot.ask(asking, publish('构建号 128'))

    const reasons: ((thing: ImportantThing) => ActsConcern)[] = [
      (thing) => ({ why: 'unasked', thing }),
      (thing) => ({ why: 'declined', thing }),
      (thing) => ({ why: 'void', thing, void: 'note' }),
      (thing) => ({ why: 'unreported', thing }),
      () => ({ why: 'empty' }),
    ]
    const waiting = await dispatch(
      C.concerns,
      reasons.map((_, i) => [`发布第 ${i + 1} 版`, 'aa', `发布第 ${i + 1} 版`]),
    )
    for (const [i, task_id] of waiting.entries()) {
      const concern = (reasons[i] as (typeof reasons)[number])(publish(`构建号 ${130 + i}`))
      bot.startTask(task_id)
      if (concern.why === 'declined' || concern.why === 'void' || concern.why === 'unreported') {
        const approval_id = bot.ask(task_id, concern.thing)
        const decision = concern.why === 'declined' ? 'declined' : 'agreed'
        must(await approvals.decide(task_id, { approval_id, decision }))
        if (concern.why === 'void') {
          must(await notes.add(task_id, { text: '标题再改短一点', key: `seed-void-${i}` }))
          bot.startTask(task_id)
        }
      }
      bot.submit(task_id, '发布好了', [concern])
    }

    const [handed = ''] = await dispatch(C.submitted, [['写一段介绍', 'cc', '写介绍']])
    held(handed).view.contract = { ...held(handed).view.contract, owner_sign_off: true }
    bot.startTask(handed)
    bot.submit(handed, '写好了')

    f.relayed = must(bot.relay('demo-bot', W.entry, 'aa', '把上周的日报补上'))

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
    await send(C.pull, W.plain, 'cc', '写一句欢迎语')
    await send(C.notice_failed, W.plain, 'dd', '按钮改成绿色')
    await send(C.waiting, W.plain, 'aa', '昨天卖了多少？')
    keys.clear()
  }
}
export type ChatFake = Awaited<ReturnType<typeof createChatFake>['ready']>
