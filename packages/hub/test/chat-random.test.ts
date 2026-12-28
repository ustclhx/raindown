import { afterAll, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  CHAT_CLAIM_MINUTES,
  type ChatPack,
  type ChatReportData,
  canSeeTask,
  deliverablesDir,
  type EntryPack,
  type EventOf,
  type LedgerEvent,
  loadPrincipalSync,
  NO_REGISTERED_SECRETS,
  type Principal,
  type Result,
  type TaskView,
  visibilityOfTask,
  type WakeRecentRecord,
} from '@raindown/core'
import { createChatService } from '../src/chat/service.ts'
import type { ChatService } from '../src/chat/types.ts'
import type { RoleCaller } from '../src/delivery/hooks.ts'
import type { EventInput } from '../src/index.ts'
import { CHAT_REVIEW_DELAY_MS } from '../src/wake/service.ts'
import { saveEntry } from './chat-fake.ts'
import { idsIn, leaked } from './chat-ids.ts'
import { entryStub } from './chat-real.ts'
import { must, WS } from './ledger-helpers.ts'
import { cleanRoots } from './roles-fixtures.ts'
import { type RoundRole, roundRig } from './wake-round-fixtures.ts'

/**
 * 对话后端的随机操作（add-conversation 3.8）：真实账本、真实的对话和通知服务、本机接收端，两个 bot 在两个项目里。
 * 使用者发话、改发、停、再问、转成任务、删，bot 领、接手、回、起任务、翻前文，中间随时离开项目又回来、暂停和换
 * 总入口、开关通知、密钥时有时无、接收端出错或连不上、过时间、重启，任务转给别人、转完再重发，备料时改了约定，处理一个请求花掉一段
 * 时间。每走一步核对五条：
 *
 * 1. 每句话恰好一个去向；
 * 2. 每次等待最多通知一次，没有通知计划的不通知；
 * 3. bot 收到的内容、回执（重发的也算）和错误里，没有它此刻看不到的编号和话；
 * 4. 有通知计划、此刻能通知、还在等的，最晚在等满 30 秒时通知过；没送到的在补发，也算；
 * 5. 同一次等待真的发出去不超过三次，编号都一样（重启以后重新算）。
 *
 * 判断只看账本原始事件、接收端收到的和 bot 拿到的文字，不用对话服务自己的读法。失败时按种子重放。
 */

const SEEDS = 32
const STEPS = 60
const OTHER = 'ws/demo-other'
const BOTS = ['aa', 'bb'] as const
type Bot = (typeof BOTS)[number]
const CREDS: Record<Bot, string> = { aa: 'tok_0000000000aa', bb: 'tok_0000000000bb' }
const SECOND = 1000
const MINUTE = 60 * SECOND

const roots: string[] = []
afterAll(() => cleanRoots(roots))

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

/** 故意弄坏的几处，各对着一条。 */
type Broken =
  | '改发时原来那轮没结束'
  | '重启忘了通知过谁'
  | '错误里带上手上那一轮'
  | '重发照抄第一次的回执'
  | '恢复通知以后没再看一遍'
  | '恢复通知以后忘了发过几次'

