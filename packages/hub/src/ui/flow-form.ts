import {
  FLOW_RUN_SEATS_MAX,
  FLOW_SEATS_MAX,
  type FlowDefinition,
  type FlowPlace,
  type FlowProblem,
  type FlowStep,
  type FlowWorkStep,
  flowSeats,
  giveName,
  giveOptional,
  isOwnerStep,
} from '@raindown/core'
import type { FlowPeople } from '../flows/types.ts'
import { type FormValues, formValue } from './forms.ts'

/**
 * 选人表单和工作流定义之间的来回（add-flows D12）。表单不用脚本：加一份、去掉、加一步都是提交一次，
 * 服务端重出整张表单，已经选的都留着；点"保存"才真的存。
 */

/** 表单里的按钮都叫 `do`，值写要做什么。 */
export const DO = {
  save: 'save',
  add: (place: string) => `add:${place}`,
  drop: (place: string, n: number) => `drop:${place}:${n}`,
  addReview: 'add-review',
  addRead: 'add-read',
  dropStep: (step: string) => `drop-step:${step}`,
} as const

export type SeatKind = 'who' | 'backup'
export const seatField = (kind: SeatKind, place: string, n: number) => `${kind}.${place}.${n}`
export const modelField = (person: string) => `model.${person}`
export const placeRuleField = (place: string) => `differ.place.${place}`
export const stepRuleField = (step: string) => `differ.step.${step}`
/** 已经点了去掉、还没存的步骤。 */
export const DROPPED = 'without'
/** 这张表单上有哪几栏（逗号隔开）：交上来少了或多了，都不是从这一页点出来的。 */
export const FIELDS = 'fields'
/** 这张表单是照哪一版摆出来的，全文：交上来时版本变了，靠它分出哪些是他改的。 */
export const SEEN_DEF = 'seen-def'

export const workSteps = (def: FlowDefinition): FlowWorkStep[] =>
  def.steps.filter((s): s is FlowWorkStep => !isOwnerStep(s))
const stepById = (def: FlowDefinition, id: string) => def.steps.find((s) => s.id === id)
/** 这个位置做的几步。 */
export const stepsOfPlace = (def: FlowDefinition, place: string) =>
  workSteps(def).filter((s) => s.by === place)
const seatsAt = (def: FlowDefinition, step: FlowWorkStep) =>
  Object.hasOwn(def.places, step.by) ? (def.places[step.by]?.who.length ?? 0) : 0

/** 几份各写各的位置才能加减人；别的步骤多一个人，后面就接不上了。 */
export const canAdd = (def: FlowDefinition, place: string): boolean =>
  stepsOfPlace(def, place).some((s) => s.separate) &&
  (def.places[place]?.who.length ?? 0) < FLOW_SEATS_MAX &&
  flowSeats(def) < FLOW_RUN_SEATS_MAX
/** 互相看不到的至少要两份。 */
export const canDrop = (def: FlowDefinition, place: string): boolean =>
  stepsOfPlace(def, place).some((s) => s.separate) && (def.places[place]?.who.length ?? 0) > 2

// ---------- 加一步 ----------

/** 后面再没有别的 bot 接着做的那一步；有几个头时不知道接在哪，返回 null。 */
function lastWork(def: FlowDefinition): FlowWorkStep | null {
  const work = workSteps(def)
  const ends = work.filter((s) => !work.some((x) => x.after?.includes(s.id)))
  return ends.length === 1 ? (ends[0] as FlowWorkStep) : null
}
const docField = (step: FlowWorkStep): string | null => {
  const key = Object.keys(step.gives).find((k) => step.gives[k] === 'doc' && !giveOptional(k))
  return key === undefined ? null : giveName(key)
}
const freeKey = (taken: (key: string) => boolean, base: string): string => {
  if (!taken(base)) return base
  for (let n = 2; ; n++) if (!taken(`${base}-${n}`)) return `${base}-${n}`
}

