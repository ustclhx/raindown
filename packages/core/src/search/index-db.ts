import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readTrustedEntry, scanBrain, type TrustedEntry, trustedEntryOf } from '../entries.ts'
import { raindownPaths } from '../home.ts'
import { type KbReader, ownerView, publicView, readerOrLocal } from '../kb/access.ts'
import { type GitReadOptions, readFileAt } from '../kb/git-read.ts'
import { classifyEntryId, entryIdToPath, skillRootOf } from '../kb/paths.ts'
import { validateKbFile } from '../kb/schema.ts'
import { SKILL_FILE_NOTE } from '../kb/skills.ts'
import { readSupersededFields, type SupersededFields } from '../kb/superseded.ts'
import { fail, ok, type Result } from '../result.ts'
import type { GetOutput, QueryOutput, SearchInput, SearchOutput } from '../schema/search.ts'
import { type Database, openDatabase, type SqlValue } from '../sqlite.ts'
import { getResearch, resetResearchTables, searchResearch } from './research.ts'
import { syncTransaction } from './sync.ts'
import {
  encodeScopes,
  filterJournalBody,
  journalReadable,
  type KbVisibility,
  scopesVisible,
  visibilityOfReader,
  visibleScopeSql,
} from './visibility.ts'

/**
 * 知识检索索引（`state/index.db`，可丢弃，重建即得）。
 *
 * 4（add-reviewed-knowledge 第 1B 节）：只收四级里合法的可信条目与工作日志，按级（`tier`）与内部知识的种类
 * （`type`）分列；字段值与全文都按公开视图收（不收 `sources` 里的外部调研项）；外部调研从枚举第一步就跳过。
 * 5（第 2 节）：外部调研另有两张表，由 `search/research.ts` 独占读写，默认检索不碰它们。
 * 版本号变化时打开即整体重建。
 */
const INDEX_VERSION = 5
const JOURNAL_FILE = /^\d{4}-\d{2}-\d{2}\.md$/

function scalar(value: unknown): string | undefined {
  if (value === null) return 'null'
  if (['string', 'number', 'boolean'].includes(typeof value)) return String(value)
  return undefined
}

/** 仅展开一层数组；对象（例如技能的 `metadata`）按 `键.子键` 展开一层。 */
function fieldsOf(fields: Record<string, unknown>): [string, string][] {
  return Object.entries(fields).flatMap(([key, value]) => {
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) => {
        const text = scalar(v)
        return text === undefined ? [] : [[`${key}.${k}`, text] as [string, string]]
      })
    }
    return (Array.isArray(value) ? value : [value]).flatMap((v) => {
      const text = scalar(v)
      return text === undefined ? [] : [[key, text] as [string, string]]
    })
  })
}

