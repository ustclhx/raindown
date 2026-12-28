import {
  checkFlow,
  decisionProblem,
  type FlowDecision,
  type FlowDefinition,
  type FlowFact,
  type FlowInput,
  type FlowMissing,
  type FlowPause,
  type FlowRole,
  type FlowSeatState,
  type FlowWorkStep,
  isOwnerStep,
  type Moves,
  nextMoves,
  placeOfStep,
  type RunFacts,
  type RunState,
  readRun,
  samePause,
  seatUnfit,
} from '../src/index.ts'

/**
 * 工作流算法的小账本（add-flows 2.2、2.4）：在内存里按真账本的规矩收和拒，一张任务是什么状态、谁领着、第几轮
 * 它自己另记一份，不问算法。算法说的和它对不上，就是有一边错了。推进照第 4 块的 `applyMoves` 那样写：
 * 交结果、报失败、使用者的决定，和它们引起的后续同一批。
 */

export const HOUR = 3_600_000
export const WS = 'ws/demo-app'

export const REAL = { checkFlow, readRun, nextMoves, seatUnfit, decisionProblem }
export type Algo = typeof REAL

export const role = (id: string, over: Partial<FlowRole> = {}): FlowRole => ({
  id,
  name: id,
  workspaces: [WS],
  can: [],
  reads_external: false,
  model: `model-${id}`,
  ...over,
})

type TaskStatus =
  | 'queued'
  | 'working'
  | 'asking'
  | 'answered'
  | 'expired'
  | 'done'
  | 'failed'
  | 'cancelled'
export interface SimTask {
  id: string
  step: string
  seat: number
  round: number
  status: TaskStatus
  to: string
  claim: { id: string; role: string } | null
  /** 每一次领取，含作废的。 */
  claims: { id: string; role: string }[]
  inputs: FlowInput[]
  missing: FlowMissing[]
  submissions: { id: string; role: string; choices: Record<string, string>; model?: string }[]
}
export const LIVE: readonly TaskStatus[] = ['queued', 'working', 'asking', 'answered', 'expired']

/** 账本不收算法给的动作，或者不变式不成立。`rule` 是哪一条。 */
export class Broken extends Error {
  constructor(
    readonly rule: Rule,
    message: string,
  ) {
    super(`${rule}：${message}`)
  }
}
export const RULES = [
  '账本不收',
  '写下后还有事可做',
  '一个位置一张、没有孤立的',
  '和账本说的不一样',
  '用的不是上游此刻的那几份',
  '没走完就结束',
  '停因没有能解除它的动作',
  '没有事可做也没有停下',
  '都配合也走不完',
  '同一个模型',
  '重放不一样',
  '轮到使用者看却没有稿',
  '给了读不了外部内容的人',
  '超过同时在做的上限',
  '停着还放行',
  '指给了不合适的人',
  '没登记模型就收了稿',
  '给 bot 的话带出别处的事',
  '点来点去解不开',
  '点了没有生效',
  '让他补填也没用',
] as const
export type Rule = (typeof RULES)[number]

export class World {
  facts: FlowFact[] = []
  tasks = new Map<string, SimTask>()
  external = new Set<string>()
  noted: FlowPause[] = []
  ended: 'done' | 'stopped' | null = null
  seq = 10
  now = Date.parse('2026-12-28T00:00:00Z')
  started = this.now
  private ids = 0
  /** 这一批里刚指给人的，写完一起核。 */
  private given: SimTask[] = []
  /** 人看得懂的事件序列，失败时打印。 */
  log: string[] = []

  constructor(
    readonly def: FlowDefinition,
    public roles: FlowRole[],
    readonly algo: Algo = REAL,
  ) {}

  static start(def: FlowDefinition, roles: FlowRole[], algo: Algo = REAL): World {
    const w = new World(def, roles, algo)
    w.settle()
    return w
  }

  clone(): World {
    const w = new World(this.def, structuredClone(this.roles), this.algo)
    w.facts = [...this.facts]
    w.tasks = structuredClone(this.tasks)
    w.external = new Set(this.external)
    w.noted = [...this.noted]
    w.ended = this.ended
    w.seq = this.seq
    w.now = this.now
    w.ids = this.ids
    return w
  }

  run(): RunFacts {
    return {
      run_id: `r-${'0'.repeat(16)}`,
      workspace: WS,
      definition: this.def,
      seq: this.seq,
      started_at: this.started,
      facts: this.facts,
      roles: this.roles,
      external: [...this.external],
    }
  }
  state = (): RunState => this.algo.readRun(this.run(), this.now)
  seat(step: string, n = 1) {
    const found = this.state().steps.find((s) => s.id === step)?.seats[n - 1]
    if (found === undefined) throw new Error(`没有 ${step}.${n}`)
    return found
  }
  /** 这个位置最新的一张任务。 */
  latest = (step: string, seat: number): SimTask | undefined =>
    [...this.tasks.values()].filter((t) => t.step === step && t.seat === seat).at(-1)
  task(step: string, seat = 1): SimTask {
    const t = this.latest(step, seat)
    if (t === undefined) throw new Error(`${step}.${seat} 还没有任务`)
    return t
  }
  workStep = (id: string) => this.def.steps.find((s) => s.id === id) as FlowWorkStep