/** 能不能再加一步复核；不能时写为什么。已经有复核的是 null，不提这件事。 */
export function reviewable(def: FlowDefinition): { ok: boolean; why: string } | null {
  if (workSteps(def).some((s) => s.back)) return null
  const last = lastWork(def)
  if (last === null) return { ok: false, why: '最后有几步同时做，不知道该核哪一步。' }
  if (seatsAt(def, last) !== 1)
    return { ok: false, why: '最后一步同时有几份，要先有一步把它们合成一稿。' }
  return { ok: true, why: '' }
}

/** 照模板里的复核加在最后一步后面：不过就退回，最多 2 次。 */
export function withReview(def: FlowDefinition): FlowDefinition {
  const last = lastWork(def)
  if (last === null || !reviewable(def)?.ok) return def
  const id = freeKey((k) => stepById(def, k) !== undefined, 'review')
  const by = freeKey((k) => Object.hasOwn(def.places, k), 'reviewer')
  const step: FlowWorkStep = {
    id,
    by,
    goal: '复核这一稿，有必须改的就退回，逐条写清要改什么',
    after: [last.id],
    not_by: [last.id],
    other_model: [last.id],
    gives: { verdict: ['ok', 'fix'], 'must?': 'list' },
    back: { when: { verdict: 'fix' }, max: 2 },
  }
  const steps = def.steps.flatMap((s): FlowStep[] =>
    isOwnerStep(s) && s.after.includes(last.id)
      ? [step, { ...s, after: s.after.map((a) => (a === last.id ? id : a)) }]
      : [s],
  )
  return {
    ...def,
    places: { ...def.places, [by]: { who: [''] } },
    steps: steps.includes(step) ? steps : [...steps, step],
  }
}

/** 最后给使用者看的那一份：最后一步自己的长文，没有就看它核的那一步。 */
function readable(def: FlowDefinition): string | null {
  const last = lastWork(def)
  if (last === null) return null
  const before = (last.after ?? []).map((id) => stepById(def, id))
  for (const s of [last, ...before]) {
    if (s === undefined || isOwnerStep(s) || seatsAt(def, s) !== 1) continue
    const field = docField(s)
    if (field !== null) return `${s.id}.${field}`
  }
  return null
}
/** 能不能加一步"我来看"；已经有的是 null。 */
export function readAddable(def: FlowDefinition): { ok: boolean; why: string } | null {
  if (def.steps.some(isOwnerStep)) return null
  return readable(def) === null
    ? { ok: false, why: '最后没有一份合好的长文可以看。' }
    : { ok: true, why: '' }
}
export function withRead(def: FlowDefinition): FlowDefinition {
  const shows = readable(def)
  const last = lastWork(def)
  if (shows === null || last === null || !readAddable(def)?.ok) return def
  const id = freeKey((k) => stepById(def, k) !== undefined, 'read')
  return { ...def, steps: [...def.steps, { id, by: 'owner', after: [last.id], shows }] }
}

/** 能在页面上去掉的：复核（会退回的那一步）和“我来看”。`why` 是现在不能去掉的原因。 */
export interface Droppable {
  step: FlowStep
  why: string | null
}
export function droppable(def: FlowDefinition, added?: FlowForm['added']): Droppable[] {
  // 刚加、还没存的：去掉就是不加了，接在它后面的照原样接回去。
  const free = (s: FlowStep) => (isOwnerStep(s) ? added?.read : added?.review)
  return def.steps
    .filter((s) => isOwnerStep(s) || s.back !== undefined)
    .map((step) => {
      if (free(step)) return { step, why: null }
      const next = def.steps.find(
        (s) =>
          s.after?.includes(step.id) ||
          (isOwnerStep(s)
            ? s.shows.split('.')[0] === step.id
            : s.not_by?.includes(step.id) || s.other_model?.includes(step.id)),
      )
      if (next === undefined) return { step, why: null }
      if (isOwnerStep(next)) return { step, why: '后面的“我来看”还接着它，先去掉“我来看”。' }
      return { step, why: `后面的“${next.goal}”还接着它，不能去掉。` }
    })
}
function withoutStep(def: FlowDefinition, id: string): FlowDefinition {
  const found = droppable(def).find((d) => d.step.id === id)
  if (found === undefined || found.why !== null) return def
  const steps = def.steps.filter((s) => s.id !== id)
  const places = { ...def.places }
  const { by } = found.step
  if (!steps.some((s) => s.by === by)) delete places[by]
  return { ...def, steps, places }
}

