import { describe, expect, test } from 'bun:test'
import { target, type World } from './observations-e2e-fixtures.ts'
import {
  downgradeObservations,
  hourly,
  lateShown,
  restartAt,
  sameYearFallBack,
  send,
  stored,
  withWorld,
} from './outcomes-e2e-clock-fixtures.ts'
import {
  addDays,
  at,
  dayOf,
  dayOfTally,
  daysAgo,
  HOUR,
  keepHome,
  lastSpringForward,
  MIN,
  NY,
  type OutcomeRecord,
  outcomeItems,
  outcomesOf,
  outcomeWorld,
  probeSource,
  pushSource,
  reportOf,
  sentenceOf,
  writeDecision,
} from './outcomes-e2e-fixtures.ts'

/**
 * 决策成效不开模型的端到端总验收（add-decision-outcomes 第 9 节）：9.8 时间边界。
 *
 * 每个用例一个子进程中枢、一个假时钟、一个数据目录，互不共用，所以并行跑。F 是定下的那天，观察期从 F 的第二天起。
 * 每个"不完整""没有""不重判"都在同一个中枢里配一份走同样路径、结果相反的对照。
 *
 * 不在这里重写的：各间隔在夏令时两天的计划次数、回拨不到一分钟不算、每种删除怎么推进覆盖起点，见
 * `packages/hub/test/outcomes-daily.test.ts` 与 `observations-coverage.test.ts`；升级前的探测采样没记判据
 * （口径改过）见 `packages/core/test/outcomes-tally.test.ts`。
 */

const TIMEOUT = 300_000

const only = async (w: World, decision: string): Promise<OutcomeRecord> => {
  const all = await outcomesOf(w, decision)
  if (all.length !== 1 || !all[0]) throw new Error('应恰好一份成效')
  return all[0]
}
const iso = (t: number) => new Date(t).toISOString()
const D = (name: string) => `internal/decisions/${name}`
/** 每天的原因（完整的天是空列表）。 */
const reasonsOf = (o: OutcomeRecord) => o.tallies.map((t) => [t.date, [...t.reasons]])
const countsOf = (o: OutcomeRecord) => o.tallies.map((t) => [t.counted, t.bad])
/** F 08:30 那一批定下后停机到当晚，起来先推一次：与场景无关的十几个小时不逐时走。 */
const fixThenEvening = async (w: World, F: string, send1: () => Promise<void>) => {
  await w.advance(at(F, 8, 31) - w.now)
  await reportOf(w, addDays(F, -1))
  await restartAt(w, at(F, 21, 59))
  await send1()
}
/** 停机到 `date` 08:29，再走过 08:30 那一批，等 `report` 那天的日报。 */
const morningBatch = async (w: World, date: string, report: string) => {
  await restartAt(w, at(date, 8, 29))
  await w.advance(2 * MIN)
  await reportOf(w, report)
}
const reportDates = async (w: World) =>
  (await w.events()).filter((e) => e.type === 'report.daily').map((e) => String(e.payload.date))

