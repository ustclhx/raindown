import { describe, expect, test } from 'bun:test'
import {
  buildDailyReport,
  type DailyReportInput,
  type ReportAutomationEvent,
  type ReportEveryEntry,
  type ReportSample,
  type ReportSourceInput,
  renderDailyReport,
  reportAllClear,
  reportDailyPayload,
  reportHeadline,
  subjectKey,
} from '../src/index.ts'

/**
 * 日报纯函数（add-observations-and-triage D16；daily-report"每天一份，由程序算""只在有事的日子进收件箱"）。
 * 时间都按本地时间构造：统计日 2026-12-21 的零点到 22 日零点，计划时刻 22 日 08:30。
 */

const MIN = 60_000
const DAY = 24 * 60 * MIN
const at = (d: number, h: number, m = 0) => new Date(2026, 11, d, h, m).getTime()
const START = at(21, 0)
const END = at(22, 0)

let row = 0
function sample(t: number, o: Partial<ReportSample> = {}): ReportSample {
  return {
    row: ++row,
    received_at: t,
    status: 'ok',
    code: 'ok',
    planned: true,
    every_minutes: 5,
    ...o,
  }
}

/** 每 5 分钟一次计划探测，从 from 到 to（不含），跳过 skip 返回 true 的时刻。 */
function every5(from: number, to: number, skip: (t: number) => boolean = () => false) {
  const out: ReportSample[] = []
  for (let t = from; t < to; t += 5 * MIN) if (!skip(t)) out.push(sample(t))
  return out
}

function probeSource(o: Partial<ReportSourceInput> = {}): ReportSourceInput {
  return {
    id: 'site',
    workspace: 'ws/demo',
    kind: 'probe',
    interval_ms: 5 * MIN,
    retention_ms: 7 * DAY,
    samples: every5(START, END),
    previous: sample(START - 5 * MIN),
    next: sample(END),
    ...o,
  }
}

function input(o: Partial<DailyReportInput> = {}): DailyReportInput {
  return {
    date: '2026-12-21',
    planned_at: new Date(at(22, 8, 30)).toISOString(),
    previous_day_start: at(20, 0),
    day_start: START,
    day_end: END,
    now: at(22, 8, 30),
    library_created_at: at(10, 0),
    expected_runs: () => 288,
    // 规整的每 N 分钟：[from, to) 里 N 分钟整点的个数。
    runs_between: (every, from, to) =>
      Math.ceil(to / (every * MIN)) - Math.ceil(from / (every * MIN)),
    sources: [probeSource()],
    invalid_sources: [],
    earlier_reports: true,
    automation: [],
    tasks: { created: 0, done: 0, failed: [] },
    waiting: { verifying: 0, questions: 0, suggestions: 0, unclaimed: 0 },
    other: {
      policy: 0,
      retries: 0,
      quiet_blocked: 0,
      quiet_pickups: 0,
      decide_items: 0,
    },
    digest_items: 0,
    ...o,
  }
}

/** 算出来的日报必须是账本接受的载荷。 */
function build(o: Partial<DailyReportInput> = {}) {
  const r = buildDailyReport(input(o))
  expect(reportDailyPayload.safeParse(r).success).toBe(true)
  return r
}

const probe = (r: ReturnType<typeof build>, i = 0) => {
  const s = r.sources[i]
  if (s?.kind !== 'probe') throw new Error('不是探测类')
  return s
}