  private write(fact: Record<string, unknown> & { kind: FlowFact['kind'] }, words: string): void {
    this.seq += 1
    this.facts.push({ ...fact, seq: this.seq, at: this.now } as FlowFact)
    this.log.push(words)
  }
  private id = (prefix: string) => `${prefix}-${(++this.ids).toString(16).padStart(16, '0')}`

  // ---------- 推进 ----------

  /** 写下算法说的后续；真账本会拒的，这里也拒。 */
  settle(): Moves {
    const moves = this.algo.nextMoves(this.run(), this.now)
    const no = (message: string): never => {
      throw new Broken('账本不收', message)
    }
    const at = (id: string): SimTask => this.tasks.get(id) ?? no(`没有任务 ${id}`)
    for (const id of moves.cancel) {
      const t = at(id)
      if (!LIVE.includes(t.status)) no(`取消已经结束的 ${t.step}.${t.seat}`)
      t.status = 'cancelled'
      t.claim = null
      this.write({ kind: 'cancelled', task_id: id }, `取消 ${t.step}.${t.seat}`)
    }
    for (const pause of moves.clear) {
      if (!this.noted.some((p) => samePause(p, pause))) no('清一个没记过的停因')
      this.noted = this.noted.filter((p) => !samePause(p, pause))
      this.write({ kind: 'pause_cleared', pause }, `停因没了 ${JSON.stringify(pause)}`)
    }
    for (const pause of moves.pause) {
      if (this.noted.some((p) => samePause(p, pause))) no('同一个停因没清掉又记一次')
      this.noted.push(pause)
      this.write({ kind: 'paused', pause }, `停下 ${JSON.stringify(pause)}`)
    }
    // 写完这一批还停着的，里面不许有新开始的。
    if (this.noted.length > 0 && moves.create.length + moves.rework.length > 0)
      throw new Broken('停着还放行', '还有停因，又开始了新的')
    const round = (step: string, seat: number, n: number) => {
      const last = this.latest(step, seat)?.round ?? 0
      if (n !== last + 1) no(`${step}.${seat} 用过第 ${last} 轮，新的写成第 ${n} 轮`)
    }
    for (const m of moves.rework) {
      const t = at(m.task_id)
      if (t.status !== 'done' || this.latest(t.step, t.seat) !== t)
        no(`${t.step}.${t.seat} 不是交过的最新一张，不能重做`)
      round(t.step, t.seat, m.round)
      const from = [
        ...m.inputs.map((i) => i.task_id),
        ...m.missing.flatMap((x) => this.latest(x.step, x.seat)?.id ?? []),
      ]
      if (from.some((id) => this.external.has(id))) this.external.add(t.id)
      Object.assign(t, { status: 'queued', claim: null, ...m })
      this.given.push(t)
      const { task_id, to, inputs, missing } = m
      this.write(
        { kind: 'reworked', task_id, to, round: m.round, inputs, missing },
        `重做 ${t.step}.${t.seat} 第 ${m.round} 轮，给 ${to}`,
      )
    }
    for (const m of moves.backup) {
      const t = at(m.task_id)
      if (t.status !== 'failed' || this.latest(t.step, t.seat) !== t)
        no(`${t.step}.${t.seat} 没有报失败，不能换候补`)
      if (t.claims.at(-1)?.role === m.to) no('换人必须换成另一个角色')
      Object.assign(t, { status: 'queued', claim: null, to: m.to })
      this.given.push(t)
      this.write({ kind: 'backup', ...m }, `${t.step}.${t.seat} 换成 ${m.to}`)
    }
    for (const m of moves.create) {
      const last = this.latest(m.step, m.seat)
      if (last && last.status !== 'cancelled' && last.status !== 'failed')
        no(`${m.step}.${m.seat} 上一张还没取消或失败，不能新建`)
      round(m.step, m.seat, m.round)
      const { external, ...rest } = m
      const id = this.id('t')
      if (external) this.external.add(id)
      const t: SimTask = {
        id,
        ...rest,
        status: 'queued',
        claim: null,
        claims: [],
        submissions: [],
      }
      this.tasks.set(id, t)
      this.given.push(t)
      this.write(
        { kind: 'created', task_id: id, ...rest },
        `建 ${m.step}.${m.seat} 第 ${m.round} 轮，给 ${m.to}`,
      )
    }
    if (moves.finish !== null) {
      if ([...this.tasks.values()].some((t) => LIVE.includes(t.status))) no('结束时还有没取消的')
      this.ended = moves.finish
      this.write({ kind: 'ended', how: moves.finish }, `结束 ${moves.finish}`)
    }
    for (const t of this.given.splice(0)) if (LIVE.includes(t.status)) checkGiven(this, t)
    return moves
  }

  // ---------- bot ----------

