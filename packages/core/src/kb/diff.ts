import { parseFrontmatter } from '../frontmatter.ts'
import { workspaceRef } from '../schema/common.ts'
import { GLOBAL_WORKSPACE_REF } from '../search/visibility.ts'
import { classifyEntryId, entryIdToPath, SKILL_ENTRY, skillRootOf } from './paths.ts'

/**
 * 知识差异的纯函数部分（add-reviewed-knowledge design D5"看"）：目标的项目怎么推导、当前全文到新全文的完整差异。
 * 读 git、写文件都不在这里。
 */

/**
 * 头部里写的项目。`unreadable`：头部解析不了，或者写了但不是合格的项目标识。它不是全局：当成全局的话，能进全局的
 * 角色会从回答里知道有这一条。
 */
export type HeaderWorkspace =
  | { kind: 'at'; ref: string }
  | { kind: 'none' }
  | { kind: 'unreadable' }

const UNREADABLE: HeaderWorkspace = { kind: 'unreadable' }

/** 技能的附加信息：没写是空的；写了但不是一项一项的（文字、列表、空着）为 null。 */
export function skillMetadata(header: Record<string, unknown>): Record<string, unknown> | null {
  const { metadata = {} } = header
  return metadata !== null && typeof metadata === 'object' && !Array.isArray(metadata)
    ? (metadata as Record<string, unknown>)
    : null
}

/** 规范、内部知识取 `workspace`，技能入口取 `metadata.workspace`。 */
export function headerWorkspace(header: Record<string, unknown>, skill: boolean): HeaderWorkspace {
  const from = skill ? skillMetadata(header) : header
  if (from === null) return UNREADABLE
  if (from.workspace === undefined) return { kind: 'none' }
  const ref = workspaceRef.safeParse(from.workspace)
  return ref.success ? { kind: 'at', ref: ref.data } : UNREADABLE
}

/** 一份已有文件属于哪个项目：没写的是全局，读不出为 null。`id` 是条目标识。 */
export function workspaceOfText(id: string, text: string): string | null {
  const parsed = parseFrontmatter(text)
  const ws = parsed.ok
    ? headerWorkspace(parsed.data.data, classifyEntryId(id)?.kind === 'skill')
    : UNREADABLE
  switch (ws.kind) {
    case 'at':
      return ws.ref
    case 'none':
      return GLOBAL_WORKSPACE_REF
    case 'unreadable':
      return null
  }
}

/**
 * 差异目标所属的项目（D5）：已有条目取当前提交里的头部；新建取 `after` 的头部；技能里的其他文件取技能根
 * `SKILL.md` 当前提交里的 `metadata.workspace`。没写的是全局（`ws/global`）；已有的读不出为 null。
 *
 * - `current`：当前提交里这份文件的全文，没有为 null；
 * - `root`：技能根 `SKILL.md` 当前提交里的全文（只对技能里的其他文件有用），没有为 null。
 */
export function kbDiffWorkspace(
  path: string,
  after: string | null,
  current: string | null,
  root: string | null,
): string | null {
  const attached = classifyEntryId(path)?.kind === 'skill_file'
  const existing = attached ? root : current
  // 文件在、技能入口不在：同样判不出来。
  if (attached && root === null && current !== null) return null
  if (existing !== null)
    return workspaceOfText(attached ? (skillRootOf(path) as string) : path, existing)
  // 新建的读不出，是交上来的全文自己不对：照全局往下走，由校验说明哪里不对。
  return (attached || after === null ? null : workspaceOfText(path, after)) ?? GLOBAL_WORKSPACE_REF
}

/** 技能里的文件对应的技能根入口文件路径（`skills/<名>/SKILL.md`）；不是技能为 null。 */
export function skillEntryPathOf(id: string): string | null {
  const root = skillRootOf(id)
  return root === null ? null : `${root}/${SKILL_ENTRY}`
}

/** 条目标识 → 相对 `brain/` 的文件路径（调用方已校验是条目）。 */
export const kbFilePath = (id: string): string => entryIdToPath(id) as string

