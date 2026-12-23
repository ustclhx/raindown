import type { OutcomeFixed, OutcomeJudged, OutcomeTallied } from '../ledger/outcome-events.ts'
import type { OutcomeSummaryView, OutcomesShowData } from '../ledger/outcome-protocol.ts'
import type { CutReason } from './cut.ts'
import type { Fixability, UnfixableReason } from './fixability.ts'
import { PENDING_OUTCOMES_MAX } from './fixability.ts'
import { type MissingDayReason, windowTallies } from './judge.ts'
import { BASIS_POINTS, type Measure, observeWindow, targetBasisPoints } from './measure.ts'
import { MEASURE_SOURCE_MESSAGE } from './source-check.ts'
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
  return `${what}不超过 ${percentWords(m.target)}%（现在约 ${percentWords(m.baseline)}%）。${windowWords(o.judge_on, m)}`
}

/** "观察 12 月 22 日这一天，至少 100 次。" */
export function windowWords(
  judgeOn: string,
  m: Pick<Measure, 'observe_days' | 'min_samples'>,
): string {
  const w = observeWindow(judgeOn, m.observe_days)
  const span =
    m.observe_days === 1
      ? `${dateWords(w.first)}这一天`
      : `${dateWords(w.first)}到 ${dateWords(w.last)}这 ${m.observe_days} 天`
  return `观察 ${span}，至少 ${m.min_samples} 次。`
}

/** "下次判定：12 月 23 日 08:30。" `reportTime` 是算日报的钟点 `HH:MM`。 */
export const nextJudgeWords = (judgeOn: string, reportTime: string): string =>
  `下次判定：${dateWords(judgeOn)} ${reportTime}。`

/** "12 月 21 日 08:30 定下口径"：已批准、还没到下一次扫描的决策。 */
export const fixWhenWords = (nextBatchDate: string, reportTime: string): string =>
  `${dateWords(nextBatchDate)} ${reportTime} 定下口径`

/** 项目页的空状态。 */
export const NO_OUTCOMES_TEXT = '还没有在测的度量。给决策写上度量，下一次算日报时定下。'

// ---------- 每天的原因 ----------

/** 每天不完整的原因（D4），与没有记录的那一天。 */
export const DAY_REASON_WORDS: Readonly<Record<MissingDayReason, string>> = {
  timezone_changed: '中枢所在的时区变了',
  source_missing: '数据源被删了或换了',
  source_changed: '数据源的采集方式或探测的地址、期望改过',
  not_covered: '统计时已经拿不到这一天的全部数据',
  no_samples: '这一天没有可用于判定的数据',
  gap: '有一段时间没有有效数据',
  not_tallied: '这一天没统计到',
}

export const dayReasonWords = (reason: MissingDayReason): string => DAY_REASON_WORDS[reason]

/** 一段空档："14:00 到 16:00 没有有效数据"。 */
export const gapWords = (
  g: { from: string; to: string },
  timeZone: string,
  date: string,
): string => {
  try {
    return `${clockWords(Date.parse(g.from), timeZone, date)} 到 ${clockWords(Date.parse(g.to), timeZone, date)} 没有有效数据`
  } catch (error) {
    // 账本恢复到时区库不同的机器时，不能拿当前时区猜测历史钟点。
    if (!(error instanceof RangeError)) throw error
    const utc = (iso: string) => new Date(iso).toISOString().slice(0, 16).replace('T', ' ')
    return `（原时区不可用），世界时 ${utc(g.from)} 到 ${utc(g.to)} 没有有效数据`
  }
}

/** 一天缺什么："12 月 22 日 14:00 到 16:00 没有有效数据"。空档有记下的时段时逐段写出。 */
export function dayWords(
  date: string,
  reasons: readonly MissingDayReason[],
  gaps: readonly { from: string; to: string }[],
  timeZone: string,
): string {
  const parts = reasons.flatMap((r) =>
    r === 'gap' && gaps.length > 0
      ? gaps.map((g) => gapWords(g, timeZone, date))
      : [DAY_REASON_WORDS[r]],
  )
  const text = parts.join('，')
  return `${dateWords(date)}${/^[0-9]/.test(text) ? ' ' : ''}${text}`
}

