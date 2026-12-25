import type { OutcomeFixed, OutcomeJudged, OutcomeTallied } from '../ledger/outcome-events.ts'
import type { OutcomeSummaryView, OutcomesShowData } from '../ledger/outcome-protocol.ts'
import type { CutReason } from './cut.ts'
import type { Fixability, UnfixableReason } from './fixability.ts'
import { PENDING_OUTCOMES_MAX } from './fixability.ts'
import { type MissingDayReason, windowTallies } from './judge.ts'
import { type Measure, observeWindow, targetBasisPoints } from './measure.ts'
import { outcomeView } from './view.ts'

/**
 * 成效的人话（add-decision-outcomes design D3、D4、D6、D8）：原因码到说法只有这一张表。网页、命令行、收件箱、
 * 日报、文档的示例句都由这里生成。写给不懂技术的人：不出现原因码和英文键。
 *
 * 时刻按传入的时区名显示，不依赖机器时区。
 */

// ---------- 日期、时刻、比例 ----------

/** `2026-12-22` → `12 月 22 日`。 */
export function dateWords(date: string): string {
  const [, m, d] = date.split('-')
  return `${Number(m)} 月 ${Number(d)} 日`
}

const cached = (make: (timeZone: string) => Intl.DateTimeFormat) => {
  const seen = new Map<string, Intl.DateTimeFormat>()
  return (timeZone: string) => {
    let f = seen.get(timeZone)
    if (!f) {
      f = make(timeZone)
      seen.set(timeZone, f)
    }
    return f
  }
}
const clockFormat = cached(
  (timeZone) =>
    new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }),
)
const dayFormat = cached(
  (timeZone) =>
    new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }),
)

/** 某个时刻在这个时区的当地日期 `YYYY-MM-DD`。 */
export const localDateIn = (ms: number, timeZone: string): string => dayFormat(timeZone).format(ms)

/** 某个时刻在这个时区的钟点 `HH:MM`；`date` 给出时，次日 0 点写成 `24:00`。 */
export function clockWords(ms: number, timeZone: string, date?: string): string {
  if (date !== undefined && localDateIn(ms, timeZone) > date) {
    const t = clockFormat(timeZone).format(ms)
    if (t === '00:00') return '24:00'
  }
  return clockFormat(timeZone).format(ms)
}

/** 万分数 → 百分数的写法：整十的写一位小数（300 → 3.0），否则两位（202 → 2.02）。 */
export const ratioWords = (bp: number): string =>
  bp % 10 === 0 ? (bp / 100).toFixed(1) : (bp / 100).toFixed(2)

/** 目标、基线按写法显示（2 → 2，0.29 → 0.29）。 */
export function percentWords(percent: number): string {
  const bp = targetBasisPoints(percent)
  const whole = Math.floor(bp / 100)
  const frac = bp % 100
  if (frac === 0) return `${whole}`
  return `${whole}.${String(frac).padStart(2, '0').replace(/0$/, '')}`
}

// ---------- 度量一句话 ----------

export const OP_WORDS = { gt: '大于', gte: '不小于', lt: '小于', lte: '不大于' } as const

/** 一份度量写成一句话。`sourceName` 是数据源的显示名（数据源已删、取不到时用标识）；`kind` 是采集方式（探测的数值是用时）。 */
export function measureSentence(o: {
  title: string
  sourceName: string
  kind: 'probe' | 'push'
  measure: Measure
  judge_on: string
}): string {
  return `${o.title}：${measureBody(o)}`
}

/** 度量那句去掉开头的"标题："（已经单独写了标题的地方用：成效页、决策条目页、审知识修改页）。 */
export function measureBody(o: {
  sourceName: string
  kind: 'probe' | 'push'
  measure: Measure
  judge_on: string
}): string {
  const m = o.measure
  // 名字以英文或数字结尾时（取不到显示名、用标识的时候常见）和后面的中文之间留一个空格。
  const name = /[A-Za-z0-9]$/.test(o.sourceName) ? `${o.sourceName} ` : o.sourceName
  const who = m.subject === undefined ? name : `${o.sourceName}（对象 ${m.subject}）`
  let what: string
  if (m.metric === 'fail_rate' || m.threshold === undefined) {
    what = `${who}的失败比例`
  } else {
    const t = m.threshold
    const field =
      t.field === 'value'
        ? o.kind === 'probe'
          ? '用时'
          : '数值'
        : `"${t.field.slice('fields.'.length)}"这一项`
    const unit = t.field === 'value' && o.kind === 'probe' ? ' 毫秒' : ' '
    what = `${who}里${field}${OP_WORDS[t.op]} ${t.value}${unit}的比例`
  }
  return `${what}不超过 ${percentWords(m.target)}%（原来约 ${percentWords(m.baseline)}%）。${windowWords(o.judge_on, m)}`
}

