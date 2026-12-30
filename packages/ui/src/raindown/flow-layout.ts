import type { Status } from './status.tsx'

/**
 * 流程图的内容和排版（add-playbook-flows F11）。内容由页面给，这里只算位置，不认识账本。
 *
 * 从左到右一列一列，同一列里同时做。每一步占一格：上方是读几页的标注，中间是卡片，下方是退回的线和这一步自己的资料。
 * 跨过一列、或连到别的格的线都走最下面，一条一行，所以线再多也不压到卡片。
 */

export interface CanvasStatus {
  status: Status
  detail?: string | undefined
}
/** 一步里的一份。 */
export interface CanvasSeat {
  who: string
  href: string
  status?: CanvasStatus | undefined
  /** 接替了谁、第几轮、为什么没有这一份。 */
  notes: string[]
}
/** 一步读一页：`state` 写读过没有，还没开始的写“要读”。 */
export interface CanvasRead {
  page: string
  state: string
}
/** 一步提议改一页。 */
export interface CanvasEdit {
  who: string
  page: string
  status: CanvasStatus
  /** 那条修改的页面。 */
  href: string
}
export interface CanvasStep {
  id: string
  n: number
  title: string
  /** 右上角：第几轮、互相看不到。 */
  note?: string | undefined
  /** 没有分几份的，点整张卡片去哪。 */
  href: string
  seats: CanvasSeat[]
  /** 整步的状态：本人看的一步，或停在这一步。 */
  status?: CanvasStatus | undefined
  /** 卡片最下面的几句：交什么、和谁不同、少了谁的。 */
  lines: string[]
  now: boolean
  after: string[]
  back?: { to: string; text: string } | undefined
  reads: CanvasRead[]
  edits: CanvasEdit[]
  /** 另带几条规范。 */
  norms: number
}
export interface CanvasPage {
  id: string
  title: string
  /** 用第几版；不写版本的是空的。 */
  version: string
  href: string
}
export interface CanvasModel {
  start: { title: string; note: string }
  end: { title: string; note: string; status?: CanvasStatus | undefined }
  /** 一列一列，同一列里同时做。 */
  steps: CanvasStep[][]
  /** 图上出现的每一页。 */
  pages: CanvasPage[]
}

// ---------- 尺寸 ----------

const CARD = 192
/** 没有分给谁的一步（你来看）窄一些。 */
const NARROW = 112
const START = 96
const END = 88
/** 并排的竖线隔多远。 */
const LANE = 8
/** 标注一行多高。 */
const LINE = 16
/** 图标和字号以外，卡片左右一共让出多少。 */
const INSET = 26

const isWide = (ch: string) => (ch.codePointAt(0) ?? 0) > 0x2e7f || '“”‘’—…·'.includes(ch)
/** 估一段字多宽：汉字按一个字号，其余按六成。 */
export const textWidth = (text: string, size: number): number =>
  [...text].reduce((w, ch) => w + (isWide(ch) ? size : size * 0.6), 0)
const linesOf = (text: string, size: number, room: number, max: number): number =>
  Math.min(max, Math.max(1, Math.ceil((textWidth(text, size) * 1.06) / room)))
/** 放不下就截短。 */
function fit(text: string, room: number): string {
  if (textWidth(text, 12) <= room) return text
  let out = ''
  for (const ch of text) {
    if (textWidth(out + ch, 12) > room - 12) break
    out += ch
  }
  return `${out}…`
}

// ---------- 排好的样子 ----------

export interface Box {
  x: number
  y: number
  w: number
  h: number
}
export interface CanvasLine {
  kind: 'flow' | 'page'
  d: string
}
export interface CanvasLabel {
  x: number
  y: number
  anchor: 'start' | 'middle' | 'end'
  text: string
}
/** 一块资料：几页合在一起，逐页写。 */
export interface CanvasBlock {
  box: Box
  /** 每一步都读的那一块。 */
  shared: boolean
  pages: CanvasPage[]
}
export interface CanvasLayout {
  width: number
  height: number
  start: Box
  end: Box
  cards: { step: CanvasStep; box: Box }[]
  blocks: CanvasBlock[]
  lines: CanvasLine[]
  labels: CanvasLabel[]
}

export const EDIT_LABEL = '提议改'
/** 要读的只有一步时，不说成每一步。 */
export const sharedTitle = (model: CanvasModel): string =>
  model.steps.flat().filter((s) => s.reads.length > 0).length > 1 ? '每一步都读' : '要读'
/** 各步另带几条规范：都一样写一句，不一样按步写；都没有的为 null。 */
export function normsText(model: CanvasModel): string | null {
  const readers = model.steps.flat().filter((s) => s.reads.length > 0)
  const some = readers.filter((s) => s.norms > 0)
  if (some.length === 0) return null
  return new Set(readers.map((s) => s.norms)).size === 1
    ? `另带 ${readers[0]?.norms} 条规范`
    : `另带规范：${some.map((s) => `第 ${s.n} 步 ${s.norms} 条`).join('、')}`
}

