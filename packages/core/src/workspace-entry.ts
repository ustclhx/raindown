import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import {
  type Document,
  isCollection,
  isMap,
  isScalar,
  isSeq,
  Lexer,
  type Pair,
  parseDocument,
  stringify,
  type YAMLMap,
  type YAMLSeq,
} from 'yaml'
import { inspectConfigSubdir, readRegularFile } from './deliverables/load.ts'
import { workspaceRefsSync } from './principals/load.ts'
import { WORKSPACE_ID_RE } from './schema/common.ts'
import {
  type PlaybookSwitch,
  type WorkspaceEntry,
  workspaceEntry,
  workspaceItems,
  workspaceSchema,
} from './schema/workspace.ts'

/**
 * 项目文件里的 `entry`（add-conversation D6）、`posts` 和 `playbooks`（add-playbook-flows F3）：读，和在原文上改。
 *
 * 只动要变的那个值，别的字节原样留着：先从解析结果里拿到它在原文的位置，再换掉或拿掉那一段，不从解析出来的
 * 结果重写文件。值没变就一个字节不动。写法认不出来、会丢掉注释、改完重新解析对不上的，都当改不了，由调用方
 * 请使用者先改成普通写法。
 */

export const WORKSPACE_FILE_MAX_BYTES = 64 * 1024

/** 保存总入口时写的：升级前的 `deliverable` 只读不写。 */
export type WorkspaceEntryNext = Omit<WorkspaceEntry, 'deliverable'>

export interface WorkspaceEntryRead {
  /** 文件名，带后缀。 */
  name: string
  text: string
  /** 合格的总入口设置；没写、或写的是别的，都是 null。 */
  entry: WorkspaceEntry | null
  /** `entry` 写着别的东西时，那一段的原文。 */
  leftover: string | null
  /** 页面看到的是哪一版：随 `entry` 那一段的原文和读出来的设置变（锚点写在别处也算），别处的改动不影响。 */
  version: string
}

type Node = NonNullable<Document['contents']>
type At = {
  root: YAMLMap
  /** 要改的那一对，例如 `entry`；没写为 null。 */
  pair: Pair<Node, Node | null> | null
}

/** 值里最后一个字之后。集合自己记的范围会把后面不属于它的注释也算进去，所以一层层找到最后一项。 */
function contentEnd(node: Node | null | undefined, otherwise: number): number {
  if (node?.range == null) return otherwise
  if (isCollection(node) && node.flow !== true) {
    const last = node.items.at(-1) as Node | Pair<Node, Node | null> | undefined
    if (last === undefined) return node.range[1]
    if ('range' in last) return contentEnd(last as Node, node.range[0])
    const { key, value } = last as Pair<Node, Node | null>
    return contentEnd(value, key.range?.[1] ?? node.range[0])
  }
  return node.range[1]
}

const lineStart = (text: string, at: number) => text.lastIndexOf('\n', at - 1) + 1
function lineEnd(text: string, at: number): number {
  // 多行文字的范围已经带着最后的换行。
  if (at > 0 && text[at - 1] === '\n') return at
  const n = text.indexOf('\n', at)
  return n < 0 ? text.length : n + 1
}
const eolOf = (text: string) => (text.includes('\r\n') ? '\r\n' : '\n')

/** 这一对占的几行：到值的末尾，连同后面缩进比它深的注释；同一层的注释属于下一项，不算。 */
function linesOf(text: string, pair: Pair<Node, Node | null>): [number, number] {
  const from = pair.key.range?.[0] as number
  const start = lineStart(text, from)
  const indent = from - start
  let end = lineEnd(text, contentEnd(pair.value, pair.key.range?.[1] as number))
  for (let at = end; at < text.length; ) {
    const next = lineEnd(text, at + 1)
    const line = text.slice(at, next)
    const deep = line.search(/\S/)
    if (deep >= 0 && (line[deep] !== '#' || deep <= indent)) break
    if (deep >= 0) end = next
    at = next
  }
  return [start, end]
}

