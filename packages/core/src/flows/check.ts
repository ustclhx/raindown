import { FLOW_SEATS_MAX } from '../ledger/basis.ts'
import { hasActCapability, sameModel } from '../principals/types.ts'
import { flowPersonName } from './person-name.ts'
import {
  FLOW_RUN_SEATS_MAX,
  type FlowDefinition,
  type FlowGive,
  type FlowPlace,
  type FlowProblem,
  type FlowProblemCode,
  type FlowStep,
  type FlowWorkStep,
  flowSeats,
  giveName,
  giveOptional,
  isOwnerStep,
  placeOfStep,
} from './schema.ts'
import type { CheckFlow } from './types.ts'

/**
 * 保存、开跑时核整份定义（add-flows D1 的表）：写法已经由 `parseFlow` 核过，这里核对着别的步骤、位置和角色
 * 才看得出的，一次列出全部问题。
 */

// ---------- 步骤之间的关系，推进也用 ----------

/** 从 `from` 顺着 `next` 能走到的全部步骤；不含自己，除非绕得回来。 */
export function reach(from: string, next: (id: string) => readonly string[]): Set<string> {
  const seen = new Set<string>()
  const todo = [...next(from)]
  for (let id = todo.pop(); id !== undefined; id = todo.pop()) {
    if (seen.has(id)) continue
    seen.add(id)
    todo.push(...next(id))
  }
  return seen
}

/** 交的东西会直接给到哪几步：接在后面的，和说要改时退回的那一步。 */
export const givesTo = (def: FlowDefinition, id: string): string[] => {
  const step = def.steps.find((s) => s.id === id)
  const back = step !== undefined && !isOwnerStep(step) && step.back ? (step.after ?? []) : []
  return [...def.steps.filter((s) => s.after?.includes(id)).map((s) => s.id), ...back]
}

/** 只有一项的条件拆开：看哪个键、要哪个值。 */
export const oneOf = (when: Record<string, string>): [key: string, value: string] =>
  Object.entries(when)[0] as [string, string]

/** "步骤.字段"拆开。 */
export const stepField = (ref: string): [step: string, field: string] => {
  const dot = ref.indexOf('.')
  return [ref.slice(0, dot), ref.slice(dot + 1)]
}

/** 这一步要交的某一项；没有是 undefined。 */
const giveOf = (step: FlowWorkStep, field: string): { key: string; give: FlowGive } | undefined => {
  const found = Object.entries(step.gives).find(([key]) => giveName(key) === field)
  return found && { key: found[0], give: found[1] }
}

const everyone = (place: FlowPlace | undefined): string[] => [
  ...new Set([...(place?.who ?? []), ...(place?.backup ?? [])]),
]

/** 会退回的一步通过时，那一项一定是哪个值；可以不填、或者另外不止一个值的说不准。 */
function passedBy(def: FlowDefinition, id: string): [ref: string, value: string] | null {
  const step = def.steps.find((s) => s.id === id)
  if (!step || isOwnerStep(step) || !step.back) return null
  const [field, fix] = oneOf(step.back.when)
  const found = giveOf(step, field)
  if (!found || giveOptional(found.key) || !Array.isArray(found.give)) return null
  const rest = found.give.filter((v) => v !== fix)
  return rest.length === 1 ? [`${id}.${field}`, rest[0] as string] : null
}

/**
 * 使用者这一步轮到了，要看的那一步是不是一定跑过（`shows` 的判法，见 `CheckFlow`）。从"轮到了"出发，
 * 按跑了就一定满足的条件推到不能再推：推得出那一步跑了，或者同一个字段要等于两个值，就不会出现没稿子的情形。
 * 会退回的一步，后面能往下走就是通过了（说了可以，或者使用者说就用这一版）：要退回的那个值不会成立。
 */
function surelyRan(def: FlowDefinition, look: FlowStep, shown: string): boolean {
  const ran = new Set<string>([look.id])
  const chosen = new Map<string, string>()
  for (let size = -1; size !== ran.size + chosen.size; ) {
    size = ran.size + chosen.size
    for (const s of def.steps) {
      const after = s.after ?? []
      const [ref, value] = s.when ? oneOf(s.when) : []
      const holds = ref === undefined || chosen.get(ref) === value
      if (after.length === 0 || (holds && after.some((id) => ran.has(id)))) ran.add(s.id)
      if (!ran.has(s.id)) continue
      if (after.length === 1) ran.add(after[0] as string)
      const known: [ref: string, value: string][] = ref && value ? [[ref, value]] : []
      if (ref !== undefined) ran.add(stepField(ref)[0])
      for (const id of after) {
        const passed = ran.has(id) && passedBy(def, id)
        if (passed) known.push(passed)
      }
      for (const [on, is] of known) {
        if ((chosen.get(on) ?? is) !== is) return true
        chosen.set(on, is)
      }
    }
  }
  return ran.has(shown)
}