/** "观察 12 月 22 日这一天，至少 100 次。" */
export function windowWords(
  judgeOn: string,
  m: Pick<Measure, 'observe_days' | 'min_samples'>,
): string {
  const w = observeWindow(judgeOn, m.observe_days)
  const span =
    m.observe_days === 1
      ? `${dateWords(w.first)}（1 天）`
      : `${dateWords(w.first)}到 ${dateWords(w.last)}（${m.observe_days} 天）`
  return `观察 ${span}，至少 ${m.min_samples} 次。`
}

/** "下次判定：12 月 23 日 08:30" `reportTime` 是算日报的钟点 `HH:MM`。 */
export const nextJudgeWords = (judgeOn: string, reportTime: string): string =>
  `下次判定：${dateWords(judgeOn)} ${reportTime}`

/** "12 月 21 日 08:30 生效，最早第二天开始观察"：已批准、还没到下一次扫描的决策。 */
export const fixWhenWords = (nextBatchDate: string, reportTime: string): string =>
  `${dateWords(nextBatchDate)} ${reportTime} 生效，最早第二天开始观察`

/** 刚保存的决策，它的成效目标现在怎样：等生效、没能生效（`words` 是原因与改法）、已在观察、已经判过、还没批准、读不到。 */
export type SavedMeasureState =
  | { state: 'to_fix'; date: string; time: string; judge_on: string }
  | { state: 'unfixable'; words: string }
  | { state: 'pending'; judge_on: string }
  | { state: 'judged' | 'not_approved' | 'unknown' }

/** 本人保存一条写了成效目标的决策之后的一句：决策已经保存，成效目标另有开始检查的时间。 */
export function savedMeasureWords(s: SavedMeasureState): string {
  const saved = '决策已保存。'
  switch (s.state) {
    case 'to_fix':
      return `${saved}成效目标会在 ${dateWords(s.date)} ${s.time} 算日报时生效，最早第二天开始观察，${dateWords(s.judge_on)}判定。`
    case 'unfixable':
      return `${saved}成效目标现在还不能生效：${s.words}`
    case 'pending':
      return `${saved}成效目标已经在观察，${dateWords(s.judge_on)}判定。`
    case 'judged':
      return `${saved}这份成效目标已经判定过，不会再检查；要重新观察，请改一个新的判定日。`
    case 'not_approved':
      return `${saved}成效目标要等决策的状态改成“已批准”，才会开始检查。`
    case 'unknown':
      return `${saved}现在查不出成效目标什么时候开始检查，请稍后到项目页的“成效”里看。`
  }
}

/** 项目页的空状态。 */
export const NO_OUTCOMES_TEXT =
  '还没有成效记录。给已批准的决策写上成效目标，下一次算日报时生效，最早第二天开始观察。'

// ---------- 每天的原因 ----------

/** 每天不完整的原因（D4），与没有记录的那一天。 */
export const DAY_REASON_WORDS: Readonly<Record<MissingDayReason, string>> = {
  timezone_changed: '中枢所在的时区变了',
  source_missing: '数据源被删了或换了',
  source_changed: '数据源的采集方式、探测地址或探测条件改过',
  not_covered: '统计时已经拿不到这一天的全部数据',
  no_samples: '这一天没有可用数据',
  gap: '有一段时间没有可用数据',
  not_tallied: '这一天没统计到',
}

export const dayReasonWords = (reason: MissingDayReason): string => DAY_REASON_WORDS[reason]

/**
 * 一段没有数据的时间："14:00 到 16:00 没有可用数据"。一直缺到这天结束、而这天有过数据（`hasData`）时，空档的
 * 起点就是最后一次有数据的时刻，写成"最后一次有数据是 00:00，之后到 24:00 没有可用数据"：只在 0 点来过一次的
 * 那天，不能读成全天没有。日报的数据源一节也用这一句（`what` 换成"没有数据"）。
 */
export const spanWords = (o: {
  from: string
  to: string
  hasData: boolean
  what: string
}): string =>
  o.hasData && o.to === '24:00'
    ? `最后一次有数据是 ${o.from}，之后到 24:00 ${o.what}`
    : `${o.from} 到 ${o.to} ${o.what}`

