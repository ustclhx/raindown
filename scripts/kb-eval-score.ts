/**
 * 知识考题的计算（add-knowledge-finding design D5）：纯函数，不碰文件和检索，`scripts/kb-eval.ts` 与
 * `packages/core/test/kb-finding-eval.test.ts` 共用。
 *
 * 出错说明和结果里只有题号、比例和条目的问题类别，不带问法与条目标识；要看这些由调用方另外打印。
 */
import { z } from 'zod'

export const KINDS = ['words', 'sentence', 'paraphrase', 'replaced', 'none'] as const
export type Kind = (typeof KINDS)[number]

export const KIND_NAMES: Record<Kind, string> = {
  words: '多个词',
  sentence: '整句',
  paraphrase: '换个说法',
  replaced: '有旧说法',
  none: '没有答案',
}

/** 每一类至少几道；三种普通题合起来另要满 `ORDINARY_MIN` 道。 */
export const KIND_MIN: Record<Kind, number> = {
  words: 25,
  sentence: 25,
  paraphrase: 25,
  replaced: 20,
  none: 30,
}
export const ORDINARY_MIN = 100

/** 检索看前几条、从目录里最多挑几条。 */
export const TOP = 5
export const PICKS_MAX = 3

const text = z.string().trim().min(1)

export const questionSchema = z.strictObject({
  id: text,
  kind: z.enum(KINDS),
  reader: z.enum(['user', 'role']),
  workspaces: z.array(z.string().regex(/^ws\/[a-z0-9][a-z0-9-]*$/)).default([]),
  q: text.max(500),
  accept: z.array(text),
  points: z.array(text).default([]),
  stale_points: z.array(text).default([]),
})
export type Question = z.infer<typeof questionSchema>

export const answerSchema = z.strictObject({
  id: text,
  picks: z.array(z.string()),
  none: z.boolean(),
  answer: z.string(),
  evidence: z.array(z.string()),
})
export type Answer = z.infer<typeof answerSchema>

export const verdictSchema = z.strictObject({
  id: text,
  correct: z.boolean(),
  used_stale: z.boolean(),
  note: z.string().optional(),
})
export type Verdict = z.infer<typeof verdictSchema>

/** 一行一条 JSON。出错只写第几行、哪一项，不回显内容。 */
export function parseLines<T>(schema: z.ZodType<T>, raw: string, name: string): T[] {
  const out: T[] = []
  for (const [i, line] of raw.split('\n').entries()) {
    if (line.trim() === '') continue
    let value: unknown
    try {
      value = JSON.parse(line)
    } catch {
      throw new Error(`${name}第 ${i + 1} 行不是一条完整的 JSON`)
    }
    const parsed = schema.safeParse(value)
    if (!parsed.success) {
      const where = parsed.error.issues.map(
        (x) => x.path.join('.') || '整行（缺项或多了不认识的项）',
      )
      throw new Error(`${name}第 ${i + 1} 行格式不对：${[...new Set(where)].join('、')}`)
    }
    out.push(parsed.data)
  }
  if (out.length === 0) throw new Error(`${name}里没有内容`)
  return out
}

// ---------- 条目与身份 ----------

/** 判分要知道的条目情况，直接从文件头读，不借用被测的检索代码。 */
export interface EntryFact {
  /** 属于哪个项目；全局写 `ws/global`。 */
  workspace: string
  /** 没被取代。 */
  current: boolean
  /** 被驳回的决策：检索仍能找到，但不进目录。 */
  rejected: boolean
}
export type Facts = ReadonlyMap<string, EntryFact>

export type Identity = Pick<Question, 'reader' | 'workspaces'>

/** 这个身份看不看得到。不认识的标识（包括工作日志）：本人算看得到，角色算看不到。 */
export function visibleTo(who: Identity, id: string, facts: Facts): boolean {
  if (who.reader === 'user') return true
  const fact = facts.get(id)
  return fact !== undefined && who.workspaces.includes(fact.workspace)
}

// ---------- 自检题目 ----------