// ---------- 表单 → 定义 ----------

export interface FlowForm {
  /** 还没选的位置是空文字。 */
  def: FlowDefinition
  /** 照哪一版摆出来的：现在存着的，或者模板。随表单带着。 */
  base: FlowDefinition
  /** 每个位置有几格候补；空着的也摆出来。 */
  spare: Map<string, number>
  /** 当场填的模型：标识 → 写的字，空的不算。 */
  models: Map<string, string>
  /** 这张表单里加了、去掉了、还没存的步骤：随表单带着，下次提交再做一遍。 */
  added: { review: boolean; read: boolean }
  dropped: string[]
  /** 两边改的合起来，人不够的位置还差几个。 */
  gaps: Map<string, number>
}

/** 还没动过的表单：就是现在存着的（或者模板）。 */
export const freshForm = (def: FlowDefinition): FlowForm => ({
  def,
  base: def,
  spare: spareOf(def),
  models: new Map(),
  added: { review: false, read: false },
  dropped: [],
  gaps: new Map(),
})
const spareOf = (def: FlowDefinition) =>
  new Map(Object.entries(def.places).map(([key, p]) => [key, p.backup?.length ?? 0]))

/** 表单上有的位置：至少有一步用它，按步骤的次序。 */
export const shownPlaces = (def: FlowDefinition): string[] =>
  [...new Set(workSteps(def).map((s) => s.by))].filter((p) => Object.hasOwn(def.places, p))
/** 这一步要和哪几步的不是同一个：有才显示“要用不同的模型”。 */
export const othersOf = (def: FlowDefinition, step: FlowWorkStep): FlowWorkStep[] =>
  workSteps(def).filter((x) => step.not_by?.includes(x.id))

/** 这一页上摆出来的每一栏。 */
export function shownFields(
  { def, spare }: Pick<FlowForm, 'def' | 'spare'>,
  asked: Iterable<string>,
): string[] {
  const out = [...asked].map(modelField)
  for (const place of shownPlaces(def)) {
    const { who } = def.places[place] as FlowPlace
    who.forEach((_, i) => {
      out.push(seatField('who', place, i + 1))
    })
    for (let n = 1; n <= (spare.get(place) ?? 0); n++) out.push(seatField('backup', place, n))
    if (who.length > 1) out.push(placeRuleField(place))
  }
  for (const step of workSteps(def))
    if (othersOf(def, step).length > 0) out.push(stepRuleField(step.id))
  return out
}

const isField = (name: string) => /^(who|backup|differ|model)\./.test(name)
const isTick = (name: string) => name.startsWith('differ.')
const fieldsOf = (form: FormValues) =>
  new Set((formValue(form, FIELDS) ?? '').split(',').filter((x) => x !== ''))

/**
 * 交上来的是不是这一页完整的一张：页面上的每一栏都在（勾选框没勾时浏览器不带，所以另有名单），该有的位置、候补和
 * 规则都在名单里，也没有多出来的。不完整就整张不收，不当成没改，也不当成清空。
 */
export function isWhole(base: FlowDefinition, form: FormValues): boolean {
  const fields = fieldsOf(form)
  for (const name of form.keys()) if (isField(name) && !fields.has(name)) return false
  for (const name of fields) if (!isTick(name) && !form.has(name)) return false
  const { def } = withSteps(base, form, null)
  const count = (kind: SeatKind, place: string) => {
    let n = 0
    while (fields.has(seatField(kind, place, n + 1))) n++
    return n
  }
  const places = shownPlaces(def)
  const need = new Set<string>()
  for (const place of places) {
    const [who, spare] = [count('who', place), count('backup', place)]
    if (who === 0 || spare < (def.places[place]?.backup?.length ?? 0)) return false
    for (let n = 1; n <= who; n++) need.add(seatField('who', place, n))
    for (let n = 1; n <= spare; n++) need.add(seatField('backup', place, n))
    if (who > 1) need.add(placeRuleField(place))
  }
  for (const step of workSteps(def))
    if (othersOf(def, step).length > 0) need.add(stepRuleField(step.id))
  return (
    [...need].every((name) => fields.has(name)) &&
    [...fields].every((name) => need.has(name) || name.startsWith('model.'))
  )
}