/** 每一页有哪几步提议改。 */
export const editsOf = (model: CanvasModel, page: string) =>
  model.steps
    .flat()
    .flatMap((step) => step.edits.filter((e) => e.page === page).map((edit) => ({ step, edit })))

/** 每一步都读的页；本人看的一步不读，不算在内。 */
export function sharedPages(model: CanvasModel): Set<string> {
  const readers = model.steps.flat().filter((s) => s.reads.length > 0)
  return new Set(
    model.pages.flatMap(({ id }) =>
      readers.length > 0 && readers.every((s) => s.reads.some((r) => r.page === id)) ? [id] : [],
    ),
  )
}

const widthOf = (column: CanvasStep[]) =>
  column.every((s) => s.seats.length === 0) ? NARROW : CARD

function cardHeight(s: CanvasStep): number {
  const room = CARD - INSET
  const clamp = (text: string) => linesOf(text, 12, room, 2) * LINE
  const seat = (x: CanvasSeat) =>
    17 + LINE + (x.status ? LINE + 2 : 0) + x.notes.reduce((n, t) => n + clamp(t), 0)
  return (
    26 +
    LINE +
    linesOf(s.title, 14, room, 2) * 20 +
    s.seats.reduce((n, x) => n + seat(x), 0) +
    (s.status ? 17 + LINE : 0) +
    (s.lines.length > 0 ? 17 + s.lines.reduce((n, t) => n + clamp(t), 0) : 0)
  )
}

/** 标题和版本放得进一行吗。 */
export const pageFitsRow = (p: CanvasPage): boolean =>
  textWidth(p.title, 14) + textWidth(p.version, 12) + 8 <= CARD - INSET
const editHeight = (model: CanvasModel, page: string) => editsOf(model, page).length * (LINE + 4)
const blockHeight = (model: CanvasModel, pages: CanvasPage[]): number =>
  18 +
  pages.reduce((n, p) => n + (pageFitsRow(p) ? 20 : 36) + editHeight(model, p.id), 0) +
  (pages.length - 1) * 24
/** 顶上那一块的一行里每一页怎么写。 */
export const sharedText = (p: CanvasPage) => `${p.title}${p.version ? ` ${p.version}` : ''}`

const COUNT = ['', '', '两', '三', '四', '五', '六', '七', '八', '九'] as const
/** 一块资料的线旁写什么：几页都一样写一句，不一样逐页写。 */
function readLines(step: CanvasStep, pages: CanvasPage[], room: number): string[] {
  const reads = pages.flatMap((p) => {
    const read = step.reads.find((r) => r.page === p.id)
    return read ? [{ title: p.title, state: read.state }] : []
  })
  const [first] = reads
  if (first === undefined) return []
  if (reads.every((r) => r.state === first.state)) {
    const all = reads.length === 1 || !/^(还没读|读过)$/.test(first.state)
    return [
      fit(
        all ? first.state : `${COUNT[reads.length] ?? ` ${reads.length} `}页都${first.state}`,
        room,
      ),
    ]
  }
  return reads.map((r) => {
    const state = `：${r.state}`
    return fit(`${fit(r.title, Math.max(36, room - textWidth(state, 12)))}${state}`, room)
  })
}

