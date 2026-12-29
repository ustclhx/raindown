import type { z } from 'zod'
import type { SCHEDULE_EVERY_MINUTES, WEEKDAYS } from '../automation/schema.ts'
import type { deliverableFieldSpec } from '../deliverables/schema.ts'
import { FLOW_SEATS_MAX } from '../ledger/basis.ts'
import { reach } from './check.ts'

/**
 * 步骤图（add-playbook-flows F2）：由做法页编出，没有人。保存时的检查、知识页的说明和画布都认它；开始时再加上项目的
 * 岗位，编成每步有人的运行定义（`staff.ts`）。
 */

/** 单步页的那一步、本人看稿的那一步；这几个标识留给程序，页里不能用。 */
export const STEP_MAIN = 'main'
export const STEP_CONFIRM = 'confirm'
export const STEP_RESERVED: readonly string[] = ['owner', STEP_MAIN, STEP_CONFIRM]

/** 要交的一项：和交付约定的字段一样写，另写是不是必填。 */
export type StepGive = z.output<typeof deliverableFieldSpec> & { required?: true | undefined }

export interface StepBack {
  /** 只有一项：自己交的哪个可选项选了哪个值。 */
  when: Record<string, string>
  max: number
}

export interface GraphStep {
  id: string
  /** 岗位名；由项目设置里的 `posts` 决定是谁。 */
  post: string
  goal: string
  /** 算哪类活，规范按它匹配。 */
  kind: string
  gives: StepGive[]
  /** 要读的页，按次序：顶层的在前，再是这一步另写的；不含做法页自己。 */
  reads: string[]
  copies: number
  /** 接在哪几步后面；第一批是空的。 */
  after: string[]
  at_least?: number | undefined
  different_models?: true | undefined
  not_by?: string[] | undefined
  other_model?: string[] | undefined
  back?: StepBack | undefined
}

/** 自己开始的时刻，三选一。 */
export type PlaybookEvery =
  | { every_minutes: (typeof SCHEDULE_EVERY_MINUTES)[number] }
  | { daily_at: string }
  | { weekly: { day: (typeof WEEKDAYS)[number]; at: string } }

export interface StepGraph {
  /** 技能名，不带 `skills/`。 */
  id: string
  name: string
  use_when: string
  /** 由 bot 做的几步，照页里写的次序；先后只看 `after`。 */
  steps: GraphStep[]
  /** 最后一步做完，还要给本人看一次：接在哪一步后面，看 `result` 那一步的哪一项。 */
  confirm: { after: string; field: string } | null
  /** 哪一步交的是最后结果。 */
  result: string
  /** `result` 那一步的哪一项选了哪个值才算符合预期；没写为 null。 */
  expect: { field: string; value: string } | null
  /** 什么时候自己开始；没写为 null。 */
  every: PlaybookEvery | null
}

/** 一处问题：`path` 是在“怎么跑”里的位置，由解析那边换成第几行。 */
export interface StepProblem {
  path: PropertyKey[]
  message: string
}

/** 核对用的一步：写错的项不在里面，剩下的照样核，好把问题一次列全。 */
export interface DraftStep {
  id: string | null
  post: string | null
  gives: { name: string; type?: unknown; options?: unknown; required: boolean }[]
  copies: number
  after: string[]
  at_least: number | null
  different_models: boolean
  not_by: string[]
  other_model: string[]
  back: { field: string; value: string } | null
}

/** 几步的份数合计最多几份。 */
export const STEP_COPIES_TOTAL_MAX = 20

