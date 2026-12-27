import { describe, expect, test } from 'bun:test'
import {
  type FlowDecision,
  type FlowDefinition,
  type FlowRole,
  type FlowStep,
  type FlowWorkStep,
  flowTemplates,
  isOwnerStep,
  parseFlow,
} from '../src/index.ts'
import {
  type Algo,
  Broken,
  checkWorld,
  finishTogether,
  goodChoices,
  HOUR,
  LIVE,
  REAL,
  type Rule,
  role,
  type SimTask,
  World,
  WS,
} from './flow-sim.ts'

/**
 * 随机试跑（add-flows 2.4）：一个种子定下一份定义和一串数，每个数是一个动作。查不过时把那串数逐段删短，
 * 打印种子和最短的事件序列。
 */

export type Rng = () => number
/** 返回 0 到 2^32 之间的整数。 */
export function rngOf(seed: number): Rng {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return (t ^ (t >>> 14)) >>> 0
  }
}
const chance = (r: Rng, p: number) => r() / 2 ** 32 < p
const pick = <T>(r: Rng, list: readonly T[]): T => list[r() % list.length] as T
const some = <T>(r: Rng, list: readonly T[], n: number): T[] => {
  const rest = [...list]
  return Array.from(
    { length: Math.min(n, rest.length) },
    () => rest.splice(r() % rest.length, 1)[0],
  ) as T[]
}

// ---------- 定义 ----------

const READERS = Array.from({ length: 10 }, (_, i) => role(`out-${i}`, { reads_external: true }))
const PLAIN = Array.from({ length: 14 }, (_, i) => role(`bot-${i}`))
export const POOL: readonly FlowRole[] = [...PLAIN, ...READERS]
/** 标识故意有和内置属性同名的。 */
const NAMES = ['constructor', 'b', 'to-string', 'd', 'e', 'f', 'g']

/** 随便拼一份，不保证过得了核对。 */
function guess(r: Rng): FlowDefinition {
  const count = 1 + (r() % 6)
  // 从第几步起是能读外部内容的人；大多数全都不能。
  const outside = chance(r, 0.35) ? r() % (count + 1) : count + 1
  const steps: FlowStep[] = []
  const places: FlowDefinition['places'] = {}
  const seats = new Map<string, number>()
  const taken = new Set<string>()
  const works = () => steps.filter((s): s is FlowWorkStep => !isOwnerStep(s))
  const upsOf = (max: number): string[] => {
    const free = steps.filter((s) => !(taken.has(s.id) && (seats.get(s.id) ?? 0) > 1))
    const loose = free.filter((s) => !taken.has(s.id))
    const from = some(r, loose.length > 0 && chance(r, 0.7) ? loose : free, 1 + (r() % max))
    return from.map((s) => s.id)
  }
  const whenOf = (after: readonly string[]) => {
    const on = works().find((s) => after.includes(s.id) && Array.isArray(s.gives.kind))
    return on && chance(r, 0.6) ? { when: { [`${on.id}.kind`]: pick(r, ['x', 'y']) } } : {}
  }
  const lookAt = (id: string, after: string[]): FlowStep | null => {
    const single = works().filter((s) => seats.get(s.id) === 1)
    if (single.length === 0) return null
    // 偏向看可能会跳过的那一步：稿子在不在，难就难在这里。
    const maybe = single.filter((s) => s.when)
    const shown = pick(r, maybe.length > 0 && chance(r, 0.7) ? maybe : single)
    return { id, by: 'owner', after, shows: `${shown.id}.text`, ...whenOf(after) }
  }
  for (let i = 0; i < count; i++) {
    const id = NAMES[i] as string
    const after = i === 0 || chance(r, 0.12) ? [] : upsOf(3)
    if (after.length > 0 && chance(r, 0.12)) {
      const look = lookAt(id, after)
      if (look) {
        steps.push(look)
        for (const up of after) taken.add(up)
        continue
      }
    }
    const n = chance(r, 0.6) ? 1 : 2 + (r() % 2)
    const pool = (i >= outside ? READERS : PLAIN).map((x) => x.id)
    const people = some(r, pool, n + (r() % 3))
    const backup = people.slice(n)
    places[id] = {
      who: people.slice(0, n),
      ...(backup.length > 0 ? { backup } : {}),
      ...(n > 1 && chance(r, 0.3) ? { different_models: true as const } : {}),
    }
    const up = after.length === 1 ? (after[0] as string) : null
    const most = up === null ? 0 : (seats.get(up) ?? 0)
    const back = up !== null && most === 1 && n === 1 && chance(r, 0.6)
    const earlier = works().map((s) => s.id)
    steps.push({
      id,
      by: id,
      goal: `做 ${id}`,
      gives: {
        text: 'doc',
        ...(n === 1 && chance(r, 0.6) ? { [chance(r, 0.2) ? 'kind?' : 'kind']: ['x', 'y'] } : {}),
        ...(back ? { verdict: ['ok', 'fix'] } : {}),
      },
      ...(after.length > 0 ? { after, ...whenOf(after) } : {}),
      ...(most > 1 && chance(r, 0.6) ? { at_least: 1 + (r() % most) } : {}),
      ...(n > 1 && chance(r, 0.6) ? { separate: true as const } : {}),
      ...(earlier.length > 0 && chance(r, 0.4) ? { not_by: some(r, earlier, 1) } : {}),
      ...(earlier.length > 0 && chance(r, 0.3) ? { other_model: some(r, earlier, 1) } : {}),
      ...(back ? { back: { when: { verdict: 'fix' }, max: chance(r, 0.7) ? 1 : 2 } } : {}),
    })
    seats.set(id, n)
    for (const x of after) taken.add(x)
  }
  const ends = steps.filter((s) => !taken.has(s.id)).map((s) => s.id)
  const look = ends.length > 1 || chance(r, 0.6) ? lookAt('look', ends) : null
  if (look) steps.push(look)
  return {
    id: 'random',
    name: '随机',
    use_when: '测试',
    places,
    limits: { hours: 24, parallel: 1 + (r() % 4) },
    steps,
  }
}

