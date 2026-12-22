import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathReadable } from '../entries.ts'
import { raindownPaths } from '../home.ts'
import { type KbReader, readerOrLocal, researchVisible } from '../kb/access.ts'
import { classifyEntryId, entryIdToPath } from '../kb/paths.ts'
import { researchFiles } from '../kb/research-files.ts'
import { FILE_MAX_BYTES, type ResearchHeader, validateKbFile } from '../kb/schema.ts'
import { fenceWrap, newFenceTag } from '../provenance/fence.ts'
import { QUERY_SLICE_MAX_BYTES, sanitizeAndSlice } from '../provenance/sanitize.ts'
import { fail, ok, type Result } from '../result.ts'
import { type KbGetResearch, type KbResearchSection, RESEARCH_DATA_HINT } from '../schema/search.ts'
import type { Database, SqlValue } from '../sqlite.ts'
import { localDate } from '../validate.ts'
import { syncTransaction } from './sync.ts'

/**
 * 外部调研的检索与读取（add-reviewed-knowledge design D6、D7"检索"）。
 *
 * 外部调研在 `state/index.db` 单独的两张表里（`research_entries`、`research_search`），**只有这个模块引用它们**
 * （`core/test/research-table-guard.test.ts` 扫描全部源码里的表名）。默认读取路径不碰这两张表，也不碰
 * `research/` 目录：只有本人或有资格的角色（P11）带 `research: true` 检索时才同步、才查。
 *
 * - 坏文件（头部损坏、超长、目录与项目不符、链接、大小写变体）不进表，不报警告，不让检索失败；
 * - 过期按**检索当时**的日期判（`expires_on` 早于今天的不进结果），不靠重建索引；
 * - 标题、摘要、片段、正文与出处只出现在 `data` 里：清洗、切片、用每次响应新生成的随机标记包住。
 */

