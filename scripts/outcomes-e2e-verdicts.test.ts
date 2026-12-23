import { afterAll, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { canonicalJson } from '../packages/core/src/deliverables/version.ts'
import { judgeOutcome } from '../packages/core/src/outcomes/judge.ts'
import { measureDigest, targetBasisPoints } from '../packages/core/src/outcomes/measure.ts'
import { unfixableWords } from '../packages/core/src/outcomes/words.ts'
import { marker, type Target, target, type World } from './observations-e2e-fixtures.ts'
import {
  addDays,
  at,
  checkedDetail,
  createdItems,
  dayOf,
  dayOfTally,
  daysAgo,
  keepHome,
  MIN,
  measureOf,
  type OutcomeRecord,
  outcomeItems,
  outcomes,
  outcomesOf,
  outcomeWorld,
  probeSource,
  push,
  pushSource,
  reportOf,
  sentenceOf,
  sourceKey,
  WS,
  writeDecision,
} from './outcomes-e2e-fixtures.ts'

/**
 * 决策成效不开模型的端到端总验收（add-decision-outcomes 第 9 节）：9.3 三组数据三种结论。
 *
 * 两个库，各自一个子进程中枢与假时钟，连续推进（不停机，除非场景要求停机）：
 * - A 库：三个数据源同一观察日——探测每 5 分钟坏 2 次（达标）、推送 100 条坏 3 条（未达标）、推送只到 20 条（证据不足）。
 * - B 库：探测每 15 分钟——次数注定不够的度量定下时被拒；观察日中途改探测地址；观察 3 天的度量第 2 天改松目标被截断；
 *   观察日 14:00–16:00 停中枢。
 * 等于目标的边界、小数目标、手动探测与角色写的数据不算由 `packages/core/test/outcomes-judge.test.ts`、
 * `outcomes-tally.test.ts` 与 `packages/hub/test/outcomes-daily.test.ts` 覆盖，这里不重写。
 *
 * 9.9 失败输出检查：`RAINDOWN_E2E_BREAK=9.3` 时故意改坏 A 库的一个断言（`9.3-leak` 是直接比较原文的正向对照），并把推送数据里的标记串、接入密钥和本人凭据
 * 追加到 `RAINDOWN_E2E_LEAK_FILE`，由 `outcomes-e2e-output.test.ts` 在失败输出里搜。平时都不生效。
 */

const BREAK = process.env.RAINDOWN_E2E_BREAK ?? ''
const leak = (kind: string, value: string) => {
  const file = process.env.RAINDOWN_E2E_LEAK_FILE
  if (BREAK.startsWith('9.3') && file) appendFileSync(file, `${kind} ${value}\n`)
}

const ocxId = (decision: string, m: Parameters<typeof measureOf>[0], judgeOn: string) =>
  `ocx.${createHash('sha256')
    .update(canonicalJson([WS, decision, measureDigest(measureOf(m) as never, judgeOn)]))
    .digest('hex')
    .slice(0, 12)}`

const only = (xs: OutcomeRecord[]) => {
  if (xs.length !== 1 || !xs[0]) throw new Error('应恰好一份成效')
  return xs[0]
}

describe('9.3 三组数据三种结论', () => {
  const worlds: World[] = []
  const targets: Target[] = []
  afterAll(async () => {
    for (const t of targets) await t.close()
    for (const w of worlds) await w.close()
  }, 60_000)

  // A 库分两个用例跑同一个世界：前一个从定下跑到观察日中午，后一个跑完观察日并到判定，单个用例不贴着时限。
  let A:
    | {
        F: string
        O: string
        J: string
        w: World
        keys: { orders: string; feed: string }
        mark: string
        decisions: { met: string; missed: string; short: string }
        tick: () => Promise<void>
      }
    | undefined

  test('A 库准备：三份度量在观察日前一天那一批定下，跑到观察日中午时三份都在观察中、观察日零点到中午前探测 144 次', async () => {
    const F = daysAgo(26)
    const O = addDays(F, 1)
    const J = addDays(F, 2)
    const STEP = 5 * MIN
    const w = await outcomeWorld(at(F, 7, 0))
    worlds.push(w)
    const site = await target(200)
    targets.push(site)
    await w.start()
    await probeSource(w, 'site', site.url(), 5)
    await pushSource(w, 'orders', 30)
    await pushSource(w, 'feed', 60)
    const keys = { orders: await sourceKey(w, 'orders'), feed: await sourceKey(w, 'feed') }
    const mark = marker('outcome')
    const decisions = {
      met: 'internal/decisions/site-ok',
      missed: 'internal/decisions/orders-ok',
      short: 'internal/decisions/feed-ok',
    }
    for (const [key, source, title] of [
      ['met', 'site', '官网探测'],
      ['missed', 'orders', '订单推送'],
      ['short', 'feed', '订阅推送'],
    ] as const) {
      await writeDecision(w, decisions[key], {
        title,
        decided_on: addDays(F, -1),
        measure: { source },
        judge_on: J,
      })
    }

    // 观察日 O：探测第 40、200 个计划时刻坏一次（不连续）；orders 第 i 个时刻推一条（共 100 条，第 10、50、90 条坏），
    // 观测时间各不相同；feed 每 72 分钟推一条（共 20 条）。观察日前后照常频率：orders 每 15 分钟、feed 每 60 分钟。
    const bads = new Set([40, 200])
    const ordersAt = new Map<number, number>()
    for (let k = 0; k < 100; k++) ordersAt.set(Math.floor((k * 288) / 100), k)
    const sendOrders = async (t: number, k: number | null) => {
      const bad = k !== null && [10, 50, 90].includes(k)
      const status = await push(
        w,
        'orders',
        [
          {
            status: bad ? 'fail' : 'ok',
            observed_at: new Date(t).toISOString(),
            text: `${mark} 订单`,
            fields: { note: `${mark} 字段` },
          },
        ],
        keys.orders,
      )
      expect(status).toBe(200)
    }
    const sendFeed = async () => {
      expect(await push(w, 'feed', [{ status: 'ok' }], keys.feed)).toBe(200)
    }
    // 观察日前：F 07:00 起各推一条，之后照常频率，跨过 F 08:30 那一批（定下）。
    await sendOrders(w.now, null)
    await sendFeed()
    const feedAt = new Set(Array.from({ length: 20 }, (_, k) => Math.floor((k * 288) / 20)))
    const tick = async () => {
      const i = Math.round((w.now + STEP - at(O)) / STEP)
      const inside = i >= 0 && i < 288
      if (inside) site.status(bads.has(i) ? 503 : 200)
      await w.steps(STEP, 1, 1)
      site.status(200)
      if (inside) {
        const k = ordersAt.get(i)
        if (k !== undefined) await sendOrders(w.now, k)
        if (feedAt.has(i)) await sendFeed()
      } else {
        const minutes = Math.round((w.now - at(dayOf(w.now))) / MIN)
        if (minutes % 15 === 0) await sendOrders(w.now, null)
        if (minutes % 60 === 0) await sendFeed()
      }
    }
    A = { F, O, J, w, keys, mark, decisions, tick }
    while (w.now < at(O, 12, 0)) await tick()
    const pending = await outcomes(w)
    expect(pending.map((o) => [o.decision, o.fixed.fixed_on, o.judged]).sort()).toEqual(
      [
        [decisions.met, F, null],
        [decisions.missed, F, null],
        [decisions.short, F, null],
      ].sort(),
    )
    const half = await w.sampleRows(
      'SELECT count(*) AS n FROM samples WHERE source = ? AND received_at >= ? AND received_at < ?',
      'site',
      at(O),
      at(O, 12, 0),
    )
    expect(Number(half[0]?.n)).toBe(144)
  }, 300_000)

  test('A 库同一观察日：探测 288 次坏 2 次 → 达标；推送 100 条坏 3 条 → 未达标；推送只到 20 条（间隔 60 分钟、全天均匀）→ 证据不足（只有 20 次）且不是未达标；收件箱只为后两份各开一条', async () => {
    if (!A) throw new Error('A 库准备没有跑完')
    const { F, O, J, w, keys, mark, decisions, tick } = A
    while (w.now < at(J, 8, 35)) await tick()

    // 观察日的原始采样：探测 288 次坏 2 次；orders 100 条坏 3 条、观测时间各不相同；feed 20 条。
    const inO = async (source: string) =>
      (
        await w.sampleRows(
          'SELECT status, observed_at FROM samples WHERE source = ? AND received_at >= ? AND received_at < ?',
          source,
          at(O),
          at(J),
        )
      ).map((r) => ({ status: String(r.status), observed: r.observed_at }))
    const siteO = await inO('site')
    const ordersO = await inO('orders')
    const feedO = await inO('feed')
    expect([
      siteO.length,
      siteO.filter((s) => s.status === 'fail').length,
      ordersO.length,
      ordersO.filter((s) => s.status === 'fail').length,
      new Set(ordersO.map((s) => s.observed)).size,
      feedO.length,
    ]).toEqual([288, 2, 100, 3, 100, 20])
    // 推送数据里的标记串确实进了采样库（之后在账本、接口与页面里都找不到）。
    const stored = await w.sampleRows(
      "SELECT count(*) AS n FROM samples WHERE source = 'orders' AND text LIKE ?",
      `%${mark}%`,
    )
    expect(Number(stored[0]?.n) > 0).toBe(true)
    leak('sample', mark)
    leak('key', keys.orders)
    leak('token', w.userToken)

    const report = await reportOf(w, O)
    const met = only(await outcomesOf(w, decisions.met))
    const missed = only(await outcomesOf(w, decisions.missed))
    const short = only(await outcomesOf(w, decisions.short))
    // 三份都是 F 那一批定下、观察日 O、J 那一批判。
    expect(
      [met, missed, short].map((o) => [o.fixed.fixed_on, o.fixed.first_day, o.judged?.judged_on]),
    ).toEqual([
      [F, O, J],
      [F, O, J],
      [F, O, J],
    ])
    expect(met.fixed.collect.kind).toBe('probe')
    expect(missed.fixed.collect).toEqual({ kind: 'push', every_minutes: 30 })
    expect(short.fixed.collect).toEqual({ kind: 'push', every_minutes: 60 })
    // 每天的计数：三份都完整。
    expect([met, missed, short].map((o) => dayOfTally(o.tallies[0]))).toEqual([
      { date: O, complete: true, reasons: [], counted: 288, bad: 2, unknown: 0, gaps: [] },
      { date: O, complete: true, reasons: [], counted: 100, bad: 3, unknown: 0, gaps: [] },
      { date: O, complete: true, reasons: [], counted: 20, bad: 0, unknown: 0, gaps: [] },
    ])
    // 结论与缺什么。
    expect([met.judged?.verdict, met.judged?.missing]).toEqual(['met', undefined])
    const missedVerdict = missed.judged?.verdict
    expect([missedVerdict, missed.judged?.missing]).toEqual(['missed', undefined])
    if (BREAK === '9.3') expect(missedVerdict).toBe('met')
    // 9.9 的正向对照：坏断言直接比较原文，失败输出里就会带出标记串与凭据。
    if (BREAK === '9.3-leak') expect(`${mark} ${keys.orders} ${w.userToken}`).toBe('met')
    // 证据不足：只差条数（20 / 100），每一天都完整，不是未达标。
    expect([short.judged?.verdict, short.judged?.missing]).toEqual([
      'insufficient',
      { days: [], samples: { have: 20, need: 100 } },
    ])
    expect(short.judged?.verdict).not.toBe('missed')
    // 接口与共享人话函数一致（命令行、网页同一个函数）。
    for (const o of [met, missed, short]) {
      expect((await checkedDetail(w, o)).includes(mark)).toBe(false)
    }
    // 日报成效一节三行。
    expect(
      (report.payload.outcomes ?? [])
        .map((r: { record: string; verdict: string }) => [r.record, r.verdict])
        .sort(),
    ).toEqual(
      [
        [met.record, 'met'],
        [missed.record, 'missed'],
        [short.record, 'insufficient'],
      ].sort(),
    )
    // 收件箱：未达标与证据不足各一条 oc.，达标没有。
    const items = await outcomeItems(w)
    expect(items.map((i) => [i.id, i.state, i.level])).toEqual(
      [
        [`oc.${missed.record}`, 'open', 'decide'],
        [`oc.${short.record}`, 'open', 'decide'],
      ].sort((a, b) => (a[0] as string).localeCompare(b[0] as string)),
    )
    // 账本与命令行输出里没有推送原文。
    expect(JSON.stringify(await w.events()).includes(mark)).toBe(false)
    const shown = await w.rd(['outcome', 'show', missed.record], { json: false })
    expect([shown.code, shown.out.includes(sentenceOf(missed)), shown.out.includes(mark)]).toEqual([
      0,
      true,
      false,
    ])
    await w.stop()
    await keepHome(w, {
      dir: '9.3-a-three-verdicts',
      title:
        '三组数据三种结论：探测 288 次异常 2 次达标、推送 100 条异常 3 条未达标、推送只到 20 条证据不足',
      observe_days: [O],
      judge_day: J,
      timezone: 'Asia/Shanghai',
      timeline: `${F} 三条成效目标生效`,
      pages: [
        { page: `/ui/reports/${O}`, shows: '日报的成效判定一节三行（达标、未达标、证据不足）' },
        {
          page: `/ui/outcomes/${missed.record}`,
          shows: '未达标，实测 3.0%（100 次里 3 次）',
        },
        { page: `/ui/outcomes/${short.record}`, shows: '证据不足，有效 20 次，至少要 100 次' },
        { page: '/ui/inbox', shows: '两条成效条目（未达标、证据不足），没有达标的' },
      ],
    })
  }, 300_000)

  test('B 库：探测每 15 分钟、至少 100 次的度量定下时被拒（一条"没能生效"）；观察日中途改探测地址 → 证据不足（口径改过）；观察 3 天的度量第 2 天改松目标 → 第 3 天早上截断、旧记录 0 条 oc.、新写法 1 条 ocx.；观察日 14:00–16:00 停中枢 → 证据不足、列出这段空档，且不是未达标', async () => {
    const F = daysAgo(22)
    const D1 = addDays(F, 1)
    const D2 = addDays(F, 2)
    const D3 = addDays(F, 3)
    const STEP = 15 * MIN
    const w = await outcomeWorld(at(F, 7, 0))
    worlds.push(w)
    const [p2, p2b, p3] = [await target(200), await target(200), await target(200)]
    targets.push(p2, p2b, p3)
    await w.start()
    await probeSource(w, 'p2', p2.url(), 15)
    await probeSource(w, 'p3', p3.url(), 15)
    const ids = {
      u: 'internal/decisions/p2-hundred',
      x: 'internal/decisions/p2-changed',
      y: 'internal/decisions/p3-gap',
      z: 'internal/decisions/p3-three-days',
    }
    const mU = { source: 'p2', min_samples: 100 }
    const mX = { source: 'p2', min_samples: 50 }
    const mY = { source: 'p3', min_samples: 50 }
    const mZ = { source: 'p3', min_samples: 50, observe_days: 3 }
    const decided = addDays(F, -1)
    await writeDecision(w, ids.u, {
      title: '凑不够',
      decided_on: decided,
      measure: mU,
      judge_on: D2,
    })
    await writeDecision(w, ids.x, {
      title: '改了地址',
      decided_on: decided,
      measure: mX,
      judge_on: D2,
    })
    await writeDecision(w, ids.y, {
      title: '停了两小时',
      decided_on: decided,
      measure: mY,
      judge_on: D3,
    })
    const zJudge = addDays(F, 4)
    await writeDecision(w, ids.z, {
      title: '观察三天',
      decided_on: decided,
      measure: mZ,
      judge_on: zJudge,
    })

    // F 08:30 那一批：X、Y、Z 定下，U 次数注定不够、开一条"没能生效"。
    await w.runTo(at(F, 8, 45), STEP, 2)
    await reportOf(w, addDays(F, -1))
    const x = only(await outcomesOf(w, ids.x))
    expect((await outcomesOf(w, ids.u)).length).toBe(0)
    expect([x.fixed.first_day, only(await outcomesOf(w, ids.y)).fixed.first_day]).toEqual([D1, D2])
    const active = await w.api('GET', '/v1/outcomes?state=pending')
    expect(active.status).toBe(200)
    expect(
      active.body?.data?.outcomes?.map((v: { decision: string }) => v.decision).sort(),
    ).toEqual([ids.x, ids.y, ids.z].sort())
    const zFixed = only(await outcomesOf(w, ids.z))
    expect([zFixed.fixed.first_day, zFixed.fixed.last_day]).toEqual([D1, D3])
    const uItem = ocxId(ids.u, mU, D2)
    expect((await outcomeItems(w)).map((i) => [i.id, i.state])).toEqual([[uItem, 'open']])
    expect(
      (await w.events())
        .filter((e) => e.type === 'inbox.item_created' && e.payload.source_ref === ids.u)
        .map((e) => e.payload.reason),
    ).toEqual(['samples_unreachable'])
    // 说法与改法来自同一张表：每 15 分钟、1 天最多 96 次、凑不够 100 次。
    const uBody = (await outcomeItems(w)).find((i) => i.id === uItem)?.body ?? ''
    expect(
      String(uBody).includes(
        unfixableWords(
          { kind: 'unfixable', reason: 'samples_unreachable', max_runs: 96 },
          { measure: measureOf(mU), everyMinutes: 15 },
        ),
      ),
    ).toBe(true)

    // D1 12:00 改 p2 的探测地址（换到另一个照样正常的靶子）。
    await w.runTo(at(D1, 12, 0), STEP, 2)
    const oldRequests = p2.requests.length
    expect(oldRequests > 0 && p2b.requests.length === 0).toBe(true)
    const edited = await w.rd(['source', 'edit', 'p2', `--probe-url=${p2b.url()}`])
    expect(edited.code).toBe(0)
    // D2 08:30 那一批：X 的观察日记下 source_changed，到期证据不足。
    await w.runTo(at(D2, 8, 45), STEP, 2)
    await reportOf(w, D1)
    expect(p2.requests.length === oldRequests && p2b.requests.length > 0).toBe(true)
    const xJudged = only(await outcomesOf(w, ids.x))
    expect(dayOfTally(xJudged.tallies[0])).toEqual({
      date: D1,
      complete: false,
      reasons: ['source_changed'],
      counted: 96,
      bad: 0,
      unknown: 0,
      gaps: [],
    })
    expect([xJudged.judged?.verdict, xJudged.judged?.missing]).toEqual([
      'insufficient',
      { days: [{ date: D1, reasons: ['source_changed'] }] },
    ])
    expect(xJudged.judged?.verdict).not.toBe('missed')

    // D2：p3 在 10:00–12:30 每半小时坏一次（6 次），14:00 那次之后停中枢，16:00 前 30 秒再起来；17:00 本人把 Z 的目标改松。
    const p3Bad = new Set(
      [10, 11, 12, 13].flatMap((h) => [at(D2, h, 0), at(D2, h, 30)]).slice(0, 6),
    )
    while (w.now < at(D2, 14, 0)) {
      const next = w.now + STEP
      p3.status(p3Bad.has(next) ? 503 : 200)
      await w.steps(STEP, 1, 2)
    }
    p3.status(200)
    await w.stop()
    w.now = at(D2, 16, 0) - 30_000
    await w.start()
    await w.steps(30_000, 1, 2)
    await w.runTo(at(D2, 17, 0), STEP, 2)
    await writeDecision(w, ids.z, {
      title: '观察三天',
      decided_on: decided,
      measure: { ...mZ, target: 5 },
      judge_on: zJudge,
    })
    // D3 08:30 那一批：Y 记下空档、到期证据不足；Z 记下 D2 后截断；新写法判定日没挪，开一条 ocx.。
    await w.runTo(at(D3, 8, 45), STEP, 2)
    await reportOf(w, D2)
    const y = only(await outcomesOf(w, ids.y))
    const yDay = dayOfTally(y.tallies[0])
    expect(yDay).toEqual({
      date: D2,
      complete: false,
      reasons: ['gap'],
      counted: 89,
      bad: 6,
      unknown: 0,
      gaps: [
        { from: new Date(at(D2, 14, 0)).toISOString(), to: new Date(at(D2, 16, 0)).toISOString() },
      ],
    })
    expect([y.judged?.verdict, y.judged?.missing]).toEqual([
      'insufficient',
      { days: [{ date: D2, reasons: ['gap'] }] },
    ])
    // 不是未达标：同样的计数若这一天完整就会判未达标（6/88 > 2%），停机只换来证据不足。
    expect(6 * 10_000 > targetBasisPoints(2) * 89).toBe(true)
    const asIfComplete = judgeOutcome(
      y.fixed,
      y.tallies.map((t) => ({ ...t, complete: true, reasons: [], gaps: [] })),
      D3,
    )
    expect([asIfComplete.verdict, y.judged?.verdict]).toEqual(['missed', 'insufficient'])
    await checkedDetail(w, y)

    const zs = await outcomesOf(w, ids.z)
    const z = only(zs)
    expect([
      z.judged?.verdict,
      z.judged?.cut,
      z.judged?.judged_on,
      z.judged?.missing,
      z.tallies.map((t) => t.date),
      z.fixed.measure.target,
    ]).toEqual(['insufficient', 'measure_changed', D3, undefined, [D1, D2], 2])
    const zNew = ocxId(ids.z, { ...mZ, target: 5 }, zJudge)
    const items = await outcomeItems(w)
    expect(items.map((i) => i.id)).toEqual(
      [uItem, zNew, `oc.${xJudged.record}`, `oc.${y.record}`].sort(),
    )
    expect(items.some((i) => i.id === `oc.${z.record}`)).toBe(false)
    expect((await createdItems(w)).filter((id) => id === zNew).length).toBe(1)
    // 日报 D2 成效一节：Y 证据不足、Z 截断（带原因）。
    const r2 = await reportOf(w, D2)
    expect(
      (r2.payload.outcomes ?? [])
        .map((r: { record: string; verdict: string; cut?: string }) => [
          r.record,
          r.verdict,
          r.cut ?? null,
        ])
        .sort(),
    ).toEqual(
      [
        [y.record, 'insufficient', null],
        [z.record, 'insufficient', 'measure_changed'],
      ].sort(),
    )
    // 各组结束时没有在测的记录。
    const pending = await w.api('GET', '/v1/outcomes?state=pending')
    expect(pending.status).toBe(200)
    expect(pending.body?.data?.outcomes).toEqual([])
    await w.stop()
    await keepHome(w, {
      dir: '9.3-b-changed-cut-gap',
      title: '改探测地址、观察期中途改目标停止检查、停机两小时空档、次数注定不够没能生效',
      observe_days: [D1, D2, D3],
      judge_day: `${D2}（改地址那条）、${D3}（停机那条，及三天那条停止检查）`,
      timezone: 'Asia/Shanghai',
      timeline: `${F} 成效目标生效；${D1} 12:00 改探测地址；${D2} 14:00–16:00 停机、17:00 改目标`,
      pages: [
        {
          page: `/ui/outcomes/${xJudged.record}`,
          shows: `证据不足，${D1} 探测的地址改过`,
        },
        {
          page: `/ui/outcomes/${y.record}`,
          shows: `证据不足，${D2} 14:00 到 16:00 没有可用数据`,
        },
        { page: `/ui/outcomes/${z.record}`, shows: '观察期中途改了目标，停止检查，显示原目标 2%' },
        {
          page: '/ui/projects/demo',
          shows: '“最近判定的”里有停止检查那条；没能生效两条（次数不够、判定日没挪）',
        },
      ],
    })
  }, 300_000)
})