/** 第 1 条：按原始事件重放，每句话此刻在哪。返回说不通的几句。 */
function strays(events: readonly LedgerEvent[]): string[] {
  const chats = new Map<string, Map<number, Set<string>>>()
  const last = new Map<string, string>()
  const ends = new Map<string, EventOf<'chat.ended'>['payload']>()
  for (const e of events) {
    if (e.type === 'chat.deleted') chats.delete(e.payload.chat_id)
    if (e.type === 'chat.sent') {
      const { chat_id, turn_id, msgs } = e.payload
      const chat = chats.get(chat_id) ?? new Map<number, Set<string>>()
      chats.set(chat_id, chat)
      for (const n of msgs) {
        chat.set(n, (chat.get(n) ?? new Set()).add(turn_id))
        last.set(`${chat_id}:${n}`, turn_id)
      }
    }
    if (e.type === 'chat.ended') ends.set(e.payload.turn_id, e.payload)
  }
  return [...chats].flatMap(([chat_id, msgs]) =>
    [...msgs].flatMap(([n, turns]) => {
      const at = last.get(`${chat_id}:${n}`) as string
      const open = [...turns].filter((t) => !ends.has(t))
      const end = ends.get(at)
      const why =
        end === undefined
          ? open.length === 1
            ? null
            : `同时在 ${open.length} 轮里等`
          : open.length > 0
            ? '已经有了结果，还在别处等'
            : end.how === 'moved'
              ? '改发了，却没排给别人'
              : (end.how === 'tasked' || end.how === 'routed' || end.how === 'started') &&
                  !end.done?.some((d) => d.msgs.includes(n))
                ? '那一轮结束了，没说这句怎么样'
                : null
      return why === null ? [] : [`${chat_id} 第 ${n} 句${why}`]
    }),
  )
}

const covered = new Map<string, number>()
const cover = (what: string) => covered.set(what, (covered.get(what) ?? 0) + 1)

