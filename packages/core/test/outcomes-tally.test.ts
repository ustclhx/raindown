import { beforeEach, describe, expect, test } from 'bun:test'
import type { OutcomeFixed } from '../src/ledger/outcome-events.ts'
import {
  addDays,
  classifySample,
  type DayInput,
  judgeOutcome,
  type MeasureRow,
  measureWidenMs,
  type SourceRead,
  talliedOf,
  tallyDay,
  widenRange,
} from '../src/outcomes/index.ts'
import type { DataSource } from '../src/sources/schema.ts'
import { FAIL_RATE, fixedOf, HEX64 } from './fixtures/outcome-events.ts'
import {
  at,
  dayBounds,
  localDateOf,
  resetRows,
  row,
  runsBetweenIn,
  scheduleTimes,
} from './outcomes-time.ts'

/**
 * 一天怎么算（1.3、design D2、D4）。时间都按显式时区名构造，不依赖机器时区。
 * 每条规则都配一个"差一点就不成立"的对照。
 */

const TZ = 'Asia/Shanghai'
const NY = 'America/New_York'
const DAY = '2026-12-22'
const MIN = 60_000

beforeEach(resetRows)

const PROBE_SOURCE: DataSource = {
  id: 'demo-site',
  name: '演示网站',
  workspace: 'ws/demo',
  origin: 'internal',
  retention_days: 7,
  max_samples: 10_000,
  writers: [],
  probe: { url: 'https://example.com/', every_minutes: 5 },
}
const PUSH_SOURCE: DataSource = {
  id: 'demo-feed',
  name: '演示推送',
  workspace: 'ws/demo',
  origin: 'internal',
  retention_days: 7,
  max_samples: 10_000,
  writers: ['feeder'],
  expect_every_minutes: 60,
}
const ok = (source: DataSource): SourceRead => ({ kind: 'ok', source })

const probeFixed = (o: Parameters<typeof fixedOf>[0] = {}) => fixedOf({ timezone: TZ, ...o })
const pushFixed = (every = 60, o: Parameters<typeof fixedOf>[0] = {}) =>
  fixedOf({
    measure: { ...FAIL_RATE, source: 'demo-feed' },
    kind: 'push',
    every_minutes: every,
    timezone: TZ,
    ...o,
  })

/** 组一份 DayInput：缺省是 DAY 这一天，次日 08:30 统计，覆盖起点很早。 */
function input(
  fixed: OutcomeFixed,
  rows: MeasureRow[],
  o: Partial<DayInput> & { tz?: string; date?: string } = {},
): DayInput {
  const tz = o.tz ?? TZ
  const date = o.date ?? DAY
  const b = dayBounds(date, tz)
  return {
    fixed,
    date,
    dayStart: b.dayStart,
    dayEnd: b.dayEnd,
    now: at(addDays(date, 1), '08:30', tz),
    timezone: tz,
    source: ok(fixed.collect.kind === 'probe' ? PROBE_SOURCE : PUSH_SOURCE),
    read: { rows, covered_after: b.dayStart - 10 * 86_400_000 },
    runsBetween: runsBetweenIn(tz),
    localDate: localDateOf(tz),
    ...o,
  }
}

/** 每 `every` 分钟的计划探测，覆盖 [from, to)，`pick` 可以改个别行。 */
function probes(
  from: number,
  to: number,
  o: { every?: number; tz?: string; pick?: (t: number) => Partial<MeasureRow> | null } = {},
): MeasureRow[] {
  const every = o.every ?? 5
  return scheduleTimes(every, from, to, o.tz ?? TZ).flatMap((t) => {
    const patch = o.pick ? o.pick(t) : {}
    return patch === null ? [] : [row(t, { every_minutes: every, ...patch })]
  })
}

/** 从前一天 0 点到后一天 08:30 的全量探测（读取范围是放宽 60 小时，这里给足前后两天）。 */
const fullProbes = (pick?: (t: number) => Partial<MeasureRow> | null, tz = TZ, date = DAY) =>
  probes(at(addDays(date, -3), '00:00', tz), at(addDays(date, 1), '08:30', tz), {
    tz,
    ...(pick ? { pick } : {}),
  })

const hm = (hhmm: string, date = DAY, tz = TZ) => at(date, hhmm, tz)

