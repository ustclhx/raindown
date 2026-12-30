import { expect } from 'bun:test'
import type { FlowDefinition, RunPinned } from '@raindown/core'
import type { E2eHub, Event } from './playbook-e2e-rig.ts'
import { visibleText } from './web-wording.ts'

/**
 * 运行页的图和账本逐项比（add-playbook-flows 6.2、6.3"画布每一步和账本一致"）。两边各算各的：账本这边只数事件，不碰运行页用的
 * 那份读取；图这边读的是中枢交给浏览器的那一页，宽屏画的和手机上列的各读一遍。
 */

export interface SeatFacts {
  /** 角色标识。 */
  who: string
  /** 换过人的：接替的是谁。 */
  instead_of: string | null
  /** 第几轮；还没轮到的也算第 1 轮，页面从第 2 轮起才写。 */
  round: number
  /** 页面上那个状态的标识，见 `status.tsx`。 */
  state: 'not_yet' | 'todo' | 'doing' | 'handed_in' | 'cancelled'
}
export interface StepFacts {
  id: string
  after: string[]
  seats: SeatFacts[]
  /** 要读的几页，写成"标识 第几版：读过没有"，做法页在最前。 */
  reads: string[]
  /** 提议改了哪几页、现在怎样，写成"标识：状态"。 */
  edits: string[]
  /** 停在这一步。 */
  paused: boolean
  /** 正等着这一步的人做，图上标出来。 */
  now: boolean
}
export interface RunFacts {
  steps: StepFacts[]
  /** 终点写的状态；没走完是 null。 */
  end: 'as_expected' | 'differs' | 'finished' | 'halted' | null
}

// ---------- 账本 ----------

const versioned = (p: { id: string; version: number | null }) => `${p.id} 第 ${p.version} 版`
/** 此刻领着的，或交了那次的，读过哪几页；没人领着是 null。 */
type Seat = SeatFacts & { task_id: string | null; read: string[] | null }

export function ledgerRun(events: readonly Event[], run_id: string): RunFacts {
  const mine = events.filter((e) => e.payload.run_id === run_id)
  const started = mine.find((e) => e.type === 'flow.started')
  if (started === undefined) throw new Error(`账本里没有 ${run_id}`)
  const { definition, pinned } = started.payload as {
    definition: FlowDefinition
    pinned: RunPinned
  }
  const how = mine.find((e) => e.type === 'flow.ended')?.payload.how as string | undefined
  /** 停因按步骤数：记下一处加一，清掉一处减一。 */
  const pausedAt = (step: string) =>
    how === undefined &&
    mine
      .filter((e) => e.payload.step === step)
      .reduce((n, e) => n + (PAUSES[e.type as keyof typeof PAUSES] ?? 0), 0) > 0
  const created = events.filter(
    (e) => e.type === 'task.created' && e.payload.basis?.run_id === run_id,
  )
  /** 在它前面的各步的任务：重做、换人以后，后面交过的都不算数了，要再轮到才做。 */
  const above = (id: string): Set<string | null> => {
    const after = definition.steps.find((s) => s.id === id)?.after ?? []
    const mine = created.filter((e) => after.includes(e.payload.basis.step)).map((e) => e.task_id)
    return new Set([...mine, ...after.flatMap((x) => [...above(x)])])
  }
  const seatsOf = (step: FlowDefinition['steps'][number]): Seat[] => {
    // 写了几个人就是几份；本人看的一步没有。
    const people = 'gives' in step ? (definition.places[step.by]?.who ?? []) : []
    return people.map((who, i) => {
      const task = created.findLast(
        (e) => e.payload.basis.step === step.id && e.payload.basis.seat === i + 1,
      )
      const state = how === 'stopped' ? 'cancelled' : 'not_yet'
      return task === undefined
        ? { who, instead_of: null, round: 1, state, task_id: null, read: null }
        : seatOf(task, events, above(step.id))
    })
  }
  const steps = definition.steps.map((step): StepFacts => {
    const all = seatsOf(step)
    const own = pinned.steps[step.id]?.reads ?? []
    const pages = [pinned.playbook, ...pinned.pages.filter((p) => own.includes(p.id))]
    return {
      id: step.id,
      after: step.after ?? [],
      seats: all.map(({ task_id: _t, read: _r, ...seat }) => seat),
      reads: pages.map(versioned).map((p) => `${p}：${readBy(all, p)}`),
      edits: editsOf(
        created.filter((e) => e.payload.basis.step === step.id).map((e) => e.task_id),
        events,
      ),
      paused: pausedAt(step.id),
      now: all.some((s) => s.state === 'todo' || s.state === 'doing'),
    }
  })
  return { steps, end: endOf(definition, how, events, created) }
}
const PAUSES = { 'flow.paused': 1, 'flow.pause_cleared': -1 }

function readBy(seats: readonly Seat[], page: string): string {
  if (seats.every((s) => s.read === null)) return '还没开始'
  const n = seats.filter((s) => s.read?.includes(page)).length
  return n === seats.length ? '读过' : n === 0 ? '还没读' : `${seats.length} 份里 ${n} 份读过`
}

