import { expect, test } from 'bun:test'
import { type ChatDone, type ChatEnd, mergeMsgs } from '@raindown/core'
import { type EventInput, openLedger } from '../src/index.ts'
import type { ChatTextInput } from '../src/ledger/chat.ts'
import {
  approvalAsked,
  approvalClosed,
  cancelled,
  chatTask,
  claimed,
  decided,
  deleted,
  ended,
  H,
  handedIn,
  noted,
  put,
  Q,
  sent,
  text,
} from './chat-ledger-fixtures.ts'
import { reclaimDraft } from './connect-ledger-fixtures.ts'
import { claimIdOf, must } from './ledger-helpers.ts'
import { roleClaimDraft, T0 } from './wake-ledger-fixtures.ts'

/**
 * 对话、点头和补话的随机事件序列（add-conversation 2.2）。另有一份照规划写的小模型算每一轮该是什么样，
 * 每走一步都和账本的投影比；随手夹进不该收的写入；最后重建两次，投影、正文和挂着的几句都不变。
 * 失败时按种子重放。
 */

const SEEDS = 150
const STEPS = 90
const CHATS = [1, 2, 3]
const BOTS = ['aa', 'bb', 'cc']
/** 总入口在这两个之间换来换去；换的时候可以正有一轮在回。 */
const ENTRIES = ['bb', 'cc']
const OTHER_WS = 'ws/demo-app'

