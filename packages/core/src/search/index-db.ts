import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readTrustedEntry, scanBrain, type TrustedEntry, trustedEntryOf } from '../entries.ts'
import { raindownPaths } from '../home.ts'
import { type KbReader, ownerView, publicSources, publicView, readerOrLocal } from '../kb/access.ts'
import { buildCatalogue, catalogueEntryOf, rankFieldsOf } from '../kb/catalogue.ts'
import { type GitReadOptions, missingObjects, readBlobs, readFileAt } from '../kb/git-read.ts'
import { classifyEntryId, entryIdToPath, skillRootOf } from '../kb/paths.ts'
import { isStale } from '../kb/patrol.ts'
import type { PinnedRef } from '../kb/pinned.ts'
import { isCurrent, validateKbFile } from '../kb/schema.ts'
import { SKILL_FILE_NOTE } from '../kb/skills.ts'
import {
  readSupersededFields,
  type SupersededFields,
  supersededById,
  supersededFields,
} from '../kb/superseded.ts'
import { jsonBytes } from '../kb/text.ts'
import { currentPageVersion } from '../kb/versions.ts'
import { fail, ok, type Result } from '../result.ts'
import {
  type GetOutput,
  KB_CATALOGUE_MAX_BYTES,
  KB_LIMIT_DEFAULT,
  KB_NOT_FOUND_NOTE,
  KB_SIMILAR_NOTE,
  type KbCatalogue,
  type QueryOutput,
  type SearchInput,
  type SearchOutput,
} from '../schema/search.ts'
import { type Database, openDatabase, type SqlValue } from '../sqlite.ts'
import { localDate } from '../validate.ts'
import {
  type MeaningHit,
  type MeaningRank,
  mergeRanks,
  rankByMeaning,
  segmentsOf,
} from './meaning.ts'
import { FIELD_WEIGHTS, foldText, type RankField, rankDocs, termFrequencies } from './rank.ts'
import {
  emptyResearchSection,
  getResearch,
  resetResearchTables,
  searchResearch,
} from './research.ts'
import { insertTerms, rankStored, snippetOf, termsTableSql } from './stored.ts'
import { syncTransaction } from './sync.ts'
import {
  encodeScopes,
  type KbVisibility,
  scopesVisible,
  splitJournal,
  UNKNOWN_SCOPE,
  visibilityOfReader,
  visibleScopeSql,
} from './visibility.ts'

/**
 * 知识检索索引（`state/index.db`，可丢弃，重建即得）。
 *
 * 4（add-reviewed-knowledge 第 1B 节）：只收四级里合法的可信条目与工作日志，按级（`tier`）与内部知识的种类
 * （`type`）分列；字段值与全文都按公开视图收（不收 `sources` 里的外部调研项）；外部调研从枚举第一步就跳过。
 * 5（第 2 节）：外部调研另有两张表，由 `search/research.ts` 独占读写，默认检索不碰它们。
 * 6（add-knowledge-finding）：全文表换成词表（`docs`、`terms`），打分在 `rank.ts`；日志按一条记录入索引。
 * 7（add-knowledge-finding）：词表另收单个汉字。
 * 8（add-knowledge-finding）：另存每段文字的向量（`vectors`），按意思找用。换模型或改切段也要升版本。
 * 版本号变化时打开即整体重建。
 */
const INDEX_VERSION = 8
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