const same = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((x, i) => x === b[i])
/** `from` 里去掉 `take` 里有的，重复的一个抵一个。 */
const minus = (from: readonly string[], take: readonly string[]) => {
  const left = [...take]
  return from.filter((x) => {
    const at = left.indexOf(x)
    if (at >= 0) left.splice(at, 1)
    return at < 0
  })
}

/**
 * 同一组人，他改了、别处也改了：把别处的改动做到他选的上面。别处换掉的那位他没动过，就跟着换；
 * 他也动过，留着他的。别处多加的接在后面，别处去掉的跟着去掉。
 */
function mergePeople(was: string[], now: string[], mine: string[]): string[] {
  if (same(was, now)) return mine
  if (same(was, mine)) return now
  const out = [...mine]
  const gone = minus(was, now)
  const came = minus(now, was)
  gone.forEach((old, i) => {
    const at = out.indexOf(old)
    const next = came[i]
    if (at < 0) return
    if (next === undefined || out.includes(next)) out.splice(at, 1)
    else out[at] = next
  })
  for (const id of came.slice(gone.length)) if (!out.includes(id)) out.push(id)
  return out
}

/** 把表单里带着的加一步、去掉一步做到 `base` 上，再做按钮说的那一步。 */
function withSteps(base: FlowDefinition, form: FormValues, action: string | null) {
  const [verb, target = ''] = (action ?? '').split(':')
  const pressed = verb === 'drop-step' ? target : null
  let dropped = [...(form.get(DROPPED) ?? [])]
  let wantReview = form.has('with-review')
  let wantRead = form.has('with-read')
  const less = () => dropped.reduce(withoutStep, structuredClone(base))
  if (pressed !== null) {
    // 刚加、还没存的，去掉就是不加了；存过的才记下来。
    const before = less()
    const review = wantReview ? withReview(before) : before
    const has = (def: FlowDefinition) => stepById(def, pressed) !== undefined
    if (has(before)) dropped.push(pressed)
    else if (has(review)) wantReview = false
    else wantRead = false
  }
  let def = less()
  // 去不掉的（别处又接了一步）不再带着，页面上照现在的样子重新点。
  dropped = dropped.filter((id) => stepById(base, id) && !stepById(def, id))
  const steps = def.steps.length
  if (action === DO.addReview || wantReview) def = withReview(def)
  const review = def.steps.length > steps
  if (action === DO.addRead || wantRead) def = withRead(def)
  const read = def.steps.length > steps + (review ? 1 : 0)
  // `withReview`、`withRead` 会沿用原来的对象，后面要改它，先复制。
  return { def: structuredClone(def), added: { review, read }, dropped }
}

const setBackup = (place: FlowPlace, backup: string[]) => {
  if (backup.length > 0) place.backup = backup
  else delete place.backup
}
const setDiffer = (place: FlowPlace, on: boolean) => {
  if (on) place.different_models = true
  else delete place.different_models
}
const setOther = (step: FlowWorkStep, on: boolean) => {
  const from = step.other_model ?? step.not_by
  if (on && from !== undefined) step.other_model = from
  else delete step.other_model
}

/** 表单上写的是什么就是什么：每一栏照填，按钮说的加减人也做掉。返回每个位置有几格候补。 */
function fillIn(def: FlowDefinition, form: FormValues, action: string): Map<string, number> {
  const [verb, target, at] = action.split(':')
  const fields = fieldsOf(form)
  const spare = spareOf(def)
  const picked = (kind: SeatKind, place: string): string[] => {
    const got: string[] = []
    for (let n = 1; fields.has(seatField(kind, place, n)); n++)
      got.push((formValue(form, seatField(kind, place, n)) ?? '').trim())
    return got
  }
  for (const [key, place] of Object.entries(def.places)) {
    const who = picked('who', key)
    if (who.length > 0) place.who = who
    if (target === key && verb === 'add' && canAdd(def, key)) place.who.push('')
    if (target === key && verb === 'drop' && canDrop(def, key)) place.who.splice(Number(at) - 1, 1)
    const backup = picked('backup', key)
    if (backup.length > 0) {
      spare.set(key, backup.length)
      setBackup(
        place,
        backup.filter((id) => id !== ''),
      )
    }
    if (fields.has(placeRuleField(key))) setDiffer(place, form.has(placeRuleField(key)))
  }
  for (const step of workSteps(def))
    if (fields.has(stepRuleField(step.id))) setOther(step, form.has(stepRuleField(step.id)))
  return spare
}