/** 重做、没成的换人、本人把在手的换给别人。 */
const AGAIN = ['task.requeued', 'task.handed_off']
function seatOf(task: Event, events: readonly Event[], above: ReadonlySet<string | null>): Seat {
  const seat: Seat = {
    who: task.payload.contract.assignee,
    instead_of: null,
    round: task.payload.basis.round,
    state: 'todo',
    task_id: task.task_id,
    read: null,
  }
  for (const e of events) {
    if (above.has(e.task_id) && e.seq > task.seq && AGAIN.includes(e.type))
      Object.assign(seat, { state: 'not_yet', read: null })
    if (e.task_id !== task.task_id) continue
    if (['task.claimed', 'task.reclaimed'].includes(e.type))
      Object.assign(seat, { state: 'doing', read: [] })
    else if (e.type === 'task.page_read') seat.read?.push(versioned(e.payload as never))
    else if (e.type === 'task.submitted') seat.state = 'handed_in'
    else if (e.type === 'task.cancelled')
      // 停掉以后手上没有人领着，读过没有也就不算了。
      Object.assign(seat, { state: 'cancelled', read: null })
    else if (AGAIN.includes(e.type)) {
      const { round = seat.round, to_claim } = e.payload
      const assignee = e.payload.assignee ?? to_claim.claimant.replace(/^role:/, '')
      const instead_of = assignee === seat.who ? seat.instead_of : seat.who
      Object.assign(seat, { who: assignee, instead_of, round, state: 'todo', read: null })
    }
  }
  return seat
}

function editsOf(tasks: readonly (string | null)[], events: readonly Event[]): string[] {
  return events
    .filter((e) => e.type === 'suggestion.created' && tasks.includes(e.payload.from_task))
    .map(({ payload }) => {
      const done = events.some(
        (e) => e.type === 'suggestion.approved' && e.payload.id === payload.id,
      )
      const page = (payload.kb_diff.path as string).replace(/\/SKILL\.md$/, '')
      return `${page}：${done ? 'approved' : 'waiting'}`
    })
}

/** 走完的，拿最后结果里选的那一项和写的预期比。 */
function endOf(
  { expect: want, result }: FlowDefinition,
  how: string | undefined,
  events: readonly Event[],
  created: readonly Event[],
): RunFacts['end'] {
  if (how === undefined) return null
  if (how === 'stopped') return 'halted'
  const [expected] = Object.entries(want ?? {})
  if (expected === undefined) return 'finished'
  const task = created.findLast((e) => e.payload.basis.step === result)?.task_id
  const last = events.findLast((e) => e.type === 'task.submitted' && e.task_id === task)
  const [name, value] = expected
  const fields: { name: string; choice?: string }[] = last?.payload.fields ?? []
  const given = fields.find((f) => f.name === name)
  return given?.choice === value ? 'as_expected' : 'differs'
}

// ---------- 运行页 ----------

const all = (html: string, re: RegExp) => [...html.matchAll(re)].map((m) => m[1] as string)
const words = (html: string) => visibleText(html).replace(/\s+/g, ' ').trim()
/** 一格的开头：是谁；后面跟着状态和几句说明，到下一格为止。 */
const SEAT = /(?=<span class="[^"]*\btruncate"[^>]*>)/
const WHO = /^<[^>]*>([^<]*)</

