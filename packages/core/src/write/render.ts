import type { TrustedEntry } from '../entries.ts'
import { entryIdToPath } from '../kb/paths.ts'
import { INTERNAL_TYPES, type InternalType } from '../kb/schema.ts'

/**
 * `brain/index.md` 与 `brain/log.md` 的确定性渲染（knowledge-base：索引维护、变更日志）。
 */

const INDEX_HEADER = '# 索引\n\n> 由 Raindown 自动生成，请勿手动编辑。\n'

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim()
const escapeLinkText = (s: string) => s.replace(/([\\[\]])/g, '\\$1')

/** 一条可信条目在索引里需要的部分。 */
export type IndexItem = Pick<TrustedEntry, 'id' | 'tier' | 'header'>

/** 索引中的一行：`- [title](<文件路径>) — summary`。技能链接到它的 `SKILL.md`。 */
export function indexLine(entry: IndexItem): string {
  const h = entry.header as {
    title?: unknown
    summary?: unknown
    name?: unknown
    description?: unknown
  }
  const rawTitle = entry.tier === 'skill' ? h.name : h.title
  const rawSummary = entry.tier === 'skill' ? h.description : h.summary
  const t = typeof rawTitle === 'string' && oneLine(rawTitle) ? oneLine(rawTitle) : entry.id
  const s = typeof rawSummary === 'string' ? oneLine(rawSummary) : ''
  const target = entryIdToPath(entry.id) ?? `${entry.id}.md`
  return `- [${escapeLinkText(t)}](${target})${s ? ` — ${s}` : ''}`
}

const INTERNAL_LABEL: Record<InternalType, string> = {
  project: '项目说明',
  plan: '计划',
  resource: '资源',
  decision: '决策',
  note: '笔记',
}

/**
 * 按级分组渲染索引（D1）：规范、内部知识按 `type`（项目说明、计划、资源、决策、笔记）、技能；
 * 外部调研从不出现在这里（调用方只传可信条目）。组内按标识排序；空组不输出；输出只取决于条目内容。
 */
export function renderIndex(entries: readonly IndexItem[]): string {
  const groups: { title: string; items: IndexItem[] }[] = [
    { title: '规范', items: entries.filter((e) => e.tier === 'norm') },
    ...INTERNAL_TYPES.map((t) => ({
      title: `内部知识 · ${INTERNAL_LABEL[t]}`,
      items: entries.filter(
        (e) => e.tier === 'internal' && (e.header as { type?: unknown }).type === t,
      ),
    })),
    { title: '技能', items: entries.filter((e) => e.tier === 'skill') },
  ]
  const sections: string[] = []
  for (const g of groups) {
    if (g.items.length === 0) continue
    const lines = [...g.items]
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((e) => indexLine(e))
    sections.push(`## ${g.title}\n\n${lines.join('\n')}\n`)
  }
  if (sections.length === 0) return `${INDEX_HEADER}\n（暂无条目）\n`
  return `${INDEX_HEADER}\n${sections.join('\n')}`
}

/**
 * `log.md` 的操作类型（knowledge-base "变更日志"）。`brief` 是中枢写简报笔记（`briefs/`，不是条目）。
 */
export const LOG_OPS = [
  'journal',
  'capture',
  'write',
  'remove',
  'approve',
  'research',
  'owner-change',
  'sync',
  'brief',
] as const
export type LogOp = (typeof LOG_OPS)[number]

export const isLogOp = (v: unknown): v is LogOp =>
  typeof v === 'string' && (LOG_OPS as readonly string[]).includes(v)

/** log.md 的一行：`YYYY-MM-DD <op> <actor> <简述>`（简述压成单行）。 */
export function formatLogLine(date: string, op: LogOp, actor: string, summary: string): string {
  const s = oneLine(summary)
  return `${date} ${op} ${actor}${s ? ` ${s}` : ''}`
}
