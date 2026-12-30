import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  type FlowDecision,
  type FlowDefinition,
  isOwnerStep,
  type LedgerEvent,
  loadPrincipal,
  peopleNeeded,
  raindownPaths,
  type TaskView,
} from '@raindown/core'
import type { Status } from '@raindown/ui'
import {
  definitionOf,
  type Page,
  POOL,
  type Rng,
  rngOf,
  staffed,
} from '../../core/test/flow-random.ts'
import { goodChoices } from '../../core/test/flow-sim.ts'
import { internalHeaderOf, writeKbFile } from '../../core/test/helpers.ts'
import { isClaimDue, sweepExpiredClaims } from '../src/delivery/expiry.ts'
import type { DeliveryHooks } from '../src/delivery/hooks.ts'
import { sweepAwaitPickup, sweepPickupOverdue } from '../src/delivery/pickup-overdue.ts'
import { flowBasisOf } from '../src/flows/basis.ts'
import type { RunOffer, RunView } from '../src/flows/types.ts'
import { startOfLocalDay } from '../src/inbox/cadence.ts'
import { pageRead } from '../src/ledger/page-reads.ts'
import { unboundEvent } from '../src/ledger/unbound.ts'
import { canvasOfRun } from '../src/ui/canvas-model.ts'
import type { WakeTransport } from '../src/wake/sender.ts'
import { type FlowTurn, wakeStatePath } from '../src/wake/state.ts'
import {
  copyHome,
  type FlowHome,
  type FlowHub,
  type FlowPage,
  flowHome,
  HOUR,
  type Json,
  openFlowHub,
  type PageStep,
  type Person,
  type Reply,
  type WakeReads,
  wakeQuiet,
} from './flow-hub-fixtures.ts'
import { commitAll } from './playbook-fixtures.ts'
import { roleRecord, writeRegistry } from './roles-fixtures.ts'

/**
 * 随机的完整运行（add-flows 第 4 节验收）：真实中枢，一个种子定下定义和一串动作，每走一步都核一遍下面几条，
 * 最后人人配合走到结束。它不问算法"该怎样"，只看使用者和角色从外面看得到的，和账本里写下的。
 */

export const WALK_RULES = [
  '该走的没走',
  '停下了却没有能点的',
  '没停也没结束，又没有谁能动',
  '写着能点，点了不行',
  '写着不能点，点了却行',
  '结束了还有没做完的',
  '多出一张没人管的任务',
  '重建以后不一样',
  '图和账本对不上',
  '看到了别人的',
  '看得出别人有动静',
  '话里带出了别人',
  '给使用者的话里有编号',
  '作废的还写得进去',
  '重发又走了一次',
  '出错时写了一半',
  '收件箱和现在对不上',
  '服务出错',
  '都配合也走不完',
  '没有人领得到',
  '叫来了却领不到',
  '催早了',
  '没轮到也催',
  '到时没催',
  '读不出来当成人不在了',
  '日报带出了工作流',
  '到了时限没停',
] as const
export type WalkRule = (typeof WALK_RULES)[number]
export class WalkBroken extends Error {
  constructor(
    readonly rule: WalkRule,
    message: string,
  ) {
    super(`${rule}：${message}`)
  }
}
const bad = (rule: WalkRule, message: string): never => {
  throw new WalkBroken(rule, message)
}

const APP = 'ws/demo-app'
const OTHER = 'ws/demo-other'
const SPARES = Array.from({ length: 10 }, (_, i) => `new-${i}`)
const OUTSIDE = new Set([
  ...POOL.filter((p) => p.reads_external).map((p) => p.id),
  ...SPARES.filter((_, i) => i % 2 === 1),
])
/** 凭据按这个次序登记，角色文件用到谁写谁。 */
const EVERYONE = [...POOL.map((p) => p.id), ...SPARES]
/** 叫了多少分钟还没来，就提醒使用者。 */
const PICKUP = 60
const MINUTE = 60_000
const person = (id: string, i: number): Person => ({
  name: `示例 ${id}`,
  model: `model-${id}`,
  workspaces: [APP, OTHER, 'ws/global'],
  // 有的人一次只能做一两份。
  max_active: i % 4 === 1 ? 1 : i % 4 === 2 ? 2 : 20,
  // 有的人领了一个小时就到期；没登记通知的都是，等他也就等一个小时。
  claim_minutes: i % 3 === 0 || i % 5 === 3 ? 60 : 10_080,
  // 有的人没登记通知，自己来。
  ...(i % 5 === 3 ? {} : { wake: { url: `http://127.0.0.1:9/${id}`, pickup_minutes: PICKUP } }),
  ...(OUTSIDE.has(id) ? { reads_external: true } : {}),
})

const pick = <T>(r: Rng, list: readonly T[]): T => list[r() % list.length] as T
const dead = (t: TaskView) => ['done', 'failed', 'cancelled'].includes(t.status)
const NAMED = /\b(?:bot|out|new)-\d+/g
const MARK = /暗号\d+号/g
/** 外部内容两头的边界码每次读都换，比较时去掉。 */
const plain = (text: string) => text.replaceAll(/RD-[0-9a-f]{16}/g, 'RD')
const GONE = `s-${'f'.repeat(16)}`
const NOWHERE = 't-20261228-010000-000000'
/** 账本里的编号和错误码的样子。 */
const CODES = /\b[a-z]{1,3}[-_][0-9a-f]{8,}|\bt-\d{8}|\b[a-z]+_[a-z_]+\b/

/** 这样走会遇到的拒绝；别的都不该有。 */
const EXPECTED = new Set([
  ...['flow_full', 'flow_paused', 'flow_person_unfit', 'model_mismatch', 'pages_unreadable'],
  ...['not_found', 'claim_inactive', 'readonly_task', 'role_unavailable', 'claim_limit'],
])

/** 这张任务最后给了谁、是第几轮，只看它的事件。 */
function holderIn(events: readonly LedgerEvent[]): {
  who: string
  turn: number
  /** 换给了他，他还没来取。 */
  given: boolean
  /** 他这一轮最近一次领取，到期了也算；还没领的为 null。 */
  claim: string | null
} {
  let [who, turn, given] = ['', 1, false]
  let claim: string | null = null
  for (const e of events) {
    if (e.type === 'task.created') {
      if (e.payload.contract.kind === 'delivery') who = e.payload.contract.assignee ?? ''
      if (e.payload.basis?.kind === 'flow') turn = e.payload.basis.round
    } else if (e.type === 'task.handed_off' && e.payload.to_claim) {
      who = e.payload.to_claim.claimant.slice('role:'.length)
      given = true
      claim = null
    } else if (e.type === 'task.claimed' || e.type === 'task.reclaimed') {
      given = false
      claim = e.payload.claim_id
    } else if (e.type === 'task.requeued') {
      claim = null
      if ('assignee' in e.payload && e.payload.assignee) who = e.payload.assignee
      if ('round' in e.payload) turn = e.payload.round as number
    }
  }
  return { who, turn, given, claim }
}
/** 账本里的状态，图上可以写成哪几种。 */
const SHOWN_AS: Record<TaskView['status'], Status[]> = {
  queued: ['todo'],
  running: ['doing', 'stuck'],
  blocked: ['waiting', 'doing', 'stuck'],
  verifying: ['handed_in'],
  done: ['handed_in'],
  failed: ['failed', 'absent'],
  cancelled: ['cancelled', 'absent'],
}