const pairOf = (map: YAMLMap, key: string) =>
  (map.items as Pair<Node, Node | null>[]).find((p) => isScalar(p.key) && p.key.value === key) ??
  null

/** 有语法错误、最外层不是一项项的，返回 null。 */
function locate(text: string, key = 'entry'): At | null {
  const doc = parseDocument(text)
  const root = doc.contents
  if (doc.errors.length > 0 || !isMap(root)) return null
  return { root: root as YAMLMap, pair: pairOf(root as YAMLMap, key) }
}

/** 拿掉或换掉一段；`put` 从行首写起、带着换行。前一行没有换行时补上。 */
function splice(text: string, [from, to]: [number, number], put: string): string {
  const head = text.slice(0, from)
  const eol = eolOf(text)
  return `${head}${put !== '' && head !== '' && !head.endsWith('\n') ? eol : ''}${put}${text.slice(to)}`
}
const block = (value: unknown, indent: string, eol: string) =>
  stringify(value)
    .trimEnd()
    .split('\n')
    .map((line) => `${indent}${line}${eol}`)
    .join('')
const indentOf = (text: string, map: YAMLMap) => {
  const at = (map.items[0] as Pair<Node, Node | null>).key.range?.[0] as number
  return text.slice(lineStart(text, at), at)
}
/** 接在这一层最后一项后面。 */
const append = (text: string, map: YAMLMap, value: Record<string, unknown>) => {
  const [, end] = linesOf(text, map.items.at(-1) as Pair<Node, Node | null>)
  return splice(text, [end, end], block(value, indentOf(text, map), eolOf(text)))
}

/** 写成一个词；原来带引号的照旧带。 */
function word(value: unknown, like?: Node | null): string {
  const quote = isScalar(like) ? like.type : undefined
  if (typeof value === 'string' && quote === 'QUOTE_DOUBLE') return JSON.stringify(value)
  if (typeof value === 'string' && quote === 'QUOTE_SINGLE')
    return `'${value.replaceAll("'", "''")}'`
  return stringify(value).trimEnd()
}
const inline = (value: unknown): string =>
  Array.isArray(value) ? `[${value.map((v) => word(v)).join(', ')}]` : word(value)

type Range = [number, number]
/** 写在一行里的一项占的位置：值是空的只有键。 */
const spanOf = (item: Node | Pair<Node, Node | null>): Range => {
  if ('range' in item) return [item.range?.[0] as number, item.range?.[1] as number]
  const { key, value } = item as Pair<Node, Node | null>
  return [key.range?.[0] as number, value?.range?.[1] ?? (key.range?.[1] as number)]
}
/**
 * 写在括号里的几项：拿掉不要的，连同一个逗号；新的接在最后。拿掉的那一段里有注释就不改，分不清它说的是谁。
 */
function editInline(
  text: string,
  box: YAMLMap | YAMLSeq,
  keep: readonly boolean[],
  added: readonly string[],
): string | null {
  const items = (box.items as (Node | Pair<Node, Node | null>)[]).map(spanOf)
  if (items.length === 0) {
    const at = (box.range?.[0] as number) + 1
    return text.slice(0, at) + added.join(', ') + text.slice(at)
  }
  const last = keep.lastIndexOf(true)
  const [first, end] = [items[0]?.[0] as number, items.at(-1)?.[1] as number]
  const cuts = items.flatMap(([from], i): Range[] =>
    keep[i] === true || i > last ? [] : [[from, items[i + 1]?.[0] as number]],
  )
  const tail: Range = [last < 0 ? first : (items[last]?.[1] as number), end]
  if ([...cuts, tail].some(([a, b]) => text.slice(a, b).includes('#') && a !== b)) return null
  let out =
    text.slice(0, tail[0]) +
    (last < 0 ? added.join(', ') : added.map((x) => `, ${x}`).join('')) +
    text.slice(tail[1])
  for (const [a, b] of cuts.toReversed()) out = out.slice(0, a) + out.slice(b)
  return out
}