/** 索引里的一份文档：可信条目（公开视图）或一天的工作日志。 */
interface Doc {
  id: string
  file: string
  hash: string
  tier: 'norm' | 'internal' | 'skill' | 'journal'
  type: string
  title: string
  summary: string
  body: string
  fields: [string, string][]
  /** 归属列表（空为全局）。 */
  scopes: string[]
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

function trustedDoc(e: TrustedEntry): Doc {
  const view = publicView({ id: e.id, tier: e.tier, header: e.header, body: e.body })
  return {
    id: e.id,
    file: e.file,
    hash: e.digest,
    tier: e.tier,
    type: e.tier === 'internal' ? e.header.type : '',
    title: view.title,
    summary: view.summary,
    body: e.body,
    fields: [['tier', e.tier], ...fieldsOf(view.fields)],
    scopes: e.workspaces,
  }
}

function journalDoc(name: string, body: string): Doc {
  const id = `journal/${name.slice(0, -3)}`
  return {
    id,
    file: `brain/${id}.md`,
    hash: sha256(body),
    tier: 'journal',
    type: '',
    title: id,
    summary: '',
    body,
    fields: [],
    // journal 的归属按记录在读取时过滤，文件本身记为 global。
    scopes: [],
  }
}

async function journalFiles(home: string): Promise<string[]> {
  try {
    return (await readdir(raindownPaths(home).journal, { withFileTypes: true }))
      .filter((e) => e.isFile() && JOURNAL_FILE.test(e.name))
      .map((e) => e.name)
      .sort()
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw err
  }
}

function ensureSchema(db: Database): void {
  const version = db.prepare('PRAGMA user_version').get() as { user_version: number }
  if (version.user_version === INDEX_VERSION) return
  db.exec(`
    DROP TABLE IF EXISTS search;
    DROP TABLE IF EXISTS fields;
    DROP TABLE IF EXISTS entries;
    CREATE TABLE entries (
      id TEXT PRIMARY KEY, file TEXT NOT NULL, hash TEXT NOT NULL, tier TEXT NOT NULL,
      type TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL, scope TEXT NOT NULL
    );
    CREATE TABLE fields (entry_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL);
    CREATE INDEX fields_lookup ON fields (key, value, entry_id);
    CREATE VIRTUAL TABLE search USING fts5(
      id UNINDEXED, title, summary, body, field_values, tokenize='trigram'
    );
  `)
  resetResearchTables(db)
  db.exec(`PRAGMA user_version = ${INDEX_VERSION};`)
}

/** 读取时的选项：检索当时的时钟（外部调研的保质期按它判断），测试注入。 */
export interface KbReadOptions {
  now?: Date
}

/** 对比文件清单与 SHA-256；索引版本变化时整体重建。 */
export async function syncIndex(home: string): Promise<Result<undefined>> {
  let db: Database | undefined
  try {
    const paths = raindownPaths(home)
    // 先枚举 brain，避免未初始化时创建 state/。
    const scan = await scanBrain(paths.brain)
    if (!scan.ok) return scan
    const documents: Doc[] = scan.data.entries.map(trustedDoc)
    for (const name of await journalFiles(home)) {
      documents.push(journalDoc(name, await readFile(join(paths.journal, name), 'utf8')))
    }
    await mkdir(paths.state, { recursive: true })
    db = await openDatabase(join(paths.state, 'index.db'))
    const index = db
    syncTransaction(index, () => {
      ensureSchema(index)
      const previous = new Map(
        (
          index.prepare('SELECT id, file, hash FROM entries').all() as {
            id: string
            file: string
            hash: string
          }[]
        ).map((e) => [e.id, e]),
      )
      const remove = (id: string) => {
        index.prepare('DELETE FROM search WHERE id = ?').run(id)
        index.prepare('DELETE FROM fields WHERE entry_id = ?').run(id)
        index.prepare('DELETE FROM entries WHERE id = ?').run(id)
      }
      for (const doc of documents) {
        const old = previous.get(doc.id)
        previous.delete(doc.id)
        if (old?.hash === doc.hash && old.file === doc.file) continue
        remove(doc.id)
        index
          .prepare('INSERT INTO entries VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(
            doc.id,
            doc.file,
            doc.hash,
            doc.tier,
            doc.type,
            doc.title,
            doc.summary,
            encodeScopes(doc.scopes),
          )
        index
          .prepare(
            'INSERT INTO search (id, title, summary, body, field_values) VALUES (?, ?, ?, ?, ?)',
          )
          .run(doc.id, doc.title, doc.summary, doc.body, doc.fields.map(([, v]) => v).join('\n'))
        const insertField = index.prepare('INSERT INTO fields VALUES (?, ?, ?)')
        for (const [key, value] of doc.fields) insertField.run(doc.id, key, value)
      }
      for (const id of previous.keys()) remove(id)
    })
    return ok(undefined)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return fail('failure', 'not_initialized', '未找到 brain，请先运行 raindown init')
    }
    return fail('failure', 'index_failed', `同步检索索引失败：${(err as Error).message}`)
  } finally {
    db?.close()
  }
}

/** LIKE 通配符也按字面匹配，避免用户输入改变查询含义。 */
const likePattern = (text: string) => `%${text.replace(/[\\%_]/g, '\\$&')}%`

function excerpt(text: string, query: string): string {
  const position = text.toLowerCase().indexOf(query.toLowerCase())
  const start = Math.max(0, position - 40)
  return `${start ? '…' : ''}${text
    .slice(start, start + 160)
    .replace(/\s+/g, ' ')
    .trim()}${text.length > start + 160 ? '…' : ''}`
}

/** 文本是否包含查询词（不区分大小写）；与 trigram 短语匹配、LIKE 子串匹配的语义一致。 */
const containsQuery = (text: string, query: string) =>
  text.toLowerCase().includes(query.toLowerCase())

/** 带可见范围检索时每批读取的行数下限，以及最多读取的批数（只有 journal 会在读取后被过滤掉）。 */
const VISIBLE_BATCH_MIN = 50
const VISIBLE_BATCH_MAX = 10

/**
 * 分批读取并过滤，直到取满 `limit`、没有更多行或达到批数上限（返回已取到的）。
 * 读取的行数因此有上界：`batch × maxBatches`。
 */
