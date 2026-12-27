import { rmSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  type FlowDecision,
  type FlowDefinition,
  giveName,
  isOwnerStep,
  type KnowledgeSnapshots,
  type TaskView,
} from '@raindown/core'
import { definitionOf, POOL, type Rng, rngOf } from '../../core/test/flow-random.ts'
import { goodChoices, REAL } from '../../core/test/flow-sim.ts'
import { sweepExpiredClaims } from '../src/delivery/expiry.ts'
import type { DeliveryHooks } from '../src/delivery/hooks.ts'
import { flowBasisOf } from '../src/flows/basis.ts'
import type { RunOffer, RunView } from '../src/flows/types.ts'
import {
  copyHome,
  type FlowHome,
  type FlowHub,
  flowHome,
  HOUR,
  type Json,
  onceKnowledge,
  openFlowHub,
  type Person,
  type Reply,
} from './flow-hub-fixtures.ts'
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
const person = (id: string, i: number): Person => ({
  name: `示例 ${id}`,
  model: `model-${id}`,
  workspaces: [APP],
  max_active: 20,
  // 有的人领了一个小时就到期。
  claim_minutes: i % 3 === 0 ? 60 : 10_080,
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
  ...['flow_full', 'flow_paused', 'flow_person_unfit', 'model_mismatch'],
  ...['not_found', 'claim_inactive', 'readonly_task', 'role_unavailable'],
])

type Decision = FlowDecision & { stopped_claim?: string }
interface Choice {
  d: Decision
  blocked: string | null
}

export interface WalkBase {
  at: FlowHome
  knowledge: KnowledgeSnapshots
}
/** 大家共用的一份数据目录，没有角色文件。 */
export async function walkBase(): Promise<WalkBase> {
  const at = await flowHome([APP, OTHER], {})
  writeRegistry(
    at.home,
    EVERYONE.map((id, i) =>
      roleRecord(i + 1, id, 'automated', OUTSIDE.has(id) ? { reads_external: true } : {}),
    ),
  )
  return { at, knowledge: onceKnowledge(at) }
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
      JSON.stringify(w.def),
      ...w.log.map((l) => `  ${l}`),
      e instanceof WalkBroken ? '' : (e.stack ?? ''),
    ].join('\n')
    throw e instanceof WalkBroken ? Object.assign(e, { message: said }) : new Error(said)
  } finally {
    await w.drop()
  }
}

async function open(base: WalkBase, seed: number) {
  const r = rngOf(seed)
  const def: FlowDefinition = definitionOf(r, REAL)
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
  const options = {
    knowledge: base.knowledge,
    hooks,
    inbox: true,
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
  const named = new Set(Object.values(def.places).flatMap((p) => [...p.who, ...(p.backup ?? [])]))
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
      ...v.rows.flat().flatMap((s) => [s.skipped, ...s.missing.map((m) => m.why)]),
      ...seats(v).flatMap((s) => [s.why, s.question]),
      ...choices(v).map((c) => c.blocked),
      ...h.runtime.inbox(run).map((i) => i.body.replace(/^去处理：.*$/m, '')),
    ]
    for (const s of said) if (s && CODES.test(s.replaceAll(APP, ''))) bad('给使用者的话里有编号', s)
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
    await h.reactor?.idle()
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

  function checkRebuild(): void {
    const was = h.store.snapshot()
    const done = h.store.rebuild()
    if (!done.ok) bad('重建以后不一样', done.error.message)
    const now = h.store.snapshot()
    for (const [table, rows] of Object.entries(was))
      if (JSON.stringify(rows) !== JSON.stringify(now[table as keyof typeof now]))
        bad('重建以后不一样', table)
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
    const s = def.steps.find((x) => x.id === step)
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
      if ((await seq()) !== before) bad('出错时写了一半', `领取被拒 ${code}，却写了东西`)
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
    return code
  }

  async function submit(s: ReturnType<typeof seats>[number], fix: boolean) {
    const [who, task] = [s.who.id, s.task_id as string]
    const step = h.stepOf(run, s.step)
    const m = mark(who, task)
    const chosen = goodChoices(step, r())
    if (fix && step.back) Object.assign(chosen, step.back.when)
    const doc = Object.keys(step.gives).find((k) => step.gives[k] === 'doc')
    const o = { summary: `写好了 ${m}`, fields: { ...chosen } }
    if (doc) o.fields[giveName(doc)] = `# ${m}\n\n${'写清楚要做什么、为什么。'.repeat(30)}`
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
    })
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
        h.clock.time += 61 * 60_000
        log.push(`过了一小时，到期 ${sweepExpiredClaims(h.store, h.clock.now)} 份`)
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
          { workspaces: [OTHER] },
          { workspaces: [] },
          { model: `model-${pick(r, [...present])}` },
          { model: undefined },
          { can: ['task_create'] },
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
        log.push('重启')
        checkRebuild()
        await h.close()
        h = await openFlowHub({ ...at, people: h.people }, { ...options, clock: h.clock })
        await h.runtime.sweep()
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
        else if ((await claim(next)) !== null) await swap(next.step, next.seat)
      }
      await check()
    }
  }

  return {
    def,
    log,
    async run(acts: number) {
      run = await h.start(APP, def)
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