function mulberry32(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

type Turn = {
  no: number
  chat: number
  role: string
  state: 'waiting' | 'claimed' | 'ended'
  msgs: number[]
  claim: number | null
  /** 领的是不是总入口的那一包。 */
  entry: boolean
  due: number | null
  how: ChatEnd | null
  wait: number
  since: number
}
type Batch = (readonly [string, EventInput])[]
const covered = new Map<string, number>()

async function runSeed(seed: number) {
  const rnd = mulberry32(seed)
  const int = (n: number) => Math.floor(rnd() * n)
  const pick = <T>(xs: readonly T[]): T => xs[int(xs.length)] as T
  const chance = (p: number) => rnd() < p
  const store = await openLedger(':memory:', { now: () => T0 })
  let m = 0
  let entry = pick(ENTRIES)
  let turns: Turn[] = []
  let count = 0
  const next = new Map<number, number>()
  /** 问回来还挂着的，按对话和问的那一位。 */
  const held = new Map<string, number[]>()
  const heldOf = (chat: number, role: string) => held.get(`${chat} ${role}`) ?? []
  const hold = (chat: number, role: string, msgs: number[]) => held.set(`${chat} ${role}`, msgs)
  /** 使用者自己说过的句子。 */
  const said = new Map<number, number[]>()
  const gone = new Set<number>()
  /** 总入口派出去的任务：谁派的、在等点头的第几件、此刻的领取。 */
  const tasks: {
    id: string
    chat: number
    by: string
    to: string
    claim: number | null
    ask: number | null
    notes: number
  }[] = []

  const write = (what: string, batch: Batch, texts: ChatTextInput[] = []) => {
    const r = put(store, m, batch, texts)
    if (!r.ok) throw new Error(`合法的「${what}」被拒：${r.error.message}`)
    covered.set(what, (covered.get(what) ?? 0) + 1)
    return r.data.map((e) => e.seq)
  }
  /** 每一条除了 `why` 说的那一处都写得对：拿掉那一项核对，它就会被收下。 */
  const reject = (what: string, why: string, batch: Batch, texts: ChatTextInput[] = []) => {
    const seq = store.seq()
    const r = put(store, m, batch, texts)
    if (r.ok) throw new Error(`不该收的「${what}」收了`)
    if (!`${r.error.code} ${r.error.message}`.includes(why))
      throw new Error(`「${what}」因为别的原因被拒：${r.error.message}`)
    expect(store.seq()).toBe(seq)
    covered.set(`拒：${what}`, (covered.get(`拒：${what}`) ?? 0) + 1)
  }
  const open = (chat: number, role: string) =>
    turns.filter((t) => t.chat === chat && t.role === role && t.state !== 'ended')
  /** 这几句给 `role` 时进哪一轮：在等的；总入口取走还没回的；都没有就新的。 */
  const into = (chat: number, role: string) =>
    open(chat, role).find((t) => t.state === 'waiting' || t.entry)
  const room = (chat: number, role: string, msgs: number[]) =>
    mergeMsgs(msgs, ...open(chat, role).map((t) => t.msgs)).length <= 20
  const enqueue = (
    t: Turn | undefined,
    chat: number,
    role: string,
    msgs: number[],
    seq: number,
  ) => {
    if (t === undefined) {
      turns.push({
        no: ++count,
        chat,
        role,
        state: 'waiting',
        msgs: mergeMsgs(msgs),
        claim: null,
        entry: false,
        due: null,
        how: null,
        wait: seq,
        since: seq,
      })
      return
    }
    t.msgs = mergeMsgs(t.msgs, msgs)
    if (t.state === 'claimed')
      Object.assign(t, {
        state: 'waiting',
        claim: null,
        entry: false,
        due: null,
        wait: seq,
        since: seq,
      })
  }
  const finish = (t: Turn, how: ChatEnd, seq: number) => {
    t.state = 'ended'
    t.how = how
    if (!['replied', 'started', 'routed', 'failed'].includes(how)) return
    const first = turns
      .filter((x) => x.role === t.role && x.state === 'waiting')
      .sort((a, b) => a.since - b.since)[0]
    if (first) first.wait = seq
  }

  const say = () => {
    const chat = chance(0.5) ? 2 : pick(CHATS)
    // 多和总入口说：它派过活以后再领到一轮，才有补和停。
    const to = chance(0.4) ? entry : pick(BOTS)
    const n = next.get(chat) ?? 1
    const more = to === entry ? heldOf(chat, to) : []
    const msgs = [...more, n]
    const t = into(chat, to)
    const batch: Batch = [['user', sent(chat, t?.no ?? count + 1, to, msgs)]]
    if (gone.has(chat)) return reject('删掉的对话里说话', 'not_found', batch, [text(chat, n)])
    if (!room(chat, to, msgs)) return reject('超过二十句', '20 句', batch, [text(chat, n)])
    const others = BOTS.filter((r) => r !== to).flatMap((r) => heldOf(chat, r))
    if (others.length > 0 && room(chat, to, [...others, n]))
      reject(
        '把别人挂着的带给它',
        '它自己问回来',
        [['user', sent(chat, t?.no ?? count + 1, to, [...others, n])]],
        [text(chat, n)],
      )
    if (t?.state === 'claimed')
      reject(
        '总入口正在回却另起一轮',
        '并进那一轮',
        [['user', sent(chat, count + 1, to, msgs)]],
        [text(chat, n)],
      )
    const [seq] = write(t?.state === 'claimed' ? '总入口那一轮补话' : '说一句', batch, [
      text(chat, n),
    ])
    enqueue(t, chat, to, msgs, seq as number)
    next.set(chat, n + 1)
    said.set(chat, [...(said.get(chat) ?? []), n])
    if (more.length > 0) hold(chat, to, [])
  }
  const claim = () => {
    const waiting = turns.filter((t) => t.state === 'waiting')
    if (waiting.length === 0) return
    const t = (chance(0.5) && waiting.find((x) => x.role === entry)) || pick(waiting)
    const n = store.seq() + 1
    const due = m + 10
    const batch: Batch = [
      [`role:${t.role}`, claimed(t.chat, t.no, n, t.role, due, t.role === entry)],
    ]
    if (turns.some((x) => x.role === t.role && x.state === 'claimed'))
      return reject('同时回第二轮', '同时只回一轮', batch)
    write('领取', batch)
    Object.assign(t, { state: 'claimed', claim: n, due, entry: t.role === entry })
  }
  /** 总入口的一次决定：每句随机一个去向。 */
  const route = (t: Turn) => {
    const reply = next.get(t.chat) as number
    const me = `role:${t.role}`
    const made: Batch = []
    const done: ChatDone[] = []
    const asked: number[] = []
    const fresh: typeof tasks = []
    for (const n of t.msgs) {
      const roll = rnd()
      const mine = tasks.filter(
        (x) => x.chat === t.chat && x.by === t.role && x.to !== '' && x.notes < 6,
      )
      if (roll < 0.4 && fresh.length < 5) {
        const to = pick(BOTS.filter((r) => r !== t.role))
        const id = `t-${seed}-${tasks.length + fresh.length}`
        made.push([me, chatTask(id, t.chat, [n], 'entry', to)])
        done.push({ op: 'dispatch', msgs: [n], task: id })
        fresh.push({ id, chat: t.chat, by: t.role, to, claim: null, ask: null, notes: 0 })
      } else if (roll < 0.6 && asked.length + heldOf(t.chat, t.role).length < 10) asked.push(n)
      else if (roll < 0.85 && mine.length > 0) {
        const x = pick(mine)
        const stop = chance(0.4)
        made.push([
          me,
          stop
            ? cancelled(x.id, [t.chat, [n]])
            : noted(x.id, store.seq() + made.length + 1, '补', [t.chat, [n]]),
        ])
        done.push({ op: stop ? 'stop' : 'attach', msgs: [n], task: x.id })
        if (stop) x.to = ''
        else x.notes += 1
      } else done.push({ op: 'ignore', msgs: [n] })
    }
    if (asked.length > 0) done.push({ op: 'ask', msgs: asked, reply })
    const words = asked.length > 0 ? [text(t.chat, reply)] : []
    const end = (list: ChatDone[]) =>
      [me, ended(t.chat, t.no, 'routed', { claim: t.claim as number, done: list })] as const
    const [n] = t.msgs as [number]
    const extra = [me, chatTask(`t-${seed}-more`, t.chat, [n], 'entry', 'aa')] as const
    reject('多派一张没报', '逐条对上', [...made, extra, end(done)], words)
    const twice = done.find((d) => d.op === 'attach' || d.op === 'stop')
    if (twice !== undefined)
      reject('做一次报两次', '逐条对上', [...made, end([...done, twice])], words)
    const acted = done.find((d) => d.op !== 'ignore')
    if (acted !== undefined)
      reject(
        '有去向的又说不用回',
        '不能既不用回又有别的去向',
        [...made, end([...done, { op: 'ignore', msgs: acted.msgs }])],
        words,
      )
    // 换领取、换轮次之前补过一次，之后又补一次，都报在后一次里。
    const x = tasks.find((k) => k.chat === t.chat && k.by === t.role && k.to !== '')
    const skipped = done.flatMap((d) => (d.op === 'ignore' ? d.msgs : []))
    const free = t.msgs.find((k) => !asked.includes(k) && !skipped.includes(k))
    if (x !== undefined && free !== undefined && done.length <= 18) {
      const add = (k: number) =>
        [me, noted(x.id, 1_000_000 + store.seq() * 2 + k, '补', [t.chat, [free]])] as const
      const one: ChatDone = { op: 'attach', msgs: [free], task: x.id }
      const again = 1_000_000 + store.seq()
      const later = (no: number): Batch => [
        [me, claimed(t.chat, no, again, t.role, m + 10, true)],
        ...made,
        add(1),
        [me, ended(t.chat, no, 'routed', { claim: again, done: [one, ...done, one] })],
      ]
      const stop: ChatDone = { op: 'stop', msgs: [free], task: x.id }
      reject(
        '先补后停报成先停后补',
        '逐条对上',
        [...made, add(0), [me, cancelled(x.id, [t.chat, [free]])], end([...done, stop, one])],
        words,
      )
      reject('换领取之前补的算到后面', '逐条对上', [add(0), ...later(t.no)], words)
      const via = BOTS.find((r) => r !== t.role && open(t.chat, r).length === 0)
      if (via !== undefined && open(t.chat, t.role).length === 1) {
        const move = (from: number, to: string): Batch => [
          ['user', ended(t.chat, from, 'moved')],
          [
            'user',
            sent(t.chat, from === t.no ? count + 1 : count + 2, to, t.msgs, {
              from: { turn_id: Q(from), why: 'moved' },
            }),
          ],
        ]
        reject(
          '换轮次之前补的算到后面',
          '逐条对上',
          [add(0), ...move(t.no, via), ...move(count + 1, t.role), ...later(count + 2)],
          words,
        )
      }
    }
    const foreign = `t-${seed}-${t.chat}-${t.role}`
    reject(
      '停掉另一个项目的',
      '只能动自己在这个对话里派出去的',
      [
        ...made,
        [me, cancelled(foreign, [t.chat, [n]], OTHER_WS)],
        end([...done.filter((d) => d.op !== 'ask'), { op: 'stop', msgs: [n], task: foreign }]),
      ],
      [],
    )
    const seqs = write('总入口的决定', [...made, end(done)], words)
    tasks.push(...fresh)
    if (asked.length > 0) {
      next.set(t.chat, reply + 1)
      hold(t.chat, t.role, mergeMsgs(heldOf(t.chat, t.role), asked))
    }
    finish(t, 'routed', seqs.at(-1) as number)
  }
  const answer = () => {
    const live = turns.filter((t) => t.state === 'claimed')
    if (live.length === 0) return
    const t = (chance(0.5) && live.find((x) => x.entry)) || pick(live)
    const reply = next.get(t.chat) as number
    const how = chance(0.7) ? 'replied' : 'failed'
    const end = (n: number): Batch => [
      [`role:${t.role}`, ended(t.chat, t.no, how, { claim: n, reply })],
    ]
    if (m >= (t.due as number)) {
      reject('到期以后才回', 'claim_inactive', end(t.claim as number), [text(t.chat, reply)])
      const [seq] = write('到期', [['hub', ended(t.chat, t.no, 'expired')]])
      return finish(t, 'expired', seq as number)
    }
    if (chance(0.2))
      return reject('拿别的领取编号来回', 'claim_inactive', end(9999), [text(t.chat, reply)])
    if (t.entry && chance(0.8)) return route(t)
    const [seq] = write('回完', end(t.claim as number), [text(t.chat, reply)])
    next.set(t.chat, reply + 1)
    finish(t, how, seq as number)
  }
  /** 停止、改发、转成任务（剩下的重新排）、再问一次。 */
  const owner = () => {
    const live = turns.filter((t) => t.state !== 'ended')
    const over = turns.filter((t) => t.how === 'failed' || t.how === 'expired')
    const requeue = (src: Turn, to: string, msgs: number[], why: 'moved' | 'rest' | 'again') => {
      // 来源那一轮马上要结束，不能并回它自己。
      const t = open(src.chat, to).find((x) => x !== src && (x.state === 'waiting' || x.entry))
      const others = open(src.chat, to).filter((x) => x !== src)
      return {
        fits: mergeMsgs(msgs, ...others.map((x) => x.msgs)).length <= 20,
        t,
        draft: [
          'user',
          sent(src.chat, t?.no ?? count + 1, to, msgs, { from: { turn_id: Q(src.no), why } }),
        ] as const,
      }
    }
    if (over.length > 0 && chance(0.5)) {
      const src = pick(over)
      const q = requeue(src, src.role, src.msgs, 'again')
      if (!q.fits) return
      const [seq] = write('再问一次', [q.draft])
      enqueue(q.t, src.chat, src.role, src.msgs, seq as number)
      // 只能再问一次。
      src.how = 'stopped'
      again.add(src.no)
      return
    }
    if (live.length === 0) return
    const t = pick(live)
    const roll = rnd()
    if (roll < 0.3) {
      const [seq] = write('停止等待', [['user', ended(t.chat, t.no, 'stopped')]])
      return finish(t, 'stopped', seq as number)
    }
    if (roll < 0.65) {
      const to = pick(BOTS.filter((r) => r !== t.role))
      const q = requeue(t, to, t.msgs, 'moved')
      const end = ['user', ended(t.chat, t.no, 'moved')] as const
      reject('改发却没重新排', '重新排队', [end])
      if (!q.fits) return reject('改发过去放不下', '20 句', [end, q.draft])
      const seqs = write('改发', [end, q.draft])
      finish(t, 'moved', seqs[0] as number)
      return enqueue(q.t, t.chat, to, t.msgs, seqs[1] as number)
    }
  }
  /** 转成任务：随便选几句自己说过的，落在哪几轮就一起结束，剩下的各排各的。 */
  const convert = () => {
    const chat = pick(CHATS)
    const own = said.get(chat) ?? []
    if (own.length === 0 || gone.has(chat)) return
    const recent = own.slice(-6)
    const picked = recent.filter(() => chance(0.4))
    if (picked.length === 0) picked.push(pick(recent))
    const id = `t-${seed}-o${store.seq()}`
    const hit = turns
      .filter(
        (t) => t.chat === chat && t.state !== 'ended' && t.msgs.some((n) => picked.includes(n)),
      )
      .map((t) => t.no)
    /** 只结束 `nos` 这几轮的一批；模型先在副本上走一遍，`keep` 才留下。 */
    const plan = (nos: number[], make: EventInput, keep: boolean) => {
      const before = { turns, count }
      if (!keep) turns = structuredClone(turns)
      const batch: Batch = [['user', make]]
      const seq = () => store.seq() + batch.length
      const mine = turns.filter((t) => nos.includes(t.no))
      const ends = mine.map((t): Batch[number] => {
        const msgs = t.msgs.filter((n) => picked.includes(n))
        return ['user', ended(chat, t.no, 'tasked', { done: [{ op: 'task', msgs, task: id }] })]
      })
      for (const [i, end] of ends.entries()) {
        batch.push(end)
        finish(mine[i] as Turn, 'tasked', seq())
      }
      for (const src of mine) {
        const rest = src.msgs.filter((n) => !picked.includes(n))
        if (rest.length === 0) continue
        const to = into(chat, src.role)
        const from = { turn_id: Q(src.no), why: 'rest' as const }
        batch.push(['user', sent(chat, to?.no ?? count + 1, src.role, rest, { from })])
        enqueue(to, chat, src.role, rest, seq())
      }
      if (!keep) ({ turns, count } = before)
      return batch
    }
    const task = (msgs: number[], ws?: string) => chatTask(id, chat, msgs, 'owner', pick(BOTS), ws)
    reject('另一个项目里起任务', '另一个项目', [['user', task(picked, OTHER_WS)]])
    const last = next.get(chat) as number
    const theirs = Array.from({ length: last - 1 }, (_, i) => i + 1).find((n) => !own.includes(n))
    if (theirs !== undefined)
      reject('拿 bot 说的话转任务', '使用者自己说过的', [
        ...plan(hit, task([...picked, theirs]), false),
      ])
    if (hit.length > 0)
      reject('转成任务漏了一轮', '都要一起结束', plan(hit.slice(1), task(picked), false))
    write(hit.length > 1 ? '一次从几轮里转' : '转成任务', plan(hit, task(picked), true))
    for (const r of BOTS)
      hold(
        chat,
        r,
        heldOf(chat, r).filter((n) => !picked.includes(n)),
      )
  }
  const again = new Set<number>()
  /** 派出去的任务往前走：领、问点头、换会话、答、断开、交。 */
  const work = () => {
    const live = tasks.filter((t) => t.to !== '')
    if (live.length === 0) return
    const t = pick(live)
    const me = `role:${t.to}`
    const n = store.seq() + 1
    const roll = rnd()
    const again = (to: number) =>
      [me, reclaimDraft(t.id, t.claim as number, to, m + 600, {}, t.to)] as const
    if (t.claim === null) {
      write('领任务', [[me, roleClaimDraft(t.id, t.to, n, T0 + (m + 600) * 60_000)]])
      t.claim = n
    } else if (t.ask === null && roll < 0.7) {
      // 没用完的满五件就不收；收下几件都一样往下走。
      if (put(store, m, [[me, approvalAsked(t.id, n, 100_000 + n)]]).ok) t.ask = n
      covered.set('问点头', 1)
    } else if (t.ask === null) {
      reject('没看补话就交', '', [
        ['user', noted(t.id, n)],
        [me, handedIn(t.id, t.claim, n, {}, t.to)],
      ])
    } else if (roll < 0.3) {
      write('等点头时换会话', [again(n)])
      t.claim = n
    } else if (roll < 0.5) {
      write('断开', [['hub', approvalClosed(t.id, t.ask)]])
      reject('断开以后再点', '', [['user', decided(t.id, t.ask, 'agreed', {}, t.to)]])
      write('停掉', [['user', cancelled(t.id)]])
      t.to = ''
    } else {
      write('点头', [['user', decided(t.id, t.ask, chance(0.6) ? 'agreed' : 'declined', {}, t.to)]])
      reject('没重新领就再问', '', [[me, approvalAsked(t.id, n + 1, 100_001 + n)]])
      write('答完重新领', [again(n)])
      Object.assign(t, { claim: n, ask: null })
    }
  }
  const remove = () => {
    // 第 2 个一直留着，好让总入口在里面多回几轮。
    const chat = pick([1, 3])
    if (!next.has(chat) || gone.has(chat)) return
    write('删对话', [['user', deleted(chat)]])
    gone.add(chat)
    turns = turns.filter((t) => t.chat !== chat)
    for (const r of BOTS) held.delete(`${chat} ${r}`)
    for (const t of tasks) if (t.chat === chat) t.chat = 0
  }

  try {
    // 对话还没有的时候，编号对不上谁的项目；之后这个对话开在另一个项目里，这几张就谁也动不了。
    for (const c of CHATS)
      for (const r of ENTRIES)
        must(
          put(store, 0, [
            [`role:${r}`, chatTask(`t-${seed}-${c}-${r}`, c, [1], 'entry', 'aa', OTHER_WS)],
          ]),
        )
    for (let step = 0; step < STEPS; step++) {
      if (chance(0.03)) {
        entry = pick(ENTRIES)
        covered.set('换总入口', 1)
      }
      m += chance(0.1) ? 11 : 0
      const roll = rnd()
      if (roll < 0.3) say()
      else if (roll < 0.5) claim()
      else if (roll < 0.7) answer()
      else if (roll < 0.78) owner()
      else if (roll < 0.82) convert()
      else if (roll < 0.985) work()
      else remove()
      const shape = (t: Turn) => ({
        turn_id: Q(t.no),
        chat_id: H(t.chat),
        workspace: 'ws/demo',
        role: t.role,
        state: t.state,
        msgs: t.msgs,
        how: again.has(t.no) ? expect.any(String) : t.how,
        wait_seq: t.wait,
        since_seq: t.since,
        ...(t.state === 'claimed' ? { claim_id: claimIdOf(t.claim as number) } : {}),
      })
      expect(store.chats.turns({})).toMatchObject(
        [...turns].sort((a, b) => a.since - b.since).map(shape),
      )
      for (const chat of CHATS)
        for (const r of BOTS) expect(store.chats.held(H(chat), r)).toEqual(heldOf(chat, r))
    }
    const all = () => [
      store.snapshot(),
      CHATS.map((c) => [
        store.chats.texts(H(c)),
        store.chats.nextNo(H(c)),
        BOTS.map((r) => store.chats.held(H(c), r)),
      ]),
    ]
    const before = all()
    for (let i = 0; i < 2; i++) must(store.rebuild())
    expect(all()).toEqual(before)
    // 每一句恰有一份正文；删掉的对话一句都不剩。
    for (const c of CHATS)
      expect(store.chats.texts(H(c)).map((t) => t.n)).toEqual(
        gone.has(c) ? [] : Array.from({ length: (next.get(c) ?? 1) - 1 }, (_, i) => i + 1),
      )
  } finally {
    store.close()
  }
}

test(`${SEEDS} 组随机序列：每一步都和模型一样，重建后不变`, async () => {
  for (let seed = 1; seed <= SEEDS; seed++)
    await runSeed(seed).catch((err: Error) => {
      throw new Error(`seed ${seed}：${err.message}`, { cause: err })
    })
  const want = [
    '说一句',
    '总入口那一轮补话',
    '领取',
    '回完',
    '到期',
    '总入口的决定',
    '停止等待',
    '改发',
    '转成任务',
    '再问一次',
    '删对话',
    '换总入口',
    '一次从几轮里转',
    '领任务',
    '问点头',
    '点头',
    '等点头时换会话',
    '断开',
    '拒：同时回第二轮',
    '拒：删掉的对话里说话',
    '拒：拿别的领取编号来回',
    '拒：到期以后才回',
    '拒：改发却没重新排',
    '拒：没看补话就交',
    '拒：没重新领就再问',
    '拒：断开以后再点',
    '拒：把别人挂着的带给它',
    '拒：总入口正在回却另起一轮',
    '拒：多派一张没报',
    '拒：做一次报两次',
    '拒：停掉另一个项目的',
    '拒：先补后停报成先停后补',
    '拒：换领取之前补的算到后面',
    '拒：换轮次之前补的算到后面',
    '拒：另一个项目里起任务',
    '拒：拿 bot 说的话转任务',
    '拒：转成任务漏了一轮',
  ]
  expect(want.filter((k) => !covered.has(k))).toEqual([])
}, 60_000)
