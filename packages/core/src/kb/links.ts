import { posix } from 'node:path'
import {
  classifyEntryId,
  type EntryPath,
  entryIdToPath,
  isResearchId,
  pathToEntryId,
} from './paths.ts'

/**
 * 知识内部的链接（add-reviewed-knowledge design D2"链接"）：
 * - 正文里的 `[[<条目标识>]]`、指向 `.md` 的相对 Markdown 链接（含引用式定义）；
 * - 头部 `sources` 里形如条目标识或 `raw/` 路径的项。
 * 围栏代码块、缩进代码块、行内代码里的不算；`task:<编号>`、网址、"用户确认（日期）"不算。
 *
 * 巡检（断链、孤页）、写入校验（可信正文不能链接外部调研）、公开视图（去掉外部调研出处）共用这一份。
 */

export type KbLinkKind = 'wiki' | 'markdown' | 'source' | 'raw'

/** 一条链接：`target` 是条目标识（正文与 `sources` 里的条目）或 `raw/` 路径；`entry` 是它作为标识的判定，不合规时为 null。 */
export interface KbLink {
  kind: KbLinkKind
  target: string
  entry: EntryPath | null
}

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})/
const BLANK_RE = /^[ \t]*$/

/** 行首缩进按 CommonMark 的制表位（4）展开后的列数。 */
function indentWidth(line: string): number {
  let col = 0
  for (const ch of line) {
    if (ch === ' ') col++
    else if (ch === '\t') col += 4 - (col % 4)
    else break
  }
  return col
}

/**
 * 去掉代码后的正文：围栏代码块（``` 或 ~~~，收尾栅栏同字符、不短于开头）、缩进代码块
 * （缩进至少 4 列、上一行是空行或也在缩进代码块里——缩进代码块不能打断段落）、行内代码（等长的反引号对）。
 * 去掉的部分换成空行或空格，段落边界不变。
 */
