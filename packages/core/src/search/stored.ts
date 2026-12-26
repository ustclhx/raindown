import type { Database, SqlValue } from '../sqlite.ts'
import {
  bm25,
  byScore,
  foldText,
  isAnchor,
  queryTerms,
  type RankField,
  substringScore,
} from './rank.ts'

/**
 * 从词表取行打分（add-knowledge-finding design D2）。可信条目、工作日志、外部调研各有自己的候选，
 * 统计、要不要退回整串子串，都只看 `where` 选出来的候选，所以看不到的内容影响不了结果。
 *
 * 文档表要有 `doc`（整数主键）、`name`（排序用的标识）、`length`、`parts`；词表要有 `term`、`doc`、`tf`。
 */
export interface StoredSet {
  docs: string
  terms: string
  /** 候选条件，文档表的别名是 `d`。 */
  where: string
  params: readonly SqlValue[]
}

export interface StoredHit {
  doc: number
  id: string
  score: number
}

export interface StoredResult {
  hits: StoredHit[]
  /** 是哪几串字命中的：取片段用。 */
  needles: Needle[]
}

/** 片段里要找的一串字（已折叠大小写与全半角）；`word` 为真时英文数字要整词对上。 */
export interface Needle {
  text: string
  word: boolean
}

export function rankStored(db: Database, query: string, set: StoredSet): StoredResult {
  const terms = queryTerms(query)
  if (terms.length > 0) {
    const totals = db
      .prepare(
        `SELECT count(*) AS docs, coalesce(sum(d.length), 0) AS length FROM ${set.docs} d WHERE ${set.where}`,
      )
      .get(...set.params) as { docs: number; length: number }
    const rows = db
      .prepare(
        `SELECT d.doc, d.name, d.length, t.term, t.tf FROM ${set.terms} t JOIN ${set.docs} d ON d.doc = t.doc
         WHERE t.term IN (SELECT value FROM json_each(?)) AND ${set.where}`,
      )
      .all(JSON.stringify(terms), ...set.params) as {
      doc: number
      name: string
      length: number
      term: string
      tf: number
    }[]
    const df = new Map<string, number>()
    const found = new Map<number, { name: string; length: number; tf: Map<string, number> }>()
    for (const r of rows) {
      df.set(r.term, (df.get(r.term) ?? 0) + 1)
      const doc = found.get(r.doc) ?? { name: r.name, length: r.length, tf: new Map() }
      doc.tf.set(r.term, r.tf)
      found.set(r.doc, doc)
    }
    const stats = { docs: totals.docs, avgLength: totals.length / (totals.docs || 1), df }
    const hits = [...found]
      .map(([doc, d]) => ({ doc, id: d.name, score: bm25(d.tf, d.length, terms, stats) }))
      .filter((h) => h.score > 0)
      .sort(byScore)
    if (hits.length > 0)
      return { hits, needles: terms.filter(isAnchor).map((text) => ({ text, word: true })) }
  }
  const rows = db
    .prepare(`SELECT d.doc, d.name, d.parts FROM ${set.docs} d WHERE ${set.where}`)
    .all(...set.params) as { doc: number; name: string; parts: string }[]
  return {
    hits: rows
      .map((r) => ({
        doc: r.doc,
        id: r.name,
        score: substringScore(query, JSON.parse(r.parts) as RankField[]),
      }))
      .filter((h) => h.score > 0)
      .sort(byScore),
    needles: [{ text: foldText(query).trim(), word: false }],
  }
}

/** 写一篇文档的词。 */
export function insertTerms(db: Database, table: string, doc: number, tf: Map<string, number>) {
  const insert = db.prepare(`INSERT INTO ${table} (term, doc, tf) VALUES (?, ?, ?)`)
  for (const [term, n] of tf) insert.run(term, doc, n)
}

/** 词表的建表语句；按文档删行要用第二个索引。 */
export const termsTableSql = (table: string) => `
  CREATE TABLE ${table} (
    term TEXT NOT NULL, doc INTEGER NOT NULL, tf INTEGER NOT NULL, PRIMARY KEY (term, doc)
  ) WITHOUT ROWID;
  CREATE INDEX ${table}_doc ON ${table} (doc);
`

const SNIPPET_MAX = 160
/** 命中处之前最多带多少字的上文。 */
const SNIPPET_LEAD = 40
const WORD_RE = /[\p{Script=Latin}\p{Nd}]/u

interface Match {
  start: number
  end: number
  needle: number
}

/** 原文里命中的位置，按字（码点）数。逐字折叠，位置才对得回原文。 */
function matchesIn(chars: readonly string[], needles: readonly Needle[]): Match[] {
  let folded = ''
  /** 折叠后的每个编码单元对应原文第几个字。 */
  const at: number[] = []
  chars.forEach((c, i) => {
    const f = foldText(c)
    folded += f
    for (let k = 0; k < f.length; k++) at.push(i)
  })
  const inWord = (i: number) => i >= 0 && i < chars.length && WORD_RE.test(chars[i] as string)
  const out: Match[] = []
  needles.forEach(({ text, word }, needle) => {
    if (text === '') return
    const latin = word && WORD_RE.test(text)
    for (let p = folded.indexOf(text); p >= 0; p = folded.indexOf(text, p + 1)) {
      const start = at[p] as number
      const end = (at[p + text.length - 1] as number) + 1
      if (latin && (inWord(start - 1) || inWord(end))) continue
      out.push({ start, end, needle })
    }
  })
  return out.sort((a, b) => a.start - b.start || a.end - b.end)
}

/**
 * 从原文里取命中词最密的一段，连省略号最多 160 字：先比命中几个不同的词，再比命中几处，都一样取靠前的。
 * `texts` 按优先顺序给，一样密时用前面的；都没命中时取第一段非空文字的开头。
 */
export function snippetOf(texts: readonly string[], needles: readonly Needle[]): string {
  const room = SNIPPET_MAX - 2
  let best: { chars: string[]; first: Match; last: Match; kinds: number; count: number } | null =
    null
  for (const text of texts) {
    const chars = Array.from(text.normalize('NFC'))
    const found = matchesIn(chars, needles)
    const inside = new Map<number, number>()
    let lo = 0
    found.forEach((m, hi) => {
      inside.set(m.needle, (inside.get(m.needle) ?? 0) + 1)
      while (lo < hi && m.end - (found[lo] as Match).start > room) {
        const left = (found[lo] as Match).needle
        const n = (inside.get(left) as number) - 1
        if (n === 0) inside.delete(left)
        else inside.set(left, n)
        lo++
      }
      const count = hi - lo + 1
      if (!best || inside.size > best.kinds || (inside.size === best.kinds && count > best.count))
        best = { chars, first: found[lo] as Match, last: m, kinds: inside.size, count }
    })
  }
  const hit = best as { chars: string[]; first: Match; last: Match } | null
  const chars = hit?.chars ?? Array.from(texts.find((t) => t.trim() !== '') ?? '')
  const from = hit
    ? Math.max(
        0,
        hit.first.start -
          Math.min(SNIPPET_LEAD, Math.max(0, room - (hit.last.end - hit.first.start))),
      )
    : 0
  const cut = chars
    .slice(from, from + room)
    .join('')
    .replace(/\s+/g, ' ')
    .trim()
  return `${from > 0 ? '…' : ''}${cut}${chars.length > from + room ? '…' : ''}`
}
