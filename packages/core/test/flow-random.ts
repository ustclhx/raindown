import { describe, expect, test } from 'bun:test'
import { reach } from '../src/flows/check.ts'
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
    const judge = works().find((s) => after.includes(s.id) && s.back)
    if (judge && chance(r, 0.4))
      return { when: { [`${judge.id}.verdict`]: chance(r, 0.8) ? 'ok' : 'fix' } }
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
      ...(n > 1 && chance(r, 0.5) ? { different_models: true as const } : {}),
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

/** 随便拼很少拼得出来的几种，人是随机的。 */
const SHAPES: ((who: string[], r: Rng) => Pick<FlowDefinition, 'places' | 'steps'>)[] = [
  // 一支可能跳过，汇合的那一步要求和它不是同一个人、同一个模型。
  ([a, b, c, spare]) => ({
    places: placesOf({ sort: [a], long: [b], end: [c] }, { end: [spare] }),
    steps: [
      { id: 'sort', by: 'sort', goal: '分路', gives: { kind: ['x', 'y'] } },
      {
        id: 'long',
        by: 'long',
        goal: '走长的',
        gives,
        after: ['sort'],
        when: { 'sort.kind': 'x' },
      },
      {
        ...{ id: 'end', by: 'end', goal: '收尾', gives, after: ['sort', 'long'] },
        ...{ not_by: ['long'], other_model: ['long'] },
      },
    ],
  }),
  // 复核通过才做下一步。
  ([a, b, c, spare]) => ({
    places: placesOf({ make: [a], check: [b], ship: [c] }, { check: [spare] }),
    steps: [
      { id: 'make', by: 'make', goal: '做出来', gives },
      {
        ...{ id: 'check', by: 'check', goal: '核一遍', after: ['make'], not_by: ['make'] },
        ...{ gives: { verdict: ['ok', 'fix'] }, back: { when: { verdict: 'fix' }, max: 1 } },
      },
      {
        ...{ id: 'ship', by: 'ship', goal: '发出去', gives, after: ['check'] },
        when: { 'check.verdict': 'ok' },
      },
    ],
  }),
  // 几支并行再汇合：有的按结果跳过，有的能退回同一步。
  ([a, b, c, d, e, f], r) => {
    const branch = (id: string): FlowStep => {
      const judge = chance(r, 0.7)
      return {
        ...{ id, by: id, goal: `走 ${id}`, after: ['first'] },
        gives: { ...gives, ...(judge ? { verdict: ['ok', 'fix'] } : {}) },
        ...(judge ? { back: { when: { verdict: 'fix' }, max: 1 } } : {}),
        ...(chance(r, 0.5) ? { when: { 'first.kind': pick(r, ['x', 'y']) } } : {}),
      }
    }
    const spare = [
      { left: [e], right: [f] },
      { left: [e], right: [e, f] },
      { left: [e] },
      { right: [f] },
    ]
    return {
      places: placesOf({ first: [a], left: [b], right: [c], end: [d] }, pick(r, spare)),
      steps: [
        { id: 'first', by: 'first', goal: '分路', gives: { ...gives, kind: ['x', 'y'] } },
        ...some(r, [branch('left'), branch('right')], 2),
        {
          ...{ id: 'end', by: 'end', goal: '汇合', gives, after: ['left', 'right'] },
          ...(chance(r, 0.4) ? { not_by: [pick(r, ['left', 'right'])] } : {}),
          ...(chance(r, 0.4) ? { other_model: [pick(r, ['left', 'right'])] } : {}),
        },
      ],
    }
  },
  // 独立的几份共用候补。
  ([a, b, c, spare]) => ({
    places: placesOf({ draft: [a, b], end: [c] }, { draft: [spare] }),
    steps: [
      { id: 'draft', by: 'draft', goal: '各写一份', gives, separate: true },
      { id: 'end', by: 'end', goal: '合起来', gives, after: ['draft'] },
    ],
  }),
]
const FORK = SHAPES[2] as (typeof SHAPES)[number]
const gives = { text: 'doc' } as const
const placesOf = (
  who: Record<string, (string | undefined)[]>,
  backup: Record<string, (string | undefined)[]>,
): FlowDefinition['places'] =>
  Object.fromEntries(
    Object.entries(who).map(([key, ids]) => [
      key,
      { who: ids as string[], ...(backup[key] ? { backup: backup[key] as string[] } : {}) },
    ]),
  )
const shaped = (r: Rng): FlowDefinition => ({
  ...{ id: 'random', name: '随机', use_when: '测试', limits: { hours: 24, parallel: 2 } },
  // 几支并行的写法最多，多跑一些。
  ...(chance(r, 0.8) ? FORK : pick(r, SHAPES))(
    some(r, PLAIN, 6).map((x) => x.id),
    r,
  ),
})