export function collectPaged<R, T>(
  fetch: (offset: number, size: number) => R[],
  keep: (row: R) => T | undefined,
  limit: number,
  batch = Math.max(limit * 2, VISIBLE_BATCH_MIN),
  maxBatches = VISIBLE_BATCH_MAX,
): T[] {
  const out: T[] = []
  for (let i = 0; i < maxBatches && out.length < limit; i++) {
    const rows = fetch(i * batch, batch)
    for (const row of rows) {
      const kept = keep(row)
      if (kept !== undefined) out.push(kept)
      if (out.length >= limit) break
    }
    if (rows.length < batch) break
  }
  return out
}

/**
 * 每次检索前同步；FTS 输入统一引用为短语，短查询使用 LIKE。score 越大越相关。
 *
 * 给出 `visibility`（经中枢读取，D3、add-role-claims D6）时：非 journal 条目在 SQL 中按归属过滤
 * （`visibleScopeSql`）；角色来源不命中 journal；派工来源的 journal 在读取后去掉不可见的记录，没有可见记录或不再包含查询词
 * 时不返回，片段按过滤后的正文重算。为了过滤后仍能取满 `limit`，分批读取（有上限，见 `collectPaged`），
 * 排序与不带可见范围时相同。
 */
export async function searchIndex(
  home: string,
  input: SearchInput,
  reader?: KbReader,
  opts: KbReadOptions = {},
): Promise<Result<SearchOutput>> {
  const visibility = visibilityOfReader(readerOrLocal(reader)) ?? undefined
  const synced = await syncIndex(home)
  if (!synced.ok) return synced
  const db = await openDatabase(join(raindownPaths(home).state, 'index.db'))
  try {
    const query = input.query.trim()
    const short = Array.from(query).length < 3
    const params: SqlValue[] = []
    const conditions: string[] = []
    if (short) {
      conditions.push(`(s.title LIKE ? ESCAPE '\\' OR s.summary LIKE ? ESCAPE '\\'
        OR s.body LIKE ? ESCAPE '\\' OR EXISTS (
          SELECT 1 FROM fields f WHERE f.entry_id = e.id AND f.value LIKE ? ESCAPE '\\'))`)
      params.push(...Array<SqlValue>(4).fill(likePattern(query)))
    } else {
      conditions.push('search MATCH ?')
      params.push(`"${query.replaceAll('"', '""')}"`)
    }
    if (input.tier !== undefined) {
      conditions.push('e.tier = ?')
      params.push(input.tier)
    }
    if (input.type !== undefined) {
      conditions.push("e.tier = 'internal' AND e.type = ?")
      params.push(input.type)
    }
    // 角色读不到日志（D6）：按来源排除，不看项目集合。
    if (input.includeJournal === false || (visibility && !journalReadable(visibility)))
      conditions.push("e.tier != 'journal'")
    if (visibility) {
      const scope = visibleScopeSql(visibility)
      conditions.push(scope.sql)
      params.push(...scope.params)
    }
    const limit = input.limit ?? 20
    type Row = Omit<SearchOutput['results'][number], 'type'> & {
      type: string
      body: string
      field_values: string
    }
    const statement = db.prepare(`
      SELECT e.id, e.tier, e.type, e.title, e.summary, s.body, s.field_values,
        ${short ? '1.0' : '-bm25(search, 0, 5, 2, 1, 1)'} AS score,
        ${short ? "''" : "snippet(search, -1, '', '', '…', 40)"} AS snippet
      FROM search s JOIN entries e ON e.id = s.id
      WHERE ${conditions.join(' AND ')}
      ORDER BY (e.tier = 'journal'), score DESC, e.id LIMIT ? OFFSET ?
    `)
    const rows = visibility
      ? collectPaged(
          (offset, size) => statement.all(...params, size, offset) as Row[],
          (row): Row | undefined => {
            if (!row.id.startsWith('journal/')) return row
            const body = filterJournalBody(row.body, visibility)
            if (body === row.body) return row
            if (body === '') return undefined
            // 去掉了别的 workspace 的记录：只按剩下的正文判断是否命中，片段也只从剩下的正文中取。
            if (![row.title, row.summary, body].some((v) => containsQuery(v, query)))
              return undefined
            return { ...row, body, snippet: short ? '' : excerpt(body, query) }
          },
          limit,
        )
      : (statement.all(...params, limit, 0) as Row[])
    // 外部调研（D7）：只在请求带 `research: true` 时有这一节；没资格的读者是固定空节，不碰外部调研。
    const research =
      input.research === true
        ? await searchResearch(home, db, { query, limit }, reader, opts.now ?? new Date())
        : undefined
    return ok({
      results: rows.map(({ body, field_values, type, ...row }) => ({
        ...row,
        ...(type ? { type } : {}),
        snippet: short
          ? excerpt(
              [row.title, row.summary, body, field_values].find((v) => containsQuery(v, query)) ??
                body,
              query,
            )
          : row.snippet.replace(/\s+/g, ' ').trim(),
      })),
      ...(research ? { research } : {}),
    })
  } catch (err) {
    return fail('failure', 'search_failed', `检索失败：${(err as Error).message}`)
  } finally {
    db.close()
  }
}