describe('全部正常', () => {
  test('288 次计划探测都正常：应有 288 次、没有空档、不要看一眼；文案是"2026-12-21 这一天一切正常"加数据源一行', () => {
    const r = build()
    const s = probe(r)
    expect([s.planned, s.manual, s.expected, s.gaps, s.insufficient]).toEqual([
      { ok: 288, fail: 0, unknown: 0 },
      { ok: 0, fail: 0, unknown: 0 },
      288,
      [],
      false,
    ])
    expect([r.attention, r.attention_reasons, r.insufficient]).toEqual([false, [], false])
    expect(reportAllClear(r)).toBe(true)
    const text = renderDailyReport(r)
    expect(text.split('\n')[0]).toBe(
      '2026-12-21 这一天一切正常：监测了 1 个数据源共 288 次，都正常；自动化没有建任务；没有在等你的事。',
    )
    expect(text).toContain('- site（ws/demo）：计划探测 288 次正常；按间隔应有 288 次')
  })

  test('在等你的事不算要看一眼的理由，但不再写"一切正常"', () => {
    const r = build({ waiting: { verifying: 1, questions: 0, suggestions: 2, unclaimed: 0 } })
    expect(r.attention).toBe(false)
    expect(reportAllClear(r)).toBe(false)
    const text = renderDailyReport(r)
    expect(text.includes('一切正常')).toBe(false)
    expect(text).toContain('现在在等你：等你签收 1 个，待批的建议 2 条。')
  })

  test('在等你的事和等你决定的提醒：只要有一处不为 0，就不写"没有在等你的事"', () => {
    const other = { ...input().other, decide_items: 2 }
    const none = { verifying: 0, questions: 0, suggestions: 0, unclaimed: 0 }
    const line = (o: Partial<DailyReportInput>) => {
      const text = renderDailyReport(build(o))
      expect(text.includes('现在没有在等你的事')).toBe(false)
      return text.split('\n').find((l) => l.startsWith('现在在等你'))
    }
    expect(line({ waiting: none, other })).toBe('现在在等你：2 条提醒要你决定。')
    // 待批的建议在收件箱里也有一条提醒：两个数不相加，写明可能重复。
    expect(line({ waiting: { ...none, suggestions: 1 }, other })).toBe(
      '现在在等你：待批的建议 1 条。等你决定的提醒有 2 条，可能包括前面这些。',
    )
    expect(line({ waiting: { ...none, suggestions: 1 } })).toBe('现在在等你：待批的建议 1 条。')
    expect(renderDailyReport(build({ waiting: none }))).toContain('现在没有在等你的事。')
  })

  test('探测 0 次：说没有探测记录、判断不了，不写"0 次正常"；只有手动的写手动的次数', () => {
    const none = renderDailyReport(build({ sources: [probeSource({ samples: [] })] }))
    expect(none).toContain('- site（ws/demo）：没有探测记录，判断不了是否正常')
    const manual = renderDailyReport(
      build({ sources: [probeSource({ samples: [sample(at(21, 9), { planned: false })] })] }),
    )
    expect(manual).toContain('- site（ws/demo）：没有计划探测的记录；手动探测 1 次正常')
    for (const text of [none, manual]) expect(text).not.toMatch(/(^|[^0-9])0 次正常/)
  })

  test('只在 0 点探测过一次：写最后一次有数据的时刻，不写 00:00 到 24:00 没有数据', () => {
    const text = renderDailyReport(build({ sources: [probeSource({ samples: [sample(START)] })] }))
    expect(text).toContain('最后一次有数据是 00:00，之后到 24:00 没有数据')
    expect(text.includes('00:00 到 24:00')).toBe(false)
  })
})