/** 两个模板占两成半，上面几种占三成半，其余随机拼到过得了核对为止。 */
export function definitionOf(r: Rng, algo: Algo): FlowDefinition {
  const [drafts, check] = flowTemplates().map((t) => t.definition) as [
    FlowDefinition,
    FlowDefinition,
  ]
  const kind = r() % 20
  if (kind < 3) {
    const places = { writer: ['bot-0', 'bot-1', 'bot-2'], lead: ['bot-3'], reviewer: ['bot-1'] }
    const def = fill(drafts, places)
    return { ...def, places: { ...def.places, reviewer: { who: ['bot-1'], backup: ['bot-7'] } } }
  }
  if (kind < 5)
    return {
      ...check,
      places: { maker: { who: ['bot-0'], backup: ['bot-2'] }, checker: { who: ['bot-1'] } },
    }
  if (kind < 12) return shaped(r)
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

const placeWho = (w: World, id: string): readonly string[] => {
  const s = w.def.steps.find((x) => x.id === id)
  return s && !isOwnerStep(s) ? (w.def.places[s.by]?.who ?? []) : []
}
/** 从某一步起，做的人都改成能读外部内容，其余的（含候补）都不能：几支并行时旁边那一支照旧不能。 */
function outsideFrom(w: World, from: string): void {
  const ids = [
    from,
    ...reach(from, (id) => w.def.steps.flatMap((s) => (s.after?.includes(id) ? [s.id] : []))),
  ]
  const who = new Set(ids.flatMap((id) => placeWho(w, id)))
  w.roles = w.roles.map((r) =>
    r.id.startsWith('bot-') ? { ...r, reads_external: who.has(r.id) } : r,
  )
  w.log.push(`从 ${from} 起的人都改成能读外部内容：${[...who].join('、')}`)
  w.settle()
}

/** 第三个数是几支并行的定义里用的分量：少些闲事，多些一起没成、改能不能读和换人。不写就不做。 */
const ACTS: [weight: number, act: Act, fork?: number][] = [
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
    30,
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
      // 多数时候说要改，退回用完才常走得到；旁边还有别的一支时各一半，不然老在头上打转。
      const beside = w.def.steps.filter((s) => s.after?.includes(step.after?.[0] ?? '')).length > 1
      if (step.back && n % (beside ? 2 : 4) !== 0) Object.assign(choices, step.back.when)
      w.submit(t.step, t.seat, { choices, external: outside === true })
    },
    30,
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
      if (!t) return
      w.answer(t.step, t.seat)
      w.settle()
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
      if (!t) return
      w.expire(t.step, t.seat)
      w.settle()
    },
  ],
  [5, click('swap'), 5],
  [
    12,
    (w, n) => {
      // 停着时去解开，不然一停下后面的多半走不到；换人就真的找一个能换的。
      const [pause] = w.state().pauses
      if (pause?.reason === 'deadline') w.decide({ op: 'more_time', hours: 24 })
      const lost = seatsNow(w).filter((s) => s.state === 'failed')
      // 在手的那位中途变得做不了，也要换掉。
      const stuck = seatsNow(w).filter((s) => {
        const mine = w.roleOf(s.who)
        const ask = { step: s.step, seat: s.seat, act: 'continue' } as const
        if (!LIVE.includes(w.latest(s.step, s.seat)?.status ?? 'done')) return false
        return !mine || w.algo.seatUnfit(w.run(), w.now, { ...ask, role: mine }) !== null
      })
      const from = lost.length > 0 ? lost : stuck
      const one = pause?.reason === 'person_unfit' ? pause : from[n % from.length]
      const to = one && w.someone(one.step, one.seat, n >>> 4)
      if (one && to) w.decide({ op: 'swap', step: one.step, seat: one.seat, to })
    },
    12,
  ],
  [2, click('drop')],
  [2, click('rework'), 2],
  [8, click('seen'), 3],
  [4, click('once_more', 'use_as_is'), 4],
  [2, (w, n) => w.later((n % 40) * 60_000)],
  [1, (w) => w.later(24 * HOUR)],
  [
    4,
    (w, n) => {
      w.decide({ op: 'more_time', hours: 1 + (n % 48) })
    },
  ],
  [
    6,
    (w, n) => {
      // 角色变了：移出项目、换模型、清掉模型、能不能读外部内容、能派活了、删掉；过一会儿也可能改回来。
      // 多半是这次运行里的人：别人变了没有影响。
      const mine = w.roles.filter((r) =>
        Object.values(w.def.places).some((p) => p.who.includes(r.id) || p.backup?.includes(r.id)),
      )
      const from = n % 4 > 0 && mine.length > 0 ? mine : w.roles
      const r = from[(n >>> 2) % from.length] as FlowRole
      const i = w.roles.indexOf(r)
      const was = POOL.find((x) => x.id === r.id) ?? r
      const next: FlowRole[] = [
        [{ ...r, workspaces: [] }],
        [{ ...r, workspaces: [WS] }],
        [{ ...r, model: from[(n >>> 16) % from.length]?.model }],
        [{ ...r, model: undefined }],
        [{ ...r, reads_external: !r.reads_external }],
        [{ ...r, can: ['task_create'] }],
        [],
        [was],
        [was],
      ][(n >>> 12) % 9] as FlowRole[]
      w.roles = w.roles.toSpliced(i, 1, ...next)
      w.log.push(`角色 ${r.id} 变成 ${JSON.stringify(next[0] ?? null)}`)
      w.settle()
    },
  ],
  [
    4,
    (w, n) => {
      // 专挑要紧的改登记：做到一半改成和旁边那份一样，跳过的那一步的人清掉登记。
      const relabel = (id: string, model: string | undefined) => {
        w.roles = w.roles.map((r) => (r.id === id ? { ...r, model } : r))
        w.log.push(`角色 ${id} 的模型改成 ${model ?? '没登记'}`)
        w.settle()
      }
      // 独立的两份都在做时：候补移出项目，两份都没成，再把他加回来。
      const shared = w.def.steps.find((s) => !isOwnerStep(s) && s.separate)
      const spare = shared && !isOwnerStep(shared) && w.def.places[shared.by]?.backup?.[0]
      const busy = seatsNow(w).filter((s) => s.step === shared?.id && s.state === 'working')
      if (spare && busy.length > 1) {
        const move = (workspaces: string[]) => {
          w.roles = w.roles.map((r) => (r.id === spare ? { ...r, workspaces } : r))
          w.log.push(`角色 ${spare} ${workspaces.length > 0 ? '加回项目' : '移出项目'}`)
          w.settle()
        }
        move([])
        for (const s of busy.slice(0, 2)) w.fail(s.step, s.seat)
        return move([WS])
      }
      const t = ofStatus(w, n, 'working')
      const beside = t && w.latest(t.step, t.seat === 1 ? 2 : 1)
      if (n % 2 === 0 && t && beside) return relabel(t.to, w.roleOf(beside.to)?.model)
      const skipped = w.state().steps.filter((s) => s.state === 'skipped' && s.seats.length > 0)
      const who = skipped[(n >>> 4) % skipped.length]?.seats[0]?.who
      if (who) relabel(who, undefined)
    },
  ],
  [
    4,
    (w, n) => {
      // 一起改几个人能不能读外部内容。
      if (n % 2 === 0) return outsideFrom(w, pick(() => n >>> 1, w.def.steps).id)
      const mine = [
        ...new Set(Object.values(w.def.places).flatMap((p) => [...p.who, ...(p.backup ?? [])])),
      ]
      const flip = mine.filter((_, i) => ((n >>> i) & 1) === 1)
      w.roles = w.roles.map((r) =>
        flip.includes(r.id) ? { ...r, reads_external: !r.reads_external } : r,
      )
      w.log.push(`${flip.join('、')} 能不能读外部内容反过来`)
      w.settle()
    },
    8,
  ],
  [
    10,
    (w, n) => {
      // 同时在手的几份一个接一个报失败；中间可能有人改了能不能读外部内容、被移出项目。
      const held = [...w.tasks.values()].filter((t) => ['queued', 'working'].includes(t.status))
      const beside = w.state().steps.some((s) => s.state === 'skipped')
      if (new Set(held.map((t) => t.step)).size < 2 && !beside && n % 4 > 0) return
      for (const t of held) if (t.status === 'queued') w.claim(t.step, t.seat)
      const busy = held.filter((t) => t.status === 'working')
      const how = (n >>> 2) % 5
      const at = held[(n >>> 5) % held.length]
      if (at && how < 3) {
        // 从在手的那几步，或者和它们并排、可能已经跳过的那一支起。
        const near = w.def.steps.filter((s) => s.after?.[0] === w.workStep(at.step).after?.[0])
        outsideFrom(w, (near[(n >>> 8) % near.length] as FlowStep).id)
      } else if (at) {
        const over = how === 3 ? { reads_external: true } : { workspaces: [] }
        const one = placeWho(w, at.step)[0]
        w.roles = w.roles.map((r) => (r.id === one ? { ...r, ...over } : r))
        w.log.push(`角色 ${one} 变成 ${JSON.stringify(over)}`)
        w.settle()
      }
      for (const t of busy) if (t.status === 'working') w.fail(t.step, t.seat)
    },
    14,
  ],
  [
    2,
    (w, n) => {
      // 删掉的又接回来。
      const lost = POOL.filter((x) => !w.roles.some((r) => r.id === x.id))
      const back = lost[n % lost.length]
      if (!back) return
      w.roles = [...w.roles, back]
      w.log.push(`角色 ${back.id} 又接回来了`)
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
const FORK_WHEEL = ACTS.flatMap(([, act, n = 0]) => Array.from({ length: n }, () => act))

// ---------- 跑一组 ----------

const ACTS_PER_RUN = 70

/** 容易漏的几种情形，一组里碰到过就记一次；数是四百组里至少要有几组碰到，少了就是随机没在试它。 */
const SEEN = {
  两步并行: 50,
  按结果跳过一支: 60,
  两支都退回过同一步: 4,
  中途改能不能读外部内容: 200,
  中途移出角色: 50,
  几份先后没成: 50,
  有一支跳过时换了没成的人: 15,
  并行的几步各换了人: 8,
} as const
type Seen = keyof typeof SEEN

/** 从账本和运行的样子里认，不看是哪个动作带来的。 */
function notice(w: World, seen: Set<Seen>, from: number, roles: readonly FlowRole[]): void {
  const { steps } = w.state()
  const live = [...w.tasks.values()].filter((t) => LIVE.includes(t.status))
  if (new Set(live.map((t) => t.step)).size > 1) seen.add('两步并行')
  const skipped = steps.some(
    (s) => s.state === 'skipped' && w.def.steps.find((x) => x.id === s.id)?.when,
  )
  if (skipped) seen.add('按结果跳过一支')
  const back = steps.filter((s) => s.backs > 0).map((s) => w.def.steps.find((x) => x.id === s.id))
  if (new Set(back.map((s) => s?.after?.[0])).size < back.length) seen.add('两支都退回过同一步')
  const inRun = (id: string) =>
    Object.values(w.def.places).some((p) => p.who.includes(id) || p.backup?.includes(id))
  for (const old of roles.filter((r) => inRun(r.id))) {
    const now = w.roleOf(old.id)
    if (now && now.reads_external !== old.reads_external) seen.add('中途改能不能读外部内容')
    if (old.workspaces.length > 0 && now?.workspaces.length === 0) seen.add('中途移出角色')
  }
  const facts = w.facts.slice(from)
  const stepsOf = (kind: 'failed' | 'backup') =>
    facts.flatMap((f) => (f.kind === kind ? [w.tasks.get(f.task_id)?.step] : []))
  if (stepsOf('failed').length > 1) seen.add('几份先后没成')
  if (new Set(stepsOf('backup')).size > 1) seen.add('并行的几步各换了人')
  const swapped = facts.some((f) => f.kind === 'decided' && f.decision.op === 'swap')
  if (skipped && swapped && stepsOf('backup').length > 0) seen.add('有一支跳过时换了没成的人')
}

/** 照这串数走一遍；查不过就抛 `Broken`，带着走到那时的事件。 */
function play(seed: number, algo: Algo, numbers: readonly number[], seen = new Set<Seen>()): World {
  const r = rngOf(seed)
  const def = definitionOf(r, algo)
  const w = new World(def, [...POOL], algo)
  const wheel = def.places.left ? FORK_WHEEL : WHEEL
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
    const roles = w.roles
    const from = w.facts.length
    guard(() => {
      ;(wheel[n % wheel.length] as Act)(w, n >>> 8, old)
      checkWorld(w, before)
      // 大约每十步抽一处，从这里起都配合。
      if (i % 11 === n % 11) finishTogether(w, n)
    })
    notice(w, seen, from, roles)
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
export function tryBroken(
  seed: number,
  algo: Algo = REAL,
  shrink = true,
  seen?: Set<Seen>,
): Failure | null {
  const fails = (numbers: readonly number[]): (Broken & { log?: string[] }) | null => {
    try {
      play(seed, algo, numbers, seen)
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
        const count = new Map<string, number>()
        for (let i = 0; i < PER_FILE; i++) {
          const seen = new Set<Seen>()
          const failure = tryBroken(file * 100_000 + i, REAL, true, seen)
          if (failure) throw new Error(failure.text)
          for (const x of seen) count.set(x, (count.get(x) ?? 0) + 1)
        }
        // 够不够多只在跑满四百组时看：本机十几组，碰没碰到只是种子的巧合。
        if (PER_FILE < 400) return
        const few = Object.entries(SEEN).filter(([what, least]) => (count.get(what) ?? 0) < least)
        expect(
          few.map(([what, least]) => `${what} 只有 ${count.get(what) ?? 0} 组，要 ${least}`),
        ).toEqual([])
      },
      { timeout: 120_000 },
    )
  })
  test('随机拼的定义写法也都对', () => {
    for (let i = 0; i < 40; i++)
      expect(parseFlow(definitionOf(rngOf(file * 100_000 + i), REAL))).toMatchObject({ ok: true })
  })
}