describe('哪些采样算数（classifySample）', () => {
  const fixed = probeFixed()
  test('探测只算计划探测：手动、其他写入者不算', () => {
    expect(classifySample(fixed, row(0))).toBe('ok')
    expect(classifySample(fixed, row(0, { manual: true }))).toBe('excluded')
    expect(classifySample(fixed, row(0, { writer: 'user' }))).toBe('excluded')
  })
  test('推送只算接入密钥与本人，角色与读取器不算；写了对象只看这个对象', () => {
    const f = pushFixed(60, { measure: { ...FAIL_RATE, source: 'demo-feed', subject: 'home' } })
    expect(classifySample(f, row(0, { writer: 'key', subject: 'home' }))).toBe('ok')
    expect(classifySample(f, row(0, { writer: 'user', subject: 'home', status: 'fail' }))).toBe(
      'bad',
    )
    expect(classifySample(f, row(0, { writer: 'role', subject: 'home' }))).toBe('excluded')
    expect(classifySample(f, row(0, { writer: 'hub', subject: 'home' }))).toBe('excluded')
    expect(classifySample(f, row(0, { writer: 'key', subject: 'other' }))).toBe('excluded')
    expect(classifySample(f, row(0, { writer: 'key', subject: null }))).toBe('excluded')
    // 没写对象：全部对象合在一起。
    expect(classifySample(pushFixed(), row(0, { writer: 'key', subject: 'other' }))).toBe('ok')
  })
  test('失败比例只看 ok/fail，不要求取到数；没有状态的不算', () => {
    expect(classifySample(fixed, row(0, { number: null }))).toBe('ok')
    expect(classifySample(fixed, row(0, { status: 'fail', number: null }))).toBe('bad')
    expect(classifySample(pushFixed(), row(0, { writer: 'key', status: null, value: 3 }))).toBe(
      'excluded',
    )
  })
  test('没测成一律不算数，带用时也不算', () => {
    expect(classifySample(fixed, row(0, { status: 'unknown', value: 30_000 }))).toBe('unknown')
    const over = probeFixed({
      measure: {
        ...FAIL_RATE,
        metric: 'over_threshold',
        threshold: { field: 'value', op: 'gt', value: 800 },
      },
    })
    expect(classifySample(over, row(0, { status: 'unknown', number: 30_000 }))).toBe('unknown')
  })
  test('越线比例：用已取出的数按 op 比较，含等于看 op；取不到数的不算', () => {
    const mk = (op: 'gt' | 'gte' | 'lt' | 'lte') =>
      probeFixed({
        measure: {
          ...FAIL_RATE,
          metric: 'over_threshold',
          threshold: { field: 'value', op, value: 800 },
        },
      })
    expect(classifySample(mk('gt'), row(0, { number: 800 }))).toBe('ok')
    expect(classifySample(mk('gt'), row(0, { number: 800.5 }))).toBe('bad')
    expect(classifySample(mk('gte'), row(0, { number: 800 }))).toBe('bad')
    expect(classifySample(mk('lt'), row(0, { number: 799 }))).toBe('bad')
    expect(classifySample(mk('lte'), row(0, { number: 800 }))).toBe('bad')
    expect(classifySample(mk('lte'), row(0, { number: 801 }))).toBe('ok')
    expect(classifySample(mk('gt'), row(0, { number: null, value: 900 }))).toBe('excluded')
    // 状态是 fail 也只按数比较。
    expect(classifySample(mk('gt'), row(0, { status: 'fail', number: 10 }))).toBe('ok')
  })
})

describe('放宽范围', () => {
  test('两边各放宽 2.5 倍间隔，后端不超过此刻；探测按允许的最大间隔放宽', () => {
    expect(widenRange(1000, 2000, 100, 10_000)).toEqual({ from: 750, to: 2250 })
    expect(widenRange(1000, 2000, 100, 2100)).toEqual({ from: 750, to: 2100 })
    expect(measureWidenMs(probeFixed())).toBe(1440 * MIN)
    expect(measureWidenMs(pushFixed(60))).toBe(60 * MIN)
  })
})

