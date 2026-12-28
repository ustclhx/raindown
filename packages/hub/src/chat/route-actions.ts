import {
  codePoints,
  ENTRY_DAILY_CHAT_MAX,
  ENTRY_HELD_CHARS_MAX,
  ENTRY_HELD_MSGS_MAX,
  type EntryAction,
  isTerminalStatus,
  type LedgerEvent,
  mergeMsgs,
  ok,
  type Result,
  type RoomLeft,
  type RouteRejected,
  roleActor,
  type TaskView,
} from '@raindown/core'
import type { RoleCaller } from '../delivery/hooks.ts'
import { noteClosed, noteFits, noteIdOf } from '../delivery/notes.ts'
import { claimedByOther, TASK_CHANGED } from '../ledger/chat-checks.ts'
import type { EventInput } from '../ledger/store.ts'
import { refuse } from './context.ts'
import { ENTRY_PAUSED, type EntryContext, NOT_IN_ROSTER } from './entry.ts'
import { type ChatFacts, chatFacts, provenanceOf, roleIn, textsOf } from './facts.ts'
import { type MakeTask, ownRefused, ownRoom, type TaskMaker, takeOwn } from './new-task.ts'
import type { ChatTurn, EntryService, RouteOutcome } from './types.ts'

/**
 * 总入口的六种决定（add-conversation D8）：先异步备好建任务要的文件，返回的函数在写入那个同步段里按次序
 * 一项项试，全部成立才给出要写的事件，由对话服务和这一轮的结束一起写下。有一项不成立，一条都不给。
 */

/** 不是它在这个对话里建的（派给别人的和给自己接的都算），和没有这张任务一样回。 */
const NO_TASK = '你在这个对话里没有派过这张任务'
const STOPPED = '前面的决定已经停掉它，不能再动它'

type Problem = RouteRejected['problems'][number]
type Denied = { message: string; left?: RoomLeft | undefined }
/** 按次序试到这一步时，一张任务是什么样。 */
interface Sim {
  task: TaskView
  events: readonly LedgerEvent[]
  stopped: boolean
}
type Did = { events?: EventInput[]; task?: string }

