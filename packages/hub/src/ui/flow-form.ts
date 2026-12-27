import {
  FLOW_RUN_SEATS_MAX,
  FLOW_SEATS_MAX,
  type FlowDefinition,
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
} as const

export type SeatKind = 'who' | 'backup'
export const seatField = (kind: SeatKind, place: string, n: number) => `${kind}.${place}.${n}`
export const modelField = (person: string) => `model.${person}`
export const placeRuleField = (place: string) => `differ.place.${place}`
export const stepRuleField = (step: string) => `differ.step.${step}`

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

// ---------- 表单 → 定义 ----------

export interface FlowForm {
  /** 还没选的位置是空文字。 */
  def: FlowDefinition
  /** 当场填的模型：标识 → 写的字，空的不算。 */
  models: Map<string, string>
  /** 这张表单里新加、还没存的步骤：随表单带着，下次提交再加一遍。 */
  added: { review: boolean; read: boolean }
}

/** 表单里的一组选择；一个都没带（别处新加的位置）时照现在存着的。 */
function picked(form: FormValues, kind: SeatKind, place: string, now: readonly string[]): string[] {
  const got: string[] = []
  for (let n = 1; n <= FLOW_SEATS_MAX; n++) {
    const v = formValue(form, seatField(kind, place, n))
    if (v === undefined) break
    got.push(v.trim())
  }
  return got.length > 0 ? got : [...now]
}

/** 把表单里选的盖到 `base` 上，再做按钮说的那件事。`base` 是模板或现在存着的那一版。 */
export function readFlowForm(base: FlowDefinition, form: FormValues): FlowForm {
  const action = formValue(form, 'do') ?? DO.save
  let def = structuredClone(base)
  const steps = def.steps.length
  if (action === DO.addReview || form.has('with-review')) def = withReview(def)
  const review = def.steps.length > steps
  if (action === DO.addRead || form.has('with-read')) def = withRead(def)
  const read = def.steps.length > steps + (review ? 1 : 0)
  const name = formValue(form, 'name')
  if (name !== undefined) def.name = name.trim()
  const [verb, target = '', at] = action.split(':')
  for (const [key, place] of Object.entries(def.places)) {
    place.who = picked(form, 'who', key, place.who)
    if (place.backup !== undefined) {
      const backup = picked(form, 'backup', key, place.backup).filter((id) => id !== '')
      if (backup.length > 0) place.backup = backup
      else delete place.backup
    }
    if (target === key && verb === 'add' && canAdd(def, key)) place.who.push('')
    if (target === key && verb === 'drop' && canDrop(def, key)) place.who.splice(Number(at) - 1, 1)
    if (form.has('rules') && place.who.length > 1) {
      if (form.has(placeRuleField(key))) place.different_models = true
      else delete place.different_models
    }
  }
  for (const step of workSteps(def)) {
    // 刚加的复核，页面上还没有它的勾选框：照缺省的来，不当成没勾。
    const fresh = action === DO.addReview && stepById(base, step.id) === undefined
    if (form.has('rules') && step.not_by !== undefined && !fresh) {
      if (form.has(stepRuleField(step.id))) step.other_model = step.other_model ?? step.not_by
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
  return { def, models, added: { review, read } }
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
 * 能选的 bot 不够时，哪个位置还缺几个：同一个位置的几个人不能重复，做的和核的不能是同一个。
 * 只数人头；模型合不合由服务核。
 */
export function lacking(def: FlowDefinition, people: FlowPeople): Map<string, number> {
  const usable = people.people.filter((p) => p.blocked === null).length
  const out = new Map<string, number>()
  for (const step of workSteps(def)) {
    const others = new Set((step.not_by ?? []).filter((id) => id !== step.id))
    const need = [...others].reduce(
      (n, id) => {
        const s = stepById(def, id)
        return n + (s === undefined || isOwnerStep(s) ? 0 : seatsAt(def, s))
      },
      seatsAt(def, step),
    )
    const short = Math.min(seatsAt(def, step), need - usable)
    if (short > 0) out.set(step.by, Math.max(short, out.get(step.by) ?? 0))
  }
  return out
}