// ---------- 截断 ----------

/** 截断原因（D6）：说法与改法。 */
export const CUT_REASON_WORDS: Readonly<Record<CutReason, { what: string; fix: string }>> = {
  measure_changed: {
    what: '观察期中途改了度量',
    fix: '新的写法会在下一次算日报时重新定下，观察期从那以后开始',
  },
  decision_withdrawn: {
    what: '决策已撤回',
    fix: '如果还要检查效果，请把决策改回已批准，并写一个新的判定日',
  },
  decision_removed: {
    what: '决策被删掉或移到了别的项目',
    fix: '如果还要检查效果，请在项目里重新写这条决策和度量',
  },
}

// ---------- 结论 ----------

/**
 * 结论一句话（D8）："未达标：坏的比例 3.0%（100 次里 3 次），目标不超过 2%。"
 * 证据不足时逐天写缺什么、条数不够时写有多少要多少；截断时写截断原因。
 */
export function verdictSentence(
  fixed: OutcomeFixed,
  tallies: readonly OutcomeTallied[],
  judged: OutcomeJudged,
): string {
  if (judged.cut !== undefined) {
    return `证据不足：${CUT_REASON_WORDS[judged.cut].what}，原来那份到此为止。`
  }
  if (judged.verdict === 'insufficient') {
    const byDate = windowTallies(fixed, tallies)
    const parts = (judged.missing?.days ?? []).map((d) =>
      dayWords(d.date, d.reasons, byDate.get(d.date)?.gaps ?? [], fixed.timezone),
    )
    const s = judged.missing?.samples
    if (s) parts.push(`只有 ${s.have} 次，至少要 ${s.need} 次`)
    return `证据不足：${parts.join('；')}。`
  }
  const v = outcomeView(fixed, tallies, judged)
  const note =
    v.counted && (v.bad * BASIS_POINTS) % v.counted !== 0 ? '，比例向上取到小数点后两位' : ''
  const ratio = v.ratio_bp === null ? '' : `坏的比例 ${ratioWords(v.ratio_bp)}%`
  return `${judged.verdict === 'met' ? '达标' : '未达标'}：${ratio}（${v.counted} 次里 ${v.bad} 次${note}），目标不超过 ${percentWords(fixed.measure.target)}%。`
}

/** 结论的小标。 */
export const VERDICT_LABEL = { met: '达标', missed: '未达标', insufficient: '证据不足' } as const

/** 项目页的进度："已记下 0/1 天"，有不完整的天时再加一句。 */
export function progressWords(fixed: OutcomeFixed, tallies: readonly OutcomeTallied[]): string {
  const days = [...windowTallies(fixed, tallies).values()]
  const head = `已记下 ${days.length}/${fixed.measure.observe_days} 天`
  const bad = days.filter((t) => !t.complete).length
  return bad > 0 ? `${head}；已有 ${bad} 天数据不全，到期会判证据不足` : head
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
    return `在测：观察 ${span}，${dateWords(fixed.judge_on)}判定。`
  }
  return verdictSentence(fixed, tallies, judged)
}

// ---------- 不能定下 ----------

/**
 * 不能定下的原因（D3）：说法与改法写成一句话。`sourceId` 是度量写的数据源标识，
 * `everyMinutes` 是探测间隔（只有探测次数凑不够时用到）。
 */