  roleOf = (id: string) => this.roles.find((r) => r.id === id)
  private fit(t: SimTask, id: string, act: 'start' | 'continue' | 'ask', reported?: string) {
    const found = this.roleOf(id)
    if (found === undefined) return 'not_found'
    const ask = { step: t.step, seat: t.seat, role: found, act, ...(reported ? { reported } : {}) }
    const unfit = this.algo.seatUnfit(this.run(), this.now, ask)
    if (unfit) checkWords(this, t, found, unfit.message)
    if (unfit?.message.includes('补填')) {
      // 照着做得通才能这么说：真的是没登记，而且提问收得下。
      const asking = this.algo.seatUnfit(this.run(), this.now, { ...ask, act: 'ask' })
      if (found.model || asking !== null)
        throw new Broken('让他补填也没用', `${unfit.message}（${asking?.message ?? found.model}）`)
    }
    return unfit?.code ?? null
  }

  /** 领取：新领、换会话、回答后接着做。返回拒绝的码，收了是 null。 */
  claim(step: string, seat = 1, who = this.latest(step, seat)?.to ?? ''): string | null {
    const t = this.latest(step, seat)
    if (t === undefined || this.ended !== null) return 'not_found'
    if (t.status !== 'queued' && !['working', 'asking', 'answered'].includes(t.status))
      return 'task_conflict'
    if (who !== (t.claim?.role ?? t.to)) return 'not_found'
    const refused = this.fit(t, who, t.status === 'queued' ? 'start' : 'continue')
    if (refused !== null) return refused
    t.claim = { id: this.id('c'), role: who }
    t.claims.push(t.claim)
    if (t.status !== 'asking') t.status = 'working'
    this.write(
      { kind: 'claimed', task_id: t.id, role: who, claim_id: t.claim.id },
      `${who} 领 ${step}.${seat}`,
    )
    return null
  }
  /** 上报之前核：领取此刻有效，人此刻合适。 */
  private report(
    t: SimTask,
    claim: string | undefined,
    act: 'continue' | 'ask',
    reported?: string,
  ): string | null {
    if (this.ended !== null || t.claim === null || t.claim.id !== claim) return 'claim_inactive'
    if (t.status !== 'working' && t.status !== 'asking') return 'claim_inactive'
    return this.fit(t, t.claim.role, act, reported)
  }
  submit(
    step: string,
    seat = 1,
    over: {
      choices?: Record<string, string>
      external?: boolean
      reported?: string
      claim?: string
    } = {},
  ): string | null {
    const t = this.task(step, seat)
    const refused = this.report(t, over.claim ?? t.claim?.id, 'continue', over.reported)
    if (refused !== null) return refused
    const who = t.claim?.role as string
    if (t.status === 'asking')
      this.write({ kind: 'resumed', task_id: t.id }, `${who} 没等回答接着做`)
    if (over.external) this.external.add(t.id)
    const choices = over.choices ?? {}
    const registered = this.roleOf(who)?.model
    const model = registered ? { registered } : null
    const submission_id = this.id('s')
    const external = this.external.has(t.id)
    t.submissions.push({
      id: submission_id,
      role: who,
      choices,
      ...(registered ? { model: registered } : {}),
    })
    t.status = 'done'
    t.claim = null
    this.write(
      { kind: 'submitted', task_id: t.id, role: who, submission_id, choices, model, external },
      `${who} 交 ${step}.${seat} ${JSON.stringify(choices)}`,
    )
    this.settle()
    return null
  }
  fail(step: string, seat = 1, reason = '额度用完'): string | null {
    const t = this.task(step, seat)
    const refused = this.report(t, t.claim?.id, 'ask')
    if (refused !== null) return refused
    const who = t.claim?.role as string
    t.status = 'failed'
    t.claim = null
    this.write(
      { kind: 'failed', task_id: t.id, role: who, reason },
      `${who} 报失败 ${step}.${seat}`,
    )
    this.settle()
    return null
  }
  ask(step: string, seat = 1, external = false): string | null {
    const t = this.task(step, seat)
    if (t.status !== 'working') return 'task_conflict'
    const refused = this.report(t, t.claim?.id, 'ask')
    if (refused !== null) return refused
    if (external) this.external.add(t.id)
    t.status = 'asking'
    this.write({ kind: 'asked', task_id: t.id }, `提问 ${step}.${seat}`)
    return null
  }
  answer(step: string, seat = 1): string | null {
    const t = this.task(step, seat)
    if (t.status !== 'asking') return 'task_conflict'
    t.status = 'answered'
    this.write({ kind: 'answered', task_id: t.id }, `回答 ${step}.${seat}`)
    return null
  }
  /** 时间到：只有在做的会到期。 */
  expire(step: string, seat = 1): string | null {
    const t = this.task(step, seat)
    if (t.status !== 'working') return 'task_conflict'
    t.status = 'expired'
    this.write({ kind: 'expired', task_id: t.id }, `到期 ${step}.${seat}`)
    return null
  }

  // ---------- 使用者 ----------

