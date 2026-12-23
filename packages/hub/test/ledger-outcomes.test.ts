import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import {
  type LedgerEvent,
  measureDigest,
  type OutcomeFixed,
  type OutcomeJudged,
  type OutcomeTallied,
  openDatabase,
  PENDING_OUTCOMES_MAX,
  REPORT_OUTCOMES_MAX,
  type ReportOutcomeRow,
} from '@raindown/core'
import { VALID_PAYLOADS } from '../../core/test/fixtures/observation-events.ts'
import { FAIL_RATE, fixedOf, RAW_MARK, tallied } from '../../core/test/fixtures/outcome-events.ts'
import { type EventInput, type LedgerStore, type OutcomeBatch, openLedger } from '../src/index.ts'
import { OUTCOME_QUERIES } from '../src/ledger/outcome-checks.ts'
import { stepClock, tempLedger, WS } from './ledger-helpers.ts'

/**
 * 决策成效进账本（add-decision-outcomes design D7；tasks 4.1–4.3）：
 * - 写入收口的每条拒绝各有一个只触发它的反例和一个正向对照；反例都断言整批回滚、同批的日报也没写进去；
 * - 重放只验结构：收口会拒、但结构合法的事件直接放进事件表，照样重放；
 * - 投影由事件重建前后逐行相同；旧账本第一次打开建表建索引，两次打开幂等，打开中途失败能重来。
 */

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups.splice(0)) c()
})

async function ledger() {
  const l = await tempLedger()
  cleanups.push(l.cleanup)
  return l
}

const TZ = 'Asia/Shanghai'
const at = (today: string, timezone = TZ): OutcomeBatch => ({ today, timezone })
/** 定下那一批（观察期 12-22 一天，判定日 12-23）。 */
const D21 = at('2026-12-21')
const D22 = at('2026-12-22')
const D23 = at('2026-12-23')

const rec = (n: number) => `oc-${n.toString(16).padStart(12, '0')}`
const F1 = fixedOf()
const fixedFor = (n: number, o: Partial<OutcomeFixed> = {}): OutcomeFixed => ({
  ...fixedOf({ record: rec(n) }),
  decision: `internal/decisions/d-${n}`,
  ...o,
})

const fixedEv = (p: OutcomeFixed, workspace = p.workspace) =>
  ({ type: 'outcome.fixed', workspace, payload: p }) as EventInput
const tallyEv = (p: OutcomeTallied, workspace = WS) =>
  ({ type: 'outcome.tallied', workspace, payload: p }) as EventInput
const judgedEv = (p: OutcomeJudged, workspace = WS) =>
  ({ type: 'outcome.judged', workspace, payload: p }) as EventInput

const met = (record = F1.record, judged_on = '2026-12-23'): OutcomeJudged => ({
  record,
  verdict: 'met',
  judged_on,
})
const cut = (record = F1.record, judged_on = '2026-12-21'): OutcomeJudged => ({
  record,
  verdict: 'insufficient',
  cut: 'measure_changed',
  judged_on,
})

// 日报：每批用不同的日期（同一日期只有一份），全部正常、不进收件箱。
const dailyFixture = VALID_PAYLOADS.find((f) => f.type === 'report.daily')?.payload as Record<
  string,
  unknown
>
let reportDay = 0
const nextReportDate = () => {
  reportDay += 1
  return new Date(Date.parse('2026-01-01T00:00:00Z') + reportDay * 86_400_000)
    .toISOString()
    .slice(0, 10)
}
const reportEv = (date: string, rows?: ReportOutcomeRow[]) =>
  ({
    type: 'report.daily',
    payload: {
      ...dailyFixture,
      date,
      attention: false,
      attention_reasons: [],
      insufficient: false,
      sources: [],
      ...(rows === undefined ? {} : { outcomes: rows }),
    },
  }) as unknown as EventInput

const rowOf = (f: OutcomeFixed, j: OutcomeJudged): ReportOutcomeRow => ({
  record: f.record,
  decision: f.decision,
  title: f.title,
  verdict: j.verdict,
  ...(j.cut === undefined ? {} : { cut: j.cut }),
})

/**
 * 一批：成效事件之后跟一份日报。日报的成效行缺省按本批判定与定下快照自动生成（`rows` 显式给出时用它）。
 * 返回写入结果和日报日期。
 */
