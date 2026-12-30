import {
  type FlowDefinition,
  type FlowStep,
  isOwnerStep,
  layersOf,
  type RunPinned,
  type StepGraph,
  scheduleText,
} from '@raindown/core'
import type { CanvasEdit, CanvasModel, CanvasPage, CanvasSeat, CanvasStep } from '@raindown/ui'
import type { RunSeatView, RunStepView, RunView } from '../flows/types.ts'
import { ownerBadge, runBadge, seatBadge } from './flow-words.ts'
import { absoluteTime, kbEntryHref } from './page.tsx'
import type { RunEditView } from './run-facts.ts'

/**
 * 流程图的内容（add-playbook-flows F11）：由做法页的步骤图，或一次运行固定的那一份加上它此刻的样子算出来。只算，
 * 不读账本；页面取什么、画什么用的是同一次读取。
 */

/** 每一步、每一份在页面上的位置：点图上的，跳到下面那一处。 */
export const stepAnchor = (step: string) => `step-${step}`
export const seatAnchor = (step: string, seat: number) => `seat-${step}-${seat}`
export const versionText = (version: number | null): string =>
  version === null ? '版本未知' : `第 ${version} 版`

type TitleOf = (id: string) => string | null
const pageOf = (id: string, version: string, titleOf: TitleOf): CanvasPage => ({
  id,
  title: titleOf(id) ?? id,
  version,
  href: kbEntryHref(id),
})

const backText = (max: number) => `没过退回，最多 ${max} 次`
/** 能退回的一步都只接一步。 */
const backOf = (s: {
  after?: readonly string[] | undefined
  back?: { max: number } | undefined
}) =>
  s.back === undefined || s.after?.[0] === undefined
    ? undefined
    : { to: s.after[0], text: backText(s.back.max) }

// ---------- 做法页 ----------

/** 做法页的图：没有人，也没有进度。`graph` 是编好的，写坏了的页没有它，也就不画。 */
export function canvasOfPage(
  graph: StepGraph,
  o: {
    titleOf: TitleOf
    /** 这一页现在第几版，写在图上的样子。 */
    versionOf: (id: string) => string
    /** 这一步适用几条规范。 */
    normsOf: (step: string) => number
  },
): CanvasModel {
  const self = `skills/${graph.id}`
  const rows = layersOf(graph.steps)
  const order = rows.flat().map((s) => s.id)
  const nth = (ids: readonly string[]) =>
    ids.map((id) => `第 ${order.indexOf(id) + 1} 步`).join('、')
  const steps = rows.map((row) =>
    row.map((s): CanvasStep => {
      const href = `#${stepAnchor(s.id)}`
      const lines = [
        s.copies > 1 && s.different_models ? '模型各不相同' : null,
        s.not_by ? `和${nth(s.not_by)}不是同一个 bot` : null,
        s.other_model ? `和${nth(s.other_model)}不是同一个模型` : null,
        s.at_least ? `前面到 ${s.at_least} 份就能做` : null,
      ].filter((x) => x !== null)
      return {
        id: s.id,
        n: order.indexOf(s.id) + 1,
        title: s.goal,
        note: s.copies > 1 ? '互相看不到' : undefined,
        href,
        seats: Array.from({ length: s.copies }, (_, i) => ({
          who: s.copies > 1 ? `${s.post} 岗位 · 第 ${i + 1} 份` : `${s.post} 岗位`,
          href,
          notes: [],
        })),
        lines,
        now: false,
        after: s.after,
        back: backOf(s),
        reads: [self, ...s.reads].map((page) => ({ page, state: '要读' })),
        edits: [],
        norms: o.normsOf(s.id),
      }
    }),
  )
  if (graph.confirm !== null)
    steps.push([
      ownerCard(order.length + 1, 'confirm', [graph.confirm.after], `#${stepAnchor('confirm')}`),
    ])
  const ids = [...new Set([self, ...graph.steps.flatMap((s) => s.reads)])]
  return {
    start: {
      title: '开始',
      note: graph.every === null ? '你或总入口' : scheduleText(graph.every),
    },
    end: { title: '结束', note: '' },
    steps,
    pages: ids.map((id) => pageOf(id, o.versionOf(id), o.titleOf)),
  }
}
const ownerCard = (n: number, id: string, after: string[], href: string): CanvasStep => ({
  id,
  n,
  title: '你来看',
  href,
  seats: [],
  lines: [],
  now: false,
  after,
  reads: [],
  edits: [],
  norms: 0,
})

// ---------- 一次运行 ----------