const fill = (def: FlowDefinition, who: Record<string, string[]>): FlowDefinition => ({
  ...def,
  places: Object.fromEntries(
    Object.entries(def.places).map(([key, p]) => [
      key,
      { ...p, who: who[key] as string[], backup: ['bot-8', 'bot-9'] },
    ]),
  ),
})

/** 两个模板占三成，其余随机拼到过得了核对为止。 */
export function definitionOf(r: Rng, algo: Algo): FlowDefinition {
  const [drafts, check] = flowTemplates().map((t) => t.definition) as [
    FlowDefinition,
    FlowDefinition,
  ]
  const kind = r() % 10
  if (kind < 2) {
    const places = { writer: ['bot-0', 'bot-1', 'bot-2'], lead: ['bot-3'], reviewer: ['bot-1'] }
    const def = fill(drafts, places)
    return { ...def, places: { ...def.places, reviewer: { who: ['bot-1'], backup: ['bot-7'] } } }
  }
  if (kind < 3)
    return {
      ...check,
      places: { maker: { who: ['bot-0'], backup: ['bot-2'] }, checker: { who: ['bot-1'] } },
    }
  for (;;) {
    const def = guess(r)
    if (algo.checkFlow(def, { workspace: WS, roles: POOL }).length === 0) return def
  }
}

// ---------- 动作 ----------

type Act = (w: World, n: number, old: Old) => void
interface Old {
  claims: { task: SimTask; claim: string }[]
  pages: { seq: number; decision: FlowDecision }[]
}

const seatsNow = (w: World) =>
  w.state().steps.flatMap((s) => s.seats.map((x) => ({ ...x, step: s.id })))
const ofStatus = (w: World, n: number, ...status: SimTask['status'][]): SimTask | undefined => {
  const found = [...w.tasks.values()].filter((t) => status.includes(t.status))
  return found[n % found.length]
}

/** 使用者此刻可能点的；点不点得了问算法。 */
function decisionsOf(w: World, n: number): FlowDecision[] {
  const to = (w.roles[n % w.roles.length] as FlowRole).id
  return w.state().steps.flatMap(({ id: step, seats }): FlowDecision[] => [
    ...(['seen', 'once_more', 'use_as_is'] as const).map((op) => ({ op, step })),
    ...seats.flatMap(({ seat }): FlowDecision[] => [
      { op: 'rework', step, seat, note: '再改改' },
      { op: 'swap', step, seat, to },
      { op: 'drop', step, seat },
    ]),
  ])
}
const clickable = (w: World, n: number, ...ops: FlowDecision['op'][]): FlowDecision | undefined => {
  const found = decisionsOf(w, n).filter(
    (d) => ops.includes(d.op) && w.algo.decisionProblem(w.run(), w.now, d) === null,
  )
  return found[n % found.length]
}
const click =
  (...ops: FlowDecision['op'][]): Act =>
  (w, n) => {
    const d = clickable(w, n, ...ops)
    if (d) w.decide(d)
  }

/** 旧的写不进去：什么都没变。 */
function refusedClean(w: World, what: string, act: () => string | null): void {
  const before = w.facts.length
  if (act() === null || w.facts.length !== before)
    throw new Broken('和账本说的不一样', `${what}写进去了`)
}