function batch(
  store: LedgerStore,
  drafts: EventInput[],
  ctx: OutcomeBatch | undefined,
  o: { rows?: ReportOutcomeRow[]; actor?: string; report?: boolean } = {},
) {
  const date = nextReportDate()
  const fixedIn = new Map<string, OutcomeFixed>()
  for (const d of drafts) {
    if (d.type === 'outcome.fixed') fixedIn.set(d.payload.record, d.payload as OutcomeFixed)
  }
  const auto = drafts
    .filter((d) => d.type === 'outcome.judged')
    .map((d) => {
      const j = d.payload as OutcomeJudged
      const f = fixedIn.get(j.record) ?? store.outcomeById(j.record)?.fixed ?? F1
      return rowOf(f, j)
    })
  const rows = o.rows ?? auto
  const all =
    o.report === false ? drafts : [...drafts, reportEv(date, rows.length ? rows : undefined)]
  // 只让成效事件换写入者，日报仍由中枢写：拒绝只能来自成效事件本身。
  const r = store.appendMany(all, {
    actor: 'hub',
    ...(o.actor === undefined
      ? {}
      : { actors: all.map((d) => (d.type === 'report.daily' ? 'hub' : o.actor)) }),
    ...(ctx === undefined ? {} : { outcomes: ctx }),
  })
  return { r, date }
}

/** 断言整批被拒：账本序号、投影都不变，同批的日报也没写进去；返回错误码。 */
function rejected(store: LedgerStore, run: () => ReturnType<typeof batch>) {
  const seq = store.seq()
  const before = store.snapshot()
  const { r, date } = run()
  expect(r.ok).toBe(false)
  expect(store.seq()).toBe(seq)
  expect(store.snapshot()).toEqual(before)
  expect(store.dailyReport(date)).toBeNull()
  return r.ok ? null : r.error.code
}