/** 跑一个种子，返回第一处不对的；都对是 null。 */
async function runSeed(seed: number, broken?: Broken): Promise<string | null> {
  const rnd = mulberry32(seed)
  const int = (n: number) => Math.floor(rnd() * n)
  const pick = <T>(xs: readonly T[]): T => xs[int(xs.length)] as T
  const chance = (p: number) => rnd() < p

  const roles: Record<Bot, RoundRole & { workspaces: string[] }> = {
    aa: { workspaces: [WS, OTHER] },
    bb: { workspaces: [WS, OTHER] },
  }
  const cleanups: (() => unknown)[] = []
  const secrets = new Map<string, string>()
  const rig = await roundRig(roots, cleanups, roles, { secrets })
  /** 地址都存在密钥库里。 */
  const urls = Object.fromEntries(
    BOTS.map((bot) => [bot, (must(loadPrincipalSync(rig.home, bot)).wake as { url: string }).url]),
  )
  const wakeOf = (bot: Bot) => ({
    url: `secret://bots/${bot}`,
    body: '{"id":"{{id}}"}',
    pickup_minutes: 15,
  })
  for (const bot of BOTS) {
    secrets.set(`bots/${bot}`, urls[bot] as string)
    roles[bot] = { ...roles[bot], wake: wakeOf(bot) }
    rig.setRole(bot, roles[bot])
  }
  let refused = false
  const { store } = rig
  const entry = entryStub()
  for (const w of [WS, OTHER])
    await saveEntry(entry, w, {
      role: pick(BOTS),
      can_send_to: null,
      deliverable: null,
      paused: false,
    })
  /** 账本自己就不收没配成对的改发，所以弄坏的是读出来的这一份：少一条结束事件。 */
  const events = () =>
    store
      .eventsAfter(0, {}, -1)
      .filter(
        (e) =>
          broken !== '改发时原来那轮没结束' || e.type !== 'chat.ended' || e.payload.how !== 'moved',
      )
  const chat: ChatService = createChatService({
    refuse: null,
    ledger: store,
    home: rig.home,
    credentials: {
      active: (id) => ({ role: { id: BOTS.find((b) => CREDS[b] === id) } }) as never,
    },
    registeredSecrets: NO_REGISTERED_SECRETS,
    now: () => rig.clock.now(),
    entry,
    wake: { notified: (role, seq) => rig.svc.notified(role, seq) },
  })

  // ---------- 第 2 条 ----------
  let boots = 0
  /**
   * 每次等待发过哪几个通知编号；`sure` 是对方可能已经收到的（确定没收到的 503 不算）；`tries` 是这次启动以来
   * 真的发了几次，连不上的也算。
   */
  const waits = new Map<
    string,
    { ids: Set<string>; sure: Set<string>; tries: Map<number, number> }
  >()
  let seen = 0
  const before: Record<Bot, string[]> = { aa: [], bb: [] }
  /** 上一步之后多出来的发送记录和接收端收到的，一一对上，记到各次等待名下。 */
  const collect = (): string | null => {
    const got = rig.received.slice(seen)
    seen = rig.received.length
    for (const bot of BOTS) {
      const records = rig.svc.sender.recent(bot)
      const now = records.map((r) => JSON.stringify(r))
      const old = before[bot]
      let drop = 0
      while (old.slice(drop).some((r, i) => r !== now[i])) drop++
      const fresh = records
        .slice(old.length - drop)
        .filter((r) => r.result !== 'skipped' && r.result !== 'secret_missing')
      before[bot] = now
      const mine = got.filter((r) => r.path === `/${bot}`)
      const reached = fresh.filter((r) => r.result !== 'unreachable')
      if (mine.length !== reached.length)
        return `${bot} 送到 ${reached.length} 次，收到 ${mine.length}`
      for (const r of fresh) {
        const body = r.result === 'unreachable' ? undefined : mine.shift()?.body
        const id = body === undefined ? null : (JSON.parse(body) as { id: string }).id
        const why = notified(r, id)
        if (why !== null) return why
      }
    }
    return null
  }
  const notified = (r: WakeRecentRecord, id: string | null): string | null => {
    for (const { event, task_id } of r.triggers) {
      if (event !== 'chat.sent' && event !== 'chat.ended') continue
      cover(event === 'chat.sent' ? '说了话就通知' : '回完等满再通知')
      const row = store.chats.turn(task_id)
      if (row === null) return `给不存在的一轮 ${task_id} 发了通知`
      const since = store.eventsAfter(row.since_seq - 1, {}, 1)[0]
      if (since?.type !== 'chat.sent' || since.payload.wake_plan === undefined)
        return `${task_id} 没有通知计划，却通知了`
      const key = `${task_id} 第 ${row.wait_seq} 号等待`
      const w = waits.get(key) ?? { ids: new Set(), sure: new Set(), tries: new Map() }
      waits.set(key, w)
      const tries = (w.tries.get(boots) ?? 0) + 1
      w.tries.set(boots, tries)
      if (tries > 3) return `${key}发了 ${tries} 次`
      if (tries > 1) cover('补发')
      if (id === null) continue
      w.ids.add(`${boots} ${id}`)
      if (r.result !== 'http_503') w.sure.add(id)
      const same = [...w.ids].filter((x) => x.startsWith(`${boots} `)).length
      if (w.sure.size > 1 || same > 1) return `${key}通知了不止一次，或换了编号`
    }
    return null
  }

  // ---------- 第 4 条 ----------
  const overdue = (): string | null => {
    for (const bot of BOTS) {
      const { data: role } = loadPrincipalSync(rig.home, bot) as { data?: Principal }
      if (role?.wake === undefined || !secrets.has(`bots/${bot}`)) continue
      if (store.chats.turns({ role: bot, state: 'claimed' }).length > 0) continue
      const end = events().findLast((e) => e.type === 'chat.ended' && e.actor === `role:${bot}`)
      for (const t of store.chats.turns({ role: bot, state: 'waiting' })) {
        const since = store.eventsAfter(t.since_seq - 1, {}, 1)[0]
        if (since?.type !== 'chat.sent' || since.payload.wake_plan === undefined) continue
        const from = Math.max(Date.parse(since.ts), Date.parse(end?.ts ?? since.ts))
        const key = `${t.turn_id} 第 ${t.wait_seq} 号等待`
        if (
          role.workspaces.includes(t.workspace) &&
          rig.clock.now() >= from + CHAT_REVIEW_DELAY_MS &&
          !waits.has(key)
        )
          return `${key}满 30 秒还没通知`
      }
    }
    return null
  }

  // ---------- 第 3 条 ----------
  /** 每句话是哪个项目里的。 */
  const where: string[] = []
  const word = (workspace: string) => `话${where.push(workspace) - 1}号`
  let leak: string | null = null
  /** bot 收到的都从这里过：`asked` 是它自己写的。 */
  const heard = <T>(bot: Bot, asked: unknown, r: Result<T>): Result<T> => {
    let text = JSON.stringify(r)
    if (broken === '错误里带上手上那一轮' && !r.ok)
      text += store.chats.turns({ role: bot, state: 'claimed' })[0]?.turn_id ?? ''
    if (!r.ok) cover(`错误 ${r.error.code}`)
    const read = loadPrincipalSync(rig.home, bot)
    const may = read.ok ? read.data.workspaces : []
    const words = [...text.matchAll(/话(\d+)号/g)].filter(
      (m) => !may.includes(where[Number(m[1])] as string),
    )
    const ids = leaked(store, rig.home, bot, text, JSON.stringify(asked))
    if (words.length > 0 || ids.length > 0)
      leak ??= `${bot} 收到了看不到的：${[...words.map((w) => w[0]), ...ids].join('、')}`
    return r
  }

  // ---------- 会做的事 ----------
  const caller = (bot: Bot): RoleCaller => ({
    kind: 'role',
    principal: must(loadPrincipalSync(rig.home, bot)),
    credential: { id: CREDS[bot], kind: 'automated', delegate: false },
  })
  const packs: Partial<Record<Bot, ChatPack | EntryPack>> = {}
  let key = 0
  const turnsNow = () => store.chats.turns({})
  const seenOf = (chat_id: string) => {
    const v = chat.view(chat_id)
    return v.ok ? v.data.seen : 0
  }
  /** 设置或密钥变了以后，中枢接着重看一遍。 */
  const look = () => {
    if (broken !== '恢复通知以后没再看一遍') rig.svc.refreshSlots()
  }
  /** 改角色文件，像中枢写完那样接着重看一遍。 */
  const setBot = (bot: Bot, role: (typeof roles)[Bot]) => {
    roles[bot] = role
    rig.setRole(bot, role)
    look()
  }
  /** 恢复通知以后，等着补发的几次都丢掉，当成没发过。 */
  const forget = async () => {
    if (broken !== '恢复通知以后忘了发过几次') return
    await rig.idle()
    const why = collect()
    if (why !== null) wrong ??= why
    await rig.stop()
    before.aa = []
    before.bb = []
    await rig.boot()
  }
  /** 请求到达的时刻；有时处理它要花一段时间，时钟先走。 */
  const arrive = async () => {
    const at = rig.clock.now()
    if (chance(0.3)) await rig.advance(pick([2, 5 * SECOND, CHAT_REVIEW_DELAY_MS + SECOND]))
    return at
  }
  /** 起过任务的几次上报和第一次的回执。 */
  const starts: {
    bot: Bot
    i: Parameters<ChatService['report']>[1]
    first: Extract<ChatReportData, { task_id: string }>
  }[] = []
  let wrong: string | null = null
  const spec = join(deliverablesDir(rig.home), 'general.yaml')
  let limit = 1000

  const acts: [weight: number, what: string, act: () => unknown][] = [
    [
      14,
      '发话',
      () => {
        const old = chance(0.5) ? turnsNow() : []
        const at = old.length > 0 ? pick(old) : null
        const workspace = at?.workspace ?? pick([WS, OTHER])
        return chat.send({
          workspace,
          to: pick(BOTS),
          text: word(workspace),
          key: `${++key}`,
          ...(at === null ? {} : { chat_id: at.chat_id }),
        })
      },
    ],
    [
      8,
      '领',
      async () => {
        const bot = pick(BOTS)
        const me = caller(bot)
        const got = chat.claimNext(me, await arrive())
        if (got === null) return
        heard(bot, null, got)
        if (!got.ok) return
        const pack = heard(bot, null, await chat.pack(me, got.data))
        if (pack.ok) packs[bot] = pack.data
      },
    ],
    [
      6,
      '带编号领',
      async () => {
        // 多半挑手上正回着、那个项目却进不去了的。
        const stuck = BOTS.filter((b) => {
          const [held] = store.chats.turns({ role: b, state: 'claimed' })
          return held !== undefined && !roles[b].workspaces.includes(held.workspace)
        })
        const bot = pick(stuck.length > 0 && chance(0.7) ? stuck : BOTS)
        const all = turnsNow()
        if (all.length === 0) return
        // 多半挑在等的：手上另有一轮时，错误里会提到它。
        const waiting = all.filter((t) => t.state === 'waiting' && t.role === bot)
        const { turn_id } = pick(waiting.length > 0 && chance(0.7) ? waiting : all)
        const i = { turn_id, at: await arrive() }
        const pack = heard(bot, i, await chat.claim(caller(bot), i))
        if (pack.ok) packs[bot] = pack.data
      },
    ],
    [
      16,
      '回',
      async () => {
        // 多半回正在回的那一轮，少半拿着早就作废的来。
        const live = BOTS.filter(
          (b) => packs[b] && store.chats.turn(packs[b].id)?.claim_id === packs[b].claim_id,
        )
        const bot = pick(live.length > 0 && chance(0.8) ? live : BOTS)
        const pack = packs[bot]
        if (pack === undefined) return
        const nos = pack.owner.map(([n]) => n)
        const said = word(pack.project)
        const body = {
          claim_id: pack.claim_id,
          idempotency_key: `${pack.claim_id}-${int(2)}`,
          ...pick([
            { status: 'reply', summary: said },
            { status: 'failed', summary: said, reason: said },
            { status: 'start', summary: said },
            {
              status: 'route',
              summary: said,
              actions: [{ op: pick(['reply', 'ask'] as const), msgs: nos, text: said }],
            },
          ]),
        }
        const me = caller(bot)
        const i = { turn_id: pack.id, at: await arrive(), body }
        const tasks = store.listTasks({ limit: -1 }).length
        const doing = chat.report(me, i)
        // 发出去、还没做完时，约定的内容改了。
        const edited = body.status === 'start' && chance(0.3)
        if (edited)
          writeFileSync(
            spec,
            readFileSync(spec, 'utf8').replace(/max_length: \d+/, `max_length: ${++limit}`),
          )
        const r = heard(bot, [i, pack], await doing)
        if (edited && store.listTasks({ limit: -1 }).length > tasks)
          wrong ??= '约定改了，还是照建了任务'
        if (edited && !r.ok && r.error.code === 'hub_busy') cover('备料时改了约定')
        if (!r.ok) return
        if ('task_id' in r.data) starts.push({ bot, i, first: r.data })
        cover(`${pack.kind} ${body.status}`)
        if (chance(0.7)) delete packs[bot]
      },
    ],
    [
      4,
      '任务转给别人',
      () => {
        const open = store.listTasks({ open_only: true, limit: -1 })
        if (open.length === 0) return
        const task = pick(open)
        const claim = store.activeClaim(task.id)
        const holder = claim?.claimant ?? `role:${task.assignee}`
        const claim_id = claim?.claim_id ?? null
        const to = BOTS.find((b) => `role:${b}` !== holder) as Bot
        must(
          store.append(
            {
              type: 'task.handed_off',
              task_id: task.id,
              workspace: task.workspace,
              payload: {
                mode: 'reassign',
                from_claim_id: claim_id,
                previous_claim_id: claim_id,
                previous_claimant: claim === null ? null : holder,
                stop_confirmed_claim_id: claim_id,
                to_claim: {
                  claim_id: `c-${(++key).toString(16).padStart(16, '0')}`,
                  claimant: `role:${to}`,
                  due_at: new Date(rig.clock.now() + 600 * MINUTE).toISOString(),
                },
              },
            } as EventInput,
            { actor: 'user' },
          ),
        )
      },
    ],
    [
      5,
      '重发',
      async () => {
        if (starts.length === 0) return
        const { bot, i, first } = pick(starts)
        const me = caller(bot)
        const before = store.seq()
        const r = await chat.report(me, i)
        if (store.seq() !== before) wrong ??= '重发又写了东西'
        const task = store.getTask(first.task_id) as TaskView
        const mine = canSeeTask(me.principal, visibilityOfTask(task))
        if (r.ok && !('task_id' in r.data && r.data.task_id === first.task_id))
          wrong ??= '重发拿到的不是原来那张'
        cover(mine ? '还归它的重发' : '转走以后重发')
        const copied = broken === '重发照抄第一次的回执'
        heard(bot, i, copied ? { ok: true, data: first } : r)
      },
    ],
    [
      2,
      '翻前文',
      () => {
        const all = turnsNow()
        if (all.length === 0) return
        const bot = pick(BOTS)
        const { turn_id } = pick(all)
        heard(bot, turn_id, chat.page(caller(bot), turn_id, 1 + int(2)))
      },
    ],
    ...(['停', '改发', '再问', '转成任务'] as const).map(
      (what): [number, string, () => unknown] => [
        what === '停' || what === '转成任务' ? 2 : 3,
        what,
        () => {
          const all = turnsNow().filter((t) =>
            what === '再问' ? t.how === 'failed' || t.how === 'expired' : t.state !== 'ended',
          )
          if (all.length === 0) return
          const { turn_id, chat_id, role, msgs } = pick(all)
          const seen = seenOf(chat_id)
          const other = BOTS.find((b) => b !== role) as Bot
          const k = { seen, key: `${++key}` }
          if (what === '停') return chat.stop(turn_id, seen)
          if (what === '改发') return chat.move({ turn_id, to: other, ...k })
          if (what === '再问') return chat.again({ turn_id, ...k })
          return chat.toTask({ chat_id, msgs: msgs.slice(0, 1 + int(2)), to: pick(BOTS), ...k })
        },
      ],
    ),
    [
      1,
      '删',
      () => {
        const all = turnsNow()
        if (all.length > 0) return chat.remove(pick(all).chat_id)
      },
    ],
    [
      7,
      '过时间',
      async () => {
        await rig.advance(
          pick([
            SECOND,
            10 * SECOND,
            CHAT_REVIEW_DELAY_MS,
            2 * MINUTE,
            CHAT_CLAIM_MINUTES * MINUTE,
          ]),
        )
        chat.list()
      },
    ],
    [
      3,
      '进出项目',
      () => {
        const bot = pick(BOTS)
        const [held] = store.chats.turns({ role: bot, state: 'claimed' })
        // 手上正回着一轮时，有时偏偏离开那个项目。
        const away = held && chance(0.6) ? [WS, OTHER].filter((w) => w !== held.workspace) : null
        const workspaces = away ?? pick([[WS], [OTHER], [WS, OTHER], [WS, OTHER]])
        setBot(bot, { ...roles[bot], workspaces })
      },
    ],
    ...(['开关通知', '密钥有无'] as const).map((what): [number, string, () => unknown] => [
      4,
      what,
      async () => {
        const bot = pick(BOTS)
        const at = `bots/${bot}`
        const isOn = () => (what === '开关通知' ? roles[bot].wake !== false : secrets.has(at))
        const turn = (on: boolean) => {
          if (what === '开关通知') return setBot(bot, { ...roles[bot], wake: on && wakeOf(bot) })
          if (on) secrets.set(at, urls[bot] as string)
          else secrets.delete(at)
          look()
        }
        // 一半的时候关一阵就恢复，另一半各走各的。
        const soon = isOn() && chance(0.5)
        if (!soon) turn(!isOn())
        else {
          turn(false)
          await rig.advance(pick([10 * SECOND, CHAT_REVIEW_DELAY_MS, 2 * MINUTE]))
          turn(true)
        }
        if (isOn()) await forget()
      },
    ]),
    [
      7,
      '总入口',
      () => {
        // 有时偏偏换掉、暂停正在回的那一位。
        const held = store.chats.turns({ state: 'claimed' }).filter((t) => t.entry)
        const at = held.length > 0 && chance(0.7) ? pick(held).workspace : pick([WS, OTHER])
        return saveEntry(entry, at, {
          role: chance(0.9) ? pick(BOTS) : null,
          can_send_to: null,
          deliverable: null,
          paused: chance(0.3),
        })
      },
    ],
    [
      2,
      '接收端',
      async () => {
        const down = chance(0.25)
        if (down && !refused) await rig.down()
        if (!down && refused) await rig.up()
        refused = down
        rig.reply(pick([200, 200, 500, 503, 503]))
      },
    ],
    [
      2,
      '重启',
      async () => {
        await rig.stop()
        if (broken === '重启忘了通知过谁') {
          const s = JSON.parse(readFileSync(rig.statePath, 'utf8'))
          writeFileSync(rig.statePath, JSON.stringify({ ...s, sent: [] }))
        }
        if (chance(0.3)) must(store.rebuild())
        boots++
        before.aa = []
        before.bb = []
        await rig.boot()
      },
    ],
  ]
  const deck = acts.flatMap((a) => Array.from({ length: a[0] }, () => a))

  try {
    for (let step = 0; step < STEPS; step++) {
      const [, what, act] = pick(deck)
      cover(what)
      await act()
      await rig.idle()
      const why = strays(events())[0] ?? collect() ?? overdue() ?? leak ?? wrong
      if (why != null) return `种子 ${seed} 第 ${step} 步「${what}」：${why}`
    }
    return null
  } finally {
    if (refused) await rig.up()
    for (const c of cleanups.reverse()) await c()
  }
}