describe('空档（"几点到几点没有数据"，不推算原因）', () => {
  test('有空档的一天：14:00 与 16:00 之间没有数据，写"14:00 到 16:00 没有数据"、不写中枢停机', () => {
    const r = build({
      sources: [
        probeSource({ samples: every5(START, END, (t) => t > at(21, 14) && t < at(21, 16)) }),
      ],
    })
    expect(probe(r).gaps).toEqual([
      { from: new Date(at(21, 14)).toISOString(), to: new Date(at(21, 16)).toISOString() },
    ])
    expect(r.attention_reasons).toEqual(['gap'])
    const text = renderDailyReport(r)
    expect(text).toContain('14:00 到 16:00 没有数据')
    expect(/停机|中枢停/.test(text)).toBe(false)
    expect(reportAllClear(r)).toBe(false)
  })

  test('恰好 2.5 倍不算空档，多 1 毫秒算；零星一次没测成只计数不进收件箱', () => {
    const exactly = every5(START, END, (t) => t === at(21, 10, 5) || t === at(21, 10, 10))
    // 10:00 → 10:15 是 15 分钟（3 倍），换成 12.5 分钟的边界自己构造。
    const edge = (extra: number) =>
      [sample(START), sample(START + 12.5 * MIN + extra), ...every5(START + 15 * MIN, END)].map(
        (s, i) => ({ ...s, row: i + 1 }),
      )
    expect(probe(build({ sources: [probeSource({ samples: edge(0) })] })).gaps).toEqual([])
    expect(probe(build({ sources: [probeSource({ samples: edge(1) })] })).gaps).toHaveLength(1)
    expect(probe(build({ sources: [probeSource({ samples: exactly })] })).gaps).toHaveLength(1)
    // 一次没测成：只计数。
    const once = every5(START, END).map((s) =>
      s.received_at === at(21, 9)
        ? { ...s, status: 'unknown' as const, code: 'secret_missing' }
        : s,
    )
    const r = build({ sources: [probeSource({ samples: once })] })
    expect([probe(r).planned.unknown, probe(r).unknown_reasons, r.attention]).toEqual([
      1,
      [{ code: 'secret_missing', count: 1 }],
      false,
    ])
  })

  test('连续 4 次没测成（密钥缺失）：只列没测成的次数和原因，不虚构空档，算要看一眼', () => {
    const run = new Set([at(21, 9), at(21, 9, 5), at(21, 9, 10), at(21, 9, 15)])
    const samples = every5(START, END).map((s) =>
      run.has(s.received_at) ? { ...s, status: 'unknown' as const, code: 'secret_missing' } : s,
    )
    const r = build({ sources: [probeSource({ samples })] })
    expect(probe(r).gaps).toEqual([])
    expect(probe(r).unknown_reasons).toEqual([{ code: 'secret_missing', count: 4 }])
    expect(r.attention_reasons).toEqual(['consecutive_unknown'])
    const text = renderDailyReport(r)
    expect(text).toContain('没测成的原因：取不到登记的密钥 4 次')
    expect(text.includes('没有数据')).toBe(false)
  })

  test('跨日的空档按当天裁剪：前一天 23:00 最后一条、当天 02:00 才有；当天 22:00 后到第二天 01:00 没有', () => {
    const samples = every5(at(21, 2), at(21, 22, 5))
    const r = build({
      sources: [
        probeSource({
          samples,
          previous: sample(at(20, 23)),
          next: sample(at(22, 1)),
        }),
      ],
    })
    const iso = (t: number) => new Date(t).toISOString()
    expect(probe(r).gaps).toEqual([
      { from: iso(START), to: iso(at(21, 2)) },
      { from: iso(at(21, 22)), to: iso(END) },
    ])
    const text = renderDailyReport(r)
    expect(text).toContain('00:00 到 02:00 没有数据')
    expect(text).toContain('最后一次有数据是 22:00，之后到 24:00 没有数据')
  })

  test('统计到当天结束：最后一条之后一直没有新采样，末端空档补到 24:00', () => {
    const samples = every5(START, at(21, 20, 5))
    const r = build({ sources: [probeSource({ samples, next: null })] })
    expect(probe(r).gaps).toEqual([
      { from: new Date(at(21, 20)).toISOString(), to: new Date(END).toISOString() },
    ])
  })

  test('最多 5 段：留最长的 5 段，按时间排', () => {
    const holes = [1, 3, 5, 7, 9, 11, 13].map((h, i) => [
      at(21, h),
      at(21, h) + (30 + i * 10) * MIN,
    ])
    const samples = every5(START, END, (t) =>
      holes.some(([a, b]) => t > (a as number) && t < (b as number)),
    )
    const r = build({ sources: [probeSource({ samples })] })
    const gaps = probe(r).gaps
    expect(gaps).toHaveLength(5)
    expect(gaps.map((g) => Date.parse(g.from))).toEqual([5, 7, 9, 11, 13].map((h) => at(21, h)))
  })

  test('23:59:59 与 00:00 的采样各归各的天', () => {
    const late = sample(END - 1000)
    const midnight = sample(END)
    const r = build({
      sources: [probeSource({ samples: [...every5(START, END), late], next: midnight })],
    })
    expect(probe(r).planned.ok).toBe(289)
    // 下一天从 00:00 那条开始算，23:59 那条是它的"前一天最后一条"。
    const next = buildDailyReport(
      input({
        date: '2026-12-22',
        day_start: END,
        day_end: at(23, 0),
        now: at(23, 8, 30),
        sources: [probeSource({ samples: [midnight], previous: late, next: null })],
      }),
    )
    expect(next.sources[0]?.kind === 'probe' && next.sources[0].planned.ok).toBe(1)
  })
})