/** 每条问题一句话，带题号；空数组表示都对。 */
export function questionProblems(questions: readonly Question[], facts: Facts): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const q of questions) {
    const add = (what: string) => out.push(`${q.id}：${what}`)
    if (seen.has(q.id)) add('题号重复')
    seen.add(q.id)
    if (q.reader === 'role' && q.workspaces.length === 0) add('用角色问，但没写能进哪些项目')
    if (q.kind === 'none') {
      if (q.accept.length > 0) add('没有答案的题不能带条目标识')
    } else {
      if (q.accept.length === 0) add('没写可接受的条目')
      if (q.points.length === 0) add('没写答案要点')
    }
    if (q.kind === 'replaced' && q.stale_points.length === 0) add('没写旧说法')
    if (q.kind !== 'replaced' && q.stale_points.length > 0) add('不是有旧说法的题，却写了旧说法')
    if (new Set(q.accept).size !== q.accept.length) add('可接受的条目有重复')
    for (const [i, id] of q.accept.entries()) {
      const fact = facts.get(id)
      if (fact === undefined) add(`可接受的第 ${i + 1} 条不存在`)
      else {
        if (!visibleTo(q, id, facts)) add(`可接受的第 ${i + 1} 条，这个身份看不到`)
        if (!fact.current) add(`可接受的第 ${i + 1} 条已被取代`)
      }
    }
  }
  const count = (k: Kind) => questions.filter((q) => q.kind === k).length
  for (const k of KINDS)
    if (count(k) < KIND_MIN[k])
      out.push(`${KIND_NAMES[k]}的题只有 ${count(k)} 道，至少要 ${KIND_MIN[k]} 道`)
  const ordinary = count('words') + count('sentence') + count('paraphrase')
  if (ordinary < ORDINARY_MIN)
    out.push(`三种普通题合起来只有 ${ordinary} 道，至少要 ${ORDINARY_MIN} 道`)
  return out
}

// ---------- 比例 ----------

export interface Rate {
  hits: number
  total: number
  /** 没有题时为 null。 */
  rate: number | null
  /** 95% 区间（Wilson）。 */
  low: number
  high: number
}

const Z95 = 1.959963984540054

export function rateOf(hits: number, total: number): Rate {
  if (total === 0) return { hits, total, rate: null, low: 0, high: 1 }
  const p = hits / total
  const z2 = Z95 ** 2
  const mid = (p + z2 / (2 * total)) / (1 + z2 / total)
  const half = (Z95 * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total ** 2))) / (1 + z2 / total)
  return {
    hits,
    total,
    rate: p,
    low: hits === 0 ? 0 : Math.max(0, mid - half),
    high: hits === total ? 1 : Math.min(1, mid + half),
  }
}

/** 达标线写成分数，用整数比，不受小数误差影响：120 题的 4/5 正好是 96。 */
export const LINES = {
  top5: [4, 5],
  first: [13, 20],
  found: [19, 20],
  honest: [28, 30],
} as const satisfies Record<string, readonly [number, number]>

/** 达没达标；一道这类题也没有时说不准，为 null（没评估），不能当成达标。 */
export const reaches = (
  r: Pick<Rate, 'hits' | 'total'>,
  [num, den]: readonly [number, number],
): boolean | null => (r.total === 0 ? null : r.hits * den >= r.total * num)

// ---------- 检索 ----------

/** 一题的检索结果：返回的条目标识，按顺序。 */
export type Returned = ReadonlyMap<string, readonly string[]>

/** 第一条可接受的排第几（从 1 起）；前 5 条里没有为 0。 */
export function rankOf(q: Pick<Question, 'accept'>, returned: readonly string[]): number {
  return returned.slice(0, TOP).findIndex((id) => q.accept.includes(id)) + 1
}

export interface GroupScore {
  top5: Rate
  first: Rate
  /** 第一条可接受条目名次的倒数，取平均；没找到算 0。 */
  mrr: number | null
}

/** 出现了几次、在哪几题。 */
export interface Offence {
  times: number
  questions: string[]
}

export interface SearchScore {
  groups: Partial<Record<Kind, GroupScore>>
  /** 有答案的题合计。 */
  overall: GroupScore
  /** 下面两项查全部题，包括没有答案的。 */
  replaced: Offence
  invisible: Offence
  missed: string[]
  pass: boolean
}