/** 建表（索引版本变化时由 `index-db.ts` 在同一个事务里调用）。 */
export function resetResearchTables(db: Database): void {
  db.exec(`
    DROP TABLE IF EXISTS research_search;
    DROP TABLE IF EXISTS research_entries;
    CREATE TABLE research_entries (
      id TEXT PRIMARY KEY, file TEXT NOT NULL, hash TEXT NOT NULL, workspace TEXT NOT NULL,
      expires_on TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL
    );
    CREATE VIRTUAL TABLE research_search USING fts5(
      id UNINDEXED, title, summary, body, tokenize='trigram'
    );
  `)
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

interface ResearchDoc {
  id: string
  file: string
  hash: string
  header: ResearchHeader
  body: string
}

/** 只更新这次有资格读取的项目，未枚举的项目不删、不参与排序。 */
async function syncResearch(home: string, db: Database, scope: string[] | null): Promise<void> {
  const docs: ResearchDoc[] = []
  for await (const { file, bytes } of researchFiles(raindownPaths(home).brain, scope)) {
    docs.push({
      id: file.id,
      file: file.path,
      hash: sha256(bytes),
      header: file.header,
      body: file.body,
    })
  }
  const where = scope === null ? '' : ` WHERE workspace IN (${scope.map(() => '?').join(', ')})`
  syncTransaction(db, () => {
    const previous = new Map(
      (
        db.prepare(`SELECT id, file, hash FROM research_entries${where}`).all(...(scope ?? [])) as {
          id: string
          file: string
          hash: string
        }[]
      ).map((e) => [e.id, e]),
    )
    const remove = (id: string) => {
      db.prepare('DELETE FROM research_search WHERE id = ?').run(id)
      db.prepare('DELETE FROM research_entries WHERE id = ?').run(id)
    }
    for (const doc of docs) {
      const old = previous.get(doc.id)
      previous.delete(doc.id)
      if (old?.hash === doc.hash && old.file === doc.file) continue
      remove(doc.id)
      db.prepare('INSERT INTO research_entries VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        doc.id,
        doc.file,
        doc.hash,
        doc.header.workspace,
        doc.header.expires_on,
        doc.header.title,
        doc.header.summary,
      )
      db.prepare('INSERT INTO research_search (id, title, summary, body) VALUES (?, ?, ?, ?)').run(
        doc.id,
        doc.header.title,
        doc.header.summary,
        doc.body,
      )
    }
    for (const id of previous.keys()) remove(id)
  })
}

/** 没资格、没命中时的固定一节。 */
const emptyResearchSection = (): KbResearchSection => ({
  hint: RESEARCH_DATA_HINT,
  items: [],
})

/**
 * 这位读者能看哪些项目的外部调研：本人全部（null），有资格的角色是它范围里的项目，其他读者没有（空数组）。
 */
function researchScope(reader: KbReader): string[] | null {
  if (reader.kind === 'user') return null
  if (reader.kind !== 'role') return []
  return reader.principal.workspaces.filter((w) => researchVisible(reader, w))
}

const likePattern = (text: string) => `%${text.replace(/[\\%_]/g, '\\$&')}%`

function excerpt(text: string, query: string): string {
  const position = text.toLowerCase().indexOf(query.toLowerCase())
  const start = Math.max(0, position - 40)
  return `${start ? '…' : ''}${text
    .slice(start, start + 160)
    .replace(/\s+/g, ' ')
    .trim()}${text.length > start + 160 ? '…' : ''}`
}

type Piece = {
  item?: number
  field: 'title' | 'summary' | 'snippet' | 'body' | 'source'
  text: string
}

/** 清洗、切片、用这次响应新生成的标记包住。 */
function fence(pieces: readonly Piece[]): Piece[] {
  const sliced = pieces.flatMap((p) =>
    sanitizeAndSlice(p.text, QUERY_SLICE_MAX_BYTES).map((text) => ({ ...p, text })),
  )
  const tag = newFenceTag(sliced.map((p) => p.text))
  return sliced.map((p) => ({ ...p, text: fenceWrap(p.text, tag) }))
}

/**
 * 检索外部调研（`kb_search` 带 `research: true`）。没资格的读者直接得到固定空节，不碰目录与索引；
 * 有资格的读者先同步两张表，再按查询词、可见项目与**今天**过滤。
 */
export async function searchResearch(
  home: string,
  db: Database,
  input: { query: string; limit: number },
  reader: KbReader | undefined,
  now: Date,
): Promise<KbResearchSection> {
  const scope = researchScope(readerOrLocal(reader))
  if (scope !== null && scope.length === 0) return emptyResearchSection()
  await syncResearch(home, db, scope)
  const query = input.query.trim()
  const short = Array.from(query).length < 3
  const conditions: string[] = ['e.expires_on >= ?']
  const params: SqlValue[] = [likePattern(query), likePattern(query), localDate(now)]
  if (short) {
    conditions.push(
      "(s.title LIKE ? ESCAPE '\\' OR s.summary LIKE ? ESCAPE '\\' OR s.body LIKE ? ESCAPE '\\')",
    )
    params.push(...Array<SqlValue>(3).fill(likePattern(query)))
  } else {
    conditions.push('research_search MATCH ?')
    params.push(`"${query.replaceAll('"', '""')}"`)
  }
  if (scope !== null) {
    conditions.push(`e.workspace IN (${scope.map(() => '?').join(', ')})`)
    params.push(...scope)
  }
  // 全库平均文档长度会随不可见项目变化。按命中字段排序，同分时按标识排序。
  const rows = db
    .prepare(`
      SELECT e.id, e.workspace, e.expires_on, e.title, e.summary, s.body,
        CASE WHEN e.title LIKE ? ESCAPE '\\' THEN 3 WHEN e.summary LIKE ? ESCAPE '\\' THEN 2 ELSE 1 END AS score,
        ${short ? "''" : "snippet(research_search, -1, '', '', '…', 40)"} AS snippet
      FROM research_search s JOIN research_entries e ON e.id = s.id
      WHERE ${conditions.join(' AND ')}
      ORDER BY score DESC, e.id LIMIT ?
    `)
    .all(...params, input.limit) as {
    id: string
    workspace: string
    expires_on: string
    title: string
    summary: string
    body: string
    snippet: string
  }[]
  if (rows.length === 0) return emptyResearchSection()
  const data = fence(
    rows.flatMap((r, item) => [
      { item, field: 'title' as const, text: r.title },
      { item, field: 'summary' as const, text: r.summary },
      {
        item,
        field: 'snippet' as const,
        text: short ? excerpt(r.body, query) : r.snippet.replace(/\s+/g, ' ').trim(),
      },
    ]),
  )
  return {
    hint: RESEARCH_DATA_HINT,
    items: rows.map((r) => ({ id: r.id, workspace: r.workspace, expires_on: r.expires_on })),
    data,
  }
}

/**
 * 按标识读一条外部调研（`kb_get` 的外部调研分支）。没资格的读者在碰磁盘之前就得到与不存在相同的 `not_found`；
 * 坏文件、链接、读不了的也一样。过期的照样能读，带 `expired: true`。
 */
export async function getResearch(
  home: string,
  id: string,
  reader: KbReader | undefined,
  now: Date,
): Promise<Result<KbGetResearch>> {
  const notFound = fail('failure', 'not_found', `未找到条目：${id}`)
  const p = classifyEntryId(id)
  if (p?.kind !== 'research' || !researchVisible(reader, p.workspace)) return notFound
  const brain = raindownPaths(home).brain
  const path = entryIdToPath(id) as string
  try {
    if (!(await pathReadable(brain, path))) return notFound
    const abs = join(brain, path)
    if ((await lstat(abs)).size > FILE_MAX_BYTES.research) return notFound
    const checked = validateKbFile(path, new Uint8Array(await readFile(abs)))
    if (!checked.ok || checked.data.tier !== 'research') return notFound
    const { header, body } = checked.data
    return ok({
      id: checked.data.id,
      tier: 'research',
      unverified: true,
      expired: header.expires_on < localDate(now),
      hint: RESEARCH_DATA_HINT,
      data: fence([
        { field: 'title', text: header.title },
        { field: 'summary', text: header.summary },
        { field: 'body', text: body },
        ...header.sources.map((text) => ({ field: 'source' as const, text })),
      ]),
    })
  } catch {
    return notFound
  }
}