export function unfixableWords(
  u: Extract<Fixability, { kind: 'unfixable' }>,
  o: {
    measure: Pick<Measure, 'source' | 'observe_days' | 'min_samples'>
    everyMinutes: number | null
  },
): string {
  const words: Record<UnfixableReason, () => string> = {
    source_missing: () =>
      `数据源 ${o.measure.source} 不存在；请先建好这个数据源，或改用这个项目里已有的内部数据源`,
    source_invalid: () => `数据源 ${o.measure.source} 的设置读不出来；请先改好它的设置`,
    source_other_workspace: () => `数据源不在这个项目里；${MEASURE_SOURCE_MESSAGE}`,
    source_external: () => `${MEASURE_SOURCE_MESSAGE}；请改用这个项目里的内部数据源`,
    no_interval: () =>
      '这个数据源没登记多久推一次，没法判断哪天数据是完整的；请给这个数据源写上推送间隔',
    field_unsupported: () => '探测不分对象，数值只能选用时；请去掉对象，或改成比较用时',
    samples_unreachable: () =>
      !u.max_runs || o.everyMinutes === null
        ? '无法确定观察期内能探测多少次，请先核对探测计划'
        : `每 ${o.everyMinutes} 分钟探测一次，${o.measure.observe_days} 天最多 ${u.max_runs} 次，凑不够 ${o.measure.min_samples} 次；请加长观察期或调小最少次数`,
    window_started: () =>
      `观察期最早从定下的第二天开始；请把判定日改到${u.earliest_judge_on ? ` ${dateWords(u.earliest_judge_on)}` : '更晚的日期'}或以后`,
    too_many: () => `在测的度量已有 ${PENDING_OUTCOMES_MAX} 项，等有判完的再定`,
  }
  return words[u.reason]()
}

/** 中途截断的那一天的叫法：那天停止检查，原来的判定日不再作数。 */
export const CUT_ON_LABEL = '停止检查'

/** 列表里的状态小标：在测，或已判的结论（截断的写明原因）。 */
function stateLabel(o: OutcomeSummaryView): string {
  if (o.verdict === undefined) return '在测'
  const label = VERDICT_LABEL[o.verdict]
  if (o.cut !== undefined) return `${label}（${CUT_REASON_WORDS[o.cut].what}）`
  return o.late ? `${label}（补判）` : label
}

export const EMPTY_LIST_TEXT =
  '没有符合条件的成效记录。若用了 --workspace 或 --state，请核对项目和状态，或去掉筛选再看全部。若全部项目都没有记录，请给已批准的决策写上度量，下一次算日报时定下。'

export function outcomeListWords(o: OutcomeSummaryView): string {
  const when =
    o.cut !== undefined && o.judged_on !== undefined
      ? `${dateWords(o.judged_on)}${CUT_ON_LABEL}`
      : `判定日 ${dateWords(o.judge_on)}`
  return `${o.id}（${o.workspace}，${stateLabel(o)}）\n  ${o.measure}\n  ${when}，${o.summary}`
}

/** 逐天一行。 */
function dayLine(d: OutcomesShowData['days'][number]): string {
  const head = `  ${dateWords(d.date)}：`
  if (!d.recorded) return d.note ? `  ${d.note}` : `${head}还没记下`
  const counts = `算数 ${d.counted} 次，坏 ${d.bad} 次，没测成 ${d.unknown} 次`
  return d.complete ? `${head}${counts}` : `  ${d.note}；${counts}（数据不全）`
}

export function outcomeDetailWords(o: OutcomesShowData): string {
  return [
    o.state === 'pending' ? `在测：${o.summary}` : o.summary,
    o.measure,
    `${o.id}（${o.workspace}）定下于 ${dateWords(o.fixed_on)}，${
      o.cut !== undefined && o.judged_on !== undefined
        ? `${dateWords(o.judged_on)}${CUT_ON_LABEL}`
        : `判定日 ${dateWords(o.judge_on)}${
            o.judged_on === undefined ? '' : `，${dateWords(o.judged_on)}判出`
          }${o.late ? '（补判）' : ''}`
    }。`,
    // 一天都没记下时不列合计：占位的 0 不是测出来的。
    ...(o.days.some((d) => d.recorded)
      ? [
          `合计：算数 ${o.counted} 次，坏 ${o.bad} 次，没测成 ${o.unknown} 次${
            o.ratio === null ? '' : `，坏的比例 ${o.ratio}`
          }。`,
        ]
      : []),
    '观察期每一天：',
    ...o.days.map(dayLine),
    ...(o.tasks.length > 0
      ? [`相关任务：${o.tasks.join('、')}${o.tasks_truncated ? '（只列了前 20 张）' : ''}`]
      : []),
  ].join('\n')
}