describe('夏令时', () => {
  test('夏令时结束那晚定时库跳过重复的一小时：相邻两次隔 65 分钟但没漏计划，不算空档；真漏了照样算', () => {
    // 按定时库的真实触发摆采样：01:55 之后下一次是 65 分钟后（墙上时间 02:00）。
    const fires = [...every5(START, at(21, 2)), ...every5(at(21, 3), END)].map((s) => s.received_at)
    const runs_between = (_every: number, from: number, to: number) =>
      fires.filter((t) => t >= from && t < to).length
    const samples = fires.map((t) => sample(t))
    const r = build({
      runs_between,
      expected_runs: () => fires.length,
      sources: [probeSource({ samples })],
    })
    expect([probe(r).gaps, probe(r).expected, r.attention]).toEqual([[], fires.length, false])
    // 同一晚 04:00–05:00 真的没有探测：照样是空档。
    const missing = samples.filter((s) => s.received_at <= at(21, 4) || s.received_at >= at(21, 5))
    const g = build({ runs_between, sources: [probeSource({ samples: missing })] })
    expect(probe(g).gaps.map((x) => [x.from, x.to])).toEqual([
      [new Date(at(21, 4)).toISOString(), new Date(at(21, 5)).toISOString()],
    ])
  })
})

describe('应有次数只在能证明时写', () => {
  test('新数据源半天：没有前一天最后一条，不写应有次数，也不把上午当空档', () => {
    const r = build({
      sources: [probeSource({ samples: every5(at(21, 12), END), previous: null })],
    })
    const s = probe(r)
    expect([s.planned.ok, 'expected' in s, s.gaps, r.attention]).toEqual([144, false, [], false])
  })

  test('当天改间隔：计划采样记录的间隔不同，不写应有次数', () => {
    const samples = [
      ...every5(START, at(21, 12)),
      ...every5(at(21, 12), END)
        .filter((_, i) => i % 2 === 0)
        .map((s) => ({ ...s, every_minutes: 10 })),
    ]
    const r = build({ sources: [probeSource({ samples })] })
    expect('expected' in probe(r)).toBe(false)
    expect(probe(r).planned.ok).toBe(144 + 72)
  })

  test('从未推过的推送类数据源：没有样本是资料不足，不写应有次数，不写"一切正常"', () => {
    const r = build({
      sources: [
        probeSource(),
        {
          id: 'feed',
          workspace: 'ws/demo',
          kind: 'push',
          interval_ms: 60 * MIN,
          retention_ms: 7 * DAY,
          samples: [],
          previous: null,
          next: null,
        },
      ],
    })
    const feed = r.sources[1]
    expect(feed?.kind).toBe('push')
    expect([feed?.insufficient, feed && 'expected' in feed, feed?.gaps]).toEqual([true, false, []])
    expect(r.attention_reasons).toEqual(['insufficient'])
    expect(renderDailyReport(r).includes('一切正常')).toBe(false)
  })

  test('手动探测挤掉最早的计划采样：前一天最后一条和当天开头被清掉，不写应有次数；手动单列', () => {
    const manual = every5(at(21, 6), at(21, 6, 30)).map((s) => ({
      ...s,
      planned: false,
      every_minutes: null,
      received_at: s.received_at + 60_000,
    }))
    const planned = every5(at(21, 1), END)
    const r = build({
      sources: [
        probeSource({
          samples: [...planned, ...manual].sort((a, b) => a.received_at - b.received_at),
          previous: null,
        }),
      ],
    })
    const s = probe(r)
    expect([s.planned.ok, s.manual.ok, 'expected' in s]).toEqual([276, 6, false])
  })

  test('实有计划次数比算出的应有次数还多：不写应有次数', () => {
    const r = build({ expected_runs: () => 100 })
    expect('expected' in probe(r)).toBe(false)
  })
})