const gapWords = (
  g: { from: string; to: string },
  timeZone: string,
  date: string,
  hasData: boolean,
): string => {
  try {
    return spanWords({
      from: clockWords(Date.parse(g.from), timeZone, date),
      to: clockWords(Date.parse(g.to), timeZone, date),
      hasData,
      what: '没有可用数据',
    })
  } catch (error) {
    // 账本恢复到时区库不同的机器时，不能拿当前时区猜测历史钟点。
    if (!(error instanceof RangeError)) throw error
    const utc = (iso: string) => new Date(iso).toISOString().slice(0, 16).replace('T', ' ')
    return `（原时区不可用），世界时 ${utc(g.from)} 到 ${utc(g.to)} 没有可用数据`
  }
}

/**
 * 一天缺什么："12 月 22 日 14:00 到 16:00 没有可用数据"。空档有记下的时段时逐段写出。
 *
 * 一次有效的都没有时，空档就是整天，只说一次"这一天没有可用数据"。数据已经拿不全的那天，有几次算数的可能没拿来
 * 找空档（见 `tallyDay`），时段会和次数对不上，也不写。
 */
export function dayWords(
  date: string,
  day: {
    reasons: readonly MissingDayReason[]
    gaps: readonly { from: string; to: string }[]
    counted: number
  },
  timeZone: string,
): string {
  const { reasons, gaps, counted } = day
  const parts = reasons.flatMap((r) => {
    if (r !== 'gap') return [DAY_REASON_WORDS[r]]
    if (reasons.includes('no_samples') || (counted > 0 && reasons.includes('not_covered')))
      return []
    return gaps.length > 0
      ? gaps.map((g) => gapWords(g, timeZone, date, counted > 0))
      : [DAY_REASON_WORDS.gap]
  })
  const text = parts.join('，')
  return `${dateWords(date)}${/^[0-9]/.test(text) ? ' ' : ''}${text}`
}

// ---------- 截断 ----------

/** 截断原因（D6）：说法与改法。 */
export const CUT_REASON_WORDS: Readonly<Record<CutReason, { what: string; fix: string }>> = {
  measure_changed: {
    what: '观察期中途改了目标',
    // 截断与新写法在同一批里处理：看到这句时新的那份已经生效，或已列在"没能生效"里。
    fix: '改后的目标另算一份，到项目页的“成效”里看。',
  },
  decision_withdrawn: {
    what: '决策已撤回',
    fix: '如果还要查效果，请把决策改回已批准，并改一个新的判定日。',
  },
  decision_removed: {
    what: '决策已删掉或移到了别的项目',
    fix: '如果还要查效果，请在项目里重新写这条决策和成效目标。',
  },
}

/** 判未达标时接着说的一句（成效页结论下面、收件箱正文）。 */
export const MISSED_NEXT_TEXT = '要不要调整做法、改目标或撤回这条决策，由你决定。'

/** 到期判证据不足时接着说的一句（成效页结论下面、收件箱正文）。 */
export const INSUFFICIENT_NEXT_TEXT =
  '这不代表没做到，也不能算做到。确认数据正常后，在决策里改一个新的判定日，就会重新观察。'

// ---------- 结论 ----------

/**
 * 结论一句话（D8）："未达标：实测 3.0%（100 次里 3 次），目标不超过 2%。"
 * 证据不足时逐天写缺什么、条数不够时写有多少要多少；截断时写截断原因。
 * 实测比例按万分数向上取整（不会把超标的写成正好达标），说明文档里讲，句子里不写。
 */
export function verdictSentence(
  fixed: OutcomeFixed,
  tallies: readonly OutcomeTallied[],
  judged: OutcomeJudged,
): string {
  if (judged.cut !== undefined) {
    return `证据不足：${CUT_REASON_WORDS[judged.cut].what}，这份记录已停止，不会再判。`
  }
  if (judged.verdict === 'insufficient') {
    const byDate = windowTallies(fixed, tallies)
    const parts = (judged.missing?.days ?? []).map((d) =>
      dayWords(
        d.date,
        { gaps: [], counted: 0, ...byDate.get(d.date), reasons: d.reasons },
        fixed.timezone,
      ),
    )
    const s = judged.missing?.samples
    if (s) parts.push(`只有 ${s.have} 次，至少要 ${s.need} 次`)
    return `证据不足：${parts.join('；')}，无法判断是否达标。`
  }
  const v = outcomeView(fixed, tallies, judged)
  const ratio = v.ratio_bp === null ? '' : `实测 ${ratioWords(v.ratio_bp)}%`
  return `${judged.verdict === 'met' ? '达标' : '未达标'}：${ratio}（${v.counted} 次里 ${v.bad} 次），目标不超过 ${percentWords(fixed.measure.target)}%。`
}

