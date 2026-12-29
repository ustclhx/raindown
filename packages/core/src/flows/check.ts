import { canReadPage } from '../kb/pinned.ts'
import { hasActCapability, sameModel } from '../principals/types.ts'
import { flowPersonName } from './person-name.ts'
import {
  type FlowDefinition,
  type FlowPlace,
  type FlowProblem,
  type FlowProblemCode,
  type FlowStep,
  type FlowWorkStep,
  isOwnerStep,
  placeOfStep,
} from './schema.ts'
import type { FlowRole, StepPages } from './types.ts'

/** 开始前核人选（add-playbook-flows F3）；写法在保存做法页时已经核过（`steps.ts`）。 */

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
export const givesTo = (def: { steps: readonly FlowStep[] }, id: string): string[] => {
  const step = def.steps.find((s) => s.id === id)
  const back = step !== undefined && !isOwnerStep(step) && step.back ? (step.after ?? []) : []
  return [...def.steps.filter((s) => s.after?.includes(id)).map((s) => s.id), ...back]
}

/** 只有一项的条件拆开：看哪个键、要哪个值。 */
export const oneOf = (when: Record<string, string>): [key: string, value: string] =>
  Object.entries(when)[0] as [string, string]

/** 这一步要读的页；只认自己写的键：步骤可以叫 `constructor`。 */
export const pagesOfStep = (pages: StepPages, id: string): StepPages[string] =>
  Object.hasOwn(pages, id) ? (pages[id] as StepPages[string]) : []

// ---------- 核人 ----------

/**
 * 该做的每个人都要合适，不合适的在 `problems`，有一条就不能开始；候补不合适的在 `notes`：不挡开始，只是到时候不会
 * 换上。`pages` 是每一步要读的页。
 */