describe('资料不足', () => {
  test('采样文件中途换成空库（下午又有正常采样）、晚补超过保留期、那天没有采样、采样文件没打开：都写资料不足并要看一眼', () => {
    const cases = [
      build({ library_created_at: at(21, 12), sources: [probeSource({ previous: null })] }),
      build({ now: START + 7 * DAY }),
      build({ sources: [probeSource({ samples: [] })] }),
      build({ library_created_at: null }),
    ]
    for (const r of cases) {
      expect([r.insufficient, r.attention, r.attention_reasons.includes('insufficient')]).toEqual([
        true,
        true,
        true,
      ])
      const text = renderDailyReport(r)
      expect(text.includes('一切正常')).toBe(false)
      expect(text).toContain('资料不足')
    }
    // 对照：建库恰好在零点、补算差 1 毫秒到保留期，都不算资料不足。
    expect(build({ library_created_at: START }).insufficient).toBe(false)
    expect(build({ now: START + 7 * DAY - 1 }).insufficient).toBe(false)
  })
})

describe('装好后的第一份日报', () => {
  test('账本里还没有日报：单凭资料不足不进收件箱，但照样写资料不足、不写一切正常；已经有过日报之后又资料不足要看一眼', () => {
    const fresh = { library_created_at: at(21, 9) }
    const first = build({ ...fresh, earlier_reports: false })
    const text = renderDailyReport(first)
    expect([first.insufficient, first.attention, first.attention_reasons]).toEqual([
      true,
      false,
      [],
    ])
    expect([text.includes('资料不足'), text.includes('一切正常')]).toEqual([true, false])
    const later = build({ ...fresh, earlier_reports: true })
    expect([later.attention, later.attention_reasons]).toEqual([true, ['insufficient']])
    // 第一份里有别的理由（失败的任务）照样要看一眼。
    const failed = build({
      ...fresh,
      earlier_reports: false,
      tasks: { created: 1, done: 0, failed: ['t-1'] },
    })
    expect(failed.attention_reasons).toEqual(['task_failed'])
  })
})

describe('设置有问题的数据源', () => {
  test('读不出来的数据源单列标识、算要看一眼，写"设置有问题，读不出来"、不断言没有监测；好的数据源照常、不列；没有坏的不写', () => {
    const r = build({ invalid_sources: ['broken'] })
    const text = renderDailyReport(r)
    expect([r.invalid_sources, r.attention_reasons, r.sources.map((s) => s.id)]).toEqual([
      ['broken'],
      ['invalid_source'],
      ['site'],
    ])
    expect([
      text.includes('- broken：设置有问题，读不出来，没法知道这一天监测得怎样'),
      text.includes('有数据源的设置有问题，读不出来'),
      text.includes('一切正常'),
      text.includes('- site（ws/demo）'),
    ]).toEqual([true, true, false, true])
    const today = renderDailyReport(r, { today: true })
    expect(today.includes('- broken：设置有问题，读不出来，没法知道今天监测得怎样')).toBe(true)
    const fixed = build()
    expect([
      fixed.invalid_sources,
      fixed.attention,
      renderDailyReport(fixed).includes('broken'),
    ]).toEqual([[], false, false])
  })
})