/** 结论的小标。 */
export const VERDICT_LABEL = { met: '达标', missed: '未达标', insufficient: '证据不足' } as const

/** 进度的两半："已统计 0/1 天"，有不完整的天时另有"已有 1 天数据不全，到期会判证据不足"（没有为 null）。 */
export function progressParts(
  fixed: OutcomeFixed,
  tallies: readonly OutcomeTallied[],
): { head: string; warn: string | null } {
  const days = [...windowTallies(fixed, tallies).values()]
  const bad = days.filter((t) => !t.complete).length
  return {
    head: `已统计 ${days.length}/${fixed.measure.observe_days} 天`,
    warn: bad > 0 ? `已有 ${bad} 天数据不全，到期会判证据不足` : null,
  }
}

/** 项目页的进度一句："已统计 0/1 天"，有不完整的天时再加一句。 */
export function progressWords(fixed: OutcomeFixed, tallies: readonly OutcomeTallied[]): string {
  const p = progressParts(fixed, tallies)
  return p.warn === null ? p.head : `${p.head}；${p.warn}`
}

/**
 * 角色读决策时带的那句话（D8 `kb_get`）：固定模板，只有日期、次数与比例，
 * 不带定下时的旧标题、数据源、对象、字段等配置名。
 */
export function roleOutcomeSentence(
  fixed: OutcomeFixed,
  tallies: readonly OutcomeTallied[],
  judged: OutcomeJudged | null,
): string {
  if (judged === null) {
    const w = observeWindow(fixed.judge_on, fixed.measure.observe_days)
    const span =
      w.first === w.last ? dateWords(w.first) : `${dateWords(w.first)}到 ${dateWords(w.last)}`
    return `观察中：观察 ${span}，${dateWords(fixed.judge_on)}判定。`
  }
  return verdictSentence(fixed, tallies, judged)
}

// ---------- 没能生效 ----------

/**
 * 没能生效的原因（D3）：说法与改法写成一句话。`measure.source` 是成效目标写的数据源标识；数据源还在、
 * 读得出时 `sourceName` 是它的显示名（句子里写显示名），`everyMinutes` 是探测间隔（只有探测次数凑不够时用到）。
 */
export function unfixableWords(
  u: Extract<Fixability, { kind: 'unfixable' }>,
  o: {
    measure: Pick<Measure, 'source' | 'observe_days' | 'min_samples'>
    everyMinutes: number | null
    sourceName?: string | null
  },
): string {
  const id = o.measure.source
  const name = o.sourceName ?? id
  const words: Record<UnfixableReason, () => string> = {
    source_missing: () =>
      `数据源 ${id} 不存在；请先建好这个数据源，或改用这个项目里已有的内部数据源`,
    source_invalid: () => `数据源 ${id} 的设置读不出来；请先检查并修好这个数据源的设置`,
    source_other_workspace: () => `数据源 ${name} 属于别的项目；请改用这个项目里的内部数据源`,
    source_external: () =>
      `数据源 ${name} 是外部数据源，不能用来判成效；请改用这个项目里的内部数据源`,
    no_interval: () =>
      `数据源 ${name} 没填“正常多久收到一次”，没法判断数据是否缺漏；请到这个数据源的设置里补上`,
    field_unsupported: () =>
      '探测类数据源不能按对象或额外字段统计；请去掉对象，改按失败比例或用时来判',
    samples_unreachable: () =>
      !u.max_runs || o.everyMinutes === null
        ? '无法确定观察期内能探测多少次，请先核对探测计划'
        : `每 ${o.everyMinutes} 分钟探测一次，${o.measure.observe_days} 天最多 ${u.max_runs} 次，凑不够 ${o.measure.min_samples} 次；请增加观察天数、缩短探测间隔，或调小最少次数`,
    window_started: () =>
      `最早从生效后的第二天开始观察（下一次算日报时生效）；请把判定日改到${u.earliest_judge_on ? ` ${dateWords(u.earliest_judge_on)}` : '更晚的日期'}或以后`,
    too_many: () =>
      `所有项目合计已有 ${PENDING_OUTCOMES_MAX} 项在观察，到上限了；等有一项判完或撤回，下一次算日报时会再试一次`,
  }
  return words[u.reason]()
}

