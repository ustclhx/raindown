import { createHash, randomBytes } from 'node:crypto'
import {
  type CurrentDecision,
  canonicalJson,
  cutOutcome,
  cutReason,
  type DataSource,
  type DayTally,
  type DecisionWithMeasure,
  entryIdToPath,
  type Fixability,
  fixability,
  type HeadSnapshot,
  INBOX_BODY_MAX,
  INBOX_TITLE_MAX,
  INSUFFICIENT_NEXT_TEXT,
  judgeOutcome,
  type listSources,
  type Measure,
  type MeasureField,
  MISSED_NEXT_TEXT,
  measureDigest,
  measureWidenMs,
  type OutcomeFixed,
  type OutcomeJudged,
  type OutcomeSourceRead,
  type OutcomeTallied,
  observeWindow,
  outcomeView,
  parseLedgerEventDraft,
  type ReportOutcomeRow,
  type SourceListEntry,
  talliedOf,
  tallyDay,
  unfixableWords,
  verdictSentence,
  widenRange,
} from '@raindown/core'
import type { ObservationsStore } from '../data/observations.ts'
import { localAt, localDate, startOfLocalDay } from '../inbox/cadence.ts'
import { inboxItemCreated } from '../inbox/item.ts'
import type { EventInput, LedgerStore, OutcomeRecord } from '../ledger/store.ts'
import type { HubLogger } from '../server/maintenance.ts'

/**
 * 决策成效在日报那一批里（add-decision-outcomes design D3–D6、D8；tasks 第 5 节）。
 *
 * - `prepareOutcomes`（异步）：整批开始时取一次实际时间，读全部要读的东西——`brain` 当前提交（与巡检同一份快照）、
 *   数据源文件、在测度量观察期里已结束未记的每一天的采样（按天算好计数）、探测类观察期里的计划次数。
 *   每读一份采样让出一次，不长时间占住中枢。
 * - `composeOutcomes`（同步）：重新从账本取在测的度量与已记的计数（准备期间账本可能变了），按
 *   补记 → 到期判定 → 中途截断 → 定下 的次序构造成效事件、日报成效行和收件箱条目；与日报同一次 `appendMany`。
 *
 * 读不到不等于改了：知识库读不到、条目格式坏了不截断、不定下、不关"没能生效"的条目；采样文件没打开、
 * 读采样失败的那一天不记，留到下一次（到期仍没有就是"没统计到"）。一份数据源或决策有问题只影响它自己：
 * 单条载荷过不了模式就跳过并写日志（日志只有编号与原因码）。
 */

/** "度量没能生效"每批最多新开几条（D3）。 */
const UNFIXABLE_ITEMS_PER_BATCH = 20

/** 成效页与项目页的地址（第 7 节的页面也用这两个，地址只在这里定）。 */
export const outcomePagePath = (record: string) => `/ui/outcomes/${record}`
export const projectPagePath = (workspace: string) =>
  `/ui/projects/${workspace.slice('ws/'.length)}`

/** 收件箱编号（D8）。 */
const outcomeItemId = (record: string) => `oc.${record}`
/** "度量没能生效"：项目、决策标识、写法摘要的规范元组的哈希前 12 位。 */
const unfixableItemId = (workspace: string, decision: string, digest: string) =>
  `ocx.${createHash('sha256')
    .update(canonicalJson([workspace, decision, digest]))
    .digest('hex')
    .slice(0, 12)}`

/** 按完整字符截短（不拆开代理对），超出时以 `…` 结尾，结果最多 max 个 UTF-16 单元。 */
export function clipWhole(s: string, max: number): string {
  if (s.length <= max) return s
  let cut = Math.max(0, max - 1)
  const c = s.charCodeAt(cut - 1)
  if (c >= 0xd800 && c <= 0xdbff) cut--
  return `${s.slice(0, cut)}…`
}

/** 本地日历日的零点（毫秒），按中枢时区。 */
export function localDayStart(date: string): number {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number]
  return new Date(y, m - 1, d).getTime()
}

export type SourceMap = ReadonlyMap<string, OutcomeSourceRead>