export function codeFreeText(body: string): string {
  const lines = body.split(/\r?\n/)
  const kept: string[] = []
  let fence: { ch: string; len: number } | null = null
  let prevBlank = true
  let inIndented = false
  let listIndent = 0
  let quoteDepth = 0
  for (const raw of lines) {
    const quote = fence && !quoteDepth ? '' : (/^(?: {0,3}>[ \t]?)+/.exec(raw)?.[0] ?? '')
    const depth = quote.split('>').length - 1
    if (depth !== quoteDepth) {
      fence = null
      inIndented = false
      prevBlank = true
      listIndent = 0
      quoteDepth = depth
    }
    let line = raw.slice(quote.length)
    // 列表续段的缩进从列表正文开始算，不能把四格续段当作代码丢掉。
    const marker = /^ {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]/.exec(line)
    if (!fence && marker) {
      listIndent = marker[0].length
      line = line.slice(listIndent)
      prevBlank = true
    } else if (listIndent && !BLANK_RE.test(line)) {
      if (indentWidth(line) >= listIndent) line = line.replace(/^ +/, (s) => s.slice(listIndent))
      else if (!fence) listIndent = 0
    }
    if (fence !== null) {
      const close = new RegExp(`^ {0,3}${fence.ch === '`' ? '`' : '~'}{${fence.len},}[ \\t]*$`)
      if (close.test(line)) fence = null
      kept.push('')
      prevBlank = false
      continue
    }
    const open = FENCE_OPEN_RE.exec(line)
    // 反引号栅栏的说明文字里不能再有反引号。
    if (open && !(open[1]?.startsWith('`') && line.slice(open[0].length).includes('`'))) {
      fence = { ch: (open[1] as string)[0] as string, len: (open[1] as string).length }
      kept.push('')
      inIndented = false
      prevBlank = false
      continue
    }
    const blank = BLANK_RE.test(line)
    if (!blank && indentWidth(line) >= 4 && (prevBlank || inIndented)) {
      inIndented = true
      kept.push('')
      prevBlank = false
      continue
    }
    if (!blank) inIndented = false
    kept.push(line)
    prevBlank = blank
  }
  // 行内代码按段落处理（代码可以跨行，但不跨空行）。
  return kept
    .join('\n')
    .split(/\n[ \t]*\n/)
    .map((para) =>
      para.replace(/(?<!`)(`+)(?!`)([\s\S]*?[^`])\1(?!`)/g, (m) => ' '.repeat(m.length)),
    )
    .join('\n\n')
}

const WIKI_RE = /\[\[([^[\]\n|#]+)(?:[|#][^[\]\n]*)?\]\]/g
const MD_LINK_RE =
  /(?<!!)\[(?:[^[\]]|\[[^[\]]*\])*\]\(\s*<?((?:[^()\s<>]|\([^()\s<>]*\))+)>?(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g
const REF_DEF_RE = /^ {0,3}\[[^\]\n]+\]:[ \t]*<?([^\s<>]+)>?/gm
const SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/

/** `[[…]]` 的目标：允许写成带 `.md` 的路径，换算成标识。 */
export function wikiTarget(raw: string): KbLink {
  const text = raw.trim()
  const asPath = text.endsWith('.md') ? pathToEntryId(text) : null
  const target = asPath ?? text
  return { kind: 'wiki', target, entry: classifyEntryId(target) }
}

/** 相对 Markdown 链接 → 相对 `brain/` 的标识；网址、绝对路径、锚点、非 `.md`、跳出 `brain/` 的不算。 */
export function markdownTarget(href: string, fromPath: string): KbLink | null {
  if (SCHEME_RE.test(href) || href.startsWith('/') || href.startsWith('#')) return null
  let path = href.replace(/[?#].*$/, '')
  try {
    path = decodeURIComponent(path)
  } catch {
    return null
  }
  if (!path.endsWith('.md')) return null
  const resolved = posix.normalize(posix.join(posix.dirname(fromPath), path))
  if (resolved.startsWith('../') || resolved === '..' || resolved.startsWith('/')) return null
  const id = pathToEntryId(resolved)
  const target = id ?? resolved.slice(0, -3)
  return { kind: 'markdown', target, entry: id === null ? null : classifyEntryId(id) }
}

/**
 * 正文里的链接（代码里的不算）。`fromPath` 是这个文件相对 `brain/` 的路径（含扩展名），
 * 相对链接按它所在的目录解析：`internal/a.md` 里的 `../norms/x.md` 解析到 `norms/x`。
 */
export function bodyLinks(body: string, fromPath: string): KbLink[] {
  const text = codeFreeText(body)
  const out: KbLink[] = []
  for (const m of text.matchAll(WIKI_RE)) out.push(wikiTarget(m[1] as string))
  for (const re of [MD_LINK_RE, REF_DEF_RE]) {
    for (const m of text.matchAll(re)) {
      const link = markdownTarget(m[1] as string, fromPath)
      if (link !== null) out.push(link)
    }
  }
  return out
}

/** `sources` 里算链接的项：合规的条目标识，或 `raw/` 开头的路径。网址、`task:<编号>`、"用户确认（日期）"等不算。 */
export function sourceLinks(sources: readonly unknown[]): KbLink[] {
  const out: KbLink[] = []
  for (const s of sources) {
    if (typeof s !== 'string') continue
    if (entryIdToPath(s) !== null)
      out.push({ kind: 'source', target: s, entry: classifyEntryId(s) })
    else if (s.startsWith('raw/')) out.push({ kind: 'raw', target: s, entry: null })
  }
  return out
}

/** 正文与 `sources` 里的全部链接，正文在前。 */
export const extractLinks = (
  body: string,
  fromPath: string,
  sources: readonly unknown[] = [],
): KbLink[] => [...bodyLinks(body, fromPath), ...sourceLinks(sources)]

/** 可信条目的正文有没有链接到外部调研（D2：有就校验失败；`sources` 里列外部调研不算）。 */
export const bodyLinksResearch = (body: string, fromPath: string): boolean =>
  bodyLinks(body, fromPath).some((l) => l.entry?.kind === 'research')

// 与正文 wiki 目标一致，文件路径和标识指向同一条调研。
export const isResearchSource = (value: string): boolean => {
  const s = value.trim()
  return isResearchId(s) || (s.endsWith('.md') && isResearchId(s.slice(0, -3)))
}

/**
 * 这条出处指的是不是条目 `id`：标识、带 `.md` 的写法都算；`id` 是技能时，文件夹里的文件也算。
 * 技能里的文件扩展名是标识的一部分：`skills/x/a.md` 自己就是一个标识，不是 `skills/x/a` 的另一种写法。
 */
export const sourcePointsAt = (value: string, id: string): boolean => {
  const s = value.trim()
  return (
    s === id ||
    (s === `${id}.md` && classifyEntryId(s) === null) ||
    (id.startsWith('skills/') && s.startsWith(`${id}/`))
  )
}

/** 公开视图用：去掉 `sources` 里的外部调研标识，其余项与顺序不变（D7）。 */
export const stripResearchSources = (sources: readonly string[]): string[] =>
  sources.filter((s) => !isResearchSource(s))