/** 中途截断的那一天的叫法：那天停止检查，原来的判定日不再作数。 */
export const CUT_ON_LABEL = '停止检查'

/** 列表里的状态小标：观察中，或已判的结论（截断的写明原因）。 */
function stateLabel(o: OutcomeSummaryView): string {
  if (o.verdict === undefined) return '观察中'
  const label = VERDICT_LABEL[o.verdict]
  if (o.cut !== undefined) return `${label}（${CUT_REASON_WORDS[o.cut].what}）`
  return o.late ? `${label}（补判）` : label
}

export const EMPTY_LIST_TEXT =
  '没有符合条件的成效记录。若用了 --workspace 或 --state，请核对项目和状态，或去掉筛选再看全部。若全部项目都没有记录，请给已批准的决策写上成效目标，会在下一次算日报时生效，最早第二天开始观察。'

export function outcomeListWords(o: OutcomeSummaryView): string {
  const when =
    o.cut !== undefined && o.judged_on !== undefined
      ? `${dateWords(o.judged_on)}${CUT_ON_LABEL}`
      : `判定日 ${dateWords(o.judge_on)}`
  return `${o.id}（${o.workspace}，${stateLabel(o)}）\n  ${o.measure}\n  ${when}，${o.summary}`
}

/** 一天或合计的次数："有效 1440 次，其中异常 7 次"，没测成大于 0 才写。 */
export function countWords(c: { counted: number; bad: number; unknown: number }): string {
  return `有效 ${c.counted} 次，其中异常 ${c.bad} 次${c.unknown > 0 ? `，没测成 ${c.unknown} 次` : ''}`
}

/** 说明里去掉开头的日期（逐天一行由日期打头时用）。 */
export const withoutDate = (note: string, date: string): string => {
  const head = dateWords(date)
  return note.startsWith(head) ? note.slice(head.length).trimStart() : note
}

/** 中途停止后没到的那几天。 */
export const STOPPED_DAY_TEXT = '已停止，没有统计'

/** 逐天一行：日期打头。 */
function dayLine(d: OutcomesShowData['days'][number], stopped: boolean): string {
  const head = `  ${dateWords(d.date)}：`
  if (!d.recorded) {
    if (stopped) return `${head}${STOPPED_DAY_TEXT}`
    return d.note ? `${head}${withoutDate(d.note, d.date)}` : `${head}尚未统计`
  }
  return d.complete
    ? `${head}${countWords(d)}`
    : `${head}数据不全，${withoutDate(d.note ?? '', d.date)}；${countWords(d)}`
}

/** 合计的小标题：判出达标或未达标是"合计"，观察中是"到目前的合计"，证据不足是"合计（不足以判定）"。 */
export function totalsLabel(o: Pick<OutcomesShowData, 'state' | 'verdict'>): string {
  if (o.state === 'pending') return '到目前的合计'
  return o.verdict === 'insufficient' ? '合计（不足以判定）' : '合计'
}

/** 生效、判定的日期一句（命令行）：观察中写判定日；按期判的写哪天判；补判写原定和实际；中途停止写哪天停。 */
function datesWords(o: OutcomesShowData): string {
  const fixed = `${dateWords(o.fixed_on)}生效`
  if (o.judged_on === undefined) return `${fixed}，判定日 ${dateWords(o.judge_on)}`
  if (o.cut !== undefined) return `${fixed}，${dateWords(o.judged_on)}${CUT_ON_LABEL}`
  if (o.late) return `${fixed}，原定 ${dateWords(o.judge_on)}判定，${dateWords(o.judged_on)}补判`
  return `${fixed}，${dateWords(o.judged_on)}判定`
}

export function outcomeDetailWords(o: OutcomesShowData): string {
  const stopped = o.cut !== undefined
  return [
    o.state === 'pending' ? `观察中：${o.summary}` : o.summary,
    o.measure,
    `${o.id}（${o.workspace}）${datesWords(o)}。`,
    // 一天都没统计时不列合计：占位的 0 不是测出来的。
    ...(o.days.some((d) => d.recorded)
      ? [`${totalsLabel(o)}：${countWords(o)}${o.ratio === null ? '' : `，实测比例 ${o.ratio}`}。`]
      : []),
    '每天统计：',
    ...o.days.map((d) => dayLine(d, stopped)),
    ...(o.tasks.length > 0
      ? [`相关任务：${o.tasks.join('、')}${o.tasks_truncated ? '（只列了前 20 张）' : ''}`]
      : []),
  ].join('\n')
}