/** 断言写成，且同批的日报入账。 */
function accepted(store: LedgerStore, run: () => ReturnType<typeof batch>) {
  const { r, date } = run()
  if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`)
  expect(store.dailyReport(date)).not.toBeNull()
  return r.data
}

/** 定下 F1（12-21 那一批）。 */
async function withF1() {
  const l = await ledger()
  accepted(l.store, () => batch(l.store, [fixedEv(F1)], D21))
  return l
}

describe('写入者只许中枢', () => {
  const actors = ['user', 'role:writer', 'supervisor', 'node:n1']
  test.each(actors)('%s 写三种成效事件都被拒', async (actor) => {
    const { store } = await withF1()
    expect(rejected(store, () => batch(store, [fixedEv(fixedFor(2))], D21, { actor }))).toBe(
      'actor_mismatch',
    )
    expect(rejected(store, () => batch(store, [tallyEv(tallied())], D23, { actor }))).toBe(
      'actor_mismatch',
    )
    // 判定单独一批：前面的计数由中枢写好，拒绝只能来自判定本身。
    accepted(store, () => batch(store, [tallyEv(tallied())], D23))
    expect(rejected(store, () => batch(store, [judgedEv(met())], D23, { actor }))).toBe(
      'actor_mismatch',
    )
    // 正向对照：同样的三步由中枢写都成功。
    accepted(store, () => batch(store, [judgedEv(met())], D23))
    accepted(store, () => batch(store, [fixedEv(fixedFor(2))], D21))
    expect(store.outcomeById(F1.record)?.state).toBe('judged')
  })
})

describe('outcome.fixed 的写入收口', () => {
  test('没有算日报那一批的上下文被拒；带上就成', async () => {
    const { store } = await ledger()
    expect(rejected(store, () => batch(store, [fixedEv(F1)], undefined))).toBe('invalid_event')
    accepted(store, () => batch(store, [fixedEv(F1)], D21))
  })

  test('定下日期不等于批次日期被拒', async () => {
    const { store } = await ledger()
    const early = fixedOf({ fixed_on: '2026-12-20' })
    expect(rejected(store, () => batch(store, [fixedEv(early)], D21))).toBe('invalid_event')
    accepted(store, () => batch(store, [fixedEv(early)], at('2026-12-20')))
  })

  test('时区不等于批次时区被拒', async () => {
    const { store } = await ledger()
    expect(rejected(store, () => batch(store, [fixedEv(F1)], at('2026-12-21', 'UTC')))).toBe(
      'invalid_event',
    )
    accepted(store, () => batch(store, [fixedEv(F1)], D21))
  })

  test('格式合法但与度量和判定日不符的摘要被拒', async () => {
    const { store } = await ledger()
    // 摘要是真的 sha256，只是换了判定日算的：格式检查拦不住，必须重算比对。
    const forged = { ...F1, digest: measureDigest(FAIL_RATE, '2026-12-24') }
    expect(rejected(store, () => batch(store, [fixedEv(forged)], D21))).toBe('invalid_event')
    accepted(store, () => batch(store, [fixedEv(F1)], D21))
  })

  test('信封与载荷的项目不同被拒', async () => {
    const { store } = await ledger()
    expect(rejected(store, () => batch(store, [fixedEv(F1, 'ws/other')], D21))).toBe(
      'invalid_event',
    )
    accepted(store, () => batch(store, [fixedEv(F1, WS)], D21))
  })

  test('同一决策已有在测的第二份被拒（索引守着，跨批与同批都拦住）', async () => {
    const { store } = await withF1()
    const again = { ...F1, record: rec(2) }
    expect(rejected(store, () => batch(store, [fixedEv(again)], D21))).toBe('duplicate_event')
    const fresh = await ledger()
    expect(
      rejected(fresh.store, () => batch(fresh.store, [fixedEv(F1), fixedEv(again)], D21)),
    ).toBe('duplicate_event')
    // 正向对照：另一个决策可以同批定下。
    accepted(fresh.store, () => batch(fresh.store, [fixedEv(F1), fixedEv(fixedFor(2))], D21))
    // 按判定日、项目、决策排：d-2 排在 faster-home 前面。
    expect(fresh.store.pendingOutcomes().map((o) => o.record)).toEqual([rec(2), F1.record])
  })

  test('同一写法只有截断判定时可再定下，有到期判定时被拒', async () => {
    // 截断：12-21 定下、同一批截断、同一批再定下同一写法。
    const { store } = await ledger()
    const refix = { ...F1, record: rec(9) }
    accepted(store, () =>
      batch(store, [fixedEv(F1), judgedEv(cut(F1.record, '2026-12-21')), fixedEv(refix)], D21),
    )
    expect(store.outcomeById(refix.record)?.state).toBe('pending')
    expect(store.fixedDigests(WS, F1.decision).size).toBe(0)

    // 到期判定后，时钟回拨到 12-21 再定下同一写法：被拒。
    const other = await withF1()
    accepted(other.store, () => batch(other.store, [tallyEv(tallied()), judgedEv(met())], D23))
    expect(other.store.outcomeById(F1.record)?.judged?.verdict).toBe('met')
    expect([...other.store.fixedDigests(WS, F1.decision)]).toEqual([F1.digest])
    expect(rejected(other.store, () => batch(other.store, [fixedEv(refix)], D21))).toBe(
      'invalid_event',
    )
  })

  test(`在测第 ${PENDING_OUTCOMES_MAX + 1} 份被拒，第 ${PENDING_OUTCOMES_MAX} 份可定`, async () => {
    const { store } = await ledger()
    const first = Array.from({ length: PENDING_OUTCOMES_MAX - 1 }, (_, i) =>
      fixedEv(fixedFor(i + 1)),
    )
    accepted(store, () => batch(store, first, D21))
    accepted(store, () => batch(store, [fixedEv(fixedFor(100))], D21))
    expect(store.pendingOutcomes()).toHaveLength(PENDING_OUTCOMES_MAX)
    expect(rejected(store, () => batch(store, [fixedEv(fixedFor(101))], D21))).toBe('invalid_event')
    // 同一批里先截断一份再定下一份：在测数没超，可以。
    accepted(store, () => batch(store, [judgedEv(cut(rec(1))), fixedEv(fixedFor(101))], D21))
  })

  test(`日报成效段上限与在测上限一致（${REPORT_OUTCOMES_MAX}）`, () => {
    expect(REPORT_OUTCOMES_MAX).toBe(PENDING_OUTCOMES_MAX)
  })
})

describe('outcome.tallied 的写入收口', () => {
  test('度量不存在被拒', async () => {
    const { store } = await withF1()
    expect(rejected(store, () => batch(store, [tallyEv(tallied({ record: rec(7) }))], D23))).toBe(
      'invalid_event',
    )
    accepted(store, () => batch(store, [tallyEv(tallied())], D23))
  })

  test('项目与定下时不同被拒', async () => {
    const { store } = await withF1()
    expect(rejected(store, () => batch(store, [tallyEv(tallied(), 'ws/other')], D23))).toBe(
      'invalid_event',
    )
    accepted(store, () => batch(store, [tallyEv(tallied(), WS)], D23))
  })

  test('日期在观察期外被拒', async () => {
    const { store } = await withF1()
    expect(
      rejected(store, () => batch(store, [tallyEv(tallied({ date: '2026-12-21' }))], D23)),
    ).toBe('invalid_event')
    expect(
      rejected(store, () =>
        batch(store, [tallyEv(tallied({ date: '2026-12-23' }))], at('2026-12-24')),
      ),
    ).toBe('invalid_event')
    accepted(store, () => batch(store, [tallyEv(tallied({ date: '2026-12-22' }))], D23))
  })

  test('这一天还没结束被拒', async () => {
    const { store } = await withF1()
    expect(rejected(store, () => batch(store, [tallyEv(tallied())], D22))).toBe('invalid_event')
    accepted(store, () => batch(store, [tallyEv(tallied())], D23))
  })

  test('同一度量同一天第二条被拒（索引守着，跨批与同批都拦住）', async () => {
    const { store } = await withF1()
    expect(
      rejected(store, () => batch(store, [tallyEv(tallied()), tallyEv(tallied({ bad: 2 }))], D23)),
    ).toBe('duplicate_event')
    accepted(store, () => batch(store, [tallyEv(tallied())], D23))
    expect(rejected(store, () => batch(store, [tallyEv(tallied())], D23))).toBe('duplicate_event')
    expect(store.talliesOf(F1.record)).toHaveLength(1)
  })

  test('已经判过的度量不再记', async () => {
    const { store } = await ledger()
    const three = fixedOf({ measure: { ...FAIL_RATE, observe_days: 3 }, judge_on: '2026-12-25' })
    accepted(store, () => batch(store, [fixedEv(three)], D21))
    accepted(store, () => batch(store, [judgedEv(cut(three.record, '2026-12-23'))], D23))
    expect(rejected(store, () => batch(store, [tallyEv(tallied())], D23))).toBe('invalid_event')
  })

  test('坏数超过算数条数被模式拒绝', async () => {
    const { store } = await withF1()
    expect(rejected(store, () => batch(store, [tallyEv(tallied({ bad: 101 }))], D23))).toBe(
      'invalid_event',
    )
    accepted(store, () => batch(store, [tallyEv(tallied({ bad: 100 }))], D23))
  })
})

describe('outcome.judged 的写入收口', () => {
  test('声称达标，按已记计数是未达标：拒绝（规格"与计数不符的判定"）', async () => {
    const { store } = await withF1()
    const bad3 = tallyEv(tallied({ bad: 3 }))
    expect(rejected(store, () => batch(store, [bad3, judgedEv(met())], D23))).toBe('invalid_event')
    accepted(store, () => batch(store, [bad3, judgedEv({ ...met(), verdict: 'missed' })], D23))
  })

  test('计数在之前的批次里也一样按账本重算', async () => {
    const { store } = await withF1()
    accepted(store, () => batch(store, [tallyEv(tallied({ bad: 3 }))], D23))
    expect(rejected(store, () => batch(store, [judgedEv(met())], D23))).toBe('invalid_event')
    accepted(store, () => batch(store, [judgedEv({ ...met(), verdict: 'missed' })], D23))
  })

  test('缺项与计数不符被拒', async () => {
    const { store } = await withF1()
    const claimed: OutcomeJudged = {
      record: F1.record,
      verdict: 'insufficient',
      missing: { days: [{ date: '2026-12-22', reasons: ['no_samples'] }] },
      judged_on: '2026-12-23',
    }
    expect(rejected(store, () => batch(store, [judgedEv(claimed)], D23))).toBe('invalid_event')
    accepted(store, () =>
      batch(
        store,
        [
          judgedEv({
            ...claimed,
            missing: {
              days: [{ date: '2026-12-22', reasons: ['not_tallied'] }],
              samples: { have: 0, need: 100 },
            },
          }),
        ],
        D23,
      ),
    )
  })

  test('伪造判定日期（不等于批次日期）被拒', async () => {
    const { store } = await withF1()
    const t = tallyEv(tallied())
    expect(
      rejected(store, () => batch(store, [t, judgedEv(met(F1.record, '2026-12-24'))], D23)),
    ).toBe('invalid_event')
    accepted(store, () =>
      batch(store, [t, judgedEv(met(F1.record, '2026-12-24'))], at('2026-12-24')),
    )
    expect(store.outcomeById(F1.record)?.judged?.judged_on).toBe('2026-12-24')
  })

  test('到期当天截断被拒，到期前截断可以', async () => {
    const { store } = await withF1()
    expect(rejected(store, () => batch(store, [judgedEv(cut(F1.record, '2026-12-23'))], D23))).toBe(
      'invalid_event',
    )
    accepted(store, () => batch(store, [judgedEv(cut(F1.record, '2026-12-22'))], D22))
  })

  test('截断却给了结论、截断夹带缺日：模式拒绝（规格"截断却给了结论"）', async () => {
    const { store } = await withF1()
    const withVerdict = { ...cut(F1.record, '2026-12-22'), verdict: 'met' } as OutcomeJudged
    const withMissing = {
      ...cut(F1.record, '2026-12-22'),
      missing: { days: [{ date: '2026-12-22', reasons: ['not_tallied'] }] },
    } as OutcomeJudged
    for (const j of [withVerdict, withMissing]) {
      expect(rejected(store, () => batch(store, [judgedEv(j)], D22))).toBe('invalid_event')
    }
    accepted(store, () => batch(store, [judgedEv(cut(F1.record, '2026-12-22'))], D22))
  })

  test('判定载荷里出现比例或合计字段被模式拒绝', async () => {
    const { store } = await withF1()
    const t = tallyEv(tallied())
    for (const extra of [{ ratio_bp: 100 }, { counted: 100 }, { bad: 1 }, { late: false }]) {
      expect(
        rejected(store, () =>
          batch(store, [t, judgedEv({ ...met(), ...extra } as OutcomeJudged)], D23, {
            rows: [rowOf(F1, met())],
          }),
        ),
      ).toBe('invalid_event')
    }
    accepted(store, () => batch(store, [t, judgedEv(met())], D23))
  })

  test('同一份度量第二条判定被拒，同批两条也拦住', async () => {
    const { store } = await withF1()
    const t = tallyEv(tallied())
    expect(
      rejected(store, () =>
        batch(store, [t, judgedEv(met()), judgedEv(met())], D23, { rows: [rowOf(F1, met())] }),
      ),
    ).not.toBeNull()
    accepted(store, () => batch(store, [t, judgedEv(met())], D23))
    expect(rejected(store, () => batch(store, [judgedEv(met())], D23))).toBe('invalid_event')
  })

  test('项目与定下时不同、度量不存在被拒', async () => {
    const { store } = await withF1()
    const t = tallyEv(tallied())
    expect(rejected(store, () => batch(store, [t, judgedEv(met(), 'ws/other')], D23))).toBe(
      'invalid_event',
    )
    expect(rejected(store, () => batch(store, [t, judgedEv(met(rec(7)))], D23, { rows: [] }))).toBe(
      'invalid_event',
    )
    accepted(store, () => batch(store, [t, judgedEv(met())], D23))
  })
})

describe('日报的成效行与本批判定一一对应', () => {
  async function twoPending() {
    const l = await ledger()
    const f2 = fixedFor(2)
    accepted(l.store, () => batch(l.store, [fixedEv(F1), fixedEv(f2)], D21))
    const t1 = tallyEv(tallied())
    const t2 = tallyEv(tallied({ record: f2.record, bad: 3 }))
    const j1 = met()
    const j2: OutcomeJudged = { record: f2.record, verdict: 'missed', judged_on: '2026-12-23' }
    return { ...l, f2, drafts: [t1, t2, judgedEv(j1), judgedEv(j2)], j1, j2 }
  }

  test('一批两条判定、日报只有一行：整批回滚（规格"日报漏了一行"）', async () => {
    const { store, drafts, j1, j2, f2 } = await twoPending()
    expect(rejected(store, () => batch(store, drafts, D23, { rows: [rowOf(F1, j1)] }))).toBe(
      'invalid_event',
    )
    accepted(store, () => batch(store, drafts, D23, { rows: [rowOf(F1, j1), rowOf(f2, j2)] }))
    expect(store.pendingOutcomes()).toHaveLength(0)
  })

  test('多出一行、同编号结论相反、标题或决策或截断原因不符，都整批回滚', async () => {
    const { store, drafts, j1, j2, f2 } = await twoPending()
    const good = [rowOf(F1, j1), rowOf(f2, j2)]
    const wrong: ReportOutcomeRow[][] = [
      [...good, { ...rowOf(F1, j1), record: rec(3) }],
      [{ ...good[0], verdict: 'missed' } as ReportOutcomeRow, good[1] as ReportOutcomeRow],
      [{ ...good[0], title: '别的标题' } as ReportOutcomeRow, good[1] as ReportOutcomeRow],
      [
        { ...good[0], decision: 'internal/decisions/other' } as ReportOutcomeRow,
        good[1] as ReportOutcomeRow,
      ],
      [{ ...good[0], cut: 'measure_changed' } as ReportOutcomeRow, good[1] as ReportOutcomeRow],
    ]
    for (const rows of wrong) {
      expect(rejected(store, () => batch(store, drafts, D23, { rows }))).toBe('invalid_event')
    }
    accepted(store, () => batch(store, drafts, D23, { rows: good }))
  })

  test('判定不与日报同批被拒', async () => {
    const { store } = await withF1()
    const drafts = [tallyEv(tallied()), judgedEv(met())]
    expect(rejected(store, () => batch(store, drafts, D23, { report: false }))).toBe(
      'invalid_event',
    )
    accepted(store, () => batch(store, drafts, D23))
  })

  test('没有判定时日报带了成效行被拒；没有成效段、空的成效段照常写', async () => {
    const { store } = await withF1()
    expect(rejected(store, () => batch(store, [], D23, { rows: [rowOf(F1, met())] }))).toBe(
      'invalid_event',
    )
    // 旧日报（没有 outcomes 字段）与空列表都照常入账。
    accepted(store, () => batch(store, [], D23))
    const date = nextReportDate()
    expect(store.appendMany([reportEv(date, [])], { actor: 'hub' }).ok).toBe(true)
    expect(store.dailyReport(date)?.outcomes).toEqual([])
  })

  test('截断的成效行带截断原因', async () => {
    const { store } = await withF1()
    const j = cut(F1.record, '2026-12-22')
    expect(
      rejected(store, () =>
        batch(store, [judgedEv(j)], D22, { rows: [{ ...rowOf(F1, j), cut: undefined }] }),
      ),
    ).toBe('invalid_event')
    const written = accepted(store, () => batch(store, [judgedEv(j)], D22))
    const report = written.find((e) => e.type === 'report.daily')
    expect(report?.type === 'report.daily' && report.payload.outcomes).toEqual([rowOf(F1, j)])
  })
})

describe('不带数据原文，不进角色看得到的地方', () => {
  test('载荷与日报行里塞进 value、fields、text 都被拒；账本文件里找不到标记串', async () => {
    const { store, path } = await withF1()
    const raws = { value: 812.5, fields: { note: RAW_MARK }, text: RAW_MARK }
    for (const [k, v] of Object.entries(raws)) {
      const extra = { [k]: v }
      for (const drafts of [
        [fixedEv({ ...fixedFor(5), ...extra } as OutcomeFixed)],
        [tallyEv({ ...tallied(), ...extra } as OutcomeTallied)],
        [tallyEv(tallied()), judgedEv({ ...met(), ...extra } as OutcomeJudged)],
      ]) {
        expect(
          rejected(store, () =>
            batch(store, drafts, drafts[0]?.type === 'outcome.fixed' ? D21 : D23, {
              rows: drafts.length > 1 ? [rowOf(F1, met())] : [],
            }),
          ),
        ).toBe('invalid_event')
      }
      expect(
        rejected(store, () =>
          batch(store, [tallyEv(tallied()), judgedEv(met())], D23, {
            rows: [{ ...rowOf(F1, met()), ...extra } as ReportOutcomeRow],
          }),
        ),
      ).toBe('invalid_event')
    }
    accepted(store, () => batch(store, [tallyEv(tallied()), judgedEv(met())], D23))
    store.close()
    for (const file of [path, `${path}-wal`]) {
      if (!existsSync(file)) continue
      expect(readFileSync(file).includes(RAW_MARK)).toBe(false)
    }
  })

  test('成效事件没有任务编号：任务历史（角色读到的事件都取自它）里没有', async () => {
    const { store } = await withF1()
    accepted(store, () => batch(store, [tallyEv(tallied()), judgedEv(met())], D23))
    const all = store.eventsAfter(0, {}, 1000)
    expect(all.filter((e) => e.type.startsWith('outcome.'))).toHaveLength(3)
    expect(all.some((e) => e.type.startsWith('outcome.') && e.task_id !== undefined)).toBe(false)
    expect(store.taskEvents(F1.tasks[0] as string)).toEqual([])
    // 信封带任务编号的成效事件模式就不收。
    expect(
      rejected(store, () =>
        batch(store, [{ ...fixedEv(fixedFor(2)), task_id: F1.tasks[0] } as EventInput], D21),
      ),
    ).toBe('invalid_event')
  })
})

describe('读函数与投影', () => {
  test('outcomeById、outcomesByWorkspace、pendingOutcomes、talliesOf、fixedDigests', async () => {
    const { store } = await ledger()
    const three = fixedFor(3, {
      measure: { ...FAIL_RATE, observe_days: 3 },
      judge_on: '2026-12-25',
      digest: measureDigest({ ...FAIL_RATE, observe_days: 3 }, '2026-12-25'),
      first_day: '2026-12-22',
      last_day: '2026-12-24',
    })
    accepted(store, () => batch(store, [fixedEv(F1), fixedEv(three)], D21))
    accepted(store, () =>
      batch(
        store,
        [
          tallyEv(tallied()),
          tallyEv(tallied({ record: three.record, date: '2026-12-22' })),
          judgedEv(met()),
        ],
        D23,
      ),
    )
    accepted(store, () =>
      batch(
        store,
        [tallyEv(tallied({ record: three.record, date: '2026-12-23' }))],
        at('2026-12-24'),
      ),
    )
    expect(store.outcomeById(F1.record)).toMatchObject({
      state: 'judged',
      decision: F1.decision,
      judged: met(),
      fixed: F1,
    })
    expect(store.outcomeById(rec(99))).toBeNull()
    expect(store.pendingOutcomes().map((o) => o.record)).toEqual([three.record])
    expect(
      store
        .outcomesByWorkspace(WS)
        .map((o) => o.record)
        .sort(),
    ).toEqual([F1.record, three.record].sort())
    expect(store.outcomesByWorkspace(WS, { state: 'judged' }).map((o) => o.record)).toEqual([
      F1.record,
    ])
    expect(store.outcomesByWorkspace('ws/other')).toEqual([])
    expect(store.talliesOf(three.record).map((t) => t.date)).toEqual(['2026-12-22', '2026-12-23'])
    expect([...store.fixedDigests(WS, F1.decision)]).toEqual([F1.digest])
    expect(store.fixedDigests(WS, three.decision).size).toBe(0)
  })

  test('两个高频读走索引', async () => {
    const { path, store } = await withF1()
    store.close()
    const db = await openDatabase(path)
    try {
      const plan = (sql: string, ...args: (string | number)[]) =>
        (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[])
          .map((r) => r.detail)
          .join('\n')
      expect(plan(OUTCOME_QUERIES.tallies, F1.record)).toContain('events_outcome_tallied')
      expect(plan(OUTCOME_QUERIES.pending)).toContain('outcomes_pending')
    } finally {
      db.close()
    }
  })

  test('投影由事件重建前后逐行相同', async () => {
    const { store } = await ledger()
    accepted(store, () =>
      batch(store, [fixedEv(F1), fixedEv(fixedFor(2)), fixedEv(fixedFor(3))], D21),
    )
    accepted(store, () => batch(store, [judgedEv(cut(rec(3), '2026-12-22'))], D22))
    accepted(store, () =>
      batch(
        store,
        [
          tallyEv(tallied()),
          tallyEv(tallied({ record: rec(2), bad: 3 })),
          judgedEv(met()),
          judgedEv({ record: rec(2), verdict: 'missed', judged_on: '2026-12-23' }),
        ],
        D23,
      ),
    )
    const before = store.snapshot({ includeSoft: false })
    expect(before.outcomes?.length).toBe(3)
    expect(before.outcomes?.every((r) => r.state === 'judged')).toBe(true)
    expect(store.rebuild().ok).toBe(true)
    expect(store.snapshot({ includeSoft: false })).toEqual(before)
  })
})

describe('重放只验结构', () => {
  /** 绕开写入收口，直接把事件放进事件表。 */
  async function insertRaw(path: string, events: Omit<LedgerEvent, 'seq'>[]) {
    const db = await openDatabase(path)
    try {
      const insert = db.prepare(
        'INSERT INTO events (ts,type,workspace,task_id,actor,payload_json) VALUES (?,?,?,?,?,?)',
      )
      for (const e of events) {
        insert.run(e.ts, e.type, e.workspace ?? null, null, e.actor, JSON.stringify(e.payload))
      }
    } finally {
      db.close()
    }
  }
  const raw = (type: string, payload: unknown, workspace: string | null = WS) =>
    ({
      ts: '2026-12-23T00:30:00.000Z',
      type,
      ...(workspace === null ? {} : { workspace }),
      actor: 'hub',
      payload,
    }) as Omit<LedgerEvent, 'seq'>

  test('收口会拒、但结构合法的事件照样重放', async () => {
    const { store, path } = await ledger()
    store.close()
    // 第 21 份在测、摘要算错、定下日期与时区随意（没有批次可比）、计数日期没结束也无从判断、
    // 判定与计数不符、日报漏行：都只有写入收口才拦得住。
    const pending = Array.from({ length: PENDING_OUTCOMES_MAX + 1 }, (_, i) => fixedFor(i + 1))
    const forged = { ...fixedFor(50), digest: 'd'.repeat(64), timezone: 'Mars/Base' }
    await insertRaw(path, [
      ...pending.map((f) => raw('outcome.fixed', f)),
      raw('outcome.fixed', forged),
      raw('outcome.tallied', tallied({ record: rec(1), bad: 3 })),
      raw('outcome.judged', met(rec(1), '2026-12-23')),
      raw('outcome.judged', met(rec(2), '2026-12-23')),
      raw('report.daily', { ...reportEv('2026-12-22').payload }, null),
    ])
    const reopened = await openLedger(path, { now: stepClock() })
    cleanups.push(() => reopened.close())
    const r = reopened.rebuild()
    if (!r.ok) throw new Error(r.error.message)
    expect(reopened.pendingOutcomes()).toHaveLength(PENDING_OUTCOMES_MAX)
    expect(reopened.outcomeById(rec(1))?.judged?.verdict).toBe('met')
    expect(reopened.outcomeById(forged.record)?.digest).toBe('d'.repeat(64))
    // 同样的事件走写入收口都会被拒（对照）。
    expect(
      rejected(reopened, () =>
        batch(reopened, [fixedEv({ ...fixedFor(60), digest: 'd'.repeat(64) })], D21),
      ),
    ).toBe('invalid_event')
    expect(rejected(reopened, () => batch(reopened, [fixedEv(fixedFor(61))], D21))).toBe(
      'invalid_event',
    )
  })

  test('结构不合法的成效事件重放失败，原投影保留', async () => {
    const { store, path } = await withF1()
    const before = store.snapshot()
    store.close()
    await insertRaw(path, [raw('outcome.tallied', { ...tallied(), value: 1 })])
    const reopened = await openLedger(path, { now: stepClock() })
    cleanups.push(() => reopened.close())
    const r = reopened.rebuild()
    expect(r.ok ? null : r.error.code).toBe('ledger_inconsistent')
    expect(reopened.snapshot()).toEqual(before)
  })
})

describe('旧账本打开时建表建索引', () => {
  const NEW_OBJECTS = [
    'outcomes',
    'outcomes_pending',
    'outcomes_state',
    'outcomes_decision',
    'events_outcome_tallied',
    'events_outcome_judged',
  ]
  async function objects(path: string) {
    const db = await openDatabase(path)
    try {
      return db
        .prepare(
          'SELECT name, sql FROM sqlite_master WHERE name IN (' +
            NEW_OBJECTS.map(() => '?').join(',') +
            ') ORDER BY name',
        )
        .all(...NEW_OBJECTS) as { name: string; sql: string }[]
    } finally {
      db.close()
    }
  }
  /** 把账本退回本节之前的样子：去掉新表与新索引。 */
  async function downgrade(path: string) {
    const db = await openDatabase(path)
    try {
      for (const i of ['events_outcome_tallied', 'events_outcome_judged'])
        db.exec(`DROP INDEX ${i}`)
      db.exec('DROP TABLE outcomes')
    } finally {
      db.close()
    }
  }

  test('第一次打开建表建索引，旧事件照常重放；两次打开幂等', async () => {
    const { store, path } = await ledger()
    const date = nextReportDate()
    expect(store.appendMany([reportEv(date)], { actor: 'hub' }).ok).toBe(true)
    store.close()
    await downgrade(path)
    expect(await objects(path)).toEqual([])

    const first = await openLedger(path, { now: stepClock() })
    expect(first.rebuild().ok).toBe(true)
    expect(first.dailyReport(date)).not.toBeNull()
    expect(first.pendingOutcomes()).toEqual([])
    accepted(first, () => batch(first, [fixedEv(F1)], D21))
    first.close()
    const once = await objects(path)
    expect(once.map((o) => o.name)).toEqual([...NEW_OBJECTS].sort())

    const second = await openLedger(path, { now: stepClock() })
    expect(second.outcomeById(F1.record)?.state).toBe('pending')
    second.close()
    expect(await objects(path)).toEqual(once)
  })

  test('打开中途失败整体回滚，排除障碍后能重来', async () => {
    const { store, path } = await ledger()
    store.close()
    await downgrade(path)
    // 一张同名但缺列的表让建索引那一步失败。
    const db = await openDatabase(path)
    db.exec('CREATE TABLE outcomes (record TEXT PRIMARY KEY)')
    db.close()
    await expect(openLedger(path, { now: stepClock() })).rejects.toThrow()
    // 同一事务里先建的事件索引也一起回滚了。
    expect((await objects(path)).map((o) => o.name)).toEqual(['outcomes'])
    const fix = await openDatabase(path)
    fix.exec('DROP TABLE outcomes')
    fix.close()
    const again = await openLedger(path, { now: stepClock() })
    cleanups.push(() => again.close())
    accepted(again, () => batch(again, [fixedEv(F1)], D21))
    expect((await objects(path)).map((o) => o.name)).toEqual([...NEW_OBJECTS].sort())
  })
})