/** 图上的每一步，从页面的文字和标记里读回来。`ids` 是名字对应的标识。 */
function stepsIn(html: string, order: readonly string[], ids: Ids): StepFacts[] {
  const [, ...parts] = html.split(/(?=<[a-z]+ [^>]*data-canvas-step=)/)
  return parts.map((part): StepFacts => {
    const tag = /^<[^>]*>/.exec(part)?.[0] ?? ''
    const spoken = part.split('data-canvas-spoken=')[1]?.split('</ul>')[0]
    // 卡片到资料为止：宽屏的资料给读屏念，手机上收在下面。
    const card =
      part.split(spoken === undefined ? /<details|<button/ : 'data-canvas-spoken=')[0] ?? ''
    const [head = '', ...cells] = card.split(SEAT)
    const lines = words(spoken ?? part)
    const headRound = /第 (\d+) 轮/.exec(words(head))?.[1]
    const [last = ''] = cells.slice(-1)
    return {
      id: /data-canvas-step="([^"]*)"/.exec(tag)?.[1] ?? '',
      after: all(lines, /接在((?:第 \d+ 步、?)+)后面/g).flatMap((t) =>
        all(t, /第 (\d+) 步/g).map((n) => order[Number(n) - 1] as string),
      ),
      seats: cells.map((cell): SeatFacts => {
        const text = words(cell)
        const instead = /接替 (\S+)/.exec(text)?.[1]
        const [name = ''] = (WHO.exec(cell)?.[1] ?? '').split(' · ')
        return {
          who: ids.people(name),
          instead_of: instead === undefined ? null : ids.people(instead),
          round: Number(/第 (\d+) 轮/.exec(text)?.[1] ?? headRound ?? 1),
          state: /data-status="([a-z_]+)"/.exec(cell)?.[1] as SeatFacts['state'],
        }
      }),
      reads:
        spoken === undefined
          ? [...part.matchAll(PAGE_LINK)].map(([, id, text, state]) => {
              return `${id} ${/第 \d+ 版$/.exec(text as string)?.[0]}：${state}`
            })
          : all(spoken, /<li>资料：(.*?)<\/li>/g).map((t) => {
              const [, title, version, state] = /^(.*) (第 \d+ 版)，(.*)$/.exec(words(t)) ?? []
              return `${ids.pages(title ?? '')} ${version}：${state}`
            }),
      edits:
        spoken === undefined
          ? [...part.matchAll(EDIT_LINK)].map(([, id, status]) => `${id}：${status}`)
          : all(spoken, /<li>([^<]*提议改“[^<]*)<\/li>/g).map((t) => {
              const [, title, label] = /“(.*)”：([^，]*)/.exec(words(t)) ?? []
              return `${ids.pages(title ?? '')}：${EDIT_WORDS[label ?? '']}`
            }),
      paused: (spoken === undefined ? head : last).includes('data-status="paused"'),
      now: tag.includes('data-canvas-now='),
    }
  })
}
const PAGE_LINK =
  /data-canvas-page="([^"]*)"[^>]*><span[^>]*>([^<]*)<\/span><span[^>]*data-read-state=""[^>]*>([^<]*)</g
const EDIT_LINK = /data-canvas-edit="([^"]*)".*?data-status="([a-z_]+)"/g
const EDIT_WORDS: Record<string, string> = { 等你: 'waiting', 已批准: 'approved' }
interface Ids {
  people(name: string): string
  pages(title: string): string
}

/** 运行页上的图：宽屏和手机读出来的必须一样，返回其中一份。 */
export function shownRun(
  html: string,
  names: Readonly<Record<string, { name: string }>>,
): RunFacts {
  const from = html.indexOf('data-section="canvas"')
  if (from < 0) throw new Error('运行页上没有图')
  const canvas = html.slice(from, html.indexOf('data-section="steps"', from))
  const cut = canvas.indexOf('data-canvas-list')
  const [wide, phone] = [canvas.slice(0, cut), canvas.slice(cut)]
  const known = (what: string, table: Map<string, string>) => (name: string) => {
    const id = table.get(name)
    if (id === undefined) throw new Error(`图上的${what}“${name}”对不上是哪一个`)
    return id
  }
  const titles = [...phone.matchAll(PAGE_LINK)].map(([, id = '', text = '']) => {
    return [words(text).replace(/ 第 \d+ 版$/, ''), id] as const
  })
  const ids: Ids = {
    people: known('人', new Map(Object.entries(names).map(([id, p]) => [p.name, id]))),
    pages: known('资料', new Map(titles)),
  }
  const order = all(phone, /data-canvas-step="([^"]*)"/g)
  const steps = stepsIn(phone, order, ids)
  expect(stepsIn(wide, order, ids)).toEqual(steps)
  // 终点在最后一步后面：宽屏是图的最后一格，手机是最后一行。
  const [on_wide, on_phone] = [
    wide.slice(wide.lastIndexOf('<foreignObject')),
    phone.slice(phone.lastIndexOf('>结束<')),
  ].map((x) => /data-status="([a-z_]+)"/.exec(x)?.[1] ?? null)
  expect(on_wide).toBe(on_phone as string | null)
  return { steps, end: on_phone as RunFacts['end'] }
}

/** 此刻打开运行页，图和账本逐项一样；返回账本算出来的，接着对写死的样子。 */
export async function canvasAsLedger(h: E2eHub, run_id: string): Promise<RunFacts> {
  const events = await h.events()
  const { html } = await h.live.runPage(run_id)
  const facts = ledgerRun(events, run_id)
  expect(shownRun(html, h.people)).toEqual(facts)
  return facts
}

const WORDS: Record<SeatFacts['state'], string> = {
  not_yet: '还没轮到',
  todo: '待领',
  doing: '进行中',
  handed_in: '已交',
  cancelled: '已取消',
}
/** 写成一行一步，好对着看：`draft：aa 已交；bb 第 2 轮 进行中`；没走完的不写终点。 */
export const runLines = ({ steps, end }: RunFacts): string[] => [
  ...steps.map(
    (s) =>
      `${s.id}：${s.seats
        .map((x) =>
          [
            x.who,
            x.instead_of === null ? null : `接替 ${x.instead_of}`,
            x.round > 1 ? `第 ${x.round} 轮` : null,
            WORDS[x.state],
          ]
            .filter((w) => w !== null)
            .join(' '),
        )
        .join('；')}${s.paused ? '（停在这里）' : ''}`,
  ),
  ...(end === null ? [] : [`终点：${end}`]),
]
