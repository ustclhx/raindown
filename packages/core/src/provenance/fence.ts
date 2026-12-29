import { randomBytes } from 'node:crypto'
import { jsonTextBytes } from './sanitize.ts'

/**
 * 外部原文的包裹（add-observations-and-triage D12）：第 1A 节完整实现。
 *
 * 每次响应生成一个新的随机标记 `RD-<16 位十六进制>`，用它把每片原文包成
 * `⟦外部内容 RD-…⟧…⟦/外部内容 RD-…⟧`；标记如果恰好出现在要包的任何一片原文里就换一个（撞上重生成），
 * 所以原文里的那段不会被当成结束标记。分页预算含包裹：剩余空间放不下一个完整包裹就换下一页，
 * 游标照常前进。
 */

export const FENCE_TAG_RE = /^RD-[0-9a-f]{16}$/
/** 生成标记时最多试几次；随机源坏了（一直撞）就报错，不无限循环。 */
export const FENCE_TAG_ATTEMPTS = 32

/** 16 位小写十六进制的随机源；测试可以注入，用来构造"标记猜中"。 */
export type FenceRandom = () => string
export const defaultFenceRandom: FenceRandom = () => randomBytes(8).toString('hex')

export const fenceOpen = (tag: string) => `⟦外部内容 ${tag}⟧`
export const fenceClose = (tag: string) => `⟦/外部内容 ${tag}⟧`

/**
 * 为一次响应生成标记：在要包的全部原文里都找不到它。随机源给出的值不是 16 位十六进制时报错。
 */
export function newFenceTag(
  texts: readonly string[],
  random: FenceRandom = defaultFenceRandom,
): string {
  for (let i = 0; i < FENCE_TAG_ATTEMPTS; i++) {
    const tag = `RD-${random()}`
    if (!FENCE_TAG_RE.test(tag)) throw new Error('标记的随机源要给出 16 位小写十六进制')
    if (!texts.some((t) => t.includes(tag))) return tag
  }
  throw new Error(`连续 ${FENCE_TAG_ATTEMPTS} 次生成的标记都出现在原文里`)
}

/** 用标记包住一片原文。 */
export const fenceWrap = (text: string, tag: string): string =>
  `${fenceOpen(tag)}${text}${fenceClose(tag)}`

/** 包好之后写进 JSON 字符串占多少字节（分页预算按它算）。 */
export const fencedBytes = (text: string, tag: string): number =>
  jsonTextBytes(fenceWrap(text, tag))

/** 一页包好的原文：`index` 是这一片在全部片里的序号；`next` 是下一页的起点，没有了为 null。 */
export interface FencedPage {
  items: { index: number; text: string }[]
  used: number
  next: number | null
}

/**
 * 从 `start` 起把片逐个包好放进一页，直到剩余空间放不下下一个完整包裹（含包裹的字节）为止。
 * 一页里至少放一片，所以游标一定前进；连一片都放不下（预算比单片加包裹还小）是调用方的错，直接报错。
 */
export function packFenced(
  chunks: readonly string[],
  opts: { budget: number; tag: string; start?: number },
): FencedPage {
  const start = opts.start ?? 0
  if (!Number.isInteger(start) || start < 0 || start > chunks.length) throw new Error('游标越界')
  const items: { index: number; text: string }[] = []
  let used = 0
  let i = start
  for (; i < chunks.length; i++) {
    const cost = fencedBytes(chunks[i] as string, opts.tag)
    if (used + cost > opts.budget) {
      if (items.length === 0) throw new Error('一页的预算放不下一片原文加包裹')
      break
    }
    items.push({ index: i, text: fenceWrap(chunks[i] as string, opts.tag) })
    used += cost
  }
  return { items, used, next: i < chunks.length ? i : null }
}

const OPEN_RE = /⟦外部内容 (RD-[0-9a-f]{16})⟧/g
const HALF_OPEN_RE = /⟦(?:外部?内?容?|外部内容 [RD0-9a-f-]*)?$/
/** 截短以后收拾标记：切掉了结尾的补上，不然后面的话看着也像在里面；开头只剩半个的去掉。没有标记的原样。 */
export function closeFence(cut: string): string {
  const text = cut.replace(HALF_OPEN_RE, '')
  const last = [...text.matchAll(OPEN_RE)].at(-1)
  const tag = last?.[1]
  return tag === undefined || text.includes(fenceClose(tag), last?.index)
    ? text
    : `${text}${fenceClose(tag)}`
}

const FENCED_RE = /⟦外部内容 (RD-[0-9a-f]{16})⟧([\s\S]*?)⟦\/外部内容 \1⟧/g
/** 中枢写的文字里包住的外部原文，各自换成别的话；没有包住的原样。 */
export const replaceFenced = (text: string, by: string): string => text.replace(FENCED_RE, () => by)
/** 去掉标记、留下原文：只用在整段已经按外部内容显示的地方。 */
export const unwrapFenced = (text: string): string => text.replace(FENCED_RE, '$2')
