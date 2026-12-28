import {
  CHAT_START_QUEUED,
  type ChatDone,
  type ChatReportData,
  type ChatReportRequest,
  canSeeTask,
  chatReportRequest,
  chatReportTexts,
  type EventOf,
  type EventPayload,
  mergeMsgs,
  ok,
  type Provenance,
  parseRoleActor,
  type Result,
  reportStatusProblem,
  roleActor,
  submitKey,
  viaOf,
  visibilityOfTask,
} from '@raindown/core'
import type { RoleCaller } from '../delivery/hooks.ts'
import { createDeliveryQueue } from '../delivery/queue.ts'
import { generateClaimId, reportDigest } from '../delivery/service.ts'
import type { ChatTextInput, ChatTurnRow } from '../ledger/chat.ts'
import type { EventInput } from '../ledger/store.ts'
import { credentialSnapshot } from '../principals/caller.ts'
import {
  bad,
  type ChatContext,
  gone,
  hasSecret,
  inactive,
  isEntryNow,
  notWritten,
  refuse,
  stamps,
} from './context.ts'
import { expireTurns, isTurnDue } from './expiry.ts'
import {
  type ChatFacts,
  callerNow,
  chatFacts,
  claimOf,
  lastNos,
  refsOf,
  textOf,
  textsOf,
} from './facts.ts'
import type { MakeTask } from './new-task.ts'
import type { ChatService } from './types.ts'

/** 总入口补进、停掉的，到没到期和这一轮的结束按同一个到达时刻判。 */
const arrivedWith = (e: EventInput, arrived_at: string): EventInput =>
  (e.type === 'task.noted' || e.type === 'task.cancelled') && e.payload.basis !== undefined
    ? ({ ...e, payload: { ...e.payload, basis: { ...e.payload.basis, arrived_at } } } as EventInput)
    : e

/** 来源标记最多写几处。 */
const VIA_MAX = 8

/**
 * bot 回话（add-conversation D3、D4、D8）。次序不能换：状态和写法 → 是不是这一次领取、是不是领走它的那份凭据
 * → 认重发号 → 这一轮结束没有、按请求到达的时刻到没到期 → 查密钥、做事。要等文件的（起任务、总入口的决定），
 * 等完把中间几步从头再核一遍，核完到写下没有等待。
 */