describe('自动化与其他段', () => {
  const key = (subject: string | undefined) => ({
    role: 'triage-bot',
    rule: 'site-down',
    cond: 'a'.repeat(12),
    subject_key: subjectKey(subject),
  })
  const flip = { lib: '0123456789abcdef', rows: [1, 2, 3], total: 3 }
  const bound = { received_at: '2026-12-21T02:00:00.000Z', lib: '0123456789abcdef', row: 3 }
  const events: ReportAutomationEvent[] = [
    {
      type: 'observation.crossed',
      payload: {
        key: key('home'),
        source: 'site',
        workspace: 'ws/demo',
        outcome: 'opened',
        task: 't-1',
        n: 3,
        samples: flip,
        bound,
        observed_at: bound.received_at,
        day: '2026-12-21',
      },
    },
    {
      type: 'observation.crossed',
      payload: {
        key: key(undefined),
        source: 'site',
        workspace: 'ws/demo',
        outcome: 'attached',
        task: 't-1',
        n: 3,
        samples: flip,
        bound,
        observed_at: bound.received_at,
        day: '2026-12-21',
      },
    },
    {
      type: 'observation.recovered',
      payload: {
        key: key(undefined),
        crossed_seq: 5,
        samples: flip,
        bound,
        observed_at: bound.received_at,
        day: '2026-12-21',
        task: 't-1',
      },
    },
    {
      type: 'automation.fired',
      payload: {
        role: 'morning',
        rule: 'daily',
        day: '2026-12-21',
        trigger: 'schedule',
        target: { workspace: 'ws/demo' },
        planned_at: '2026-12-21T01:00:00.000Z',
        outcome: 'opened',
        task: 't-2',
      },
    },
    {
      type: 'automation.fired',
      payload: {
        role: 'reviewer',
        rule: 'audit',
        day: '2026-12-21',
        trigger: 'delivered',
        target: { task: 't-1', submission_id: 's-0123456789abcdef' },
        outcome: 'opened',
        task: 't-3',
      },
    },
    {
      type: 'automation.fired',
      payload: {
        role: 'reviewer',
        rule: 'audit',
        day: '2026-12-21',
        trigger: 'delivered',
        target: { task: 't-1', submission_id: 's-0123456789abcdee' },
        outcome: 'skipped_limit',
      },
    },
    {
      type: 'automation.fired',
      payload: {
        role: 'triage-bot',
        rule: 'site-down',
        day: '2026-12-21',
        trigger: 'data',
        target: { source: 'site' },
        outcome: 'limit_reached',
      },
    },
    {
      type: 'automation.fired',
      payload: {
        role: 'reviewer',
        rule: 'audit',
        day: '2026-12-21',
        trigger: 'delivered',
        target: { task: 't-1', submission_id: 's-0123456789abcded' },
        outcome: 'misconfigured',
        detail_code: 'external_reader_required',
      },
    },
    {
      type: 'automation.fired',
      payload: {
        role: 'triage-bot',
        rule: 'site-down',
        day: '2026-12-21',
        trigger: 'data',
        target: { source: 'site' },
        outcome: 'observation_limit',
      },
    },
  ]

  test('数据、定时、交付后审查三种触发都计数；交付后审查到上限并入"到上限"；对象只写摘要前 6 位', () => {
    const r = build({ automation: events })
    expect(r.automation).toEqual({
      opened: [
        { role: 'triage-bot', rule: 'site-down', task: 't-1', subject_key: subjectKey('home') },
        { role: 'morning', rule: 'daily', task: 't-2' },
        { role: 'reviewer', rule: 'audit', task: 't-3' },
      ],
      observations: 2,
      limit_reached: [
        { role: 'reviewer', rule: 'audit', count: 1 },
        { role: 'triage-bot', rule: 'site-down', count: 1 },
      ],
      misconfigured: [{ role: 'reviewer', rule: 'audit', count: 1 }],
      observation_limit: [{ role: 'triage-bot', rule: 'site-down', count: 1 }],
    })
    expect(r.attention_reasons).toEqual(['limit_reached', 'misconfigured', 'observation_limit'])
    const text = renderDailyReport(r)
    expect(text).toContain(
      `t-1（triage-bot 的规则 site-down，某个对象（${subjectKey('home').slice(0, 6)}））`,
    )
    expect(text).toContain('t-2（morning 的规则 daily）')
    expect(text.includes('home')).toBe(false)
    expect(text).toContain('往已有任务上加了 2 条监测记录')
  })

  test('只有开单没有受阻：不算要看一眼，但不写"一切正常"', () => {
    const r = build({ automation: events.slice(0, 1) })
    expect(r.attention).toBe(false)
    expect(reportAllClear(r)).toBe(false)
  })

  test('昨天有失败的任务、有开着的只进摘要的条目：要看一眼', () => {
    expect(build({ tasks: { created: 1, done: 0, failed: ['t-9'] } }).attention_reasons).toEqual([
      'task_failed',
    ])
    expect(build({ digest_items: 2 }).attention_reasons).toEqual(['digest_items'])
  })

  test('没有数据源的安装：一切正常的说法不写"监测了 0 个"', () => {
    const r = build({ sources: [] })
    expect(r.insufficient).toBe(false)
    expect(renderDailyReport(r).split('\n')[0]).toBe(
      '2026-12-21 这一天一切正常：没有在监测的数据源；自动化没有建任务；没有在等你的事。',
    )
  })

  test('旁边已写着日期时，总的一句不再写日期和冒号', () => {
    const quiet = buildDailyReport(input({}))
    expect(reportHeadline(quiet, { undated: true }).text).not.toMatch(/2026|这一天|今天/)
    const failed = { ...quiet, attention: true, attention_reasons: ['gap' as const] }
    expect(reportHeadline(failed, { undated: true }).text).toBe('有 1 件事要看一眼')
    expect(reportHeadline(failed).text).toBe('2026-12-21 这一天有 1 件事要看一眼：')
  })

  test('现算今天到现在：统计到此刻为止，末端空档只算到此刻', () => {
    const now = at(21, 15, 2)
    const r = buildDailyReport(
      input({
        now,
        sources: [probeSource({ samples: every5(START, at(21, 15, 5)), next: null })],
      }),
    )
    expect(probe(r).planned.ok).toBe(181)
    expect(probe(r).gaps).toEqual([])
    expect(renderDailyReport(r, { today: true }).split('\n')[0]).toBe(
      '今天到现在一切正常：监测了 1 个数据源共 181 次，都正常；自动化没有建任务；没有在等你的事。',
    )
  })
})