// ---------- 核对 ----------

export const checkFlow: CheckFlow = (def, { workspace, roles }) => {
  const out: FlowProblem[] = []
  const add = (at: string, code: FlowProblemCode, message: string, who?: string[]) => {
    out.push({ at, code, message, ...(who ? { who } : {}) })
  }
  const role = (id: string) => roles.find((r) => r.id === id)
  const name = (id: string) => flowPersonName(roles, id)
  const names = (ids: readonly string[]) => ids.map(name).join('、')

  const steps = new Map<string, FlowStep>()
  for (const s of def.steps) {
    if (steps.has(s.id)) add(`steps.${s.id}.id`, 'duplicate', `有两步都叫 ${s.id}，改掉其中一个`)
    else steps.set(s.id, s)
  }
  const all = [...steps.values()]
  /** 接着的几步，引用不到的不算：另外单独报。 */
  const after = (id: string) => (steps.get(id)?.after ?? []).filter((up) => steps.has(up))
  const before = new Map(all.map((s) => [s.id, reach(s.id, after)]))
  const nextOf = (id: string) => all.filter((s) => s.after?.includes(id))
  /** 几个位置；使用者看的一步没有位置，位置引用不到的不知道有几个。 */
  const seatsOf = (s: FlowStep): number | undefined =>
    isOwnerStep(s) ? 0 : placeOfStep(def, s)?.who.length
  const work = (id: string): FlowWorkStep | undefined => {
    const s = steps.get(id)
    return s && !isOwnerStep(s) ? s : undefined
  }

  // 引用
  const used = new Set(all.map((s) => s.by))
  for (const place of Object.keys(def.places))
    if (!used.has(place))
      add(`places.${place}`, 'unused_place', `没有一步用到 ${place} 这个位置，删掉它`)
  for (const s of all) {
    const at = `steps.${s.id}`
    for (const id of s.after ?? [])
      if (!steps.has(id)) add(`${at}.after`, 'missing_ref', `没有 ${id} 这一步，改成有的那一步`)
    if (!isOwnerStep(s) && !placeOfStep(def, s))
      add(`${at}.by`, 'missing_ref', `没有 ${s.by} 这个位置，改成有的那一个`)
  }

  // 先后：互相等的一圈只报一次；排在它们后面的永远轮不到。
  const circles = all.filter((s) => before.get(s.id)?.has(s.id))
  const told = new Set<string>()
  for (const s of circles) {
    if (told.has(s.id)) continue
    const ring = circles.filter((x) => before.get(s.id)?.has(x.id) && before.get(x.id)?.has(s.id))
    for (const x of ring) told.add(x.id)
    add(
      `steps.${s.id}.after`,
      'cycle',
      ring.length === 1
        ? '这一步在等它自己，改掉它的先后'
        : `${ring.map((x) => x.id).join('、')} 这几步互相等着，谁也开始不了，改掉其中一步的先后`,
    )
  }
  for (const s of all)
    if (!told.has(s.id) && circles.some((c) => before.get(s.id)?.has(c.id)))
      add(`steps.${s.id}.after`, 'unreachable', '前面有几步互相等着，永远轮不到这一步')
  const ends = all.filter((s) => nextOf(s.id).length === 0)
  if (ends.length > 1)
    add(
      '',
      'many_ends',
      `最后一步只能有一个，现在有 ${ends.length} 个：${ends.map((s) => s.id).join('、')}。再加一步把它们接起来，或者删掉多的`,
    )

  // 每一步自己的写法
  for (const s of all) {
    const at = `steps.${s.id}`
    const ups = (s.after ?? []).flatMap((id) => steps.get(id) ?? [])
    const counts = ups.map(seatsOf)
    const known = counts.every((n) => n !== undefined)
    const total = counts.reduce<number>((a, n) => a + (n ?? 0), 0)
    if (total > FLOW_SEATS_MAX)
      add(
        `${at}.after`,
        'too_many_upstream',
        `前面合计 ${total} 份，一步最多接 ${FLOW_SEATS_MAX} 份，减几个人或分两步合`,
      )
    for (const up of ups)
      if ((seatsOf(up) ?? 0) > 1 && nextOf(up.id)[0] !== s)
        add(
          `${at}.after`,
          'fan_out',
          `${up.id} 是几个人一起做的，后面只能接一步，现在已经接了 ${nextOf(up.id)[0]?.id}。先合成一份，再给别的步骤用`,
        )
    if (s.when) checkWhen(s, s.when)
    if (isOwnerStep(s)) {
      checkShows(s, s.shows)
      continue
    }
    if (s.at_least !== undefined) {
      if (s.after?.length !== 1)
        add(
          `${at}.at_least`,
          'at_least',
          '最少几份只能写在只接一步的地方；接几步的，每一份都要到齐，删掉这一项',
        )
      else if (known && s.at_least > total)
        add(`${at}.at_least`, 'at_least', `前面一共只有 ${total} 份，最少份数不能写 ${s.at_least}`)
    }
    if (s.back) checkBack(s, s.back.when)
    const place = placeOfStep(def, s)
    if (s.separate && place) {
      if (place.who.length < 2)
        add(`${at}.separate`, 'separate', '互相看不到的一步至少要两个人，再加一个')
      const twice = (place.backup ?? []).filter((id) => place.who.includes(id))
      if (twice.length > 0)
        add(
          `places.${s.by}.backup`,
          'separate',
          `${names(twice)} 已经在写其中一份，不能再当候补，换一个`,
          twice,
        )
    }
    const mine = everyone(place)
    const selves = new Set<string>()
    for (const [id, theirs] of earlier(s, 'not_by')) {
      const same = mine.filter((who) => theirs.includes(who))
      for (const who of same) selves.add(`${id} ${who}`)
      if (same.length > 0)
        add(
          `${at}.not_by`,
          'same_person',
          `${names(same)} 也在做前面的 ${id}，不能自己核自己，换一个`,
          same,
        )
    }
    for (const [id, theirs] of earlier(s, 'other_model')) {
      noModel(`${at}.other_model`, [...mine, ...theirs])
      sameModels(
        `${at}.other_model`,
        mine.flatMap((a) => theirs.map((b): [string, string] => [a, b])),
        (who) => selves.has(`${id} ${who}`),
      )
    }
  }
  const total = flowSeats(def)
  if (total > FLOW_RUN_SEATS_MAX)
    add('', 'too_many_seats', `一次有 ${total} 份活，最多 ${FLOW_RUN_SEATS_MAX} 份，减几个人或几步`)

  // 人
  for (const [key, place] of Object.entries(def.places)) {
    for (const list of ['who', 'backup'] as const)
      for (const id of place[list] ?? []) {
        const at = `places.${key}.${list}`
        const r = role(id)
        if (r === undefined) add(at, 'person_missing', `${name(id)} 不在了，换一个`, [id])
        else {
          if (!r.workspaces.includes(workspace))
            add(at, 'person_workspace', `${name(id)} 不能进这个项目，先把项目加给它，或者换一个`, [
              id,
            ])
          if (hasActCapability(r.can))
            add(at, 'person_dispatches', `${name(id)} 能派活，不能接只读的活，换一个`, [id])
        }
      }
    if (!place.different_models) continue
    const ids = everyone(place)
    noModel(`places.${key}.who`, ids)
    sameModels(
      `places.${key}.who`,
      ids.flatMap((a, i) => ids.slice(i + 1).map((b): [string, string] => [a, b])),
    )
  }
  checkReaders()
  return out

  /** `not_by`、`other_model` 指的每一步和那一步的人；引用不对的在这里报。 */
  function earlier(s: FlowWorkStep, key: 'not_by' | 'other_model'): [string, string[]][] {
    return (s[key] ?? []).flatMap((id): [string, string[]][] => {
      const at = `steps.${s.id}.${key}`
      const other = work(id)
      if (!other) add(at, 'missing_ref', `没有 ${id} 这一步，改成前面由 bot 做的一步`)
      else if (id === s.id || !before.get(s.id)?.has(id))
        add(at, 'not_before', `${id} 不在这一步前面，改成前面的一步`)
      else return [[id, everyone(placeOfStep(def, other))]]
      return []
    })
  }

  /** 看的那一项是不是可选值、有没有这个值。 */
  function choiceProblem(step: FlowWorkStep, field: string, value: string) {
    const give = giveOf(step, field)?.give
    if (give === undefined) return ['missing_ref', `${step.id} 不交 ${field} 这一项`] as const
    if (!Array.isArray(give)) return ['kind', `${field} 不是可选值，只能看可选值`] as const
    return give.includes(value)
      ? null
      : (['missing_ref', `${field} 没有 ${value} 这个值，只有 ${give.join('、')}`] as const)
  }

  function checkWhen(s: FlowStep, when: Record<string, string>) {
    const at = `steps.${s.id}.when`
    const [ref, value] = oneOf(when)
    const [id, field] = stepField(ref)
    const seen = work(id)
    if (!seen) return add(at, 'missing_ref', `没有 ${id} 这一步，改成前面由 bot 做的一步`)
    if (!s.after?.includes(id))
      add(at, 'when', `只能看自己直接接着的一步，把 ${id} 写进 after，或者改看别的`)
    if ((seatsOf(seen) ?? 1) !== 1)
      add(at, 'when', `${id} 有几个人各交各的，听谁的说不清；决定往哪走的那一步只能有一个人`)
    const problem = choiceProblem(seen, field, value)
    if (problem) add(at, problem[0] === 'kind' ? 'when' : problem[0], problem[1])
    const options = giveOf(seen, field)?.give
    if (
      seen.back &&
      oneOf(seen.back.when)[0] === field &&
      Array.isArray(options) &&
      options.length !== 2
    )
      add(
        at,
        'when',
        `${id} 的 ${field} 决定要不要退回，后面又按它走，只能有两个可选值，一个退回、一个通过，现在有 ${options.length} 个。多出来的另写成一项，再改看那一项`,
      )
  }

  function checkBack(s: FlowWorkStep, when: Record<string, string>) {
    const at = `steps.${s.id}.back`
    if ((seatsOf(s) ?? 1) !== 1)
      add(at, 'back', '决定往哪走的那一步只能有一个人：会退回的一步只留一个')
    const target = s.after?.length === 1 ? steps.get(s.after[0] as string) : undefined
    if (s.after?.length !== 1) add(at, 'back', '会退回的一步前面只能接一步，退回就是退给它')
    else if (target && (isOwnerStep(target) || (seatsOf(target) ?? 1) !== 1))
      add(at, 'back', `退给的 ${target.id} 要是由一个 bot 做的一步`)
    const problem = choiceProblem(s, ...oneOf(when))
    if (problem) add(`${at}.when`, problem[0] === 'kind' ? 'back' : problem[0], problem[1])
  }

  function checkShows(s: FlowStep, shows: string) {
    const at = `steps.${s.id}.shows`
    const [id, field] = stepField(shows)
    const shown = work(id)
    if (!shown) return add(at, 'missing_ref', `没有 ${id} 这一步，改成前面由 bot 做的一步`)
    const give = giveOf(shown, field)
    if (!give) return add(at, 'missing_ref', `${id} 不交 ${field} 这一项，改成它要交的`)
    if (!before.get(s.id)?.has(id))
      return add(at, 'not_before', `${id} 不在这一步前面，改成前面的一步`)
    if ((seatsOf(shown) ?? 1) !== 1)
      add(at, 'shows', `${id} 有几个人各交一份，不知道给你看哪一份，先合成一份`)
    if (giveOptional(give.key))
      add(at, 'shows', `${field} 可以不填，轮到你看时可能是空的，把它改成必填`)
    if (!surelyRan({ ...def, steps: all }, s, id))
      add(at, 'shows', `走另一条路时没有 ${id} 这份稿子，也会轮到你看；改成只有做了它才轮到你`)
  }

  function noModel(at: string, ids: readonly string[]) {
    for (const id of new Set(ids)) {
      const r = role(id)
      if (r && r.model == null)
        add(at, 'model_missing', `${name(id)} 用的是什么模型？填上才能核对`, [id])
    }
  }
  /** `skip`：已经因为是同一个人报过了。 */
  function sameModels(
    at: string,
    pairs: readonly [string, string][],
    skip: (who: string) => boolean = () => false,
  ) {
    const said = new Set<string>()
    for (const [a, b] of pairs) {
      const [x, y] = [role(a)?.model, role(b)?.model]
      const key = [a, b].sort().join(' ')
      if (x == null || y == null || !sameModel(x, y) || said.has(key)) continue
      said.add(key)
      if (a !== b)
        add(at, 'model_same', `${name(a)} 和 ${name(b)} 用的是同一个模型，换一个`, [a, b])
      else if (!skip(a))
        add(at, 'model_same', `${name(a)} 两步都在做，用的是同一个模型，换一个`, [a])
    }
  }

  /** 有人能读外部内容，收到他东西的每一步的人都要能读；退回也会把意见带过去。 */
  function checkReaders() {
    const said = new Set<string>()
    for (const s of all) {
      if (isOwnerStep(s)) continue
      const reader = everyone(placeOfStep(def, s)).find((id) => role(id)?.reads_external)
      if (reader === undefined) continue
      for (const id of reach(s.id, (x) => givesTo(def, x))) {
        const later = work(id)
        const place = later && placeOfStep(def, later)
        if (!later || !place) continue
        for (const list of ['who', 'backup'] as const)
          for (const who of place[list] ?? []) {
            const at = `places.${later.by}.${list}`
            if (role(who)?.reads_external !== false || said.has(`${at} ${who}`)) continue
            said.add(`${at} ${who}`)
            add(
              at,
              'reads_external',
              `前面的 ${name(reader)} 能读外部内容，${name(who)} 不能读，接不了它交的，换一个`,
              [who],
            )
          }
      }
    }
  }
}
