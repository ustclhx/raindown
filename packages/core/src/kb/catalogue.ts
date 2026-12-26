import type { TrustedEntry } from '../entries.ts'
import { FIELD_WEIGHTS, type RankField, rankDocs } from '../search/rank.ts'
import { GLOBAL_WORKSPACE_REF } from '../search/visibility.ts'
import { publicView } from './access.ts'
import type { TrustedTier } from './paths.ts'
import { aliasesOf, INTERNAL_TYPES, isCurrent } from './schema.ts'
import { codePoints, fitGraphemes, utf8Bytes } from './text.ts'

/**
 * 知识目录（add-knowledge-finding design D4）：纯函数。一行一条 `<标识> <标题>`（技能写描述），按项目分组（每组先一行项目标识），
 * 组内按级、种类、标识排。调用方先按读者过滤好再传进来；不现行的与驳回的决策在这里去掉，也不算进省略数。
 */

/** 目录里标题（技能是描述）最多多少字（含截短记号）。 */
export const CATALOGUE_TITLE_MAX = 60

export interface CatalogueEntry {
  id: string
  /** 这一行写的文字：标题；技能的标题就是文件夹名，和标识重复，所以用描述。 */
  title: string
  tier: TrustedTier
  /** 内部知识的种类。 */
  type?: string
  /** 所属项目；全局是 `ws/global`。 */
  workspace: string
  /** 还现行（`isCurrent`）。 */
  current: boolean
  /** 决策的状态。 */
  status?: string
  /** 按相关度取舍时用的各部分；不传 `relevantTo` 时用不到。 */
  text: readonly RankField[]
}

/** 头部的值 → 一行一个的文字（列表与映射逐项展开）。 */
const flatText = (value: unknown): string => {
  if (value === null || value === undefined) return ''
  if (typeof value !== 'object') return String(value)
  return Object.values(value).map(flatText).join('\n')
}

/** 没有单独算过的字段：常见问法，以及技能里已经作标题与摘要的 `name`、`description` 不再算一次。 */
function otherFields(tier: TrustedTier, fields: Record<string, unknown>): unknown {
  if (tier !== 'skill') {
    const { aliases: _, ...rest } = fields
    return rest
  }
  const { name: _name, description: _description, metadata, ...rest } = fields
  const { aliases: _, ...meta } = (metadata ?? {}) as Record<string, unknown>
  return [rest, meta]
}

/**
 * 一条可信条目参与排序的各部分与分量（design D2）。只取公开视图里有的内容：`sources` 里的外部调研不算。
 */
export function rankFieldsOf(entry: TrustedEntry): RankField[] {
  const view = publicView(entry as Parameters<typeof publicView>[0])
  return [
    { text: view.title, weight: FIELD_WEIGHTS.title },
    { text: aliasesOf(entry).join('\n'), weight: FIELD_WEIGHTS.aliases },
    { text: view.summary, weight: FIELD_WEIGHTS.summary },
    { text: view.body, weight: FIELD_WEIGHTS.body },
    { text: flatText(otherFields(entry.tier, view.fields)), weight: FIELD_WEIGHTS.fields },
  ]
}

export function catalogueEntryOf(entry: TrustedEntry): CatalogueEntry {
  return {
    id: entry.id,
    title: entry.tier === 'skill' ? entry.header.description : entry.header.title,
    tier: entry.tier,
    ...(entry.tier === 'internal' ? { type: entry.header.type } : {}),
    workspace: entry.workspaces[0] ?? GLOBAL_WORKSPACE_REF,
    current: isCurrent(entry),
    ...(entry.tier === 'internal' && entry.header.type === 'decision'
      ? { status: String((entry.header as { status?: unknown }).status) }
      : {}),
    text: rankFieldsOf(entry),
  }
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)
const TIER_ORDER: readonly string[] = ['norm', 'internal', 'skill'] satisfies TrustedTier[]
const TYPE_ORDER: readonly string[] = INTERNAL_TYPES

/** 全局在前，其余项目按标识；组内按级、种类、标识。 */
const byPlace = (a: CatalogueEntry, b: CatalogueEntry): number =>
  Number(b.workspace === GLOBAL_WORKSPACE_REF) - Number(a.workspace === GLOBAL_WORKSPACE_REF) ||
  cmp(a.workspace, b.workspace) ||
  TIER_ORDER.indexOf(a.tier) - TIER_ORDER.indexOf(b.tier) ||
  TYPE_ORDER.indexOf(a.type ?? '') - TYPE_ORDER.indexOf(b.type ?? '') ||
  cmp(a.id, b.id)

function lineOf(e: CatalogueEntry): string {
  const title = e.title.replace(/[\s\p{Cc}]+/gu, ' ').trim()
  const short =
    codePoints(title) <= CATALOGUE_TITLE_MAX
      ? title
      : `${fitGraphemes(title, (s) => codePoints(s) < CATALOGUE_TITLE_MAX).text}…`
  return `${e.id} ${short}`
}

function render(entries: readonly CatalogueEntry[]): string {
  const lines: string[] = []
  let group: string | null = null
  for (const e of [...entries].sort(byPlace)) {
    if (e.workspace !== group) {
      group = e.workspace
      lines.push(group)
    }
    lines.push(lineOf(e))
  }
  return lines.join('\n')
}

/**
 * 拼目录。放不下时按整行取前几条：给了 `relevantTo` 就先取和它最相关的、再按目录顺序补满；没给就按目录顺序。
 * 取到的仍按目录顺序排。`measure` 缺省按 UTF-8 字节，多列一条就要变大；它的第二个参数是
 * 这时没列出几条（只数现行的），调用方据此把提示和条数一起量。`omitted` 同样只数现行的。
 */
export function buildCatalogue(
  entries: readonly CatalogueEntry[],
  opts: {
    maxBytes: number
    measure?: (text: string, omitted: number) => number
    relevantTo?: string
  },
): { text: string; omitted: number } {
  const measure = opts.measure ?? ((text: string) => utf8Bytes(text))
  const listed = entries.filter((e) => e.current && e.status !== 'rejected').sort(byPlace)
  const all = render(listed)
  if (measure(all, 0) <= opts.maxBytes) return { text: all, omitted: 0 }

  let order = listed
  if (opts.relevantTo !== undefined) {
    const docs = listed.map((e) => ({ ref: e, id: e.id, fields: e.text }))
    const relevant = rankDocs(opts.relevantTo, docs).map((h) => h.ref)
    order = [...new Set([...relevant, ...listed])]
  }
  let low = 0
  let high = order.length - 1
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (measure(render(order.slice(0, mid)), order.length - mid) <= opts.maxBytes) low = mid
    else high = mid - 1
  }
  return { text: render(order.slice(0, low)), omitted: order.length - low }
}