  /** 点一个决定；`seen` 是页面上的序号。返回拒绝的原因，收了是 null。 */
  decide(d: FlowDecision, seen = this.state().seq): string | null {
    if (seen !== this.seq) return 'flow_run_changed'
    const problem = this.algo.decisionProblem(this.run(), this.now, d)
    if (problem !== null) return problem
    const t = 'seat' in d ? this.latest(d.step, d.seat) : undefined
    const held = d.op === 'swap' && t !== undefined && LIVE.includes(t.status)
    const was = this.state()
    this.write({ kind: 'decided', decision: d }, `使用者 ${JSON.stringify(d)}`)
    if (held) {
      Object.assign(t, { status: 'queued', claim: null, to: d.to })
      this.given.push(t)
      this.write({ kind: 'handed_off', task_id: t.id, to: d.to }, `${t.step}.${t.seat} 换手`)
    }
    this.settle()
    checkClicked(this, d, was)
    return null
  }
  /** 多一条不转成事实的事件，例如检查结果。 */
  touch(): void {
    this.seq += 1
    this.log.push('多一条检查结果')
  }
  later(ms: number): void {
    this.now += ms
    this.log.push(`过了 ${Math.round(ms / 60_000)} 分钟`)
    this.settle()
  }

  /** 能换到这个位置上的人，有几个时按 `n` 挑；没有就照页面写的"去接一个"，新接一个进来。 */
  someone(step: string, seat: number, n = 0): string | null {
    const swap = (to: string): FlowDecision => ({ op: 'swap', step, seat, to })
    const ok = (id: string) => this.algo.decisionProblem(this.run(), this.now, swap(id)) === null
    const found = this.roles.filter((r) => ok(r.id))
    if (found.length > 0) return (found[n % found.length] as FlowRole).id
    for (const reads_external of [false, true]) {
      const fresh = role(`new-${this.roles.length}`, { reads_external })
      this.roles = [...this.roles, fresh]
      if (ok(fresh.id)) return fresh.id
      this.roles = this.roles.filter((r) => r !== fresh)
    }
    return null
  }
}

// ---------- 写下时查的 ----------

const skippedIn = (w: World) =>
  new Set(
    w
      .state()
      .steps.filter((s) => s.state === 'skipped')
      .map((s) => s.id),
  )
/** 和"不同模型"有关的步骤：自己写了要求，或者有步骤要求和它不同。 */
const needsModel = (w: World, s: FlowWorkStep): boolean =>
  placeOfStep(w.def, s)?.different_models === true ||
  s.other_model !== undefined ||
  w.def.steps.some((x) => !isOwnerStep(x) && x.other_model?.includes(s.id))
const modelOf = (w: World, t: SimTask): string | undefined =>
  t.status === 'done' ? t.submissions.at(-1)?.model : (w.roleOf(t.to)?.model ?? undefined)

/** 指给谁的那一刻就核一遍，不等他来领：自己另算，不问算法。 */
function checkGiven(w: World, t: SimTask): void {
  const at = `${t.step}.${t.seat} 给了 ${t.to}`
  const no = (why: string) => new Broken('指给了不合适的人', `${at}：${why}`)
  const r = w.roleOf(t.to)
  if (r === undefined) throw no('他已经不在了')
  if (!r.workspaces.includes(WS)) throw no('他不在这个项目里')
  if (r.can.length > 0) throw no('他能派活')
  if (w.external.has(t.id) && !r.reads_external) throw new Broken('给了读不了外部内容的人', at)
  const s = w.workStep(t.step)
  const skipped = skippedIn(w)
  const latest = (id: string) =>
    [1, 2, 3, 4, 5, 6, 7, 8].flatMap((seat) => w.latest(id, seat) ?? [])
  const beside = latest(s.id).filter(
    (x) => x !== t && (LIVE.includes(x.status) || x.status === 'done'),
  )
  const didBy = (x: SimTask) => x.claims.some((c) => c.role === t.to)
  if (s.separate) {
    const others = [...w.tasks.values()].filter((x) => x.step === s.id && x.seat !== t.seat)
    if (others.some(didBy) || beside.some((x) => LIVE.includes(x.status) && x.to === t.to))
      throw no('另一份也是他的')
  }
  const before = (ids: readonly string[] | undefined) =>
    (ids ?? []).filter((id) => !skipped.has(id))
  for (const id of before(s.not_by))
    if ([...w.tasks.values()].some((x) => x.step === id && didBy(x))) throw no(`他做过 ${id}`)
  if (!needsModel(w, s)) return
  if (!r.model) throw no('他没登记模型')
  const rivals = [
    ...(placeOfStep(w.def, s)?.different_models ? beside : []),
    ...before(s.other_model).flatMap((id) => latest(id).filter((x) => x.status === 'done')),
  ]
  if (rivals.some((x) => modelOf(w, x) === r.model)) throw no(`${r.model} 已经有人用了`)
}