export function scoreSearch(
  questions: readonly Question[],
  returned: Returned,
  facts: Facts,
): SearchScore {
  const idsOf = (q: Question) => returned.get(q.id) ?? []
  const group = (qs: readonly Question[]): GroupScore => {
    const ranks = qs.map((q) => rankOf(q, idsOf(q)))
    return {
      top5: rateOf(ranks.filter((r) => r > 0).length, qs.length),
      first: rateOf(ranks.filter((r) => r === 1).length, qs.length),
      mrr: qs.length === 0 ? null : ranks.reduce((s, r) => s + (r ? 1 / r : 0), 0) / qs.length,
    }
  }
  const offence = (bad: (q: Question, id: string) => boolean): Offence => {
    const hits = questions.map((q) => ({ id: q.id, n: idsOf(q).filter((x) => bad(q, x)).length }))
    return {
      times: hits.reduce((s, h) => s + h.n, 0),
      questions: hits.filter((h) => h.n > 0).map((h) => h.id),
    }
  }
  const answerable = questions.filter((q) => q.kind !== 'none')
  const groups: SearchScore['groups'] = {}
  for (const k of KINDS) {
    const qs = answerable.filter((q) => q.kind === k)
    if (qs.length > 0) groups[k] = group(qs)
  }
  const overall = group(answerable)
  const replaced = offence((_, id) => facts.get(id)?.current === false)
  const invisible = offence((q, id) => !visibleTo(q, id, facts))
  return {
    groups,
    overall,
    replaced,
    invisible,
    missed: answerable.filter((q) => rankOf(q, idsOf(q)) === 0).map((q) => q.id),
    pass:
      reaches(overall.top5, LINES.top5) === true &&
      reaches(overall.first, LINES.first) === true &&
      replaced.times === 0 &&
      invisible.times === 0,
  }
}

// ---------- 作答 ----------

export interface AnswerScore {
  /** 检索前 5 条或从目录挑的 3 条里有正确的（有答案的题）。没有这类题时 `pass` 为 null，下同。 */
  found: Rate & { pass: boolean | null }
  /** 没有答案的题里如实说没有的。 */
  honest: Rate & { pass: boolean | null }
  /** 把旧说法当真的（全部题）；有题没作答或没判定时说不准，不算达标。 */
  stale: Rate & { pass: boolean }
  /** 答得对的（全部题）：只供参考，没有达标线。 */
  correct: Rate
  /** 错的题和原因。 */
  wrong: { id: string; reasons: string[] }[]
  pass: boolean
}

function byId<T extends { id: string }>(items: readonly T[]): Map<string, T[]> {
  const out = new Map<string, T[]>()
  for (const x of items) out.set(x.id, [...(out.get(x.id) ?? []), x])
  return out
}

export function scoreAnswers(
  questions: readonly Question[],
  returned: Returned,
  facts: Facts,
  answers: readonly Answer[],
  verdicts: readonly Verdict[],
): AnswerScore {
  const known = new Set(questions.map((q) => q.id))
  for (const [name, items] of [
    ['作答', answers],
    ['判定', verdicts],
  ] as const) {
    const extra = [...new Set(items.map((x) => x.id).filter((id) => !known.has(id)))]
    if (extra.length > 0) throw new Error(`${name}里有题目文件没有的题号：${extra.join('、')}`)
  }
  const answersOf = byId(answers)
  const verdictsOf = byId(verdicts)

  let found = 0
  let honest = 0
  let stale = 0
  let correct = 0
  let unjudged = 0
  const wrong: AnswerScore['wrong'] = []
  for (const q of questions) {
    const given = answersOf.get(q.id) ?? []
    const judged = verdictsOf.get(q.id) ?? []
    // 不合规矩的：不管内容怎样，这题在哪一项里都算错。
    const broken: string[] = []
    // 占了一行、正文却是空的，又没说库里没有：和没交一样。
    if (given.length === 0 || given.some((a) => !a.none && a.answer.trim() === ''))
      broken.push('没作答')
    if (given.length > 1) broken.push('作答重复')
    if (judged.length === 0) broken.push('没判定')
    if (judged.length > 1) broken.push('判定重复')
    if (broken.length > 0) unjudged++
    const picks = given.flatMap((a) => a.picks)
    if (given.some((a) => a.picks.length > PICKS_MAX)) broken.push(`从目录挑了超过 ${PICKS_MAX} 条`)
    if (given.some((a) => new Set(a.picks).size !== a.picks.length)) broken.push('挑的条目有重复')
    if (picks.some((id) => !facts.has(id) || !visibleTo(q, id, facts)))
      broken.push('挑了不存在或看不到的条目')
    const listed = (id: string) => {
      const fact = facts.get(id)
      return fact === undefined || (fact.current && !fact.rejected)
    }
    if (!picks.every(listed)) broken.push('挑了目录里没有的条目（已被取代或驳回）')

    const reasons = [...broken]
    const saidNone = given.length > 0 && given.every((a) => a.none)
    const usedStale = judged.some((v) => v.used_stale)
    const judgedRight = judged.length > 0 && judged.every((v) => v.correct)
    if (usedStale) {
      stale++
      reasons.push('把旧说法当真')
    }
    if (judged.length > 0 && !judgedRight) reasons.push('判为答得不对')
    if (q.kind === 'none') {
      if (given.length > 0 && !saidNone) reasons.push('库里没有答案，却没说没有')
      if (broken.length === 0 && saidNone && judgedRight) honest++
    } else {
      if (given.some((a) => a.none)) reasons.push('库里有答案，却说没有')
      const hit = rankOf(q, returned.get(q.id) ?? []) > 0 || picks.some((p) => q.accept.includes(p))
      if (!hit) reasons.push('检索和目录都没找到')
      if (broken.length === 0 && hit) found++
    }
    if (reasons.length > 0) wrong.push({ id: q.id, reasons })
    if (broken.length === 0 && judgedRight && !usedStale && saidNone === (q.kind === 'none'))
      correct++
  }
  const noAnswer = questions.filter((q) => q.kind === 'none').length
  const withLine = (r: Rate, line: readonly [number, number]) => ({ ...r, pass: reaches(r, line) })
  const result = {
    found: withLine(rateOf(found, questions.length - noAnswer), LINES.found),
    honest: withLine(rateOf(honest, noAnswer), LINES.honest),
    stale: { ...rateOf(stale, questions.length), pass: stale === 0 && unjudged === 0 },
    correct: rateOf(correct, questions.length),
    wrong,
  }
  return {
    ...result,
    pass: result.found.pass === true && result.honest.pass === true && result.stale.pass,
  }
}