describe('每天记下计数：各个场景', () => {
  test('完整的一天：每 5 分钟 288 次，坏 3 次', () => {
    const bad = new Set([hm('03:00'), hm('11:00'), hm('19:00')])
    const t = tallyDay(
      input(
        probeFixed(),
        fullProbes((x) => (bad.has(x) ? { status: 'fail' } : {})),
      ),
    )
    expect(t).toEqual({ complete: true, reasons: [], counted: 288, bad: 3, unknown: 0, gaps: [] })
  })

  test('断了两小时：14:00 到 16:00 停机 → gap，空档写明 14:00–16:00', () => {
    const rows = fullProbes((x) => (x > hm('14:00') && x < hm('16:00') ? null : {}))
    const t = tallyDay(input(probeFixed(), rows))
    expect(t.reasons).toEqual(['gap'])
    expect(t.gaps).toEqual([{ from: hm('14:00'), to: hm('16:00') }])
    expect(t.counted).toBe(288 - 23)
  })

  test('本机断网：10:00 到 11:00 都没测成 → gap，这些不算数也不算坏', () => {
    const rows = fullProbes((x) =>
      x >= hm('10:00') && x < hm('11:00') ? { status: 'unknown', value: null } : {},
    )
    const t = tallyDay(input(probeFixed(), rows))
    expect(t.reasons).toEqual(['gap'])
    expect(t.unknown).toBe(12)
    expect(t.bad).toBe(0)
    expect(t.counted).toBe(276)
    expect(t.gaps).toEqual([{ from: hm('09:55'), to: hm('11:00') }])
  })

  test('手动探测填不了空档；对照：同样的 10 次若是计划探测就填上了', () => {
    const hole = (x: number) => x >= hm('10:00') && x < hm('11:00')
    const manual = Array.from({ length: 10 }, (_, i) =>
      row(hm('10:00') + (i * 6 + 3) * MIN, { manual: true }),
    )
    const rows = [...fullProbes((x) => (hole(x) ? { status: 'unknown' } : {})), ...manual]
    const t = tallyDay(input(probeFixed(), rows))
    expect(t.reasons).toEqual(['gap'])
    expect(t.counted).toBe(276)
    const control = rows.map((r) => (r.manual ? { ...r, manual: false } : r))
    expect(tallyDay(input(probeFixed(), control)).reasons).toEqual([])
  })

  test('跨 0 点的空档：23:50 正常、23:55 与 00:00 没测成、00:05 正常 → 两天各一段', () => {
    const next = addDays(DAY, 1)
    const unk = new Set([hm('23:55'), hm('00:00', next)])
    const pick = (x: number) => (unk.has(x) ? { status: 'unknown' as const } : {})
    const rows = probes(at(addDays(DAY, -3), '00:00', TZ), at(addDays(DAY, 2), '08:30', TZ), {
      pick,
    })
    const d1 = tallyDay(input(probeFixed(), rows))
    const d2 = tallyDay(
      input(probeFixed({ judge_on: addDays(DAY, 2) }), rows, {
        date: next,
        ...dayBounds(next, TZ),
        now: at(addDays(next, 1), '08:30', TZ),
      }),
    )
    expect(d1.reasons).toEqual(['gap'])
    expect(d1.gaps).toEqual([{ from: hm('23:50'), to: hm('00:00', next) }])
    expect(d2.reasons).toEqual(['gap'])
    expect(d2.gaps).toEqual([{ from: hm('00:00', next), to: hm('00:05', next) }])
  })

  test('停机跨过 0 点：前一天 23:00 之后停到这一天 00:10 → 这一天也有空档（只从 0 点算会漏掉）', () => {
    const prev = addDays(DAY, -1)
    const rows = fullProbes((x) => (x > hm('23:00', prev) && x < hm('00:10') ? null : {}))
    const t = tallyDay(input(probeFixed(), rows))
    expect(t.reasons).toEqual(['gap'])
    expect(t.gaps).toEqual([{ from: hm('00:00'), to: hm('00:10') }])
    // 只看这一天：00:00 到 00:10 只有 10 分钟，不到 12.5 分钟，说明这一段必须从前一天算起。
    expect(hm('00:10') - hm('00:00')).toBeLessThan(2.5 * 5 * MIN)
  })

  test('无前序、中午才有第一条（之前一天的采样已过期）→ 空档从 0 点算起', () => {
    const rows = probes(hm('12:00'), at(addDays(DAY, 1), '08:30', TZ))
    const t = tallyDay(
      input(probeFixed(), rows, { read: { rows, covered_after: hm('11:00', addDays(DAY, -1)) } }),
    )
    expect(t.reasons).toEqual(['gap'])
    expect(t.gaps).toEqual([{ from: hm('00:00'), to: hm('12:00') }])
  })

  test('中途改了探测地址 → source_changed；没记判据的升级前采样也算', () => {
    const changed = fullProbes((x) => (x >= hm('12:00') ? { criteria: 'd'.repeat(64) } : {}))
    expect(tallyDay(input(probeFixed(), changed)).reasons).toEqual(['source_changed'])
    const legacy = fullProbes((x) => (x === hm('03:00') ? { criteria: null } : {}))
    expect(tallyDay(input(probeFixed(), legacy)).reasons).toEqual(['source_changed'])
    // 对照：手动探测也记判据，同样的判据不算改过；前一天的判据不同不影响这一天。
    const prevChanged = fullProbes((x) => (x < hm('00:00') ? { criteria: 'd'.repeat(64) } : {}))
    expect(tallyDay(input(probeFixed(), prevChanged)).reasons).toEqual([])
  })

  test('采集方式变了：当前配置成了推送，或这一天出现推送写的采样 → source_changed', () => {
    const rows = fullProbes()
    expect(tallyDay(input(probeFixed(), rows, { source: ok(PUSH_SOURCE) })).reasons).toContain(
      'source_changed',
    )
    const mixed = [
      ...rows,
      row(hm('09:00'), { writer: 'key', every_minutes: null, criteria: null }),
    ]
    expect(tallyDay(input(probeFixed(), mixed)).reasons).toEqual(['source_changed'])
  })

  test('数据源不在、读不出、身份对不上 → source_missing；原因照实全部记', () => {
    const rows = fullProbes()
    expect(tallyDay(input(probeFixed(), rows, { source: { kind: 'missing' } })).reasons).toEqual([
      'source_missing',
    ])
    expect(tallyDay(input(probeFixed(), rows, { source: { kind: 'invalid' } })).reasons).toEqual([
      'source_missing',
    ])
    const moved = ok({ ...PROBE_SOURCE, workspace: 'ws/other' })
    expect(tallyDay(input(probeFixed(), rows, { source: moved })).reasons).toEqual([
      'source_missing',
    ])
    const all = tallyDay(
      input(probeFixed(), [], {
        source: { kind: 'missing' },
        read: { rows: [], covered_after: hm('07:30') },
      }),
    )
    expect(all.reasons).toEqual(['source_missing', 'not_covered', 'no_samples'])
  })

  test('时区变了只记这一条', () => {
    const t = tallyDay(input(probeFixed({ timezone: 'Asia/Tokyo' }), fullProbes()))
    expect(t).toEqual({
      complete: false,
      reasons: ['timezone_changed'],
      counted: 0,
      bad: 0,
      unknown: 0,
      gaps: [],
    })
  })

  test('探测一条算数的都没有 → 只记 no_samples，不猜间隔', () => {
    const t = tallyDay(input(probeFixed(), []))
    expect(t.reasons).toEqual(['no_samples'])
  })

  test('夏令时拨快（23 小时）与拨慢（25 小时）的那天，每 5 分钟不中断都完整', () => {
    for (const [date, runs] of [
      ['2026-03-08', 276],
      ['2026-11-01', 288],
    ] as const) {
      const rows = fullProbes(undefined, NY, date)
      const b = dayBounds(date, NY)
      const t = tallyDay(
        input(
          probeFixed({ timezone: NY, judge_on: addDays(date, 1), fixed_on: addDays(date, -1) }),
          rows,
          {
            tz: NY,
            date,
            ...b,
            now: at(addDays(date, 1), '08:30', NY),
            runsBetween: runsBetweenIn(NY),
            localDate: localDateOf(NY),
          },
        ),
      )
      expect((b.dayEnd - b.dayStart) / 3_600_000).toBe(runs === 276 ? 23 : 25)
      expect(t).toEqual({
        complete: true,
        reasons: [],
        counted: runs,
        bad: 0,
        unknown: 0,
        gaps: [],
      })
    }
  })

  test('拨慢那晚相邻两次隔 65 分钟：其间计划触发不到 3 次，不算空档；对照：按固定间隔算就会误报', () => {
    const date = '2026-11-01'
    const rows = fullProbes(undefined, NY, date)
    const gapsInDay = rows.filter(
      (r, i) => i > 0 && r.received_at - (rows[i - 1] as MeasureRow).received_at > 12.5 * MIN,
    )
    expect(gapsInDay.length).toBe(1)
    const b = dayBounds(date, NY)
    const fixed = probeFixed({
      timezone: NY,
      judge_on: addDays(date, 1),
      fixed_on: addDays(date, -1),
    })
    const base = {
      tz: NY,
      date,
      ...b,
      now: at(addDays(date, 1), '08:30', NY),
      localDate: localDateOf(NY),
    }
    const naive = (every: number, from: number, to: number) =>
      Math.floor((to - from) / (every * MIN))
    expect(tallyDay(input(fixed, rows, { ...base, runsBetween: runsBetweenIn(NY) })).complete).toBe(
      true,
    )
    expect(tallyDay(input(fixed, rows, { ...base, runsBetween: naive })).reasons).toEqual(['gap'])
  })

  test('中枢停了几天：第 2–4 天关着、第 5 天 10:00 启动 → 第 1 天完整，第 2–4 天不完整', () => {
    const d = (n: number) => addDays(DAY, n - 1)
    const rows = probes(at(addDays(DAY, -3), '00:00', TZ), at(d(5), '10:00', TZ), {
      pick: (x) => (x >= at(d(2), '08:00', TZ) && x < at(d(5), '10:00', TZ) ? null : {}),
    })
    const now = at(d(5), '10:00', TZ)
    const fixed = probeFixed({ judge_on: d(6), measure: { ...FAIL_RATE, observe_days: 5 } })
    const day = (n: number) =>
      tallyDay(input(fixed, rows, { date: d(n), ...dayBounds(d(n), TZ), now }))
    expect(day(1).complete).toBe(true)
    expect(day(2).reasons).toEqual(['gap'])
    expect(day(3).reasons).toEqual(['no_samples', 'gap'])
    expect(day(4).reasons).toEqual(['no_samples', 'gap'])
  })

  test('空档最多列 5 段：留最长的 5 段，按时间排；原因照记', () => {
    const holes = [1, 3, 5, 7, 9, 11, 13].map((h, i) => [
      hm(`${String(h).padStart(2, '0')}:00`),
      20 + i * 5,
    ])
    const rows = fullProbes((x) =>
      holes.some(([s, len]) => x > (s as number) && x < (s as number) + (len as number) * MIN)
        ? null
        : {},
    )
    const t = tallyDay(input(probeFixed(), rows))
    expect(t.reasons).toEqual(['gap'])
    expect(t.gaps.length).toBe(5)
    expect(t.gaps.map((g) => g.from)).toEqual(holes.slice(2).map(([s]) => s as number))
  })
})