/** 点了就要真的发生：点的是什么，就核什么，不只看停因少没少。 */
function checkClicked(w: World, d: FlowDecision, was: RunState): void {
  const now = w.state()
  const must = (good: boolean, why: string) => {
    if (!good) throw new Broken('点了没有生效', `${JSON.stringify(d)}：${why}`)
  }
  const stepIn = (s: RunState, id: string) => s.steps.find((x) => x.id === id)
  const redone = (id: string, seat: number) => {
    const old = stepIn(was, id)?.seats[seat - 1]
    const mine = stepIn(now, id)?.seats[seat - 1]
    must(old?.submission_id != null && mine?.submission_id === null, `${id}.${seat} 没有重做`)
    must(mine?.state === 'open' || mine?.state === 'waiting', `${id}.${seat} 是 ${mine?.state}`)
  }
  const step = 'step' in d ? stepIn(now, d.step) : undefined
  const seat = 'seat' in d ? step?.seats[d.seat - 1] : undefined
  switch (d.op) {
    case 'stop':
      must(w.ended === 'stopped', '没有停掉')
      break
    case 'more_time':
      must(now.deadline === w.now + d.hours * HOUR, '时限没有变')
      must(!now.pauses.some((p) => p.reason === 'deadline'), '还停在时限上')
      break
    case 'seen':
      must(step?.state === 'done', '还没算看过')
      break
    case 'use_as_is':
      must(step?.as_is === true && step.state === 'done', '还没往下走')
      break
    case 'once_more':
      redone(w.def.steps.find((s) => s.id === d.step)?.after?.[0] ?? '', 1)
      break
    case 'rework':
      redone(d.step, d.seat)
      break
    case 'drop':
      must(seat?.state === 'absent', `还是 ${seat?.state}`)
      break
    case 'swap': {
      must(seat?.who === d.to, `还是 ${seat?.who}`)
      const before = stepIn(was, d.step)?.seats[d.seat - 1]?.state
      const unfit = { reason: 'person_unfit', step: d.step, seat: d.seat } as const
      if (before === 'waiting') must(!now.pauses.some((p) => samePause(p, unfit)), '他也不合适')
      else must(seat?.state === 'open' && w.latest(d.step, d.seat)?.to === d.to, '没有交给他')
    }
  }
}

/** 给 bot 的话里不能有别的步骤、别的人、别的模型。 */
function checkWords(w: World, t: SimTask, me: FlowRole, message: string): void {
  const others = w.def.steps.filter((s) => s.id !== t.step)
  const hidden = [
    ...others.map((s) => s.id),
    ...others.flatMap((s) => (isOwnerStep(s) ? [] : [s.goal])),
    ...w.roles.filter((r) => r.id !== me.id).flatMap((r) => [r.id, r.model ?? r.id]),
    ...[...w.tasks.values()].flatMap((x) => x.submissions.flatMap((y) => y.model ?? [])),
  ].filter((x) => x !== me.model)
  const word = (x: string) =>
    new RegExp(`(?<![\\w-])${x.replace(/[^\w\s-]/g, '\\$&')}(?![\\w-])`).test(message)
  const found = hidden.find(word)
  if (found !== undefined || message.includes('另一份'))
    throw new Broken('给 bot 的话带出别处的事', `${message}（${found ?? '另一份'}）`)
}

// ---------- 每一步都查的 ----------

const STATUS_OF: Partial<Record<FlowSeatState, TaskStatus>> = {
  open: 'queued',
  working: 'working',
  asking: 'asking',
  answered: 'answered',
  expired: 'expired',
  submitted: 'done',
  failed: 'failed',
}