/** 多条件 AND；同一字段可以重复指定以匹配数组中的多个值。给出 `visibility` 时只返回可见的条目。 */
export async function queryIndex(
  home: string,
  filters: string[],
  reader?: KbReader,
): Promise<Result<QueryOutput>> {
  const visibility = visibilityOfReader(readerOrLocal(reader)) ?? undefined
  const parsed = filters.map((filter) => /^([^=\s]+)=(.+)$/s.exec(filter))
  if (filters.length === 0 || parsed.some((p) => !p?.[2]?.trim())) {
    return fail('usage', 'invalid_filter', '过滤条件必须为 key=value，且键和值不能为空')
  }
  const synced = await syncIndex(home)
  if (!synced.ok) return synced
  const db = await openDatabase(join(raindownPaths(home).state, 'index.db'))
  try {
    const conditions = parsed.map(
      () => 'EXISTS (SELECT 1 FROM fields f WHERE f.entry_id = e.id AND f.key = ? AND f.value = ?)',
    )
    const params: SqlValue[] = parsed.flatMap((p) => [p?.[1] as string, p?.[2] as string])
    if (visibility) {
      if (!journalReadable(visibility)) conditions.push("e.tier != 'journal'")
      const scope = visibleScopeSql(visibility)
      conditions.push(scope.sql)
      params.push(...scope.params)
    }
    const rows = db
      .prepare(
        `SELECT id, tier, type, title, summary FROM entries e WHERE ${conditions.join(' AND ')} ORDER BY id`,
      )
      .all(...params) as (Omit<QueryOutput['results'][number], 'type'> & { type: string })[]
    return ok({ results: rows.map(({ type, ...r }) => ({ ...r, ...(type ? { type } : {}) })) })
  } catch (err) {
    return fail('failure', 'query_failed', `字段查询失败：${(err as Error).message}`)
  } finally {
    db.close()
  }
}

/**
 * 按标识读一条知识，不依赖索引缓存。旧格式、符号链接、格式不合法的文件与不存在相同（`not_found`），
 * 外部调研先判资格再读文件。可信条目本人拿完整记录，其他读者拿公开视图（D7）。
 * 按项目过滤的读者：不可见的条目与不存在的条目返回同样的 not_found；journal 只保留可见的记录。
 */
export async function getEntry(
  home: string,
  id: string,
  reader?: KbReader,
  opts: KbReadOptions = {},
): Promise<Result<GetOutput>> {
  const r = readerOrLocal(reader)
  // 外部调研（D7）：没资格的读者在碰磁盘之前就得到与不存在相同的 not_found。
  if (classifyEntryId(id)?.kind === 'research')
    return getResearch(home, id, r, opts.now ?? new Date())
  const visibility = visibilityOfReader(r)
  const notFound = fail('failure', 'not_found', `未找到条目：${id}`)
  if (id.startsWith('journal/')) {
    // 角色读日志与条目不存在相同（D6），不去读那天的日志文件。
    if (visibility && !journalReadable(visibility)) return notFound
    const name = `${id.slice('journal/'.length)}.md`
    if (!(await journalFiles(home)).includes(name)) return notFound
    const raw = await readFile(join(raindownPaths(home).journal, name), 'utf8')
    const body = visibility ? filterJournalBody(raw, visibility) : raw
    // 没有可见记录的 journal 与不存在的条目一样返回 not_found，不暴露那天有日志。
    if (body === '') return notFound
    return ok({ id, tier: 'journal', title: id, summary: '', body, fields: {} })
  }
  const read = await readTrustedEntry(raindownPaths(home).brain, id)
  if (!read.ok) return notFound
  const item = read.data
  const scopes = item.kind === 'entry' ? item.entry.workspaces : item.workspaces
  if (visibility && !scopesVisible(scopes, visibility)) return notFound
  const owner = ownerView(r)
  if (item.kind === 'attachment') return ok(attachmentOutput(item, owner))
  const superseded = await readSupersededFields(raindownPaths(home).brain, item.entry, r)
  return ok(entryOutput(item.entry, owner, superseded))
}