// ---------- 完整差异 ----------

/** 末尾没有换行时显示在最后一行之后的一行（与 git 的 `\ No newline at end of file` 同义）。 */
export const NO_NEWLINE_MARK = '\\ 文件末尾没有换行'

interface Line {
  text: string
  /** 这是文件最后一行且后面没有换行。 */
  noEol: boolean
}

function linesOf(text: string | null): Line[] {
  if (text === null || text === '') return []
  const parts = text.split('\n')
  const endsWithNewline = parts[parts.length - 1] === ''
  if (endsWithNewline) parts.pop()
  return parts.map((t, i) => ({ text: t, noEol: !endsWithNewline && i === parts.length - 1 }))
}

const sameLine = (a: Line, b: Line) => a.text === b.text && a.noEol === b.noEol

/** 中间不同段用动态规划求最长公共子序列的上限（格子数）；超过时整段按删去再加入显示，仍是完整差异。 */
const LCS_CELLS_MAX = 4_000_000

type Op = { op: ' ' | '-' | '+'; line: Line }

function middleOps(a: Line[], b: Line[]): Op[] {
  const n = a.length
  const m = b.length
  if (n === 0 || m === 0 || n * m > LCS_CELLS_MAX) {
    return [
      ...a.map((line) => ({ op: '-' as const, line })),
      ...b.map((line) => ({ op: '+' as const, line })),
    ]
  }
  // lcs[i][j]：a[i..] 与 b[j..] 的最长公共子序列长度。
  const lcs: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
  for (let i = n - 1; i >= 0; i--) {
    const row = lcs[i] as Uint32Array
    const next = lcs[i + 1] as Uint32Array
    for (let j = m - 1; j >= 0; j--) {
      row[j] = sameLine(a[i] as Line, b[j] as Line)
        ? (next[j + 1] as number) + 1
        : Math.max(next[j] as number, row[j + 1] as number)
    }
  }
  const out: Op[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (sameLine(a[i] as Line, b[j] as Line)) {
      out.push({ op: ' ', line: a[i] as Line })
      i++
      j++
    } else if (
      ((lcs[i + 1] as Uint32Array)[j] as number) >= ((lcs[i] as Uint32Array)[j + 1] as number)
    ) {
      out.push({ op: '-', line: a[i] as Line })
      i++
    } else {
      out.push({ op: '+', line: b[j] as Line })
      j++
    }
  }
  while (i < n) out.push({ op: '-', line: a[i++] as Line })
  while (j < m) out.push({ op: '+', line: b[j++] as Line })
  return out
}

/**
 * 当前提交里的全文（新建为 null）到 `after` 的完整差异：两行头，然后每一行都列出（不省略上下文），
 * 行首是 ` `（不变）、`-`（删去）、`+`（加入）；哪一边最后一行后面没有换行，就在那一行之后加一行
 * `\ 文件末尾没有换行`。只改了末尾换行也能看出来。
 */
export function renderKbDiff(path: string, before: string | null, after: string): string {
  const a = linesOf(before)
  const b = linesOf(after)
  let head = 0
  while (head < a.length && head < b.length && sameLine(a[head] as Line, b[head] as Line)) head++
  let tail = 0
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    sameLine(a[a.length - 1 - tail] as Line, b[b.length - 1 - tail] as Line)
  )
    tail++
  const ops: Op[] = [
    ...a.slice(0, head).map((line) => ({ op: ' ' as const, line })),
    ...middleOps(a.slice(head, a.length - tail), b.slice(head, b.length - tail)),
    ...a.slice(a.length - tail).map((line) => ({ op: ' ' as const, line })),
  ]
  const file = kbFilePath(path)
  const out = [before === null ? '--- /dev/null' : `--- a/${file}`, `+++ b/${file}`]
  for (const o of ops) {
    out.push(`${o.op}${o.line.text}`)
    if (o.line.noEol) out.push(NO_NEWLINE_MARK)
  }
  return `${out.join('\n')}\n`
}