const ACTIVE = new Set<RunSeatView['state']>(['open', 'working', 'asking', 'answered', 'expired'])
/** 在等他做的几格。 */
export const isActive = (seat: Pick<RunSeatView, 'state'>): boolean => ACTIVE.has(seat.state)

/** 一步的几份里，这一页读过没有。没有这一份的不算。 */
export function readText(seats: readonly Pick<RunSeatView, 'state' | 'read'>[], page: string) {
  const all = seats.filter((s) => s.state !== 'absent')
  if (all.every((s) => s.read === null)) return '还没开始'
  const read = all.filter((s) => s.read?.includes(page)).length
  if (read === all.length) return '读过'
  return read === 0 ? '还没读' : `${all.length} 份里 ${read} 份读过`
}

const STARTED = { user: '你', entry: '总入口', every: '自己开始' } as const
const pinnedStep = (def: FlowDefinition, id: string): FlowStep | undefined =>
  def.steps.find((s) => s.id === id)

/** 运行页的图：`run` 和页面下面的列表是同一次读到的，`edits` 是紧跟着读的。 */
export function canvasOfRun(
  run: RunView,
  o: { titleOf: TitleOf; edits: readonly RunEditView[] },
): CanvasModel {
  const { pinned } = run
  const paused = new Set(run.pauses.flatMap((p) => ('step' in p.pause ? [p.pause.step] : [])))
  let n = 0
  const steps = run.rows.map((row) =>
    row.map((step): CanvasStep => {
      n += 1
      return runStep(run, step, n, paused.has(step.id), o.edits)
    }),
  )
  const pages = [pinned.playbook, ...pinned.pages].map((p) =>
    pageOf(p.id, versionText(p.version), o.titleOf),
  )
  for (const e of o.edits)
    if (!pages.some((p) => p.id === e.page))
      pages.push({ id: e.page, title: e.title, version: '', href: kbEntryHref(e.page) })
  return {
    start: {
      title: '开始', // 年份在页头的时间里有，图上只写月日。
      note: `${STARTED[run.by.kind]}\n${absoluteTime(run.started_at).slice(5)}`,
    },
    end: endOf(run),
    steps,
    pages,
  }
}

function endOf(run: RunView): CanvasModel['end'] {
  return run.ended_at === null
    ? { title: '结束', note: '还没到' }
    : { title: '结束', note: '', status: { status: runBadge(run) } }
}

function runStep(
  run: RunView,
  step: RunStepView,
  n: number,
  paused: boolean,
  edits: readonly RunEditView[],
): CanvasStep {
  const spec = pinnedStep(run.definition, step.id)
  const work = spec === undefined || isOwnerStep(spec) ? null : spec
  const known: RunPinned['steps'][string] | undefined = run.pinned.steps[step.id]
  const [only] = step.seats.length === 1 ? step.seats : []
  const seats = step.seats.map((s): CanvasSeat => {
    const model = s.model?.registered ?? s.model?.reported ?? null
    return {
      who: model === null ? s.who.name : `${s.who.name} · ${model}`,
      href: `#${only === undefined ? seatAnchor(step.id, s.seat) : stepAnchor(step.id)}`,
      status: seatBadge(run, s),
      notes: [
        only === undefined && s.round > 1 ? `第 ${s.round} 轮` : null,
        s.instead_of === null ? null : `接替 ${s.instead_of.name}`,
        s.why,
      ].filter((x) => x !== null),
    }
  })
  const turn = step.state === 'owner_turn'
  const read = work === null ? [] : [run.pinned.playbook.id, ...(known?.reads ?? [])]
  return {
    id: step.id,
    n,
    title: step.goal,
    note:
      only !== undefined && only.round > 1
        ? `第 ${only.round} 轮`
        : work?.separate
          ? '互相看不到'
          : undefined,
    href: `#${stepAnchor(step.id)}`,
    seats,
    status: paused ? { status: 'paused' } : step.owner ? ownerBadge(run, step) : undefined,
    lines: [
      ...step.missing.map((m) => `少了 ${m.who.name} 这一份：${m.why}`),
      ...(step.as_is ? ['你决定就用这一版'] : []),
      ...(run.final?.step === step.id
        ? [`最后的结果${run.final.round > 1 ? `，第 ${run.final.round} 轮` : ''}`]
        : []),
    ],
    now: turn || step.seats.some(isActive),
    after: spec?.after ?? [],
    back: work === null ? undefined : backOf(work),
    reads: read.map((page) => ({ page, state: readText(step.seats, page) })),
    edits: edits
      .filter((e) => e.step === step.id)
      .map(
        (e): CanvasEdit => ({
          who: e.who,
          page: e.page,
          status: e.status,
          href: e.href,
        }),
      ),
    norms: known?.norms.length ?? 0,
  }
}
