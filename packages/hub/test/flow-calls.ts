import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  type FlowDefinition,
  type KnowledgeSnapshots,
  type Principal,
  raindownPaths,
  readPrincipalSync,
  workspaceRefsSync,
} from '@raindown/core'
import { type Rng, rngOf } from '../../core/test/flow-random.ts'
import { sweepAwaitPickup, sweepPickupOverdue } from '../src/delivery/pickup-overdue.ts'
import { createDeliveryQueue } from '../src/delivery/queue.ts'
import { flowBasisOf } from '../src/flows/basis.ts'
import type { RunStepView } from '../src/flows/types.ts'
import type { WakeTransport } from '../src/wake/sender.ts'
import { type FlowTurn, wakeStatePath } from '../src/wake/state.ts'
import {
  copyHome,
  type FlowHome,
  type FlowHub,
  flowHome,
  type Json,
  onceKnowledge,
  openFlowHub,
  type Person,
  threeDrafts,
  type WakeReads,
  wakeQuiet,
} from './flow-hub-fixtures.ts'

/**
 * 随机的叫人（add-flows D3）：真实中枢，几个人同时在好几次运行里，手上还有普通任务；对方时通时不通，通知设置撤下又登记，
 * 角色文件坏一会儿，名额变多变少，重启；有的人领下一件，有的人按编号领。只看从外面看得到的：谁在什么时候收到了
 * 哪个编号，来了领到什么，账本和状态文件里写下了什么。最后都放开，只有被叫到的人才来，也要走得完。
 */

export const CALL_RULES = [
  '轮到的不是领下一件会拿到的',
  '轮到了却没叫',
  '一次叫多了',
  '重新轮到编号没换',
  '催过还叫',
  '不该叫也叫了',
  '普通任务没人叫',
  '收回的编号又算数',
  '停在没人被叫',
  '服务出错',
] as const
export type CallRule = (typeof CALL_RULES)[number]
export class CallBroken extends Error {
  constructor(
    readonly rule: CallRule,
    message: string,
  ) {
    super(`${rule}：${message}`)
  }
}
const bad = (rule: CallRule, message: string): never => {
  throw new CallBroken(rule, message)
}

const APP = 'ws/demo-app'
const SECOND = 1000
const MINUTE = 60 * SECOND
/** 没送到的，首发 2 分钟后补完；再等一次清扫。 */
const SETTLED = 121 * SECOND
/** 有的运行时限短，几个小时就停下等使用者延长。 */
const SHORT = 2
const IDS = ['aa', 'bb', 'cc', 'dd', 'demo-bot']

export interface CallBase {
  at: FlowHome
  knowledge: KnowledgeSnapshots
}
export async function callBase(): Promise<CallBase> {
  const people = Object.fromEntries(
    IDS.map((id): [string, Person] => [id, { name: `示例 ${id}`, model: `model-${id}` }]),
  )
  const at = await flowHome([APP], people)
  return { at, knowledge: onceKnowledge(at) }
}
export const dropCalls = ({ at }: CallBase) =>
  rmSync(dirname(at.home), { recursive: true, force: true })

const pick = <T>(r: Rng, list: readonly T[]): T => list[r() % list.length] as T

/** 几步同时开始，都交了再合；同一个人可以占好几步。 */
function definition(r: Rng, n: number): FlowDefinition {
  const id = `demo-${n}`
  const first = Array.from({ length: 2 + (r() % 3) }, (_, i) => `s${i + 1}`)
  const def = threeDrafts({
    id,
    name: id,
    limits: { hours: pick(r, [SHORT, 168, 168]), parallel: 1 + (r() % 3) },
  })
  const [draft, merge] = def.steps
  const steps = [
    ...first.map((s) => ({ ...draft, id: s, by: s, separate: undefined })),
    { ...merge, by: 'lead', after: first, at_least: undefined },
  ]
  const places = [...first, 'lead'].map((p) => [p, { who: [pick(r, IDS)] }])
  return { ...def, places: Object.fromEntries(places), steps: JSON.parse(JSON.stringify(steps)) }
}

