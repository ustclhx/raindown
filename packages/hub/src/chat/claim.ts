import {
  CHAT_BEFORE_CHARS_MAX,
  CHAT_BEFORE_ITEMS_MAX,
  CHAT_BEFORE_TURNS_MAX,
  CHAT_CLAIM_MINUTES,
  CHAT_EXTERNAL_HIDDEN,
  type ChatClaimData,
  type ChatLine,
  type ChatMaterialLine,
  type ChatPack,
  chatBeforeMore,
  codePoints,
  layoutChatPack,
  layoutChatPage,
  ok,
  parseRoleActor,
  type Result,
  redactSecrets,
  roleActor,
  sanitizeExternal,
} from '@raindown/core'
import type { RoleCaller } from '../delivery/hooks.ts'
import { generateClaimId, trialPending } from '../delivery/service.ts'
import type { ChatTurnRow } from '../ledger/chat.ts'
import { credentialSnapshot, sameReadScope } from '../principals/caller.ts'
import {
  type ChatContext,
  gone,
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
  saidIn,
  type TurnFacts,
  takenMsgs,
  textOf,
} from './facts.ts'
import type { ChatService, TurnClaim } from './types.ts'

/** bot 来领一轮、接手、翻前文（add-conversation D2）。 */
export function createClaims(
  d: ChatContext,
): Pick<ChatService, 'waiting' | 'claimNext' | 'pack' | 'claim' | 'page'> {
  const { ledger } = d

  /**
   * 这份凭据此刻不带编号领得到的几轮，先来的在前。清单里说有几轮和领取给哪一轮都只问它，两边不会不一样：
   * 练习没做通的凭据一轮也没有；正在回一轮时别的要等它回完，那一轮到期了就不算在回，清扫没跑到也一样。
   */
  function takeable(me: RoleCaller, at: number): ChatTurnRow[] {
    const role = me.principal.id
    if (trialPending(ledger, d.credentials, me.credential.id)) return []
    if (ledger.chats.turns({ role, state: 'claimed' }).some((t) => !isTurnDue(t, at))) return []
    return ledger.chats
      .turns({ role, state: 'waiting' })
      .filter((t) => me.principal.workspaces.includes(t.workspace))
  }

  /** 写下这次领取。调用前已经核过：没有别的在回，这一轮没结束。 */
  function take(t: ChatTurnRow, caller: RoleCaller, at: number): Result<TurnClaim> {
    const { id } = caller.principal
    const claim_id = generateClaimId()
    const when = stamps(d, at)
    const r = ledger.append(
      {
        type: 'chat.claimed',
        workspace: t.workspace,
        payload: {
          chat_id: t.chat_id,
          turn_id: t.turn_id,
          claim_id,
          role: id,
          credential: credentialSnapshot(caller),
          due_at: new Date(at + CHAT_CLAIM_MINUTES * 60_000).toISOString(),
          // 总入口暂停、不合格时照普通的一轮给（D6）。接手正在回的普通一轮，仍按普通的给：换成总入口的那一包，
          // 新话该并进哪一轮就有两个答案。
          entry: isEntryNow(d, t.workspace, id) && (t.state === 'waiting' || t.entry),
          arrived_at: when.arrived_at,
        },
      },
      { actor: roleActor(id), at: when.at },
    )
    return r.ok ? ok({ turn_id: t.turn_id, claim_id }) : notWritten(r)
  }

  /** 还是这一次、还是这份凭据领的，它也还能进这个项目。同步，最后一次等待之后再问一遍。 */
  function held(caller: RoleCaller, i: TurnClaim): Result<{ me: RoleCaller; row: ChatTurnRow }> {
    const row = ledger.chats.turn(i.turn_id)
    if (row?.role !== caller.principal.id) return gone()
    const me = callerNow(d, caller)
    return me?.principal.workspaces.includes(row.workspace) &&
      row.state === 'claimed' &&
      row.claim_id === i.claim_id &&
      claimOf(ledger, row, i.claim_id)?.payload.credential.id === caller.credential.id
      ? ok({ me, row })
      : inactive()
  }

  // ---------- 给它看的 ----------

  /** 它在这一轮里看得到的：取走过的几句、它自己说的，和转给它的资料。从旧到新。 */
  function linesOf(c: ChatFacts, t: TurnFacts, reads: boolean) {
    const line = <W extends string>(n: number, who: W): [W, string] | [W, string, 'external'] => {
      const m = textOf(c, n)
      if (!m.external) return [who, m.text]
      return [who, reads ? m.text : CHAT_EXTERNAL_HIDDEN, 'external']
    }
    /** 别的 bot 说的：和标题一样先遮蔽，外面来的先清洗。 */
    const others = (n: number, who: `role:${string}`): ChatMaterialLine => {
      const [, text, ...rest] = line(n, who)
      const shown = rest.length > 0 ? redactSecrets(sanitizeExternal(text)) : redactSecrets(text)
      return [who, shown, ...rest] as ChatMaterialLine
    }
    const taken = takenMsgs(t)
    return {
      material: refsOf(c, taken).map((n): ChatMaterialLine => {
        const who = parseRoleActor(textOf(c, n).from)
        if (who === null) return line(n, 'owner')
        return who === t.row.role ? line(n, 'me') : others(n, `role:${who}`)
      }),
      before: [
        ...taken.map((n): [number, ChatLine] => [n, line(n, 'owner')]),
        ...saidIn(t).map((n): [number, ChatLine] => [n, line(n, 'me')]),
      ],
    }
  }
  /** 它取走过、已经结束的几轮，不含这一轮。 */
  const pastOf = (c: ChatFacts, turn_id: string, role: string) =>
    c.turns.filter(
      (t) =>
        t.row.turn_id !== turn_id &&
        t.row.role === role &&
        t.row.state === 'ended' &&
        t.claims.length > 0,
    )

  /** `seen` 是不是给这个角色、这份凭据的那张回执上的；是就给出说到第几句，不是当没带。 */
  function knownTo(c: ChatFacts, caller: RoleCaller, seen: string | undefined): number {
    if (seen === undefined) return 0
    const { id } = caller.principal
    const last = lastNos(c.events)
    const mine = c.turns.some(({ end, claims }) => {
      if (end?.actor !== roleActor(id) || `${c.chat_id}:${last.get(end.seq)}` !== seen) return false
      const claim = claims.find((x) => x.payload.claim_id === end.payload.claim_id)
      return claim?.payload.credential.id === caller.credential.id
    })
    return mine ? Number(seen.split(':')[1]) : 0
  }

  /** 没缩过的一包：条数和字数取好了，字节最后由 `layoutChatPack` 收。 */
  function packOf(
    c: ChatFacts,
    t: TurnFacts,
    me: RoleCaller,
    claim_id: string,
    seen: string | undefined,
  ): ChatPack {
    const reads = me.principal.reads_external
    const known = knownTo(c, me, seen)
    const { msgs } = t.row
    const past = pastOf(c, t.row.turn_id, t.row.role)
    const items = past
      .slice(-CHAT_BEFORE_TURNS_MAX)
      .flatMap((x) => linesOf(c, x, reads).before)
      .filter(([n]) => n > known && !msgs.includes(n))
    const kept: typeof items = []
    let chars = 0
    for (const item of items.toReversed()) {
      chars += codePoints(item[1][1])
      if (kept.length === CHAT_BEFORE_ITEMS_MAX || chars > CHAT_BEFORE_CHARS_MAX) break
      kept.unshift(item)
    }
    const more = kept.length < items.length || past.length > CHAT_BEFORE_TURNS_MAX
    const { material } = linesOf(c, t, reads)
    return {
      kind: 'chat',
      id: t.row.turn_id,
      claim_id,
      project: c.workspace,
      owner: msgs.map((n) => [n, textOf(c, n).text]),
      ...(kept.length > 0 ? { before: kept.map(([, line]) => line) } : {}),
      ...(more && known === 0 ? { more: chatBeforeMore(1) } : {}),
      ...(material.length > 0 ? { material } : {}),
    }
  }

  const pack: ChatService['pack'] = async (caller, i): Promise<Result<ChatClaimData>> => {
    const before = held(caller, i)
    if (!before.ok) return before
    const { me, row } = before.data
    const c = chatFacts(ledger, row.chat_id) as ChatFacts
    const t = c.turn.get(row.turn_id) as TurnFacts
    const base = packOf(c, t, me, i.claim_id, i.seen)
    // 名单只给此刻的总入口；领走以后暂停、换人了，照普通的一轮给，它还能回话（D6）。
    const isEntry = () => row.entry && isEntryNow(d, row.workspace, row.role)
    if (d.entry === null || !isEntry()) return ok(layoutChatPack(base))
    const made = await d.entry.pack(row, base, i.rule === true)
    // 等过了：再认一次角色、凭据、这一轮还归不归它这一次，和它还是不是总入口。
    const after = held(caller, i)
    if (!after.ok) return after
    if (!sameReadScope(after.data.me.principal, me.principal)) return inactive()
    // 名单在这里才算：等的时候收窄了派活范围、移走了人，给出去的都是新的。
    return isEntry() ? made() : ok(layoutChatPack(base))
  }

  return {
    waiting(caller, at) {
      const me = callerNow(d, caller)
      return me === null ? 0 : takeable(me, at).length
    },

    claimNext(caller, at) {
      const me = callerNow(d, caller)
      if (me === null) return null
      const role = me.principal.id
      const swept = expireTurns(ledger, at, { role })
      if (!swept.ok) return notWritten(swept)
      // 正在回的那一轮不给第二份会话（D2）。
      const [next] = takeable(me, at)
      return next === undefined ? null : take(next, me, at)
    },

    pack,

    async claim(caller, { turn_id, at, ...asked }) {
      const row = ledger.chats.turn(turn_id)
      if (row?.role !== caller.principal.id) return gone()
      const me = callerNow(d, caller)
      if (me === null) return inactive()
      if (!me.principal.workspaces.includes(row.workspace)) return gone()
      if (trialPending(ledger, d.credentials, me.credential.id))
        return refuse('not_claimable', '先把练习做通，再来领对话')
      const swept = expireTurns(ledger, at, { role: row.role })
      if (!swept.ok) return notWritten(swept)
      const fresh = ledger.chats.turn(turn_id) as ChatTurnRow
      if (fresh.state === 'ended') return inactive()
      const busy = ledger.chats.turns({ role: row.role, state: 'claimed' })[0]
      if (busy !== undefined && busy.turn_id !== turn_id)
        return refuse(
          'claim_limit',
          // 那一轮的项目它已经进不去了，就不说是哪一轮。
          me.principal.workspaces.includes(busy.workspace)
            ? `你手上还有一轮没回，先回了再领：${busy.turn_id}`
            : '你手上还有一轮没结束，暂时不能领，过一会儿再来',
        )
      const taken = take(fresh, me, at)
      return taken.ok ? pack(me, { ...taken.data, ...asked }) : taken
    },

    page(caller, turn_id, part) {
      const row = ledger.chats.turn(turn_id)
      const me = callerNow(d, caller)
      if (
        row === null ||
        me === null ||
        row.role !== me.principal.id ||
        !me.principal.workspaces.includes(row.workspace)
      )
        return gone()
      const c = chatFacts(ledger, row.chat_id) as ChatFacts
      const reads = me.principal.reads_external
      const t = c.turn.get(turn_id) as TurnFacts
      return ok(
        layoutChatPage({
          id: turn_id,
          part,
          // 还没取走过的，资料不给：`linesOf` 只算取走过的几句。
          material: linesOf(c, t, reads).material,
          past: pastOf(c, turn_id, row.role).map((x) => {
            const { material, before } = linesOf(c, x, reads)
            return { material, before: before.map(([, line]) => line) }
          }),
        }),
      )
    },
  }
}