export function checkPeople(
  def: FlowDefinition,
  ctx: { workspace: string; roles: readonly FlowRole[]; pages: StepPages },
): { problems: FlowProblem[]; notes: FlowProblem[] } {
  const { workspace, roles, pages } = ctx
  const problems: FlowProblem[] = []
  const notes: FlowProblem[] = []
  const said = new Set<string>()
  const role = (id: string) => roles.find((r) => r.id === id)
  const name = (id: string) => flowPersonName(roles, id)
  const works = def.steps.filter((s): s is FlowWorkStep => !isOwnerStep(s))
  const placeOf = (s: FlowWorkStep) => placeOfStep(def, s) as FlowPlace
  const add = (
    { post }: FlowWorkStep,
    code: FlowProblemCode,
    message: string,
    who: string[],
    backup = false,
  ) => {
    const key = `${post} ${code} ${backup} ${message}`
    if (said.has(key)) return
    said.add(key)
    const text = `岗位 ${post}${backup ? ' 的候补' : ''}：${message}`
    ;(backup ? notes : problems).push({ post, code, message: text, who })
  }
  /** 该做的和候补，各走一遍。 */
  const everyone = (s: FlowWorkStep) => {
    const { who, backup = [] } = placeOf(s)
    return [
      ...who.map((id) => ({ id, backup: false })),
      ...backup.map((id) => ({ id, backup: true })),
    ]
  }

  for (const s of works) {
    for (const { id, backup } of everyone(s)) {
      const r = role(id)
      if (r === undefined) {
        add(s, 'person_missing', `${name(id)} 不在了，换一个`, [id], backup)
        continue
      }
      if (!r.workspaces.includes(workspace))
        add(
          s,
          'person_workspace',
          `${name(id)} 不能进这个项目，先把项目加给它，或者换一个`,
          [id],
          backup,
        )
      if (hasActCapability(r.can))
        add(s, 'person_dispatches', `${name(id)} 能派活，不能接只读的活，换一个`, [id], backup)
      for (const page of pagesOfStep(pages, s.id))
        if (r.workspaces.includes(workspace) && !canReadPage(page, r.workspaces))
          add(
            s,
            'person_pages',
            `${name(id)} 读不到「${s.goal}」要读的 ${page.id}，把那一页的项目加给它，或者换一个`,
            [id],
            backup,
          )
    }
    const place = placeOf(s)
    if (place.different_models)
      place.who.forEach((a, i) => {
        noModel(s, a, false)
        for (const b of place.who.slice(i + 1)) sameModels(s, a, b, false)
      })
    if (place.different_models)
      for (const id of place.backup ?? []) {
        noModel(s, id, true)
        for (const b of place.who) sameModels(s, id, b, true)
      }
    for (const { id, backup } of everyone(s)) {
      for (const [other, theirs] of earlier(s.not_by))
        if (theirs.includes(id))
          add(
            s,
            'same_person',
            `${name(id)} 也在做前面的「${other.goal}」，不能自己核自己，换一个`,
            [id],
            backup,
          )
      for (const [other, theirs] of earlier(s.other_model)) {
        noModel(s, id, backup)
        for (const b of theirs) {
          noModel(other, b, false)
          if (b !== id || !s.not_by?.includes(other.id)) sameModels(s, id, b, backup)
        }
      }
    }
  }
  checkReplacements()
  checkReaders()
  return { problems, notes }

  /** `not_by`、`other_model` 指的每一步，和那一步该做的人。 */
  function earlier(ids: readonly string[] | undefined): [FlowWorkStep, string[]][] {
    return works.filter((x) => ids?.includes(x.id)).map((x) => [x, placeOf(x).who])
  }
  function noModel(s: FlowWorkStep, id: string, backup: boolean) {
    const r = role(id)
    if (r && r.model == null)
      add(s, 'model_missing', `${name(id)} 用的是什么模型？填上才能核对`, [id], backup)
  }
  function sameModels(s: FlowWorkStep, a: string, b: string, backup: boolean) {
    const [x, y] = [role(a)?.model, role(b)?.model]
    if (x == null || y == null || !sameModel(x, y)) return
    add(
      s,
      'model_same',
      a === b
        ? `${name(a)} 两步都在做，用的是同一个模型，换一个`
        : `${name(a)} 和 ${name(b)} 用的是同一个模型，换一个`,
      a === b ? [a] : [a, b],
      backup,
    )
  }

  /** 前面那步的候补，换上以后也要和核它的人合得来。 */
  function checkReplacements() {
    for (const s of works) {
      const { who } = placeOf(s)
      for (const [other] of earlier(s.not_by))
        for (const id of placeOf(other).backup ?? [])
          if (who.includes(id))
            add(
              other,
              'same_person',
              `${name(id)} 后面要做「${s.goal}」，不能自己核自己，换一个`,
              [id],
              true,
            )
      for (const [other] of earlier(s.other_model))
        for (const id of placeOf(other).backup ?? []) {
          noModel(other, id, true)
          for (const b of who)
            if (b !== id || !s.not_by?.includes(other.id)) sameModels(other, id, b, true)
        }
    }
  }

  /** 有人能读外部内容，收到他东西的每一步的人都要能读；退回也会把意见带过去。 */
  function checkReaders() {
    for (const s of works) {
      const after = [...reach(s.id, (x) => givesTo(def, x))].flatMap((id) =>
        works.filter((x) => x.id === id),
      )
      const reader = placeOf(s).who.find((id) => role(id)?.reads_external)
      for (const later of after) {
        if (reader !== undefined)
          for (const { id, backup } of everyone(later))
            if (role(id)?.reads_external === false)
              add(
                later,
                'reads_external',
                `前面的 ${name(reader)} 能读外部内容，${name(id)} 不能读，接不了它交的，换一个`,
                [id],
                backup,
              )
        const closed = placeOf(later).who.find((id) => role(id)?.reads_external === false)
        if (closed !== undefined)
          for (const id of placeOf(s).backup ?? [])
            if (role(id)?.reads_external)
              add(
                s,
                'reads_external',
                `${name(id)} 能读外部内容，后面的 ${name(closed)} 不能读，接不了它交的`,
                [id],
                true,
              )
      }
    }
  }
}