/** 做一次完整的；查不过抛 `CallBroken`，消息里带种子和走过的每一步。 */
export async function calls(base: CallBase, seed: number, acts = 40): Promise<void> {
  const w = await open(base, seed)
  try {
    await w.run(acts)
  } catch (e) {
    if (!(e instanceof Error)) throw e
    const said = [
      e.message,
      `种子 ${seed}`,
      ...w.log.map((l) => `  ${l}`),
      e instanceof CallBroken ? '' : (e.stack ?? ''),
    ].join('\n')
    throw e instanceof CallBroken ? Object.assign(e, { message: said }) : new Error(said)
  } finally {
    await w.drop()
  }
}

type Seat = RunStepView['seats'][number] & { step: string; run: string }
interface Ring {
  role: string
  id: string
  at: number
  ok: boolean
}

async function open(base: CallBase, seed: number) {
  const r = rngOf(seed)
  const at = copyHome(base.at)
  const log: string[] = []
  const rings: Ring[] = []
  const down = new Set<string>()
  /** 各从什么时候起一直是通的、登记着通知的。 */
  const upSince = new Map<string, number>()
  /** 收到了通知、还没来的。 */
  const mail = new Set<string>()
  const spoiled = new Map<string, () => void>()
  let broken: CallRule | null = null
  let why = ''
  const blame = (rule: CallRule, message: string) => {
    if (broken === null) [broken, why] = [rule, message]
  }

  let h: FlowHub
  const wakeFile = () => JSON.parse(readFileSync(wakeStatePath(at.home), 'utf8'))
  const turnsNow = (): [number, FlowTurn][] => {
    const file = wakeFile()
    return Object.entries((file.turns ?? {}) as Record<string, FlowTurn>).map(([seq, t]) => [
      Number(seq),
      t,
    ])
  }
  const runs = () => h.runtime.service.runs(APP, 20)
  const live = () => runs().flatMap((x) => (x.ended_at === null ? [x.run_id] : []))
  const seatsOf = (run: string): Seat[] =>
    still?.filter((s) => s.run === run) ??
    h
      .view(run)
      .rows.flat()
      .flatMap((s) => s.seats.map((x) => ({ ...x, step: s.id, run })))
  /** 核的时候什么都不动，各处问的是同一份，只算一次。 */
  let still: Seat[] | null = null
  const seats = () => still ?? live().flatMap(seatsOf)
  const holdStill = <T>(look: () => T): T => {
    still = seats()
    try {
      return look()
    } finally {
      still = null
    }
  }
  /** 有还没做完的位置在等的人里，有人的角色文件坏着。 */
  const stuck = (run: string) =>
    run !== '' && seatsOf(run).some((s) => s.state !== 'submitted' && spoiled.has(s.who.id))
  const seatAt = (seq: number) =>
    seats().find((s) => s.task_id !== null && h.store.taskRound(s.task_id)?.seq === seq)
  const toldSince = (seq: number, from: number) =>
    h.store
      .eventsAfter(from, {}, -1)
      .some((e) => e.type === 'task.pickup_overdue' && e.payload.queued_seq === seq)
  const ordinary = (role: string) =>
    (['queued', 'running'] as const)
      .flatMap((status) => h.store.listTasks({ status, mine: role, limit: -1 }))
      .filter((t) => flowBasisOf(t) === null && h.store.taskRound(t.id) !== null)

  /** 每个编号是哪一份、哪一刻轮到的。 */
  const known = new Map<string, string>()
  /** 轮到过的编号各是谁的哪一份；他占满过、那次运行停下过以后，就再也不算数。 */
  const issued = new Map<string, { role: string; seq: number }>()
  const dead = new Set<string>()
  /** 各上一次看到占满是什么时候。 */
  const fullAt = new Map<string, number>()
  const isFull = (role: string, queue = queueNow()) => {
    const { used, max } = queue.slots(role)
    return max !== null && used >= max
  }
  /** 和服务用同一份排队的次序，自己另算一遍谁排在能领的份数以内。 */
  const queueNow = () => {
    const refs = workspaceRefsSync(at.home)
    const read = new Map<string, Principal | null>()
    return createDeliveryQueue({
      ledger: h.store,
      principal: (id) => {
        if (!read.has(id)) {
          const found = readPrincipalSync(at.home, id, refs)
          read.set(id, found.state === 'ok' ? found.principal : null)
        }
        return read.get(id) ?? null
      },
      refuse: h.runtime.hooks.refuse,
    })
  }
  /** 占满了的、停下了的，手上的编号从此作废；作废的还留着就是没收回。 */
  function retire() {
    const queue = queueNow()
    const full = new Set(IDS.filter((id) => isFull(id, queue)))
    for (const role of full) fullAt.set(role, h.clock.now())
    const turns = turnsNow()
    const here = new Map(
      seats().map((s) => [s.task_id && h.store.taskRound(s.task_id)?.seq, s] as const),
    )
    const open = new Set(seats().map((s) => s.run))
    const paused = new Set([...open].filter((run) => h.view(run).pauses.length > 0))
    for (const [seq, t] of turns) {
      const s = here.get(seq)
      if (s !== undefined) issued.set(t.id, { role: s.who.id, seq })
    }
    for (const [id, { role, seq }] of issued) {
      const s = here.get(seq)
      if (full.has(role) || (s !== undefined && s.state !== 'answered' && paused.has(s.run)))
        dead.add(id)
    }
    for (const [seq, t] of turns) if (dead.has(t.id)) blame('收回的编号又算数', `${seq} 没收回`)
  }
  /** 有工作流在跑时等着叫的普通任务，各连着几次清扫都该叫。 */
  const owed = new Map<number, number>()
  function plainCalled() {
    const now = h.clock.now()
    const called = new Set<number>(wakeFile().sent)
    const running = seats().length > 0
    const due = new Set<number>()
    const queue = queueNow()
    for (const role of IDS) {
      if (spoiled.has(role)) continue
      const { used, max } = queue.slots(role)
      const list = queue.waiting(role)
      const since = Math.max(upSince.get(role) ?? now, fullAt.get(role) ?? 0, freshAt)
      for (const [i, x] of list.entries()) {
        const seq = x.round_seq
        if (
          flowBasisOf(h.store.getTask(x.task_id)) !== null ||
          !x.planned ||
          called.has(seq) ||
          h.wake?.sender.resultOf(role, seq) != null
        )
          continue
        if (h.store.pickupOverdueRounds(x.task_id).length > 0) continue
        if (running && !owed.has(seq)) owed.set(seq, 0)
        if (!owed.has(seq) || max === null || i >= max - used) continue
        // 他一直收得到，名额也早就空着。
        if (!listening(role) || down.has(role) || now - since <= MINUTE) continue
        due.add(seq)
        const times = (owed.get(seq) ?? 0) + 1
        owed.set(seq, times)
        if (times >= 2) blame('普通任务没人叫', `${role} ${x.task_id}，连着 ${times} 次清扫`)
      }
    }
    for (const seq of owed.keys()) if (!due.has(seq)) owed.set(seq, 0)
  }
  const wake: WakeTransport = {
    async url({ body, onSent }) {
      const { role, id } = JSON.parse(body) as { role: string; id: string }
      const now = h.clock.now()
      const ok = !down.has(role)
      rings.push({ role, id, at: now, ok })
      const turn = turnsNow().find(([, t]) => t.id === id)
      const nth = rings.filter((x) => x.id === id).length
      log.push(`    叫 ${role} ${id.slice(0, 4)} 第 ${nth} 次${ok ? '' : '，没送到'}`)
      if (dead.has(id)) blame('收回的编号又算数', `${role} ${id} 又发了`)
      if (nth > 3) blame('一次叫多了', `${role} ${id} 第 ${nth} 次`)
      if (turn === undefined) {
        if (ordinary(role).length === 0) blame('不该叫也叫了', `${role} 没有轮到什么`)
      } else {
        const [seq, { from }] = turn
        issued.set(id, { role, seq })
        const s = seatAt(seq)
        if (s === undefined || s.who.id !== role) blame('不该叫也叫了', `${role} 没轮到 ${seq}`)
        else if (s.state !== 'answered' && h.view(s.run).pauses.length > 0)
          blame('不该叫也叫了', `${s.run} 停着`)
        else if (stuck(s.run)) blame('不该叫也叫了', `${s.run} 有人的设置读不出来`)
        if (toldSince(seq, from)) blame('催过还叫', `${role} ${seq}`)
      }
      if (!ok) return r() % 2 === 0 ? 'unreachable' : 'http_503'
      onSent?.()
      mail.add(role)
      return 'ok'
    },
    command: () => {
      throw new Error('不该在本机起命令')
    },
  }
  const reads: WakeReads = { gate: null, now: 0 }
  const options = { knowledge: base.knowledge, wake, reads }
  h = await openFlowHub(at, options)
  const listening = (id: string) => h.people[id]?.wake !== undefined
  const listen = (id: string) => ({
    wake: {
      url: `http://127.0.0.1:9/${id}`,
      body: '{"role":"{{role}}","id":"{{id}}"}',
      pickup_minutes: 60,
    },
  })
  for (const [i, id] of IDS.entries()) {
    h.edit(id, { ...listen(id), max_active: pick(r, [1, 1, 2, 3]), claim_minutes: 10_080 })
    // 有一个人自己来，不收通知。
    if (i === seed % 7) h.edit(id, { wake: undefined })
    else upSince.set(id, h.clock.now())
  }

  // ---------- 看 ----------

  async function quiet() {
    await wakeQuiet(h, reads)
  }
  /** 定时清扫一次，之后核。 */
  async function sweep(): Promise<void> {
    await h.runtime.sweep()
    h.wake?.refreshSlots()
    sweepPickupOverdue(h.store, undefined, h.wake?.waited)
    sweepAwaitPickup(h.store, undefined, h.wake?.waited)
    await quiet()
    holdStill(check)
    if (broken !== null) bad(broken, why)
  }
  function check() {
    const now = h.clock.now()
    for (const [seq, t] of turnsNow()) {
      const mine = `${seq} ${t.at}`
      if ((known.get(t.id) ?? mine) !== mine) blame('重新轮到编号没换', `${seq} ${t.id}`)
      known.set(t.id, mine)
      const s = seatAt(seq)
      if (s === undefined || stuck(s.run) || toldSince(seq, t.from)) continue
      const role = s.who.id
      const since = Math.max(upSince.get(role) ?? now, Date.parse(t.at), freshAt)
      const got = rings.filter((x) => x.id === t.id)
      // 轮到了、收得到，这一次清扫就叫过；一直通着的，补发的时间过了就送到了。
      if (now > since && listening(role) && !down.has(role) && got.length === 0)
        blame('轮到了却没叫', `${role} ${seq}`)
      // 没登记通知的收不到，不算。
      if (!listening(role)) continue
      if (now - since > SETTLED && got.length < 3 && !got.some((x) => x.ok))
        blame('轮到了却没叫', `${role} ${seq} 叫过 ${got.length} 次都没送到，不再补了`)
    }
    retire()
    plainCalled()
  }
  /** 上一次读得全、没重启的时刻：读不出来的那一阵不算没叫。 */
  let freshAt = 0

  // ---------- 动 ----------

  const working = (role: string) =>
    h.store
      .listTasks({ status: 'running', mine: role, limit: -1 })
      .filter((t) => h.store.taskRound(t.id) === null && h.store.activeClaim(t.id) !== null)
  const waitingReply = (id: string) =>
    h.store.getTask(id)?.status === 'blocked' ||
    h.store.taskEvents(id).at(-1)?.type === 'task.blocked'

  /** 来领一次；没领到是 null。 */
  async function next(role: string): Promise<string | null> {
    const got = await h.as(role, 'POST', '/v1/tasks/claim-next', {})
    await quiet()
    if (got.status >= 500) bad('服务出错', got.text)
    const claim = got.body.data?.claim?.claim_id
    if (claim === undefined) return null
    const task = working(role).find((t) => h.claimOf(t.id) === claim)?.id
    if (task === undefined) return bad('服务出错', got.text)
    log.push(`  ${role} 领下一件：${nameOf(task)}`)
    retire()
    return task
  }
  const nameOf = (task: string) => {
    const b = flowBasisOf(h.store.getTask(task))
    return b === null ? `普通 ${task.slice(-4)}` : `${b.run_id.slice(-4)} ${b.step}`
  }
  /** 一件一件领到没有为止；来之前轮到他的，都要领得到。 */
  async function come(role: string): Promise<string[]> {
    // 自己的角色文件坏着，进不来，过一会儿再来。
    if (spoiled.has(role)) return []
    mail.delete(role)
    const up = turnsNow().flatMap(([seq]) => {
      const s = seatAt(seq)
      return s !== undefined && s.who.id === role && !stuck(s.run) ? [s.task_id as string] : []
    })
    const loose = ordinary(role).flatMap((t) => {
      const p = h.store.taskRound(t.id)?.payload ?? {}
      return 'wake_plan' in p || 'await_pickup' in p ? [] : [t.id]
    })
    const got: string[] = []
    for (;;) {
      const task = await next(role)
      if (task === null) break
      got.push(task)
    }
    const missing = up.filter((t) => !got.includes(t))
    // 有人的设置坏着的那次运行不叫人，来了照样领得到：先领到它的不算错。
    // 没登记通知时派的普通任务，叫过一次就没人再叫、也不提醒，不挡后面的：先领到它的也不算错。
    const early = got.some(
      (t) => loose.includes(t) || stuck(flowBasisOf(h.store.getTask(t))?.run_id ?? ''),
    )
    if (missing.length > 0 && !early)
      bad(
        '轮到的不是领下一件会拿到的',
        `${role} 没领到 ${missing.map(nameOf)}，领到 ${got.map(nameOf)}`,
      )
    return got
  }
  /** 做完一张：工作流的交稿，普通的报没成（不用谁再点）。 */
  async function finishOne(role: string, task: string): Promise<void> {
    const b = flowBasisOf(h.store.getTask(task))
    log.push(`  ${role} 做完 ${nameOf(task)}`)
    const body: Json =
      b === null
        ? { status: 'failed', summary: '不成', reason: '额度用完' }
        : h.readyBody(b.run_id, b.step, role)
    const got = await h.report(role, task, body)
    await quiet()
    if (got.status !== 200) refused(got.body.error?.code, got.text)
  }
  const refused = (code: string, text: string) => {
    // 说明来得早了：停着、人刚改得不合适、设置坏着。
    if (
      !['flow_paused', 'flow_person_unfit', 'flow_full', 'claim_limit', 'readonly_task'].includes(
        code,
      )
    )
      bad('服务出错', text)
    log.push(`  被拒 ${code}`)
  }
  async function reply(task: string) {
    const block_seq = h.store.taskEvents(task).findLast((e) => e.type === 'task.blocked')?.seq
    log.push(`回答 ${nameOf(task)}`)
    await h.good(h.user('POST', `/v1/tasks/${task}/reply`, { text: '不包括', block_seq }))
    await quiet()
  }
  const asked = () =>
    IDS.flatMap((role) =>
      (['blocked', 'running'] as const).flatMap((status) =>
        h.store.listTasks({ status: status as 'running', mine: role, limit: -1 }),
      ),
    )
      .map((t) => t.id)
      .filter(waitingReply)

  let made = 0
  const begin = async () => {
    if (live().length >= 3) return
    const def = definition(r, made++)
    const who = Object.entries(def.places).map(([k, p]) => `${k}=${p.who}`)
    log.push(`开 ${def.id}，同时 ${def.limits.parallel}：${who.join(' ')}`)
    await h.start(APP, def).catch((e: Error) => {
      // 有人的设置坏着、正不合适，或者这一天开满了，就不开。
      if (!/没有保存|没有开跑|明天再开|读不出来/.test(e.message)) throw e
      log.push('  没开成')
    })
  }
  const plain = async (role: string) => {
    log.push(`给 ${role} 一张普通的`)
    const body = { workspace: APP, goal: '普通的一件', assignee: role }
    const got = await h.user('POST', '/v1/delivery-tasks', body)
    if (got.status >= 500) bad('服务出错', got.text)
  }
  const spoil = (role: string) => {
    if (spoiled.has(role)) return
    log.push(`${role} 的角色文件坏了`)
    const path = join(raindownPaths(at.home).config, 'principals', `${role}.yaml`)
    writeFileSync(path, pick(r, ['', 'name: [']))
    spoiled.set(role, () => h.edit(role, {}))
  }
  const mend = (role: string) => {
    log.push(`${role} 的角色文件好了`)
    spoiled.get(role)?.()
    spoiled.delete(role)
    freshAt = h.clock.now()
  }
  const edit = (role: string, over: Partial<Person>) => {
    if (spoiled.has(role)) return
    log.push(
      `${role} 改成 ${JSON.stringify({ ...over, ...('wake' in over ? { wake: over.wake !== undefined } : {}) })}`,
    )
    h.edit(role, over)
  }
  type Decision = Parameters<FlowHub['runtime']['service']['decide']>[1]
  /** 使用者点一下；此刻点不了的就算了。 */
  const decide = async (run: string, d: Decision) => {
    const got = await h.runtime.service.decide(run, d, h.view(run).seq)
    log.push(
      `${run.slice(-4)} ${JSON.stringify(d)}${got.ok ? '' : `，没点成：${got.error.message}`}`,
    )
    await quiet()
  }
  const late = () =>
    live().filter((run) => h.view(run).pauses.some((p) => p.pause.reason === 'deadline'))
  /** 这次运行里还没做完的别人，坏一个；已经有坏着的就不再坏。 */
  const spoilOther = (run: string, role: string): string | undefined => {
    if (spoiled.size > 0) return
    const other = seatsOf(run).find((x) => x.state !== 'submitted' && x.who.id !== role)?.who.id
    if (other !== undefined) spoil(other)
    return other
  }
  /** 轮到了的一份，最好是后面还排着普通任务的。 */
  const upNow = () => {
    const list = turnsNow().flatMap(([seq]) => seatAt(seq) ?? [])
    return list.find((s) => ordinary(s.who.id).length > 0) ?? list[0]
  }
  const pass = async (ms: number) => {
    log.push(`过了 ${ms / SECOND} 秒`)
    await h.clock.advance(ms)
    await quiet()
  }

  const ACTS: [weight: number, act: (role: string) => Promise<void>][] = [
    [6, begin],
    [5, plain],
    [10, async (role) => void (await come(role))],
    [
      8,
      async (role) => {
        // 按编号领：不管轮没轮到。
        const mine = seats().filter((s) => s.who.id === role && s.task_id !== null)
        const s = mine.filter((x) => ['open', 'answered'].includes(x.state))
        if (s.length === 0 || spoiled.has(role)) return
        const task = pick(r, s).task_id as string
        log.push(`${role} 按编号领 ${nameOf(task)}`)
        const got = await h.claimTask(role, task)
        if (got.status !== 200) refused(got.body.error?.code, got.text)
        await quiet()
        retire()
      },
    ],
    [
      20,
      async (role) => {
        const busy = working(role)
        if (busy.length > 0 && !spoiled.has(role)) await finishOne(role, pick(r, busy).id)
      },
    ],
    [
      5,
      async (role) => {
        const busy = working(role)
        if (busy.length === 0 || spoiled.has(role)) return
        const task = pick(r, busy).id
        log.push(`${role} 提问 ${nameOf(task)}`)
        const got = await h.report(role, task, h.question)
        if (got.status !== 200) refused(got.body.error?.code, got.text)
      },
    ],
    [
      5,
      async () => {
        const all = asked()
        if (all.length > 0) await reply(pick(r, all))
      },
    ],
    [
      6,
      async (role) => {
        if (down.delete(role)) {
          log.push(`${role} 通了`)
          upSince.set(role, h.clock.now())
        } else {
          log.push(`${role} 连不上了`)
          down.add(role)
          upSince.delete(role)
        }
      },
    ],
    [
      5,
      async (role) => {
        if (spoiled.has(role)) return
        if (listening(role)) {
          edit(role, { wake: undefined })
          upSince.delete(role)
        } else {
          edit(role, listen(role))
          if (!down.has(role)) upSince.set(role, h.clock.now())
        }
      },
    ],
    [3, async (role) => edit(role, { max_active: pick(r, [1, 2, 3]) })],
    [
      5,
      async (role) => {
        const sick = [...spoiled.keys()][0]
        if (sick === undefined) spoil(role)
        else mend(sick)
      },
    ],
    [
      4,
      // 能派活的不能接只读的活：不合适了，停下；改回来接着走。
      async (role) => edit(role, { can: h.people[role]?.can?.length ? [] : ['task_create'] }),
    ],
    [14, () => pass(pick(r, [5, 10, 20, 30, 45]) * SECOND)],
    [8, () => pass(61 * SECOND)],
    [5, () => pass(6 * MINUTE)],
    [2, () => pass(61 * MINUTE)],
    [
      5,
      async () => {
        // 一直连不上：补满三次为止。
        const role = turnsNow().flatMap(([seq, t]) =>
          t.called ? [] : (seatAt(seq)?.who.id ?? []),
        )[0]
        if (role === undefined || spoiled.has(role) || !down.has(role)) return
        for (const s of [31, 91, 91]) {
          await pass(s * SECOND)
          await sweep()
        }
      },
    ],
    [
      5,
      async () => {
        // 等着补发的时候，同一次运行里别人的角色文件坏一会儿。
        // 眼下没有等着补发的，就在都连不上的时候开一次。
        const cut = turnsNow().some(([, t]) => !t.called) ? [] : IDS.filter((id) => !down.has(id))
        for (const id of cut) {
          down.add(id)
          upSince.delete(id)
        }
        if (cut.length > 0) await begin()
        const restore = () => {
          for (const id of cut) {
            down.delete(id)
            if (listening(id)) upSince.set(id, h.clock.now())
          }
        }
        const s = turnsNow().flatMap(([seq, t]) => (t.called ? [] : (seatAt(seq) ?? [])))[0]
        const others = s === undefined ? [] : seatsOf(s.run).filter((x) => x.state !== 'submitted')
        const other = others.find((x) => x.who.id !== s?.who.id && !spoiled.has(x.who.id))
        if (other === undefined) return restore()
        spoil(other.who.id)
        // 没登记通知的，这时登记上也不叫。
        const role = s?.who.id as string
        if (!listening(role) && !spoiled.has(role)) {
          edit(role, listen(role))
          if (!down.has(role)) upSince.set(role, h.clock.now())
        }
        await pass(pick(r, [31, 61, 91]) * SECOND)
        await sweep()
        mend(other.who.id)
        restore()
      },
    ],
    [
      5,
      async () => {
        // 轮到了还没叫到的，撤下通知，过一个多小时再登记回来：这时已经提醒过使用者了。
        const role = turnsNow().flatMap(([seq, t]) =>
          t.called ? [] : (seatAt(seq)?.who.id ?? []),
        )[0]
        if (role === undefined || spoiled.has(role)) return
        if (listening(role)) edit(role, { wake: undefined })
        upSince.delete(role)
        await pass(61 * MINUTE)
        await sweep()
        down.delete(role)
        edit(role, listen(role))
        upSince.set(role, h.clock.now())
      },
    ],
    [
      5,
      async (role) => {
        // 换人：多半换掉轮到了、后面还排着普通任务的那一个。
        const s = r() % 4 === 0 ? pick(r, [...seats(), undefined]) : upNow()
        if (s === undefined || s.state === 'submitted') return
        const claim = s.task_id === null ? '' : h.claimOf(s.task_id)
        const stopped = claim === '' ? {} : { stopped_claim: claim }
        await decide(s.run, { op: 'swap', step: s.step, seat: s.seat, to: role, ...stopped })
      },
    ],
    [
      2,
      async () => {
        // 停掉一次，再开一次。
        const run = pick(r, [...live(), undefined])
        if (run === undefined) return
        await decide(run, { op: 'stop' })
        await sweep()
        await begin()
      },
    ],
    [
      5,
      async (role) => {
        // 到时限停下，再延长；一半时候是在有人的设置坏着的时候。
        const run = live().find((x) => h.view(x).pauses.length === 0)
        if (run === undefined) return
        const sick = r() % 2 === 0 ? spoilOther(run, role) : undefined
        await pass(SHORT * 60 * MINUTE)
        await sweep()
        for (const x of late()) await decide(x, { op: 'more_time', hours: SHORT })
        await sweep()
        if (sick !== undefined) mend(sick)
      },
    ],
    [
      5,
      async () => {
        // 轮到了，设置坏着的时候按编号领满别的，再交掉。
        const s = upNow()
        const role = s?.who.id
        if (s === undefined || role === undefined || spoiled.has(role)) return
        const sick = spoilOther(s.run, role)
        if (sick === undefined) return
        const got: string[] = []
        const mine = seats().filter(
          (x) => x.who.id === role && x.run !== s.run && x.state === 'open',
        )
        const other = [...mine.map((x) => x.task_id as string), ...ordinary(role).map((t) => t.id)]
        for (const task of other) {
          if (isFull(role)) break
          if ((await h.claimTask(role, task)).status !== 200) continue
          log.push(`${role} 按编号领 ${nameOf(task)}`)
          got.push(task)
          await quiet()
          retire()
        }
        await sweep()
        for (const task of got) await finishOne(role, task)
        await pass(pick(r, [10, 31, 61]) * SECOND)
        await sweep()
        mend(sick)
      },
    ],
    [
      3,
      async () => {
        log.push('重启')
        await h.close()
        h = await openFlowHub({ ...at, people: h.people }, { ...options, clock: h.clock })
        // 重发号按时刻起，别和重启前的撞上。
        h.clock.time += SECOND
        freshAt = h.clock.now()
        await h.runtime.sweep()
        h.wake?.review()
        await quiet()
      },
    ],
  ]
  const wheel = ACTS.flatMap(([n, act]) => Array.from({ length: n }, () => act))

  /** 从这里起什么都是好的，除了没登记通知的，只有被叫到的人才来；提醒过使用者的，由他去说一声。 */
  async function finish(): Promise<void> {
    log.push('从这里起都放开')
    down.clear()
    for (const role of [...spoiled.keys()]) mend(role)
    for (const role of IDS) {
      edit(role, { can: [] })
      if (!upSince.has(role)) upSince.set(role, h.clock.now())
    }
    // 改过设置，等一次清扫才知道。
    await sweep()
    let idle = 0
    for (let turn = 0; live().length > 0; turn++) {
      if (turn > 200) bad('停在没人被叫', '走了 200 步还没走完')
      const before = h.store.seq()
      for (const run of late()) await decide(run, { op: 'more_time', hours: 168 })
      for (const task of asked()) await reply(task)
      for (const role of IDS) for (const t of working(role)) await finishOne(role, t.id)
      const told = seats().flatMap((s) => {
        const seq = s.task_id === null ? undefined : h.store.taskRound(s.task_id)?.seq
        return seq !== undefined && toldSince(seq, 0) ? [s.who.id] : []
      })
      const plainTold = IDS.filter((id) =>
        ordinary(id).some((t) => h.store.pickupOverdueRounds(t.id).length > 0),
      )
      for (const role of new Set([...mail, ...told, ...plainTold])) await come(role)
      for (const role of IDS) if (!listening(role)) await come(role)
      // 每个空位最多让 5 分钟，三次补发 2 分钟：八分钟还没动静，剩下的要等提醒使用者，最多一天。
      await pass(idle > 8 ? 61 * MINUTE : 61 * SECOND)
      await sweep()
      idle = h.store.seq() === before ? idle + 1 : 0
      if (idle > 8 + 25)
        bad(
          '停在没人被叫',
          seats()
            .map((s) => `${s.run.slice(-4)} ${s.step} ${s.who.id} ${s.state}`)
            .join('，'),
        )
    }
  }

  return {
    log,
    async run(acts: number) {
      await begin()
      await sweep()
      for (let i = 0; i < acts; i++) {
        await pick(r, wheel)(pick(r, IDS))
        await sweep()
      }
      await finish()
    },
    drop: () => h.drop(),
  }
}