/** 技能里的文件：正文原样给，附"Raindown 不执行这个文件"；文件位置、摘要与字节数只给本人。 */
function attachmentOutput(
  item: { id: string; root: string; path: string; text: string; digest: string; bytes: number },
  owner: boolean,
): GetOutput {
  return {
    id: item.id,
    tier: 'skill',
    title: item.id,
    summary: '',
    body: item.text,
    fields: { skill: item.root },
    note: SKILL_FILE_NOTE,
    ...(owner ? { file: `brain/${item.path}`, digest: item.digest, bytes: item.bytes } : {}),
  }
}

/** 一条可信条目：本人拿完整记录，其余读者拿公开视图；`superseded` 是按读者算好的取代标记。 */
function entryOutput(
  e: TrustedEntry,
  owner: boolean,
  superseded: SupersededFields = {},
): GetOutput {
  const record = { id: e.id, tier: e.tier, header: e.header, body: e.body }
  const view = publicView(record)
  const type = e.tier === 'internal' ? e.header.type : undefined
  if (!owner) {
    return { ...view, fields: { ...view.fields, ...superseded }, ...(type ? { type } : {}) }
  }
  // `superseded` 只用推导出来的，资源自己写的同名字段在原始头部里看。
  const {
    title: _t,
    summary: _s,
    superseded: _own,
    ...fields
  } = e.header as Record<string, unknown>
  return {
    id: e.id,
    tier: e.tier,
    ...(type ? { type } : {}),
    title: view.title,
    summary: view.summary,
    body: e.body,
    fields: { ...fields, ...superseded },
    file: e.file,
    digest: e.digest,
    bytes: e.bytes,
    raw_header: rawHeader(e.text),
  }
}

/** 任务固定的技能版本已不在仓库里时 `not_found` 的说明（只给看得到这张任务的读者）。 */
export const PINNED_SKILL_GONE_MESSAGE =
  '这张任务固定的技能版本已不在知识库里（历史可能被改写）；不会改读当前版本'

/**
 * 按任务固定的技能版本读（add-reviewed-knowledge D9，`kb_get` 带 `task`）。调用方已核过任务对读者可见，
 * `pins` 是这张任务 `knowledge.skills` 的 `{id, tree}`。标识必须落在某个固定技能的根之下，按固定的树编号经
 * `git-read.ts` 读；不在固定的技能里、文件不在那棵树里一律与不存在相同的 `not_found`，不回退到当前版本；
 * 树已不在仓库里时 `not_found` 带 `PINNED_SKILL_GONE_MESSAGE`。
 */
export async function getPinnedSkillEntry(
  home: string,
  pins: readonly { id: string; tree: string }[],
  id: string,
  reader: KbReader,
  opts: GitReadOptions = {},
): Promise<Result<GetOutput>> {
  const notFound = fail('failure', 'not_found', `未找到条目：${id}`)
  const p = classifyEntryId(id)
  const root = skillRootOf(id)
  const pin = root === null ? undefined : pins.find((s) => s.id === root)
  if (p === null || root === null || pin === undefined) return notFound
  const path = entryIdToPath(id) as string
  const read = await readFileAt(raindownPaths(home).brain, { tree: pin.tree, root }, path, opts)
  if (!read.ok) {
    return read.error.code === 'git_failed'
      ? fail('failure', 'not_found', PINNED_SKILL_GONE_MESSAGE)
      : notFound
  }
  const bytes = new TextEncoder().encode(read.data.text)
  const owner = ownerView(readerOrLocal(reader))
  if (p.kind === 'skill_file') {
    const checked = validateKbFile(path, bytes)
    if (!checked.ok || checked.data.tier !== 'skill_file') return notFound
    return ok(
      attachmentOutput(
        {
          id,
          root,
          path,
          text: checked.data.text,
          digest: createHash('sha256').update(bytes).digest('hex'),
          bytes: checked.data.bytes,
        },
        owner,
      ),
    )
  }
  const parsed = trustedEntryOf(path, bytes)
  return parsed.ok ? ok(entryOutput(parsed.entry, owner)) : notFound
}

/** 文件开头 `---` 之间的原始头部文本。 */
function rawHeader(text: string): string {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---/.exec(src)
  return m ? (m[1] ?? '') : ''
}

export type { KbVisibility }