/** 对着别的步骤才看得出的问题，一次列全。`draft.steps` 和页里的次序一样。 */
export function stepProblems(draft: {
  steps: readonly DraftStep[]
  result: string | null
  expect: { field: string; value: string } | null
  confirm: boolean
}): { problems: StepProblem[]; result: string | null } {
  const problems: StepProblem[] = []
  const add = (path: PropertyKey[], message: string) => problems.push({ path, message })
  const all = draft.steps.flatMap((s, i) => (s.id === null ? [] : [{ ...s, id: s.id, i }]))
  type Step = (typeof all)[number]
  const byId = new Map<string, Step>()
  for (const s of all) {
    if (byId.has(s.id)) add(['steps', s.i, 'id'], `有两步都叫 ${s.id}，改掉其中一个`)
    else byId.set(s.id, s)
  }
  const steps = [...byId.values()]
  const upsOf = (s: Step) => s.after.flatMap((id) => byId.get(id) ?? [])
  const before = new Map(steps.map((s) => [s.id, reach(s.id, (id) => byId.get(id)?.after ?? [])]))
  const nextOf = (id: string) => steps.filter((s) => s.after.includes(id))

  for (const s of steps)
    for (const id of s.after)
      if (!byId.has(id)) add(['steps', s.i, 'after'], `没有 ${id} 这一步，改成有的那一步`)

  // 互相等的一圈只报一次；排在它们后面的永远轮不到。
  const circles = steps.filter((s) => before.get(s.id)?.has(s.id))
  const told = new Set<string>()
  for (const s of circles) {
    if (told.has(s.id)) continue
    const ring = circles.filter((x) => before.get(s.id)?.has(x.id) && before.get(x.id)?.has(s.id))
    for (const x of ring) told.add(x.id)
    add(
      ['steps', s.i, 'after'],
      ring.length === 1
        ? '这一步在等它自己，改掉它的先后'
        : `${ring.map((x) => x.id).join('、')} 这几步互相等着，谁也开始不了，改掉其中一步的先后`,
    )
  }
  for (const s of steps)
    if (!told.has(s.id) && circles.some((c) => before.get(s.id)?.has(c.id)))
      add(['steps', s.i, 'after'], '前面有几步互相等着，永远轮不到这一步')

  const ends = steps.filter((s) => nextOf(s.id).length === 0)
  if (ends.length > 1)
    add(
      ['steps', ends[1]?.i as number],
      `最后一步只能有一个，现在有 ${ends.length} 个：${ends.map((s) => s.id).join('、')}。再加一步把它们接起来，或者拆成另一页`,
    )

  for (const s of steps) {
    const at = (key: string) => ['steps', s.i, key]
    const ups = upsOf(s)
    const total = ups.reduce((n, up) => n + up.copies, 0)
    if (total > FLOW_SEATS_MAX)
      add(at('after'), `前面合计 ${total} 份，一步最多接 ${FLOW_SEATS_MAX} 份，减几份或分两步合`)
    for (const up of ups)
      if (up.copies > 1 && nextOf(up.id)[0] !== s)
        add(
          at('after'),
          `${up.id} 是几个人一起做的，后面只能接一步，现在已经接了 ${nextOf(up.id)[0]?.id}。先合成一份，再给别的步骤用`,
        )
    if (s.at_least !== null) {
      if (s.after.length !== 1)
        add(at('at_least'), '最少几份只能写在只接一步的地方；接几步的，每一份都要到齐，删掉这一项')
      else if (ups.length === 1 && s.at_least > total)
        add(at('at_least'), `前面一共只有 ${total} 份，最少份数不能写 ${s.at_least}`)
    }
    if (s.different_models && s.copies < 2)
      add(at('different_models'), '只有一份时不用写；几个人各做一份时先写 copies')
    if (s.back !== null) checkBack(s, s.back)
    for (const key of ['not_by', 'other_model'] as const)
      for (const id of s[key]) {
        const other = byId.get(id)
        if (other === undefined) add(at(key), `没有 ${id} 这一步，改成前面的一步`)
        else if (other === s || !before.get(s.id)?.has(id))
          add(at(key), `${id} 不在这一步前面，改成前面的一步`)
        else if (s.post !== null && other.post === s.post)
          add(at(key), `${id} 和这一步是同一个岗位，永远是同一个 bot 做，换一个岗位名`)
      }
  }
  const copies = steps.reduce((n, s) => n + s.copies, 0)
  if (copies > STEP_COPIES_TOTAL_MAX)
    add(['steps'], `一次有 ${copies} 份活，最多 ${STEP_COPIES_TOTAL_MAX} 份，减几份或几步`)

  const result = draft.result ?? (ends.length === 1 ? (ends[0]?.id as string) : null)
  if (result !== null) checkResult(result)
  return { problems, result }

  /** 看的那一项是不是可选值、有没有这个值；没有问题返回它。 */
  function choiceOf(s: Step, path: PropertyKey[], field: string, value: string) {
    const give = s.gives.find((g) => g.name === field)
    if (give === undefined) add(path, `${s.id} 不交 ${field} 这一项，改成它要交的可选值`)
    else if (give.type !== 'choice') add(path, `${field} 不是可选值（choice），只能看可选值`)
    else if (!Array.isArray(give.options)) return null
    else if (!give.options.includes(value))
      add(path, `${field} 没有“${value}”这个选项，只有 ${give.options.join('、')}`)
    else return { required: give.required, options: give.options as unknown[] }
    return null
  }

  function checkBack(s: Step, when: { field: string; value: string }) {
    const at = ['steps', s.i, 'back']
    if (s.copies !== 1) add(at, '决定退不退回的那一步只能有一份，去掉 copies')
    if (s.after.length === 0)
      add(at, '这一步前面没有步骤，没有可以退回的；用 after 写明接在哪一步后面')
    else if (s.after.length > 1)
      add(
        at,
        `有 ${s.after.length} 步可退（${s.after.join('、')}），说不清退回给谁；只能接一步，先合成一份再复核`,
      )
    else {
      const target = byId.get(s.after[0] as string)
      if (target !== undefined && target.copies !== 1)
        add(at, `退给的 ${target.id} 有 ${target.copies} 份，只能退回只有一份的一步，先合成一份`)
    }
    const path = [...at, 'when']
    const found = choiceOf(s, path, when.field, when.value)
    if (found === null) return
    if (!found.required) add(path, `${when.field} 决定退不退回，要必填：给它加上 required: true`)
    if (found.options.length !== 2)
      add(
        path,
        `${when.field} 决定退不退回，只能有两个选项，一个退回、一个通过，现在有 ${found.options.length} 个；多出来的另写成一项`,
      )
  }

  function checkResult(id: string) {
    const at = draft.result === null ? ['steps'] : ['result']
    const s = byId.get(id)
    if (s === undefined) return add(['result'], `没有 ${id} 这一步，改成有的那一步`)
    if (s.copies !== 1)
      add(
        at,
        `最后结果只能有一份，${id} 有 ${s.copies} 份；用 result 写明哪一步，或再加一步合成一份`,
      )
    if (draft.confirm && !s.gives.some((g) => g.type === 'doc' && g.required))
      add(['checks'], `要给你看的是 ${id} 的长文；给它加一项必填的 doc，或去掉 human_confirm`)
    if (draft.expect === null) return
    const found = choiceOf(s, ['expect'], draft.expect.field, draft.expect.value)
    if (found !== null && !found.required)
      add(['expect'], `${draft.expect.field} 可以不填，不能写成预期：给它加上 required: true`)
  }
}

/** 按 `after` 分层：前面没有的在第一层，其余在它最靠后的上游的下一层。 */
export function layersOf<S extends { id: string; after?: readonly string[] | undefined }>(
  steps: readonly S[],
): S[][] {
  const rows: S[][] = []
  const placed = new Set<string>()
  let left = [...steps]
  while (left.length > 0) {
    const ready = left.filter((s) => (s.after ?? []).every((id) => placed.has(id)))
    const row = ready.length > 0 ? ready : left
    rows.push(row)
    for (const s of row) placed.add(s.id)
    left = left.filter((s) => !row.includes(s))
  }
  return rows
}