/** 名单一行一个时，去掉的只删那一行，新加的接在后面；留下的连同注释不动。`ids` 是读出来的每一项。 */
function editList(
  text: string,
  items: readonly Node[],
  ids: readonly string[],
  next: readonly string[],
): string {
  const rows = items.map((node, i) => {
    const [from, to] = node.range as [number, number, number]
    return { id: ids[i] as string, from: lineStart(text, from), to: lineEnd(text, to) }
  })
  const first = text.slice(rows[0]?.from, items[0]?.range?.[0]).replace(/[&!]\S+\s+$/, '')
  const added = next.filter((id) => !ids.includes(id))
  const eol = eolOf(text)
  const end = rows.at(-1)?.to as number
  let out = splice(text, [end, end], added.map((id) => `${first}${word(id)}${eol}`).join(''))
  for (const r of rows.toReversed())
    if (!next.includes(r.id)) out = out.slice(0, r.from) + out.slice(r.to)
  return out
}

/** 改 `entry` 里的一项。`now` 是读出来的，没变的不碰。 */
function editItem(
  text: string,
  key: keyof WorkspaceEntry,
  now: unknown,
  next: unknown,
): string | null {
  if (isDeepStrictEqual(now, next)) return text
  const map = locate(text)?.pair?.value
  if (!isMap(map)) return null
  const pair = pairOf(map as YAMLMap, key)
  if (map.flow === true) {
    const keep = map.items.map((p) => p !== pair)
    if (pair === null || next === undefined)
      return editInline(
        text,
        map as YAMLMap,
        keep,
        next === undefined ? [] : [`${key}: ${inline(next)}`],
      )
  }
  if (pair === null) return append(text, map as YAMLMap, { [key]: next })
  if (next === undefined) return splice(text, linesOf(text, pair), '')
  const { value } = pair
  if (value?.range == null) return null
  if (Array.isArray(next) && Array.isArray(now) && isSeq(value)) {
    if (value.flow !== true) return editList(text, value.items as Node[], now, next)
    return editInline(
      text,
      value,
      now.map((id) => next.includes(id)),
      next.filter((id) => !now.includes(id)).map((id) => word(id)),
    )
  }
  const put = Array.isArray(next) ? inline(next) : word(next, value)
  return text.slice(0, value.range[0]) + put + text.slice(value.range[1])
}

const KEYS = ['role', 'can_send_to', 'playbook', 'paused'] as const

/** `now` 是读出来的 `entry`。 */
function edited(text: string, now: unknown, next: WorkspaceEntryNext | null): string | null {
  const at = locate(text)
  if (at === null) return null
  const { root, pair } = at
  if (pair === null && next === null) return text
  // 整份写在一行里的，只在没变时放行。
  if (root.flow === true) return null
  if (next === null) return splice(text, linesOf(text, pair as Pair<Node, Node | null>), '')
  if (pair === null) return append(text, root, { entry: next })
  const current = workspaceEntry.safeParse(now)
  // 原来写的是别的东西：整段换掉。
  if (!current.success)
    return splice(
      text,
      linesOf(text, pair),
      block({ entry: next }, indentOf(text, root), eolOf(text)),
    )
  if (!isMap(pair.value)) return null
  const [was, want] = [filled(current.data), filled(next)]
  let out: string | null = text
  for (const key of KEYS) if (out !== null) out = editItem(out, key, was[key], want[key])
  return out
}

/** 没写的按缺省补上：写着缺省和没写是一回事，改回缺省时改值、不删那一行，行尾的注释就留得住。 */
const filled = (e: WorkspaceEntryNext): WorkspaceEntryNext => ({
  ...e,
  paused: e.paused === true,
})
/** 名单不分先后。 */
const sameEntry = (a: WorkspaceEntryNext, b: WorkspaceEntryNext): boolean => {
  const of = (e: WorkspaceEntryNext) => ({ ...filled(e), can_send_to: e.can_send_to?.toSorted() })
  return isDeepStrictEqual(of(a), of(b))
}
function valuesOf(text: string): Record<string, unknown> | null {
  try {
    const doc = parseDocument(text)
    return doc.errors.length > 0 ? null : (doc.toJS() as Record<string, unknown>)
  } catch {
    return null
  }
}

