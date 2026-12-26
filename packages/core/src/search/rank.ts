/**
 * 切词与打分（add-knowledge-finding design D2）：纯函数，不碰数据库、不碰文件。检索、外部调研、目录排序共用。
 *
 * 统计（文档数、含该词的文档数、平均长度）只在传进来的文档上算：调用方先按读者能看到什么、级与种类过滤好，
 * 看不到的内容就影响不了顺序。
 */

/** 各部分的分量：乘在词频上。 */
export const FIELD_WEIGHTS = { title: 3, aliases: 3, summary: 2, body: 1, fields: 1 } as const

const K1 = 1.2
const B = 0.75

/** 拉丁字母与数字的连续段，或汉字的连续段。 */
const RUN_RE = /[\p{Script=Latin}\p{Nd}]+|\p{Script=Han}+/gu
const HAN_RE = /^\p{Script=Han}/u

/** 全角转半角、转小写。整串子串匹配也按它比，两种写法的标点与字母才对得上。 */
export const foldText = (text: string): string =>
  text
    .normalize('NFC')
    .replace(/[\uff01-\uff5e]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replaceAll('\u3000', ' ')
    .toLowerCase()

/**
 * 切词，文档与查询同一个函数：拉丁字母与数字的连续段各成一词；汉字的连续段切成相邻两字一组，
 * 单独一个字的段就是它自己。按出现顺序返回，保留重复。
 */
export function tokenize(text: string): string[] {
  const out: string[] = []
  for (const [run] of foldText(text).matchAll(RUN_RE)) {
    const chars = HAN_RE.test(run) ? Array.from(run) : []
    if (chars.length < 2) out.push(run)
    else for (let i = 1; i < chars.length; i++) out.push(`${chars[i - 1]}${chars[i]}`)
  }
  return out
}

/**
 * 两字以上的汉字段里的每一个字，按出现顺序、保留重复。换个说法时整词对不上，常常还共用一个字
 * （"退钱"与"退款"），所以另外按字记一份：分量减半，只给已经命中的文档加分，不单独算命中。
 */
function hanChars(text: string): string[] {
  return [...foldText(text).matchAll(RUN_RE)].flatMap(([run]) => {
    const chars = HAN_RE.test(run) ? Array.from(run) : []
    return chars.length < 2 ? [] : chars
  })
}

/** 单个汉字的分量，乘在得分上；其余的词是 1。 */
const HAN_CHAR_WEIGHT = 0.5

const isHanChar = (term: string) => HAN_RE.test(term) && Array.from(term).length === 1

/** 能单独算命中的词：单个汉字太常见，只加分。 */
export const isAnchor = (term: string): boolean => !isHanChar(term)

/**
 * 查询里不计分的虚词：两字的逐个列明，不拿虚字任意配对（"会所""被叫""可可"的每个字都像虚字，合起来是实词）。
 * 另收固定词和相邻虚字切出来的组合（"为什么"切出"为什"）。拿不准是不是实词的不收。
 */
const FUNCTION_WORDS = new Set(
  [
    '我们 你们 他们 她们 它们 咱们 我的 你的 他的 她的 它的', // 代词
    '这个 那个 哪个 这些 那些 哪些 这么 那么 这是 那是', // 指示
    '什么 怎么 为什 是什 有什 没什 的什 么的 么了 要怎 该怎 是怎 我怎', // 什么、怎么、为什么
    '是谁 谁是 谁的 在哪 是哪 有哪 几个 多少 是多 有多', // 其他疑问
    '有没 没有 是不 不是 能不 不能 会不 不会 要不 不要 可不 该不 不该', // 正反问与否定
    '了吗 了呢 了吧 了啊 的吗 的呢 的吧 是吗 有吗 吗我', // 句尾
    '因为 所以 但是 而且 或是 还是 就是 都是 也是 要是 若是 由于 对于 为了 以及 可以', // 连接
    '还有 还没 都有 也有 都没 也没 是在 就在 还在 都在 的是 是的', // 副词与判断
  ].flatMap((line) => line.split(' ')),
)
/** 单个汉字里不加分的虚字；只影响加分，不影响两字词。 */
const FUNCTION_CHARS = new Set(
  [
    '的地得了着过吗呢吧啊呀嘛么哦', // 助词、语气词
    '我你您他她它们咱这那', // 代词
    '哪谁什怎啥几多少', // 疑问词
    '和与及或但而且则若因为所以在就把被给让叫对向从到于由', // 连词、介词
    '都也还又才再很太更最不没别', // 副词
    '是有会能可要想该', // 判断与能愿
    '个些', // 量词
  ].flatMap((chars) => Array.from(chars)),
)
const isFunctionWord = (term: string) => FUNCTION_WORDS.has(term) || FUNCTION_CHARS.has(term)

/**
 * 查询里用来匹配的词（去重，不含虚词），汉字另带单字。切不出两字以上的词（单个汉字、单个字母、纯符号、
 * 全是虚词）时是空的，表示直接用整串子串匹配（`substringScore`）。
 */
export function queryTerms(query: string): string[] {
  const words = tokenize(query).filter((t) => !isFunctionWord(t))
  if (!words.some((t) => Array.from(t).length > 1)) return []
  return [...new Set([...words, ...hanChars(query).filter((t) => !isFunctionWord(t))])]
}

export interface RankField {
  text: string
  weight: number
}

export interface RankDoc<T> {
  ref: T
  id: string
  fields: readonly RankField[]
}

/** 一篇文档的加权词频（含单字），与不加权的总词数（长度，另记的单字不算）。索引存的就是这两样。 */
export function termFrequencies(fields: readonly RankField[]): {
  tf: Map<string, number>
  length: number
} {
  const tf = new Map<string, number>()
  let length = 0
  for (const f of fields) {
    const words = tokenize(f.text)
    length += words.length
    for (const t of [...words, ...hanChars(f.text)]) tf.set(t, (tf.get(t) ?? 0) + f.weight)
  }
  return { tf, length }
}

/** 打分用的统计，只含这位读者看得到、且符合过滤的文档。 */
export interface TermStats {
  docs: number
  avgLength: number
  df: ReadonlyMap<string, number>
}

/**
 * 一篇文档的 BM25 分数（k1=1.2，b=0.75，单个汉字减半）。`tf` 与 `length` 按 `termFrequencies` 算；
 * 没有命中任何能单独算命中的词（`isAnchor`）是 0。
 */
export function bm25(
  tf: ReadonlyMap<string, number>,
  length: number,
  terms: readonly string[],
  stats: TermStats,
): number {
  const norm = K1 * (1 - B + (stats.avgLength > 0 ? (B * length) / stats.avgLength : B))
  let score = 0
  let anchored = false
  for (const t of new Set(terms)) {
    const f = tf.get(t) ?? 0
    if (f <= 0) continue
    const anchor = isAnchor(t)
    anchored ||= anchor
    const df = stats.df.get(t) ?? 0
    const idf = Math.log(1 + (stats.docs - df + 0.5) / (df + 0.5))
    score += ((anchor ? 1 : HAN_CHAR_WEIGHT) * idf * f * (K1 + 1)) / (f + norm)
  }
  return anchored ? score : 0
}

/** 整串子串匹配（不区分大小写与全半角）的分数：含这一串的各部分里最大的分量；都不含是 0。 */
export function substringScore(query: string, fields: readonly RankField[]): number {
  const needle = foldText(query).trim()
  if (needle === '') return 0
  return Math.max(0, ...fields.map((f) => (foldText(f.text).includes(needle) ? f.weight : 0)))
}

/** 分数从高到低，同分按标识。 */
export const byScore = (a: { id: string; score: number }, b: { id: string; score: number }) =>
  b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

/**
 * 给一批文档排序，只返回命中的：命中任一个词就算（单个汉字不算）。查询切不出两字以上的词，或按词一条也没有时，
 * 退回整串子串匹配（搜半个英文单词靠它）。
 */
export function rankDocs<T>(
  query: string,
  docs: readonly RankDoc<T>[],
): { ref: T; id: string; score: number }[] {
  const hits = (scoreOf: (doc: RankDoc<T>, index: number) => number) =>
    docs
      .map((d, i) => ({ ref: d.ref, id: d.id, score: scoreOf(d, i) }))
      .filter((h) => h.score > 0)
      .sort(byScore)

  const terms = queryTerms(query)
  if (terms.length > 0) {
    const counted = docs.map((d) => termFrequencies(d.fields))
    const stats: TermStats = {
      docs: docs.length,
      avgLength: counted.reduce((n, c) => n + c.length, 0) / (docs.length || 1),
      df: new Map(terms.map((t) => [t, counted.filter((c) => c.tf.has(t)).length])),
    }
    const found = hits((_, i) => {
      const c = counted[i] as (typeof counted)[number]
      return bm25(c.tf, c.length, terms, stats)
    })
    if (found.length > 0) return found
  }
  return hits((d) => substringScore(query, d.fields))
}