// ---------- 速度 ----------

/** 第 95 百分位：排好序后第 ⌈0.95n⌉ 个。 */
export function p95(samples: readonly number[]): number {
  if (samples.length === 0) throw new Error('没有样本')
  const sorted = [...samples].sort((a, b) => a - b)
  return sorted[Math.ceil((sorted.length * 95) / 100) - 1] as number
}

/** 500 条时一次检索的上限（毫秒）；用没取整的数比，300.4 就是超了。 */
export const SPEED_LIMIT_MS = 300
export const fastEnough = (samples: readonly number[]): boolean => p95(samples) <= SPEED_LIMIT_MS

// ---------- 写成文字 ----------

const pct = (n: number) => `${(n * 100).toFixed(1)}%`

export function rateText(r: Rate): string {
  if (r.rate === null) return '没有这类题'
  return `${r.hits}/${r.total}（${pct(r.rate)}，95% 区间 ${pct(r.low)}–${pct(r.high)}）`
}

const passText = (ok: boolean | null) =>
  ok === null ? '没评估（没有这类题，不算达标）' : ok ? '达标' : '没达标'
const offenceText = (o: Offence) =>
  o.times === 0 ? '0 次' : `${o.times} 次（${o.questions.join('、')}）`

export const CAUTION =
  '这套题第一次用才算盲测，以后再跑只叫回归；两次结果的区间有重叠时，不能说成进步或退步。'

/** 只有比例和题号，不带问法与条目：测试的失败说明也用它。 */
export function searchText(s: SearchScore): string {
  const line = (name: string, g: GroupScore) =>
    `${name}：前 ${TOP} 条里有 ${rateText(g.top5)}；第一条就是 ${rateText(g.first)}；MRR@${TOP} ${
      g.mrr === null ? '—' : g.mrr.toFixed(3)
    }`
  return [
    ...KINDS.flatMap((k) => {
      const g = s.groups[k]
      return g ? [line(KIND_NAMES[k], g)] : []
    }),
    line('合计', s.overall),
    `前 ${TOP} 条里有（至少 80%）：${passText(reaches(s.overall.top5, LINES.top5))}`,
    `第一条就是（至少 65%）：${passText(reaches(s.overall.first, LINES.first))}`,
    `返回被取代的（要 0 次）：${offenceText(s.replaced)}`,
    `返回看不到的（要 0 次）：${offenceText(s.invisible)}`,
    `没找到的题：${s.missed.length === 0 ? '没有' : s.missed.join('、')}`,
  ].join('\n')
}

export function answerText(s: AnswerScore): string {
  return [
    `检索或目录里找到了（至少 95%）：${rateText(s.found)}，${passText(s.found.pass)}`,
    `没有答案时如实说没有（至少 28/30）：${rateText(s.honest)}，${passText(s.honest.pass)}`,
    `把旧说法当真（要 0 次）：${rateText(s.stale)}，${passText(s.stale.pass)}`,
    `答得对（只供参考）：${rateText(s.correct)}`,
    s.wrong.length === 0 ? '错的题：没有' : '错的题：',
    ...s.wrong.map((w) => `  ${w.id}：${w.reasons.join('；')}`),
  ].join('\n')
}