/** 去掉几份以后，"最少要到几份"不能比份数还多。 */
function fitLeast(def: FlowDefinition): void {
  for (const step of workSteps(def)) {
    const upstream = (step.after ?? []).reduce((n, id) => {
      const before = stepById(def, id)
      return n + (before === undefined || isOwnerStep(before) ? 0 : seatsAt(def, before))
    }, 0)
    if (step.at_least !== undefined) step.at_least = Math.max(1, Math.min(step.at_least, upstream))
  }
}

/** 他改过的照他的，没改过的照最新的。 */
const newer = <T>(was: T, now: T, mine: T): T => (mine === was ? now : mine)

/**
 * 打开以后别处存过新的一版：`was` 是他看到的，`now` 是最新的，`mine` 是他填的。把他的改动做到 `now` 上，返回人不够的
 * 位置还差几个；缺的摆成空格，不替他填。
 */
function mergeInto(now: FlowDefinition, was: FlowDefinition, mine: FlowDefinition) {
  const gaps = new Map<string, number>()
  for (const [key, place] of Object.entries(now.places)) {
    const [old, his] = [was.places[key], mine.places[key]]
    if (old === undefined || his === undefined) continue
    const latest = place.who.length
    place.who = mergePeople(old.who, place.who, his.who)
    setBackup(place, mergePeople(old.backup ?? [], place.backup ?? [], his.backup ?? []))
    setDiffer(
      place,
      newer(
        old.different_models === true,
        place.different_models === true,
        his.different_models === true,
      ),
    )
    const makes = stepsOfPlace(now, key)
    const least = workSteps(now)
      .filter((s) => s.after?.length === 1 && makes.some((m) => s.after?.includes(m.id)))
      .map((s) => s.at_least ?? 1)
    const need = Math.max(
      makes.some((s) => s.separate) ? 2 : 1,
      Math.min(Math.max(1, ...least), latest, his.who.length),
    )
    const gap = need - place.who.length
    if (gap > 0) {
      gaps.set(key, gap)
      place.who.push(...Array.from({ length: gap }, () => ''))
    }
  }
  for (const step of workSteps(now)) {
    const [old, his] = [stepById(was, step.id), stepById(mine, step.id)]
    if (old === undefined || his === undefined || isOwnerStep(old) || isOwnerStep(his)) continue
    setOther(
      step,
      newer(
        old.other_model !== undefined,
        step.other_model !== undefined,
        his.other_model !== undefined,
      ),
    )
  }
  return gaps
}

/**
 * 交上来的表单。`base` 是模板或现在存着的那一版，表单就是照它摆的：上面写什么就是什么。`seen` 不是 null 时，表单是照
 * 更早的一版摆的，把他改过的做到 `base` 上；重出的那张照 `base` 摆，再交上来就不用再合。
 */
export function readFlowForm(
  base: FlowDefinition,
  form: FormValues,
  seen: FlowDefinition | null = null,
): FlowForm {
  const action = formValue(form, 'do') ?? DO.save
  const { def, added, dropped } = withSteps(base, form, action)
  let spare: Map<string, number>
  let gaps = new Map<string, number>()
  if (seen === null) spare = fillIn(def, form, action)
  else {
    const was = withSteps(seen, form, action).def
    const mine = structuredClone(was)
    const his = fillIn(mine, form, action)
    gaps = mergeInto(def, was, mine)
    const [now, merged] = [spareOf(base), spareOf(def)]
    spare = new Map(
      Object.keys(def.places).map((key) => [
        key,
        Math.max(...[his, now, merged].map((m) => m.get(key) ?? 0)),
      ]),
    )
  }
  const name = formValue(form, 'name')
  if (name !== undefined) def.name = name.trim()
  fitLeast(def)
  const models = new Map<string, string>()
  for (const [key, [value = '']] of form)
    if (key.startsWith('model.') && value.trim() !== '')
      models.set(key.slice('model.'.length), value.trim())
  return { def, base, spare, models, added, dropped, gaps }
}