/** 全文里的注释、锚点、标签和多行文字的开头（`|`、`>-`），按次序。 */
function marksOf(text: string): string[] {
  const words = [...new Lexer().lex(text)]
  // 文字的内容前面都有一个记号，内容本身以 `#` 开头的不算注释。
  return words.filter((w, i) => /^[#&!|>]/.test(w) && words[i - 1] !== '\u001f')
}

const commentsIn = (text: string) => marksOf(text).filter((w) => w.startsWith('#'))
const others = (o: Record<string, unknown>) => Object.entries(o).filter(([k]) => k !== 'entry')
/** 拿掉升级前写的 `deliverable`，连同它自己的注释；拿不干净返回 null。 */
function withoutDeliverable(text: string, before: Record<string, unknown>): string | null {
  const { deliverable, ...kept } = before.entry as Record<string, unknown>
  const out = editItem(text, 'deliverable', deliverable, undefined)
  const after = out === null ? null : valuesOf(out)
  return after !== null &&
    isDeepStrictEqual(others(before), others(after)) &&
    isDeepStrictEqual(after.entry, kept)
    ? out
    : null
}

/**
 * 把 `entry` 改成 `next`（null 是拿掉），返回改好的全文。改完逐项核对过：别的键和次序没变，`entry` 恰好是
 * 要写的、或真的没有了；核不过、或文件的写法认不出来，返回 null。
 */
export function editWorkspaceEntry(text: string, next: WorkspaceEntryNext | null): string | null {
  const before = valuesOf(text)
  if (before === null) return null
  const current = workspaceEntry.safeParse(before.entry)
  if (next !== null && current.success && current.data.deliverable !== undefined) {
    const bare = withoutDeliverable(text, before)
    return bare === null ? null : editWorkspaceEntry(bare, next)
  }
  if (next !== null && current.success && sameEntry(current.data, next)) return text
  const out = edited(text, before.entry, next)
  // 总入口还在的，注释和特殊写法一个都不能少；取消、换掉别的东西是整段拿走。
  if (
    out !== null &&
    next !== null &&
    current.success &&
    !isDeepStrictEqual(marksOf(out), marksOf(text))
  )
    return null
  const after = out === null ? null : valuesOf(out)
  if (out === null || after === null) return null
  const wrote = workspaceEntry.safeParse(after.entry)
  if (!isDeepStrictEqual(others(before), others(after))) return null
  const same =
    next === null ? !Object.hasOwn(after, 'entry') : wrote.success && sameEntry(wrote.data, next)
  return same ? out : null
}

// ---------- 岗位和做法的开关 ----------

/** 改哪一项：一个岗位的名单，或一页做法的开关；`next` 为 null 是拿掉这一项。 */
export type WorkspaceItemEdit =
  | { section: 'posts'; item: string; next: readonly string[] | null }
  | { section: 'playbooks'; item: string; next: PlaybookSwitch | null }

const itemText = (next: NonNullable<WorkspaceItemEdit['next']>): string =>
  Array.isArray(next)
    ? inline(next)
    : `{ ${Object.entries(next)
        .map(([key, at]) => `${key}: ${word(at)}`)
        .join(', ')} }`

function editedItem(text: string, { section, item, next }: WorkspaceItemEdit): string | null {
  const at = locate(text, section)
  if (at === null) return null
  const { root, pair } = at
  const map = pair?.value
  const old = isMap(map) ? pairOf(map as YAMLMap, item) : null
  if (next === null && old === null) return text
  if (root.flow === true) return null
  const eol = eolOf(text)
  if (pair === null || map == null || (isScalar(map) && map.value === null)) {
    const put = `${section}:${eol}  ${item}: ${itemText(next as NonNullable<typeof next>)}${eol}`
    if (pair !== null) {
      // 只剩段名的：接在段名那一行下面，写在旁边的注释留着。
      const [from, to] = map?.range ?? [0, 0]
      const bare = text.slice(0, from) + text.slice(to)
      const line = bare.indexOf('\n', pair.key.range?.[1])
      const end = line < 0 ? bare.length : line + 1
      return splice(
        bare,
        [end, end],
        `  ${item}: ${itemText(next as NonNullable<typeof next>)}${eol}`,
      )
    }
    const [, end] = linesOf(text, root.items.at(-1) as Pair<Node, Node | null>)
    return splice(text, [end, end], put)
  }
  if (!isMap(map)) return null
  if (next === null && map.items.length === 1) {
    const [whole, own] = [linesOf(text, pair), linesOf(text, old as Pair<Node, Node | null>)]
    // 这一段里还有别的注释：只拿掉这一项，段名留着。
    const others =
      map.flow === true ? [] : [[whole[0], own[0]] as const, [own[1], whole[1]] as const]
    if (!others.some(([a, b]) => commentsIn(text.slice(a, b)).length > 0))
      return splice(text, whole, '')
  }
  const line = next === null ? '' : `${item}: ${itemText(next)}`
  if (map.flow === true) {
    const keep = map.items.map((p) => p !== old)
    if (old === null || next === null)
      return editInline(text, map as YAMLMap, keep, next === null ? [] : [line])
  } else if (old === null) {
    const [, end] = linesOf(text, map.items.at(-1) as Pair<Node, Node | null>)
    return splice(text, [end, end], `${indentOf(text, map as YAMLMap)}${line}${eol}`)
  }
  if (next === null) return splice(text, linesOf(text, old), '')
  const value = old?.value
  if (old === null || value?.range == null) return null
  if (isCollection(value) && value.flow !== true)
    return splice(text, linesOf(text, old), `${indentOf(text, map as YAMLMap)}${line}${eol}`)
  return text.slice(0, value.range[0]) + itemText(next) + text.slice(value.range[1])
}

/** 写在这一项自己那几行里的注释有几条。 */
function ownComments(text: string, { section, item }: WorkspaceItemEdit): number {
  const map = locate(text, section)?.pair?.value
  const own = isMap(map) ? pairOf(map as YAMLMap, item) : null
  if (own === null || !isMap(map) || map.flow === true) return 0
  return commentsIn(text.slice(...linesOf(text, own))).length
}

/**
 * 改一个岗位或一页做法的开关，返回改好的全文。和 `editWorkspaceEntry` 一样逐项核对过：别的一项没变、注释一个没少、
 * 这一项恰好是要写的；核不过、或文件的写法认不出来，返回 null。
 */
export function editWorkspaceItem(text: string, edit: WorkspaceItemEdit): string | null {
  const before = valuesOf(text)
  if (before === null) return null
  const now = workspaceItems(before)[edit.section][edit.item]
  if (edit.next !== null && isDeepStrictEqual(now, edit.next)) return text
  const out = editedItem(text, edit)
  const after = out === null ? null : valuesOf(out)
  if (out === null || after === null) return null
  if (edit.next !== null && !isDeepStrictEqual(marksOf(out), marksOf(text))) return null
  // 去掉一项的，别处的注释也一个不能少。
  if (
    edit.next === null &&
    commentsIn(out).length < commentsIn(text).length - ownComments(text, edit)
  )
    return null
  const { section, item, next } = edit
  const split = (o: Record<string, unknown>) => {
    const { [section]: own, ...rest } = o
    const items = own !== null && typeof own === 'object' ? Object.entries(own) : []
    return [Object.entries(rest), items.filter(([key]) => key !== item)]
  }
  if (!isDeepStrictEqual(split(before), split(after))) return null
  const wrote = (after[section] as Record<string, unknown> | null | undefined)?.[item]
  return isDeepStrictEqual(wrote, next === null ? undefined : next) ? out : null
}

export interface WorkspaceItemsRead extends ReturnType<typeof workspaceItems> {
  name: string
  text: string
  /** 页面看到的是哪一版：随这两段的原文变，别处的改动不影响。 */
  version: string
}
/** 同步现读一个项目的岗位和做法的开关；没有这个项目、文件写坏了为 null。 */
export function readWorkspaceItemsSync(home: string, ref: string): WorkspaceItemsRead | null {
  const read = readWorkspaceEntrySync(home, ref)
  const values = read === null ? null : valuesOf(read.text)
  if (read === null || values === null) return null
  const items = workspaceItems(values)
  // 按原文算：手改出来的值可能引用自己，写不成 JSON。
  const seen = (['posts', 'playbooks'] as const)
    .map((key) => sectionText(read.text, key))
    .join('\0')
  return {
    name: read.name,
    text: read.text,
    ...items,
    version: createHash('sha256').update(seen).digest('hex').slice(0, 16),
  }
}
/** 一次读全部项目：改一页会影响哪里、定时登记哪几页都要逐个项目看。 */
export const allWorkspaceItems = (home: string): ({ ref: string } & WorkspaceItemsRead)[] =>
  workspaceRefsSync(home).flatMap((ref) => {
    const read = readWorkspaceItemsSync(home, ref)
    return read === null ? [] : [{ ref, ...read }]
  })

/** 一段在文件里的原文；没写是空的。整份写在一行里的，只取它那一项。 */
function sectionText(text: string, key: string): string {
  const at = locate(text, key)
  if (at === null || at.pair === null) return ''
  const [from, to] = at.root.flow === true ? spanOf(at.pair) : linesOf(text, at.pair)
  return text.slice(from, to)
}

const NONE = 'none'
function readText(name: string, text: string): WorkspaceEntryRead | null {
  const values = valuesOf(text)
  const parsed = workspaceSchema.safeParse(values)
  if (!parsed.success || parsed.data.id !== name.replace(/\.ya?ml$/, '')) return null
  const { entry = null } = parsed.data
  const at = locate(text)
  const pair = at?.pair ?? null
  if (pair === null) return { name, text, entry: null, leftover: null, version: NONE }
  // 整份写在一行里的，只取它那一项。
  const [from, to] = at?.root.flow === true ? spanOf(pair) : linesOf(text, pair)
  const digest = createHash('sha256')
    .update(text.slice(from, to))
    .update('\0')
    // 不合格的旧值可能引用自己，写不成文字；它的版本只看原文。
    .update(entry === null ? '' : JSON.stringify(entry))
  return {
    name,
    text,
    entry,
    leftover:
      entry === null ? text.slice(pair.key.range?.[1], to).replace(/^\s*:/, '').trim() : null,
    version: digest.digest('hex').slice(0, 16),
  }
}

/** 这份内容写进项目文件以后读不读得回来；读得回为 null。限额和读的时候是同一处。 */
export function workspaceTextProblem(name: string, text: string): string | null {
  if (Buffer.byteLength(text) > WORKSPACE_FILE_MAX_BYTES)
    return `项目文件太大了，改完会超过 ${WORKSPACE_FILE_MAX_BYTES / 1024} KiB，请先把文件里的内容删短`
  return readText(name, text.replace(/^\uFEFF/, '')) === null
    ? '改完以后这个项目文件会读不出来'
    : null
}

/** 同步现读一个项目的 `entry`；没有这个项目、文件写坏了为 null。 */
export function readWorkspaceEntrySync(home: string, ref: string): WorkspaceEntryRead | null {
  const id = ref.replace(/^ws\//, '')
  const dir = inspectConfigSubdir(home, 'workspaces')
  if (!WORKSPACE_ID_RE.test(id) || id === 'global' || dir.state !== 'ok') return null
  for (const name of [`${id}.yaml`, `${id}.yml`]) {
    const file = readRegularFile(join(dir.path, name), WORKSPACE_FILE_MAX_BYTES)
    if (file.kind === 'text') return readText(name, file.text)
    if (file.kind !== 'absent') return null
  }
  return null
}

/** 设置里写着这个角色的几个项目；暂停的、此刻不够格的也算。 */
export const entryProjectsOf = (home: string, role: string): string[] =>
  workspaceRefsSync(home).filter((ref) => readWorkspaceEntrySync(home, ref)?.entry?.role === role)