export function checkWorld(w: World, before?: { json: string; state: string }): void {
  const run = w.run()
  const state = w.state()
  const bad = (rule: Rule, message: string): never => {
    throw new Broken(rule, message)
  }
  const again = w.algo.nextMoves(run, w.now)
  if (Object.values(again).some((m) => (Array.isArray(m) ? m.length > 0 : m !== null)))
    bad('写下后还有事可做', JSON.stringify(again))
  // 重放：换一份从头读，结果相同；上一步的样子现在重算也还是那样。
  const copy = structuredClone(run)
  if (JSON.stringify(w.algo.readRun(copy, w.now)) !== JSON.stringify(state))
    bad('重放不一样', '同样的事实算出两种样子')
  if (before) {
    const { run: old, now } = JSON.parse(before.json) as { run: RunFacts; now: number }
    if (JSON.stringify(w.algo.readRun(old, now)) !== before.state)
      bad('重放不一样', '上一步的事实现在算出来不一样了')
  }
  if (state.seq !== w.seq) bad('和账本说的不一样', `序号 ${state.seq}，账本是 ${w.seq}`)
  if (state.ended !== w.ended) bad('和账本说的不一样', '结束没结束对不上')

  const steps = new Map(state.steps.map((s) => [s.id, s]))
  const seatAt = (step: string, n: number) => steps.get(step)?.seats[n - 1]
  for (const t of w.tasks.values()) {
    if (!LIVE.includes(t.status)) continue
    const seat = seatAt(t.step, t.seat)
    if (w.latest(t.step, t.seat) !== t || seat?.task_id !== t.id)
      bad('一个位置一张、没有孤立的', `${t.step}.${t.seat} 有一张没人管的`)
  }
  for (const s of w.def.steps) {
    if (isOwnerStep(s)) continue
    const step = steps.get(s.id)
    for (const seat of step?.seats ?? []) {
      const t = w.latest(s.id, seat.seat)
      const at = `${s.id}.${seat.seat}`
      const want = STATUS_OF[seat.state]
      if (want !== undefined && t?.status !== want)
        bad('和账本说的不一样', `${at} 算成 ${seat.state}，任务是 ${t?.status}`)
      if (seat.state === 'waiting' && t && LIVE.includes(t.status))
        bad('一个位置一张、没有孤立的', `${at} 算成未轮到，任务还没结束`)
      const claim = t && want !== undefined ? (t.claim?.id ?? null) : null
      if (seat.claim_id !== claim)
        bad('和账本说的不一样', `${at} 的领取是 ${seat.claim_id}，账本是 ${claim}`)
      const submission = seat.state === 'submitted' ? (t?.submissions.at(-1)?.id ?? null) : null
      if (seat.submission_id !== submission) bad('和账本说的不一样', `${at} 算数的结果对不上`)
      if (want === undefined || t === undefined) continue
      checkInputs(s, at, t)
    }
    checkPeople(s)
  }
  if (state.working !== [...w.tasks.values()].filter((t) => t.status === 'working').length)
    bad('和账本说的不一样', '在做的份数对不上')

  for (const s of w.def.steps) {
    if (!isOwnerStep(s) || steps.get(s.id)?.state !== 'owner_turn') continue
    const [id] = s.shows.split('.') as [string]
    if (seatAt(id, 1)?.state !== 'submitted') bad('轮到使用者看却没有稿', `${s.id} 要看 ${s.shows}`)
  }

  if (w.ended === 'done') checkDone(w, bad)
  if (w.ended !== null) return
  if (
    ![...w.tasks.values()].some((t) => LIVE.includes(t.status)) &&
    !state.steps.some((s) => s.state === 'owner_turn') &&
    state.pauses.length === 0
  )
    bad('没有事可做也没有停下', '既没结束，又没有谁能动')
  // 在等的人来了做不了，不会自己好：一定要停下请使用者换人。名额满、停着这两种会自己解除，不算。
  for (const t of w.tasks.values()) {
    const act = t.status === 'answered' ? 'continue' : 'start'
    if (!['queued', 'answered', 'expired'].includes(t.status) || state.pauses.length > 0) continue
    const who = w.roleOf(t.to)
    const no =
      who && w.algo.seatUnfit(w.run(), w.now, { step: t.step, seat: t.seat, role: who, act })
    if (!who || no?.code === 'flow_person_unfit')
      bad('没有事可做也没有停下', `${t.step}.${t.seat} 在等 ${t.to}，他却做不了`)
  }
  for (const pause of state.pauses) checkPause(w, pause)
  if (state.pauses.length > 0) clickThrough(w)

  /** 看的就是上游此刻算数的那几份，缺的也是此刻缺的。 */
  function checkInputs(s: FlowWorkStep, at: string, t: SimTask) {
    const key = (x: { step: string; seat: number }, id: string) => `${x.step}.${x.seat} ${id}`
    const now: string[] = []
    const gone: string[] = []
    for (const up of s.after ?? []) {
      const step = steps.get(up)
      if (step?.state === 'skipped') continue
      for (const seat of step?.seats ?? [])
        if (seat.submission_id !== null)
          now.push(key({ step: up, seat: seat.seat }, seat.submission_id))
        else gone.push(`${up}.${seat.seat}`)
    }
    const used = t.inputs
      .filter((i) => s.after?.includes(i.step))
      .map((i) => key(i, i.submission_id))
    const missing = t.missing.map((m) => `${m.step}.${m.seat}`)
    if (JSON.stringify([now, gone]) !== JSON.stringify([used, missing]))
      bad(
        '用的不是上游此刻的那几份',
        `${at} 用的 ${used}，缺 ${missing}；此刻是 ${now}，缺 ${gone}`,
      )
  }

  function checkPeople(s: FlowWorkStep) {
    const good = (steps.get(s.id)?.seats ?? []).filter((x) => x.state === 'submitted')
    const by = (step: string, seat: number) => w.latest(step, seat)?.submissions.at(-1)
    const ran = (id: string) => steps.get(id)?.state !== 'skipped'
    for (const seat of good) {
      const mine = by(s.id, seat.seat)
      if (needsModel(w, s) && mine?.model === undefined)
        bad('没登记模型就收了稿', `${mine?.role} 交了 ${s.id}.${seat.seat}`)
      const rivals = [
        ...(placeOfStep(w.def, s)?.different_models
          ? good.filter((x) => x !== seat).map((x) => by(s.id, x.seat))
          : []),
        ...(s.other_model ?? [])
          .filter(ran)
          .flatMap((id) =>
            (steps.get(id)?.seats ?? [])
              .filter((x) => x.state === 'submitted')
              .map((x) => by(id, x.seat)),
          ),
      ]
      if (rivals.some((r) => r?.model === undefined || r.model === mine?.model))
        bad('同一个模型', `${s.id}.${seat.seat} 的 ${mine?.model}`)
    }
  }
}