describe('9.8 时间边界', () => {
  const STEP = 5 * MIN
  /** 春天 02:00 直接到 03:00：23 小时，276 次。秋天 01:00–02:00 过两遍、只按一遍探测：25 小时，288 次。 */
  const switches = [
    {
      name: '拨快一小时（23 小时）',
      day: lastSpringForward(),
      hours: 23,
      runs: 276,
      repeat: false,
    },
    { name: '拨慢一小时（25 小时）', day: sameYearFallBack(), hours: 25, runs: 288, repeat: true },
  ]
  for (const s of switches) {
    test.concurrent(
      `纽约时区，观察日是${s.name}：每 5 分钟的计划探测恰好 ${s.runs} 次、时段逐个对上 → 完整、不报空档、达标；至少 ${s.runs + 1} 次的度量定下时被拒；同一天推送断了 4 小时的那份照样列出空档`,
      async () => {
        const F = addDays(s.day, -1)
        const J = addDays(s.day, 1)
        const dayStart = at(s.day, 0, 0, NY)
        const dayEnd = at(J, 0, 0, NY)
        expect((dayEnd - dayStart) / HOUR).toBe(s.hours)
        const site = await target(200)
        try {
          await withWorld(
            () => outcomeWorld(at(F, 8, 0, NY) - 1000, { tz: NY }),
            async (w) => {
              await w.start()
              await probeSource(w, 'site', site.url(), 5)
              await pushSource(w, 'feed', 60)
              const base = { decided_on: addDays(F, -1), judge_on: J }
              await writeDecision(w, D('site'), {
                ...base,
                title: '官网',
                measure: { source: 'site', min_samples: s.runs },
              })
              await writeDecision(w, D('too-many'), {
                ...base,
                title: '次数定多了',
                measure: { source: 'site', min_samples: s.runs + 1 },
              })
              await writeDecision(w, D('feed'), {
                ...base,
                title: '订阅',
                measure: { source: 'feed', min_samples: 10 },
              })

              // 这一天应有的探测时刻：春天从 0 点起每 5 分钟一次不断；秋天 01:55 之后隔一个重复的钟点再接着。
              const planned = Array.from(
                { length: s.runs },
                (_, i) => dayStart + i * STEP + (s.repeat && i >= 24 ? HOUR : 0),
              )
              // 对照：订阅在 10:00 之后断到 14:00，这一段是真的空档。
              const cut = [at(s.day, 10, 0, NY), at(s.day, 14, 0, NY)] as const
              // F 08:30 那一批定下后先停机，22:00 再起：观察日前后各留两小时以上照常探测，其余时间不必逐次走。
              await w.runTo(at(F, 8, 35, NY), STEP, 1)
              await reportOf(w, addDays(F, -1))
              await restartAt(w, at(F, 22, 0, NY) - 1000)
              // 整点推一次订阅。秋天 01:55 之后重复的那个钟点里没有计划探测，其余每 5 分钟恰好一次。
              const repeated = s.repeat ? dayStart + 2 * HOUR : null
              await w.runTo(at(F, 22, 0, NY), STEP, 1)
              const initialRequests = site.requests.length
              for (;;) {
                if (w.now <= cut[0] || w.now >= cut[1]) await send(w, 'feed')
                if (w.now >= at(J, 3, 0, NY)) break
                if (repeated !== null && w.now + HOUR === repeated) {
                  await w.steps(STEP, 11, 1)
                  await w.steps(STEP, 12, 0)
                  await send(w, 'feed')
                  await w.steps(STEP, 1, 1)
                } else await w.steps(STEP, 12, 1)
              }
              // 除观察日外，还走了前晚 22:05 至 23:55 和次日 00:00 至 03:00，共 60 次。
              expect(site.requests.length - initialRequests).toBe(s.runs + 60)
              await restartAt(w, at(J, 9, 0, NY))
              await reportOf(w, s.day)

              const seen = (
                await w.sampleRows(
                  "SELECT received_at FROM samples WHERE source = 'site' AND received_at >= ? AND received_at < ? ORDER BY id",
                  dayStart,
                  dayEnd,
                )
              ).map((r) => Number(r.received_at))
              expect(seen).toEqual(planned)
              const o = await only(w, D('site'))
              expect([o.fixed.timezone, o.fixed.fixed_on, o.fixed.first_day]).toEqual([
                NY,
                F,
                s.day,
              ])
              expect(o.tallies.map(dayOfTally)).toEqual([
                {
                  date: s.day,
                  complete: true,
                  reasons: [],
                  counted: s.runs,
                  bad: 0,
                  unknown: 0,
                  gaps: [],
                },
              ])
              expect([o.judged?.verdict, o.judged?.judged_on]).toEqual(['met', J])

              // 对照：多要一次就凑不够，没有定下，只有一条"没能生效"。
              expect(await outcomesOf(w, D('too-many'))).toEqual([])
              const refused = (await w.events()).filter(
                (e) => e.type === 'inbox.item_created' && e.payload.source_ref === D('too-many'),
              )
              expect(refused.map((e) => e.payload.reason)).toEqual(['samples_unreachable'])
              // 对照：同一天、同一中枢，真的断了就列出这一段。
              const feed = await only(w, D('feed'))
              expect(feed.tallies.map((t) => [t.reasons, t.gaps])).toEqual([
                [['gap'], [{ from: iso(cut[0]), to: iso(cut[1]) }]],
              ])
              expect(feed.judged?.verdict).toBe('insufficient')
              await w.stop()
            },
          )
        } finally {
          await site.close()
        }
      },
      TIMEOUT,
    )
  }

  test.concurrent(
    '判定日 08:30 中枢关着、当天 10:00 启动：启动后补发那一批，照常判达标，不标补判',
    async () => {
      const F = daysAgo(20)
      const O = addDays(F, 1)
      const J = addDays(F, 2)
      await withWorld(
        () => outcomeWorld(at(F, 7, 59)),
        async (w) => {
          await w.start()
          await pushSource(w, 'feed', 60)
          await writeDecision(w, D('feed'), {
            title: '订阅',
            decided_on: addDays(F, -1),
            measure: { source: 'feed', min_samples: 24 },
            judge_on: J,
          })
          await fixThenEvening(w, F, () => send(w, 'feed'))
          await hourly(w, at(J, 0, 5), () => send(w, 'feed'))
          // 关机前还在测；10:00 启动后才判。
          expect((await only(w, D('feed'))).judged).toBeNull()
          await restartAt(w, at(J, 10))
          await reportOf(w, O)
          const o = await only(w, D('feed'))
          expect([countsOf(o), reasonsOf(o)]).toEqual([[[24, 0]], [[O, []]]])
          expect([o.judged?.verdict, o.judged?.judged_on]).toEqual(['met', J])
          expect(await lateShown(w, o)).toEqual({ api: false, cli: false })
          await w.stop()
        },
      )
    },
    TIMEOUT,
  )

  test.concurrent(
    '关到判定日后第 3 天才启动：只补最近一次日报，补记后判定并标补判；观察日数据齐的照常判达标，观察期落在停机里的证据不足、逐天写明缺什么',
    async () => {
      const F = daysAgo(20)
      const O = addDays(F, 1)
      const J = addDays(F, 2)
      const LONG_J = addDays(O, 3)
      const BACK = addDays(J, 3)
      await withWorld(
        () => outcomeWorld(at(F, 7, 59)),
        async (w) => {
          await w.start()
          await pushSource(w, 'feed', 60)
          const base = { decided_on: addDays(F, -1) }
          await writeDecision(w, D('whole'), {
            ...base,
            title: '订阅按时到（观察一天）',
            measure: { source: 'feed', min_samples: 24 },
            judge_on: J,
          })
          await writeDecision(w, D('broken'), {
            ...base,
            title: '订阅按时到（观察三天）',
            measure: { source: 'feed', min_samples: 24, observe_days: 3 },
            judge_on: LONG_J,
          })
          await fixThenEvening(w, F, () => send(w, 'feed'))
          await hourly(w, at(J, 0, 5), () => send(w, 'feed'))
          expect(
            (await outcomesOf(w, D('whole'))).map((o) => [o.tallies.length, o.judged]),
          ).toEqual([[0, null]])
          await restartAt(w, at(BACK, 10))
          const report = await reportOf(w, addDays(BACK, -1))

          const whole = await only(w, D('whole'))
          expect([countsOf(whole), reasonsOf(whole)]).toEqual([[[24, 0]], [[O, []]]])
          expect([whole.judged?.verdict, whole.judged?.judged_on]).toEqual(['met', BACK])
          expect(await lateShown(w, whole)).toEqual({ api: true, cli: true })

          const broken = await only(w, D('broken'))
          const missing = [
            { date: J, reasons: ['gap' as const] },
            { date: addDays(J, 1), reasons: ['no_samples' as const, 'gap' as const] },
          ]
          expect(broken.judged).toEqual({
            record: broken.record,
            verdict: 'insufficient',
            judged_on: BACK,
            missing: { days: missing },
          })
          expect(countsOf(broken)).toEqual([
            [24, 0],
            [1, 0],
            [0, 0],
          ])
          expect(broken.tallies.map((t) => t.gaps)).toEqual([
            [],
            [{ from: iso(at(J)), to: iso(at(addDays(J, 1))) }],
            [{ from: iso(at(addDays(J, 1))), to: iso(at(addDays(J, 2))) }],
          ])
          expect(await lateShown(w, broken)).toEqual({ api: true, cli: true })
          // 停机的几天只补最近一份日报；只有证据不足的那份进收件箱，说的就是共享人话函数那一句。
          expect(await reportDates(w)).toEqual([addDays(F, -1), F, addDays(BACK, -1)])
          expect(
            report.payload.outcomes
              ?.map((r: { record: string; verdict: string }) => [r.record, r.verdict])
              .sort(),
          ).toEqual(
            [
              [whole.record, 'met'],
              [broken.record, 'insufficient'],
            ].sort(),
          )
          const items = await outcomeItems(w)
          expect(items.map((i) => i.id)).toEqual([`oc.${broken.record}`])
          expect(items[0]?.body.includes(sentenceOf(broken))).toBe(true)
          await w.stop()
          await keepHome(w, {
            dir: '9.8-late',
            title: '关机到判定日之后才启动：两份都是补判，一份达标、一份证据不足',
            observe_days: [O, J, addDays(J, 1)],
            judge_day: `${J}（一天）、${LONG_J}（三天）`,
            timeline: `${F} 成效目标生效，${O} 起观察；一天的那份 ${J} 该判，三天的那份 ${LONG_J} 该判；${J} 00:05 关机，${BACK} 10:00 启动时才判`,
            timezone: 'Asia/Shanghai',
            pages: [
              { page: `/ui/outcomes/${whole.record}`, shows: `达标（补判），${O} 有效 24 次` },
              {
                page: `/ui/outcomes/${broken.record}`,
                shows: `证据不足（补判），写明 ${J} 和 ${addDays(J, 1)} 缺什么`,
              },
              {
                page: `/ui/reports/${addDays(BACK, -1)}`,
                shows: '日报的成效判定一节两行，都标补判',
              },
              { page: '/ui/projects/demo', shows: '“最近判定的”两条，都标补判' },
              { page: '/ui/inbox', shows: '成效提醒只有证据不足那一条' },
            ],
          })
        },
      )
    },
    TIMEOUT,
  )

  test.concurrent(
    '判定后把时钟拨回判定日前一天，往观察日里补推一批坏数据再前进：不重判，已记的天与结论逐字不变；之后新一天的日报照常生成',
    async () => {
      const F = daysAgo(20)
      const O = addDays(F, 1)
      const J = addDays(F, 2)
      await withWorld(
        () => outcomeWorld(at(F, 7, 59)),
        async (w) => {
          await w.start()
          await pushSource(w, 'feed', 60)
          await writeDecision(w, D('feed'), {
            title: '订阅',
            decided_on: addDays(F, -1),
            measure: { source: 'feed', min_samples: 24 },
            judge_on: J,
          })
          await fixThenEvening(w, F, () => send(w, 'feed'))
          await hourly(w, at(J, 0, 5), () => send(w, 'feed'))
          await morningBatch(w, J, O)
          const before = await only(w, D('feed'))
          expect([before.judged?.verdict, countsOf(before)]).toEqual(['met', [[24, 0]]])
          expect(await stored(w, 'feed', at(O), at(J))).toEqual({ all: 24, bad: 0 })

          await restartAt(w, at(O, 11, 59))
          await hourly(w, at(O, 14, 5), () => send(w, 'feed', 10, 'fail'))
          // 补推的确实落在观察日里：重算的话会变成 54 次里坏 30 次。
          expect(await stored(w, 'feed', at(O), at(J))).toEqual({ all: 54, bad: 30 })
          await morningBatch(w, J, O)
          expect(await only(w, D('feed'))).toEqual(before)
          // 对照：再往前一天，新日期的日报照常生成，仍不重判。
          await morningBatch(w, addDays(J, 1), J)
          expect(await reportDates(w)).toEqual([addDays(F, -1), F, O, J])
          expect(await only(w, D('feed'))).toEqual(before)
          // outcomesOf 只取第一次判定，另数所有判定事件。
          expect(
            (await w.events()).filter(
              (e) => e.type === 'outcome.judged' && e.payload.record === before.record,
            ),
          ).toHaveLength(1)
          await w.stop()
        },
      )
    },
    TIMEOUT,
  )

  test.concurrent(
    '还没记的两天之间跨午夜倒退（次日 00:05 → 当日 23:55 → 次日 00:10）：两天都记"拿不到全部数据"，到期证据不足只列这两天；倒退前没推过次日数据的另一份三天都完整',
    async () => {
      const F = daysAgo(20)
      const D1 = addDays(F, 1)
      const D2 = addDays(F, 2)
      const D3 = addDays(F, 3)
      const J = addDays(F, 4)
      await withWorld(
        () => outcomeWorld(at(F, 7, 59)),
        async (w) => {
          await w.start()
          for (const id of ['jumped', 'steady']) {
            await pushSource(w, id, 480)
            await writeDecision(w, D(id), {
              title: id,
              decided_on: addDays(F, -1),
              measure: { source: id, min_samples: 7, observe_days: 3 },
              judge_on: J,
            })
          }
          const both = async () => {
            await send(w, 'jumped')
            await send(w, 'steady')
          }
          /** 停机到某一刻，起来推一次（每 8 小时一次的推送，断不到 20 小时不算空档）。 */
          const visit = async (t: number) => {
            await restartAt(w, t)
            await both()
          }
          await fixThenEvening(w, F, both)
          await visit(at(D1, 10))
          // 只有 jumped 在次日 00:05 写过一条，再拨回当日 23:55。
          await restartAt(w, at(D2, 0, 5))
          await send(w, 'jumped')
          await visit(at(D1, 23, 55))
          await w.advance(15 * MIN)
          expect(w.now).toBe(at(D2, 0, 10))
          await both()
          await visit(at(D2, 9))
          await reportOf(w, D1)
          await visit(at(D2, 18))
          await visit(at(D3, 9))
          await reportOf(w, D2)
          await visit(at(D3, 18))
          await morningBatch(w, J, D3)

          const jumped = await only(w, D('jumped'))
          expect(reasonsOf(jumped)).toEqual([
            [D1, ['not_covered']],
            [D2, ['not_covered']],
            [D3, []],
          ])
          expect(countsOf(jumped)).toEqual([
            [2, 0],
            [4, 0],
            [2, 0],
          ])
          expect(jumped.judged).toEqual({
            record: jumped.record,
            verdict: 'insufficient',
            judged_on: J,
            missing: {
              days: [D1, D2].map((date) => ({ date, reasons: ['not_covered' as const] })),
            },
          })
          const steady = await only(w, D('steady'))
          expect([reasonsOf(steady), countsOf(steady), steady.judged?.verdict]).toEqual([
            [
              [D1, []],
              [D2, []],
              [D3, []],
            ],
            [
              [2, 0],
              [3, 0],
              [2, 0],
            ],
            'met',
          ])
          await w.stop()
        },
      )
    },
    TIMEOUT,
  )

  test.concurrent(
    '保留 2 天、每天 07:00 推一次：统计每一天时前一天那条都已到期清掉，三天仍都完整，到期达标',
    async () => {
      const F = daysAgo(20)
      const days = [1, 2, 3].map((n) => addDays(F, n))
      const J = addDays(F, 4)
      await withWorld(
        () => outcomeWorld(at(F, 6, 59)),
        async (w) => {
          await w.start()
          await pushSource(w, 'daily', 1440, { retention: 2 })
          await writeDecision(w, D('daily'), {
            title: '每日一推',
            decided_on: addDays(F, -1),
            measure: { source: 'daily', min_samples: 3, observe_days: 3 },
            judge_on: J,
          })
          for (const [i, date] of [F, ...days, J].entries()) {
            if (i > 0) await restartAt(w, at(date, 7) - 1000)
            await w.advance(at(date, 7) - w.now)
            await send(w, 'daily')
            await w.advance(at(date, 8, 31) - w.now)
            await reportOf(w, addDays(date, -1))
            // 保留期真的生效：此刻只剩昨天和今天两条，统计昨天时前天那条已经清掉。
            const left = await w.sampleRows('SELECT received_at FROM samples ORDER BY id')
            expect(left.map((r) => dayOf(Number(r.received_at)))).toEqual(
              i === 0 ? [F] : [addDays(date, -1), date],
            )
          }
          const o = await only(w, D('daily'))
          expect(o.tallies.map(dayOfTally)).toEqual(
            days.map((date) => ({
              date,
              complete: true,
              reasons: [],
              counted: 1,
              bad: 0,
              unknown: 0,
              gaps: [],
            })),
          )
          expect([o.judged?.verdict, o.judged?.judged_on]).toEqual(['met', J])
          await w.stop()
        },
      )
    },
    TIMEOUT,
  )

  test.concurrent(
    '第一小时 5 条全坏后把保留从 2 天改成 90 天，第三天 01:00 才补记：那 5 条已到期，这一天"拿不到全部数据"、证据不足而不是达标；一直保留 90 天的同样数据判未达标',
    async () => {
      const F = daysAgo(20)
      const O = addDays(F, 1)
      const J = addDays(F, 2)
      const THIRD = addDays(F, 3)
      await withWorld(
        () => outcomeWorld(at(F, 8, 0)),
        async (w) => {
          await w.start()
          await pushSource(w, 'short', 60, { retention: 2 })
          await pushSource(w, 'kept', 60, { retention: 90 })
          for (const id of ['short', 'kept']) {
            await writeDecision(w, D(id), {
              title: id,
              decided_on: addDays(F, -1),
              measure: { source: id },
              judge_on: J,
            })
          }
          const both = async (t: number) => {
            for (const id of ['short', 'kept']) {
              await send(w, id, 5, t === at(O, 0, 30) ? 'fail' : 'ok')
            }
          }
          await fixThenEvening(w, F, () => both(w.now))
          await hourly(w, at(O, 0, 45), both, 30 * MIN)
          const edit = await w.rd(['source', 'edit', 'short', '--retention-days', '90'])
          expect(edit.code).toBe(0)
          expect(edit.json?.data?.source?.retention_days).toBe(90)
          await hourly(w, at(J, 0, 45), both, 30 * MIN)
          // 停机前两份在观察日都是 120 条坏 5 条。
          for (const id of ['short', 'kept']) {
            expect(await stored(w, id, at(O), at(J))).toEqual({ all: 120, bad: 5 })
          }
          // 第三天 01:00 时，01:30 那批即使只保留两天也还在。直接核对修改前后两批的到期时间。
          const expiry = await w.sampleRows(
            "SELECT DISTINCT received_at, expires_at FROM samples WHERE source = 'short' AND received_at IN (?, ?) ORDER BY received_at",
            at(O, 0, 30),
            at(O, 1, 30),
          )
          expect(expiry.map((r) => [Number(r.received_at), Number(r.expires_at)])).toEqual([
            [at(O, 0, 30), at(O, 0, 30) + 2 * 24 * HOUR],
            [at(O, 1, 30), at(O, 1, 30) + 90 * 24 * HOUR],
          ])
          await restartAt(w, at(THIRD, 1))
          await reportOf(w, O)

          const short = await only(w, D('short'))
          expect([countsOf(short), reasonsOf(short)]).toEqual([[[115, 0]], [[O, ['not_covered']]]])
          expect(short.judged).toEqual({
            record: short.record,
            verdict: 'insufficient',
            judged_on: THIRD,
            missing: { days: [{ date: O, reasons: ['not_covered'] }] },
          })
          const kept = await only(w, D('kept'))
          expect([countsOf(kept), reasonsOf(kept), kept.judged?.verdict]).toEqual([
            [[120, 5]],
            [[O, []]],
            'missed',
          ])
          await w.stop()
        },
      )
    },
    TIMEOUT,
  )

  test.concurrent(
    '观察期第一天上午从旧版采样文件升级：升级当天"拿不到全部数据"；第二天同样停起一次但不换文件，照常完整；到期证据不足只列升级当天',
    async () => {
      const F = daysAgo(20)
      const D1 = addDays(F, 1)
      const D2 = addDays(F, 2)
      const J = addDays(F, 3)
      await withWorld(
        () => outcomeWorld(at(F, 7, 59)),
        async (w) => {
          await w.start()
          await pushSource(w, 'feed', 480)
          await writeDecision(w, D('feed'), {
            title: '订阅',
            decided_on: addDays(F, -1),
            measure: { source: 'feed', min_samples: 6, observe_days: 2 },
            judge_on: J,
          })
          const tick = () => send(w, 'feed')
          // 每 8 小时该推一次：断不到 20 小时不算空档，中间停机跳过。
          await fixThenEvening(w, F, tick)
          await restartAt(w, at(D1, 6))
          await tick()
          await w.stop()
          expect(await downgradeObservations(w)).toEqual({ coverage: false, explicit: false })
          w.now = at(D1, 7, 30)
          await w.start()
          await tick()
          // 升级后第一次写入的时刻就是覆盖起点；旧行都还在。
          const cover = await w.sampleRows('SELECT source, covered_after FROM coverage')
          expect(cover.map((c) => [c.source, Number(c.covered_after)])).toEqual([
            ['feed', at(D1, 7, 30)],
          ])
          expect((await stored(w, 'feed', at(D1), at(D1, 7))).all).toBe(1)
          // 第二天同样的停机与启动，不动采样文件。
          await restartAt(w, at(D1, 18))
          await tick()
          await restartAt(w, at(D2, 6))
          await tick()
          await restartAt(w, at(D2, 7, 30))
          await tick()
          await restartAt(w, at(D2, 18))
          await tick()
          await morningBatch(w, J, D2)

          const o = await only(w, D('feed'))
          expect(o.tallies.map(dayOfTally)).toEqual(
            [D1, D2].map((date) => ({
              date,
              complete: date === D2,
              reasons: date === D2 ? [] : ['not_covered' as const],
              counted: 3,
              bad: 0,
              unknown: 0,
              gaps: [],
            })),
          )
          expect(o.judged).toEqual({
            record: o.record,
            verdict: 'insufficient',
            judged_on: J,
            missing: { days: [{ date: D1, reasons: ['not_covered'] }] },
          })
          await w.stop()
        },
      )
    },
    TIMEOUT,
  )
})