export function createRoute(d: EntryContext, taskMaker: TaskMaker): EntryService['route'] {
  const { ledger } = d

  /** 那一包给出之后变过、已经交了或结束了的，不能补也不能停；能动为 null。 */
  function frozen({ task, events, stopped }: Sim, since: number): string | null {
    if (stopped) return STOPPED
    if (
      events.some(
        (e) => e.seq > since && (TASK_CHANGED.includes(e.type) || claimedByOther(task, e)),
      )
    )
      return `${task.id} 刚才变了，请带着编号重领一次再决定`
    if (isTerminalStatus(task.status)) return `${task.id} 已经结束了`
    return task.status === 'verifying' ? `${task.id} 已经交了，在等使用者看` : null
  }

  function decide(
    caller: RoleCaller,
    turn: ChatTurn,
    actions: readonly EntryAction[],
    make: MakeTask | null,
    at: number,
  ): Result<RouteOutcome> {
    const { workspace, chat_id, role } = turn
    // 备料时改了领取时长、同时做几张的，按此刻的算。
    const principal = roleIn(d.home, role, workspace)
    if (principal === null || d.usable(workspace)?.role !== role)
      return refuse('not_entry', ENTRY_PAUSED)
    const me: RoleCaller = { ...caller, principal }
    const room = ownRoom(d, principal)
    const c = chatFacts(ledger, chat_id) as ChatFacts
    const actor = roleActor(role)
    const problems: Problem[] = []
    const used = new Set(actions.flatMap((a) => a.msgs))
    const listed = (ns: readonly number[]) => `第 ${ns.join('、')} 句`
    const foreign = [...used].filter((n) => !turn.msgs.includes(n))
    if (foreign.length > 0)
      problems.push({ action: null, message: `${listed(foreign)}不在这一轮里` })
    const missed = turn.msgs.filter((n) => !used.has(n))
    if (missed.length > 0) problems.push({ action: null, message: `${listed(missed)}没有去向` })

    const roster = d.targets(workspace, role)
    const sims = new Map(
      d
        .sentBy(chat_id, role)
        .map(({ task }): [string, Sim] => [
          task.id,
          { task, events: ledger.taskEvents(task.id), stopped: false },
        ]),
    )
    const ids = new Set<string>()
    /** 单独交给使用者看的失败：不是哪个决定不对，重来一次就行。 */
    let failed: Result<never> | null = null

    function run(a: EntryAction, i: number): Did | Denied {
      // 不在这一轮里的上面已经写明，往下只拿这一轮的话试。
      const msgs = mergeMsgs(a.msgs.filter((n) => turn.msgs.includes(n)))
      switch (a.op) {
        case 'reply':
        case 'ignore':
          return {}
        case 'ask': {
          const held = mergeMsgs(ledger.chats.held(chat_id, role), msgs)
          const chars = textsOf(c, held).reduce((n, t) => n + codePoints(t), 0)
          return held.length > ENTRY_HELD_MSGS_MAX || chars > ENTRY_HELD_CHARS_MAX
            ? { message: '问回来的太多了，请先把能处理的派掉或回掉' }
            : {}
        }
        case 'dispatch': {
          const own = a.to === role
          const to = own ? me.principal : roster.find((r) => r.id === a.to)
          if (to === undefined) return { message: NOT_IN_ROSTER }
          if (make === null || msgs.length === 0) return {}
          const provenance = provenanceOf(c, msgs)
          // 有空位的当场领走，不用再通知它自己。
          const taken = own && room.free > 0
          const draft = () =>
            make({
              texts: textsOf(c, msgs),
              basis: { kind: 'chat', chat_id, msgs, via: 'entry' },
              actor,
              assignee: to,
              title: a.title,
              readonly: a.readonly === true,
              provenance,
              sign_off: a.sign_off === true,
              taken,
            })
          let made = draft()
          // 编号只和账本里的比过，同一批的还没写进去。
          while (made.ok && ids.has(made.data.task_id)) made = draft()
          if (!made.ok) {
            if (made.error.kind === 'retryable') failed = made
            const { error } = own && provenance !== undefined ? ownRefused(made) : made
            return { message: error.message, left: error.details as RoomLeft }
          }
          const { event, task_id } = made.data
          ids.add(task_id)
          if (!taken) return { events: [event], task: task_id }
          room.free--
          return { events: [event, takeOwn(d, me, { task_id, workspace })], task: task_id }
        }
        case 'stop':
        case 'attach': {
          const sim = sims.get(a.task)
          if (sim === undefined) return { message: NO_TASK }
          const no = frozen(sim, turn.claimed_seq ?? 0)
          if (no !== null) return { message: no }
          const { task } = sim
          const base = { task_id: task.id, workspace }
          const basis = { chat_id, msgs }
          if (a.op === 'stop') {
            sim.stopped = true
            // 停掉的是自己手上的，空出来的位子后面就能用。
            if (room.holds.delete(task.id)) room.free++
            return {
              events: [{ ...base, type: 'task.cancelled', payload: { basis } }],
              task: task.id,
            }
          }
          const closed = noteClosed(task)
          if (closed !== null) return { message: closed }
          const text = textsOf(c, msgs).join('\n')
          const fits = noteFits(task, sim.events, text)
          if (!fits.ok)
            return { message: fits.error.message, left: fits.error.details as RoomLeft | undefined }
          const note_id = noteIdOf(task.id, actor, `${turn.turn_id}:${turn.claimed_seq}:${i}`)
          const event: EventInput = {
            ...base,
            type: 'task.noted',
            payload: { note_id, text, basis },
          }
          // 后面再补的，连这一条一起算。
          const pending = {
            ...event,
            seq: (sim.events.at(-1)?.seq ?? 0) + 1,
            ts: new Date(at).toISOString(),
            actor,
          } as unknown as LedgerEvent
          sim.events = [...sim.events, pending]
          return { events: [event], task: task.id }
        }
      }
    }

    const events: EventInput[] = []
    const done: RouteOutcome['done'] = []
    actions.forEach((a, i) => {
      const r = run(a, i)
      if ('message' in r) {
        const { message, left } = r
        problems.push({ action: i + 1, message, ...(isRoom(left) ? { left } : {}) })
        return
      }
      events.push(...(r.events ?? []))
      done.push({
        op: a.op,
        msgs: mergeMsgs(a.msgs),
        ...(r.task === undefined ? {} : { task: r.task }),
        ...('text' in a ? { text: a.text } : {}),
      })
    })
    if (failed !== null) return failed
    if (problems.length > 0) {
      const why = problems.map((p) =>
        p.action === null ? p.message : `第 ${p.action} 个决定：${p.message}`,
      )
      const details: RouteRejected = { problems }
      return refuse('route_rejected', `这次没有做，一件都没生效：${why.join('；')}`, details)
    }
    const sent = actions.filter((a) => a.op === 'dispatch').length
    if (sent > 0 && d.today(workspace, at).chat + sent > ENTRY_DAILY_CHAT_MAX)
      return refuse('dispatch_limit', '今天派的已经到数了，请使用者直接派')
    return ok({ events, done })
  }

  return async (caller, turn, actions) => {
    const make = actions.some((a) => a.op === 'dispatch') ? await taskMaker(turn.workspace) : null
    return ok((at) => {
      if (make !== null && !make.ok) return make
      return decide(caller, turn, actions, make === null ? null : make.data, at)
    })
  }
}
const isRoom = (left: unknown): left is RoomLeft =>
  typeof left === 'object' && left !== null && ('chars_left' in left || 'bytes_left' in left)