const ACTS: [weight: number, act: Act][] = [
  [
    30,
    (w, n) => {
      const t = ofStatus(w, n, 'queued', 'answered')
      if (!t) return
      const working = w.state().working
      const fresh = t.status === 'queued'
      if (w.claim(t.step, t.seat) !== null || !fresh) return
      if (working >= w.def.limits.parallel)
        throw new Broken('超过同时在做的上限', `已经有 ${working} 份在做，又领走了一份`)
      if (w.noted.length > 0) throw new Broken('停着还放行', '停下时新领到了')
    },
  ],
  [
    30,
    (w, n) => {
      const t = ofStatus(w, n, 'working')
      if (!t) return
      const step = w.workStep(t.step)
      const outside = w.roleOf(t.claim?.role ?? '')?.reads_external && n % 3 === 0
      const choices = Object.fromEntries(
        Object.entries(step.gives).flatMap(([key, give], i) =>
          Array.isArray(give) && !(key.endsWith('?') && n % 5 === 0)
            ? [[key.replace('?', ''), give[(n >>> (4 + i)) % give.length] as string]]
            : [],
        ),
      )
      // 多数时候说要改，退回用完才常走得到。
      if (step.back && n % 4 !== 0) Object.assign(choices, step.back.when)
      w.submit(t.step, t.seat, { choices, external: outside === true })
    },
  ],
  [
    4,
    (w, n) => {
      const t = ofStatus(w, n, 'working', 'asking')
      if (t) w.fail(t.step, t.seat)
    },
  ],
  [
    4,
    (w, n) => {
      const t = ofStatus(w, n, 'working')
      const outside = w.roleOf(t?.claim?.role ?? '')?.reads_external && n % 2 === 0
      if (t) w.ask(t.step, t.seat, outside === true)
    },
  ],
  [
    4,
    (w, n) => {
      const t = ofStatus(w, n, 'asking')
      if (t) w.answer(t.step, t.seat)
    },
  ],
  [
    2,
    (w, n) => {
      const t = ofStatus(w, n, 'asking')
      if (t) w.submit(t.step, t.seat, { choices: goodChoices(w.workStep(t.step), n) })
    },
  ],
  [
    2,
    (w, n) => {
      // 换会话接着做。
      const t = ofStatus(w, n, 'working', 'asking')
      if (t) w.claim(t.step, t.seat)
    },
  ],
  [
    2,
    (w, n) => {
      const t = ofStatus(w, n, 'working')
      if (t) w.expire(t.step, t.seat)
    },
  ],
  [5, click('swap')],
  [2, click('drop')],
  [2, click('rework')],
  [3, click('seen')],
  [4, click('once_more', 'use_as_is')],
  [2, (w, n) => w.later((n % 40) * 60_000)],
  [1, (w) => w.later(24 * HOUR)],
  [
    4,
    (w, n) => {
      w.decide({ op: 'more_time', hours: 1 + (n % 48) })
    },
  ],
  [
    4,
    (w, n) => {
      // 角色变了：移出项目、换模型、能派活了、删掉；过一会儿也可能改回来。
      const i = n % w.roles.length
      const r = w.roles[i] as FlowRole
      const was = POOL.find((x) => x.id === r.id) ?? r
      const next: FlowRole[] = [
        [{ ...r, workspaces: [] }],
        [{ ...r, model: `model-bot-${(n >>> 8) % 14}` }],
        [{ ...r, can: ['task_create'] }],
        [],
        [was],
        [was],
      ][(n >>> 4) % 6] as FlowRole[]
      w.roles = w.roles.toSpliced(i, 1, ...next)
      w.log.push(`角色 ${r.id} 变成 ${JSON.stringify(next[0] ?? null)}`)
      w.settle()
    },
  ],
  [2, (w) => w.touch()],
  [
    4,
    (w, n, old) => {
      const stale = old.claims.filter(({ task, claim }) => task.claim?.id !== claim)
      const one = stale[n % stale.length]
      if (!one) return
      // 旧领取再交：算法此刻认的不能是它。
      if (seatsNow(w).some((s) => s.claim_id === one.claim))
        throw new Broken('和账本说的不一样', '作废的领取还算数')
      if (w.latest(one.task.step, one.task.seat) === one.task)
        refusedClean(w, '作废的领取', () =>
          w.submit(one.task.step, one.task.seat, { claim: one.claim }),
        )
    },
  ],
  [
    4,
    (w, n, old) => {
      const stale = old.pages.filter((p) => p.seq !== w.seq)
      const one = stale[n % stale.length]
      if (!one) return
      if (w.state().seq === one.seq)
        throw new Broken('和账本说的不一样', '有了新事件，页面上的序号没变，旧页面还能点')
      refusedClean(w, '旧页面上的决定', () => w.decide(one.decision, one.seq))
    },
  ],
  [
    1,
    (w, n) => {
      if (n % 8 === 0) w.decide({ op: 'stop' })
    },
  ],
]
const WHEEL = ACTS.flatMap(([weight, act]) => Array.from({ length: weight }, () => act))