/** 另一种算法核一遍：每一步是不是真的做完、该跳过、看过了。只看账本，不看 `readRun`。 */
function checkDone(w: World, bad: (rule: Rule, message: string) => never): void {
  const skipped = new Set<string>()
  const lastSubmitted = (step: string, seat: number) => {
    const t = w.latest(step, seat)
    return t?.status === 'done' ? t.submissions.at(-1) : undefined
  }
  const seatsOf = (id: string) => {
    const s = w.def.steps.find((x) => x.id === id)
    return s && !isOwnerStep(s) ? (placeOfStep(w.def, s)?.who.length ?? 0) : 0
  }
  const left = [...w.def.steps]
  const checked = new Set<string>()
  while (left.length > 0) {
    const i = left.findIndex((s) => (s.after ?? []).every((id) => checked.has(id)))
    const [s] = left.splice(i, 1)
    if (s === undefined) return
    checked.add(s.id)
    const ups = (s.after ?? []).filter((id) => !skipped.has(id))
    const [ref, value] = s.when ? (Object.entries(s.when)[0] as [string, string]) : ['', '']
    const [on, field] = ref.split('.') as [string, string]
    const seen = skipped.has(on) ? undefined : lastSubmitted(on, 1)?.choices[field]
    const judge = w.def.steps.find((x) => x.id === on)
    const back = judge && !isOwnerStep(judge) ? judge.back?.when : undefined
    // 走到了这里还说要改，就是使用者说了就用这一版：按通过算。
    const passed = back !== undefined && seen !== undefined && back[field] === seen
    const met = ref === '' || (passed ? value !== seen : seen === value)
    const total = ups.reduce((n, id) => n + seatsOf(id), 0)
    const got = ups
      .flatMap((id) => Array.from({ length: seatsOf(id) }, (_, k) => lastSubmitted(id, k + 1)))
      .filter((x) => x !== undefined).length
    if (got < ((isOwnerStep(s) ? undefined : s.at_least) ?? total) && ups.length > 0)
      bad('没走完就结束', `${s.id} 的前面只到了 ${got} 份`)
    if ((s.after?.length ?? 0) > 0 && (ups.length === 0 || !met)) {
      skipped.add(s.id)
      continue
    }
    const decided = (op: string) =>
      w.facts.findLast(
        (f) =>
          f.kind === 'decided' &&
          f.decision.op === op &&
          'step' in f.decision &&
          f.decision.step === s.id,
      )?.seq ?? 0
    const newest = Math.max(
      0,
      ...w.facts
        .filter(
          (f) =>
            f.kind === 'submitted' && (s.after ?? []).includes(w.tasks.get(f.task_id)?.step ?? ''),
        )
        .map((f) => f.seq),
    )
    if (isOwnerStep(s)) {
      if (decided('seen') <= newest) bad('没走完就结束', `${s.id} 使用者没看过最新的一版`)
      continue
    }
    const last = !w.def.steps.some((x) => x.after?.includes(s.id))
    for (let n = 1; n <= seatsOf(s.id); n++) {
      const mine = lastSubmitted(s.id, n)
      if (mine === undefined && last) bad('没走完就结束', `最后一步 ${s.id}.${n} 没有交`)
      if (mine === undefined || !s.back) continue
      const [key, fix] = Object.entries(s.back.when)[0] as [string, string]
      const at =
        w.facts.find((f) => f.kind === 'submitted' && f.submission_id === mine.id)?.seq ?? 0
      if (mine.choices[key] === fix && decided('use_as_is') <= at)
        bad('没走完就结束', `${s.id} 说要改，还没处理`)
    }
  }
}

/** 停因有"停"以外能点的，而且点了真能解除。 */
function checkPause(w: World, pause: FlowPause): void {
  const none = (why: string) =>
    new Broken('停因没有能解除它的动作', `${JSON.stringify(pause)} ${why}`)
  const c = w.clone()
  const still = () => c.state().pauses.some((p) => samePause(p, pause))
  const click = (d: FlowDecision) => {
    const refused = c.decide(d)
    if (refused !== null) throw none(`点不了 ${d.op}：${refused}`)
  }
  switch (pause.reason) {
    case 'deadline':
      click({ op: 'more_time', hours: 1 })
      break
    case 'back_exhausted':
      if (c.clone().decide({ op: 'use_as_is', step: pause.step }) !== null)
        throw none('不能就用这一版')
      click({ op: 'once_more', step: pause.step })
      break
    case 'person_unfit': {
      const { step, seat } = pause
      const to = c.someone(step, seat)
      if (to === null) throw none('没有人能换')
      click({ op: 'swap', step, seat, to })
      break
    }
    case 'not_enough':
      // 换好一个就重新算，够得着就继续。
      for (let i = 0; i < 9 && still(); i++) {
        const s = c.def.steps.find((x) => x.id === pause.step)
        const lost = c
          .state()
          .steps.filter((x) => x.id === s?.id || s?.after?.includes(x.id))
          .flatMap((x) => x.seats.map((y) => ({ step: x.id, ...y })))
          .find((x) => x.state === 'failed')
        if (lost === undefined) throw none('没有可以换的')
        const to = c.someone(lost.step, lost.seat)
        if (to === null) throw none('没有人能换')
        click({ op: 'swap', step: lost.step, seat: lost.seat, to })
      }
  }
  if (still()) throw none('点了也没有解除')
}

/**
 * 一路点下去，直到不停为止：每次点第一个停因在页面上能点的一样。解除了的不会再回来，份数不够的每点一次少一个
 * 没成的，所以不会绕圈。
 */