export function createReports(d: ChatContext): Pick<ChatService, 'report'> {
  const { ledger } = d

  /** 还有几轮在等它回；重发时按那一刻算。 */
  const more = (caller: RoleCaller) => {
    const n = ledger.chats
      .turns({ role: caller.principal.id, state: 'waiting' })
      .filter((t) => caller.principal.workspaces.includes(t.workspace)).length
    return n > 0 ? { more: n } : {}
  }

  /**
   * 回执只从写下的事件算，所以重发拿到的和第一次一样。只有起的那张任务它此刻看不到了（转给了别人、排着队就
   * 取消了）不一样：不给编号，只说不用再做。
   */
  function receipt(end: EventOf<'chat.ended'>, caller: RoleCaller): Result<ChatReportData> {
    const { chat_id } = end.payload
    const no = lastNos(ledger.chats.events(chat_id)).get(end.seq)
    const base = { seq: end.seq, seen: `${chat_id}:${no}` }
    const started = end.payload.done?.find((x) => x.op === 'start')?.task
    if (started === undefined) return ok({ ...base, ...more(caller) })
    const task = ledger.getTask(started)
    if (task === null || !canSeeTask(caller.principal, visibilityOfTask(task)))
      return refuse('claim_inactive', '这一轮已经起过任务，那张任务现在不归你了，不用再做')
    const claimed = ledger
      .taskEvents(started)
      .find((e): e is EventOf<'task.claimed'> => e.type === 'task.claimed' && e.seq < end.seq)
    return ok({
      ...base,
      task_id: started,
      ...(claimed === undefined
        ? { note: CHAT_START_QUEUED }
        : { claim_id: claimed.payload.claim_id }),
      ...more(caller),
    })
  }

  type Ready = { done: Result<ChatReportData> } | { me: RoleCaller; row: ChatTurnRow }
  /** 第 2 到第 4 步。`done` 是重发：原来的回执。 */
  function gate(
    caller: RoleCaller,
    turn_id: string,
    at: number,
    body: ChatReportRequest,
    key: string | null,
  ): Result<Ready> {
    const row = ledger.chats.turn(turn_id)
    if (row?.role !== caller.principal.id) return gone()
    const me = callerNow(d, caller)
    if (
      !me?.principal.workspaces.includes(row.workspace) ||
      row.claim_id !== body.claim_id ||
      claimOf(ledger, row, body.claim_id)?.payload.credential.id !== caller.credential.id
    )
      return inactive()
    if (row.state === 'ended') {
      const end = ledger.chats
        .events(row.chat_id)
        .find(
          (e): e is EventOf<'chat.ended'> =>
            e.type === 'chat.ended' && e.payload.turn_id === turn_id,
        )
      const report = end?.payload.report
      if (end === undefined || key === null || report?.key !== key) return inactive()
      return report.digest === reportDigest(body)
        ? ok({ done: receipt(end, me) })
        : refuse('submission_conflict', '这个重发号已经用过，内容不一样；换一个新的再交')
    }
    if (isTurnDue(row, at)) {
      expireTurns(ledger, at, { role: row.role })
      return inactive()
    }
    return ok({ me, row })
  }

  /** 手上还有没有空位，和领任务同一个算法。 */
  const isFull = (me: RoleCaller) => {
    const { used, max } = createDeliveryQueue({
      ledger,
      principal: (id) => (id === me.principal.id ? me.principal : null),
      ...(d.refuse === undefined ? {} : { refuse: d.refuse }),
    }).slots(me.principal.id)
    return max !== null && used >= max
  }

  /** 转给它的资料里带外部内容的几句。 */
  const outsideOf = (c: ChatFacts, row: ChatTurnRow) =>
    refsOf(c, row.msgs).filter((n) => textOf(c, n).external)

  /** 自己起任务：要求是原话，有空位当场领走（D4）。 */
  function startEvents(
    make: MakeTask,
    me: RoleCaller,
    c: ChatFacts,
    row: ChatTurnRow,
    title: string,
  ): Result<{ events: EventInput[]; done: ChatDone[] }> {
    const { id, reads_external } = me.principal
    const actor = roleActor(id)
    const outside = outsideOf(c, row)
    const from = outside.flatMap((n) => parseRoleActor(textOf(c, n).from) ?? [])
    const provenance: Provenance | undefined =
      reads_external || outside.length > 0
        ? {
            external: true,
            via: [...new Set([...(reads_external ? [id] : []), ...from])]
              .slice(0, VIA_MAX)
              .map((r) => viaOf('role', r)),
          }
        : undefined
    const full = isFull(me)
    const msgs = mergeMsgs(row.msgs)
    const made = make({
      texts: textsOf(c, msgs),
      basis: { kind: 'chat', chat_id: row.chat_id, msgs, via: 'self' },
      actor,
      assignee: me.principal,
      title,
      readonly: provenance !== undefined,
      provenance,
      taken: !full,
    })
    if (!made.ok)
      return ['readonly_task', 'external_task', 'external_reader_limit'].includes(made.error.code)
        ? refuse('readonly_task', '这几句里有外部内容，你接不了。请使用者自己派')
        : made
    const { task_id, event } = made.data
    const claimed: EventInput = {
      type: 'task.claimed',
      task_id,
      workspace: row.workspace,
      payload: {
        claim_id: generateClaimId(),
        claimant: actor,
        credential: credentialSnapshot(me),
        // 任务自己的时限从写入那一刻算。
        due_at: new Date(d.now() + me.principal.claim_minutes * 60_000).toISOString(),
      },
    }
    return ok({
      events: full ? [event] : [event, claimed],
      done: [{ op: 'start', msgs, task: task_id }],
    })
  }

  return {
    async report(caller, { turn_id, at, body }) {
      if (ledger.chats.turn(turn_id)?.role !== caller.principal.id) return gone()
      const problem = reportStatusProblem(turn_id, (body as { status?: unknown } | null)?.status)
      if (problem !== null) return bad(problem)
      const parsed = chatReportRequest.safeParse(body)
      if (!parsed.success)
        return bad([...new Set(parsed.error.issues.map((x) => x.message))].join('；'))
      const said = parsed.data
      const { idempotency_key } = said
      const key =
        idempotency_key === undefined
          ? null
          : submitKey({ idempotencyKey: idempotency_key, digest: '' })

      const early = gate(caller, turn_id, at, said, key)
      if (!early.ok) return early
      if ('done' in early.data) return early.data.done
      if (chatReportTexts(said).some((t) => hasSecret(d, t)))
        return refuse('secret_detected', '内容里有密钥，没有收')
      const { row: first, me: before } = early.data
      if (said.status === 'route' && (!first.entry || d.entry === undefined))
        return bad('route 只有这个项目的总入口能用')

      const make = said.status === 'start' ? await d.taskMaker(first.workspace) : null
      const decide =
        said.status === 'route' ? await d.entry?.route(before, first, said.actions) : null

      // 等过了：角色、凭据、这一轮、重发号都按此刻的再核一遍；从这里到写下没有等待。
      const late = gate(caller, turn_id, at, said, key)
      if (!late.ok) return late
      if ('done' in late.data) return late.data.done
      const { me, row } = late.data
      // 按总入口领走的那一次，起任务和做决定都要此刻还是总入口（D6）；回话不受影响。
      if (
        row.entry &&
        (said.status === 'start' || said.status === 'route') &&
        !isEntryNow(d, row.workspace, row.role)
      )
        return refuse('not_entry', '你现在不是这个项目的总入口了，这次只能回话')
      const c = chatFacts(ledger, row.chat_id) as ChatFacts
      const { chat_id, workspace } = c
      const external = me.principal.reads_external || outsideOf(c, row).length > 0
      let n = ledger.chats.nextNo(chat_id)
      const texts: ChatTextInput[] = []
      const speak = (text: string) => {
        texts.push({ chat_id, n, text, external })
        return n++
      }

      const when = stamps(d, at)
      const events: EventInput[] = []
      let end: Pick<EventPayload<'chat.ended'>, 'how' | 'reply' | 'done'>
      switch (said.status) {
        case 'reply':
          end = { how: 'replied', reply: speak(said.summary) }
          break
        case 'failed':
          end = { how: 'failed', reply: speak(said.reason) }
          break
        case 'start': {
          if (make?.ok !== true) return make ?? inactive()
          const started = startEvents(make.data, me, c, row, said.summary)
          if (!started.ok) return started
          events.push(...started.data.events)
          end = { how: 'started', done: started.data.done }
          break
        }
        case 'route': {
          if (decide?.ok !== true) return decide ?? inactive()
          const decided = decide.data(when.at)
          if (!decided.ok) return decided
          events.push(...decided.data.events.map((e) => arrivedWith(e, when.arrived_at)))
          end = {
            how: 'routed',
            done: decided.data.done.map(({ text, ...x }) =>
              text === undefined ? x : { ...x, reply: speak(text) },
            ),
          }
        }
      }
      const written = ledger.appendMany(
        [
          ...events,
          {
            type: 'chat.ended',
            workspace,
            payload: {
              chat_id,
              turn_id,
              claim_id: said.claim_id,
              ...end,
              arrived_at: when.arrived_at,
              ...(key === null ? {} : { report: { key, digest: reportDigest(said) } }),
            },
          },
        ],
        { actor: roleActor(me.principal.id), at: when.at, texts },
      )
      if (!written.ok) return notWritten(written)
      return receipt(written.data.at(-1) as EventOf<'chat.ended'>, me)
    },
  }
}