/** 索引里的一个文件：一条可信条目（公开视图）或一天的工作日志。 */
interface Doc {
  id: string
  file: string
  hash: string
  tier: 'norm' | 'internal' | 'skill' | 'journal'
  type: string
  title: string
  summary: string
  /** 现行（`isCurrent`）；不现行的留在字段查询里，不进检索。 */
  current: boolean
  /** 核实日期：没有这个字段是 null，没核实过是空串。 */
  verified_on: string | null
  status: string | null
  fields: [string, string][]
  /** 归属列表（空为全局）。 */
  scopes: string[]
  /** 参与检索的文档：可信条目一份，日志一条记录一份。 */
  parts: { name: string; scopes: string[]; fields: RankField[] }[]
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

function trustedDoc(e: TrustedEntry): Doc {
  const view = publicView({ id: e.id, tier: e.tier, header: e.header, body: e.body })
  const header = e.header as { verified_on?: string | null; status?: string }
  const type = e.tier === 'internal' ? e.header.type : ''
  return {
    id: e.id,
    file: e.file,
    hash: e.digest,
    tier: e.tier,
    type,
    title: view.title,
    summary: view.summary,
    current: isCurrent(e),
    verified_on:
      e.tier === 'internal' && header.verified_on !== undefined ? (header.verified_on ?? '') : null,
    status: type === 'decision' ? (header.status ?? null) : null,
    fields: [['tier', e.tier], ...fieldsOf(view.fields)],
    scopes: e.workspaces,
    parts: [{ name: e.id, scopes: e.workspaces, fields: rankFieldsOf(e) }],
  }
}

/** 标题不规范、没有时间的段排在当天最后。 */
const NO_TIME = '99:99:99'

/** 一天的日志：每条记录一份，归属就是那条记录的项目；名字按时间、再按原来的先后排，同分时早的在前。 */
function journalDoc(name: string, body: string): Doc {
  const id = `journal/${name.slice(0, -3)}`
  const { header, segments } = splitJournal(body)
  // 第一条记录之前的文字和不规范的段一样，只有不按项目过滤的读者搜得到。
  const texts = [{ text: header.join('\n'), scope: [UNKNOWN_SCOPE], time: null }, ...segments]
  return {
    id,
    file: `brain/${id}.md`,
    hash: sha256(body),
    tier: 'journal',
    type: '',
    title: id,
    summary: '',
    current: true,
    verified_on: null,
    status: null,
    fields: [],
    // 归属按记录判，文件本身记为 global。
    scopes: [],
    parts: texts
      .filter((s) => s.text.trim() !== '')
      .map((s, i) => ({
        name: `${id}#${s.time ?? NO_TIME}#${String(i).padStart(6, '0')}`,
        scopes: s.scope,
        fields: [{ text: s.text, weight: FIELD_WEIGHTS.body }],
      })),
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
    DROP TABLE IF EXISTS docs;
    DROP TABLE IF EXISTS terms;
    DROP TABLE IF EXISTS vectors;
    CREATE TABLE entries (
      id TEXT PRIMARY KEY, file TEXT NOT NULL, hash TEXT NOT NULL, tier TEXT NOT NULL,
      type TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL, scope TEXT NOT NULL,
      current INTEGER NOT NULL, verified_on TEXT, status TEXT
    );
    CREATE TABLE fields (entry_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL);
    CREATE INDEX fields_lookup ON fields (key, value, entry_id);
    CREATE TABLE docs (
      doc INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, entry TEXT NOT NULL, scope TEXT NOT NULL,
      length INTEGER NOT NULL, parts TEXT NOT NULL
    );
    CREATE INDEX docs_entry ON docs (entry);
    ${termsTableSql('terms')}
    CREATE TABLE vectors (hash TEXT PRIMARY KEY, vector BLOB NOT NULL);
  `)
  resetResearchTables(db)
  db.exec(`PRAGMA user_version = ${INDEX_VERSION};`)
}

/** 库里存着的向量。 */
function readVectors(db: Database, hashes: string[]): Map<string, Float32Array> {
  const rows = db
    .prepare('SELECT hash, vector FROM vectors WHERE hash IN (SELECT value FROM json_each(?))')
    .all(JSON.stringify(hashes)) as { hash: string; vector: Uint8Array }[]
  // 复制一份：驱动给的字节不保证按四字节对齐。
  return new Map(rows.map((r) => [r.hash, new Float32Array(new Uint8Array(r.vector).buffer)]))
}

function writeVectors(db: Database, fresh: MeaningRank['fresh']): void {
  const insert = db.prepare('INSERT OR IGNORE INTO vectors VALUES (?, ?)')
  for (const [hash, v] of fresh)
    insert.run(hash, new Uint8Array(v.buffer, v.byteOffset, v.byteLength))
}

/** 按意思排一遍。算向量要等，所以在写事务之外：这里只用一个很短的事务取出存着的。 */
const meaningOf = (
  db: Database,
  query: string,
  docs: readonly { id: string; fields: readonly RankField[] }[],
): Promise<MeaningRank> =>
  rankByMeaning(query, docs, (hashes) =>
    syncTransaction(db, () => {
      ensureSchema(db)
      return readVectors(db, hashes)
    }),
  )

/** 读取时的选项：检索当时的时钟（外部调研的保质期按它判断），测试注入。 */
export interface KbReadOptions {
  now?: Date
}

/** 扫描途中被删掉的文件当作不存在；别的读取错误照常抛出。 */
async function readJournals(home: string): Promise<Doc[]> {
  const docs: Doc[] = []
  for (const name of await journalFiles(home)) {
    try {
      docs.push(journalDoc(name, await readFile(join(raindownPaths(home).journal, name), 'utf8')))
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
  }
  return docs
}

const NOT_INITIALIZED = fail('failure', 'not_initialized', '未找到 brain，请先运行 raindown init')

/** 出错时给读者的话：原始错误里可能有文件路径，只给本人看。 */
const readFailed = (code: string, what: string, err: unknown, reader: KbReader) =>
  fail(
    'failure',
    code,
    ownerView(reader)
      ? `${what}失败：${(err as Error).message}`
      : `${what}失败，请让使用者检查知识库`,
  )

/**
 * 先同步索引，再在**同一个写事务**里读：命中、归属、出处和目录都来自这一次枚举，别的进程这时改了文件、
 * 同步了索引，也不会读到一半旧一半新。按文件清单与 SHA-256 对比；索引版本变化时整体重建。
 *
 * 读不到日志的读者（角色）不碰日志文件，库里已有的日志原样留着：日志怎么变、读不读得了，都影响不到它。
 *
 * `prepare` 在写事务之前，按同一次枚举算好按意思的排序和缺的向量，写事务里只写。用到的向量这时已经都在手里，
 * 别的进程随后删改库里的向量也不用回头重算。
 */
async function readSynced<T>(
  home: string,
  reader: KbReader,
  code: string,
  read: (db: Database, entries: TrustedEntry[], meaning: MeaningHit[]) => T,
  prepare?: (db: Database, entries: TrustedEntry[]) => Promise<MeaningRank>,
): Promise<Result<T>> {
  const visibility = visibilityOfReader(reader)
  const withJournal = visibility === null
  let step = 'index_failed'
  let db: Database | undefined
  try {
    const paths = raindownPaths(home)
    // 先枚举 brain，避免未初始化时创建 state/。
    const scan = await scanBrain(paths.brain)
    if (!scan.ok) return ownerView(reader) ? scan : NOT_INITIALIZED
    const documents: Doc[] = scan.data.entries.map(trustedDoc)
    if (withJournal) documents.push(...(await readJournals(home)))
    await mkdir(paths.state, { recursive: true })
    db = await openDatabase(join(paths.state, 'index.db'))
    const index = db
    const meaning = await prepare?.(index, scan.data.entries)
    const data = syncTransaction(index, () => {
      ensureSchema(index)
      const previous = new Map(
        (
          index
            .prepare(
              `SELECT id, file, hash FROM entries ${withJournal ? '' : "WHERE tier != 'journal'"}`,
            )
            .all() as {
            id: string
            file: string
            hash: string
          }[]
        ).map((e) => [e.id, e]),
      )
      const remove = (id: string) => {
        index
          .prepare('DELETE FROM terms WHERE doc IN (SELECT doc FROM docs WHERE entry = ?)')
          .run(id)
        index.prepare('DELETE FROM docs WHERE entry = ?').run(id)
        index.prepare('DELETE FROM fields WHERE entry_id = ?').run(id)
        index.prepare('DELETE FROM entries WHERE id = ?').run(id)
      }
      let changed = false
      for (const doc of documents) {
        const old = previous.get(doc.id)
        previous.delete(doc.id)
        if (old?.hash === doc.hash && old.file === doc.file) continue
        changed = true
        remove(doc.id)
        index
          .prepare('INSERT INTO entries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(
            doc.id,
            doc.file,
            doc.hash,
            doc.tier,
            doc.type,
            doc.title,
            doc.summary,
            encodeScopes(doc.scopes),
            doc.current ? 1 : 0,
            doc.verified_on,
            doc.status,
          )
        for (const part of doc.parts) {
          const { tf, length } = termFrequencies(part.fields)
          const { doc: key } = index
            .prepare(
              'INSERT INTO docs (name, entry, scope, length, parts) VALUES (?, ?, ?, ?, ?) RETURNING doc',
            )
            .get(
              part.name,
              doc.id,
              encodeScopes(part.scopes),
              length,
              JSON.stringify(part.fields),
            ) as { doc: number }
          insertTerms(index, 'terms', key, tf)
        }
        const insertField = index.prepare('INSERT INTO fields VALUES (?, ?, ?)')
        for (const [key, value] of doc.fields) insertField.run(doc.id, key, value)
      }
      for (const id of previous.keys()) remove(id)
      if (meaning) writeVectors(index, meaning.fresh)
      // 条目变了或刚写了向量：没有现行条目再用到的删掉。
      if (changed || previous.size > 0 || (meaning && meaning.fresh.size > 0)) {
        const used = scan.data.entries
          .filter(isCurrent)
          .flatMap((e) => segmentsOf(rankFieldsOf(e)).map((s) => s.hash))
        index
          .prepare('DELETE FROM vectors WHERE hash NOT IN (SELECT value FROM json_each(?))')
          .run(JSON.stringify(used))
      }
      step = code
      return read(index, scan.data.entries, meaning?.hits ?? [])
    })
    return ok(data)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return NOT_INITIALIZED
    return readFailed(step, step === 'index_failed' ? '同步检索索引' : '检索', err, reader)
  } finally {
    db?.close()
  }
}

const catalogueHint = (omitted: number) =>
  `还有 ${omitted} 条没有列出；换个词检索，或者用 tier、type 缩小范围`

const catalogueOf = (text: string, omitted: number): KbCatalogue => ({
  text,
  omitted,
  ...(omitted > 0 ? { hint: catalogueHint(omitted) } : {}),
})

/** 这位读者看得到、又符合级与种类过滤的条目。 */
const inScope = (
  entries: readonly TrustedEntry[],
  visibility: KbVisibility | undefined,
  input: Pick<SearchInput, 'tier' | 'type'>,
): TrustedEntry[] =>
  entries
    .filter((e) => visibility === undefined || scopesVisible(e.workspaces, visibility))
    .filter((e) => input.tier === undefined || e.tier === input.tier)
    .filter(
      (e) => input.type === undefined || (e.tier === 'internal' && e.header.type === input.type),
    )

/** 这位读者看得到的知识目录；上限按最后给出去的整个对象量。 */
function catalogueFor(
  entries: readonly TrustedEntry[],
  visibility: KbVisibility | undefined,
  input: Pick<SearchInput, 'tier' | 'type'>,
): KbCatalogue {
  const listed = inScope(entries, visibility, input).map(catalogueEntryOf)
  const { text, omitted } = buildCatalogue(listed, {
    maxBytes: KB_CATALOGUE_MAX_BYTES,
    measure: (t, left) => jsonBytes(catalogueOf(t, left)),
  })
  return catalogueOf(text, omitted)
}

type SearchHit = SearchOutput['results'][number]

/** 取片段时各部分的先后：正文、常见问法和其余字段在前，标题与摘要结果里已经有了。 */
const SNIPPET_ORDER = [3, 1, 4, 2, 0]

/** 查询正好是一个完整日期、那天又有读得到的记录时，给那一天和它最早的一条。 */
function dayOf(
  db: Database,
  query: string,
  scope: { sql: string; params: string[] },
): { id: string; doc: number } | undefined {
  const date = foldText(query)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return undefined
  const id = `journal/${date}`
  const first = db
    .prepare(`SELECT d.doc FROM docs d WHERE d.entry = ? AND ${scope.sql} ORDER BY d.name LIMIT 1`)
    .get(id, ...scope.params) as { doc: number } | undefined
  return first && { id, doc: first.doc }
}

/**
 * 可信条目与日志，知识在前。各自在自己的候选里打分、各自决定要不要退回整串子串；可信条目再和按意思的名次合并。
 * `matched`：按词有没有对上（知识或日志），只是意思相近的不算。
 */
function rankAll(
  db: Database,
  query: string,
  input: SearchInput,
  visibility: KbVisibility | undefined,
  limit: number,
  today: string,
  meaning: readonly MeaningHit[],
): { results: SearchHit[]; matched: boolean } {
  const scope = visibility ? visibleScopeSql(visibility, 'd.scope') : { sql: '1', params: [] }
  const rank = (entryIs: string, params: SqlValue[]) =>
    rankStored(db, query, {
      docs: 'docs',
      terms: 'terms',
      where: `d.entry IN (SELECT id FROM entries WHERE ${entryIs}) AND ${scope.sql}`,
      params: [...params, ...scope.params],
    })
  const partsOf = (doc: number) =>
    JSON.parse(
      (db.prepare('SELECT parts FROM docs WHERE doc = ?').get(doc) as { parts: string }).parts,
    ) as RankField[]

  const conditions = ["tier != 'journal'", 'current = 1']
  const params: SqlValue[] = []
  if (input.tier !== undefined) {
    conditions.push('tier = ?')
    params.push(input.tier)
  }
  if (input.type !== undefined) {
    conditions.push("tier = 'internal' AND type = ?")
    params.push(input.type)
  }
  // 日志不属于任何一级；角色读不到日志（D6）：按来源排除，不看项目集合。
  const journal =
    input.includeJournal !== false &&
    input.tier === undefined &&
    input.type === undefined &&
    visibility === undefined
  const trusted = rank(conditions.join(' AND '), params)
  const byWord = new Map(trusted.hits.map((h) => [h.id, h.doc]))
  const sources = new Map(meaning.map((h) => [h.id, h.source]))
  const merged = mergeRanks([...byWord.keys()], [...sources.keys()])
  const hitOf = (h: { id: string; score: number }): SearchHit => {
    const e = db
      .prepare('SELECT tier, type, title, summary, verified_on, status FROM entries WHERE id = ?')
      .get(h.id) as {
      tier: SearchHit['tier']
      type: string
      title: string
      summary: string
      verified_on: string | null
      status: SearchHit['status'] | null
    }
    const verified_on = e.verified_on || null
    const doc = byWord.get(h.id)
    const parts = doc === undefined ? [] : partsOf(doc)
    return {
      id: h.id,
      tier: e.tier,
      ...(e.type ? { type: e.type } : {}),
      title: e.title,
      summary: e.summary,
      ...(e.verified_on === null
        ? {}
        : { verified_on, stale: isStale({ type: e.type, verified_on }, today) }),
      ...(e.status === null ? {} : { status: e.status }),
      snippet:
        doc === undefined
          ? snippetOf([sources.get(h.id) ?? ''], [])
          : snippetOf(
              SNIPPET_ORDER.map((i) => parts[i]?.text ?? ''),
              trusted.needles,
            ),
      score: h.score,
    }
  }

  // 日志的位子按"按词对上的知识占完之后还剩几个"算：只是意思相近的不挤掉它。
  const room = limit - byWord.size
  if (!journal || room <= 0)
    return { results: merged.slice(0, limit).map(hitOf), matched: byWord.size > 0 }
  const records = rank("tier = 'journal'", [])
  // 先归并成天再截条数：一天只留得分最高的那条记录，同分取时间早的。
  const days = new Map<string, { doc: number; score: number }>()
  for (const h of records.hits) {
    const id = h.id.slice(0, h.id.indexOf('#'))
    if (!days.has(id)) days.set(id, h)
  }
  // 查的就是某一天：日志里先给那一天。先垫上最早一条，没命中词所以分数是 0；当天有命中时被命中的那条盖掉。
  const day = dayOf(db, query, scope)
  const ordered = new Map([
    ...(day ? [[day.id, { doc: day.doc, score: 0 }] as const] : []),
    ...days,
  ])
  const shown = [...ordered].slice(0, room)
  const results = merged.slice(0, limit - shown.length).map(hitOf)
  for (const [id, h] of shown) {
    results.push({
      id,
      tier: 'journal',
      title: id,
      summary: '',
      snippet: snippetOf(
        partsOf(h.doc).map((p) => p.text),
        records.needles,
      ),
      score: h.score,
    })
  }
  return { results, matched: byWord.size > 0 || shown.length > 0 }
}

/**
 * 检索（add-knowledge-finding design D2–D4）：每次先同步，再按词、按意思各排一次，按名次合并（D6）。
 *
 * 先按读者、级、种类和是否现行选出候选，统计、排序、退回子串、片段和目录都只看候选：看不到的内容增删，
 * 返回的东西一个字节都不变。不写 `query` 时返回目录；按词没有找到时写明并附目录，
 * 哪怕有意思相近的。`score` 只用来比同一级里的先后：知识是名次合并的得分，日志是按词的分数。
 */
export async function searchIndex(
  home: string,
  input: SearchInput,
  reader?: KbReader,
  opts: KbReadOptions = {},
): Promise<Result<SearchOutput>> {
  const who = readerOrLocal(reader)
  const visibility = visibilityOfReader(who) ?? undefined
  const now = opts.now ?? new Date()
  const query = input.query?.trim() ?? ''
  const limit = input.limit ?? KB_LIMIT_DEFAULT
  const found = await readSynced(
    home,
    who,
    'search_failed',
    (db, entries, meaning): SearchOutput => {
      const catalogue = () => catalogueFor(entries, visibility, input)
      if (query === '') return { results: [], catalogue: catalogue() }
      const today = localDate(now)
      const { results, matched } = rankAll(db, query, input, visibility, limit, today, meaning)
      if (matched) return { results }
      const note = results.length > 0 ? KB_SIMILAR_NOTE : KB_NOT_FOUND_NOTE
      return { results, note, catalogue: catalogue() }
    },
    query === ''
      ? undefined
      : (db, entries) =>
          meaningOf(
            db,
            query,
            inScope(entries, visibility, input)
              .filter(isCurrent)
              .map((e) => ({ id: e.id, fields: rankFieldsOf(e) })),
          ),
  )
  // 外部调研（D7）：只在请求带 `research: true` 时有这一节；没资格的读者是固定空节，不碰外部调研。
  if (!found.ok || input.research !== true) return found
  if (query === '') return ok({ ...found.data, research: emptyResearchSection() })
  let db: Database | undefined
  try {
    db = await openDatabase(join(raindownPaths(home).state, 'index.db'))
    return ok({
      ...found.data,
      research: await searchResearch(home, db, { query, limit }, who, now),
    })
  } catch (err) {
    return readFailed('search_failed', '检索', err, who)
  } finally {
    db?.close()
  }
}

/**
 * 网页的知识搜索用：给调用方筛好的这些条目排序，和 `searchIndex` 同一套打分、同一个合并。向量也存在索引库里。
 * `matched` 是按词对上的；其余的只是意思相近。
 */
export async function rankKnowledge(
  home: string,
  query: string,
  docs: readonly { id: string; fields: readonly RankField[] }[],
): Promise<{ ids: string[]; matched: Set<string> }> {
  const byWord = rankDocs(
    query,
    docs.map((d) => ({ ref: d.id, ...d })),
  ).map((h) => h.id)
  const { state } = raindownPaths(home)
  await mkdir(state, { recursive: true })
  const db = await openDatabase(join(state, 'index.db'))
  try {
    const { hits, fresh } = await meaningOf(db, query, docs)
    if (fresh.size > 0)
      syncTransaction(db, () => {
        ensureSchema(db)
        writeVectors(db, fresh)
      })
    const merged = mergeRanks(
      byWord,
      hits.map((h) => h.id),
    )
    return { ids: merged.map((h) => h.id), matched: new Set(byWord) }
  } finally {
    db.close()
  }
}

/** 这位读者单条读取时看得到的出处；外部调研项谁都不能拿来查。 */
function readableSources(
  entry: TrustedEntry,
  byId: ReadonlyMap<string, TrustedEntry>,
  reader: KbReader,
): readonly string[] {
  if (ownerView(reader)) return publicSources(entry.header)
  const by = supersededById(entry)
  const target = by === null ? null : (byId.get(by) ?? null)
  const view = publicView({ id: entry.id, tier: entry.tier, header: entry.header, body: '' })
  return (
    supersededFields(entry, target, reader).sources ??
    (view.fields.sources as string[] | undefined) ??
    []
  )
}

/** 多条件 AND；同一字段可以重复指定以匹配数组中的多个值。给出 `visibility` 时只返回可见的条目。 */
export async function queryIndex(
  home: string,
  filters: string[],
  reader?: KbReader,
): Promise<Result<QueryOutput>> {
  const who = readerOrLocal(reader)
  const visibility = visibilityOfReader(who) ?? undefined
  const parsed = filters.map((filter) => /^([^=\s]+)=(.+)$/s.exec(filter))
  if (filters.length === 0 || parsed.some((p) => !p?.[2]?.trim())) {
    return fail('usage', 'invalid_filter', '过滤条件必须为 key=value，且键和值不能为空')
  }
  // 目标可能是读者看不到的条目，按它查等于能试出标识。
  if (parsed.some((p) => p?.[1] === 'superseded_by')) {
    return fail('usage', 'invalid_filter', '不能按 superseded_by 查询')
  }
  return readSynced(home, who, 'query_failed', (db, entries) => {
    const wanted = parsed.map((p) => ({ key: p?.[1] as string, value: p?.[2] as string }))
    // 出处不按索引查：被取代的条目，指向取代目标的出处只有看得到目标的读者才有，要按读者还原了再比。
    const sources = wanted.filter((w) => w.key === 'sources').map((w) => w.value)
    const indexed = wanted.filter((w) => w.key !== 'sources')
    const conditions = [
      '1',
      ...indexed.map(
        () =>
          'EXISTS (SELECT 1 FROM fields f WHERE f.entry_id = e.id AND f.key = ? AND f.value = ?)',
      ),
    ]
    const params: SqlValue[] = indexed.flatMap((w) => [w.key, w.value])
    if (visibility) {
      conditions.push("e.tier != 'journal'")
      const scope = visibleScopeSql(visibility)
      conditions.push(scope.sql)
      params.push(...scope.params)
    }
    const rows = db
      .prepare(
        `SELECT id, tier, type, title, summary, current FROM entries e WHERE ${conditions.join(' AND ')} ORDER BY id`,
      )
      .all(...params) as (Omit<QueryOutput['results'][number], 'type' | 'superseded'> & {
      type: string
      current: number
    })[]
    const byId = new Map(entries.map((e) => [e.id, e]))
    const matched = rows.filter((r) => {
      if (sources.length === 0) return true
      const entry = byId.get(r.id)
      if (entry === undefined) return false
      const own = readableSources(entry, byId, who)
      return sources.every((v) => own.includes(v))
    })
    return {
      results: matched.map(({ type, current, ...r }) => ({
        ...r,
        ...(type ? { type } : {}),
        ...(current === 1 ? {} : { superseded: true as const }),
      })),
    }
  })
}

/**
 * 按标识读一条知识，不依赖索引缓存。旧格式、符号链接、格式不合法的文件与不存在相同（`not_found`），
 * 外部调研先判资格再读文件。可信条目本人拿完整记录，其他读者拿公开视图（D7）。
 * 按项目过滤的读者：不可见的条目、日志与不存在的条目返回同样的 not_found。
 */
export async function getEntry(
  home: string,
  id: string,
  reader?: KbReader,
  opts: KbReadOptions = {},
): Promise<Result<GetOutput>> {
  const read = await readEntry(home, id, reader, opts)
  if (!read.ok) return read
  const { entry, text } = read.data
  if (entry.tier === 'norm' || entry.tier === 'journal') return ok(entry)
  return ok({ ...entry, version: await currentPageVersion(raindownPaths(home).brain, id, text) })
}

/** 同上，不算第几版；`text` 是这一页的全文，没有留着的为 null。 */
async function readEntry(
  home: string,
  id: string,
  reader: KbReader | undefined,
  opts: KbReadOptions,
): Promise<Result<{ entry: GetOutput; text: string | null }>> {
  const r = readerOrLocal(reader)
  // 外部调研（D7）：没资格的读者在碰磁盘之前就得到与不存在相同的 not_found。
  if (classifyEntryId(id)?.kind === 'research') {
    const found = await getResearch(home, id, r, opts.now ?? new Date())
    return found.ok ? ok({ entry: found.data, text: null }) : found
  }
  const visibility = visibilityOfReader(r)
  const notFound = fail('failure', 'not_found', `未找到条目：${id}`)
  if (id.startsWith('journal/')) {
    // 角色读日志与条目不存在相同（D6），不去读那天的日志文件。
    if (visibility) return notFound
    const name = `${id.slice('journal/'.length)}.md`
    if (!(await journalFiles(home)).includes(name)) return notFound
    const body = await readFile(join(raindownPaths(home).journal, name), 'utf8')
    return ok({
      entry: { id, tier: 'journal', title: id, summary: '', body, version: null, fields: {} },
      text: null,
    })
  }
  const read = await readTrustedEntry(raindownPaths(home).brain, id)
  if (!read.ok) return notFound
  const item = read.data
  const scopes = item.kind === 'entry' ? item.entry.workspaces : item.workspaces
  if (visibility && !scopesVisible(scopes, visibility)) return notFound
  const owner = ownerView(r)
  if (item.kind === 'attachment')
    return ok({ entry: attachmentOutput(item, owner), text: item.text })
  const superseded = await readSupersededFields(raindownPaths(home).brain, item.entry, r)
  const today = localDate(opts.now ?? new Date())
  return ok({
    entry: { ...entryOutput(item.entry, owner, superseded), ...staleOf(item.entry, today) },
    text: item.entry.text,
  })
}

/** 这几条里这位读者此刻读得到的（和 `kb_get` 同一个判断）；日志不是条目，不算。 */
export async function readableEntryIds(
  home: string,
  ids: readonly string[],
  reader: KbReader,
): Promise<Set<string>> {
  const seen = await Promise.all(
    [...new Set(ids)].map(async (id) =>
      classifyEntryId(id) !== null && (await readEntry(home, id, reader, {})).ok ? id : null,
    ),
  )
  return new Set(seen.filter((id) => id !== null))
}

/** 带核实日期的条目加 `stale`；被取代的不再要求核实。 */
function staleOf(e: TrustedEntry, today: string): { stale?: boolean } {
  if (e.tier !== 'internal' || (e.header as { verified_on?: unknown }).verified_on === undefined)
    return {}
  return { stale: isCurrent(e) && isStale(e.header, today) }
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
    version: null,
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
  const version = e.tier === 'norm' ? e.header.version : null
  if (!owner) {
    return {
      ...view,
      version,
      fields: { ...view.fields, ...superseded },
      ...(type ? { type } : {}),
    }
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
    version,
    fields: { ...fields, ...superseded },
    file: e.file,
    digest: e.digest,
    bytes: e.bytes,
    raw_header: rawHeader(e.text),
  }
}

/** 任务固定的那一版已不在仓库里时 `not_found` 的说明（只给看得到任务、也读得到这一页的读者）。 */
export const PINNED_PAGE_GONE_MESSAGE =
  '这张任务固定的那一版已不在知识库里（历史可能被改写），不会改读现在的版本；做不下去就报卡住'

/** 带任务编号读，这一页没固定、没有、或者读者没权限：都是这一句（只给看得到任务的读者）。 */
export const pinnedPageMissing = (id: string): Result<never> =>
  fail(
    'failure',
    'not_found',
    `未找到条目：${id}。带 task 只能读这张任务固定的几页；去掉 task 可以读现在的版本`,
  )

/** 标识落在哪一页固定的里：笔记是它自己，技能连同文件夹里的附件。 */
export const pinnedRefOf = (refs: readonly PinnedRef[], id: string): PinnedRef | undefined =>
  refs.find((ref) => ref.id === (skillRootOf(id) ?? id))

/**
 * 按任务固定的那一版读（`kb_get` 带 `task`，add-playbook-pages P4）。调用方已核过读者看得到任务，`refs` 只给他读得到
 * 的那几页（`kb/pinned.ts`）。按固定的内容编号经 `git-read.ts` 读，不回退到当前版本。
 */
export async function getPinnedEntry(
  home: string,
  refs: readonly PinnedRef[],
  id: string,
  reader: KbReader,
  opts: GitReadOptions = {},
): Promise<Result<GetOutput>> {
  const notFound = pinnedPageMissing(id)
  const gone = fail('failure', 'not_found', PINNED_PAGE_GONE_MESSAGE)
  const p = classifyEntryId(id)
  const ref = pinnedRefOf(refs, id)
  if (p === null || ref === undefined) return notFound
  const { brain } = raindownPaths(home)
  const path = entryIdToPath(id) as string
  const root = skillRootOf(id)
  let bytes: Uint8Array
  if (root === null) {
    const read = await readBlobs(brain, [ref.content], opts)
    const blob = read.ok ? read.data.get(ref.content) : undefined
    if (blob === undefined) return gone
    bytes = new Uint8Array(blob)
  } else {
    const read = await readFileAt(brain, { tree: ref.content, root }, path, opts)
    if (!read.ok) return read.error.code === 'git_failed' ? gone : notFound
    bytes = new TextEncoder().encode(read.data.text)
  }
  const owner = ownerView(readerOrLocal(reader))
  const version = typeof ref.version === 'number' ? ref.version : null
  if (p.kind === 'skill_file') {
    const checked = validateKbFile(path, bytes)
    if (!checked.ok || checked.data.tier !== 'skill_file') return notFound
    const { root, text, bytes: size } = checked.data
    const digest = createHash('sha256').update(bytes).digest('hex')
    return ok({
      ...attachmentOutput({ id, root, path, text, digest, bytes: size }, owner),
      version,
    })
  }
  const parsed = trustedEntryOf(path, bytes)
  return parsed.ok ? ok({ ...entryOutput(parsed.entry, owner), version }) : notFound
}

/** 这几页固定的内容里，仓库已经没有的；知识库这一刻读不到时返回可重试的错误，不当成没有。 */
export async function gonePinnedPages(
  home: string,
  refs: readonly PinnedRef[],
): Promise<Result<string[]>> {
  const missing = await missingObjects(
    raindownPaths(home).brain,
    refs.map((ref) => ref.content),
  )
  return missing.ok
    ? ok(refs.filter((ref) => missing.data.includes(ref.content)).map((ref) => ref.id))
    : fail('retryable', 'hub_busy', '现在读不到知识库，没法核对固定的那几页，请稍后再试')
}

/** 同上，另把每一页真的读一遍：文件夹还在、里面的文件没了的也算。 */
export async function lostPinnedPages(
  home: string,
  refs: readonly PinnedRef[],
): Promise<Result<string[]>> {
  const gone = await gonePinnedPages(home, refs)
  if (!gone.ok) return gone
  const read = await Promise.all(
    refs.map((ref) => getPinnedEntry(home, [ref], ref.id, { kind: 'user' })),
  )
  return ok(refs.filter((_, i) => !read[i]?.ok).map((ref) => ref.id))
}

/** 文件开头 `---` 之间的原始头部文本。 */
function rawHeader(text: string): string {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---/.exec(src)
  return m ? (m[1] ?? '') : ''
}

export type { KbVisibility }