/** `showPages` 为假时只画流程。 */
export function layoutFlow(model: CanvasModel, showPages: boolean): CanvasLayout {
  const columns = model.steps
  const all = columns.flat()
  const shared = showPages ? sharedPages(model) : new Set<string>()
  const top = model.pages.filter((p) => shared.has(p.id))
  const own = showPages ? model.pages.filter((p) => !shared.has(p.id)) : []
  // 一页只画一次：放在第一个读它的那一步下面，没人读的放在提议改它的那一步下面。
  const homes = new Map(
    own.flatMap((p) => {
      const home =
        all.find((s) => s.reads.some((r) => r.page === p.id)) ??
        all.find((s) => s.edits.some((e) => e.page === p.id))
      return home ? [[p.id, home.id] as const] : []
    }),
  )
  const ownOf = (s: CanvasStep) => own.filter((p) => homes.get(p.id) === s.id)
  const edits = (s: CanvasStep, pages: CanvasPage[]) =>
    s.edits.some((e) => pages.some((p) => p.id === e.page))

  /** 这一列里线要跨过下一列的几张，每张往下走的竖线各占一条。 */
  const far = columns.map((column, i) =>
    column.filter((s) =>
      columns.some((c, k) => k > i + 1 && c.some((x) => x.after.includes(s.id))),
    ),
  )
  /** 两列之间留多宽：前一列往下走的竖线靠左，进后一列每张卡片的竖线靠右，都不叠。 */
  const widest = columns.some((c) => c.length > 1) ? 96 : 52
  const gapTo = (i: number) =>
    Math.max(
      i === 0 ? 40 : widest,
      (i === 0 ? 0 : 12 + (far[i - 1]?.length ?? 0) * LANE) +
        24 +
        ((columns[i] as CanvasStep[]).length - 1) * LANE +
        8,
    )
  const xs: number[] = []
  let right = START
  for (const [i, column] of columns.entries()) {
    xs.push(right + gapTo(i))
    right += gapTo(i) + widthOf(column)
  }
  const span = right - (xs[0] as number)
  const lines: CanvasLine[] = []
  const labels: CanvasLabel[] = []
  const blocks: CanvasBlock[] = []

  // ---------- 每一格多高 ----------

  /** 一条线旁的标注：读的写在左边，提议改的写在右边，各占各的行。 */
  const said = (s: CanvasStep, pages: CanvasPage[]) => {
    const edit = edits(s, pages)
    return { read: readLines(s, pages, edit ? 132 : CARD - 44), edit: edit ? [EDIT_LABEL] : [] }
  }
  const cells = new Map(
    all.map((s) => {
      const mine = ownOf(s)
      const above = said(s, top)
      const below = said(s, mine)
      const rows = above.read.length + above.edit.length
      const backs = s.back !== undefined || all.some((x) => x.back?.to === s.id)
      return [
        s.id,
        {
          mine,
          above,
          below,
          backs,
          over: rows === 0 ? 0 : rows * LINE + 28,
          card: cardHeight(s),
          under:
            (backs ? 40 : 0) +
            (mine.length === 0 ? 0 : (below.read.length + below.edit.length) * LINE + 28),
          block: mine.length === 0 ? 0 : blockHeight(model, mine),
        },
      ] as const
    }),
  )
  type Cell = typeof cells extends Map<string, infer C> ? C : never
  const cellOf = (id: string) => cells.get(id) as Cell

  let topBlock: Box | null = null
  if (top.length > 0) {
    const text = `${sharedTitle(model)}  ${top.map(sharedText).join('、')}  ${normsText(model) ?? ''}`
    const rows = linesOf(text, 14, span - INSET, 20)
    const changed = top.reduce((n, p) => n + editHeight(model, p.id), 0)
    topBlock = { x: xs[0] as number, y: 0, w: span, h: 18 + rows * 20 + changed }
    blocks.push({ box: topBlock, shared: true, pages: top })
  }
  const topEnd = topBlock === null ? 0 : topBlock.h

  /** 同一列里从第一张卡片的顶到最后一张卡片的底。 */
  const stack = (column: CanvasStep[]) =>
    column.reduce((n, s, i) => {
      const c = cellOf(s.id)
      const last = i === column.length - 1
      return n + (i === 0 ? 0 : c.over + 24) + c.card + (last ? 0 : c.under + c.block)
    }, 0)
  const middle = Math.max(
    40,
    ...columns.map((c) => topEnd + cellOf((c[0] as CanvasStep).id).over + stack(c) / 2),
  )

  // ---------- 卡片和各自的资料 ----------

  const boxes = new Map<string, Box>()
  const pageBoxes = new Map<string, Box>()
  let bottom = middle + 40
  for (const [i, column] of columns.entries()) {
    const [x, w] = [xs[i] as number, widthOf(column)]
    let y = middle - stack(column) / 2
    for (const [k, s] of column.entries()) {
      const c = cellOf(s.id)
      if (k > 0) y += c.over + 24
      boxes.set(s.id, { x, y, w, h: c.card })
      y += c.card + c.under
      if (c.mine.length > 0) {
        const box = { x, y, w: CARD, h: c.block }
        blocks.push({ box, shared: false, pages: c.mine })
        for (const p of c.mine) pageBoxes.set(p.id, box)
      }
      y += c.block
    }
    bottom = Math.max(bottom, y)
  }
  const boxOf = (id: string) => boxes.get(id) as Box
  const midY = (b: Box) => b.y + b.h / 2

  // ---------- 流程的线 ----------

  /** 最下面一条一行，给跨格的线走。 */
  let track = bottom + 20
  const nextTrack = () => {
    track += 28
    return track - 8
  }
  const flow = (d: string) => void lines.push({ kind: 'flow', d })
  const start = { x: 0, y: middle - 40, w: START, h: 80 }
  const lastX = right
  const end = { x: lastX + 40, y: middle - 40, w: END, h: 80 }

  for (const [i, column] of columns.entries())
    for (const [k, s] of column.entries()) {
      const to = boxOf(s.id)
      const y = midY(to)
      // 每一张卡片的竖线各走各的，不和旁边的叠在一起。
      const turn = to.x - 24 - k * LANE
      if (s.after.length === 0)
        flow(
          y === middle
            ? `M${START} ${y}H${to.x - 2}`
            : `M${START} ${middle}H${turn}V${y}H${to.x - 2}`,
        )
      for (const id of s.after) {
        const from = boxOf(id)
        const [x0, y0] = [from.x + from.w, midY(from)]
        const near = columns[i - 1]?.some((x) => x.id === id) === true
        if (near)
          flow(y0 === y ? `M${x0} ${y}H${to.x - 2}` : `M${x0} ${y0}H${turn}V${y}H${to.x - 2}`)
        else {
          const at = nextTrack()
          const lane = columns.flatMap((c, n) => (c.some((x) => x.id === id) ? (far[n] ?? []) : []))
          const down = x0 + 20 + lane.findIndex((x) => x.id === id) * LANE
          flow(`M${x0} ${y0}H${down}V${at}H${turn}V${y}H${to.x - 2}`)
        }
      }
      if (s.back === undefined) continue
      const target = boxOf(s.back.to)
      const [mine, theirs] = [to.y + to.h, target.y + target.h]
      const lane = to.x - 12
      flow(
        `M${to.x + 16} ${mine}V${mine + 14}H${lane}V${theirs + 14}H${target.x + target.w - 32}V${theirs + 2}`,
      )
      labels.push({
        x: to.x + 34,
        y: Math.max(mine, theirs) + 31,
        anchor: 'end',
        text: s.back.text,
      })
    }
  flow(`M${lastX} ${middle}H${end.x - 2}`)

  // ---------- 资料的线 ----------

  const know = (d: string) => void lines.push({ kind: 'page', d })
  const words = (x: number, y: number, anchor: CanvasLabel['anchor'], texts: readonly string[]) => {
    for (const [i, text] of texts.entries()) labels.push({ x, y: y + i * LINE, anchor, text })
  }
  for (const column of columns)
    for (const [k, s] of column.entries()) {
      const c = cellOf(s.id)
      const b = boxOf(s.id)
      const [into, out] = [b.x + 40, b.x + b.w - 20]
      if (topBlock !== null) {
        const from = topBlock.h
        const row = b.y - 14 - (c.above.read.length + c.above.edit.length - 1) * LINE
        const turn = row - LINE - 2
        if (c.above.read.length > 0) {
          know(
            k === 0
              ? `M${into} ${from}V${b.y - 2}`
              : `M${b.x - 12} ${from}V${turn}H${into}V${b.y - 2}`,
          )
          words(into + 8, row, 'start', c.above.read)
        }
        if (c.above.edit.length > 0) {
          know(
            k === 0
              ? `M${out} ${b.y}V${from + 2}`
              : `M${out} ${b.y}V${turn}H${b.x + b.w + 12}V${from + 2}`,
          )
          words(out - 8, row + c.above.read.length * LINE, 'end', c.above.edit)
        }
      }
      if (c.mine.length > 0) {
        const [card, block] = [b.y + b.h, b.y + b.h + c.under]
        const row = card + (c.backs ? 40 : 0) + 22
        if (c.below.read.length > 0) {
          know(`M${into} ${block}V${card + 2}`)
          words(into + 8, row, 'start', c.below.read)
        }
        if (c.below.edit.length > 0) {
          know(`M${out} ${card}V${block - 2}`)
          words(out - 8, row + c.below.read.length * LINE, 'end', c.below.edit)
        }
      }
      // 资料画在别的步骤下面：线走最下面一行，字写在那一行上。
      for (const p of own) {
        if (homes.get(p.id) === s.id) continue
        const page = pageBoxes.get(p.id)
        if (page === undefined) continue
        const read = s.reads.find((r) => r.page === p.id)
        if (read) {
          const at = nextTrack()
          const enter = b.y + b.h - 14
          know(
            `M${page.x + CARD} ${midY(page)}H${page.x + CARD + 10}V${at}H${b.x - 16}V${enter}H${b.x - 2}`,
          )
          words(b.x - 8, at - 6, 'start', [`${p.title}：${read.state}`])
        }
        if (s.edits.some((e) => e.page === p.id)) {
          const at = nextTrack()
          know(
            `M${b.x + b.w} ${b.y + b.h - 14}H${b.x + b.w + 16}V${at}H${page.x - 8}V${midY(page)}H${page.x - 2}`,
          )
          words(page.x, at - 6, 'start', [`${EDIT_LABEL}${p.title}`])
        }
      }
    }

  return {
    width: end.x + END,
    height: track > bottom + 20 ? track : bottom,
    start,
    end,
    cards: all.map((step) => ({ step, box: boxOf(step.id) })),
    blocks,
    lines,
    labels,
  }
}