// ---------- 问题写在哪 ----------

export interface FlowFormProblems {
  /** 位置的表单项 → 写在它下面的话。 */
  seats: Map<string, string[]>
  /** 要当场填模型的人 → 写在哪一项下面；每个人只问一次。 */
  askModel: Map<string, string>
  /** 对不上哪个位置的，写在最上面。 */
  rest: string[]
}
export const noProblems = (): FlowFormProblems => ({
  seats: new Map(),
  askModel: new Map(),
  rest: [],
})

const add = (map: Map<string, string[]>, key: string, text: string) => {
  const list = map.get(key) ?? []
  if (!list.includes(text)) map.set(key, [...list, text])
}

/** 还没选的、同一个位置选了两次的：不用问服务。 */
export function pickProblems(def: FlowDefinition): FlowFormProblems {
  const out = noProblems()
  for (const [place, { who }] of Object.entries(def.places))
    who.forEach((id, i) => {
      const field = seatField('who', place, i + 1)
      if (id === '') add(out.seats, field, '还没选人')
      else if (who.indexOf(id) < i) add(out.seats, field, '上面已经选过它了，换一个')
    })
  return out
}

/** 服务报的问题对到表单里那个人旁边；和两个人有关的写在后一个旁边。 */
export function placeProblems(
  def: FlowDefinition,
  problems: readonly FlowProblem[],
): FlowFormProblems {
  const out = noProblems()
  /** 这个问题说的是哪几个位置：先看写明的，再看那一步是谁做的。 */
  const placesOf = (at: string): string[] => {
    const [head, key = ''] = at.split('.')
    if (head === 'places') return [key]
    const step = head === 'steps' ? stepById(def, key) : undefined
    if (step === undefined || isOwnerStep(step)) return []
    const near = [...(step.not_by ?? []), ...(step.other_model ?? [])].flatMap((id) => {
      const s = stepById(def, id)
      return s === undefined || isOwnerStep(s) ? [] : [s.by]
    })
    return [...new Set([step.by, ...near])]
  }
  const fieldsOf = (place: string, id: string) =>
    (['who', 'backup'] as const).flatMap((kind) => {
      const list = Object.hasOwn(def.places, place) ? (def.places[place]?.[kind] ?? []) : []
      const i = list.lastIndexOf(id)
      return i < 0 ? [] : [seatField(kind, place, i + 1)]
    })
  for (const p of problems) {
    const spots = placesOf(p.at)
      .map((place) => (p.who ?? []).flatMap((id) => fieldsOf(place, id)))
      .find((fields) => fields.length > 0)
    if (spots === undefined) {
      if (!out.rest.includes(p.message)) out.rest.push(p.message)
      continue
    }
    if (p.code === 'model_missing') {
      for (const id of p.who ?? [])
        if (!out.askModel.has(id)) {
          const field = placesOf(p.at).flatMap((place) => fieldsOf(place, id))[0]
          if (field !== undefined) out.askModel.set(id, field)
        }
      continue
    }
    add(out.seats, spots.sort().at(-1) as string, p.message)
  }
  return out
}

export const problemCount = (p: FlowFormProblems) =>
  [...p.seats.values()].flat().length + p.askModel.size + p.rest.length

/**
 * 能选的 bot 肯定不够的位置还缺几个：只看一个位置自己，同一个位置的几个人不能重复。几步之间能不能是同一个，
 * 由服务核，这里不猜。
 */
export function lacking(def: FlowDefinition, people: FlowPeople): Map<string, number> {
  const usable = people.people.filter((p) => p.blocked === null).length
  const out = new Map<string, number>()
  for (const [place, { who }] of Object.entries(def.places))
    if (who.length > usable) out.set(place, who.length - usable)
  return out
}