describe('计数口径', () => {
  test('手动探测不算：288 次计划（坏 3）+ 50 次手动（全好）→ 288/3；对照：手动确实在读到的行里', () => {
    const bad = new Set([hm('03:00'), hm('11:00'), hm('19:00')])
    const manual = Array.from({ length: 50 }, (_, i) =>
      row(hm('12:00') + i * 7_000, { manual: true }),
    )
    const rows = [...fullProbes((x) => (bad.has(x) ? { status: 'fail' } : {})), ...manual]
    expect(rows.filter((r) => r.manual).length).toBe(50)
    const t = tallyDay(input(probeFixed(), rows))
    expect([t.counted, t.bad]).toEqual([288, 3])
  })

  test('角色写的不算：接入密钥 100 条（坏 3）+ 角色 200 条（全好）→ 100/3', () => {
    let i = 0
    const keyRows = probes(hm('00:00'), hm('00:00', addDays(DAY, 1)), { every: 15 })
      .slice(0, 96)
      .map((r) => ({
        ...r,
        writer: 'key' as const,
        status: (i++ < 3 ? 'fail' : 'ok') as 'ok' | 'fail',
      }))
    const extra = [hm('23:50'), hm('23:51'), hm('23:52'), hm('23:53')].map((t) =>
      row(t, { writer: 'key' }),
    )
    const roleRows = Array.from({ length: 200 }, (_, k) =>
      row(hm('00:00') + k * 400_000, { writer: 'role' }),
    )
    const t = tallyDay(input(pushFixed(15), [...keyRows, ...extra, ...roleRows]))
    expect([t.counted, t.bad]).toEqual([100, 3])
  })

  test('推送方把同一批 100 条（观测时间各不相同）同一天连发两次 → 100', () => {
    const first = Array.from({ length: 100 }, (_, k) =>
      row(hm('10:00') + k, { writer: 'key', observed_at: hm('09:00') + k * MIN }),
    )
    const retry = first.map((r) =>
      row(r.received_at + 3_600_000, { writer: 'key', observed_at: r.observed_at }),
    )
    const t = tallyDay(input(pushFixed(1440), [...first, ...retry]))
    expect(t.counted).toBe(100)
    // 对照：没去重就是 200。
    const noObserved = [...first, ...retry].map((r) => ({ ...r, observed_at: null }))
    expect(tallyDay(input(pushFixed(1440), noObserved)).counted).toBe(200)
  })

  test('没给观测时间的一批 100 条算 100 条', () => {
    const batch = Array.from({ length: 100 }, () => row(hm('10:00'), { writer: 'key' }))
    expect(tallyDay(input(pushFixed(1440), batch)).counted).toBe(100)
  })

  test('事后补进来的数据按收到时间算：22 日收到、观测时间写 21 日的算在 22 日', () => {
    const prev = addDays(DAY, -1)
    const late = Array.from({ length: 5 }, (_, k) =>
      row(hm('10:00') + k, { writer: 'key', observed_at: hm('10:00', prev) + k }),
    )
    expect(tallyDay(input(pushFixed(1440), late)).counted).toBe(5)
    const prevDay = tallyDay(
      input(pushFixed(1440, { judge_on: DAY, fixed_on: addDays(DAY, -2) }), late, {
        date: prev,
        ...dayBounds(prev, TZ),
      }),
    )
    expect(prevDay.counted).toBe(0)
  })

  test('跨 0 点重推同一批算两次：前一天收到、这一天又收到同一观测时间的，这一天照算', () => {
    const prev = addDays(DAY, -1)
    const a = row(hm('23:50', prev), { writer: 'key', observed_at: hm('23:00', prev) })
    const b = row(hm('00:10'), { writer: 'key', observed_at: hm('23:00', prev) })
    expect(tallyDay(input(pushFixed(1440), [a, b])).counted).toBe(1)
  })

  test('角色先到、本人后到，同一对象同一观测时间：先过滤再去重，本人那条照算', () => {
    const r1 = row(hm('10:00'), { writer: 'role', observed_at: hm('09:00') })
    const r2 = row(hm('10:01'), { writer: 'user', observed_at: hm('09:00') })
    expect(r1.row).toBeLessThan(r2.row)
    expect(tallyDay(input(pushFixed(1440), [r1, r2])).counted).toBe(1)
  })

  test('显式观测时间等于收到时间也去重：149 条坏 3 → 重试后仍是 3/149，判未达标；对照：不去重是 3/150，判达标', () => {
    const rows = Array.from({ length: 149 }, (_, k) =>
      row(hm('00:05') + k * 9 * MIN, { writer: 'key', status: k < 3 ? 'fail' : 'ok' }),
    )
    const target = rows[10] as MeasureRow
    target.observed_at = target.received_at
    const retry = row(target.received_at + MIN, { writer: 'key', observed_at: target.received_at })
    const fixed = pushFixed(15, {
      measure: { ...FAIL_RATE, source: 'demo-feed', target: 2, min_samples: 100 },
    })
    const counted = tallyDay(input(fixed, [...rows, retry]))
    expect([counted.counted, counted.bad]).toEqual([149, 3])
    const judge = (c: number, b: number) =>
      judgeOutcome(
        fixed,
        [
          talliedOf(fixed.record, DAY, {
            complete: true,
            reasons: [],
            counted: c,
            bad: b,
            unknown: 0,
            gaps: [],
          }),
        ],
        fixed.judge_on,
      ).verdict
    expect(judge(counted.counted, counted.bad)).toBe('missed')
    const asIfOmitted = tallyDay(input(fixed, [...rows, { ...retry, observed_at: null }]))
    expect(asIfOmitted.counted).toBe(150)
    expect(judge(asIfOmitted.counted, asIfOmitted.bad)).toBe('met')
  })

  test('前一日重试不能填平跨日空档：前日 20:00 首条、23:59 重试，次日 01:00 才有 → 次日 0 点到 01:00 是空档', () => {
    const prev = addDays(DAY, -1)
    const first = row(hm('20:00', prev), { writer: 'key', observed_at: hm('20:00', prev) })
    const retry = row(hm('23:59', prev), { writer: 'key', observed_at: hm('20:00', prev) })
    const today = probes(hm('01:00'), at(addDays(DAY, 1), '08:30', TZ), { every: 60 }).map((r) => ({
      ...r,
      writer: 'key' as const,
      every_minutes: null,
      criteria: null,
    }))
    const fixed = pushFixed(60)
    // 读库从放宽左界（前日 21:30）所在当地日的 0 点读起：能看到 20:00 那条，23:59 是重试。
    const t = tallyDay(input(fixed, [first, retry, ...today]))
    expect(t.reasons).toEqual(['gap'])
    expect(t.gaps).toEqual([{ from: hm('00:00'), to: hm('01:00') }])
    expect(t.counted).toBe(today.filter((r) => r.received_at < hm('00:00', addDays(DAY, 1))).length)
    // 对照：只从 21:30 读、看不到 20:00 那条时，23:59 像新数据，空档只剩 61 分钟 < 150，会被漏掉。
    expect(tallyDay(input(fixed, [retry, ...today])).reasons).toEqual([])
    // 真实的五小时：20:00 → 01:00。
    expect((hm('01:00') - hm('20:00', prev)) / MIN).toBe(300)
  })

  test('前日首条可能已删（覆盖起点落在前日）：那天显式时间的推送不能证明有数据；对照：没给观测时间的能', () => {
    const prev = addDays(DAY, -1)
    const retry = row(hm('23:59', prev), { writer: 'key', observed_at: hm('20:00', prev) })
    const today = probes(hm('01:00'), at(addDays(DAY, 1), '08:30', TZ), { every: 60 }).map((r) => ({
      ...r,
      writer: 'key' as const,
      every_minutes: null,
      criteria: null,
    }))
    const covered = hm('20:00', prev)
    const t = tallyDay(
      input(pushFixed(60), [retry, ...today], {
        read: { rows: [retry, ...today], covered_after: covered },
      }),
    )
    expect(t.reasons).toEqual(['gap'])
    const plain = { ...retry, observed_at: null }
    const c = tallyDay(
      input(pushFixed(60), [plain, ...today], {
        read: { rows: [plain, ...today], covered_after: covered },
      }),
    )
    expect(c.reasons).toEqual([])
  })

  test('每天一次的推送漂过 0 点：第一天 23:58、第三天 00:03 → 第二天 no_samples（空档 48 小时不到 60 小时）', () => {
    const d2 = DAY
    const d1 = addDays(DAY, -1)
    const d3 = addDays(DAY, 1)
    const rows = [row(hm('23:58', d1), { writer: 'key' }), row(hm('00:03', d3), { writer: 'key' })]
    const t = tallyDay(input(pushFixed(1440), rows, { now: at(d3, '08:30', TZ) }))
    expect(t.reasons).toEqual(['no_samples'])
    expect(d2).toBe(DAY)
  })
})