function clickThrough(from: World): void {
  const w = from.clone()
  const n = from.seq
  const gone: FlowPause[] = []
  const circle = (why: string) =>
    new Broken('点来点去解不开', `${why}\n之后走了：\n${w.log.join('\n')}`)
  for (;;) {
    const { pauses, steps } = w.state()
    const back = pauses.find((p) => gone.some((x) => samePause(p, x)))
    if (back) throw circle(`解除过的又回来了 ${JSON.stringify(back)}`)
    const [pause] = pauses
    if (pause === undefined || w.ended !== null) return
    const lostNow = () =>
      w
        .state()
        .steps.flatMap((s) => s.seats.map((x) => ({ step: s.id, ...x })))
        .filter((x) => x.state === 'failed')
    const lost = lostNow()
    const swap = (step: string, seat: number): FlowDecision => {
      const to = w.someone(step, seat, n)
      if (to === null) throw circle(`${step}.${seat} 没有人能换`)
      return { op: 'swap', step, seat, to }
    }
    const pick = (): FlowDecision => {
      if (pause.reason === 'deadline') return { op: 'more_time', hours: 24 }
      if (pause.reason === 'back_exhausted')
        return { op: n % 2 ? 'use_as_is' : 'once_more', step: pause.step }
      if (pause.reason === 'person_unfit') return swap(pause.step, pause.seat)
      const after = steps.find((s) => s.id === pause.step)
      const ups = w.def.steps.find((s) => s.id === after?.id)?.after ?? []
      const one = lost.find((x) => x.step === pause.step || ups.includes(x.step))
      if (one === undefined) throw circle('份数不够，又没有能换的')
      return swap(one.step, one.seat)
    }
    const refused = w.decide(pick())
    if (refused !== null) throw circle(`点不了：${refused}`)
    if (!w.state().pauses.some((p) => samePause(p, pause))) gone.push(pause)
    else if (pause.reason !== 'not_enough' || lostNow().length >= lost.length)
      throw circle(`点了也没有更近 ${JSON.stringify(pause)}`)
  }
}

// ---------- 都配合 ----------

/** 交什么：会退回的一步说可以，其余的可选值随 `n` 挑。 */
export function goodChoices(step: FlowWorkStep, n: number): Record<string, string> {
  const fix = step.back ? Object.entries(step.back.when)[0] : undefined
  return Object.fromEntries(
    Object.entries(step.gives).flatMap(([key, give]) => {
      if (!Array.isArray(give)) return []
      const name = key.replace('?', '')
      const fine = give.filter((v) => !(fix && fix[0] === name && fix[1] === v))
      return [[name, fine[n % fine.length] as string]]
    }),
  )
}

/** bot 和使用者都配合，走到结束；走不到就是有死局。 */
export function finishTogether(from: World, n: number): void {
  if (from.ended !== null) return
  const w = from.clone()
  const stuck = (why: string) =>
    new Broken('都配合也走不完', `${why}\n之后走了：\n${w.log.join('\n')}`)
  for (let turn = 0; w.ended === null; turn++) {
    if (turn > 200) throw stuck('走了 200 步还没结束')
    const swap = (step: string, seat: number) => {
      const to = w.someone(step, seat)
      if (to === null) throw stuck(`${step}.${seat} 没有人能换`)
      const refused = w.decide({ op: 'swap', step, seat, to })
      if (refused !== null) throw stuck(`换不了 ${step}.${seat}：${refused}`)
    }
    const state = w.state()
    const [pause] = state.pauses
    if (pause) {
      if (pause.reason === 'deadline') w.decide({ op: 'more_time', hours: 24 })
      else if (pause.reason === 'back_exhausted')
        w.decide({ op: n % 2 ? 'use_as_is' : 'once_more', step: pause.step })
      else if (pause.reason === 'person_unfit') swap(pause.step, pause.seat)
      else {
        const lost = state.steps
          .flatMap((s) => s.seats.map((x) => ({ ...x, step: s.id })))
          .find((x) => x.state === 'failed')
        if (lost === undefined) throw stuck('份数不够，又没有能换的')
        swap(lost.step, lost.seat)
      }
      continue
    }
    const look = state.steps.find((s) => s.state === 'owner_turn')
    if (look) {
      const refused = w.decide({ op: 'seen', step: look.id })
      if (refused !== null) throw stuck(`看过了点不了：${refused}`)
      continue
    }
    const t = [...w.tasks.values()].findLast((x) => LIVE.includes(x.status))
    if (t === undefined) throw stuck('没有可做的')
    if (t.status === 'expired') swap(t.step, t.seat)
    else if (t.status === 'asking') w.answer(t.step, t.seat)
    else if (t.status !== 'working') {
      const refused = w.claim(t.step, t.seat)
      // 名额满了等别人先交，不合适的由使用者换。
      if (refused === 'flow_full') {
        const busy = [...w.tasks.values()].find((x) => x.status === 'working') as SimTask
        const choices = goodChoices(w.workStep(busy.step), n)
        if (w.submit(busy.step, busy.seat, { choices }) !== null) swap(busy.step, busy.seat)
      } else if (refused !== null) swap(t.step, t.seat)
    } else if (w.submit(t.step, t.seat, { choices: goodChoices(w.workStep(t.step), n) }) !== null)
      swap(t.step, t.seat)
  }
  if (w.ended !== 'done') throw stuck('没有走完')
  checkWorld(w)
}