type Decision = FlowDecision & { stopped_claim?: string }
interface Choice {
  d: Decision
  blocked: string | null
}

export interface WalkBase {
  at: FlowHome
}
/** 大家共用的一份数据目录，没有角色文件。 */
export async function walkBase(): Promise<WalkBase> {
  const at = await flowHome([APP, OTHER], {})
  writeKbFile(at.home, `${RULES}.md`, internalHeaderOf('note'), '先看过再写\n')
  await commitAll(at.home)
  writeRegistry(
    at.home,
    EVERYONE.map((id, i) =>
      roleRecord(i + 1, id, 'automated', OUTSIDE.has(id) ? { reads_external: true } : {}),
    ),
  )
  return { at }
}
export const dropBase = ({ at }: WalkBase) =>
  rmSync(dirname(at.home), { recursive: true, force: true })

/** 做一次完整的；查不过抛 `WalkBroken`，消息里带种子和走过的每一步。 */
export async function walk(base: WalkBase, seed: number, acts = 26): Promise<void> {
  const w = await open(base, seed)
  try {
    await w.run(acts)
  } catch (e) {
    if (!(e instanceof Error)) throw e
    const said = [
      e.message,
      `种子 ${seed}`,
      JSON.stringify(w.page),
      ...w.log.map((l) => `  ${l}`),
      e instanceof WalkBroken ? '' : (e.stack ?? ''),
    ].join('\n')
    throw e instanceof WalkBroken ? Object.assign(e, { message: said }) : new Error(said)
  } finally {
    await w.drop()
  }
}

/** 有的步骤要先读这一页，开始时人人都读得到。 */
const RULES = 'internal/rules'
/** 步骤写成别的次序，先后只看依赖；一半里，同时做的比位置少，一半里，把几个位置换成同一个人。 */
function pageOf(seed: number): FlowPage {
  const { run, posts, def, pages } = definitionOf(rngOf(seed))
  const r = rngOf(seed ^ 0x2f6e2b1)
  const { kind: _kind, steps: written, ...top } = run
  const steps = written.map((s) => (pages[s.id] === undefined ? s : { ...s, reads: [RULES] }))
  for (let i = steps.length - 1; i > 0; i--) {
    const j = r() % (i + 1)
    ;[steps[i], steps[j]] = [steps[j], steps[i]] as [(typeof steps)[0], (typeof steps)[0]]
  }
  const parallel = r() % 2 === 0 ? 1 + (r() % 2) : def.limits.parallel
  return {
    ...{ id: 'random', description: '随机的一页', steps: steps as PageStep[], top },
    ...{ posts: doubled(run, posts, rngOf(seed ^ 0x51c3a77)), limits: { hours: 24, parallel } },
  }
}

/** 核不过的不换。 */
function doubled(run: Page['run'], posts: Page['posts'], r: Rng): Page['posts'] {
  let out = posts
  if (r() % 2 === 0) return out
  const roles = EVERYONE.map((id, n) => ({
    ...{ id, can: [], reads_external: OUTSIDE.has(id) },
    ...(person(id, n) as { name: string; model: string; workspaces: string[] }),
  }))
  for (let i = 0; i < 8; i++) {
    const ids = Object.values(out).flat()
    const next = structuredClone(out)
    const who = pick(r, Object.values(next))
    who[r() % who.length] = pick(r, ids)
    if (new Set(who).size < who.length) continue
    if (staffed({ run, posts: next }, roles) !== null) out = next
  }
  return out
}

