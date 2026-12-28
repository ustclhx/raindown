import { fitString, jsonBytes } from '../principals/brief.ts'
import {
  CHAT_BEFORE_ITEMS_MAX,
  CHAT_PACK_MAX_BYTES,
  type ChatLine,
  type ChatMaterialLine,
  type ChatPack,
  type ChatPage,
  chatBeforeMore,
  chatMaterialMore,
  ENTRY_NO_NOTICE,
  ENTRY_SELF,
  type EntryPack,
} from './schema.ts'

/**
 * 领取一轮和翻看的装法（add-conversation D2、D7）：都按最终的紧凑 JSON 量，不超过 `CHAT_PACK_MAX_BYTES`。
 * 普通的一轮和总入口的一轮、真的服务和假实现，都用这一份。
 */

type Row = { before: ChatLine } | { material: ChatMaterialLine }
/** 一页：几句，或一句太长的其中一段（第几段、共几段）。 */
interface Leaf {
  rows: Row[]
  piece?: [number, number]
}

const fits = (value: unknown) => jsonBytes(value) <= CHAT_PACK_MAX_BYTES

const pageOf = (id: string, part: number, leaf: Leaf | undefined, next: boolean): ChatPage => {
  const before = (leaf?.rows ?? []).flatMap((r) => ('before' in r ? [r.before] : []))
  const material = (leaf?.rows ?? []).flatMap((r) => ('material' in r ? [r.material] : []))
  return {
    kind: 'chat',
    id,
    part,
    ...(before.length > 0 ? { before } : {}),
    ...(material.length > 0 ? { material } : {}),
    ...(leaf?.piece === undefined ? {} : { piece: leaf.piece }),
    ...(next ? { next: part + 1 } : {}),
  }
}
/** 页码、段数按六位数留位置，装好以后换成真的只会更短。 */
const PART = 999_999
const leafFits = (id: string, leaf: Leaf) =>
  fits(pageOf(id, PART, { piece: [PART, PART], ...leaf }, true))

const withText = (row: Row, text: string): Row =>
  'before' in row
    ? { before: row.before.with(1, text) as ChatLine }
    : { material: row.material.with(1, text) as ChatMaterialLine }
const textOf = (row: Row): string => ('before' in row ? row.before[1] : row.material[1])

/** 一句自己就超过一页：按码点切成几段，各占一页，照次序拼起来就是全文。 */
function splitRow(id: string, row: Row): Leaf[] {
  const points = Array.from(textOf(row))
  const rows: Row[] = []
  for (let from = 0; from < points.length; ) {
    let low = 1
    let high = points.length - from
    while (low < high) {
      const mid = Math.ceil((low + high) / 2)
      const part = withText(row, points.slice(from, from + mid).join(''))
      if (leafFits(id, { rows: [part] })) low = mid
      else high = mid - 1
    }
    rows.push(withText(row, points.slice(from, from + low).join('')))
    from += low
  }
  return rows.map((r, i) => ({ rows: [r], piece: [i + 1, rows.length] }))
}

/** 分页，页内总是从旧到新；`latestFirst` 时从最近的一句往前装，第一页就是最近的。 */
function leavesOf(id: string, rows: readonly Row[], latestFirst: boolean): Leaf[] {
  const leaves: Leaf[] = []
  let page: Row[] = []
  const flush = () => {
    if (page.length > 0) leaves.push({ rows: page })
    page = []
  }
  for (const row of latestFirst ? rows.toReversed() : rows) {
    const more = latestFirst ? [row, ...page] : [...page, row]
    if (more.length <= CHAT_BEFORE_ITEMS_MAX && leafFits(id, { rows: more })) {
      page = more
      continue
    }
    flush()
    if (leafFits(id, { rows: [row] })) page = [row]
    else leaves.push(...splitRow(id, row))
  }
  flush()
  return leaves
}

const materialLeaves = (id: string, material: readonly ChatMaterialLine[]) =>
  leavesOf(
    id,
    material.map((m) => ({ material: m })),
    false,
  )