test('调快探测不把昨天正常的半小时计划误报成空档，调慢不漏掉旧空档', () => {
  const half = (s: ReportSample) => ({ ...s, every_minutes: 30 })
  const old = every5(START, END)
    .filter((_, i) => i % 6 === 0)
    .map(half)
  const r = build({
    expected_runs: () => 48,
    sources: [probeSource({ samples: old, previous: half(sample(START - 30 * MIN)) })],
  })
  expect([probe(r).expected, r.attention]).toEqual([48, false])
  const gap = every5(START, END, (t) => t > at(21, 14) && t < at(21, 14, 30))
  const slowed = build({ sources: [probeSource({ interval_ms: 30 * MIN, samples: gap })] })
  expect(slowed.attention_reasons).toEqual(['gap'])
})
test('只有前天的记录不能证明昨天的应有次数', () => {
  const r = build({ sources: [probeSource({ previous: sample(at(19, 23)) })] })
  expect(probe(r).expected).toBeUndefined()
})
test('有新任务或待决定事项时不说一切正常，但不因此多推日报', () => {
  for (const r of [
    build({ tasks: { created: 1, done: 0, failed: [] } }),
    build({ other: { ...input().other, decide_items: 1 } }),
    build({ other: { ...input().other, quiet_others: 1 } }),
  ]) {
    expect([reportAllClear(r), r.attention]).toEqual([false, false])
  }
})

test('零点前后各一次没测成，跨日仍按连续一段算', () => {
  const missed = (t: number) => sample(t, { status: 'unknown', code: 'local_network' })
  const old = probeSource({
    samples: [...every5(START, END - 5 * MIN), missed(END - 5 * MIN)],
    next: missed(END),
    next_measured: sample(END + 5 * MIN),
  })
  const current = probeSource({
    previous: missed(START - 5 * MIN),
    previous_measured: sample(START - 10 * MIN),
    samples: [missed(START), ...every5(START + 5 * MIN, END)],
  })
  for (const s of [old, current])
    expect(build({ sources: [s] }).attention_reasons).toEqual(['consecutive_unknown'])
  const isolated = probeSource({
    samples: [...every5(START, END - 20 * MIN), missed(END - 5 * MIN)],
  })
  expect(build({ sources: [isolated] }).attention_reasons).toEqual(['gap'])
})

