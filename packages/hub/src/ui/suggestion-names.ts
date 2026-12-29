import {
  entryIdToPath,
  parseFrontmatter,
  parsePlaybook,
  readKbFacts,
  type SuggestionCreated,
  sanitizeExternal,
  trustedEntryOf,
} from '@raindown/core'
import type { LedgerStore, SuggestionRecord } from '../ledger/store.ts'
import { scopeText } from './knowledge-views.tsx'
import type { ProjectNames } from './project-names.ts'

type KbDiff = Extract<SuggestionCreated, { kind: 'kb_diff' }>

/** 含外部内容的建议，标题只写这一句，全文在建议页看。 */
export const EXTERNAL_SUGGESTION = '含外部内容的建议'

/**
 * 一条知识修改叫什么、适用哪些项目：网页各处同一种写法。
 *
 * - 已有的条目用知识库里现在的标题（和知识页一致），新条目用提议里写的标题；
 * - 提议含外部内容时不取提议里的标题；技能（做法除外）和它的附带文件、标题读不出来的写标识。
 */
export async function knowledgeChange(
  home: string,
  s: Pick<SuggestionRecord, 'workspace'> & { payload: KbDiff },
  projects: ProjectNames,
): Promise<{ title: string; project: string }> {
  const { path, tier, after } = s.payload.kb_diff
  const facts = await readKbFacts(home, path, null)
  const current = facts.ok ? facts.data.current : null
  const proposed = trustedEntryOf(entryIdToPath(path) ?? path, Buffer.from(after))
  const own = (text: string): string | null => {
    if (tier === 'skill') {
      // 做法用描述当名字，和知识页一致。
      const read = trustedEntryOf(entryIdToPath(path) ?? path, Buffer.from(text))
      if (!read.ok || read.entry.tier !== 'skill') return null
      const { body, header } = read.entry
      return parsePlaybook({ text, body, description: header.description }) && header.description
    }
    const parsed = parseFrontmatter(text)
    const title = parsed.ok ? parsed.data.data.title : null
    return typeof title === 'string' && title.trim() !== '' ? title : null
  }
  const title =
    current !== null ? own(current) : s.payload.provenance === undefined ? own(after) : null
  return {
    title: title ?? path,
    project: proposed.ok ? scopeText(proposed.entry, projects) : projects.of(s.workspace),
  }
}

/** 一条建议在看板、项目页、任务页上写什么（已遮蔽）；含外部内容的 `goal` 为 null。 */
export async function suggestionName(
  o: {
    home: string
    ledger: Pick<LedgerStore, 'inboxItemProvenance'>
    hide: (text: string) => string
  },
  s: SuggestionRecord,
  projects: ProjectNames,
): Promise<{ goal: string | null; project: string }> {
  const external =
    Boolean(s.payload.provenance) || Boolean(o.ledger.inboxItemProvenance(`sug.${s.id}`))
  const show = (text: string) => o.hide(sanitizeExternal(text)).replace(/\s+/g, ' ').trim()
  if (s.payload.kind !== 'kb_diff') {
    return { goal: external ? null : show(s.payload.task.goal), project: projects.of(s.workspace) }
  }
  const change = await knowledgeChange(
    o.home,
    { workspace: s.workspace, payload: s.payload },
    projects,
  )
  return { goal: external ? null : show(`知识修改：${change.title}`), project: change.project }
}