describe('数据从什么时刻起是全的', () => {
  const daily = (date: string) => row(hm('07:00', date), { writer: 'key' })

  test('保留 2 天、每天 07:00 推一次、次日 08:30 记：前一天那条已到期，覆盖起点在前一天 → 完整', () => {
    const rows = [daily(DAY), daily(addDays(DAY, 1))]
    const t = tallyDay(
      input(pushFixed(1440), rows, {
        read: { rows, covered_after: hm('07:00', addDays(DAY, -1)) },
      }),
    )
    expect(t).toEqual({ complete: true, reasons: [], counted: 1, bad: 0, unknown: 0, gaps: [] })
  })

  test('覆盖起点不早于这一天 0 点 → not_covered（含等于）；早 1 毫秒 → 完整', () => {
    const rows = fullProbes()
    const at0 = tallyDay(input(probeFixed(), rows, { read: { rows, covered_after: hm('00:00') } }))
    expect(at0.reasons).toEqual(['not_covered'])
    const before = tallyDay(
      input(probeFixed(), rows, { read: { rows, covered_after: hm('00:00') - 1 } }),
    )
    expect(before.reasons).toEqual([])
  })

  test('中途把保留期改长：第一小时 5 条全坏已到期 → 覆盖起点在第一小时，not_covered，不会判达标', () => {
    const rows = Array.from({ length: 115 }, (_, k) =>
      row(hm('01:00') + k * 12 * MIN, { writer: 'key' }),
    )
    const t = tallyDay(
      input(pushFixed(60), rows, {
        now: at(addDays(DAY, 2), '01:00', TZ),
        read: { rows, covered_after: hm('00:48') },
      }),
    )
    expect(t.reasons).toContain('not_covered')
    expect(t.bad).toBe(0)
    expect(t.complete).toBe(false)
  })

  test('超量删除删到了这一天上午 → not_covered', () => {
    const rows = fullProbes((x) => (x < hm('09:00') ? null : {}))
    const t = tallyDay(input(probeFixed(), rows, { read: { rows, covered_after: hm('08:55') } }))
    expect(t.reasons).toContain('not_covered')
  })

  test('升级当天第一次写入在 07:30 → 当天 not_covered；第二天完整', () => {
    const rows = probes(hm('07:30'), at(addDays(DAY, 2), '08:30', TZ))
    const read = { rows, covered_after: hm('07:30') }
    expect(tallyDay(input(probeFixed(), rows, { read })).reasons).toContain('not_covered')
    const next = addDays(DAY, 1)
    const t2 = tallyDay(
      input(probeFixed({ judge_on: addDays(DAY, 2) }), rows, {
        date: next,
        ...dayBounds(next, TZ),
        now: at(addDays(next, 1), '08:30', TZ),
        read,
      }),
    )
    expect(t2.complete).toBe(true)
  })

  test('第 2 天中午换了空库、当天恢复写入、采满第 3 天 → 第 2 天 not_covered，第 3 天完整', () => {
    const d2 = DAY
    const d3 = addDays(DAY, 1)
    const rows = probes(hm('12:00', d2), at(addDays(d3, 1), '08:30', TZ))
    const read = { rows, covered_after: hm('12:00', d2) }
    expect(tallyDay(input(probeFixed(), rows, { read })).reasons).toContain('not_covered')
    const t3 = tallyDay(
      input(probeFixed({ judge_on: addDays(d3, 1) }), rows, {
        date: d3,
        ...dayBounds(d3, TZ),
        now: at(addDays(d3, 1), '08:30', TZ),
        read,
      }),
    )
    expect(t3.complete).toBe(true)
  })

  test('时钟回拨跨 0 点：覆盖起点推到 D+1 00:05 → D 与 D+1 都 not_covered', () => {
    const next = addDays(DAY, 1)
    const rows = fullProbes()
    const read = { rows, covered_after: hm('00:05', next) }
    expect(tallyDay(input(probeFixed(), rows, { read })).reasons).toContain('not_covered')
    const t2 = tallyDay(
      input(probeFixed({ judge_on: addDays(DAY, 2) }), rows, {
        date: next,
        ...dayBounds(next, TZ),
        now: at(addDays(next, 1), '08:30', TZ),
        read,
      }),
    )
    expect(t2.reasons).toContain('not_covered')
  })
})

test('载荷转换：空档换成 ISO 时间，判据摘要只在定下快照里', () => {
  const t = talliedOf('oc-0123456789ab', DAY, {
    complete: false,
    reasons: ['gap'],
    counted: 1,
    bad: 0,
    unknown: 0,
    gaps: [{ from: hm('14:00'), to: hm('16:00') }],
  })
  expect(t.gaps).toEqual([{ from: '2026-12-22T06:00:00.000Z', to: '2026-12-22T08:00:00.000Z' }])
  expect(HEX64.length).toBe(64)
})