test('数据源目录不可读与没有配置数据源不同', () => {
  const r = build({ sources: [], source_directory_unavailable: true })
  expect(r.attention_reasons).toEqual(['insufficient'])
  expect(renderDailyReport(r)).toContain('无法读取数据源目录')
})

test('按采样当时的方式计数，改成推送不抹去当天的探测，也不跨两种方式报空档', () => {
  const src = probeSource({
    kind: 'push',
    interval_ms: null,
    samples: [
      sample(START),
      sample(START + MIN, { planned: false }),
      sample(END - MIN, { code: null, planned: false, every_minutes: null }),
    ],
    next: null,
  })
  const r = build({ sources: [src] })
  expect(r.sources).toMatchObject([
    { kind: 'probe', planned: { ok: 1 }, manual: { ok: 1 }, gaps: [] },
    { kind: 'push', pushed: { ok: 1 }, gaps: [] },
  ])
  expect(r.sources[0]).not.toHaveProperty('expected')
  expect(renderDailyReport(r)).toContain('1 个数据源共 3 次')
  const yesterday = build({
    sources: [
      {
        ...src,
        samples: every5(START, END, (t) => t > at(21, 14) && t < at(21, 16)),
        next: sample(END),
      },
    ],
  })
  expect(yesterday.sources[0]?.kind).toBe('probe')
  expect(yesterday.attention_reasons).toEqual(['gap'])
})

describe('到点自己开始的做法', () => {
  const miss = (n: number, over: Partial<ReportEveryEntry> = {}): ReportEveryEntry => ({
    ...{ state: 'missed', workspace: 'ws/demo', page: 'daily-check', why: '到了上限' },
    ...{ planned: `2026-12-21T${String(n).padStart(2, '0')}:00`, ...over },
  })

  test('都正常时没有这一段，和以前的日报一样；旧日报照样读得出', () => {
    const r = build({ every: [] })
    expect(r).toEqual(build())
    expect('every' in r).toBe(false)
    expect(renderDailyReport(r)).not.toContain('自己开始')
  })

  test('有要看一眼的事、成效也不好时照样写；同样的合成一行，最多列五个时刻', () => {
    const every = [
      ...[8, 9, 10, 11, 12, 13].map((n) => miss(n)),
      miss(9, { state: 'differs', page: 'b-check', why: '交来的选项是“坏”，预期是“好”' }),
      miss(23, { planned: '2026-12-20T23:00', page: 'c-check' }),
    ]
    const quiet = build({ every })
    expect([quiet.attention, reportAllClear(quiet)]).toEqual([false, false])
    const text = renderDailyReport(quiet)
    expect(text.split('\n')[0]).toBe(
      '2026-12-21 这一天到点自己开始的做法有 7 次没开成、1 次和预期不同，见下面。',
    )
    const lines = [
      '- ws/demo 的 daily-check：6 次（最近是 09:00、10:00、11:00、12:00、13:00）没开成，到了上限。',
      '- ws/demo 的 c-check：2026-12-20 23:00 那次没开成，到了上限。',
      '- ws/demo 的 b-check：09:00 那次和预期不同，交来的选项是“坏”，预期是“好”。',
    ]
    for (const line of lines) expect(text).toContain(line)
    const loud = renderDailyReport(
      build({ every, tasks: { created: 0, done: 0, failed: ['t-20261221-000000-000000'] } }),
    )
    for (const line of lines) expect(loud).toContain(line)
  })

  test('太多时只列五十行，写明还有几次', () => {
    const r = build({
      every: Array.from({ length: 53 }, (_, i) => miss(9, { page: `page-${i}` })),
    })
    expect([r.every?.rows.length, r.every?.more]).toEqual([50, 3])
    expect(renderDailyReport(r)).toContain('还有 3 次没列出')
  })
})
