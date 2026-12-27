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
/**
 * 这一页给他看的时候，存着的是什么：每一项各带一份（`was.` 加那一项的名字），交上来时才分得出是他改的，
 * 还是别处改的。没带的就是这一页没给他看过。
 */
const wasField = (field: string) => `was.${field}`
const listField = (kind: SeatKind, place: string) => `${kind}.${place}`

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
    goal: '逐条写必须改和可以不改的',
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
  /** 现在存着的那一版，加上、去掉这张表单里还没存的步骤：页面照它写每一项原来是什么。 */
  stored: FlowDefinition
  /** 当场填的模型：标识 → 写的字，空的不算。 */
  models: Map<string, string>
  /** 这张表单里加了、去掉了、还没存的步骤：随表单带着，下次提交再做一遍。 */
  added: { review: boolean; read: boolean }
  dropped: string[]
}

/** 还没动过的表单：就是现在存着的（或者模板）。 */
export const freshForm = (def: FlowDefinition): FlowForm => ({
  def,
  stored: def,
  models: new Map(),
  added: { review: false, read: false },
  dropped: [],
})

/** 表单上有的位置：至少有一步用它，按步骤的次序。 */
export const shownPlaces = (def: FlowDefinition): string[] =>
  [...new Set(workSteps(def).map((s) => s.by))].filter((p) => Object.hasOwn(def.places, p))
/** 这一步要和哪几步的不是同一个：有才显示“要用不同的模型”。 */
export const othersOf = (def: FlowDefinition, step: FlowWorkStep): FlowWorkStep[] =>
  workSteps(def).filter((x) => step.not_by?.includes(x.id))

/** 表单要带着的“原来是什么”，和 `readFlowForm` 读的是同一份。 */
export function wasFields({ def, stored }: Pick<FlowForm, 'def' | 'stored'>): [string, string][] {
  const out: [string, string][] = []
  for (const key of shownPlaces(stored)) {
    const place = stored.places[key] as FlowPlace
    out.push([wasField(listField('who', key)), place.who.join()])
    if (place.backup !== undefined)
      out.push([wasField(listField('backup', key)), place.backup.join()])
    // 开关没给他看的不带。
    if ((def.places[key]?.who.length ?? 0) > 1)
      out.push([wasField(placeRuleField(key)), place.different_models === true ? 'yes' : ''])
  }
  for (const step of workSteps(stored))
    if (othersOf(stored, step).length > 0)
      out.push([wasField(stepRuleField(step.id)), step.other_model === undefined ? '' : 'yes'])
  return out
}

/** 表单里的一组选择。 */
function picked(form: FormValues, kind: SeatKind, place: string): string[] {
  const got: string[] = []
  for (let n = 1; n <= FLOW_SEATS_MAX; n++) {
    const v = formValue(form, seatField(kind, place, n))
    if (v === undefined) break
    got.push(v.trim())
  }
  return got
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

/**
 * 把表单里选的盖到 `base` 上，再做按钮说的那件事。`base` 是模板或现在存着的那一版。只盖他在这一页上改过的：
 * 每一项和 `was.` 比，没动过的、没给他看过的都照 `base`，所以旧页面存一次不会弄丢别处新加的。
 */
export function readFlowForm(base: FlowDefinition, form: FormValues): FlowForm {
  const action = formValue(form, 'do') ?? DO.save
  const [verb = '', target = '', at] = action.split(':')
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
  const stored = structuredClone(def)
  const name = formValue(form, 'name')
  if (name !== undefined) def.name = name.trim()
  const wasList = (kind: SeatKind, place: string) => {
    const was = formValue(form, wasField(listField(kind, place)))
    return was === undefined ? null : was.split(',')
  }
  /** 开关：他改过的照他的，不然照现在存着的。 */
  const flip = (field: string, now: boolean) => {
    const was = formValue(form, wasField(field))
    const mine = form.has(field)
    return was === undefined || mine === (was === 'yes') ? now : mine
  }
  for (const [key, place] of Object.entries(def.places)) {
    const was = wasList('who', key)
    const now = place.who
    const chosen = picked(form, 'who', key)
    const seen = was !== null && chosen.length > 0
    place.who = seen ? chosen : [...now]
    if (target === key && verb === 'add' && canAdd(def, key)) place.who.push('')
    if (target === key && verb === 'drop' && canDrop(def, key)) place.who.splice(Number(at) - 1, 1)
    if (seen) place.who = mergePeople(was, now, place.who)
    const wasBackup = wasList('backup', key)
    if (wasBackup !== null) {
      const mine = picked(form, 'backup', key).filter((id) => id !== '')
      const backup = mergePeople(wasBackup, place.backup ?? [], mine)
      if (backup.length > 0) place.backup = backup
      else delete place.backup
    }
    if (flip(placeRuleField(key), place.different_models === true)) place.different_models = true
    else delete place.different_models
  }
  for (const step of workSteps(def)) {
    if (step.not_by !== undefined) {
      if (flip(stepRuleField(step.id), step.other_model !== undefined))
        step.other_model = step.other_model ?? step.not_by
      else delete step.other_model
    }
    // 去掉几份以后，"最少要到几份"不能比份数还多。
    const upstream = (step.after ?? []).reduce((n, id) => {
      const before = stepById(def, id)
      return n + (before === undefined || isOwnerStep(before) ? 0 : seatsAt(def, before))
    }, 0)
    if (step.at_least !== undefined) step.at_least = Math.max(1, Math.min(step.at_least, upstream))
  }
  const models = new Map<string, string>()
  for (const [key, [value = '']] of form)
    if (key.startsWith('model.') && value.trim() !== '')
      models.set(key.slice('model.'.length), value.trim())
  return { def, stored, models, added: { review, read }, dropped }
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