async function open(base: WalkBase, seed: number) {
  const r = rngOf(seed)
  const page = pageOf(seed)
  let def: FlowDefinition | undefined
  const at = copyHome(base.at)
  const log: string[] = []
  const warned: string[] = []
  let trip = false
  /** 推进写到最后一条时出错。 */
  const hooks = (real: DeliveryHooks): DeliveryHooks => ({
    ...real,
    async prepareSettle(...args) {
      const settle = await real.prepareSettle(...args)
      if (settle === null) return null
      return (...a) => {
        const next = settle(...a)
        if (!trip || !next.ok) return next
        return { ...next, data: [...next.data, { type: 'task.cancelled', payload: {} } as never] }
      }
    },
  })
  /** 收到过通知的。 */
  const rang = new Set<string>()
  let rings = 0
  const wake: WakeTransport = {
    async url({ url, onSent }) {
      rang.add(url.pathname.slice(1))
      rings++
      onSent?.()
      return 'ok'
    },
    command: () => bad('服务出错', '不该在本机起命令'),
  }
  const reads: WakeReads = { gate: null, now: 0 }
  const options = {
    hooks,
    inbox: true,
    wake,
    reads,
    logger: { warn: (m: string, d?: unknown) => void warned.push(`${m} ${JSON.stringify(d)}`) },
  }
  let h: FlowHub = await openFlowHub({ ...at, people: {} }, options)
  // 凭据按次序对号，所以人全在名单里；角色文件只写用得到的。
  const people: Record<string, Person> = Object.fromEntries(
    EVERYONE.map((id, i) => [id, person(id, i)]),
  )
  Object.assign(h.people, people)
  const present = new Set<string>()
  const put = (id: string, over: Partial<Person> = {}) => {
    present.add(id)
    h.edit(id, over)
  }
  const named = new Set(Object.values(page.posts).flat())
  for (const id of named) put(id)
  let run = ''

  // ---------- 看 ----------

  /** 账本此刻的序号；收件箱自己补写的先等它写完，不算在这一步头上。 */
  const seq = async () => {
    await h.reactor?.idle()
    return h.store.seq()
  }
  const view = (): RunView => h.view(run)
  const seats = (v = view()) =>
    v.rows.flat().flatMap((s) => s.seats.map((x) => ({ ...x, step: s.id })))
  const tasks = () => h.store.listTasks({ limit: -1 }).filter((t) => flowBasisOf(t) !== null)

  /** 页面上写着的每一个决定，能点的和不能点的。 */
  function choices(v = view()): Choice[] {
    const from = (o: RunOffer & { step?: string; seat?: number }): Choice[] => {
      const { step = '', seat = 1, blocked } = o
      switch (o.op) {
        case 'swap': {
          const c = o.confirm_stopped
          return (o.people ?? []).map((p) => ({
            d: {
              ...{ op: 'swap', step, seat, to: p.id },
              ...(c ? { stopped_claim: c.claim_id } : {}),
            } as Decision,
            blocked: p.blocked ?? blocked,
          }))
        }
        case 'rework':
          return [{ d: { op: 'rework', step, seat, note: '再写细一点' }, blocked }]
        case 'drop':
          return [{ d: { op: 'drop', step, seat }, blocked }]
        case 'more_time':
          return [{ d: { op: 'more_time', hours: 30 }, blocked }]
        default:
          return [{ d: { op: o.op, step } as Decision, blocked }]
      }
    }
    return [
      ...v.pauses.flatMap((p) => p.offers.flatMap(from)),
      ...v.turns.flatMap((t) =>
        t.offers.flatMap((o) =>
          from({ ...o, step: o.op === 'rework' ? t.doc.step : t.step, seat: t.doc.seat }),
        ),
      ),
      ...seats(v).flatMap((s) =>
        s.offers.flatMap((o) => from({ ...o, step: s.step, seat: s.seat })),
      ),
    ]
  }
  const pauseChoices = (v: RunView, i: number) => {
    const p = v.pauses[i] as RunView['pauses'][number]
    return choices({ ...v, pauses: [p], turns: [], rows: [] })
  }

  /** 接一个新的 bot 进来：先接读不了外部内容的，再接读得了的。 */
  const hire = (odd: number): string | null => {
    const id = SPARES.find((x, i) => i % 2 === odd && !present.has(x))
    if (id === undefined) return null
    put(id, person(id, 1))
    log.push(`接入 ${id}`)
    return id
  }
  /** 找一个此刻能点的；一个都没有就先接新的 bot 进来。 */
  function clickable(find: () => Choice[]): Choice | undefined {
    for (const odd of [null, 0, 1]) {
      if (odd !== null) hire(odd)
      const found = find().filter((c) => c.blocked === null)
      if (found.length > 0) return pick(r, found)
    }
    return undefined
  }

  // ---------- 叫谁 ----------

  /** 该发的都发完。 */
  async function quiet() {
    await h.reactor?.idle()
    await wakeQuiet(h, reads)
  }
  /** 轮到了、也真的叫过的几轮，各是什么时候第一次看到的；没登记通知的只看轮没轮到。 */
  const calledAt = new Map<number, { id: string; at: number }>()
  /** 这几轮各等了多久：前后两次看，他都还领得了的时间才算。 */
  const waitedFor = new Map<number, number>()
  let looked = 0
  let couldCome = new Set<string>()
  /** 上次核的时候，叫过、来了就领得到的几张。 */
  let ready = new Set<string>()
  const roundOf = (task: string | null) =>
    task === null ? undefined : h.store.taskRound(task)?.seq

  /** 他自己还空几个名额。 */
  const freeOf = (id: string) =>
    (h.people[id]?.max_active ?? 0) -
    seats().filter((s) => s.state === 'working' && s.who.id === id).length
  /** 等他多少分钟没来就提醒：没登记通知的照他一次领取的时长，最多一天。 */
  const pickupOf = (id: string) =>
    h.people[id]?.wake === undefined ? Math.min(h.people[id]?.claim_minutes ?? 0, 24 * 60) : PICKUP

  /** 定时清扫里和通知有关的几步，之后核：叫得到人、叫来的领得到、不催早。 */
  async function checkCalls(): Promise<void> {
    // 刚空出来的，60 秒后才重新轮。
    if (h.clock.pending > 0) await h.clock.advance(MINUTE)
    h.wake?.refreshSlots()
    await quiet()
    const { turns = {} } = JSON.parse(readFileSync(wakeStatePath(h.home), 'utf8')) as {
      turns?: Record<string, FlowTurn>
    }
    const v = view()
    const now = h.clock.now()
    /** 在等人来的几轮，各在等谁。 */
    const rounds = seats(v).flatMap((s) => {
      const seq = roundOf(s.task_id)
      return seq === undefined || !['open', 'answered'].includes(s.state)
        ? []
        : [{ seq, id: s.who.id }]
    })
    const self = (id: string) => h.people[id]?.wake === undefined
    for (const [seq, { id }] of calledAt)
      if (turns[seq]?.id !== id) {
        calledAt.delete(seq)
        waitedFor.delete(seq)
      }
    for (const { seq, id } of rounds) {
      if (calledAt.has(seq))
        waitedFor.set(seq, (waitedFor.get(seq) ?? 0) + (couldCome.has(id) ? now - looked : 0))
      else {
        const turn = turns[seq]
        if (turn && (self(id) || turn.called)) calledAt.set(seq, { id: turn.id, at: now })
      }
    }
    looked = now
    couldCome = new Set([...present].filter((id) => freeOf(id) > 0))
    for (const { seq, id } of rounds) if (!couldCome.has(id)) waitedFor.set(seq, 0)

    const before = h.store.seq()
    sweepPickupOverdue(h.store, undefined, h.wake?.waited)
    sweepAwaitPickup(h.store, undefined, h.wake?.waited)
    for (const e of h.store.eventsAfter(before, {}, 99)) {
      if (e.type !== 'task.pickup_overdue') continue
      const { role, queued_seq } = e.payload
      const at = calledAt.get(queued_seq)?.at
      if (at === undefined) return bad('没轮到也催', `${role} 还没叫过`)
      if (now - at < pickupOf(role) * MINUTE) bad('催早了', `${role} 刚叫过`)
    }
    const told = new Set(
      h.store
        .eventsAfter(0, {}, -1)
        .flatMap((e) => (e.type === 'task.pickup_overdue' ? [e.payload.queued_seq] : [])),
    )
    for (const { seq, id } of rounds)
      if ((waitedFor.get(seq) ?? 0) >= pickupOf(id) * MINUTE && !told.has(seq))
        bad('到时没催', `${id} 等了 ${(waitedFor.get(seq) ?? 0) / MINUTE} 分钟`)
    await h.reactor?.idle()

    ready = new Set()
    if (v.ended_at !== null) return
    let can = 0
    for (const s of seats(v)) {
      if (!['open', 'answered'].includes(s.state) || s.task_id === null) continue
      const role = await loadPrincipal(at.home, s.who.id)
      const task = h.store.getTask(s.task_id) as TaskView
      if (freeOf(s.who.id) <= 0) continue
      const no = role.ok ? h.runtime.hooks.refuse(task, role.data, 'claim', undefined) : role.error
      const seq = roundOf(s.task_id)
      const called =
        seq !== undefined && calledAt.has(seq) && (self(s.who.id) || rang.has(s.who.id))
      if (called && no !== null) bad('叫来了却领不到', `${s.who.id} ${s.step}.${s.seat} ${no.code}`)
      if (called && no === null) ready.add(s.task_id)
      if (no === null) can++
    }
    const busy = seats(v).some((s) => s.state === 'working')
    // 要使用者看、回答，或者到期了等他换人。
    const owner =
      v.turns.length > 0 || seats(v).some((s) => ['asking', 'expired'].includes(s.state))
    if (busy || v.pauses.length > 0 || ready.size > 0 || (can === 0 && owner)) return
    bad('没有人领得到', `${can} 份等着，一个也没有叫过`)
  }

  // ---------- 每一步之后都核 ----------

  /** 此刻经手的几张：没领的看指给谁，领过的看最近是谁领的；换掉的人不算。 */
  const own = (id: string) =>
    tasks().filter((t) =>
      t.status === 'queued' ? t.assignee === id : t.last_claimant === `role:${id}`,
    )
  /** 一个角色读得到的全部：列表、它名下每一张的说明、历史、约定。 */
  async function readsOf(id: string): Promise<Map<string, string>> {
    const paths = [
      '/v1/tasks?limit=50',
      '/v1/tasks?mine=true',
      ...own(id).flatMap((t) => [
        `/v1/tasks/${t.id}`,
        `/v1/tasks/${t.id}?section=history`,
        `/v1/tasks/${t.id}?section=contract`,
      ]),
    ]
    const out = new Map<string, string>()
    for (const p of paths) out.set(p, plain((await call(h.as(id, 'GET', p))).text))
    return out
  }
  async function call(reply: Promise<Reply>): Promise<Reply> {
    const got = await reply
    if (got.status >= 500) bad('服务出错', got.text)
    if (reads.gate === null) await quiet()
    return got
  }

  /** 每一份、每一句失败原因和提问各带一个记号，谁写的、写在哪张任务上。 */
  const marks = new Map<string, { by: string; task: string }>()
  const mark = (by: string, task: string) => {
    const m = `暗号${marks.size}号`
    marks.set(m, { by, task })
    return m
  }
  /** 这个角色此刻看得到哪几个记号：自己写的、手上这几张任务上的、给它看的那几份和缺席的原因。 */
  function allowed(id: string): Set<string> {
    const mine = own(id).map((t) => t.id)
    const facts = h.store.flowFacts(run)?.facts ?? []
    const given = new Set<string>()
    const taskAt = (step: string, seat: number) =>
      tasks().flatMap((t) => {
        const b = flowBasisOf(t)
        return b?.step === step && b.seat === seat ? [t.id] : []
      })
    for (const f of facts)
      if ((f.kind === 'created' || f.kind === 'reworked') && mine.includes(f.task_id)) {
        for (const i of f.inputs)
          for (const s of facts)
            if (s.kind === 'submitted' && s.submission_id === i.submission_id) given.add(s.task_id)
        for (const m of f.missing) for (const t of taskAt(m.step, m.seat)) given.add(t)
      }
    return new Set(
      [...marks].flatMap(([m, x]) =>
        x.by === id || mine.includes(x.task) || given.has(x.task) ? [m] : [],
      ),
    )
  }
  async function peek(id: string): Promise<void> {
    const may = allowed(id)
    for (const [path, text] of await readsOf(id)) {
      const extra = (text.match(MARK) ?? []).filter((m) => !may.has(m))
      if (extra.length > 0) bad('看到了别人的', `${id} 从 ${path} 看到 ${extra}`)
    }
    // 别人名下的任务，和不存在的说得一样。
    const mine = own(id).map((t) => t.id)
    for (const his of tasks().filter((t) => !mine.includes(t.id))) {
      const [real, none] = [
        await call(h.as(id, 'GET', `/v1/tasks/${his.id}`)),
        await call(h.as(id, 'GET', `/v1/tasks/${NOWHERE}`)),
      ]
      if (real.text.replaceAll(his.id, NOWHERE) !== none.text)
        bad('看到了别人的', `${id} 看到了别人经手的 ${his.id}`)
    }
    // 拿自己手上的领取去读不该看的一份，和编出来的编号说得一样。
    const t = own(id).find((x) => x.claim !== null)
    const other = (h.store.flowFacts(run)?.facts ?? []).findLast(
      (f) => f.kind === 'submitted' && !may.has(markOfSheet.get(f.submission_id) ?? ''),
    )
    if (t?.claim && other?.kind === 'submitted') {
      const doc = (s: string) =>
        call(h.as(id, 'GET', `/v1/tasks/${t.id}?doc=${s}&claim_id=${t.claim?.claim_id}&part=1`))
      const [real, none] = [await doc(other.submission_id), await doc(GONE)]
      if (real.text !== none.text) bad('看到了别人的', `${id} 读到了 ${other.submission_id}`)
    }
  }
  const markOfSheet = new Map<string, string>()

  function checkWords(v: RunView): void {
    const said = [
      ...v.pauses.flatMap((p) => [p.message, ...p.offers.map((o) => o.blocked)]),
      ...v.rows.flat().flatMap((s) => s.missing.map((m) => m.why)),
      ...seats(v).flatMap((s) => [s.why, s.question]),
      ...choices(v).map((c) => c.blocked),
      ...h.runtime.inbox(run).map((i) => i.body.replace(/^去处理：.*$/m, '')),
    ]
    for (const s of said) if (s && CODES.test(s.replaceAll(APP, ''))) bad('给使用者的话里有编号', s)
  }

  /** 清扫过以后：到了时限的一定记着停、有一条提醒；设置坏着时也一样，提醒里写明读不出的是哪里。 */
  function checkDeadline(where?: string): void {
    const v = view()
    if (v.ended_at !== null || h.clock.now() < Date.parse(v.deadline_at)) return
    const { pauses } = h.store.flowRun(run) as NonNullable<ReturnType<typeof h.store.flowRun>>
    const said = h.runtime.inbox(run).filter((i) => i.body.includes('已超过'))
    if (!pauses.some((p) => p.reason === 'deadline') || said.length !== 1)
      bad('到了时限没停', `记着 ${JSON.stringify(pauses)}`)
    if (where !== undefined && !said[0]?.body.includes(where))
      bad('到了时限没停', `提醒里没写去修哪里：${said[0]?.body}`)
  }

  async function check(): Promise<void> {
    if (warned.length > 0) bad('服务出错', warned.join('\n'))
    // 该走的在同一次写入里已经走完：再补一次，什么都不写。
    const before = await seq()
    await h.runtime.sweep()
    if (warned.length > 0) bad('服务出错', warned.join('\n'))
    if ((await seq()) !== before)
      bad(
        '该走的没走',
        h.store
          .eventsAfter(before, {}, 9)
          .map((e) => e.type)
          .join('、'),
      )
    checkDeadline()
    let v = view()
    const live = tasks().filter((t) => !dead(t))
    if (v.ended_at !== null) {
      if (live.length > 0) bad('结束了还有没做完的', live.map((t) => t.id).join('、'))
    } else {
      const held = new Set(seats(v).map((s) => s.task_id))
      const lost = live.filter((t) => !held.has(t.id))
      if (lost.length > 0) bad('多出一张没人管的任务', lost.map((t) => t.id).join('、'))
      if (live.length === 0 && v.pauses.length === 0 && v.turns.length === 0)
        bad('没停也没结束，又没有谁能动', v.status)
      for (const i of v.pauses.keys()) {
        if (
          clickable(() => (view().pauses.length > i ? pauseChoices(view(), i) : [])) === undefined
        )
          bad('停下了却没有能点的', JSON.stringify(v.pauses[i]))
      }
      await h.runtime.sweep()
      v = view()
    }
    checkWords(v)
    checkCanvas()
    await checkCalls()
    if (warned.length > 0) bad('服务出错', warned.join('\n'))
    const inbox = h.store
      .listInboxItems({ limit: -1 })
      .filter((i) => i.source === 'flow' && i.state === 'open')
    const want = h.runtime.inbox(run).map((i) => i.item_id)
    const have = inbox.map((i) => i.id)
    if (JSON.stringify(want.toSorted()) !== JSON.stringify(have.toSorted()))
      bad('收件箱和现在对不上', `该有 ${want}，有的是 ${have}`)
    const all = [...present]
    await peek(pick(r, all))
  }

  const canvas = () => canvasOfRun(view(), { titleOf: () => null, edits: [] })
  /**
   * 图和账本按每一格最新的那张任务两头比：账本里有的，图上要有这一格；图上写着有人在做、交了的，账本里要有这张任务。
   * 人、轮次、状态、读过没有都从账本事件另算一遍，不用页面那一份。
   */
  function checkCanvas(): void {
    const drawn = canvas().steps.flat()
    const latest = new Map<string, TaskView>()
    for (const id of h.store.flowTasks(run)) {
      const task = h.store.getTask(id) as TaskView
      const at = flowBasisOf(task) as NonNullable<ReturnType<typeof flowBasisOf>>
      latest.set(`${at.step}.${at.seat}`, task)
    }
    /** 还没轮到、重做还没轮到、不做了的：没有手上的任务。 */
    const idle: Status[] = ['not_yet', 'cancelled', 'absent']
    for (const [key, task] of latest) {
      const [id = '', n = ''] = key.split('.')
      const step = drawn.find((s) => s.id === id)
      const seat = step?.seats[Number(n) - 1]
      if (seat === undefined) bad('图和账本对不上', `${key} 有任务 ${task.id}，图上没有这一格`)
      else if (idle.includes(seat.status?.status as Status) && !dead(task))
        bad('图和账本对不上', `${key} 在做 ${task.id}，图上写没有人做`)
    }
    /** 本人点了停掉的那一刻；那以后才取消的，是停的时候还在手上的。 */
    const stopped = h.store
      .eventsByPayload('flow.decided', 'run_id', run)
      .find((e) => e.type === 'flow.decided' && e.payload.op === 'stop')
    for (const step of drawn) {
      /** 在场的每一份：谁手上的哪次领取，还没领的为 null。 */
      const claims: { task: TaskView | undefined; claim: string | null }[] = []
      for (const [i, seat] of step.seats.entries()) {
        const key = `${step.id}.${i + 1}`
        const status = seat.status?.status as Status
        const task = latest.get(key)
        if (status !== 'absent') claims.push({ task, claim: null })
        if (idle.includes(status)) {
          const events = task === undefined ? [] : h.store.taskEvents(task.id)
          const held = events.some(
            (e) => e.type === 'task.cancelled' && stopped !== undefined && e.seq > stopped.seq,
          )
          // 停掉时在手上的，读过哪几页照样写着。
          if (held) claims[claims.length - 1] = { task, claim: holderIn(events).claim }
          continue
        }
        if (task === undefined) {
          bad('图和账本对不上', `图上 ${key} 写 ${status}，账本里没有这张任务`)
          continue
        }
        const events = h.store.taskEvents(task.id)
        const { who, turn, given, claim } = holderIn(events)
        if (seat.who.split(' · ')[0] !== h.people[who]?.name)
          bad('图和账本对不上', `${key} 是 ${who}，图上写 ${seat.who}`)
        const round = step.seats.length > 1 ? seat.notes : [step.note]
        if (round.includes(`第 ${turn} 轮`) !== turn > 1)
          bad('图和账本对不上', `${key} 是第 ${turn} 轮，图上写 ${round}`)
        if (
          given && task.status === 'running'
            ? status !== 'todo' && status !== 'stuck'
            : !SHOWN_AS[task.status].includes(status)
        )
          bad('图和账本对不上', `${key} 是 ${task.status}，图上写 ${status}`)
        claims[claims.length - 1] = { task, claim }
      }
      for (const r of step.reads) {
        const read = claims.filter(
          ({ task, claim }) =>
            task && claim && pageRead(h.store.taskEvents(task.id), claim, r.page),
        ).length
        const want = claims.every((c) => c.claim === null)
          ? '还没开始'
          : read === claims.length
            ? '读过'
            : read === 0
              ? '还没读'
              : `${claims.length} 份里 ${read} 份读过`
        if (r.state !== want)
          bad('图和账本对不上', `${step.id} 读 ${r.page} 该写 ${want}，图上写 ${r.state}`)
      }
    }
  }

  function checkRebuild(): void {
    const [was, drawn] = [h.store.snapshot(), JSON.stringify(canvas())]
    const done = h.store.rebuild()
    if (!done.ok) bad('重建以后不一样', done.error.message)
    const now = h.store.snapshot()
    for (const [table, rows] of Object.entries(was))
      if (JSON.stringify(rows) !== JSON.stringify(now[table as keyof typeof now]))
        bad('重建以后不一样', table)
    if (JSON.stringify(canvas()) !== drawn) bad('重建以后不一样', '图')
  }

  // ---------- 动 ----------

  /** 角色收到的拒绝：只说它自己的。 */
  function refused(id: string, got: Reply): string {
    const { code, message } = got.body.error as { code: string; message: string }
    const others = (got.text.match(NAMED) ?? []).filter((x) => x !== id)
    if (others.length > 0 || MARK.test(message)) bad('话里带出了别人', `对 ${id} 说：${message}`)
    if (!EXPECTED.has(code)) bad('服务出错', `${id} 被拒：${got.text}`)
    log.push(`  ${id} 被拒 ${code}`)
    return code
  }
  /** 从那时起又写了什么。领取刚到期、还没轮到清扫的，来交的这一下把到期记上，不算。 */
  async function since(before: number): Promise<string> {
    await seq()
    return h.store
      .eventsAfter(before, {}, 99)
      .flatMap((e) =>
        e.type === 'task.claim_expired' || e.type.startsWith('inbox.') ? [] : [e.type],
      )
      .join('、')
  }
  const statesOf = (...states: string[]) => seats().filter((s) => states.includes(s.state))

  /** 同时独立做的另一份：这件事前后，它看到的一字不差。 */
  async function unseen(step: string, seat: number, act: () => Promise<void>): Promise<void> {
    const s = def?.steps.find((x) => x.id === step)
    const peer =
      s && !isOwnerStep(s) && s.separate
        ? seats().find((x) => x.step === step && x.seat !== seat && x.task_id !== null)
        : undefined
    const id = peer?.who.id ?? ''
    const size = () => String(own(id).map((t) => [t.id, h.store.taskEvents(t.id).length]))
    const n = size()
    const before = peer && (await readsOf(id))
    await act()
    // 它自己手上的有了新的一条，或者又派给它别的，就不再比。
    if (before === undefined || size() !== n) return
    const after = await readsOf(id)
    for (const [path, text] of before)
      if (after.get(path) !== text) bad('看得出别人有动静', `${id} 的 ${path} 变了`)
  }

  interface Sent {
    who: string
    task: string
    claim: string
    body: Json
  }
  const sent: Sent[] = []
  const claims: Omit<Sent, 'body'>[] = []
  let keys = 0

  async function claim(s: ReturnType<typeof seats>[number]): Promise<string | null> {
    const [who, task] = [s.who.id, s.task_id as string]
    log.push(`${who} 领 ${s.step}.${s.seat}`)
    const before = await seq()
    const got = await call(h.claimTask(who, task))
    if (got.status !== 200) {
      const code = refused(who, got)
      if ((await since(before)) !== '') bad('出错时写了一半', `领取被拒 ${code}，却写了东西`)
      const others = statesOf('working').length
      const full =
        (code === 'flow_full' && others >= (def?.limits.parallel ?? 0)) ||
        (code === 'claim_limit' && freeOf(who) <= 0)
      if (ready.has(task) && !full)
        bad('叫来了却领不到', `${who} ${code}，此刻在做的有 ${others} 个`)
      return code
    }
    claims.push({ who, task, claim: h.claimOf(task) })
    return null
  }

  async function report(s: ReturnType<typeof seats>[number], body: Json): Promise<string | null> {
    const [who, task] = [s.who.id, s.task_id as string]
    const send: Sent = {
      ...{ who, task, claim: h.claimOf(task) },
      body: { ...body, idempotency_key: `w-${keys++}` },
    }
    const post = () => call(h.report(who, task, send.body, send.claim))
    log.push(`${who} 报 ${s.step}.${s.seat} ${body.status}`)
    if (body.status !== 'question' && r() % 6 === 0) {
      const before = await seq()
      trip = true
      const got = await h.report(who, task, send.body, send.claim)
      trip = false
      if ((await since(before)) !== '' || got.status === 200) bad('出错时写了一半', got.text)
      log.push('  写到一半出错，重发')
    }
    let code: string | null = null
    await unseen(s.step, s.seat, async () => {
      const before = await seq()
      const got = await post()
      if (got.status === 200) return void sent.push(send)
      code = refused(who, got)
      const extra = await since(before)
      if (extra !== '') bad('出错时写了一半', `上报被拒 ${code}，却写了 ${extra}`)
    })
    // 来交时才记上到期的，这个人这时又不合适了，由下一次清扫停下请人换。
    if (code === 'claim_inactive') await h.runtime.sweep()
    return code
  }

  async function submit(s: ReturnType<typeof seats>[number], fix: boolean) {
    const [who, task] = [s.who.id, s.task_id as string]
    const step = h.stepOf(run, s.step)
    const m = mark(who, task)
    const chosen = goodChoices(step, r())
    if (fix && step.back) Object.assign(chosen, step.back.when)
    const doc = step.gives.find((g) => g.type === 'doc')?.name
    const o = { summary: `写好了 ${m}`, fields: { ...chosen } }
    if (doc) o.fields[doc] = `# ${m}\n\n${'写清楚要做什么、为什么。'.repeat(30)}`
    const code = await report(s, h.readyBody(run, s.step, who, o))
    if (code !== null) return code
    const sheet = h.store.taskSubmissions(task).at(-1)
    if (sheet) markOfSheet.set(sheet.submission_id, m)
    return null
  }
  async function answer(s: ReturnType<typeof seats>[number]) {
    const task = s.task_id as string
    const block_seq = h.store.taskEvents(task).findLast((e) => e.type === 'task.blocked')?.seq
    log.push(`回答 ${s.step}.${s.seat}`)
    await h.good(h.user('POST', `/v1/tasks/${task}/reply`, { text: '不包括', block_seq }))
    // 登记有问题的人靠提问来说；答了还没改好，由下一次清扫停下请人换。
    await h.runtime.sweep()
  }
  async function click(c: Choice): Promise<void> {
    const { step, seat = 1 } = c.d as { step?: string; seat?: number }
    log.push(`点 ${JSON.stringify(c.d)}`)
    await unseen(step ?? '', seat, async () => {
      const before = await seq()
      const got = await h.service.decide(run, c.d, view().seq)
      if (c.blocked === null) {
        if (!got.ok) bad('写着能点，点了不行', `${JSON.stringify(c.d)} ${got.error.message}`)
      } else if (got.ok || (await seq()) !== before) {
        bad('写着不能点，点了却行', `${JSON.stringify(c.d)} ${c.blocked}`)
      }
      await quiet()
    })
  }

  /** 把一样设置弄坏一会儿，返回怎么弄好。 */
  function damage(): () => void {
    const { workspaces, config } = raindownPaths(at.home)
    const roles = join(config, 'principals')
    if (r() % 3 === 0) {
      const dir = pick(r, [workspaces, roles])
      log.push(`读不出来：整个 ${dir === roles ? '角色' : '项目'}目录`)
      renameSync(dir, `${dir}.away`)
      return () => renameSync(`${dir}.away`, dir)
    }
    const id = pick(r, [...present])
    const path = r() % 2 === 0 ? join(workspaces, 'demo-app.yaml') : join(roles, `${id}.yaml`)
    log.push(`读不出来：${path.endsWith('demo-app.yaml') ? '项目' : id}`)
    const good = readFileSync(path, 'utf8')
    writeFileSync(path, pick(r, ['', 'name: [', good.slice(0, good.length / 2)]))
    return () => writeFileSync(path, good)
  }
  /** 设置文件坏了一会儿又好：和这次运行有关的，这一阵不因为人停下、不叫、不催。 */
  async function unreadable(): Promise<void> {
    await checkCalls()
    const fix = damage()
    try {
      // 只看还用得到的人；早换走的、交了的坏了，不耽误这次运行。
      const halted = async () => {
        const facts = h.store.flowFacts(run)
        const ids = facts === null ? [] : peopleNeeded(facts)
        const all = await Promise.all(ids.map((id) => loadPrincipal(at.home, id)))
        return all.some((p) => !p.ok)
      }
      if (!(await halted())) return
      const [from, rung] = [await seq(), rings]
      for (let i = 1 + (r() % 3); i > 0 && view().ended_at === null; i--) {
        const can = choices().filter((c) => c.blocked === null)
        const swap = choices().filter((c) => c.d.op === 'swap')
        if (r() % 3 === 0 && can.length > 0) await click(pick(r, can))
        else if (r() % 3 === 0 && swap.length > 0) await click(pick(r, swap))
        else h.clock.time += pick(r, [1, 7, 90, 25 * 60]) * MINUTE
        // 换了人，坏着的那位可能就用不到了，照常往下走。
        if (!(await halted())) break
        await h.runtime.sweep()
        checkDeadline('设置暂时读不出来：')
        h.wake?.refreshSlots()
        sweepPickupOverdue(h.store, undefined, h.wake?.waited)
        sweepAwaitPickup(h.store, undefined, h.wake?.waited)
        await quiet()
        const wrote = h.store
          .eventsAfter(from, {}, 99)
          .filter(
            (e) =>
              e.type === 'task.pickup_overdue' ||
              (e.type === 'flow.paused' && e.payload.reason === 'person_unfit'),
          )
        if (wrote.length > 0 || rings !== rung)
          bad('读不出来当成人不在了', `写了 ${wrote.map((e) => e.type)}，叫了 ${rings - rung} 次`)
      }
    } finally {
      fix()
      log.push('又读得出来了')
    }
    ready = new Set()
    await h.runtime.sweep()
  }

  /** 第二天早上出前一天的日报，换几个时区来看：算进了工作流的，旧工具都看不到；一个数也没有它的照常给。 */
  async function daily(): Promise<void> {
    const planned = startOfLocalDay(h.clock.time, 1) + 8.5 * HOUR
    h.clock.time = planned
    if (!(await h.reports.fire(planned))) return
    await h.reactor?.idle()
    const written = h.store.latestEvent(undefined, 'report.daily')
    if (written?.type !== 'report.daily') return bad('服务出错', '没有写日报')
    const { tasks: did, waiting, other } = written.payload
    // 这里只有工作流的活，哪个数不是零都是它的。
    const counted =
      did.created + did.done + did.failed.length > 0 ||
      [...Object.values(waiting), ...Object.values(other)].some((n) => (n ?? 0) > 0)
    const zone = process.env.TZ
    try {
      for (const tz of ['UTC', 'Asia/Taipei', 'America/Los_Angeles']) {
        process.env.TZ = tz
        const items = (await h.unbound('/v1/inbox')).body.data?.items ?? []
        const seen = items.some((i: { id: string }) => i.id === `rpt.${written.payload.date}`)
        const event = unboundEvent(h.store, written) !== null
        if (event === counted || (seen && counted))
          bad('日报带出了工作流', `${tz} ${counted ? '看到了' : '没给'}`)
      }
    } finally {
      if (zone === undefined) delete process.env.TZ
      else process.env.TZ = zone
    }
  }

  const ACTS: [weight: number, act: () => Promise<void>][] = [
    [
      26,
      async () => {
        const open = statesOf('open', 'answered', 'expired')
        if (open.length > 0) await claim(pick(r, open))
      },
    ],
    [
      8,
      async () => {
        // 收到通知的都来领，名额不够的有人领不到。
        for (const { step, seat } of statesOf('open', 'answered'))
          await claim({ ...h.seatOf(run, step, seat), step })
      },
    ],
    [
      24,
      async () => {
        const busy = statesOf('working')
        if (busy.length > 0) await submit(pick(r, busy), r() % 2 === 0)
      },
    ],
    [
      6,
      async () => {
        const busy = statesOf('working')
        if (busy.length === 0) return
        const s = pick(r, busy)
        const reason = `做不下去 ${mark(s.who.id, s.task_id as string)}`
        await report(s, { status: 'failed', summary: reason, reason })
      },
    ],
    [
      5,
      async () => {
        const busy = statesOf('working')
        if (busy.length === 0) return
        const s = pick(r, busy)
        const question = `预算算不算 ${mark(s.who.id, s.task_id as string)}`
        await report(s, { ...h.question, question })
      },
    ],
    [
      5,
      async () => {
        const asked = statesOf('asking')
        if (asked.length > 0) await answer(pick(r, asked))
      },
    ],
    [
      12,
      async () => {
        const all = choices().filter((c) => c.blocked === null)
        // 每一种决定机会一样，不因为能换的人多就老是换人。
        const ops = [...new Set(all.map((c) => c.d.op))]
        if (ops.length === 0) return
        const op = pick(r, ops)
        await click(
          pick(
            r,
            all.filter((c) => c.d.op === op),
          ),
        )
      },
    ],
    [1, () => click({ d: { op: 'stop' }, blocked: null })],
    [
      5,
      async () => {
        const no = choices().filter((c) => c.blocked !== null)
        if (no.length > 0) await click(pick(r, no))
      },
    ],
    [
      3,
      async () => {
        // 过一个多小时，领了一小时的到期。
        h.clock.time += 61 * MINUTE
        log.push(`过了一小时，到期 ${sweepExpiredClaims(h.store, h.clock.now)} 份`)
        await h.runtime.sweep()
      },
    ],
    [
      4,
      async () => {
        // 到期了，清扫还没跑到：来读、来交的都当作到期。
        h.clock.time += 61 * MINUTE
        log.push('过了一小时，还没清扫')
        for (const s of statesOf('working', 'expired')) {
          const task = s.task_id as string
          const held = h.store.activeClaim(task)
          if (held === null || !isClaimDue(held, h.clock.now())) continue
          const given = (h.store.flowFacts(run)?.facts ?? []).flatMap((f) =>
            (f.kind === 'created' || f.kind === 'reworked') && f.task_id === task
              ? f.inputs.map((i) => i.submission_id)
              : [],
          )
          for (const doc of given) {
            const path = `/v1/tasks/${task}?doc=${doc}&claim_id=${held.claim_id}&part=1`
            const got = await call(h.as(s.who.id, 'GET', path))
            if (got.status === 200) bad('作废的还写得进去', `${s.who.id} 到期了还读得到 ${doc}`)
          }
          log.push(`  ${s.who.id} 到期以后来交 ${s.step}.${s.seat}`)
          if (r() % 2 === 0 && (await submit(s, false)) === null)
            bad('作废的还写得进去', `${s.who.id} 到期了还交得上`)
        }
        sweepExpiredClaims(h.store, h.clock.now)
        await h.runtime.sweep()
      },
    ],
    [
      4,
      async () => {
        h.clock.time += 6 * MINUTE
        log.push('过了六分钟')
      },
    ],
    [
      5,
      async () => {
        // 在等他来领的时候，登记清掉了；已经清掉的改回来。
        const waiting = statesOf('open', 'expired')
        if (waiting.length === 0) return
        const { id } = pick(r, waiting).who
        const { model } = person(id, 0)
        const over = { model: h.people[id]?.model === model ? undefined : model }
        log.push(`等着 ${id} 来，登记改成 ${over.model}`)
        h.edit(id, over)
        ready = new Set()
        const s = statesOf('open', 'expired').find((x) => x.who.id === id)
        if (s && r() % 2 === 0) await claim(s)
        await h.runtime.sweep()
      },
    ],
    [5, unreadable],
    [
      1,
      async () => {
        log.push('出日报')
        await daily()
        await h.runtime.sweep()
      },
    ],
    [
      1,
      async () => {
        h.clock.time += 25 * HOUR
        log.push('过了一天')
        await h.runtime.sweep()
      },
    ],
    [
      7,
      async () => {
        const id = pick(r, [...present])
        const was = person(id, EVERYONE.indexOf(id))
        const over = pick<Partial<Person>>(r, [
          { workspaces: [OTHER, 'ws/global'] },
          // 还在项目里，做法页和要读的页读不到了。
          { workspaces: [APP] },
          { model: `model-${pick(r, [...present])}` },
          { model: undefined },
          // 能读外部内容的开不了“建任务”。
          { can: OUTSIDE.has(id) ? [] : ['task_create'] },
          { workspaces: was.workspaces ?? [], model: was.model, can: [] },
          { workspaces: was.workspaces ?? [], model: was.model, can: [] },
        ])
        log.push(`角色 ${id} 改成 ${JSON.stringify(over)}`)
        h.edit(id, over)
        await h.runtime.sweep()
      },
    ],
    [
      3,
      async () => {
        // 一半是在刚交上、通知还没发出去的时候。
        const busy = statesOf('working')
        let open = () => {}
        if (busy.length > 0 && r() % 2 === 0) {
          reads.gate = new Promise((ok) => {
            open = ok
          })
          await submit(pick(r, busy), false)
        }
        log.push('重启')
        checkRebuild()
        const closing = h.close()
        open()
        await closing
        reads.gate = null
        h = await openFlowHub({ ...at, people: h.people }, { ...options, clock: h.clock })
        await h.runtime.sweep()
        h.wake?.review()
      },
    ],
    [
      4,
      async () => {
        if (sent.length === 0) return
        const s = pick(r, sent)
        log.push(`${s.who} 重发`)
        const before = await seq()
        await call(h.report(s.who, s.task, s.body, s.claim))
        if ((await seq()) !== before) bad('重发又走了一次', `${s.who} ${s.body.status}`)
      },
    ],
    [
      4,
      async () => {
        const old = claims.filter((c) => h.claimOf(c.task) !== c.claim)
        if (old.length === 0) return
        const s = pick(r, old)
        log.push(`${s.who} 拿作废的领取交`)
        const before = await seq()
        const got = await call(
          h.report(s.who, s.task, { status: 'failed', summary: '迟了', reason: '迟了' }, s.claim),
        )
        if (got.status === 200 || (await seq()) !== before) bad('作废的还写得进去', got.text)
        refused(s.who, got)
        const page = view().seq - 1
        const late = await h.service.decide(run, { op: 'stop' }, page)
        if (late.ok || (await seq()) !== before) bad('作废的还写得进去', '旧页面上的决定')
      },
    ],
  ]
  const wheel = ACTS.flatMap(([n, act]) => Array.from({ length: n }, () => act))

  /** 从这里起人人配合，走到结束。 */
  async function finish(): Promise<void> {
    log.push('从这里起都配合')
    for (let turn = 0; ; turn++) {
      const v = view()
      if (v.ended_at !== null) return
      if (turn > 100) bad('都配合也走不完', '走了 100 步还没结束')
      const swap = async (step: string, seat: number) => {
        const c = clickable(() =>
          choices().filter((x) => x.d.op === 'swap' && x.d.step === step && x.d.seat === seat),
        )
        if (c === undefined) return bad('都配合也走不完', `${step}.${seat} 没有人能换`)
        await click(c)
      }
      if (v.pauses.length > 0) {
        const c = clickable(() => (view().pauses.length > 0 ? pauseChoices(view(), 0) : []))
        if (c === undefined) return bad('都配合也走不完', '停着，又没有能点的')
        await click(c)
      } else if (v.turns.length > 0) {
        await click({ d: { op: 'seen', step: v.turns[0]?.step as string }, blocked: null })
      } else {
        const by = (state: string) => seats(v).find((s) => s.state === state)
        const [busy, asked] = [by('working'), by('asking')]
        const next = by('answered') ?? by('open') ?? by('expired')
        if (busy) {
          if ((await submit(busy, false)) !== null) await swap(busy.step, busy.seat)
        } else if (asked) await answer(asked)
        else if (next === undefined) bad('都配合也走不完', '没有可做的')
        else {
          // 只等叫过的来领。
          const s = seats(v).find((x) => x.task_id !== null && ready.has(x.task_id)) ?? next
          if ((await claim(s)) !== null) await swap(s.step, s.seat)
        }
      }
      await check()
    }
  }

  return {
    page,
    log,
    async run(acts: number) {
      run = await h.start(APP, page)
      def = view().definition
      await check()
      for (let i = 0; i < acts && view().ended_at === null; i++) {
        await pick(r, wheel)()
        await check()
      }
      await finish()
      await check()
      for (const id of present) await peek(id)
      checkRebuild()
    },
    async drop() {
      await h.drop()
    },
  }
}