/** 数据源目录读成按标识的读取结果；目录读不出来为 null。 */
export function sourceMapOf(
  listed: { dir: { state: string }; entries: readonly SourceListEntry[] } | null,
): SourceMap | null {
  if (!listed || listed.dir.state === 'unsafe') return null
  const out = new Map<string, OutcomeSourceRead>()
  for (const e of listed.entries) {
    if (e.id === null) continue
    out.set(e.id, e.ok ? { kind: 'ok', source: e.source } : { kind: 'invalid' })
  }
  return out
}

export const readOf = (sources: SourceMap, id: string): OutcomeSourceRead =>
  sources.get(id) ?? { kind: 'missing' }

/** 当前提交里带度量的已批准决策（头部合法），按决策标识排序。 */
export function candidatesOf(snap: HeadSnapshot): DecisionWithMeasure[] {
  const out: DecisionWithMeasure[] = []
  for (const e of snap.entries) {
    if (e.tier !== 'internal') continue
    const h = e.header as {
      type?: string
      status?: string
      workspace?: string
      title?: string
      sources?: string[]
      measure?: Measure
      judge_on?: string
    }
    if (h.type !== 'decision' || h.status !== 'approved') continue
    if (h.measure === undefined || h.judge_on === undefined || h.workspace === undefined) continue
    out.push({
      id: e.id,
      workspace: h.workspace,
      title: h.title ?? e.id,
      commit: snap.commit,
      measure: h.measure,
      judge_on: h.judge_on,
      sources: h.sources ?? [],
    })
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

/** 当前提交里这条决策的样子（截断比较、"没能生效"条目关不关都用它）。 */
export function currentDecisionOf(snap: HeadSnapshot | null, decision: string): CurrentDecision {
  if (snap === null) return { kind: 'unreadable' }
  const entry = snap.entries.find((e) => e.id === decision)
  if (!entry) {
    const path = entryIdToPath(decision)
    return path !== null && snap.files.some((f) => f.path === path)
      ? { kind: 'invalid' }
      : { kind: 'absent' }
  }
  if (entry.tier !== 'internal') return { kind: 'absent' }
  const h = entry.header as {
    type: string
    status?: string
    workspace?: string
    measure?: Measure
    judge_on?: string
  }
  return {
    kind: 'present',
    workspace: h.workspace ?? '',
    type: h.type,
    status: h.status ?? '',
    digest:
      h.measure !== undefined && h.judge_on !== undefined
        ? measureDigest(h.measure, h.judge_on)
        : null,
  }
}

export interface PrepareOutcomesInput {
  ledger: LedgerStore
  /** 整批开始时取的一次实际时间。 */
  now: number
  today: string
  timezone: string
  /** 这一次日报的计划时刻：下一次算日报的日期按它的钟点推。 */
  planned: number
  /** `brain` 当前提交的快照；读不到为 null。 */
  snapshot: HeadSnapshot | null
  /** 数据源目录；读不出来为 null。 */
  listed: Awaited<ReturnType<typeof listSources>> | null
  /** 采样文件；没打开为 null（这一批不记计数）。 */
  store: ObservationsStore | null
  runsBetween: (everyMinutes: number, from: number, to: number) => number
  logger?: Pick<HubLogger, 'warn'> | undefined
}

export interface PreparedOutcomes {
  today: string
  timezone: string
  now: number
  nextBatchDate: string
  snapshot: HeadSnapshot | null
  sources: SourceMap | null
  /** 准备时算好的每天计数：键是 `编号 日期`。 */
  days: Map<string, DayTally>
  /** 探测类决策观察期里的计划次数：键是决策标识。 */
  maxRuns: Map<string, number | null>
}

const dayKey = (record: string, date: string) => `${record} ${date}`
const yieldNow = () => new Promise<void>((resolve) => setImmediate(resolve))

/** 下一次算日报的日期：计划时刻的钟点在此刻之后第一次出现的那天。 */
function nextBatchDateOf(now: number, planned: number): string {
  const d = new Date(planned)
  const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  const sameDay = localAt(now, hhmm)
  return localDate(sameDay > now ? sameDay : localAt(now, hhmm, 1))
}

/** 观察期逐天在半开日界内的计划探测次数之和（定下时的时区，D3）。 */
export async function maxPlannedRuns(
  every: number,
  judgeOn: string,
  observeDays: number,
  runsBetween: PrepareOutcomesInput['runsBetween'],
): Promise<number> {
  let n = 0
  for (const date of observeWindow(judgeOn, observeDays).dates) {
    const start = localDayStart(date)
    n += runsBetween(every, start, startOfLocalDay(start, 1))
    await yieldNow()
  }
  return n
}

export async function prepareOutcomes(i: PrepareOutcomesInput): Promise<PreparedOutcomes> {
  const { today, timezone } = i
  const sources = sourceMapOf(i.listed)
  const days = new Map<string, DayTally>()
  const maxRuns = new Map<string, number | null>()

  // 补记：采样文件和数据源目录都读得到才记；读不到的天留到下一次。
  if (i.store !== null && sources !== null) {
    const cache = new Map<string, ReturnType<ObservationsStore['measureRows']>>()
    // 同一来源连续统计，切换来源就释放上一组原始行。不同项目不共享缓存键。
    const pending = [...i.ledger.pendingOutcomes()].sort((a, b) =>
      a.fixed.source.id.localeCompare(b.fixed.source.id),
    )
    let lastSource: string | undefined
    for (const p of pending) {
      if (lastSource !== p.fixed.source.id) cache.clear()
      lastSource = p.fixed.source.id
      const fixed = p.fixed
      const recorded = new Set(i.ledger.talliesOf(p.record).map((t) => t.date))
      for (const date of observeWindow(fixed.judge_on, fixed.measure.observe_days).dates) {
        if (!(date < today) || recorded.has(date)) continue
        const dayStart = localDayStart(date)
        const dayEnd = startOfLocalDay(dayStart, 1)
        if (dayEnd > i.now) continue
        const base = {
          fixed,
          date,
          dayStart,
          dayEnd,
          now: i.now,
          timezone,
          source: readOf(sources, fixed.source.id),
          runsBetween: i.runsBetween,
          localDate,
        }
        if (timezone !== fixed.timezone) {
          days.set(
            dayKey(p.record, date),
            tallyDay({ ...base, read: { rows: [], covered_after: 0 } }),
          )
          continue
        }
        const range = widenRange(dayStart, dayEnd, measureWidenMs(fixed), i.now)
        // 推送类从放宽左界所在当地日的零点读起，按整日去重后再截回放宽范围（D4）。
        const from = fixed.collect.kind === 'push' ? startOfLocalDay(range.from) : range.from
        const field: MeasureField | null =
          fixed.measure.metric === 'fail_rate'
            ? null
            : ((fixed.measure.threshold?.field as MeasureField | undefined) ?? null)
        const key = JSON.stringify([
          fixed.source.id,
          fixed.source.workspace,
          fixed.source.origin,
          from,
          range.to,
          field,
        ])
        let read = cache.get(key)
        if (read === undefined) {
          try {
            read = i.store.measureRows(fixed.source, from, range.to, i.now, field)
          } catch {
            i.logger?.warn('读采样失败，这一天留到下一次再记', { record: p.record, date })
            await yieldNow()
            continue
          }
          cache.set(key, read)
          await yieldNow()
        }
        days.set(dayKey(p.record, date), tallyDay({ ...base, read }))
      }
    }
  }

  // 定下前：探测类观察期里最多能探测几次。
  if (i.snapshot !== null && sources !== null) {
    const planned = new Map<string, number>()
    const count: PrepareOutcomesInput['runsBetween'] = (every, from, to) => {
      const key = `${every} ${from} ${to}`
      const previous = planned.get(key)
      if (previous !== undefined) return previous
      const n = i.runsBetween(every, from, to)
      planned.set(key, n)
      return n
    }
    for (const d of candidatesOf(i.snapshot)) {
      const read = readOf(sources, d.measure.source)
      const probe = read.kind === 'ok' ? read.source.probe : undefined
      maxRuns.set(
        d.id,
        probe === undefined
          ? null
          : await maxPlannedRuns(probe.every_minutes, d.judge_on, d.measure.observe_days, count),
      )
    }
  }

  return {
    today,
    timezone,
    now: i.now,
    nextBatchDate: nextBatchDateOf(i.now, i.planned),
    snapshot: i.snapshot,
    sources,
    days,
    maxRuns,
  }
}

/** 这一批判出的一份：日报成效行、收件箱正文都由它生成。 */
export interface JudgedInBatch {
  fixed: OutcomeFixed
  judged: OutcomeJudged
  tallies: readonly OutcomeTallied[]
}

export interface ComposedOutcomes {
  /** 成效事件：计数、到期判定、截断、定下，按这个次序；放在日报之前。 */
  events: EventInput[]
  /** 日报成效行（与本批判定一一对应）。 */
  rows: ReportOutcomeRow[]
  judged: JudgedInBatch[]
  /** 收件箱条目的创建与关闭；放在日报之后。 */
  items: EventInput[]
}

/** 单条草稿过不过得了模式（写入前先挡住，跳过这一条而不是让整批失败）。 */
const draftOk = (draft: EventInput): boolean => parseLedgerEventDraft({ ...draft, actor: 'hub' }).ok

function newRecordId(ledger: LedgerStore, taken: ReadonlySet<string>): string {
  for (;;) {
    const id = `oc-${randomBytes(6).toString('hex')}`
    if (!taken.has(id) && ledger.outcomeById(id) === null) return id
  }
}

/** 收件箱正文：先放结论或原因（截短），再放建议与链接，合计不超过上限。 */
function itemBody(head: string, tail: readonly string[]): string {
  const rest = tail.join('\n')
  return `${clipWhole(head, Math.max(0, INBOX_BODY_MAX - rest.length - 1))}\n${rest}`
}

export function composeOutcomes(
  ledger: LedgerStore,
  prep: PreparedOutcomes,
  logger?: Pick<HubLogger, 'warn'>,
): ComposedOutcomes {
  const { today } = prep
  const events: EventInput[] = []
  const items: EventInput[] = []
  const judged: JudgedInBatch[] = []
  const skipped = (what: string, ref: Record<string, string>) =>
    logger?.warn(`成效${what}的载荷不合法，跳过这一条`, ref)

  // 准备期间账本可能变了：在测的度量与已记的天以此刻的账本为准。
  const pending: OutcomeRecord[] = ledger.pendingOutcomes()
  const talliesByRecord = new Map<string, OutcomeTallied[]>()

  // 1. 补记。
  for (const p of pending) {
    const have = ledger.talliesOf(p.record)
    const recorded = new Set(have.map((t) => t.date))
    const all = [...have]
    for (const date of observeWindow(p.fixed.judge_on, p.fixed.measure.observe_days).dates) {
      const day = prep.days.get(dayKey(p.record, date))
      if (!day || recorded.has(date)) continue
      const draft: EventInput = {
        type: 'outcome.tallied',
        workspace: p.workspace,
        payload: talliedOf(p.record, date, day),
      }
      if (!draftOk(draft)) {
        skipped('计数', { record: p.record, date })
        continue
      }
      events.push(draft)
      all.push(draft.payload as OutcomeTallied)
    }
    talliesByRecord.set(p.record, all)
  }

  // 2. 到期判定；3. 中途截断（读不到、格式坏了都不截断）。
  const due: OutcomeRecord[] = []
  const cuts: { p: OutcomeRecord; judged: OutcomeJudged }[] = []
  for (const p of pending) {
    if (today >= p.fixed.judge_on) {
      due.push(p)
      continue
    }
    const reason = cutReason(p.fixed, currentDecisionOf(prep.snapshot, p.decision))
    if (reason !== null) {
      cuts.push({ p, judged: { record: p.record, ...cutOutcome(p.fixed, today, reason) } })
    }
  }
  const settled = new Set<string>()
  const judgedDigests = new Map<string, Set<string>>()
  const add = (p: OutcomeRecord, j: OutcomeJudged) => {
    const draft: EventInput = { type: 'outcome.judged', workspace: p.workspace, payload: j }
    if (!draftOk(draft)) {
      skipped('判定', { record: p.record })
      return
    }
    events.push(draft)
    settled.add(p.record)
    judged.push({ fixed: p.fixed, judged: j, tallies: talliesByRecord.get(p.record) ?? [] })
    if (j.cut === undefined) {
      const key = `${p.workspace} ${p.decision}`
      const set = judgedDigests.get(key) ?? new Set<string>()
      set.add(p.digest)
      judgedDigests.set(key, set)
    }
  }
  for (const p of due) {
    add(p, {
      record: p.record,
      ...judgeOutcome(p.fixed, talliesByRecord.get(p.record) ?? [], today),
    })
  }
  for (const c of cuts) add(c.p, c.judged)

  // 4. 定下（知识库与数据源目录都读得到才看）。
  const stillPending = new Set(
    pending.filter((p) => !settled.has(p.record)).map((p) => `${p.workspace} ${p.decision}`),
  )
  let pendingTotal = stillPending.size
  const taken = new Set<string>()
  const unfixable: {
    d: DecisionWithMeasure
    u: Extract<Fixability, { kind: 'unfixable' }>
    source: DataSource | null
    id: string
  }[] = []
  const unfixableIds = new Set<string>()
  const readable = prep.snapshot !== null && prep.sources !== null
  if (prep.snapshot !== null && prep.sources !== null) {
    for (const d of candidatesOf(prep.snapshot)) {
      const key = `${d.workspace} ${d.id}`
      const read = readOf(prep.sources, d.measure.source)
      const r = fixability(d, read, {
        today,
        nextBatchDate: prep.nextBatchDate,
        timezone: prep.timezone,
        pendingTotal,
        decisionHasPending: stillPending.has(key),
        judgedDigests: new Set([
          ...ledger.fixedDigests(d.workspace, d.id),
          ...(judgedDigests.get(key) ?? []),
        ]),
        maxPlannedRuns: prep.maxRuns.get(d.id) ?? null,
      })
      if (r.kind === 'fix') {
        const record = newRecordId(ledger, taken)
        const draft: EventInput = {
          type: 'outcome.fixed',
          workspace: d.workspace,
          payload: { record, ...r.fixed },
        }
        if (!draftOk(draft)) {
          skipped('生效', { decision: d.id })
          continue
        }
        taken.add(record)
        events.push(draft)
        stillPending.add(key)
        pendingTotal++
      } else if (r.kind === 'unfixable') {
        const id = unfixableItemId(d.workspace, d.id, measureDigest(d.measure, d.judge_on))
        unfixableIds.add(id)
        unfixable.push({ d, u: r, source: read.kind === 'ok' ? read.source : null, id })
      }
    }
  }

  // 收件箱：未达标、到期证据不足各一条（截断、达标不发）。
  for (const j of judged) {
    if (j.judged.cut !== undefined || j.judged.verdict === 'met') continue
    const missed = j.judged.verdict === 'missed'
    const draft: EventInput = inboxItemCreated(ledger, {
      workspace: j.fixed.workspace,
      payload: {
        item_id: outcomeItemId(j.fixed.record),
        source: 'outcome',
        source_ref: j.fixed.record,
        reason: j.judged.verdict,
        title: clipWhole(
          `${missed ? '成效未达标' : '成效证据不足'}：${j.fixed.title}`,
          INBOX_TITLE_MAX,
        ),
        body: itemBody(verdictSentence(j.fixed, j.tallies, j.judged), [
          missed ? MISSED_NEXT_TEXT : INSUFFICIENT_NEXT_TEXT,
          `详情：${outcomePagePath(j.fixed.record)}`,
        ]),
      },
    })
    if (draftOk(draft)) items.push(draft)
    else skipped('条目', { record: j.fixed.record })
  }

  // "成效目标没能生效"：先排除发过的编号，再按决策标识取前 20 条能写入的。
  let opened = 0
  for (const x of unfixable) {
    if (opened >= UNFIXABLE_ITEMS_PER_BATCH) break
    if (ledger.getInboxItem(x.id)) continue
    const draft: EventInput = inboxItemCreated(ledger, {
      workspace: x.d.workspace,
      payload: {
        item_id: x.id,
        source: 'outcome',
        source_ref: x.d.id,
        reason: x.u.reason,
        title: clipWhole(`成效目标没能生效：${x.d.title}`, INBOX_TITLE_MAX),
        body: itemBody(
          `${unfixableWords(x.u, {
            measure: x.d.measure,
            everyMinutes: x.source?.probe?.every_minutes ?? null,
            sourceName: x.source?.name ?? null,
          })}。`,
          [`项目页：${projectPagePath(x.d.workspace)}`],
        ),
      },
    })
    if (!draftOk(draft)) {
      skipped('条目', { decision: x.d.id })
      continue
    }
    items.push(draft)
    opened++
  }

  // 已有的"没能生效"：这一次读得到、而它已不在没能定下的写法里（定下了、换了写法、撤回、删掉、去掉度量）就关闭；
  // 读不到或这条决策此刻格式坏了不关。
  if (readable) {
    for (const item of ledger.listInboxItems({ source: 'outcome', state: 'open', limit: -1 })) {
      if (!item.id.startsWith('ocx.') || unfixableIds.has(item.id)) continue
      if (currentDecisionOf(prep.snapshot, item.source_ref).kind === 'invalid') continue
      items.push({
        type: 'inbox.item_closed',
        ...(item.workspace ? { workspace: item.workspace } : {}),
        payload: { item_id: item.id, reason: 'resolved' },
      })
    }
  }

  const rows: ReportOutcomeRow[] = judged.map((j) => ({
    record: j.fixed.record,
    decision: j.fixed.decision,
    title: j.fixed.title,
    verdict: j.judged.verdict,
    ...(j.judged.cut !== undefined ? { cut: j.judged.cut } : {}),
  }))
  return { events, rows, judged, items }
}

export const REPORT_REMINDER_LIMIT = 10

/**
 * 日报条目正文末尾的成效一段（D8）：先放原有内容，再放得下多少行写多少，其余链到日报页。
 * 每行是决策标题与结论那句话（补判另注），链到成效页。
 */
export function reportItemOutcomes(
  base: (max: number) => string,
  heading: string,
  judgedRows: readonly JudgedInBatch[],
  date: string,
  /** 只进日报的成效提醒（每条一行），接在判定后面，同样只给本人。 */
  reminders: readonly string[] = [],
): string {
  if (judgedRows.length + reminders.length === 0) return base(INBOX_BODY_MAX)
  const verdicts = judgedRows.map((j) => {
    const late = outcomeView(j.fixed, j.tallies, j.judged).late ? '（补判）' : ''
    return `- ${j.fixed.title.replace(/[\r\n]+/g, ' ')}：${verdictSentence(j.fixed, j.tallies, j.judged)}${late} ${outcomePagePath(j.fixed.record)}`
  })
  // 标题可来自多行的决策文件，不能让标题里的换行构成另一个成效段落。
  const lines = [
    ...verdicts,
    ...reminders.slice(0, REPORT_REMINDER_LIMIT).map((t) => `- ${t.replace(/[\r\n]+/g, ' ')}`),
  ]
  const total = verdicts.length + reminders.length
  const more = (n: number) =>
    `- 还有 ${n} ${reminders.length > 0 ? '条没写下，见全部提醒和' : '份没写下，见'}日报页 /ui/reports/${date}`
  const room = INBOX_BODY_MAX - heading.length - 3 - more(total).length
  let text = `${base(room)}\n\n${heading}`
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string
    const rest = total - i - 1
    const reserve = rest > 0 ? 1 + more(rest).length : 0
    if (text.length + 1 + line.length + reserve <= INBOX_BODY_MAX) {
      text += `\n${line}`
      continue
    }
    return `${text}\n${more(total - i)}`
  }
  return total > lines.length ? `${text}\n${more(total - lines.length)}` : text
}