test(`${SEEDS} 个种子各走 ${STEPS} 步，几条都成立`, async () => {
  for (let seed = 1; seed <= SEEDS; seed++) expect(await runSeed(seed)).toBeNull()
  // 该走到的都走到了。
  const missed = [
    '说了话就通知',
    '回完等满再通知',
    'chat reply',
    'chat failed',
    'chat start',
    'entry reply',
    'entry route',
    '错误 not_entry',
    '错误 invalid_arguments',
    '错误 claim_limit',
    '错误 claim_inactive',
    '错误 not_found',
    '错误 hub_busy',
    '备料时改了约定',
    '还归它的重发',
    '转走以后重发',
    '补发',
  ].filter((w) => !covered.has(w))
  expect(missed).toEqual([])
}, 60_000)

test.each([
  ['改发时原来那轮没结束', '同时在 2 轮里等'],
  ['重启忘了通知过谁', '通知了不止一次'],
  ['错误里带上手上那一轮', '收到了看不到的'],
  ['重发照抄第一次的回执', '收到了看不到的'],
  ['恢复通知以后没再看一遍', '满 30 秒还没通知'],
  ['恢复通知以后忘了发过几次', /等待发了 \d+ 次|换了编号/],
] as const)(
  '故意弄坏：%s，查得出来',
  async (broken, why) => {
    let found: string | null = null
    for (let seed = 1; seed <= SEEDS && found === null; seed++) found = await runSeed(seed, broken)
    expect(found).toMatch(why)
  },
  60_000,
)

test('认得出全部几种编号', () => {
  const all = 'h-0123456789abcdef q-0123456789abcdef c-0123456789abcdef t-20261221-000000-abcdef'
  expect(idsIn(all)).toHaveLength(4)
})