/**
 * 翻看的一页。先是这一轮的资料，从头到尾；再是以前几轮的，近的在前。`past` 从旧到新，一轮一组：
 * 各写转给它的资料，再写当面说的。翻过了头是没有内容的一页，也没有 `next`。
 */
export function layoutChatPage(i: {
  id: string
  part: number
  /** 这一轮的资料，全文；它没取走过这一轮就不给。 */
  material: readonly ChatMaterialLine[]
  past: readonly { material: readonly ChatMaterialLine[]; before: readonly ChatLine[] }[]
}): ChatPage {
  const past = i.past.flatMap((t): Row[] => [
    ...t.material.map((material) => ({ material })),
    ...t.before.map((before) => ({ before })),
  ])
  const leaves = [...materialLeaves(i.id, i.material), ...leavesOf(i.id, past, true)]
  return pageOf(i.id, i.part, leaves[i.part - 1], i.part < leaves.length)
}

/**
 * 把领取的整包收到上限以内。传进来的是没缩过的：前文已按条数和字数取好，`material` 是全文，名单和任务
 * 已按张数取好。`owner` 一字不缩；放得下就原样给。放不下时依次：
 *
 * 1. 前文，从最早的一句开始去掉；
 * 2. 总入口的名单只留标识、张数、收不收得到通知和哪个是它自己，再去掉任务标题，再从最早的一张开始去掉任务，记进 `tasks_more`；
 * 3. 资料，从最后一句往前平均分剩下的地方，各留开头，一句也放不下的不列；`material_more` 写明翻哪几页读全。
 *
 * 使用者没得到回话的话有 `CHAT_OPEN_BYTES_MAX` 管着，发的时候就保证它连同最小的外壳放得下。
 */
export function layoutChatPack<T extends ChatPack | EntryPack>(full: T): T {
  const material = full.material ?? []
  const parts = materialLeaves(full.id, material).length
  let pack: ChatPack | EntryPack = full
  if (pack.more !== undefined) pack = { ...pack, more: chatBeforeMore(parts + 1) }

  while (!fits(pack) && pack.before !== undefined) {
    const { before, ...rest } = pack
    const kept = before.slice(1)
    pack = {
      ...rest,
      ...(kept.length > 0 ? { before: kept } : {}),
      more: chatBeforeMore(parts + 1),
    } as ChatPack | EntryPack
  }
  if (!fits(pack) && pack.kind === 'entry')
    pack = {
      ...pack,
      roster: pack.roster.map(([id, held, what]) =>
        what === ENTRY_SELF
          ? [id, held, what]
          : what?.endsWith(ENTRY_NO_NOTICE)
            ? [id, held, ENTRY_NO_NOTICE]
            : [id, held],
      ),
    }
  if (!fits(pack) && pack.kind === 'entry' && pack.tasks !== undefined)
    pack = { ...pack, tasks: pack.tasks.map(([id, to, stage]) => [id, to, stage]) }
  while (!fits(pack) && pack.kind === 'entry' && pack.tasks !== undefined) {
    const { tasks, tasks_more = 0, ...rest } = pack
    const kept = tasks.slice(1)
    pack = { ...rest, ...(kept.length > 0 ? { tasks: kept } : {}), tasks_more: tasks_more + 1 }
  }
  if (!fits(pack) && material.length > 0) {
    const { material: _full, ...rest } = pack
    const base = { ...rest, material_more: chatMaterialMore(parts) }
    const kept: ChatMaterialLine[] = []
    const sized = (lines: ChatMaterialLine[]) => jsonBytes({ ...base, material: lines })
    material.toReversed().forEach((line, i) => {
      const share = Math.floor((CHAT_PACK_MAX_BYTES - sized(kept)) / (material.length - i))
      // 逗号和空文字的外壳先扣掉，剩下的给文字；`fitString` 量的是连引号的长度。
      const shell = jsonBytes(line.with(1, '')) + 1
      const { text } = fitString(line[1], share - shell + 2)
      if (text !== '') kept.unshift(line.with(1, text) as ChatMaterialLine)
    })
    pack = (kept.length > 0 ? { ...base, material: kept } : base) as ChatPack | EntryPack
  }
  return pack as T
}