// ---------- 跑一组 ----------

const ACTS_PER_RUN = 70

/** 照这串数走一遍；查不过就抛 `Broken`，带着走到那时的事件。 */
function play(seed: number, algo: Algo, numbers: readonly number[]): World {
  const r = rngOf(seed)
  const def = definitionOf(r, algo)
  const w = new World(def, [...POOL], algo)
  const old: Old = { claims: [], pages: [] }
  const guard = (act: () => void) => {
    try {
      act()
    } catch (e) {
      if (e instanceof Broken) (e as Broken & { log?: string[] }).log = w.log
      throw e
    }
  }
  guard(() => {
    w.settle()
    checkWorld(w)
  })
  for (const [i, n] of numbers.entries()) {
    if (w.ended !== null) break
    const run = JSON.stringify({ run: w.run(), now: w.now })
    const before = { json: run, state: JSON.stringify(w.state()) }
    guard(() => {
      const noted = w.noted.length
      const from = w.facts.length
      ;(WHEEL[n % WHEEL.length] as Act)(w, n >>> 8, old)
      // 停着的这一批里不许有新开始的。
      if (noted > 0 && w.noted.length > 0)
        if (w.facts.slice(from).some((f) => f.kind === 'created' || f.kind === 'reworked'))
          throw new Broken('停着还放行', '还有停因，又开始了新的')
      checkWorld(w, before)
      // 大约每十步抽一处，从这里起都配合。
      if (i % 11 === n % 11) finishTogether(w, n)
    })
    for (const task of w.tasks.values())
      if (LIVE.includes(task.status) && task.claim) old.claims.push({ task, claim: task.claim.id })
    const decision = clickable(w, n, 'seen', 'drop', 'rework')
    if (decision) old.pages.push({ seq: w.state().seq, decision })
  }
  guard(() => finishTogether(w, seed))
  return w
}

const numbersOf = (seed: number): number[] => {
  const r = rngOf(seed ^ 0x5bd1e995)
  return Array.from({ length: ACTS_PER_RUN }, r)
}

export interface Failure {
  seed: number
  rule: Rule
  text: string
}

/** 跑一个种子；不过就把动作删到最短，返回种子和事件序列。 */
export function tryBroken(seed: number, algo: Algo = REAL, shrink = true): Failure | null {
  const fails = (numbers: readonly number[]): (Broken & { log?: string[] }) | null => {
    try {
      play(seed, algo, numbers)
      return null
    } catch (e) {
      if (e instanceof Broken) return e
      throw e
    }
  }
  let numbers = numbersOf(seed)
  let error = fails(numbers)
  if (error === null) return null
  const { rule } = error
  for (let size = shrink ? numbers.length >> 1 : 0; size >= 1; size >>= 1)
    for (let at = 0; at < numbers.length; ) {
      const less = numbers.toSpliced(at, size)
      const e = fails(less)
      if (e?.rule === rule) {
        numbers = less
        error = e
      } else at += size
    }
  const text = [
    `种子 ${seed}，${numbers.length} 个动作`,
    error.message,
    `定义：${JSON.stringify(definitionOf(rngOf(seed), algo))}`,
    '事件：',
    ...(error.log ?? []).map((line) => `  ${line}`),
  ].join('\n')
  return { seed, rule, text }
}

/** 云端六个文件同时跑，合计两千四百组；本机每个文件跑一小份。 */
const PER_FILE = process.env.CI ? 400 : 15

export function randomRuns(file: number): void {
  describe(`随机试跑第 ${file} 份`, () => {
    test(
      `${PER_FILE} 组：每一步都站得住，从哪里起都走得完`,
      () => {
        for (let i = 0; i < PER_FILE; i++) {
          const failure = tryBroken(file * 100_000 + i)
          if (failure) throw new Error(failure.text)
        }
      },
      { timeout: 120_000 },
    )
  })
  test('随机拼的定义写法也都对', () => {
    for (let i = 0; i < 40; i++)
      expect(parseFlow(definitionOf(rngOf(file * 100_000 + i), REAL))).toMatchObject({ ok: true })
  })
}
